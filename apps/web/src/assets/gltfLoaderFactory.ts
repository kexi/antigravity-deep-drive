import { DRACOLoader } from "three/examples/jsm/loaders/DRACOLoader.js";
import { GLTFLoader } from "three/examples/jsm/loaders/GLTFLoader.js";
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
}

/**
 * DRACOLoader を設定済みの共通 GLTFLoader を生成する。
 */
export function createGltfLoader(options: CreateGltfLoaderOptions = {}): GLTFLoader {
  const loader = new GLTFLoader();
  const shouldAttachDraco = options.withDraco ?? true;
  if (shouldAttachDraco) {
    loader.setDRACOLoader(getSharedDracoLoader());
  }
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
