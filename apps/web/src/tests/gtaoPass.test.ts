import { describe, expect, it, vi } from "vitest";
import * as THREE from "three";
import { GTAOPass } from "three/addons/postprocessing/GTAOPass.js";
import { prebuildSceneShaders, type ShaderCompileRenderer } from "../core/shaderPrebuilder";
import {
  GTAO_BASE_TUNING,
  GtaoPassController,
  isGtaoSupportedOnRenderer,
  resolveGtaoDimensions,
  resolveGtaoQualityConfig,
} from "../shaders/gtaoPass";
import { RenderPipeline } from "../shaders/renderPipeline";

interface GtaoMockRendererOptions {
  isWebGL2?: boolean;
  maxSamples?: number;
  extensions?: readonly string[];
  includeClearColorApi?: boolean;
}

function createGtaoMockRenderer(options: GtaoMockRendererOptions = {}) {
  const renderCalls: Array<{
    scene: THREE.Object3D;
    target: THREE.WebGLRenderTarget | null;
  }> = [];
  let currentTarget: THREE.WebGLRenderTarget | null = null;
  const clearColor = new THREE.Color(0x000000);
  let clearAlpha = 1.0;
  const supportedExtensions = new Set(
    options.extensions ?? ["EXT_color_buffer_float", "EXT_color_buffer_half_float"],
  );

  const renderer: Record<string, unknown> = {
    toneMapping: THREE.ACESFilmicToneMapping,
    toneMappingExposure: 1.0,
    outputColorSpace: THREE.SRGBColorSpace,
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
    render: vi.fn((scene: THREE.Object3D) => {
      renderCalls.push({ scene, target: currentTarget });
    }),
    clear: vi.fn(),
  };

  if (options.includeClearColorApi !== false) {
    renderer.getClearColor = vi.fn((target: THREE.Color) => target.copy(clearColor));
    renderer.getClearAlpha = vi.fn(() => clearAlpha);
    renderer.setClearColor = vi.fn((color: THREE.ColorRepresentation, alpha?: number) => {
      clearColor.set(color);
      if (alpha !== undefined) {
        clearAlpha = alpha;
      }
    });
    renderer.setClearAlpha = vi.fn((alpha: number) => {
      clearAlpha = alpha;
    });
  }

  return {
    renderer: renderer as unknown as THREE.WebGLRenderer,
    renderCalls,
  };
}

describe("GtaoPassController - GTAO ポストパス・プリセット解像度連動・深度再利用・遠景フェード検証", () => {
  it("レンダラー能力（WebGL2・クリアカラー API）に応じて GTAO サポート可否を厳密判定することを保証する", () => {
    const webgl2Full = createGtaoMockRenderer({ isWebGL2: true, includeClearColorApi: true });
    const webgl1 = createGtaoMockRenderer({ isWebGL2: false, includeClearColorApi: true });
    const minimalMock = createGtaoMockRenderer({ isWebGL2: true, includeClearColorApi: false });

    expect(isGtaoSupportedOnRenderer(webgl2Full.renderer)).toBe(true);
    expect(isGtaoSupportedOnRenderer(webgl1.renderer)).toBe(false);
    expect(isGtaoSupportedOnRenderer(minimalMock.renderer)).toBe(false);
    expect(isGtaoSupportedOnRenderer(undefined)).toBe(false);
  });

  it("品質プリセット（High=フル解像度 / Medium=1/2解像度 / Low=OFF）ごとに解像度・サンプル数・デノイズ半径が適切に解決されることを保証する", () => {
    const high = resolveGtaoQualityConfig("high");
    const medium = resolveGtaoQualityConfig("medium");
    const low = resolveGtaoQualityConfig("low");

    expect(high.enabled).toBe(true);
    expect(high.resolutionScale).toBe(1.0);
    expect(high.samples).toBe(12);
    expect(high.pdSamples).toBe(12);
    expect(high.tuning.pdRadius).toBe(GTAO_BASE_TUNING.pdRadius);

    expect(medium.enabled).toBe(true);
    expect(medium.resolutionScale).toBe(0.5);
    expect(medium.samples).toBe(9);
    expect(medium.pdSamples).toBe(8);
    expect(medium.tuning.pdRadius).toBeLessThan(high.tuning.pdRadius);

    expect(low.enabled).toBe(false);
    expect(low.resolutionScale).toBe(0);
    expect(low.samples).toBe(0);
    expect(low.pdSamples).toBe(0);

    expect(resolveGtaoDimensions(1920, 1080, 1.0)).toEqual({ width: 1920, height: 1080 });
    expect(resolveGtaoDimensions(1248, 702, 0.5)).toEqual({ width: 624, height: 351 });
    expect(resolveGtaoDimensions(0, -10, 0.5)).toEqual({ width: 1, height: 1 });
  });

  it("既存シーン深度テクスチャを再利用して全シーン二重描画と透明マテリアル不透明化を回避し、遠景距離フェードおよび NaN ガードが注入されていることを保証する", () => {
    const { renderer, renderCalls } = createGtaoMockRenderer({ isWebGL2: true });
    const camera = new THREE.PerspectiveCamera(60, 16 / 9, 0.1, 12000);
    const sceneDepthTexture = new THREE.DepthTexture(1280, 720, THREE.UnsignedIntType);
    const controller = new GtaoPassController(
      renderer,
      camera,
      sceneDepthTexture,
      1280,
      720,
      "high",
    );

    const passInternal = controller.pass as unknown as {
      _renderGBuffer: boolean;
      normalRenderTarget?: THREE.WebGLRenderTarget;
    };

    // 1. 外部 depthTexture を GBuffer として再利用（normalRenderTarget 未確保・NORMAL_VECTOR_TYPE=0）
    expect(controller.supported).toBe(true);
    expect(passInternal._renderGBuffer).toBe(false);
    expect(passInternal.normalRenderTarget).toBeUndefined();
    expect(controller.pass.depthTexture).toBe(sceneDepthTexture);
    expect(controller.pass.gtaoMaterial.defines.NORMAL_VECTOR_TYPE).toBe(0);
    expect(controller.pass.pdMaterial.defines.NORMAL_VECTOR_TYPE).toBe(0);
    expect(controller.pass.gtaoMaterial.defines.SAMPLES).toBe(12);
    expect(controller.pass.pdMaterial.defines.SAMPLES).toBe(12);

    // 2. 遠景 24bit 深度量子化アーティファクト抑止の距離フェード＆早期 discard および cosHorizons クランプが注入されていること
    const gtaoFrag = controller.pass.gtaoMaterial.fragmentShader;
    const pdFrag = controller.pass.pdMaterial.fragmentShader;
    expect(gtaoFrag).toContain("uniform float uFadeStartDistance;");
    expect(gtaoFrag).toContain("uniform float uFadeEndDistance;");
    expect(gtaoFrag).toContain("if (gtaoViewDist >= uFadeEndDistance)");
    expect(gtaoFrag).toContain("cosHorizons = clamp(cosHorizons, vec2(-1.0), vec2(1.0));");
    expect(gtaoFrag).toContain(
      "float gtaoDistFade = 1.0 - smoothstep(uFadeStartDistance, uFadeEndDistance, gtaoViewDist);",
    );
    expect(pdFrag).toContain("uniform float uFadeEndDistance;");
    expect(pdFrag).toContain("if (-viewPos.z >= uFadeEndDistance)");

    // 3. render() 実行時に 3D シーン本体を再描画せず、フルスクリーンクアッド 4 パス（GTAO / Denoise / Copy / Blend）のみ実行すること
    const scene = new THREE.Scene();
    const sceneColorTarget = new THREE.WebGLRenderTarget(1280, 720, { type: THREE.HalfFloatType });
    const writeBuffer = new THREE.WebGLRenderTarget(1280, 720, { type: THREE.HalfFloatType });
    controller.render(renderer, scene, camera, sceneColorTarget, writeBuffer);

    expect(renderCalls).toHaveLength(4);
    expect(renderCalls.some((call) => call.scene === scene)).toBe(false);
    expect(controller.pass.scene).not.toBe(scene);

    // 4. 品質切替（High -> Medium -> Low -> High）で解像度・有効状態が整合し、dispose() で全マテリアルが解放されること
    controller.setQuality("medium", 832, 468);
    expect(controller.isEffectivelyEnabled("medium")).toBe(true);
    expect(controller.pass.gtaoRenderTarget.width).toBe(416);
    expect(controller.pass.gtaoRenderTarget.height).toBe(234);
    expect(controller.pass.pdRenderTarget.width).toBe(416);
    expect(controller.pass.pdRenderTarget.height).toBe(234);
    expect(controller.pass.gtaoMaterial.defines.SAMPLES).toBe(9);

    controller.setQuality("low", 640, 360);
    expect(controller.isEffectivelyEnabled("low")).toBe(false);

    controller.setQuality("high", 1920, 1080);
    expect(controller.isEffectivelyEnabled("high")).toBe(true);
    expect(controller.pass.gtaoRenderTarget.width).toBe(1920);
    expect(controller.pass.gtaoRenderTarget.height).toBe(1080);
    expect(controller.pass.gtaoMaterial.defines.SAMPLES).toBe(12);

    controller.setOutputMode("denoise");
    expect(controller.pass.output).toBe(GTAOPass.OUTPUT.Denoise);
    expect(controller.getDiagnostics().outputMode).toBe("denoise");

    const gtaoMatDisposeSpy = vi.spyOn(controller.pass.gtaoMaterial, "dispose");
    const blendMatDisposeSpy = vi.spyOn(controller.pass.blendMaterial, "dispose");
    const passDisposeSpy = vi.spyOn(controller.pass, "dispose");

    controller.dispose();
    expect(passDisposeSpy).toHaveBeenCalledTimes(1);
    expect(gtaoMatDisposeSpy).toHaveBeenCalledTimes(1);
    expect(blendMatDisposeSpy).toHaveBeenCalledTimes(1);

    sceneColorTarget.dispose();
    writeBuffer.dispose();
    sceneDepthTexture.dispose();
  });

  it("HalfFloat 非対応 WebGL2 環境では内部レンダーターゲットを UnsignedByteType へ安全フォールバックすることを保証する", () => {
    const { renderer } = createGtaoMockRenderer({
      isWebGL2: true,
      extensions: [],
    });
    const camera = new THREE.PerspectiveCamera(60, 16 / 9, 0.1, 12000);
    const depthTexture = new THREE.DepthTexture(640, 360, THREE.UnsignedIntType);
    const controller = new GtaoPassController(renderer, camera, depthTexture, 640, 360, "high");

    expect(controller.pass.gtaoRenderTarget.texture.type).toBe(THREE.UnsignedByteType);
    expect(controller.pass.pdRenderTarget.texture.type).toBe(THREE.UnsignedByteType);
    expect(controller.pass.pdMaterial.uniforms.tDiffuse.value).toBe(
      controller.pass.gtaoRenderTarget.texture,
    );

    controller.dispose();
    depthTexture.dispose();
  });

  it("RenderPipeline 統合: SceneDepthMsaaPass 直後・DepthFogPass 前の線形 HDR 段で GTAO が実行され、Low 時およびバイパス時は DepthFog がシーン色直読へ切り替わることを保証する", async () => {
    const { renderer, renderCalls } = createGtaoMockRenderer({ isWebGL2: true, maxSamples: 4 });
    const camera = new THREE.PerspectiveCamera(60, 16 / 9, 0.1, 12000);
    const scene = new THREE.Scene();
    const pipeline = new RenderPipeline(renderer, camera, 1280, 720, "high");

    const executionOrder: string[] = [];
    const gtaoRenderSpy = vi.spyOn(pipeline.gtaoPass, "render").mockImplementation((...args) => {
      executionOrder.push("GTAO");
      const original = GtaoPassController.prototype.render;
      return original.apply(pipeline.gtaoPass, args);
    });
    const depthFogSpy = vi.spyOn(pipeline.depthFogPass, "render").mockImplementation((...args) => {
      executionOrder.push("DepthFog");
      return args[1];
    });
    const bloomSpy = vi
      .spyOn(pipeline.bloomFxaaPass, "renderLinearComposite")
      .mockImplementation(() => {
        executionOrder.push("BloomLinear");
      });
    const outputSpy = vi.spyOn(pipeline.outputPass, "render").mockImplementation(() => {
      executionOrder.push("Output");
    });

    // 1. High プリセット: Scene(1回のみ) -> GTAO -> DepthFog(GTAO後バッファを受領) -> BloomLinear -> Output
    pipeline.render({
      scene,
      camera,
      quality: "high",
      isTitleScreenDismissed: true,
      motionBlurEnabled: false,
      speedKmh: 0,
      cameraMode: "cockpit",
    });

    expect(executionOrder).toEqual(["GTAO", "DepthFog", "BloomLinear", "Output"]);
    expect(gtaoRenderSpy).toHaveBeenCalledTimes(1);
    const sceneRenderCalls = renderCalls.filter((call) => call.scene === scene);
    expect(sceneRenderCalls).toHaveLength(1);
    // DepthFog は生 sceneRenderTarget.texture ではなく GTAO 合成済み composer バッファを入力として受け取ること
    expect(depthFogSpy.mock.calls[0]?.[1]).not.toBe(pipeline.sceneRenderTarget.texture);

    // 2. Low プリセット + motionBlurEnabled=true: EffectComposer は走るが GTAO はバイパスされ、DepthFog は sceneRenderTarget.texture を直読すること
    executionOrder.length = 0;
    renderCalls.length = 0;
    gtaoRenderSpy.mockClear();
    depthFogSpy.mockClear();
    bloomSpy.mockClear();
    outputSpy.mockClear();

    pipeline.render({
      scene,
      camera,
      quality: "low",
      isTitleScreenDismissed: true,
      motionBlurEnabled: true,
      speedKmh: 60,
      cameraMode: "chase",
    });

    expect(gtaoRenderSpy).not.toHaveBeenCalled();
    expect(executionOrder).toEqual(["DepthFog", "BloomLinear", "Output"]);
    expect(depthFogSpy.mock.calls[0]?.[1]).toBe(pipeline.sceneRenderTarget.texture);

    // 3. /boost prebuildSceneShaders が GTAO 4 マテリアルを含めて例外なく事前コンパイルできること
    const prebuildRenderer: ShaderCompileRenderer = {
      compileAsync: vi.fn(async () => {}),
    };
    const targets = pipeline.getPostProcessCompileTargets();
    expect(targets.slice(0, 4).map((t) => t.name)).toEqual([
      "Gtao",
      "GtaoDenoise",
      "GtaoCopy",
      "GtaoBlend",
    ]);
    const report = await prebuildSceneShaders({
      renderer: prebuildRenderer,
      scene,
      cameras: [camera],
      postProcessPasses: targets,
    });
    expect(report.compiledPostProcessCount).toBe(targets.length);

    pipeline.dispose();
  });
});
