import * as THREE from "three";
import { getGraphicsQualityPreset } from "../core/graphicsQuality";
import { logger } from "../core/logger";
import type { GraphicsQuality, TimeOfDay, WeatherCondition } from "../types";
import {
  getEnvironmentIntensityForEnvironment,
  type WeatherSystem,
} from "../weather/weatherSystem";
import { AtmosphericSky } from "./skyShader";

export interface PmremGeneratorLike {
  compileCubemapShader?: () => void;
  fromScene: (
    scene: THREE.Scene,
    sigma?: number,
    near?: number,
    far?: number,
    options?: { size?: number; position?: THREE.Vector3 },
  ) => THREE.WebGLRenderTarget;
  dispose: () => void;
}

export interface SkyEnvironmentIblOptions {
  /** テスト用 DI: PMREMGenerator 生成ファクトリ（既定は Three.js 標準 PMREMGenerator） */
  createPmremGenerator?: (renderer: THREE.WebGLRenderer) => PmremGeneratorLike;
}

export interface SkyEnvironmentIblSyncResult {
  baked: boolean;
  disposedPreviousTarget: boolean;
  stateKey: string;
  environmentIntensity: number;
  cloudMarchSteps: number;
  cloudSunSteps: number;
  sigma: number;
}

/**
 * 下半球の地面／海面バウンス反射シェーダー（専用 IBL シーン用）。
 * - Why not `AtmosphericSky` 単体で PMREM をベイクしないか:
 *   `AtmosphericSky` は `rayDir.y < 0` で `elevation = clamp(rayDir.y, 0.0, 1.0) = 0.0` となるため、
 *   下半球全体が明るい地平線色 (`uHorizonColor`) で塗りつぶされる。そのままベイクすると
 *   車体下半分や窓ガラスの下向き反射に明るい空色が回り込み、接地感とプレスラインの締まりが失われる。
 * - How:
 *   上半球 (`y >= 0.04`) は `discard` して `AtmosphericSky`（大気散乱・太陽・月・3D ボリュメトリック雲・星空）を
 *   1 ピクセルも改変せず透過させ、地平線帯 (`y ∈ [-0.04, 0.04]`) から下半球 (`y < -0.04`) だけを
 *   実際の地面色 (`uGroundColor`) と地平線・沿岸海面照り返しへ滑らかにブレンドする。
 */
const GROUND_BOUNCE_VERTEX_SHADER = /* glsl */ `
  varying vec3 vLocalDir;
  void main() {
    vLocalDir = normalize(position);
    gl_Position = projectionMatrix * modelViewMatrix * vec4(position, 1.0);
  }
`;

const GROUND_BOUNCE_FRAGMENT_SHADER = /* glsl */ `
  uniform vec3 uHorizonColor;
  uniform vec3 uGroundColor;
  uniform vec3 uSunColor;
  uniform vec3 uSunDir;
  uniform float uCloudCover;
  uniform float uIsNight;
  uniform float uCoastalMode;

  varying vec3 vLocalDir;

  void main() {
    vec3 dir = normalize(vLocalDir);
    float y = dir.y;
    if (y >= 0.04) {
      discard;
    }

    float blendAlpha = smoothstep(0.04, -0.04, y);
    float downGrad = pow(clamp(-y, 0.0, 1.0), 0.48);

    vec3 groundColor;
    if (uCoastalMode > 0.5) {
      // 沿岸（相模湾）: 深い藍青の海影と太陽方位の水平照り返しバウンス
      vec3 sunDirN = normalize(uSunDir);
      vec2 horizDir = normalize(vec2(dir.x, dir.z) + vec2(1e-5));
      vec2 horizSun = normalize(vec2(sunDirN.x, sunDirN.z) + vec2(1e-5));
      float sunAzCos = max(dot(horizDir, horizSun), 0.0);

      vec3 deepSea = mix(uGroundColor, vec3(0.02, 0.06, 0.12), 0.58);
      vec3 seaHorizon = mix(deepSea, uHorizonColor * 0.52, 0.42);
      groundColor = mix(seaHorizon, deepSea * 0.52, downGrad);

      float clearVisibility = (1.0 - uCloudCover * 0.62) * (1.0 - uIsNight * 0.72);
      float oceanGlare = pow(sunAzCos, 4.5) * exp(-abs(y + 0.14) * 4.2) * clearVisibility;
      groundColor += uSunColor * oceanGlare * 0.95;
    } else {
      // 都市部: アスファルト路面からの暗いバウンス反射（地平線側のみ空色を控えめに馴染ませる）
      vec3 horizonBounce = mix(uGroundColor * 1.25, uHorizonColor * 0.34, 0.36);
      groundColor = mix(horizonBounce, uGroundColor * 0.42, downGrad);
      // 夜間は路面上の街灯バウンスを極薄く付与して車体下端の完全黒潰れを防ぐ
      vec3 urbanNightBounce = vec3(0.85, 0.58, 0.28) * (0.06 * uIsNight) * (1.0 - downGrad);
      groundColor += urbanNightBounce;
    }

    gl_FragColor = vec4(max(groundColor, vec3(0.0)), blendAlpha);
  }
`;

function quantizeFloat(value: number, precision = 100): number {
  const isSafe = Number.isFinite(value);
  if (!isSafe) {
    return 0;
  }
  return Math.round(value * precision);
}

/**
 * 既存の `AtmosphericSky`（`shaders/skyShader.ts` + 3D ボリュメトリック雲シェーダー）から
 * 小さな専用シーン経由で PMREM 環境マップをベイクし、`scene.environment` へ接続する IBL 管理クラス。
 *
 * 【責務と不変条件】
 * 1. 外部 HDRI に依存せず、`weatherSystem.sky` と完全一致する大気散乱・太陽・月・雲をベイクする。
 * 2. 毎フレームは絶対にベイクしない。時間帯・天候・沿岸モード・品質プリセット・空パラメータが
 *    切り替わったタイミングでのみ再ベイクし、旧 `WebGLRenderTarget` を確実に `dispose()` する。
 * 3. `scene.environmentIntensity` は `weather/weatherSystem.ts` の SSOT テーブルから一括同期する。
 */
export class SkyEnvironmentIbl {
  public readonly bakeScene: THREE.Scene;
  public readonly bakeSky: AtmosphericSky;
  public readonly groundBounceMesh: THREE.Mesh;
  public readonly groundBounceMaterial: THREE.ShaderMaterial;

  private readonly renderer: THREE.WebGLRenderer;
  private readonly createPmremGeneratorFn: (renderer: THREE.WebGLRenderer) => PmremGeneratorLike;
  private pmremGenerator: PmremGeneratorLike | null = null;
  private currentTarget: THREE.WebGLRenderTarget | null = null;
  private currentStateKey: string | null = null;
  private bakeCount = 0;
  private disposedTargetCount = 0;

  constructor(renderer: THREE.WebGLRenderer, options: SkyEnvironmentIblOptions = {}) {
    this.renderer = renderer;
    this.createPmremGeneratorFn =
      options.createPmremGenerator ??
      ((targetRenderer) => new THREE.PMREMGenerator(targetRenderer));

    this.bakeScene = new THREE.Scene();
    this.bakeScene.name = "SkyEnvironmentIblBakeScene";

    // Why 半径 24m の専用 AtmosphericSky を持つか:
    // メインシーンの sky.mesh を一時的に付け替えるとメインシーンのグラフ構造やカメラ追従位置を汚すため、
    // 原点 (0, 0, 0) 固定の専用 AtmosphericSky へユニフォームだけを同期して PMREMGenerator.fromScene() へ渡す。
    this.bakeSky = new AtmosphericSky({ radius: 24 });
    this.bakeSky.mesh.position.set(0, 0, 0);
    this.bakeSky.mesh.renderOrder = -10;
    this.bakeScene.add(this.bakeSky.mesh);

    const groundBounceGeo = new THREE.SphereGeometry(12, 32, 16);
    this.groundBounceMaterial = new THREE.ShaderMaterial({
      uniforms: {
        uHorizonColor: { value: new THREE.Color(0xbae6fd) },
        uGroundColor: { value: new THREE.Color(0x526071) },
        uSunColor: { value: new THREE.Color(0xfffaed) },
        uSunDir: { value: new THREE.Vector3(0.35, 0.42, 0.84).normalize() },
        uCloudCover: { value: 0.44 },
        uIsNight: { value: 0.0 },
        uCoastalMode: { value: 0.0 },
      },
      vertexShader: GROUND_BOUNCE_VERTEX_SHADER,
      fragmentShader: GROUND_BOUNCE_FRAGMENT_SHADER,
      side: THREE.BackSide,
      transparent: true,
      depthTest: false,
      depthWrite: false,
      toneMapped: false,
    });
    this.groundBounceMesh = new THREE.Mesh(groundBounceGeo, this.groundBounceMaterial);
    this.groundBounceMesh.name = "SkyIblGroundBounceDome";
    this.groundBounceMesh.frustumCulled = false;
    this.groundBounceMesh.renderOrder = 1;
    this.bakeScene.add(this.groundBounceMesh);
  }

  /**
   * 現在の環境状態キーを無効化し、次回 `sync` 呼び出し時に再ベイクを強制する。
   */
  public invalidate(): void {
    this.currentStateKey = null;
  }

  public getBakeCount(): number {
    return this.bakeCount;
  }

  public getDisposedTargetCount(): number {
    return this.disposedTargetCount;
  }

  public getCurrentStateKey(): string | null {
    return this.currentStateKey;
  }

  public getCurrentTarget(): THREE.WebGLRenderTarget | null {
    return this.currentTarget;
  }

  /**
   * 環境状態（時間帯・天候・沿岸モード・品質プリセット・空シェーダー視覚パラメータ）から
   * 再ベイク要否を判定する決定論的キーを構築する。
   */
  public computeStateKey(
    weatherSystem: WeatherSystem,
    quality: GraphicsQuality,
    isCoastal: boolean,
  ): string {
    const timeOfDay: TimeOfDay = weatherSystem.currentTimeOfDay;
    const weather: WeatherCondition = weatherSystem.currentWeatherCondition;
    const skyU = weatherSystem.sky.material.uniforms;
    const zenithHex = (skyU.uZenithColor.value as THREE.Color).getHex();
    const horizonHex = (skyU.uHorizonColor.value as THREE.Color).getHex();
    const sunHex = (skyU.uSunColor.value as THREE.Color).getHex();
    const cloudCov = quantizeFloat(skyU.uCloudCoverage.value as number, 100);
    const cloudDen = quantizeFloat(skyU.uCloudDensity.value as number, 100);
    const cloudType = quantizeFloat(skyU.uCloudType.value as number, 100);
    const moonInt = quantizeFloat(skyU.uMoonIntensity.value as number, 100);
    const sunDir = skyU.uSunPosition.value as THREE.Vector3;
    const sunSig = `${quantizeFloat(sunDir.x, 50)},${quantizeFloat(sunDir.y, 50)},${quantizeFloat(sunDir.z, 50)}`;
    const groundHex = weatherSystem.getGroundBounceColorHex();
    const modeTag = isCoastal ? "coastal" : "urban";

    return [
      timeOfDay,
      weather,
      modeTag,
      quality,
      zenithHex.toString(16),
      horizonHex.toString(16),
      sunHex.toString(16),
      groundHex.toString(16),
      `${cloudCov}/${cloudDen}/${cloudType}`,
      `${moonInt}`,
      sunSig,
    ].join(":");
  }

  /**
   * 時間帯・天候・品質プリセットの変化を検知したときのみ専用スカイシーンから PMREM を再ベイクし、
   * `scene.environment` と `scene.environmentIntensity` を更新する。
   */
  public sync(
    scene: THREE.Scene,
    weatherSystem: WeatherSystem,
    quality: GraphicsQuality,
    isCoastal: boolean,
  ): SkyEnvironmentIblSyncResult {
    const preset = getGraphicsQualityPreset(quality);
    const timeOfDay = weatherSystem.currentTimeOfDay;
    const weather = weatherSystem.currentWeatherCondition;
    const targetIntensity = getEnvironmentIntensityForEnvironment(timeOfDay, weather, isCoastal);
    const stateKey = this.computeStateKey(weatherSystem, quality, isCoastal);

    const isUnchangedWithActiveTarget =
      this.currentStateKey === stateKey && this.currentTarget !== null;
    if (isUnchangedWithActiveTarget) {
      scene.environment = this.currentTarget!.texture;
      scene.environmentIntensity = targetIntensity;
      return {
        baked: false,
        disposedPreviousTarget: false,
        stateKey,
        environmentIntensity: targetIntensity,
        cloudMarchSteps: preset.iblCloudMarchSteps,
        cloudSunSteps: preset.iblCloudSunSteps,
        sigma: preset.iblSigma,
      };
    }

    // 1. 専用ベイク用 AtmosphericSky を画面上の空（雲シェーダー含む）と完全同期する
    //    品質プリセットのステップ数でベイクコストを制御しつつ、曇天・雨天時は雲込みでベイクする
    this.bakeSky.syncUniformsFrom(weatherSystem.sky, {
      cloudMarchSteps: preset.iblCloudMarchSteps,
      cloudSunSteps: preset.iblCloudSunSteps,
    });

    // 2. 下半球の地面・海面バウンスシェーダーのユニフォームを同期する
    const srcSkyU = weatherSystem.sky.material.uniforms;
    const groundU = this.groundBounceMaterial.uniforms;
    (groundU.uHorizonColor.value as THREE.Color).copy(srcSkyU.uHorizonColor.value as THREE.Color);
    (groundU.uGroundColor.value as THREE.Color).setHex(weatherSystem.getGroundBounceColorHex());
    (groundU.uSunColor.value as THREE.Color).copy(srcSkyU.uSunColor.value as THREE.Color);
    (groundU.uSunDir.value as THREE.Vector3).copy(srcSkyU.uSunPosition.value as THREE.Vector3);
    groundU.uCloudCover.value = srcSkyU.uCloudCoverage.value as number;
    groundU.uIsNight.value = timeOfDay === "night" ? 1.0 : 0.0;
    groundU.uCoastalMode.value = isCoastal ? 1.0 : 0.0;

    // ヘッドレス環境（WebGL コンテキスト非存在）では安全にスキップし、intensity のみ同期する
    const hasGlContext = typeof this.renderer.getContext === "function";
    if (!hasGlContext) {
      scene.environmentIntensity = targetIntensity;
      return {
        baked: false,
        disposedPreviousTarget: false,
        stateKey,
        environmentIntensity: targetIntensity,
        cloudMarchSteps: preset.iblCloudMarchSteps,
        cloudSunSteps: preset.iblCloudSunSteps,
        sigma: preset.iblSigma,
      };
    }

    const startMs = typeof performance !== "undefined" ? performance.now() : Date.now();

    const needsGeneratorInit = this.pmremGenerator === null;
    if (needsGeneratorInit) {
      this.pmremGenerator = this.createPmremGeneratorFn(this.renderer);
      this.pmremGenerator.compileCubemapShader?.();
    }

    const nextTarget = this.pmremGenerator!.fromScene(this.bakeScene, preset.iblSigma, 0.1, 100);
    const previousTarget = this.currentTarget;

    this.currentTarget = nextTarget;
    this.currentStateKey = stateKey;
    this.bakeCount += 1;

    scene.environment = nextTarget.texture;
    scene.environmentIntensity = targetIntensity;

    let disposedPreviousTarget = false;
    const hasPreviousTarget = previousTarget !== null && previousTarget !== nextTarget;
    if (hasPreviousTarget) {
      previousTarget!.dispose();
      this.disposedTargetCount += 1;
      disposedPreviousTarget = true;
    }

    const endMs = typeof performance !== "undefined" ? performance.now() : Date.now();
    const durationMs = Math.max(0, Number((endMs - startMs).toFixed(2)));
    logger.info("environment", "ibl.pmrem.baked", "Baked sky PMREM environment map", {
      timeOfDay,
      weather,
      isCoastal,
      quality,
      environmentIntensity: targetIntensity,
      cloudCoverage: Number((srcSkyU.uCloudCoverage.value as number).toFixed(2)),
      cloudMarchSteps: preset.iblCloudMarchSteps,
      cloudSunSteps: preset.iblCloudSunSteps,
      sigma: preset.iblSigma,
      disposedPreviousTarget,
      bakeCount: this.bakeCount,
      durationMs,
    });

    return {
      baked: true,
      disposedPreviousTarget,
      stateKey,
      environmentIntensity: targetIntensity,
      cloudMarchSteps: preset.iblCloudMarchSteps,
      cloudSunSteps: preset.iblCloudSunSteps,
      sigma: preset.iblSigma,
    };
  }

  public dispose(): void {
    const hasActiveTarget = this.currentTarget !== null;
    if (hasActiveTarget) {
      this.currentTarget!.dispose();
      this.disposedTargetCount += 1;
      this.currentTarget = null;
    }
    this.currentStateKey = null;

    this.pmremGenerator?.dispose();
    this.pmremGenerator = null;

    this.bakeSky.dispose();
    this.groundBounceMesh.geometry.dispose();
    this.groundBounceMaterial.dispose();
  }
}
