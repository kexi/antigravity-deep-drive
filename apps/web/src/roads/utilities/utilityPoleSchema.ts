import { z } from "zod";
import { resolveChunkIdAtPosition, type WorldChunkId } from "../../city/openWorldStreaming";
import { detectDriveArea, type DriveAreaId } from "../../openData/geoCoords";
import { getAreaZoningInfo } from "../../openData/urbanOpenData";
import type { SidewalkDistrictPresetId } from "../sidewalks/sidewalkSchema";

/**
 * 日本の街並み J1「電柱＋電線」エリアポリシー・配置・カテナリー配線 Zod スキーマ定義。
 *
 * 既存のエリア判定（`detectDriveArea` / `resolveChunkIdAtPosition` / `SidewalkDistrictPresetId` /
 * `getAreaZoningInfo`）へ乗せて、渋谷側の高密度配置・青山コリドーの中間密度・
 * 丸の内/大手町/皇居/銀座の無電柱化（地中化区間: 既定で電柱なし、上書きで切替可能）を一元管理する。
 */

export const UtilityPoleAreaIdSchema = z.enum([
  "shibuya_commercial",
  "shibuya_arterial",
  "aoyama_corridor",
  "marunouchi_underground",
  "tokyo_mixed",
  "shitamachi_dense",
  "waterfront_underground",
  "enoshima_excluded",
]);
export type UtilityPoleAreaId = z.infer<typeof UtilityPoleAreaIdSchema>;

export const UtilityPoleDensityTierSchema = z.enum(["none", "sparse", "standard", "dense"]);
export type UtilityPoleDensityTier = z.infer<typeof UtilityPoleDensityTierSchema>;

export const UtilityPoleWireTierSchema = z.enum(["primary", "secondary", "detail"]);
export type UtilityPoleWireTier = z.infer<typeof UtilityPoleWireTierSchema>;

export const UtilityPoleAreaPolicySchema = z.object({
  areaId: UtilityPoleAreaIdSchema,
  labelJa: z.string().min(1),
  /** true なら架空電柱・電線を配置、false なら無電柱化（地中化）区間としてスキップ */
  enabled: z.boolean(),
  densityTier: UtilityPoleDensityTierSchema,
  /** 基準電柱間隔 (m) */
  baseSpacingMeters: z.number().min(12).max(80),
  /** 間隔の揺らぎ比率（±ratio, 例: 0.16 = ±16%） */
  spacingJitterRatio: z.number().min(0).max(0.4),
  /** 地上露出の基準柱高 (m) */
  baseHeightMeters: z.number().min(7.5).max(15.0),
  /** 柱高の揺らぎ幅 (±m) */
  heightJitterMeters: z.number().min(0).max(2.0),
  /** 柱上変圧器（バケツ）搭載確率 (0..1) */
  transformerProbability: z.number().min(0).max(1),
  /** 柱上変圧器を2基（ツイン）搭載する確率 (0..1, 変圧器ありのうち) */
  dualTransformerProbability: z.number().min(0).max(1),
  /** 光ケーブルクロージャ等の通信分岐箱搭載確率 (0..1) */
  telecomBoxProbability: z.number().min(0).max(1),
  /** 高圧 6.6kV 配電線の条数 (0..3) */
  hvWireCount: z.number().int().min(0).max(3),
  /** 低圧 100/200V 配電線の条数 (0..2) */
  lvWireCount: z.number().int().min(0).max(2),
  /** 通信線・光ケーブル束の条数 (0..3) */
  telecomWireCount: z.number().int().min(0).max(3),
  /** 歩道の両側へ配置するか（false なら片側優先で密度を抑制） */
  bothSides: z.boolean(),
});
export type UtilityPoleAreaPolicy = z.infer<typeof UtilityPoleAreaPolicySchema>;

export type UtilityPoleAreaPolicyOverride = Partial<Omit<UtilityPoleAreaPolicy, "areaId">>;
export type UtilityPoleAreaPolicyOverrides = Partial<
  Record<UtilityPoleAreaId, UtilityPoleAreaPolicyOverride>
>;

export const UtilityPolePlacementSchema = z.object({
  id: z.string().min(1),
  roadId: z.string().min(1),
  roadName: z.string().min(1),
  segmentId: z.string().min(1),
  side: z.enum(["left", "right"]),
  areaId: UtilityPoleAreaIdSchema,
  driveArea: z.string().min(1),
  chunkId: z.string().min(1),
  x: z.number().finite(),
  y: z.number().finite(),
  z: z.number().finite(),
  yaw: z.number().finite(),
  heightMeters: z.number().positive(),
  radiusScale: z.number().positive(),
  transformerCount: z.number().int().min(0).max(2),
  transformerOffsetY: z.number().finite(),
  hasTelecomBox: z.boolean(),
  shadeFactor: z.number().min(0.75).max(1.15),
});
export type UtilityPolePlacement = z.infer<typeof UtilityPolePlacementSchema>;

export const UtilityPoleWireSpanSchema = z.object({
  id: z.string().min(1),
  fromPoleId: z.string().min(1),
  toPoleId: z.string().min(1),
  chunkId: z.string().min(1),
  areaId: UtilityPoleAreaIdSchema,
  spanLengthMeters: z.number().positive(),
  hvWireCount: z.number().int().min(0).max(3),
  lvWireCount: z.number().int().min(0).max(2),
  telecomWireCount: z.number().int().min(0).max(3),
  totalWireCount: z.number().int().min(0),
  minGroundClearanceMeters: z.number().finite(),
});
export type UtilityPoleWireSpan = z.infer<typeof UtilityPoleWireSpanSchema>;

export const UtilityPoleNetworkSummarySchema = z.object({
  version: z.literal("1.0.0"),
  seed: z.number().int(),
  totalPoles: z.number().int().min(0),
  totalTransformers: z.number().int().min(0),
  totalTelecomBoxes: z.number().int().min(0),
  totalWireSpans: z.number().int().min(0),
  totalWireStrands: z.number().int().min(0),
  activeChunkCount: z.number().int().min(0),
  totalDrawCalls: z.number().int().min(0),
  visibleDrawCalls: z.number().int().min(0),
  areaPoleBreakdown: z.record(z.string(), z.number().int().min(0)),
  chunkPoleBreakdown: z.record(z.string(), z.number().int().min(0)),
  undergroundAreas: z.array(UtilityPoleAreaIdSchema),
  quality: z.enum(["high", "medium", "low"]),
});
export type UtilityPoleNetworkSummary = z.infer<typeof UtilityPoleNetworkSummarySchema>;

const RAW_DEFAULT_AREA_POLICIES: Record<UtilityPoleAreaId, UtilityPoleAreaPolicy> = {
  shibuya_commercial: {
    areaId: "shibuya_commercial",
    labelJa: "渋谷商業・坂道街路（高密度）",
    enabled: true,
    densityTier: "dense",
    baseSpacingMeters: 23.0,
    spacingJitterRatio: 0.16,
    baseHeightMeters: 10.5,
    heightJitterMeters: 0.85,
    transformerProbability: 0.45,
    dualTransformerProbability: 0.22,
    telecomBoxProbability: 0.36,
    hvWireCount: 3,
    lvWireCount: 2,
    telecomWireCount: 3,
    bothSides: true,
  },
  shibuya_arterial: {
    areaId: "shibuya_arterial",
    labelJa: "渋谷幹線沿道（密度高め）",
    enabled: true,
    densityTier: "dense",
    baseSpacingMeters: 27.0,
    spacingJitterRatio: 0.15,
    baseHeightMeters: 11.1,
    heightJitterMeters: 0.8,
    transformerProbability: 0.38,
    dualTransformerProbability: 0.15,
    telecomBoxProbability: 0.28,
    hvWireCount: 3,
    lvWireCount: 2,
    telecomWireCount: 2,
    bothSides: true,
  },
  aoyama_corridor: {
    areaId: "aoyama_corridor",
    labelJa: "青山・六本木コリドー（中密度遷移帯）",
    enabled: true,
    densityTier: "standard",
    baseSpacingMeters: 34.0,
    spacingJitterRatio: 0.14,
    baseHeightMeters: 11.0,
    heightJitterMeters: 0.7,
    transformerProbability: 0.28,
    dualTransformerProbability: 0.08,
    telecomBoxProbability: 0.2,
    hvWireCount: 3,
    lvWireCount: 1,
    telecomWireCount: 2,
    bothSides: false,
  },
  marunouchi_underground: {
    areaId: "marunouchi_underground",
    labelJa: "丸の内・東京駅・皇居・銀座（無電柱化・地中化区間）",
    enabled: false,
    densityTier: "none",
    baseSpacingMeters: 38.0,
    spacingJitterRatio: 0.12,
    baseHeightMeters: 10.8,
    heightJitterMeters: 0.6,
    transformerProbability: 0.22,
    dualTransformerProbability: 0.05,
    telecomBoxProbability: 0.15,
    hvWireCount: 3,
    lvWireCount: 1,
    telecomWireCount: 2,
    bothSides: false,
  },
  tokyo_mixed: {
    areaId: "tokyo_mixed",
    labelJa: "都心周縁・住宅商業混在（標準密度）",
    enabled: true,
    densityTier: "standard",
    baseSpacingMeters: 30.0,
    spacingJitterRatio: 0.16,
    baseHeightMeters: 10.6,
    heightJitterMeters: 0.8,
    transformerProbability: 0.36,
    dualTransformerProbability: 0.12,
    telecomBoxProbability: 0.25,
    hvWireCount: 3,
    lvWireCount: 2,
    telecomWireCount: 2,
    bothSides: false,
  },
  shitamachi_dense: {
    areaId: "shitamachi_dense",
    labelJa: "押上・墨田・浅草 下町市街地（高密度）",
    enabled: true,
    densityTier: "dense",
    baseSpacingMeters: 25.0,
    spacingJitterRatio: 0.17,
    baseHeightMeters: 10.3,
    heightJitterMeters: 0.85,
    transformerProbability: 0.44,
    dualTransformerProbability: 0.18,
    telecomBoxProbability: 0.34,
    hvWireCount: 3,
    lvWireCount: 2,
    telecomWireCount: 3,
    bothSides: true,
  },
  waterfront_underground: {
    areaId: "waterfront_underground",
    labelJa: "臨海副都心・西新宿高層街区（無電柱化・地中化区間）",
    enabled: false,
    densityTier: "none",
    baseSpacingMeters: 40.0,
    spacingJitterRatio: 0.1,
    baseHeightMeters: 11.0,
    heightJitterMeters: 0.5,
    transformerProbability: 0.2,
    dualTransformerProbability: 0.0,
    telecomBoxProbability: 0.1,
    hvWireCount: 3,
    lvWireCount: 1,
    telecomWireCount: 1,
    bothSides: false,
  },
  enoshima_excluded: {
    areaId: "enoshima_excluded",
    labelJa: "江ノ島・鎌倉エリア（専用ビルダー管轄）",
    enabled: false,
    densityTier: "none",
    baseSpacingMeters: 35.0,
    spacingJitterRatio: 0.1,
    baseHeightMeters: 10.0,
    heightJitterMeters: 0.5,
    transformerProbability: 0.25,
    dualTransformerProbability: 0.0,
    telecomBoxProbability: 0.15,
    hvWireCount: 3,
    lvWireCount: 1,
    telecomWireCount: 2,
    bothSides: false,
  },
};

export const DEFAULT_UTILITY_POLE_AREA_POLICIES: Readonly<
  Record<UtilityPoleAreaId, UtilityPoleAreaPolicy>
> = Object.fromEntries(
  Object.entries(RAW_DEFAULT_AREA_POLICIES).map(([k, v]) => [
    k,
    UtilityPoleAreaPolicySchema.parse(v),
  ]),
) as Record<UtilityPoleAreaId, UtilityPoleAreaPolicy>;

const MARUNOUCHI_UNDERGROUND_CHUNKS: ReadonlySet<WorldChunkId> = new Set([
  "marunouchi-core",
  "otemachi-west",
  "kokyo-north",
  "kokyo-west-hanzomon",
  "kokyo-north-takebashi",
  "yurakucho-east",
  "ginza-sukiyabashi",
  "shimbashi-shiodome",
  "yaesu-showadori-east",
]);

const WATERFRONT_UNDERGROUND_CHUNKS: ReadonlySet<WorldChunkId> = new Set([
  "odaiba-rainbow-bridge",
  "ariake-tokyo-bigsight",
  "toyosu-harumi",
  "shinjuku-west-tocho",
]);

const SHIBUYA_CHUNKS: ReadonlySet<WorldChunkId> = new Set([
  "shibuya-core",
  "shibuya-north",
  "shibuya-south",
  "shibuya-west",
  "harajuku-yoyogi",
  "ebisu-daikanyama",
]);

const AOYAMA_CORRIDOR_CHUNKS: ReadonlySet<WorldChunkId> = new Set([
  "aoyama-west",
  "aoyama-east",
  "roppongi-nishiazabu",
  "omotesando-aoyama-north",
]);

const SHITAMACHI_DENSE_CHUNKS: ReadonlySet<WorldChunkId> = new Set([
  "kinshicho-skytree",
  "asakusa-kuramae",
  "ryogoku-sumida",
  "monzennakacho-kiyosumi",
  "ueno-okachimachi",
]);

export interface UtilityPoleAreaContext {
  readonly roadId?: string;
  readonly roadName?: string;
  readonly sidewalkPresetId?: SidewalkDistrictPresetId;
}

export interface ResolvedUtilityPoleArea {
  readonly areaId: UtilityPoleAreaId;
  readonly driveArea: DriveAreaId;
  readonly chunkId: WorldChunkId;
  readonly policy: UtilityPoleAreaPolicy;
}

/**
 * 既存のエリア判定（`detectDriveArea`・`resolveChunkIdAtPosition`・`SidewalkDistrictPresetId`・
 * `getAreaZoningInfo`）から座標 `(x, z)` の電柱エリア種別を解決する。
 */
export function resolveUtilityPoleAreaId(
  x: number,
  z: number,
  context: UtilityPoleAreaContext = {},
): {
  areaId: UtilityPoleAreaId;
  driveArea: DriveAreaId;
  chunkId: WorldChunkId;
} {
  const driveArea = detectDriveArea(x, z);
  const chunkId = resolveChunkIdAtPosition(x, z);

  const isEnoshima = driveArea === "enoshima" || chunkId.startsWith("enoshima-");
  if (isEnoshima) {
    return { areaId: "enoshima_excluded", driveArea, chunkId };
  }

  const isWaterfrontOrTocho = driveArea === "odaiba" || WATERFRONT_UNDERGROUND_CHUNKS.has(chunkId);
  if (isWaterfrontOrTocho) {
    return { areaId: "waterfront_underground", driveArea, chunkId };
  }

  const roadKey = `${context.roadId ?? ""} ${context.roadName ?? ""}`.toLowerCase();
  const isExplicitUndergroundRoad =
    roadKey.includes("marunouchi") ||
    roadKey.includes("gyoko") ||
    roadKey.includes("hibiya") ||
    roadKey.includes("uchibori") ||
    roadKey.includes("kokyo") ||
    roadKey.includes("ginza") ||
    roadKey.includes("eitai") ||
    roadKey.includes("babasakimon") ||
    roadKey.includes("kajibashi") ||
    roadKey.includes("shimbashi") ||
    roadKey.includes("shiodome") ||
    roadKey.includes("丸の内") ||
    roadKey.includes("行幸") ||
    roadKey.includes("日比谷") ||
    roadKey.includes("内堀") ||
    roadKey.includes("皇居") ||
    roadKey.includes("銀座");
  const isMarunouchiByChunk = MARUNOUCHI_UNDERGROUND_CHUNKS.has(chunkId);
  if (isExplicitUndergroundRoad || isMarunouchiByChunk) {
    return { areaId: "marunouchi_underground", driveArea, chunkId };
  }

  const isShibuya = SHIBUYA_CHUNKS.has(chunkId);
  if (isShibuya) {
    const isMajorShibuyaArterial =
      roadKey.includes("meiji") ||
      roadKey.includes("明治") ||
      roadKey.includes("route246") ||
      roadKey.includes("246") ||
      roadKey.includes("tamagawa") ||
      roadKey.includes("玉川") ||
      roadKey.includes("roppongi") ||
      roadKey.includes("六本木") ||
      roadKey.includes("yamate") ||
      roadKey.includes("山手");
    return {
      areaId: isMajorShibuyaArterial ? "shibuya_arterial" : "shibuya_commercial",
      driveArea,
      chunkId,
    };
  }

  const isAoyamaCorridor = AOYAMA_CORRIDOR_CHUNKS.has(chunkId);
  if (isAoyamaCorridor) {
    return { areaId: "aoyama_corridor", driveArea, chunkId };
  }

  const isShitamachi = driveArea === "skytree" || SHITAMACHI_DENSE_CHUNKS.has(chunkId);
  if (isShitamachi) {
    return { areaId: "shitamachi_dense", driveArea, chunkId };
  }

  const zoning = getAreaZoningInfo(driveArea);
  const isMixedShitamachi = zoning.zoning === "mixed_shitamachi";
  if (isMixedShitamachi) {
    return { areaId: "shitamachi_dense", driveArea, chunkId };
  }

  return { areaId: "tokyo_mixed", driveArea, chunkId };
}

/**
 * 座標・道路コンテキスト・ユーザー/テスト上書き設定から最終的な電柱配置ポリシーを解決する。
 */
export function resolveUtilityPoleAreaPolicy(
  x: number,
  z: number,
  context: UtilityPoleAreaContext = {},
  overrides: UtilityPoleAreaPolicyOverrides = {},
): ResolvedUtilityPoleArea {
  const { areaId, driveArea, chunkId } = resolveUtilityPoleAreaId(x, z, context);
  const basePolicy = DEFAULT_UTILITY_POLE_AREA_POLICIES[areaId];
  const override = overrides[areaId];

  if (!override) {
    return { areaId, driveArea, chunkId, policy: basePolicy };
  }

  const merged = UtilityPoleAreaPolicySchema.parse({
    ...basePolicy,
    ...override,
    areaId,
    densityTier:
      override.densityTier ??
      (override.enabled === false
        ? "none"
        : override.enabled === true && basePolicy.densityTier === "none"
          ? "sparse"
          : basePolicy.densityTier),
  });

  return { areaId, driveArea, chunkId, policy: merged };
}

/**
 * 文字列を FNV-1a 32-bit 決定論的シードへ変換する。
 */
export function hashStringToSeed(input: string, baseSeed = 20261226): number {
  let hash = (2166136261 ^ baseSeed) >>> 0;
  for (let i = 0; i < input.length; i += 1) {
    hash ^= input.charCodeAt(i);
    hash = Math.imul(hash, 16777619) >>> 0;
  }
  return hash >>> 0;
}

/**
 * Mulberry32 決定論的シード付き乱数生成器（[0, 1) を返す）。
 */
export function createSeededRandom(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = Math.imul(state ^ (state >>> 15), 1 | state);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/**
 * 2 点 `p0 -> p1` 間の懸垂線（カテナリー曲線）上の正規化パラメータ `t ∈ [0, 1]` の 3D 座標を算出する。
 *
 * Why hyperbolic cosine を使うか:
 * 単純な放物線 `4*t*(1-t)` でも近似できるが、双曲線余弦 `cosh(a*(2t-1))` を用いることで
 * 碍子付近の立ち上がりと中央のたるみ形状が物理懸垂線に一致し、坂道（`p0.y !== p1.y`）でも
 * 端点 `t=0, 1` で誤差ゼロの厳密接合を保証できる。
 */
export function evaluateCatenaryPoint(
  p0: { readonly x: number; readonly y: number; readonly z: number },
  p1: { readonly x: number; readonly y: number; readonly z: number },
  t: number,
  sagMeters: number,
  catenaryShape = 1.05,
): { x: number; y: number; z: number } {
  const clampedT = Math.max(0, Math.min(1, t));
  const a = Math.max(0.2, catenaryShape);
  const u = 2.0 * clampedT - 1.0;
  const coshA = Math.cosh(a);
  const denom = Math.max(1e-6, coshA - 1.0);
  const dropFactor = (coshA - Math.cosh(a * u)) / denom;

  return {
    x: p0.x + (p1.x - p0.x) * clampedT,
    y: p0.y + (p1.y - p0.y) * clampedT - sagMeters * dropFactor,
    z: p0.z + (p1.z - p0.z) * clampedT,
  };
}
