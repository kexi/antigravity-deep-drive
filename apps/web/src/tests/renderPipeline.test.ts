import { describe, expect, it, vi } from "vitest";
import * as THREE from "three";
import { RenderPipeline } from "../shaders/renderPipeline";
import {
  resolvePostProcessRenderTargetType,
  resolvePostProcessSamples,
} from "../shaders/postProcessUtils";
import { configureSharpTexture } from "../textures/canvasTextureUtils";
import { shibuyaTextureManager } from "../textures/shibuyaTextureManager";
import { Procedural3DTextureGenerator } from "../textures/procedural3DTexture";
import enoshimaIslandBuilderRaw from "../city/enoshimaIslandBuilder.ts?raw";

interface MockRendererOptions {
  isWebGL2?: boolean;
  maxSamples?: number;
  extensions?: readonly string[];
  toneMapping?: THREE.ToneMapping;
  outputColorSpace?: THREE.ColorSpace;
  toneMappingExposure?: number;
}

function createMockRenderer(options: MockRendererOptions = {}) {
  const renderCalls: Array<{
    scene: THREE.Object3D;
    target: THREE.WebGLRenderTarget | null;
    fogAtRenderTime: THREE.Fog | THREE.FogExp2 | null;
  }> = [];
  let currentTarget: THREE.WebGLRenderTarget | null = null;
  const clearColor = new THREE.Color(0x000000);
  let clearAlpha = 1.0;
  const supportedExtensions = new Set(
    options.extensions ?? ["EXT_color_buffer_float", "EXT_color_buffer_half_float"],
  );

  const renderer = {
    toneMapping: options.toneMapping ?? THREE.ACESFilmicToneMapping,
    toneMappingExposure: options.toneMappingExposure ?? 1.0,
    outputColorSpace: options.outputColorSpace ?? THREE.SRGBColorSpace,
    autoClear: true,
    autoClearColor: true,
    autoClearDepth: true,
    autoClearStencil: true,
    capabilities: {
      isWebGL2: options.isWebGL2 ?? true,
      maxSamples: options.maxSamples ?? 4,
    },
    extensions: {
      has: (name: string) => supportedExtensions.has(name),
    },
    getPixelRatio: vi.fn(() => 1),
    getRenderTarget: vi.fn(() => currentTarget),
    setRenderTarget: vi.fn((target: THREE.WebGLRenderTarget | null) => {
      currentTarget = target;
    }),
    getClearColor: vi.fn((target: THREE.Color) => target.copy(clearColor)),
    getClearAlpha: vi.fn(() => clearAlpha),
    setClearColor: vi.fn((color: THREE.ColorRepresentation, alpha?: number) => {
      clearColor.set(color);
      if (alpha !== undefined) {
        clearAlpha = alpha;
      }
    }),
    setClearAlpha: vi.fn((alpha: number) => {
      clearAlpha = alpha;
    }),
    render: vi.fn((scene: THREE.Object3D) => {
      const maybeScene = scene as THREE.Scene;
      renderCalls.push({
        scene,
        target: currentTarget,
        fogAtRenderTime: "fog" in maybeScene ? maybeScene.fog : null,
      });
    }),
    clear: vi.fn(),
  } as unknown as THREE.WebGLRenderer;

  return { renderer, renderCalls };
}

describe("RenderPipeline - EffectComposer HalfFloat・WebGL2 MSAA・単一 OutputPass・colorSpace 監査検証", () => {
  it("EffectComposer を HalfFloat 化し、品質プリセットに応じて WebGL2 MSAA (samples: 4/2/0) と FXAA を切り替えることを保証する", () => {
    const { renderer } = createMockRenderer({ isWebGL2: true, maxSamples: 8 });
    const camera = new THREE.PerspectiveCamera(60, 16 / 9, 0.1, 1000);

    // 1. high プリセット: HalfFloat + MSAA samples:4 + FXAA 無効（OutputPass 直出力）
    const pipeline = new RenderPipeline(renderer, camera, 1280, 720, "high");
    expect(pipeline.getPostProcessRenderTargetType()).toBe(THREE.HalfFloatType);
    expect(pipeline.composer.renderTarget1.texture.type).toBe(THREE.HalfFloatType);
    expect(pipeline.composer.renderTarget2.texture.type).toBe(THREE.HalfFloatType);
    expect(pipeline.sceneRenderTarget.texture.type).toBe(THREE.HalfFloatType);
    expect(pipeline.sceneRenderTarget.samples).toBe(4);
    expect(pipeline.getActiveMsaaSamples()).toBe(4);
    expect(pipeline.isFxaaEffectivelyEnabled()).toBe(false);

    // 2. medium プリセット: MSAA samples:2 + FXAA 有効（低 renderScale 補完）
    pipeline.setSize(1280, 720, "medium");
    expect(pipeline.sceneRenderTarget.samples).toBe(2);
    expect(pipeline.getActiveMsaaSamples()).toBe(2);
    expect(pipeline.isFxaaEffectivelyEnabled()).toBe(true);

    // 3. low プリセット: MSAA samples:0 + FXAA 無効
    pipeline.setSize(1280, 720, "low");
    expect(pipeline.sceneRenderTarget.samples).toBe(0);
    expect(pipeline.getActiveMsaaSamples()).toBe(0);
    expect(pipeline.isFxaaEffectivelyEnabled()).toBe(false);

    pipeline.dispose();

    // 4. WebGL1（MSAA / HalfFloat 非対応）環境: UnsignedByteType & samples:0 へフォールバックし、high で自動 FXAA 有効化
    const webgl1 = createMockRenderer({ isWebGL2: false, maxSamples: 0, extensions: [] });
    expect(resolvePostProcessRenderTargetType(webgl1.renderer)).toBe(THREE.UnsignedByteType);
    expect(resolvePostProcessSamples(4, webgl1.renderer)).toBe(0);

    const fallbackPipeline = new RenderPipeline(webgl1.renderer, camera, 1280, 720, "high");
    expect(fallbackPipeline.sceneRenderTarget.texture.type).toBe(THREE.UnsignedByteType);
    expect(fallbackPipeline.composer.renderTarget1.texture.type).toBe(THREE.UnsignedByteType);
    expect(fallbackPipeline.sceneRenderTarget.samples).toBe(0);
    expect(fallbackPipeline.isFxaaEffectivelyEnabled()).toBe(true);
    fallbackPipeline.dispose();
  });

  it("ポストプロセス実行中のみ scene.fog を一時無効化し、中間パスはすべて Linear HDR・トーンマッピングと sRGB 変換は OutputPass のみで 1 回適用されることを保証する", () => {
    const { renderer, renderCalls } = createMockRenderer({ isWebGL2: true, maxSamples: 4 });
    const camera = new THREE.PerspectiveCamera(60, 16 / 9, 0.1, 1000);
    const scene = new THREE.Scene();
    const baseFog = new THREE.FogExp2(0x90cdf4, 0.002);
    scene.fog = baseFog;

    const pipeline = new RenderPipeline(renderer, camera, 1280, 720, "high");

    // 1. タイトル画面表示中（isTitleScreenDismissed=false）は直接描画となり scene.fog が維持される
    pipeline.render({
      scene,
      camera,
      quality: "high",
      isTitleScreenDismissed: false,
      motionBlurEnabled: true,
      speedKmh: 0,
      cameraMode: "cockpit",
    });
    expect(renderCalls).toHaveLength(1);
    expect(renderCalls[0].target).toBeNull();
    expect(renderCalls[0].fogAtRenderTime).toBe(baseFog);
    expect(scene.fog).toBe(baseFog);

    // 2. high 画質 + motionBlur 有効時: メインシーン描画時は scene.fog === null（二重フォグ抑止）
    renderCalls.length = 0;
    pipeline.render({
      scene,
      camera,
      quality: "high",
      isTitleScreenDismissed: true,
      motionBlurEnabled: true,
      speedKmh: 60,
      cameraMode: "cockpit",
      exposure: 1.25,
    });
    const mainScenePass = renderCalls.find((c) => c.scene === scene);
    expect(mainScenePass).toBeDefined();
    expect(mainScenePass?.target).toBe(pipeline.sceneRenderTarget);
    expect(mainScenePass?.fogAtRenderTime).toBeNull();
    expect(scene.fog).toBe(baseFog);

    // すべての中間パス（BloomComposite 含む）は Linear HDR (uOutputToScreen=0.0) のまま出力されること
    expect(pipeline.depthFogPass.material.uniforms.uOutputToScreen.value).toBe(0.0);
    expect(pipeline.lensFlarePass.material.uniforms.uOutputToScreen.value).toBe(0.0);
    expect(pipeline.motionBlurPass.material.uniforms.uOutputToScreen.value).toBe(0.0);
    expect(pipeline.bloomFxaaPass.compositeMaterial.uniforms.uOutputToScreen.value).toBe(0.0);

    // OutputPass のみで ACESFilmic + SRGB_TRANSFER が 1 回適用され、high では後続の LUT → FilmFinish が画面 (null) へ最終出力すること
    expect(pipeline.outputPass.uniforms.toneMappingExposure.value).toBeCloseTo(1.25);
    expect(pipeline.outputPass.material.defines).toHaveProperty("ACES_FILMIC_TONE_MAPPING");
    expect(pipeline.outputPass.material.defines).toHaveProperty("SRGB_TRANSFER");
    expect(pipeline.outputPass.renderToScreen).toBe(false);
    expect(pipeline.colorGradingLutPass.pass.renderToScreen).toBe(false);
    expect(pipeline.filmFinishPass.pass.renderToScreen).toBe(true);
    expect(renderCalls[renderCalls.length - 1]?.target).toBeNull();

    // ColorGrading / FilmFinish を独立に OFF にした場合は OutputPass が直接画面 (null) へ出力すること
    renderCalls.length = 0;
    pipeline.setColorGradingEnabled(false);
    pipeline.setFilmFinishEnabled(false);
    pipeline.render({
      scene,
      camera,
      quality: "high",
      isTitleScreenDismissed: true,
      motionBlurEnabled: true,
      speedKmh: 60,
      cameraMode: "cockpit",
      exposure: 1.25,
    });
    expect(pipeline.outputPass.renderToScreen).toBe(true);
    expect(renderCalls[renderCalls.length - 1]?.target).toBeNull();
    pipeline.setColorGradingEnabled(true);
    pipeline.setFilmFinishEnabled(true);

    // 3. medium 画質 + motionBlur 無効時: OutputPass が composer RT へ描き、後続の FXAA パスが sRGB 入力 (uUsePackedLumaAlpha=0) で画面出力すること
    renderCalls.length = 0;
    pipeline.render({
      scene,
      camera,
      quality: "medium",
      isTitleScreenDismissed: true,
      motionBlurEnabled: false,
      speedKmh: 40,
      cameraMode: "chase",
      exposure: 1.05,
    });
    expect(pipeline.depthFogPass.material.uniforms.uOutputToScreen.value).toBe(0.0);
    expect(pipeline.lensFlarePass.material.uniforms.uOutputToScreen.value).toBe(0.0);
    expect(pipeline.bloomFxaaPass.compositeMaterial.uniforms.uOutputToScreen.value).toBe(0.0);
    expect(pipeline.outputPass.uniforms.toneMappingExposure.value).toBeCloseTo(1.05);
    expect(pipeline.outputPass.renderToScreen).toBe(false);
    expect(pipeline.bloomFxaaPass.fxaaMaterial.uniforms.uUsePackedLumaAlpha.value).toBe(0.0);
    expect(renderCalls[renderCalls.length - 1]?.target).toBeNull();

    // 4. low 画質 + motionBlur 無効時: ポストプロセスをバイパスして直接描画
    renderCalls.length = 0;
    pipeline.render({
      scene,
      camera,
      quality: "low",
      isTitleScreenDismissed: true,
      motionBlurEnabled: false,
      speedKmh: 40,
      cameraMode: "cockpit",
    });
    expect(renderCalls).toHaveLength(1);
    expect(renderCalls[0].target).toBeNull();
    expect(renderCalls[0].fogAtRenderTime).toBe(baseFog);

    pipeline.dispose();
  });

  it("setSize および dispose が EffectComposer・OutputPass を含む全サブパスへ伝播し例外なく完了することを保証する", () => {
    const { renderer } = createMockRenderer();
    const camera = new THREE.PerspectiveCamera(60, 16 / 9, 0.1, 1000);
    const pipeline = new RenderPipeline(renderer, camera, 1920, 1080, "high");

    pipeline.setSize(1280, 720, "medium");
    // medium の renderScale = 0.65 => 832 x 468（GTAO は 1/2 解像度 => 416 x 234）
    expect(pipeline.depthFogPass.renderTarget.width).toBe(832);
    expect(pipeline.depthFogPass.renderTarget.height).toBe(468);
    expect(pipeline.gtaoPass.pass.gtaoRenderTarget.width).toBe(416);
    expect(pipeline.gtaoPass.pass.gtaoRenderTarget.height).toBe(234);
    expect(pipeline.composer.renderTarget1.width).toBe(832);
    expect(pipeline.composer.renderTarget1.height).toBe(468);
    expect(pipeline.composer.renderTarget2.width).toBe(832);
    expect(pipeline.composer.renderTarget2.height).toBe(468);
    expect(pipeline.lensFlarePass.renderTarget.width).toBe(832);
    expect(pipeline.motionBlurPass.renderTarget.width).toBe(832);
    expect(pipeline.bloomFxaaPass.renderTarget.width).toBe(832);

    const gtaoDisposeSpy = vi.spyOn(pipeline.gtaoPass, "dispose");
    const depthDisposeSpy = vi.spyOn(pipeline.depthFogPass, "dispose");
    const flareDisposeSpy = vi.spyOn(pipeline.lensFlarePass, "dispose");
    const blurDisposeSpy = vi.spyOn(pipeline.motionBlurPass, "dispose");
    const bloomDisposeSpy = vi.spyOn(pipeline.bloomFxaaPass, "dispose");
    const outputDisposeSpy = vi.spyOn(pipeline.outputPass, "dispose");
    const lutDisposeSpy = vi.spyOn(pipeline.colorGradingLutPass, "dispose");
    const filmFinishDisposeSpy = vi.spyOn(pipeline.filmFinishPass, "dispose");
    const planarReflectionDisposeSpy = vi.spyOn(pipeline.planarRoadReflection, "dispose");
    const composerDisposeSpy = vi.spyOn(pipeline.composer, "dispose");

    pipeline.dispose();
    expect(gtaoDisposeSpy).toHaveBeenCalledTimes(1);
    expect(depthDisposeSpy).toHaveBeenCalledTimes(1);
    expect(flareDisposeSpy).toHaveBeenCalledTimes(1);
    expect(blurDisposeSpy).toHaveBeenCalledTimes(1);
    expect(bloomDisposeSpy).toHaveBeenCalledTimes(1);
    expect(outputDisposeSpy).toHaveBeenCalledTimes(1);
    expect(lutDisposeSpy).toHaveBeenCalledTimes(1);
    expect(filmFinishDisposeSpy).toHaveBeenCalledTimes(1);
    expect(planarReflectionDisposeSpy).toHaveBeenCalledTimes(1);
    expect(composerDisposeSpy).toHaveBeenCalledTimes(1);
  });

  it("低速時および太陽が背後/レンズフレア無効時に不要なフルスクリーン HDR パスをスキップし、高速・逆光時のみ全パスを実行することを保証する", () => {
    const { renderer } = createMockRenderer();
    const camera = new THREE.PerspectiveCamera(60, 16 / 9, 0.1, 1000);
    camera.position.set(0, 1.2, 0);
    camera.lookAt(0, 1.2, -100);
    camera.updateMatrixWorld();

    const scene = new THREE.Scene();
    const pipeline = new RenderPipeline(renderer, camera, 1280, 720, "high");
    // 太陽をカメラ背後 (+Z) に配置
    pipeline.lensFlarePass.setSunWorldPosition(new THREE.Vector3(0, 10, 200));
    pipeline.lensFlarePass.setParams({ enabled: true, intensity: 1.0 });

    const depthSpy = vi.spyOn(pipeline.depthFogPass, "render");
    const flareSpy = vi.spyOn(pipeline.lensFlarePass, "render");
    const blurSpy = vi.spyOn(pipeline.motionBlurPass, "renderFromTexture");
    const bloomLinearSpy = vi.spyOn(pipeline.bloomFxaaPass, "renderLinearComposite");
    const outputSpy = vi.spyOn(pipeline.outputPass, "render");

    pipeline.render({
      scene,
      camera,
      quality: "high",
      isTitleScreenDismissed: true,
      motionBlurEnabled: true,
      speedKmh: 25,
      cameraMode: "cockpit",
    });

    expect(depthSpy).toHaveBeenCalledTimes(1);
    expect(flareSpy).not.toHaveBeenCalled();
    expect(blurSpy).not.toHaveBeenCalled();
    expect(bloomLinearSpy).toHaveBeenCalledTimes(1);
    expect(outputSpy).toHaveBeenCalledTimes(1);

    // 太陽を正面に配置して高速走行した場合のみ LensFlare・MotionBlur が直列実行される（depthTexture は sceneRenderTarget 共有でフィードバックループなし）
    depthSpy.mockClear();
    flareSpy.mockClear();
    blurSpy.mockClear();
    bloomLinearSpy.mockClear();
    outputSpy.mockClear();
    pipeline.lensFlarePass.setSunWorldPosition(new THREE.Vector3(0, 10, -200));
    pipeline.render({
      scene,
      camera,
      quality: "high",
      isTitleScreenDismissed: true,
      motionBlurEnabled: true,
      speedKmh: 85,
      cameraMode: "cockpit",
    });

    expect(depthSpy).toHaveBeenCalledTimes(1);
    expect(flareSpy).toHaveBeenCalledTimes(1);
    expect(flareSpy.mock.calls[0][2]).toBe(pipeline.sceneRenderTarget.depthTexture);
    expect(flareSpy.mock.calls[0][3]).not.toBe(pipeline.sceneRenderTarget);
    expect(blurSpy).toHaveBeenCalledTimes(1);
    expect(blurSpy.mock.calls[0][3]).toBe(pipeline.sceneRenderTarget.depthTexture);
    expect(blurSpy.mock.calls[0][2]).not.toBe(pipeline.sceneRenderTarget);
    expect(bloomLinearSpy).toHaveBeenCalledTimes(1);
    expect(outputSpy).toHaveBeenCalledTimes(1);

    pipeline.dispose();
  });

  it("getPostProcessCompileTargets が GTAO・OutputPass・ColorGradingLut・FilmFinish を含む全14マテリアルを返し、スタンドアロン BloomFxaaPass の Luma-in-Alpha と bloomBlurPasses 制御が機能することを保証する", () => {
    const { renderer, renderCalls } = createMockRenderer();
    const camera = new THREE.PerspectiveCamera(60, 16 / 9, 0.1, 1000);
    const pipeline = new RenderPipeline(renderer, camera, 1280, 720, "high");

    const targets = pipeline.getPostProcessCompileTargets();
    expect(targets.map((t) => t.name)).toEqual([
      "Gtao",
      "GtaoDenoise",
      "GtaoCopy",
      "GtaoBlend",
      "DepthFog",
      "LensFlare",
      "MotionBlur",
      "BloomBright",
      "BloomBlur",
      "BloomComposite",
      "Fxaa",
      "Output",
      "ColorGradingLut",
      "FilmFinish",
    ]);
    expect(pipeline.outputPass.material.defines).toHaveProperty("ACES_FILMIC_TONE_MAPPING");
    expect(pipeline.outputPass.material.defines).toHaveProperty("SRGB_TRANSFER");

    const compositeGlsl = pipeline.bloomFxaaPass.compositeMaterial.fragmentShader;
    const fxaaGlsl = pipeline.bloomFxaaPass.fxaaMaterial.fragmentShader;
    expect(compositeGlsl).toContain("uPackLumaInAlpha");
    expect(fxaaGlsl).toContain("texture2D(tInput, vUv + vec2(-px.x, -px.y)).a");
    expect(fxaaGlsl).toContain("gl_FragColor = vec4(finalRgb, 1.0);");

    const inputTex = new THREE.Texture();
    // high: bright(1) + blur1(2) + blur2(2) + composite(1) + fxaa(1) = 7 calls
    pipeline.bloomFxaaPass.setParams({
      bloomEnabled: true,
      bloomIntensity: 0.25,
      bloomBlurPasses: 2,
      fxaaEnabled: true,
    });
    renderCalls.length = 0;
    pipeline.bloomFxaaPass.render(renderer, inputTex, null);
    expect(renderCalls).toHaveLength(7);
    expect(pipeline.bloomFxaaPass.compositeMaterial.uniforms.uPackLumaInAlpha.value).toBe(1.0);

    // medium 相当: bright(1) + blur1(2) + composite(1) + fxaa(1) = 5 calls
    pipeline.bloomFxaaPass.setParams({ bloomBlurPasses: 1 });
    renderCalls.length = 0;
    pipeline.bloomFxaaPass.render(renderer, inputTex, null);
    expect(renderCalls).toHaveLength(5);

    pipeline.dispose();
  });

  it("colorSpace 監査結果: カラーマップは SRGBColorSpace、データマップは NoColorSpace となり、トライプラナー地形シェーダーの二重ガンマ変換が排除されていることを保証する", () => {
    // 1. configureSharpTexture: srgb:true -> SRGBColorSpace、srgb:false -> 明示的に NoColorSpace（上書き含む）
    const tex = new THREE.DataTexture(new Uint8Array([128, 128, 128, 255]), 1, 1);
    configureSharpTexture(tex, { srgb: true });
    expect(tex.colorSpace).toBe(THREE.SRGBColorSpace);
    configureSharpTexture(tex, { srgb: false });
    expect(tex.colorSpace).toBe(THREE.NoColorSpace);
    tex.dispose();

    // 2. shibuyaTextureManager: ヘッドレス DataTexture フォールバックも SRGBColorSpace が設定されていること
    const shibuyaTex = shibuyaTextureManager.getTexture("qfront");
    expect(shibuyaTex.colorSpace).toBe(THREE.SRGBColorSpace);

    // 3. Procedural3DTextureGenerator: 3D データボリュームテクスチャはすべて Linear (NoColorSpace) であること
    const asphalt3d = Procedural3DTextureGenerator.getSharedAsphalt3DTexture();
    const cloud3d = Procedural3DTextureGenerator.getSharedCloud3DTexture();
    expect(asphalt3d.colorSpace).toBe(THREE.NoColorSpace);
    expect(cloud3d.colorSpace).toBe(THREE.NoColorSpace);

    // 4. Enoshima トライプラナー地形シェーダーで SRGBColorSpace テクスチャへ二重 pow(2.2) デコードを行わないこと
    expect(enoshimaIslandBuilderRaw).not.toContain("enoCliff = pow(max(enoCliff");
    expect(enoshimaIslandBuilderRaw).not.toContain("enoSand = pow(max(enoSand");
  });

  it("雨天時（wetness > 0.02）のみ路面 1 平面 Planar Reflection を先行実行し、晴天時および Low プリセットでは完全バイパスすることを保証する", () => {
    const { renderer, renderCalls } = createMockRenderer({ isWebGL2: true, maxSamples: 4 });
    const camera = new THREE.PerspectiveCamera(60, 16 / 9, 0.1, 1000);
    camera.position.set(0, 2.2, 8);
    camera.lookAt(0, 1.5, -20);
    camera.updateMatrixWorld();

    const scene = new THREE.Scene();
    const pipeline = new RenderPipeline(renderer, camera, 1280, 720, "high");

    // 1. 晴天・乾燥（wetness = 0）: 反射 RT は未作成・追加シーン描画 0
    renderCalls.length = 0;
    pipeline.render({
      scene,
      camera,
      quality: "high",
      isTitleScreenDismissed: true,
      motionBlurEnabled: false,
      speedKmh: 0,
      cameraMode: "chase",
      wetness: 0.0,
      groundPlaneY: 0.0,
    });
    expect(pipeline.getPlanarReflectionDiagnostics().activeLastFrame).toBe(false);
    expect(pipeline.planarRoadReflection.getRenderTarget()).toBeNull();
    const drySceneDraws = renderCalls.filter((c) => c.scene === scene);
    expect(drySceneDraws).toHaveLength(1);

    // 2. 雨天（wetness = 1.0）High: 半解像度 640×360 へ 1 回だけ先行反射描画 → メイン描画
    renderCalls.length = 0;
    pipeline.render({
      scene,
      camera,
      quality: "high",
      isTitleScreenDismissed: true,
      motionBlurEnabled: false,
      speedKmh: 0,
      cameraMode: "chase",
      wetness: 1.0,
      groundPlaneY: 0.0,
    });
    const highDiag = pipeline.getPlanarReflectionDiagnostics();
    expect(highDiag.activeLastFrame).toBe(true);
    expect(highDiag.renderTargetWidth).toBe(640);
    expect(highDiag.renderTargetHeight).toBe(360);
    const rainSceneDraws = renderCalls.filter((c) => c.scene === scene);
    expect(rainSceneDraws).toHaveLength(2);
    expect(rainSceneDraws[0]?.target).toBe(pipeline.planarRoadReflection.getRenderTarget());
    expect(rainSceneDraws[1]?.target).toBe(pipeline.sceneRenderTarget);
    // 重複 updateMatrixWorld 排除後に scene.matrixWorldAutoUpdate が元の true へ必ず復元されること
    expect(scene.matrixWorldAutoUpdate).toBe(true);

    // 3. Low プリセット: 雨天でも反射スキップ（メイン直接描画 1 回のみ）
    renderCalls.length = 0;
    pipeline.render({
      scene,
      camera,
      quality: "low",
      isTitleScreenDismissed: true,
      motionBlurEnabled: false,
      speedKmh: 0,
      cameraMode: "chase",
      wetness: 1.0,
      groundPlaneY: 0.0,
    });
    expect(pipeline.getPlanarReflectionDiagnostics().activeLastFrame).toBe(false);
    expect(renderCalls).toHaveLength(1);

    pipeline.dispose();
  });
});
