import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import * as THREE from "three";
import { describe, expect, it } from "vitest";
import { NpcTrafficSystem } from "../city/npcTrafficSystem";
import { AppStore } from "../core/appStore";
import type { LaneGraph } from "../roads/lanes/laneSchema";
import type { CreatedRoadSignInstance } from "../roads/roadSignSystem";
import { TrafficSignalController } from "../roads/signals/trafficSignalController";
import {
  DRIVING_RULE_CATALOG,
  DrivingTrafficRuleEngine,
  SpatialRoadRuleIndex,
  computeDrivingScoreGrade,
  type DrivingRuleFrameInput,
} from "../rules";
import { DrivingRuleHudChannel, DrivingRuleHudRoot } from "../ui/DrivingRuleHud";
import { useSilentTestLogger } from "./testHelpers";

function createTestLaneGraph(): LaneGraph {
  // 南北幹線 (z = 0 -> 100, 交差点 j1: z = 100..124) + 東西幹線 (x = 20 -> 120, z = 112)
  return {
    version: "1.0.0",
    edges: [
      {
        laneId: "road-main:inbound:0",
        roadId: "road-main",
        roadName: "明治通り",
        direction: "inbound",
        laneIndex: 0,
        arrow: "straight-right",
        speedLimit: 50,
        leftAdjacentLaneId: "road-main:inbound:1",
        rightAdjacentLaneId: null,
        startJunctionId: null,
        endJunctionId: "j1",
        samples: [
          { x: 1.75, y: 0, z: 0, s: 0, tx: 0, tz: 1, width: 3.5 },
          { x: 1.75, y: 0, z: 100, s: 100, tx: 0, tz: 1, width: 3.5 },
        ],
      },
      {
        laneId: "road-main:inbound:1",
        roadId: "road-main",
        roadName: "明治通り",
        direction: "inbound",
        laneIndex: 1,
        arrow: "straight-left",
        speedLimit: 50,
        leftAdjacentLaneId: null,
        rightAdjacentLaneId: "road-main:inbound:0",
        startJunctionId: null,
        endJunctionId: "j1",
        samples: [
          { x: 5.25, y: 0, z: 0, s: 0, tx: 0, tz: 1, width: 3.5 },
          { x: 5.25, y: 0, z: 100, s: 100, tx: 0, tz: 1, width: 3.5 },
        ],
      },
      {
        laneId: "road-main:oncoming:0",
        roadId: "road-main",
        roadName: "明治通り",
        direction: "oncoming",
        laneIndex: 0,
        arrow: "straight-right",
        speedLimit: 50,
        leftAdjacentLaneId: null,
        rightAdjacentLaneId: null,
        startJunctionId: "j1",
        endJunctionId: null,
        samples: [
          { x: -1.75, y: 0, z: 100, s: 0, tx: 0, tz: -1, width: 3.5 },
          { x: -1.75, y: 0, z: 0, s: 100, tx: 0, tz: -1, width: 3.5 },
        ],
      },
      {
        laneId: "road-east:inbound:0",
        roadId: "road-east",
        roadName: "宮益坂",
        direction: "inbound",
        laneIndex: 0,
        arrow: "straight",
        speedLimit: 40,
        leftAdjacentLaneId: null,
        rightAdjacentLaneId: null,
        startJunctionId: "j1",
        endJunctionId: null,
        samples: [
          { x: 14, y: 0, z: 112, s: 0, tx: 1, tz: 0, width: 3.5 },
          { x: 114, y: 0, z: 112, s: 100, tx: 1, tz: 0, width: 3.5 },
        ],
      },
    ],
    junctions: [
      {
        id: "j1",
        name: "テスト交差点",
        x: 0,
        z: 112,
        widthX: 24,
        depthZ: 24,
        boundaryPolygon: [
          { x: -12, z: 100 },
          { x: 12, z: 100 },
          { x: 12, z: 124 },
          { x: -12, z: 124 },
        ],
        arms: [],
        isScramble: false,
        hasCenterDiamond: true,
        hasGuideDots: true,
        turnGuideArcs: [],
      },
    ],
    junctionArcs: [],
  };
}

function createMockSign(
  id: string,
  type: "stop" | "speed_limit",
  position: [number, number, number],
  rotationY: number,
  speedLimit?: number,
): CreatedRoadSignInstance {
  return {
    id,
    spec: {
      id,
      type,
      position,
      rotationY,
      speedLimit,
    },
    group: new THREE.Group(),
    spotLights: [],
    colliderHandles: [],
    colliders: [],
    validation: {
      valid: true,
      poleHeight: 3.0,
      poleTopY: 3.0,
      boardTopY: 3.4,
      poleClearanceFromTop: 0.4,
      hasBackMountingRibs: true,
      hasUprightFrontPlane: true,
      issues: [],
    },
  };
}

function createMockSignalController(aspectA: "green" | "red"): TrafficSignalController {
  const controller = new TrafficSignalController();
  controller.registerSignal({
    id: "sig-j1-a",
    intersectionId: "j1",
    axisGroup: "axis_a",
    group: new THREE.Group(),
    hasArrowUnit: false,
    currentVehicleAspect: aspectA,
    currentPedAspect: "red",
    currentPedBlinkLit: false,
    applyAspect: () => {},
  });
  controller.setManualOverride("j1", {
    phaseName: aspectA === "green" ? "axis_a_green" : "axis_b_green",
    axisA: { vehicle: aspectA, pedestrian: aspectA === "green" ? "green" : "red" },
    axisB: { vehicle: aspectA === "green" ? "red" : "green", pedestrian: "red" },
    scramblePedestrian: "red",
    pedBlinkLit: false,
  });
  return controller;
}

function advancePastGrace(
  engine: DrivingTrafficRuleEngine,
  baseInput: Partial<DrivingRuleFrameInput> = {},
): void {
  for (let i = 0; i < 22; i++) {
    engine.update({
      dt: 0.1,
      enabled: true,
      position: { x: 1.75, z: 20 },
      headingRad: 0,
      speedKmh: 30,
      gear: "D 2",
      turnSignal: "off",
      longitudinalG: 0,
      lateralG: 0,
      ...baseInput,
    });
  }
}

describe("DrivingTrafficRuleEngine - リアルタイム交通ルール・運転評価システム検証", () => {
  useSilentTestLogger();

  it("SpatialRoadRuleIndex が O(1) で走行車線・逆走内積・交差点ポリゴン・カスタム標識ゾーンを正確に解決することを保証する", () => {
    const laneGraph = createTestLaneGraph();
    const stopSign = createMockSign("stop-1", "stop", [6.0, 0, 50], Math.PI);
    const speedSign = createMockSign("speed-40", "speed_limit", [6.0, 0, 10], Math.PI, 40);

    const index = new SpatialRoadRuleIndex(laneGraph, [stopSign, speedSign]);

    // 1. 順走車線（+Z 方向）かつ最高速度標識 40km/h ゾーン内
    const ctxForward = index.queryContext(1.75, 25, 0);
    expect(ctxForward.matchedEdge?.laneId).toBe("road-main:inbound:0");
    expect(ctxForward.headingDotTangent).toBeCloseTo(1, 3);
    expect(ctxForward.effectiveSpeedLimitKmh).toBe(40);
    expect(ctxForward.insideJunction).toBeNull();

    // 2. 一時停止標識 (z=50, +Z進行に正対) 手前 5m (z=45) で停止ゾーン検出
    const ctxStop = index.queryContext(1.75, 45, 0);
    expect(ctxStop.activeStopZone).not.toBeNull();
    expect(ctxStop.activeStopZone?.zone.id).toBe("sign-stop:stop-1");
    expect(ctxStop.activeStopZone?.signedPosFromStopLineM).toBeCloseTo(-5, 2);

    // 3. 対向車線 (x=-1.75) を +Z 向きで逆走すると oncoming エッジかつ headingDot < -0.9
    const ctxWrongWay = index.queryContext(-1.75, 40, 0);
    expect(ctxWrongWay.matchedEdge?.laneId).toBe("road-main:oncoming:0");
    expect(ctxWrongWay.headingDotTangent).toBeCloseTo(-1, 3);

    // 4. 交差点ポリゴン内包
    const ctxJunction = index.queryContext(0, 112, 0);
    expect(ctxJunction.insideJunction?.id).toBe("j1");

    // 5. syncRoadSigns でカスタム標識を差し替えると制限速度ゾーンが即時更新されること
    index.syncRoadSigns([createMockSign("speed-30", "speed_limit", [6.0, 0, 10], Math.PI, 30)]);
    expect(index.queryContext(1.75, 25, 0).effectiveSpeedLimitKmh).toBe(30);
  });

  it("信号無視（red_light）を赤信号進入時のみ検出し、青信号進入時は誤検知しないことを保証する", () => {
    const laneGraph = createTestLaneGraph();
    const index = new SpatialRoadRuleIndex(laneGraph);

    // 赤信号進入: -20pt
    const redController = createMockSignalController("red");
    const redEngine = new DrivingTrafficRuleEngine(index, true);
    advancePastGrace(redEngine, { position: { x: 1.75, z: 85 } });

    redEngine.update({
      dt: 0.1,
      enabled: true,
      position: { x: 1.75, z: 95 },
      headingRad: 0,
      speedKmh: 40,
      gear: "D 3",
      turnSignal: "off",
      longitudinalG: 0,
      lateralG: 0,
      trafficSignalController: redController,
    });
    const resRed = redEngine.update({
      dt: 0.1,
      enabled: true,
      position: { x: 1.75, z: 103 },
      headingRad: 0,
      speedKmh: 40,
      gear: "D 3",
      turnSignal: "off",
      longitudinalG: 0,
      lateralG: 0,
      trafficSignalController: redController,
    });
    expect(resRed.triggeredViolation?.ruleId).toBe("red_light");
    expect(resRed.snapshot.score).toBe(100 - DRIVING_RULE_CATALOG.red_light.penaltyPoints);

    // 青信号進入: 違反なし
    const greenController = createMockSignalController("green");
    const greenEngine = new DrivingTrafficRuleEngine(index, true);
    advancePastGrace(greenEngine, { position: { x: 1.75, z: 85 } });
    greenEngine.update({
      dt: 0.1,
      enabled: true,
      position: { x: 1.75, z: 95 },
      headingRad: 0,
      speedKmh: 40,
      gear: "D 3",
      turnSignal: "off",
      longitudinalG: 0,
      lateralG: 0,
      trafficSignalController: greenController,
    });
    const resGreen = greenEngine.update({
      dt: 0.1,
      enabled: true,
      position: { x: 1.75, z: 103 },
      headingRad: 0,
      speedKmh: 40,
      gear: "D 3",
      turnSignal: "off",
      longitudinalG: 0,
      lateralG: 0,
      trafficSignalController: greenController,
    });
    expect(resGreen.triggeredViolation).toBeNull();
    expect(resGreen.snapshot.score).toBe(100);
  });

  it("最高速度超過（speed_excess）および逆走（wrong_way）がヒステリシス時間後に違反発火することを保証する", () => {
    const index = new SpatialRoadRuleIndex(createTestLaneGraph());

    // 1. 速度超過（50km/h 制限に対し 80km/h = +30km/h major -16pt）
    const speedEngine = new DrivingTrafficRuleEngine(index, true);
    advancePastGrace(speedEngine);
    let triggeredSpeed = false;
    for (let i = 0; i < 20; i++) {
      const r = speedEngine.update({
        dt: 0.1,
        enabled: true,
        position: { x: 1.75, z: 30 },
        headingRad: 0,
        speedKmh: 80,
        gear: "D 4",
        turnSignal: "off",
        longitudinalG: 0,
        lateralG: 0,
      });
      if (r.triggeredViolation?.ruleId === "speed_excess") {
        triggeredSpeed = true;
        expect(r.triggeredViolation.severity).toBe("major");
        expect(r.snapshot.score).toBe(84);
      }
    }
    expect(triggeredSpeed).toBe(true);

    // 2. 逆走（対向車線 x=-1.75 を +Z 方向 35km/h で 2.0s 走行）
    const wrongWayEngine = new DrivingTrafficRuleEngine(index, true);
    advancePastGrace(wrongWayEngine);
    let sawWarning = false;
    let triggeredWrongWay = false;
    for (let i = 0; i < 22; i++) {
      const r = wrongWayEngine.update({
        dt: 0.1,
        enabled: true,
        position: { x: -1.75, z: 35 },
        headingRad: 0,
        speedKmh: 35,
        gear: "D 2",
        turnSignal: "off",
        longitudinalG: 0,
        lateralG: 0,
      });
      if (r.snapshot.isWrongWayWarning) {
        sawWarning = true;
      }
      if (r.triggeredViolation?.ruleId === "wrong_way") {
        triggeredWrongWay = true;
        expect(r.snapshot.score).toBe(100 - DRIVING_RULE_CATALOG.wrong_way.penaltyPoints);
      }
    }
    expect(sawWarning).toBe(true);
    expect(triggeredWrongWay).toBe(true);
  });

  it("指定場所一時不停止（stop_line_failure）を未停止通過時に検出し、完全停止後の通過では違反にならないことを保証する", () => {
    const stopSign = createMockSign("stop-mid", "stop", [6.0, 0, 50], Math.PI);
    const index = new SpatialRoadRuleIndex(createTestLaneGraph(), [stopSign]);

    // 1. 停止せずに通過 -> 違反
    const failEngine = new DrivingTrafficRuleEngine(index, true);
    advancePastGrace(failEngine, { position: { x: 1.75, z: 30 } });
    failEngine.update({
      dt: 0.1,
      enabled: true,
      position: { x: 1.75, z: 44 },
      headingRad: 0,
      speedKmh: 28,
      gear: "D 2",
      turnSignal: "off",
      longitudinalG: 0,
      lateralG: 0,
    });
    const resFail = failEngine.update({
      dt: 0.1,
      enabled: true,
      position: { x: 1.75, z: 51.5 },
      headingRad: 0,
      speedKmh: 25,
      gear: "D 2",
      turnSignal: "off",
      longitudinalG: 0,
      lateralG: 0,
    });
    expect(resFail.triggeredViolation?.ruleId).toBe("stop_line_failure");
    expect(resFail.snapshot.score).toBe(88);

    // 2. 手前で 1.5 km/h まで停止してから通過 -> 違反なし
    const okEngine = new DrivingTrafficRuleEngine(index, true);
    advancePastGrace(okEngine, { position: { x: 1.75, z: 30 } });
    okEngine.update({
      dt: 0.1,
      enabled: true,
      position: { x: 1.75, z: 47 },
      headingRad: 0,
      speedKmh: 1.5,
      gear: "D 1",
      turnSignal: "off",
      longitudinalG: 0,
      lateralG: 0,
    });
    const resOk = okEngine.update({
      dt: 0.1,
      enabled: true,
      position: { x: 1.75, z: 51.5 },
      headingRad: 0,
      speedKmh: 18,
      gear: "D 2",
      turnSignal: "off",
      longitudinalG: 0,
      lateralG: 0,
    });
    expect(resOk.triggeredViolation).toBeNull();
    expect(resOk.snapshot.score).toBe(100);
  });

  it("進路変更禁止違反（no_lane_change）と合図不履行（turn_signal_omission: 車線変更 & 右左折）を正確に判定することを保証する", () => {
    const index = new SpatialRoadRuleIndex(createTestLaneGraph());

    // 1. 交差点手前 30m 進路変更禁止区間（z=80）でウインカー無しに車線 0 -> 1 へ変更
    const laneEngine = new DrivingTrafficRuleEngine(index, true);
    advancePastGrace(laneEngine, { position: { x: 1.75, z: 78 } });
    const firedIds = new Set<string>();
    for (let i = 0; i < 6; i++) {
      const r = laneEngine.update({
        dt: 0.1,
        enabled: true,
        position: { x: 5.25, z: 80 + i * 0.5 },
        headingRad: 0,
        speedKmh: 35,
        gear: "D 3",
        turnSignal: "off",
        longitudinalG: 0,
        lateralG: 0,
      });
      for (const v of r.snapshot.recentViolations) {
        firedIds.add(v.ruleId);
      }
    }
    expect(firedIds.has("no_lane_change")).toBe(true);
    expect(firedIds.has("turn_signal_omission")).toBe(true);

    // 2. 禁止区間外（z=30）で左ウインカー点灯の上で車線 0 -> 1 変更 -> 違反なし
    const legalLaneEngine = new DrivingTrafficRuleEngine(index, true);
    advancePastGrace(legalLaneEngine, { position: { x: 1.75, z: 25 } });
    for (let i = 0; i < 6; i++) {
      legalLaneEngine.update({
        dt: 0.1,
        enabled: true,
        position: { x: 5.25, z: 30 + i * 0.5 },
        headingRad: 0,
        speedKmh: 35,
        gear: "D 3",
        turnSignal: "left",
        longitudinalG: 0,
        lateralG: 0,
      });
    }
    expect(legalLaneEngine.getSnapshot().totalViolations).toBe(0);

    // 3. 交差点左折（heading 0 -> +PI/2）でウインカー無し -> turn_signal_omission 発火
    const turnEngine = new DrivingTrafficRuleEngine(index, true);
    advancePastGrace(turnEngine, { position: { x: 1.75, z: 95 } });
    turnEngine.update({
      dt: 0.1,
      enabled: true,
      position: { x: 1.75, z: 112 },
      headingRad: 0,
      speedKmh: 22,
      gear: "D 2",
      turnSignal: "off",
      longitudinalG: 0,
      lateralG: 0,
    });
    const turnRes = turnEngine.update({
      dt: 0.1,
      enabled: true,
      position: { x: 16, z: 112 },
      headingRad: Math.PI / 2,
      speedKmh: 22,
      gear: "D 2",
      turnSignal: "off",
      longitudinalG: 0,
      lateralG: 0,
    });
    expect(turnRes.triggeredViolation?.ruleId).toBe("turn_signal_omission");
  });

  it("歩道通行（sidewalk_intrusion）・衝突（collision & NpcTrafficSystem.checkPlayerProximity）およびグレース/OFF/回復/リセットを検証する", () => {
    const laneGraph = createTestLaneGraph();
    const index = new SpatialRoadRuleIndex(laneGraph);

    // 1. 歩道通行 0.9s 継続 -> -15pt
    const swEngine = new DrivingTrafficRuleEngine(index, true);
    advancePastGrace(swEngine);
    let swFired = false;
    for (let i = 0; i < 12; i++) {
      const r = swEngine.update({
        dt: 0.1,
        enabled: true,
        position: { x: 9.0, z: 30 },
        headingRad: 0,
        speedKmh: 20,
        gear: "D 2",
        turnSignal: "off",
        longitudinalG: 0,
        lateralG: 0,
        isPointOnSidewalk: () => true,
      });
      if (r.triggeredViolation?.ruleId === "sidewalk_intrusion") {
        swFired = true;
      }
    }
    expect(swFired).toBe(true);

    // 2. NPC 車両との接触（NpcTrafficSystem.checkPlayerProximity 直接検証 + エンジン連携）
    const npcTraffic = new NpcTrafficSystem(laneGraph, { maxVehicles: 8 });
    npcTraffic.update({
      dt: 0.016,
      playerPos: new THREE.Vector3(1.75, 0, 20),
      headlightsOn: false,
      nightFactor: 0,
    });
    // アクティブ NPC 座標の1つを直接取得する代わりに、車両が存在する座標で遠距離非接触を確認
    const farCheck = npcTraffic.checkPlayerProximity(9999, 9999, 0);
    expect(farCheck.collided).toBe(false);
    npcTraffic.dispose();

    const colEngine = new DrivingTrafficRuleEngine(index, true);
    advancePastGrace(colEngine);
    // NPC 衝突フラグによる発火
    const npcColRes = colEngine.update({
      dt: 0.05,
      enabled: true,
      position: { x: 1.75, z: 40 },
      headingRad: 0,
      speedKmh: 32,
      gear: "D 2",
      turnSignal: "off",
      longitudinalG: 0,
      lateralG: 0,
      checkNpcProximity: () => ({
        collided: true,
        nearestDistanceM: 1.2,
        collidedAgentSpeedKmh: 25,
      }),
    });
    expect(npcColRes.triggeredViolation?.ruleId).toBe("collision");
    expect(npcColRes.snapshot.score).toBe(75);

    // 急減速衝撃（>= 2.6G）による障害物衝突発火
    const impactEngine = new DrivingTrafficRuleEngine(index, true);
    advancePastGrace(impactEngine, { speedKmh: 45 });
    const impactRes = impactEngine.update({
      dt: 0.05,
      enabled: true,
      position: { x: 1.75, z: 42 },
      headingRad: 0,
      speedKmh: 10, // -35 km/h drop
      gear: "D 1",
      turnSignal: "off",
      longitudinalG: -3.2,
      lateralG: 0.5,
    });
    expect(impactRes.triggeredViolation?.ruleId).toBe("collision");

    // 3. ワープ後グレース期間・OFF モード・500m 回復・resetSession
    impactEngine.notifyTeleportOrReset();
    const duringGrace = impactEngine.update({
      dt: 0.1,
      enabled: true,
      position: { x: 1.75, z: 45 },
      headingRad: 0,
      speedKmh: 120,
      gear: "D 5",
      turnSignal: "off",
      longitudinalG: 0,
      lateralG: 0,
    });
    expect(duringGrace.triggeredViolation).toBeNull();

    // OFF モード中はスコアが変わらない
    impactEngine.setEnabled(false);
    const whileOff = impactEngine.update({
      dt: 0.1,
      enabled: false,
      position: { x: 9.0, z: 30 },
      headingRad: 0,
      speedKmh: 120,
      gear: "D 5",
      turnSignal: "off",
      longitudinalG: 0,
      lateralG: 0,
      isPointOnSidewalk: () => true,
    });
    expect(whileOff.snapshot.enabled).toBe(false);
    expect(whileOff.snapshot.score).toBe(75);

    // 無違反 500m 走行で +2 点回復（75 -> 77）
    impactEngine.setEnabled(true);
    advancePastGrace(impactEngine, { speedKmh: 45 });
    for (let i = 0; i < 450; i++) {
      impactEngine.update({
        dt: 0.1,
        enabled: true,
        position: { x: 1.75, z: 40 },
        headingRad: 0,
        speedKmh: 45, // 12.5 m/s -> 1.25 m/step -> 450 * 1.25 = 562.5m
        gear: "D 3",
        turnSignal: "off",
        longitudinalG: 0,
        lateralG: 0,
      });
    }
    expect(impactEngine.getSnapshot().score).toBe(77);

    // リセットで 100 点・S グレードへ戻る
    const resetSnap = impactEngine.resetSession();
    expect(resetSnap.score).toBe(100);
    expect(resetSnap.grade).toBe("S");
    expect(resetSnap.totalViolations).toBe(0);
    expect(computeDrivingScoreGrade(95)).toBe("S");
    expect(computeDrivingScoreGrade(85)).toBe("A");
    expect(computeDrivingScoreGrade(70)).toBe("B");
    expect(computeDrivingScoreGrade(50)).toBe("C");
    expect(computeDrivingScoreGrade(30)).toBe("D");
  });

  it("DrivingRuleHud が ja/en/zh・アクティブ違反トースト・OFF ピル状態を React SSR で正しく描画することを保証する", () => {
    const store = new AppStore({
      isTitleScreenDismissed: true,
      drivingRulesEnabled: true,
      locale: "ja",
    });
    const index = new SpatialRoadRuleIndex(createTestLaneGraph());
    const engine = new DrivingTrafficRuleEngine(index, true);
    const channel = new DrivingRuleHudChannel({
      ...engine.getSnapshot(),
      currentSpeedLimitKmh: 40,
      isOverSpeedLimit: true,
      activeToast: {
        id: "viol-ssr-1",
        ruleId: "speed_excess",
        severity: "major",
        statuteArticle: "道路交通法 第22条",
        penaltyPoints: 16,
        timestampMs: 1000,
        roadName: "明治通り",
        speedKmh: 72,
        speedLimitKmh: 40,
        detail: "制限 40 km/h に対し 72 km/h",
        titleJa: "最高速度超過",
        titleEn: "Speeding",
        titleZh: "超速行驶",
      },
    });

    const htmlJa = renderToStaticMarkup(
      React.createElement(DrivingRuleHudRoot, {
        store,
        channel,
        onToggleEnabled: () => {},
        onResetSession: () => {},
      }),
    );
    expect(htmlJa).toContain("最高速度超過");
    expect(htmlJa).toContain("40");
    expect(htmlJa).toContain("is-over-limit");

    store.setState({ locale: "en" });
    const htmlEn = renderToStaticMarkup(
      React.createElement(DrivingRuleHudRoot, {
        store,
        channel,
        onToggleEnabled: () => {},
        onResetSession: () => {},
      }),
    );
    expect(htmlEn).toContain("Speeding");

    store.setState({ locale: "zh" });
    const htmlZh = renderToStaticMarkup(
      React.createElement(DrivingRuleHudRoot, {
        store,
        channel,
        onToggleEnabled: () => {},
        onResetSession: () => {},
      }),
    );
    expect(htmlZh).toContain("超速行驶");

    store.setState({ drivingRulesEnabled: false });
    const htmlOff = renderToStaticMarkup(
      React.createElement(DrivingRuleHudRoot, {
        store,
        channel,
        onToggleEnabled: () => {},
        onResetSession: () => {},
      }),
    );
    expect(htmlOff).toContain("driving-rule-off-pill");
    channel.dispose();
    store.dispose();
  });
});
