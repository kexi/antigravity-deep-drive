import { beforeAll, afterAll } from "vitest";
import * as THREE from "three";
import RAPIER from "@dimforge/rapier3d-compat";
import { TokyoStationMap } from "../city/tokyoStationMap";
import { logger } from "../core/logger";

/**
 * テスト実行時の構造化 JSON ログによる stdout 大量出力（約 815KB）を抑止する。
 * Why: logger のインメモリバッファ（getLogs 等）の動作を保ったままコンソール出力のみ無効化し、
 * テストログの可読性と実行速度を改善する（loggerAndEnvironment.test.ts 以外で使用）。
 */
export function useSilentTestLogger(): void {
  let previousEnabled: unknown = true;

  beforeAll(() => {
    previousEnabled = Reflect.get(logger, "consoleOutputEnabled");
    Reflect.set(logger, "consoleOutputEnabled", false);
  });

  afterAll(() => {
    const shouldRestore = typeof previousEnabled === "boolean";
    if (shouldRestore) {
      Reflect.set(logger, "consoleOutputEnabled", previousEnabled);
    }
  });
}

export interface SharedCityMapContext {
  scene: THREE.Scene;
  world: RAPIER.World;
  cityMap: TokyoStationMap;
}

/**
 * 重量級な TokyoStationMap インスタンスを beforeAll で 1 度だけ初期化して共有する。
 */
export async function createSharedCityMap(options?: {
  deferGlbLoads?: boolean;
}): Promise<SharedCityMapContext> {
  await RAPIER.init();
  const scene = new THREE.Scene();
  const world = new RAPIER.World(new RAPIER.Vector3(0, -9.81, 0));
  const deferGlbLoads = options?.deferGlbLoads ?? true;
  const cityMap = new TokyoStationMap(scene, world, RAPIER, { deferGlbLoads });
  scene.updateMatrixWorld(true);
  world.step();
  return { scene, world, cityMap };
}
