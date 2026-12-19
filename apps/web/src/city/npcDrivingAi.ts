import type { LaneArrowType, LaneCenterlineSample } from "../roads/lanes/laneSchema";
import type { RoadSurfaceCondition } from "../types";
import type { NpcVehicleKind } from "./npcTrafficSystem";

export interface RoadSurfaceAiScale {
  readonly speedScale: number;
  readonly comfortDecelScale: number;
  readonly lateralAccelScale: number;
  readonly headwayScale: number;
}

/**
 * 路面状態（乾燥 / 湿潤 / 水たまり）別の自律運転安全係数。
 * 摩擦低下時に車速・許容横G・減速度を控えめにし、車頭時間を広げることで停止線オーバーやスリップを防ぐ。
 */
export const ROAD_SURFACE_AI_SCALES: Record<RoadSurfaceCondition, RoadSurfaceAiScale> = {
  dry: { speedScale: 1.0, comfortDecelScale: 1.0, lateralAccelScale: 1.0, headwayScale: 1.0 },
  wet: { speedScale: 0.9, comfortDecelScale: 0.78, lateralAccelScale: 0.78, headwayScale: 1.18 },
  puddle: {
    speedScale: 0.78,
    comfortDecelScale: 0.62,
    lateralAccelScale: 0.6,
    headwayScale: 1.35,
  },
};

export type NpcTurnManeuver = "straight" | "left" | "right" | "uturn";
export type NpcTurnSignalMode = "off" | "left" | "right" | "hazard";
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

export interface NpcColliderShape {
  readonly halfWidthM: number;
  readonly halfHeightM: number;
  readonly halfLengthM: number;
  readonly centerYOffsetM: number;
}

/**
 * 車種別寸法から Rapier 直方体コライダー寸法と接地クリアランス付き中心高さオフセットを算出する。
 * 路面クリアランス 0.25m を確保しつつ、プレイヤーシャシー高さ帯 (`y ∈ [0.48, 1.24]m`) と確実に重なる。
 */
export function resolveNpcColliderShape(kind: NpcVehicleKind): NpcColliderShape {
  const dims = resolveNpcVehicleDimensions(kind);
  const bottomClearanceM = 0.25;
  const halfHeightM = Math.max(0.55, (dims.heightM - bottomClearanceM) * 0.5);
  return {
    halfWidthM: dims.halfWidthM,
    halfHeightM,
    halfLengthM: dims.halfLengthM,
    centerYOffsetM: bottomClearanceM + halfHeightM,
  };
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
  // Why <= 0.96: 旧値（最大 1.08）は制限速度超過を起こすため全車種で法定速度未満に収める
  const baseCruise = isVan ? 0.8 : isTaxi ? 0.85 : 0.82;
  const cruiseSpan = isVan ? 0.1 : isTaxi ? 0.1 : 0.12;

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
 * 車線サンプル列の各頂点における符号付き 2D 曲率 (rad/m) を事前計算する。
 * Three.js 右手系 (`yaw = atan2(tx, tz)`) では左カーブ = 正、右カーブ = 負。
 */
export function computeSignedEdgeCurvatureProfile(
  samples: ReadonlyArray<LaneCenterlineSample>,
): Float32Array {
  const n = samples.length;
  const curvatures = new Float32Array(n);
  if (n < 3) {
    return curvatures;
  }

  for (let i = 1; i < n - 1; i++) {
    const prev = samples[i - 1];
    const next = samples[i + 1];
    const ds = Math.max(0.5, next.s - prev.s);
    const angleDiff = normalizeAngleDelta(
      Math.atan2(prev.tx, prev.tz),
      Math.atan2(next.tx, next.tz),
    );
    const rawKappa = angleDiff / ds;
    const clampedKappa = Number.isFinite(rawKappa) ? Math.max(-0.25, Math.min(0.25, rawKappa)) : 0;
    curvatures[i] = clampedKappa;
    if (i === 1) {
      curvatures[0] = clampedKappa * 0.5;
    }
    if (i === n - 2) {
      curvatures[n - 1] = clampedKappa * 0.5;
    }
  }
  return curvatures;
}

export interface PredictiveTtcConflictResult {
  readonly hasConflict: boolean;
  readonly ttcSec: number;
  readonly minSeparationM: number;
  readonly recommendedBrakeMps2: number;
  readonly isEmergencyAeb: boolean;
}

/**
 * 等速直線予測による 2D 衝突余裕時間 (TTC) および AEB 推奨減速度を算出する。
 * 交差点内の直交横断車や割り込み車との T ボーン衝突を未然回避する。
 */
export function computePredictiveTtcConflict(params: {
  egoX: number;
  egoZ: number;
  egoYaw: number;
  egoSpeedMps: number;
  egoHalfLengthM: number;
  egoHalfWidthM: number;
  targetX: number;
  targetZ: number;
  targetYaw: number;
  targetSpeedMps: number;
  targetHalfLengthM: number;
  targetHalfWidthM: number;
  maxBrakeMps2: number;
  horizonSec?: number;
}): PredictiveTtcConflictResult {
  const {
    egoX,
    egoZ,
    egoYaw,
    egoSpeedMps,
    egoHalfLengthM,
    egoHalfWidthM,
    targetX,
    targetZ,
    targetYaw,
    targetSpeedMps,
    targetHalfLengthM,
    targetHalfWidthM,
    maxBrakeMps2,
    horizonSec = 2.6,
  } = params;

  const noConflict: PredictiveTtcConflictResult = {
    hasConflict: false,
    ttcSec: Infinity,
    minSeparationM: Infinity,
    recommendedBrakeMps2: 0,
    isEmergencyAeb: false,
  };

  const egoFwdX = Math.sin(egoYaw);
  const egoFwdZ = Math.cos(egoYaw);
  const egoRightX = egoFwdZ;
  const egoRightZ = -egoFwdX;

  const targetFwdX = Math.sin(targetYaw);
  const targetFwdZ = Math.cos(targetYaw);
  const targetRightX = targetFwdZ;
  const targetRightZ = -targetFwdX;

  const r0x = targetX - egoX;
  const r0z = targetZ - egoZ;
  const fwd0 = r0x * egoFwdX + r0z * egoFwdZ;

  const targetHalfExtentAlongFwd =
    Math.abs(targetFwdX * egoFwdX + targetFwdZ * egoFwdZ) * targetHalfLengthM +
    Math.abs(targetRightX * egoFwdX + targetRightZ * egoFwdZ) * targetHalfWidthM;
  const targetHalfExtentAlongRight =
    Math.abs(targetFwdX * egoRightX + targetFwdZ * egoRightZ) * targetHalfLengthM +
    Math.abs(targetRightX * egoRightX + targetRightZ * egoRightZ) * targetHalfWidthM;

  const padLongM = 0.65;
  const padLatM = 0.55;
  const combinedLong = egoHalfLengthM + targetHalfExtentAlongFwd + padLongM;
  const combinedLat = egoHalfWidthM + targetHalfExtentAlongRight + padLatM;

  // 停車・微速時でも発進直後に前方横断車へ突っ込まないよう仮想クリープ速度と停車状態の双方で予測する
  const isEgoNearlyStopped = egoSpeedMps <= 0.3;
  if (isEgoNearlyStopped) {
    const isTargetNearlyStopped = targetSpeedMps <= 0.4;
    const isTargetBehindEgo = fwd0 < -(egoHalfLengthM + targetHalfLengthM);
    if (isTargetNearlyStopped || isTargetBehindEgo) {
      return noConflict;
    }

    const vx2Stop = targetFwdX * targetSpeedMps;
    const vz2Stop = targetFwdZ * targetSpeedMps;
    const probeSpeeds = [0, 2.2];
    const probeMaxFwd = egoHalfLengthM + targetHalfExtentAlongFwd + 4.5;
    let stopFound = false;
    let stopBestT = Infinity;
    let stopBestSep = Infinity;

    for (let sIdx = 0; sIdx < probeSpeeds.length; sIdx++) {
      const egoProbeSpeed = probeSpeeds[sIdx];
      const probeVx = vx2Stop - egoFwdX * egoProbeSpeed;
      const probeVz = vz2Stop - egoFwdZ * egoProbeSpeed;
      for (let t = 0; t <= 1.801; t += 0.3) {
        const dx = r0x + probeVx * t;
        const dz = r0z + probeVz * t;
        const fwd = dx * egoFwdX + dz * egoFwdZ;
        const lat = Math.abs(dx * egoRightX + dz * egoRightZ);
        const entersImmediateFrontPath = fwd >= -0.2 && fwd <= probeMaxFwd && lat < combinedLat;
        if (!entersImmediateFrontPath) {
          continue;
        }
        const actualSep = Math.max(
          Math.abs(fwd) - (egoHalfLengthM + targetHalfExtentAlongFwd),
          lat - (egoHalfWidthM + targetHalfExtentAlongRight),
        );
        if (
          !stopFound ||
          t < stopBestT ||
          (Math.abs(t - stopBestT) < 0.05 && actualSep < stopBestSep)
        ) {
          stopFound = true;
          stopBestT = t;
          stopBestSep = actualSep;
        }
      }
    }

    if (!stopFound) {
      return noConflict;
    }
    return {
      hasConflict: true,
      ttcSec: stopBestT,
      minSeparationM: stopBestSep,
      recommendedBrakeMps2: -Math.abs(maxBrakeMps2),
      isEmergencyAeb: true,
    };
  }

  const vx1 = egoFwdX * egoSpeedMps;
  const vz1 = egoFwdZ * egoSpeedMps;
  const vx2 = targetFwdX * targetSpeedMps;
  const vz2 = targetFwdZ * targetSpeedMps;

  const vrx = vx2 - vx1;
  const vrz = vz2 - vz1;
  const vrSq = vrx * vrx + vrz * vrz;
  const tStar =
    vrSq > 1e-4 ? Math.max(0, Math.min(horizonSec, -(r0x * vrx + r0z * vrz) / vrSq)) : 0;

  const fwdAtTStar = (r0x + vrx * tStar) * egoFwdX + (r0z + vrz * tStar) * egoFwdZ;
  if (fwd0 < -(egoHalfLengthM + targetHalfLengthM) && fwdAtTStar < 0) {
    return noConflict;
  }

  const probeTimes = [0, Math.min(tStar, 0.4), tStar];
  let bestT = Infinity;
  let bestMinSep = Infinity;
  let found = false;

  for (let i = 0; i < probeTimes.length; i++) {
    const t = probeTimes[i];
    const dx = r0x + vrx * t;
    const dz = r0z + vrz * t;
    const fwd = dx * egoFwdX + dz * egoFwdZ;
    if (fwd <= -egoHalfLengthM * 0.4) {
      continue;
    }
    const lat = Math.abs(dx * egoRightX + dz * egoRightZ);
    const sepLong = Math.abs(fwd) - combinedLong;
    const sepLat = lat - combinedLat;
    if (sepLong < 0 && sepLat < 0) {
      const actualSep = Math.max(
        Math.abs(fwd) - (egoHalfLengthM + targetHalfExtentAlongFwd),
        lat - (egoHalfWidthM + targetHalfExtentAlongRight),
      );
      if (!found || t < bestT || (Math.abs(t - bestT) < 0.05 && actualSep < bestMinSep)) {
        found = true;
        bestT = t;
        bestMinSep = actualSep;
      }
    }
  }

  if (!found) {
    return noConflict;
  }

  const isEmergencyAeb = bestT <= 1.25 || bestMinSep <= 0.35;
  const absMaxBrake = Math.abs(maxBrakeMps2);
  const stopDist = Math.max(1.5, egoSpeedMps * Math.max(0.35, bestT - 0.35));
  const recommendedBrakeMps2 = isEmergencyAeb
    ? -absMaxBrake
    : Math.max(-absMaxBrake, Math.min(-0.9, -(egoSpeedMps * egoSpeedMps) / (2 * stopDist)));

  return {
    hasConflict: true,
    ttcSec: bestT,
    minSeparationM: bestMinSep,
    recommendedBrakeMps2,
    isEmergencyAeb,
  };
}

/**
 * Pure Pursuit × Stanley 横偏差制御 × 曲率フィードフォワードのハイブリッド操舵入力 (`[-1, 1]`, 左負/右正) を算出する。
 */
export function computeHybridPathSteer(params: {
  posX: number;
  posZ: number;
  headingRad: number;
  speedMps: number;
  speedKmh: number;
  targetX: number;
  targetZ: number;
  closestX: number;
  closestZ: number;
  pathTx: number;
  pathTz: number;
  pathCurvatureRadPerM: number;
  wheelbaseM: number;
  maxSteerAngleRad?: number;
}): number {
  const {
    posX,
    posZ,
    headingRad,
    speedMps,
    speedKmh,
    targetX,
    targetZ,
    closestX,
    closestZ,
    pathTx,
    pathTz,
    pathCurvatureRadPerM,
    wheelbaseM,
    maxSteerAngleRad = 0.52,
  } = params;

  const tLen = Math.hypot(pathTx, pathTz);
  const nTx = tLen > 1e-5 ? pathTx / tLen : Math.sin(headingRad);
  const nTz = tLen > 1e-5 ? pathTz / tLen : Math.cos(headingRad);

  // leftNormal2D(tx, tz) = (+tz, -tx): 正 = 車線中心より左側 → 右操舵 (負の wheelSteerRad)
  const crossTrackError = (posX - closestX) * nTz + (posZ - closestZ) * -nTx;
  const headingError = normalizeAngleDelta(headingRad, Math.atan2(nTx, nTz));

  const dx = targetX - posX;
  const dz = targetZ - posZ;
  const dist = Math.hypot(dx, dz);
  const rawAlpha = dist >= 0.1 ? normalizeAngleDelta(headingRad, Math.atan2(dx, dz)) : 0;
  const effectiveAlpha =
    Math.abs(rawAlpha) > Math.PI * 0.5 ? Math.sign(rawAlpha) * (Math.PI * 0.5) : rawAlpha;
  const ppWheel = Math.atan2(2.0 * wheelbaseM * Math.sin(effectiveAlpha), Math.max(3.5, dist));

  const stanleyRaw =
    headingError + Math.atan2(-1.15 * crossTrackError, Math.max(0, speedMps) + 2.8);
  const stanleyWheel = Math.max(-maxSteerAngleRad, Math.min(maxSteerAngleRad, stanleyRaw));
  const ffWheel = Math.max(-0.35, Math.min(0.35, Math.atan(wheelbaseM * pathCurvatureRadPerM)));

  let stanleyWeight = Math.max(0.25, Math.min(0.65, 0.25 + (Math.max(0, speedKmh) / 55.0) * 0.45));
  if (Math.abs(crossTrackError) > 2.2 || Math.abs(rawAlpha) > 0.6) {
    stanleyWeight *= 0.45;
  }
  const wheelSteerRad =
    ppWheel * (1.0 - stanleyWeight) + (stanleyWheel + ffWheel * 0.65) * stanleyWeight;

  const speedRatio = Math.min(Math.max(0, speedKmh) / 140.0, 1.0);
  const effectiveMaxSteer = Math.max(0.18, maxSteerAngleRad * (1.0 - speedRatio * 0.58));
  // VehiclePhysics 規約: input.steer < 0 で左旋回 (+Y 回転 = +wheelSteerRad)
  return Math.max(-1.0, Math.min(1.0, -wheelSteerRad / effectiveMaxSteer));
}

/**
 * 停止線・信号手前への連続減速包絡線（路面摩擦係数考慮・段差ゼロ）による目標加速度 [m/s²] を算出する。
 */
export function computeSmoothStopApproachAccel(
  speedMps: number,
  desiredCruiseMps: number,
  distToStopLineM: number,
  profile: NpcDriverProfile,
  roadSurface: RoadSurfaceCondition = "dry",
): number {
  const surface = ROAD_SURFACE_AI_SCALES[roadSurface];
  const comfortDecel = Math.max(0.8, profile.comfortDecelMps2 * surface.comfortDecelScale);
  const absMaxBrake = Math.abs(profile.maxBrakeMps2);
  const stopMarginM = 1.4;

  if (distToStopLineM <= stopMarginM) {
    return speedMps > 0.12 ? -Math.min(absMaxBrake, 4.8 * surface.comfortDecelScale) : -1.5;
  }

  const remainingToMargin = Math.max(0.05, distToStopLineM - stopMarginM);
  const envelopeSpeed = Math.sqrt(2.0 * (comfortDecel * 0.85) * remainingToMargin);
  const boundedSpeed = Math.min(desiredCruiseMps, envelopeSpeed);
  if (speedMps <= boundedSpeed) {
    return computeIdmAcceleration(speedMps, boundedSpeed, Infinity, 0, profile);
  }
  const reqDecel =
    -(speedMps * speedMps - envelopeSpeed * envelopeSpeed) / Math.max(0.8, 2.0 * remainingToMargin);
  return Math.max(-absMaxBrake, Math.min(-0.6, reqDecel));
}

/**
 * 登降坂時の重力勾配成分を補償した目標加速度 [m/s²] を算出する。
 * `VehiclePhysics`: `pitchAngleRad > 0` = 上り坂（機首上げ）、`< 0` = 下り坂。
 */
export function computeGradeCompensatedAccel(
  desiredAccelMps2: number,
  pitchAngleRad: number,
): number {
  const clampedPitch = Math.max(
    -0.25,
    Math.min(0.25, Number.isFinite(pitchAngleRad) ? pitchAngleRad : 0),
  );
  return desiredAccelMps2 + 9.81 * Math.sin(clampedPitch);
}

/**
 * 縦方向加速度の急変（ジャーク）を抑制して乗り心地を滑らかにする（緊急 AEB / 信号・一時停止時は高速立ち下げ）。
 */
export function applyLongitudinalJerkLimit(
  prevAccel: number,
  targetAccel: number,
  dt: number,
  isEmergency: boolean,
  isUrgentStop = false,
): number {
  if (dt <= 0) {
    return targetAccel;
  }
  const maxUpStep = 4.5 * dt;
  // Why 16.0 for urgent stop: 信号の黄赤変化や一時停止線接近時に通常 5.5 m/s^3 のままだと制動立ち上がりが 1.2s 以上遅れて停止線を越えるため
  const maxDownRate = isEmergency ? 22.0 : isUrgentStop ? 16.0 : 5.5;
  const maxDownStep = maxDownRate * dt;
  const delta = targetAccel - prevAccel;
  if (delta > maxUpStep) {
    return prevAccel + maxUpStep;
  }
  if (delta < -maxDownStep) {
    return prevAccel - maxDownStep;
  }
  return targetAccel;
}

export interface TransitionCandidateLike {
  readonly edgeIndex: number;
  readonly turnKind: NpcTurnManeuver;
  readonly allowedByArrow: boolean;
}

/**
 * 2ホップ先読み（行き止まり回避・路線バス幹線優先・直進バイアス）で交差点の次進行車線を選定する。
 */
export function selectBestTransitionWithLookahead<T extends TransitionCandidateLike>(params: {
  transitions: ReadonlyArray<T>;
  getOutgoingCount: (edgeIdx: number) => number;
  getEdgeLength: (edgeIdx: number) => number;
  preferStraightBias?: number;
  isBus?: boolean;
  rand01: () => number;
}): T | null {
  const {
    transitions,
    getOutgoingCount,
    getEdgeLength,
    preferStraightBias = 0.65,
    isBus = false,
    rand01,
  } = params;
  if (transitions.length === 0) {
    return null;
  }

  const allowed = transitions.filter((t) => t.allowedByArrow);
  let pool: ReadonlyArray<T> = allowed.length > 0 ? allowed : transitions;

  // 行き止まりを避け、次エッジが存在する連続ルートを優先
  const continuous = pool.filter((t) => getOutgoingCount(t.edgeIndex) > 0);
  if (continuous.length > 0) {
    pool = continuous;
  }

  if (isBus && pool.length > 1) {
    const busPreferred = pool.filter(
      (t) =>
        (t.turnKind === "straight" || getEdgeLength(t.edgeIndex) >= 32.0) && t.turnKind !== "uturn",
    );
    if (busPreferred.length > 0) {
      pool = busPreferred;
    }
  }

  const straightPool = pool.filter((t) => t.turnKind === "straight");
  if (
    straightPool.length > 0 &&
    pool.length > straightPool.length &&
    rand01() < preferStraightBias
  ) {
    return straightPool[Math.floor(rand01() * straightPool.length)]!;
  }

  return pool[Math.floor(rand01() * pool.length)]!;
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
 * 交差点遷移時のウインカー推奨方向（左折・右折・Uターン=右・34°以上の斜め分岐対応）を返す。
 */
export function computeRecommendedTurnSignalForTransition(
  fromTx: number,
  fromTz: number,
  toTx: number,
  toTz: number,
  turnKind: NpcTurnManeuver,
): "off" | "left" | "right" {
  if (turnKind === "left") {
    return "left";
  }
  // 日本の左側通行では U ターン（転回）も右折合図を用いる
  if (turnKind === "right" || turnKind === "uturn") {
    return "right";
  }
  const fLen = Math.hypot(fromTx, fromTz);
  const tLen = Math.hypot(toTx, toTz);
  if (fLen <= 1e-5 || tLen <= 1e-5) {
    return "off";
  }
  const angleDelta = normalizeAngleDelta(
    Math.atan2(fromTx / fLen, fromTz / fLen),
    Math.atan2(toTx / tLen, toTz / tLen),
  );
  // DrivingTrafficRuleEngine の 50° 判定より十分手前から合図して斜め分岐の合図不履行を防ぐ
  const obliqueSignalThresholdRad = (34 * Math.PI) / 180;
  if (Math.abs(angleDelta) >= obliqueSignalThresholdRad) {
    return angleDelta > 0 ? "left" : "right";
  }
  return "off";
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
 * `remainingToStopLineM` は符号付き距離（正 = 停止線手前、0以下 = 停止線越え）。
 */
export function evaluateSignalDecision(
  aspect: string,
  isScramble: boolean,
  turn: NpcTurnManeuver,
  speedMps: number,
  remainingToStopLineM: number,
  hasArrowUnit = true,
  isRightTurnCapableLane = true,
): NpcSignalDecision {
  // Why 停止線手前や微速では絶対に "commit" しないか:
  // 旧実装の remainingToStopLineM <= 1.2 ? "commit" : "stop" では停止線前で減速した NPC が
  // ブレーキを解除して赤信号へ飛び出してしまうため、既通過かつ高速時のみクリア走行を許可する。
  const isAlreadyPastStopLineAtSpeed = remainingToStopLineM <= -0.5 && speedMps >= 4.5;

  if (isScramble && aspect === "red") {
    return isAlreadyPastStopLineAtSpeed ? "commit" : "stop";
  }

  if (aspect === "green") {
    return "go";
  }

  if (aspect === "red_right_arrow") {
    const canTurnRightOnArrow = turn === "right" && hasArrowUnit && isRightTurnCapableLane;
    if (canTurnRightOnArrow) {
      return "go";
    }
    return isAlreadyPastStopLineAtSpeed ? "commit" : "stop";
  }

  if (aspect === "yellow") {
    const isSlowOrStopped = speedMps < 4.0;
    if (isSlowOrStopped) {
      return "stop";
    }
    const safeStopDist = (speedMps * speedMps) / (2 * 4.2);
    return remainingToStopLineM < safeStopDist ? "commit" : "stop";
  }

  return isAlreadyPastStopLineAtSpeed ? "commit" : "stop";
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
