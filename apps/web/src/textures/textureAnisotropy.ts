import * as THREE from "three";
import type { GraphicsQuality } from "../types";

/**
 * テクスチャ用途別の異方性フィルタリング階層。
 * - `ground`: 路面・歩道・航空写真地表面・路面標示・接地影など、運転視点で極端なグレージング角になる水平面（ハードウェア最大値必須）
 * - `signage`: 道路青看板・規制標識・車内メーター/ナビ・大型LEDビジョン（可読性維持のため High は最大値）
 * - `building`: 建物外壁・樹木・車両・一般 GLB プロップ（8x 程度で十分、帯域節約とシャープさを両立）
 */
export type TextureAnisotropyTier = "ground" | "signage" | "building";

const DEFAULT_MAX_ANISOTROPY = 16;

interface TrackedTextureRecord {
  readonly ref: WeakRef<THREE.Texture>;
  tier: TextureAnisotropyTier;
}

let rendererMaxAnisotropy = DEFAULT_MAX_ANISOTROPY;
let activeGraphicsQuality: GraphicsQuality = "high";
const trackedTextures: TrackedTextureRecord[] = [];
const trackedTextureLookup = new WeakMap<THREE.Texture, TrackedTextureRecord>();

function normalizeMaxAnisotropy(value: number | undefined): number {
  const isValid = value !== undefined && Number.isFinite(value) && value >= 1;
  if (!isValid) {
    return rendererMaxAnisotropy;
  }
  return Math.max(1, Math.floor(value));
}

function pruneAndRefreshTrackedTextures(): void {
  let writeIdx = 0;
  for (let i = 0; i < trackedTextures.length; i += 1) {
    const record = trackedTextures[i]!;
    const tex = record.ref.deref();
    const isCollected = tex === undefined;
    if (isCollected) {
      continue;
    }
    const targetAniso = resolveTextureAnisotropy(
      record.tier,
      activeGraphicsQuality,
      rendererMaxAnisotropy,
    );
    const hasChanged = tex.anisotropy !== targetAniso;
    if (hasChanged) {
      tex.anisotropy = targetAniso;
      tex.needsUpdate = true;
    }
    trackedTextures[writeIdx] = record;
    writeIdx += 1;
  }
  trackedTextures.length = writeIdx;
}

/**
 * レンダラーのハードウェア最大異方性（`renderer.capabilities.getMaxAnisotropy()`）と
 * 現在のグラフィック品質プリセットを登録し、追跡中の全テクスチャへ即時反映する。
 */
export function configureTextureAnisotropyContext(
  maxAnisotropy: number | undefined,
  quality: GraphicsQuality = activeGraphicsQuality,
): { maxAnisotropy: number; quality: GraphicsQuality } {
  rendererMaxAnisotropy = normalizeMaxAnisotropy(maxAnisotropy);
  activeGraphicsQuality = quality;
  pruneAndRefreshTrackedTextures();
  return {
    maxAnisotropy: rendererMaxAnisotropy,
    quality: activeGraphicsQuality,
  };
}

/**
 * テスト等での状態初期化用リセット関数。
 */
export function resetTextureAnisotropyContext(): void {
  rendererMaxAnisotropy = DEFAULT_MAX_ANISOTROPY;
  activeGraphicsQuality = "high";
  trackedTextures.length = 0;
}

export function getRendererMaxAnisotropy(): number {
  return rendererMaxAnisotropy;
}

export function getActiveTextureAnisotropyQuality(): GraphicsQuality {
  return activeGraphicsQuality;
}

/**
 * 用途階層・品質プリセット・GPU ハードウェア上限から異方性サンプル数を決定する。
 *
 * - `ground`: High/Medium は常にハードウェア最大値（例: 16）、Low は `min(4, maxAniso)`
 * - `signage`: High はハードウェア最大値、Medium は `min(8, maxAniso)`、Low は `min(4, maxAniso)`
 * - `building`: High は `min(8, maxAniso)`、Medium は `min(4, maxAniso)`、Low は `1`
 */
export function resolveTextureAnisotropy(
  tier: TextureAnisotropyTier = "ground",
  quality: GraphicsQuality = activeGraphicsQuality,
  maxAnisotropy: number = rendererMaxAnisotropy,
): number {
  const cap = normalizeMaxAnisotropy(maxAnisotropy);
  const isGround = tier === "ground";
  if (isGround) {
    if (quality === "low") {
      return Math.min(4, cap);
    }
    return cap;
  }
  const isSignage = tier === "signage";
  if (isSignage) {
    if (quality === "low") {
      return Math.min(4, cap);
    }
    if (quality === "medium") {
      return Math.min(8, cap);
    }
    return cap;
  }
  // building / generic prop
  if (quality === "low") {
    return 1;
  }
  if (quality === "medium") {
    return Math.min(4, cap);
  }
  return Math.min(8, cap);
}

/**
 * 2D テクスチャへハードウェア上限クランプ済みの異方性フィルタリングを適用し、品質切替時の自動追従対象へ登録する。
 * Why Data3DTexture を除外するか: WebGL2 仕様では `EXT_texture_filter_anisotropic` は 2D / 2DArray / Cube 対象であり、
 * 3D ボリュームテクスチャ（sampler3D）には適用されないため。
 */
export function applyTextureAnisotropy<T extends THREE.Texture>(
  texture: T,
  tier: TextureAnisotropyTier = "ground",
  options: {
    readonly requestedAnisotropy?: number;
    readonly ensureTrilinearMipmaps?: boolean;
  } = {},
): T {
  const is3DTexture = Boolean(
    (texture as THREE.Texture & { isData3DTexture?: boolean }).isData3DTexture,
  );
  if (is3DTexture) {
    return texture;
  }

  const resolvedTierAniso = resolveTextureAnisotropy(tier);
  const hasExplicitRequest =
    options.requestedAnisotropy !== undefined &&
    Number.isFinite(options.requestedAnisotropy) &&
    options.requestedAnisotropy >= 1;
  const targetAniso = hasExplicitRequest
    ? Math.max(1, Math.min(Math.floor(options.requestedAnisotropy!), rendererMaxAnisotropy))
    : resolvedTierAniso;

  texture.anisotropy = targetAniso;
  const shouldEnableMipmaps =
    (options.ensureTrilinearMipmaps ?? false) && !texture.userData?.disableMipmaps;
  if (shouldEnableMipmaps) {
    texture.generateMipmaps = true;
    texture.minFilter = THREE.LinearMipmapLinearFilter;
    texture.magFilter = THREE.LinearFilter;
  }
  texture.needsUpdate = true;

  const existingRecord = trackedTextureLookup.get(texture);
  if (existingRecord) {
    existingRecord.tier = tier;
  } else if (typeof WeakRef !== "undefined") {
    const record: TrackedTextureRecord = { ref: new WeakRef(texture), tier };
    trackedTextureLookup.set(texture, record);
    trackedTextures.push(record);
  }

  return texture;
}

const GROUND_NAME_PATTERN =
  /road|asphalt|pavement|paving|sidewalk|curb|gutter|ground|terrain|plaza|crosswalk|marking|manhole|sand|beach|deck|bridge_tile|steps/i;
const SIGNAGE_NAME_PATTERN = /sign|billboard|board|display|screen|meter|navi|plate|banner|arch/i;

/**
 * メッシュ名・マテリアル名から異方性階層を自動推定する（GLB / 3D Tiles 汎用ローダー向け）。
 */
export function inferTextureAnisotropyTier(
  meshName: string | undefined,
  materialName: string | undefined,
  fallbackTier: TextureAnisotropyTier = "building",
): TextureAnisotropyTier {
  const combined = `${meshName ?? ""} ${materialName ?? ""}`;
  if (GROUND_NAME_PATTERN.test(combined)) {
    return "ground";
  }
  if (SIGNAGE_NAME_PATTERN.test(combined)) {
    return "signage";
  }
  return fallbackTier;
}

type TextureSlotMaterial = THREE.Material & {
  map?: THREE.Texture | null;
  emissiveMap?: THREE.Texture | null;
  sheenColorMap?: THREE.Texture | null;
  specularColorMap?: THREE.Texture | null;
  normalMap?: THREE.Texture | null;
  roughnessMap?: THREE.Texture | null;
  metalnessMap?: THREE.Texture | null;
  aoMap?: THREE.Texture | null;
  bumpMap?: THREE.Texture | null;
  alphaMap?: THREE.Texture | null;
  displacementMap?: THREE.Texture | null;
  clearcoatMap?: THREE.Texture | null;
  clearcoatNormalMap?: THREE.Texture | null;
  clearcoatRoughnessMap?: THREE.Texture | null;
};

/**
 * マテリアルに紐づく全 2D テクスチャの `colorSpace`（色マップ=sRGB / データマップ=NoColorSpace）と
 * 異方性フィルタリングを一括正規化する。
 */
export function normalizeMaterialTextures(
  material: THREE.Material | null | undefined,
  tier: TextureAnisotropyTier = "building",
): void {
  if (!material) {
    return;
  }
  const mat = material as TextureSlotMaterial;

  const colorMaps: Array<THREE.Texture | null | undefined> = [
    mat.map,
    mat.emissiveMap,
    mat.sheenColorMap,
    mat.specularColorMap,
  ];
  for (let i = 0; i < colorMaps.length; i += 1) {
    const tex = colorMaps[i];
    if (!tex) {
      continue;
    }
    const isLinearOverride = Boolean(tex.userData?.isLinearColorMap);
    if (!isLinearOverride) {
      tex.colorSpace = THREE.SRGBColorSpace;
    }
    applyTextureAnisotropy(tex, tier, { ensureTrilinearMipmaps: true });
  }

  const linearDataMaps: Array<THREE.Texture | null | undefined> = [
    mat.normalMap,
    mat.roughnessMap,
    mat.metalnessMap,
    mat.aoMap,
    mat.bumpMap,
    mat.alphaMap,
    mat.displacementMap,
    mat.clearcoatMap,
    mat.clearcoatNormalMap,
    mat.clearcoatRoughnessMap,
  ];
  for (let i = 0; i < linearDataMaps.length; i += 1) {
    const tex = linearDataMaps[i];
    if (!tex) {
      continue;
    }
    tex.colorSpace = THREE.NoColorSpace;
    applyTextureAnisotropy(tex, tier, { ensureTrilinearMipmaps: true });
  }
}

/**
 * シーングラフ配下の全メッシュマテリアルに対し、テクスチャの `colorSpace` と異方性を正規化する。
 */
export function normalizeObject3DTextures(
  root: THREE.Object3D | null | undefined,
  defaultTier: TextureAnisotropyTier = "building",
): void {
  if (!root) {
    return;
  }
  root.traverse((child) => {
    const mesh = child as THREE.Mesh;
    if (!mesh.isMesh) {
      return;
    }
    const mats = Array.isArray(mesh.material) ? mesh.material : [mesh.material];
    for (let i = 0; i < mats.length; i += 1) {
      const mat = mats[i];
      if (!mat) {
        continue;
      }
      const tier = inferTextureAnisotropyTier(mesh.name, mat.name, defaultTier);
      normalizeMaterialTextures(mat, tier);
    }
  });
}
