import * as THREE from "three";
import { z } from "zod";
import {
  configureSharpTexture,
  createHiResCanvas2D,
  SHARP_JP_FONT_FAMILY,
} from "../textures/canvasTextureUtils";
import { applyTextureAnisotropy } from "../textures/textureAnisotropy";
import type { GraphicsQuality } from "../types";

/**
 * 日本の道路リアル化（J2）向けの既定決定論シード。
 * 路面標示の摩耗・退色・補修パッチ・マンホール種別・縁石ブロック明度差の再現性を保証する。
 */
export const DEFAULT_ROAD_JAPAN_SEED = 20261226;

export const MARKING_WEAR_CATEGORY = {
  general: 0,
  crosswalk: 1,
  centerLine: 2,
  laneDivider: 3,
  stopText: 4,
  tactileWarning: 5,
  tactileGuidance: 6,
} as const;

export type MarkingWearCategoryKey = keyof typeof MARKING_WEAR_CATEGORY;
export type MarkingWearCategoryCode = (typeof MARKING_WEAR_CATEGORY)[MarkingWearCategoryKey];

export const RoadMarkingWearRangeSchema = z.object({
  wearMin: z.number().min(0).max(1),
  wearMax: z.number().min(0).max(1),
  fadeMin: z.number().min(0).max(1),
  fadeMax: z.number().min(0).max(1),
});

export type RoadMarkingWearRange = z.infer<typeof RoadMarkingWearRangeSchema>;

export const RoadWeatheringConfigSchema = z.object({
  seed: z.number().int().nonnegative(),
  wearRanges: z.record(z.string(), RoadMarkingWearRangeSchema),
  curbBlockPitchMeters: z.number().positive(),
  curbBlockBrightnessVariance: z.number().min(0).max(0.35),
  gutterCurbContactAoStrength: z.number().min(0).max(0.85),
  gutterAsphaltSeamAoStrength: z.number().min(0).max(0.6),
  curbBaseContactAoStrength: z.number().min(0).max(0.85),
});

export type RoadWeatheringConfig = z.infer<typeof RoadWeatheringConfigSchema>;

/**
 * カテゴリ別の路面標示摩耗・退色レンジ（SSOT）。
 * Why カテゴリごとに範囲を分けるか:
 * 横断歩道は車両の制動・発進タイヤ通過が集中し最も擦り切れやすく、センターラインは紫外線退色が目立ち、
 * 歩道点字ブロックは車両摩耗ではなく歩行者汚れ・経年退色が中心であるため、実在の東京の道路劣化分布に合わせる。
 */
export const DEFAULT_ROAD_WEATHERING_CONFIG: RoadWeatheringConfig =
  RoadWeatheringConfigSchema.parse({
    seed: DEFAULT_ROAD_JAPAN_SEED,
    wearRanges: {
      general: { wearMin: 0.14, wearMax: 0.44, fadeMin: 0.1, fadeMax: 0.34 },
      crosswalk: { wearMin: 0.26, wearMax: 0.78, fadeMin: 0.18, fadeMax: 0.52 },
      centerLine: { wearMin: 0.16, wearMax: 0.54, fadeMin: 0.22, fadeMax: 0.62 },
      laneDivider: { wearMin: 0.2, wearMax: 0.64, fadeMin: 0.16, fadeMax: 0.5 },
      stopText: { wearMin: 0.22, wearMax: 0.62, fadeMin: 0.18, fadeMax: 0.48 },
      tactileWarning: { wearMin: 0.1, wearMax: 0.36, fadeMin: 0.08, fadeMax: 0.3 },
      tactileGuidance: { wearMin: 0.1, wearMax: 0.34, fadeMin: 0.08, fadeMax: 0.28 },
    },
    curbBlockPitchMeters: 0.6,
    curbBlockBrightnessVariance: 0.13,
    gutterCurbContactAoStrength: 0.48,
    gutterAsphaltSeamAoStrength: 0.24,
    curbBaseContactAoStrength: 0.44,
  });

/**
 * 路面標示・縁石・補修パッチで共有する品質・天候・シード連動ユニフォーム。
 */
export const SHARED_ROAD_WEATHERING_UNIFORMS = {
  uMarkingWearQuality: { value: 2.0 },
  uMarkingWearSeed: { value: (DEFAULT_ROAD_JAPAN_SEED % 997) / 997 },
  uRoadMarkingRainWetness: { value: 0.0 },
  uCurbContrastQuality: { value: 2.0 },
};

/**
 * グラフィック品質プリセットに応じて路面標示摩耗・縁石コントラスト・接地AOの負荷レベルを O(1) で同期する。
 * - high: 2.0（フル摩耗・剥離マイクロピット・タイヤ擦れ・60cm ブロック明度差・接地AO）
 * - medium: 1.0（中量摩耗・退色・縁石明度差・接地AO）
 * - low: 0.0（最小 ALU 退色・軽量接地AOのみ、剥離 discard や高周波ノイズを省略）
 */
export function setRoadWeatheringGraphicsQuality(quality: GraphicsQuality): void {
  const isLow = quality === "low";
  if (isLow) {
    SHARED_ROAD_WEATHERING_UNIFORMS.uMarkingWearQuality.value = 0.0;
    SHARED_ROAD_WEATHERING_UNIFORMS.uCurbContrastQuality.value = 0.0;
    return;
  }
  const isMedium = quality === "medium";
  if (isMedium) {
    SHARED_ROAD_WEATHERING_UNIFORMS.uMarkingWearQuality.value = 1.0;
    SHARED_ROAD_WEATHERING_UNIFORMS.uCurbContrastQuality.value = 1.0;
    return;
  }
  SHARED_ROAD_WEATHERING_UNIFORMS.uMarkingWearQuality.value = 2.0;
  SHARED_ROAD_WEATHERING_UNIFORMS.uCurbContrastQuality.value = 2.0;
}

export function setRoadWeatheringRainWetness(wetness: number): void {
  const safeWetness = Number.isFinite(wetness) ? THREE.MathUtils.clamp(wetness, 0, 1) : 0;
  SHARED_ROAD_WEATHERING_UNIFORMS.uRoadMarkingRainWetness.value = safeWetness;
}

/**
 * Mulberry32 決定論的疑似乱数生成器。
 */
export function createRoadWeatheringRng(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = Math.imul(state ^ (state >>> 15), 1 | state);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/**
 * 2D 座標と識別子ソルトから 32bit 決定論シードを算出する。
 */
export function hashRoadCoordinateSeed(
  x: number,
  z: number,
  salt = 0,
  baseSeed = DEFAULT_ROAD_JAPAN_SEED,
): number {
  const qx = Math.round(x * 10);
  const qz = Math.round(z * 10);
  let h = (baseSeed ^ 0x811c9dc5) >>> 0;
  h = Math.imul(h ^ (qx & 0xffffffff), 0x01000193) >>> 0;
  h = Math.imul(h ^ (qz & 0xffffffff), 0x01000193) >>> 0;
  h = Math.imul(h ^ (salt & 0xffffffff), 0x01000193) >>> 0;
  h ^= h >>> 16;
  return h >>> 0;
}

export interface SampledMarkingWearTuple {
  wear: number;
  fade: number;
  categoryCode: MarkingWearCategoryCode;
  seedPhase: number;
}

/**
 * 指定座標と標示カテゴリに対して、シード付き乱数で個体差のある (wear, fade, categoryCode, seedPhase) を算出する。
 */
export function sampleMarkingWearAt(
  category: MarkingWearCategoryKey,
  x: number,
  z: number,
  salt = 0,
  config: RoadWeatheringConfig = DEFAULT_ROAD_WEATHERING_CONFIG,
): SampledMarkingWearTuple {
  const range = config.wearRanges[category] ?? config.wearRanges.general;
  const seed = hashRoadCoordinateSeed(
    x,
    z,
    salt + MARKING_WEAR_CATEGORY[category] * 131,
    config.seed,
  );
  const rng = createRoadWeatheringRng(seed);
  // 2 回の乱数平均＋局所スパイクで自然なばらつき（多くは中程度、一部に強い擦れや比較的新しい塗装）を作る
  const uWear = (rng() + rng()) * 0.5;
  const uFade = rng();
  const seedPhase = rng();

  const wear = THREE.MathUtils.clamp(
    range.wearMin + (range.wearMax - range.wearMin) * uWear,
    0.05,
    0.95,
  );
  const fade = THREE.MathUtils.clamp(
    range.fadeMin + (range.fadeMax - range.fadeMin) * uFade,
    0.02,
    0.95,
  );
  return {
    wear,
    fade,
    categoryCode: MARKING_WEAR_CATEGORY[category],
    seedPhase,
  };
}

export function packMarkingWearTuple(
  sampled: SampledMarkingWearTuple,
): readonly [number, number, number, number] {
  return [sampled.wear, sampled.fade, sampled.categoryCode, sampled.seedPhase];
}

/**
 * 単一 BufferGeometry の全頂点へカスタム属性 `aMarkingWear` (vec4) を付与する。
 * Why マテリアル複製ではなく頂点属性を使うか:
 * 共有の whitePaintMat / yellowPaintMat / brailleTileMat をそのまま維持しつつ、
 * 横断歩道ストライプ 1 本・破線 1 本・停止線 1 本ごとに固有の摩耗・退色個体差を与えるため（ドローコール増加ゼロ）。
 */
export function attachMarkingWearAttribute(
  geometry: THREE.BufferGeometry,
  wear: readonly [number, number, number, number],
): THREE.BufferGeometry {
  const posAttr = geometry.getAttribute("position");
  const hasVertices = Boolean(posAttr && posAttr.count > 0);
  if (!hasVertices) {
    return geometry;
  }
  const count = posAttr.count;
  const data = new Float32Array(count * 4);
  for (let i = 0; i < count; i += 1) {
    const base = i * 4;
    data[base] = wear[0];
    data[base + 1] = wear[1];
    data[base + 2] = wear[2];
    data[base + 3] = wear[3];
  }
  geometry.setAttribute("aMarkingWear", new THREE.BufferAttribute(data, 4));
  return geometry;
}

/**
 * 路面標示マテリアル（white-paint / yellow-paint / braille / braille-guidance）の
 * フラグメントシェーダー用共通ヘルパー GLSL。
 */
export const ROAD_MARKING_WEATHERING_GLSL_HELPERS = /* glsl */ `
vec2 markingHash2D(vec2 p) {
  vec3 p3 = fract(vec3(p.xyx) * vec3(0.1031, 0.1030, 0.0973));
  p3 += dot(p3, p3.yzx + 33.33);
  return fract((p3.xx + p3.yz) * p3.zy);
}

float markingValueNoise2D(vec2 p) {
  vec2 i = floor(p);
  vec2 f = fract(p);
  vec2 u = f * f * (3.0 - 2.0 * f);
  float a = markingHash2D(i).x;
  float b = markingHash2D(i + vec2(1.0, 0.0)).x;
  float c = markingHash2D(i + vec2(0.0, 1.0)).x;
  float d = markingHash2D(i + vec2(1.0, 1.0)).x;
  return mix(mix(a, b, u.x), mix(c, d, u.x), u.y);
}

float markingFbm2D(vec2 p) {
  float v = 0.0;
  float amp = 0.55;
  mat2 rot = mat2(0.8, -0.6, 0.6, 0.8);
  for (int i = 0; i < 3; i++) {
    v += amp * markingValueNoise2D(p);
    p = rot * p * 2.13 + vec2(5.7, -3.1);
    amp *= 0.48;
  }
  return v;
}
`;

/**
 * 縁石の 60cm ブロック単位明度差・面別明度コントラスト（天面 vs 面取り肩 vs 立ち上がり面）・
 * 歩車道境界の接地 AO（L 型側溝入隅 & 縁石立ち上がり付け根）を評価する GLSL 関数群。
 * PR5 の 2 スケール UV ブレンド (`uCurbVariation2D`) の土台の上へ乗算合成される。
 */
export const CURB_CONTRAST_AND_CONTACT_AO_GLSL_HELPERS = /* glsl */ `
vec2 curbBlockHash2D(vec2 p) {
  vec3 p3 = fract(vec3(p.xyx) * vec3(0.1031, 0.1030, 0.0973));
  p3 += dot(p3, p3.yzx + 33.33);
  return fract((p3.xx + p3.yz) * p3.zy);
}

struct CurbJapanSurfaceMod {
  vec3 albedoMult;
  float roughDelta;
};

CurbJapanSurfaceMod evaluateCurbJapanContrastAndAo(
  vec3 worldPos,
  vec3 worldNormal,
  vec2 curbUv,
  int surfaceKind,
  float qualityLevel,
  float camDist
) {
  CurbJapanSurfaceMod res;
  res.albedoMult = vec3(1.0);
  res.roughDelta = 0.0;

  // 1. 60cm コンクリート二次製品ブロックごとのシード付き明度差＆微小色温度差
  float blockIdx = floor(curbUv.y / 0.60);
  vec2 regionCell = floor(worldPos.xz * 0.08);
  vec2 blockRnd = curbBlockHash2D(vec2(blockIdx + regionCell.x * 17.0, regionCell.y * 29.0 + 3.7));
  float blockLumaDelta = (blockRnd.x - 0.5) * 0.24;
  // 約 8% のブロックに交換・補修後のやや新しい明るいコンクリート個体を混ぜる
  float newerBlockBoost = step(0.92, blockRnd.y) * 0.10;
  float blockDistFade = 1.0 - smoothstep(42.0, 95.0, camDist);
  float blockQualityScale = mix(0.45, 1.0, clamp(qualityLevel * 0.5, 0.0, 1.0));
  float blockLuma = 1.0 + (blockLumaDelta + newerBlockBoost) * blockDistFade * blockQualityScale;
  vec3 blockTempTint = mix(vec3(0.975, 0.985, 1.015), vec3(1.022, 1.005, 0.978), blockRnd.y);
  res.albedoMult *= blockLuma * mix(vec3(1.0), blockTempTint, blockDistFade * blockQualityScale);

  // 2. 縁石の面別明度差（天面＝明るく乾いたコンクリート、面取り肩＝摩耗ハイライト、車道立ち上がり面＝暗め）
  float upDot = clamp(worldNormal.y, 0.0, 1.0);
  if (surfaceKind == 0) {
    float topFaceMask = smoothstep(0.82, 0.96, upDot);
    float bevelMask = smoothstep(0.32, 0.62, upDot) * (1.0 - topFaceMask);
    float verticalMask = 1.0 - smoothstep(0.28, 0.58, upDot);

    float faceContrast = 1.0 + topFaceMask * 0.12 + bevelMask * 0.07 - verticalMask * 0.15;
    res.albedoMult *= faceContrast;
    res.roughDelta += verticalMask * 0.06 - bevelMask * 0.05;

    // 3a. 縁石の車道立ち上がり下端（歩車道境界の接地 AO: 渋谷の起伏斜面でも標高非依存で機能）
    // roadCrossSection.ts で u ∈ [0.0, 0.25] を車道立ち上がり（底 0.0 -> 肩 0.25）へ正規化済み
    float isRoadsideFace = 1.0 - smoothstep(0.24, 0.30, curbUv.x);
    float riseFrac = clamp(curbUv.x / 0.25, 0.0, 1.0);
    float curbFootAo = (1.0 - smoothstep(0.0, 0.68, riseFrac)) * verticalMask * isRoadsideFace;
    // 縁石外端（歩道スラブとの入隅 u ∈ [0.75, 1.0]）にも穏やかな目地影
    float walkEdgeAo = smoothstep(0.76, 0.98, curbUv.x) * verticalMask * 0.22;
    float aoAmt = clamp(curbFootAo * 0.44 + walkEdgeAo, 0.0, 0.55);
    res.albedoMult *= (1.0 - aoAmt);
    res.roughDelta += curbFootAo * 0.14;
  } else if (surfaceKind == 1) {
    // 3b. L 型側溝（roadCrossSection.ts で u=0.0 が車道アスファルト側境界、u=1.0 が縁石立ち上がり付け根）
    float curbCreaseAo = smoothstep(0.56, 1.0, curbUv.x);
    float curbCreaseDeep = curbCreaseAo * curbCreaseAo;
    float asphaltSeamAo = (1.0 - smoothstep(0.0, 0.16, curbUv.x));
    // 砂塵・雨水筋のわずかな長手方向揺らぎ
    float dustVar = 0.82 + 0.36 * curbBlockHash2D(vec2(floor(curbUv.y * 1.4), regionCell.x + 11.0)).x;
    float totalGutterAo = clamp((curbCreaseDeep * 0.48 + asphaltSeamAo * 0.24) * dustVar, 0.0, 0.58);
    res.albedoMult *= (1.0 - totalGutterAo);
    res.roughDelta += curbCreaseDeep * 0.12 + asphaltSeamAo * 0.08;
  } else {
    // 民地境界ブロック（back_curb）
    float backFootAo = (1.0 - smoothstep(0.35, 0.85, upDot)) * 0.18;
    res.albedoMult *= (1.0 - backFootAo);
  }

  return res;
}
`;

export interface TexturePair {
  map: THREE.Texture;
  bumpMap: THREE.Texture;
}

function createFallbackDataTexture(
  data: Uint8Array,
  width: number,
  height: number,
  name: string,
  isColor: boolean,
  wrapRepeat = false,
): THREE.DataTexture {
  const tex = new THREE.DataTexture(data, width, height, THREE.RGBAFormat);
  tex.name = name;
  tex.colorSpace = isColor ? THREE.SRGBColorSpace : THREE.NoColorSpace;
  tex.wrapS = wrapRepeat ? THREE.RepeatWrapping : THREE.ClampToEdgeWrapping;
  tex.wrapT = wrapRepeat ? THREE.RepeatWrapping : THREE.ClampToEdgeWrapping;
  applyTextureAnisotropy(tex, "ground", { ensureTrilinearMipmaps: true });
  return tex;
}

/**
 * 日本の法定路面文字「止まれ」の高精細プロシージャルテクスチャを生成する。
 * How: 実在の日本の細街路「止まれ」標示に準拠した縦長強調（約 2.05x）の太ゴシック文字を描画し、
 * 溶融塗料エッジのわずかな凹凸と微細クラックのアルファ揺らぎを仕込む。
 * 設置箇所ごとの摩耗・かすれ・退色の個体差は RoadMarkings シェーダー側でシード付き付与する。
 */
export function createJapaneseStopTextTexture(): THREE.Texture {
  const hiRes = createHiResCanvas2D(512, 512, 2);
  if (!hiRes) {
    const size = 64;
    const data = new Uint8Array(size * size * 4);
    for (let y = 0; y < size; y += 1) {
      for (let x = 0; x < size; x += 1) {
        const inLetterBand = x >= 8 && x < 56 && y >= 6 && y < 58;
        const idx = (y * size + x) * 4;
        data[idx] = 244;
        data[idx + 1] = 246;
        data[idx + 2] = 248;
        data[idx + 3] = inLetterBand ? 245 : 0;
      }
    }
    return createFallbackDataTexture(data, size, size, "JapaneseStopTextFallback", true, false);
  }

  const { canvas, ctx } = hiRes;
  ctx.clearRect(0, 0, 512, 512);

  // 日本の道路標示「止まれ」（縦長強調 3 文字）
  ctx.save();
  ctx.scale(1.0, 2.05);
  ctx.fillStyle = "#f4f6f8";
  ctx.strokeStyle = "rgba(232, 236, 240, 0.85)";
  ctx.lineWidth = 4;
  ctx.lineJoin = "round";
  ctx.font = `900 132px ${SHARP_JP_FONT_FAMILY}`;
  ctx.textAlign = "center";
  ctx.textBaseline = "middle";
  ctx.strokeText("止まれ", 256, 125);
  ctx.fillText("止まれ", 256, 125);
  ctx.restore();

  // 溶融トラフィックペイント特有の微細粒立ち・わずかな表面クラック（アルファを完全には消さない控えめな質感）
  const rng = createRoadWeatheringRng(DEFAULT_ROAD_JAPAN_SEED ^ 0x5709);
  ctx.save();
  ctx.globalCompositeOperation = "destination-out";
  for (let i = 0; i < 42; i += 1) {
    const sx = 32 + rng() * 448;
    const sy = 20 + rng() * 472;
    const rx = 1.4 + rng() * 5.2;
    const ry = 8 + rng() * 28;
    ctx.fillStyle = `rgba(0, 0, 0, ${(0.08 + rng() * 0.16).toFixed(3)})`;
    ctx.beginPath();
    ctx.ellipse(sx, sy, rx, ry, (rng() - 0.5) * 0.14, 0, Math.PI * 2);
    ctx.fill();
  }
  ctx.restore();

  const tex = configureSharpTexture(new THREE.CanvasTexture(canvas), { tier: "ground" });
  tex.name = "JapaneseStopTextTexture";
  tex.wrapS = THREE.ClampToEdgeWrapping;
  tex.wrapT = THREE.ClampToEdgeWrapping;
  return tex;
}

/**
 * 道路掘削復旧の矩形補修パッチ用テクスチャ（本体アスファルト細粒 + 4辺の黒タールシーリング枠 + 外縁アルファフェザー）を生成する。
 * パッチごとの明度・色温度差（新設の暗黒系〜古い白茶け系）は頂点カラーで変調する。
 */
export function createJapaneseRepairPatchTexture(): THREE.Texture {
  const hiRes = createHiResCanvas2D(256, 256, 2);
  if (!hiRes) {
    const size = 64;
    const data = new Uint8Array(size * size * 4);
    for (let y = 0; y < size; y += 1) {
      for (let x = 0; x < size; x += 1) {
        const edge = Math.min(x, size - 1 - x, y, size - 1 - y);
        const idx = (y * size + x) * 4;
        const isTar = edge >= 2 && edge <= 5;
        const alpha = edge < 2 ? Math.round((edge / 2) * 180) : 235;
        const luma = isTar ? 34 : 184 + (((x * 37 + y * 17) & 15) - 8);
        data[idx] = luma;
        data[idx + 1] = luma;
        data[idx + 2] = Math.min(255, luma + 4);
        data[idx + 3] = alpha;
      }
    }
    return createFallbackDataTexture(data, size, size, "JapaneseRepairPatchFallback", true, false);
  }

  const { canvas, ctx } = hiRes;
  const rng = createRoadWeatheringRng(DEFAULT_ROAD_JAPAN_SEED ^ 0x9a7c);
  ctx.clearRect(0, 0, 256, 256);

  // 内側ベース（頂点カラーで暗め/明るめへ変調するためニュートラル高明度グレー基準）
  const margin = 10;
  const innerW = 256 - margin * 2;
  ctx.fillStyle = "rgba(186, 190, 196, 0.94)";
  ctx.fillRect(margin, margin, innerW, innerW);

  // 細粒アスファルト骨材スペックル＋ローラー転圧筋
  for (let i = 0; i < 2400; i += 1) {
    const px = margin + 4 + rng() * (innerW - 8);
    const py = margin + 4 + rng() * (innerW - 8);
    const shade = Math.round(145 + rng() * 76);
    const sz = 1 + rng() * 2.2;
    ctx.fillStyle = `rgba(${shade}, ${shade + 1}, ${Math.min(255, shade + 4)}, 0.42)`;
    ctx.fillRect(px, py, sz, sz);
  }

  // 4 辺を囲む黒いアスファルト乳剤タールシーリング枠（手作業のわずかな太さゆらぎ付き）
  ctx.strokeStyle = "rgba(20, 22, 27, 0.92)";
  ctx.lineWidth = 10;
  ctx.strokeRect(margin + 2, margin + 2, innerW - 4, innerW - 4);
  for (let side = 0; side < 4; side += 1) {
    for (let s = 0; s < 24; s += 1) {
      const t = s / 23;
      const jitter = (rng() - 0.5) * 4.5;
      const blobR = 3.2 + rng() * 3.8;
      let bx = margin + 2;
      let by = margin + 2;
      if (side === 0) {
        bx = margin + t * innerW;
        by = margin + 2 + jitter;
      } else if (side === 1) {
        bx = margin + t * innerW;
        by = 256 - margin - 2 + jitter;
      } else if (side === 2) {
        bx = margin + 2 + jitter;
        by = margin + t * innerW;
      } else {
        bx = 256 - margin - 2 + jitter;
        by = margin + t * innerW;
      }
      ctx.fillStyle = "rgba(18, 20, 25, 0.72)";
      ctx.beginPath();
      ctx.arc(bx, by, blobR, 0, Math.PI * 2);
      ctx.fill();
    }
  }

  // 外周エッジを滑らかにフェザーしてアスファルトとの不自然な切り貼り境界を防ぐ
  ctx.save();
  ctx.globalCompositeOperation = "destination-in";
  const gradX = ctx.createLinearGradient(0, 0, 256, 0);
  gradX.addColorStop(0.0, "rgba(255,255,255,0)");
  gradX.addColorStop(0.045, "rgba(255,255,255,1)");
  gradX.addColorStop(0.955, "rgba(255,255,255,1)");
  gradX.addColorStop(1.0, "rgba(255,255,255,0)");
  ctx.fillStyle = gradX;
  ctx.fillRect(0, 0, 256, 256);

  const gradY = ctx.createLinearGradient(0, 0, 0, 256);
  gradY.addColorStop(0.0, "rgba(255,255,255,0)");
  gradY.addColorStop(0.045, "rgba(255,255,255,1)");
  gradY.addColorStop(0.955, "rgba(255,255,255,1)");
  gradY.addColorStop(1.0, "rgba(255,255,255,0)");
  ctx.fillStyle = gradY;
  ctx.fillRect(0, 0, 256, 256);
  ctx.restore();

  const tex = configureSharpTexture(new THREE.CanvasTexture(canvas), { tier: "ground" });
  tex.name = "JapaneseRepairPatchTexture";
  tex.wrapS = THREE.ClampToEdgeWrapping;
  tex.wrapT = THREE.ClampToEdgeWrapping;
  return tex;
}

/**
 * 2x2 マンホールテクスチャアトラス（カラー + バンプ）を生成する。
 * 1 マテリアル・1 ドローコールで日本実在の 4 種マンホール（東京都桜下水道 / JIS 格子下水道 / 通信 / 制水弁）と、
 * 外周の受け枠段差・1〜2cm 沈下コンタクト影 AO・周囲復旧タールリングを描画する。
 */
export function createJapaneseManholeAtlasTextures(): TexturePair {
  const colorHiRes = createHiResCanvas2D(512, 512, 2);
  const bumpHiRes = createHiResCanvas2D(512, 512, 2);

  if (!colorHiRes || !bumpHiRes) {
    const size = 64;
    const colorData = new Uint8Array(size * size * 4);
    const bumpData = new Uint8Array(size * size * 4);
    for (let y = 0; y < size; y += 1) {
      for (let x = 0; x < size; x += 1) {
        const lx = ((x % 32) - 15.5) / 15.5;
        const ly = ((y % 32) - 15.5) / 15.5;
        const r = Math.hypot(lx, ly);
        const idx = (y * size + x) * 4;
        const inOuter = r <= 0.96;
        const inRim = r >= 0.72 && r <= 0.84;
        const inLid = r < 0.72;
        const cVal = inRim ? 112 : inLid ? 78 : 42;
        const bVal = inRim ? 225 : inLid ? 160 : r < 0.9 ? 70 : 128;
        colorData[idx] = cVal;
        colorData[idx + 1] = cVal + 2;
        colorData[idx + 2] = cVal + 6;
        colorData[idx + 3] = inOuter ? 255 : 0;
        bumpData[idx] = bVal;
        bumpData[idx + 1] = bVal;
        bumpData[idx + 2] = bVal;
        bumpData[idx + 3] = 255;
      }
    }
    return {
      map: createFallbackDataTexture(
        colorData,
        size,
        size,
        "JapaneseManholeAtlasColorFallback",
        true,
      ),
      bumpMap: createFallbackDataTexture(
        bumpData,
        size,
        size,
        "JapaneseManholeAtlasBumpFallback",
        false,
      ),
    };
  }

  const cCtx = colorHiRes.ctx;
  const bCtx = bumpHiRes.ctx;
  cCtx.clearRect(0, 0, 512, 512);
  bCtx.fillStyle = "#808080";
  bCtx.fillRect(0, 0, 512, 512);

  const drawCell = (col: number, row: number, variant: number): void => {
    const cx = col * 256 + 128;
    const cy = row * 256 + 128;

    // 1. 外周: 周囲アスファルト復旧帯＋わずかな沈下コンタクト AO リング（アルファフェザー付き）
    const collarGrad = cCtx.createRadialGradient(cx, cy, 84, cx, cy, 126);
    collarGrad.addColorStop(0.0, "rgba(22, 25, 30, 0.96)");
    collarGrad.addColorStop(0.32, "rgba(38, 42, 49, 0.90)");
    collarGrad.addColorStop(0.68, "rgba(52, 56, 64, 0.56)");
    collarGrad.addColorStop(1.0, "rgba(52, 56, 64, 0.0)");
    cCtx.fillStyle = collarGrad;
    cCtx.beginPath();
    cCtx.arc(cx, cy, 126, 0, Math.PI * 2);
    cCtx.fill();

    // 2. 黒タール目地＆受枠沈み込み段差溝（カラー＋バンプ）
    cCtx.strokeStyle = "rgba(12, 14, 18, 0.94)";
    cCtx.lineWidth = 7;
    cCtx.beginPath();
    cCtx.arc(cx, cy, 98, 0, Math.PI * 2);
    cCtx.stroke();

    bCtx.strokeStyle = "#262626";
    bCtx.lineWidth = 9;
    bCtx.beginPath();
    bCtx.arc(cx, cy, 99, 0, Math.PI * 2);
    bCtx.stroke();

    // 3. 鋳鉄製受け枠フランジ（段差の縁ハイライト）
    cCtx.fillStyle = variant === 3 ? "#4c545e" : "#444b54";
    cCtx.beginPath();
    cCtx.arc(cx, cy, 94, 0, Math.PI * 2);
    cCtx.fill();

    cCtx.strokeStyle = "#7a838f";
    cCtx.lineWidth = 5;
    cCtx.beginPath();
    cCtx.arc(cx, cy, 90, 0, Math.PI * 2);
    cCtx.stroke();

    bCtx.fillStyle = "#c8c8c8";
    bCtx.beginPath();
    bCtx.arc(cx, cy, 94, 0, Math.PI * 2);
    bCtx.fill();

    // 蓋と受枠の隙間（わずかな凹段差ライン）
    cCtx.strokeStyle = "#16191f";
    cCtx.lineWidth = 3.5;
    cCtx.beginPath();
    cCtx.arc(cx, cy, 84, 0, Math.PI * 2);
    cCtx.stroke();

    bCtx.strokeStyle = "#202020";
    bCtx.lineWidth = 4;
    bCtx.beginPath();
    bCtx.arc(cx, cy, 84, 0, Math.PI * 2);
    bCtx.stroke();

    // 4. 蓋本体（鋳鉄の暗灰＋酸化鉄ウェザリング）
    const lidColors = ["#3b414a", "#3f454e", "#464c54", "#3d444d"];
    cCtx.fillStyle = lidColors[variant] ?? "#3f454e";
    cCtx.beginPath();
    cCtx.arc(cx, cy, 82, 0, Math.PI * 2);
    cCtx.fill();

    // 酸化鉄・砂塵のリングウェザリング
    cCtx.strokeStyle = "rgba(116, 86, 62, 0.34)";
    cCtx.lineWidth = 5;
    cCtx.beginPath();
    cCtx.arc(cx, cy, 78, 0, Math.PI * 2);
    cCtx.stroke();

    bCtx.fillStyle = "#a0a0a0";
    bCtx.beginPath();
    bCtx.arc(cx, cy, 82, 0, Math.PI * 2);
    bCtx.fill();

    // 5. バリアント別の日本実在鋳造レリーフ
    cCtx.strokeStyle = "#77808c";
    bCtx.strokeStyle = "#ebebeb";
    if (variant === 0) {
      // 東京都下水道「桜」紋様
      cCtx.lineWidth = 3.4;
      bCtx.lineWidth = 3.6;
      for (let i = 0; i < 6; i += 1) {
        const a = (i * Math.PI) / 3;
        const px = cx + Math.cos(a) * 42;
        const py = cy + Math.sin(a) * 42;
        cCtx.beginPath();
        cCtx.arc(px, py, 16, 0, Math.PI * 2);
        cCtx.stroke();
        bCtx.beginPath();
        bCtx.arc(px, py, 16, 0, Math.PI * 2);
        bCtx.stroke();
      }
      cCtx.beginPath();
      cCtx.arc(cx, cy, 20, 0, Math.PI * 2);
      cCtx.stroke();
      bCtx.beginPath();
      bCtx.arc(cx, cy, 20, 0, Math.PI * 2);
      bCtx.stroke();
    } else if (variant === 1) {
      // JIS 標準幾何格子（下水・雨水）
      cCtx.lineWidth = 3.0;
      bCtx.lineWidth = 3.2;
      for (const r of [26, 48, 68]) {
        cCtx.beginPath();
        cCtx.arc(cx, cy, r, 0, Math.PI * 2);
        cCtx.stroke();
        bCtx.beginPath();
        bCtx.arc(cx, cy, r, 0, Math.PI * 2);
        bCtx.stroke();
      }
      for (let i = 0; i < 12; i += 1) {
        const a = (i * Math.PI) / 6;
        cCtx.beginPath();
        cCtx.moveTo(cx + Math.cos(a) * 26, cy + Math.sin(a) * 26);
        cCtx.lineTo(cx + Math.cos(a) * 74, cy + Math.sin(a) * 74);
        cCtx.stroke();
        bCtx.beginPath();
        bCtx.moveTo(cx + Math.cos(a) * 26, cy + Math.sin(a) * 26);
        bCtx.lineTo(cx + Math.cos(a) * 74, cy + Math.sin(a) * 74);
        bCtx.stroke();
      }
    } else if (variant === 2) {
      // 通信・電力マンホール（ドット格子＋中央横帯）
      cCtx.fillStyle = "#6e7783";
      bCtx.fillStyle = "#e4e4e4";
      for (let gx = -60; gx <= 60; gx += 15) {
        for (let gy = -60; gy <= 60; gy += 15) {
          if (Math.hypot(gx, gy) > 68 || Math.abs(gy) < 16) {
            continue;
          }
          cCtx.fillRect(cx + gx - 3, cy + gy - 3, 6, 6);
          bCtx.fillRect(cx + gx - 3, cy + gy - 3, 6, 6);
        }
      }
      cCtx.strokeStyle = "#8a94a0";
      cCtx.lineWidth = 3;
      cCtx.strokeRect(cx - 56, cy - 14, 112, 28);
      bCtx.strokeRect(cx - 56, cy - 14, 112, 28);
    } else {
      // 水道・制水弁／消火栓マンホール（市松凸リブ＋外周の退色した黄色警戒枠）
      cCtx.strokeStyle = "rgba(196, 152, 44, 0.65)";
      cCtx.lineWidth = 5;
      cCtx.beginPath();
      cCtx.arc(cx, cy, 74, 0, Math.PI * 2);
      cCtx.stroke();

      cCtx.strokeStyle = "#7a8490";
      cCtx.lineWidth = 2.6;
      bCtx.lineWidth = 2.8;
      for (let i = -54; i <= 54; i += 18) {
        const chord = Math.sqrt(Math.max(0, 66 * 66 - i * i));
        cCtx.beginPath();
        cCtx.moveTo(cx - chord, cy + i);
        cCtx.lineTo(cx + chord, cy + i);
        cCtx.stroke();
        bCtx.beginPath();
        bCtx.moveTo(cx - chord, cy + i);
        bCtx.lineTo(cx + chord, cy + i);
        bCtx.stroke();

        cCtx.beginPath();
        cCtx.moveTo(cx + i, cy - chord);
        cCtx.lineTo(cx + i, cy + chord);
        cCtx.stroke();
        bCtx.beginPath();
        bCtx.moveTo(cx + i, cy - chord);
        bCtx.lineTo(cx + i, cy + chord);
        bCtx.stroke();
      }
    }

    // 鍵穴（こじ開けスリット）2 箇所
    cCtx.fillStyle = "#101318";
    bCtx.fillStyle = "#101010";
    for (const dir of [-1, 1]) {
      cCtx.fillRect(cx - 6, cy + dir * 68 - 3, 12, 6);
      bCtx.fillRect(cx - 6, cy + dir * 68 - 3, 12, 6);
    }
  };

  drawCell(0, 0, 0);
  drawCell(1, 0, 1);
  drawCell(0, 1, 2);
  drawCell(1, 1, 3);

  const map = configureSharpTexture(new THREE.CanvasTexture(colorHiRes.canvas), { tier: "ground" });
  map.name = "JapaneseManholeAtlasColor";
  const bumpMap = new THREE.CanvasTexture(bumpHiRes.canvas);
  bumpMap.name = "JapaneseManholeAtlasBump";
  bumpMap.colorSpace = THREE.NoColorSpace;
  applyTextureAnisotropy(bumpMap, "ground", { ensureTrilinearMipmaps: true });
  return { map, bumpMap };
}

/**
 * 日本の L 型側溝用グレーチング（細目ノンスリップ亜鉛メッキ鋼格子＋深い暗渠影＋受枠段差）の
 * カラー＋バンプテクスチャペアを生成する。
 */
export function createJapaneseRoadGratingTextures(): TexturePair {
  const colorHiRes = createHiResCanvas2D(256, 512, 2);
  const bumpHiRes = createHiResCanvas2D(256, 512, 2);

  if (!colorHiRes || !bumpHiRes) {
    const w = 32;
    const h = 64;
    const cData = new Uint8Array(w * h * 4);
    const bData = new Uint8Array(w * h * 4);
    for (let y = 0; y < h; y += 1) {
      for (let x = 0; x < w; x += 1) {
        const isBorder = x < 3 || x >= w - 3 || y < 3 || y >= h - 3;
        const isBar = y % 4 < 2 || x === 11 || x === 20;
        const idx = (y * w + x) * 4;
        const col = isBorder ? 105 : isBar ? 132 : 20;
        const bmp = isBorder ? 210 : isBar ? 235 : 22;
        cData[idx] = col;
        cData[idx + 1] = col + 3;
        cData[idx + 2] = col + 7;
        cData[idx + 3] = 255;
        bData[idx] = bmp;
        bData[idx + 1] = bmp;
        bData[idx + 2] = bmp;
        bData[idx + 3] = 255;
      }
    }
    return {
      map: createFallbackDataTexture(cData, w, h, "JapaneseRoadGratingColorFallback", true),
      bumpMap: createFallbackDataTexture(bData, w, h, "JapaneseRoadGratingBumpFallback", false),
    };
  }

  const cCtx = colorHiRes.ctx;
  const bCtx = bumpHiRes.ctx;

  // 1. 外周コンクリート側溝との段差影＆受枠 L 型鋼
  cCtx.fillStyle = "#262b32";
  cCtx.fillRect(0, 0, 256, 512);
  cCtx.fillStyle = "#5b636e";
  cCtx.fillRect(6, 6, 244, 500);

  bCtx.fillStyle = "#363636";
  bCtx.fillRect(0, 0, 256, 512);
  bCtx.fillStyle = "#c4c4c4";
  bCtx.fillRect(6, 6, 244, 500);

  // 2. 深い暗渠ピット（排水桝内部の暗がり）
  const pitGrad = cCtx.createLinearGradient(18, 0, 238, 0);
  pitGrad.addColorStop(0.0, "#0b0e12");
  pitGrad.addColorStop(0.5, "#151a21");
  pitGrad.addColorStop(1.0, "#090c10");
  cCtx.fillStyle = pitGrad;
  cCtx.fillRect(18, 18, 220, 476);

  bCtx.fillStyle = "#141414";
  bCtx.fillRect(18, 18, 220, 476);

  // 3. 細目フラットバー（横方向 22 本、ノンスリップ鋸歯エッジハイライト）
  const pitch = 21;
  for (let y = 24; y <= 486; y += pitch) {
    cCtx.fillStyle = "#6e7784";
    cCtx.fillRect(18, y, 220, 9);
    cCtx.fillStyle = "#959fac";
    cCtx.fillRect(18, y, 220, 2.5);
    cCtx.fillStyle = "#3c434d";
    cCtx.fillRect(18, y + 7, 220, 2);

    bCtx.fillStyle = "#e6e6e6";
    bCtx.fillRect(18, y, 220, 9);
    bCtx.fillStyle = "#ffffff";
    bCtx.fillRect(18, y + 1, 220, 2);
  }

  // 4. 縦方向ツイスト補強クロスバー（3 本）
  for (const x of [66, 124, 182]) {
    cCtx.fillStyle = "#7a8390";
    cCtx.fillRect(x, 18, 8, 476);
    cCtx.fillStyle = "#9ea8b4";
    cCtx.fillRect(x + 1, 18, 2, 476);

    bCtx.fillStyle = "#dcdcdc";
    bCtx.fillRect(x, 18, 8, 476);
  }

  // 5. わずかな錆・土砂ウェザリング（均一さを壊す）
  const rng = createRoadWeatheringRng(DEFAULT_ROAD_JAPAN_SEED ^ 0x68a7);
  for (let i = 0; i < 45; i += 1) {
    const wx = 14 + rng() * 228;
    const wy = 14 + rng() * 484;
    const wr = 3 + rng() * 9;
    cCtx.fillStyle = rng() > 0.45 ? "rgba(108, 82, 58, 0.22)" : "rgba(62, 66, 60, 0.24)";
    cCtx.beginPath();
    cCtx.arc(wx, wy, wr, 0, Math.PI * 2);
    cCtx.fill();
  }

  // 6. 受枠ベベルエッジ
  cCtx.strokeStyle = "#8c96a3";
  cCtx.lineWidth = 4;
  cCtx.strokeRect(10, 10, 236, 492);

  const map = configureSharpTexture(new THREE.CanvasTexture(colorHiRes.canvas), { tier: "ground" });
  map.name = "JapaneseRoadGratingColor";
  const bumpMap = new THREE.CanvasTexture(bumpHiRes.canvas);
  bumpMap.name = "JapaneseRoadGratingBump";
  bumpMap.colorSpace = THREE.NoColorSpace;
  applyTextureAnisotropy(bumpMap, "ground", { ensureTrilinearMipmaps: true });
  return { map, bumpMap };
}
