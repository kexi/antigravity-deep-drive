import * as THREE from "three";
import { Procedural3DTextureGenerator } from "./procedural3DTexture";

export type Procedural3DTextureKind =
  | "asphalt"
  | "foliageBark"
  | "architecture"
  | "fog"
  | "cloud"
  | "crownInterior"
  | "roadMarkingProp"
  | "vehicleExterior"
  | "waterCaustics";

interface WorkerRequestMessage {
  id: number;
  kind: Procedural3DTextureKind;
  size: number;
}

interface WorkerResponseMessage {
  id: number;
  kind: Procedural3DTextureKind;
  size: number;
  format: "rgba" | "red";
  buffer: ArrayBuffer;
}

function generateSyncByKind(kind: Procedural3DTextureKind, size: number): THREE.Data3DTexture {
  switch (kind) {
    case "asphalt":
      return Procedural3DTextureGenerator.generateAsphalt3DTexture(size);
    case "foliageBark":
      return Procedural3DTextureGenerator.generateFoliageBark3DTexture(size);
    case "architecture":
      return Procedural3DTextureGenerator.generateArchitecture3DTexture(size);
    case "fog":
      return Procedural3DTextureGenerator.generateFog3DTexture(size);
    case "cloud":
      return Procedural3DTextureGenerator.generateCloud3DTexture(size);
    case "crownInterior":
      return Procedural3DTextureGenerator.generateCrownInterior3DTexture(size);
    case "roadMarkingProp":
      return Procedural3DTextureGenerator.generateRoadMarkingProp3DTexture(size);
    case "vehicleExterior":
      return Procedural3DTextureGenerator.generateVehicleExterior3DTexture(size);
    case "waterCaustics":
      return Procedural3DTextureGenerator.generateWaterCaustics3DTexture(size);
  }
}

function buildData3DTextureFromBuffer(
  buffer: ArrayBuffer,
  size: number,
  format: "rgba" | "red",
): THREE.Data3DTexture {
  const data = new Uint8Array(buffer);
  const texture = new THREE.Data3DTexture(data, size, size, size);
  texture.colorSpace = THREE.NoColorSpace;
  texture.format = format === "red" ? THREE.RedFormat : THREE.RGBAFormat;
  texture.type = THREE.UnsignedByteType;
  texture.minFilter = THREE.LinearFilter;
  texture.magFilter = THREE.LinearFilter;
  texture.wrapS = THREE.RepeatWrapping;
  texture.wrapT = THREE.RepeatWrapping;
  texture.wrapR = THREE.RepeatWrapping;
  texture.needsUpdate = true;
  return texture;
}

// --- Web Worker エントリポイント（DedicatedWorkerGlobalScope 内で実行時のみ有効） ---
const isDedicatedWorkerScope =
  typeof self !== "undefined" &&
  typeof window === "undefined" &&
  typeof (self as unknown as { postMessage?: unknown }).postMessage === "function";

if (isDedicatedWorkerScope) {
  const workerGlobal = self as unknown as {
    onmessage: ((event: MessageEvent<WorkerRequestMessage>) => void) | null;
    postMessage: (message: WorkerResponseMessage, transfer: Transferable[]) => void;
  };
  workerGlobal.onmessage = (event: MessageEvent<WorkerRequestMessage>) => {
    const { id, kind, size } = event.data;
    const generated = generateSyncByKind(kind, size);
    const rawData = generated.image.data as Uint8Array;
    const bufferCopy = rawData.slice().buffer;
    const format: "rgba" | "red" = kind === "fog" ? "red" : "rgba";
    generated.dispose();

    workerGlobal.postMessage({ id, kind, size, format, buffer: bufferCopy }, [bufferCopy]);
  };
}

// --- メインスレッド側クライアント（Worker 非対応環境では同期フォールバック） ---
let sharedWorker: Worker | null = null;
let nextRequestId = 1;
const pendingRequests = new Map<
  number,
  {
    resolve: (tex: THREE.Data3DTexture) => void;
    reject: (reason?: unknown) => void;
  }
>();

function getOrCreateWorker(): Worker | null {
  const canUseWorker = typeof window !== "undefined" && typeof Worker !== "undefined";
  if (!canUseWorker) {
    return null;
  }
  if (sharedWorker) {
    return sharedWorker;
  }
  try {
    const worker = new Worker(new URL("./procedural3DTextureWorker.ts", import.meta.url), {
      type: "module",
    });
    worker.onmessage = (event: MessageEvent<WorkerResponseMessage>) => {
      const { id, size, format, buffer } = event.data;
      const pending = pendingRequests.get(id);
      if (!pending) {
        return;
      }
      pendingRequests.delete(id);
      pending.resolve(buildData3DTextureFromBuffer(buffer, size, format));
    };
    worker.onerror = (err) => {
      for (const pending of pendingRequests.values()) {
        pending.reject(err);
      }
      pendingRequests.clear();
      worker.terminate();
      sharedWorker = null;
    };
    sharedWorker = worker;
    return sharedWorker;
  } catch {
    return null;
  }
}

/**
 * 3D プロシージャルボリュームテクスチャを Web Worker で非同期生成する。
 * Worker が利用できない環境（Vitest / Node / CSP 制限下）では自動的にメインスレッド同期生成へフォールバックする。
 */
export async function generate3DTextureAsync(
  kind: Procedural3DTextureKind,
  size?: number,
): Promise<THREE.Data3DTexture> {
  const resolvedSize =
    size ?? Procedural3DTextureGenerator.getRecommendedResolution(undefined, kind === "asphalt");
  const worker = getOrCreateWorker();
  if (!worker) {
    return generateSyncByKind(kind, resolvedSize);
  }

  return new Promise<THREE.Data3DTexture>((resolve) => {
    const id = nextRequestId++;
    pendingRequests.set(id, {
      resolve,
      reject: () => {
        // Worker 実行エラー時も描画を止めないよう同期生成へフォールバック
        resolve(generateSyncByKind(kind, resolvedSize));
      },
    });
    worker.postMessage({ id, kind, size: resolvedSize } satisfies WorkerRequestMessage);
  });
}

/**
 * 共有 Web Worker と保留中リクエストを解放する。
 */
export function dispose3DTextureWorker(): void {
  if (sharedWorker) {
    sharedWorker.terminate();
    sharedWorker = null;
  }
  pendingRequests.clear();
}
