import * as THREE from "three";
import { z } from "zod";
import { resolveChunkIdAtPosition, type WorldChunkId } from "../city/openWorldStreaming";
import { detectDriveArea, type DriveAreaId } from "../openData/geoCoords";
import { getAreaZoningInfo } from "../openData/urbanOpenData";
import type { GraphicsQuality, TimeOfDay } from "../types";

/**
 * 日本の街並み J3「ファサードと1階」統一プロシージャル仕様・エリア判定・GLSL ヘルパーモジュール。
 *
 * 【責務】
 * 1. 窓グリッドの建物単位・フロア単位バリエーション（窓サイズ・間隔・階高・ガラス色味・機械階・ブラインド）
 * 2. 夜間・夕景の窓明かり（電球色〜昼白色のランダム点灯・シード付き点灯率＆色温度・時間帯連動）
 * 3. ファサード基調色の建物単位色差と高さ方向の汚れグラデーション（下層暗化・上層退色）
 * 4. 1階の作り分け（庇・シャッター・ガラス面・看板スペース）および既存エリア判定に乗せたエリア差
 *    （渋谷＝看板密度高め・商業店舗、丸の内＝石調で格式寄り・控えめ銘板）
 *
 * Why 共通 GLSL と Zod スキーマ・純粋 TypeScript 計算を 1 モジュールに集約するか:
 * - `TokyoStationMap`（`arch_3d_tex_unified_v4` 単一プログラム）、`plateau3dTilesStreamer`（無テクスチャ LOD2）、
 *   `greaterTokyoExpansion`（外周 2,200 棟 InstancedMesh）、`JapaneseGroundFloorSystem`（1F 3D バッチ）
 *   の全レイヤーで同じエリア定義・時間帯点灯曲線・シード乱数方針を SSOT 共有し、ドローコールとシェーダープログラム数を増やさないため。
 */

export const DEFAULT_JAPANESE_FACADE_SEED = 20261227;

export const FacadeDistrictStyleSchema = z.enum([
  "shibuya_commercial",
  "marunouchi_prestige",
  "urban_mixed",
  "enoshima_excluded",
]);
export type FacadeDistrictStyle = z.infer<typeof FacadeDistrictStyleSchema>;

export const FacadeDistrictPolicySchema = z.object({
  style: FacadeDistrictStyleSchema,
  labelJa: z.string().min(1),
  /** 1F 看板スペースの配置密度 (0..1)。渋谷は高密度、丸の内は控えめ銘板のみ */
  signageDensity: z.number().min(0).max(1),
  /** 1F 庇（オーニング / 石調キャノピー）の配置密度 (0..1) */
  awningDensity: z.number().min(0).max(1),
  /** 1F 巻き上げシャッターの出現比率 (0..1)。丸の内は極小 */
  shutterRatio: z.number().min(0).max(1),
  /** 1F ガラス面（ショーウィンドウ / ハイ天井ロビーガラス）の比率 (0..1) */
  glassFrontRatio: z.number().min(0).max(1),
  /** 石調基壇・ピラスター・格式寄りの重み (0..1) */
  stonePrestigeWeight: z.number().min(0).max(1),
  /** 窓明かりの電球色（暖色）バイアス (0..1)。高いほど電球色が多く、低いほどオフィス昼白色が多い */
  warmLightBias: z.number().min(0).max(1),
  /** 汚れグラデーション強度の倍率 */
  weatheringScale: z.number().min(0.4).max(1.5),
});
export type FacadeDistrictPolicy = z.infer<typeof FacadeDistrictPolicySchema>;

export const BuildingFacadeProfileSchema = z.object({
  buildingKey: z.string().min(1),
  seed: z.number().int(),
  seedUnit: z.number().min(0).max(1),
  districtStyle: FacadeDistrictStyleSchema,
  /** 建物固有の階高 (m) */
  floorHeightM: z.number().min(3.1).max(4.5),
  /** 建物固有の窓ベイ間隔 (m) */
  bayWidthM: z.number().min(1.4).max(4.0),
  /** 窓開口の幅比率（ベイ幅に対するガラス幅） */
  windowWidthRatio: z.number().min(0.45).max(0.92),
  /** 窓開口の高さ比率（階高に対するガラス高） */
  windowHeightRatio: z.number().min(0.42).max(0.84),
  /** 建物固有のガラス色味 RGB (Linear 0..1) */
  glassTintRgb: z.tuple([
    z.number().min(0).max(1),
    z.number().min(0).max(1),
    z.number().min(0).max(1),
  ]),
  /** 建物固有のファサード基調色乗算 RGB（色差） */
  facadeTintMultiplier: z.tuple([
    z.number().min(0.75).max(1.2),
    z.number().min(0.75).max(1.2),
    z.number().min(0.75).max(1.2),
  ]),
  /** 下層汚れ暗化強度 (0..0.35) */
  lowerGrimeStrength: z.number().min(0).max(0.35),
  /** 上層日射退色強度 (0..0.22) */
  upperFadeStrength: z.number().min(0).max(0.22),
  /** 夜間基準点灯率 (0..1) */
  nightLitRatio: z.number().min(0.25).max(0.92),
  /** 夕景基準点灯率 (0..1) */
  sunsetLitRatio: z.number().min(0.1).max(0.65),
  /** 電球色寄りの比率 (0..1) */
  warmColorRatio: z.number().min(0.15).max(0.9),
});
export type BuildingFacadeProfile = z.infer<typeof BuildingFacadeProfileSchema>;

export const WindowLightingTimeStateSchema = z.object({
  windowLightFactor: z.number().min(0).max(1),
  isLit: z.boolean(),
  litRatioScale: z.number().min(0).max(1),
  emissiveIntensityScale: z.number().min(0).max(1),
  sunsetWarmShift: z.number().min(0).max(1),
});
export type WindowLightingTimeState = z.infer<typeof WindowLightingTimeStateSchema>;

export const GroundFloorFeatureSummarySchema = z.object({
  version: z.literal("1.0.0"),
  seed: z.number().int(),
  quality: z.enum(["high", "medium", "low"]),
  buildingCount: z.number().int().min(0),
  awningCount: z.number().int().min(0),
  shutterCount: z.number().int().min(0),
  glassFrontCount: z.number().int().min(0),
  shibuyaSignCount: z.number().int().min(0),
  marunouchiPlaqueCount: z.number().int().min(0),
  stonePilasterCount: z.number().int().min(0),
  districtBreakdown: z.record(z.string(), z.number().int().min(0)),
  totalDrawCalls: z.number().int().min(0),
  visibleDrawCalls: z.number().int().min(0),
});
export type GroundFloorFeatureSummary = z.infer<typeof GroundFloorFeatureSummarySchema>;

const RAW_DISTRICT_POLICIES: Record<FacadeDistrictStyle, FacadeDistrictPolicy> = {
  shibuya_commercial: {
    style: "shibuya_commercial",
    labelJa: "渋谷商業エリア（高密度看板・オーニング・雑居店舗）",
    signageDensity: 0.9,
    awningDensity: 0.78,
    shutterRatio: 0.25,
    glassFrontRatio: 0.74,
    stonePrestigeWeight: 0.14,
    warmLightBias: 0.66,
    weatheringScale: 1.15,
  },
  marunouchi_prestige: {
    style: "marunouchi_prestige",
    labelJa: "丸の内・大手町格式エリア（石調基壇・縦長ロビーガラス・控えめ銘板）",
    signageDensity: 0.14,
    awningDensity: 0.44,
    shutterRatio: 0.04,
    glassFrontRatio: 0.86,
    stonePrestigeWeight: 0.96,
    warmLightBias: 0.36,
    weatheringScale: 0.85,
  },
  urban_mixed: {
    style: "urban_mixed",
    labelJa: "都心商業・オフィス混在エリア（中密度看板・標準庇）",
    signageDensity: 0.56,
    awningDensity: 0.58,
    shutterRatio: 0.19,
    glassFrontRatio: 0.76,
    stonePrestigeWeight: 0.42,
    warmLightBias: 0.52,
    weatheringScale: 1.0,
  },
  enoshima_excluded: {
    style: "enoshima_excluded",
    labelJa: "江ノ島・鎌倉エリア（専用ビルダー管轄）",
    signageDensity: 0.0,
    awningDensity: 0.0,
    shutterRatio: 0.0,
    glassFrontRatio: 0.0,
    stonePrestigeWeight: 0.0,
    warmLightBias: 0.6,
    weatheringScale: 1.0,
  },
};

export const FACADE_DISTRICT_POLICIES: Readonly<Record<FacadeDistrictStyle, FacadeDistrictPolicy>> =
  Object.fromEntries(
    Object.entries(RAW_DISTRICT_POLICIES).map(([k, v]) => [k, FacadeDistrictPolicySchema.parse(v)]),
  ) as Record<FacadeDistrictStyle, FacadeDistrictPolicy>;

const MARUNOUCHI_PRESTIGE_CHUNKS: ReadonlySet<WorldChunkId> = new Set([
  "marunouchi-core",
  "otemachi-west",
  "kokyo-north",
  "kokyo-west-hanzomon",
  "kokyo-north-takebashi",
  "yurakucho-east",
  "ginza-sukiyabashi",
  "yaesu-showadori-east",
]);

const SHIBUYA_COMMERCIAL_CHUNKS: ReadonlySet<WorldChunkId> = new Set([
  "shibuya-core",
  "shibuya-north",
  "shibuya-south",
  "shibuya-west",
  "harajuku-yoyogi",
  "ebisu-daikanyama",
  "shinjuku-kabukicho-east",
]);

/**
 * 決定論的 FNV-1a 32bit 文字列ハッシュ。
 */
export function hashFacadeKeyToSeed(
  input: string,
  baseSeed = DEFAULT_JAPANESE_FACADE_SEED,
): number {
  let h = (2166136261 ^ (baseSeed >>> 0)) >>> 0;
  for (let i = 0; i < input.length; i += 1) {
    h ^= input.charCodeAt(i);
    h = Math.imul(h, 16777619) >>> 0;
  }
  return h >>> 0;
}

/**
 * Mulberry32 シード付き決定論的疑似乱数生成器 [0, 1)。
 */
export function createFacadeSeededRandom(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = Math.imul(state ^ (state >>> 15), 1 | state);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/**
 * 既存のエリア判定（`detectDriveArea` / `resolveChunkIdAtPosition` / `getAreaZoningInfo`）へ乗せて
 * 座標 `(x, z)` のファサード・1階エリアスタイルを解決する。
 */
export function resolveFacadeDistrictStyle(
  x: number,
  z: number,
  context: { readonly buildingId?: string; readonly usage?: string } = {},
): {
  readonly style: FacadeDistrictStyle;
  readonly policy: FacadeDistrictPolicy;
  readonly driveArea: DriveAreaId;
  readonly chunkId: WorldChunkId;
} {
  const driveArea = detectDriveArea(x, z);
  const chunkId = resolveChunkIdAtPosition(x, z);

  const isEnoshima = driveArea === "enoshima" || chunkId.startsWith("enoshima-");
  if (isEnoshima) {
    return {
      style: "enoshima_excluded",
      policy: FACADE_DISTRICT_POLICIES.enoshima_excluded,
      driveArea,
      chunkId,
    };
  }

  const buildingId = context.buildingId ?? "";
  const isExplicitChiyoda = buildingId.startsWith("13101-");
  const isExplicitShibuya =
    buildingId.startsWith("13113-") ||
    buildingId.startsWith("CenterGai") ||
    buildingId.startsWith("Koen") ||
    buildingId.startsWith("Dogenzaka") ||
    buildingId.startsWith("Miyamasuzaka");

  if (isExplicitChiyoda || MARUNOUCHI_PRESTIGE_CHUNKS.has(chunkId)) {
    return {
      style: "marunouchi_prestige",
      policy: FACADE_DISTRICT_POLICIES.marunouchi_prestige,
      driveArea,
      chunkId,
    };
  }

  if (isExplicitShibuya || SHIBUYA_COMMERCIAL_CHUNKS.has(chunkId)) {
    return {
      style: "shibuya_commercial",
      policy: FACADE_DISTRICT_POLICIES.shibuya_commercial,
      driveArea,
      chunkId,
    };
  }

  const zoning = getAreaZoningInfo(driveArea);
  if (zoning.zoning === "commercial_dense") {
    return {
      style: "shibuya_commercial",
      policy: FACADE_DISTRICT_POLICIES.shibuya_commercial,
      driveArea,
      chunkId,
    };
  }
  if (zoning.zoning === "business_tower" && driveArea === "tokyo") {
    return {
      style: "marunouchi_prestige",
      policy: FACADE_DISTRICT_POLICIES.marunouchi_prestige,
      driveArea,
      chunkId,
    };
  }

  return {
    style: "urban_mixed",
    policy: FACADE_DISTRICT_POLICIES.urban_mixed,
    driveArea,
    chunkId,
  };
}

/**
 * グラフィック品質プリセットからファサード詳細レベル uniform 値を算出する。
 * - high: 2.0（全バリエーション・汚れ・雨だれ・1F 3D バッチ有効）
 * - medium: 1.0（標準バリエーション・汚れ・主要 1F 3D バッチ有効）
 * - low: 0.0（軽量バリエーション・3D 1F バッチ非表示）
 */
export function resolveFacadeDetailQualityLevel(quality: GraphicsQuality): number {
  if (quality === "low") {
    return 0.0;
  }
  if (quality === "medium") {
    return 1.0;
  }
  return 2.0;
}

/**
 * 時間帯 (`TimeOfDay`) から窓明かり係数 (`0.0..1.0`) を決定する。
 * 既存 `WeatherSystem.getPuddleEnvironmentParams().nightFactor` と同一の基準曲線に揃える。
 * - morning / day: 0.0（日中は点灯しない）
 * - sunset: 0.35（夕景から段階的に点灯率が上昇）
 * - night: 1.0（夜間の本格点灯）
 */
export function getWindowLightFactorForTimeOfDay(timeOfDay: TimeOfDay): number {
  if (timeOfDay === "night") {
    return 1.0;
  }
  if (timeOfDay === "sunset") {
    return 0.35;
  }
  return 0.0;
}

/**
 * 連続値 `windowLightFactor` (`0.0..1.0`, 既存 `nightFactor` 直結) から
 * 窓の点灯率スケール・発光強度スケール・夕景暖色シフトを算出する純粋関数。
 */
export function computeWindowLightingFromFactor(
  windowLightFactor: number,
): WindowLightingTimeState {
  const clamped = Number.isFinite(windowLightFactor)
    ? THREE.MathUtils.clamp(windowLightFactor, 0, 1)
    : 0;
  const isDaytimeOff = clamped <= 0.02;
  if (isDaytimeOff) {
    return {
      windowLightFactor: 0,
      isLit: false,
      litRatioScale: 0,
      emissiveIntensityScale: 0,
      sunsetWarmShift: 0,
    };
  }

  // sunset (0.35) で点灯率スケール ≈ 0.56、night (1.0) で 1.0 に滑らかに立ち上がる
  const normalizedRise = THREE.MathUtils.clamp((clamped - 0.02) / 0.98, 0, 1);
  const litRatioScale = 0.28 + 0.72 * Math.pow(normalizedRise, 0.72);
  // sunset (0.35) で強度 ≈ 0.54、night (1.0) で 1.0
  const emissiveIntensityScale = 0.25 + 0.75 * Math.pow(normalizedRise, 0.85);
  // sunset 付近 (0.25..0.55) で最も暖色バイアスが高くなるベル型カーブ
  const sunsetWarmShift = Math.exp(-Math.pow((clamped - 0.36) / 0.24, 2)) * 0.24;

  return {
    windowLightFactor: clamped,
    isLit: true,
    litRatioScale: Number(litRatioScale.toFixed(4)),
    emissiveIntensityScale: Number(emissiveIntensityScale.toFixed(4)),
    sunsetWarmShift: Number(sunsetWarmShift.toFixed(4)),
  };
}

/**
 * 5系統の建築窓ガラス色味パレット（Linear RGB 近似）。
 * 0: Low-E クリア青緑 / 1: ダークスモーク / 2: ブロンズ反射 / 3: クールブルー / 4: ウォームグリーン
 */
const GLASS_TINT_PALETTE: ReadonlyArray<readonly [number, number, number]> = [
  [0.14, 0.24, 0.29],
  [0.12, 0.14, 0.17],
  [0.24, 0.2, 0.16],
  [0.13, 0.2, 0.32],
  [0.16, 0.24, 0.21],
];

/**
 * 建物単位のシード付きファサード個体差プロファイルを生成する（Zod 検証済み）。
 * テスト・1F 3D 配置・プロシージャル建物のパラメータ決定のすべてで SSOT として使用する。
 */
export function resolveBuildingFacadeProfile(params: {
  readonly buildingKey: string;
  readonly x: number;
  readonly z: number;
  readonly heightM?: number;
  readonly usage?: string;
  readonly baseSeed?: number;
}): BuildingFacadeProfile {
  const {
    buildingKey,
    x,
    z,
    heightM = 36,
    usage = "",
    baseSeed = DEFAULT_JAPANESE_FACADE_SEED,
  } = params;
  const resolvedDistrict = resolveFacadeDistrictStyle(x, z, { buildingId: buildingKey, usage });
  const seed = hashFacadeKeyToSeed(`${buildingKey}:${Math.round(x)}:${Math.round(z)}`, baseSeed);
  const rng = createFacadeSeededRandom(seed);
  const seedUnit = rng();

  const isPrestige = resolvedDistrict.style === "marunouchi_prestige";
  const isCommercial = resolvedDistrict.style === "shibuya_commercial";
  const isTallTower = heightM >= 70;

  // 階高・窓間隔・開口サイズにシード付き個体差を付与
  const baseFloorH = isPrestige ? 3.85 : isCommercial ? 3.55 : 3.65;
  const floorHeightM = THREE.MathUtils.clamp(baseFloorH + (rng() - 0.5) * 0.85, 3.2, 4.4);
  const baseBayW = isPrestige ? 2.55 : isCommercial ? 2.15 : 2.35;
  const bayWidthM = THREE.MathUtils.clamp(baseBayW + (rng() - 0.5) * 1.35, 1.5, 3.75);
  const windowWidthRatio = THREE.MathUtils.clamp(0.58 + rng() * 0.28, 0.48, 0.88);
  const windowHeightRatio = THREE.MathUtils.clamp(0.52 + rng() * 0.26, 0.45, 0.82);

  // ガラス色味（5系統パレット＋個体微揺らぎ）
  const paletteIdx = Math.floor(rng() * GLASS_TINT_PALETTE.length) % GLASS_TINT_PALETTE.length;
  const baseGlass = GLASS_TINT_PALETTE[paletteIdx]!;
  const glassShift = (rng() - 0.5) * 0.05;
  const glassTintRgb: [number, number, number] = [
    Number(THREE.MathUtils.clamp(baseGlass[0] + glassShift, 0.04, 0.45).toFixed(4)),
    Number(THREE.MathUtils.clamp(baseGlass[1] + glassShift * 0.8, 0.05, 0.48).toFixed(4)),
    Number(THREE.MathUtils.clamp(baseGlass[2] - glassShift * 0.5, 0.06, 0.55).toFixed(4)),
  ];

  // ファサード基調色の色差（明度差 + 暖寒シフト）
  const lumaJitter = 0.89 + rng() * 0.21; // 0.89..1.10
  const warmth = (rng() - 0.5) * 0.1; // -0.05..+0.05
  const facadeTintMultiplier: [number, number, number] = [
    Number(THREE.MathUtils.clamp(lumaJitter * (1.0 + warmth), 0.82, 1.15).toFixed(4)),
    Number(THREE.MathUtils.clamp(lumaJitter * (1.0 + warmth * 0.25), 0.82, 1.14).toFixed(4)),
    Number(THREE.MathUtils.clamp(lumaJitter * (1.0 - warmth * 0.9), 0.82, 1.15).toFixed(4)),
  ];

  // 汚れグラデーション（下層暗化・上層退色）
  const weatherScale = resolvedDistrict.policy.weatheringScale;
  const lowerGrimeStrength = Number(
    THREE.MathUtils.clamp((0.15 + rng() * 0.12) * weatherScale, 0.08, 0.32).toFixed(4),
  );
  const upperFadeStrength = Number(
    THREE.MathUtils.clamp((0.07 + rng() * 0.08) * weatherScale, 0.04, 0.2).toFixed(4),
  );

  // 夜間・夕景の窓明かり（建物単位の点灯率と電球色/昼白色傾向）
  // 渋谷商業（繁華街・雑居）は点灯率高め、丸の内（石造り・オフィス街）はフロア単位の明暗コントラストを効かせる
  const isHotelOrRetail = usage.includes("商業") || usage.includes("宿泊") || isCommercial;
  const districtLitBias = isCommercial ? 0.07 : isPrestige ? -0.06 : 0.0;
  const nightLitRatio = Number(
    THREE.MathUtils.clamp(
      0.48 + rng() * 0.34 + (isHotelOrRetail ? 0.05 : 0) + districtLitBias,
      0.38,
      0.9,
    ).toFixed(4),
  );
  const sunsetLitRatio = Number(
    THREE.MathUtils.clamp(nightLitRatio * (0.44 + rng() * 0.18), 0.18, 0.58).toFixed(4),
  );
  const baseWarm = resolvedDistrict.policy.warmLightBias + (isTallTower ? -0.14 : 0.06);
  const warmColorRatio = Number(
    THREE.MathUtils.clamp(baseWarm + (rng() - 0.5) * 0.32, 0.18, 0.88).toFixed(4),
  );

  return BuildingFacadeProfileSchema.parse({
    buildingKey,
    seed,
    seedUnit: Number(seedUnit.toFixed(6)),
    districtStyle: resolvedDistrict.style,
    floorHeightM: Number(floorHeightM.toFixed(3)),
    bayWidthM: Number(bayWidthM.toFixed(3)),
    windowWidthRatio: Number(windowWidthRatio.toFixed(3)),
    windowHeightRatio: Number(windowHeightRatio.toFixed(3)),
    glassTintRgb,
    facadeTintMultiplier,
    lowerGrimeStrength,
    upperFadeStrength,
    nightLitRatio,
    sunsetLitRatio,
    warmColorRatio,
  });
}

/**
 * GLSL 内の汚れグラデーションと同一アルゴリズムの TypeScript 検証ヘルパー。
 * 下層ほど暗く（排気・雨跳ね）、上部ほど退色（脱彩・わずかな白化）することを数値検証できる。
 */
export function evaluateFacadeWeatheringFactor(
  relHeightM: number,
  lowerGrimeStrength: number,
  upperFadeStrength: number,
): {
  readonly darkeningFactor: number;
  readonly fadeDesaturation: number;
  readonly brightnessBoost: number;
} {
  const h = Math.max(0, relHeightM);
  const lowerT = THREE.MathUtils.smoothstep(h, 0.0, 7.5);
  const darkeningFactor = 1.0 - lowerGrimeStrength * (1.0 - lowerT);
  const upperT = THREE.MathUtils.smoothstep(h, 16.0, 58.0);
  const fadeDesaturation = upperFadeStrength * upperT;
  const brightnessBoost = 1.0 + upperFadeStrength * 0.38 * upperT;
  return {
    darkeningFactor: Number(darkeningFactor.toFixed(4)),
    fadeDesaturation: Number(fadeDesaturation.toFixed(4)),
    brightnessBoost: Number(brightnessBoost.toFixed(4)),
  };
}

/**
 * 電球色（2700K〜3100K）〜温白色（3800K）〜昼白色（5500K〜6200K）の窓明かり色温度パレットを評価する純粋関数。
 */
export function evaluateWindowLightColorRgb(
  colorTempUnit: number,
  sunsetWarmShift = 0,
): readonly [number, number, number] {
  // colorTempUnit: 0.0 = 電球色 (2700K), 0.5 = 温白色 (3800K), 1.0 = 昼白色 (5800K)
  const t = THREE.MathUtils.clamp(colorTempUnit - sunsetWarmShift, 0, 1);
  if (t < 0.5) {
    const k = t * 2.0;
    return [
      1.0,
      Number((0.72 + (0.9 - 0.72) * k).toFixed(4)),
      Number((0.38 + (0.72 - 0.38) * k).toFixed(4)),
    ];
  }
  const k = (t - 0.5) * 2.0;
  return [
    Number((1.0 + (0.86 - 1.0) * k).toFixed(4)),
    Number((0.9 + (0.94 - 0.9) * k).toFixed(4)),
    Number((0.72 + (1.0 - 0.72) * k).toFixed(4)),
  ];
}

/**
 * 全建築シェーダー共通の GLSL ヘルパー群（J3: 窓グリッド個体差・時間帯連動ランダム窓明かり・
 * ファサード色差＆汚れグラデーション・1階エリア別作り分け）。
 *
 * Why 単一 GLSL ヘルパー群を複数シェーダーから注入するか:
 * - `applyArchitecture3DTexture` (`arch_3d_tex_unified_v4`)
 * - `applyUntexturedFacadeShader` (`plateau-bldg-lod2-facade-v1`)
 * - `greaterTokyoExpansion` 外周 InstancedMesh
 * のすべてで一貫した東京の街並み（渋谷商業 vs 丸の内格式・汚れ方向・電球色/昼白色分布）を保つため。
 */
export const JAPANESE_FACADE_GLSL_HELPERS = /* glsl */ `
float j3Hash11(float p) {
  p = fract(p * 0.1031);
  p *= p + 33.33;
  p *= p + p;
  return fract(p);
}

float j3Hash21(vec2 p) {
  vec3 p3 = fract(vec3(p.xyx) * 0.1031);
  p3 += dot(p3, p3.yzx + 33.33);
  return fract((p3.x + p3.y) * p3.z);
}

float j3ValueNoise2(vec2 p) {
  vec2 i = floor(p);
  vec2 f = fract(p);
  vec2 u = f * f * (3.0 - 2.0 * f);
  return mix(
    mix(j3Hash21(i), j3Hash21(i + vec2(1.0, 0.0)), u.x),
    mix(j3Hash21(i + vec2(0.0, 1.0)), j3Hash21(i + vec2(1.0, 1.0)), u.x),
    u.y
  );
}

/**
 * ワールド座標 (x, z) から既存の都市区画（丸の内格式 vs 渋谷商業）の重みを算出する。
 * 戻り値: x = shibuyaCommercialWeight (0..1), y = marunouchiPrestigeWeight (0..1)
 */
vec2 j3ResolveDistrictWeights(vec2 worldXZ) {
  // 丸の内・大手町・皇居周辺・有楽町・銀座格式帯
  float maruX = smoothstep(-340.0, -200.0, worldXZ.x) * (1.0 - smoothstep(680.0, 860.0, worldXZ.x));
  float maruZ = smoothstep(-780.0, -560.0, worldXZ.y) * (1.0 - smoothstep(680.0, 880.0, worldXZ.y));
  float marunouchiW = clamp(maruX * maruZ, 0.0, 1.0);

  // 渋谷商業・道玄坂・センター街・公園通り・宮益坂・原宿商業帯
  float shibX = smoothstep(-1680.0, -1480.0, worldXZ.x) * (1.0 - smoothstep(-520.0, -390.0, worldXZ.x));
  float shibZ = smoothstep(-480.0, -280.0, worldXZ.y) * (1.0 - smoothstep(920.0, 1140.0, worldXZ.y));
  float shibuyaW = clamp(shibX * shibZ, 0.0, 1.0);

  return vec2(shibuyaW, marunouchiW);
}

/**
 * 渋谷谷地形の軽量標高近似（丸の内・東側平坦地は 0.0m、渋谷傾斜帯は DEM5A の概形に追従）。
 * 下層汚れグラデーションおよび 1F 帯（0..4.5m）が渋谷の坂道上で浮いたり沈んだりするのを防ぐ。
 */
float j3ApproxGroundElevation(vec2 worldXZ) {
  if (worldXZ.x >= -395.0 || worldXZ.x <= -1920.0 || worldXZ.y <= -660.0 || worldXZ.y >= 1340.0) {
    return 0.0;
  }
  float valleyDist = abs(worldXZ.x + 840.0);
  float slopeGain = max(0.0, valleyDist - 95.0) * 0.042;
  float northBias = max(0.0, 260.0 - worldXZ.y) * 0.008;
  float rawY = max(0.0, (0.2 + slopeGain + northBias) * 0.72);
  float taperX = smoothstep(-395.0, -500.0, worldXZ.x) * (1.0 - smoothstep(-1700.0, -1920.0, worldXZ.x));
  float taperZ = smoothstep(-660.0, -440.0, worldXZ.y) * (1.0 - smoothstep(1120.0, 1340.0, worldXZ.y));
  return rawY * clamp(taperX * taperZ, 0.0, 1.0);
}

/**
 * 建物セル ID（18m グリッド＋軸別ジッター抑制）から建物単位のシード vec4 を算出する。
 * 同一建物内で一定になりやすいよう、法線方向へ 2.5m 内側へ押し込んだ座標でセルを引く。
 */
vec4 j3ComputeBuildingSeeds(vec3 worldPos, vec3 worldNormal) {
  vec2 interiorXZ = worldPos.xz - worldNormal.xz * 2.5;
  vec2 cell = floor(interiorXZ / 18.0);
  float s0 = j3Hash21(cell + vec2(3.17, 11.41));
  float s1 = j3Hash21(cell * 1.37 + vec2(29.73, 5.19));
  float s2 = j3Hash21(cell * 0.83 + vec2(7.91, 41.23));
  float s3 = j3Hash21(cell * 1.91 + vec2(53.11, 17.63));
  return vec4(s0, s1, s2, s3);
}

/**
 * 建物単位の基調色差（色相・暖寒・明度バリエーション）を算出する。
 */
vec3 j3ComputeBuildingBaseTint(vec4 bSeeds, vec2 districtWeights) {
  float lumaShift = mix(0.89, 1.10, bSeeds.x);
  float warmShift = (bSeeds.y - 0.5) * 0.11;
  // 丸の内はやや格調ある御影石・暖灰寄り、渋谷は寒暖バリエーション広め
  float prestigeBias = districtWeights.y * 0.025;
  vec3 tint = vec3(
    lumaShift * (1.0 + warmShift + prestigeBias),
    lumaShift * (1.0 + warmShift * 0.25 + prestigeBias * 0.5),
    lumaShift * (1.0 - warmShift * 0.88 - prestigeBias * 0.4)
  );
  return clamp(tint, vec3(0.82), vec3(1.15));
}

/**
 * 建物単位のガラス色味ティント（Low-E 青緑 / ダークスモーク / ブロンズ / クールブルー / ウォームグリーン）。
 */
vec3 j3ComputeBuildingGlassTint(vec4 bSeeds, float floorSeed) {
  float idx = bSeeds.z * 5.0;
  vec3 tintA = vec3(0.86, 0.96, 1.02); // Low-E 青緑
  vec3 tintB = vec3(0.80, 0.83, 0.88); // ダークスモーク
  vec3 tintC = vec3(0.98, 0.90, 0.82); // ブロンズ反射
  vec3 tintD = vec3(0.82, 0.90, 1.06); // クールブルー
  vec3 tintE = vec3(0.86, 0.96, 0.90); // ウォームグリーン
  vec3 chosen = tintA;
  if (idx >= 4.0) {
    chosen = tintE;
  } else if (idx >= 3.0) {
    chosen = tintD;
  } else if (idx >= 2.0) {
    chosen = tintC;
  } else if (idx >= 1.0) {
    chosen = tintB;
  }
  // フロアごとの微細なカーテン・ガラス透過差
  float floorMod = mix(0.92, 1.06, floorSeed);
  return chosen * floorMod;
}

/**
 * ファサードの高さ方向汚れグラデーション（下層ほど暗く、上部は日射退色）＋縦雨だれ筋を適用する。
 */
vec3 j3ApplyFacadeWeatheringGradient(
  vec3 baseCol,
  float relHeightM,
  float wallU,
  vec4 bSeeds,
  vec2 districtWeights,
  float qualityLevel
) {
  float h = max(0.0, relHeightM);
  float weatherScale = mix(1.0, 1.15, districtWeights.x) * mix(1.0, 0.84, districtWeights.y);
  float lowerGrime = mix(0.14, 0.27, bSeeds.w) * weatherScale;
  float upperFade = mix(0.06, 0.15, fract(bSeeds.x * 5.37 + bSeeds.z)) * weatherScale;

  // 下層汚れ（0..7.5m: 歩道跳ね水・排気煤けで下層ほど暗い）
  float lowerMask = 1.0 - smoothstep(0.0, 7.5, h);
  float darkMul = 1.0 - lowerGrime * lowerMask;
  vec3 grimeColor = mix(baseCol * darkMul, baseCol * vec3(0.76, 0.75, 0.72), lowerMask * lowerGrime * 0.45);

  // 縦方向雨だれ・風化ストリーク（Medium 以上で有効）
  if (qualityLevel >= 0.5) {
    float streakNoise = j3ValueNoise2(vec2(wallU * 0.85 + bSeeds.x * 19.0, h * 0.085));
    float underSill = j3ValueNoise2(vec2(wallU * 2.1 + bSeeds.y * 13.0, h * 0.24));
    float streakDark = mix(0.91, 1.03, streakNoise * 0.65 + underSill * 0.35);
    float streakWeight = mix(0.45, 1.0, clamp(qualityLevel * 0.5, 0.0, 1.0));
    grimeColor *= mix(1.0, streakDark, streakWeight * (0.55 + 0.45 * lowerMask));
  }

  // 上層退色（16m〜高層: 紫外線による脱彩＋わずかなチョーキング明度上昇）
  float upperMask = smoothstep(16.0, 58.0, h);
  float luma = dot(grimeColor, vec3(0.299, 0.587, 0.114));
  vec3 faded = mix(grimeColor, vec3(luma * 1.05 + 0.015), upperFade * upperMask);
  faded *= (1.0 + upperFade * 0.32 * upperMask);

  return faded;
}

/**
 * 建物単位・フロア単位の窓グリッドパラメータを算出する。
 * 戻り値: vec4(floorH, bayW, spandrelH, mullionW)
 */
vec4 j3ComputeBuildingWindowGrid(
  int surfaceMode,
  vec4 bSeeds,
  vec2 districtWeights
) {
  float baseFloorH = 3.8;
  float baseBayW = 1.9;
  float baseSpandrelRatio = 0.28;
  float baseMullionRatio = 0.10;

  if (surfaceMode == 7) {
    // 石張りパンチング連窓
    baseFloorH = 3.9;
    baseBayW = 2.45;
    baseSpandrelRatio = 0.37;
    baseMullionRatio = 0.27;
  } else if (surfaceMode == 8) {
    // 水平リボン連窓
    baseFloorH = 3.6;
    baseBayW = 1.75;
    baseSpandrelRatio = 0.41;
    baseMullionRatio = 0.08;
  } else if (surfaceMode == 9) {
    // 1F〜2F 店舗・ロビー
    baseFloorH = 4.5;
    baseBayW = 3.5;
    baseSpandrelRatio = 0.14;
    baseMullionRatio = 0.12;
  }

  // 丸の内はややゆとりある階高・重厚な柱幅、渋谷は密な商業グリッド
  float floorScale = mix(0.88, 1.13, bSeeds.x) * mix(1.0, 1.04, districtWeights.y) * mix(1.0, 0.96, districtWeights.x);
  float bayScale = mix(0.80, 1.24, bSeeds.y) * mix(1.0, 1.06, districtWeights.y) * mix(1.0, 0.93, districtWeights.x);
  float floorH = clamp(baseFloorH * floorScale, 3.15, 4.85);
  float bayW = clamp(baseBayW * bayScale, 1.35, 4.25);

  // 窓サイズ（開口率）の建物個体差
  float spandrelRatio = clamp(baseSpandrelRatio + (bSeeds.z - 0.5) * 0.14, 0.12, 0.48);
  float mullionRatio = clamp(baseMullionRatio + (bSeeds.w - 0.5) * 0.10, 0.05, 0.36);

  return vec4(floorH, bayW, floorH * spandrelRatio, bayW * mullionRatio);
}

/**
 * 窓明かりの色温度（電球色 2700K〜3100K / 温白色 3800K / 昼白色 5500K〜6200K）を返す。
 */
vec3 j3EvaluateWindowLightColor(float tempUnit, float sunsetWarmShift) {
  float t = clamp(tempUnit - sunsetWarmShift, 0.0, 1.0);
  vec3 bulbWarm = vec3(1.0, 0.72, 0.38);
  vec3 neutralWarm = vec3(1.0, 0.90, 0.72);
  vec3 daylightCool = vec3(0.86, 0.94, 1.0);
  if (t < 0.5) {
    return mix(bulbWarm, neutralWarm, t * 2.0);
  }
  return mix(neutralWarm, daylightCool, (t - 0.5) * 2.0);
}

/**
 * 時間帯連動の窓明かり（ランダム点灯率・電球色/昼白色の色温度ばらつき・フロア単位の稼働差・ブラインド減衰）を算出する。
 * - windowLightFactor <= 0.02（朝・昼、雨天含む）では厳密に vec3(0.0) を返し、日中は点灯しない。
 * - sunset (~0.35) から段階的に点灯率が上昇し、night (1.0) で本格点灯する。
 */
vec3 j3ComputeWindowLightEmissive(
  vec4 bSeeds,
  float floorId,
  float bayId,
  float vInWindowNorm,
  float windowLightFactor,
  int surfaceMode,
  vec2 districtWeights
) {
  if (windowLightFactor <= 0.02) {
    return vec3(0.0);
  }

  float normRise = clamp((windowLightFactor - 0.02) / 0.98, 0.0, 1.0);
  float litRatioScale = 0.28 + 0.72 * pow(normRise, 0.72);
  float intensityScale = 0.25 + 0.75 * pow(normRise, 0.85);
  float sunsetWarmShift = exp(-pow((windowLightFactor - 0.36) / 0.24, 2.0)) * 0.24;

  // 設備階・機械室階（高層ビル 11〜14階付近）は消灯
  float mechFloor = floor(10.0 + bSeeds.w * 5.0);
  if (surfaceMode != 9 && abs(floorId - mechFloor) < 0.5 && bSeeds.z > 0.35) {
    return vec3(0.0);
  }

  // フロアごとの稼働率シード（丸の内オフィスはフロア単位の残業塊を強め、渋谷商業は部屋ごとのランダム性を強める）
  float floorHash = j3Hash21(vec2(floorId + bSeeds.x * 37.0, bSeeds.y * 53.0 + 1.3));
  float roomHash = j3Hash21(vec2(floorId * 1.13 + bSeeds.z * 29.0, bayId * 1.37 + bSeeds.w * 43.0));
  float floorClusterWeight = mix(0.38, 0.28, districtWeights.x);
  floorClusterWeight = mix(floorClusterWeight, 0.50, districtWeights.y);
  float combinedLitRoll = mix(roomHash, floorHash, floorClusterWeight);

  // 建物単位の基準点灯率（渋谷商業は高め、丸の内石造り・オフィスは落ち着いた点灯率、1F店舗は高め）
  float districtLitBias = districtWeights.x * 0.07 - districtWeights.y * 0.06;
  float baseNightLitRate = (surfaceMode == 9)
    ? mix(0.68, 0.92, bSeeds.x)
    : clamp(mix(0.45, 0.82, bSeeds.x) + districtLitBias, 0.36, 0.90);
  float activeLitRate = clamp(baseNightLitRate * litRatioScale, 0.0, 0.95);
  float litThreshold = 1.0 - activeLitRate;

  if (combinedLitRoll < litThreshold) {
    return vec3(0.0);
  }

  // 色温度の建物＋フロア＋部屋単位ランダム化（2500K アンバー電球色〜3800K 温白色〜6200K 昼白色）
  // 渋谷商業・1F店舗は電球色寄り、丸の内オフィス高層は昼白色寄り
  float warmBias = mix(0.50, 0.68, districtWeights.x) * mix(1.0, 0.70, districtWeights.y);
  if (surfaceMode == 9) {
    warmBias = clamp(warmBias + 0.20, 0.0, 0.92);
  }
  float bldgTempBias = mix(0.15, 0.85, bSeeds.y);
  float roomTempSeed = fract(roomHash * 7.31 + floorHash * 2.17);
  float roomAccentJitter = (fract(roomHash * 19.37 + bSeeds.w * 5.71) - 0.5) * 0.24;
  float tempUnit = clamp(
    mix(roomTempSeed, bldgTempBias, 0.34) + (0.5 - warmBias) * 0.58 + roomAccentJitter,
    0.0,
    1.0
  );
  vec3 lightColor = j3EvaluateWindowLightColor(tempUnit, sunsetWarmShift);

  // ブラインド降り幅による上部減光＆部屋ごとの輝度揺らぎ
  float blindFrac = fract(roomHash * 11.19 + bSeeds.z * 3.1);
  float blindCoverage = blindFrac * 0.58;
  float blindFactor = (vInWindowNorm > (1.0 - blindCoverage)) ? 0.22 : 1.0;
  float roomBrightness = mix(0.68, 1.18, fract(roomHash * 17.53));

  float modeGain = (surfaceMode == 9) ? 1.32 : 1.15;
  return lightColor * (modeGain * intensityScale * blindFactor * roomBrightness);
}

/**
 * 1階（地上 0..4.6m）の作り分け（庇影・巻き上げシャッター・ショーウィンドウガラス・看板スペース）を評価する。
 * 渋谷＝看板密度高め＆カラフル店舗オーニング、丸の内＝石調ピラスター＆縦長ブロンズ枠ロビーガラス。
 * 戻り値:
 * - outColor: 1階修正後のアルベド
 * - outRoughness: 1階修正後の粗さ (-1.0 なら変更なし)
 * - outGlassMask: 1階ガラス面マスク (0..1)
 * - outSignEmissive: 1階看板・ショーウィンドウの夜間発光色
 */
void j3EvaluateGroundFloorFacade(
  inout vec3 ioColor,
  inout float ioGlassMask,
  out vec3 outGroundEmissive,
  out float outShutterMask,
  float wallU,
  float relHeightM,
  float dWallU,
  float dWallV,
  vec4 bSeeds,
  vec2 districtWeights,
  float windowLightFactor
) {
  outGroundEmissive = vec3(0.0);
  outShutterMask = 0.0;

  if (relHeightM < -0.2 || relHeightM > 4.65) {
    return;
  }

  float shibuyaW = districtWeights.x;
  float marunouchiW = districtWeights.y;

  // 1F スパン幅（丸の内は重厚な 4.2m コロネード、渋谷は密な 3.2m 店舗間口）
  float bayW = mix(3.6, 3.15, shibuyaW);
  bayW = mix(bayW, 4.3, marunouchiW);
  bayW *= mix(0.90, 1.12, bSeeds.y);

  float bayIdx = floor(wallU / bayW);
  float uInBay = mod(wallU, bayW);
  float baySeed = j3Hash21(vec2(bayIdx + bSeeds.x * 41.0, bSeeds.z * 23.0 + 3.7));

  // 柱幅（丸の内は太い石調ピラスター、渋谷は細い商業フレーム）
  float pillarW = mix(0.46, 0.34, shibuyaW);
  pillarW = mix(pillarW, 0.88, marunouchiW);
  float isPillar = 1.0 - smoothstep(pillarW - dWallU, pillarW + dWallU, uInBay);
  float isRightPillar = smoothstep(bayW - pillarW * 0.45 - dWallU, bayW - pillarW * 0.45 + dWallU, uInBay);
  float pillarMask = clamp(max(isPillar, isRightPillar), 0.0, 1.0);

  // 1F 基壇腰壁・庇陰影帯・看板帯の高さ区分
  float plinthH = mix(0.32, 0.62, marunouchiW);
  float awningBandBot = 3.10;
  float awningBandTop = 3.55;
  float signBandBot = 3.55;
  float signBandTop = 4.45;

  float isPlinth = 1.0 - smoothstep(plinthH - dWallV, plinthH + dWallV, relHeightM);
  float isAwningBand = smoothstep(awningBandBot - dWallV, awningBandBot + dWallV, relHeightM) *
                       (1.0 - smoothstep(awningBandTop - dWallV, awningBandTop + dWallV, relHeightM));
  float isSignBand = smoothstep(signBandBot - dWallV, signBandBot + dWallV, relHeightM) *
                     (1.0 - smoothstep(signBandTop - dWallV, signBandTop + dWallV, relHeightM));
  float isOpeningY = smoothstep(plinthH - dWallV, plinthH + dWallV, relHeightM) *
                     (1.0 - smoothstep(awningBandBot - dWallV, awningBandBot + dWallV, relHeightM));
  float isOpening = isOpeningY * (1.0 - pillarMask);

  // 庇（オーニング）直下の落ち影 AO（2.45..3.10m）
  float awningShadow = smoothstep(2.35, 3.10, relHeightM) * (1.0 - smoothstep(3.10, 3.22, relHeightM));

  // 丸の内: 御影石・ライムストーン基壇色 / 渋谷: モルタル・ダークアルミ枠
  vec3 marunouchiStone = mix(vec3(0.56, 0.54, 0.50), vec3(0.42, 0.40, 0.37), bSeeds.w);
  vec3 shibuyaFrame = mix(vec3(0.18, 0.19, 0.21), vec3(0.28, 0.27, 0.26), bSeeds.w);
  vec3 baseStructCol = mix(ioColor * 0.85, shibuyaFrame, shibuyaW * 0.65);
  baseStructCol = mix(baseStructCol, marunouchiStone, marunouchiW * 0.82);

  // 石調目地（丸の内格式ピラスター＆腰壁）
  if (marunouchiW > 0.1) {
    float stoneCourse = 1.0 - smoothstep(0.015 - dWallV, 0.015 + dWallV, mod(relHeightM, 0.55));
    baseStructCol *= (1.0 - stoneCourse * 0.16 * marunouchiW);
  }

  // シャッター判定（渋谷: ~24%, 中間: ~18%, 丸の内: ~4%）
  float shutterProb = mix(0.18, 0.25, shibuyaW);
  shutterProb = mix(shutterProb, 0.04, marunouchiW);
  float isShutterBay = step(1.0 - shutterProb, baySeed);

  // ガラス面（ショーウィンドウ / ロビー） vs シャッター
  float slatWave = 0.5 + 0.5 * sin(relHeightM * 68.0);
  vec3 shutterCol = mix(vec3(0.32, 0.34, 0.36), vec3(0.46, 0.48, 0.50), slatWave) * mix(0.84, 1.04, fract(baySeed * 9.7));
  // シャッター下端接地汚れ
  shutterCol *= mix(0.76, 1.0, smoothstep(0.0, 1.2, relHeightM));

  // 1F ショーウィンドウガラス面（暗めガラス＋店内暖色ニュアンス）
  vec3 shopGlassCol = mix(vec3(0.07, 0.09, 0.12), vec3(0.16, 0.15, 0.13), marunouchiW * 0.4 + fract(baySeed * 5.1) * 0.35);

  vec3 openingCol = mix(shopGlassCol, shutterCol, isShutterBay);
  openingCol *= (1.0 - awningShadow * 0.32);

  // 庇（オーニング）バンド帯の彩色（渋谷＝店舗色オーニング、丸の内＝ダークブロンズ/石調水平庇）
  vec3 shibuyaAwningPal = (baySeed < 0.25)
    ? vec3(0.48, 0.14, 0.11)
    : (baySeed < 0.50)
      ? vec3(0.11, 0.22, 0.36)
      : (baySeed < 0.75)
        ? vec3(0.10, 0.30, 0.18)
        : vec3(0.24, 0.24, 0.26);
  vec3 marunouchiCanopy = vec3(0.26, 0.25, 0.23);
  vec3 awningBandCol = mix(vec3(0.26, 0.27, 0.29), shibuyaAwningPal, shibuyaW);
  awningBandCol = mix(awningBandCol, marunouchiCanopy, marunouchiW);

  // 看板スペース帯（渋谷＝高密度の店舗看板スペース、丸の内＝石調エンタブラチュア＋極控えめ銘板）
  float signProb = mix(0.55, 0.90, shibuyaW);
  signProb = mix(signProb, 0.16, marunouchiW);
  float hasSignBay = step(1.0 - signProb, fract(baySeed * 3.71 + 0.13));
  vec3 shibuyaSignCol = (fract(baySeed * 6.3) < 0.33)
    ? vec3(0.78, 0.20, 0.16)
    : (fract(baySeed * 6.3) < 0.66)
      ? vec3(0.14, 0.32, 0.64)
      : vec3(0.84, 0.64, 0.18);
  vec3 marunouchiPlaqueCol = vec3(0.14, 0.13, 0.12);
  vec3 signSpaceCol = mix(baseStructCol * 0.92, shibuyaSignCol, hasSignBay * (1.0 - marunouchiW));
  signSpaceCol = mix(signSpaceCol, marunouchiPlaqueCol, hasSignBay * marunouchiW);

  // 最終 1F 合成
  vec3 gfCol = baseStructCol;
  gfCol = mix(gfCol, openingCol, isOpening);
  gfCol = mix(gfCol, awningBandCol, isAwningBand * (1.0 - pillarMask * marunouchiW));
  gfCol = mix(gfCol, signSpaceCol, isSignBand);
  gfCol = mix(gfCol, baseStructCol * 0.84, isPlinth);

  // 上端 4.35..4.65m を滑らかに 2F 以上とブレンド
  float gfBlend = 1.0 - smoothstep(4.30, 4.65, relHeightM);
  ioColor = mix(ioColor, gfCol, gfBlend);
  ioGlassMask = mix(ioGlassMask, isOpening * (1.0 - isShutterBay), gfBlend);
  outShutterMask = isOpening * isShutterBay * gfBlend;

  // 1F の夕景・夜間発光（ショーウィンドウ暖光＆渋谷看板内照。シャッター閉鎖面は非発光）
  if (windowLightFactor > 0.02) {
    float normRise = clamp((windowLightFactor - 0.02) / 0.98, 0.0, 1.0);
    float gfIntensity = 0.32 + 0.68 * pow(normRise, 0.8);
    float glassOpenLit = isOpening * (1.0 - isShutterBay) * step(0.14, baySeed);
    vec3 shopGlow = mix(vec3(1.0, 0.80, 0.50), vec3(1.0, 0.92, 0.78), marunouchiW * 0.55 + fract(baySeed * 4.3) * 0.45);
    vec3 signGlow = signSpaceCol * isSignBand * hasSignBay * mix(0.75, 1.15, shibuyaW) * (1.0 - marunouchiW * 0.82);
    outGroundEmissive = (shopGlow * glassOpenLit * 0.82 + signGlow * 0.68) * gfIntensity * gfBlend;
  }
}
`;

export const LOD_WINDOW_EMISSIVE_PROGRAM_CACHE_KEY = "plateau-lod-window-emissive-v1";

/**
 * PLATEAU GLB 中距離 LOD1 (`PlateauMidGlass` / `PlateauMidCommercial` / `PlateauMidAlley`) および
 * 遠景 LOD2 (`PlateauLod2Proxy`) 向けの超軽量な夜間窓 emissive 色温度ばらつき・点灯率変調フック。
 *
 * Why 3D ボリュームテクスチャ無しの軽量フックを別途用意するか:
 * LOD1/LOD2 は中・遠景負荷を抑えるため `applyArchitecture3DTexture`（3D テクスチャフェッチ）を外しているが、
 * そのままだと LOD0 → LOD1 遷移時に夜間窓が単色均一ベイクへ切り替わり、日中も微小発光が残る不整合が起きる。
 * 純 ALU の色温度・点灯率変調だけを注入することで、ドローコール・テクスチャフェッチ 0 増のまま
 * 丸の内（オフィス昼白色寄り）と渋谷（商業電球色寄り）の一貫した夜景を遠景まで保つ。
 */
export function attachLodWindowEmissiveVariation(
  material: THREE.MeshStandardMaterial,
  sharedWindowLightUniform: { value: number },
  surfaceMode: 4 | 7 | 9 = 4,
): void {
  const isAlreadyAttached = material.userData?.hasLodWindowEmissiveVariation === true;
  if (isAlreadyAttached) {
    return;
  }

  const prevOnBeforeCompile = material.onBeforeCompile;
  const prevCacheKey = material.customProgramCacheKey;

  material.userData = {
    ...material.userData,
    hasLodWindowEmissiveVariation: true,
    lodWindowEmissiveSurfaceMode: surfaceMode,
  };
  material.customProgramCacheKey = () => {
    const baseKey = prevCacheKey ? prevCacheKey.call(material) : "";
    return baseKey
      ? `${baseKey}|${LOD_WINDOW_EMISSIVE_PROGRAM_CACHE_KEY}`
      : LOD_WINDOW_EMISSIVE_PROGRAM_CACHE_KEY;
  };

  material.onBeforeCompile = (shader, renderer) => {
    if (typeof prevOnBeforeCompile === "function") {
      prevOnBeforeCompile.call(material, shader, renderer);
    }

    shader.uniforms.uLodWindowLightFactor = sharedWindowLightUniform;
    shader.uniforms.uLodWindowSurfaceMode = { value: surfaceMode };

    shader.vertexShader = shader.vertexShader
      .replace(
        "#include <common>",
        /* glsl */ `
        #include <common>
        varying vec3 vLodWinWorldPos;
        varying vec3 vLodWinNormal;
        `,
      )
      .replace(
        "#include <beginnormal_vertex>",
        /* glsl */ `
        #include <beginnormal_vertex>
        #ifdef USE_INSTANCING
          vLodWinNormal = normalize(mat3(modelMatrix) * (mat3(instanceMatrix) * objectNormal));
        #else
          vLodWinNormal = normalize(mat3(modelMatrix) * objectNormal);
        #endif
        `,
      )
      .replace(
        "#include <worldpos_vertex>",
        /* glsl */ `
        #include <worldpos_vertex>
        #ifdef USE_INSTANCING
          vLodWinWorldPos = (modelMatrix * instanceMatrix * vec4(transformed, 1.0)).xyz;
        #else
          vLodWinWorldPos = (modelMatrix * vec4(transformed, 1.0)).xyz;
        #endif
        `,
      );

    shader.fragmentShader = shader.fragmentShader
      .replace(
        "#include <common>",
        /* glsl */ `
        #include <common>
        uniform float uLodWindowLightFactor;
        uniform int uLodWindowSurfaceMode;
        varying vec3 vLodWinWorldPos;
        varying vec3 vLodWinNormal;
        ${JAPANESE_FACADE_GLSL_HELPERS}
        `,
      )
      .replace(
        "#include <emissivemap_fragment>",
        /* glsl */ `
        #include <emissivemap_fragment>
        if (abs(vLodWinNormal.y) < 0.72) {
          if (uLodWindowLightFactor <= 0.02) {
            totalEmissiveRadiance = vec3(0.0);
          } else {
            float lodEmissiveLuma = dot(totalEmissiveRadiance, vec3(0.299, 0.587, 0.114));
            if (lodEmissiveLuma > 0.01) {
              vec4 lodSeeds = j3ComputeBuildingSeeds(vLodWinWorldPos, vLodWinNormal);
              vec2 lodDistrict = j3ResolveDistrictWeights(vLodWinWorldPos.xz);
              float lodGroundY = j3ApproxGroundElevation(vLodWinWorldPos.xz);
              float lodRelHeight = max(0.0, vLodWinWorldPos.y - lodGroundY);
              vec4 lodGrid = j3ComputeBuildingWindowGrid(uLodWindowSurfaceMode, lodSeeds, lodDistrict);
              float lodWallU = (abs(vLodWinNormal.x) > abs(vLodWinNormal.z)) ? vLodWinWorldPos.z : vLodWinWorldPos.x;
              float lodFloorId = floor(lodRelHeight / lodGrid.x);
              float lodBayId = floor(lodWallU / lodGrid.y);
              float lodWinV = fract(lodRelHeight / lodGrid.x);
              vec3 lodRoomGlow = j3ComputeWindowLightEmissive(
                lodSeeds,
                lodFloorId,
                lodBayId,
                lodWinV,
                uLodWindowLightFactor,
                uLodWindowSurfaceMode,
                lodDistrict
              );
              totalEmissiveRadiance = lodRoomGlow * clamp(lodEmissiveLuma * 1.25, 0.0, 1.35);
            }
          }
        }
        `,
      );
  };
  material.needsUpdate = true;
}
