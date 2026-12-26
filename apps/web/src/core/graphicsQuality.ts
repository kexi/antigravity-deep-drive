import * as THREE from "three";
import type { GraphicsQuality } from "../types";

export interface GraphicsQualityPreset {
  quality: GraphicsQuality;
  label: string;
  badgeText: string;
  quickChipText: string;
  hudStatusText: string;
  maxPixelRatio: number;
  renderScale: number;
  shadowsEnabled: boolean;
  shadowMapType: THREE.ShadowMapType;
  shadowMapSize: number;
  csmEnabled: boolean;
  csmCascades: number;
  csmMaxFar: number;
  csmShadowMapSize: number;
  cloudMarchSteps: number;
  cloudSunSteps: number;
  iblCloudMarchSteps: number;
  iblCloudSunSteps: number;
  iblSigma: number;
  rainParticleCount: number;
  rainSplashCount: number;
  mirrorRenderInterval: number;
  mirrorRenderWidth: number;
  mirrorRenderHeight: number;
  msaaSamples: number;
  postProcessFxaa: boolean;
  postProcessGtao: boolean;
  gtaoResolutionScale: number;
  gtaoSamples: number;
  gtaoPdSamples: number;
  postProcessLensFlare: boolean;
  postProcessMotionBlur: boolean;
  postProcessColorGrading: boolean;
  postProcessFilmFinish: boolean;
  filmFinishChromaticAberration: boolean;
  planarReflectionEnabled: boolean;
  planarReflectionScale: number;
  planarReflectionMaxFar: number;
}

export const GRAPHICS_QUALITY_ORDER: readonly GraphicsQuality[] = ["high", "medium", "low"];

/**
 * グラフィック品質の3段階プリセット定義（高 / 中 / 低）
 * - Why not 単一のピクセル比（DPR）スケーリングだけで済ませるか:
 *   本シミュレーターのGPU負荷は (1) フルスクリーンポストプロセス＆レンダーターゲット解像度、
 *   (2) 3Dボリュメトリック雲レイマーチングのステップ数と太陽方向セルフシャドウ評価、
 *   (3) 2048x2048 シャドウマップ生成パス、
 *   (4) ルームミラー・ドアミラー用の後方カメラ二次レンダリングパス、
 *   (5) 雨粒・路面スプラッシュの InstancedMesh 更新・描画数、
 *   (6) WebGL2 MSAA サンプル数およびポスト FXAA パスの有無
 *   の複合要因で決まるため、各サブシステムを段階的に制御して視覚品質とフレームレートを両立させる。
 * - Why not high プリセットで MSAA 4x と FXAA を常時併用しないか:
 *   WebGL2 の 4x MSAA（samples: 4）で幾何エッジが十分滑らかになる一方、FXAA を重ねると
 *   フルスクリーンパスが 1 枚増えるだけでなく道路青看板の漢字や細線が滲んで視認性が低下するため、
 *   high は MSAA 4x のみ（非 MSAA 環境では RenderPipeline 側で自動 FXAA フォールバック）、
 *   medium は帯域を抑えた MSAA 2x＋FXAA 補完、low は最軽量の MSAA 0＋FXAA 無効とする。
 */
export const GRAPHICS_QUALITY_PRESETS: Record<GraphicsQuality, GraphicsQualityPreset> = {
  high: {
    quality: "high",
    label: "高",
    badgeText: "高 (HIGH)",
    quickChipText: "画質: 高",
    hudStatusText: "GRAPHICS: 高 (HIGH)",
    maxPixelRatio: 1.5,
    renderScale: 1.0,
    shadowsEnabled: true,
    shadowMapType: THREE.PCFShadowMap,
    shadowMapSize: 2048,
    csmEnabled: true,
    csmCascades: 4,
    csmMaxFar: 480,
    csmShadowMapSize: 2048,
    cloudMarchSteps: 14,
    cloudSunSteps: 2,
    iblCloudMarchSteps: 8,
    iblCloudSunSteps: 1,
    iblSigma: 0.015,
    rainParticleCount: 8500,
    rainSplashCount: 2600,
    mirrorRenderInterval: 1,
    mirrorRenderWidth: 512,
    mirrorRenderHeight: 256,
    msaaSamples: 4,
    postProcessFxaa: false,
    postProcessGtao: true,
    gtaoResolutionScale: 1.0,
    gtaoSamples: 12,
    gtaoPdSamples: 12,
    postProcessLensFlare: true,
    postProcessMotionBlur: true,
    postProcessColorGrading: true,
    postProcessFilmFinish: true,
    filmFinishChromaticAberration: true,
    planarReflectionEnabled: true,
    planarReflectionScale: 0.5,
    planarReflectionMaxFar: 260,
  },
  medium: {
    quality: "medium",
    label: "中",
    badgeText: "中 (MEDIUM)",
    quickChipText: "画質: 中",
    hudStatusText: "GRAPHICS: 中 (MEDIUM)",
    maxPixelRatio: 1.0,
    renderScale: 0.65,
    shadowsEnabled: true,
    shadowMapType: THREE.PCFShadowMap,
    shadowMapSize: 1024,
    csmEnabled: true,
    csmCascades: 3,
    csmMaxFar: 400,
    csmShadowMapSize: 1024,
    cloudMarchSteps: 8,
    cloudSunSteps: 1,
    iblCloudMarchSteps: 5,
    iblCloudSunSteps: 0,
    iblSigma: 0.02,
    rainParticleCount: 4500,
    rainSplashCount: 1200,
    mirrorRenderInterval: 2,
    mirrorRenderWidth: 256,
    mirrorRenderHeight: 128,
    msaaSamples: 2,
    postProcessFxaa: true,
    postProcessGtao: true,
    gtaoResolutionScale: 0.5,
    gtaoSamples: 9,
    gtaoPdSamples: 8,
    postProcessLensFlare: true,
    postProcessMotionBlur: false,
    postProcessColorGrading: true,
    postProcessFilmFinish: true,
    filmFinishChromaticAberration: false,
    planarReflectionEnabled: true,
    planarReflectionScale: 0.25,
    planarReflectionMaxFar: 180,
  },
  low: {
    quality: "low",
    label: "低",
    badgeText: "低 (LOW)",
    quickChipText: "画質: 低",
    hudStatusText: "GRAPHICS: 低 (LOW)",
    maxPixelRatio: 0.75,
    renderScale: 0.5,
    shadowsEnabled: false,
    shadowMapType: THREE.BasicShadowMap,
    shadowMapSize: 512,
    csmEnabled: false,
    csmCascades: 0,
    csmMaxFar: 0,
    csmShadowMapSize: 512,
    cloudMarchSteps: 4,
    cloudSunSteps: 0,
    iblCloudMarchSteps: 3,
    iblCloudSunSteps: 0,
    iblSigma: 0.025,
    rainParticleCount: 1800,
    rainSplashCount: 0,
    mirrorRenderInterval: 6,
    mirrorRenderWidth: 128,
    mirrorRenderHeight: 64,
    msaaSamples: 0,
    postProcessFxaa: false,
    postProcessGtao: false,
    gtaoResolutionScale: 0.0,
    gtaoSamples: 0,
    gtaoPdSamples: 0,
    postProcessLensFlare: false,
    postProcessMotionBlur: false,
    postProcessColorGrading: false,
    postProcessFilmFinish: false,
    filmFinishChromaticAberration: false,
    planarReflectionEnabled: false,
    planarReflectionScale: 0.0,
    planarReflectionMaxFar: 0,
  },
};

export function isGraphicsQuality(value: unknown): value is GraphicsQuality {
  const isNotString = typeof value !== "string";
  if (isNotString) {
    return false;
  }
  return value === "high" || value === "medium" || value === "low";
}

export function getGraphicsQualityPreset(quality: GraphicsQuality): GraphicsQualityPreset {
  const isInvalidQuality = !isGraphicsQuality(quality);
  if (isInvalidQuality) {
    return GRAPHICS_QUALITY_PRESETS.high;
  }
  return GRAPHICS_QUALITY_PRESETS[quality];
}

export function getNextGraphicsQuality(current: GraphicsQuality): GraphicsQuality {
  const currentIdx = GRAPHICS_QUALITY_ORDER.indexOf(current);
  const isNotFound = currentIdx < 0;
  if (isNotFound) {
    return "high";
  }
  const nextIdx = (currentIdx + 1) % GRAPHICS_QUALITY_ORDER.length;
  return GRAPHICS_QUALITY_ORDER[nextIdx];
}

/**
 * URL クエリ文字列 (`?graphics=high|medium|low` または `?quality=high|medium|low`) からグラフィック品質を解決する。
 */
export function parseGraphicsQualityQuery(
  search: string,
  fallback: GraphicsQuality = "high",
): GraphicsQuality {
  const isEmpty = !search || search.trim().length === 0;
  if (isEmpty) {
    return fallback;
  }

  const params = new URLSearchParams(search);
  const rawValue = params.get("graphics") ?? params.get("quality");
  const isMissingRawValue = rawValue === null || rawValue.trim().length === 0;
  if (isMissingRawValue) {
    return fallback;
  }

  const normalized = rawValue.trim().toLowerCase();
  const isMediumAlias = normalized === "med" || normalized === "mid" || normalized === "中";
  if (isMediumAlias) {
    return "medium";
  }
  const isHighAlias = normalized === "高";
  if (isHighAlias) {
    return "high";
  }
  const isLowAlias = normalized === "低";
  if (isLowAlias) {
    return "low";
  }
  const isValid = isGraphicsQuality(normalized);
  if (isValid) {
    return normalized;
  }

  return fallback;
}

/**
 * ビューポート寸法とレンダースケール係数からポストプロセス用レンダーターゲットのピクセル寸法を算出する。
 */
export function computeScaledRenderDimensions(
  viewportWidth: number,
  viewportHeight: number,
  renderScale: number,
): { width: number; height: number } {
  const safeScale = Number.isFinite(renderScale)
    ? THREE.MathUtils.clamp(renderScale, 0.25, 2.0)
    : 1.0;
  const safeWidth = Number.isFinite(viewportWidth) && viewportWidth > 0 ? viewportWidth : 1;
  const safeHeight = Number.isFinite(viewportHeight) && viewportHeight > 0 ? viewportHeight : 1;

  return {
    width: Math.max(1, Math.round(safeWidth * safeScale)),
    height: Math.max(1, Math.round(safeHeight * safeScale)),
  };
}

/**
 * プリセットテーブル（`GRAPHICS_QUALITY_PRESETS`）と実効 `pixelRatio` から、
 * バックバッファ・メインポストプロセス RT・GTAO・Planar Reflection 全パスの画素寸法を一貫算出する。
 */
export function resolvePipelinePassDimensions(
  viewportWidth: number,
  viewportHeight: number,
  pixelRatio: number,
  quality: GraphicsQuality,
): {
  readonly backbuffer: { width: number; height: number };
  readonly mainRenderTarget: { width: number; height: number };
  readonly gtaoRenderTarget: { width: number; height: number };
  readonly planarReflectionTarget: { width: number; height: number };
} {
  const preset = getGraphicsQualityPreset(quality);
  const safeDpr = Number.isFinite(pixelRatio)
    ? THREE.MathUtils.clamp(pixelRatio, 0.25, preset.maxPixelRatio)
    : preset.maxPixelRatio;
  const safeVw = Number.isFinite(viewportWidth) && viewportWidth > 0 ? viewportWidth : 1;
  const safeVh = Number.isFinite(viewportHeight) && viewportHeight > 0 ? viewportHeight : 1;

  const backbuffer = {
    width: Math.max(1, Math.round(safeVw * safeDpr)),
    height: Math.max(1, Math.round(safeVh * safeDpr)),
  };
  const mainRenderTarget = computeScaledRenderDimensions(
    backbuffer.width,
    backbuffer.height,
    preset.renderScale,
  );
  const gtaoRenderTarget = preset.postProcessGtao
    ? computeScaledRenderDimensions(
        mainRenderTarget.width,
        mainRenderTarget.height,
        preset.gtaoResolutionScale,
      )
    : { width: 0, height: 0 };
  const planarReflectionTarget = preset.planarReflectionEnabled
    ? computeScaledRenderDimensions(
        mainRenderTarget.width,
        mainRenderTarget.height,
        preset.planarReflectionScale,
      )
    : { width: 0, height: 0 };

  return {
    backbuffer,
    mainRenderTarget,
    gtaoRenderTarget,
    planarReflectionTarget,
  };
}

/** 動的解像度スケーリングの下限 pixelRatio（プリセット上限が 0.67 未満の場合は上限に揃える） */
export const DYNAMIC_RESOLUTION_MIN_PIXEL_RATIO = 0.67;

export type DynamicResolutionTransitionReason =
  | "none"
  | "frame_time_high"
  | "frame_time_recovered"
  | "stationary_restore"
  | "preset_reset"
  | "disabled_restore";

export interface DynamicResolutionConfig {
  /** pixelRatio 下限（既定 0.67） */
  readonly minPixelRatio: number;
  /** フレーム時間移動平均のウィンドウ長（フレーム数） */
  readonly windowSize: number;
  /** 移動平均へ投入する 1 フレーム時間の下限クランプ [ms] */
  readonly minFrameSampleMs: number;
  /** 移動平均へ投入する 1 フレーム時間の上限クランプ [ms]（タブ復帰等のスパイク除外） */
  readonly maxFrameSampleMs: number;
  /** 起動・プリセット切替直後の初期化スパイクを避けるウォームアップフレーム数 */
  readonly warmupFrames: number;
  /** この平均フレーム時間を上回ると解像度を 1 段階下げるしきい値 [ms] */
  readonly scaleDownThresholdMs: number;
  /** この平均フレーム時間を下回ると解像度を 1 段階上げるしきい値 [ms]（ヒステリシス帯を形成） */
  readonly scaleUpThresholdMs: number;
  /** 解像度ダウンを発動する連続超過フレーム数 */
  readonly downConfirmFrames: number;
  /** 解像度アップを発動する連続下回りフレーム数（下げより慎重にしてチラつきを防止） */
  readonly upConfirmFrames: number;
  /** 解像度ダウン後のクールダウン時間 [ms] */
  readonly downCooldownMs: number;
  /** 解像度アップ後のクールダウン時間 [ms] */
  readonly upCooldownMs: number;
  /** 車両・カメラ静止が継続したときにフル解像度へ復帰するまでの待機時間 [ms] */
  readonly stationaryRestoreDelayMs: number;
}

/**
 * 動的解像度スケーリングの既定制御パラメータ。
 *
 * - 移動平均ウィンドウ 30 フレーム（60fps で 0.5 秒 / 30fps で 1.0 秒）＋ [4, 100]ms クランプ:
 *   単発の GC・チャンク展開スパイクで誤反応せず、持続的な負荷増減だけを捕捉する。
 * - ヒステリシス帯 [21.0ms, 28.0ms]（幅 7.0ms）＋非対称確認フレーム（下げ 24f / 上げ 45f）＋
 *   クールダウン（下げ 1.5s / 上げ 2.5s）:
 *   60Hz VSync (16.67ms) 環境では確実に 21.0ms を下回ってフル解像度へ復帰し、
 *   30fps 防衛ライン (33.3ms) の手前 28.0ms で段階的に解像度を落として操作応答を守る。
 * - 静止復帰 1.2s:
 *   走行中の負荷軽減後も停車・スクショ撮影時は自動的にプリセット上限のフル解像度へ戻る。
 */
export const DEFAULT_DYNAMIC_RESOLUTION_CONFIG: Readonly<DynamicResolutionConfig> = {
  minPixelRatio: DYNAMIC_RESOLUTION_MIN_PIXEL_RATIO,
  windowSize: 30,
  minFrameSampleMs: 4.0,
  maxFrameSampleMs: 100.0,
  warmupFrames: 90,
  scaleDownThresholdMs: 28.0,
  scaleUpThresholdMs: 21.0,
  downConfirmFrames: 24,
  upConfirmFrames: 45,
  downCooldownMs: 1500,
  upCooldownMs: 2500,
  stationaryRestoreDelayMs: 1200,
};

export interface DynamicResolutionFrameSample {
  /** 直前フレームの実測経過時間 [ms] */
  readonly rawFrameMs: number;
  /** 現在時刻 [ms] (`performance.now()` 相当) */
  readonly nowMs: number;
  /** タイトル画面解除済みかつアクティブ描画中か */
  readonly isActive: boolean;
  /** 車両およびカメラが静止しているか（true が一定時間続くとフル解像度へ自動復帰） */
  readonly isStationary: boolean;
}

export interface DynamicResolutionUpdateResult {
  readonly changed: boolean;
  readonly pixelRatio: number;
  readonly previousPixelRatio: number;
  readonly reason: DynamicResolutionTransitionReason;
  readonly averageFrameMs: number;
}

export interface DynamicResolutionDiagnostics {
  readonly enabled: boolean;
  readonly quality: GraphicsQuality;
  readonly devicePixelRatio: number;
  readonly upperPixelRatio: number;
  readonly minPixelRatio: number;
  readonly currentPixelRatio: number;
  readonly currentStepIndex: number;
  readonly steps: readonly number[];
  readonly averageFrameMs: number;
  readonly sampleCount: number;
  readonly isStationary: boolean;
  readonly stationaryElapsedMs: number;
  readonly scaleDownCount: number;
  readonly scaleUpCount: number;
  readonly stationaryRestoreCount: number;
  readonly lastTransitionReason: DynamicResolutionTransitionReason;
}

function roundPixelRatio(value: number): number {
  return Math.round(value * 1000) / 1000;
}

/**
 * プリセット上限 `upperPixelRatio` と下限 `minPixelRatio`（既定 0.67）から
 * 離散的な昇順 pixelRatio ステップ表を生成する。
 *
 * Why 連続値ではなく離散ステップにするか:
 * 毎フレームわずかに `setPixelRatio` / `renderPipeline.setSize` を呼ぶと
 * HalfFloat+MSAA・GTAO・Planar Reflection のレンダーターゲット再確保が頻発して
 * GPU ストールと画面チラつきを起こすため。
 */
export function buildDynamicPixelRatioSteps(
  upperPixelRatio: number,
  minPixelRatio = DYNAMIC_RESOLUTION_MIN_PIXEL_RATIO,
): number[] {
  const safeUpper = Number.isFinite(upperPixelRatio) && upperPixelRatio > 0 ? upperPixelRatio : 1.0;
  const safeMin = Number.isFinite(minPixelRatio)
    ? THREE.MathUtils.clamp(minPixelRatio, 0.5, safeUpper)
    : Math.min(DYNAMIC_RESOLUTION_MIN_PIXEL_RATIO, safeUpper);

  const upperRounded = roundPixelRatio(safeUpper);
  const minRounded = roundPixelRatio(Math.min(safeMin, safeUpper));

  const isTooNarrow = upperRounded - minRounded <= 0.02;
  if (isTooNarrow) {
    return [upperRounded];
  }

  const rawCandidates =
    upperRounded <= 0.85
      ? [minRounded, upperRounded]
      : upperRounded <= 1.15
        ? [
            minRounded,
            roundPixelRatio(minRounded + (upperRounded - minRounded) * 0.33),
            roundPixelRatio(minRounded + (upperRounded - minRounded) * 0.67),
            upperRounded,
          ]
        : [
            minRounded,
            roundPixelRatio(minRounded + (upperRounded - minRounded) * 0.22),
            roundPixelRatio(minRounded + (upperRounded - minRounded) * 0.46),
            roundPixelRatio(minRounded + (upperRounded - minRounded) * 0.72),
            upperRounded,
          ];

  const steps: number[] = [];
  for (let i = 0; i < rawCandidates.length; i += 1) {
    const val = Math.min(upperRounded, Math.max(minRounded, rawCandidates[i]!));
    const isDuplicate = steps.length > 0 && Math.abs(steps[steps.length - 1]! - val) < 0.015;
    if (!isDuplicate) {
      steps.push(val);
    }
  }
  if (steps[steps.length - 1] !== upperRounded) {
    steps[steps.length - 1] = upperRounded;
  }
  return steps;
}

/**
 * フレーム時間移動平均＋ヒステリシス＋静止時フル解像度復帰を備えた
 * 動的解像度スケーラー (`DynamicResolutionScaler`)。
 *
 * - 常に `min(devicePixelRatio, preset.maxPixelRatio)` を絶対上限とし、品質プリセット上限を超えない。
 * - 走行中に負荷が高いときだけ段階的に下限 0.67 まで解像度を落とし、
 *   負荷回復または静止（停車・スクショ待機）でフル解像度へ自動復帰する。
 */
export class DynamicResolutionScaler {
  private readonly config: DynamicResolutionConfig;
  private enabled = true;
  private quality: GraphicsQuality;
  private devicePixelRatio: number;
  private upperPixelRatio: number;
  private steps: number[];
  private currentStepIndex: number;

  private readonly ringBuffer: Float64Array;
  private ringWriteIndex = 0;
  private sampleCount = 0;
  private sampleSumMs = 0;

  private activeFrameCount = 0;
  private aboveDownCount = 0;
  private belowUpCount = 0;
  private lastChangeMs = Number.NEGATIVE_INFINITY;
  private isStationaryState = false;
  private stationaryElapsedMs = 0;

  private scaleDownCount = 0;
  private scaleUpCount = 0;
  private stationaryRestoreCount = 0;
  private lastTransitionReason: DynamicResolutionTransitionReason = "preset_reset";

  constructor(
    initialQuality: GraphicsQuality = "high",
    devicePixelRatio = 1.0,
    configOverrides: Partial<DynamicResolutionConfig> = {},
  ) {
    this.config = {
      ...DEFAULT_DYNAMIC_RESOLUTION_CONFIG,
      ...configOverrides,
    };
    this.ringBuffer = new Float64Array(Math.max(4, Math.floor(this.config.windowSize)));
    this.quality = isGraphicsQuality(initialQuality) ? initialQuality : "high";
    this.devicePixelRatio = this.sanitizeDevicePixelRatio(devicePixelRatio);
    this.upperPixelRatio = this.computeUpperPixelRatio(this.quality, this.devicePixelRatio);
    this.steps = buildDynamicPixelRatioSteps(this.upperPixelRatio, this.config.minPixelRatio);
    this.currentStepIndex = this.steps.length - 1;
  }

  private sanitizeDevicePixelRatio(dpr: number): number {
    const isValid = Number.isFinite(dpr) && dpr > 0;
    if (!isValid) {
      return 1.0;
    }
    return THREE.MathUtils.clamp(dpr, 0.5, 4.0);
  }

  private computeUpperPixelRatio(quality: GraphicsQuality, dpr: number): number {
    const preset = getGraphicsQualityPreset(quality);
    return roundPixelRatio(Math.min(dpr, preset.maxPixelRatio));
  }

  private resetHistory(): void {
    this.ringBuffer.fill(0);
    this.ringWriteIndex = 0;
    this.sampleCount = 0;
    this.sampleSumMs = 0;
    this.activeFrameCount = 0;
    this.aboveDownCount = 0;
    this.belowUpCount = 0;
    this.stationaryElapsedMs = 0;
  }

  public getCurrentPixelRatio(): number {
    return this.steps[this.currentStepIndex] ?? this.upperPixelRatio;
  }

  public getUpperPixelRatio(): number {
    return this.upperPixelRatio;
  }

  public getSteps(): readonly number[] {
    return this.steps;
  }

  public isEnabled(): boolean {
    return this.enabled;
  }

  public getAverageFrameMs(): number {
    if (this.sampleCount === 0) {
      return 16.67;
    }
    return this.sampleSumMs / this.sampleCount;
  }

  /**
   * 品質プリセットまたは `window.devicePixelRatio` 変更時にステップ表を再構築し、
   * フル解像度（プリセット上限）へリセットする。
   */
  public setPreset(quality: GraphicsQuality, devicePixelRatio: number): number {
    this.quality = isGraphicsQuality(quality) ? quality : "high";
    this.devicePixelRatio = this.sanitizeDevicePixelRatio(devicePixelRatio);
    this.upperPixelRatio = this.computeUpperPixelRatio(this.quality, this.devicePixelRatio);
    this.steps = buildDynamicPixelRatioSteps(this.upperPixelRatio, this.config.minPixelRatio);
    this.currentStepIndex = this.steps.length - 1;
    this.lastChangeMs = Number.NEGATIVE_INFINITY;
    this.lastTransitionReason = "preset_reset";
    this.resetHistory();
    return this.getCurrentPixelRatio();
  }

  /**
   * ウィンドウリサイズ時に `devicePixelRatio` の変化だけを同期する。
   * DPR が不変なら現在の動的ステップを維持し、DPR が変化した場合は上限超過を防ぎつつ近い段へ丸める。
   */
  public syncDevicePixelRatio(devicePixelRatio: number): number {
    const sanitized = this.sanitizeDevicePixelRatio(devicePixelRatio);
    const nextUpper = this.computeUpperPixelRatio(this.quality, sanitized);
    const isUnchanged = Math.abs(nextUpper - this.upperPixelRatio) < 1e-4;
    if (isUnchanged) {
      this.devicePixelRatio = sanitized;
      return this.getCurrentPixelRatio();
    }

    const prevRatioFraction =
      this.upperPixelRatio > 0 ? this.getCurrentPixelRatio() / this.upperPixelRatio : 1.0;
    this.devicePixelRatio = sanitized;
    this.upperPixelRatio = nextUpper;
    this.steps = buildDynamicPixelRatioSteps(this.upperPixelRatio, this.config.minPixelRatio);
    const desired = nextUpper * prevRatioFraction;
    let bestIdx = this.steps.length - 1;
    let bestDiff = Number.POSITIVE_INFINITY;
    for (let i = 0; i < this.steps.length; i += 1) {
      const diff = Math.abs(this.steps[i]! - desired);
      if (diff < bestDiff) {
        bestDiff = diff;
        bestIdx = i;
      }
    }
    this.currentStepIndex = bestIdx;
    return this.getCurrentPixelRatio();
  }

  /**
   * 動的解像度スケーリングの ON/OFF を切り替える（OFF 時は即座にプリセット上限フル解像度へ復帰）。
   */
  public setEnabled(enabled: boolean): DynamicResolutionUpdateResult {
    const previousPixelRatio = this.getCurrentPixelRatio();
    this.enabled = enabled;
    const isDisablingWhileScaled = !enabled && this.currentStepIndex < this.steps.length - 1;
    if (isDisablingWhileScaled) {
      this.currentStepIndex = this.steps.length - 1;
      this.aboveDownCount = 0;
      this.belowUpCount = 0;
      this.lastTransitionReason = "disabled_restore";
      return {
        changed: true,
        pixelRatio: this.getCurrentPixelRatio(),
        previousPixelRatio,
        reason: "disabled_restore",
        averageFrameMs: this.getAverageFrameMs(),
      };
    }
    return {
      changed: false,
      pixelRatio: previousPixelRatio,
      previousPixelRatio,
      reason: "none",
      averageFrameMs: this.getAverageFrameMs(),
    };
  }

  /**
   * 毎フレームのフレーム時間と静止状態を取り込み、ヒステリシス条件を満たした場合のみ
   * pixelRatio を 1 段階更新（または静止時フル解像度復帰）する。
   */
  public update(sample: DynamicResolutionFrameSample): DynamicResolutionUpdateResult {
    const previousPixelRatio = this.getCurrentPixelRatio();
    this.isStationaryState = sample.isStationary;

    const shouldSkip = !this.enabled || !sample.isActive;
    if (shouldSkip) {
      return {
        changed: false,
        pixelRatio: previousPixelRatio,
        previousPixelRatio,
        reason: "none",
        averageFrameMs: this.getAverageFrameMs(),
      };
    }

    const clampedFrameMs = Number.isFinite(sample.rawFrameMs)
      ? THREE.MathUtils.clamp(
          sample.rawFrameMs,
          this.config.minFrameSampleMs,
          this.config.maxFrameSampleMs,
        )
      : 16.67;

    // O(1) リングバッファ移動平均を更新
    const bufLen = this.ringBuffer.length;
    if (this.sampleCount < bufLen) {
      this.ringBuffer[this.ringWriteIndex] = clampedFrameMs;
      this.sampleSumMs += clampedFrameMs;
      this.sampleCount += 1;
    } else {
      const evicted = this.ringBuffer[this.ringWriteIndex]!;
      this.ringBuffer[this.ringWriteIndex] = clampedFrameMs;
      this.sampleSumMs += clampedFrameMs - evicted;
    }
    this.ringWriteIndex = (this.ringWriteIndex + 1) % bufLen;
    this.activeFrameCount += 1;

    const averageFrameMs = this.getAverageFrameMs();
    const isAtMaxStep = this.currentStepIndex >= this.steps.length - 1;
    const isAtMinStep = this.currentStepIndex <= 0;

    // 1. 静止状態トラッキングおよびフル解像度復帰
    if (sample.isStationary) {
      this.stationaryElapsedMs += clampedFrameMs;
      this.aboveDownCount = 0;
      const shouldRestoreStationary =
        !isAtMaxStep && this.stationaryElapsedMs >= this.config.stationaryRestoreDelayMs;
      if (shouldRestoreStationary) {
        this.currentStepIndex = this.steps.length - 1;
        this.belowUpCount = 0;
        this.lastChangeMs = sample.nowMs;
        this.stationaryRestoreCount += 1;
        this.lastTransitionReason = "stationary_restore";
        return {
          changed: true,
          pixelRatio: this.getCurrentPixelRatio(),
          previousPixelRatio,
          reason: "stationary_restore",
          averageFrameMs,
        };
      }
      return {
        changed: false,
        pixelRatio: previousPixelRatio,
        previousPixelRatio,
        reason: "none",
        averageFrameMs,
      };
    }

    // 動き出したら静止タイマーをリセット
    this.stationaryElapsedMs = 0;

    // 2. 起動ウォームアップおよび初期移動平均充填中は調整しない
    const minSamplesReady = Math.min(12, bufLen);
    const isWarmingUp =
      this.activeFrameCount < this.config.warmupFrames || this.sampleCount < minSamplesReady;
    if (isWarmingUp) {
      return {
        changed: false,
        pixelRatio: previousPixelRatio,
        previousPixelRatio,
        reason: "none",
        averageFrameMs,
      };
    }

    const elapsedSinceLastChange = sample.nowMs - this.lastChangeMs;

    // 3. 負荷超過: 移動平均が上限しきい値を連続超過したら 1 段階解像度を下げる
    const isOverBudget = averageFrameMs > this.config.scaleDownThresholdMs;
    if (isOverBudget) {
      this.aboveDownCount += 1;
      this.belowUpCount = 0;
      const canScaleDown =
        !isAtMinStep &&
        this.aboveDownCount >= this.config.downConfirmFrames &&
        elapsedSinceLastChange >= this.config.downCooldownMs;
      if (canScaleDown) {
        this.currentStepIndex -= 1;
        this.aboveDownCount = 0;
        this.lastChangeMs = sample.nowMs;
        this.scaleDownCount += 1;
        this.lastTransitionReason = "frame_time_high";
        return {
          changed: true,
          pixelRatio: this.getCurrentPixelRatio(),
          previousPixelRatio,
          reason: "frame_time_high",
          averageFrameMs,
        };
      }
      return {
        changed: false,
        pixelRatio: previousPixelRatio,
        previousPixelRatio,
        reason: "none",
        averageFrameMs,
      };
    }

    // 4. 負荷余裕: 移動平均が下限しきい値を連続下回ったら 1 段階解像度を戻す
    const hasHeadroom = averageFrameMs < this.config.scaleUpThresholdMs;
    if (hasHeadroom) {
      this.belowUpCount += 1;
      this.aboveDownCount = 0;
      const canScaleUp =
        !isAtMaxStep &&
        this.belowUpCount >= this.config.upConfirmFrames &&
        elapsedSinceLastChange >= this.config.upCooldownMs;
      if (canScaleUp) {
        this.currentStepIndex += 1;
        this.belowUpCount = 0;
        this.lastChangeMs = sample.nowMs;
        this.scaleUpCount += 1;
        this.lastTransitionReason = "frame_time_recovered";
        return {
          changed: true,
          pixelRatio: this.getCurrentPixelRatio(),
          previousPixelRatio,
          reason: "frame_time_recovered",
          averageFrameMs,
        };
      }
      return {
        changed: false,
        pixelRatio: previousPixelRatio,
        previousPixelRatio,
        reason: "none",
        averageFrameMs,
      };
    }

    // 5. ヒステリシス・デッドバンド内 [scaleUpThresholdMs, scaleDownThresholdMs]: 現状維持＆カウンタリセット
    this.aboveDownCount = 0;
    this.belowUpCount = 0;
    return {
      changed: false,
      pixelRatio: previousPixelRatio,
      previousPixelRatio,
      reason: "none",
      averageFrameMs,
    };
  }

  public getDiagnostics(): DynamicResolutionDiagnostics {
    return {
      enabled: this.enabled,
      quality: this.quality,
      devicePixelRatio: this.devicePixelRatio,
      upperPixelRatio: this.upperPixelRatio,
      minPixelRatio: this.steps[0] ?? this.upperPixelRatio,
      currentPixelRatio: this.getCurrentPixelRatio(),
      currentStepIndex: this.currentStepIndex,
      steps: [...this.steps],
      averageFrameMs: Number(this.getAverageFrameMs().toFixed(2)),
      sampleCount: this.sampleCount,
      isStationary: this.isStationaryState,
      stationaryElapsedMs: Math.round(this.stationaryElapsedMs),
      scaleDownCount: this.scaleDownCount,
      scaleUpCount: this.scaleUpCount,
      stationaryRestoreCount: this.stationaryRestoreCount,
      lastTransitionReason: this.lastTransitionReason,
    };
  }
}
