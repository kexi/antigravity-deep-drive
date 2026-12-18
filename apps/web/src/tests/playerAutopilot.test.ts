import RAPIER from "@dimforge/rapier3d-compat";
import * as THREE from "three";
import { describe, expect, it } from "vitest";
import { buildGreaterTokyoLaneGraphEdges } from "../city/greaterTokyoExpansion";
import { VehiclePhysics } from "../physics/vehicle";
import type { LaneGraph } from "../roads/lanes/laneSchema";
import type { TrafficSignalController } from "../roads/signals/trafficSignalController";
import type { VehicleState } from "../types";
import {
  PlayerAutopilotController,
  computePurePursuitSteer,
  mapAutopilotAccelToPedals,
  type PlayerAutopilotNpcTarget,
} from "../vehicle/playerAutopilot";

async function createPhysicsHarness(startX: number, startZ: number, yawRad = 0) {
  await RAPIER.init();
  const world = new RAPIER.World(new RAPIER.Vector3(0.0, -9.81, 0.0));
  const groundDesc = RAPIER.ColliderDesc.cuboid(400, 0.5, 400)
    .setTranslation(0, -0.5, 0)
    .setFriction(1.0);
  world.createCollider(groundDesc);

  const vehicle = new VehiclePhysics(world, RAPIER, new THREE.Vector3(startX, 0.65, startZ));
  vehicle.resetPosition(new THREE.Vector3(startX, 0.65, startZ), yawRad);

  // サスペンション接地安定化
  for (let i = 0; i < 30; i++) {
    vehicle.update(1 / 60, { throttle: 0, brake: 0.4, steer: 0, handbrake: true });
    world.timestep = 1 / 60;
    world.step();
  }

  return { world, vehicle };
}

function makeMockSignalController(
  junctionId: string,
  axisAVehicle: "green" | "yellow" | "red" | "red_right_arrow",
  axisBVehicle: "green" | "yellow" | "red" | "red_right_arrow" = "red",
): TrafficSignalController {
  return {
    getIntersectionSummaries: () => [
      {
        intersectionId: junctionId,
        isScramble: false,
        currentState: {
          phaseName: `axis_a_${axisAVehicle}`,
          axisA: { vehicle: axisAVehicle, pedestrian: "red" },
          axisB: { vehicle: axisBVehicle, pedestrian: "red" },
          scramblePedestrian: "red",
          pedBlinkLit: false,
        },
      },
    ],
  } as unknown as TrafficSignalController;
}

describe("PlayerAutopilotController & Pure Helpers", () => {
  it("computePurePursuitSteer が左右操舵符号と速度感応クランプを正しく返す", () => {
    const straight = computePurePursuitSteer({
      posX: 0,
      posZ: 0,
      headingRad: 0,
      targetX: 0,
      targetZ: 20,
      speedKmh: 30,
    });
    expect(Math.abs(straight)).toBeLessThan(1e-4);

    // Three.js (+X=左旋回方向 when facing +Z): targetX > 0 は左操舵 (steer < 0)
    const leftTurn = computePurePursuitSteer({
      posX: 0,
      posZ: 0,
      headingRad: 0,
      targetX: 6,
      targetZ: 12,
      speedKmh: 20,
    });
    expect(leftTurn).toBeLessThan(-0.15);
    expect(leftTurn).toBeGreaterThanOrEqual(-1.0);

    // targetX < 0 は右操舵 (steer > 0)
    const rightTurn = computePurePursuitSteer({
      posX: 0,
      posZ: 0,
      headingRad: 0,
      targetX: -6,
      targetZ: 12,
      speedKmh: 20,
    });
    expect(rightTurn).toBeGreaterThan(0.15);
    expect(rightTurn).toBeLessThanOrEqual(1.0);
  });

  it("mapAutopilotAccelToPedals が停止・低速制動時にリバース誤作動を防ぐため handbrake を併用する", () => {
    const accel = mapAutopilotAccelToPedals(1.8, 5.0, false);
    expect(accel.throttle).toBeGreaterThan(0.3);
    expect(accel.brake).toBe(0);
    expect(accel.handbrake).toBe(false);

    const movingBrake = mapAutopilotAccelToPedals(-3.0, 8.0, false);
    expect(movingBrake.throttle).toBe(0);
    expect(movingBrake.brake).toBeGreaterThan(0.3);
    expect(movingBrake.handbrake).toBe(false);

    // 低速時は brake のみにすると VehiclePhysics が R ギアに入るため必ず handbrake: true とする
    const slowHold = mapAutopilotAccelToPedals(-1.5, 0.2, true);
    expect(slowHold.throttle).toBe(0);
    expect(slowHold.handbrake).toBe(true);
  });

  it("直線道路で横ずれ補正・制限速度順守・リバース誤作動なしの実物理走行を行う", async () => {
    const graph: LaneGraph = {
      version: "1.0.0",
      edges: [
        {
          laneId: "straight:inbound:0",
          roadId: "straight-road",
          roadName: "試験直線幹線",
          direction: "inbound",
          laneIndex: 0,
          arrow: "straight",
          speedLimit: 40,
          leftAdjacentLaneId: null,
          rightAdjacentLaneId: null,
          startJunctionId: null,
          endJunctionId: null,
          samples: Array.from({ length: 21 }, (_, i) => ({
            x: 3.5,
            y: 0,
            z: i * 10,
            s: i * 10,
            tx: 0,
            tz: 1,
            width: 3.4,
          })),
        },
      ],
      junctions: [],
      junctionArcs: [],
    };

    const { world, vehicle } = await createPhysicsHarness(4.6, 10, 0);
    const autopilot = new PlayerAutopilotController(graph);

    let maxSpeedKmh = 0;
    let enteredReverse = false;
    for (let i = 0; i < 420; i++) {
      const state = vehicle.getState();
      const out = autopilot.computeControl({ dt: 1 / 60, vehicleState: state });
      vehicle.update(1 / 60, out.input);
      world.timestep = 1 / 60;
      world.step();

      const after = vehicle.getState();
      if (after.speedKmh > maxSpeedKmh) maxSpeedKmh = after.speedKmh;
      if (after.gear === "R") enteredReverse = true;
    }

    const finalState = vehicle.getState();
    expect(enteredReverse).toBe(false);
    expect(maxSpeedKmh).toBeGreaterThan(26);
    expect(maxSpeedKmh).toBeLessThan(43);
    expect(Math.abs(finalState.position.x - 3.5)).toBeLessThan(0.6);
    expect(finalState.position.z).toBeGreaterThan(55);
  }, 20_000);

  it("赤信号で停止線手前に完全停止し、青信号変化後に再発進する", async () => {
    const graph: LaneGraph = {
      version: "1.0.0",
      edges: [
        {
          laneId: "sig-in:inbound:0",
          roadId: "sig-in",
          roadName: "信号手前通り",
          direction: "inbound",
          laneIndex: 0,
          arrow: "straight",
          speedLimit: 40,
          leftAdjacentLaneId: null,
          rightAdjacentLaneId: null,
          startJunctionId: null,
          endJunctionId: "j-sig",
          samples: Array.from({ length: 10 }, (_, i) => ({
            x: 3.5,
            y: 0,
            z: i * 10,
            s: i * 10,
            tx: 0,
            tz: 1,
            width: 3.4,
          })),
        },
        {
          laneId: "sig-out:inbound:0",
          roadId: "sig-out",
          roadName: "信号先通り",
          direction: "inbound",
          laneIndex: 0,
          arrow: "straight",
          speedLimit: 40,
          leftAdjacentLaneId: null,
          rightAdjacentLaneId: null,
          startJunctionId: "j-sig",
          endJunctionId: null,
          samples: Array.from({ length: 11 }, (_, i) => ({
            x: 3.5,
            y: 0,
            z: 112 + i * 10,
            s: i * 10,
            tx: 0,
            tz: 1,
            width: 3.4,
          })),
        },
      ],
      junctions: [],
      junctionArcs: [],
    };

    const { world, vehicle } = await createPhysicsHarness(3.5, 25, 0);
    const autopilot = new PlayerAutopilotController(graph);
    const redCtrl = makeMockSignalController("j-sig", "red");
    const greenCtrl = makeMockSignalController("j-sig", "green");

    // 9 秒間赤信号で停止確認
    for (let i = 0; i < 540; i++) {
      const state = vehicle.getState();
      const out = autopilot.computeControl({
        dt: 1 / 60,
        vehicleState: state,
        trafficSignalController: redCtrl,
      });
      vehicle.update(1 / 60, out.input);
      world.timestep = 1 / 60;
      world.step();
    }

    const stoppedState = vehicle.getState();
    expect(stoppedState.position.z).toBeGreaterThan(74);
    expect(stoppedState.position.z).toBeLessThan(91);
    expect(stoppedState.speedKmh).toBeLessThan(1.2);
    expect(stoppedState.gear).not.toBe("R");

    // 青信号へ切替後 5.5 秒で交差点を通過
    for (let i = 0; i < 330; i++) {
      const state = vehicle.getState();
      const out = autopilot.computeControl({
        dt: 1 / 60,
        vehicleState: state,
        trafficSignalController: greenCtrl,
      });
      vehicle.update(1 / 60, out.input);
      world.timestep = 1 / 60;
      world.step();
    }

    const resumedState = vehicle.getState();
    expect(resumedState.speedKmh).toBeGreaterThan(20);
    expect(resumedState.position.z).toBeGreaterThan(105);
  }, 20_000);

  it("red_right_arrow で右折ウインカーを点灯し3次ベジェ右折軌道を滑らかに完走する", async () => {
    const graph: LaneGraph = {
      version: "1.0.0",
      edges: [
        {
          laneId: "turn-in:inbound:0",
          roadId: "turn-in",
          roadName: "右折進入路",
          direction: "inbound",
          laneIndex: 0,
          arrow: "right",
          speedLimit: 40,
          leftAdjacentLaneId: null,
          rightAdjacentLaneId: null,
          startJunctionId: null,
          endJunctionId: "j-turn",
          samples: Array.from({ length: 9 }, (_, i) => ({
            x: 1.5,
            y: 0,
            z: i * 10,
            s: i * 10,
            tx: 0,
            tz: 1,
            width: 3.4,
          })),
        },
        {
          laneId: "turn-out:inbound:0",
          roadId: "turn-out",
          roadName: "右折退出路",
          direction: "inbound",
          laneIndex: 0,
          arrow: "straight",
          speedLimit: 40,
          leftAdjacentLaneId: null,
          rightAdjacentLaneId: null,
          startJunctionId: "j-turn",
          endJunctionId: null,
          samples: Array.from({ length: 12 }, (_, i) => ({
            x: -12 - i * 10,
            y: 0,
            z: 92,
            s: i * 10,
            tx: -1,
            tz: 0,
            width: 3.4,
          })),
        },
      ],
      junctions: [],
      junctionArcs: [],
    };

    const { world, vehicle } = await createPhysicsHarness(1.5, 32, 0);
    const autopilot = new PlayerAutopilotController(graph);
    const rightArrowCtrl = makeMockSignalController("j-turn", "red_right_arrow");

    let sawRightTurnSignal = false;
    for (let i = 0; i < 780; i++) {
      const state = vehicle.getState();
      const out = autopilot.computeControl({
        dt: 1 / 60,
        vehicleState: state,
        trafficSignalController: rightArrowCtrl,
      });
      if (out.recommendedTurnSignal === "right") {
        sawRightTurnSignal = true;
      }
      vehicle.update(1 / 60, out.input);
      world.timestep = 1 / 60;
      world.step();
    }

    const finalState = vehicle.getState();
    expect(sawRightTurnSignal).toBe(true);
    expect(finalState.position.x).toBeLessThan(-18);
    expect(Math.abs(finalState.position.z - 92)).toBeLessThan(2.5);
    expect(Math.sin(finalState.headingAngle)).toBeLessThan(-0.85);
  }, 20_000);

  it("一時停止線（hasStopText）付き交差点で一旦停止してから再発進する", async () => {
    const graph: LaneGraph = {
      version: "1.0.0",
      edges: [
        {
          laneId: "stop-in:inbound:0",
          roadId: "stop-road",
          roadName: "止まれ道路",
          direction: "inbound",
          laneIndex: 0,
          arrow: "straight",
          speedLimit: 40,
          leftAdjacentLaneId: null,
          rightAdjacentLaneId: null,
          startJunctionId: null,
          endJunctionId: "j-stop",
          samples: Array.from({ length: 8 }, (_, i) => ({
            x: 3.5,
            y: 0,
            z: i * 10,
            s: i * 10,
            tx: 0,
            tz: 1,
            width: 3.3,
          })),
        },
        {
          laneId: "stop-out:inbound:0",
          roadId: "after-stop",
          roadName: "合流先幹線",
          direction: "inbound",
          laneIndex: 0,
          arrow: "straight",
          speedLimit: 40,
          leftAdjacentLaneId: null,
          rightAdjacentLaneId: null,
          startJunctionId: "j-stop",
          endJunctionId: null,
          samples: Array.from({ length: 12 }, (_, i) => ({
            x: 3.5,
            y: 0,
            z: 86 + i * 10,
            s: i * 10,
            tx: 0,
            tz: 1,
            width: 3.3,
          })),
        },
      ],
      junctions: [
        {
          id: "j-stop",
          name: "一時停止交点",
          x: 0,
          z: 78,
          widthX: 16,
          depthZ: 16,
          boundaryPolygon: [
            { x: -8, z: 70 },
            { x: 8, z: 70 },
            { x: 8, z: 86 },
            { x: -8, z: 86 },
          ],
          arms: [
            {
              armId: "arm-stop",
              roadId: "stop-road",
              angleRad: Math.PI,
              entryPoint: { x: 3.5, z: 70 },
              carriagewayWidth: 7.0,
              medianWidth: 0,
              inboundLaneCount: 1,
              oncomingLaneCount: 1,
              inboundLaneWidth: 3.3,
              oncomingLaneWidth: 3.3,
              hasCrosswalk: true,
              hasStopLine: true,
              hasStopText: true,
              crosswalkDistanceFromCenter: 8,
              maxCrosswalkHalfSpan: 6,
            },
          ],
          isScramble: false,
          hasCenterDiamond: false,
          hasGuideDots: false,
          turnGuideArcs: [],
        },
      ],
      junctionArcs: [],
    };

    const { world, vehicle } = await createPhysicsHarness(3.5, 18, 0);
    const autopilot = new PlayerAutopilotController(graph);

    let minSpeedNearStopKmh = Infinity;
    for (let i = 0; i < 840; i++) {
      const state = vehicle.getState();
      const out = autopilot.computeControl({ dt: 1 / 60, vehicleState: state });
      vehicle.update(1 / 60, out.input);
      world.timestep = 1 / 60;
      world.step();

      const after = vehicle.getState();
      if (after.position.z > 55 && after.position.z < 72) {
        if (after.speedKmh < minSpeedNearStopKmh) {
          minSpeedNearStopKmh = after.speedKmh;
        }
      }
    }

    const finalState = vehicle.getState();
    expect(minSpeedNearStopKmh).toBeLessThan(1.5);
    expect(finalState.position.z).toBeGreaterThan(88);
    expect(finalState.speedKmh).toBeGreaterThan(18);
  }, 20_000);

  it("片側2車線で停止中の先行 NPC を検出すると MOBIL 車線変更とウインカーで安全に追い越す", async () => {
    const graph: LaneGraph = {
      version: "1.0.0",
      edges: [
        {
          laneId: "dual:inbound:0",
          roadId: "dual",
          roadName: "片側2車線",
          direction: "inbound",
          laneIndex: 0,
          arrow: "straight",
          speedLimit: 50,
          leftAdjacentLaneId: "dual:inbound:1",
          rightAdjacentLaneId: null,
          startJunctionId: null,
          endJunctionId: null,
          samples: Array.from({ length: 26 }, (_, i) => ({
            x: 2.0,
            y: 0,
            z: i * 10,
            s: i * 10,
            tx: 0,
            tz: 1,
            width: 3.5,
          })),
        },
        {
          laneId: "dual:inbound:1",
          roadId: "dual",
          roadName: "片側2車線",
          direction: "inbound",
          laneIndex: 1,
          arrow: "straight",
          speedLimit: 50,
          leftAdjacentLaneId: null,
          rightAdjacentLaneId: "dual:inbound:0",
          startJunctionId: null,
          endJunctionId: null,
          samples: Array.from({ length: 26 }, (_, i) => ({
            x: 5.5,
            y: 0,
            z: i * 10,
            s: i * 10,
            tx: 0,
            tz: 1,
            width: 3.5,
          })),
        },
      ],
      junctions: [],
      junctionArcs: [],
    };

    const { world, vehicle } = await createPhysicsHarness(2.0, 20, 0);
    const autopilot = new PlayerAutopilotController(graph);
    const stoppedNpc: PlayerAutopilotNpcTarget = {
      x: 2.0,
      z: 95.0,
      yaw: 0,
      speedMps: 0,
      halfLengthM: 2.3,
      halfWidthM: 0.9,
    };

    let sawLeftBlinker = false;
    let sawLaneChangeMode = false;
    let minDistToNpc = Infinity;

    for (let i = 0; i < 840; i++) {
      const state = vehicle.getState();
      const out = autopilot.computeControl({
        dt: 1 / 60,
        vehicleState: state,
        npcAgents: [stoppedNpc],
      });
      if (out.recommendedTurnSignal === "left") sawLeftBlinker = true;
      if (out.status.mode === "lane_change") sawLaneChangeMode = true;

      vehicle.update(1 / 60, out.input);
      world.timestep = 1 / 60;
      world.step();

      const after = vehicle.getState();
      const d = Math.hypot(after.position.x - stoppedNpc.x, after.position.z - stoppedNpc.z);
      if (d < minDistToNpc) minDistToNpc = d;
    }

    const finalState = vehicle.getState();
    expect(sawLeftBlinker).toBe(true);
    expect(sawLaneChangeMode).toBe(true);
    expect(minDistToNpc).toBeGreaterThan(2.5);
    expect(finalState.position.z).toBeGreaterThan(105);
    expect(Math.abs(finalState.position.x - 5.5)).toBeLessThan(0.9);
  }, 20_000);

  it("大東京外縁幹線網（新宿・お台場・スカイツリー・三軒茶屋）の各車線で現在地を捕捉し制御出力を返せる", () => {
    const outerEdges = buildGreaterTokyoLaneGraphEdges(() => 0);
    const graph: LaneGraph = {
      version: "1.0.0",
      edges: outerEdges,
      junctions: [],
      junctionArcs: [],
    };
    const autopilot = new PlayerAutopilotController(graph);

    const targetRoadIds = [
      "gt-road-meiji-shinjuku-north",
      "gt-road-odaiba-boulevard",
      "gt-road-mitsume-skytree-corridor",
      "gt-road-sangenjaya-tsukiji-belt",
    ];

    for (const roadId of targetRoadIds) {
      const edge = outerEdges.find((e) => e.roadId === roadId);
      expect(edge).toBeDefined();
      const mid = edge!.samples[Math.floor(edge!.samples.length / 2)];
      const yaw = Math.atan2(mid.tx, mid.tz);
      autopilot.reset();

      const mockState: VehicleState = {
        speedKmh: 20,
        engineRpm: 1800,
        gear: "D 2",
        position: { x: mid.x, y: 0.62, z: mid.z },
        quaternion: { x: 0, y: 0, z: 0, w: 1 },
        velocity: { x: mid.tx * 5.5, y: 0, z: mid.tz * 5.5 },
        headingAngle: yaw,
        steeringAngle: 0,
        pitchAngle: 0,
        rollAngle: 0,
        wheels: [],
      };

      const out = autopilot.computeControl({ dt: 1 / 60, vehicleState: mockState });
      expect(out.status.mode).not.toBe("recovering");
      expect(out.status.roadName.length).toBeGreaterThan(0);
      expect(Number.isFinite(out.input.steer)).toBe(true);
      expect(Number.isFinite(out.input.throttle)).toBe(true);
    }
  });
});
