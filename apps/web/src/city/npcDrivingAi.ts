import type { LaneArrowType, LaneCenterlineSample } from "../roads/lanes/laneSchema";
import type { NpcVehicleKind } from "./npcTrafficSystem";

export type NpcTurnManeuver = "straight" | "left" | "right" | "uturn";
export type NpcTurnSignalMode = "off" | "left" | "right";
export type NpcSignalDecision = "go" | "stop" | "commit";

export interface NpcVehicleDimensions {
  readonly halfLengthM: number;
  readonly halfWidthM: number;
  readonly heightM: number;
}

export interface NpcDriverProfile {
  readonly cruiseFactor: number;
  readonly timeHeadwaySec: number;
  readonly minGapM: number;
  readonly maxAccelMps2: number;
  readonly comfortDecelMps2: number;
  readonly maxBrakeMps2: number;
  readonly maxLateralAccelMps2: number;
  readonly politeness: number;
  readonly laneChangeThresholdMps2: number;
  readonly stopSignHoldSec: number;
  readonly turnSpeedMps: number;
}

export interface JunctionBezierCurve {
  readonly p0x: number;
  readonly p0y: number;
  readonly p0z: number;
  readonly p1x: number;
  readonly p1y: number;
  readonly p1z: number;
  readonly p2x: number;
  readonly p2y: number;
  readonly p2z: number;
  readonly p3x: number;
  readonly p3y: number;
  readonly p3z: number;
  readonly arcTable: Float32Array;
  readonly totalLength: number;
  readonly turnKind: NpcTurnManeuver;
}

export interface BezierSamplePose {
  readonly x: number;
  readonly y: number;
  readonly z: number;
  readonly yaw: number;
  readonly pitch: number;
  readonly tx: number;
  readonly tz: number;
}

/**
 * 車種別実寸バウンディング寸法（OOBB 衝突判定および車間距離制御用）。
 */
export function resolveNpcVehicleDimensions(kind: NpcVehicleKind): NpcVehicleDimensions {
  if (kind === "bus_toei" || kind === "bus_tokyu") {
    return { halfLengthM: 5.15, halfWidthM: 1.25, heightM: 3.1 };
  }
  if (kind === "van") {
    return { halfLengthM: 2.45, halfWidthM: 0.92, heightM: 1.98 };
  }
  if (kind === "taxi") {
    return { halfLengthM: 2.25, halfWidthM: 0.89, heightM: 1.68 };
  }
  return { halfLengthM: 2.3, halfWidthM: 0.9, heightM: 1.45 };
}

/**
 * 決定論的な個体差ドライバー特性（IDM + MOBIL + 旋回限界）を生成する。
 */
export function createNpcDriverProfile(agentIndex: number, kind: NpcVehicleKind): NpcDriverProfile {
  const hash01 = (offset: number): number => {
    const mixed = (((agentIndex + 17) * 2654435761) ^ ((offset + 31) * 2246822519)) >>> 0;
    return (mixed % 1000) / 1000;
  };

  const isBus = kind === "bus_toei" || kind === "bus_tokyu";
  if (isBus) {
    const r = hash01(1);
    return {
      cruiseFactor: 0.72 + r * 0.08,
      timeHeadwaySec: 1.6 + hash01(2) * 0.3,
      minGapM: 3.5,
      maxAccelMps2: 1.3 + hash01(3) * 0.3,
      comfortDecelMps2: 2.2 + hash01(4) * 0.4,
      maxBrakeMps2: 5.8,
      maxLateralAccelMps2: 2.1,
      politeness: 0.75,
      laneChangeThresholdMps2: 0.45,
      stopSignHoldSec: 1.4,
      turnSpeedMps: 4.8 + hash01(5) * 0.6,
    };
  }

  const isVan = kind === "van";
  const isTaxi = kind === "taxi";
  const rCruise = hash01(1);
  const baseCruise = isVan ? 0.84 : isTaxi ? 0.92 : 0.86;
  const cruiseSpan = isVan ? 0.16 : isTaxi ? 0.16 : 0.22;

  return {
    cruiseFactor: baseCruise + rCruise * cruiseSpan,
    timeHeadwaySec: 1.15 + hash01(2) * 0.4,
    minGapM: 2.6 + hash01(3) * 0.8,
    maxAccelMps2: (isVan ? 1.85 : 2.15) + hash01(4) * 0.55,
    comfortDecelMps2: 2.5 + hash01(5) * 0.7,
    maxBrakeMps2: 7.4,
    maxLateralAccelMps2: isVan ? 2.5 : 3.2,
    politeness: 0.25 + hash01(6) * 0.45,
    laneChangeThresholdMps2: 0.18 + hash01(7) * 0.12,
    stopSignHoldSec: 1.1 + hash01(8) * 0.45,
    turnSpeedMps: isVan ? 5.2 : 5.8 + hash01(9) * 1.1,
  };
}

/**
 * Intelligent Driver Model (IDM) による滑らかな加減速度 [m/s²] を算出する。
 */
export function computeIdmAcceleration(
  speedMps: number,
  desiredSpeedMps: number,
  netGapM: number,
  approachRateMps: number,
  profile: NpcDriverProfile,
): number {
  const a = Math.max(0.4, profile.maxAccelMps2);
  const b = Math.max(0.8, profile.comfortDecelMps2);
  const v = Math.max(0, speedMps);
  const maxBrake = -Math.abs(profile.maxBrakeMps2);

  if (netGapM <= 0.1) {
    return maxBrake;
  }

  let freeAccel: number;
  if (desiredSpeedMps <= 0.05) {
    freeAccel = v > 0.02 ? -b : 0;
  } else {
    const ratio = v / desiredSpeedMps;
    freeAccel = a * (1 - ratio * ratio * ratio * ratio);
  }

  if (!Number.isFinite(netGapM) || netGapM > 200) {
    return Math.max(maxBrake, Math.min(a, freeAccel));
  }

  const sStar =
    profile.minGapM +
    Math.max(0, v * profile.timeHeadwaySec + (v * approachRateMps) / (2 * Math.sqrt(a * b)));
  const gapTerm = sStar / Math.max(0.15, netGapM);
  const rawAccel = freeAccel - a * gapTerm * gapTerm;

  return Math.max(maxBrake, Math.min(a, rawAccel));
}

/**
 * 赤信号・一時停止線・右折譲り停止線に対する IDM 仮想先行車停止加速度 [m/s²] を算出する。
 */
export function computeStopLineIdmAcceleration(
  speedMps: number,
  desiredSpeedMps: number,
  distToStopLineM: number,
  profile: NpcDriverProfile,
): number {
  const stopProfile: NpcDriverProfile = {
    ...profile,
    minGapM: Math.min(1.4, profile.minGapM),
    timeHeadwaySec: Math.min(0.95, profile.timeHeadwaySec),
  };
  return computeIdmAcceleration(speedMps, desiredSpeedMps, distToStopLineM, speedMps, stopProfile);
}

/**
 * 車線サンプル列の各頂点における 2D 曲率 (rad/m) を事前計算する。
 */
export function computeEdgeCurvatureProfile(
  samples: ReadonlyArray<LaneCenterlineSample>,
): Float32Array {
  const n = samples.length;
  const curvatures = new Float32Array(n);
  if (n < 3) {
    return curvatures;
  }

  for (let i = 1; i < n - 1; i++) {
    const prev = samples[i - 1];
    const curr = samples[i];
    const next = samples[i + 1];
    const ds = Math.max(0.5, next.s - prev.s);
    const angleDiff = Math.abs(
      normalizeAngleDelta(Math.atan2(prev.tx, prev.tz), Math.atan2(next.tx, next.tz)),
    );
    const kappa = angleDiff / ds;
    curvatures[i] = Number.isFinite(kappa) ? kappa : 0;
    if (i === 1) {
      curvatures[0] = curvatures[i] * 0.5;
    }
    if (i === n - 2) {
      curvatures[n - 1] = curvatures[i] * 0.5;
    }
    void curr;
  }
  return curvatures;
}

/**
 * 曲率上限と許容横加速度から安全走行速度 [m/s] を算出する。
 */
export function computeCurvatureSpeedLimit(
  maxCurvatureRadPerM: number,
  maxLateralAccelMps2: number,
  minSpeedMps = 4.2,
): number {
  if (!Number.isFinite(maxCurvatureRadPerM) || maxCurvatureRadPerM <= 1e-4) {
    return Number.POSITIVE_INFINITY;
  }
  const safeLatAccel = Math.max(0.5, maxLateralAccelMps2);
  const v = Math.sqrt(safeLatAccel / maxCurvatureRadPerM);
  return Math.max(minSpeedMps, v);
}

/**
 * 進入接線と退出接線から交差点内の操舵種別（直進・左折・右折・Uターン）を分類する。
 * Three.js 右手系 (+X=東, +Z=南) において `leftNormal2D(tx, tz) = (+tz, -tx)`。
 */
export function classifyTurnManeuver(
  fromTx: number,
  fromTz: number,
  toTx: number,
  toTz: number,
): NpcTurnManeuver {
  const fLen = Math.hypot(fromTx, fromTz);
  const tLen = Math.hypot(toTx, toTz);
  if (fLen <= 1e-5 || tLen <= 1e-5) {
    return "straight";
  }
  const ftx = fromTx / fLen;
  const ftz = fromTz / fLen;
  const ttx = toTx / tLen;
  const ttz = toTz / tLen;

  const dot = ftx * ttx + ftz * ttz;
  const leftDot = ttx * ftz - ttz * ftx;

  if (dot <= -0.35) {
    return "uturn";
  }
  if (dot >= 0.72) {
    return "straight";
  }
  if (leftDot > 0.25) {
    return "left";
  }
  if (leftDot < -0.25) {
    return "right";
  }
  return "straight";
}

/**
 * 路面進行方向別通行区分矢印 (`LaneArrowType`) に基づいて遷移が許可されるか判定する。
 */
export function isTurnAllowedByLaneArrow(
  arrow: LaneArrowType | undefined,
  turn: NpcTurnManeuver,
): boolean {
  if (turn === "uturn") {
    return false;
  }
  const resolvedArrow = arrow ?? "straight-left-right";
  switch (resolvedArrow) {
    case "straight":
      return turn === "straight";
    case "left":
      return turn === "left";
    case "right":
      return turn === "right";
    case "straight-left":
      return turn === "straight" || turn === "left";
    case "straight-right":
      return turn === "straight" || turn === "right";
    case "left-right":
      return turn === "left" || turn === "right";
    case "straight-left-right":
      return true;
  }
}

/**
 * 信号現示（青・黄・赤・赤右折矢印・スクランブル）とジレンマゾーンを考慮した進行判断。
 */
export function evaluateSignalDecision(
  aspect: string,
  isScramble: boolean,
  turn: NpcTurnManeuver,
  speedMps: number,
  remainingToStopLineM: number,
): NpcSignalDecision {
  if (isScramble && aspect === "red") {
    return remainingToStopLineM <= 1.2 ? "commit" : "stop";
  }

  if (aspect === "green") {
    return "go";
  }

  if (aspect === "red_right_arrow") {
    if (turn === "right") {
      return "go";
    }
    return remainingToStopLineM <= 1.2 ? "commit" : "stop";
  }

  if (aspect === "yellow") {
    if (remainingToStopLineM <= 2.2) {
      return "commit";
    }
    const comfortableStoppingDist = (speedMps * speedMps) / (2 * 4.5);
    if (comfortableStoppingDist <= remainingToStopLineM + 1.5) {
      return "stop";
    }
    return "commit";
  }

  return remainingToStopLineM <= 1.2 ? "commit" : "stop";
}

/**
 * 交差点ギャップ間を連続曲率で結ぶ 3 次ベジェ軌道と弧長 LUT を構築する。
 */
export function buildJunctionBezierCurve(params: {
  startX: number;
  startY: number;
  startZ: number;
  startTx: number;
  startTz: number;
  endX: number;
  endY: number;
  endZ: number;
  endTx: number;
  endTz: number;
  turnKind: NpcTurnManeuver;
}): JunctionBezierCurve {
  const { startX, startY, startZ, startTx, startTz, endX, endY, endZ, endTx, endTz, turnKind } =
    params;

  const sLen = Math.max(1e-4, Math.hypot(startTx, startTz));
  const eLen = Math.max(1e-4, Math.hypot(endTx, endTz));
  const stx = startTx / sLen;
  const stz = startTz / sLen;
  const etx = endTx / eLen;
  const etz = endTz / eLen;

  const chordDist = Math.max(0.5, Math.hypot(endX - startX, endZ - startZ));
  let handleDist: number;
  if (turnKind === "left") {
    handleDist = Math.max(1.8, Math.min(18.0, chordDist * 0.38));
  } else if (turnKind === "right") {
    handleDist = Math.max(2.2, Math.min(24.0, chordDist * 0.48));
  } else {
    handleDist = Math.max(1.8, Math.min(22.0, chordDist * 0.35));
  }

  const p0x = startX;
  const p0y = startY;
  const p0z = startZ;
  const p1x = startX + stx * handleDist;
  const p1y = startY + (endY - startY) * 0.33;
  const p1z = startZ + stz * handleDist;
  const p2x = endX - etx * handleDist;
  const p2y = startY + (endY - startY) * 0.67;
  const p2z = endZ - etz * handleDist;
  const p3x = endX;
  const p3y = endY;
  const p3z = endZ;

  // 9点 LUT (8セグメント) で弧長パラメータ化
  const LUT_COUNT = 9;
  const arcTable = new Float32Array(LUT_COUNT);
  let prevX = p0x;
  let prevZ = p0z;
  let accum = 0;

  for (let i = 1; i < LUT_COUNT; i++) {
    const t = i / (LUT_COUNT - 1);
    const u = 1 - t;
    const u2 = u * u;
    const t2 = t * t;
    const b0 = u2 * u;
    const b1 = 3 * u2 * t;
    const b2 = 3 * u * t2;
    const b3 = t2 * t;

    const cx = b0 * p0x + b1 * p1x + b2 * p2x + b3 * p3x;
    const cz = b0 * p0z + b1 * p1z + b2 * p2z + b3 * p3z;
    accum += Math.hypot(cx - prevX, cz - prevZ);
    arcTable[i] = accum;
    prevX = cx;
    prevZ = cz;
  }

  const totalLength = Math.max(0.5, accum);
  if (accum < 0.5) {
    for (let i = 0; i < LUT_COUNT; i++) {
      arcTable[i] = (i / (LUT_COUNT - 1)) * totalLength;
    }
  }

  return {
    p0x,
    p0y,
    p0z,
    p1x,
    p1y,
    p1z,
    p2x,
    p2y,
    p2z,
    p3x,
    p3y,
    p3z,
    arcTable,
    totalLength,
    turnKind,
  };
}

/**
 * 交差点 3 次ベジェ軌道上の指定弧長 `arcS` における位置・方位・勾配を解析的に評価する。
 */
export function evaluateJunctionBezierPose(
  curve: JunctionBezierCurve,
  arcS: number,
): BezierSamplePose {
  const clampedS = Math.max(0, Math.min(curve.totalLength, arcS));
  const table = curve.arcTable;
  const segCount = table.length - 1;

  let lo = 0;
  for (let i = 0; i < segCount; i++) {
    if (clampedS >= table[i]) {
      lo = i;
    }
  }
  const hi = Math.min(segCount, lo + 1);
  const sLo = table[lo];
  const sHi = table[hi];
  const frac = sHi - sLo > 1e-4 ? (clampedS - sLo) / (sHi - sLo) : 0;
  const t = Math.max(0, Math.min(1, (lo + frac) / segCount));

  const u = 1 - t;
  const u2 = u * u;
  const t2 = t * t;
  const b0 = u2 * u;
  const b1 = 3 * u2 * t;
  const b2 = 3 * u * t2;
  const b3 = t2 * t;

  const x = b0 * curve.p0x + b1 * curve.p1x + b2 * curve.p2x + b3 * curve.p3x;
  const y = b0 * curve.p0y + b1 * curve.p1y + b2 * curve.p2y + b3 * curve.p3y;
  const z = b0 * curve.p0z + b1 * curve.p1z + b2 * curve.p2z + b3 * curve.p3z;

  // 解析的一階微分 B'(t)
  const dtx =
    3 * u2 * (curve.p1x - curve.p0x) +
    6 * u * t * (curve.p2x - curve.p1x) +
    3 * t2 * (curve.p3x - curve.p2x);
  const dty =
    3 * u2 * (curve.p1y - curve.p0y) +
    6 * u * t * (curve.p2y - curve.p1y) +
    3 * t2 * (curve.p3y - curve.p2y);
  const dtz =
    3 * u2 * (curve.p1z - curve.p0z) +
    6 * u * t * (curve.p2z - curve.p1z) +
    3 * t2 * (curve.p3z - curve.p2z);

  const horizLen = Math.hypot(dtx, dtz);
  const fallbackTx = curve.p3x - curve.p0x;
  const fallbackTz = curve.p3z - curve.p0z;
  const fallbackLen = Math.max(1e-4, Math.hypot(fallbackTx, fallbackTz));
  const tx = horizLen > 1e-4 ? dtx / horizLen : fallbackTx / fallbackLen;
  const tz = horizLen > 1e-4 ? dtz / horizLen : fallbackTz / fallbackLen;

  const yaw = Math.atan2(tx, tz);
  const pitch = horizLen > 1e-4 ? -Math.atan2(dty, horizLen) : 0;

  return { x, y, z, yaw, pitch, tx, tz };
}

export function computeSmoothstep01(t: number): number {
  const c = Math.max(0, Math.min(1, t));
  return c * c * (3 - 2 * c);
}

export function normalizeAngleDelta(fromRad: number, toRad: number): number {
  let delta = (toRad - fromRad) % (Math.PI * 2);
  if (delta > Math.PI) {
    delta -= Math.PI * 2;
  } else if (delta < -Math.PI) {
    delta += Math.PI * 2;
  }
  return delta;
}

export function dampAngle(
  currentRad: number,
  targetRad: number,
  sharpness: number,
  dt: number,
): number {
  if (dt <= 0) {
    return currentRad;
  }
  const factor = 1 - Math.exp(-Math.max(0.1, sharpness) * dt);
  return currentRad + normalizeAngleDelta(currentRad, targetRad) * factor;
}

/**
 * MOBIL 安全性基準（前後最小空間 + IDM 急減速回避）で車線変更が可能か判定する。
 */
export function evaluateLaneChangeSafety(
  egoSpeed: number,
  targetFrontGap: number,
  targetFrontSpeed: number,
  targetRearGap: number,
  targetRearSpeed: number,
  profile: NpcDriverProfile,
): boolean {
  const minSafeFrontGap = Math.max(5.5, egoSpeed * 0.6 + profile.minGapM);
  if (targetFrontGap < minSafeFrontGap) {
    return false;
  }

  const egoToTargetFrontAccel = computeIdmAcceleration(
    egoSpeed,
    Math.max(egoSpeed, 8),
    targetFrontGap,
    egoSpeed - targetFrontSpeed,
    profile,
  );
  if (egoToTargetFrontAccel < -3.2) {
    return false;
  }

  const minSafeRearGap = Math.max(6.5, targetRearSpeed * 0.7 + profile.minGapM);
  if (targetRearGap < minSafeRearGap) {
    return false;
  }

  const rearBrakingDecel = computeIdmAcceleration(
    targetRearSpeed,
    Math.max(targetRearSpeed, 10),
    targetRearGap,
    targetRearSpeed - egoSpeed,
    profile,
  );
  return rearBrakingDecel >= -profile.comfortDecelMps2 * 1.15;
}
