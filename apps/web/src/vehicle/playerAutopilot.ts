import {
  buildJunctionBezierCurve,
  classifyTurnManeuver,
  computeCurvatureSpeedLimit,
  computeEdgeCurvatureProfile,
  computeIdmAcceleration,
  computeSmoothstep01,
  computeStopLineIdmAcceleration,
  evaluateJunctionBezierPose,
  evaluateLaneChangeSafety,
  evaluateSignalDecision,
  isTurnAllowedByLaneArrow,
  normalizeAngleDelta,
  type JunctionBezierCurve,
  type NpcDriverProfile,
  type NpcTurnManeuver,
} from "../city/npcDrivingAi";
import { CROWN_SEDAN_PHYSICS_SPEC } from "../physics/vehicle";
import type { LaneCenterlineSample, LaneGraph, LaneGraphEdge } from "../roads/lanes/laneSchema";
import type { TrafficSignalController } from "../roads/signals/trafficSignalController";
import type { RoadSurfaceCondition, VehicleInput, VehicleState } from "../types";

export type PlayerAutopilotMode =
  | "cruising"
  | "following"
  | "signal_stop"
  | "stop_sign"
  | "yielding"
  | "turning"
  | "lane_change"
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
}

export interface PlayerAutopilotFrameParams {
  dt: number;
  vehicleState: VehicleState;
  trafficSignalController?: TrafficSignalController;
  npcAgents?: ReadonlyArray<PlayerAutopilotNpcTarget>;
  roadSurface?: RoadSurfaceCondition;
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
  leftAdjacentEdgeIndex: number;
  rightAdjacentEdgeIndex: number;
  readonly hasStopSignAtEnd: boolean;
  readonly signalAxis: "axis_a" | "axis_b";
  readonly nextTransitions: CompiledAutopilotTransition[];
  oppositeReturnEdgeIndex: number;
}

const AUTOPILOT_DRIVER_PROFILE: NpcDriverProfile = {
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
};

const SURFACE_LATERAL_ACCEL_SCALE: Record<RoadSurfaceCondition, number> = {
  dry: 1.0,
  wet: 0.78,
  puddle: 0.6,
};

const PLAYER_HALF_LENGTH_M = 2.36;
const PLAYER_HALF_WIDTH_M = 0.92;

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
    { axisA: string; axisB: string; isScramble: boolean }
  >();

  private currentEdgeIndex = -1;
  private currentArcS = 0;
  private plannedNextEdgeIndex = -1;
  private plannedTurnKind: NpcTurnManeuver = "straight";

  private inBridge = false;
  private bridgeCurve: JunctionBezierCurve | null = null;
  private bridgeS = 0;
  private bridgeNextEdgeIndex = -1;

  private laneChangeActive = false;
  private laneChangeFromEdgeIndex = -1;
  private laneChangeFromArcS = 0;
  private laneChangeProgress = 0;
  private laneChangeDurationSec = 2.6;
  private laneChangeDir: -1 | 0 | 1 = 0;
  private laneChangeCooldownSec = 0;

  private stopSignWaitSec = 0;
  private stopSignClearedEdgeIndex = -1;
  private yieldWaitSec = 0;
  private blockedByVehicleTimerSec = 0;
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
  };

  constructor(laneGraph: LaneGraph) {
    this.compileLaneGraph(laneGraph);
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
    this.laneChangeActive = false;
    this.laneChangeFromEdgeIndex = -1;
    this.laneChangeFromArcS = 0;
    this.laneChangeProgress = 0;
    this.laneChangeDir = 0;
    this.laneChangeCooldownSec = 0;
    this.stopSignWaitSec = 0;
    this.stopSignClearedEdgeIndex = -1;
    this.yieldWaitSec = 0;
    this.blockedByVehicleTimerSec = 0;
    this.smoothedSteer = 0;
    this.hasLastPos = false;
    this.lastStatus = {
      mode: "cruising",
      targetSpeedKmh: 0,
      roadName: "",
      laneId: "",
      nextTurn: "straight",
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

    let bestIdx = -1;
    let bestScore = Infinity;
    let bestArcS = 0;
    let bestDistSq = Infinity;

    for (let i = 0; i < this.compiledEdges.length; i++) {
      const ce = this.compiledEdges[i];
      const proj = this.projectPointOntoEdge(ce, posX, posZ);
      const headingDot = fwdX * proj.tx + fwdZ * proj.tz;
      if (headingDot < 0.05) {
        continue;
      }
      // 終端残り 4m 以内で次があるエッジよりも手前/先を優先
      const endPenalty = ce.totalLength - proj.arcS < 3.5 && ce.nextTransitions.length > 0 ? 40 : 0;
      const score = proj.distSq + (1.0 - headingDot) * 24.0 + endPenalty;
      if (score < bestScore) {
        bestScore = score;
        bestIdx = i;
        bestArcS = proj.arcS;
        bestDistSq = proj.distSq;
      }
    }

    if (bestIdx >= 0 && bestDistSq <= 45.0 * 45.0) {
      return { edgeIndex: bestIdx, arcS: bestArcS, distSq: bestDistSq };
    }

    // フォールバック: 向き条件を外した最近傍エッジ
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
    const allowed = ce.nextTransitions.filter((t) => t.allowedByArrow);
    const pool = allowed.length > 0 ? allowed : ce.nextTransitions;
    if (pool.length === 0) {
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

    // 直進があれば 65% で直進優先、それ以外は全許可候補から選択し自然な周回ルートを形成する
    const straightPool = pool.filter((t) => t.turnKind === "straight");
    if (straightPool.length > 0 && pool.length > straightPool.length && this.nextRand() < 0.65) {
      return straightPool[Math.floor(this.nextRand() * straightPool.length)];
    }
    return pool[Math.floor(this.nextRand() * pool.length)];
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

      const fwdProj = dx * fwdX + dz * fwdZ;
      if (fwdProj <= 0.4 || fwdProj > 68.0) {
        continue;
      }

      const latOffset = Math.abs(dx * rightX + dz * rightZ);
      const corridorHalfW = PLAYER_HALF_WIDTH_M + npc.halfWidthM + 0.55;
      if (latOffset > corridorHalfW) {
        continue;
      }

      const npcFwdX = Math.sin(npc.yaw);
      const npcFwdZ = Math.cos(npc.yaw);
      const headingDot = fwdX * npcFwdX + fwdZ * npcFwdZ;
      // 明らかな反対車線上の対向車（直進中）は前方障害から除外し、横切り・同方向車に反応
      if (headingDot < -0.55 && latOffset > 1.2) {
        continue;
      }

      const netGap = Math.max(0.05, fwdProj - PLAYER_HALF_LENGTH_M - npc.halfLengthM);
      if (netGap < bestGap) {
        bestGap = netGap;
        bestSpeed = Math.max(0, npc.speedMps * Math.max(0, headingDot));
      }
    }

    if (!Number.isFinite(bestGap)) {
      return null;
    }
    return { netGapM: bestGap, speedMps: bestSpeed };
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
        if (alongDist < 14.0) {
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

  private tryStartLaneChange(
    curEdge: CompiledAutopilotEdge,
    currentArcS: number,
    egoSpeedMps: number,
    currentLeaderGap: number,
    currentLeaderSpeed: number,
    npcAgents: ReadonlyArray<PlayerAutopilotNpcTarget>,
  ): boolean {
    if (this.inBridge || this.laneChangeActive || this.laneChangeCooldownSec > 0) {
      return false;
    }
    const remainingToEnd = curEdge.totalLength - currentArcS;
    if (remainingToEnd < 32.0 || currentArcS < 10.0) {
      return false;
    }

    const candidates = [curEdge.leftAdjacentEdgeIndex, curEdge.rightAdjacentEdgeIndex];
    const curPose = this.sampleEdgePose(curEdge.edge, currentArcS);

    for (let c = 0; c < candidates.length; c++) {
      const targetIdx = candidates[c];
      if (targetIdx < 0 || targetIdx >= this.compiledEdges.length) {
        continue;
      }
      const targetEdge = this.compiledEdges[targetIdx];
      const proj = this.projectPointOntoEdge(targetEdge, curPose.x, curPose.z);
      if (proj.arcS < 4.0 || proj.arcS > targetEdge.totalLength - 24.0) {
        continue;
      }

      const targetPose = this.sampleEdgePose(targetEdge.edge, proj.arcS);
      const dirDot = curPose.tx * targetPose.tx + curPose.tz * targetPose.tz;
      const latDist = Math.hypot(targetPose.x - curPose.x, targetPose.z - curPose.z);
      if (dirDot < 0.7 || latDist < 1.8 || latDist > 7.2) {
        continue;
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
        const otherDirDot =
          Math.sin(other.yaw) * targetPose.tx + Math.cos(other.yaw) * targetPose.tz;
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
        AUTOPILOT_DRIVER_PROFILE,
      );
      if (!isSafe) {
        continue;
      }

      const hasClearAdvantage =
        targetFrontGap > currentLeaderGap + 12.0 ||
        (targetFrontGap > 20.0 && targetFrontSpeed > currentLeaderSpeed + 2.5);
      if (!hasClearAdvantage) {
        continue;
      }

      const leftDot =
        (targetPose.x - curPose.x) * curPose.tz + (targetPose.z - curPose.z) * -curPose.tx;
      const dir: -1 | 1 = leftDot >= 0 ? -1 : 1;

      this.laneChangeActive = true;
      this.laneChangeFromEdgeIndex = this.currentEdgeIndex;
      this.laneChangeFromArcS = currentArcS;
      this.laneChangeProgress = 0.0;
      this.laneChangeDurationSec = 2.6;
      this.laneChangeDir = dir;
      this.laneChangeCooldownSec = 6.0;
      this.blockedByVehicleTimerSec = 0.0;
      this.currentEdgeIndex = targetIdx;
      this.currentArcS = proj.arcS;
      this.stopSignWaitSec = 0.0;

      const nextPlanned = this.chooseNextTransition(targetIdx);
      this.plannedNextEdgeIndex = nextPlanned ? nextPlanned.edgeIndex : -1;
      this.plannedTurnKind = nextPlanned ? nextPlanned.turnKind : "straight";
      return true;
    }

    return false;
  }

  public computeControl(params: PlayerAutopilotFrameParams): PlayerAutopilotOutput {
    const dt = clamp(params.dt, 0.001, 0.05);
    const { vehicleState, trafficSignalController, npcAgents = [], roadSurface = "dry" } = params;
    const posX = vehicleState.position.x;
    const posZ = vehicleState.position.z;
    const headingRad = vehicleState.headingAngle;
    const fwdX = Math.sin(headingRad);
    const fwdZ = Math.cos(headingRad);
    const forwardSpeedMps = vehicleState.velocity.x * fwdX + vehicleState.velocity.z * fwdZ;
    const effectiveForwardMps = Math.max(0, forwardSpeedMps);

    this.laneChangeCooldownSec = Math.max(0, this.laneChangeCooldownSec - dt);

    // 信号フェーズキャッシュを更新
    this.signalStateCache.clear();
    if (trafficSignalController) {
      const summaries = trafficSignalController.getIntersectionSummaries();
      for (let i = 0; i < summaries.length; i++) {
        const s = summaries[i];
        this.signalStateCache.set(s.intersectionId, {
          axisA: s.currentState.axisA.vehicle,
          axisB: s.currentState.axisB.vehicle,
          isScramble: s.isScramble,
        });
      }
    }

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

    let mode: PlayerAutopilotMode = "cruising";
    let targetX = posX + fwdX * 10.0;
    let targetZ = posZ + fwdZ * 10.0;
    let accelMps2 = 0;
    let desiredCruiseMps = 10.0;
    let mustHoldStop = false;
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
        this.inBridge = false;
        this.bridgeCurve = null;
        this.currentEdgeIndex = -1;
      } else {
        mode = "turning";
        const turnSpeedCap =
          curve.turnKind === "left" || curve.turnKind === "right" || curve.turnKind === "uturn"
            ? AUTOPILOT_DRIVER_PROFILE.turnSpeedMps
            : 10.5;
        desiredCruiseMps = turnSpeedCap;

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
          AUTOPILOT_DRIVER_PROFILE,
        );
        const leadNpc = this.findLeadNpcAhead(posX, posZ, headingRad, npcAgents);
        if (leadNpc) {
          const npcAccel = computeIdmAcceleration(
            effectiveForwardMps,
            desiredCruiseMps,
            leadNpc.netGapM,
            effectiveForwardMps - leadNpc.speedMps,
            AUTOPILOT_DRIVER_PROFILE,
          );
          if (npcAccel < accelMps2) {
            accelMps2 = npcAccel;
            mode = "following";
            if (leadNpc.netGapM < 5.0) {
              mustHoldStop = true;
            }
          }
        }

        turnSignal =
          curve.turnKind === "left" ? "left" : curve.turnKind === "right" ? "right" : "off";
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

      let curEdge = this.compiledEdges[this.currentEdgeIndex];
      if (this.plannedNextEdgeIndex < 0) {
        const planned = this.chooseNextTransition(this.currentEdgeIndex);
        if (planned) {
          this.plannedNextEdgeIndex = planned.edgeIndex;
          this.plannedTurnKind = planned.turnKind;
        }
      }

      // 車線終端到達 → 交差点ブリッジ進入または直結エッジ遷移
      const remainingBeforeMove = curEdge.totalLength - this.currentArcS;
      const pastEndProj =
        (posX - curEdge.endX) * curEdge.endTx + (posZ - curEdge.endZ) * curEdge.endTz;
      const shouldTransitionEdge =
        (remainingBeforeMove <= 1.8 || pastEndProj >= -1.2) && this.plannedNextEdgeIndex >= 0;
      if (shouldTransitionEdge) {
        const nextIdx = this.plannedNextEdgeIndex;
        const nextEdge = this.compiledEdges[nextIdx];
        const gapDist = Math.hypot(nextEdge.startX - curEdge.endX, nextEdge.startZ - curEdge.endZ);
        this.laneChangeActive = false;
        this.laneChangeDir = 0;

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
          this.bridgeS = this.projectPointOntoBezierS(curve, posX, posZ);
          const lookaheadDist = clamp(4.8 + effectiveForwardMps * 0.38, 4.8, 10.5);
          const lookPose = evaluateJunctionBezierPose(
            curve,
            Math.min(curve.totalLength, this.bridgeS + lookaheadDist),
          );
          targetX = lookPose.x;
          targetZ = lookPose.z;
          desiredCruiseMps =
            turnKind === "left" || turnKind === "right" || turnKind === "uturn"
              ? AUTOPILOT_DRIVER_PROFILE.turnSpeedMps
              : 10.5;
          accelMps2 = computeIdmAcceleration(
            effectiveForwardMps,
            desiredCruiseMps,
            Infinity,
            0,
            AUTOPILOT_DRIVER_PROFILE,
          );
          mode = "turning";
          turnSignal = turnKind === "left" ? "left" : turnKind === "right" ? "right" : "off";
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
        }
      }

      if (!this.inBridge) {
        const remainingToEnd = curEdge.totalLength - this.currentArcS;
        const speedLimitMps = clamp(
          (curEdge.edge.speedLimit / 3.6) * AUTOPILOT_DRIVER_PROFILE.cruiseFactor,
          4.5,
          16.5,
        );
        const surfaceLatScale = SURFACE_LATERAL_ACCEL_SCALE[roadSurface];
        const curvatureCap = this.sampleCurvatureLookaheadSpeedLimit(
          curEdge,
          this.currentArcS,
          AUTOPILOT_DRIVER_PROFILE.maxLateralAccelMps2 * surfaceLatScale,
        );

        let turnApproachCap = speedLimitMps;
        const isTurningSoon =
          remainingToEnd < 30.0 &&
          (this.plannedTurnKind === "left" ||
            this.plannedTurnKind === "right" ||
            this.plannedTurnKind === "uturn");
        if (isTurningSoon) {
          const blend = 1.0 - clamp(remainingToEnd / 30.0, 0, 1);
          turnApproachCap =
            speedLimitMps + (AUTOPILOT_DRIVER_PROFILE.turnSpeedMps - speedLimitMps) * blend;
          mode = "turning";
        }
        desiredCruiseMps = Math.max(2.5, Math.min(speedLimitMps, curvatureCap, turnApproachCap));

        accelMps2 = computeIdmAcceleration(
          effectiveForwardMps,
          desiredCruiseMps,
          Infinity,
          0,
          AUTOPILOT_DRIVER_PROFILE,
        );

        let hasStopConstraint = false;
        const computeStopApproachAccel = (targetDistM: number): number => {
          if (targetDistM <= 1.8) {
            return effectiveForwardMps > 0.12 ? -5.0 : -1.5;
          }
          // 目標停止距離 d に対する減速包絡線（滑らかに停止線手前 1.8m まで寄せて確実に停止）
          const envelopeSpeed = Math.max(
            2.2,
            Math.sqrt(2.0 * 2.2 * Math.max(0.1, targetDistM - 1.2)),
          );
          const boundedSpeed = Math.min(desiredCruiseMps, envelopeSpeed);
          if (effectiveForwardMps <= boundedSpeed) {
            return computeIdmAcceleration(
              effectiveForwardMps,
              boundedSpeed,
              Infinity,
              0,
              AUTOPILOT_DRIVER_PROFILE,
            );
          }
          const reqDecel =
            -(effectiveForwardMps * effectiveForwardMps - boundedSpeed * boundedSpeed) /
            Math.max(0.8, 2.0 * (targetDistM - 1.2));
          return Math.min(-0.9, reqDecel);
        };

        // 1. 信号制御（赤・赤右折矢印・黄信号ジレンマ・スクランブル）
        let currentSignalAspect: string | null = null;
        if (curEdge.edge.endJunctionId) {
          const sig = this.signalStateCache.get(curEdge.edge.endJunctionId);
          if (sig && remainingToEnd < 44.0 && remainingToEnd > 1.8) {
            const aspect = curEdge.signalAxis === "axis_a" ? sig.axisA : sig.axisB;
            currentSignalAspect = aspect;
            const stopLineOffsetM = 4.4;
            const distToStopLineM = remainingToEnd - stopLineOffsetM;
            const isStrictRedStop =
              aspect === "red" ||
              (aspect === "red_right_arrow" && this.plannedTurnKind !== "right");
            const decision = isStrictRedStop
              ? "stop"
              : evaluateSignalDecision(
                  aspect,
                  sig.isScramble,
                  this.plannedTurnKind,
                  effectiveForwardMps,
                  Math.max(0, distToStopLineM),
                );
            if (decision === "stop") {
              hasStopConstraint = true;
              mustHoldStop = distToStopLineM <= 2.2;
              mode = "signal_stop";
              const sigAccel = computeStopApproachAccel(distToStopLineM);
              if (sigAccel < accelMps2) {
                accelMps2 = sigAccel;
              }
            }
          }
        }

        // 2. 一時停止線（hasStopText）の完全停止＋保持
        const needsStopSignHold =
          curEdge.hasStopSignAtEnd && this.stopSignClearedEdgeIndex !== this.currentEdgeIndex;
        if (needsStopSignHold && remainingToEnd < 32.0) {
          const stopDistM = Math.max(0.05, remainingToEnd - 4.4);
          if (remainingToEnd <= 9.0 && effectiveForwardMps <= 0.45) {
            this.stopSignWaitSec += dt;
            if (this.stopSignWaitSec >= AUTOPILOT_DRIVER_PROFILE.stopSignHoldSec) {
              this.stopSignClearedEdgeIndex = this.currentEdgeIndex;
            } else {
              hasStopConstraint = true;
              mustHoldStop = true;
              mode = "stop_sign";
              accelMps2 = Math.min(accelMps2, -AUTOPILOT_DRIVER_PROFILE.comfortDecelMps2);
            }
          } else {
            hasStopConstraint = true;
            mustHoldStop = stopDistM <= 2.2;
            mode = "stop_sign";
            const signAccel = computeStopApproachAccel(stopDistM);
            if (signAccel < accelMps2) {
              accelMps2 = signAccel;
            }
          }
        }

        // 3. 青信号右折時の対向直進車譲り
        const checkRightYield =
          this.plannedTurnKind === "right" &&
          remainingToEnd < 20.0 &&
          remainingToEnd > 0.5 &&
          !hasStopConstraint &&
          currentSignalAspect !== "red_right_arrow";
        if (
          checkRightYield &&
          this.isOncomingConflictForRightTurn(curEdge, this.plannedNextEdgeIndex, npcAgents)
        ) {
          this.yieldWaitSec += dt;
          hasStopConstraint = true;
          mustHoldStop = remainingToEnd < 6.0;
          mode = "yielding";
          const yieldDist = Math.max(0.05, remainingToEnd - 3.8);
          const yieldAccel = computeStopLineIdmAcceleration(
            effectiveForwardMps,
            desiredCruiseMps,
            yieldDist,
            AUTOPILOT_DRIVER_PROFILE,
          );
          if (yieldAccel < accelMps2) {
            accelMps2 = yieldAccel;
          }
        } else {
          this.yieldWaitSec = 0;
        }

        // 4. 先行 NPC 車両追従（IDM）＆ 遅延時 MOBIL 車線変更
        const leadNpc = this.findLeadNpcAhead(posX, posZ, headingRad, npcAgents);
        if (leadNpc) {
          const npcAccel = computeIdmAcceleration(
            effectiveForwardMps,
            desiredCruiseMps,
            leadNpc.netGapM,
            effectiveForwardMps - leadNpc.speedMps,
            AUTOPILOT_DRIVER_PROFILE,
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
            const started = this.tryStartLaneChange(
              curEdge,
              this.currentArcS,
              effectiveForwardMps,
              leadNpc.netGapM,
              leadNpc.speedMps,
              npcAgents,
            );
            if (started) {
              curEdge = this.compiledEdges[this.currentEdgeIndex];
            }
          }
        } else {
          this.blockedByVehicleTimerSec = 0;
        }

        // 5. Lookahead Pure Pursuit 目標座標の算出（車線変更中はスムーズに横方向補間）
        const activeLookaheadDist = isTurningSoon
          ? clamp(4.8 + effectiveForwardMps * 0.4, 4.8, 12.0)
          : clamp(6.0 + effectiveForwardMps * 0.55, 6.0, 22.0);
        const lookaheadPt = this.sampleLookaheadOnEdgeRoute(
          this.currentEdgeIndex,
          this.currentArcS + activeLookaheadDist,
        );
        targetX = lookaheadPt.x;
        targetZ = lookaheadPt.z;

        if (
          this.laneChangeActive &&
          this.laneChangeFromEdgeIndex >= 0 &&
          this.laneChangeFromEdgeIndex < this.compiledEdges.length
        ) {
          this.laneChangeFromArcS += effectiveForwardMps * dt;
          this.laneChangeProgress += dt / Math.max(0.5, this.laneChangeDurationSec);
          if (this.laneChangeProgress >= 1.0) {
            this.laneChangeActive = false;
            this.laneChangeDir = 0;
          } else {
            const fromEdge = this.compiledEdges[this.laneChangeFromEdgeIndex];
            const fromPt = this.sampleLookaheadOnEdgeRoute(
              this.laneChangeFromEdgeIndex,
              Math.min(fromEdge.totalLength, this.laneChangeFromArcS + activeLookaheadDist),
            );
            const alpha = computeSmoothstep01(this.laneChangeProgress);
            targetX = fromPt.x + (lookaheadPt.x - fromPt.x) * alpha;
            targetZ = fromPt.z + (lookaheadPt.z - fromPt.z) * alpha;
            mode = "lane_change";
          }
        }

        // 6. ウインカー推奨
        if (this.laneChangeActive) {
          turnSignal = this.laneChangeDir === -1 ? "left" : "right";
        } else if (
          remainingToEnd < 32.0 &&
          (this.plannedTurnKind === "left" || this.plannedTurnKind === "right")
        ) {
          turnSignal = this.plannedTurnKind;
        } else {
          turnSignal = "off";
        }

        roadName = curEdge.edge.roadName;
        laneId = curEdge.edge.laneId;
        nextTurn = this.plannedTurnKind;
      }
    }

    // 操舵入力とペダル操作の統合＆操舵角速度制限
    const rawSteer = computePurePursuitSteer({
      posX,
      posZ,
      headingRad,
      targetX,
      targetZ,
      speedKmh: vehicleState.speedKmh,
    });
    const maxSteerStep = 2.6 * dt;
    this.smoothedSteer = clamp(
      this.smoothedSteer + clamp(rawSteer - this.smoothedSteer, -maxSteerStep, maxSteerStep),
      -1.0,
      1.0,
    );

    const pedals = mapAutopilotAccelToPedals(accelMps2, forwardSpeedMps, mustHoldStop);

    this.lastStatus = {
      mode,
      targetSpeedKmh: Math.round(desiredCruiseMps * 3.6),
      roadName,
      laneId,
      nextTurn,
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
