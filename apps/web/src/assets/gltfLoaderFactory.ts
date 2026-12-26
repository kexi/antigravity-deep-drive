import { DRACOLoader } from "three/examples/jsm/loaders/DRACOLoader.js";
import { GLTFLoader, type GLTF } from "three/examples/jsm/loaders/GLTFLoader.js";
import {
  normalizeObject3DTextures,
  type TextureAnisotropyTier,
} from "../textures/textureAnisotropy";
import { assetManager } from "./assetManager";

let sharedDracoLoader: DRACOLoader | null = null;

/**
 * 共有 DRACOLoader インスタンスを取得（初回呼び出し時に遅延初期化）。
 * Why not GLTFLoader 生成のたびに new DRACOLoader() して毎回 dispose しないか:
 * DRACOLoader は内部に Web Worker プールと WASM デコーダを保持するため、
 * モデルごとに生成・破棄を繰り返すと初期化コストとメモリ断片化が大きくなるため。
 */
export function getSharedDracoLoader(): DRACOLoader {
  const hasSharedLoader = sharedDracoLoader !== null;
  if (hasSharedLoader && sharedDracoLoader !== null) {
    return sharedDracoLoader;
  }

  const loader = new DRACOLoader();
  const rawDecoderPath = assetManager.resolveAssetUrl("/draco/");
  const decoderPath = rawDecoderPath.endsWith("/") ? rawDecoderPath : `${rawDecoderPath}/`;
  loader.setDecoderPath(decoderPath);
  sharedDracoLoader = loader;
  return loader;
}

export interface CreateGltfLoaderOptions {
  /** Draco 圧縮 GLB デコードを有効化するか（既定: true） */
  readonly withDraco?: boolean;
  /** GLB 内埋め込みテクスチャへ適用する既定の異方性階層（既定: "building"、路面系名称は自動昇格） */
  readonly defaultTextureTier?: TextureAnisotropyTier;
}

/**
 * DRACOLoader およびテクスチャ異方性・colorSpace 正規化プラグインを設定済みの共通 GLTFLoader を生成する。
 */
export function createGltfLoader(options: CreateGltfLoaderOptions = {}): GLTFLoader {
  const loader = new GLTFLoader();
  const shouldAttachDraco = options.withDraco ?? true;
  if (shouldAttachDraco) {
    loader.setDRACOLoader(getSharedDracoLoader());
  }
  const defaultTier = options.defaultTextureTier ?? "building";
  // Why afterRoot プラグインで正規化するか:
  // load / loadAsync / parse のすべての GLB 読込経路で漏れなくハードウェア上限クランプ済みの
  // anisotropy と colorSpace (色=sRGB / normal・roughness・AO=NoColorSpace) を統一適用するため。
  loader.register(() => ({
    name: "DEEP_DRIVE_texture_anisotropy_and_colorspace",
    afterRoot: (result: GLTF) => {
      normalizeObject3DTextures(result.scene, defaultTier);
      if (Array.isArray(result.scenes)) {
        for (let i = 0; i < result.scenes.length; i += 1) {
          const extraScene = result.scenes[i];
          if (extraScene && extraScene !== result.scene) {
            normalizeObject3DTextures(extraScene, defaultTier);
          }
        }
      }
      return null;
    },
  }));
  return loader;
}

/**
 * 共有 DRACOLoader の Web Worker プールとリソースを解放する。
 */
export function disposeSharedGltfLoaders(): void {
  const hasSharedLoader = sharedDracoLoader !== null;
  if (!hasSharedLoader || sharedDracoLoader === null) {
    return;
  }
  sharedDracoLoader.dispose();
  sharedDracoLoader = null;
}
