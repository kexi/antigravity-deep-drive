import * as THREE from "three";
import { z } from "zod";

/**
 * 日本の街並み J4「街路樹の個体差」決定論的シード乱数プロファイル生成モジュール。
 *
 * 並木道の街路樹がすべて均一なサイズ・色味のコピーに見えないよう、
 * ワールド座標とシードから樹冠サイズ（高さ・横幅 X/Z の自然な楕円比）・回転・微細傾き・
 * 樹種ごとの葉色揺らぎ（色相・彩度・明度）を決定論的に算出する。
 *
 * Why not 個別マテリアルを木ごとにクローンしないか:
 * 樹木数分マテリアルを複製するとドローコールとシェーダーコンパイルが激増するため、
 * - `TokyoStationMap` のイチョウ並木は `GinkgoFoliageMaterial` の共有シェーダー（ワールド原点ハッシュ）で色揺らぎを描画し、
 * - `UrbanStreetscapeSystem` の多樹種 `InstancedMesh`（ケヤキ・サクラ・イチョウ）は `instanceColor` で GPU インスタンシング描画する。
 * いずれも既存の階層型風揺れ頂点シェーダーを一切破壊せず、ドローコール増ゼロで個体差を実現する。
 */

export const DEFAULT_STREET_TREE_VARIATION_SEED = 20261227;

export const StreetTreeSpeciesSchema = z.enum(["ginkgo", "zelkova", "sakura"]);
export type StreetTreeSpecies = z.infer<typeof StreetTreeSpeciesSchema>;

export const StreetTreeVariationSchema = z.object({
  seed: z.number().int(),
  species: StreetTreeSpeciesSchema,
  heightScale: z.number().min(0.6).max(1.5),
  crownScaleX: z.number().min(0.6).max(1.5),
  crownScaleZ: z.number().min(0.6).max(1.5),
  rotationY: z.number().finite(),
  leanXRad: z.number().min(-0.08).max(0.08),
  leanZRad: z.number().min(-0.08).max(0.08),
  /** 葉色シフト (-1..+1): イチョウなら若黄緑(-1)〜黄金(0)〜深琥珀(+1) */
  foliageHueShift: z.number().min(-1).max(1),
  /** 葉の彩度倍率 */
  foliageSatMult: z.number().min(0.75).max(1.25),
  /** 葉の明度倍率 */
  foliageValMult: z.number().min(0.75).max(1.25),
  /** InstancedMesh.setColorAt 向けの乗算 RGB (0xRRGGBB) */
  foliageTintHex: z.number().int().min(0).max(0xffffff),
});
export type StreetTreeVariation = z.infer<typeof StreetTreeVariationSchema>;

export interface StreetTreeVariationRanges {
  readonly heightScaleMin: number;
  readonly heightScaleMax: number;
  readonly crownWidthScaleMin: number;
  readonly crownWidthScaleMax: number;
  readonly crownOvalityMax: number;
  readonly maxLeanRad: number;
  readonly satMultRange: readonly [number, number];
  readonly valMultRange: readonly [number, number];
}

export const STREET_TREE_VARIATION_RANGES: Readonly<
  Record<StreetTreeSpecies, StreetTreeVariationRanges>
> = {
  ginkgo: {
    heightScaleMin: 0.84,
    heightScaleMax: 1.22,
    crownWidthScaleMin: 0.82,
    crownWidthScaleMax: 1.26,
    crownOvalityMax: 0.08,
    maxLeanRad: 0.032,
    satMultRange: [0.88, 1.14],
    valMultRange: [0.85, 1.15],
  },
  zelkova: {
    heightScaleMin: 0.86,
    heightScaleMax: 1.2,
    crownWidthScaleMin: 0.84,
    crownWidthScaleMax: 1.24,
    crownOvalityMax: 0.09,
    maxLeanRad: 0.035,
    satMultRange: [0.86, 1.15],
    valMultRange: [0.84, 1.14],
  },
  sakura: {
    heightScaleMin: 0.85,
    heightScaleMax: 1.18,
    crownWidthScaleMin: 0.84,
    crownWidthScaleMax: 1.25,
    crownOvalityMax: 0.1,
    maxLeanRad: 0.04,
    satMultRange: [0.88, 1.12],
    valMultRange: [0.88, 1.12],
  },
};

function createTreeRng(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = Math.imul(state ^ (state >>> 15), 1 | state);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function hashTreeCoordSeed(
  x: number,
  z: number,
  index: number,
  species: StreetTreeSpecies,
  baseSeed: number,
): number {
  const key = `${species}:${Math.round(x * 2)}:${Math.round(z * 2)}:${index}`;
  let h = (2166136261 ^ (baseSeed >>> 0)) >>> 0;
  for (let i = 0; i < key.length; i += 1) {
    h ^= key.charCodeAt(i);
    h = Math.imul(h, 16777619) >>> 0;
  }
  return h >>> 0;
}

/**
 * 樹種別の色揺らぎ乗算ティントカラー (0xRRGGBB) を算出する。
 * `InstancedMesh.setColorAt` はベースマテリアル色へ乗算されるため、1.0 近傍の自然な色味変調を返す。
 */
function computeSpeciesTintHex(
  species: StreetTreeSpecies,
  hueShift: number,
  satMult: number,
  valMult: number,
): number {
  const color = new THREE.Color(1, 1, 1);

  if (species === "ginkgo") {
    // 若黄緑(-1) <-> 黄金(0) <-> 暖琥珀(+1) の自然な黄葉グラデーション
    const r = hueShift >= 0 ? 1.0 + hueShift * 0.1 : 1.0 + hueShift * 0.14;
    const g = hueShift >= 0 ? 1.0 - hueShift * 0.16 : 1.0 - hueShift * 0.08;
    const b = hueShift >= 0 ? 1.0 - hueShift * 0.22 : 1.0 - hueShift * 0.05;
    color.setRGB(r, g, b);
  } else if (species === "zelkova") {
    // 深い常緑(-1) <-> 標準ケヤキ緑(0) <-> 晩秋の黄緑〜黄葉混じり(+1)
    const r = hueShift >= 0 ? 1.0 + hueShift * 0.24 : 1.0 + hueShift * 0.12;
    const g = hueShift >= 0 ? 1.0 + hueShift * 0.04 : 1.0 + hueShift * 0.04;
    const b = hueShift >= 0 ? 1.0 - hueShift * 0.2 : 1.0 + hueShift * 0.06;
    color.setRGB(r, g, b);
  } else {
    // 淡白桜(-1) <-> 標準ソメイヨシノ(0) <-> 濃桃桜(+1)
    const r = 1.0 + hueShift * 0.06;
    const g = 1.0 - hueShift * 0.09;
    const b = 1.0 - hueShift * 0.04;
    color.setRGB(r, g, b);
  }

  // 彩度・明度変調を安全レンジへクランプ
  const luma = color.r * 0.299 + color.g * 0.587 + color.b * 0.114;
  color.r = THREE.MathUtils.clamp((luma + (color.r - luma) * satMult) * valMult, 0.55, 1.25);
  color.g = THREE.MathUtils.clamp((luma + (color.g - luma) * satMult) * valMult, 0.55, 1.25);
  color.b = THREE.MathUtils.clamp((luma + (color.b - luma) * satMult) * valMult, 0.55, 1.25);
  // getHex は [0, 1] を想定するため 1.0 基準へ安全正規化（最大チャンネルが 1.0 を超える場合のみ比率維持で収める）
  const maxCh = Math.max(color.r, color.g, color.b, 1.0);
  color.setRGB(color.r / maxCh, color.g / maxCh, color.b / maxCh);
  return color.getHex();
}

/**
 * 座標・インデックス・樹種・シードから街路樹 1 本ごとの個体差プロファイルを決定論的に生成する。
 */
export function resolveStreetTreeVariation(params: {
  readonly x: number;
  readonly z: number;
  readonly index?: number;
  readonly species?: StreetTreeSpecies;
  readonly seed?: number;
}): StreetTreeVariation {
  const species = params.species ?? "ginkgo";
  const baseSeed = params.seed ?? DEFAULT_STREET_TREE_VARIATION_SEED;
  const index = params.index ?? 0;
  const ranges = STREET_TREE_VARIATION_RANGES[species];

  const treeSeed = hashTreeCoordSeed(params.x, params.z, index, species, baseSeed);
  const rng = createTreeRng(treeSeed);

  // 三角分布寄りの 2 乱数平均で極端な大木・小木が並びすぎるのを抑えつつ十分な幅を出す
  const hUnit = (rng() + rng()) * 0.5;
  const wUnit = (rng() + rng()) * 0.5;
  const ovalJitter = (rng() * 2 - 1) * ranges.crownOvalityMax;

  const heightScale = Number(
    THREE.MathUtils.lerp(ranges.heightScaleMin, ranges.heightScaleMax, hUnit).toFixed(4),
  );
  const baseWidthScale = THREE.MathUtils.lerp(
    ranges.crownWidthScaleMin,
    ranges.crownWidthScaleMax,
    wUnit,
  );
  const crownScaleX = Number(
    THREE.MathUtils.clamp(baseWidthScale * (1 + ovalJitter), 0.72, 1.38).toFixed(4),
  );
  const crownScaleZ = Number(
    THREE.MathUtils.clamp(baseWidthScale * (1 - ovalJitter), 0.72, 1.38).toFixed(4),
  );
  const rotationY = Number((rng() * Math.PI * 2).toFixed(4));
  const leanXRad = Number(((rng() * 2 - 1) * ranges.maxLeanRad).toFixed(4));
  const leanZRad = Number(((rng() * 2 - 1) * ranges.maxLeanRad).toFixed(4));

  const foliageHueShift = Number((rng() * 2 - 1).toFixed(4));
  const foliageSatMult = Number(
    THREE.MathUtils.lerp(ranges.satMultRange[0], ranges.satMultRange[1], rng()).toFixed(4),
  );
  const foliageValMult = Number(
    THREE.MathUtils.lerp(ranges.valMultRange[0], ranges.valMultRange[1], rng()).toFixed(4),
  );
  const foliageTintHex = computeSpeciesTintHex(
    species,
    foliageHueShift,
    foliageSatMult,
    foliageValMult,
  );

  return StreetTreeVariationSchema.parse({
    seed: treeSeed,
    species,
    heightScale,
    crownScaleX,
    crownScaleZ,
    rotationY,
    leanXRad,
    leanZRad,
    foliageHueShift,
    foliageSatMult,
    foliageValMult,
    foliageTintHex,
  });
}

/**
 * 街路樹グループ（プロシージャル Fallback または `street_tree.glb` クローン）へ個体差トランスフォームを適用する。
 * `Tree_Guard`（御影石植樹桝）が子ノードに含まれる場合は逆スケール＆逆傾きで歩道水平・実寸を維持する。
 */
export function applyStreetTreeVariationToObject(
  treeRoot: THREE.Object3D,
  variation: StreetTreeVariation,
): void {
  treeRoot.scale.set(variation.crownScaleX, variation.heightScale, variation.crownScaleZ);
  treeRoot.rotation.set(variation.leanXRad, variation.rotationY, variation.leanZRad, "YXZ");

  const guardNode = treeRoot.getObjectByName("Tree_Guard");
  if (guardNode) {
    guardNode.scale.set(
      1 / variation.crownScaleX,
      1 / variation.heightScale,
      1 / variation.crownScaleZ,
    );
    guardNode.rotation.set(-variation.leanXRad, 0, -variation.leanZRad);
  }
}
