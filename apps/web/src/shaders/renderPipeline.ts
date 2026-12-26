import * as THREE from "three";
import { EffectComposer } from "three/examples/jsm/postprocessing/EffectComposer.js";
import { OutputPass } from "three/examples/jsm/postprocessing/OutputPass.js";
import { Pass } from "three/examples/jsm/postprocessing/Pass.js";
import { computeScaledRenderDimensions, getGraphicsQualityPreset } from "../core/graphicsQuality";
import type { GraphicsQuality } from "../types";
import type { WeatherSystem } from "../weather/weatherSystem";
import { BloomFxaaPass, type BodycamOpticalParams } from "./bloomFxaaPass";
import {
  CsmSunController,
  resolveCsmSafeShadowMapType,
  type CsmSunDiagnostics,
  type CsmSunSyncStats,
} from "./csmSun";
import { DepthFogPass } from "./depthFog";
import { GtaoPassController, type GtaoDiagnostics, type GtaoOutputMode } from "./gtaoPass";
import { LensFlarePass } from "./lensFlare";
import { MotionBlurPass, type MotionBlurCameraMode } from "./motionBlur";
import { resolvePostProcessRenderTargetType, resolvePostProcessSamples } from "./postProcessUtils";
import { SkyEnvironmentIbl, type SkyEnvironmentIblSyncResult } from "./skyEnvironmentIbl";

export interface RenderPipelineFrameParams {
  scene: THREE.Scene;
  camera: THREE.PerspectiveCamera;
  quality: GraphicsQuality;
  isTitleScreenDismissed: boolean;
  motionBlurEnabled: boolean;
  speedKmh: number;
  cameraMode: MotionBlurCameraMode | "walk";
  exposure?: number;
  /** 自動露出適応・フィルムグレイン更新用のフレーム間隔 [s] */
  dt?: number;
  /** ボディカム粒子ノイズ等のアニメーション用経過秒 [s] */
  elapsedSec?: number;
}

/**
 * 3D シーンを WebGL2 MSAA (samples: 4) + HalfFloat + DepthTexture レンダーターゲットへ描画する専用パス。
 * Why not EffectComposer の ping-pong バッファへ直接 DepthTexture を持たせないか:
 * DepthFog / LensFlare / MotionBlur の 3 パスすべてがシーン深度を参照するため、
 * ping-pong ターゲットへ深度テクスチャを乗せると 2 パス目以降で描画先 FBO とサンプル元 tDepth が衝突し
 * WebGL2 フィードバックループ（GL_INVALID_OPERATION）が発生するため。
 */
class SceneDepthMsaaPass extends Pass {
  public scene: THREE.Scene | null = null;
  public camera: THREE.Camera | null = null;
  private readonly sceneTarget: THREE.WebGLRenderTarget;

  constructor(sceneTarget: THREE.WebGLRenderTarget) {
    super();
    this.sceneTarget = sceneTarget;
    this.needsSwap = false;
  }

  public override render(renderer: THREE.WebGLRenderer): void {
    if (!this.scene || !this.camera) {
      return;
    }

    // Why scene.fog を一時退避するか:
    // DepthFogPass と Three.js 標準 scene.fog が二重適用されると遠景コントラストが過剰減衰するため。
    const savedFog = this.scene.fog;
    this.scene.fog = null;
    try {
      renderer.setRenderTarget(this.sceneTarget);
      renderer.render(this.scene, this.camera);
    } finally {
      this.scene.fog = savedFog;
    }
  }
}

class GtaoComposerPass extends Pass {
  public scene: THREE.Scene | null = null;
  public camera: THREE.PerspectiveCamera | null = null;
  private readonly gtaoController: GtaoPassController;
  private readonly sceneTarget: THREE.WebGLRenderTarget;

  constructor(gtaoController: GtaoPassController, sceneTarget: THREE.WebGLRenderTarget) {
    super();
    this.gtaoController = gtaoController;
    this.sceneTarget = sceneTarget;
    this.needsSwap = true;
  }

  public override setSize(width: number, height: number): void {
    this.gtaoController.setSize(width, height);
  }

  public override render(
    renderer: THREE.WebGLRenderer,
    writeBuffer: THREE.WebGLRenderTarget,
    _readBuffer: THREE.WebGLRenderTarget,
    deltaTime: number,
    maskActive: boolean,
  ): void {
    const activeScene = this.scene;
    const activeCamera = this.camera;
    const isMissingSceneOrCamera = activeScene === null || activeCamera === null;
    if (isMissingSceneOrCamera) {
      return;
    }
    this.gtaoController.render(
      renderer,
      activeScene,
      activeCamera,
      this.sceneTarget,
      writeBuffer,
      deltaTime,
      maskActive,
    );
  }
}

class DepthFogComposerPass extends Pass {
  private readonly depthFogPass: DepthFogPass;
  private readonly readInputFromComposer: () => boolean;

  constructor(depthFogPass: DepthFogPass, readInputFromComposer: () => boolean) {
    super();
    this.depthFogPass = depthFogPass;
    this.readInputFromComposer = readInputFromComposer;
    this.needsSwap = true;
  }

  public override setSize(width: number, height: number): void {
    this.depthFogPass.setSize(width, height);
  }

  public override render(
    renderer: THREE.WebGLRenderer,
    writeBuffer: THREE.WebGLRenderTarget,
    readBuffer: THREE.WebGLRenderTarget,
  ): void {
    this.depthFogPass.setOutputToScreen(false);
    const target = this.renderToScreen ? null : writeBuffer;
    const inputTexture = this.readInputFromComposer()
      ? readBuffer.texture
      : this.depthFogPass.renderTarget.texture;
    this.depthFogPass.render(renderer, inputTexture, target);
  }
}

class LensFlareComposerPass extends Pass {
  private readonly lensFlarePass: LensFlarePass;
  private readonly sceneTarget: THREE.WebGLRenderTarget;

  constructor(lensFlarePass: LensFlarePass, sceneTarget: THREE.WebGLRenderTarget) {
    super();
    this.lensFlarePass = lensFlarePass;
    this.sceneTarget = sceneTarget;
    this.needsSwap = true;
  }

  public override setSize(width: number, height: number): void {
    this.lensFlarePass.setSize(width, height);
  }

  public override render(
    renderer: THREE.WebGLRenderer,
    writeBuffer: THREE.WebGLRenderTarget,
    readBuffer: THREE.WebGLRenderTarget,
  ): void {
    this.lensFlarePass.setOutputToScreen(false);
    const target = this.renderToScreen ? null : writeBuffer;
    this.lensFlarePass.render(renderer, readBuffer.texture, this.sceneTarget.depthTexture, target);
  }
}

class MotionBlurComposerPass extends Pass {
  private readonly motionBlurPass: MotionBlurPass;
  private readonly sceneTarget: THREE.WebGLRenderTarget;

  constructor(motionBlurPass: MotionBlurPass, sceneTarget: THREE.WebGLRenderTarget) {
    super();
    this.motionBlurPass = motionBlurPass;
    this.sceneTarget = sceneTarget;
    this.needsSwap = true;
  }

  public override setSize(width: number, height: number): void {
    this.motionBlurPass.setSize(width, height);
  }

  public override render(
    renderer: THREE.WebGLRenderer,
    writeBuffer: THREE.WebGLRenderTarget,
    readBuffer: THREE.WebGLRenderTarget,
  ): void {
    this.motionBlurPass.setOutputToScreen(false);
    const target = this.renderToScreen ? null : writeBuffer;
    this.motionBlurPass.renderFromTexture(
      renderer,
      readBuffer.texture,
      target,
      this.sceneTarget.depthTexture,
    );
  }
}

class BloomLinearComposerPass extends Pass {
  private readonly bloomFxaaPass: BloomFxaaPass;
  private readonly onExposureUpdated?: () => void;

  constructor(bloomFxaaPass: BloomFxaaPass, onExposureUpdated?: () => void) {
    super();
    this.bloomFxaaPass = bloomFxaaPass;
    this.onExposureUpdated = onExposureUpdated;
    this.needsSwap = true;
  }

  public override setSize(width: number, height: number): void {
    this.bloomFxaaPass.setSize(width, height);
  }

  public override render(
    renderer: THREE.WebGLRenderer,
    writeBuffer: THREE.WebGLRenderTarget,
    readBuffer: THREE.WebGLRenderTarget,
    deltaTime: number,
  ): void {
    const target = this.renderToScreen ? null : writeBuffer;
    this.bloomFxaaPass.renderLinearComposite(renderer, readBuffer.texture, target, deltaTime);
    this.onExposureUpdated?.();
  }
}

class PostOutputFxaaComposerPass extends Pass {
  private readonly bloomFxaaPass: BloomFxaaPass;

  constructor(bloomFxaaPass: BloomFxaaPass) {
    super();
    this.bloomFxaaPass = bloomFxaaPass;
    this.needsSwap = false;
  }

  public override render(
    renderer: THREE.WebGLRenderer,
    writeBuffer: THREE.WebGLRenderTarget,
    readBuffer: THREE.WebGLRenderTarget,
  ): void {
    const target = this.renderToScreen ? null : writeBuffer;
    this.bloomFxaaPass.renderFxaa(renderer, readBuffer.texture, target, false);
  }
}

/**
 * 統合描画・ポストプロセス・IBL パイプライン (`RenderPipeline`)
 *
 * 【責務】
 * 1. `EffectComposer`（HalfFloat レンダーターゲット）上で
 *    `SceneDepthMsaaPass` (WebGL2 MSAA samples:4 + HalfFloat + DepthTexture) →
 *    `GtaoPass` (Linear HDR 接地 AO・品質プリセット連動 High=1.0x / Medium=0.5x / Low=OFF) →
 *    `DepthFogPass` → `LensFlarePass` (動的) → `MotionBlurPass` (動的) →
 *    `BloomLinearPass` (Linear HDR) → `OutputPass` (ACESFilmic + SRGBColorSpace) →
 *    `FxaaPass` (品質プリセット連動・任意) の単一出力順序を統括する。
 *    Why GTAO を DepthFog より前（RenderPass 直後）に置くか:
 *    遠景フォグはカメラと建物の間の大気散乱であり、フォグ後に AO を乗算すると霧で霞んだ遠景が不自然に黒ずむため。
 * 2. トーンマッピングおよび Linear→sRGB 変換はチェーン末尾の Three.js 公式 `OutputPass` で
 *    1 度だけ適用し、直接描画（タイトル画面・Low 画質）と同一の ACES カーブへ統一する。
 * 3. `DepthFogPass` 実行中は `scene.fog` を一時無効化して二重フォグを根絶し、バイパス時のみ `scene.fog` を使用する。
 * 4. 既存の `AtmosphericSky`（`skyShader.ts` + 雲シェーダー）から専用シーン経由で PMREM 環境マップをベイクし、
 *    時間帯・天候切替時のみ再ベイク（旧ターゲットは `dispose()`）して `scene.environment` へ接続する（`SkyEnvironmentIbl` へ委譲）。
 */
export class RenderPipeline {
  public readonly gtaoPass: GtaoPassController;
  public readonly depthFogPass: DepthFogPass;
  public readonly lensFlarePass: LensFlarePass;
  public readonly motionBlurPass: MotionBlurPass;
  public readonly bloomFxaaPass: BloomFxaaPass;
  public readonly outputPass: OutputPass;
  public readonly composer: EffectComposer;
  public readonly sceneRenderTarget: THREE.WebGLRenderTarget;
  public readonly csmSun: CsmSunController;

  private readonly renderer: THREE.WebGLRenderer;
  private readonly camera: THREE.PerspectiveCamera;
  private readonly scenePass: SceneDepthMsaaPass;
  private readonly gtaoComposerPass: GtaoComposerPass;
  private readonly depthFogComposerPass: DepthFogComposerPass;
  private readonly lensFlareComposerPass: LensFlareComposerPass;
  private readonly motionBlurComposerPass: MotionBlurComposerPass;
  private readonly bloomComposerPass: BloomLinearComposerPass;
  private readonly fxaaComposerPass: PostOutputFxaaComposerPass;
  private readonly postProcessRtType: THREE.TextureDataType;
  private activeQuality: GraphicsQuality;
  private activeMsaaSamples: number;
  private skyEnvironmentIbl: SkyEnvironmentIbl | null = null;
  private coastalIblMode = false;

  constructor(
    renderer: THREE.WebGLRenderer,
    camera: THREE.PerspectiveCamera,
    viewportWidth: number,
    viewportHeight: number,
    initialQuality: GraphicsQuality = "high",
  ) {
    this.renderer = renderer;
    this.camera = camera;
    this.activeQuality = initialQuality;
    this.csmSun = new CsmSunController();
    const preset = getGraphicsQualityPreset(initialQuality);
    const scaled = computeScaledRenderDimensions(viewportWidth, viewportHeight, preset.renderScale);
    this.postProcessRtType = resolvePostProcessRenderTargetType(renderer);
    this.activeMsaaSamples = resolvePostProcessSamples(preset.msaaSamples, renderer);
    const initialFxaaEnabled = this.resolveEffectiveFxaa(
      preset.msaaSamples,
      preset.postProcessFxaa,
    );

    this.depthFogPass = new DepthFogPass(scaled.width, scaled.height, camera, {
      renderer,
      samples: this.activeMsaaSamples,
    });
    this.sceneRenderTarget = this.depthFogPass.renderTarget;
    this.gtaoPass = new GtaoPassController(
      renderer,
      camera,
      this.sceneRenderTarget.depthTexture as THREE.DepthTexture,
      scaled.width,
      scaled.height,
      initialQuality,
    );
    this.lensFlarePass = new LensFlarePass(scaled.width, scaled.height, { renderer });
    this.motionBlurPass = new MotionBlurPass(scaled.width, scaled.height, renderer);
    this.bloomFxaaPass = new BloomFxaaPass(scaled.width, scaled.height, {
      renderer,
      fxaaEnabled: initialFxaaEnabled,
    });

    // Why EffectComposer の ping-pong RT を HalfFloat + samples: 0 にするか:
    // 3D ジオメトリのハードウェア MSAA は sceneRenderTarget (samples: 4) で解決済みであり、
    // フルスクリーンクアッド同士の ping-pong に MSAA を付けると視覚効果ゼロのまま VRAM・帯域を 4 倍消費するため。
    const composerRenderTarget = new THREE.WebGLRenderTarget(scaled.width, scaled.height, {
      minFilter: THREE.LinearFilter,
      magFilter: THREE.LinearFilter,
      format: THREE.RGBAFormat,
      type: this.postProcessRtType,
      samples: 0,
      depthBuffer: false,
    });
    composerRenderTarget.texture.name = "RenderPipeline.ComposerRT1";

    this.composer = new EffectComposer(renderer, composerRenderTarget);
    // Why setPixelRatio(1) に固定するか:
    // main.ts から既に DPR 乗算済みの物理ピクセル寸法を受け取っているため二重乗算を防ぐ。
    this.composer.setPixelRatio(1);

    this.scenePass = new SceneDepthMsaaPass(this.sceneRenderTarget);
    this.gtaoComposerPass = new GtaoComposerPass(this.gtaoPass, this.sceneRenderTarget);
    this.gtaoComposerPass.enabled = this.gtaoPass.isEffectivelyEnabled(initialQuality);
    this.depthFogComposerPass = new DepthFogComposerPass(
      this.depthFogPass,
      () => this.gtaoComposerPass.enabled,
    );
    this.lensFlareComposerPass = new LensFlareComposerPass(
      this.lensFlarePass,
      this.sceneRenderTarget,
    );
    this.motionBlurComposerPass = new MotionBlurComposerPass(
      this.motionBlurPass,
      this.sceneRenderTarget,
    );
    this.bloomComposerPass = new BloomLinearComposerPass(this.bloomFxaaPass, () => {
      const isAutoExp = this.bloomFxaaPass.isAutoExposureEnabled();
      if (isAutoExp) {
        this.renderer.toneMappingExposure = this.bloomFxaaPass.getCurrentExposure();
      }
    });
    this.outputPass = new OutputPass();
    this.preconfigureOutputPassDefines();
    this.fxaaComposerPass = new PostOutputFxaaComposerPass(this.bloomFxaaPass);
    this.fxaaComposerPass.enabled = initialFxaaEnabled;

    this.composer.addPass(this.scenePass);
    this.composer.addPass(this.gtaoComposerPass);
    this.composer.addPass(this.depthFogComposerPass);
    this.composer.addPass(this.lensFlareComposerPass);
    this.composer.addPass(this.motionBlurComposerPass);
    this.composer.addPass(this.bloomComposerPass);
    this.composer.addPass(this.outputPass);
    this.composer.addPass(this.fxaaComposerPass);
  }

  private preconfigureOutputPassDefines(): void {
    const toneMapping = this.renderer.toneMapping ?? THREE.ACESFilmicToneMapping;
    const outputColorSpace = this.renderer.outputColorSpace ?? THREE.SRGBColorSpace;
    const defines: Record<string, string> = {};
    const isSrgbOutput = THREE.ColorManagement.getTransfer(outputColorSpace) === THREE.SRGBTransfer;
    if (isSrgbOutput) {
      defines.SRGB_TRANSFER = "";
    }
    if (toneMapping === THREE.ACESFilmicToneMapping) {
      defines.ACES_FILMIC_TONE_MAPPING = "";
    } else if (toneMapping === THREE.AgXToneMapping) {
      defines.AGX_TONE_MAPPING = "";
    } else if (toneMapping === THREE.NeutralToneMapping) {
      defines.NEUTRAL_TONE_MAPPING = "";
    } else if (toneMapping === THREE.LinearToneMapping) {
      defines.LINEAR_TONE_MAPPING = "";
    } else if (toneMapping === THREE.ReinhardToneMapping) {
      defines.REINHARD_TONE_MAPPING = "";
    } else if (toneMapping === THREE.CineonToneMapping) {
      defines.CINEON_TONE_MAPPING = "";
    }
    this.outputPass.material.defines = defines;
    this.outputPass.material.needsUpdate = true;
  }

  private resolveEffectiveFxaa(requestedMsaaSamples: number, presetFxaa: boolean): boolean {
    // Why MSAA 要求時に実効 samples === 0 なら FXAA へ自動フォールバックするか:
    // high プリセットは WebGL2 MSAA 4x により FXAA を省いて文字鮮明さを確保する設計だが、
    // WebGL1 等で MSAA 非対応の場合は AA 皆無になってしまうため FXAA で安全に補完する。
    const needsMsaaUnavailableFallback = requestedMsaaSamples > 0 && this.activeMsaaSamples === 0;
    return presetFxaa || needsMsaaUnavailableFallback;
  }

  private applyQualityAntiAliasing(quality: GraphicsQuality): {
    msaaSamples: number;
    fxaaEnabled: boolean;
  } {
    this.activeQuality = quality;
    const preset = getGraphicsQualityPreset(quality);
    this.activeMsaaSamples = this.depthFogPass.setSamples(preset.msaaSamples, this.renderer);
    const fxaaEnabled = this.resolveEffectiveFxaa(preset.msaaSamples, preset.postProcessFxaa);
    this.bloomFxaaPass.setParams({ fxaaEnabled });
    this.fxaaComposerPass.enabled = fxaaEnabled || this.bloomFxaaPass.hasFilmGrain();
    this.gtaoPass.setQuality(quality, this.sceneRenderTarget.width, this.sceneRenderTarget.height);
    this.gtaoComposerPass.enabled = this.gtaoPass.isEffectivelyEnabled(quality);
    return { msaaSamples: this.activeMsaaSamples, fxaaEnabled };
  }

  public getGtaoDiagnostics(): GtaoDiagnostics {
    return this.gtaoPass.getDiagnostics();
  }

  public setGtaoOutputMode(mode: GtaoOutputMode): void {
    this.gtaoPass.setOutputMode(mode);
  }

  public getActiveMsaaSamples(): number {
    return this.activeMsaaSamples;
  }

  public isFxaaEffectivelyEnabled(): boolean {
    return this.bloomFxaaPass.isFxaaEnabled();
  }

  public getPostProcessRenderTargetType(): THREE.TextureDataType {
    return this.postProcessRtType;
  }

  public getPostProcessCompileTargets(): Array<{ name: string; material: THREE.ShaderMaterial }> {
    return [
      ...this.gtaoPass.getCompileTargets(),
      { name: "DepthFog", material: this.depthFogPass.material },
      { name: "LensFlare", material: this.lensFlarePass.material },
      { name: "MotionBlur", material: this.motionBlurPass.material },
      ...this.bloomFxaaPass.getPrebuildTargets(),
      { name: "Output", material: this.outputPass.material },
    ];
  }

  public getAutoExposureCompileTargets(): Array<{ name: string; material: THREE.ShaderMaterial }> {
    return this.bloomFxaaPass.getAutoExposurePrebuildTargets();
  }

  public setCoastalIblMode(enabled: boolean): void {
    const isChanged = this.coastalIblMode !== enabled;
    this.coastalIblMode = enabled;
    if (isChanged) {
      this.skyEnvironmentIbl?.invalidate();
    }
  }

  public isCoastalIblMode(): boolean {
    return this.coastalIblMode;
  }

  public getSkyEnvironmentIbl(): SkyEnvironmentIbl {
    if (!this.skyEnvironmentIbl) {
      this.skyEnvironmentIbl = new SkyEnvironmentIbl(this.renderer);
    }
    return this.skyEnvironmentIbl;
  }

  public setAutoExposureEnabled(
    enabled: boolean,
    options?: { minExposure?: number; maxExposure?: number; targetKey?: number },
  ): void {
    this.bloomFxaaPass.setAutoExposureEnabled(enabled, options);
  }

  public setBodycamParams(params: BodycamOpticalParams): void {
    this.bloomFxaaPass.setBodycamParams(params);
  }

  public setSize(viewportWidth: number, viewportHeight: number, quality: GraphicsQuality): void {
    const preset = getGraphicsQualityPreset(quality);
    const scaled = computeScaledRenderDimensions(viewportWidth, viewportHeight, preset.renderScale);
    this.applyQualityAntiAliasing(quality);
    this.composer.setSize(scaled.width, scaled.height);
    if (this.csmSun.isEnabled()) {
      this.csmSun.updateFrustums(this.camera);
    }
  }

  public updateCsmSun(camera: THREE.PerspectiveCamera, weatherSystem: WeatherSystem): boolean {
    const isCsmEnabled = this.csmSun.isEnabled();
    if (!isCsmEnabled) {
      return false;
    }
    this.csmSun.update(camera, weatherSystem);
    return true;
  }

  public updateCsmFrustums(camera: THREE.PerspectiveCamera): void {
    if (this.csmSun.isEnabled()) {
      this.csmSun.updateFrustums(camera);
    }
  }

  public syncAllCsmMaterials(scene: THREE.Scene): CsmSunSyncStats {
    return this.csmSun.syncAllMaterials(scene);
  }

  public getCsmDiagnostics(): CsmSunDiagnostics {
    return this.csmSun.getDiagnostics();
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
    const sunDirection = weatherSystem.getSunDirection();
    const isRain = weatherSystem.currentWeatherCondition === "rain";
    const isCloudy = weatherSystem.currentWeatherCondition === "cloudy";
    const isSunset = weatherSystem.currentTimeOfDay === "sunset";
    const isNight = weatherSystem.currentTimeOfDay === "night";
    const isCoastal = this.coastalIblMode || weatherSystem.isCoastalPresetActive();
    const activePreset = getGraphicsQualityPreset(quality);

    this.lensFlarePass.setParams({
      enabled: flareCfg.enabled && activePreset.postProcessLensFlare,
      intensity: flareCfg.intensity,
      flareColor: flareCfg.color,
      sunColor: sunHex,
      // 沿岸では強い横一直線アナモルフィック条や大ゴーストリングが江の島に被るのを抑える
      streakIntensity: isCoastal ? 0.22 : 1.2,
      ghostIntensity: isCoastal ? 0.16 : 0.8,
      haloIntensity: isCoastal ? 0.14 : 0.5,
    });
    this.lensFlarePass.setSunWorldPosition(weatherSystem.getSunWorldPosition());

    const baseInscatter = isNight ? 0.08 : isSunset ? (isCoastal ? 1.15 : 1.05) : 0.55;
    const weatherInscatterMult = isRain ? 0.14 : isCloudy ? 0.35 : 1.0;
    // Why 昼晴天時のフォグ倍率を 0.72 に抑えるか:
    // 従来の 1.5 倍では日中の遠景・丸の内ビル群が白っぽく霞みすぎてコントラストが抜けていたため。
    const fogDensityScale = isCoastal
      ? 1.0
      : isRain
        ? 1.18
        : isCloudy
          ? 0.95
          : isNight
            ? 0.85
            : isSunset
              ? 0.95
              : 0.72;

    const coastalMistBoost = isCoastal
      ? isRain
        ? 0.82
        : isCloudy
          ? 0.65
          : isNight
            ? 0.25
            : isSunset
              ? 0.55
              : 0.32
      : 0.0;

    this.depthFogPass.setFogParams({
      fogColor: weatherSystem.fogColorHex,
      sunColor: sunHex,
      sunDirection,
      density: weatherSystem.fogDensity * fogDensityScale,
      heightFalloff: isCoastal
        ? isRain
          ? 0.042
          : isCloudy
            ? 0.032
            : 0.024
        : isRain
          ? 0.075
          : isCloudy
            ? 0.055
            : isSunset
              ? 0.05
              : 0.042,
      inscatteringIntensity: baseInscatter * weatherInscatterMult,
      coastalMistBoost,
      seaLevelY: 0.0,
      mistHeightFalloff: isSunset ? 0.12 : 0.14,
      mieG: isCoastal && isSunset && !isRain ? 0.76 : 0.65,
    });

    // 時間帯・天候に応じた HDR ブルーム＆ビネット強度
    // Why しきい値を全時間帯 >= 1.05 に保つか:
    // 旧しきい値（夜間 0.68 / 夕暮れ 0.92）では道路標識の白文字・車内メーター・看板まで Bloom 抽出されて
    // 文字輪郭が滲んでいたため、真に高輝度な灯火・HDR 反射のみに Bloom を限定する。
    const bloomThreshold = isNight ? 1.05 : isCoastal && isSunset ? 1.25 : isSunset ? 1.12 : 1.2;
    const bloomIntensity = isNight
      ? 0.42
      : isCoastal && isSunset
        ? 0.18
        : isSunset
          ? 0.22
          : isRain
            ? 0.22
            : 0.14;
    const vignetteIntensity = isNight ? 0.2 : isSunset ? 0.14 : 0.08;
    const { fxaaEnabled } = this.applyQualityAntiAliasing(quality);
    this.bloomFxaaPass.setParams({
      bloomEnabled: quality !== "low",
      bloomThreshold,
      bloomKnee: isNight ? 0.24 : 0.2,
      bloomIntensity,
      bloomBlurPasses: quality === "high" ? 2 : 1,
      fxaaEnabled,
      vignetteIntensity,
    });

    this.updateEnvironmentIbl(scene, weatherSystem, quality);
    this.csmSun.configure(scene, this.camera, weatherSystem, quality);

    const hasShadowMap = Boolean(this.renderer.shadowMap);
    if (hasShadowMap) {
      this.renderer.shadowMap.type = resolveCsmSafeShadowMapType(
        activePreset.shadowMapType,
        this.csmSun.isEnabled(),
      );
    }
  }

  /**
   * 既存の `AtmosphericSky`（`skyShader.ts` + 雲シェーダー）から専用シーン経由で PMREM 環境マップをベイクし、
   * 時間帯・天候・品質プリセット切替時のみ再ベイク（旧ターゲットは `dispose()`）して `scene.environment` へ接続する。
   */
  public updateEnvironmentIbl(
    scene: THREE.Scene,
    weatherSystem: WeatherSystem,
    quality: GraphicsQuality = "high",
  ): SkyEnvironmentIblSyncResult {
    const isCoastal = this.coastalIblMode || weatherSystem.isCoastalPresetActive();
    return this.getSkyEnvironmentIbl().sync(scene, weatherSystem, quality, isCoastal);
  }

  /**
   * 1 フレーム分の描画を実行する。
   * - ポストプロセスバイパス時: `scene.fog` を有効なまま直接画面 (`null`) へ描画
   * - ポストプロセス実行時: `EffectComposer`（HalfFloat + WebGL2 MSAA）で全中間パスを Linear HDR のまま接続し、
   *   `OutputPass` でのみ ACESFilmic + SRGBColorSpace を 1 度だけ適用する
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
    const exposure = params.exposure ?? this.renderer.toneMappingExposure ?? 1.0;
    const dt = params.dt ?? 1 / 60;
    if (params.elapsedSec !== undefined) {
      this.bloomFxaaPass.setBodycamParams({ time: params.elapsedSec });
    }

    const hasQualityChanged = quality !== this.activeQuality;
    if (hasQualityChanged) {
      this.applyQualityAntiAliasing(quality);
    }

    // 非同期ロード GLB・チャンクストリーミング・PLATEAU 3D Tiles で後から追加された
    // 対象 PBR マテリアルを描画直前に漏れなく CSM 対応化する（カスタム ShaderMaterial は対象外）
    const isCsmActive = this.csmSun.isEnabled();
    if (isCsmActive) {
      this.csmSun.syncVisibleMaterials(scene);
    }

    // レンズフレア深度復元のためカメラの near/far を毎フレーム同期
    this.lensFlarePass.material.uniforms.uCameraNear.value = camera.near;
    this.lensFlarePass.material.uniforms.uCameraFar.value = camera.far;

    const activePreset = getGraphicsQualityPreset(quality);
    const shouldRunGtaoPass = isTitleScreenDismissed && this.gtaoPass.isEffectivelyEnabled(quality);
    const shouldRunLensFlarePass = isTitleScreenDismissed && activePreset.postProcessLensFlare;
    const isWalkMode = cameraMode === "walk";
    const shouldRunMotionBlurPass = isTitleScreenDismissed && motionBlurEnabled && !isWalkMode;
    const canRenderDirectlyToScreen =
      !shouldRunGtaoPass && !shouldRunLensFlarePass && !shouldRunMotionBlurPass;

    const savedRendererExposure = this.renderer.toneMappingExposure;
    this.renderer.toneMappingExposure = exposure;

    if (canRenderDirectlyToScreen) {
      try {
        this.renderer.setRenderTarget(null);
        this.renderer.render(scene, camera);
      } finally {
        const shouldRestoreDirectExposure =
          params.exposure !== undefined && savedRendererExposure !== exposure;
        if (shouldRestoreDirectExposure) {
          this.renderer.toneMappingExposure = savedRendererExposure;
        }
      }
      return;
    }

    // 実際に可視寄与があるパスだけを有効化し、不要なフルスクリーン HDR パスをバイパスする
    if (shouldRunLensFlarePass) {
      this.lensFlarePass.updateSunPosition(camera);
    }
    const isLensFlareActive = shouldRunLensFlarePass && this.lensFlarePass.isEffectivelyActive();

    if (shouldRunMotionBlurPass && !isWalkMode) {
      this.motionBlurPass.update(speedKmh, true, {
        cameraNear: camera.near,
        cameraFar: camera.far,
        cameraMode,
      });
    }
    const isMotionBlurActive = shouldRunMotionBlurPass && this.motionBlurPass.isEffectivelyActive();

    // 中間パスはすべて Linear HDR のまま接続し、OutputPass のみでトーンマッピング + sRGB 変換を行う
    this.depthFogPass.setOutputToScreen(false);
    this.lensFlarePass.setOutputToScreen(false);
    this.motionBlurPass.setOutputToScreen(false);
    this.bloomFxaaPass.setOutputToScreen(false, exposure);

    this.scenePass.scene = scene;
    this.scenePass.camera = camera;
    this.gtaoComposerPass.scene = scene;
    this.gtaoComposerPass.camera = camera;
    this.gtaoComposerPass.enabled = shouldRunGtaoPass;
    this.lensFlareComposerPass.enabled = isLensFlareActive;
    this.motionBlurComposerPass.enabled = isMotionBlurActive;
    this.fxaaComposerPass.enabled =
      this.bloomFxaaPass.isFxaaEnabled() || this.bloomFxaaPass.hasFilmGrain();

    try {
      this.composer.render(dt);
    } finally {
      this.scenePass.scene = null;
      this.scenePass.camera = null;
      this.gtaoComposerPass.scene = null;
      this.gtaoComposerPass.camera = null;
      const shouldRestoreExposure =
        this.bloomFxaaPass.isAutoExposureEnabled() ||
        (params.exposure !== undefined && savedRendererExposure !== exposure);
      if (shouldRestoreExposure) {
        this.renderer.toneMappingExposure = savedRendererExposure;
      }
    }
  }

  public dispose(): void {
    this.gtaoPass.dispose();
    this.depthFogPass.dispose();
    this.lensFlarePass.dispose();
    this.motionBlurPass.dispose();
    this.bloomFxaaPass.dispose();
    this.outputPass.dispose();
    this.composer.dispose();

    this.skyEnvironmentIbl?.dispose();
    this.skyEnvironmentIbl = null;
    this.csmSun.dispose();
  }
}
