import { describe, expect, it, vi } from "vitest";
import * as THREE from "three";
import { RenderPipeline } from "../shaders/renderPipeline";

function createMockRenderer() {
  const renderCalls: Array<{
    scene: THREE.Scene;
    target: THREE.WebGLRenderTarget | null;
    fogAtRenderTime: THREE.Fog | THREE.FogExp2 | null;
  }> = [];
  let currentTarget: THREE.WebGLRenderTarget | null = null;

  const renderer = {
    toneMappingExposure: 1.1,
    setRenderTarget: vi.fn((target: THREE.WebGLRenderTarget | null) => {
      currentTarget = target;
    }),
    render: vi.fn((scene: THREE.Scene) => {
      renderCalls.push({
        scene,
        target: currentTarget,
        fogAtRenderTime: scene.fog,
      });
    }),
    clear: vi.fn(),
  } as unknown as THREE.WebGLRenderer;

  return { renderer, renderCalls };
}

describe("RenderPipeline - 統合ポストプロセス・二重フォグ抑止・最終出力トーンマッピング検証", () => {
  it("ポストプロセス実行中のみ scene.fog を一時無効化して二重フォグを抑止し、完了後に元の scene.fog を復元することを保証する", () => {
    const { renderer, renderCalls } = createMockRenderer();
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
    expect(mainScenePass?.fogAtRenderTime).toBeNull();
    // 描画完了後は scene.fog が復元されていること
    expect(scene.fog).toBe(baseFog);

    // 最終出力パス（BloomFxaaPass）のみ outputToScreen=1.0、中間パスは 0.0 であること
    expect(pipeline.depthFogPass.material.uniforms.uOutputToScreen.value).toBe(0.0);
    expect(pipeline.lensFlarePass.material.uniforms.uOutputToScreen.value).toBe(0.0);
    expect(pipeline.motionBlurPass.material.uniforms.uOutputToScreen.value).toBe(0.0);
    expect(pipeline.bloomFxaaPass.compositeMaterial.uniforms.uOutputToScreen.value).toBe(1.0);
    expect(
      pipeline.bloomFxaaPass.compositeMaterial.uniforms.uToneMappingExposure.value,
    ).toBeCloseTo(1.25);

    // 3. medium 画質 + motionBlur 無効時: 最終段 BloomFxaaPass が outputToScreen=1.0 かつ exposure=1.05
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
    expect(pipeline.bloomFxaaPass.compositeMaterial.uniforms.uOutputToScreen.value).toBe(1.0);
    expect(
      pipeline.bloomFxaaPass.compositeMaterial.uniforms.uToneMappingExposure.value,
    ).toBeCloseTo(1.05);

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

  it("setSize および dispose が全サブパスへ伝播し例外なく完了することを保証する", () => {
    const { renderer } = createMockRenderer();
    const camera = new THREE.PerspectiveCamera(60, 16 / 9, 0.1, 1000);
    const pipeline = new RenderPipeline(renderer, camera, 1920, 1080, "high");

    pipeline.setSize(1280, 720, "medium");
    // medium の renderScale = 0.65 => 832 x 468
    expect(pipeline.depthFogPass.renderTarget.width).toBe(832);
    expect(pipeline.depthFogPass.renderTarget.height).toBe(468);
    expect(pipeline.lensFlarePass.renderTarget.width).toBe(832);
    expect(pipeline.motionBlurPass.renderTarget.width).toBe(832);
    expect(pipeline.bloomFxaaPass.renderTarget.width).toBe(832);

    const depthDisposeSpy = vi.spyOn(pipeline.depthFogPass, "dispose");
    const flareDisposeSpy = vi.spyOn(pipeline.lensFlarePass, "dispose");
    const blurDisposeSpy = vi.spyOn(pipeline.motionBlurPass, "dispose");
    const bloomDisposeSpy = vi.spyOn(pipeline.bloomFxaaPass, "dispose");

    pipeline.dispose();
    expect(depthDisposeSpy).toHaveBeenCalledTimes(1);
    expect(flareDisposeSpy).toHaveBeenCalledTimes(1);
    expect(blurDisposeSpy).toHaveBeenCalledTimes(1);
    expect(bloomDisposeSpy).toHaveBeenCalledTimes(1);
  });

  it("低速時および太陽が背後/レンズフレア無効時に不要なフルスクリーン HDR パスをスキップし、DepthFog から BloomFxaa へ直接接続することを保証する", () => {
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
    const bloomSpy = vi.spyOn(pipeline.bloomFxaaPass, "render");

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
    expect(depthSpy.mock.calls[0][2]).toBe(pipeline.bloomFxaaPass.renderTarget);
    expect(flareSpy).not.toHaveBeenCalled();
    expect(blurSpy).not.toHaveBeenCalled();
    expect(bloomSpy).toHaveBeenCalledTimes(1);

    // 太陽を正面に配置して高速走行した場合のみ全パスが直列実行される
    depthSpy.mockClear();
    flareSpy.mockClear();
    blurSpy.mockClear();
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

    expect(depthSpy.mock.calls[0][2]).toBe(pipeline.lensFlarePass.renderTarget);
    expect(flareSpy).toHaveBeenCalledTimes(1);
    expect(flareSpy.mock.calls[0][3]).toBe(pipeline.motionBlurPass.renderTarget);
    expect(blurSpy).toHaveBeenCalledTimes(1);
    expect(blurSpy.mock.calls[0][2]).toBe(pipeline.bloomFxaaPass.renderTarget);

    pipeline.dispose();
  });

  it("getPostProcessCompileTargets が BloomFxaaPass を含む全7マテリアルを返し、Luma-in-Alpha と bloomBlurPasses 制御が機能することを保証する", () => {
    const { renderer, renderCalls } = createMockRenderer();
    const camera = new THREE.PerspectiveCamera(60, 16 / 9, 0.1, 1000);
    const pipeline = new RenderPipeline(renderer, camera, 1280, 720, "high");

    const targets = pipeline.getPostProcessCompileTargets();
    expect(targets.map((t) => t.name)).toEqual([
      "DepthFog",
      "LensFlare",
      "MotionBlur",
      "BloomBright",
      "BloomBlur",
      "BloomComposite",
      "Fxaa",
    ]);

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
});
