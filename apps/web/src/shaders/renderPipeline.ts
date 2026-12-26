import * as THREE from "three";
import { EffectComposer } from "three/examples/jsm/postprocessing/EffectComposer.js";
import { OutputPass } from "three/examples/jsm/postprocessing/OutputPass.js";
import { Pass } from "three/examples/jsm/postprocessing/Pass.js";
import { computeScaledRenderDimensions, getGraphicsQualityPreset } from "../core/graphicsQuality";
import type { GraphicsQuality } from "../types";
import type { WeatherSystem } from "../weather/weatherSystem";
import { BloomFxaaPass, type BodycamOpticalParams } from "./bloomFxaaPass";
import {
  ColorGradingLutPassController,
  type ColorGradingLutDiagnostics,
} from "./colorGradingLutPass";
import {
  CsmSunController,
  resolveCsmSafeShadowMapType,
  type CsmSunDiagnostics,
  type CsmSunSyncStats,
} from "./csmSun";
import { DepthFogPass } from "./depthFog";
import { FilmFinishPassController, type FilmFinishDiagnostics } from "./filmFinishPass";
import { GtaoPassController, type GtaoDiagnostics, type GtaoOutputMode } from "./gtaoPass";
import { LensFlarePass } from "./lensFlare";
import { MotionBlurPass, type MotionBlurCameraMode } from "./motionBlur";
import {
  PlanarRoadReflectionController,
  type PlanarRoadReflectionDiagnostics,
} from "./planarRoadReflection";
import { resolvePostProcessRenderTargetType, resolvePostProcessSamples } from "./postProcessUtils";
import { SkyEnvironmentIbl, type SkyEnvironmentIblSyncResult } from "./skyEnvironmentIbl";
import type { AtmosphericSky } from "./skyShader";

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
  /** 路面湿潤度 (0..1)。0.02 超かつ品質プリセット有効時のみ路面 1 平面 Planar Reflection を実行 */
  wetness?: number;
  /** 単一反射平面のワールド標高 Y [m]（既定 0.0） */
  groundPlaneY?: number;
  /** 反射パス中の雲レイマーチステップ軽量化用スカイドーム参照 */
  sky?: AtmosphericSky | null;
  /** 反射パス中のみ一時除外するオブジェクト群（例: コックピット視点時の自車） */
  excludeObjects?: readonly THREE.Object3D[];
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
    // Why needsSwap = true か:
    // Medium 品質等で後続の ColorGradingLutPass / FilmFinishPass へ FXAA 適用済み sRGB バッファを受け渡すため。
    this.needsSwap = true;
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

class ColorGradingLutComposerPass extends Pass {
  private readonly lutController: ColorGradingLutPassController;

  constructor(lutController: ColorGradingLutPassController) {
    super();
    this.lutController = lutController;
    this.needsSwap = true;
  }

  public override render(
    renderer: THREE.WebGLRenderer,
    writeBuffer: THREE.WebGLRenderTarget,
    readBuffer: THREE.WebGLRenderTarget,
    deltaTime: number,
    maskActive: boolean,
  ): void {
    this.lutController.pass.renderToScreen = this.renderToScreen;
    this.lutController.render(renderer, writeBuffer, readBuffer, deltaTime, maskActive);
  }
}

class FilmFinishComposerPass extends Pass {
  private readonly filmFinishController: FilmFinishPassController;

  constructor(filmFinishController: FilmFinishPassController) {
    super();
    this.filmFinishController = filmFinishController;
    this.needsSwap = true;
  }

  public override render(
    renderer: THREE.WebGLRenderer,
    writeBuffer: THREE.WebGLRenderTarget,
    readBuffer: THREE.WebGLRenderTarget,
    deltaTime: number,
    maskActive: boolean,
  ): void {
    this.filmFinishController.pass.renderToScreen = this.renderToScreen;
    this.filmFinishController.render(renderer, writeBuffer, readBuffer, deltaTime, maskActive);
  }
}

/**
 * 統合描画・ポストプロセス・IBL パイプライン (`RenderPipeline`)
 *
 * 【責務】
 * 1. `EffectComposer`（HalfFloat レンダーターゲット）上で
 *    `SceneDepthMsaaPass` (WebGL2 MSAA samples:4 + HalfFloat + DepthTexture) →
 *    `GtaoPass` (Linear HDR 接地 AO・品質プリセット連動 High=1.0x / Medium=0.5x / Low=OFF) →
 *    `DepthFogPass` (空色連動 height fog + 距離デサチュレーション) → `LensFlarePass` (動的) →
 *    `MotionBlurPass` (動的) → `BloomLinearPass` (Linear HDR) →
 *    `OutputPass` (ACESFilmic + SRGBColorSpace) →
 *    `FxaaPass` (品質プリセット連動・任意) →
 *    `ColorGradingLutPass` (表示空間 sRGB 32^3 3D LUT・時間帯クロスフェード・High/Medium ON / Low OFF) →
 *    `FilmFinishPass` (グレイン + ビネット + 周辺微弱色収差 統合最終パス・独立 ON/OFF 可・High/Medium ON / Low OFF)
 *    の単一出力順序を統括する。
 *    Why GTAO を DepthFog より前（RenderPass 直後）に置くか:
 *    遠景フォグはカメラと建物の間の大気散乱であり、フォグ後に AO を乗算すると霧で霞んだ遠景が不自然に黒ずむため。
 *    Why LUT と FilmFinish を OutputPass の後に置くか:
 *    3D LUT は ACESFilmic + sRGB 表示空間で色調設計されており、フィルムグレインは FXAA の後（最後尾）に置かないと
 *    アンチエイリアスで粒子が滲んでバンディング隠し効果が失われるため。
 * 2. トーンマッピングおよび Linear→sRGB 変換は Three.js 公式 `OutputPass` で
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
  public readonly colorGradingLutPass: ColorGradingLutPassController;
  public readonly filmFinishPass: FilmFinishPassController;
  public readonly composer: EffectComposer;
  public readonly sceneRenderTarget: THREE.WebGLRenderTarget;
  public readonly csmSun: CsmSunController;
  public readonly planarRoadReflection: PlanarRoadReflectionController;

  private readonly renderer: THREE.WebGLRenderer;
  private readonly camera: THREE.PerspectiveCamera;
  private readonly scenePass: SceneDepthMsaaPass;
  private readonly gtaoComposerPass: GtaoComposerPass;
  private readonly depthFogComposerPass: DepthFogComposerPass;
  private readonly lensFlareComposerPass: LensFlareComposerPass;
  private readonly motionBlurComposerPass: MotionBlurComposerPass;
  private readonly bloomComposerPass: BloomLinearComposerPass;
  private readonly fxaaComposerPass: PostOutputFxaaComposerPass;
  private readonly colorGradingComposerPass: ColorGradingLutComposerPass;
  private readonly filmFinishComposerPass: FilmFinishComposerPass;
  private readonly postProcessRtType: THREE.TextureDataType;
  private activeQuality: GraphicsQuality;
  private activeMsaaSamples: number;
  private hasSyncedColorGrading = false;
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
      // Why vignetteIntensity: 0 にするか:
      // EffectComposer 経路では OutputPass 後の専用最終パス FilmFinishPass がビネットを一元適用するため二重適用を防止する。
      vignetteIntensity: 0,
    });
    this.colorGradingLutPass = new ColorGradingLutPassController(renderer, initialQuality, "day");
    this.filmFinishPass = new FilmFinishPassController(initialQuality, "day");
    this.planarRoadReflection = new PlanarRoadReflectionController(
      renderer,
      scaled.width,
      scaled.height,
      initialQuality,
    );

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
    this.colorGradingComposerPass = new ColorGradingLutComposerPass(this.colorGradingLutPass);
    this.colorGradingComposerPass.enabled =
      this.colorGradingLutPass.isEffectivelyEnabled(initialQuality);
    this.filmFinishComposerPass = new FilmFinishComposerPass(this.filmFinishPass);
    this.filmFinishComposerPass.enabled = this.filmFinishPass.isEffectivelyEnabled(initialQuality);

    this.composer.addPass(this.scenePass);
    this.composer.addPass(this.gtaoComposerPass);
    this.composer.addPass(this.depthFogComposerPass);
    this.composer.addPass(this.lensFlareComposerPass);
    this.composer.addPass(this.motionBlurComposerPass);
    this.composer.addPass(this.bloomComposerPass);
    this.composer.addPass(this.outputPass);
    this.composer.addPass(this.fxaaComposerPass);
    this.composer.addPass(this.colorGradingComposerPass);
    this.composer.addPass(this.filmFinishComposerPass);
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
    this.bloomFxaaPass.setParams({ fxaaEnabled, vignetteIntensity: 0 });
    this.fxaaComposerPass.enabled = fxaaEnabled;
    this.gtaoPass.setQuality(quality, this.sceneRenderTarget.width, this.sceneRenderTarget.height);
    this.gtaoComposerPass.enabled = this.gtaoPass.isEffectivelyEnabled(quality);
    this.colorGradingLutPass.setQuality(quality);
    this.colorGradingComposerPass.enabled = this.colorGradingLutPass.isEffectivelyEnabled(quality);
    this.filmFinishPass.setQuality(quality);
    this.filmFinishComposerPass.enabled = this.filmFinishPass.isEffectivelyEnabled(quality);
    this.planarRoadReflection.setQuality(
      quality,
      this.sceneRenderTarget.width,
      this.sceneRenderTarget.height,
    );
    return { msaaSamples: this.activeMsaaSamples, fxaaEnabled };
  }

  public setPlanarReflectionEnabled(enabled: boolean): void {
    this.planarRoadReflection.setUserEnabled(enabled);
  }

  public isPlanarReflectionEnabled(): boolean {
    return this.planarRoadReflection.isUserEnabled();
  }

  public getPlanarReflectionDiagnostics(): PlanarRoadReflectionDiagnostics {
    return this.planarRoadReflection.getDiagnostics();
  }

  public setColorGradingEnabled(enabled: boolean): void {
    this.colorGradingLutPass.setUserEnabled(enabled);
    this.colorGradingComposerPass.enabled = this.colorGradingLutPass.isEffectivelyEnabled(
      this.activeQuality,
    );
  }

  public isColorGradingEnabled(): boolean {
    return this.colorGradingLutPass.isUserEnabled();
  }

  public snapColorGradingTransition(): void {
    this.colorGradingLutPass.snapToTarget();
  }

  public getColorGradingDiagnostics(): ColorGradingLutDiagnostics {
    return this.colorGradingLutPass.getDiagnostics();
  }

  public setFilmFinishEnabled(enabled: boolean): void {
    this.filmFinishPass.setUserEnabled(enabled);
    this.filmFinishComposerPass.enabled = this.filmFinishPass.isEffectivelyEnabled(
      this.activeQuality,
    );
  }

  public isFilmFinishEnabled(): boolean {
    return this.filmFinishPass.isUserEnabled();
  }

  public getFilmFinishDiagnostics(): FilmFinishDiagnostics {
    return this.filmFinishPass.getDiagnostics();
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
      ...this.colorGradingLutPass.getCompileTargets(),
      ...this.filmFinishPass.getCompileTargets(),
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
    // バレル歪みは線形 HDR 合成段（BloomFxaaPass）で維持し、色収差・粒子ノイズは最終パス FilmFinishPass へ一元集約して二重適用を防ぐ
    this.bloomFxaaPass.setBodycamParams({
      barrelDistortion: params.barrelDistortion,
      chromaticAberration: 0,
      filmGrainIntensity: 0,
      time: params.time,
    });
    this.filmFinishPass.setBodycamOverride({
      chromaticAberration: params.chromaticAberration,
      filmGrainIntensity: params.filmGrainIntensity,
    });
    if (params.time !== undefined) {
      this.filmFinishPass.setTime(params.time);
    }
  }

  public setSize(viewportWidth: number, viewportHeight: number, quality: GraphicsQuality): void {
    const preset = getGraphicsQualityPreset(quality);
    const scaled = computeScaledRenderDimensions(viewportWidth, viewportHeight, preset.renderScale);
    this.applyQualityAntiAliasing(quality);
    this.composer.setSize(scaled.width, scaled.height);
    this.planarRoadReflection.setSize(scaled.width, scaled.height, quality);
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

    const heightFog = weatherSystem.getHeightFogParams(isCoastal);
    this.depthFogPass.setFogParams({
      fogColor: heightFog.skyHorizonColor,
      skyZenithColor: heightFog.skyZenithColor,
      skyZenithBlend: heightFog.skyZenithBlend,
      sunColor: sunHex,
      sunDirection,
      density: heightFog.density,
      heightFalloff: heightFog.heightFalloff,
      startDistance: heightFog.startDistance,
      inscatteringIntensity: heightFog.inscatteringIntensity,
      aerialDesaturation: heightFog.aerialDesaturation,
      aerialDesatDistance: heightFog.aerialDesatDistance,
      coastalMistBoost: heightFog.coastalMistBoost,
      seaLevelY: heightFog.seaLevelY,
      mistHeightFalloff: heightFog.mistHeightFalloff,
      mieG: heightFog.mieG,
    });

    // 時間帯別 3D LUT（OutputPass 後・表示空間）および最終仕上げ（グレイン・ビネット・周辺微弱色収差）を同期
    const isInitialLutSync = !this.hasSyncedColorGrading;
    this.hasSyncedColorGrading = true;
    this.colorGradingLutPass.setEnvironment(
      weatherSystem.currentTimeOfDay,
      weatherSystem.currentWeatherCondition,
      { immediate: isInitialLutSync },
    );
    this.filmFinishPass.setEnvironment(weatherSystem.currentTimeOfDay);

    // 時間帯・天候に応じた HDR ブルーム強度（ビネットは最終パス FilmFinishPass へ移行済み）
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
    const { fxaaEnabled } = this.applyQualityAntiAliasing(quality);
    this.bloomFxaaPass.setParams({
      bloomEnabled: quality !== "low",
      bloomThreshold,
      bloomKnee: isNight ? 0.24 : 0.2,
      bloomIntensity,
      bloomBlurPasses: quality === "high" ? 2 : 1,
      fxaaEnabled,
      vignetteIntensity: 0,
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
      this.filmFinishPass.setTime(params.elapsedSec);
    }
    this.colorGradingLutPass.update(dt);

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

    // 雨天・濡れ路面（wetness > 0.02）かつ品質プリセット有効時のみ路面 1 平面 Planar Reflection を先行描画
    // 晴天・乾燥時または Low プリセットでは即座にスキップされコスト 0 を保証する
    // Why matrixWorldAutoUpdate を 1 回に統合するか:
    // 反射パスとメインパスでシーン内オブジェクトの姿勢は同一のため、毎フレーム 25,000+ ノードに対する
    // `scene.updateMatrixWorld()` の重複走査（約 14ms）を 1 回へ統合し、反射パスの CPU オーバーヘッドを削減する。
    const savedSceneMatrixAutoUpdate = scene.matrixWorldAutoUpdate;
    let didLockSceneMatrixWorld = false;
    const willAttemptPlanarReflection =
      (params.wetness ?? 0) > 0.02 && this.planarRoadReflection.isEffectivelyEnabled(quality);
    if (willAttemptPlanarReflection && savedSceneMatrixAutoUpdate) {
      scene.updateMatrixWorld();
      scene.matrixWorldAutoUpdate = false;
      didLockSceneMatrixWorld = true;
    }

    try {
      this.planarRoadReflection.render({
        renderer: this.renderer,
        scene,
        camera,
        quality,
        wetness: params.wetness ?? 0,
        planeY: params.groundPlaneY ?? 0,
        sky: params.sky,
        excludeObjects: params.excludeObjects,
      });

      // レンズフレア深度復元のためカメラの near/far を毎フレーム同期
      this.lensFlarePass.material.uniforms.uCameraNear.value = camera.near;
      this.lensFlarePass.material.uniforms.uCameraFar.value = camera.far;

      const activePreset = getGraphicsQualityPreset(quality);
      const shouldRunGtaoPass =
        isTitleScreenDismissed && this.gtaoPass.isEffectivelyEnabled(quality);
      const shouldRunLensFlarePass = isTitleScreenDismissed && activePreset.postProcessLensFlare;
      const isWalkMode = cameraMode === "walk";
      const shouldRunMotionBlurPass = isTitleScreenDismissed && motionBlurEnabled && !isWalkMode;
      const shouldRunColorGradingPass =
        isTitleScreenDismissed && this.colorGradingLutPass.isEffectivelyEnabled(quality);
      const shouldRunFilmFinishPass =
        isTitleScreenDismissed && this.filmFinishPass.isEffectivelyEnabled(quality);
      const canRenderDirectlyToScreen =
        !shouldRunGtaoPass &&
        !shouldRunLensFlarePass &&
        !shouldRunMotionBlurPass &&
        !shouldRunColorGradingPass &&
        !shouldRunFilmFinishPass;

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
      const isMotionBlurActive =
        shouldRunMotionBlurPass && this.motionBlurPass.isEffectivelyActive();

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
      this.fxaaComposerPass.enabled = this.bloomFxaaPass.isFxaaEnabled();
      this.colorGradingComposerPass.enabled = shouldRunColorGradingPass;
      this.filmFinishComposerPass.enabled = shouldRunFilmFinishPass;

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
    } finally {
      if (didLockSceneMatrixWorld) {
        scene.matrixWorldAutoUpdate = savedSceneMatrixAutoUpdate;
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
    this.colorGradingLutPass.dispose();
    this.filmFinishPass.dispose();
    this.planarRoadReflection.dispose();
    this.composer.dispose();

    this.skyEnvironmentIbl?.dispose();
    this.skyEnvironmentIbl = null;
    this.csmSun.dispose();
  }
}
