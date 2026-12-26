import * as THREE from "three";
import { LUTCubeLoader } from "three/addons/loaders/LUTCubeLoader.js";
import { LUTPass } from "three/addons/postprocessing/LUTPass.js";
import { getGraphicsQualityPreset } from "../core/graphicsQuality";
import type { GraphicsQuality, TimeOfDay, WeatherCondition } from "../types";

export const DEFAULT_COLOR_GRADING_LUT_SIZE = 32;

/**
 * 時間帯切替時の 3D LUT クロスフェード所要時間 [s]。
 * WeatherSystem の露出指数補間（EXPOSURE_TRANSITION_SPEED = 3.0 ≒ 0.75s で 90% 到達）と歩調を合わせ、
 * 露出変化と色調変化が同時に滑らかへ収束するようにする。
 */
export const LUT_CROSSFADE_DURATION_SEC = 0.85;

export interface TimeOfDayLutGradeProfile {
  /** Adobe .cube TITLE ヘッダ文字列 */
  title: string;
  /** S字コントラスト強度（|contrast| < 0.35 で単調増加を保証） */
  contrast: number;
  /** 中間調の微細な持ち上げ／引き締め（正で軽快、負で重厚） */
  midtoneLift: number;
  /** 色温度シフト（正で暖色・アンバー寄り、負で寒色・清涼ブルー寄り） */
  temperature: number;
  /** ティントシフト（正でローズ寄り、負でシアン・エメラルド寄り） */
  tint: number;
  /** シャドウ帯（L ≈ 0.05〜0.45）のスプリットトーン RGB 補正 */
  shadowTint: readonly [number, number, number];
  /** ミッドトーン帯（L ≈ 0.25〜0.75）の RGB 補正 */
  midtoneTint: readonly [number, number, number];
  /** ハイライト帯（L ≈ 0.50〜0.92）の RGB 補正（L=1.0 は純白保持） */
  highlightTint: readonly [number, number, number];
  /** 全体彩度倍率（1.0 = 無変更） */
  saturation: number;
  /** 低彩度領域（路面・コンクリート・空）を優先的に整えるバイブランス */
  vibrance: number;
}

export interface ParsedProceduralCubeLut {
  timeOfDay: TimeOfDay;
  title: string;
  size: number;
  cubeText: string;
  data: Uint8Array;
}

export interface ColorGradingLutDiagnostics {
  supported: boolean;
  enabled: boolean;
  userEnabled: boolean;
  quality: GraphicsQuality;
  lutSize: number;
  fromTimeOfDay: TimeOfDay;
  targetTimeOfDay: TimeOfDay;
  weather: WeatherCondition;
  blendProgress: number;
  isTransitioning: boolean;
  intensity: number;
  lastRenderMs: number;
}

/**
 * ACESFilmic + SRGBColorSpace 適用後（OutputPass 後・表示空間 sRGB）に掛ける時間帯別 3D LUT プロファイル。
 *
 * 【設計根拠】
 * - OutputPass 時点で ACESFilmic のフィルム的ロールオフと基本コントラストが既に掛かっているため、
 *   LUT 側で過度なカーブや強い色かぶりを足すと白線・青看板・信号機の色転びや暗部潰れ・バンディングを招く。
 * - 各時間帯は「黒点 (0,0,0) と白点 (1,1,1) を厳密にアンカー保持」「単調増加 S 字」「輝度帯別スプリットトーン」に統一し、
 *   全アセットの絵作りを一貫させつつ実写的な階調を維持する。
 *   1. morning: 朝 06:30 の澄んだ清涼感。日陰ビル間に寒色シアン青を落とし、低い朝日のハイライトだけ淡いペールゴールドへ。
 *      skyShader の桃色地平線 (0xfda4af) が過度にピンク転びしないよう温度 -0.024 / ティント -0.008 で引き締める。
 *   2. day: 昼 12:00 のドキュメンタリー実写基準（Vision3 250D 的ニュートラル）。
 *      白線・青看板の忠実さを損なわず、微弱な S 字 (+0.095) と影の天空ブルー補完で CG の「眠い灰色」を払う。
 *   3. sunset: 夕暮れ 17:30 のゴールデンアワー暖色。ミッド〜ハイライトを温かなアンバー黄金へ寄せる一方、
 *      シャドウには補色のインディゴ青を残して画面全体が単色オレンジに潰れるのを防ぐ。
 *   4. night: 夜間 21:00 の東京ナイトシネマ（Vision3 500T 的タングステン・ブルー）。
 *      シャドウ〜中間調を統一感のある深いネイビーブルーへ寄せつつ、ハイライト帯だけわずかに暖色を残すことで
 *      ヘッドライト・街灯・東京駅ライトアップ・店舗窓明かりが寒色の夜に映える設計。
 */
export const TIME_OF_DAY_LUT_PROFILES: Readonly<Record<TimeOfDay, TimeOfDayLutGradeProfile>> = {
  morning: {
    title: "Antigravity Deep Drive - Morning Crisp",
    contrast: 0.08,
    midtoneLift: 0.014,
    temperature: -0.014,
    tint: -0.006,
    shadowTint: [-0.016, 0.002, 0.024],
    midtoneTint: [-0.005, 0.002, 0.007],
    highlightTint: [0.022, 0.01, -0.014],
    saturation: 0.98,
    vibrance: 0.04,
  },
  day: {
    title: "Antigravity Deep Drive - Day Neutral",
    contrast: 0.095,
    midtoneLift: 0.0,
    temperature: 0.004,
    tint: 0.0,
    shadowTint: [-0.008, 0.001, 0.012],
    midtoneTint: [0.0, 0.001, -0.001],
    highlightTint: [0.007, 0.003, -0.005],
    saturation: 0.97,
    vibrance: 0.03,
  },
  sunset: {
    title: "Antigravity Deep Drive - Sunset Golden",
    contrast: 0.115,
    midtoneLift: -0.004,
    temperature: 0.042,
    tint: 0.005,
    shadowTint: [-0.01, -0.005, 0.019],
    midtoneTint: [0.015, 0.004, -0.013],
    highlightTint: [0.024, 0.008, -0.02],
    saturation: 1.0,
    vibrance: 0.035,
  },
  night: {
    title: "Antigravity Deep Drive - Night Cool Blue",
    contrast: 0.105,
    midtoneLift: -0.008,
    temperature: -0.042,
    tint: -0.004,
    shadowTint: [-0.015, -0.002, 0.025],
    midtoneTint: [-0.013, 0.0, 0.021],
    highlightTint: [0.013, 0.005, -0.011],
    saturation: 0.98,
    vibrance: 0.045,
  },
};

/**
 * 天候ごとの LUT 適用強度係数。
 * 曇天・雨天では全天が彩度の低い灰青雲に覆われるため、晴天用の色温度・スプリットトーンをわずかに和らげて
 * 夕暮れ×雨天や朝×曇天でも不自然な色転びを起こさないようにする。
 */
export const WEATHER_LUT_INTENSITY_SCALE: Readonly<Record<WeatherCondition, number>> = {
  clear: 1.0,
  cloudy: 0.88,
  rain: 0.82,
};

const ALL_TIME_OF_DAY_KEYS: readonly TimeOfDay[] = ["morning", "day", "sunset", "night"];

const DUAL_LUT_FRAGMENT_SHADER = /* glsl */ `
  uniform float lutSize;
  uniform sampler3D lut;
  uniform sampler3D lutFrom;
  uniform float lutMix;
  uniform float intensity;
  uniform sampler2D tDiffuse;

  varying vec2 vUv;

  void main() {
    vec4 val = texture2D(tDiffuse, vUv);
    vec3 safeRgb = clamp(val.rgb, 0.0, 1.0);

    // 3D LUT の両端セル中心へ半テクセル内寄せして外挿歪みを防ぐ（Three.js LUTPass 標準式）
    float pixelWidth = 1.0 / max(lutSize, 2.0);
    float halfPixelWidth = 0.5 / max(lutSize, 2.0);
    vec3 uvw = vec3(halfPixelWidth) + safeRgb * (1.0 - pixelWidth);

    vec3 targetColor = texture(lut, uvw).rgb;
    vec3 gradedColor = targetColor;
    // 定常状態 (lutMix >= 0.999) では均一分岐により第2の 3D サンプルを完全スキップし 1px 1サンプルを維持
    if (lutMix < 0.999) {
      vec3 fromColor = texture(lutFrom, uvw).rgb;
      gradedColor = mix(fromColor, targetColor, clamp(lutMix, 0.0, 1.0));
    }

    vec3 finalRgb = mix(safeRgb, gradedColor, clamp(intensity, 0.0, 1.0));
    gl_FragColor = vec4(finalRgb, val.a);
  }
`;

function clamp01(value: number): number {
  if (value <= 0) {
    return 0;
  }
  if (value >= 1) {
    return 1;
  }
  return value;
}

function smoothstep(edge0: number, edge1: number, x: number): number {
  const t = clamp01((x - edge0) / Math.max(edge1 - edge0, 1e-6));
  return t * t * (3 - 2 * t);
}

function applyFilmicSCurve(x: number, contrast: number, midtoneLift: number): number {
  const clamped = clamp01(x);
  const bell = 4 * clamped * (1 - clamped);
  return clamp01(clamped + contrast * bell * (clamped - 0.5) + midtoneLift * bell);
}

/**
 * 表示空間 sRGB の 1 格子点 `(r, g, b) ∈ [0, 1]^3` に対する時間帯別グレーディング出力を計算する。
 * 純黒 `(0,0,0)` と純白 `(1,1,1)` を固定アンカーし、全領域で滑らか・単調な写像を保証する。
 */
export function evaluateTimeOfDayLutRgb(
  timeOfDay: TimeOfDay,
  rIn: number,
  gIn: number,
  bIn: number,
): [number, number, number] {
  const profile = TIME_OF_DAY_LUT_PROFILES[timeOfDay];
  const r0 = clamp01(rIn);
  const g0 = clamp01(gIn);
  const b0 = clamp01(bIn);

  const lumaIn = 0.2126 * r0 + 0.7152 * g0 + 0.0722 * b0;

  // 1. 輝度保存 70% + チャネル別 30% の穏やかなフィルム S 字カーブ（コントラスト増加時の彩度破綻を抑制）
  const targetLuma = applyFilmicSCurve(lumaIn, profile.contrast, profile.midtoneLift);
  const lumaRatio = lumaIn > 1e-5 ? targetLuma / lumaIn : 1.0;
  const rLuma = clamp01(r0 * lumaRatio);
  const gLuma = clamp01(g0 * lumaRatio);
  const bLuma = clamp01(b0 * lumaRatio);

  const rChan = applyFilmicSCurve(r0, profile.contrast, profile.midtoneLift);
  const gChan = applyFilmicSCurve(g0, profile.contrast, profile.midtoneLift);
  const bChan = applyFilmicSCurve(b0, profile.contrast, profile.midtoneLift);

  let r = rLuma * 0.7 + rChan * 0.3;
  let g = gLuma * 0.7 + gChan * 0.3;
  let b = bLuma * 0.7 + bChan * 0.3;

  // 2. 輝度帯別マスク（黒点 L=0・白点 L=1 で 0 へ減衰させ、黒浮きや白線・標識の色かぶりを防止）
  const lumaMid = 0.2126 * r + 0.7152 * g + 0.0722 * b;
  const shadowFall = 1.0 - smoothstep(0.0, 0.52, lumaMid);
  const blackAnchor = smoothstep(0.0, 0.045, lumaMid);
  const shadowMask = Math.pow(shadowFall, 1.35) * blackAnchor;

  const midtoneMask = Math.sin(Math.PI * clamp01(lumaMid));

  const highlightRise = smoothstep(0.42, 0.82, lumaMid);
  const highlightRollOff = 1.0 - smoothstep(0.9, 1.0, lumaMid);
  const highlightMask = Math.pow(highlightRise, 1.2) * highlightRollOff;

  // 3. 色温度・ティントおよび 3-way スプリットトーン
  const wbWeight = clamp01(midtoneMask * 0.85 + highlightMask * 0.45 + shadowMask * 0.35);
  r += (profile.temperature * 0.65 + profile.tint * 0.25) * wbWeight;
  g += -profile.tint * 0.45 * wbWeight;
  b += (-profile.temperature * 0.7 + profile.tint * 0.25) * wbWeight;

  r +=
    profile.shadowTint[0] * shadowMask +
    profile.midtoneTint[0] * midtoneMask +
    profile.highlightTint[0] * highlightMask;
  g +=
    profile.shadowTint[1] * shadowMask +
    profile.midtoneTint[1] * midtoneMask +
    profile.highlightTint[1] * highlightMask;
  b +=
    profile.shadowTint[2] * shadowMask +
    profile.midtoneTint[2] * midtoneMask +
    profile.highlightTint[2] * highlightMask;

  r = clamp01(r);
  g = clamp01(g);
  b = clamp01(b);

  // 4. バイブランス連動の自然な彩度調整（高彩度の信号機・テールランプはクリップさせず、低彩度の路面・建築を整える）
  const lumaPost = 0.2126 * r + 0.7152 * g + 0.0722 * b;
  const maxC = Math.max(r, g, b);
  const minC = Math.min(r, g, b);
  const chroma = maxC - minC;
  const effectiveSat = profile.saturation + profile.vibrance * (1.0 - chroma);

  r = clamp01(lumaPost + (r - lumaPost) * effectiveSat);
  g = clamp01(lumaPost + (g - lumaPost) * effectiveSat);
  b = clamp01(lumaPost + (b - lumaPost) * effectiveSat);

  return [r, g, b];
}

/**
 * 指定時間帯の Adobe `.cube` 形式 3D LUT テキスト（既定 32^3、R 最速・G 中間・B 最遅順）をプロシージャル生成する。
 */
export function generateCubeLutText(
  timeOfDay: TimeOfDay,
  size: number = DEFAULT_COLOR_GRADING_LUT_SIZE,
): string {
  const safeSize = Math.max(2, Math.min(64, Math.round(size)));
  const profile = TIME_OF_DAY_LUT_PROFILES[timeOfDay];
  const denom = safeSize - 1;
  const lines: string[] = [
    `TITLE "${profile.title}"`,
    `LUT_3D_SIZE ${safeSize}`,
    "DOMAIN_MIN 0.0 0.0 0.0",
    "DOMAIN_MAX 1.0 1.0 1.0",
  ];

  for (let bi = 0; bi < safeSize; bi++) {
    const b = bi / denom;
    for (let gi = 0; gi < safeSize; gi++) {
      const g = gi / denom;
      for (let ri = 0; ri < safeSize; ri++) {
        const r = ri / denom;
        const [or, og, ob] = evaluateTimeOfDayLutRgb(timeOfDay, r, g, b);
        lines.push(`${or.toFixed(6)} ${og.toFixed(6)} ${ob.toFixed(6)}`);
      }
    }
  }

  return `${lines.join("\n")}\n`;
}

const proceduralCubeLutCache = new Map<string, ParsedProceduralCubeLut>();

/**
 * プロシージャル生成した `.cube` テキストを Three.js 公式 `LUTCubeLoader` でパースしキャッシュする。
 * Why モジュール単位でパース済みバイト配列のみをキャッシュするか:
 * `.cube` 生成＋`LUTCubeLoader.parse()` は 4 種合計 ~25ms で 1 度だけ実行し、
 * 各 `ColorGradingLutPassController` へは独立に `dispose()` 可能な `Data3DTexture` を都度生成することで
 * 起動速度・テスト速度と GPU リソース寿命管理を両立するため。
 */
export function getCachedProceduralCubeLut(
  timeOfDay: TimeOfDay,
  size: number = DEFAULT_COLOR_GRADING_LUT_SIZE,
): ParsedProceduralCubeLut {
  const safeSize = Math.max(2, Math.min(64, Math.round(size)));
  const cacheKey = `${timeOfDay}:${safeSize}`;
  const cached = proceduralCubeLutCache.get(cacheKey);
  if (cached) {
    return cached;
  }

  const cubeText = generateCubeLutText(timeOfDay, safeSize);
  const loader = new LUTCubeLoader();
  const parsed = loader.parse(cubeText);
  const rawData = parsed.texture3D.image.data;
  const isMissingData = rawData === null || rawData === undefined;
  if (isMissingData) {
    throw new Error(`Procedural 3D LUT parse returned empty data for ${timeOfDay}`);
  }
  const data = rawData instanceof Uint8Array ? rawData : new Uint8Array(rawData.buffer);

  const entry: ParsedProceduralCubeLut = {
    timeOfDay,
    title: parsed.title ?? TIME_OF_DAY_LUT_PROFILES[timeOfDay].title,
    size: parsed.size,
    cubeText,
    data,
  };
  proceduralCubeLutCache.set(cacheKey, entry);
  return entry;
}

/**
 * パース済み `.cube` データから WebGL2 ハードウェア線形補間対応の `Data3DTexture` を構築する。
 * 表示空間 sRGB をそのまま入出力するため `colorSpace = THREE.NoColorSpace` を明示する。
 */
export function createLutData3DTexture(entry: ParsedProceduralCubeLut): THREE.Data3DTexture {
  const texture = new THREE.Data3DTexture(entry.data, entry.size, entry.size, entry.size);
  texture.format = THREE.RGBAFormat;
  texture.type = THREE.UnsignedByteType;
  texture.minFilter = THREE.LinearFilter;
  texture.magFilter = THREE.LinearFilter;
  texture.wrapS = THREE.ClampToEdgeWrapping;
  texture.wrapT = THREE.ClampToEdgeWrapping;
  texture.wrapR = THREE.ClampToEdgeWrapping;
  texture.generateMipmaps = false;
  texture.colorSpace = THREE.NoColorSpace;
  texture.name = `ColorGradingLUT_${entry.timeOfDay}_${entry.size}`;
  texture.needsUpdate = true;
  return texture;
}

/**
 * レンダラーが 3D LUT (`sampler3D` / `Data3DTexture`) をサポートするか判定する。
 * Three.js `LUTPass` は GLSL ES 3.00 の `sampler3D` を使うため WebGL2 が必須。
 */
export function isColorGradingLutSupportedOnRenderer(renderer?: THREE.WebGLRenderer): boolean {
  const hasRenderer = Boolean(renderer);
  if (!hasRenderer) {
    return false;
  }
  return renderer!.capabilities?.isWebGL2 === true;
}

/**
 * 時間帯別 3D LUT カラーグレーディング・コントローラ（Three.js 公式 `LUTPass` + `LUTCubeLoader` ベース）。
 *
 * 【責務】
 * 1. `OutputPass` 後（ACESFilmic + SRGBColorSpace 適用済みの表示空間）に 32^3 3D LUT を適用する。
 * 2. 4 時間帯（morning / day / sunset / night）の `.cube` データをプロシージャル生成し、
 *    `WeatherSystem` の時間帯切替時に GPU 2-LUT 補間で滑らかにクロスフェードする。
 * 3. 定常状態では単一 3D テクスチャサンプル（1px 1サンプル）へ自動収束し、
 *    品質プリセット（High/Medium ON・Low OFF）およびユーザー独立 ON/OFF に連動する。
 */
export class ColorGradingLutPassController {
  public readonly pass: LUTPass;
  public readonly supported: boolean;
  public readonly lutSize: number;

  private readonly lutTextures: Record<TimeOfDay, THREE.Data3DTexture>;
  private activeQuality: GraphicsQuality;
  private userEnabled = true;
  private fromTimeOfDay: TimeOfDay;
  private targetTimeOfDay: TimeOfDay;
  private activeWeather: WeatherCondition = "clear";
  private blendProgress = 1.0;
  private transitionDurationSec = LUT_CROSSFADE_DURATION_SEC;
  private baseIntensity = 1.0;
  private lastRenderMs = 0;

  constructor(
    renderer: THREE.WebGLRenderer,
    initialQuality: GraphicsQuality = "high",
    initialTimeOfDay: TimeOfDay = "day",
    lutSize: number = DEFAULT_COLOR_GRADING_LUT_SIZE,
  ) {
    this.supported = isColorGradingLutSupportedOnRenderer(renderer);
    this.activeQuality = initialQuality;
    this.lutSize = Math.max(2, Math.min(64, Math.round(lutSize)));
    this.fromTimeOfDay = initialTimeOfDay;
    this.targetTimeOfDay = initialTimeOfDay;

    const textures = {} as Record<TimeOfDay, THREE.Data3DTexture>;
    for (const tod of ALL_TIME_OF_DAY_KEYS) {
      const parsed = getCachedProceduralCubeLut(tod, this.lutSize);
      textures[tod] = createLutData3DTexture(parsed);
    }
    this.lutTextures = textures;

    const initialTexture = this.lutTextures[initialTimeOfDay];
    this.pass = new LUTPass({
      lut: initialTexture,
      intensity: this.resolveEffectiveIntensity(),
    });
    this.pass.material.name = "ColorGradingLutMaterial";
    this.pass.material.uniforms.lutFrom = { value: initialTexture };
    this.pass.material.uniforms.lutMix = { value: 1.0 };
    this.pass.material.fragmentShader = DUAL_LUT_FRAGMENT_SHADER;
    this.pass.material.needsUpdate = true;
    this.pass.enabled = this.isEffectivelyEnabled(initialQuality);
  }

  private resolveEffectiveIntensity(): number {
    const weatherScale = WEATHER_LUT_INTENSITY_SCALE[this.activeWeather] ?? 1.0;
    return THREE.MathUtils.clamp(this.baseIntensity * weatherScale, 0.0, 1.0);
  }

  private syncPassUniforms(): void {
    this.pass.lut = this.lutTextures[this.targetTimeOfDay];
    this.pass.material.uniforms.lutFrom.value = this.lutTextures[this.fromTimeOfDay];
    const smoothBlend = smoothstep(0.0, 1.0, this.blendProgress);
    this.pass.material.uniforms.lutMix.value = smoothBlend;
    this.pass.intensity = this.resolveEffectiveIntensity();
  }

  public isEffectivelyEnabled(quality: GraphicsQuality = this.activeQuality): boolean {
    if (!this.supported || !this.userEnabled) {
      return false;
    }
    const preset = getGraphicsQualityPreset(quality);
    return preset.postProcessColorGrading;
  }

  public setQuality(quality: GraphicsQuality): void {
    this.activeQuality = quality;
    this.pass.enabled = this.isEffectivelyEnabled(quality);
  }

  public setUserEnabled(enabled: boolean): void {
    this.userEnabled = enabled;
    this.pass.enabled = this.isEffectivelyEnabled(this.activeQuality);
  }

  public isUserEnabled(): boolean {
    return this.userEnabled;
  }

  public setBaseIntensity(intensity: number): void {
    this.baseIntensity = THREE.MathUtils.clamp(
      Number.isFinite(intensity) ? intensity : 1.0,
      0.0,
      1.0,
    );
    this.syncPassUniforms();
  }

  public setTransitionDuration(seconds: number): void {
    const isValidDuration = Number.isFinite(seconds) && seconds >= 0;
    if (isValidDuration) {
      this.transitionDurationSec = seconds;
    }
  }

  /**
   * 時間帯・天候の変更を反映する。
   * - `immediate: true`（初期起動時等）または遷移時間 0 の場合は即時スナップする。
   * - 時間帯が変わった場合、現在状態から新時間帯 LUT へのクロスフェードを開始する。
   *   遷移途中で元の時間帯へ戻した場合は `1 - blendProgress` で反転し、色飛びゼロで滑らかに戻る。
   */
  public setEnvironment(
    timeOfDay: TimeOfDay,
    weather: WeatherCondition = "clear",
    options?: { immediate?: boolean },
  ): void {
    this.activeWeather = weather;
    const isImmediate = options?.immediate === true || this.transitionDurationSec <= 0.001;

    if (isImmediate) {
      this.fromTimeOfDay = timeOfDay;
      this.targetTimeOfDay = timeOfDay;
      this.blendProgress = 1.0;
      this.syncPassUniforms();
      return;
    }

    const isSameTarget = timeOfDay === this.targetTimeOfDay;
    if (isSameTarget) {
      this.syncPassUniforms();
      return;
    }

    const isReversingTransition = this.blendProgress < 1.0 && timeOfDay === this.fromTimeOfDay;
    if (isReversingTransition) {
      this.fromTimeOfDay = this.targetTimeOfDay;
      this.targetTimeOfDay = timeOfDay;
      this.blendProgress = clamp01(1.0 - this.blendProgress);
      this.syncPassUniforms();
      return;
    }

    // 遷移途中で第3の時間帯へ切り替えた場合は、現時点で支配的な側の LUT を起点にする
    const dominantTimeOfDay = this.blendProgress < 0.5 ? this.fromTimeOfDay : this.targetTimeOfDay;
    this.fromTimeOfDay = dominantTimeOfDay;
    this.targetTimeOfDay = timeOfDay;
    this.blendProgress = 0.0;
    this.syncPassUniforms();
  }

  public snapToTarget(): void {
    this.fromTimeOfDay = this.targetTimeOfDay;
    this.blendProgress = 1.0;
    this.syncPassUniforms();
  }

  /**
   * フレーム間隔 `dt` [s] でクロスフェードを進行させる。
   */
  public update(dt: number): void {
    const isAlreadySettled = this.blendProgress >= 1.0;
    if (isAlreadySettled) {
      return;
    }

    const safeDt = THREE.MathUtils.clamp(Number.isFinite(dt) ? dt : 0, 0, 0.25);
    if (safeDt <= 0) {
      return;
    }

    const step = this.transitionDurationSec > 0.001 ? safeDt / this.transitionDurationSec : 1.0;
    this.blendProgress = clamp01(this.blendProgress + step);
    const hasFinished = this.blendProgress >= 0.9999;
    if (hasFinished) {
      this.blendProgress = 1.0;
      this.fromTimeOfDay = this.targetTimeOfDay;
    }
    this.syncPassUniforms();
  }

  public render(
    renderer: THREE.WebGLRenderer,
    writeBuffer: THREE.WebGLRenderTarget,
    readBuffer: THREE.WebGLRenderTarget,
    deltaTime = 0,
    maskActive = false,
  ): void {
    const startMs = typeof performance !== "undefined" ? performance.now() : 0;
    this.pass.render(renderer, writeBuffer, readBuffer, deltaTime, maskActive);
    const endMs = typeof performance !== "undefined" ? performance.now() : 0;
    this.lastRenderMs = Math.max(0, endMs - startMs);
  }

  public getLutTexture(timeOfDay: TimeOfDay): THREE.Data3DTexture {
    return this.lutTextures[timeOfDay];
  }

  public getCompileTargets(): Array<{ name: string; material: THREE.ShaderMaterial }> {
    return [{ name: "ColorGradingLut", material: this.pass.material }];
  }

  public getDiagnostics(): ColorGradingLutDiagnostics {
    return {
      supported: this.supported,
      enabled: this.isEffectivelyEnabled(this.activeQuality),
      userEnabled: this.userEnabled,
      quality: this.activeQuality,
      lutSize: this.lutSize,
      fromTimeOfDay: this.fromTimeOfDay,
      targetTimeOfDay: this.targetTimeOfDay,
      weather: this.activeWeather,
      blendProgress: this.blendProgress,
      isTransitioning: this.blendProgress < 1.0,
      intensity: this.resolveEffectiveIntensity(),
      lastRenderMs: this.lastRenderMs,
    };
  }

  public dispose(): void {
    this.pass.dispose();
    for (const tod of ALL_TIME_OF_DAY_KEYS) {
      this.lutTextures[tod].dispose();
    }
  }
}
