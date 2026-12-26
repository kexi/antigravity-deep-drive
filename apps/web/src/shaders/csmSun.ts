import * as THREE from "three";
import { CSM, type CSMMode } from "three/addons/csm/CSM.js";
import { getGraphicsQualityPreset } from "../core/graphicsQuality";
import { logger } from "../core/logger";
import type { GraphicsQuality } from "../types";
import type { WeatherSystem } from "../weather/weatherSystem";

export interface CsmCascadeBiasSetting {
  readonly bias: number;
  readonly normalBias: number;
  readonly radius: number;
}

export interface CsmQualityConfig {
  readonly enabled: boolean;
  readonly cascades: number;
  readonly maxFar: number;
  readonly shadowMapSize: number;
  readonly mode: CSMMode;
  readonly lightNear: number;
  readonly lightFar: number;
  readonly lightMargin: number;
  readonly fade: boolean;
  readonly cascadeBiases: readonly CsmCascadeBiasSetting[];
}

export interface CsmSunSyncStats {
  readonly patchedCount: number;
  readonly skippedCount: number;
  readonly totalTracked: number;
}

export interface CsmSunDiagnostics {
  readonly enabled: boolean;
  readonly activeQuality: GraphicsQuality;
  readonly cascades: number;
  readonly maxFar: number;
  readonly shadowMapSize: number;
  readonly mode: CSMMode;
  readonly fade: boolean;
  readonly coastalScaleApplied: boolean;
  readonly lightCount: number;
  readonly trackedMaterialsCount: number;
  readonly breaks: readonly number[];
  readonly cascadeBiases: readonly CsmCascadeBiasSetting[];
}

/**
 * 品質プリセット別のカスケード毎シャドウバイアス設定（都市部基準）。
 * - Why カスケードごとに bias / normalBias / radius を単調増加させるか:
 *   近景カスケード（Cascade 0: ~60m, 1 texel ≈ 5.3cm）に遠景並みの大きなバイアスを掛けると
 *   タイヤ接地・縁石・標識ポールで影が浮く（ピーターパン現象）一方、
 *   遠景カスケード（Cascade 3: ~480m, 1 texel ≈ 37.1cm）に近景並みの小さいバイアスを使うと
 *   高層ビル壁面にシャドウアクネが発生するため、1 テクセルのワールド寸法に比例させて段階化する。
 */
export const CSM_CASCADE_BIAS_PROFILES: Record<
  Exclude<GraphicsQuality, "low">,
  readonly CsmCascadeBiasSetting[]
> = {
  high: [
    { bias: -0.00004, normalBias: 0.024, radius: 1.6 },
    { bias: -0.00012, normalBias: 0.06, radius: 2.0 },
    { bias: -0.00028, normalBias: 0.13, radius: 2.2 },
    { bias: -0.00055, normalBias: 0.28, radius: 2.5 },
  ],
  medium: [
    { bias: -0.00008, normalBias: 0.045, radius: 1.6 },
    { bias: -0.00024, normalBias: 0.12, radius: 2.0 },
    { bias: -0.00055, normalBias: 0.3, radius: 2.4 },
  ],
};

/** 沿岸プリセット（急斜面岩肌・江ノ電踏切バー）のピーターパン現象を抑えるバイアス引き締め係数 */
export const CSM_COASTAL_BIAS_SCALE = 0.82;
export const CSM_COASTAL_RADIUS_SCALE = 0.85;

/** CSM シャドウカメラの奥行レンジ（高層ビル 230m・低仰角 8.5° の夕暮れでもクリップさせない余裕） */
export const CSM_LIGHT_NEAR = 1;
export const CSM_LIGHT_FAR = 1400;
export const CSM_LIGHT_MARGIN = 240;

type ThreeCompiledShader = Parameters<THREE.Material["onBeforeCompile"]>[0];

interface PatchedMaterialRecord {
  readonly material: THREE.Material;
  readonly hadOwnOnBeforeCompile: boolean;
  readonly originalOnBeforeCompile: THREE.Material["onBeforeCompile"];
  readonly hadOwnCustomProgramCacheKey: boolean;
  readonly originalCustomProgramCacheKey: THREE.Material["customProgramCacheKey"];
  wrappedOnBeforeCompile: THREE.Material["onBeforeCompile"];
  wrappedCustomProgramCacheKey: THREE.Material["customProgramCacheKey"];
  compiledShader: ThreeCompiledShader | null;
}

/**
 * グラフィック品質プリセットから CSM 構成（カスケード数・maxFar・解像度・カスケード別バイアス）を解決する。
 * - Why not `fade: true` を既定有効にしないか:
 *   Three.js 公式 `CSMShader.js` は `CSM_FADE` 有効時、`i == 0` かつ `linearDepth < cascadeCenter` で
 *   `closestEdge = cascade.x = 0.0` → `margin = 0.25 * pow(0.0, 2.0) = 0.0` となり
 *   `dist / margin` でゼロ除算（Apple Silicon / Metal ANGLE 等での未定義動作）を起こすリスクがある上、
 *   重複帯で `getShadow` + `RE_Direct` を 2 重実行する負荷が増えるため `fade: false` を採用する。
 */
export function resolveCsmQualityConfig(quality: GraphicsQuality): CsmQualityConfig {
  const preset = getGraphicsQualityPreset(quality);
  const isCsmDisabled = !preset.shadowsEnabled || !preset.csmEnabled || preset.csmCascades <= 0;
  if (isCsmDisabled) {
    return {
      enabled: false,
      cascades: 0,
      maxFar: 0,
      shadowMapSize: preset.csmShadowMapSize,
      mode: "practical",
      lightNear: CSM_LIGHT_NEAR,
      lightFar: CSM_LIGHT_FAR,
      lightMargin: CSM_LIGHT_MARGIN,
      fade: false,
      cascadeBiases: [],
    };
  }

  const profileKey: Exclude<GraphicsQuality, "low"> = quality === "medium" ? "medium" : "high";
  const baseProfile = CSM_CASCADE_BIAS_PROFILES[profileKey];
  const cascadeBiases: CsmCascadeBiasSetting[] = [];
  for (let i = 0; i < preset.csmCascades; i += 1) {
    const profileEntry = baseProfile[Math.min(i, baseProfile.length - 1)]!;
    cascadeBiases.push(profileEntry);
  }

  return {
    enabled: true,
    cascades: preset.csmCascades,
    maxFar: preset.csmMaxFar,
    shadowMapSize: preset.csmShadowMapSize,
    mode: "practical",
    lightNear: CSM_LIGHT_NEAR,
    lightFar: CSM_LIGHT_FAR,
    lightMargin: CSM_LIGHT_MARGIN,
    fade: false,
    cascadeBiases,
  };
}

/**
 * 沿岸プリセット適用有無を加味したカスケード別 bias / normalBias / radius を算出する。
 */
export function resolveEffectiveCascadeBiases(
  baseBiases: readonly CsmCascadeBiasSetting[],
  isCoastal: boolean,
): CsmCascadeBiasSetting[] {
  const isUrban = !isCoastal;
  if (isUrban) {
    return baseBiases.map((entry) => ({ ...entry }));
  }

  return baseBiases.map((entry) => ({
    bias: Number((entry.bias * CSM_COASTAL_BIAS_SCALE).toFixed(6)),
    normalBias: Number((entry.normalBias * CSM_COASTAL_BIAS_SCALE).toFixed(4)),
    radius: Number((entry.radius * CSM_COASTAL_RADIUS_SCALE).toFixed(2)),
  }));
}

/**
 * CSM 有効時に `PCFSoftShadowMap`（Three.js r187 で削除・警告フォールバック対象）や
 * `VSMShadowMap` の誤併用を防ぐ安全な `ShadowMapType` へ正規化する。
 */
export function resolveCsmSafeShadowMapType(
  requestedType: THREE.ShadowMapType,
  csmEnabled: boolean,
): THREE.ShadowMapType {
  const isCsmDisabled = !csmEnabled;
  if (isCsmDisabled) {
    return requestedType;
  }

  const isUnsafeForCsm =
    requestedType === THREE.PCFSoftShadowMap || requestedType === THREE.VSMShadowMap;
  if (isUnsafeForCsm) {
    return THREE.PCFShadowMap;
  }

  return requestedType;
}

/**
 * マテリアルが CSM シェーダー注入（`USE_CSM` / `CSM_CASCADES`）の対象かどうかを判定する。
 *
 * 【対象（true）】
 * Three.js 組み込みの `lights_fragment_begin` を通過するライティング対応マテリアル
 * (`MeshStandardMaterial`, `MeshPhysicalMaterial`, `MeshLambertMaterial`, `MeshPhongMaterial`, `MeshToonMaterial`
 * および `JapaneseRoadMaterial`, `PuddleMaterial`, `WaterSurfaceMaterial`, `GinkgoFoliageMaterial` 等のサブクラス)。
 * - Why `receiveShadow === false` の PBR マテリアルも対象に含めるか:
 *   CSM 有効時はシーンに `cascades` 本の太陽光 `DirectionalLight` が配置されるため、
 *   `USE_CSM` が未設定の PBR マテリアルは全カスケードの直接光を重複加算して 3〜4 倍に白飛びしてしまう。
 *   `USE_CSM` を付与すれば、`receiveShadow === false` メッシュでは影サンプルを省略しつつ太陽光は厳密に 1 倍で受光される。
 *
 * 【対象外（false）】
 * - カスタム `ShaderMaterial` / `RawShaderMaterial`（空・雲・相模湾海面・雨粒・スプラッシュ・車窓・ミラー・ライトコーン・ポストプロセス）
 * - 非ライティングマテリアル（`MeshBasicMaterial`, `LineBasicMaterial`, `LineDashedMaterial`, `PointsMaterial`,
 *   `SpriteMaterial`, `ShadowMaterial`, `MeshDepthMaterial`, `MeshDistanceMaterial`, `MeshNormalMaterial`, `MeshMatcapMaterial`）
 * - `material.userData.excludeFromCsm === true` で明示除外されたマテリアル
 */
export function isCsmEligibleMaterial(material: THREE.Material | null | undefined): boolean {
  const isMissing = !material;
  if (isMissing) {
    return false;
  }

  const isExplicitlyExcluded = material.userData?.excludeFromCsm === true;
  if (isExplicitlyExcluded) {
    return false;
  }

  const tagged = material as THREE.Material & {
    isShaderMaterial?: boolean;
    isRawShaderMaterial?: boolean;
    isMeshStandardMaterial?: boolean;
    isMeshPhysicalMaterial?: boolean;
    isMeshLambertMaterial?: boolean;
    isMeshPhongMaterial?: boolean;
    isMeshToonMaterial?: boolean;
  };

  const isCustomShader = Boolean(tagged.isShaderMaterial || tagged.isRawShaderMaterial);
  if (isCustomShader) {
    return false;
  }

  return Boolean(
    tagged.isMeshStandardMaterial ||
    tagged.isMeshPhysicalMaterial ||
    tagged.isMeshLambertMaterial ||
    tagged.isMeshPhongMaterial ||
    tagged.isMeshToonMaterial,
  );
}

/**
 * `WeatherSystem.getSunDirection()`（地上→太陽の上向き単位ベクトル）を
 * Three.js `CSM.lightDirection` 規約（太陽→地上へ光が進む下向き単位ベクトル）へ変換する。
 */
export function computeCsmLightDirectionFromSunDirection(
  sunDirectionToSky: THREE.Vector3,
  target: THREE.Vector3 = new THREE.Vector3(),
): THREE.Vector3 {
  target.copy(sunDirectionToSky);
  const lengthSq = target.lengthSq();
  const isDegenerate = !Number.isFinite(lengthSq) || lengthSq < 1e-8;
  if (isDegenerate) {
    return target.set(-0.2, -0.95, -0.24).normalize();
  }

  // CSM.update() 内部で lookAt(origin, lightDirection, (0, 1, 0)) を行うため、
  // 光線が完全垂直（水平成分 ≈ 0）でジンバルロックしないよう微小水平オフセットを保証する。
  target.normalize().negate();
  const horizSq = target.x * target.x + target.z * target.z;
  const isNearVertical = horizSq < 1e-6;
  if (isNearVertical) {
    target.x += 0.01;
    target.normalize();
  }
  return target;
}

/**
 * Cascaded Shadow Maps (CSM) 太陽シャドウ統合コントローラ (`CsmSunController`)。
 *
 * 【責務】
 * 1. `three/addons/csm/CSM.js` のライフサイクルを管理し、品質プリセットに応じて
 *    High (4 cascades × 2048px, maxFar 480m) / Medium (3 cascades × 1024px, maxFar 400m) /
 *    Low (無効・現行単一 `WeatherSystem.dirLight` へフォールバック) を安全に切り替える。
 * 2. カスケードごとに `bias` / `normalBias` / `radius` を段階適用し、時間帯×天候×沿岸モードの
 *    太陽方向・光色・光量と毎フレーム同期する。
 * 3. `CSM.setupMaterial()` が既存の `material.onBeforeCompile` を上書きしてしまう問題を回避するため、
 *    既存の `onBeforeCompile` および `customProgramCacheKey` を退避してチェイン実行・復元する。
 *    さらに全マテリアル間で共有する uniform 参照と世代キー (`csmEpoch`) を用いることで、
 *    High → Low → High 切替時の Three.js `materialProperties.programs` キャッシュ再利用による
 *    uniform 欠損クラッシュも構造的に防止する。
 * 4. 非同期 GLB・チャンクストリーミング・PLATEAU 3D Tiles 等の動的追加マテリアルも
 *    `syncVisibleMaterials(scene)` により描画直前に漏れなく捕捉する。
 */
export class CsmSunController {
  private csm: CSM | null = null;
  private boundScene: THREE.Scene | null = null;
  private boundCamera: THREE.PerspectiveCamera | null = null;
  private boundWeatherSystem: WeatherSystem | null = null;
  private activeQuality: GraphicsQuality = "low";
  private activeConfig: CsmQualityConfig = resolveCsmQualityConfig("low");
  private activeCoastalScale = false;
  private effectiveBiases: CsmCascadeBiasSetting[] = [];
  private csmEpoch = 0;

  // 全 CSM 対象マテリアルで共有する uniform コンテナ（O(1) 同期＆プログラムキャッシュ再利用時の整合保証）
  private readonly sharedBreaksUniform: { value: THREE.Vector2[] } = { value: [] };
  private readonly sharedCameraNearUniform: { value: number } = { value: 0.1 };
  private readonly sharedShadowFarUniform: { value: number } = { value: 480 };

  private readonly patchedMaterials = new Map<THREE.Material, PatchedMaterialRecord>();
  private checkedMaterials = new WeakSet<THREE.Material>();
  private readonly scratchLightDirection = new THREE.Vector3(-0.2, -0.95, -0.24).normalize();
  private lastCameraFov = Number.NaN;
  private lastCameraAspect = Number.NaN;
  private lastCameraNear = Number.NaN;
  private lastCameraFar = Number.NaN;
  private isDisposed = false;

  public isEnabled(): boolean {
    return this.csm !== null && this.activeConfig.enabled;
  }

  public getCsmInstance(): CSM | null {
    return this.csm;
  }

  public getActiveConfig(): CsmQualityConfig {
    return this.activeConfig;
  }

  public getTrackedMaterialsCount(): number {
    return this.patchedMaterials.size;
  }

  public getDiagnostics(): CsmSunDiagnostics {
    return {
      enabled: this.isEnabled(),
      activeQuality: this.activeQuality,
      cascades: this.activeConfig.cascades,
      maxFar: this.activeConfig.maxFar,
      shadowMapSize: this.activeConfig.shadowMapSize,
      mode: this.activeConfig.mode,
      fade: this.activeConfig.fade,
      coastalScaleApplied: this.activeCoastalScale,
      lightCount: this.csm ? this.csm.lights.length : 0,
      trackedMaterialsCount: this.patchedMaterials.size,
      breaks: this.csm ? [...this.csm.breaks] : [],
      cascadeBiases: this.effectiveBiases.map((entry) => ({ ...entry })),
    };
  }

  /**
   * 品質プリセット・シーン・カメラ・天候システムに合わせて CSM を構成または再構成する。
   * - `low` 品質では CSM を完全解放して単一 `WeatherSystem.dirLight` へフォールバックする。
   * - `high` ↔ `medium` のようにカスケード数・解像度・maxFar が変化した場合は旧 CSM ライトと
   *   シャドウマップ RT を確実に `dispose()` してから再生成する。
   */
  public configure(
    scene: THREE.Scene,
    camera: THREE.PerspectiveCamera,
    weatherSystem: WeatherSystem,
    quality: GraphicsQuality,
  ): boolean {
    const isAlreadyDisposed = this.isDisposed;
    if (isAlreadyDisposed) {
      return false;
    }

    const nextConfig = resolveCsmQualityConfig(quality);
    const isCoastal = weatherSystem.isCoastalPresetActive();

    const shouldDisable = !nextConfig.enabled;
    if (shouldDisable) {
      const wasEnabled = this.isEnabled();
      this.teardownCsmInstance(true);
      weatherSystem.setExternalSunShadowActive(false);
      this.boundScene = scene;
      this.boundCamera = camera;
      this.boundWeatherSystem = weatherSystem;
      this.activeQuality = quality;
      this.activeConfig = nextConfig;
      this.activeCoastalScale = isCoastal;
      this.effectiveBiases = [];
      if (wasEnabled) {
        logger.info("graphics", "csm.disabled", "CSM disabled; falling back to single sun light", {
          quality,
        });
      }
      return wasEnabled;
    }

    const needsRebuild =
      this.csm === null ||
      this.boundScene !== scene ||
      this.boundCamera !== camera ||
      this.activeConfig.cascades !== nextConfig.cascades ||
      this.activeConfig.maxFar !== nextConfig.maxFar ||
      this.activeConfig.shadowMapSize !== nextConfig.shadowMapSize ||
      this.activeConfig.mode !== nextConfig.mode;

    this.boundScene = scene;
    this.boundCamera = camera;
    this.boundWeatherSystem = weatherSystem;
    this.activeQuality = quality;
    this.activeConfig = nextConfig;
    this.activeCoastalScale = isCoastal;

    if (needsRebuild) {
      // 旧 CSM インスタンスのライトとシャドウマップ RT のみ破棄し、世代番号を進めて
      // Three.js WebGLRenderer の materialProperties.programs キャッシュとの uniform 不整合を防ぐ
      this.teardownCsmInstance(false);
      this.csmEpoch += 1;

      // 単一 dirLight は CSM ライト群との二重照射・NUM_DIR_LIGHT_SHADOWS 超過を防ぐためシーンから退避する
      weatherSystem.setExternalSunShadowActive(true);

      const initialLightDir = computeCsmLightDirectionFromSunDirection(
        weatherSystem.getSunDirection(),
        this.scratchLightDirection,
      );

      camera.updateProjectionMatrix();
      camera.updateMatrixWorld(true);

      const csm = new CSM({
        camera,
        parent: scene,
        cascades: nextConfig.cascades,
        maxFar: nextConfig.maxFar,
        mode: nextConfig.mode,
        shadowMapSize: nextConfig.shadowMapSize,
        shadowBias: nextConfig.cascadeBiases[0]?.bias ?? -0.00004,
        lightDirection: initialLightDir.clone(),
        lightIntensity: weatherSystem.dirLight.intensity,
        lightNear: nextConfig.lightNear,
        lightFar: nextConfig.lightFar,
        lightMargin: nextConfig.lightMargin,
      });
      csm.fade = nextConfig.fade;

      for (let i = 0; i < csm.lights.length; i += 1) {
        const light = csm.lights[i]!;
        light.name = `CsmSunLight_Cascade_${i}`;
        light.target.name = `CsmSunTarget_Cascade_${i}`;
        light.userData.isCsmSunLight = true;
      }

      this.csm = csm;
      this.cacheCameraProjectionSignature(camera);
      this.syncSharedUniformValues(camera);
      this.refreshPatchedMaterialsForCurrentCsm();

      logger.info(
        "graphics",
        "csm.configured",
        `CSM configured (${quality}: ${nextConfig.cascades} cascades, ${nextConfig.shadowMapSize}px, maxFar ${nextConfig.maxFar}m)`,
        {
          quality,
          cascades: nextConfig.cascades,
          shadowMapSize: nextConfig.shadowMapSize,
          maxFar: nextConfig.maxFar,
          mode: nextConfig.mode,
          fade: nextConfig.fade,
          isCoastal,
        },
      );
    } else {
      weatherSystem.setExternalSunShadowActive(true);
    }

    this.applyCascadeBiases(isCoastal);
    this.syncLightingFromWeather(weatherSystem);
    this.syncAllMaterials(scene);
    this.update(camera, weatherSystem);
    return needsRebuild;
  }

  /**
   * 時間帯・天候・沿岸プリセット変更時に、CSM ライト群の光色・光量・太陽方向・カスケード別バイアスを同期する。
   */
  public syncLightingFromWeather(weatherSystem: WeatherSystem): void {
    const csm = this.csm;
    const isMissingCsm = csm === null;
    if (isMissingCsm) {
      return;
    }

    const isCoastal = weatherSystem.isCoastalPresetActive();
    const hasCoastalChanged = this.activeCoastalScale !== isCoastal;
    if (hasCoastalChanged) {
      this.activeCoastalScale = isCoastal;
      this.applyCascadeBiases(isCoastal);
    }

    computeCsmLightDirectionFromSunDirection(
      weatherSystem.getSunDirection(),
      this.scratchLightDirection,
    );
    csm.lightDirection.copy(this.scratchLightDirection);
    csm.lightIntensity = weatherSystem.dirLight.intensity;

    const sunColor = weatherSystem.getSunColor();
    const sunIntensity = weatherSystem.dirLight.intensity;
    for (let i = 0; i < csm.lights.length; i += 1) {
      const light = csm.lights[i]!;
      light.color.copy(sunColor);
      light.intensity = sunIntensity;
      light.castShadow = true;
      light.visible = true;
    }
  }

  /**
   * 毎フレーム実行: カメラ投影行列変化の自動追従、太陽方向/光量同期、および `csm.update()` を実行する。
   */
  public update(camera?: THREE.PerspectiveCamera, weatherSystem?: WeatherSystem): void {
    const csm = this.csm;
    const isInactive = csm === null || !this.activeConfig.enabled;
    if (isInactive) {
      return;
    }

    const activeCamera = camera ?? this.boundCamera;
    const isMissingCamera = activeCamera === null;
    if (isMissingCamera) {
      return;
    }

    const activeWeather = weatherSystem ?? this.boundWeatherSystem;
    const hasWeather = activeWeather !== null;
    if (hasWeather) {
      this.syncLightingFromWeather(activeWeather);
    }

    const isCameraInstanceChanged = csm.camera !== activeCamera;
    if (isCameraInstanceChanged) {
      csm.camera = activeCamera;
      this.boundCamera = activeCamera;
    }

    const hasProjectionChanged =
      isCameraInstanceChanged || this.hasCameraProjectionChanged(activeCamera);
    if (hasProjectionChanged) {
      this.updateFrustums(activeCamera);
    }

    // Why camera.updateMatrixWorld(true) を csm.update() の直前に呼ぶか:
    // CameraController.update() は position / lookAt のみ更新し matrixWorld は描画時まで遅延更新されるため、
    // ここを省くと 1 フレーム前のカメラ行列でカスケード視錐台が計算されて走行中に影が 1 フレーム遅れる。
    activeCamera.updateMatrixWorld(true);
    csm.update();

    for (let i = 0; i < csm.lights.length; i += 1) {
      const light = csm.lights[i]!;
      light.updateMatrixWorld();
      light.target.updateMatrixWorld();
    }
  }

  /**
   * ウィンドウリサイズ・カメラ FOV 切替時にカスケード分割と共有ユニフォームを再計算する。
   */
  public updateFrustums(camera?: THREE.PerspectiveCamera): void {
    const csm = this.csm;
    const isInactive = csm === null || !this.activeConfig.enabled;
    if (isInactive) {
      return;
    }

    const activeCamera = camera ?? this.boundCamera;
    const isMissingCamera = activeCamera === null;
    if (isMissingCamera) {
      return;
    }

    csm.camera = activeCamera;
    csm.updateFrustums();
    this.cacheCameraProjectionSignature(activeCamera);
    this.syncSharedUniformValues(activeCamera);
  }

  /**
   * シーン全体の全メッシュ（非表示チャンク・待機中 GLB・雨パーティクル含む）を走査し、
   * 対象マテリアルへ非破壊で CSM シェーダーを適用する（初期化・品質切替・`/boost` プリビルド向け）。
   */
  public syncAllMaterials(scene: THREE.Scene): CsmSunSyncStats {
    const isCsmDisabled = !this.isEnabled();
    if (isCsmDisabled) {
      return { patchedCount: 0, skippedCount: 0, totalTracked: this.patchedMaterials.size };
    }

    let patchedCount = 0;
    let skippedCount = 0;

    scene.traverse((obj) => {
      const counts = this.processObjectMaterials(obj);
      patchedCount += counts.patchedCount;
      skippedCount += counts.skippedCount;
    });

    return {
      patchedCount,
      skippedCount,
      totalTracked: this.patchedMaterials.size,
    };
  }

  /**
   * 描画直前のフレーム同期向け: 可視オブジェクトのみを高速走査し、
   * 非同期 GLB ロード・ストリーミングチャンク・PLATEAU 3D Tiles で新たに追加された
   * 対象マテリアルを 1 フレームの遅延も白飛びもなく即座に CSM 対応化する。
   */
  public syncVisibleMaterials(scene: THREE.Scene): CsmSunSyncStats {
    const isCsmDisabled = !this.isEnabled();
    if (isCsmDisabled) {
      return { patchedCount: 0, skippedCount: 0, totalTracked: this.patchedMaterials.size };
    }

    let patchedCount = 0;
    let skippedCount = 0;

    scene.traverseVisible((obj) => {
      const counts = this.processObjectMaterials(obj);
      patchedCount += counts.patchedCount;
      skippedCount += counts.skippedCount;
    });

    return {
      patchedCount,
      skippedCount,
      totalTracked: this.patchedMaterials.size,
    };
  }

  /**
   * 単一マテリアルへ非破壊で CSM シェーダーを適用する。
   * - 対象外マテリアル（カスタム ShaderMaterial / MeshBasicMaterial 等）は一切変更しない。
   * - すでに独自の `onBeforeCompile` / `customProgramCacheKey` を持つ PBR マテリアルは
   *   元のコールバックを退避してチェイン実行し、解除時に元通り復元できるようにする。
   */
  public setupMaterial(material: THREE.Material): boolean {
    const isCsmDisabled = !this.isEnabled();
    if (isCsmDisabled) {
      return false;
    }

    const isEligible = isCsmEligibleMaterial(material);
    if (!isEligible) {
      this.checkedMaterials.add(material);
      return false;
    }

    const existingRecord = this.patchedMaterials.get(material);
    const hasExistingRecord = existingRecord !== undefined;
    if (hasExistingRecord) {
      const hasExternalOverride =
        material.onBeforeCompile !== existingRecord.wrappedOnBeforeCompile;
      if (hasExternalOverride) {
        // 外部から後から onBeforeCompile が差し替えられた場合は再ラップして保護する
        this.restoreMaterialRecord(existingRecord);
        this.patchedMaterials.delete(material);
      } else {
        this.applyCsmDefinesToMaterial(material);
        this.checkedMaterials.add(material);
        return false;
      }
    }

    const hadOwnOnBeforeCompile = Object.prototype.hasOwnProperty.call(material, "onBeforeCompile");
    const originalOnBeforeCompile = material.onBeforeCompile;
    const hadOwnCustomProgramCacheKey = Object.prototype.hasOwnProperty.call(
      material,
      "customProgramCacheKey",
    );
    const originalCustomProgramCacheKey = material.customProgramCacheKey;

    const record: PatchedMaterialRecord = {
      material,
      hadOwnOnBeforeCompile,
      originalOnBeforeCompile,
      hadOwnCustomProgramCacheKey,
      originalCustomProgramCacheKey,
      wrappedOnBeforeCompile: originalOnBeforeCompile,
      wrappedCustomProgramCacheKey: originalCustomProgramCacheKey,
      compiledShader: null,
    };

    const wrappedCustomProgramCacheKey: THREE.Material["customProgramCacheKey"] = () => {
      const baseKey = originalCustomProgramCacheKey
        ? originalCustomProgramCacheKey.call(material)
        : "";
      const isActiveNow = this.isEnabled();
      if (!isActiveNow) {
        return baseKey;
      }
      return `${baseKey}|csm:${this.activeConfig.cascades}:e${this.csmEpoch}`;
    };

    const wrappedOnBeforeCompile: THREE.Material["onBeforeCompile"] = (shader, renderer) => {
      const hasOriginalCallback = typeof originalOnBeforeCompile === "function";
      if (hasOriginalCallback) {
        originalOnBeforeCompile.call(material, shader, renderer);
      }

      const csm = this.csm;
      const activeCamera = this.boundCamera;
      const canInjectCsm = csm !== null && activeCamera !== null && this.activeConfig.enabled;
      if (!canInjectCsm) {
        return;
      }

      this.syncSharedUniformValues(activeCamera);
      shader.uniforms.CSM_cascades = this.sharedBreaksUniform;
      shader.uniforms.cameraNear = this.sharedCameraNearUniform;
      shader.uniforms.shadowFar = this.sharedShadowFarUniform;

      record.compiledShader = shader;
      // CSM.shaders へも登録しておく（外部デバッグ互換）
      (csm.shaders as Map<unknown, unknown>).set(material, shader);
    };

    record.wrappedCustomProgramCacheKey = wrappedCustomProgramCacheKey;
    record.wrappedOnBeforeCompile = wrappedOnBeforeCompile;

    material.customProgramCacheKey = wrappedCustomProgramCacheKey;
    material.onBeforeCompile = wrappedOnBeforeCompile;
    this.applyCsmDefinesToMaterial(material);

    this.patchedMaterials.set(material, record);
    this.checkedMaterials.add(material);
    const hasCsmInstance = this.csm !== null;
    if (hasCsmInstance) {
      (this.csm!.shaders as Map<unknown, unknown>).set(material, null);
    }
    return true;
  }

  /**
   * すべての CSM ライト・シャドウマップ RT を解放し、パッチ済みマテリアルを元の状態へ完全復元する。
   */
  public dispose(): void {
    const isAlreadyDisposed = this.isDisposed;
    if (isAlreadyDisposed) {
      return;
    }
    this.isDisposed = true;
    this.teardownCsmInstance(true);
    this.boundWeatherSystem?.setExternalSunShadowActive(false);
    this.boundScene = null;
    this.boundCamera = null;
    this.boundWeatherSystem = null;
    this.effectiveBiases = [];
  }

  private processObjectMaterials(obj: THREE.Object3D): {
    patchedCount: number;
    skippedCount: number;
  } {
    const meshLike = obj as THREE.Mesh;
    const rawMaterial = meshLike.material;
    const hasMaterial = Boolean(rawMaterial);
    if (!hasMaterial) {
      return { patchedCount: 0, skippedCount: 0 };
    }

    let patchedCount = 0;
    let skippedCount = 0;

    const isMaterialArray = Array.isArray(rawMaterial);
    if (isMaterialArray) {
      for (let i = 0; i < rawMaterial.length; i += 1) {
        const mat = rawMaterial[i];
        const isAlreadyChecked = !mat || this.checkedMaterials.has(mat);
        if (isAlreadyChecked) {
          continue;
        }
        const didPatch = this.setupMaterial(mat);
        if (didPatch) {
          patchedCount += 1;
        } else {
          skippedCount += 1;
        }
      }
      return { patchedCount, skippedCount };
    }

    const isAlreadyChecked = this.checkedMaterials.has(rawMaterial);
    if (isAlreadyChecked) {
      return { patchedCount: 0, skippedCount: 0 };
    }

    const didPatch = this.setupMaterial(rawMaterial);
    if (didPatch) {
      patchedCount += 1;
    } else {
      skippedCount += 1;
    }
    return { patchedCount, skippedCount };
  }

  private applyCascadeBiases(isCoastal: boolean): void {
    const csm = this.csm;
    const isMissingCsm = csm === null;
    if (isMissingCsm) {
      this.effectiveBiases = [];
      return;
    }

    const effectiveBiases = resolveEffectiveCascadeBiases(
      this.activeConfig.cascadeBiases,
      isCoastal,
    );
    this.effectiveBiases = effectiveBiases;

    for (let i = 0; i < csm.lights.length; i += 1) {
      const light = csm.lights[i]!;
      const setting = effectiveBiases[Math.min(i, effectiveBiases.length - 1)];
      const hasSetting = setting !== undefined;
      if (!hasSetting) {
        continue;
      }
      light.shadow.bias = setting.bias;
      light.shadow.normalBias = setting.normalBias;
      light.shadow.radius = setting.radius;
    }
  }

  private applyCsmDefinesToMaterial(material: THREE.Material): void {
    const defines = (material.defines ?? {}) as Record<string, unknown>;
    const needsDefineUpdate =
      defines.USE_CSM !== 1 ||
      defines.CSM_CASCADES !== this.activeConfig.cascades ||
      (!this.activeConfig.fade && "CSM_FADE" in defines) ||
      (this.activeConfig.fade && !("CSM_FADE" in defines));

    if (!needsDefineUpdate) {
      return;
    }

    defines.USE_CSM = 1;
    defines.CSM_CASCADES = this.activeConfig.cascades;
    if (this.activeConfig.fade) {
      defines.CSM_FADE = "";
    } else {
      delete defines.CSM_FADE;
    }
    material.defines = defines;
    material.needsUpdate = true;
  }

  private refreshPatchedMaterialsForCurrentCsm(): void {
    const csm = this.csm;
    const isMissingCsm = csm === null;
    if (isMissingCsm) {
      return;
    }

    for (const record of this.patchedMaterials.values()) {
      this.applyCsmDefinesToMaterial(record.material);
      // 世代番号 (`csmEpoch`) 更新を Three.js WebGLRenderer へ確実に伝えるため needsUpdate を立てる
      record.material.needsUpdate = true;
      (csm.shaders as Map<unknown, unknown>).set(record.material, record.compiledShader);
    }
  }

  private syncSharedUniformValues(camera: THREE.PerspectiveCamera): void {
    const csm = this.csm;
    const isMissingCsm = csm === null;
    if (isMissingCsm) {
      return;
    }

    this.populateExtendedBreaks(this.sharedBreaksUniform.value);
    this.sharedCameraNearUniform.value = camera.near;
    this.sharedShadowFarUniform.value = Math.min(camera.far, csm.maxFar);
  }

  private populateExtendedBreaks(target: THREE.Vector2[]): void {
    const csm = this.csm;
    const isMissingCsm = csm === null;
    if (isMissingCsm) {
      target.length = 0;
      return;
    }

    const breaks = csm.breaks;
    while (target.length < breaks.length) {
      target.push(new THREE.Vector2());
    }
    target.length = breaks.length;

    for (let i = 0; i < breaks.length; i += 1) {
      const prev = i > 0 ? breaks[i - 1]! : 0;
      const current = breaks[i]!;
      target[i]!.set(prev, current);
    }
  }

  private cacheCameraProjectionSignature(camera: THREE.PerspectiveCamera): void {
    this.lastCameraFov = camera.fov;
    this.lastCameraAspect = camera.aspect;
    this.lastCameraNear = camera.near;
    this.lastCameraFar = camera.far;
  }

  private hasCameraProjectionChanged(camera: THREE.PerspectiveCamera): boolean {
    const epsilon = 1e-4;
    return (
      Math.abs(camera.fov - this.lastCameraFov) > epsilon ||
      Math.abs(camera.aspect - this.lastCameraAspect) > epsilon ||
      Math.abs(camera.near - this.lastCameraNear) > epsilon ||
      Math.abs(camera.far - this.lastCameraFar) > epsilon
    );
  }

  private restoreMaterialRecord(record: PatchedMaterialRecord): void {
    const { material } = record;
    const matRecord = material as unknown as Record<string, unknown>;

    if (record.hadOwnOnBeforeCompile) {
      material.onBeforeCompile = record.originalOnBeforeCompile;
    } else {
      delete matRecord.onBeforeCompile;
    }

    if (record.hadOwnCustomProgramCacheKey) {
      material.customProgramCacheKey = record.originalCustomProgramCacheKey;
    } else {
      delete matRecord.customProgramCacheKey;
    }

    const hasDefines = Boolean(material.defines);
    if (hasDefines && material.defines) {
      delete material.defines.USE_CSM;
      delete material.defines.CSM_CASCADES;
      delete material.defines.CSM_FADE;
    }

    record.compiledShader = null;
    material.needsUpdate = true;
  }

  private teardownCsmInstance(restoreMaterials: boolean): void {
    const csm = this.csm;
    const hasCsm = csm !== null;
    if (hasCsm) {
      // Why csm.dispose() を直接呼ばず自前で解放するか:
      // Three.js の CSM.dispose() は (1) 全マテリアルに `delete material.onBeforeCompile` を実行して
      // 既存の路面/建物/植生シェーダーを破壊し、(2) 各ライトの `shadow.map` GPU ターゲットと
      // `light.dispose()` を呼ばずリークするため。
      for (let i = 0; i < csm.lights.length; i += 1) {
        const light = csm.lights[i]!;
        light.shadow.map?.dispose();
        light.shadow.map = null;
        light.dispose();
      }
      csm.remove();
      (csm.shaders as Map<unknown, unknown>).clear();
      this.csm = null;
    }

    if (restoreMaterials) {
      for (const record of this.patchedMaterials.values()) {
        this.restoreMaterialRecord(record);
      }
      this.patchedMaterials.clear();
      this.resetCheckedMaterialsCache();
    }
  }

  private resetCheckedMaterialsCache(): void {
    this.checkedMaterials = new WeakSet<THREE.Material>();
  }
}
