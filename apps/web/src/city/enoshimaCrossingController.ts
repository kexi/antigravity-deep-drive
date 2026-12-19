import { logger } from "../core/logger";

/**
 * 鎌倉高校前1号踏切（江ノ電 305F）の踏切ステートマシン・軌道サンプラー・警報機 Web Audio。
 *
 * 座標系はアンカー相対座標 `(0, 0) = 鎌倉高校前1号踏切中心` (+X=東, -Z=北, +Y=上)。
 * Node / Vitest 環境でも AudioContext に依存せず純粋関数・状態機械として単体検証可能。
 */

export type EnoshimaCrossingPhase = "idle" | "approaching" | "closing" | "passing" | "opening";
export type EnoshimaTrainDirection = "eastbound" | "westbound";

export interface EnoshimaTrackPoint2D {
  readonly x: number;
  readonly z: number;
}

export interface EnoshimaTrackPose {
  readonly x: number;
  readonly y: number;
  readonly z: number;
  readonly tangentX: number;
  readonly tangentZ: number;
  /** Three.js Y-up 右手系での進行方向ヨー角 (`+X` 基準ではなく `-Z` 基準の `atan2(tx, tz)`) */
  readonly yawRad: number;
  readonly offsetM: number;
}

export interface EnoshimaCrossingSnapshot {
  readonly phase: EnoshimaCrossingPhase;
  readonly cycleIndex: number;
  readonly cycleTimeSec: number;
  readonly cycleDurationSec: number;
  readonly direction: EnoshimaTrainDirection;
  /** 遮断桿の閉鎖進行度 (0 = 全開鉛直, 1 = 全閉水平。バウンス時はわずかに >1) */
  readonly gateProgress: number;
  /** 遮断桿の回転角 [rad] (0 = 上向き開, π/2 = 水平閉) */
  readonly gateAngleRad: number;
  readonly flashLeftActive: boolean;
  readonly flashRightActive: boolean;
  readonly flashLeftEmissive: number;
  readonly flashRightEmissive: number;
  readonly arrowEastActive: boolean;
  readonly arrowWestActive: boolean;
  /** 踏切中心 (0,0) からの符号付き軌道距離 [m]（東=+、西=-） */
  readonly trainOffsetM: number;
  readonly trainVisible: boolean;
  readonly trainHeadlightIntensity: number;
  readonly trainInteriorLightIntensity: number;
  readonly bellActive: boolean;
  readonly distanceToListenerM: number;
}

export interface EnoshimaCrossingOptions {
  /** 1 周期の長さ [sec]（既定: 32.0） */
  readonly cycleDurationSec?: number;
  /** 起動直後に 4〜8 秒で列車通過シーンが見える初期位相オフセット [sec]（既定: 3.5） */
  readonly initialOffsetSec?: number;
  /** レール踏面 Y 標高 [m]（路面 y=10.20m に対し踏切部ツライチ 10.22m） */
  readonly railTopY?: number;
  /** 初期ミュート状態 */
  readonly muted?: boolean;
  /** 警報機マスター音量 (0..1) */
  readonly masterVolume?: number;
  /** 外部オープンデータ由来の軌道ポリライン（アンカー相対 X/Z） */
  readonly trackPolyline?: ReadonlyArray<EnoshimaTrackPoint2D>;
}

export const ENOSHIMA_CROSSING_RAIL_TOP_Y = 10.22;
export const ENOSHIMA_TRAIN_LENGTH_M = 25.4;
export const ENOSHIMA_CROSSING_CYCLE_SEC = 32.0;
export const ENOSHIMA_FLASH_HDR_EMISSIVE = 4.5;

const PHASE_IDLE_START_END = 1.0;
const PHASE_APPROACHING_END = 4.5;
const PHASE_CLOSING_END = 7.5;
const PHASE_PASSING_END = 13.5;
const PHASE_OPENING_END = 16.5;

const DEFAULT_TRACK_HALF_SPAN_M = 580.0;
const DEFAULT_TRAIN_PASSING_SPEED_MPS = 10.5;
const DEFAULT_TRAIN_APPROACH_SPEED_MPS = 13.5;
const DEFAULT_INITIAL_OFFSET_SEC = 3.5;

/**
 * SSOT 基準のデフォルト江ノ電単線ポリライン（総延長 1,160m 超、鎌倉高校前駅と踏切中心を厳密通過）。
 * - 越谷/腰越方面 (-580m) → 鎌倉高校前駅 (-144.35, -12.54) → 踏切中心 (0, 0) → 七里ヶ浜方面 (+580m)
 */
export const DEFAULT_ENOSHIMA_TRACK_POLYLINE: ReadonlyArray<EnoshimaTrackPoint2D> = [
  { x: -580.0, z: -50.4 },
  { x: -340.0, z: -29.5 },
  { x: -144.35, z: -12.54 },
  { x: 0.0, z: 0.0 },
  { x: 180.0, z: 11.7 },
  { x: 380.0, z: 24.7 },
  { x: 580.0, z: 37.7 },
];

interface CompiledTrackSegment {
  readonly ax: number;
  readonly az: number;
  readonly bx: number;
  readonly bz: number;
  readonly length: number;
  readonly startS: number;
  readonly endS: number;
  readonly tx: number;
  readonly tz: number;
}

interface CompiledTrack {
  readonly segments: ReadonlyArray<CompiledTrackSegment>;
  readonly totalLength: number;
  readonly crossingS: number;
}

function compileTrackPolyline(points: ReadonlyArray<EnoshimaTrackPoint2D>): CompiledTrack {
  const safePoints = points.length >= 2 ? points : DEFAULT_ENOSHIMA_TRACK_POLYLINE;
  const segments: CompiledTrackSegment[] = [];
  let accumS = 0;

  let bestCrossingDistSq = Number.POSITIVE_INFINITY;
  let crossingS = 0;

  for (let i = 0; i < safePoints.length - 1; i += 1) {
    const a = safePoints[i]!;
    const b = safePoints[i + 1]!;
    const dx = b.x - a.x;
    const dz = b.z - a.z;
    const len = Math.hypot(dx, dz);
    if (len < 0.01) {
      continue;
    }
    const tx = dx / len;
    const tz = dz / len;
    const seg: CompiledTrackSegment = {
      ax: a.x,
      az: a.z,
      bx: b.x,
      bz: b.z,
      length: len,
      startS: accumS,
      endS: accumS + len,
      tx,
      tz,
    };
    segments.push(seg);

    // 踏切中心 (0, 0) への最近接位置を基準 s=0 に据える
    const proj = Math.max(0, Math.min(len, -(a.x * tx + a.z * tz)));
    const px = a.x + tx * proj;
    const pz = a.z + tz * proj;
    const distSq = px * px + pz * pz;
    if (distSq < bestCrossingDistSq) {
      bestCrossingDistSq = distSq;
      crossingS = accumS + proj;
    }
    accumS += len;
  }

  return {
    segments,
    totalLength: accumS,
    crossingS,
  };
}

function sampleCompiledTrack(
  track: CompiledTrack,
  offsetM: number,
  railTopY: number,
): EnoshimaTrackPose {
  const clampedS = Math.max(0, Math.min(track.totalLength, track.crossingS + offsetM));
  const lastIdx = Math.max(0, track.segments.length - 1);
  let chosen = track.segments[lastIdx]!;
  for (const seg of track.segments) {
    if (clampedS <= seg.endS) {
      chosen = seg;
      break;
    }
  }
  const localT = chosen.length > 1e-4 ? (clampedS - chosen.startS) / chosen.length : 0;
  const x = chosen.ax + (chosen.bx - chosen.ax) * localT;
  const z = chosen.az + (chosen.bz - chosen.az) * localT;
  return {
    x,
    y: railTopY,
    z,
    tangentX: chosen.tx,
    tangentZ: chosen.tz,
    yawRad: Math.atan2(chosen.tx, chosen.tz),
    offsetM: clampedS - track.crossingS,
  };
}

function clamp01(value: number): number {
  if (value <= 0) {
    return 0;
  }
  if (value >= 1) {
    return 1;
  }
  return value;
}

function easeOutQuad(t: number): number {
  const u = clamp01(t);
  return 1 - (1 - u) * (1 - u);
}

/**
 * 遮断桿降下時の重力加速 + ストッパー着座後の微細ダンピングバウンスを返す。
 */
function computeClosingGateProgress(normalizedT: number): number {
  const t = clamp01(normalizedT);
  if (t < 0.8) {
    // 0.0..0.8 で加速しながら閉鎖位置 (1.0) へ着座
    const p = t / 0.8;
    return p * p * (2.4 - 1.4 * p);
  }
  // 0.8..1.0 でわずかな先端の弾み（最大 ±4.5%）
  const bt = (t - 0.8) / 0.2;
  const bounce = Math.sin(bt * Math.PI * 2.5) * Math.exp(-bt * 4.2) * 0.045;
  return 1.0 + bounce;
}

/**
 * サイクル内時刻 [0..cycleDurationSec) から踏切状態を純粋計算する。
 */
export function evaluateEnoshimaCrossingState(
  cycleTimeSec: number,
  cycleIndex: number,
  cycleDurationSec = ENOSHIMA_CROSSING_CYCLE_SEC,
  distanceToListenerM = 12.0,
): EnoshimaCrossingSnapshot {
  const wrappedT = ((cycleTimeSec % cycleDurationSec) + cycleDurationSec) % cycleDurationSec;
  const direction: EnoshimaTrainDirection = cycleIndex % 2 === 0 ? "eastbound" : "westbound";
  const dirSign = direction === "eastbound" ? 1 : -1;

  let phase: EnoshimaCrossingPhase = "idle";
  let gateProgress = 0;
  let lampsEnabled = false;
  let bellActive = false;
  let trainSignedDistFromCenter = -DEFAULT_TRACK_HALF_SPAN_M;

  const passingMidT = (PHASE_CLOSING_END + PHASE_PASSING_END) * 0.5;
  const passingHalfWindow = (PHASE_PASSING_END - PHASE_CLOSING_END) * 0.5;

  if (wrappedT < PHASE_IDLE_START_END) {
    phase = "idle";
    gateProgress = 0;
    lampsEnabled = false;
    bellActive = false;
    trainSignedDistFromCenter = -(
      passingHalfWindow * DEFAULT_TRAIN_PASSING_SPEED_MPS +
      (PHASE_CLOSING_END - PHASE_IDLE_START_END) * DEFAULT_TRAIN_APPROACH_SPEED_MPS +
      36.0
    );
  } else if (wrappedT < PHASE_APPROACHING_END) {
    phase = "approaching";
    gateProgress = 0;
    lampsEnabled = true;
    bellActive = true;
    const remSec = PHASE_CLOSING_END - wrappedT;
    trainSignedDistFromCenter = -(
      passingHalfWindow * DEFAULT_TRAIN_PASSING_SPEED_MPS +
      remSec * DEFAULT_TRAIN_APPROACH_SPEED_MPS
    );
  } else if (wrappedT < PHASE_CLOSING_END) {
    phase = "closing";
    const norm = (wrappedT - PHASE_APPROACHING_END) / (PHASE_CLOSING_END - PHASE_APPROACHING_END);
    gateProgress = computeClosingGateProgress(norm);
    lampsEnabled = true;
    bellActive = true;
    const remSec = PHASE_CLOSING_END - wrappedT;
    trainSignedDistFromCenter = -(
      passingHalfWindow * DEFAULT_TRAIN_PASSING_SPEED_MPS +
      remSec * DEFAULT_TRAIN_APPROACH_SPEED_MPS
    );
  } else if (wrappedT < PHASE_PASSING_END) {
    phase = "passing";
    gateProgress = 1.0;
    lampsEnabled = true;
    bellActive = true;
    trainSignedDistFromCenter = (wrappedT - passingMidT) * DEFAULT_TRAIN_PASSING_SPEED_MPS;
  } else if (wrappedT < PHASE_OPENING_END) {
    phase = "opening";
    const norm = (wrappedT - PHASE_PASSING_END) / (PHASE_OPENING_END - PHASE_PASSING_END);
    gateProgress = 1.0 - easeOutQuad(norm);
    lampsEnabled = norm < 0.72;
    bellActive = norm < 0.25;
    const elapsedAfterPassing = wrappedT - PHASE_PASSING_END;
    trainSignedDistFromCenter =
      passingHalfWindow * DEFAULT_TRAIN_PASSING_SPEED_MPS +
      elapsedAfterPassing * DEFAULT_TRAIN_APPROACH_SPEED_MPS;
  } else {
    phase = "idle";
    gateProgress = 0;
    lampsEnabled = false;
    bellActive = false;
    const elapsedAfterPassing = wrappedT - PHASE_PASSING_END;
    trainSignedDistFromCenter =
      passingHalfWindow * DEFAULT_TRAIN_PASSING_SPEED_MPS +
      elapsedAfterPassing * DEFAULT_TRAIN_APPROACH_SPEED_MPS;
  }

  // 1Hz 交互点滅（0.5s ごとに左右が切り替わる）
  const halfSecToggle = Math.floor(wrappedT * 2.0) % 2 === 0;
  const flashLeftActive = lampsEnabled && halfSecToggle;
  const flashRightActive = lampsEnabled && !halfSecToggle;

  const trainOffsetM = Math.max(
    -DEFAULT_TRACK_HALF_SPAN_M,
    Math.min(DEFAULT_TRACK_HALF_SPAN_M, dirSign * trainSignedDistFromCenter),
  );
  const trainVisible = Math.abs(trainOffsetM) <= DEFAULT_TRACK_HALF_SPAN_M - 4.0;

  return {
    phase,
    cycleIndex,
    cycleTimeSec: wrappedT,
    cycleDurationSec,
    direction,
    gateProgress,
    gateAngleRad: gateProgress * (Math.PI * 0.5),
    flashLeftActive,
    flashRightActive,
    flashLeftEmissive: flashLeftActive ? ENOSHIMA_FLASH_HDR_EMISSIVE : 0.0,
    flashRightEmissive: flashRightActive ? ENOSHIMA_FLASH_HDR_EMISSIVE : 0.0,
    arrowEastActive: lampsEnabled && direction === "eastbound",
    arrowWestActive: lampsEnabled && direction === "westbound",
    trainOffsetM,
    trainVisible,
    trainHeadlightIntensity: trainVisible ? 3.6 : 0.0,
    trainInteriorLightIntensity: trainVisible ? 1.8 : 0.0,
    bellActive,
    distanceToListenerM,
  };
}

/**
 * Web Audio API による日本式踏切警報音（カン・カン・カン）の距離減衰シンセサイザー。
 */
class CrossingBellAudio {
  private ctx: AudioContext | null = null;
  private masterGain: GainNode | null = null;
  private muted = false;
  private volume = 0.38;
  private lastStrikeBucket = -1;
  private disposed = false;

  private ensureContext(): AudioContext | null {
    if (this.disposed) {
      return null;
    }
    const isBrowser = typeof window !== "undefined";
    if (!isBrowser) {
      return null;
    }
    if (this.ctx !== null) {
      if (this.ctx.state === "suspended") {
        void this.ctx.resume().catch(() => undefined);
      }
      return this.ctx;
    }
    const AudioCtor =
      window.AudioContext ||
      (window as unknown as { webkitAudioContext?: typeof AudioContext }).webkitAudioContext;
    if (!AudioCtor) {
      return null;
    }
    try {
      const ctx = new AudioCtor();
      const gain = ctx.createGain();
      gain.gain.value = this.muted ? 0 : this.volume;
      gain.connect(ctx.destination);
      this.ctx = ctx;
      this.masterGain = gain;
      return ctx;
    } catch {
      return null;
    }
  }

  public setMuted(muted: boolean): void {
    this.muted = muted;
    if (this.masterGain && this.ctx) {
      this.masterGain.gain.setTargetAtTime(muted ? 0 : this.volume, this.ctx.currentTime, 0.02);
    }
  }

  public setVolume(volume: number): void {
    this.volume = Math.max(0, Math.min(1, volume));
    if (this.masterGain && this.ctx && !this.muted) {
      this.masterGain.gain.setTargetAtTime(this.volume, this.ctx.currentTime, 0.02);
    }
  }

  public update(elapsedSec: number, bellActive: boolean, distanceM: number): void {
    if (!bellActive || this.muted || this.disposed) {
      this.lastStrikeBucket = -1;
      return;
    }
    // 2.0Hz（0.5秒周期）のクラシック踏切ベル
    const bucket = Math.floor(elapsedSec * 2.0);
    if (bucket === this.lastStrikeBucket) {
      return;
    }
    this.lastStrikeBucket = bucket;

    const attenuation = Math.max(0, Math.min(1, 1 / (1 + (Math.max(0, distanceM) / 22) ** 1.35)));
    if (attenuation < 0.03) {
      return;
    }

    const ctx = this.ensureContext();
    if (!ctx || !this.masterGain || ctx.state !== "running") {
      return;
    }

    const now = ctx.currentTime;
    const isHighTone = bucket % 2 === 0;
    const baseHz = isHighTone ? 742 : 708;
    const partials: ReadonlyArray<readonly [number, number]> = [
      [1.0, 0.55],
      [1.498, 0.25],
      [2.01, 0.22],
      [2.76, 0.14],
    ];

    for (const [ratio, amp] of partials) {
      const osc = ctx.createOscillator();
      const env = ctx.createGain();
      osc.type = "sine";
      osc.frequency.setValueAtTime(baseHz * ratio, now);

      const peak = amp * attenuation * 0.42;
      env.gain.setValueAtTime(0.0001, now);
      env.gain.exponentialRampToValueAtTime(Math.max(0.0002, peak), now + 0.008);
      env.gain.exponentialRampToValueAtTime(0.0001, now + 0.42);

      osc.connect(env);
      env.connect(this.masterGain);
      osc.start(now);
      osc.stop(now + 0.46);
    }
  }

  public dispose(): void {
    this.disposed = true;
    this.lastStrikeBucket = -1;
    if (this.ctx) {
      void this.ctx.close().catch(() => undefined);
      this.ctx = null;
      this.masterGain = null;
    }
  }
}

/**
 * 鎌倉高校前1号踏切ランタイムコントローラー。
 */
export class EnoshimaCrossingController {
  public readonly cycleDurationSec: number;
  public readonly initialOffsetSec: number;
  public readonly railTopY: number;

  private track: CompiledTrack;
  private elapsedSec = 0;
  private forcedPhase: EnoshimaCrossingPhase | null = null;
  private forcedTrainOffsetM: number | null = null;
  private lastPhase: EnoshimaCrossingPhase = "idle";
  private lastSnapshot: EnoshimaCrossingSnapshot;
  private readonly bellAudio = new CrossingBellAudio();

  constructor(options: EnoshimaCrossingOptions = {}) {
    this.cycleDurationSec = Math.max(18.0, options.cycleDurationSec ?? ENOSHIMA_CROSSING_CYCLE_SEC);
    this.initialOffsetSec = options.initialOffsetSec ?? DEFAULT_INITIAL_OFFSET_SEC;
    this.railTopY = options.railTopY ?? ENOSHIMA_CROSSING_RAIL_TOP_Y;
    this.track = compileTrackPolyline(options.trackPolyline ?? DEFAULT_ENOSHIMA_TRACK_POLYLINE);
    if (options.muted !== undefined) {
      this.bellAudio.setMuted(options.muted);
    }
    if (options.masterVolume !== undefined) {
      this.bellAudio.setVolume(options.masterVolume);
    }
    this.lastSnapshot = this.computeSnapshot(0, 12.0);
    this.lastPhase = this.lastSnapshot.phase;
  }

  /**
   * 外部 PLATEAU 実軌道ポリラインを差し替える（アンカー相対座標）。
   * 踏切中心 (0, 0) を通過しない断片セグメントは安全に拒否して既存軌道を保持する。
   */
  public setTrackPolyline(points: ReadonlyArray<EnoshimaTrackPoint2D>): boolean {
    const hasEnoughPoints = points.length >= 2;
    if (!hasEnoughPoints) {
      return false;
    }
    const candidate = compileTrackPolyline(points);
    const crossingPose = sampleCompiledTrack(candidate, 0, this.railTopY);
    const distFromCrossingM = Math.hypot(crossingPose.x, crossingPose.z);
    const hasBothSides =
      candidate.crossingS >= 250.0 && candidate.totalLength - candidate.crossingS >= 250.0;
    // Why <= 1.0m: 既設の狭軌レール・黄色踏切版・架線柱 (0,0) と 1mm 精度で一致する軌道のみ受け入れる
    const isValidCorridor = distFromCrossingM <= 1.0 && hasBothSides;
    if (!isValidCorridor) {
      logger.debug(
        "enoshimaCrossing",
        "track.polyline_rejected",
        "Rejected external track polyline that does not span crossing center",
        {
          distFromCrossingM: Number(distFromCrossingM.toFixed(2)),
          crossingS: Number(candidate.crossingS.toFixed(2)),
          totalLength: Number(candidate.totalLength.toFixed(2)),
        },
      );
      return false;
    }
    this.track = candidate;
    return true;
  }

  public getTrackTotalLengthM(): number {
    return this.track.totalLength;
  }

  public setMuted(muted: boolean): void {
    this.bellAudio.setMuted(muted);
  }

  public setMasterVolume(volume: number): void {
    this.bellAudio.setVolume(volume);
  }

  /**
   * 決定論的テスト・スクリーンショット撮影向けに経過秒を直接設定する。
   */
  public setElapsedSeconds(sec: number, distanceToListenerM = 12.0): EnoshimaCrossingSnapshot {
    this.forcedPhase = null;
    this.forcedTrainOffsetM = null;
    this.elapsedSec = Math.max(0, sec);
    this.lastSnapshot = this.computeSnapshot(this.elapsedSec, distanceToListenerM);
    this.lastPhase = this.lastSnapshot.phase;
    return this.lastSnapshot;
  }

  /**
   * 任意フェーズ・列車オフセットを強制固定する（lookdev/テスト用）。
   */
  public forceCrossingPhase(
    phase: EnoshimaCrossingPhase | null,
    trainOffsetM?: number,
    distanceToListenerM = 12.0,
  ): EnoshimaCrossingSnapshot {
    this.forcedPhase = phase;
    this.forcedTrainOffsetM = trainOffsetM ?? null;
    if (phase !== null) {
      const targetCycleT =
        phase === "idle"
          ? 0.2
          : phase === "approaching"
            ? 2.6
            : phase === "closing"
              ? 6.1
              : phase === "passing"
                ? 10.5
                : 14.8;
      this.elapsedSec = Math.max(0, targetCycleT - this.initialOffsetSec);
      const snapshot = evaluateEnoshimaCrossingState(
        targetCycleT,
        0,
        this.cycleDurationSec,
        distanceToListenerM,
      );
      this.lastSnapshot =
        trainOffsetM !== undefined
          ? {
              ...snapshot,
              trainOffsetM,
              trainVisible: Math.abs(trainOffsetM) <= DEFAULT_TRACK_HALF_SPAN_M,
            }
          : snapshot;
      this.lastPhase = this.lastSnapshot.phase;
      return this.lastSnapshot;
    }
    this.lastSnapshot = this.computeSnapshot(this.elapsedSec, distanceToListenerM);
    this.lastPhase = this.lastSnapshot.phase;
    return this.lastSnapshot;
  }

  public update(elapsedSec: number, distanceToListenerM: number): EnoshimaCrossingSnapshot {
    this.elapsedSec = Math.max(0, elapsedSec);

    if (this.forcedPhase !== null) {
      const forcedT =
        this.forcedPhase === "idle"
          ? 0.2
          : this.forcedPhase === "approaching"
            ? 2.6 + (elapsedSec % 1.0)
            : this.forcedPhase === "closing"
              ? 6.1
              : this.forcedPhase === "passing"
                ? 10.5 + ((elapsedSec * 0.5) % 1.0) - 0.5
                : 14.8;
      const base = evaluateEnoshimaCrossingState(
        forcedT,
        0,
        this.cycleDurationSec,
        distanceToListenerM,
      );
      this.lastSnapshot =
        this.forcedTrainOffsetM !== null
          ? {
              ...base,
              trainOffsetM: this.forcedTrainOffsetM,
              trainVisible: Math.abs(this.forcedTrainOffsetM) <= DEFAULT_TRACK_HALF_SPAN_M,
            }
          : base;
      this.bellAudio.update(elapsedSec, this.lastSnapshot.bellActive, distanceToListenerM);
      return this.lastSnapshot;
    }

    const next = this.computeSnapshot(this.elapsedSec, distanceToListenerM);
    const hasPhaseChanged = next.phase !== this.lastPhase;
    if (hasPhaseChanged) {
      logger.info("enoshimaCrossing", "phase.change", `Crossing phase -> ${next.phase}`, {
        previousPhase: this.lastPhase,
        phase: next.phase,
        direction: next.direction,
        trainOffsetM: Number(next.trainOffsetM.toFixed(2)),
        cycleIndex: next.cycleIndex,
      });
      this.lastPhase = next.phase;
    }
    this.lastSnapshot = next;
    this.bellAudio.update(this.elapsedSec, next.bellActive, distanceToListenerM);
    return next;
  }

  private computeSnapshot(
    elapsedSec: number,
    distanceToListenerM: number,
  ): EnoshimaCrossingSnapshot {
    const absoluteT = Math.max(0, elapsedSec) + this.initialOffsetSec;
    const cycleIndex = Math.floor(absoluteT / this.cycleDurationSec);
    const cycleTimeSec = absoluteT % this.cycleDurationSec;
    return evaluateEnoshimaCrossingState(
      cycleTimeSec,
      cycleIndex,
      this.cycleDurationSec,
      distanceToListenerM,
    );
  }

  public getSnapshot(): EnoshimaCrossingSnapshot {
    return this.lastSnapshot;
  }

  /**
   * 軌道中心からの距離 `offsetM` におけるアンカー相対姿勢を取得する。
   */
  public sampleTrackPose(offsetM: number): EnoshimaTrackPose {
    return sampleCompiledTrack(this.track, offsetM, this.railTopY);
  }

  public dispose(): void {
    this.bellAudio.dispose();
  }
}
