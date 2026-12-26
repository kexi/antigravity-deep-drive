import * as THREE from "three";
import { mergeGeometries } from "three/examples/jsm/utils/BufferGeometryUtils.js";
import { z } from "zod";
import { resolveChunkIdAtPosition } from "../city/openWorldStreaming";
import { detectDriveArea } from "../openData/geoCoords";
import {
  BUS_STOP_PANEL_DEFS,
  getSharedJapaneseStreetPropTextures,
  ROAD_SIGN_ATLAS_DEFS,
  VENDING_MACHINE_VARIANT_DEFS,
} from "../textures/japaneseStreetPropTextures";
import type { GraphicsQuality } from "../types";
import { isPointInPolygon2D } from "./lanes/junctionTopology";
import type { LaneGraph } from "./lanes/laneSchema";
import type { SidewalkSegmentRecord } from "./sidewalks/sidewalkSchema";

/**
 * 日本の街並み J4「街路プロップ密度と屋上」— 沿道プロップ統合 InstancedMesh システム (`JapaneseStreetPropsSystem`)。
 *
 * 【配置する日本固有ストリートプロップ（表示専用・物理非変更・最大 10 ドローコール）】
 * 1. 自動販売機（4バリエーション: 赤・青・白緑お茶・濃紺珈琲）＋発光ディスプレイ前面（時間帯連動）＋空き缶リサイクルボックス
 * 2. 日本の歩行者用ガードパイプ／ガードレール（3エリア様式: 東京都標準白・丸の内ダークブロンズ・渋谷シルバー）
 * 3. 日本の道路標識（8種 JIS 透過切り抜きアトラス: 最高速度40/50・駐車禁止・駐停車禁止・横断歩道・止まれ・一方通行・転回禁止）
 * 4. 日本のバス停（上屋シェルター型＋狭幅歩道向けコンパクトポール型、4種ブランド: 都営・東急・ハチ公・丸の内シャトル＋電照時刻表）
 *
 * Why not 個別 THREE.Group として大量生成しないか:
 * 数百〜千点超のプロップを個別メッシュで置くとドローコールが激増するため、
 * `InstancedMesh` + `aAtlasRect` 頂点属性 + パーツ結合済み共有ジオメトリにより全都市最大 10 ドローコールへ圧縮する。
 */

export const DEFAULT_JAPANESE_STREET_PROPS_SEED = 20261227;

export const StreetPropDistrictStyleSchema = z.enum([
  "shibuya_commercial",
  "marunouchi_prestige",
  "imperial_moat",
  "urban_mixed",
  "enoshima_excluded",
]);
export type StreetPropDistrictStyle = z.infer<typeof StreetPropDistrictStyleSchema>;

export const StreetPropAreaPolicySchema = z.object({
  style: StreetPropDistrictStyleSchema,
  vendingSpacingMeters: z.number().positive(),
  vendingTwinProbability: z.number().min(0).max(1),
  allowVending: z.boolean(),
  guardrailFillRatio: z.number().min(0).max(1),
  guardrailColorHex: z.number().int(),
  guardrailVariant: z.enum(["tokyo_white_pipe", "marunouchi_bronze_pipe", "shibuya_silver_guard"]),
  roadSignSpacingMeters: z.number().positive(),
  busStopSpacingMeters: z.number().positive(),
});
export type StreetPropAreaPolicy = z.infer<typeof StreetPropAreaPolicySchema>;

export const STREET_PROP_AREA_POLICIES: Readonly<
  Record<StreetPropDistrictStyle, StreetPropAreaPolicy>
> = {
  shibuya_commercial: StreetPropAreaPolicySchema.parse({
    style: "shibuya_commercial",
    vendingSpacingMeters: 38,
    vendingTwinProbability: 0.34,
    allowVending: true,
    guardrailFillRatio: 0.78,
    guardrailColorHex: 0xdbe3ec,
    guardrailVariant: "shibuya_silver_guard",
    roadSignSpacingMeters: 42,
    busStopSpacingMeters: 118,
  }),
  marunouchi_prestige: StreetPropAreaPolicySchema.parse({
    style: "marunouchi_prestige",
    vendingSpacingMeters: 92,
    vendingTwinProbability: 0.08,
    allowVending: true,
    guardrailFillRatio: 0.62,
    guardrailColorHex: 0x3b3733,
    guardrailVariant: "marunouchi_bronze_pipe",
    roadSignSpacingMeters: 48,
    busStopSpacingMeters: 125,
  }),
  imperial_moat: StreetPropAreaPolicySchema.parse({
    style: "imperial_moat",
    vendingSpacingMeters: 200,
    vendingTwinProbability: 0.0,
    allowVending: false,
    guardrailFillRatio: 0.45,
    guardrailColorHex: 0x35322e,
    guardrailVariant: "marunouchi_bronze_pipe",
    roadSignSpacingMeters: 62,
    busStopSpacingMeters: 170,
  }),
  urban_mixed: StreetPropAreaPolicySchema.parse({
    style: "urban_mixed",
    vendingSpacingMeters: 46,
    vendingTwinProbability: 0.24,
    allowVending: true,
    guardrailFillRatio: 0.74,
    guardrailColorHex: 0xf1f5f9,
    guardrailVariant: "tokyo_white_pipe",
    roadSignSpacingMeters: 46,
    busStopSpacingMeters: 132,
  }),
  enoshima_excluded: StreetPropAreaPolicySchema.parse({
    style: "enoshima_excluded",
    vendingSpacingMeters: 999,
    vendingTwinProbability: 0,
    allowVending: false,
    guardrailFillRatio: 0,
    guardrailColorHex: 0xf1f5f9,
    guardrailVariant: "tokyo_white_pipe",
    roadSignSpacingMeters: 999,
    busStopSpacingMeters: 999,
  }),
};

export const JapaneseStreetPropsSummarySchema = z.object({
  version: z.literal("1.0.0"),
  seed: z.number().int(),
  quality: z.enum(["high", "medium", "low"]),
  vendingMachineCount: z.number().int().min(0),
  vendingRecycleBinCount: z.number().int().min(0),
  guardrailModuleCount: z.number().int().min(0),
  roadSignCount: z.number().int().min(0),
  busShelterCount: z.number().int().min(0),
  busStopPoleCount: z.number().int().min(0),
  totalProps: z.number().int().min(0),
  vendingVariantBreakdown: z.record(z.string(), z.number().int().min(0)),
  guardrailVariantBreakdown: z.record(z.string(), z.number().int().min(0)),
  roadSignVariantBreakdown: z.record(z.string(), z.number().int().min(0)),
  busStopBrandBreakdown: z.record(z.string(), z.number().int().min(0)),
  districtBreakdown: z.record(z.string(), z.number().int().min(0)),
  totalDrawCalls: z.number().int().min(0),
  visibleDrawCalls: z.number().int().min(0),
});
export type JapaneseStreetPropsSummary = z.infer<typeof JapaneseStreetPropsSummarySchema>;

export interface StreetPropsPlacementSample {
  readonly category:
    | "vending_machine"
    | "vending_recycle_bin"
    | "guardrail_module"
    | "road_sign"
    | "bus_shelter"
    | "bus_stop_pole";
  readonly variant: string;
  readonly districtStyle: StreetPropDistrictStyle;
  readonly x: number;
  readonly y: number;
  readonly z: number;
  readonly rotationY: number;
  readonly roadName: string;
}

export interface JapaneseStreetPropsBuildOptions {
  readonly sidewalkSegments: ReadonlyArray<SidewalkSegmentRecord>;
  readonly laneGraph: LaneGraph;
  readonly sampleGroundY: (x: number, z: number) => number;
  readonly isPointOnSidewalk: (x: number, z: number) => boolean;
  readonly isBlockedByRoad: (x: number, z: number, clearanceM: number) => boolean;
  readonly occupiedPoints?: ReadonlyArray<{ readonly x: number; readonly z: number }>;
  readonly existingSignPoints?: ReadonlyArray<{ readonly x: number; readonly z: number }>;
  readonly existingBusStopPoints?: ReadonlyArray<{ readonly x: number; readonly z: number }>;
  readonly isInsideBuilding?: (x: number, z: number, marginM: number) => boolean;
  readonly seed?: number;
  readonly quality?: GraphicsQuality;
  readonly initialWindowLightFactor?: number;
}

interface StreetPropBucket {
  readonly mesh: THREE.InstancedMesh;
  readonly qualityTier: "core" | "medium" | "high";
}

function createMulberry32(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = Math.imul(state ^ (state >>> 15), 1 | state);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function hashKeyToSeed(key: string, baseSeed: number): number {
  let h = (2166136261 ^ (baseSeed >>> 0)) >>> 0;
  for (let i = 0; i < key.length; i += 1) {
    h ^= key.charCodeAt(i);
    h = Math.imul(h, 16777619) >>> 0;
  }
  return h >>> 0;
}

/**
 * 既存エリア判定（`detectDriveArea` / `resolveChunkIdAtPosition` / `SidewalkDistrictPresetId`）から
 * 街路プロップのエリア密度ポリシーを決定する。
 */
export function resolveStreetPropDistrictStyle(
  x: number,
  z: number,
  presetId?: SidewalkSegmentRecord["presetId"],
): { readonly style: StreetPropDistrictStyle; readonly policy: StreetPropAreaPolicy } {
  const driveArea = detectDriveArea(x, z);
  const isEnoshima = driveArea === "enoshima";
  if (isEnoshima) {
    return {
      style: "enoshima_excluded",
      policy: STREET_PROP_AREA_POLICIES.enoshima_excluded,
    };
  }
  if (presetId === "imperial_moat") {
    return {
      style: "imperial_moat",
      policy: STREET_PROP_AREA_POLICIES.imperial_moat,
    };
  }

  const chunkId = resolveChunkIdAtPosition(x, z);
  const isShibuyaCore =
    chunkId === "shibuya-core" ||
    chunkId === "shibuya-north" ||
    chunkId === "shibuya-south" ||
    chunkId === "shibuya-west";
  if (isShibuyaCore) {
    return {
      style: "shibuya_commercial",
      policy: STREET_PROP_AREA_POLICIES.shibuya_commercial,
    };
  }

  const isMarunouchiOrGinza =
    chunkId === "marunouchi-core" ||
    chunkId === "otemachi-west" ||
    chunkId === "ginza-sukiyabashi" ||
    chunkId === "yurakucho-east";
  if (isMarunouchiOrGinza) {
    return {
      style: "marunouchi_prestige",
      policy: STREET_PROP_AREA_POLICIES.marunouchi_prestige,
    };
  }

  const isTokyoMixedDistrict =
    chunkId === "kanda-akihabara" ||
    chunkId === "shimbashi-shiodome" ||
    chunkId === "yaesu-showadori-east" ||
    chunkId === "aoyama-east" ||
    chunkId === "aoyama-west" ||
    chunkId === "roppongi-nishiazabu" ||
    chunkId === "omotesando-aoyama-north" ||
    chunkId === "harajuku-yoyogi" ||
    chunkId === "ebisu-daikanyama";
  if (isTokyoMixedDistrict) {
    return {
      style: "urban_mixed",
      policy: STREET_PROP_AREA_POLICIES.urban_mixed,
    };
  }

  if (presetId === "shibuya_brick" || driveArea === "shibuya") {
    return {
      style: "shibuya_commercial",
      policy: STREET_PROP_AREA_POLICIES.shibuya_commercial,
    };
  }
  if (presetId === "marunouchi_granite" || presetId === "ginza_promenade") {
    return {
      style: "marunouchi_prestige",
      policy: STREET_PROP_AREA_POLICIES.marunouchi_prestige,
    };
  }
  return {
    style: "urban_mixed",
    policy: STREET_PROP_AREA_POLICIES.urban_mixed,
  };
}

/**
 * 複数 BufferGeometry を頂点カラー付きで単一非インデックス BufferGeometry へ安全結合する。
 */
function mergeColoredParts(
  parts: ReadonlyArray<{
    readonly geometry: THREE.BufferGeometry;
    readonly colorHex: number;
    readonly tx?: number;
    readonly ty?: number;
    readonly tz?: number;
    readonly rx?: number;
    readonly ry?: number;
    readonly rz?: number;
  }>,
): THREE.BufferGeometry {
  const prepared: THREE.BufferGeometry[] = [];
  const c = new THREE.Color();

  for (let i = 0; i < parts.length; i += 1) {
    const part = parts[i]!;
    const raw = part.geometry.index ? part.geometry.toNonIndexed() : part.geometry.clone();
    if (part.rx) raw.rotateX(part.rx);
    if (part.ry) raw.rotateY(part.ry);
    if (part.rz) raw.rotateZ(part.rz);
    if (part.tx || part.ty || part.tz) {
      raw.translate(part.tx ?? 0, part.ty ?? 0, part.tz ?? 0);
    }
    if (!raw.getAttribute("normal")) {
      raw.computeVertexNormals();
    }
    const posAttr = raw.getAttribute("position");
    if (!raw.getAttribute("uv")) {
      raw.setAttribute("uv", new THREE.BufferAttribute(new Float32Array(posAttr.count * 2), 2));
    }
    c.setHex(part.colorHex);
    const colors = new Float32Array(posAttr.count * 3);
    for (let v = 0; v < posAttr.count; v += 1) {
      colors[v * 3] = c.r;
      colors[v * 3 + 1] = c.g;
      colors[v * 3 + 2] = c.b;
    }
    raw.setAttribute("color", new THREE.BufferAttribute(colors, 3));
    prepared.push(raw);
    part.geometry.dispose();
  }

  const merged = mergeGeometries(prepared, false);
  for (let i = 0; i < prepared.length; i += 1) {
    prepared[i]!.dispose();
  }
  if (!merged) {
    throw new Error("Failed to merge street prop geometry parts");
  }
  merged.computeBoundingSphere();
  return merged;
}

function attachAtlasRectShader(mat: THREE.MeshStandardMaterial, cacheKey: string): void {
  mat.userData.hasInstancedAtlasRectShader = true;
  mat.customProgramCacheKey = () => cacheKey;
  mat.onBeforeCompile = (shader) => {
    shader.vertexShader = shader.vertexShader
      .replace(
        "#include <common>",
        `#include <common>
attribute vec4 aAtlasRect;`,
      )
      .replace(
        "#include <uv_vertex>",
        `#include <uv_vertex>
#ifdef USE_MAP
  vMapUv = aAtlasRect.xy + vMapUv * aAtlasRect.zw;
#endif
#ifdef USE_EMISSIVEMAP
  vEmissiveMapUv = aAtlasRect.xy + vEmissiveMapUv * aAtlasRect.zw;
#endif`,
      );
  };
  mat.needsUpdate = true;
}

/**
 * 自動販売機本体ジオメトリ（底面 y = 0.000m 厳密接地、W=1.06m × H=1.83m × D=0.68m）。
 */
function createVendingBodyGeometry(): THREE.BufferGeometry {
  return mergeColoredParts([
    // 下部防振台座ベース
    { geometry: new THREE.BoxGeometry(1.04, 0.08, 0.66), colorHex: 0x334155, ty: 0.04 },
    // メイン筐体（白ベースにして instanceColor で 4 色バリエーションを鮮やかに乗せる）
    { geometry: new THREE.BoxGeometry(1.06, 1.72, 0.66), colorHex: 0xffffff, ty: 0.94 },
    // 上面雨よけオーバーハング庇
    { geometry: new THREE.BoxGeometry(1.08, 0.05, 0.72), colorHex: 0xe2e8f0, ty: 1.815, tz: 0.02 },
    // 側面放熱ルーバー陰影
    { geometry: new THREE.BoxGeometry(1.075, 0.24, 0.44), colorHex: 0x64748b, ty: 0.36 },
  ]);
}

/**
 * 空き缶・ペットボトル専用リサイクル回収ボックス（W=0.38m × H=0.86m × D=0.44m、底面 y = 0）。
 */
function createVendingRecycleBinGeometry(): THREE.BufferGeometry {
  return mergeColoredParts([
    { geometry: new THREE.BoxGeometry(0.38, 0.68, 0.44), colorHex: 0xe2e8f0, ty: 0.34 },
    { geometry: new THREE.BoxGeometry(0.4, 0.18, 0.46), colorHex: 0x1e293b, ty: 0.77 },
    // 投入口丸穴コントラスト（前面）
    {
      geometry: new THREE.CylinderGeometry(0.065, 0.065, 0.03, 12),
      colorHex: 0x09090b,
      rx: Math.PI * 0.5,
      ty: 0.78,
      tz: 0.225,
    },
  ]);
}

/**
 * 日本の歩行者用 2 段ガードパイプ（横断防止柵）モジュール（長さ 2.0m × 高さ 0.85m、底面 y = 0）。
 * ローカル +Z 軸方向に沿って 2.0m 伸び、instanceColor で東京都白 / 丸の内ブロンズ / 渋谷シルバーを切替。
 */
function createPedestrianGuardrailGeometry(): THREE.BufferGeometry {
  return mergeColoredParts([
    // 両端支柱 φ60.5mm
    {
      geometry: new THREE.CylinderGeometry(0.032, 0.034, 0.84, 8),
      colorHex: 0xffffff,
      ty: 0.42,
      tz: -0.92,
    },
    {
      geometry: new THREE.CylinderGeometry(0.032, 0.034, 0.84, 8),
      colorHex: 0xffffff,
      ty: 0.42,
      tz: 0.92,
    },
    // 支柱根元モルタルフランジ
    {
      geometry: new THREE.CylinderGeometry(0.06, 0.065, 0.05, 8),
      colorHex: 0x94a3b8,
      ty: 0.025,
      tz: -0.92,
    },
    {
      geometry: new THREE.CylinderGeometry(0.06, 0.065, 0.05, 8),
      colorHex: 0x94a3b8,
      ty: 0.025,
      tz: 0.92,
    },
    // 上段水平太パイプ (y=0.80m)
    {
      geometry: new THREE.CylinderGeometry(0.034, 0.034, 1.94, 8),
      colorHex: 0xffffff,
      rx: Math.PI * 0.5,
      ty: 0.8,
    },
    // 下段水平パイプ (y=0.42m)
    {
      geometry: new THREE.CylinderGeometry(0.026, 0.026, 1.88, 8),
      colorHex: 0xf1f5f9,
      rx: Math.PI * 0.5,
      ty: 0.42,
    },
    // すり抜け防止 縦格子バー 3 本
    {
      geometry: new THREE.BoxGeometry(0.028, 0.38, 0.028),
      colorHex: 0xe2e8f0,
      ty: 0.61,
      tz: -0.46,
    },
    { geometry: new THREE.BoxGeometry(0.028, 0.38, 0.028), colorHex: 0xe2e8f0, ty: 0.61, tz: 0.0 },
    { geometry: new THREE.BoxGeometry(0.028, 0.38, 0.028), colorHex: 0xe2e8f0, ty: 0.61, tz: 0.46 },
    // 支柱中腹の反射警戒帯
    {
      geometry: new THREE.CylinderGeometry(0.036, 0.036, 0.07, 8),
      colorHex: 0xfacc15,
      ty: 0.62,
      tz: -0.92,
    },
    {
      geometry: new THREE.CylinderGeometry(0.036, 0.036, 0.07, 8),
      colorHex: 0xfacc15,
      ty: 0.62,
      tz: 0.92,
    },
  ]);
}

/**
 * 日本の単柱道路標識ポール＆背面取付リブ＋補助板（高さ 3.32m、看板中心 3.25m、底面 y = 0）。
 */
function createRoadSignPoleGeometry(): THREE.BufferGeometry {
  return mergeColoredParts([
    // 支柱ベースカラー
    {
      geometry: new THREE.CylinderGeometry(0.055, 0.065, 0.08, 10),
      colorHex: 0x64748b,
      ty: 0.04,
      tz: -0.04,
    },
    // 主鋼管支柱（看板上端 y=3.61m より下で終端し突き出しを構造的に防止）
    {
      geometry: new THREE.CylinderGeometry(0.032, 0.036, 3.36, 10),
      colorHex: 0xb8c4d0,
      ty: 1.68,
      tz: -0.04,
    },
    // 背面取付リブ金具 2 本
    {
      geometry: new THREE.BoxGeometry(0.52, 0.045, 0.035),
      colorHex: 0x64748b,
      ty: 3.36,
      tz: -0.015,
    },
    {
      geometry: new THREE.BoxGeometry(0.52, 0.045, 0.035),
      colorHex: 0x64748b,
      ty: 3.12,
      tz: -0.015,
    },
    // 下部白補助標識板（終日・ここまで等）
    { geometry: new THREE.BoxGeometry(0.46, 0.16, 0.018), colorHex: 0xf8fafc, ty: 2.74, tz: 0.005 },
  ]);
}

/**
 * 道路標識盤面（表裏 2 枚 Plane をわずかにオフセットして背面からはグレー裏板ではなく両面・正立に描画、底面基準 y=3.25m）。
 */
function createRoadSignFaceGeometry(): THREE.BufferGeometry {
  const front = new THREE.PlaneGeometry(0.72, 0.72);
  front.translate(0, 3.25, 0.02);
  return front;
}

/**
 * 日本の近代的バス停シェルター上屋（B-Stop 様式: 柱＋片持ちガラス屋根＋側面広告ボックス枠＋ベンチ、W=3.2m × H=2.48m × D=1.18m）。
 */
function createBusShelterFrameGeometry(): THREE.BufferGeometry {
  return mergeColoredParts([
    // 背面支柱 2 本
    {
      geometry: new THREE.BoxGeometry(0.11, 2.42, 0.11),
      colorHex: 0x27303f,
      tx: -1.42,
      ty: 1.21,
      tz: -0.46,
    },
    {
      geometry: new THREE.BoxGeometry(0.11, 2.42, 0.11),
      colorHex: 0x27303f,
      tx: 1.42,
      ty: 1.21,
      tz: -0.46,
    },
    // 背面半透明風防フレーム（上下梁＋中央柱）
    { geometry: new THREE.BoxGeometry(2.92, 0.08, 0.06), colorHex: 0x334155, ty: 2.24, tz: -0.46 },
    { geometry: new THREE.BoxGeometry(2.92, 0.08, 0.06), colorHex: 0x334155, ty: 0.24, tz: -0.46 },
    { geometry: new THREE.BoxGeometry(2.74, 1.92, 0.025), colorHex: 0x93a8bf, ty: 1.24, tz: -0.46 },
    // 片持ち屋根フレーム＋ポリカーボネート庇
    { geometry: new THREE.BoxGeometry(3.24, 0.11, 1.22), colorHex: 0x1e293b, ty: 2.44, tz: 0.08 },
    { geometry: new THREE.BoxGeometry(3.14, 0.04, 1.12), colorHex: 0x64748b, ty: 2.5, tz: 0.08 },
    // 左側電照案内ボックスキャビネット（パネルは別 InstancedMesh で発光表示）
    {
      geometry: new THREE.BoxGeometry(0.92, 1.88, 0.16),
      colorHex: 0x1f2937,
      tx: -1.04,
      ty: 1.18,
      tz: -0.34,
    },
    // 待ち合い細ベンチ（木目調座面＋脚2本）
    {
      geometry: new THREE.BoxGeometry(1.56, 0.07, 0.34),
      colorHex: 0x8d5b34,
      tx: 0.56,
      ty: 0.45,
      tz: -0.22,
    },
    {
      geometry: new THREE.BoxGeometry(0.06, 0.44, 0.32),
      colorHex: 0x1e293b,
      tx: 0.0,
      ty: 0.22,
      tz: -0.22,
    },
    {
      geometry: new THREE.BoxGeometry(0.06, 0.44, 0.32),
      colorHex: 0x1e293b,
      tx: 1.12,
      ty: 0.22,
      tz: -0.22,
    },
  ]);
}

/**
 * 狭幅歩道向けコンパクトバス停ポール（ベース石＋支柱＋上部丸盤枠＋時刻表ボックス、底面 y = 0）。
 */
function createBusStopPoleGeometry(): THREE.BufferGeometry {
  return mergeColoredParts([
    { geometry: new THREE.CylinderGeometry(0.2, 0.24, 0.18, 12), colorHex: 0x334155, ty: 0.09 },
    { geometry: new THREE.CylinderGeometry(0.036, 0.04, 2.48, 10), colorHex: 0xdbe2ea, ty: 1.24 },
    // 案内時刻表キャビネット
    { geometry: new THREE.BoxGeometry(0.42, 0.68, 0.1), colorHex: 0x1e293b, ty: 1.52, tz: 0.03 },
    // 上部丸看板フレーム
    {
      geometry: new THREE.CylinderGeometry(0.27, 0.27, 0.05, 16),
      colorHex: 0xffffff,
      rx: Math.PI * 0.5,
      ty: 2.52,
    },
  ]);
}

function sampleSpineAtArc(
  spine: ReadonlyArray<{
    x: number;
    y: number;
    z: number;
    tx: number;
    tz: number;
    widthMeters: number;
  }>,
  arcLengths: ReadonlyArray<number>,
  targetArc: number,
): { x: number; z: number; tx: number; tz: number; widthMeters: number } | null {
  if (spine.length < 2) {
    return null;
  }
  const total = arcLengths[arcLengths.length - 1] ?? 0;
  if (total <= 1e-4) {
    return null;
  }
  const clamped = Math.max(0, Math.min(total, targetArc));
  for (let i = 0; i < arcLengths.length - 1; i += 1) {
    const a0 = arcLengths[i]!;
    const a1 = arcLengths[i + 1]!;
    if (clamped <= a1 + 1e-5 || i === arcLengths.length - 2) {
      const span = Math.max(1e-5, a1 - a0);
      const t = Math.max(0, Math.min(1, (clamped - a0) / span));
      const p0 = spine[i]!;
      const p1 = spine[i + 1]!;
      const tx = p0.tx + (p1.tx - p0.tx) * t;
      const tz = p0.tz + (p1.tz - p0.tz) * t;
      const tLen = Math.hypot(tx, tz) || 1;
      return {
        x: p0.x + (p1.x - p0.x) * t,
        z: p0.z + (p1.z - p0.z) * t,
        tx: tx / tLen,
        tz: tz / tLen,
        widthMeters: p0.widthMeters + (p1.widthMeters - p0.widthMeters) * t,
      };
    }
  }
  return null;
}

export class JapaneseStreetPropsSystem {
  public readonly group = new THREE.Group();

  private quality: GraphicsQuality = "high";
  private windowLightFactor = 0.0;
  private buckets: StreetPropBucket[] = [];
  private ownedGeometries: THREE.BufferGeometry[] = [];
  private ownedMaterials: THREE.Material[] = [];
  private placements: StreetPropsPlacementSample[] = [];

  private vendingDisplayMat: THREE.MeshStandardMaterial | null = null;
  private roadSignFaceMat: THREE.MeshStandardMaterial | null = null;
  private busPanelMat: THREE.MeshStandardMaterial | null = null;

  private summary: JapaneseStreetPropsSummary = JapaneseStreetPropsSummarySchema.parse({
    version: "1.0.0",
    seed: DEFAULT_JAPANESE_STREET_PROPS_SEED,
    quality: "high",
    vendingMachineCount: 0,
    vendingRecycleBinCount: 0,
    guardrailModuleCount: 0,
    roadSignCount: 0,
    busShelterCount: 0,
    busStopPoleCount: 0,
    totalProps: 0,
    vendingVariantBreakdown: {},
    guardrailVariantBreakdown: {},
    roadSignVariantBreakdown: {},
    busStopBrandBreakdown: {},
    districtBreakdown: {},
    totalDrawCalls: 0,
    visibleDrawCalls: 0,
  });

  constructor() {
    this.group.name = "JapaneseStreetPropsSystem";
    this.group.userData.isRoadInfrastructure = true;
    this.group.userData.disableTransitionScaleY = true;
    this.group.userData.extendedDrawDistanceM = 1200;
  }

  public getSummary(): JapaneseStreetPropsSummary {
    return this.summary;
  }

  public getPlacements(): ReadonlyArray<StreetPropsPlacementSample> {
    return this.placements;
  }

  public getWindowLightFactor(): number {
    return this.windowLightFactor;
  }

  /**
   * 既存の SidewalkNetwork / LaneGraph / エリア情報から、車両走行・歩行空間を妨げない位置へ
   * 日本固有プロップ（自販機・歩行者ガードパイプ・道路標識・バス停）を一括構築する。
   */
  public build(options: JapaneseStreetPropsBuildOptions): JapaneseStreetPropsSummary {
    this.clearMeshes();

    const seed = options.seed ?? DEFAULT_JAPANESE_STREET_PROPS_SEED;
    this.quality = options.quality ?? "high";
    this.windowLightFactor = THREE.MathUtils.clamp(options.initialWindowLightFactor ?? 0, 0, 1);

    // 空間グリッドハッシュで高速離隔チェック（全プロップ間の衝突・重なりを防止）
    const cellSize = 6.0;
    const occupiedGrid = new Map<string, Array<{ x: number; z: number }>>();
    const registerOccupied = (x: number, z: number): void => {
      const gx = Math.floor(x / cellSize);
      const gz = Math.floor(z / cellSize);
      const key = `${gx}:${gz}`;
      let list = occupiedGrid.get(key);
      if (!list) {
        list = [];
        occupiedGrid.set(key, list);
      }
      list.push({ x, z });
    };
    const isNearAnyPoint = (
      grid: Map<string, Array<{ x: number; z: number }>>,
      x: number,
      z: number,
      minDist: number,
    ): boolean => {
      const minSq = minDist * minDist;
      const gx = Math.floor(x / cellSize);
      const gz = Math.floor(z / cellSize);
      const r = Math.max(1, Math.ceil(minDist / cellSize));
      for (let dx = -r; dx <= r; dx += 1) {
        for (let dz = -r; dz <= r; dz += 1) {
          const list = grid.get(`${gx + dx}:${gz + dz}`);
          if (!list) {
            continue;
          }
          for (let i = 0; i < list.length; i += 1) {
            const pt = list[i]!;
            const ddx = x - pt.x;
            const ddz = z - pt.z;
            if (ddx * ddx + ddz * ddz < minSq) {
              return true;
            }
          }
        }
      }
      return false;
    };

    const signGrid = new Map<string, Array<{ x: number; z: number }>>();
    const busGrid = new Map<string, Array<{ x: number; z: number }>>();
    const registerInGrid = (
      grid: Map<string, Array<{ x: number; z: number }>>,
      x: number,
      z: number,
    ): void => {
      const key = `${Math.floor(x / cellSize)}:${Math.floor(z / cellSize)}`;
      let list = grid.get(key);
      if (!list) {
        list = [];
        grid.set(key, list);
      }
      list.push({ x, z });
    };

    for (const pt of options.occupiedPoints ?? []) {
      registerOccupied(pt.x, pt.z);
    }
    for (const pt of options.existingSignPoints ?? []) {
      registerOccupied(pt.x, pt.z);
      registerInGrid(signGrid, pt.x, pt.z);
    }
    for (const pt of options.existingBusStopPoints ?? []) {
      registerOccupied(pt.x, pt.z);
      registerInGrid(busGrid, pt.x, pt.z);
    }

    // 道路名 -> 制限速度マップ（LaneGraph から実速度制限を参照し標識バリエーションを整合させる）
    const roadSpeedLimitMap = new Map<string, number>();
    for (let i = 0; i < options.laneGraph.edges.length; i += 1) {
      const edge = options.laneGraph.edges[i]!;
      const prev = roadSpeedLimitMap.get(edge.roadName);
      if (prev === undefined || edge.speedLimit > prev) {
        roadSpeedLimitMap.set(edge.roadName, edge.speedLimit);
      }
    }

    const majorPlazaZones: ReadonlyArray<readonly [number, number, number]> = [
      [-990.7, 275.8, 28],
      [-762.8, 435.5, 24],
      [-1159.4, 272.4, 20],
    ];

    const isInsideProtectedZone = (px: number, pz: number): boolean => {
      // JR 山手線ガード下 2 箇所を除外
      const isJrUnderpass =
        (px >= -912 && px <= -878 && pz >= 242 && pz <= 278) ||
        (px >= -872 && px <= -838 && pz >= 445 && pz <= 490);
      if (isJrUnderpass) {
        return true;
      }
      for (let i = 0; i < majorPlazaZones.length; i += 1) {
        const [zx, zz, zr] = majorPlazaZones[i]!;
        const dx = px - zx;
        const dz = pz - zz;
        if (dx * dx + dz * dz < zr * zr) {
          return true;
        }
      }
      for (let i = 0; i < options.laneGraph.junctions.length; i += 1) {
        const j = options.laneGraph.junctions[i]!;
        if (
          Math.abs(px - j.x) <= j.widthX * 0.62 &&
          Math.abs(pz - j.z) <= j.depthZ * 0.62 &&
          isPointInPolygon2D(px, pz, j.boundaryPolygon)
        ) {
          return true;
        }
      }
      return false;
    };

    const isSafeSpot = (
      px: number,
      pz: number,
      roadClearanceM: number,
      propClearanceM: number,
      buildingMarginM: number,
    ): boolean => {
      if (!options.isPointOnSidewalk(px, pz)) {
        return false;
      }
      if (isInsideProtectedZone(px, pz)) {
        return false;
      }
      if (options.isBlockedByRoad(px, pz, roadClearanceM)) {
        return false;
      }
      if (options.isInsideBuilding && options.isInsideBuilding(px, pz, buildingMarginM)) {
        return false;
      }
      if (propClearanceM > 0 && isNearAnyPoint(occupiedGrid, px, pz, propClearanceM)) {
        return false;
      }
      return true;
    };

    interface TransformSpec {
      readonly x: number;
      readonly y: number;
      readonly z: number;
      readonly rotY: number;
      readonly colorHex: number;
      readonly atlasRect?: readonly [number, number, number, number];
    }

    const vendingBodies: TransformSpec[] = [];
    const vendingDisplays: TransformSpec[] = [];
    const vendingBins: TransformSpec[] = [];
    const guardrailModules: TransformSpec[] = [];
    const roadSignPoles: TransformSpec[] = [];
    const roadSignFaces: TransformSpec[] = [];
    const busShelterFrames: TransformSpec[] = [];
    const busShelterPanels: TransformSpec[] = [];
    const busStopPoles: TransformSpec[] = [];
    const busStopPolePanels: TransformSpec[] = [];

    const vendingVariantBreakdown: Record<string, number> = {};
    const guardrailVariantBreakdown: Record<string, number> = {};
    const roadSignVariantBreakdown: Record<string, number> = {};
    const busStopBrandBreakdown: Record<string, number> = {};
    const districtBreakdown: Record<string, number> = {};

    const incrementRecord = (rec: Record<string, number>, key: string): void => {
      rec[key] = (rec[key] ?? 0) + 1;
    };

    const segList = options.sidewalkSegments;
    for (let segIdx = 0; segIdx < segList.length; segIdx += 1) {
      const seg = segList[segIdx]!;
      const isLinearWalk = seg.kind === "straight" || seg.kind === "curved";
      if (
        !isLinearWalk ||
        seg.widthMeters < 2.2 ||
        seg.lengthMeters < 14 ||
        seg.walkableSpine.length < 2
      ) {
        continue;
      }

      const midSpine = seg.walkableSpine[Math.floor(seg.walkableSpine.length * 0.5)]!;
      const resolvedArea = resolveStreetPropDistrictStyle(midSpine.x, midSpine.z, seg.presetId);
      if (resolvedArea.style === "enoshima_excluded") {
        continue;
      }
      const policy = resolvedArea.policy;
      const rng = createMulberry32(hashKeyToSeed(seg.id, seed));

      // スパイン累積距離配列を構築
      const arcLengths: number[] = [0];
      for (let i = 1; i < seg.walkableSpine.length; i += 1) {
        const a = seg.walkableSpine[i - 1]!;
        const b = seg.walkableSpine[i]!;
        arcLengths.push(arcLengths[i - 1]! + Math.hypot(b.x - a.x, b.z - a.z));
      }
      const totalArc = arcLengths[arcLengths.length - 1] ?? 0;
      if (totalArc < 14) {
        continue;
      }

      const sideSign = seg.side === "left" ? 1 : -1;
      const roadSpeed = roadSpeedLimitMap.get(seg.roadName) ?? 40;
      const isNarrowCommercialSideStreet = seg.widthMeters <= 3.5 && roadSpeed <= 40;

      // ---- 1. バス停（上屋シェルター型 / コンパクトポール型、4種ブランド） ----
      // 交差点端から 18m 以上離し、既存バス停とも 42m 以上離隔
      if (totalArc >= 38 && seg.widthMeters >= 2.6) {
        const startOffset = 18 + rng() * 14;
        for (let s = startOffset; s <= totalArc - 18; s += policy.busStopSpacingMeters) {
          const sp = sampleSpineAtArc(seg.walkableSpine, arcLengths, s);
          if (!sp) {
            continue;
          }
          const toRoadX = -sideSign * sp.tz;
          const toRoadZ = sideSign * sp.tx;
          const toOuterX = -toRoadX;
          const toOuterZ = -toRoadZ;
          const faceRoadYaw = Math.atan2(toRoadX, toRoadZ);
          const halfWalk = sp.widthMeters * 0.5;

          // 事業者ブランド選択（エリア連動）
          let brandIdx = 0; // 都営バス
          if (resolvedArea.style === "shibuya_commercial") {
            brandIdx = rng() < 0.72 ? 1 : 2; // 東急バス / ハチ公バス
          } else if (resolvedArea.style === "marunouchi_prestige") {
            brandIdx = rng() < 0.65 ? 0 : 3; // 都営バス / 丸の内シャトル
          } else {
            brandIdx = rng() < 0.85 ? 0 : 1;
          }
          const brandDef = BUS_STOP_PANEL_DEFS[brandIdx]!;
          const bCol = brandIdx % 2;
          const bRow = Math.floor(brandIdx / 2);
          const panelAtlasRect: readonly [number, number, number, number] = [
            bCol * 0.5,
            1.0 - (bRow + 1) * 0.5,
            0.5,
            0.5,
          ];

          // 幅広歩道（>= 3.6m）なら近代的バス停シェルターを建物寄りへ安全配置（有効歩行幅確保）
          const canTryShelter = sp.widthMeters >= 3.6 && rng() < 0.65;
          let placedShelter = false;
          if (canTryShelter) {
            const outerOffset = Math.max(0.35, halfWalk - 0.78);
            const sx = sp.x + toOuterX * outerOffset;
            const sz = sp.z + toOuterZ * outerOffset;
            const endAx = sx + sp.tx * 1.55;
            const endAz = sz + sp.tz * 1.55;
            const endBx = sx - sp.tx * 1.55;
            const endBz = sz - sp.tz * 1.55;
            const isShelterClear =
              !isNearAnyPoint(busGrid, sx, sz, 44) &&
              isSafeSpot(sx, sz, 1.35, 3.4, 0.55) &&
              isSafeSpot(endAx, endAz, 1.2, 2.2, 0.45) &&
              isSafeSpot(endBx, endBz, 1.2, 2.2, 0.45);
            if (isShelterClear) {
              const gy = options.sampleGroundY(sx, sz) + seg.curbHeightMeters;
              busShelterFrames.push({
                x: sx,
                y: gy,
                z: sz,
                rotY: faceRoadYaw,
                colorHex: 0xffffff,
              });
              // シェルター左側電照パネル面（ローカル (-1.04, 1.18, -0.25) をワールド変換）
              const cosY = Math.cos(faceRoadYaw);
              const sinY = Math.sin(faceRoadYaw);
              const px = sx + -1.04 * cosY + -0.25 * sinY;
              const pz = sz - -1.04 * sinY + -0.25 * cosY;
              busShelterPanels.push({
                x: px,
                y: gy + 1.18,
                z: pz,
                rotY: faceRoadYaw,
                colorHex: 0xffffff,
                atlasRect: panelAtlasRect,
              });
              registerOccupied(sx, sz);
              registerOccupied(endAx, endAz);
              registerOccupied(endBx, endBz);
              registerInGrid(busGrid, sx, sz);
              incrementRecord(busStopBrandBreakdown, brandDef.id);
              incrementRecord(districtBreakdown, resolvedArea.style);
              this.placements.push({
                category: "bus_shelter",
                variant: brandDef.id,
                districtStyle: resolvedArea.style,
                x: sx,
                y: gy,
                z: sz,
                rotationY: faceRoadYaw,
                roadName: seg.roadName,
              });
              placedShelter = true;
            }
          }

          if (!placedShelter) {
            // コンパクトポール型バス停（縁石寄り施設帯へ配置）
            const curbOffset = Math.max(0.22, halfWalk - 0.38);
            const px = sp.x + toRoadX * curbOffset;
            const pz = sp.z + toRoadZ * curbOffset;
            const isPoleClear =
              !isNearAnyPoint(busGrid, px, pz, 42) && isSafeSpot(px, pz, 0.72, 2.8, 0.65);
            if (isPoleClear) {
              const gy = options.sampleGroundY(px, pz) + seg.curbHeightMeters;
              busStopPoles.push({
                x: px,
                y: gy,
                z: pz,
                rotY: faceRoadYaw,
                colorHex: 0xffffff,
              });
              const panelX = px + Math.sin(faceRoadYaw) * 0.088;
              const panelZ = pz + Math.cos(faceRoadYaw) * 0.088;
              busStopPolePanels.push({
                x: panelX,
                y: gy + 1.52,
                z: panelZ,
                rotY: faceRoadYaw,
                colorHex: 0xffffff,
                atlasRect: panelAtlasRect,
              });
              registerOccupied(px, pz);
              registerInGrid(busGrid, px, pz);
              incrementRecord(busStopBrandBreakdown, brandDef.id);
              incrementRecord(districtBreakdown, resolvedArea.style);
              this.placements.push({
                category: "bus_stop_pole",
                variant: brandDef.id,
                districtStyle: resolvedArea.style,
                x: px,
                y: gy,
                z: pz,
                rotationY: faceRoadYaw,
                roadName: seg.roadName,
              });
            }
          }
        }
      }

      // ---- 2. 日本の自動販売機（発光面あり・4色バリエーション＋空き缶リサイクルボックス） ----
      // 歩行空間を絶対に塞がないよう歩道外縁（民地・建物側）へ配置し車道側へ正対させる
      if (policy.allowVending && seg.widthMeters >= 2.55) {
        const startOffset = 10 + rng() * (policy.vendingSpacingMeters * 0.55);
        for (
          let s = startOffset;
          s <= totalArc - 10;
          s += policy.vendingSpacingMeters * (0.85 + rng() * 0.3)
        ) {
          const sp = sampleSpineAtArc(seg.walkableSpine, arcLengths, s);
          if (!sp) {
            continue;
          }
          const toRoadX = -sideSign * sp.tz;
          const toRoadZ = sideSign * sp.tx;
          const toOuterX = -toRoadX;
          const toOuterZ = -toRoadZ;
          const faceRoadYaw = Math.atan2(toRoadX, toRoadZ);
          const halfWalk = sp.widthMeters * 0.5;
          const outerOffset = Math.max(0.24, halfWalk - 0.44);

          const vx = sp.x + toOuterX * outerOffset;
          const vz = sp.z + toOuterZ * outerOffset;
          if (!isSafeSpot(vx, vz, 1.35, 2.5, 0.35)) {
            continue;
          }

          const placeSingleVending = (mx: number, mz: number): boolean => {
            const vIdx = Math.floor(rng() * VENDING_MACHINE_VARIANT_DEFS.length);
            const vDef = VENDING_MACHINE_VARIANT_DEFS[vIdx]!;
            const vCol = vIdx % 2;
            const vRow = Math.floor(vIdx / 2);
            const atlasRect: readonly [number, number, number, number] = [
              vCol * 0.5,
              1.0 - (vRow + 1) * 0.5,
              0.5,
              0.5,
            ];
            const gy = options.sampleGroundY(mx, mz) + seg.curbHeightMeters;
            vendingBodies.push({
              x: mx,
              y: gy,
              z: mz,
              rotY: faceRoadYaw,
              colorHex: vDef.bodyHex,
            });
            // 前面発光ディスプレイ（筐体前面 +Z = +0.34m へ密着）
            const dx = mx + Math.sin(faceRoadYaw) * 0.338;
            const dz = mz + Math.cos(faceRoadYaw) * 0.338;
            vendingDisplays.push({
              x: dx,
              y: gy + 0.96,
              z: dz,
              rotY: faceRoadYaw,
              colorHex: 0xffffff,
              atlasRect,
            });
            registerOccupied(mx, mz);
            incrementRecord(vendingVariantBreakdown, vDef.id);
            incrementRecord(districtBreakdown, resolvedArea.style);
            this.placements.push({
              category: "vending_machine",
              variant: vDef.id,
              districtStyle: resolvedArea.style,
              x: mx,
              y: gy,
              z: mz,
              rotationY: faceRoadYaw,
              roadName: seg.roadName,
            });
            return true;
          };

          placeSingleVending(vx, vz);

          // 渋谷・商業帯では高確率で 2 台並びのツイン自販機または空き缶リサイクルボックスを並設
          const isTwin = rng() < policy.vendingTwinProbability;
          if (isTwin) {
            const twinX = vx + sp.tx * 1.14;
            const twinZ = vz + sp.tz * 1.14;
            if (isSafeSpot(twinX, twinZ, 1.35, 0.9, 0.35)) {
              placeSingleVending(twinX, twinZ);
              const binX = vx + sp.tx * 1.94;
              const binZ = vz + sp.tz * 1.94;
              if (isSafeSpot(binX, binZ, 1.25, 0.55, 0.3)) {
                const binY = options.sampleGroundY(binX, binZ) + seg.curbHeightMeters;
                vendingBins.push({
                  x: binX,
                  y: binY,
                  z: binZ,
                  rotY: faceRoadYaw,
                  colorHex: 0xffffff,
                });
                registerOccupied(binX, binZ);
                this.placements.push({
                  category: "vending_recycle_bin",
                  variant: "can_pet_bin",
                  districtStyle: resolvedArea.style,
                  x: binX,
                  y: binY,
                  z: binZ,
                  rotationY: faceRoadYaw,
                  roadName: seg.roadName,
                });
              }
            }
          } else if (rng() < 0.65) {
            const binX = vx + sp.tx * 0.78;
            const binZ = vz + sp.tz * 0.78;
            if (isSafeSpot(binX, binZ, 1.25, 0.55, 0.3)) {
              const binY = options.sampleGroundY(binX, binZ) + seg.curbHeightMeters;
              vendingBins.push({
                x: binX,
                y: binY,
                z: binZ,
                rotY: faceRoadYaw,
                colorHex: 0xffffff,
              });
              registerOccupied(binX, binZ);
              this.placements.push({
                category: "vending_recycle_bin",
                variant: "can_pet_bin",
                districtStyle: resolvedArea.style,
                x: binX,
                y: binY,
                z: binZ,
                rotationY: faceRoadYaw,
                roadName: seg.roadName,
              });
            }
          }
        }
      }

      // ---- 3. 日本の道路標識（8種 JIS 透過切り抜きアトラス、接近ドライバー正対） ----
      {
        const startOffset = 11 + rng() * 14;
        for (
          let s = startOffset;
          s <= totalArc - 11;
          s += policy.roadSignSpacingMeters * (0.85 + rng() * 0.3)
        ) {
          const sp = sampleSpineAtArc(seg.walkableSpine, arcLengths, s);
          if (!sp) {
            continue;
          }
          const toRoadX = -sideSign * sp.tz;
          const toRoadZ = sideSign * sp.tx;
          const halfWalk = sp.widthMeters * 0.5;
          const curbOffset = Math.max(0.18, halfWalk - 0.34);
          const sx = sp.x + toRoadX * curbOffset;
          const sz = sp.z + toRoadZ * curbOffset;

          if (isNearAnyPoint(signGrid, sx, sz, 11.5)) {
            continue;
          }
          if (!isSafeSpot(sx, sz, 0.62, 2.4, 0.55)) {
            continue;
          }

          // 日本の左側通行: left 歩道では +tangent 進行の車両へ正対 (-tx, -tz)、right 歩道では (+tx, +tz)
          const signYaw = sideSign > 0 ? Math.atan2(-sp.tx, -sp.tz) : Math.atan2(sp.tx, sp.tz);

          // 道路属性・位置に応じた標識種別バリエーション選択
          const isNearApproachEnd = s < 22 || s > totalArc - 22;
          let signIdx: number;
          const roll = rng();
          if (isNarrowCommercialSideStreet && isNearApproachEnd && roll < 0.42) {
            signIdx = 5; // stop_330 (止まれ)
          } else if (isNearApproachEnd && roll < 0.35) {
            signIdx = 4; // crosswalk_407a (横断歩道)
          } else if (isNearApproachEnd && roll < 0.55) {
            signIdx = 3; // no_stopping (駐停車禁止)
          } else if (roll < 0.24) {
            signIdx = roadSpeed >= 50 ? 1 : 0; // speed_50 / speed_40
          } else if (roll < 0.52) {
            signIdx = 2; // no_parking (駐車禁止)
          } else if (roll < 0.72) {
            signIdx = 3; // no_stopping (駐停車禁止)
          } else if (roll < 0.86) {
            signIdx = isNarrowCommercialSideStreet ? 6 : 7; // one_way_326a / no_uturn_313
          } else {
            signIdx = 4; // crosswalk_407a
          }

          const signDef = ROAD_SIGN_ATLAS_DEFS[signIdx]!;
          const sCol = signIdx % 4;
          const sRow = Math.floor(signIdx / 4);
          const atlasRect: readonly [number, number, number, number] = [
            sCol * 0.25,
            1.0 - (sRow + 1) * 0.5,
            0.25,
            0.5,
          ];
          const gy = options.sampleGroundY(sx, sz) + seg.curbHeightMeters;
          roadSignPoles.push({ x: sx, y: gy, z: sz, rotY: signYaw, colorHex: 0xffffff });
          roadSignFaces.push({
            x: sx,
            y: gy,
            z: sz,
            rotY: signYaw,
            colorHex: 0xffffff,
            atlasRect,
          });
          registerOccupied(sx, sz);
          registerInGrid(signGrid, sx, sz);
          incrementRecord(roadSignVariantBreakdown, signDef.id);
          incrementRecord(districtBreakdown, resolvedArea.style);
          this.placements.push({
            category: "road_sign",
            variant: signDef.id,
            districtStyle: resolvedArea.style,
            x: sx,
            y: gy,
            z: sz,
            rotationY: signYaw,
            roadName: seg.roadName,
          });
        }
      }

      // ---- 4. 日本の歩行者用ガードパイプ／ガードレール（3エリア様式・既存 W ビーム非重複） ----
      // 既に W ビームガードレールが付いているセグメント（hasGuardrail === true）では重複させない
      if (!seg.hasGuardrail && totalArc >= 18) {
        const moduleLen = 2.0;
        const marginEnd = 6.5;
        let cursor = marginEnd;
        while (cursor + moduleLen <= totalArc - marginEnd) {
          // 歩道の横断開口部（乗降・出入口リズム）を保ちつつ 2..5 連（4..10m）の連続スパンを組む
          if (rng() > policy.guardrailFillRatio) {
            cursor += 4.5 + rng() * 6.0;
            continue;
          }
          const runModules = 2 + Math.floor(rng() * 4);
          for (let m = 0; m < runModules && cursor + moduleLen <= totalArc - marginEnd; m += 1) {
            const midArc = cursor + moduleLen * 0.5;
            const sp = sampleSpineAtArc(seg.walkableSpine, arcLengths, midArc);
            cursor += moduleLen;
            if (!sp) {
              break;
            }
            const toRoadX = -sideSign * sp.tz;
            const toRoadZ = sideSign * sp.tx;
            const halfWalk = sp.widthMeters * 0.5;
            const curbOffset = Math.max(0.14, halfWalk - 0.24);
            const gx = sp.x + toRoadX * curbOffset;
            const gz = sp.z + toRoadZ * curbOffset;

            // バス停乗降口前後 4.5m は必ず開口させ、車道・既存プロップとも干渉させない
            if (isNearAnyPoint(busGrid, gx, gz, 4.5)) {
              break;
            }
            const endAx = gx + sp.tx * 0.92;
            const endAz = gz + sp.tz * 0.92;
            const endBx = gx - sp.tx * 0.92;
            const endBz = gz - sp.tz * 0.92;
            const isModuleClear =
              isSafeSpot(gx, gz, 0.45, 1.35, 0.35) &&
              isSafeSpot(endAx, endAz, 0.45, 0.9, 0.3) &&
              isSafeSpot(endBx, endBz, 0.45, 0.9, 0.3);
            if (!isModuleClear) {
              break;
            }
            const alongYaw = Math.atan2(sp.tx, sp.tz);
            const gy = options.sampleGroundY(gx, gz) + seg.curbHeightMeters;
            guardrailModules.push({
              x: gx,
              y: gy,
              z: gz,
              rotY: alongYaw,
              colorHex: policy.guardrailColorHex,
            });
            incrementRecord(guardrailVariantBreakdown, policy.guardrailVariant);
            incrementRecord(districtBreakdown, resolvedArea.style);
            this.placements.push({
              category: "guardrail_module",
              variant: policy.guardrailVariant,
              districtStyle: resolvedArea.style,
              x: gx,
              y: gy,
              z: gz,
              rotationY: alongYaw,
              roadName: seg.roadName,
            });
          }
          // 連続スパン間に歩行者・荷捌き用の自然な開口部を設ける
          cursor += 5.5 + rng() * 6.5;
        }
      }
    }

    const textures = getSharedJapaneseStreetPropTextures();

    const buildInstancedBucket = (params: {
      readonly name: string;
      readonly geometry: THREE.BufferGeometry;
      readonly material: THREE.MeshStandardMaterial;
      readonly items: ReadonlyArray<TransformSpec>;
      readonly qualityTier: "core" | "medium" | "high";
      readonly useAtlasRect?: boolean;
      readonly castShadow?: boolean;
    }): void => {
      if (params.items.length === 0) {
        params.geometry.dispose();
        return;
      }
      if (params.useAtlasRect) {
        const rectData = new Float32Array(params.items.length * 4);
        for (let i = 0; i < params.items.length; i += 1) {
          const r = params.items[i]!.atlasRect ?? [0, 0, 1, 1];
          rectData[i * 4 + 0] = r[0];
          rectData[i * 4 + 1] = r[1];
          rectData[i * 4 + 2] = r[2];
          rectData[i * 4 + 3] = r[3];
        }
        params.geometry.setAttribute("aAtlasRect", new THREE.InstancedBufferAttribute(rectData, 4));
      }
      this.ownedGeometries.push(params.geometry);

      const inst = new THREE.InstancedMesh(params.geometry, params.material, params.items.length);
      inst.name = params.name;
      inst.castShadow = params.castShadow ?? false;
      inst.receiveShadow = true;
      inst.frustumCulled = false;
      inst.userData.isRoadInfrastructure = true;

      const dummy = new THREE.Object3D();
      const color = new THREE.Color();
      for (let i = 0; i < params.items.length; i += 1) {
        const it = params.items[i]!;
        dummy.position.set(it.x, it.y, it.z);
        dummy.rotation.set(0, it.rotY, 0);
        dummy.scale.set(1, 1, 1);
        dummy.updateMatrix();
        inst.setMatrixAt(i, dummy.matrix);
        color.setHex(it.colorHex);
        inst.setColorAt(i, color);
      }
      inst.instanceMatrix.needsUpdate = true;
      if (inst.instanceColor) {
        inst.instanceColor.needsUpdate = true;
      }

      this.group.add(inst);
      this.buckets.push({ mesh: inst, qualityTier: params.qualityTier });
    };

    // 1. 自販機本体 + 発光ディスプレイ前面（ペアで medium 以上表示）+ リサイクルボックス（high のみ）
    const vendingBodyMat = new THREE.MeshStandardMaterial({
      name: "J4VendingBodyMat",
      color: 0xffffff,
      vertexColors: true,
      roughness: 0.34,
      metalness: 0.32,
      envMapIntensity: 0.85,
    });
    this.ownedMaterials.push(vendingBodyMat);
    buildInstancedBucket({
      name: "J4VendingMachineBodies",
      geometry: createVendingBodyGeometry(),
      material: vendingBodyMat,
      items: vendingBodies,
      qualityTier: "medium",
    });

    const vendingDisplayMat = new THREE.MeshStandardMaterial({
      name: "J4VendingDisplayMat",
      color: 0xffffff,
      map: textures.vendingDisplayAtlas,
      emissive: new THREE.Color(0xfffaf0),
      emissiveMap: textures.vendingDisplayAtlas,
      emissiveIntensity: this.computeVendingEmissiveIntensity(this.windowLightFactor),
      roughness: 0.18,
      metalness: 0.08,
      envMapIntensity: 1.1,
    });
    attachAtlasRectShader(vendingDisplayMat, "j4_instanced_street_prop_atlas_v1");
    this.vendingDisplayMat = vendingDisplayMat;
    this.ownedMaterials.push(vendingDisplayMat);
    buildInstancedBucket({
      name: "J4VendingMachineDisplays",
      geometry: new THREE.PlaneGeometry(0.96, 1.62),
      material: vendingDisplayMat,
      items: vendingDisplays,
      qualityTier: "medium",
      useAtlasRect: true,
    });

    const recycleBinMat = new THREE.MeshStandardMaterial({
      name: "J4VendingRecycleBinMat",
      color: 0xffffff,
      vertexColors: true,
      roughness: 0.48,
      metalness: 0.25,
    });
    this.ownedMaterials.push(recycleBinMat);
    buildInstancedBucket({
      name: "J4VendingRecycleBins",
      geometry: createVendingRecycleBinGeometry(),
      material: recycleBinMat,
      items: vendingBins,
      qualityTier: "high",
    });

    // 2. 歩行者用ガードパイプ（core: Low/Medium/High すべてで表示し道路安全シルエットを維持）
    const guardrailMat = new THREE.MeshStandardMaterial({
      name: "J4PedestrianGuardrailMat",
      color: 0xffffff,
      vertexColors: true,
      roughness: 0.36,
      metalness: 0.42,
      envMapIntensity: 0.8,
    });
    this.ownedMaterials.push(guardrailMat);
    buildInstancedBucket({
      name: "J4PedestrianGuardrails",
      geometry: createPedestrianGuardrailGeometry(),
      material: guardrailMat,
      items: guardrailModules,
      qualityTier: "core",
    });

    // 3. 道路標識 支柱 + 盤面（ペアで core: Low/Medium/High すべてで表示）
    const signPoleMat = new THREE.MeshStandardMaterial({
      name: "J4RoadSignPoleMat",
      color: 0xffffff,
      vertexColors: true,
      roughness: 0.38,
      metalness: 0.65,
      envMapIntensity: 0.9,
    });
    this.ownedMaterials.push(signPoleMat);
    buildInstancedBucket({
      name: "J4RoadSignPoles",
      geometry: createRoadSignPoleGeometry(),
      material: signPoleMat,
      items: roadSignPoles,
      qualityTier: "core",
    });

    const signFaceMat = new THREE.MeshStandardMaterial({
      name: "J4RoadSignFaceMat",
      color: 0xffffff,
      map: textures.roadSignAtlas,
      emissive: new THREE.Color(0xf8fafc),
      emissiveMap: textures.roadSignAtlas,
      emissiveIntensity: this.computeRoadSignEmissiveIntensity(this.windowLightFactor),
      alphaTest: 0.45,
      side: THREE.DoubleSide,
      roughness: 0.34,
      metalness: 0.08,
    });
    attachAtlasRectShader(signFaceMat, "j4_instanced_street_prop_atlas_v1");
    this.roadSignFaceMat = signFaceMat;
    this.ownedMaterials.push(signFaceMat);
    buildInstancedBucket({
      name: "J4RoadSignFaces",
      geometry: createRoadSignFaceGeometry(),
      material: signFaceMat,
      items: roadSignFaces,
      qualityTier: "core",
      useAtlasRect: true,
    });

    // 4. バス停（上屋シェルター＋電照パネル: high ペア / コンパクトポール＋時刻表: medium ペア）
    const busFrameMat = new THREE.MeshStandardMaterial({
      name: "J4BusStopFrameMat",
      color: 0xffffff,
      vertexColors: true,
      roughness: 0.38,
      metalness: 0.48,
      envMapIntensity: 0.9,
    });
    this.ownedMaterials.push(busFrameMat);

    const busPanelMat = new THREE.MeshStandardMaterial({
      name: "J4BusStopPanelMat",
      color: 0xffffff,
      map: textures.busStopPanelAtlas,
      emissive: new THREE.Color(0xfffbeb),
      emissiveMap: textures.busStopPanelAtlas,
      emissiveIntensity: this.computeBusPanelEmissiveIntensity(this.windowLightFactor),
      roughness: 0.24,
      metalness: 0.08,
    });
    attachAtlasRectShader(busPanelMat, "j4_instanced_street_prop_atlas_v1");
    this.busPanelMat = busPanelMat;
    this.ownedMaterials.push(busPanelMat);

    buildInstancedBucket({
      name: "J4BusShelterFrames",
      geometry: createBusShelterFrameGeometry(),
      material: busFrameMat,
      items: busShelterFrames,
      qualityTier: "high",
    });
    buildInstancedBucket({
      name: "J4BusShelterPanels",
      geometry: new THREE.PlaneGeometry(0.84, 1.12),
      material: busPanelMat,
      items: busShelterPanels,
      qualityTier: "high",
      useAtlasRect: true,
    });

    buildInstancedBucket({
      name: "J4BusStopPoles",
      geometry: createBusStopPoleGeometry(),
      material: busFrameMat,
      items: busStopPoles,
      qualityTier: "medium",
    });
    buildInstancedBucket({
      name: "J4BusStopPolePanels",
      geometry: new THREE.PlaneGeometry(0.38, 0.56),
      material: busPanelMat,
      items: busStopPolePanels,
      qualityTier: "medium",
      useAtlasRect: true,
    });

    this.applyQualityVisibility();

    const totalProps =
      vendingBodies.length +
      vendingBins.length +
      guardrailModules.length +
      roadSignPoles.length +
      busShelterFrames.length +
      busStopPoles.length;

    this.summary = JapaneseStreetPropsSummarySchema.parse({
      version: "1.0.0",
      seed,
      quality: this.quality,
      vendingMachineCount: vendingBodies.length,
      vendingRecycleBinCount: vendingBins.length,
      guardrailModuleCount: guardrailModules.length,
      roadSignCount: roadSignPoles.length,
      busShelterCount: busShelterFrames.length,
      busStopPoleCount: busStopPoles.length,
      totalProps,
      vendingVariantBreakdown,
      guardrailVariantBreakdown,
      roadSignVariantBreakdown,
      busStopBrandBreakdown,
      districtBreakdown,
      totalDrawCalls: this.buckets.length,
      visibleDrawCalls: this.countVisibleDrawCalls(),
    });
    return this.summary;
  }

  /**
   * 時間帯係数 (0.0=朝/昼, 0.35=夕景, 1.0=夜間) に合わせて自販機ディスプレイ・バス停電照・道路標識再帰反射の発光輝度を更新する。
   * 自販機は日本の実景通り日中も控えめな陳列窓内照明を持ち、夕景〜夜間に強く発光する。
   */
  public setWindowLightFactor(windowLightFactor: number): void {
    const clamped = THREE.MathUtils.clamp(
      Number.isFinite(windowLightFactor) ? windowLightFactor : 0,
      0,
      1,
    );
    this.windowLightFactor = clamped;
    if (this.vendingDisplayMat) {
      this.vendingDisplayMat.emissiveIntensity = this.computeVendingEmissiveIntensity(clamped);
    }
    if (this.busPanelMat) {
      this.busPanelMat.emissiveIntensity = this.computeBusPanelEmissiveIntensity(clamped);
    }
    if (this.roadSignFaceMat) {
      this.roadSignFaceMat.emissiveIntensity = this.computeRoadSignEmissiveIntensity(clamped);
    }
  }

  /**
   * 品質プリセット（High / Medium / Low）に応じて表示バケットを切り替える。
   * ペア構造のパーツ（本体＋表示面）は同一ティアへ揃え、片側非表示による浮遊を防ぐ。
   */
  public setGraphicsQuality(quality: GraphicsQuality): void {
    this.quality = quality;
    this.applyQualityVisibility();
    this.summary = {
      ...this.summary,
      quality,
      visibleDrawCalls: this.countVisibleDrawCalls(),
    };
  }

  public dispose(): void {
    this.clearMeshes();
  }

  private computeVendingEmissiveIntensity(factor: number): number {
    return Number(THREE.MathUtils.lerp(0.18, 1.65, factor).toFixed(4));
  }

  private computeBusPanelEmissiveIntensity(factor: number): number {
    return Number(THREE.MathUtils.lerp(0.08, 1.08, factor).toFixed(4));
  }

  private computeRoadSignEmissiveIntensity(factor: number): number {
    return Number(THREE.MathUtils.lerp(0.04, 0.24, factor).toFixed(4));
  }

  private applyQualityVisibility(): void {
    const isLow = this.quality === "low";
    const isMedium = this.quality === "medium";

    for (let i = 0; i < this.buckets.length; i += 1) {
      const bucket = this.buckets[i]!;
      let shouldShow = true;
      if (isLow) {
        shouldShow = bucket.qualityTier === "core";
      } else if (isMedium) {
        shouldShow = bucket.qualityTier === "core" || bucket.qualityTier === "medium";
      }
      bucket.mesh.visible = shouldShow;
      bucket.mesh.userData.hiddenByGraphicsQuality = !shouldShow;
    }
  }

  private countVisibleDrawCalls(): number {
    let count = 0;
    for (let i = 0; i < this.buckets.length; i += 1) {
      if (this.buckets[i]!.mesh.visible) {
        count += 1;
      }
    }
    return count;
  }

  private clearMeshes(): void {
    for (let i = 0; i < this.buckets.length; i += 1) {
      this.buckets[i]!.mesh.dispose();
    }
    this.buckets = [];
    this.group.clear();
    for (let i = 0; i < this.ownedGeometries.length; i += 1) {
      this.ownedGeometries[i]!.dispose();
    }
    this.ownedGeometries = [];
    for (let i = 0; i < this.ownedMaterials.length; i += 1) {
      this.ownedMaterials[i]!.dispose();
    }
    this.ownedMaterials = [];
    this.placements = [];
    this.vendingDisplayMat = null;
    this.roadSignFaceMat = null;
    this.busPanelMat = null;
  }
}
