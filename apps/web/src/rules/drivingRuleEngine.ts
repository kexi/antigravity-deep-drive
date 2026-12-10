import { logger } from "../core/logger";
import type { LaneArrowType } from "../roads/lanes/laneSchema";
import type { CreatedRoadSignInstance } from "../roads/roadSignSystem";
import type {
  PedestrianSignalAspect,
  SignalAxisGroup,
  VehicleSignalAspect,
} from "../roads/signals/signalSchema";
import type { TrafficSignalController } from "../roads/signals/trafficSignalController";
import type { TurnSignalState } from "../types";
import {
  DRIVING_RULE_CATALOG,
  computeDrivingScoreGrade,
  type DrivingRuleHudSnapshot,
  type DrivingRuleId,
  type DrivingRuleViolationEvent,
} from "./drivingRuleSchema";
import type { SpatialRoadRuleIndex, VehicleRoadRuleContext } from "./spatialRoadRuleIndex";

export interface DrivingRuleFrameInput {
  dt: number;
  enabled: boolean;
  position: { x: number; z: number };
  headingRad: number;
  speedKmh: number;
  gear: string;
  turnSignal: TurnSignalState;
  longitudinalG: number;
  lateralG: number;
  trafficSignalController?: TrafficSignalController;
  isPointOnSidewalk?: (x: number, z: number) => boolean;
  checkNpcProximity?: (
    x: number,
    z: number,
    headingRad: number,
  ) => { collided: boolean; nearestDistanceM: number; collidedAgentSpeedKmh: number };
}

export interface DrivingRuleUpdateResult {
  snapshot: DrivingRuleHudSnapshot;
  triggeredViolation: DrivingRuleViolationEvent | null;
}

interface PendingSignalApproach {
  junctionId: string;
  axis: Exclude<SignalAxisGroup, "scramble_all">;
  laneIndex: number;
  arrow: LaneArrowType;
  distanceM: number;
}

interface StopZoneTracker {
  zoneId: string;
  hasStopped: boolean;
  wasBeforeLine: boolean;
}

interface LaneTracker {
  roadId: string;
  direction: "inbound" | "oncoming";
  laneIndex: number;
}

interface PendingLaneChange {
  fromLaneIndex: number;
  toLaneIndex: number;
  roadId: string;
  direction: "inbound" | "oncoming";
  elapsedSec: number;
  inNoLaneChangeZone: boolean;
  hadRequiredSignal: boolean;
}

interface JunctionTurnTracker {
  junctionId: string;
  entryHeadingRad: number;
  sawLeftSignal: boolean;
  sawRightSignal: boolean;
}

const GRACE_PERIOD_SEC = 2.0;
const TOAST_DURATION_SEC = 4.5;
const MAX_HISTORY_ITEMS = 8;
const CLEAN_STREAK_REWARD_STEP_M = 500;
const SIGNAL_MEMORY_WINDOW_SEC = 2.0;

function normalizeAngleDeltaRad(delta: number): number {
  let d = ((delta + Math.PI) % (Math.PI * 2)) - Math.PI;
  if (d <= -Math.PI) {
    d += Math.PI * 2;
  }
  return d;
}

/**
 * 道路交通法準拠 リアルタイム運転評価・違反判定エンジン。
 *
 * How:
 * - `SpatialRoadRuleIndex` の O(1) 空間コンテキストと信号制御機・歩道ネットワーク・NPC 接触判定を統合し、
 *   全 8 種の交通違反（信号無視・速度超過・逆走・一時不停止・進路変更禁止・合図不履行・歩道通行・衝突）を判定する。
 * - ワープ/リセット直後のグレース期間・連続判定のヒステリシス・同一違反のクールダウンを備え誤検知を防ぐ。
 */
export class DrivingTrafficRuleEngine {
  private readonly spatialIndex: SpatialRoadRuleIndex;
  private enabled = true;
  private score = 100;
  private totalViolations = 0;
  private cleanStreakMeters = 0;
  private totalDrivenMeters = 0;
  private nextRewardMeters = CLEAN_STREAK_REWARD_STEP_M;
  private recentViolations: DrivingRuleViolationEvent[] = [];
  private activeToast: DrivingRuleViolationEvent | null = null;
  private toastRemainingSec = 0;
  private violationCounter = 0;
  private graceTimerSec = GRACE_PERIOD_SEC;

  private readonly cooldowns = new Map<string, number>();

  // 状態トラッカー
  private speedExcessTimerSec = 0;
  private wrongWayTimerSec = 0;
  private sidewalkTimerSec = 0;
  private prevSpeedKmh = 0;
  private lastLeftSignalAgoSec = 999;
  private lastRightSignalAgoSec = 999;

  private pendingSignalApproach: PendingSignalApproach | null = null;
  private stopZoneTracker: StopZoneTracker | null = null;
  private laneTracker: LaneTracker | null = null;
  private pendingLaneChange: PendingLaneChange | null = null;
  private junctionTurnTracker: JunctionTurnTracker | null = null;

  private latestSnapshot: DrivingRuleHudSnapshot;

  constructor(spatialIndex: SpatialRoadRuleIndex, initialEnabled = true) {
    this.spatialIndex = spatialIndex;
    this.enabled = initialEnabled;
    this.latestSnapshot = this.buildSnapshot(null, null, null, null, false, false, false);
  }

  public syncRoadSigns(signs: ReadonlyArray<CreatedRoadSignInstance>): void {
    this.spatialIndex.syncRoadSigns(signs);
  }

  public setEnabled(enabled: boolean): void {
    if (this.enabled === enabled) {
      return;
    }
    this.enabled = enabled;
    if (enabled) {
      this.notifyTeleportOrReset();
    } else {
      this.activeToast = null;
      this.toastRemainingSec = 0;
    }
    this.latestSnapshot = {
      ...this.latestSnapshot,
      enabled,
      activeToast: this.activeToast,
    };
  }

  public isEnabled(): boolean {
    return this.enabled;
  }

  public notifyTeleportOrReset(): void {
    this.graceTimerSec = GRACE_PERIOD_SEC;
    this.resetTrackersOnly();
  }

  public resetSession(): DrivingRuleHudSnapshot {
    this.score = 100;
    this.totalViolations = 0;
    this.cleanStreakMeters = 0;
    this.totalDrivenMeters = 0;
    this.nextRewardMeters = CLEAN_STREAK_REWARD_STEP_M;
    this.recentViolations = [];
    this.activeToast = null;
    this.toastRemainingSec = 0;
    this.cooldowns.clear();
    this.graceTimerSec = GRACE_PERIOD_SEC;
    this.resetTrackersOnly();
    this.latestSnapshot = this.buildSnapshot(null, null, null, null, false, false, false);
    return this.latestSnapshot;
  }

  public getSnapshot(): DrivingRuleHudSnapshot {
    return this.latestSnapshot;
  }

  private resetTrackersOnly(): void {
    this.speedExcessTimerSec = 0;
    this.wrongWayTimerSec = 0;
    this.sidewalkTimerSec = 0;
    this.prevSpeedKmh = 0;
    this.lastLeftSignalAgoSec = 999;
    this.lastRightSignalAgoSec = 999;
    this.pendingSignalApproach = null;
    this.stopZoneTracker = null;
    this.laneTracker = null;
    this.pendingLaneChange = null;
    this.junctionTurnTracker = null;
  }

  private tickTimers(dt: number): void {
    if (this.graceTimerSec > 0) {
      this.graceTimerSec = Math.max(0, this.graceTimerSec - dt);
    }
    if (this.toastRemainingSec > 0) {
      this.toastRemainingSec = Math.max(0, this.toastRemainingSec - dt);
      if (this.toastRemainingSec <= 0) {
        this.activeToast = null;
      }
    }
    for (const [key, remaining] of this.cooldowns.entries()) {
      const next = remaining - dt;
      if (next <= 0) {
        this.cooldowns.delete(key);
      } else {
        this.cooldowns.set(key, next);
      }
    }
  }

  private triggerViolation(
    ruleId: DrivingRuleId,
    targetKey: string,
    params: {
      roadName: string;
      speedKmh: number;
      speedLimitKmh: number | null;
      detail: string;
      penaltyOverride?: number;
      severityOverride?: DrivingRuleViolationEvent["severity"];
    },
  ): DrivingRuleViolationEvent | null {
    const cooldownKey = `${ruleId}:${targetKey}`;
    const isOnCooldown = (this.cooldowns.get(cooldownKey) ?? 0) > 0;
    if (isOnCooldown) {
      return null;
    }

    const def = DRIVING_RULE_CATALOG[ruleId];
    const penaltyPoints = params.penaltyOverride ?? def.penaltyPoints;
    const severity = params.severityOverride ?? def.severity;
    this.cooldowns.set(cooldownKey, def.cooldownSec);

    this.violationCounter += 1;
    this.score = Math.max(0, this.score - penaltyPoints);
    this.totalViolations += 1;
    this.cleanStreakMeters = 0;
    this.nextRewardMeters = CLEAN_STREAK_REWARD_STEP_M;

    const event: DrivingRuleViolationEvent = {
      id: `viol-${this.violationCounter}`,
      ruleId,
      severity,
      statuteArticle: def.statuteArticle,
      penaltyPoints,
      timestampMs: Date.now(),
      roadName: params.roadName,
      speedKmh: Math.round(params.speedKmh),
      speedLimitKmh: params.speedLimitKmh,
      detail: params.detail,
      titleJa: def.title.ja,
      titleEn: def.title.en,
      titleZh: def.title.zh,
    };

    this.recentViolations = [event, ...this.recentViolations].slice(0, MAX_HISTORY_ITEMS);
    this.activeToast = event;
    this.toastRemainingSec = TOAST_DURATION_SEC;

    logger.warn("driving-rules", "driving_rule.violation", `${def.title.ja}: ${params.detail}`, {
      ruleId,
      severity,
      statuteArticle: def.statuteArticle,
      penaltyPoints,
      score: this.score,
      roadName: params.roadName,
      speedKmh: Math.round(params.speedKmh),
      speedLimitKmh: params.speedLimitKmh,
    });

    return event;
  }

  public update(input: DrivingRuleFrameInput): DrivingRuleUpdateResult {
    const dt = Math.max(0, Math.min(0.1, Number.isFinite(input.dt) ? input.dt : 0));
    this.enabled = input.enabled;
    this.tickTimers(dt);

    const ctx = this.spatialIndex.queryContext(
      input.position.x,
      input.position.z,
      input.headingRad,
    );

    // ウインカー履歴タイマー更新
    if (input.turnSignal === "left") {
      this.lastLeftSignalAgoSec = 0;
    } else {
      this.lastLeftSignalAgoSec += dt;
    }
    if (input.turnSignal === "right") {
      this.lastRightSignalAgoSec = 0;
    } else {
      this.lastRightSignalAgoSec += dt;
    }

    if (!this.enabled) {
      this.prevSpeedKmh = input.speedKmh;
      this.latestSnapshot = this.buildSnapshot(ctx, null, null, null, false, false, false);
      return { snapshot: this.latestSnapshot, triggeredViolation: null };
    }

    const roadName = ctx.matchedEdge?.roadName ?? ctx.insideJunction?.name ?? "Tokyo Road";
    const speedLimit = ctx.effectiveSpeedLimitKmh;

    // 接近信号現示の解決（HUD表示 & 進入判定共通）
    let approachingSignalAspect: VehicleSignalAspect | null = null;
    let approachingSignalPedAspect: PedestrianSignalAspect | null = null;
    let approachingSignalDistanceM: number | null = null;

    const signalSummaries = input.trafficSignalController?.getIntersectionSummaries();
    const findSignalSummary = (junctionId: string) =>
      signalSummaries?.find((s) => s.intersectionId === junctionId);

    const isApproachingSignalJunction =
      ctx.matchedEdge !== null &&
      ctx.matchedEdge.endJunctionId !== null &&
      ctx.headingDotTangent > 0.4 &&
      ctx.remainingToEdgeEndM <= 35.0;

    if (
      isApproachingSignalJunction &&
      ctx.matchedEdge?.endJunctionId &&
      ctx.approachingSignalAxis
    ) {
      const summary = findSignalSummary(ctx.matchedEdge.endJunctionId);
      if (summary) {
        const axisPair =
          ctx.approachingSignalAxis === "axis_a"
            ? summary.currentState.axisA
            : summary.currentState.axisB;
        approachingSignalAspect =
          summary.isScramble && summary.currentState.scramblePedestrian !== "red"
            ? "red"
            : axisPair.vehicle;
        approachingSignalPedAspect = summary.isScramble
          ? summary.currentState.scramblePedestrian
          : axisPair.pedestrian;
        approachingSignalDistanceM = Number(ctx.remainingToEdgeEndM.toFixed(1));
      }
    }

    // グレース期間中は違反判定のみ抑止し、走行距離と状態は安定させる
    if (this.graceTimerSec > 0) {
      this.prevSpeedKmh = input.speedKmh;
      this.latestSnapshot = this.buildSnapshot(
        ctx,
        approachingSignalAspect,
        approachingSignalPedAspect,
        approachingSignalDistanceM,
        false,
        false,
        Boolean(ctx.activeStopZone),
      );
      return { snapshot: this.latestSnapshot, triggeredViolation: null };
    }

    // 走行距離＆無違反スコア回復
    if (input.speedKmh >= 3.0 && input.gear !== "R") {
      const ds = (input.speedKmh / 3.6) * dt;
      this.totalDrivenMeters += ds;
      this.cleanStreakMeters += ds;
      if (this.cleanStreakMeters >= this.nextRewardMeters) {
        this.nextRewardMeters += CLEAN_STREAK_REWARD_STEP_M;
        this.score = Math.min(100, this.score + 2);
      }
    }

    let firstViolation: DrivingRuleViolationEvent | null = null;
    const recordFirst = (ev: DrivingRuleViolationEvent | null): void => {
      if (ev && !firstViolation) {
        firstViolation = ev;
      }
    };

    // 1. 信号無視判定 (red_light)
    if (this.pendingSignalApproach) {
      const prevApp = this.pendingSignalApproach;
      const enteredTargetJunction = ctx.insideJunction?.id === prevApp.junctionId;
      const crossedStopEdge =
        ctx.matchedEdge?.endJunctionId === prevApp.junctionId &&
        ctx.remainingToEdgeEndM < 1.2 &&
        prevApp.distanceM >= 1.2;

      if ((enteredTargetJunction || crossedStopEdge) && input.speedKmh >= 6.0) {
        const summary = findSignalSummary(prevApp.junctionId);
        if (summary) {
          const axisState =
            prevApp.axis === "axis_a" ? summary.currentState.axisA : summary.currentState.axisB;
          const isScramblePedActive =
            summary.isScramble && summary.currentState.scramblePedestrian !== "red";
          const isRedPhase = isScramblePedActive || axisState.vehicle === "red";
          const isRightArrowPhase = !isScramblePedActive && axisState.vehicle === "red_right_arrow";

          let isSignalViolation = isRedPhase;
          if (isRightArrowPhase) {
            const isRightTurnCapableLane =
              prevApp.laneIndex === 0 || prevApp.arrow.includes("right");
            const isSignalingOrTurningRight =
              input.turnSignal === "right" ||
              this.lastRightSignalAgoSec <= SIGNAL_MEMORY_WINDOW_SEC;
            isSignalViolation = !(isRightTurnCapableLane && isSignalingOrTurningRight);
          }

          if (isSignalViolation) {
            recordFirst(
              this.triggerViolation("red_light", prevApp.junctionId, {
                roadName,
                speedKmh: input.speedKmh,
                speedLimitKmh: speedLimit,
                detail: `${prevApp.junctionId} の赤信号交差点へ ${Math.round(input.speedKmh)} km/h で進入`,
              }),
            );
          }
        }
        this.pendingSignalApproach = null;
      }
    }

    const shouldTrackApproach =
      ctx.insideJunction === null &&
      ctx.matchedEdge !== null &&
      ctx.matchedEdge.endJunctionId !== null &&
      ctx.approachingSignalAxis !== null &&
      ctx.headingDotTangent > 0.45 &&
      ctx.remainingToEdgeEndM <= 18.0 &&
      ctx.remainingToEdgeEndM >= 1.2;

    if (
      shouldTrackApproach &&
      ctx.matchedEdge &&
      ctx.matchedEdge.endJunctionId &&
      ctx.approachingSignalAxis
    ) {
      this.pendingSignalApproach = {
        junctionId: ctx.matchedEdge.endJunctionId,
        axis: ctx.approachingSignalAxis,
        laneIndex: ctx.matchedEdge.laneIndex,
        arrow: ctx.matchedEdge.arrow,
        distanceM: ctx.remainingToEdgeEndM,
      };
    } else if (
      this.pendingSignalApproach &&
      ctx.insideJunction?.id !== this.pendingSignalApproach.junctionId &&
      ctx.matchedEdge?.endJunctionId !== this.pendingSignalApproach.junctionId
    ) {
      this.pendingSignalApproach = null;
    }

    // 2. 最高速度超過判定 (speed_excess)
    if (speedLimit !== null && input.speedKmh >= speedLimit + 10.0) {
      this.speedExcessTimerSec += dt;
      if (this.speedExcessTimerSec >= 1.8) {
        const excessKmh = input.speedKmh - speedLimit;
        const isSevere = excessKmh >= 25.0;
        recordFirst(
          this.triggerViolation("speed_excess", ctx.matchedEdge?.roadId ?? "global", {
            roadName,
            speedKmh: input.speedKmh,
            speedLimitKmh: speedLimit,
            penaltyOverride: isSevere ? 16 : 8,
            severityOverride: isSevere ? "major" : "minor",
            detail: `制限 ${speedLimit} km/h に対し ${Math.round(input.speedKmh)} km/h (+${Math.round(excessKmh)} km/h)`,
          }),
        );
        this.speedExcessTimerSec = 0;
      }
    } else {
      this.speedExcessTimerSec = Math.max(0, this.speedExcessTimerSec - dt * 2.0);
    }

    // 3. 逆走判定 (wrong_way)
    const matchedWidth = ctx.matchedEdge?.samples[0]?.width ?? 3.25;
    const isWrongWayNow =
      ctx.insideJunction === null &&
      input.gear !== "R" &&
      input.speedKmh >= 8.0 &&
      ctx.matchedEdge !== null &&
      ctx.lateralOffsetM <= matchedWidth * 0.65 &&
      ctx.headingDotTangent < -0.55;

    if (isWrongWayNow) {
      this.wrongWayTimerSec += dt;
      if (this.wrongWayTimerSec >= 1.8) {
        recordFirst(
          this.triggerViolation("wrong_way", ctx.matchedEdge!.roadId, {
            roadName,
            speedKmh: input.speedKmh,
            speedLimitKmh: speedLimit,
            detail: `${roadName} で対向車線を逆走中`,
          }),
        );
        this.wrongWayTimerSec = 0.7;
      }
    } else {
      this.wrongWayTimerSec = Math.max(0, this.wrongWayTimerSec - dt * 2.5);
    }
    const isWrongWayWarning = this.wrongWayTimerSec >= 0.6;

    // 4. 指定場所一時不停止判定 (stop_line_failure)
    let approachingStopRequired = false;
    if (ctx.activeStopZone) {
      const zoneId = ctx.activeStopZone.zone.id;
      const isJunctionStopManagedBySignal =
        zoneId.startsWith("junction-stop:") &&
        Boolean(findSignalSummary(zoneId.split(":")[1] ?? ""));

      if (!isJunctionStopManagedBySignal) {
        if (!this.stopZoneTracker || this.stopZoneTracker.zoneId !== zoneId) {
          this.stopZoneTracker = {
            zoneId,
            hasStopped: input.speedKmh <= 2.5,
            wasBeforeLine: ctx.activeStopZone.signedPosFromStopLineM < 0.2,
          };
        } else {
          if (input.speedKmh <= 2.5) {
            this.stopZoneTracker.hasStopped = true;
          }
          const crossedStopLine =
            this.stopZoneTracker.wasBeforeLine && ctx.activeStopZone.signedPosFromStopLineM >= 0.5;
          if (crossedStopLine && !this.stopZoneTracker.hasStopped && input.speedKmh >= 4.0) {
            recordFirst(
              this.triggerViolation("stop_line_failure", zoneId, {
                roadName,
                speedKmh: input.speedKmh,
                speedLimitKmh: speedLimit,
                detail: `一時停止線の手前で停止せず ${Math.round(input.speedKmh)} km/h で通過`,
              }),
            );
            this.stopZoneTracker.wasBeforeLine = false;
          } else if (ctx.activeStopZone.signedPosFromStopLineM < 0.2) {
            this.stopZoneTracker.wasBeforeLine = true;
          }
        }
        approachingStopRequired = !this.stopZoneTracker.hasStopped;
      }
    } else {
      this.stopZoneTracker = null;
    }

    // 5 & 6a. 車線変更に伴う進路変更禁止違反 (no_lane_change) ＆ 合図不履行 (turn_signal_omission)
    const inNoLaneChangeZone =
      ctx.insideJunction === null &&
      ctx.matchedEdge !== null &&
      ctx.hasAdjacentLane &&
      ctx.headingDotTangent > 0.7 &&
      ctx.remainingToEdgeEndM <= 30.0 &&
      ctx.remainingToEdgeEndM >= 2.0;

    if (ctx.insideJunction === null && ctx.matchedEdge !== null && ctx.headingDotTangent > 0.7) {
      const curRoadId = ctx.matchedEdge.roadId;
      const curDir = ctx.matchedEdge.direction;
      const curLane = ctx.matchedEdge.laneIndex;

      if (this.pendingLaneChange) {
        if (
          this.pendingLaneChange.roadId === curRoadId &&
          this.pendingLaneChange.direction === curDir &&
          this.pendingLaneChange.toLaneIndex === curLane
        ) {
          this.pendingLaneChange.elapsedSec += dt;
          const requiredSig: "left" | "right" =
            this.pendingLaneChange.toLaneIndex > this.pendingLaneChange.fromLaneIndex
              ? "left"
              : "right";
          if (input.turnSignal === requiredSig) {
            this.pendingLaneChange.hadRequiredSignal = true;
          }

          if (this.pendingLaneChange.elapsedSec >= 0.4 && input.speedKmh >= 8.0) {
            if (this.pendingLaneChange.inNoLaneChangeZone || inNoLaneChangeZone) {
              recordFirst(
                this.triggerViolation("no_lane_change", curRoadId, {
                  roadName,
                  speedKmh: input.speedKmh,
                  speedLimitKmh: speedLimit,
                  detail: `${roadName} の交差点手前 30m 進路変更禁止区間で車線変更`,
                }),
              );
            }
            if (input.speedKmh >= 15.0 && !this.pendingLaneChange.hadRequiredSignal) {
              recordFirst(
                this.triggerViolation("turn_signal_omission", `${curRoadId}:lane`, {
                  roadName,
                  speedKmh: input.speedKmh,
                  speedLimitKmh: speedLimit,
                  detail: `${roadName} でウインカー合図なしに車線変更`,
                }),
              );
            }
            this.laneTracker = { roadId: curRoadId, direction: curDir, laneIndex: curLane };
            this.pendingLaneChange = null;
          }
        } else {
          this.pendingLaneChange = null;
          this.laneTracker = { roadId: curRoadId, direction: curDir, laneIndex: curLane };
        }
      } else if (
        this.laneTracker &&
        this.laneTracker.roadId === curRoadId &&
        this.laneTracker.direction === curDir &&
        this.laneTracker.laneIndex !== curLane
      ) {
        const requiredSig: "left" | "right" =
          curLane > this.laneTracker.laneIndex ? "left" : "right";
        const recentSignalOk =
          requiredSig === "left"
            ? this.lastLeftSignalAgoSec <= SIGNAL_MEMORY_WINDOW_SEC
            : this.lastRightSignalAgoSec <= SIGNAL_MEMORY_WINDOW_SEC;
        this.pendingLaneChange = {
          fromLaneIndex: this.laneTracker.laneIndex,
          toLaneIndex: curLane,
          roadId: curRoadId,
          direction: curDir,
          elapsedSec: dt,
          inNoLaneChangeZone,
          hadRequiredSignal: input.turnSignal === requiredSig || recentSignalOk,
        };
      } else {
        this.laneTracker = { roadId: curRoadId, direction: curDir, laneIndex: curLane };
      }
    } else {
      this.pendingLaneChange = null;
      if (ctx.insideJunction !== null) {
        this.laneTracker = null;
      }
    }

    // 6b. 交差点右左折時の合図不履行 (turn_signal_omission)
    if (ctx.insideJunction !== null) {
      const jId = ctx.insideJunction.id;
      if (!this.junctionTurnTracker || this.junctionTurnTracker.junctionId !== jId) {
        this.junctionTurnTracker = {
          junctionId: jId,
          entryHeadingRad: input.headingRad,
          sawLeftSignal:
            input.turnSignal === "left" || this.lastLeftSignalAgoSec <= SIGNAL_MEMORY_WINDOW_SEC,
          sawRightSignal:
            input.turnSignal === "right" || this.lastRightSignalAgoSec <= SIGNAL_MEMORY_WINDOW_SEC,
        };
      } else {
        if (input.turnSignal === "left") {
          this.junctionTurnTracker.sawLeftSignal = true;
        }
        if (input.turnSignal === "right") {
          this.junctionTurnTracker.sawRightSignal = true;
        }
      }
    } else if (this.junctionTurnTracker) {
      const tracker = this.junctionTurnTracker;
      this.junctionTurnTracker = null;
      const headingDelta = normalizeAngleDeltaRad(input.headingRad - tracker.entryHeadingRad);
      const turnThresholdRad = (50 * Math.PI) / 180;
      if (input.speedKmh >= 8.0 && Math.abs(headingDelta) >= turnThresholdRad) {
        const isLeftTurn = headingDelta > 0;
        const hasSignaled = isLeftTurn ? tracker.sawLeftSignal : tracker.sawRightSignal;
        if (!hasSignaled) {
          recordFirst(
            this.triggerViolation("turn_signal_omission", tracker.junctionId, {
              roadName,
              speedKmh: input.speedKmh,
              speedLimitKmh: speedLimit,
              detail: isLeftTurn
                ? `交差点 (${tracker.junctionId}) で左折合図なし`
                : `交差点 (${tracker.junctionId}) で右折合図なし`,
            }),
          );
        }
      }
    }

    // 7. 歩道通行違反 (sidewalk_intrusion)
    const isOnSidewalkNow =
      ctx.insideJunction === null &&
      Boolean(input.isPointOnSidewalk?.(input.position.x, input.position.z));
    if (isOnSidewalkNow && input.speedKmh >= 6.0) {
      this.sidewalkTimerSec += dt;
      if (this.sidewalkTimerSec >= 0.9) {
        recordFirst(
          this.triggerViolation("sidewalk_intrusion", "sidewalk", {
            roadName,
            speedKmh: input.speedKmh,
            speedLimitKmh: speedLimit,
            detail: `${roadName} 付近の歩道上を走行`,
          }),
        );
        this.sidewalkTimerSec = 0;
      }
    } else {
      this.sidewalkTimerSec = Math.max(0, this.sidewalkTimerSec - dt * 2.5);
    }

    // 8. 衝突判定 (collision: NPC車両接触 + 物理衝撃G急減速)
    const npcProximity = input.checkNpcProximity?.(
      input.position.x,
      input.position.z,
      input.headingRad,
    );
    const isNpcCollision =
      Boolean(npcProximity?.collided) &&
      (input.speedKmh >= 5.0 || (npcProximity?.collidedAgentSpeedKmh ?? 0) >= 5.0);

    const speedDropKmh = this.prevSpeedKmh - input.speedKmh;
    const impactG = Math.hypot(input.longitudinalG, input.lateralG);
    const isHardImpactCollision =
      this.prevSpeedKmh >= 20.0 && speedDropKmh >= 18.0 && impactG >= 2.6;

    if (isNpcCollision) {
      recordFirst(
        this.triggerViolation("collision", "npc", {
          roadName,
          speedKmh: input.speedKmh,
          speedLimitKmh: speedLimit,
          detail: `交通車両と接触 (${Math.round(input.speedKmh)} km/h)`,
        }),
      );
    } else if (isHardImpactCollision) {
      recordFirst(
        this.triggerViolation("collision", "obstacle", {
          roadName,
          speedKmh: input.speedKmh,
          speedLimitKmh: speedLimit,
          detail: `道路構造物・障害物と衝突 (衝撃 ${impactG.toFixed(1)}G)`,
        }),
      );
    }

    this.prevSpeedKmh = input.speedKmh;
    this.latestSnapshot = this.buildSnapshot(
      ctx,
      approachingSignalAspect,
      approachingSignalPedAspect,
      approachingSignalDistanceM,
      isWrongWayWarning,
      isOnSidewalkNow && input.speedKmh >= 6.0,
      approachingStopRequired,
    );

    return {
      snapshot: this.latestSnapshot,
      triggeredViolation: firstViolation,
    };
  }

  private buildSnapshot(
    ctx: VehicleRoadRuleContext | null,
    approachingSignalAspect: VehicleSignalAspect | null,
    approachingSignalPedAspect: PedestrianSignalAspect | null,
    approachingSignalDistanceM: number | null,
    isWrongWayWarning: boolean,
    isOnSidewalkWarning: boolean,
    approachingStopRequired: boolean,
  ): DrivingRuleHudSnapshot {
    const speedLimit = ctx?.effectiveSpeedLimitKmh ?? null;
    const isOverSpeedLimit = speedLimit !== null && this.prevSpeedKmh > speedLimit + 2.0;
    const inNoLaneChangeZone = Boolean(
      ctx &&
      ctx.insideJunction === null &&
      ctx.matchedEdge !== null &&
      ctx.hasAdjacentLane &&
      ctx.headingDotTangent > 0.7 &&
      ctx.remainingToEdgeEndM <= 30.0 &&
      ctx.remainingToEdgeEndM >= 2.0,
    );

    return {
      enabled: this.enabled,
      score: this.score,
      grade: computeDrivingScoreGrade(this.score),
      totalViolations: this.totalViolations,
      cleanStreakMeters: Math.round(this.cleanStreakMeters),
      totalDrivenMeters: Math.round(this.totalDrivenMeters),
      currentRoadName: ctx?.matchedEdge?.roadName ?? ctx?.insideJunction?.name ?? null,
      currentSpeedLimitKmh: speedLimit,
      isOverSpeedLimit,
      isWrongWayWarning,
      isOnSidewalkWarning,
      approachingSignalAspect,
      approachingSignalPedAspect,
      approachingSignalDistanceM,
      approachingStopRequired,
      approachingStopDistanceM: ctx?.activeStopZone
        ? Number(ctx.activeStopZone.distanceToStopLineM.toFixed(1))
        : null,
      inNoLaneChangeZone,
      activeToast: this.activeToast,
      recentViolations: this.recentViolations,
    };
  }
}
