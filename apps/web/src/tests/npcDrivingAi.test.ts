import { describe, expect, it } from "vitest";
import {
  buildJunctionBezierCurve,
  classifyTurnManeuver,
  computeCurvatureSpeedLimit,
  computeEdgeCurvatureProfile,
  computeIdmAcceleration,
  computeSmoothstep01,
  computeStopLineIdmAcceleration,
  createNpcDriverProfile,
  dampAngle,
  evaluateJunctionBezierPose,
  evaluateLaneChangeSafety,
  evaluateSignalDecision,
  isTurnAllowedByLaneArrow,
  normalizeAngleDelta,
  resolveNpcVehicleDimensions,
} from "../city/npcDrivingAi";
import type { LaneCenterlineSample } from "../roads/lanes/laneSchema";

describe("npcDrivingAi", () => {
  it("resolves realistic physical dimensions ordered bus > van > taxi/sedan", () => {
    const sedan = resolveNpcVehicleDimensions("sedan");
    const taxi = resolveNpcVehicleDimensions("taxi");
    const van = resolveNpcVehicleDimensions("van");
    const busToei = resolveNpcVehicleDimensions("bus_toei");
    const busTokyu = resolveNpcVehicleDimensions("bus_tokyu");

    expect(busToei).toEqual(busTokyu);
    expect(busToei.halfLengthM).toBeGreaterThan(van.halfLengthM);
    expect(van.halfLengthM).toBeGreaterThanOrEqual(sedan.halfLengthM);
    expect(taxi.heightM).toBeGreaterThan(sedan.heightM);
    expect(busToei.halfWidthM).toBeGreaterThan(sedan.halfWidthM);
  });

  it("generates deterministic driver profiles with cautious bus characteristics", () => {
    const p1 = createNpcDriverProfile(4, "sedan");
    const p2 = createNpcDriverProfile(4, "sedan");
    const busProfile = createNpcDriverProfile(4, "bus_toei");

    expect(p1).toEqual(p2);
    expect(busProfile.cruiseFactor).toBeLessThan(p1.cruiseFactor);
    expect(busProfile.timeHeadwaySec).toBeGreaterThan(p1.timeHeadwaySec);
    expect(busProfile.minGapM).toBeGreaterThan(p1.minGapM);
    expect(busProfile.maxLateralAccelMps2).toBeLessThan(p1.maxLateralAccelMps2);
  });

  it("computes IDM acceleration smoothly across free-flow, following, and emergency gap", () => {
    const profile = createNpcDriverProfile(1, "sedan");

    const freeAccel = computeIdmAcceleration(0, 12, Infinity, 0, profile);
    expect(freeAccel).toBeCloseTo(profile.maxAccelMps2, 2);

    const cruiseAccel = computeIdmAcceleration(12, 12, Infinity, 0, profile);
    expect(Math.abs(cruiseAccel)).toBeLessThan(0.05);

    const followingBrake = computeIdmAcceleration(12, 12, 6, 8, profile);
    expect(followingBrake).toBeLessThan(-1.5);

    const emergencyBrake = computeIdmAcceleration(8, 12, 0.05, 8, profile);
    expect(emergencyBrake).toBe(-profile.maxBrakeMps2);
  });

  it("computes smooth stop-line IDM deceleration before a red signal or stop line", () => {
    const profile = createNpcDriverProfile(2, "taxi");
    const farDecel = computeStopLineIdmAcceleration(11, 12, 24, profile);
    const nearDecel = computeStopLineIdmAcceleration(11, 12, 9, profile);

    expect(farDecel).toBeLessThan(0);
    expect(nearDecel).toBeLessThan(farDecel);
  });

  it("extracts road curvature profiles and bounds safe cornering speed", () => {
    const straightSamples: LaneCenterlineSample[] = Array.from({ length: 6 }, (_, i) => ({
      x: 0,
      y: 0,
      z: i * 5,
      s: i * 5,
      tx: 0,
      tz: 1,
      width: 3.4,
    }));
    const straightKappa = computeEdgeCurvatureProfile(straightSamples);
    expect(Math.max(...straightKappa)).toBe(0);
    expect(computeCurvatureSpeedLimit(0, 3.0)).toBe(Infinity);

    // 半径 18m の 90 度カーブ
    const radius = 18;
    const curveSamples: LaneCenterlineSample[] = Array.from({ length: 7 }, (_, i) => {
      const theta = (i / 6) * (Math.PI / 2);
      const tx = Math.cos(theta);
      const tz = -Math.sin(theta);
      return {
        x: Math.sin(theta) * radius,
        y: 0,
        z: Math.cos(theta) * radius,
        s: theta * radius,
        tx,
        tz,
        width: 3.4,
      };
    });
    const curveKappa = computeEdgeCurvatureProfile(curveSamples);
    const maxK = Math.max(...curveKappa);
    expect(maxK).toBeGreaterThan(0.04);
    const speedCap = computeCurvatureSpeedLimit(maxK, 3.0);
    expect(speedCap).toBeGreaterThan(4.2);
    expect(speedCap).toBeLessThan(10.0);
  });

  it("classifies left, right, straight, and uturn in Three.js (+X East, +Z South) coordinates", () => {
    // 進行方向: 南 (+Z: tx=0, tz=1) -> 左折時は東 (+X: tx=1, tz=0)、右折時は西 (-X: tx=-1, tz=0)
    expect(classifyTurnManeuver(0, 1, 0, 1)).toBe("straight");
    expect(classifyTurnManeuver(0, 1, 1, 0)).toBe("left");
    expect(classifyTurnManeuver(0, 1, -1, 0)).toBe("right");
    expect(classifyTurnManeuver(0, 1, 0, -1)).toBe("uturn");

    // 進行方向: 北 (-Z: tx=0, tz=-1) -> 左折時は西 (-X)、右折時は東 (+X)
    expect(classifyTurnManeuver(0, -1, -1, 0)).toBe("left");
    expect(classifyTurnManeuver(0, -1, 1, 0)).toBe("right");
  });

  it("enforces Japanese LaneArrowType permissions and forbids U-turns", () => {
    expect(isTurnAllowedByLaneArrow("straight", "straight")).toBe(true);
    expect(isTurnAllowedByLaneArrow("straight", "right")).toBe(false);
    expect(isTurnAllowedByLaneArrow("left", "left")).toBe(true);
    expect(isTurnAllowedByLaneArrow("left", "straight")).toBe(false);
    expect(isTurnAllowedByLaneArrow("right", "right")).toBe(true);
    expect(isTurnAllowedByLaneArrow("right", "left")).toBe(false);
    expect(isTurnAllowedByLaneArrow("straight-left", "left")).toBe(true);
    expect(isTurnAllowedByLaneArrow("straight-left", "right")).toBe(false);
    expect(isTurnAllowedByLaneArrow("straight-right", "right")).toBe(true);
    expect(isTurnAllowedByLaneArrow("straight-right", "left")).toBe(false);
    expect(isTurnAllowedByLaneArrow("left-right", "straight")).toBe(false);
    expect(isTurnAllowedByLaneArrow("straight-left-right", "left")).toBe(true);
    expect(isTurnAllowedByLaneArrow("straight-left-right", "uturn")).toBe(false);
  });

  it("evaluates green, red, red_right_arrow, yellow dilemma zone, and scramble signals", () => {
    expect(evaluateSignalDecision("green", false, "straight", 10, 12)).toBe("go");
    expect(evaluateSignalDecision("red", false, "straight", 8, 12)).toBe("stop");
    expect(evaluateSignalDecision("red", false, "straight", 8, 0.8)).toBe("commit");

    // 赤＋右折青矢印: 右折車のみ進行許可、直進・左折は停止
    expect(evaluateSignalDecision("red_right_arrow", false, "right", 0, 5)).toBe("go");
    expect(evaluateSignalDecision("red_right_arrow", false, "straight", 5, 10)).toBe("stop");
    expect(evaluateSignalDecision("red_right_arrow", false, "left", 5, 10)).toBe("stop");

    // 黄色ジレンマゾーン: 手前で余裕があれば停止、停止線直前かつ高速なら通過
    expect(evaluateSignalDecision("yellow", false, "straight", 8, 18)).toBe("stop");
    expect(evaluateSignalDecision("yellow", false, "straight", 13, 4)).toBe("commit");

    // スクランブル全赤
    expect(evaluateSignalDecision("red", true, "right", 4, 8)).toBe("stop");
  });

  it("constructs arc-length parameterized cubic Bezier junction turns with smooth tangents", () => {
    // (+Z 南向き終端 (3.5, 0, -10)) から (+X 東向き始端 (10, 0, -3.5)) への左折
    const curve = buildJunctionBezierCurve({
      startX: 3.5,
      startY: 0,
      startZ: -10,
      startTx: 0,
      startTz: 1,
      endX: 10,
      endY: 0,
      endZ: -3.5,
      endTx: 1,
      endTz: 0,
      turnKind: "left",
    });

    const chord = Math.hypot(10 - 3.5, -3.5 - -10);
    expect(curve.totalLength).toBeGreaterThan(chord * 0.99);

    const startPose = evaluateJunctionBezierPose(curve, 0);
    const midPose = evaluateJunctionBezierPose(curve, curve.totalLength * 0.5);
    const endPose = evaluateJunctionBezierPose(curve, curve.totalLength);

    expect(startPose.x).toBeCloseTo(3.5, 2);
    expect(startPose.z).toBeCloseTo(-10, 2);
    expect(startPose.tz).toBeGreaterThan(0.9);

    expect(endPose.x).toBeCloseTo(10, 2);
    expect(endPose.z).toBeCloseTo(-3.5, 2);
    expect(endPose.tx).toBeGreaterThan(0.9);

    // 弧の中点が直線ショートカットではなく内側へ滑らかに膨らんでいること
    expect(midPose.x).toBeGreaterThan(3.5);
    expect(midPose.x).toBeLessThan(10);
    expect(midPose.z).toBeGreaterThan(-10);
    expect(midPose.z).toBeLessThan(-3.5);
  });

  it("normalizes and exponentially damps yaw angles cleanly across the +-PI seam", () => {
    const wrappedDelta = normalizeAngleDelta(Math.PI - 0.1, -Math.PI + 0.1);
    expect(wrappedDelta).toBeCloseTo(0.2, 5);

    const damped = dampAngle(Math.PI - 0.1, -Math.PI + 0.1, 12.0, 0.05);
    expect(damped).toBeGreaterThan(Math.PI - 0.1);
    expect(computeSmoothstep01(-1)).toBe(0);
    expect(computeSmoothstep01(0.5)).toBeCloseTo(0.5, 5);
    expect(computeSmoothstep01(2)).toBe(1);
  });

  it("validates MOBIL lane-change safety gaps against target front and rear vehicles", () => {
    const profile = createNpcDriverProfile(7, "sedan");

    expect(evaluateLaneChangeSafety(10, 30, 12, 30, 8, profile)).toBe(true);
    // ターゲット車線の前方車間不足
    expect(evaluateLaneChangeSafety(10, 4.0, 4, 30, 8, profile)).toBe(false);
    // 後方から高速接近する車がいる場合は割込禁止
    expect(evaluateLaneChangeSafety(6, 35, 12, 8.0, 16, profile)).toBe(false);
  });
});
