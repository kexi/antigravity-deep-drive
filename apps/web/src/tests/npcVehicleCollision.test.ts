import { describe, expect, it } from "vitest";
import * as THREE from "three";
import RAPIER from "@dimforge/rapier3d-compat";
import { resolveNpcColliderShape } from "../city/npcDrivingAi";
import { NpcTrafficSystem, type NpcPlayerCollisionEvent } from "../city/npcTrafficSystem";
import { VehiclePhysics } from "../physics/vehicle";
import type { LaneGraph } from "../roads/lanes/laneSchema";
import { DrivingTrafficRuleEngine } from "../rules/drivingRuleEngine";
import { SpatialRoadRuleIndex } from "../rules/spatialRoadRuleIndex";

function createSingleLaneGraph(lengthM = 360): LaneGraph {
  const samples = [];
  const steps = Math.floor(lengthM / 10);
  for (let i = 0; i <= steps; i++) {
    samples.push({
      x: 0,
      y: 0,
      z: i * 10,
      s: i * 10,
      tx: 0,
      tz: 1,
      width: 3.5,
    });
  }
  return {
    version: "1.0.0",
    edges: [
      {
        laneId: "col-test:inbound:0",
        roadId: "col-test",
        roadName: "衝突テスト通り",
        direction: "inbound",
        laneIndex: 0,
        arrow: "straight",
        speedLimit: 40,
        leftAdjacentLaneId: null,
        rightAdjacentLaneId: null,
        startJunctionId: null,
        endJunctionId: null,
        samples,
      },
    ],
    junctions: [],
    junctionArcs: [],
  };
}

async function createPhysicsFixture(maxVehicles = 8) {
  await RAPIER.init();
  const world = new RAPIER.World(new RAPIER.Vector3(0, -9.81, 0));
  const groundBody = world.createRigidBody(RAPIER.RigidBodyDesc.fixed().setTranslation(0, -0.5, 0));
  world.createCollider(
    RAPIER.ColliderDesc.cuboid(500, 0.5, 500).setFriction(0.9).setRestitution(0.0),
    groundBody,
  );
  const graph = createSingleLaneGraph(360);
  const npcTraffic = new NpcTrafficSystem(graph, {
    maxVehicles,
    deferGlbLoads: true,
    physics: { world, rapier: RAPIER },
  });
  const vehicle = new VehiclePhysics(world, RAPIER, new THREE.Vector3(0, 0.622, 0));
  vehicle.setDynamicObstacleColliderHandles(npcTraffic.getPhysicsColliderHandles());

  // プレイヤー前方（z >= 28m）に NPC を 1 台以上出現させる
  npcTraffic.update({
    dt: 0.016,
    playerPos: new THREE.Vector3(0, 0, 0),
    headlightsOn: false,
    nightFactor: 0,
  });
  const initialPoses = npcTraffic.getActiveAgentPoses().sort((a, b) => a.z - b.z);
  const targetNpc = initialPoses[0];

  return { world, graph, npcTraffic, vehicle, targetNpc };
}

function runCollisionScenario(
  world: RAPIER.World,
  npcTraffic: NpcTrafficSystem,
  vehicle: VehiclePhysics,
  targetX: number,
  targetZ: number,
): {
  event: NpcPlayerCollisionEvent | null;
  maxPlayerY: number;
  minPlayerSpeedKmhAfterHit: number;
  preHitSpeedKmh: number;
  playerZAtEnd: number;
} {
  const dt = 1 / 60;
  vehicle.resetPosition(new THREE.Vector3(targetX, 0.622, targetZ - 14), 0);
  vehicle.rigidBody.setLinvel(new RAPIER.Vector3(0, 0, 22), true);
  // 安定化のため 1 ステップ進める
  let maxPlayerY = 0;
  let preHitSpeedKmh = 0;
  let minPlayerSpeedKmhAfterHit = Infinity;
  let firstEvent: NpcPlayerCollisionEvent | null = null;

  for (let step = 0; step < 120; step++) {
    const v = vehicle.rigidBody.linvel();
    const preStepVel = { x: v.x, y: v.y, z: v.z };
    if (firstEvent === null) {
      preHitSpeedKmh = Math.hypot(v.x, v.z) * 3.6;
    }

    npcTraffic.syncPhysicsSubstep(1.0);
    vehicle.update(dt, { throttle: 0.45, brake: 0, steer: 0, handbrake: false });
    world.step();
    const hit = npcTraffic.recordPlayerPhysicsContacts(vehicle.collider, preStepVel);
    if (hit !== null && firstEvent === null) {
      firstEvent = hit;
    }

    const pos = vehicle.rigidBody.translation();
    if (pos.y > maxPlayerY) {
      maxPlayerY = pos.y;
    }
    const postVel = vehicle.rigidBody.linvel();
    const postSpeedKmh = Math.hypot(postVel.x, postVel.z) * 3.6;
    if (firstEvent !== null && postSpeedKmh < minPlayerSpeedKmhAfterHit) {
      minPlayerSpeedKmhAfterHit = postSpeedKmh;
    }

    npcTraffic.update({
      dt,
      playerPos: new THREE.Vector3(pos.x, pos.y, pos.z),
      playerVelocity: new THREE.Vector3(postVel.x, postVel.y, postVel.z),
      headlightsOn: false,
      nightFactor: 0,
    });
  }

  return {
    event: firstEvent,
    maxPlayerY,
    minPlayerSpeedKmhAfterHit,
    preHitSpeedKmh,
    playerZAtEnd: vehicle.rigidBody.translation().z,
  };
}

describe("NPC 車両との Rapier 3D 物理衝突判定", () => {
  it("同一車線の NPC 車両へ追突した際、すり抜けず・ルーフ乗り上げせず・ハザード急停止することを保証する", async () => {
    const { world, npcTraffic, vehicle, targetNpc } = await createPhysicsFixture(8);
    expect(targetNpc).toBeDefined();

    const result = runCollisionScenario(world, npcTraffic, vehicle, targetNpc.x, targetNpc.z);
    const consumed = npcTraffic.consumePlayerCollisionEvent();

    expect(result.event).not.toBeNull();
    expect(consumed).not.toBeNull();
    expect(result.event!.impactSpeedKmh).toBeGreaterThan(15);
    expect(result.event!.contactImpulseNs).toBeGreaterThan(0);
    // 車輪レイキャストから NPC コライダーを除外しているため空中に跳ね上がらないこと
    expect(result.maxPlayerY).toBeLessThan(1.5);
    // 衝突によって車速が明確に低下すること
    expect(result.minPlayerSpeedKmhAfterHit).toBeLessThan(result.preHitSpeedKmh - 8);

    const hitAgent = npcTraffic
      .getActiveAgentPoses()
      .find((pose) => pose.id === result.event!.agentIndex);
    expect(hitAgent).toBeDefined();
    expect(hitAgent!.isCollisionStopped).toBe(true);
    expect(hitAgent!.speedMps).toBe(0);
    expect(hitAgent!.turnSignal).toBe("hazard");
    // プレイヤーが NPC をすり抜けていないこと
    expect(result.playerZAtEnd).toBeLessThan(hitAgent!.z + 2.0);

    const pPos = vehicle.rigidBody.translation();
    const prox = npcTraffic.checkPlayerProximity(pPos.x, pPos.z, 0);
    expect(prox.collided).toBe(true);

    npcTraffic.dispose();
  });

  it("隣接車線（横 3.5m 離隔）を通過する際は非衝突となり、バスとセダンのコライダー寸法が実寸に一致することを保証する", async () => {
    const busShape = resolveNpcColliderShape("bus_toei");
    const sedanShape = resolveNpcColliderShape("sedan");
    expect(busShape.halfLengthM).toBeCloseTo(5.15, 3);
    expect(busShape.halfWidthM).toBeCloseTo(1.25, 3);
    expect(sedanShape.halfLengthM).toBeCloseTo(2.3, 3);
    expect(sedanShape.halfWidthM).toBeCloseTo(0.9, 3);
    expect(busShape.halfLengthM).toBeGreaterThan(sedanShape.halfLengthM);
    expect(busShape.halfWidthM).toBeGreaterThan(sedanShape.halfWidthM);

    const { world, npcTraffic, vehicle, targetNpc } = await createPhysicsFixture(8);
    expect(targetNpc).toBeDefined();

    const result = runCollisionScenario(world, npcTraffic, vehicle, targetNpc.x + 3.5, targetNpc.z);
    expect(result.event).toBeNull();
    expect(npcTraffic.consumePlayerCollisionEvent()).toBeNull();

    npcTraffic.dispose();
  });

  it("衝突した NPC はプレイヤーが直前で塞いでいる間は停止・ハザード維持し、退避後に復帰走行することを保証する", async () => {
    const { world, npcTraffic, vehicle, targetNpc } = await createPhysicsFixture(8);
    const result = runCollisionScenario(world, npcTraffic, vehicle, targetNpc.x, targetNpc.z);
    expect(result.event).not.toBeNull();
    const hitId = result.event!.agentIndex;
    const hitBeforeHold = npcTraffic.getActiveAgentPoses().find((p) => p.id === hitId)!;
    const holdStartX = hitBeforeHold.x;
    const holdStartZ = hitBeforeHold.z;

    const dt = 1 / 60;
    // プレイヤーが NPC 直前で停車して塞いだまま 3.5 秒経過
    for (let step = 0; step < 210; step++) {
      const p = vehicle.rigidBody.translation();
      const v = vehicle.rigidBody.linvel();
      npcTraffic.syncPhysicsSubstep(1.0);
      vehicle.update(dt, { throttle: 0, brake: 1, steer: 0, handbrake: true });
      world.step();
      npcTraffic.recordPlayerPhysicsContacts(vehicle.collider, { x: v.x, y: v.y, z: v.z });
      npcTraffic.update({
        dt,
        playerPos: new THREE.Vector3(p.x, p.y, p.z),
        headlightsOn: false,
        nightFactor: 0,
      });
    }

    const hitDuringHold = npcTraffic.getActiveAgentPoses().find((p) => p.id === hitId)!;
    expect(hitDuringHold.speedMps).toBe(0);
    expect(hitDuringHold.turnSignal).toBe("hazard");
    expect(Math.hypot(hitDuringHold.x - holdStartX, hitDuringHold.z - holdStartZ)).toBeLessThan(
      0.1,
    );

    // プレイヤーを 30m 先へ退避させ 3.5 秒経過
    const farPos = new THREE.Vector3(holdStartX, 0.622, holdStartZ + 30);
    vehicle.resetPosition(farPos, 0);
    for (let step = 0; step < 210; step++) {
      const v = vehicle.rigidBody.linvel();
      npcTraffic.syncPhysicsSubstep(1.0);
      vehicle.update(dt, { throttle: 0, brake: 1, steer: 0, handbrake: true });
      world.step();
      npcTraffic.recordPlayerPhysicsContacts(vehicle.collider, { x: v.x, y: v.y, z: v.z });
      npcTraffic.update({
        dt,
        playerPos: farPos,
        headlightsOn: false,
        nightFactor: 0,
      });
    }

    const hitAfterResume = npcTraffic.getActiveAgentPoses().find((p) => p.id === hitId)!;
    expect(hitAfterResume.isCollisionStopped).toBe(false);
    expect(hitAfterResume.turnSignal).not.toBe("hazard");
    expect(hitAfterResume.speedMps).toBeGreaterThan(0);

    npcTraffic.dispose();
  });

  it("clearAllAgents で全 NPC コライダーが無効化され、dispose で Rapier 剛体が完全削除されることを保証する", async () => {
    const { world, npcTraffic } = await createPhysicsFixture(8);
    const handles = npcTraffic.getPhysicsColliderHandles();
    expect(handles).toHaveLength(8);
    const bodyCountBeforeDispose = world.bodies.len();

    npcTraffic.clearAllAgents();
    for (const h of handles) {
      const col = world.getCollider(h);
      expect(col).toBeDefined();
      expect(col!.isEnabled()).toBe(false);
    }

    npcTraffic.dispose();
    expect(world.bodies.len()).toBe(bodyCountBeforeDispose - 8);
  });

  it("実 Rapier 衝突の直後に DrivingTrafficRuleEngine が collision (npc) 違反を発火することを保証する", async () => {
    const { world, graph, npcTraffic, vehicle, targetNpc } = await createPhysicsFixture(8);
    const ruleIndex = new SpatialRoadRuleIndex(graph, []);
    const ruleEngine = new DrivingTrafficRuleEngine(ruleIndex, true);
    // 初期 2 秒グレース期間を消化
    for (let i = 0; i < 45; i++) {
      ruleEngine.update({
        dt: 0.05,
        enabled: true,
        position: { x: 0, z: 0 },
        headingRad: 0,
        speedKmh: 0,
        gear: "D 1",
        turnSignal: "off",
        longitudinalG: 0,
        lateralG: 0,
      });
    }

    const result = runCollisionScenario(world, npcTraffic, vehicle, targetNpc.x, targetNpc.z);
    expect(result.event).not.toBeNull();

    const p = vehicle.rigidBody.translation();
    const state = vehicle.getState();
    const ruleRes = ruleEngine.update({
      dt: 0.05,
      enabled: true,
      position: { x: p.x, z: p.z },
      headingRad: state.headingAngle,
      speedKmh: Math.max(state.speedKmh, 20),
      gear: state.gear,
      turnSignal: "off",
      longitudinalG: state.longitudinalG ?? 0,
      lateralG: state.lateralG ?? 0,
      checkNpcProximity: (x, z, yaw) => npcTraffic.checkPlayerProximity(x, z, yaw),
    });

    expect(ruleRes.triggeredViolation?.ruleId).toBe("collision");
    expect(ruleRes.snapshot.score).toBeLessThan(100);

    npcTraffic.dispose();
  });
});
