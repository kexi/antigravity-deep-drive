import RAPIER from "@dimforge/rapier3d-compat";
import * as THREE from "three";
import { describe, expect, it } from "vitest";
import { buildGreaterTokyoLaneGraphEdges } from "../city/greaterTokyoExpansion";
import { VehiclePhysics } from "../physics/vehicle";
import type { LaneGraph } from "../roads/lanes/laneSchema";
import type { CreatedRoadSignInstance } from "../roads/roadSignSystem";
import type { TrafficSignalController } from "../roads/signals/trafficSignalController";
import { DrivingTrafficRuleEngine, SpatialRoadRuleIndex } from "../rules";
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

  it("標識323(30km/h)・一時停止(330)・スクランブル歩行者青赤信号の全条件で違反ゼロ(score=100)を達成する", async () => {
    const graph: LaneGraph = {
      version: "1.0.0",
      edges: [
        {
          laneId: "rule-in:inbound:0",
          roadId: "rule-road",
          roadName: "法令試験通り",
          direction: "inbound",
          laneIndex: 0,
          arrow: "straight",
          speedLimit: 50,
          leftAdjacentLaneId: null,
          rightAdjacentLaneId: null,
          startJunctionId: null,
          endJunctionId: "j-scr",
          samples: Array.from({ length: 15 }, (_, i) => ({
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
          laneId: "rule-out:inbound:0",
          roadId: "rule-road-out",
          roadName: "法令試験先通り",
          direction: "inbound",
          laneIndex: 0,
          arrow: "straight",
          speedLimit: 50,
          leftAdjacentLaneId: null,
          rightAdjacentLaneId: null,
          startJunctionId: "j-scr",
          endJunctionId: null,
          samples: Array.from({ length: 12 }, (_, i) => ({
            x: 3.5,
            y: 0,
            z: 156 + i * 10,
            s: i * 10,
            tx: 0,
            tz: 1,
            width: 3.4,
          })),
        },
      ],
      junctions: [
        {
          id: "j-scr",
          name: "スクランブル交点",
          x: 0,
          z: 148,
          widthX: 16,
          depthZ: 16,
          boundaryPolygon: [
            { x: -8, z: 140 },
            { x: 8, z: 140 },
            { x: 8, z: 156 },
            { x: -8, z: 156 },
          ],
          arms: [],
          isScramble: true,
          hasCenterDiamond: false,
          hasGuideDots: false,
          turnGuideArcs: [],
        },
      ],
      junctionArcs: [],
    };

    const signs = [
      {
        id: "sign-30",
        spec: {
          type: "speed_limit",
          speedLimit: 30,
          position: [7.0, 0, 20],
          rotationY: Math.PI,
        },
      },
      {
        id: "sign-stop",
        spec: {
          type: "stop",
          position: [7.0, 0, 62],
          rotationY: Math.PI,
        },
      },
    ] as unknown as CreatedRoadSignInstance[];

    const spatialRuleIndex = new SpatialRoadRuleIndex(graph, signs);
    const ruleEngine = new DrivingTrafficRuleEngine(spatialRuleIndex, true);
    const autopilot = new PlayerAutopilotController(graph);
    const { world, vehicle } = await createPhysicsHarness(3.5, 10, 0);

    let scramblePed: "green" | "red" = "green";
    const makeScrambleCtrl = (): TrafficSignalController =>
      ({
        getIntersectionSummaries: () => [
          {
            intersectionId: "j-scr",
            isScramble: true,
            currentState: {
              phaseName: scramblePed === "green" ? "scramble" : "axis_a_green",
              // 故意に axisA を green にして、スクランブル歩行者青の優先停止を検証
              axisA: { vehicle: scramblePed === "green" ? "red" : "green", pedestrian: "red" },
              axisB: { vehicle: "red", pedestrian: "red" },
              scramblePedestrian: scramblePed,
              pedBlinkLit: false,
            },
          },
        ],
      }) as unknown as TrafficSignalController;

    let minSpeedAtStopKmh = Infinity;
    let maxSpeedIn30Zone = 0;

    for (let i = 0; i < 1680; i++) {
      // 17秒経過後にスクランブル青→車両青へ切替
      if (i === 1020) {
        scramblePed = "red";
      }
      const state = vehicle.getState();
      const ctrl = makeScrambleCtrl();
      const out = autopilot.computeControl({
        dt: 1 / 60,
        vehicleState: state,
        trafficSignalController: ctrl,
        spatialRuleIndex,
      });
      vehicle.update(1 / 60, out.input);
      world.timestep = 1 / 60;
      world.step();

      const after = vehicle.getState();
      if (after.position.z >= 52 && after.position.z <= 64) {
        if (after.speedKmh < minSpeedAtStopKmh) minSpeedAtStopKmh = after.speedKmh;
      }
      if (after.position.z >= 22 && after.position.z <= 105) {
        if (after.speedKmh > maxSpeedIn30Zone) maxSpeedIn30Zone = after.speedKmh;
      }
      ruleEngine.update({
        dt: 1 / 60,
        enabled: true,
        position: { x: after.position.x, z: after.position.z },
        headingRad: after.headingAngle,
        speedKmh: after.speedKmh,
        gear: after.gear,
        turnSignal: out.recommendedTurnSignal,
        longitudinalG: after.longitudinalG ?? 0,
        lateralG: after.lateralG ?? 0,
        trafficSignalController: ctrl,
      });
    }

    const snap = ruleEngine.getSnapshot();
    const finalState = vehicle.getState();
    expect(snap.totalViolations).toBe(0);
    expect(snap.score).toBe(100);
    expect(minSpeedAtStopKmh).toBeLessThan(1.5);
    expect(maxSpeedIn30Zone).toBeLessThan(36);
    expect(finalState.position.z).toBeGreaterThan(150);
  }, 25_000);

  it("直交横断 NPC に対して予測 TTC / AEB が作動して衝突を回避し、puddle 路面でも停止線手前に停止する", async () => {
    const graph: LaneGraph = {
      version: "1.0.0",
      edges: [
        {
          laneId: "aeb-in:inbound:0",
          roadId: "aeb-road",
          roadName: "AEB試験道路",
          direction: "inbound",
          laneIndex: 0,
          arrow: "straight",
          speedLimit: 50,
          leftAdjacentLaneId: null,
          rightAdjacentLaneId: null,
          startJunctionId: null,
          endJunctionId: "j-aeb",
          samples: Array.from({ length: 16 }, (_, i) => ({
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

    // 1. AEB 直交横断回避テスト
    const { world: w1, vehicle: v1 } = await createPhysicsHarness(3.5, 20, 0);
    const ap1 = new PlayerAutopilotController(graph);
    let sawAeb = false;
    let npcActive = false;
    let npcX = 16;
    let npcZ = 75;
    let minDist = Infinity;

    for (let i = 0; i < 420; i++) {
      const state = v1.getState();
      if (!npcActive && state.position.z >= 45 && state.speedKmh >= 28) {
        npcActive = true;
        npcX = state.position.x + 9.5;
        npcZ = state.position.z + 18.0;
      }
      const npcAgents: PlayerAutopilotNpcTarget[] = npcActive
        ? [
            {
              x: npcX,
              z: npcZ,
              yaw: -Math.PI * 0.5,
              speedMps: 5.5,
              halfLengthM: 2.3,
              halfWidthM: 0.9,
            },
          ]
        : [];
      const out = ap1.computeControl({
        dt: 1 / 60,
        vehicleState: state,
        npcAgents,
      });
      if (out.status.aebActive || out.status.mode === "aeb_brake") {
        sawAeb = true;
      }
      v1.update(1 / 60, out.input);
      w1.timestep = 1 / 60;
      w1.step();
      if (npcActive) {
        npcX -= 5.5 / 60;
        const d = Math.hypot(v1.getState().position.x - npcX, v1.getState().position.z - npcZ);
        if (d < minDist) minDist = d;
      }
    }
    expect(sawAeb).toBe(true);
    expect(minDist).toBeGreaterThan(2.5);

    // 2. puddle 路面での赤信号停止線手前停止テスト（物理摩擦も puddle へ同期）
    const { world: w2, vehicle: v2 } = await createPhysicsHarness(3.5, 45, 0);
    v2.setRoadSurfaceCondition("puddle");
    const ap2 = new PlayerAutopilotController(graph);
    const redCtrl = makeMockSignalController("j-aeb", "red");
    for (let i = 0; i < 1080; i++) {
      const out = ap2.computeControl({
        dt: 1 / 60,
        vehicleState: v2.getState(),
        trafficSignalController: redCtrl,
        roadSurface: "puddle",
      });
      v2.update(1 / 60, out.input);
      w2.timestep = 1 / 60;
      w2.step();
    }
    const stoppedPuddle = v2.getState();
    expect(stoppedPuddle.speedKmh).toBeLessThan(1.2);
    expect(stoppedPuddle.position.z).toBeGreaterThan(130);
    expect(stoppedPuddle.position.z).toBeLessThan(150);
  }, 25_000);

  it("前方壁でスタックした際に後退脱出リカバリー (Rギア) を発動し、走行スタイル順 (eco < normal < sport) に巡航速度が変わる", async () => {
    const graph: LaneGraph = {
      version: "1.0.0",
      edges: [
        {
          laneId: "wall:inbound:0",
          roadId: "wall-road",
          roadName: "試験道路",
          direction: "inbound",
          laneIndex: 0,
          arrow: "straight",
          speedLimit: 60,
          leftAdjacentLaneId: null,
          rightAdjacentLaneId: null,
          startJunctionId: null,
          endJunctionId: null,
          samples: Array.from({ length: 16 }, (_, i) => ({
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

    const { world, vehicle } = await createPhysicsHarness(3.5, 22, 0);
    // 前方 4m に固定壁を配置
    world.createCollider(
      RAPIER.ColliderDesc.cuboid(4, 2, 1).setTranslation(3.5, 1.0, 26.0).setFriction(0.8),
    );
    const autopilot = new PlayerAutopilotController(graph);

    let sawRecovering = false;
    let sawReverse = false;
    for (let i = 0; i < 360; i++) {
      const out = autopilot.computeControl({ dt: 1 / 60, vehicleState: vehicle.getState() });
      if (out.status.mode === "recovering") {
        sawRecovering = true;
      }
      vehicle.update(1 / 60, out.input);
      world.timestep = 1 / 60;
      world.step();
      if (vehicle.getState().gear === "R") {
        sawReverse = true;
      }
    }
    expect(sawRecovering).toBe(true);
    expect(sawReverse).toBe(true);

    // 走行スタイル別の目標巡航速度順序 (eco < normal < sport <= 60)
    const mockState: VehicleState = {
      speedKmh: 20,
      engineRpm: 1600,
      gear: "D 2",
      position: { x: 3.5, y: 0.65, z: 30 },
      quaternion: { x: 0, y: 0, z: 0, w: 1 },
      velocity: { x: 0, y: 0, z: 5.5 },
      headingAngle: 0,
      steeringAngle: 0,
      pitchAngle: 0,
      rollAngle: 0,
      wheels: [],
    };
    const speeds: Record<string, number> = {};
    for (const style of ["eco", "normal", "sport"] as const) {
      autopilot.reset();
      autopilot.setDrivingStyle(style);
      const out = autopilot.computeControl({ dt: 1 / 60, vehicleState: mockState });
      speeds[style] = out.status.targetSpeedKmh;
    }
    expect(speeds.eco).toBeLessThan(speeds.normal);
    expect(speeds.normal).toBeLessThan(speeds.sport);
    expect(speeds.sport).toBeLessThanOrEqual(60);
  }, 20_000);

  it("50km/h 走行からの標識 330 一時停止・323 減速・途中 3D 赤信号・矢印無し赤右折矢印・斜め分岐合図の全条件で違反ゼロを達成する", async () => {
    const graph: LaneGraph = {
      version: "1.0.0",
      edges: [
        {
          laneId: "comp-in:inbound:0",
          roadId: "comp-road",
          roadName: "完全遵守試験路",
          direction: "inbound",
          laneIndex: 0,
          arrow: "straight-right",
          speedLimit: 60,
          leftAdjacentLaneId: null,
          rightAdjacentLaneId: null,
          startJunctionId: null,
          endJunctionId: "j-comp",
          samples: Array.from({ length: 23 }, (_, i) => ({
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
          laneId: "comp-out:inbound:0",
          roadId: "comp-out",
          roadName: "斜め分岐先",
          direction: "inbound",
          laneIndex: 0,
          arrow: "straight",
          speedLimit: 30,
          leftAdjacentLaneId: null,
          rightAdjacentLaneId: null,
          startJunctionId: "j-comp",
          endJunctionId: null,
          samples: Array.from({ length: 12 }, (_, i) => {
            const ang = (42 * Math.PI) / 180;
            const tx = Math.sin(ang);
            const tz = Math.cos(ang);
            return {
              x: 3.5 + tx * (20 + i * 10),
              y: 0,
              z: 220 + tz * (20 + i * 10),
              s: i * 10,
              tx,
              tz,
              width: 3.4,
            };
          }),
        },
      ],
      junctions: [
        {
          id: "j-comp",
          name: "斜め交点",
          x: 3.5,
          z: 228,
          widthX: 20,
          depthZ: 18,
          boundaryPolygon: [
            { x: -7, z: 220 },
            { x: 14, z: 220 },
            { x: 14, z: 236 },
            { x: -7, z: 236 },
          ],
          arms: [],
          isScramble: false,
          hasCenterDiamond: false,
          hasGuideDots: false,
          turnGuideArcs: [],
        },
      ],
      junctionArcs: [],
    };

    const signs = [
      {
        id: "sign-stop-50",
        spec: { type: "stop", position: [7.0, 0, 88], rotationY: Math.PI },
      },
      {
        id: "sign-speed-30",
        spec: { type: "speed_limit", speedLimit: 30, position: [7.0, 0, 128], rotationY: Math.PI },
      },
    ] as unknown as CreatedRoadSignInstance[];
    const spatialRuleIndex = new SpatialRoadRuleIndex(graph, signs);
    const ruleEngine = new DrivingTrafficRuleEngine(spatialRuleIndex, true);
    const autopilot = new PlayerAutopilotController(graph);
    const { world, vehicle } = await createPhysicsHarness(3.5, 10, 0);

    let midblockAspect: "red" | "green" = "red";
    let junctionAspect: "red" | "red_right_arrow" | "green" = "red_right_arrow";
    const makeCtrl = (): TrafficSignalController =>
      ({
        getIntersectionSummaries: () => [
          {
            intersectionId: "j-comp",
            isScramble: false,
            axisAHasArrow: false, // 矢印灯器なしの赤右折矢印は赤停止扱い
            axisBHasArrow: false,
            currentState: {
              phaseName: junctionAspect === "green" ? "axis_a_green" : "axis_a_red",
              axisA: { vehicle: junctionAspect, pedestrian: "red" },
              axisB: { vehicle: "red", pedestrian: "red" },
              scramblePedestrian: "red",
              pedBlinkLit: false,
            },
          },
        ],
        getSpatialSignals: () => [
          {
            id: "midblock_test_1",
            intersectionId: "midblock_test",
            worldX: 7.0,
            worldZ: 170.5,
            stopLineX: 7.0,
            stopLineZ: 162.0,
            dirX: 0,
            dirZ: 1,
            maxLateralWidthM: 6.5,
            aspect: midblockAspect,
            hasArrowUnit: false,
          },
        ],
      }) as unknown as TrafficSignalController;

    let stoppedForMidblockRed = false;
    let sawObliqueLeftSignal = false;
    let maxSpeedAfterSign30 = 0;

    for (let i = 0; i < 3000; i++) {
      // 28s 後に途中信号青、38s 後に交差点信号青（標識330停止＋30km/h区間の実走行時間に合わせる）
      if (i === 1680) midblockAspect = "green";
      if (i === 2280) junctionAspect = "green";
      const state = vehicle.getState();
      const ctrl = makeCtrl();
      const out = autopilot.computeControl({
        dt: 1 / 60,
        vehicleState: state,
        trafficSignalController: ctrl,
        spatialRuleIndex,
      });
      if (state.position.z > 200 && out.recommendedTurnSignal === "left") {
        sawObliqueLeftSignal = true;
      }
      vehicle.update(1 / 60, out.input);
      world.timestep = 1 / 60;
      world.step();
      const after = vehicle.getState();
      if (i < 1680 && after.position.z > 150 && after.position.z < 163.5 && after.speedKmh < 1.2) {
        stoppedForMidblockRed = true;
      }
      if (after.position.z > 132) {
        maxSpeedAfterSign30 = Math.max(maxSpeedAfterSign30, after.speedKmh);
      }
      ruleEngine.update({
        dt: 1 / 60,
        enabled: true,
        position: { x: after.position.x, z: after.position.z },
        headingRad: after.headingAngle,
        speedKmh: after.speedKmh,
        gear: after.gear,
        turnSignal: out.recommendedTurnSignal,
        longitudinalG: after.longitudinalG ?? 0,
        lateralG: after.lateralG ?? 0,
        trafficSignalController: ctrl,
      });
    }

    const snap = ruleEngine.getSnapshot();
    expect(snap.totalViolations).toBe(0);
    expect(snap.score).toBe(100);
    expect(stoppedForMidblockRed).toBe(true);
    expect(sawObliqueLeftSignal).toBe(true);
    expect(maxSpeedAfterSign30).toBeLessThan(32);
  }, 30_000);

  it("車線変更では横移動開始前に事前合図（ウインカー）を点灯し、赤信号手前 1.8m 以内でもブリッジ進入せず停止継続する", async () => {
    const dualGraph: LaneGraph = {
      version: "1.0.0",
      edges: [
        {
          laneId: "pre:inbound:0",
          roadId: "pre",
          roadName: "事前合図路",
          direction: "inbound",
          laneIndex: 0,
          arrow: "straight",
          speedLimit: 50,
          leftAdjacentLaneId: "pre:inbound:1",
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
          laneId: "pre:inbound:1",
          roadId: "pre",
          roadName: "事前合図路",
          direction: "inbound",
          laneIndex: 1,
          arrow: "straight",
          speedLimit: 50,
          leftAdjacentLaneId: null,
          rightAdjacentLaneId: "pre:inbound:0",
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
    const { world: wPre, vehicle: vPre } = await createPhysicsHarness(2.0, 20, 0);
    const apPre = new PlayerAutopilotController(dualGraph);
    const blockedNpc: PlayerAutopilotNpcTarget = {
      x: 2.0,
      z: 95.0,
      yaw: 0,
      speedMps: 0,
      halfLengthM: 2.3,
      halfWidthM: 0.9,
    };
    let firstBlinkerFrame = -1;
    let firstLaneChangeFrame = -1;
    for (let f = 0; f < 600; f++) {
      const out = apPre.computeControl({
        dt: 1 / 60,
        vehicleState: vPre.getState(),
        npcAgents: [blockedNpc],
      });
      if (firstBlinkerFrame < 0 && out.recommendedTurnSignal === "left") {
        firstBlinkerFrame = f;
      }
      if (firstLaneChangeFrame < 0 && out.status.mode === "lane_change") {
        firstLaneChangeFrame = f;
      }
      vPre.update(1 / 60, out.input);
      wPre.timestep = 1 / 60;
      wPre.step();
    }
    expect(firstBlinkerFrame).toBeGreaterThanOrEqual(0);
    expect(firstLaneChangeFrame).toBeGreaterThan(firstBlinkerFrame + 30);

    // 赤信号手前 1.0m 付近配置でもエッジ終端からブリッジ進入せず停止を継続すること
    const redEdgeGraph: LaneGraph = {
      version: "1.0.0",
      edges: [
        {
          laneId: "edge-a:inbound:0",
          roadId: "edge-a",
          roadName: "停止線直前路",
          direction: "inbound",
          laneIndex: 0,
          arrow: "straight",
          speedLimit: 40,
          leftAdjacentLaneId: null,
          rightAdjacentLaneId: null,
          startJunctionId: null,
          endJunctionId: "j-hold",
          samples: [
            { x: 3.5, y: 0, z: 0, s: 0, tx: 0, tz: 1, width: 3.4 },
            { x: 3.5, y: 0, z: 60, s: 60, tx: 0, tz: 1, width: 3.4 },
          ],
        },
        {
          laneId: "edge-b:inbound:0",
          roadId: "edge-b",
          roadName: "交差点先",
          direction: "inbound",
          laneIndex: 0,
          arrow: "straight",
          speedLimit: 40,
          leftAdjacentLaneId: null,
          rightAdjacentLaneId: null,
          startJunctionId: "j-hold",
          endJunctionId: null,
          samples: [
            { x: 3.5, y: 0, z: 80, s: 0, tx: 0, tz: 1, width: 3.4 },
            { x: 3.5, y: 0, z: 160, s: 80, tx: 0, tz: 1, width: 3.4 },
          ],
        },
      ],
      junctions: [],
      junctionArcs: [],
    };
    const { world: wHold, vehicle: vHold } = await createPhysicsHarness(3.5, 58.6, 0);
    const apHold = new PlayerAutopilotController(redEdgeGraph);
    const redHoldCtrl = makeMockSignalController("j-hold", "red");
    for (let f = 0; f < 300; f++) {
      const out = apHold.computeControl({
        dt: 1 / 60,
        vehicleState: vHold.getState(),
        trafficSignalController: redHoldCtrl,
      });
      vHold.update(1 / 60, out.input);
      wHold.timestep = 1 / 60;
      wHold.step();
    }
    expect(vHold.getState().position.z).toBeLessThan(61.0);
    expect(vHold.getState().speedKmh).toBeLessThan(1.0);
  }, 25_000);
});
