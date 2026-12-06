import * as THREE from "three";
import { computeScaledRenderDimensions, getGraphicsQualityPreset } from "../core/graphicsQuality";
import type { GraphicsQuality, TimeOfDay, WeatherCondition } from "../types";
import type { WeatherSystem } from "../weather/weatherSystem";
import { DepthFogPass } from "./depthFog";
import { LensFlarePass } from "./lensFlare";
import { MotionBlurPass, type MotionBlurCameraMode } from "./motionBlur";

export interface RenderPipelineFrameParams {
  scene: THREE.Scene;
  camera: THREE.PerspectiveCamera;
  quality: GraphicsQuality;
  isTitleScreenDismissed: boolean;
  motionBlurEnabled: boolean;
  speedKmh: number;
  cameraMode: MotionBlurCameraMode;
  exposure?: number;
}

interface IblEnvironmentPalette {
  zenith: number;
  horizon: number;
  ground: number;
  baseIntensity: number;
}

const IBL_TIME_PALETTES: Record<TimeOfDay, IblEnvironmentPalette> = {
  morning: { zenith: 0x3b82f6, horizon: 0xfecdd3, ground: 0x1e293b, baseIntensity: 0.62 },
  day: { zenith: 0x0ea5e9, horizon: 0xbae6fd, ground: 0x475569, baseIntensity: 0.78 },
  sunset: { zenith: 0x4c1d95, horizon: 0xf97316, ground: 0x451a03, baseIntensity: 0.48 },
  night: { zenith: 0x020617, horizon: 0x1e293b, ground: 0x020617, baseIntensity: 0.16 },
};

const WEATHER_IBL_MULTIPLIER: Record<WeatherCondition, number> = {
  clear: 1.0,
  cloudy: 0.72,
  rain: 0.55,
};

/**
 * 統合描画・ポストプロセス・IBL パイプライン (`RenderPipeline`)
 *
 * 【責務】
 * 1. `DepthFogPass` / `LensFlarePass` / `MotionBlurPass` のライフサイクル・リサイズ・描画順序を統括。
 * 2. 最終画面（`target === null`）へ出力するパスにのみ `setOutputToScreen(true)`（ACESFilmic + sRGB）を有効化し、
 *    低画質直接描画パスと高・中画質ポストプロセスパス間のトーン・色空間を完全一致させる。
 * 3. `DepthFogPass` 実行中は `scene.fog` を一時無効化して二重フォグを根絶し、バイパス時のみ `scene.fog` を使用する。
 * 4. 時間帯 (`TimeOfDay`) × 天候 (`WeatherCondition`) に応じた軽量 PMREM IBL 環境マップを生成・キャッシュし、
 *    破棄時にすべての `WebGLRenderTarget` を確実に解放する。
 */
export class RenderPipeline {
  public readonly depthFogPass: DepthFogPass;
  public readonly lensFlarePass: LensFlarePass;
  public readonly motionBlurPass: MotionBlurPass;

  private readonly renderer: THREE.WebGLRenderer;
  private pmremGenerator: THREE.PMREMGenerator | null = null;
  private iblCache = new Map<string, THREE.WebGLRenderTarget>();
  private currentIblKey: string | null = null;

  constructor(
    renderer: THREE.WebGLRenderer,
    camera: THREE.PerspectiveCamera,
    viewportWidth: number,
    viewportHeight: number,
    initialQuality: GraphicsQuality = "high",
  ) {
    this.renderer = renderer;
    const preset = getGraphicsQualityPreset(initialQuality);
    const scaled = computeScaledRenderDimensions(viewportWidth, viewportHeight, preset.renderScale);

    this.depthFogPass = new DepthFogPass(scaled.width, scaled.height, camera, { renderer });
    this.lensFlarePass = new LensFlarePass(scaled.width, scaled.height, { renderer });
    this.motionBlurPass = new MotionBlurPass(scaled.width, scaled.height, renderer);
  }

  public setSize(viewportWidth: number, viewportHeight: number, quality: GraphicsQuality): void {
    const preset = getGraphicsQualityPreset(quality);
    const scaled = computeScaledRenderDimensions(viewportWidth, viewportHeight, preset.renderScale);
    this.depthFogPass.setSize(scaled.width, scaled.height);
    this.lensFlarePass.setSize(scaled.width, scaled.height);
    this.motionBlurPass.setSize(scaled.width, scaled.height);
  }

  /**
   * 時間帯 × 天候パラメータをポストプロセス群および PMREM IBL へ同期する。
   */
  public syncEnvironment(
    scene: THREE.Scene,
    weatherSystem: WeatherSystem,
    quality: GraphicsQuality,
  ): void {
    const flareCfg = weatherSystem.getLensFlareConfig();
    const sunHex = weatherSystem.getSunColor().getHex();
    const isRain = weatherSystem.currentWeatherCondition === "rain";
    const isCloudy = weatherSystem.currentWeatherCondition === "cloudy";
    const isSunset = weatherSystem.currentTimeOfDay === "sunset";
    const isNight = weatherSystem.currentTimeOfDay === "night";
    const activePreset = getGraphicsQualityPreset(quality);

    this.lensFlarePass.setParams({
      enabled: flareCfg.enabled && activePreset.postProcessLensFlare,
      intensity: flareCfg.intensity,
      flareColor: flareCfg.color,
      sunColor: sunHex,
    });
    this.lensFlarePass.setSunWorldPosition(weatherSystem.getSunWorldPosition());

    const baseInscatter = isNight ? 0.08 : isSunset ? 1.2 : 0.72;
    const weatherInscatterMult = isRain ? 0.12 : isCloudy ? 0.35 : 1.0;

    this.depthFogPass.setFogParams({
      fogColor: weatherSystem.fogColorHex,
      sunColor: sunHex,
      sunDirection: weatherSystem.getSunDirection(),
      density: weatherSystem.fogDensity * 1.5,
      heightFalloff: isRain ? 0.08 : isCloudy ? 0.06 : isSunset ? 0.05 : 0.035,
      inscatteringIntensity: baseInscatter * weatherInscatterMult,
    });

    this.updateEnvironmentIbl(
      scene,
      weatherSystem.currentTimeOfDay,
      weatherSystem.currentWeatherCondition,
    );
  }

  /**
   * 時間帯 × 天候ごとの軽量 PMREM 環境マップを遅延生成・キャッシュ適用する。
   */
  public updateEnvironmentIbl(
    scene: THREE.Scene,
    timeOfDay: TimeOfDay,
    weather: WeatherCondition,
  ): void {
    const cacheKey = `${timeOfDay}:${weather}`;
    const palette = IBL_TIME_PALETTES[timeOfDay];
    const weatherMult = WEATHER_IBL_MULTIPLIER[weather];
    const targetIntensity = palette.baseIntensity * weatherMult;

    if (this.currentIblKey === cacheKey && this.iblCache.has(cacheKey)) {
      scene.environmentIntensity = targetIntensity;
      return;
    }

    let envRT: THREE.WebGLRenderTarget | null = this.iblCache.get(cacheKey) ?? null;
    if (!envRT) {
      envRT = this.buildLightweightPmrem(palette, weather);
      if (!envRT) {
        scene.environmentIntensity = targetIntensity;
        return;
      }
      this.iblCache.set(cacheKey, envRT);
    }

    scene.environment = envRT.texture;
    scene.environmentIntensity = targetIntensity;
    this.currentIblKey = cacheKey;
  }

  private buildLightweightPmrem(
    palette: IblEnvironmentPalette,
    weather: WeatherCondition,
  ): THREE.WebGLRenderTarget | null {
    // ヘッドレス環境など PMREM が利用できない場合は安全にスキップ
    const hasGlContext = typeof this.renderer.getContext === "function";
    if (!hasGlContext) {
      return null;
    }

    if (!this.pmremGenerator) {
      this.pmremGenerator = new THREE.PMREMGenerator(this.renderer);
      this.pmremGenerator.compileEquirectangularShader();
    }

    const envScene = new THREE.Scene();
    const skyBlend = weather === "rain" ? 0.65 : weather === "cloudy" ? 0.42 : 0.0;
    const overcastColor = new THREE.Color(0x334155);
    const zenithColor = new THREE.Color(palette.zenith).lerp(overcastColor, skyBlend);
    const horizonColor = new THREE.Color(palette.horizon).lerp(overcastColor, skyBlend);
    const groundColor = new THREE.Color(palette.ground);

    const hemi = new THREE.HemisphereLight(zenithColor, groundColor, 1.4);
    envScene.add(hemi);

    const domeGeo = new THREE.SphereGeometry(20, 16, 12);
    const domeMat = new THREE.MeshBasicMaterial({
      color: horizonColor,
      side: THREE.BackSide,
    });
    const domeMesh = new THREE.Mesh(domeGeo, domeMat);
    envScene.add(domeMesh);

    const envRT = this.pmremGenerator.fromScene(envScene, 0.04);
    domeGeo.dispose();
    domeMat.dispose();
    return envRT;
  }

  /**
   * 1 フレーム分の描画を実行する。
   * - ポストプロセスバイパス時: `scene.fog` を有効なまま直接画面 (`null`) へ描画
   * - ポストプロセス実行時: `scene.fog` を一時退避して二重フォグを防ぎ、最終出力パスにのみ ACESFilmic + sRGB を適用
   */
  public render(params: RenderPipelineFrameParams): void {
    const {
      scene,
      camera,
      quality,
      isTitleScreenDismissed,
      motionBlurEnabled,
      speedKmh,
      cameraMode,
    } = params;
    const exposure = params.exposure ?? this.renderer.toneMappingExposure ?? 1.1;

    const activePreset = getGraphicsQualityPreset(quality);
    const shouldRunLensFlarePass = isTitleScreenDismissed && activePreset.postProcessLensFlare;
    const shouldRunMotionBlurPass = isTitleScreenDismissed && motionBlurEnabled;
    const canRenderDirectlyToScreen = !shouldRunLensFlarePass && !shouldRunMotionBlurPass;

    if (canRenderDirectlyToScreen) {
      this.renderer.setRenderTarget(null);
      this.renderer.render(scene, camera);
      return;
    }

    // Why scene.fog を一時退避するか:
    // DepthFogPass と Three.js 標準 scene.fog が二重適用されると遠景コントラストが過剰減衰するため。
    const savedFog = scene.fog;
    scene.fog = null;
    try {
      this.renderer.setRenderTarget(this.depthFogPass.renderTarget);
      this.renderer.render(scene, camera);
    } finally {
      scene.fog = savedFog;
    }

    if (shouldRunLensFlarePass) {
      this.depthFogPass.setOutputToScreen(false);
      this.depthFogPass.render(
        this.renderer,
        this.depthFogPass.renderTarget.texture,
        this.lensFlarePass.renderTarget,
      );

      this.lensFlarePass.updateSunPosition(camera);
      if (shouldRunMotionBlurPass) {
        this.lensFlarePass.setOutputToScreen(false);
        this.lensFlarePass.render(
          this.renderer,
          this.lensFlarePass.renderTarget.texture,
          this.depthFogPass.renderTarget.depthTexture,
          this.motionBlurPass.renderTarget,
        );

        this.motionBlurPass.update(speedKmh, true, {
          cameraNear: camera.near,
          cameraFar: camera.far,
          cameraMode,
        });
        this.motionBlurPass.setOutputToScreen(true, exposure);
        this.motionBlurPass.renderFromTexture(
          this.renderer,
          this.motionBlurPass.renderTarget.texture,
          null,
          this.depthFogPass.renderTarget.depthTexture,
        );
      } else {
        this.lensFlarePass.setOutputToScreen(true, exposure);
        this.lensFlarePass.render(
          this.renderer,
          this.lensFlarePass.renderTarget.texture,
          this.depthFogPass.renderTarget.depthTexture,
          null,
        );
      }
      return;
    }

    this.depthFogPass.setOutputToScreen(false);
    this.depthFogPass.render(
      this.renderer,
      this.depthFogPass.renderTarget.texture,
      this.motionBlurPass.renderTarget,
    );
    this.motionBlurPass.update(speedKmh, true, {
      cameraNear: camera.near,
      cameraFar: camera.far,
      cameraMode,
    });
    this.motionBlurPass.setOutputToScreen(true, exposure);
    this.motionBlurPass.renderFromTexture(
      this.renderer,
      this.motionBlurPass.renderTarget.texture,
      null,
      this.depthFogPass.renderTarget.depthTexture,
    );
  }

  public dispose(): void {
    this.depthFogPass.dispose();
    this.lensFlarePass.dispose();
    this.motionBlurPass.dispose();

    for (const envRT of this.iblCache.values()) {
      envRT.dispose();
    }
    this.iblCache.clear();
    this.currentIblKey = null;

    this.pmremGenerator?.dispose();
    this.pmremGenerator = null;
  }
}
