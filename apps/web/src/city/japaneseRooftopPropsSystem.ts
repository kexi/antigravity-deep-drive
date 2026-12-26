import * as THREE from "three";
import { mergeGeometries } from "three/examples/jsm/utils/BufferGeometryUtils.js";
import { z } from "zod";
import { detectDriveArea } from "../openData/geoCoords";
import type { GraphicsQuality } from "../types";

/**
 * 日本の街並み J4「街路プロップ密度と屋上」— 屋上プロップ統合 InstancedMesh システム (`JapaneseRooftopPropsSystem`)。
 *
 * 【配置する屋上プロップ（表示専用・物理非変更・最大 5 ドローコール）】
 * 1. `RooftopHvacUnits` (`InstancedMesh`): 大型空調室外機・ツインファンチラー（防振架台＋排気ファンリング＋ルーバー）
 * 2. `RooftopWaterTanks` (`InstancedMesh`): 日本特有の FRP パネル式高架受水槽（H鋼架台4脚＋点検ハッチ＋梯子）
 * 3. `RooftopCoolingTowers` (`InstancedMesh`): 円筒型冷却塔（クーリングタワー：排気筒＋下部ルーバー）
 * 4. `RooftopAntennas` (`InstancedMesh`): 携帯基地局セクターアンテナマスト＆小型マイクロ波パラボラディッシュ
 * 5. `RooftopPenthouses` (`InstancedMesh`): エレベーター機械室・塔屋ペントハウス（既存塔屋のないフラットビル向け）
 *
 * すべてのジオメトリ原点を厳密に底面 `y = 0.000m` とし、各建物の実測フラット屋上高さ `roofTopY` へ密着配置する。
 * また、PLATEAU GLB ロード時のプロシージャルビル置換に連動する `setDistrictSuppression()` と、
 * ロード済み PLATEAU GLB の水平 `PlateauRooftop` 三角形（インセンター）へ直接屋上設備を載せるアドオン生成も提供する。
 */

export const DEFAULT_JAPANESE_ROOFTOP_SEED = 20261227;

export const RooftopShapeSchema = z.enum(["flat", "pitched", "dome", "spire", "landmark_custom"]);
export type RooftopShape = z.infer<typeof RooftopShapeSchema>;

export const RooftopBuildingTargetSchema = z.object({
  buildingId: z.string().min(1),
  source: z.enum(["core_procedural", "shibuya_streetscape", "greater_tokyo_outer", "plateau_glb"]),
  x: z.number().finite(),
  z: z.number().finite(),
  /** 屋上フラット面の厳密なワールド Y 座標 (m) */
  roofTopY: z.number().finite(),
  /** 屋上フラット面のローカル幅 (X 方向, m) */
  roofWidth: z.number().positive(),
  /** 屋上フラット面のローカル奥行 (Z 方向, m) */
  roofDepth: z.number().positive(),
  /** 建物の総高さ (m) */
  buildingHeight: z.number().positive(),
  rotY: z.number().finite().default(0),
  roofShape: RooftopShapeSchema.default("flat"),
  hasExistingCrown: z.boolean().default(false),
  hasCornerBeacons: z.boolean().default(false),
  hasCenterBeacon: z.boolean().default(false),
  usage: z.string().optional(),
});
export type RooftopBuildingTarget = z.infer<typeof RooftopBuildingTargetSchema>;

export const JapaneseRooftopPropsSummarySchema = z.object({
  version: z.literal("1.0.0"),
  seed: z.number().int(),
  quality: z.enum(["high", "medium", "low"]),
  candidateBuildingCount: z.number().int().min(0),
  eligibleBuildingCount: z.number().int().min(0),
  skippedBuildingCount: z.number().int().min(0),
  hvacUnitCount: z.number().int().min(0),
  waterTankCount: z.number().int().min(0),
  coolingTowerCount: z.number().int().min(0),
  antennaCount: z.number().int().min(0),
  penthouseCount: z.number().int().min(0),
  totalProps: z.number().int().min(0),
  sourceBreakdown: z.record(z.string(), z.number().int().min(0)),
  totalDrawCalls: z.number().int().min(0),
  visibleDrawCalls: z.number().int().min(0),
});
export type JapaneseRooftopPropsSummary = z.infer<typeof JapaneseRooftopPropsSummarySchema>;

export interface RooftopPropPlacementSample {
  readonly buildingId: string;
  readonly category: "hvac_unit" | "water_tank" | "cooling_tower" | "antenna" | "penthouse";
  readonly x: number;
  readonly y: number;
  readonly z: number;
  readonly roofTopY: number;
  readonly scaleXZ: number;
  readonly scaleY: number;
  readonly footprintRadius: number;
}

export interface RooftopPropsBuildOptions {
  readonly buildings: ReadonlyArray<RooftopBuildingTarget>;
  readonly seed?: number;
  readonly quality?: GraphicsQuality;
}

interface TrackedRooftopBucket {
  readonly mesh: THREE.InstancedMesh;
  readonly positionsXZ: ReadonlyArray<readonly [number, number]>;
  readonly origMatrices: ReadonlyArray<THREE.Matrix4>;
  readonly suppressedStates: Uint8Array;
  readonly qualityTier: "medium" | "high";
}

/** 特殊造形・専用 GLB・屋上公園/ヘリポートを持つランドマーク建築は汎用屋上設備の自動配置対象から除外する */
export const EXCLUDED_ROOFTOP_LANDMARK_IDS: ReadonlySet<string> = new Set([
  "13113-bldg-shibuya-stream",
  "13113-bldg-scramble-square",
  "13113-bldg-shibuya-hikarie",
  "13113-bldg-sakura-stage",
  "13113-bldg-shibuya-fukuras",
  "13113-bldg-miyashita-park",
  "13113-bldg-qfront-109",
  "13113-bldg-shibuya-parco",
  "13113-bldg-cerulean-tower",
  "13113-bldg-shibuya-mark-city",
  "gt-lm-tocho",
  "gt-lm-tokyo-tower",
  "gt-lm-skytree",
  "gt-lm-rainbow-bridge",
  "gt-lm-carrot-tower",
  "gt-lm-tokyo-dome",
  "gt-lm-fuji-tv",
]);

export const ROOFTOP_MIN_BUILDING_HEIGHT_M = 9.0;
export const ROOFTOP_MIN_ROOF_SPAN_M = 6.5;

/**
 * 建物が屋上プロップ配置対象として適格か判定する。
 * - フラット屋上 (`roofShape === "flat"`) のみ対象（勾配屋根・ドーム・尖塔・ランドマークは除外）
 * - 江ノ島エリアは除外
 * - 高さ 9.0m 以上、屋上幅・奥行ともに 6.5m 以上（狭小ペンシルビルでのはみ出し防止）
 */
export function isEligibleRooftopBuilding(target: RooftopBuildingTarget): boolean {
  const isExcludedLandmark = EXCLUDED_ROOFTOP_LANDMARK_IDS.has(target.buildingId);
  if (isExcludedLandmark) {
    return false;
  }
  const isFlatRoof = target.roofShape === "flat";
  if (!isFlatRoof) {
    return false;
  }
  const isEnoshima = detectDriveArea(target.x, target.z) === "enoshima";
  if (isEnoshima) {
    return false;
  }
  const isTallEnough = target.buildingHeight >= ROOFTOP_MIN_BUILDING_HEIGHT_M;
  const isWideEnough =
    target.roofWidth >= ROOFTOP_MIN_ROOF_SPAN_M && target.roofDepth >= ROOFTOP_MIN_ROOF_SPAN_M;
  return isTallEnough && isWideEnough;
}

function createRooftopRng(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = Math.imul(state ^ (state >>> 15), 1 | state);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function hashBuildingSeed(key: string, baseSeed: number): number {
  let h = (2166136261 ^ (baseSeed >>> 0)) >>> 0;
  for (let i = 0; i < key.length; i += 1) {
    h ^= key.charCodeAt(i);
    h = Math.imul(h, 16777619) >>> 0;
  }
  return h >>> 0;
}

function mergeRooftopColoredParts(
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
  const color = new THREE.Color();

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
    color.setHex(part.colorHex);
    const colors = new Float32Array(posAttr.count * 3);
    for (let v = 0; v < posAttr.count; v += 1) {
      colors[v * 3] = color.r;
      colors[v * 3 + 1] = color.g;
      colors[v * 3 + 2] = color.b;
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
    throw new Error("Failed to merge rooftop prop geometry parts");
  }
  merged.computeBoundingSphere();
  return merged;
}

/**
 * 1. 大型空調室外機・ツインファンチラー（底面 y = 0.000m 厳密接地、基準 W=2.3m × H=1.42m × D=1.15m）。
 */
function createRooftopHvacGeometry(): THREE.BufferGeometry {
  return mergeRooftopColoredParts([
    // 防振スチール架台ベース 2 本
    { geometry: new THREE.BoxGeometry(2.26, 0.14, 0.16), colorHex: 0x475569, ty: 0.07, tz: -0.44 },
    { geometry: new THREE.BoxGeometry(2.26, 0.14, 0.16), colorHex: 0x475569, ty: 0.07, tz: 0.44 },
    // 主チラー筐体
    { geometry: new THREE.BoxGeometry(2.24, 1.12, 1.1), colorHex: 0xe2e8f0, ty: 0.7 },
    // 前背面熱交換フィン・ルーバー帯
    { geometry: new THREE.BoxGeometry(1.96, 0.72, 1.13), colorHex: 0x64748b, ty: 0.7 },
    // 上部ツイン排気ファンシュラウド
    {
      geometry: new THREE.CylinderGeometry(0.4, 0.44, 0.18, 12),
      colorHex: 0x94a3b8,
      tx: -0.54,
      ty: 1.35,
    },
    {
      geometry: new THREE.CylinderGeometry(0.4, 0.44, 0.18, 12),
      colorHex: 0x94a3b8,
      tx: 0.54,
      ty: 1.35,
    },
    // ファン内部暗がり
    {
      geometry: new THREE.CylinderGeometry(0.32, 0.32, 0.04, 10),
      colorHex: 0x1e293b,
      tx: -0.54,
      ty: 1.43,
    },
    {
      geometry: new THREE.CylinderGeometry(0.32, 0.32, 0.04, 10),
      colorHex: 0x1e293b,
      tx: 0.54,
      ty: 1.43,
    },
  ]);
}

/**
 * 2. 日本の FRP パネル式高架受水槽（底面 y = 0.000m 厳密接地、基準 W=2.6m × H=2.95m × D=2.1m）。
 */
function createRooftopWaterTankGeometry(): THREE.BufferGeometry {
  return mergeRooftopColoredParts([
    // 鉄骨架台 4 脚
    {
      geometry: new THREE.BoxGeometry(0.16, 0.72, 0.16),
      colorHex: 0x475569,
      tx: -1.06,
      ty: 0.36,
      tz: -0.82,
    },
    {
      geometry: new THREE.BoxGeometry(0.16, 0.72, 0.16),
      colorHex: 0x475569,
      tx: 1.06,
      ty: 0.36,
      tz: -0.82,
    },
    {
      geometry: new THREE.BoxGeometry(0.16, 0.72, 0.16),
      colorHex: 0x475569,
      tx: -1.06,
      ty: 0.36,
      tz: 0.82,
    },
    {
      geometry: new THREE.BoxGeometry(0.16, 0.72, 0.16),
      colorHex: 0x475569,
      tx: 1.06,
      ty: 0.36,
      tz: 0.82,
    },
    // 架台水平受梁
    { geometry: new THREE.BoxGeometry(2.44, 0.14, 1.94), colorHex: 0x64748b, ty: 0.76 },
    // FRP パネルタンク本体（白ベースにして instanceColor でアイボリー・ペールブルー系を付与）
    { geometry: new THREE.BoxGeometry(2.54, 1.96, 2.04), colorHex: 0xf8fafc, ty: 1.81 },
    // パネル補強リブ帯
    { geometry: new THREE.BoxGeometry(2.6, 0.08, 2.1), colorHex: 0xcbd5e1, ty: 1.81 },
    // 上部マンホール点検ハッチ
    {
      geometry: new THREE.CylinderGeometry(0.32, 0.34, 0.16, 10),
      colorHex: 0x94a3b8,
      tx: 0.56,
      ty: 2.87,
      tz: 0.35,
    },
    // 側面点検梯子縦棒 2 本
    {
      geometry: new THREE.BoxGeometry(0.05, 2.7, 0.05),
      colorHex: 0x475569,
      tx: -1.32,
      ty: 1.38,
      tz: -0.22,
    },
    {
      geometry: new THREE.BoxGeometry(0.05, 2.7, 0.05),
      colorHex: 0x475569,
      tx: -1.32,
      ty: 1.38,
      tz: 0.22,
    },
  ]);
}

/**
 * 3. 円筒型大型冷却塔（クーリングタワー：底面 y = 0.000m 厳密接地、基準 直径 2.7m × 高さ 3.15m）。
 */
function createRooftopCoolingTowerGeometry(): THREE.BufferGeometry {
  return mergeRooftopColoredParts([
    // 下部水槽パン
    { geometry: new THREE.CylinderGeometry(1.36, 1.4, 0.55, 14), colorHex: 0x94a3b8, ty: 0.275 },
    // 中段吸気ルーバー暗帯
    { geometry: new THREE.CylinderGeometry(1.26, 1.32, 0.65, 14), colorHex: 0x334155, ty: 0.875 },
    // 上部 FRP ケーシング
    { geometry: new THREE.CylinderGeometry(1.34, 1.32, 1.25, 14), colorHex: 0xe2e8f0, ty: 1.825 },
    // 頂部排気ファンスタック
    { geometry: new THREE.CylinderGeometry(0.86, 0.98, 0.68, 12), colorHex: 0xcbd5e1, ty: 2.79 },
    // 排気口内部暗がり
    { geometry: new THREE.CylinderGeometry(0.76, 0.76, 0.06, 12), colorHex: 0x0f172a, ty: 3.12 },
  ]);
}

/**
 * 4. 携帯基地局セクターアンテナマスト＆マイクロ波パラボラ（底面 y = 0.000m 厳密接地、基準高さ 6.2m）。
 */
function createRooftopAntennaGeometry(): THREE.BufferGeometry {
  return mergeRooftopColoredParts([
    // 屋上コンクリート基礎パッド
    { geometry: new THREE.BoxGeometry(0.92, 0.24, 0.92), colorHex: 0x94a3b8, ty: 0.12 },
    // 鋼管主マスト（高さ 5.6m）
    { geometry: new THREE.CylinderGeometry(0.085, 0.125, 5.4, 8), colorHex: 0xdbe2ea, ty: 2.9 },
    // 避雷針スピア先端
    { geometry: new THREE.CylinderGeometry(0.018, 0.04, 0.95, 6), colorHex: 0x94a3b8, ty: 5.88 },
    // 上段 3 方向セクターアンテナ縦長パネル（携帯基地局の象徴的シルエット）
    {
      geometry: new THREE.BoxGeometry(0.22, 1.48, 0.14),
      colorHex: 0xf8fafc,
      tx: 0.34,
      ty: 4.72,
      tz: 0.0,
    },
    {
      geometry: new THREE.BoxGeometry(0.22, 1.48, 0.14),
      colorHex: 0xf8fafc,
      tx: -0.22,
      ty: 4.72,
      tz: 0.28,
      ry: 2.1,
    },
    {
      geometry: new THREE.BoxGeometry(0.22, 1.48, 0.14),
      colorHex: 0xf8fafc,
      tx: -0.22,
      ty: 4.72,
      tz: -0.28,
      ry: -2.1,
    },
    // セクター支持水平アーム
    { geometry: new THREE.BoxGeometry(0.72, 0.06, 0.06), colorHex: 0x64748b, ty: 4.95 },
    { geometry: new THREE.BoxGeometry(0.72, 0.06, 0.06), colorHex: 0x64748b, ty: 4.48 },
    // 中段マイクロ波小型パラボラディッシュ
    {
      geometry: new THREE.CylinderGeometry(0.46, 0.28, 0.22, 12),
      colorHex: 0xf1f5f9,
      rx: Math.PI * 0.5,
      tx: 0.32,
      ty: 3.25,
      tz: 0.22,
    },
  ]);
}

/**
 * 5. エレベーター機械室・塔屋ペントハウス（底面 y = 0.000m 厳密接地、基準 W=4.8m × H=3.35m × D=4.2m）。
 */
function createRooftopPenthouseGeometry(): THREE.BufferGeometry {
  return mergeRooftopColoredParts([
    // 塔屋コンクリート躯体
    { geometry: new THREE.BoxGeometry(4.6, 3.15, 4.0), colorHex: 0xd8dce2, ty: 1.575 },
    // 上部アルミ笠木パラペット
    { geometry: new THREE.BoxGeometry(4.84, 0.24, 4.24), colorHex: 0x64748b, ty: 3.24 },
    // 屋上点検用スチールドア（前面）
    {
      geometry: new THREE.BoxGeometry(0.95, 2.05, 0.08),
      colorHex: 0x475569,
      tx: -1.1,
      ty: 1.025,
      tz: 2.02,
    },
    // 側面換気ガラリルーバー
    {
      geometry: new THREE.BoxGeometry(1.6, 0.72, 0.08),
      colorHex: 0x334155,
      tx: 0.95,
      ty: 2.15,
      tz: 2.02,
    },
  ]);
}

const HVAC_TINT_PALETTE: ReadonlyArray<number> = [0xf1f5f9, 0xe2e8f0, 0xd6d3d1, 0xdbe4ee];
const TANK_TINT_PALETTE: ReadonlyArray<number> = [0xf5f2e8, 0xe8eff5, 0xe5e7eb, 0xdfe9f2];
const TOWER_TINT_PALETTE: ReadonlyArray<number> = [0xe2e8f0, 0xcbd5e1, 0xd6d3d1, 0xd8e2dc];
const PENTHOUSE_TINT_PALETTE: ReadonlyArray<number> = [0xd8dce2, 0xc8cfd8, 0xd4cfc7, 0xbec6d0];

export interface ExtractedGlbFlatRoofPad {
  readonly x: number;
  readonly y: number;
  readonly z: number;
  readonly inradius: number;
  readonly area: number;
}

/**
 * ロード済み PLATEAU GLB（`PlateauRooftop` マテリアル面）から水平フラット屋根の
 * 三角形インセンター（内接円中心・半径）を抽出する。
 *
 * Why 三角形インセンターを使うか:
 * L 字型・コの字型など凹多角形の PLATEAU 建物屋根では、バウンディングボックス中心が中庭の空中へ
 * 落ちるリスクがある。三角形の内接円は 100% 実在する水平屋根ポリゴン内部に含まれることが数学的に保証されるため、
 * はみ出しや宙浮きを構造的に防げる。勾配屋根（`PlateauPitchedRoof` や `normal.y <= 0.96`）は完全除外する。
 */
export function extractFlatRooftopPadsFromGlb(
  glbRoot: THREE.Object3D,
  options: {
    readonly minInradiusM?: number;
    readonly minRoofHeightM?: number;
    readonly cellSizeM?: number;
    readonly maxPads?: number;
  } = {},
): ExtractedGlbFlatRoofPad[] {
  const minInradius = options.minInradiusM ?? 2.35;
  const minRoofHeight = options.minRoofHeightM ?? 9.5;
  const cellSize = options.cellSizeM ?? 9.0;
  const maxPads = options.maxPads ?? 650;

  glbRoot.updateMatrixWorld(true);
  const rootInv = new THREE.Matrix4().copy(glbRoot.matrixWorld).invert();
  const toLocal = new THREE.Matrix4();

  const a = new THREE.Vector3();
  const b = new THREE.Vector3();
  const c = new THREE.Vector3();
  const ab = new THREE.Vector3();
  const ac = new THREE.Vector3();
  const cross = new THREE.Vector3();

  const occupiedCells = new Set<string>();
  const pads: ExtractedGlbFlatRoofPad[] = [];

  glbRoot.traverse((node) => {
    if (pads.length >= maxPads) {
      return;
    }
    const mesh = node as THREE.Mesh;
    if (!mesh.isMesh || !mesh.geometry) {
      return;
    }
    const nodeName = mesh.name || "";
    const parentName = mesh.parent?.name || "";
    const isLodLowOrProxy =
      nodeName.startsWith("PlateauMidTile_") ||
      nodeName.startsWith("PlateauProxyTile_") ||
      parentName.startsWith("PlateauMidTile_") ||
      parentName.startsWith("PlateauProxyTile_");
    if (isLodLowOrProxy) {
      return;
    }

    const mats = Array.isArray(mesh.material) ? mesh.material : [mesh.material];
    const hasFlatRoofMat = mats.some((m) => {
      const name = m?.name || "";
      return name.includes("PlateauRooftop") && !name.includes("Pitched");
    });
    if (!hasFlatRoofMat) {
      return;
    }

    const posAttr = mesh.geometry.getAttribute("position");
    if (!posAttr || posAttr.count < 3) {
      return;
    }

    toLocal.multiplyMatrices(rootInv, mesh.matrixWorld);
    const indexAttr = mesh.geometry.getIndex();
    const groups =
      mesh.geometry.groups.length > 0
        ? mesh.geometry.groups
        : [{ start: 0, count: indexAttr ? indexAttr.count : posAttr.count, materialIndex: 0 }];

    for (let gIdx = 0; gIdx < groups.length; gIdx += 1) {
      const grp = groups[gIdx]!;
      const mat = mats[grp.materialIndex ?? 0];
      const matName = mat?.name || "";
      const isFlatGroup = matName.includes("PlateauRooftop") && !matName.includes("Pitched");
      if (!isFlatGroup) {
        continue;
      }

      const end = grp.start + grp.count;
      for (let i = grp.start; i + 2 < end; i += 3) {
        if (pads.length >= maxPads) {
          return;
        }
        const i0 = indexAttr ? indexAttr.getX(i) : i;
        const i1 = indexAttr ? indexAttr.getX(i + 1) : i + 1;
        const i2 = indexAttr ? indexAttr.getX(i + 2) : i + 2;

        a.fromBufferAttribute(posAttr, i0).applyMatrix4(toLocal);
        b.fromBufferAttribute(posAttr, i1).applyMatrix4(toLocal);
        c.fromBufferAttribute(posAttr, i2).applyMatrix4(toLocal);

        const minY = Math.min(a.y, b.y, c.y);
        const maxY = Math.max(a.y, b.y, c.y);
        const isCoplanarFlat = maxY - minY <= 0.12 && minY >= minRoofHeight;
        if (!isCoplanarFlat) {
          continue;
        }

        ab.subVectors(b, a);
        ac.subVectors(c, a);
        cross.crossVectors(ab, ac);
        const doubleArea = cross.length();
        if (doubleArea < 16.0) {
          continue;
        }
        const ny = Math.abs(cross.y) / doubleArea;
        if (ny <= 0.96) {
          continue;
        }

        const lenA = b.distanceTo(c);
        const lenB = c.distanceTo(a);
        const lenC = a.distanceTo(b);
        const perim = lenA + lenB + lenC;
        if (perim <= 1e-4) {
          continue;
        }
        const inradius = doubleArea / perim;
        if (inradius < minInradius) {
          continue;
        }

        const ix = (lenA * a.x + lenB * b.x + lenC * c.x) / perim;
        const iy = (a.y + b.y + c.y) / 3;
        const iz = (lenA * a.z + lenB * b.z + lenC * c.z) / perim;

        const cellKey = `${Math.floor(ix / cellSize)}:${Math.floor(iz / cellSize)}`;
        if (occupiedCells.has(cellKey)) {
          continue;
        }
        occupiedCells.add(cellKey);
        pads.push({
          x: ix,
          y: iy,
          z: iz,
          inradius,
          area: doubleArea * 0.5,
        });
      }
    }
  });

  return pads;
}

export class JapaneseRooftopPropsSystem {
  public readonly group = new THREE.Group();

  private quality: GraphicsQuality = "high";
  private buckets: TrackedRooftopBucket[] = [];
  private ownedGeometries: THREE.BufferGeometry[] = [];
  private ownedMaterials: THREE.Material[] = [];
  private placements: RooftopPropPlacementSample[] = [];
  private plateauAddonGroups = new Map<string, THREE.Group>();

  private readonly suppressedBounds = new Map<
    string,
    { readonly minX: number; readonly maxX: number; readonly minZ: number; readonly maxZ: number }
  >();
  private readonly zeroScaleMatrix = new THREE.Matrix4().makeScale(0, 0, 0);

  private summary: JapaneseRooftopPropsSummary = JapaneseRooftopPropsSummarySchema.parse({
    version: "1.0.0",
    seed: DEFAULT_JAPANESE_ROOFTOP_SEED,
    quality: "high",
    candidateBuildingCount: 0,
    eligibleBuildingCount: 0,
    skippedBuildingCount: 0,
    hvacUnitCount: 0,
    waterTankCount: 0,
    coolingTowerCount: 0,
    antennaCount: 0,
    penthouseCount: 0,
    totalProps: 0,
    sourceBreakdown: {},
    totalDrawCalls: 0,
    visibleDrawCalls: 0,
  });

  constructor() {
    this.group.name = "JapaneseRooftopPropsSystem";
    this.group.userData.disableTransitionScaleY = true;
    this.group.userData.isLargeStructure = true;
    this.group.userData.extendedDrawDistanceM = 2600;
  }

  public getSummary(): JapaneseRooftopPropsSummary {
    return this.summary;
  }

  public getPlacements(): ReadonlyArray<RooftopPropPlacementSample> {
    return this.placements;
  }

  /**
   * 対象建築物群の屋上フラット面へ、空調室外機・高架受水槽・冷却塔・通信アンテナ・塔屋を
   * 最大 5 ドローコールの InstancedMesh バッチで密着配置する。
   */
  public build(options: RooftopPropsBuildOptions): JapaneseRooftopPropsSummary {
    this.clearMeshes();

    const seed = options.seed ?? DEFAULT_JAPANESE_ROOFTOP_SEED;
    this.quality = options.quality ?? "high";

    interface RooftopInstanceSpec {
      readonly x: number;
      readonly y: number;
      readonly z: number;
      readonly rotY: number;
      readonly sx: number;
      readonly sy: number;
      readonly sz: number;
      readonly colorHex: number;
    }

    const hvacSpecs: RooftopInstanceSpec[] = [];
    const tankSpecs: RooftopInstanceSpec[] = [];
    const towerSpecs: RooftopInstanceSpec[] = [];
    const antennaSpecs: RooftopInstanceSpec[] = [];
    const penthouseSpecs: RooftopInstanceSpec[] = [];

    const sourceBreakdown: Record<string, number> = {};
    let eligibleCount = 0;
    let skippedCount = 0;

    for (let i = 0; i < options.buildings.length; i += 1) {
      const b = RooftopBuildingTargetSchema.parse(options.buildings[i]);
      if (!isEligibleRooftopBuilding(b)) {
        skippedCount += 1;
        continue;
      }

      eligibleCount += 1;
      sourceBreakdown[b.source] = (sourceBreakdown[b.source] ?? 0) + 1;

      const rng = createRooftopRng(
        hashBuildingSeed(`${b.buildingId}:${Math.round(b.x)}:${Math.round(b.z)}`, seed),
      );
      const cosR = Math.cos(b.rotY);
      const sinR = Math.sin(b.rotY);

      // 屋上端縁（パラペット）から十分に内側の安全配置領域を算出（はみ出し・宙浮きを完全に防止）
      const minSpan = Math.min(b.roofWidth, b.roofDepth);
      const edgeInset = Math.max(1.2, Math.min(2.6, minSpan * 0.13));
      const safeHalfW = Math.max(0.5, b.roofWidth * 0.5 - edgeInset);
      const safeHalfD = Math.max(0.5, b.roofDepth * 0.5 - edgeInset);
      const placedCircles: Array<{ lx: number; lz: number; r: number }> = [];

      // 高層ビルの航空障害灯位置（中心または四隅）を予約領域として回避
      if (b.hasCenterBeacon) {
        placedCircles.push({ lx: 0, lz: 0, r: 1.8 });
      }
      if (b.hasCornerBeacons) {
        const cx = Math.max(0, b.roofWidth * 0.45);
        const cz = Math.max(0, b.roofDepth * 0.45);
        placedCircles.push(
          { lx: cx, lz: cz, r: 1.5 },
          { lx: -cx, lz: cz, r: 1.5 },
          { lx: cx, lz: -cz, r: 1.5 },
          { lx: -cx, lz: -cz, r: 1.5 },
        );
      }

      const tryReserveLocalSpot = (
        targetLx: number,
        targetLz: number,
        radius: number,
      ): { lx: number; lz: number; wx: number; wz: number } | null => {
        const maxLx = safeHalfW - radius;
        const maxLz = safeHalfD - radius;
        if (maxLx < 0 || maxLz < 0) {
          return null;
        }
        const lx = THREE.MathUtils.clamp(targetLx, -maxLx, maxLx);
        const lz = THREE.MathUtils.clamp(targetLz, -maxLz, maxLz);
        for (let k = 0; k < placedCircles.length; k += 1) {
          const prev = placedCircles[k]!;
          const minDist = prev.r + radius + 0.45;
          const dx = lx - prev.lx;
          const dz = lz - prev.lz;
          if (dx * dx + dz * dz < minDist * minDist) {
            return null;
          }
        }
        placedCircles.push({ lx, lz, r: radius });
        return {
          lx,
          lz,
          wx: b.x + lx * cosR + lz * sinR,
          wz: b.z - lx * sinR + lz * cosR,
        };
      };

      const findRandomSpot = (
        radius: number,
        attempts = 10,
      ): { lx: number; lz: number; wx: number; wz: number } | null => {
        const maxLx = safeHalfW - radius;
        const maxLz = safeHalfD - radius;
        if (maxLx < 0 || maxLz < 0) {
          return null;
        }
        for (let a = 0; a < attempts; a += 1) {
          const lx = (rng() * 2 - 1) * maxLx;
          const lz = (rng() * 2 - 1) * maxLz;
          const spot = tryReserveLocalSpot(lx, lz, radius);
          if (spot) {
            return spot;
          }
        }
        return null;
      };

      const isOuter = b.source === "greater_tokyo_outer";
      const isLargeRoof = b.roofWidth >= 18 && b.roofDepth >= 18;
      const isMidOrTall = b.buildingHeight >= 22;

      // 1. 塔屋ペントハウス（既存クラウンを持たないフラット屋上ビルへ 1 基）
      if (!b.hasExistingCrown && minSpan >= 10.5 && rng() < (isOuter ? 0.78 : 0.72)) {
        const pScaleXZ = THREE.MathUtils.clamp(minSpan / 18.0, 0.78, 1.48) * (0.9 + rng() * 0.22);
        const pScaleY = (isMidOrTall ? 1.05 : 0.85) * (0.88 + rng() * 0.28);
        const pRadius = 3.15 * pScaleXZ;
        const spot = findRandomSpot(pRadius, 8);
        if (spot) {
          const rotY = b.rotY + Math.floor(rng() * 4) * (Math.PI * 0.5);
          const tint = PENTHOUSE_TINT_PALETTE[Math.floor(rng() * PENTHOUSE_TINT_PALETTE.length)]!;
          penthouseSpecs.push({
            x: spot.wx,
            y: b.roofTopY,
            z: spot.wz,
            rotY,
            sx: pScaleXZ,
            sy: pScaleY,
            sz: pScaleXZ,
            colorHex: tint,
          });
          this.placements.push({
            buildingId: b.buildingId,
            category: "penthouse",
            x: spot.wx,
            y: b.roofTopY,
            z: spot.wz,
            roofTopY: b.roofTopY,
            scaleXZ: pScaleXZ,
            scaleY: pScaleY,
            footprintRadius: pRadius,
          });
        }
      }

      // 2. 空調室外機・チラーユニット（大屋根なら 2〜4 基、中小屋根なら 1〜2 基）
      const hvacCount = isLargeRoof
        ? isOuter
          ? 2 + Math.floor(rng() * 2)
          : 2 + Math.floor(rng() * 3)
        : 1 + (rng() < 0.55 ? 1 : 0);
      for (let h = 0; h < hvacCount; h += 1) {
        const hScaleXZ = (isLargeRoof ? 1.05 : 0.86) * (0.85 + rng() * 0.35);
        const hScaleY = 0.88 + rng() * 0.3;
        const hRadius = 1.32 * hScaleXZ;
        const spot = findRandomSpot(hRadius, 10);
        if (!spot) {
          continue;
        }
        const rotY = b.rotY + (rng() < 0.5 ? 0 : Math.PI * 0.5);
        const tint = HVAC_TINT_PALETTE[Math.floor(rng() * HVAC_TINT_PALETTE.length)]!;
        hvacSpecs.push({
          x: spot.wx,
          y: b.roofTopY,
          z: spot.wz,
          rotY,
          sx: hScaleXZ,
          sy: hScaleY,
          sz: hScaleXZ,
          colorHex: tint,
        });
        this.placements.push({
          buildingId: b.buildingId,
          category: "hvac_unit",
          x: spot.wx,
          y: b.roofTopY,
          z: spot.wz,
          roofTopY: b.roofTopY,
          scaleXZ: hScaleXZ,
          scaleY: hScaleY,
          footprintRadius: hRadius,
        });
      }

      // 3. 高架受水槽（FRP 給水タンク）または大型円筒冷却塔
      const shouldAddTank = minSpan >= 8.5 && rng() < (isMidOrTall ? 0.68 : 0.58);
      if (shouldAddTank) {
        const useCoolingTower = b.buildingHeight >= 45 && isLargeRoof && rng() < 0.58;
        if (useCoolingTower) {
          const ctCount = b.roofWidth >= 32 && b.roofDepth >= 32 && rng() < 0.5 ? 2 : 1;
          for (let c = 0; c < ctCount; c += 1) {
            const cScale = 0.9 + rng() * 0.42;
            const cRadius = 1.5 * cScale;
            const spot = findRandomSpot(cRadius, 10);
            if (!spot) {
              continue;
            }
            const tint = TOWER_TINT_PALETTE[Math.floor(rng() * TOWER_TINT_PALETTE.length)]!;
            towerSpecs.push({
              x: spot.wx,
              y: b.roofTopY,
              z: spot.wz,
              rotY: b.rotY + rng() * Math.PI * 2,
              sx: cScale,
              sy: cScale * (0.9 + rng() * 0.25),
              sz: cScale,
              colorHex: tint,
            });
            this.placements.push({
              buildingId: b.buildingId,
              category: "cooling_tower",
              x: spot.wx,
              y: b.roofTopY,
              z: spot.wz,
              roofTopY: b.roofTopY,
              scaleXZ: cScale,
              scaleY: cScale,
              footprintRadius: cRadius,
            });
          }
        } else {
          const tScale = THREE.MathUtils.clamp(minSpan / 18.0, 0.72, 1.32) * (0.88 + rng() * 0.24);
          const tRadius = 1.72 * tScale;
          const spot = findRandomSpot(tRadius, 10);
          if (spot) {
            const rotY = b.rotY + Math.floor(rng() * 4) * (Math.PI * 0.5);
            const tint = TANK_TINT_PALETTE[Math.floor(rng() * TANK_TINT_PALETTE.length)]!;
            tankSpecs.push({
              x: spot.wx,
              y: b.roofTopY,
              z: spot.wz,
              rotY,
              sx: tScale,
              sy: tScale * (0.92 + rng() * 0.2),
              sz: tScale,
              colorHex: tint,
            });
            this.placements.push({
              buildingId: b.buildingId,
              category: "water_tank",
              x: spot.wx,
              y: b.roofTopY,
              z: spot.wz,
              roofTopY: b.roofTopY,
              scaleXZ: tScale,
              scaleY: tScale,
              footprintRadius: tRadius,
            });
          }
        }
      }

      // 4. 屋上通信アンテナマスト＆パラボラ（スカイラインの輪郭強調に効果的）
      const antennaProb = b.buildingHeight >= 40 ? 0.76 : 0.48;
      if (rng() < antennaProb) {
        const antCount = isLargeRoof && b.buildingHeight >= 55 && rng() < 0.45 ? 2 : 1;
        for (let k = 0; k < antCount; k += 1) {
          const aScaleY = (b.buildingHeight >= 70 ? 1.15 : 0.88) * (0.84 + rng() * 0.42);
          const aScaleXZ = 0.88 + rng() * 0.28;
          const aRadius = 0.82 * aScaleXZ;
          const spot = findRandomSpot(aRadius, 10);
          if (!spot) {
            continue;
          }
          antennaSpecs.push({
            x: spot.wx,
            y: b.roofTopY,
            z: spot.wz,
            rotY: b.rotY + rng() * Math.PI * 2,
            sx: aScaleXZ,
            sy: aScaleY,
            sz: aScaleXZ,
            colorHex: 0xffffff,
          });
          this.placements.push({
            buildingId: b.buildingId,
            category: "antenna",
            x: spot.wx,
            y: b.roofTopY,
            z: spot.wz,
            roofTopY: b.roofTopY,
            scaleXZ: aScaleXZ,
            scaleY: aScaleY,
            footprintRadius: aRadius,
          });
        }
      }
    }

    const baseRoofPropMat = new THREE.MeshStandardMaterial({
      name: "J4RooftopEquipmentMat",
      color: 0xffffff,
      vertexColors: true,
      roughness: 0.56,
      metalness: 0.34,
      envMapIntensity: 0.78,
    });
    this.ownedMaterials.push(baseRoofPropMat);

    const buildBucket = (params: {
      readonly name: string;
      readonly geometry: THREE.BufferGeometry;
      readonly items: ReadonlyArray<RooftopInstanceSpec>;
      readonly qualityTier: "medium" | "high";
    }): void => {
      if (params.items.length === 0) {
        params.geometry.dispose();
        return;
      }
      this.ownedGeometries.push(params.geometry);
      const inst = new THREE.InstancedMesh(params.geometry, baseRoofPropMat, params.items.length);
      inst.name = params.name;
      inst.castShadow = false;
      inst.receiveShadow = true;
      inst.frustumCulled = false;

      const dummy = new THREE.Object3D();
      const color = new THREE.Color();
      const positionsXZ: Array<readonly [number, number]> = [];
      const origMatrices: THREE.Matrix4[] = [];

      for (let i = 0; i < params.items.length; i += 1) {
        const it = params.items[i]!;
        dummy.position.set(it.x, it.y, it.z);
        dummy.rotation.set(0, it.rotY, 0);
        dummy.scale.set(it.sx, it.sy, it.sz);
        dummy.updateMatrix();
        inst.setMatrixAt(i, dummy.matrix);
        origMatrices.push(dummy.matrix.clone());
        positionsXZ.push([it.x, it.z]);
        color.setHex(it.colorHex);
        inst.setColorAt(i, color);
      }
      inst.instanceMatrix.needsUpdate = true;
      if (inst.instanceColor) {
        inst.instanceColor.needsUpdate = true;
      }
      this.group.add(inst);
      this.buckets.push({
        mesh: inst,
        positionsXZ,
        origMatrices,
        suppressedStates: new Uint8Array(params.items.length),
        qualityTier: params.qualityTier,
      });
    };

    buildBucket({
      name: "RooftopPenthouses",
      geometry: createRooftopPenthouseGeometry(),
      items: penthouseSpecs,
      qualityTier: "medium",
    });
    buildBucket({
      name: "RooftopHvacUnits",
      geometry: createRooftopHvacGeometry(),
      items: hvacSpecs,
      qualityTier: "medium",
    });
    buildBucket({
      name: "RooftopAntennas",
      geometry: createRooftopAntennaGeometry(),
      items: antennaSpecs,
      qualityTier: "medium",
    });
    buildBucket({
      name: "RooftopWaterTanks",
      geometry: createRooftopWaterTankGeometry(),
      items: tankSpecs,
      qualityTier: "high",
    });
    buildBucket({
      name: "RooftopCoolingTowers",
      geometry: createRooftopCoolingTowerGeometry(),
      items: towerSpecs,
      qualityTier: "high",
    });

    this.applyQualityVisibility();
    this.recomputeSuppressionMatrices();

    const totalProps =
      hvacSpecs.length +
      tankSpecs.length +
      towerSpecs.length +
      antennaSpecs.length +
      penthouseSpecs.length;

    this.summary = JapaneseRooftopPropsSummarySchema.parse({
      version: "1.0.0",
      seed,
      quality: this.quality,
      candidateBuildingCount: options.buildings.length,
      eligibleBuildingCount: eligibleCount,
      skippedBuildingCount: skippedCount,
      hvacUnitCount: hvacSpecs.length,
      waterTankCount: tankSpecs.length,
      coolingTowerCount: towerSpecs.length,
      antennaCount: antennaSpecs.length,
      penthouseCount: penthouseSpecs.length,
      totalProps,
      sourceBreakdown,
      totalDrawCalls: this.buckets.length,
      visibleDrawCalls: this.countVisibleDrawCalls(),
    });
    return this.summary;
  }

  /**
   * ロード済み PLATEAU 地区 GLB のフラット屋上（`PlateauRooftop` 水平三角形インセンター）へ
   * 屋上プロップ（空調室外機・受水槽・冷却塔・アンテナ）の InstancedMesh アドオンを構築して子ノードへ装着する。
   * GLB 自体が解放・非表示化された際に自動追従し、宙浮きを構造的に防ぐ。
   */
  public attachPlateauGlbRooftopProps(
    districtId: string,
    glbModel: THREE.Object3D,
    seed = DEFAULT_JAPANESE_ROOFTOP_SEED,
  ): { readonly placedCount: number; readonly drawCalls: number } {
    const existing = this.plateauAddonGroups.get(districtId);
    if (existing) {
      existing.parent?.remove(existing);
      this.disposeAddonGroup(existing);
      this.plateauAddonGroups.delete(districtId);
    }

    const pads = extractFlatRooftopPadsFromGlb(glbModel);
    if (pads.length === 0) {
      return { placedCount: 0, drawCalls: 0 };
    }

    const rng = createRooftopRng(hashBuildingSeed(`plateau-glb-${districtId}`, seed));
    const hvacItems: Array<{
      x: number;
      y: number;
      z: number;
      rotY: number;
      s: number;
      hex: number;
    }> = [];
    const tankItems: Array<{
      x: number;
      y: number;
      z: number;
      rotY: number;
      s: number;
      hex: number;
    }> = [];
    const towerItems: Array<{
      x: number;
      y: number;
      z: number;
      rotY: number;
      s: number;
      hex: number;
    }> = [];
    const antennaItems: Array<{
      x: number;
      y: number;
      z: number;
      rotY: number;
      s: number;
      hex: number;
    }> = [];

    for (let i = 0; i < pads.length; i += 1) {
      const pad = pads[i]!;
      const roll = rng();
      const rotY = Math.floor(rng() * 4) * (Math.PI * 0.5);
      if (roll < 0.45) {
        const s = THREE.MathUtils.clamp((pad.inradius * 0.68) / 1.32, 0.72, 1.35);
        hvacItems.push({
          x: pad.x,
          y: pad.y,
          z: pad.z,
          rotY,
          s,
          hex: HVAC_TINT_PALETTE[Math.floor(rng() * HVAC_TINT_PALETTE.length)]!,
        });
      } else if (roll < 0.68) {
        const s = THREE.MathUtils.clamp((pad.inradius * 0.68) / 1.72, 0.68, 1.2);
        tankItems.push({
          x: pad.x,
          y: pad.y,
          z: pad.z,
          rotY,
          s,
          hex: TANK_TINT_PALETTE[Math.floor(rng() * TANK_TINT_PALETTE.length)]!,
        });
      } else if (roll < 0.84 && pad.y >= 32) {
        const s = THREE.MathUtils.clamp((pad.inradius * 0.68) / 1.5, 0.75, 1.25);
        towerItems.push({
          x: pad.x,
          y: pad.y,
          z: pad.z,
          rotY,
          s,
          hex: TOWER_TINT_PALETTE[Math.floor(rng() * TOWER_TINT_PALETTE.length)]!,
        });
      } else {
        const s = 0.85 + rng() * 0.35;
        antennaItems.push({
          x: pad.x,
          y: pad.y,
          z: pad.z,
          rotY: rng() * Math.PI * 2,
          s,
          hex: 0xffffff,
        });
      }
    }

    const addonGroup = new THREE.Group();
    addonGroup.name = `PlateauGlbRooftopProps_${districtId}`;
    const mat = new THREE.MeshStandardMaterial({
      name: `J4PlateauRooftopMat_${districtId}`,
      color: 0xffffff,
      vertexColors: true,
      roughness: 0.56,
      metalness: 0.34,
      envMapIntensity: 0.78,
    });
    addonGroup.userData.ownedMaterial = mat;

    const addAddonBucket = (
      name: string,
      geo: THREE.BufferGeometry,
      items: ReadonlyArray<{
        x: number;
        y: number;
        z: number;
        rotY: number;
        s: number;
        hex: number;
      }>,
      qualityTier: "medium" | "high",
    ): number => {
      if (items.length === 0) {
        geo.dispose();
        return 0;
      }
      const inst = new THREE.InstancedMesh(geo, mat, items.length);
      inst.name = name;
      inst.castShadow = false;
      inst.receiveShadow = true;
      inst.frustumCulled = false;
      inst.userData.rooftopQualityTier = qualityTier;
      const dummy = new THREE.Object3D();
      const color = new THREE.Color();
      for (let i = 0; i < items.length; i += 1) {
        const it = items[i]!;
        dummy.position.set(it.x, it.y, it.z);
        dummy.rotation.set(0, it.rotY, 0);
        dummy.scale.setScalar(it.s);
        dummy.updateMatrix();
        inst.setMatrixAt(i, dummy.matrix);
        color.setHex(it.hex);
        inst.setColorAt(i, color);
      }
      inst.instanceMatrix.needsUpdate = true;
      if (inst.instanceColor) {
        inst.instanceColor.needsUpdate = true;
      }
      addonGroup.add(inst);
      return 1;
    };

    let drawCalls = 0;
    drawCalls += addAddonBucket(
      "PlateauRooftopHvac",
      createRooftopHvacGeometry(),
      hvacItems,
      "medium",
    );
    drawCalls += addAddonBucket(
      "PlateauRooftopAntennas",
      createRooftopAntennaGeometry(),
      antennaItems,
      "medium",
    );
    drawCalls += addAddonBucket(
      "PlateauRooftopTanks",
      createRooftopWaterTankGeometry(),
      tankItems,
      "high",
    );
    drawCalls += addAddonBucket(
      "PlateauRooftopTowers",
      createRooftopCoolingTowerGeometry(),
      towerItems,
      "high",
    );

    this.applyQualityToAddonGroup(addonGroup);
    glbModel.add(addonGroup);
    this.plateauAddonGroups.set(districtId, addonGroup);

    return {
      placedCount: hvacItems.length + tankItems.length + towerItems.length + antennaItems.length,
      drawCalls,
    };
  }

  public removePlateauGlbRooftopProps(districtId: string): void {
    const existing = this.plateauAddonGroups.get(districtId);
    if (!existing) {
      return;
    }
    existing.parent?.remove(existing);
    this.disposeAddonGroup(existing);
    this.plateauAddonGroups.delete(districtId);
  }

  /**
   * 品質プリセット（High / Medium / Low）に応じて屋上プロップの表示を切り替える。
   * - high: 全 5 バッチ表示
   * - medium: 塔屋ペントハウス・大型空調室外機・通信アンテナの 3 バッチ表示（受水槽・冷却塔省略）
   * - low: 全非表示（0 ドローコール）
   */
  public setGraphicsQuality(quality: GraphicsQuality): void {
    this.quality = quality;
    this.applyQualityVisibility();
    for (const addon of this.plateauAddonGroups.values()) {
      this.applyQualityToAddonGroup(addon);
    }
    this.summary = {
      ...this.summary,
      quality,
      visibleDrawCalls: this.countVisibleDrawCalls(),
    };
  }

  /**
   * PLATEAU 地区 GLB がロードされて対応範囲のプロシージャル建物を非表示にする際、
   * 該当範囲の屋上プロップを差分 zero-scale 抑止して宙浮きを防止する。
   */
  public setDistrictSuppression(
    districtId: string,
    bounds: {
      readonly minX: number;
      readonly maxX: number;
      readonly minZ: number;
      readonly maxZ: number;
    } | null,
  ): void {
    if (bounds) {
      this.suppressedBounds.set(districtId, bounds);
    } else {
      this.suppressedBounds.delete(districtId);
    }
    this.recomputeSuppressionMatrices();
  }

  public dispose(): void {
    this.clearMeshes();
    for (const addon of this.plateauAddonGroups.values()) {
      addon.parent?.remove(addon);
      this.disposeAddonGroup(addon);
    }
    this.plateauAddonGroups.clear();
    this.suppressedBounds.clear();
  }

  private disposeAddonGroup(addonGroup: THREE.Group): void {
    addonGroup.traverse((child) => {
      const inst = child as THREE.InstancedMesh;
      if (inst.isInstancedMesh) {
        inst.geometry.dispose();
        inst.dispose();
      }
    });
    const mat = addonGroup.userData.ownedMaterial as THREE.Material | undefined;
    if (mat) {
      mat.dispose();
    }
    addonGroup.clear();
  }

  private isSuppressedAt(x: number, z: number): boolean {
    for (const b of this.suppressedBounds.values()) {
      if (x >= b.minX - 15 && x <= b.maxX + 15 && z >= b.minZ - 15 && z <= b.maxZ + 15) {
        return true;
      }
    }
    return false;
  }

  private recomputeSuppressionMatrices(): void {
    for (let bIdx = 0; bIdx < this.buckets.length; bIdx += 1) {
      const bucket = this.buckets[bIdx]!;
      let changed = false;
      for (let i = 0; i < bucket.positionsXZ.length; i += 1) {
        const [px, pz] = bucket.positionsXZ[i]!;
        const nextState = this.isSuppressedAt(px, pz) ? 1 : 0;
        if (bucket.suppressedStates[i] === nextState) {
          continue;
        }
        bucket.suppressedStates[i] = nextState;
        bucket.mesh.setMatrixAt(
          i,
          nextState === 1 ? this.zeroScaleMatrix : bucket.origMatrices[i]!,
        );
        changed = true;
      }
      if (changed) {
        bucket.mesh.instanceMatrix.needsUpdate = true;
      }
    }
  }

  private applyQualityVisibility(): void {
    const isLow = this.quality === "low";
    const isMedium = this.quality === "medium";

    this.group.visible = !isLow;
    this.group.userData.hiddenByGraphicsQuality = isLow;

    for (let i = 0; i < this.buckets.length; i += 1) {
      const bucket = this.buckets[i]!;
      const shouldShow = !isLow && (!isMedium || bucket.qualityTier === "medium");
      bucket.mesh.visible = shouldShow;
      bucket.mesh.userData.hiddenByGraphicsQuality = !shouldShow;
    }
  }

  private applyQualityToAddonGroup(addonGroup: THREE.Group): void {
    const isLow = this.quality === "low";
    const isMedium = this.quality === "medium";
    addonGroup.visible = !isLow;
    addonGroup.userData.hiddenByGraphicsQuality = isLow;
    for (let i = 0; i < addonGroup.children.length; i += 1) {
      const child = addonGroup.children[i]!;
      const tier = child.userData.rooftopQualityTier as "medium" | "high" | undefined;
      const shouldShow = !isLow && (!isMedium || tier === "medium");
      child.visible = shouldShow;
      child.userData.hiddenByGraphicsQuality = !shouldShow;
    }
  }

  private countVisibleDrawCalls(): number {
    if (!this.group.visible) {
      return 0;
    }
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
  }
}
