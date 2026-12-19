import {
  applyLongitudinalJerkLimit,
  buildJunctionBezierCurve,
  classifyTurnManeuver,
  computeCurvatureSpeedLimit,
  computeEdgeCurvatureProfile,
  computeGradeCompensatedAccel,
  computeHybridPathSteer,
  computeIdmAcceleration,
  computePredictiveTtcConflict,
  computeRecommendedTurnSignalForTransition,
  computeSignedEdgeCurvatureProfile,
  computeSmoothStopApproachAccel,
  computeSmoothstep01,
  computeStopLineIdmAcceleration,
  evaluateJunctionBezierPose,
  evaluateLaneChangeSafety,
  evaluateSignalDecision,
  isTurnAllowedByLaneArrow,
  normalizeAngleDelta,
  ROAD_SURFACE_AI_SCALES,
  selectBestTransitionWithLookahead,
  type JunctionBezierCurve,
  type NpcDriverProfile,
  type NpcTurnManeuver,
} from "../city/npcDrivingAi";
import { CROWN_SEDAN_PHYSICS_SPEC } from "../physics/vehicle";
import type { LaneCenterlineSample, LaneGraph, LaneGraphEdge } from "../roads/lanes/laneSchema";
import type { TrafficSignalController } from "../roads/signals/trafficSignalController";
import type { SpatialRoadRuleIndex } from "../rules/spatialRoadRuleIndex";
import type { RoadSurfaceCondition, VehicleInput, VehicleState } from "../types";

export type PlayerAutopilotDrivingStyle = "eco" | "normal" | "sport";

export type PlayerAutopilotMode =
  | "cruising"
  | "following"
  | "signal_stop"
  | "stop_sign"
  | "yielding"
  | "turning"
  | "lane_change"
  | "aeb_brake"
  | "recovering";

export interface PlayerAutopilotNpcTarget {
  readonly x: number;
  readonly z: number;
  readonly yaw: number;
  readonly speedMps: number;
  readonly halfLengthM: number;
  readonly halfWidthM: number;
}

export interface PlayerAutopilotStatus {
  readonly mode: PlayerAutopilotMode;
  readonly targetSpeedKmh: number;
  readonly roadName: string;
  readonly laneId: string;
  readonly nextTurn: NpcTurnManeuver;
  readonly drivingStyle: PlayerAutopilotDrivingStyle;
  readonly lateralErrorM: number;
  readonly ttcSec: number | null;
  readonly aebActive: boolean;
  readonly gradePercent: number;
}

export interface PlayerAutopilotFrameParams {
  dt: number;
  vehicleState: VehicleState;
  trafficSignalController?: TrafficSignalController;
  npcAgents?: ReadonlyArray<PlayerAutopilotNpcTarget>;
  roadSurface?: RoadSurfaceCondition;
  spatialRuleIndex?: SpatialRoadRuleIndex;
}

export interface PlayerAutopilotOutput {
  input: VehicleInput;
  recommendedTurnSignal: "off" | "left" | "right";
  status: PlayerAutopilotStatus;
}

interface CompiledAutopilotTransition {
  readonly edgeIndex: number;
  readonly turnKind: NpcTurnManeuver;
  readonly allowedByArrow: boolean;
  readonly bridgeDist: number;
}

interface CompiledAutopilotEdge {
  readonly edge: LaneGraphEdge;
  readonly totalLength: number;
  readonly startX: number;
  readonly startY: number;
  readonly startZ: number;
  readonly startTx: number;
  readonly startTz: number;
  readonly endX: number;
  readonly endY: number;
  readonly endZ: number;
  readonly endTx: number;
  readonly endTz: number;
  readonly curvatures: Float32Array;
  readonly signedCurvatures: Float32Array;
  leftAdjacentEdgeIndex: number;
  rightAdjacentEdgeIndex: number;
  readonly hasStopSignAtEnd: boolean;
  readonly signalAxis: "axis_a" | "axis_b";
  readonly nextTransitions: CompiledAutopilotTransition[];
  oppositeReturnEdgeIndex: number;
}

const AUTOPILOT_STYLE_PROFILES: Record<PlayerAutopilotDrivingStyle, NpcDriverProfile> = {
  eco: {
    cruiseFactor: 0.86,
    timeHeadwaySec: 1.8,
    minGapM: 4.0,
    maxAccelMps2: 1.75,
    comfortDecelMps2: 2.2,
    maxBrakeMps2: 6.5,
    maxLateralAccelMps2: 2.2,
    politeness: 0.65,
    laneChangeThresholdMps2: 0.25,
    stopSignHoldSec: 1.8,
    turnSpeedMps: 4.6,
  },
  normal: {
    cruiseFactor: 0.94,
    timeHeadwaySec: 1.45,
    minGapM: 3.4,
    maxAccelMps2: 2.2,
    comfortDecelMps2: 2.6,
    maxBrakeMps2: 6.5,
    maxLateralAccelMps2: 2.6,
    politeness: 0.45,
    laneChangeThresholdMps2: 0.2,
    stopSignHoldSec: 1.6,
    turnSpeedMps: 5.2,
  },
  sport: {
    cruiseFactor: 0.98,
    timeHeadwaySec: 1.15,
    minGapM: 2.8,
    maxAccelMps2: 2.6,
    comfortDecelMps2: 3.0,
    maxBrakeMps2: 6.8,
    maxLateralAccelMps2: 3.0,
    politeness: 0.3,
    laneChangeThresholdMps2: 0.16,
    stopSignHoldSec: 1.5,
    turnSpeedMps: 5.8,
  },
};

const PLAYER_HALF_LENGTH_M = 2.36;
const PLAYER_HALF_WIDTH_M = 0.92;
const LANE_CHANGE_PRE_SIGNAL_SEC = 1.0;
const LANE_CHANGE_DURATION_SEC = 2.6;

function clamp(v: number, min: number, max: number): number {
  return Math.max(min, Math.min(max, v));
}

/**
 * Pure Pursuit 幾何学則に基づいて前輪操舵入力 `VehicleInput.steer` (`[-1, 1]`, 左負/右正) を算出する。
 *
 * Why `targetMaxSteer` の速度感応縮小を逆算するか:
 * `VehiclePhysics` は高速域で最大切れ角を `1 - min(speedKmh / 140, 1) * 0.58` 倍へ絞るため、
 * 同じ前輪実舵角を得るための正規化スティック指令を物理モデルと整合させて全速度域で安定した追従を実現する。
 */
export function computePurePursuitSteer(params: {
  posX: number;
  posZ: number;
  headingRad: number;
  targetX: number;
  targetZ: number;
  speedKmh: number;
  wheelbaseM?: number;
  maxSteerAngleRad?: number;
}): number {
  const {
    posX,
    posZ,
    headingRad,
    targetX,
    targetZ,
    speedKmh,
    wheelbaseM = CROWN_SEDAN_PHYSICS_SPEC.wheelbaseM,
    maxSteerAngleRad = 0.52,
  } = params;

  const dx = targetX - posX;
  const dz = targetZ - posZ;
  const dist = Math.hypot(dx, dz);
  if (dist < 0.1) {
    return 0;
  }

  const targetBearing = Math.atan2(dx, dz);
  const rawAlpha = normalizeAngleDelta(headingRad, targetBearing);
  // +/-90度を超える追従偏差では sin が減衰しないよう最大操舵側へ飽和させる
  const effectiveAlpha =
    Math.abs(rawAlpha) > Math.PI * 0.5 ? Math.sign(rawAlpha) * (Math.PI * 0.5) : rawAlpha;

  const safeDist = Math.max(3.5, dist);
  const wheelSteerRad = Math.atan2(2.0 * wheelbaseM * Math.sin(effectiveAlpha), safeDist);
  const speedRatio = Math.min(Math.max(0, speedKmh) / 140.0, 1.0);
  const effectiveMaxSteer = Math.max(0.18, maxSteerAngleRad * (1.0 - speedRatio * 0.58));

  // VehiclePhysics 規約: input.steer < 0 で左旋回 (+Y 回転 = +alpha)
  return clamp(-wheelSteerRad / effectiveMaxSteer, -1.0, 1.0);
}

/**
 * 目標加速度 [m/s^2] をトヨタ クラウン セダン物理コントローラー用のペダル操作に変換する。
 *
 * Why 停止保持・低速制動時に必ず `handbrake: true` にするか:
 * `VehiclePhysics.update()` は `forwardSpeed <= 0.6` で `brake > 0 && !handbrake` を受けると
 * リバースギア (`R`) へ切り替えて後退駆動してしまうため、停止時はパーキング/ホールド相当として後退誤動作を防ぐ。
 */
export function mapAutopilotAccelToPedals(
  accelMps2: number,
  forwardSpeedMps: number,
  mustHoldStop: boolean,
): { throttle: number; brake: number; handbrake: boolean } {
  if (mustHoldStop && forwardSpeedMps <= 0.65) {
    return { throttle: 0, brake: 0.4, handbrake: true };
  }

  if (accelMps2 > 0.12) {
    const throttle = clamp(accelMps2 / 2.2, 0.1, 0.85);
    return { throttle, brake: 0, handbrake: false };
  }

  if (accelMps2 < -0.22) {
    if (forwardSpeedMps > 0.65) {
      const brake = clamp(-accelMps2 / 5.5, 0.08, 0.98);
      return { throttle: 0, brake, handbrake: false };
    }
    return { throttle: 0, brake: 0.4, handbrake: true };
  }

  return { throttle: 0, brake: 0, handbrake: false };
}

/**
 * プレイヤー自車向けの自動運転コントローラー (`PlayerAutopilotController`)。
 * `LaneGraph`・`TrafficSignalController`・`NpcTrafficSystem` と連動し、
 * 法令遵守・IDM 車間制御・MOBIL 車線変更・3次ベジェ右左折・Pure Pursuit 操舵を統合実行する。
 */
export class PlayerAutopilotController {
  private readonly compiledEdges: CompiledAutopilotEdge[] = [];
  private readonly signalStateCache = new Map<
    string,
    {
      axisA: string;
      axisB: string;
      scramblePedestrian: string;
      isScramble: boolean;
      axisAHasArrow: boolean;
      axisBHasArrow: boolean;
    }
  >();

  private drivingStyle: PlayerAutopilotDrivingStyle = "normal";
  private currentEdgeIndex = -1;
  private currentArcS = 0;
  private plannedNextEdgeIndex = -1;
  private plannedTurnKind: NpcTurnManeuver = "straight";

  private inBridge = false;
  private bridgeCurve: JunctionBezierCurve | null = null;
  private bridgeS = 0;
  private bridgeNextEdgeIndex = -1;
  private bridgeTurnSignal: "off" | "left" | "right" = "off";
  private bridgeSpeedLimitKmh = 60;
  private bridgeMaxCurvature = 0;
  private postBridgeTurnSignal: "off" | "left" | "right" = "off";

  private laneChangeActive = false;
  private laneChangeFromEdgeIndex = -1;
  private laneChangeFromArcS = 0;
  private laneChangeProgress = 0;
  private laneChangeDurationSec = LANE_CHANGE_DURATION_SEC;
  private laneChangeDir: -1 | 0 | 1 = 0;
  private laneChangeCooldownSec = 0;
  private laneChangePreSignalSec = 0;
  private laneChangePendingTargetEdgeIndex = -1;
  private laneChangePendingDir: -1 | 0 | 1 = 0;
  private laneChangeHoldSignalSec = 0;
  private laneChangeHoldSignalDir: -1 | 0 | 1 = 0;

  private stopSignWaitSec = 0;
  private stopSignClearedEdgeIndex = -1;
  private readonly clearedStopZoneIds = new Set<string>();
  private activeStopZoneId: string | null = null;
  private stopZoneWaitSec = 0;
  private yieldWaitSec = 0;
  private blockedByVehicleTimerSec = 0;
  private prevAccelMps2 = 0;
  private stuckTimerSec = 0;
  private stuckReverseTimerSec = 0;
  private stuckReverseSteer = 0;
  private smoothedSteer = 0;
  private rngState = 20261218;
  private lastPosX = 0;
  private lastPosZ = 0;
  private hasLastPos = false;

  private lastStatus: PlayerAutopilotStatus = {
    mode: "cruising",
    targetSpeedKmh: 0,
    roadName: "",
    laneId: "",
    nextTurn: "straight",
    drivingStyle: "normal",
    lateralErrorM: 0,
    ttcSec: null,
    aebActive: false,
    gradePercent: 0,
  };

  constructor(laneGraph: LaneGraph) {
    this.compileLaneGraph(laneGraph);
  }

  public setDrivingStyle(style: PlayerAutopilotDrivingStyle): void {
    this.drivingStyle = style;
    this.lastStatus = { ...this.lastStatus, drivingStyle: style };
  }

  public getDrivingStyle(): PlayerAutopilotDrivingStyle {
    return this.drivingStyle;
  }

  private getActiveProfile(roadSurface: RoadSurfaceCondition): NpcDriverProfile {
    const base = AUTOPILOT_STYLE_PROFILES[this.drivingStyle];
    const scale = ROAD_SURFACE_AI_SCALES[roadSurface];
    return {
      ...base,
      timeHeadwaySec: base.timeHeadwaySec * scale.headwayScale,
      comfortDecelMps2: base.comfortDecelMps2 * scale.comfortDecelScale,
      maxLateralAccelMps2: base.maxLateralAccelMps2 * scale.lateralAccelScale,
    };
  }

  public reset(): void {
    this.currentEdgeIndex = -1;
    this.currentArcS = 0;
    this.plannedNextEdgeIndex = -1;
    this.plannedTurnKind = "straight";
    this.inBridge = false;
    this.bridgeCurve = null;
    this.bridgeS = 0;
    this.bridgeNextEdgeIndex = -1;
    this.bridgeTurnSignal = "off";
    this.bridgeSpeedLimitKmh = 60;
    this.bridgeMaxCurvature = 0;
    this.postBridgeTurnSignal = "off";
    this.laneChangeActive = false;
    this.laneChangeFromEdgeIndex = -1;
    this.laneChangeFromArcS = 0;
    this.laneChangeProgress = 0;
    this.laneChangeDir = 0;
    this.laneChangeCooldownSec = 0;
    this.laneChangePreSignalSec = 0;
    this.laneChangePendingTargetEdgeIndex = -1;
    this.laneChangePendingDir = 0;
    this.laneChangeHoldSignalSec = 0;
    this.laneChangeHoldSignalDir = 0;
    this.stopSignWaitSec = 0;
    this.stopSignClearedEdgeIndex = -1;
    this.clearedStopZoneIds.clear();
    this.activeStopZoneId = null;
    this.stopZoneWaitSec = 0;
    this.yieldWaitSec = 0;
    this.blockedByVehicleTimerSec = 0;
    this.prevAccelMps2 = 0;
    this.stuckTimerSec = 0;
    this.stuckReverseTimerSec = 0;
    this.stuckReverseSteer = 0;
    this.smoothedSteer = 0;
    this.hasLastPos = false;
    this.lastStatus = {
      mode: "cruising",
      targetSpeedKmh: 0,
      roadName: "",
      laneId: "",
      nextTurn: "straight",
      drivingStyle: this.drivingStyle,
      lateralErrorM: 0,
      ttcSec: null,
      aebActive: false,
      gradePercent: 0,
    };
  }

  public getStatus(): PlayerAutopilotStatus {
    return this.lastStatus;
  }

  private nextRand(): number {
    this.rngState = (this.rngState * 1664525 + 1013904223) >>> 0;
    return this.rngState / 0x100000000;
  }

  private compileLaneGraph(laneGraph: LaneGraph): void {
    const validEdges = laneGraph.edges.filter((edge) => {
      if (edge.samples.length < 2) return false;
      const first = edge.samples[0];
      const last = edge.samples[edge.samples.length - 1];
      return last.s - first.s >= 16.0;
    });

    const stopSignArmsByJunction = new Map<
      string,
      Array<{ roadId?: string; x: number; z: number }>
    >();
    for (const junction of laneGraph.junctions) {
      const stopArms: Array<{ roadId?: string; x: number; z: number }> = [];
      for (const arm of junction.arms) {
        if (arm.hasStopText) {
          stopArms.push({ roadId: arm.roadId, x: arm.entryPoint.x, z: arm.entryPoint.z });
        }
      }
      if (stopArms.length > 0) {
        stopSignArmsByJunction.set(junction.id, stopArms);
      }
    }

    const laneIdToEdgeIdx = new Map<string, number>();
    for (let idx = 0; idx < validEdges.length; idx++) {
      const edge = validEdges[idx];
      laneIdToEdgeIdx.set(edge.laneId, idx);
      const first = edge.samples[0];
      const last = edge.samples[edge.samples.length - 1];
      const totalLength = Math.max(1.0, last.s - first.s);
      const signalAxis: "axis_a" | "axis_b" =
        Math.abs(last.tz) >= Math.abs(last.tx) ? "axis_a" : "axis_b";

      let hasStopSignAtEnd = false;
      if (edge.endJunctionId) {
        const stopArms = stopSignArmsByJunction.get(edge.endJunctionId);
        if (stopArms) {
          for (const arm of stopArms) {
            const matchesRoad = arm.roadId !== undefined && arm.roadId === edge.roadId;
            const matchesEntry = Math.hypot(arm.x - last.x, arm.z - last.z) < 16.0;
            if (matchesRoad || matchesEntry) {
              hasStopSignAtEnd = true;
              break;
            }
          }
        }
      }

      this.compiledEdges.push({
        edge,
        totalLength,
        startX: first.x,
        startY: first.y,
        startZ: first.z,
        startTx: first.tx,
        startTz: first.tz,
        endX: last.x,
        endY: last.y,
        endZ: last.z,
        endTx: last.tx,
        endTz: last.tz,
        curvatures: computeEdgeCurvatureProfile(edge.samples),
        signedCurvatures: computeSignedEdgeCurvatureProfile(edge.samples),
        leftAdjacentEdgeIndex: -1,
        rightAdjacentEdgeIndex: -1,
        hasStopSignAtEnd,
        signalAxis,
        nextTransitions: [],
        oppositeReturnEdgeIndex: -1,
      });
    }

    for (let i = 0; i < this.compiledEdges.length; i++) {
      const ce = this.compiledEdges[i];
      if (ce.edge.leftAdjacentLaneId) {
        ce.leftAdjacentEdgeIndex = laneIdToEdgeIdx.get(ce.edge.leftAdjacentLaneId) ?? -1;
      }
      if (ce.edge.rightAdjacentLaneId) {
        ce.rightAdjacentEdgeIndex = laneIdToEdgeIdx.get(ce.edge.rightAdjacentLaneId) ?? -1;
      }
    }

    for (let i = 0; i < this.compiledEdges.length; i++) {
      const a = this.compiledEdges[i];
      let bestOppositeIdx = -1;
      let bestOppositeDist = 28.0;

      for (let j = 0; j < this.compiledEdges.length; j++) {
        if (i === j) continue;
        const b = this.compiledEdges[j];
        const dirDot = a.endTx * b.startTx + a.endTz * b.startTz;
        const dist = Math.hypot(a.endX - b.startX, a.endZ - b.startZ);

        // 行き止まり時の折り返しループ候補（同道路の逆向き車線）を控えとして記録
        if (dirDot < -0.65 && dist < bestOppositeDist) {
          bestOppositeDist = dist;
          bestOppositeIdx = j;
        }

        const sameJunction =
          a.edge.endJunctionId !== null && a.edge.endJunctionId === b.edge.startJunctionId;
        const isReachable = (sameJunction && dist < 48.0) || dist < 18.0;
        if (!isReachable || dirDot <= -0.25) {
          continue;
        }

        const turnKind = classifyTurnManeuver(a.endTx, a.endTz, b.startTx, b.startTz);
        const allowedByArrow = isTurnAllowedByLaneArrow(a.edge.arrow, turnKind);
        a.nextTransitions.push({
          edgeIndex: j,
          turnKind,
          allowedByArrow,
          bridgeDist: dist,
        });
      }

      a.oppositeReturnEdgeIndex = bestOppositeIdx;
    }
  }

  private sampleEdgePose(
    edge: LaneGraphEdge,
    arcS: number,
  ): { x: number; y: number; z: number; yaw: number; tx: number; tz: number } {
    const samples: ReadonlyArray<LaneCenterlineSample> = edge.samples;
    const first = samples[0];
    const last = samples[samples.length - 1];
    const targetS = clamp(first.s + arcS, first.s, last.s);

    let lo = 0;
    let hi = samples.length - 1;
    while (lo <= hi) {
      const mid = (lo + hi) >> 1;
      if (samples[mid].s < targetS) {
        lo = mid + 1;
      } else {
        hi = mid - 1;
      }
    }
    const i0 = Math.max(0, lo - 1);
    const i1 = Math.min(samples.length - 1, lo);
    const s0 = samples[i0];
    const s1 = samples[i1];
    const span = s1.s - s0.s;
    const r = span > 1e-4 ? (targetS - s0.s) / span : 0;

    const x = s0.x + (s1.x - s0.x) * r;
    const y = s0.y + (s1.y - s0.y) * r;
    const z = s0.z + (s1.z - s0.z) * r;
    const rawTx = s0.tx + (s1.tx - s0.tx) * r;
    const rawTz = s0.tz + (s1.tz - s0.tz) * r;
    const len = Math.max(1e-4, Math.hypot(rawTx, rawTz));
    const tx = rawTx / len;
    const tz = rawTz / len;
    return { x, y, z, yaw: Math.atan2(tx, tz), tx, tz };
  }

  private projectPointOntoEdge(
    ce: CompiledAutopilotEdge,
    posX: number,
    posZ: number,
  ): { arcS: number; distSq: number; tx: number; tz: number; closestX: number; closestZ: number } {
    const samples = ce.edge.samples;
    const firstS = samples[0].s;
    let bestDistSq = Infinity;
    let bestArcS = 0;
    let bestTx = ce.startTx;
    let bestTz = ce.startTz;
    let bestX = ce.startX;
    let bestZ = ce.startZ;

    for (let k = 0; k < samples.length - 1; k++) {
      const s0 = samples[k];
      const s1 = samples[k + 1];
      const segDx = s1.x - s0.x;
      const segDz = s1.z - s0.z;
      const segLenSq = segDx * segDx + segDz * segDz;
      const segLen = Math.sqrt(segLenSq);
      const t =
        segLenSq > 1e-5
          ? clamp(((posX - s0.x) * segDx + (posZ - s0.z) * segDz) / segLenSq, 0, 1)
          : 0;
      const cx = s0.x + segDx * t;
      const cz = s0.z + segDz * t;
      const dSq = (posX - cx) * (posX - cx) + (posZ - cz) * (posZ - cz);
      if (dSq < bestDistSq) {
        bestDistSq = dSq;
        bestArcS = s0.s - firstS + segLen * t;
        const rTx = s0.tx + (s1.tx - s0.tx) * t;
        const rTz = s0.tz + (s1.tz - s0.tz) * t;
        const nLen = Math.max(1e-4, Math.hypot(rTx, rTz));
        bestTx = rTx / nLen;
        bestTz = rTz / nLen;
        bestX = cx;
        bestZ = cz;
      }
    }

    return {
      arcS: clamp(bestArcS, 0, ce.totalLength),
      distSq: bestDistSq,
      tx: bestTx,
      tz: bestTz,
      closestX: bestX,
      closestZ: bestZ,
    };
  }

  private acquireNearestEdge(
    posX: number,
    posZ: number,
    headingRad: number,
  ): { edgeIndex: number; arcS: number; distSq: number } | null {
    if (this.compiledEdges.length === 0) {
      return null;
    }
    const fwdX = Math.sin(headingRad);
    const fwdZ = Math.cos(headingRad);

    const searchWithMinDot = (
      minHeadingDot: number,
      maxDistSq: number,
    ): { edgeIndex: number; arcS: number; distSq: number } | null => {
      let bestIdx = -1;
      let bestScore = Infinity;
      let bestArcS = 0;
      let bestDistSq = Infinity;

      for (let i = 0; i < this.compiledEdges.length; i++) {
        const ce = this.compiledEdges[i];
        const proj = this.projectPointOntoEdge(ce, posX, posZ);
        const headingDot = fwdX * proj.tx + fwdZ * proj.tz;
        if (headingDot < minHeadingDot || proj.distSq > maxDistSq) {
          continue;
        }
        // 終端残り 4m 以内で次があるエッジよりも手前/先を優先
        const endPenalty =
          ce.totalLength - proj.arcS < 3.5 && ce.nextTransitions.length > 0 ? 40 : 0;
        const score = proj.distSq + (1.0 - headingDot) * 24.0 + endPenalty;
        if (score < bestScore) {
          bestScore = score;
          bestIdx = i;
          bestArcS = proj.arcS;
          bestDistSq = proj.distSq;
        }
      }
      return bestIdx >= 0 ? { edgeIndex: bestIdx, arcS: bestArcS, distSq: bestDistSq } : null;
    };

    // 逆走防止のため順方向一致 -> 直交許容の順で探索し、どうしても見つからない場合のみ最終フォールバックを使う
    const aligned = searchWithMinDot(0.25, 60.0 * 60.0);
    if (aligned) {
      return aligned;
    }
    const orthogonal = searchWithMinDot(-0.1, 60.0 * 60.0);
    if (orthogonal) {
      return orthogonal;
    }

    let bestIdx = -1;
    let bestArcS = 0;
    let bestDistSq = Infinity;
    for (let i = 0; i < this.compiledEdges.length; i++) {
      const proj = this.projectPointOntoEdge(this.compiledEdges[i], posX, posZ);
      if (proj.distSq < bestDistSq) {
        bestDistSq = proj.distSq;
        bestIdx = i;
        bestArcS = proj.arcS;
      }
    }

    return bestIdx >= 0 ? { edgeIndex: bestIdx, arcS: bestArcS, distSq: bestDistSq } : null;
  }

  private chooseNextTransition(edgeIdx: number): CompiledAutopilotTransition | null {
    const ce = this.compiledEdges[edgeIdx];
    if (!ce) {
      return null;
    }
    const picked = selectBestTransitionWithLookahead({
      transitions: ce.nextTransitions,
      getOutgoingCount: (idx) => this.compiledEdges[idx]?.nextTransitions.length ?? 0,
      getEdgeLength: (idx) => this.compiledEdges[idx]?.totalLength ?? 0,
      preferStraightBias: 0.65,
      rand01: () => this.nextRand(),
    });
    if (picked) {
      return picked;
    }
    if (ce.oppositeReturnEdgeIndex >= 0) {
      const retEdge = this.compiledEdges[ce.oppositeReturnEdgeIndex];
      return {
        edgeIndex: ce.oppositeReturnEdgeIndex,
        turnKind: "uturn",
        allowedByArrow: true,
        bridgeDist: Math.hypot(retEdge.startX - ce.endX, retEdge.startZ - ce.endZ),
      };
    }
    return null;
  }

  private sampleSignedCurvatureAt(ce: CompiledAutopilotEdge, arcS: number): number {
    const samples = ce.edge.samples;
    if (samples.length === 0 || ce.signedCurvatures.length === 0) {
      return 0;
    }
    const targetS = clamp(samples[0].s + arcS, samples[0].s, samples[samples.length - 1].s);
    let lo = 0;
    let hi = samples.length - 1;
    while (lo <= hi) {
      const mid = (lo + hi) >> 1;
      if (samples[mid].s < targetS) {
        lo = mid + 1;
      } else {
        hi = mid - 1;
      }
    }
    return ce.signedCurvatures[clamp(lo, 0, ce.signedCurvatures.length - 1)];
  }

  private sampleBridgeSignedCurvature(curve: JunctionBezierCurve, s: number): number {
    const ds = 1.5;
    const s0 = Math.max(0, s - ds);
    const s1 = Math.min(curve.totalLength, s + ds);
    const span = Math.max(0.5, s1 - s0);
    const p0 = evaluateJunctionBezierPose(curve, s0);
    const p1 = evaluateJunctionBezierPose(curve, s1);
    return clamp(normalizeAngleDelta(p0.yaw, p1.yaw) / span, -0.25, 0.25);
  }

  private buildUpcomingTrajectorySamples(
    maxDistM = 56.0,
  ): Array<{ x: number; z: number; s: number }> {
    const pts: Array<{ x: number; z: number; s: number }> = [];
    const stepM = 4.0;
    if (this.inBridge && this.bridgeCurve) {
      const curve = this.bridgeCurve;
      const nextEdge =
        this.bridgeNextEdgeIndex >= 0 && this.bridgeNextEdgeIndex < this.compiledEdges.length
          ? this.compiledEdges[this.bridgeNextEdgeIndex]
          : null;
      for (let d = 0; d <= maxDistM; d += stepM) {
        const s = this.bridgeS + d;
        if (s <= curve.totalLength) {
          const p = evaluateJunctionBezierPose(curve, s);
          pts.push({ x: p.x, z: p.z, s: d });
        } else if (nextEdge) {
          const nS = s - curve.totalLength;
          if (nS > nextEdge.totalLength) {
            break;
          }
          const p = this.sampleEdgePose(nextEdge.edge, nS);
          pts.push({ x: p.x, z: p.z, s: d });
        } else {
          break;
        }
      }
      return pts;
    }

    if (this.currentEdgeIndex < 0 || this.currentEdgeIndex >= this.compiledEdges.length) {
      return pts;
    }
    for (let d = 0; d <= maxDistM; d += stepM) {
      const p = this.sampleLookaheadOnEdgeRoute(this.currentEdgeIndex, this.currentArcS + d);
      pts.push({ x: p.x, z: p.z, s: d });
    }
    return pts;
  }

  private isExitLaneSpillbackBlocked(
    nextEdgeIdx: number,
    npcAgents: ReadonlyArray<PlayerAutopilotNpcTarget>,
  ): boolean {
    if (nextEdgeIdx < 0 || nextEdgeIdx >= this.compiledEdges.length) {
      return false;
    }
    const nextEdge = this.compiledEdges[nextEdgeIdx];
    for (let i = 0; i < npcAgents.length; i++) {
      const npc = npcAgents[i];
      if (npc.speedMps >= 1.5) {
        continue;
      }
      const dx = npc.x - nextEdge.startX;
      const dz = npc.z - nextEdge.startZ;
      const fwd = dx * nextEdge.startTx + dz * nextEdge.startTz;
      const lat = Math.abs(dx * nextEdge.startTz - dz * nextEdge.startTx);
      if (fwd >= -1.0 && fwd <= 10.0 && lat <= PLAYER_HALF_WIDTH_M + npc.halfWidthM + 0.6) {
        return true;
      }
    }
    return false;
  }

  private hasRearObstacleForReverse(
    posX: number,
    posZ: number,
    headingRad: number,
    npcAgents: ReadonlyArray<PlayerAutopilotNpcTarget>,
  ): boolean {
    const fwdX = Math.sin(headingRad);
    const fwdZ = Math.cos(headingRad);
    const rightX = fwdZ;
    const rightZ = -fwdX;
    for (let i = 0; i < npcAgents.length; i++) {
      const npc = npcAgents[i];
      const dx = npc.x - posX;
      const dz = npc.z - posZ;
      const fwd = dx * fwdX + dz * fwdZ;
      const lat = Math.abs(dx * rightX + dz * rightZ);
      if (fwd < -0.5 && fwd > -7.0 && lat < 2.2) {
        return true;
      }
    }
    return false;
  }

  private sampleCurvatureAt(ce: CompiledAutopilotEdge, arcS: number): number {
    const samples = ce.edge.samples;
    if (samples.length === 0 || ce.curvatures.length === 0) {
      return 0;
    }
    const targetS = clamp(samples[0].s + arcS, samples[0].s, samples[samples.length - 1].s);
    let lo = 0;
    let hi = samples.length - 1;
    while (lo <= hi) {
      const mid = (lo + hi) >> 1;
      if (samples[mid].s < targetS) {
        lo = mid + 1;
      } else {
        hi = mid - 1;
      }
    }
    return ce.curvatures[clamp(lo, 0, ce.curvatures.length - 1)];
  }

  private sampleCurvatureLookaheadSpeedLimit(
    ce: CompiledAutopilotEdge,
    arcS: number,
    maxLateralAccelMps2: number,
  ): number {
    let maxKappa = this.sampleCurvatureAt(ce, arcS);
    const probes = [6.0, 14.0, 24.0, 34.0];
    for (let k = 0; k < probes.length; k++) {
      const s = arcS + probes[k];
      if (s <= ce.totalLength) {
        const kappa = this.sampleCurvatureAt(ce, s);
        if (kappa > maxKappa) {
          maxKappa = kappa;
        }
      }
    }
    return computeCurvatureSpeedLimit(maxKappa, maxLateralAccelMps2);
  }

  private projectPointOntoBezierS(curve: JunctionBezierCurve, posX: number, posZ: number): number {
    const steps = 20;
    let bestS = 0;
    let bestDistSq = Infinity;
    for (let i = 0; i <= steps; i++) {
      const probeS = (i / steps) * curve.totalLength;
      const pose = evaluateJunctionBezierPose(curve, probeS);
      const dSq = (posX - pose.x) * (posX - pose.x) + (posZ - pose.z) * (posZ - pose.z);
      if (dSq < bestDistSq) {
        bestDistSq = dSq;
        bestS = probeS;
      }
    }
    return bestS;
  }

  private sampleLookaheadOnEdgeRoute(edgeIdx: number, targetS: number): { x: number; z: number } {
    const ce = this.compiledEdges[edgeIdx];
    if (targetS <= ce.totalLength) {
      const pose = this.sampleEdgePose(ce.edge, targetS);
      return { x: pose.x, z: pose.z };
    }

    const overshoot = targetS - ce.totalLength;
    const nextIdx = this.plannedNextEdgeIndex;
    if (nextIdx >= 0 && nextIdx < this.compiledEdges.length) {
      const nextEdge = this.compiledEdges[nextIdx];
      const gapDist = Math.hypot(nextEdge.startX - ce.endX, nextEdge.startZ - ce.endZ);
      if (gapDist > 2.0) {
        const turnKind = classifyTurnManeuver(
          ce.endTx,
          ce.endTz,
          nextEdge.startTx,
          nextEdge.startTz,
        );
        const curve = buildJunctionBezierCurve({
          startX: ce.endX,
          startY: ce.endY,
          startZ: ce.endZ,
          startTx: ce.endTx,
          startTz: ce.endTz,
          endX: nextEdge.startX,
          endY: nextEdge.startY,
          endZ: nextEdge.startZ,
          endTx: nextEdge.startTx,
          endTz: nextEdge.startTz,
          turnKind,
        });
        if (overshoot <= curve.totalLength) {
          const bPose = evaluateJunctionBezierPose(curve, overshoot);
          return { x: bPose.x, z: bPose.z };
        }
        const postS = overshoot - curve.totalLength;
        const nPose = this.sampleEdgePose(nextEdge.edge, postS);
        return { x: nPose.x, z: nPose.z };
      }

      const nPose = this.sampleEdgePose(nextEdge.edge, overshoot);
      return { x: nPose.x, z: nPose.z };
    }

    return {
      x: ce.endX + ce.endTx * overshoot,
      z: ce.endZ + ce.endTz * overshoot,
    };
  }

  private findLeadNpcAhead(
    posX: number,
    posZ: number,
    headingRad: number,
    npcAgents: ReadonlyArray<PlayerAutopilotNpcTarget>,
    trajectorySamples?: ReadonlyArray<{ x: number; z: number; s: number }>,
  ): { netGapM: number; speedMps: number } | null {
    const fwdX = Math.sin(headingRad);
    const fwdZ = Math.cos(headingRad);
    const rightX = fwdZ;
    const rightZ = -fwdX;

    let bestGap = Infinity;
    let bestSpeed = 0;

    for (let i = 0; i < npcAgents.length; i++) {
      const npc = npcAgents[i];
      const dx = npc.x - posX;
      const dz = npc.z - posZ;
      const distSq = dx * dx + dz * dz;
      if (distSq > 70.0 * 70.0) {
        continue;
      }

      const corridorHalfW = PLAYER_HALF_WIDTH_M + npc.halfWidthM + 0.55;
      const npcFwdX = Math.sin(npc.yaw);
      const npcFwdZ = Math.cos(npc.yaw);
      const headingDot = fwdX * npcFwdX + fwdZ * npcFwdZ;

      const fwdProj = dx * fwdX + dz * fwdZ;
      const latOffset = Math.abs(dx * rightX + dz * rightZ);
      const matchesStraightCorridor =
        fwdProj > 0.4 &&
        fwdProj <= 68.0 &&
        latOffset <= corridorHalfW &&
        !(headingDot < -0.55 && latOffset > 1.2);

      if (matchesStraightCorridor) {
        const netGap = Math.max(0.05, fwdProj - PLAYER_HALF_LENGTH_M - npc.halfLengthM);
        if (netGap < bestGap) {
          bestGap = netGap;
          bestSpeed = Math.max(0, npc.speedMps * Math.max(0, headingDot));
        }
      }

      // 曲線・右左折先の前方軌道投影（直進コリドー外の先行車も検出）
      if (trajectorySamples && trajectorySamples.length >= 2) {
        for (let sIdx = 0; sIdx < trajectorySamples.length - 1; sIdx++) {
          const a = trajectorySamples[sIdx];
          const b = trajectorySamples[sIdx + 1];
          const segDx = b.x - a.x;
          const segDz = b.z - a.z;
          const segLenSq = segDx * segDx + segDz * segDz;
          if (segLenSq < 1e-4) {
            continue;
          }
          const t = clamp(((npc.x - a.x) * segDx + (npc.z - a.z) * segDz) / segLenSq, 0, 1);
          const px = a.x + segDx * t;
          const pz = a.z + segDz * t;
          const segDist = Math.hypot(npc.x - px, npc.z - pz);
          if (segDist > corridorHalfW) {
            continue;
          }
          const segLen = Math.sqrt(segLenSq);
          const pathTx = segDx / segLen;
          const pathTz = segDz / segLen;
          const npcAlongDot = npcFwdX * pathTx + npcFwdZ * pathTz;
          if (npcAlongDot < -0.45 && segDist > 1.1) {
            continue;
          }
          const pathArc = a.s + (b.s - a.s) * t;
          if (pathArc <= 0.4) {
            continue;
          }
          const netGap = Math.max(0.05, pathArc - PLAYER_HALF_LENGTH_M - npc.halfLengthM);
          if (netGap < bestGap) {
            bestGap = netGap;
            bestSpeed = Math.max(0, npc.speedMps * Math.max(0, npcAlongDot));
          }
          break;
        }
      }
    }

    if (!Number.isFinite(bestGap)) {
      return null;
    }
    return { netGapM: bestGap, speedMps: bestSpeed };
  }

  private evaluatePredictiveTtc(
    posX: number,
    posZ: number,
    headingRad: number,
    egoSpeedMps: number,
    npcAgents: ReadonlyArray<PlayerAutopilotNpcTarget>,
    maxBrakeMps2: number,
  ): { ttcSec: number | null; brakeAccel: number; isEmergencyAeb: boolean } {
    let minTtc = Infinity;
    let strongestBrake = 0;
    let anyAeb = false;

    for (let i = 0; i < npcAgents.length; i++) {
      const npc = npcAgents[i];
      const distSq = (npc.x - posX) * (npc.x - posX) + (npc.z - posZ) * (npc.z - posZ);
      if (distSq > 50.0 * 50.0) {
        continue;
      }
      const conflict = computePredictiveTtcConflict({
        egoX: posX,
        egoZ: posZ,
        egoYaw: headingRad,
        egoSpeedMps,
        egoHalfLengthM: PLAYER_HALF_LENGTH_M,
        egoHalfWidthM: PLAYER_HALF_WIDTH_M,
        targetX: npc.x,
        targetZ: npc.z,
        targetYaw: npc.yaw,
        targetSpeedMps: npc.speedMps,
        targetHalfLengthM: npc.halfLengthM,
        targetHalfWidthM: npc.halfWidthM,
        maxBrakeMps2,
      });
      if (!conflict.hasConflict) {
        continue;
      }
      if (conflict.ttcSec < minTtc) {
        minTtc = conflict.ttcSec;
      }
      if (conflict.recommendedBrakeMps2 < strongestBrake) {
        strongestBrake = conflict.recommendedBrakeMps2;
      }
      if (conflict.isEmergencyAeb) {
        anyAeb = true;
      }
    }

    return {
      ttcSec: Number.isFinite(minTtc) ? minTtc : null,
      brakeAccel: strongestBrake,
      isEmergencyAeb: anyAeb,
    };
  }

  private isOncomingConflictForRightTurn(
    curEdge: CompiledAutopilotEdge,
    nextEdgeIdx: number,
    npcAgents: ReadonlyArray<PlayerAutopilotNpcTarget>,
  ): boolean {
    const nextEdge =
      nextEdgeIdx >= 0 && nextEdgeIdx < this.compiledEdges.length
        ? this.compiledEdges[nextEdgeIdx]
        : null;
    const junctionX = nextEdge ? (curEdge.endX + nextEdge.startX) * 0.5 : curEdge.endX;
    const junctionZ = nextEdge ? (curEdge.endZ + nextEdge.startZ) * 0.5 : curEdge.endZ;

    let closeThreat = false;
    let approachingThreat = false;

    for (let i = 0; i < npcAgents.length; i++) {
      const npc = npcAgents[i];
      const oFwdX = Math.sin(npc.yaw);
      const oFwdZ = Math.cos(npc.yaw);
      const headingDot = curEdge.endTx * oFwdX + curEdge.endTz * oFwdZ;
      if (headingDot >= -0.45) {
        continue;
      }

      const distToJunction = Math.hypot(npc.x - junctionX, npc.z - junctionZ);
      if (distToJunction > 44.0) {
        continue;
      }

      const toJuncX = junctionX - npc.x;
      const toJuncZ = junctionZ - npc.z;
      const alongDist = toJuncX * oFwdX + toJuncZ * oFwdZ;
      if (alongDist < -2.0 || alongDist > 40.0) {
        continue;
      }

      const etaSec = alongDist / Math.max(2.0, npc.speedMps);
      if (npc.speedMps > 1.0 && etaSec < 3.8) {
        approachingThreat = true;
        if (alongDist < 24.0 || etaSec < 2.2) {
          closeThreat = true;
        }
      }
    }

    if (!approachingThreat) {
      return false;
    }
    if (this.yieldWaitSec >= 4.5 && !closeThreat) {
      return false;
    }
    return true;
  }

  private computeLaneChangeClearanceM(curEdge: CompiledAutopilotEdge, egoSpeedMps: number): number {
    // 交差点手前 30m の黄実線禁止区間を完全に避けるため、進行速度分の移動距離に加えて余裕を確保
    if (curEdge.edge.endJunctionId !== null) {
      return 38.0 + Math.max(4.0, egoSpeedMps) * LANE_CHANGE_DURATION_SEC + 6.0;
    }
    return 36.0 + Math.max(0, egoSpeedMps) * LANE_CHANGE_DURATION_SEC;
  }

  private evaluateLaneChangeTargetSafety(
    curEdge: CompiledAutopilotEdge,
    currentArcS: number,
    targetIdx: number,
    egoSpeedMps: number,
    currentLeaderGap: number,
    currentLeaderSpeed: number,
    npcAgents: ReadonlyArray<PlayerAutopilotNpcTarget>,
    profile: NpcDriverProfile,
    requireAdvantage: boolean,
  ): { targetIdx: number; projArcS: number; dir: -1 | 1 } | null {
    if (targetIdx < 0 || targetIdx >= this.compiledEdges.length) {
      return null;
    }
    const minClearance = this.computeLaneChangeClearanceM(curEdge, egoSpeedMps);
    const remainingToEnd = curEdge.totalLength - currentArcS;
    if (remainingToEnd < minClearance || currentArcS < 10.0) {
      return null;
    }

    const curPose = this.sampleEdgePose(curEdge.edge, currentArcS);
    const targetEdge = this.compiledEdges[targetIdx];
    const proj = this.projectPointOntoEdge(targetEdge, curPose.x, curPose.z);
    if (proj.arcS < 4.0 || targetEdge.totalLength - proj.arcS < minClearance) {
      return null;
    }

    const targetPose = this.sampleEdgePose(targetEdge.edge, proj.arcS);
    const dirDot = curPose.tx * targetPose.tx + curPose.tz * targetPose.tz;
    const latDist = Math.hypot(targetPose.x - curPose.x, targetPose.z - curPose.z);
    if (dirDot < 0.7 || latDist < 1.8 || latDist > 7.2) {
      return null;
    }

    let targetFrontGap = 150.0;
    let targetFrontSpeed = targetEdge.edge.speedLimit / 3.6;
    let targetRearGap = 150.0;
    let targetRearSpeed = 0.0;

    for (let j = 0; j < npcAgents.length; j++) {
      const other = npcAgents[j];
      const dx = other.x - targetPose.x;
      const dz = other.z - targetPose.z;
      const latOffset = Math.abs(dx * targetPose.tz - dz * targetPose.tx);
      if (latOffset > PLAYER_HALF_WIDTH_M + other.halfWidthM + 0.85) {
        continue;
      }
      const fwdOffset = dx * targetPose.tx + dz * targetPose.tz;
      const otherDirDot = Math.sin(other.yaw) * targetPose.tx + Math.cos(other.yaw) * targetPose.tz;
      if (otherDirDot < 0.3) {
        continue;
      }
      if (fwdOffset >= 0) {
        const net = fwdOffset - other.halfLengthM - PLAYER_HALF_LENGTH_M;
        if (net < targetFrontGap) {
          targetFrontGap = net;
          targetFrontSpeed = other.speedMps;
        }
      } else {
        const net = -fwdOffset - other.halfLengthM - PLAYER_HALF_LENGTH_M;
        if (net < targetRearGap) {
          targetRearGap = net;
          targetRearSpeed = other.speedMps;
        }
      }
    }

    const isSafe = evaluateLaneChangeSafety(
      egoSpeedMps,
      targetFrontGap,
      targetFrontSpeed,
      targetRearGap,
      targetRearSpeed,
      profile,
    );
    if (!isSafe) {
      return null;
    }

    if (requireAdvantage) {
      const hasClearAdvantage =
        targetFrontGap > currentLeaderGap + 12.0 ||
        (targetFrontGap > 20.0 && targetFrontSpeed > currentLeaderSpeed + 2.5);
      if (!hasClearAdvantage) {
        return null;
      }
    }

    const leftDot =
      (targetPose.x - curPose.x) * curPose.tz + (targetPose.z - curPose.z) * -curPose.tx;
    const dir: -1 | 1 = leftDot >= 0 ? -1 : 1;
    return { targetIdx, projArcS: proj.arcS, dir };
  }

  private tryScheduleLaneChange(
    curEdge: CompiledAutopilotEdge,
    currentArcS: number,
    egoSpeedMps: number,
    currentLeaderGap: number,
    currentLeaderSpeed: number,
    npcAgents: ReadonlyArray<PlayerAutopilotNpcTarget>,
    profile: NpcDriverProfile,
  ): boolean {
    if (
      this.inBridge ||
      this.laneChangeActive ||
      this.laneChangePendingTargetEdgeIndex >= 0 ||
      this.laneChangeCooldownSec > 0
    ) {
      return false;
    }

    const candidates = [curEdge.leftAdjacentEdgeIndex, curEdge.rightAdjacentEdgeIndex];
    for (let c = 0; c < candidates.length; c++) {
      const candidate = this.evaluateLaneChangeTargetSafety(
        curEdge,
        currentArcS,
        candidates[c],
        egoSpeedMps,
        currentLeaderGap,
        currentLeaderSpeed,
        npcAgents,
        profile,
        true,
      );
      if (!candidate) {
        continue;
      }
      // 道交法第53条: 横移動開始前にウインカーを先行点灯する
      this.laneChangePendingTargetEdgeIndex = candidate.targetIdx;
      this.laneChangePendingDir = candidate.dir;
      this.laneChangePreSignalSec = LANE_CHANGE_PRE_SIGNAL_SEC;
      this.blockedByVehicleTimerSec = 0.0;
      return true;
    }

    return false;
  }

  private estimateCurveMaxCurvature(curve: JunctionBezierCurve): number {
    const sampleCount = 9;
    let maxKappa = 0;
    const step = curve.totalLength / sampleCount;
    for (let i = 0; i < sampleCount; i++) {
      const s0 = i * step;
      const s1 = Math.min(curve.totalLength, s0 + Math.max(0.5, step));
      const p0 = evaluateJunctionBezierPose(curve, s0);
      const p1 = evaluateJunctionBezierPose(curve, s1);
      const ds = Math.max(0.5, s1 - s0);
      const kappa = Math.abs(normalizeAngleDelta(p0.yaw, p1.yaw)) / ds;
      if (kappa > maxKappa) {
        maxKappa = kappa;
      }
    }
    return maxKappa;
  }

  public computeControl(params: PlayerAutopilotFrameParams): PlayerAutopilotOutput {
    const dt = clamp(params.dt, 0.001, 0.05);
    const {
      vehicleState,
      trafficSignalController,
      npcAgents = [],
      roadSurface = "dry",
      spatialRuleIndex,
    } = params;
    const profile = this.getActiveProfile(roadSurface);
    const surfaceScale = ROAD_SURFACE_AI_SCALES[roadSurface];
    const posX = vehicleState.position.x;
    const posZ = vehicleState.position.z;
    const headingRad = vehicleState.headingAngle;
    const fwdX = Math.sin(headingRad);
    const fwdZ = Math.cos(headingRad);
    const forwardSpeedMps = vehicleState.velocity.x * fwdX + vehicleState.velocity.z * fwdZ;
    const effectiveForwardMps = Math.max(0, forwardSpeedMps);
    const gradePercent =
      Math.round(Math.sin(clamp(vehicleState.pitchAngle, -0.25, 0.25)) * 1000) / 10;

    this.laneChangeCooldownSec = Math.max(0, this.laneChangeCooldownSec - dt);

    // 信号フェーズキャッシュを更新（スクランブル歩行者青は全車両赤扱い）
    this.signalStateCache.clear();
    if (trafficSignalController) {
      const summaries = trafficSignalController.getIntersectionSummaries();
      for (let i = 0; i < summaries.length; i++) {
        const s = summaries[i];
        const summaryWithArrows = s as typeof s & {
          axisAHasArrow?: boolean;
          axisBHasArrow?: boolean;
        };
        this.signalStateCache.set(s.intersectionId, {
          axisA: s.currentState.axisA.vehicle,
          axisB: s.currentState.axisB.vehicle,
          scramblePedestrian: s.currentState.scramblePedestrian,
          isScramble: s.isScramble,
          axisAHasArrow: summaryWithArrows.axisAHasArrow ?? true,
          axisBHasArrow: summaryWithArrows.axisBHasArrow ?? true,
        });
      }
    }
    const spatialSignals = trafficSignalController?.getSpatialSignals?.() ?? [];

    if (this.compiledEdges.length === 0) {
      const fallbackOutput: PlayerAutopilotOutput = {
        input: { throttle: 0, brake: 0.4, steer: 0, handbrake: true },
        recommendedTurnSignal: "off",
        status: {
          mode: "recovering",
          targetSpeedKmh: 0,
          roadName: "",
          laneId: "",
          nextTurn: "straight",
          drivingStyle: this.drivingStyle,
          lateralErrorM: 0,
          ttcSec: null,
          aebActive: false,
          gradePercent,
        },
      };
      this.lastStatus = fallbackOutput.status;
      return fallbackOutput;
    }

    // テレポート・大きく位置が飛んだ場合は状態をクリアして再捕捉する
    if (this.hasLastPos) {
      const jumpDist = Math.hypot(posX - this.lastPosX, posZ - this.lastPosZ);
      if (jumpDist > 20.0) {
        this.reset();
      }
    }
    this.lastPosX = posX;
    this.lastPosZ = posZ;
    this.hasLastPos = true;

    // スタック時の後退脱出フェーズ（壁・縁石から意図的に R ギアで離脱）
    if (this.stuckReverseTimerSec > 0) {
      this.stuckReverseTimerSec = Math.max(0, this.stuckReverseTimerSec - dt);
      if (this.stuckReverseTimerSec === 0) {
        this.currentEdgeIndex = -1;
        this.prevAccelMps2 = 0;
      }
      this.lastStatus = {
        mode: "recovering",
        targetSpeedKmh: 0,
        roadName: this.lastStatus.roadName,
        laneId: this.lastStatus.laneId,
        nextTurn: this.plannedTurnKind,
        drivingStyle: this.drivingStyle,
        lateralErrorM: this.lastStatus.lateralErrorM,
        ttcSec: null,
        aebActive: false,
        gradePercent,
      };
      return {
        input: { throttle: 0, brake: 0.42, steer: this.stuckReverseSteer, handbrake: false },
        recommendedTurnSignal: "off",
        status: this.lastStatus,
      };
    }

    const ruleCtx = spatialRuleIndex ? spatialRuleIndex.queryContext(posX, posZ, headingRad) : null;

    let mode: PlayerAutopilotMode = "cruising";
    let targetX = posX + fwdX * 10.0;
    let targetZ = posZ + fwdZ * 10.0;
    let closestX = posX;
    let closestZ = posZ;
    let pathTx = fwdX;
    let pathTz = fwdZ;
    let pathCurvatureRadPerM = 0;
    let lateralErrorM = 0;
    let accelMps2 = 0;
    let desiredCruiseMps = 10.0;
    let mustHoldStop = false;
    let aebActive = false;
    let ttcSec: number | null = null;
    let hasStopConstraintForStuck = false;
    let leadNpcForStuck: { netGapM: number; speedMps: number } | null = null;
    let turnSignal: "off" | "left" | "right" = "off";
    let roadName = "";
    let laneId = "";
    let nextTurn: NpcTurnManeuver = "straight";

    // --- A. 交差点 3次ベジェブリッジ走行中 ---
    if (this.inBridge && this.bridgeCurve) {
      const curve = this.bridgeCurve;
      this.bridgeS = Math.max(this.bridgeS, this.projectPointOntoBezierS(curve, posX, posZ));
      const nearestPose = evaluateJunctionBezierPose(curve, this.bridgeS);
      const distFromCurve = Math.hypot(posX - nearestPose.x, posZ - nearestPose.z);

      const bridgeNextEdge =
        this.bridgeNextEdgeIndex >= 0 && this.bridgeNextEdgeIndex < this.compiledEdges.length
          ? this.compiledEdges[this.bridgeNextEdgeIndex]
          : null;
      const distToNextStart = bridgeNextEdge
        ? Math.hypot(posX - bridgeNextEdge.startX, posZ - bridgeNextEdge.startZ)
        : Infinity;

      const isBridgeComplete = this.bridgeS >= curve.totalLength - 1.2 || distToNextStart < 4.5;
      if (isBridgeComplete && bridgeNextEdge) {
        this.postBridgeTurnSignal =
          ruleCtx?.insideJunction !== null && ruleCtx?.insideJunction !== undefined
            ? this.bridgeTurnSignal
            : "off";
        this.inBridge = false;
        this.bridgeCurve = null;
        this.currentEdgeIndex = this.bridgeNextEdgeIndex;
        const proj = this.projectPointOntoEdge(bridgeNextEdge, posX, posZ);
        this.currentArcS = proj.arcS;
        this.stopSignWaitSec = 0;
        this.stopSignClearedEdgeIndex = -1;
        this.yieldWaitSec = 0;
        const nextPlanned = this.chooseNextTransition(this.currentEdgeIndex);
        this.plannedNextEdgeIndex = nextPlanned ? nextPlanned.edgeIndex : -1;
        this.plannedTurnKind = nextPlanned ? nextPlanned.turnKind : "straight";
      } else if (distFromCurve > 12.0) {
        this.postBridgeTurnSignal = "off";
        this.inBridge = false;
        this.bridgeCurve = null;
        this.currentEdgeIndex = -1;
      } else {
        mode = "turning";
        const effectiveBridgeLimitKmh = Math.min(
          this.bridgeSpeedLimitKmh,
          bridgeNextEdge?.edge.speedLimit ?? Infinity,
          ruleCtx?.effectiveSpeedLimitKmh ?? Infinity,
        );
        const bridgeLegalMps = Math.max(
          2.5,
          ((effectiveBridgeLimitKmh - 0.5) / 3.6) * surfaceScale.speedScale,
        );
        const bridgeCurveCap = computeCurvatureSpeedLimit(
          this.bridgeMaxCurvature,
          profile.maxLateralAccelMps2,
        );
        const turnSpeedCap =
          curve.turnKind === "left" || curve.turnKind === "right" || curve.turnKind === "uturn"
            ? profile.turnSpeedMps * surfaceScale.speedScale
            : 10.5 * surfaceScale.speedScale;
        desiredCruiseMps = Math.max(2.5, Math.min(turnSpeedCap, bridgeLegalMps, bridgeCurveCap));

        closestX = nearestPose.x;
        closestZ = nearestPose.z;
        pathTx = nearestPose.tx;
        pathTz = nearestPose.tz;
        pathCurvatureRadPerM = this.sampleBridgeSignedCurvature(curve, this.bridgeS);
        lateralErrorM = (posX - closestX) * pathTz + (posZ - closestZ) * -pathTx;

        const lookaheadDist = clamp(4.8 + effectiveForwardMps * 0.38, 4.8, 10.5);
        const targetS = this.bridgeS + lookaheadDist;
        if (targetS <= curve.totalLength || !bridgeNextEdge) {
          const lookPose = evaluateJunctionBezierPose(curve, Math.min(curve.totalLength, targetS));
          targetX = lookPose.x;
          targetZ = lookPose.z;
        } else {
          const nPose = this.sampleEdgePose(bridgeNextEdge.edge, targetS - curve.totalLength);
          targetX = nPose.x;
          targetZ = nPose.z;
        }

        accelMps2 = computeIdmAcceleration(
          effectiveForwardMps,
          desiredCruiseMps,
          Infinity,
          0,
          profile,
        );
        const bridgeLegalCapMps = (effectiveBridgeLimitKmh - 0.5) / 3.6;
        if (effectiveForwardMps > bridgeLegalCapMps) {
          const overMps = effectiveForwardMps - bridgeLegalCapMps;
          accelMps2 = Math.min(accelMps2, -clamp(overMps * 2.0, 0.8, 4.5));
        }

        const trajSamples = this.buildUpcomingTrajectorySamples(44.0);
        const leadNpc = this.findLeadNpcAhead(posX, posZ, headingRad, npcAgents, trajSamples);
        leadNpcForStuck = leadNpc;
        if (leadNpc) {
          const npcAccel = computeIdmAcceleration(
            effectiveForwardMps,
            desiredCruiseMps,
            leadNpc.netGapM,
            effectiveForwardMps - leadNpc.speedMps,
            profile,
          );
          if (npcAccel < accelMps2) {
            accelMps2 = npcAccel;
            mode = "following";
            if (leadNpc.netGapM < 5.0) {
              mustHoldStop = true;
            }
          }
        }

        const ttcCheck = this.evaluatePredictiveTtc(
          posX,
          posZ,
          headingRad,
          effectiveForwardMps,
          npcAgents,
          profile.maxBrakeMps2,
        );
        ttcSec = ttcCheck.ttcSec;
        if (ttcCheck.ttcSec !== null && ttcCheck.brakeAccel < accelMps2) {
          accelMps2 = ttcCheck.brakeAccel;
          if (ttcCheck.isEmergencyAeb) {
            aebActive = true;
            mode = "aeb_brake";
            mustHoldStop = effectiveForwardMps <= 1.2 || (ttcSec !== null && ttcSec <= 0.7);
          }
        }

        turnSignal = this.bridgeTurnSignal;
        roadName = bridgeNextEdge?.edge.roadName ?? "";
        laneId = bridgeNextEdge?.edge.laneId ?? "";
        nextTurn = curve.turnKind;
      }
    }

    // --- B. 通常車線追従 / 車線変更 / 交差点手前判定 ---
    if (!this.inBridge) {
      let needReacquire =
        this.currentEdgeIndex < 0 || this.currentEdgeIndex >= this.compiledEdges.length;
      if (!needReacquire) {
        const curCe = this.compiledEdges[this.currentEdgeIndex];
        const proj = this.projectPointOntoEdge(curCe, posX, posZ);
        this.currentArcS = proj.arcS;
        if (proj.distSq > 7.5 * 7.5 && !this.laneChangeActive) {
          needReacquire = true;
        }
      }

      if (needReacquire) {
        const acquired = this.acquireNearestEdge(posX, posZ, headingRad);
        if (!acquired) {
          const recoverySteer = 0;
          this.smoothedSteer = recoverySteer;
          this.lastStatus = {
            mode: "recovering",
            targetSpeedKmh: 0,
            roadName: "",
            laneId: "",
            nextTurn: "straight",
            drivingStyle: this.drivingStyle,
            lateralErrorM: 0,
            ttcSec: null,
            aebActive: false,
            gradePercent,
          };
          return {
            input: { throttle: 0, brake: 0.4, steer: recoverySteer, handbrake: true },
            recommendedTurnSignal: "off",
            status: this.lastStatus,
          };
        }
        this.currentEdgeIndex = acquired.edgeIndex;
        this.currentArcS = acquired.arcS;
        this.laneChangeActive = false;
        this.stopSignWaitSec = 0;
        this.stopSignClearedEdgeIndex = -1;
        this.yieldWaitSec = 0;
        const planned = this.chooseNextTransition(this.currentEdgeIndex);
        this.plannedNextEdgeIndex = planned ? planned.edgeIndex : -1;
        this.plannedTurnKind = planned ? planned.turnKind : "straight";
      }

      if (ruleCtx?.insideJunction === null || ruleCtx?.insideJunction === undefined) {
        this.postBridgeTurnSignal = "off";
      }

      const isWrongWayDetected =
        ruleCtx !== null &&
        ruleCtx.insideJunction === null &&
        ruleCtx.headingDotTangent < -0.45 &&
        !this.laneChangeActive;
      let wrongWayRecoverySpeedCapMps = Infinity;
      if (isWrongWayDetected) {
        const reacquired = this.acquireNearestEdge(posX, posZ, headingRad);
        if (reacquired) {
          const reEdge = this.compiledEdges[reacquired.edgeIndex];
          const reProj = this.projectPointOntoEdge(reEdge, posX, posZ);
          const reDot = fwdX * reProj.tx + fwdZ * reProj.tz;
          if (reDot >= 0.25) {
            this.currentEdgeIndex = reacquired.edgeIndex;
            this.currentArcS = reacquired.arcS;
            this.laneChangeActive = false;
            this.laneChangePendingTargetEdgeIndex = -1;
            const planned = this.chooseNextTransition(this.currentEdgeIndex);
            this.plannedNextEdgeIndex = planned ? planned.edgeIndex : -1;
            this.plannedTurnKind = planned ? planned.turnKind : "straight";
          } else {
            wrongWayRecoverySpeedCapMps = 1.5;
          }
        } else {
          wrongWayRecoverySpeedCapMps = 1.5;
        }
      }

      let curEdge = this.compiledEdges[this.currentEdgeIndex];
      if (this.plannedNextEdgeIndex < 0) {
        const planned = this.chooseNextTransition(this.currentEdgeIndex);
        if (planned) {
          this.plannedNextEdgeIndex = planned.edgeIndex;
          this.plannedTurnKind = planned.turnKind;
        }
      }

      const curProjBeforeTransition = this.projectPointOntoEdge(curEdge, posX, posZ);
      this.currentArcS = curProjBeforeTransition.arcS;
      const distToEdgeMBefore = Math.sqrt(curProjBeforeTransition.distSq);
      const remainingBeforeMove = curEdge.totalLength - this.currentArcS;

      // 標識最高速度 (323) が存在すれば車線制限との小さい方を採用し、前方低下も先読み減速する
      const computeLimitState = (
        edge: CompiledAutopilotEdge,
        remainingM: number,
        nextEdgeIdx: number,
      ): { effectiveRuleLimitKmh: number; cruiseCapMps: number } => {
        const effectiveRuleLimitKmh =
          ruleCtx?.effectiveSpeedLimitKmh !== null && ruleCtx?.effectiveSpeedLimitKmh !== undefined
            ? Math.min(edge.edge.speedLimit, ruleCtx.effectiveSpeedLimitKmh)
            : edge.edge.speedLimit;
        let cruiseCapMps = clamp(
          ((effectiveRuleLimitKmh - 0.5) / 3.6) * profile.cruiseFactor * surfaceScale.speedScale,
          3.0,
          16.5,
        );
        const upcomingSign = spatialRuleIndex?.queryUpcomingSpeedLimit(
          posX,
          posZ,
          headingRad,
          55.0,
        );
        if (upcomingSign && upcomingSign.speedLimitKmh < effectiveRuleLimitKmh) {
          const vTarget = Math.max(
            2.5,
            ((upcomingSign.speedLimitKmh - 0.5) / 3.6) * surfaceScale.speedScale,
          );
          const signBrakingCap = Math.sqrt(vTarget * vTarget + 2.0 * 2.2 * upcomingSign.distanceM);
          cruiseCapMps = Math.min(cruiseCapMps, signBrakingCap);
        }
        if (nextEdgeIdx >= 0 && nextEdgeIdx < this.compiledEdges.length && remainingM < 40.0) {
          const nextLimitKmh = this.compiledEdges[nextEdgeIdx].edge.speedLimit;
          if (nextLimitKmh < effectiveRuleLimitKmh) {
            const vTarget = Math.max(2.5, ((nextLimitKmh - 0.5) / 3.6) * surfaceScale.speedScale);
            const nextEdgeBrakingCap = Math.sqrt(
              vTarget * vTarget + 2.0 * 2.2 * Math.max(0, remainingM),
            );
            cruiseCapMps = Math.min(cruiseCapMps, nextEdgeBrakingCap);
          }
        }
        return { effectiveRuleLimitKmh, cruiseCapMps };
      };

      const initialLimit = computeLimitState(
        curEdge,
        remainingBeforeMove,
        this.plannedNextEdgeIndex,
      );
      let effectiveRuleLimitKmh = initialLimit.effectiveRuleLimitKmh;
      const curvatureCapPre = this.sampleCurvatureLookaheadSpeedLimit(
        curEdge,
        this.currentArcS,
        profile.maxLateralAccelMps2,
      );
      let turnApproachCapPre = initialLimit.cruiseCapMps;
      const isTurningSoonPre =
        remainingBeforeMove < 30.0 &&
        (this.plannedTurnKind === "left" ||
          this.plannedTurnKind === "right" ||
          this.plannedTurnKind === "uturn");
      if (isTurningSoonPre) {
        const blend = 1.0 - clamp(remainingBeforeMove / 30.0, 0, 1);
        const turnCap = profile.turnSpeedMps * surfaceScale.speedScale;
        turnApproachCapPre =
          initialLimit.cruiseCapMps + (turnCap - initialLimit.cruiseCapMps) * blend;
        mode = "turning";
      }
      desiredCruiseMps = Math.max(
        1.5,
        Math.min(
          initialLimit.cruiseCapMps,
          curvatureCapPre,
          turnApproachCapPre,
          wrongWayRecoverySpeedCapMps,
        ),
      );
      if (distToEdgeMBefore > 3.5 && !this.laneChangeActive) {
        desiredCruiseMps = Math.min(desiredCruiseMps, 5.0);
      }

      accelMps2 = computeIdmAcceleration(
        effectiveForwardMps,
        desiredCruiseMps,
        Infinity,
        0,
        profile,
      );
      const legalCapMpsPre = (effectiveRuleLimitKmh - 0.5) / 3.6;
      if (effectiveForwardMps > legalCapMpsPre) {
        const overMps = effectiveForwardMps - legalCapMpsPre;
        accelMps2 = Math.min(accelMps2, -clamp(overMps * 2.0, 0.8, 4.5));
      }

      let hasStopConstraint = false;

      // 1a. 交差点信号制御（エッジ遷移より必ず先に判定し、remainingToEnd <= 1.8m の盲点を排除）
      let currentSignalAspect: string | null = null;
      if (curEdge.edge.endJunctionId) {
        const sig = this.signalStateCache.get(curEdge.edge.endJunctionId);
        if (sig && remainingBeforeMove < 52.0 && remainingBeforeMove > -1.0) {
          const isScramblePedActive = sig.isScramble && sig.scramblePedestrian !== "red";
          const isAxisA = curEdge.signalAxis === "axis_a";
          const aspect = isScramblePedActive ? "red" : isAxisA ? sig.axisA : sig.axisB;
          const axisHasArrow = isAxisA ? sig.axisAHasArrow : sig.axisBHasArrow;
          const isRightTurnCapableLane =
            curEdge.edge.laneIndex === 0 || curEdge.edge.arrow.includes("right");
          currentSignalAspect = aspect;
          const stopLineOffsetM = 4.8;
          const distToStopLineM = remainingBeforeMove - stopLineOffsetM;
          const decision = evaluateSignalDecision(
            aspect,
            sig.isScramble,
            this.plannedTurnKind,
            effectiveForwardMps,
            distToStopLineM,
            axisHasArrow,
            isRightTurnCapableLane,
          );
          if (decision === "stop") {
            hasStopConstraint = true;
            mustHoldStop = distToStopLineM <= 2.4;
            mode = "signal_stop";
            const sigAccel = computeSmoothStopApproachAccel(
              effectiveForwardMps,
              desiredCruiseMps,
              Math.max(0.05, distToStopLineM),
              profile,
              roadSurface,
            );
            if (sigAccel < accelMps2) {
              accelMps2 = sigAccel;
            }
          }
        }
      }

      // 1b. 区間途中 / カーブ道路 / 単独 3D 信号機
      for (let sIdx = 0; sIdx < spatialSignals.length; sIdx++) {
        const sp = spatialSignals[sIdx];
        const headingDot = fwdX * sp.dirX + fwdZ * sp.dirZ;
        if (headingDot < 0.6) {
          continue;
        }
        const rx = sp.stopLineX - posX;
        const rz = sp.stopLineZ - posZ;
        const distToStopLineM = rx * sp.dirX + rz * sp.dirZ;
        if (distToStopLineM < -0.5 || distToStopLineM > 52.0) {
          continue;
        }
        const lateralDist = Math.abs(rx * sp.dirZ - rz * sp.dirX);
        if (lateralDist > sp.maxLateralWidthM) {
          continue;
        }
        const spDecision = evaluateSignalDecision(
          sp.aspect,
          false,
          "straight",
          effectiveForwardMps,
          distToStopLineM,
          sp.hasArrowUnit,
          false,
        );
        if (spDecision === "stop") {
          hasStopConstraint = true;
          mustHoldStop = mustHoldStop || distToStopLineM <= 2.4;
          mode = "signal_stop";
          const spAccel = computeSmoothStopApproachAccel(
            effectiveForwardMps,
            desiredCruiseMps,
            Math.max(0.05, distToStopLineM),
            profile,
            roadSurface,
          );
          if (spAccel < accelMps2) {
            accelMps2 = spAccel;
          }
        }
      }

      // 2. 一時停止線（50m 先読みで標識330も含む全停止ゾーンへ停止線手前から減速）
      if (spatialRuleIndex) {
        const match =
          spatialRuleIndex.queryUpcomingStopZone(posX, posZ, headingRad, 50.0) ??
          ruleCtx?.activeStopZone ??
          null;
        if (match) {
          const zoneId = match.zone.id;
          const isSignalizedJunctionStop =
            zoneId.startsWith("junction-stop:") &&
            this.signalStateCache.has(zoneId.split(":")[1] ?? "");
          if (!isSignalizedJunctionStop && !this.clearedStopZoneIds.has(zoneId)) {
            const distBeforeLineM = -match.signedPosFromStopLineM;
            if (this.activeStopZoneId !== zoneId) {
              this.activeStopZoneId = zoneId;
              this.stopZoneWaitSec = 0;
            }
            const isStoppedInsideRuleZone =
              distBeforeLineM <= 11.5 && distBeforeLineM >= -0.4 && effectiveForwardMps <= 0.45;
            if (isStoppedInsideRuleZone) {
              this.stopZoneWaitSec += dt;
              if (this.stopZoneWaitSec >= profile.stopSignHoldSec) {
                this.clearedStopZoneIds.add(zoneId);
                if (this.clearedStopZoneIds.size > 32) {
                  const oldest = this.clearedStopZoneIds.values().next().value;
                  if (oldest) {
                    this.clearedStopZoneIds.delete(oldest);
                  }
                }
                this.activeStopZoneId = null;
                this.stopZoneWaitSec = 0;
              } else {
                hasStopConstraint = true;
                mustHoldStop = true;
                mode = "stop_sign";
                accelMps2 = Math.min(accelMps2, -profile.comfortDecelMps2);
              }
            } else if (distBeforeLineM > -0.4) {
              hasStopConstraint = true;
              const targetStopDistM = Math.max(0.05, distBeforeLineM - 1.6);
              mustHoldStop = mustHoldStop || distBeforeLineM <= 2.4;
              mode = "stop_sign";
              const signAccel = computeSmoothStopApproachAccel(
                effectiveForwardMps,
                desiredCruiseMps,
                targetStopDistM,
                profile,
                roadSurface,
              );
              if (signAccel < accelMps2) {
                accelMps2 = signAccel;
              }
            }
          }
        } else {
          this.activeStopZoneId = null;
          this.stopZoneWaitSec = 0;
        }
      } else {
        const isSignalizedFallback =
          curEdge.edge.endJunctionId !== null &&
          this.signalStateCache.has(curEdge.edge.endJunctionId);
        const needsStopSignHold =
          !isSignalizedFallback &&
          curEdge.hasStopSignAtEnd &&
          this.stopSignClearedEdgeIndex !== this.currentEdgeIndex;
        if (needsStopSignHold && remainingBeforeMove < 36.0) {
          const stopDistM = Math.max(0.05, remainingBeforeMove - 4.4);
          if (remainingBeforeMove <= 9.0 && effectiveForwardMps <= 0.45) {
            this.stopSignWaitSec += dt;
            if (this.stopSignWaitSec >= profile.stopSignHoldSec) {
              this.stopSignClearedEdgeIndex = this.currentEdgeIndex;
            } else {
              hasStopConstraint = true;
              mustHoldStop = true;
              mode = "stop_sign";
              accelMps2 = Math.min(accelMps2, -profile.comfortDecelMps2);
            }
          } else {
            hasStopConstraint = true;
            mustHoldStop = mustHoldStop || stopDistM <= 2.2;
            mode = "stop_sign";
            const signAccel = computeSmoothStopApproachAccel(
              effectiveForwardMps,
              desiredCruiseMps,
              stopDistM,
              profile,
              roadSurface,
            );
            if (signAccel < accelMps2) {
              accelMps2 = signAccel;
            }
          }
        }
      }

      // 3. 青信号右折時の対向直進車譲り
      const checkRightYield =
        this.plannedTurnKind === "right" &&
        remainingBeforeMove < 20.0 &&
        remainingBeforeMove > 0.5 &&
        !hasStopConstraint &&
        currentSignalAspect !== "red_right_arrow";
      if (
        checkRightYield &&
        this.isOncomingConflictForRightTurn(curEdge, this.plannedNextEdgeIndex, npcAgents)
      ) {
        this.yieldWaitSec += dt;
        hasStopConstraint = true;
        mustHoldStop = mustHoldStop || remainingBeforeMove < 6.0;
        mode = "yielding";
        const yieldDist = Math.max(0.05, remainingBeforeMove - 3.8);
        const yieldAccel = computeStopLineIdmAcceleration(
          effectiveForwardMps,
          desiredCruiseMps,
          yieldDist,
          profile,
        );
        if (yieldAccel < accelMps2) {
          accelMps2 = yieldAccel;
        }
      } else {
        this.yieldWaitSec = 0;
      }

      // 3b. 交差点スピルバック（進出先詰まり）進入抑止
      if (
        !hasStopConstraint &&
        remainingBeforeMove < 14.0 &&
        this.plannedNextEdgeIndex >= 0 &&
        this.isExitLaneSpillbackBlocked(this.plannedNextEdgeIndex, npcAgents)
      ) {
        hasStopConstraint = true;
        mustHoldStop = mustHoldStop || remainingBeforeMove < 6.0;
        mode = "yielding";
        const spillAccel = computeSmoothStopApproachAccel(
          effectiveForwardMps,
          desiredCruiseMps,
          Math.max(0.05, remainingBeforeMove - 4.0),
          profile,
          roadSurface,
        );
        if (spillAccel < accelMps2) {
          accelMps2 = spillAccel;
        }
      }

      hasStopConstraintForStuck = hasStopConstraint;

      // 車線終端到達 → 停止制約がない場合のみ交差点ブリッジ進入または直結エッジ遷移
      const pastEndProj =
        (posX - curEdge.endX) * curEdge.endTx + (posZ - curEdge.endZ) * curEdge.endTz;
      const shouldTransitionEdge =
        !hasStopConstraint &&
        (remainingBeforeMove <= 1.8 || pastEndProj >= -1.2) &&
        this.plannedNextEdgeIndex >= 0;
      if (shouldTransitionEdge) {
        const nextIdx = this.plannedNextEdgeIndex;
        const nextEdge = this.compiledEdges[nextIdx];
        const gapDist = Math.hypot(nextEdge.startX - curEdge.endX, nextEdge.startZ - curEdge.endZ);
        this.laneChangeActive = false;
        this.laneChangeDir = 0;
        this.laneChangePendingTargetEdgeIndex = -1;
        this.laneChangePreSignalSec = 0;

        if (gapDist > 2.0) {
          const turnKind = classifyTurnManeuver(
            curEdge.endTx,
            curEdge.endTz,
            nextEdge.startTx,
            nextEdge.startTz,
          );
          const curve = buildJunctionBezierCurve({
            startX: curEdge.endX,
            startY: curEdge.endY,
            startZ: curEdge.endZ,
            startTx: curEdge.endTx,
            startTz: curEdge.endTz,
            endX: nextEdge.startX,
            endY: nextEdge.startY,
            endZ: nextEdge.startZ,
            endTx: nextEdge.startTx,
            endTz: nextEdge.startTz,
            turnKind,
          });
          this.inBridge = true;
          this.bridgeCurve = curve;
          this.bridgeNextEdgeIndex = nextIdx;
          this.bridgeTurnSignal = computeRecommendedTurnSignalForTransition(
            curEdge.endTx,
            curEdge.endTz,
            nextEdge.startTx,
            nextEdge.startTz,
            turnKind,
          );
          this.bridgeSpeedLimitKmh = Math.min(
            curEdge.edge.speedLimit,
            nextEdge.edge.speedLimit,
            ruleCtx?.effectiveSpeedLimitKmh ?? Infinity,
          );
          this.bridgeMaxCurvature = this.estimateCurveMaxCurvature(curve);
          this.bridgeS = this.projectPointOntoBezierS(curve, posX, posZ);
          const bNearest = evaluateJunctionBezierPose(curve, this.bridgeS);
          closestX = bNearest.x;
          closestZ = bNearest.z;
          pathTx = bNearest.tx;
          pathTz = bNearest.tz;
          pathCurvatureRadPerM = this.sampleBridgeSignedCurvature(curve, this.bridgeS);
          lateralErrorM = (posX - closestX) * pathTz + (posZ - closestZ) * -pathTx;

          const lookaheadDist = clamp(4.8 + effectiveForwardMps * 0.38, 4.8, 10.5);
          const lookPose = evaluateJunctionBezierPose(
            curve,
            Math.min(curve.totalLength, this.bridgeS + lookaheadDist),
          );
          targetX = lookPose.x;
          targetZ = lookPose.z;

          const bridgeLegalMps = Math.max(
            2.5,
            ((this.bridgeSpeedLimitKmh - 0.5) / 3.6) * surfaceScale.speedScale,
          );
          const bridgeCurveCap = computeCurvatureSpeedLimit(
            this.bridgeMaxCurvature,
            profile.maxLateralAccelMps2,
          );
          const turnSpeedCap =
            turnKind === "left" || turnKind === "right" || turnKind === "uturn"
              ? profile.turnSpeedMps * surfaceScale.speedScale
              : 10.5 * surfaceScale.speedScale;
          desiredCruiseMps = Math.max(2.5, Math.min(turnSpeedCap, bridgeLegalMps, bridgeCurveCap));
          accelMps2 = computeIdmAcceleration(
            effectiveForwardMps,
            desiredCruiseMps,
            Infinity,
            0,
            profile,
          );
          const entryLegalCapMps = (this.bridgeSpeedLimitKmh - 0.5) / 3.6;
          if (effectiveForwardMps > entryLegalCapMps) {
            accelMps2 = Math.min(
              accelMps2,
              -clamp((effectiveForwardMps - entryLegalCapMps) * 2.0, 0.8, 4.5),
            );
          }

          // ブリッジ進入フレームでも先行車追従・予測 TTC を必ず検証する
          const entryTraj = this.buildUpcomingTrajectorySamples(44.0);
          const entryLead = this.findLeadNpcAhead(posX, posZ, headingRad, npcAgents, entryTraj);
          leadNpcForStuck = entryLead;
          if (entryLead) {
            const npcAccel = computeIdmAcceleration(
              effectiveForwardMps,
              desiredCruiseMps,
              entryLead.netGapM,
              effectiveForwardMps - entryLead.speedMps,
              profile,
            );
            if (npcAccel < accelMps2) {
              accelMps2 = npcAccel;
              mode = "following";
              if (entryLead.netGapM < 5.0) {
                mustHoldStop = true;
              }
            }
          }
          const entryTtc = this.evaluatePredictiveTtc(
            posX,
            posZ,
            headingRad,
            effectiveForwardMps,
            npcAgents,
            profile.maxBrakeMps2,
          );
          ttcSec = entryTtc.ttcSec;
          if (entryTtc.ttcSec !== null && entryTtc.brakeAccel < accelMps2) {
            accelMps2 = entryTtc.brakeAccel;
            if (entryTtc.isEmergencyAeb) {
              aebActive = true;
              mode = "aeb_brake";
              mustHoldStop = effectiveForwardMps <= 1.2 || (ttcSec !== null && ttcSec <= 0.7);
            }
          }

          if (!aebActive && mode !== "following") {
            mode = "turning";
          }
          turnSignal = this.bridgeTurnSignal;
          roadName = nextEdge.edge.roadName;
          laneId = nextEdge.edge.laneId;
          nextTurn = turnKind;
        } else {
          this.currentEdgeIndex = nextIdx;
          this.currentArcS = this.projectPointOntoEdge(nextEdge, posX, posZ).arcS;
          curEdge = nextEdge;
          const nextPlanned = this.chooseNextTransition(nextIdx);
          this.plannedNextEdgeIndex = nextPlanned ? nextPlanned.edgeIndex : -1;
          this.plannedTurnKind = nextPlanned ? nextPlanned.turnKind : "straight";

          const refreshedRem = curEdge.totalLength - this.currentArcS;
          const refreshedLimit = computeLimitState(
            curEdge,
            refreshedRem,
            this.plannedNextEdgeIndex,
          );
          effectiveRuleLimitKmh = refreshedLimit.effectiveRuleLimitKmh;
          desiredCruiseMps = Math.max(1.5, Math.min(desiredCruiseMps, refreshedLimit.cruiseCapMps));
          const refreshedCapMps = (effectiveRuleLimitKmh - 0.5) / 3.6;
          if (effectiveForwardMps > refreshedCapMps) {
            accelMps2 = Math.min(
              accelMps2,
              -clamp((effectiveForwardMps - refreshedCapMps) * 2.0, 0.8, 4.5),
            );
          }
        }
      }

      if (!this.inBridge) {
        const curProj = this.projectPointOntoEdge(curEdge, posX, posZ);
        this.currentArcS = curProj.arcS;
        const remainingToEnd = curEdge.totalLength - this.currentArcS;
        const isTurningSoon =
          remainingToEnd < 30.0 &&
          (this.plannedTurnKind === "left" ||
            this.plannedTurnKind === "right" ||
            this.plannedTurnKind === "uturn");

        // 4. 先行 NPC 車両追従（曲線投影 + 直進コリドー）＆ 事前合図付き MOBIL 車線変更
        const trajSamples = this.buildUpcomingTrajectorySamples(56.0);
        const leadNpc = this.findLeadNpcAhead(posX, posZ, headingRad, npcAgents, trajSamples);
        leadNpcForStuck = leadNpc;
        if (leadNpc) {
          const npcAccel = computeIdmAcceleration(
            effectiveForwardMps,
            desiredCruiseMps,
            leadNpc.netGapM,
            effectiveForwardMps - leadNpc.speedMps,
            profile,
          );
          if (npcAccel < accelMps2) {
            accelMps2 = npcAccel;
            if (!hasStopConstraint) {
              mode = "following";
            }
            if (leadNpc.netGapM < 5.5 && leadNpc.speedMps < 0.8) {
              mustHoldStop = true;
            }
          }

          if (!hasStopConstraint && effectiveForwardMps < desiredCruiseMps * 0.68) {
            this.blockedByVehicleTimerSec += dt;
          } else {
            this.blockedByVehicleTimerSec = 0;
          }

          const shouldAttemptMobil =
            !hasStopConstraint && (npcAccel < -0.35 || this.blockedByVehicleTimerSec > 0.9);
          if (shouldAttemptMobil) {
            this.tryScheduleLaneChange(
              curEdge,
              this.currentArcS,
              effectiveForwardMps,
              leadNpc.netGapM,
              leadNpc.speedMps,
              npcAgents,
              profile,
            );
          }
        } else {
          this.blockedByVehicleTimerSec = 0;
        }

        // 4a. 事前合図フェーズ経過後の車線変更安全再検証と開始
        if (this.laneChangePendingTargetEdgeIndex >= 0) {
          const shouldCancelPending = hasStopConstraint || remainingToEnd <= 35.0;
          if (shouldCancelPending) {
            this.laneChangePendingTargetEdgeIndex = -1;
            this.laneChangePendingDir = 0;
            this.laneChangePreSignalSec = 0;
          } else {
            this.laneChangePreSignalSec -= dt;
            if (this.laneChangePreSignalSec <= 0) {
              const targetIdx = this.laneChangePendingTargetEdgeIndex;
              this.laneChangePendingTargetEdgeIndex = -1;
              this.laneChangePendingDir = 0;
              this.laneChangePreSignalSec = 0;
              const recheck = this.evaluateLaneChangeTargetSafety(
                curEdge,
                this.currentArcS,
                targetIdx,
                effectiveForwardMps,
                leadNpc?.netGapM ?? 150.0,
                leadNpc?.speedMps ?? desiredCruiseMps,
                npcAgents,
                profile,
                false,
              );
              if (recheck) {
                this.laneChangeActive = true;
                this.laneChangeFromEdgeIndex = this.currentEdgeIndex;
                this.laneChangeFromArcS = this.currentArcS;
                this.laneChangeProgress = 0.0;
                this.laneChangeDurationSec = LANE_CHANGE_DURATION_SEC;
                this.laneChangeDir = recheck.dir;
                this.laneChangeCooldownSec = 6.0;
                this.currentEdgeIndex = recheck.targetIdx;
                this.currentArcS = recheck.projArcS;
                this.stopSignWaitSec = 0.0;
                curEdge = this.compiledEdges[this.currentEdgeIndex];
                const nextPlanned = this.chooseNextTransition(recheck.targetIdx);
                this.plannedNextEdgeIndex = nextPlanned ? nextPlanned.edgeIndex : -1;
                this.plannedTurnKind = nextPlanned ? nextPlanned.turnKind : "straight";
              } else {
                this.laneChangeCooldownSec = 1.5;
              }
            }
          }
        }

        // 4b. 予測 TTC / AEB（直交横断・割り込み衝突回避）
        const ttcCheck = this.evaluatePredictiveTtc(
          posX,
          posZ,
          headingRad,
          effectiveForwardMps,
          npcAgents,
          profile.maxBrakeMps2,
        );
        ttcSec = ttcCheck.ttcSec;
        if (ttcCheck.ttcSec !== null && ttcCheck.brakeAccel < accelMps2) {
          accelMps2 = ttcCheck.brakeAccel;
          if (ttcCheck.isEmergencyAeb) {
            aebActive = true;
            mode = "aeb_brake";
            mustHoldStop = effectiveForwardMps <= 1.2 || (ttcSec !== null && ttcSec <= 0.7);
          }
        }

        // 4c. 車線変更前半での危険検知・停止制約・30m黄実線進入時は元車線へ安全中止
        if (
          this.laneChangeActive &&
          this.laneChangeProgress < 0.45 &&
          this.laneChangeFromEdgeIndex >= 0 &&
          this.laneChangeFromEdgeIndex < this.compiledEdges.length
        ) {
          const targetEdgePose = this.sampleEdgePose(curEdge.edge, this.currentArcS);
          let hasImmediateLaneChangeHazard = false;
          for (let j = 0; j < npcAgents.length; j++) {
            const other = npcAgents[j];
            const dx = other.x - targetEdgePose.x;
            const dz = other.z - targetEdgePose.z;
            const lat = Math.abs(dx * targetEdgePose.tz - dz * targetEdgePose.tx);
            const fwd = dx * targetEdgePose.tx + dz * targetEdgePose.tz;
            if (lat < PLAYER_HALF_WIDTH_M + other.halfWidthM + 0.65 && Math.abs(fwd) < 4.5) {
              hasImmediateLaneChangeHazard = true;
              break;
            }
          }
          const isYellowLineAbort =
            this.laneChangeProgress < 0.35 && (hasStopConstraint || remainingToEnd <= 35.0);
          if (
            isYellowLineAbort ||
            hasImmediateLaneChangeHazard ||
            (ttcSec !== null && ttcSec < 1.3)
          ) {
            this.currentEdgeIndex = this.laneChangeFromEdgeIndex;
            curEdge = this.compiledEdges[this.currentEdgeIndex];
            this.currentArcS = this.projectPointOntoEdge(curEdge, posX, posZ).arcS;
            this.laneChangeActive = false;
            this.laneChangeDir = 0;
            this.laneChangeCooldownSec = 3.0;
            const rep = this.chooseNextTransition(this.currentEdgeIndex);
            this.plannedNextEdgeIndex = rep ? rep.edgeIndex : -1;
            this.plannedTurnKind = rep ? rep.turnKind : "straight";
          }
        }

        // 5. Lookahead 目標点 & Stanley 中心線・接線・符号付き曲率の算出
        const activeLookaheadDist = isTurningSoon
          ? clamp(4.8 + effectiveForwardMps * 0.4, 4.8, 12.0)
          : clamp(6.0 + effectiveForwardMps * 0.55, 6.0, 22.0);
        const activeProj = this.projectPointOntoEdge(curEdge, posX, posZ);
        this.currentArcS = activeProj.arcS;
        const lookaheadPt = this.sampleLookaheadOnEdgeRoute(
          this.currentEdgeIndex,
          this.currentArcS + activeLookaheadDist,
        );
        targetX = lookaheadPt.x;
        targetZ = lookaheadPt.z;
        closestX = activeProj.closestX;
        closestZ = activeProj.closestZ;
        pathTx = activeProj.tx;
        pathTz = activeProj.tz;
        pathCurvatureRadPerM = this.sampleSignedCurvatureAt(curEdge, this.currentArcS);

        if (
          this.laneChangeActive &&
          this.laneChangeFromEdgeIndex >= 0 &&
          this.laneChangeFromEdgeIndex < this.compiledEdges.length
        ) {
          this.laneChangeProgress += dt / Math.max(0.5, this.laneChangeDurationSec);
          if (this.laneChangeProgress >= 1.0) {
            this.laneChangeHoldSignalSec = 1.0;
            this.laneChangeHoldSignalDir = this.laneChangeDir;
            this.laneChangeActive = false;
            this.laneChangeDir = 0;
          } else {
            const fromEdge = this.compiledEdges[this.laneChangeFromEdgeIndex];
            const fromProj = this.projectPointOntoEdge(fromEdge, posX, posZ);
            this.laneChangeFromArcS = fromProj.arcS;
            const fromPt = this.sampleLookaheadOnEdgeRoute(
              this.laneChangeFromEdgeIndex,
              Math.min(fromEdge.totalLength, this.laneChangeFromArcS + activeLookaheadDist),
            );
            const alpha = computeSmoothstep01(this.laneChangeProgress);
            targetX = fromPt.x + (lookaheadPt.x - fromPt.x) * alpha;
            targetZ = fromPt.z + (lookaheadPt.z - fromPt.z) * alpha;
            closestX = fromProj.closestX + (activeProj.closestX - fromProj.closestX) * alpha;
            closestZ = fromProj.closestZ + (activeProj.closestZ - fromProj.closestZ) * alpha;
            pathTx = fromProj.tx + (activeProj.tx - fromProj.tx) * alpha;
            pathTz = fromProj.tz + (activeProj.tz - fromProj.tz) * alpha;
            if (!aebActive) {
              mode = "lane_change";
            }
          }
        }
        lateralErrorM = (posX - closestX) * pathTz + (posZ - closestZ) * -pathTx;

        // 車線変更完了後も車体が中央に収まるまで最大 1.0s ウインカーを維持
        if (this.laneChangeHoldSignalSec > 0) {
          this.laneChangeHoldSignalSec = Math.max(0, this.laneChangeHoldSignalSec - dt);
          if (Math.abs(lateralErrorM) < 0.65) {
            this.laneChangeHoldSignalSec = 0;
            this.laneChangeHoldSignalDir = 0;
          }
        }

        // 6. ウインカー推奨（事前合図・車線変更中・車線中央収束保持・Uターン/斜め分岐・交差点退出保持）
        if (this.laneChangeActive) {
          turnSignal = this.laneChangeDir === -1 ? "left" : "right";
        } else if (this.laneChangePendingTargetEdgeIndex >= 0 && this.laneChangePendingDir !== 0) {
          turnSignal = this.laneChangePendingDir === -1 ? "left" : "right";
        } else if (this.laneChangeHoldSignalSec > 0 && this.laneChangeHoldSignalDir !== 0) {
          turnSignal = this.laneChangeHoldSignalDir === -1 ? "left" : "right";
        } else if (this.postBridgeTurnSignal !== "off") {
          turnSignal = this.postBridgeTurnSignal;
        } else if (remainingToEnd < 42.0 && this.plannedNextEdgeIndex >= 0) {
          const nextEdge = this.compiledEdges[this.plannedNextEdgeIndex];
          turnSignal = computeRecommendedTurnSignalForTransition(
            curEdge.endTx,
            curEdge.endTz,
            nextEdge.startTx,
            nextEdge.startTz,
            this.plannedTurnKind,
          );
        } else {
          turnSignal = "off";
        }

        roadName = curEdge.edge.roadName;
        laneId = curEdge.edge.laneId;
        nextTurn = this.plannedTurnKind;
      }
    }

    // スタック検知（壁・障害物で前進不能なとき後退脱出を起動）
    const isStuckCandidate =
      !this.inBridge &&
      !hasStopConstraintForStuck &&
      !mustHoldStop &&
      !aebActive &&
      (!leadNpcForStuck || leadNpcForStuck.netGapM > 10.0) &&
      accelMps2 > 0.45 &&
      effectiveForwardMps < 0.35;
    if (isStuckCandidate) {
      this.stuckTimerSec += dt;
      if (
        this.stuckTimerSec >= 1.8 &&
        !this.hasRearObstacleForReverse(posX, posZ, headingRad, npcAgents)
      ) {
        this.stuckReverseTimerSec = 1.4;
        this.stuckTimerSec = 0;
        this.stuckReverseSteer = lateralErrorM >= 0 ? -0.45 : 0.45;
        this.prevAccelMps2 = 0;
        this.lastStatus = {
          mode: "recovering",
          targetSpeedKmh: 0,
          roadName,
          laneId,
          nextTurn,
          drivingStyle: this.drivingStyle,
          lateralErrorM: Math.round(lateralErrorM * 100) / 100,
          ttcSec,
          aebActive: false,
          gradePercent,
        };
        return {
          input: { throttle: 0, brake: 0.42, steer: this.stuckReverseSteer, handbrake: false },
          recommendedTurnSignal: "off",
          status: this.lastStatus,
        };
      }
    } else {
      this.stuckTimerSec = 0;
    }

    // ハイブリッド操舵 (Pure Pursuit × Stanley × 曲率フィードフォワード) + 操舵角速度制限
    const rawSteer = computeHybridPathSteer({
      posX,
      posZ,
      headingRad,
      speedMps: effectiveForwardMps,
      speedKmh: vehicleState.speedKmh,
      targetX,
      targetZ,
      closestX,
      closestZ,
      pathTx,
      pathTz,
      pathCurvatureRadPerM,
      wheelbaseM: CROWN_SEDAN_PHYSICS_SPEC.wheelbaseM,
    });
    const maxSteerStep = 2.6 * dt;
    this.smoothedSteer = clamp(
      this.smoothedSteer + clamp(rawSteer - this.smoothedSteer, -maxSteerStep, maxSteerStep),
      -1.0,
      1.0,
    );

    // ジャーク制限（信号・一時停止時は高応答減速）→ 勾配補償 → ペダル変換
    const isUrgentStop = mode === "signal_stop" || mode === "stop_sign" || mode === "yielding";
    const limitedAccel = applyLongitudinalJerkLimit(
      this.prevAccelMps2,
      accelMps2,
      dt,
      aebActive,
      isUrgentStop,
    );
    this.prevAccelMps2 = limitedAccel;
    const gradeCompAccel = computeGradeCompensatedAccel(limitedAccel, vehicleState.pitchAngle);
    const pedals = mapAutopilotAccelToPedals(gradeCompAccel, forwardSpeedMps, mustHoldStop);

    this.lastStatus = {
      mode,
      targetSpeedKmh: Math.round(desiredCruiseMps * 3.6),
      roadName,
      laneId,
      nextTurn,
      drivingStyle: this.drivingStyle,
      lateralErrorM: Math.round(lateralErrorM * 100) / 100,
      ttcSec: ttcSec !== null ? Math.round(ttcSec * 100) / 100 : null,
      aebActive,
      gradePercent,
    };

    return {
      input: {
        throttle: pedals.throttle,
        brake: pedals.brake,
        steer: this.smoothedSteer,
        handbrake: pedals.handbrake,
      },
      recommendedTurnSignal: turnSignal,
      status: this.lastStatus,
    };
  }
}
