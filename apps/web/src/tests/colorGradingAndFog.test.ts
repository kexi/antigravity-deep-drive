import { describe, expect, it, vi } from "vitest";
import * as THREE from "three";
import { LUTCubeLoader } from "three/addons/loaders/LUTCubeLoader.js";
import { prebuildSceneShaders, type ShaderCompileRenderer } from "../core/shaderPrebuilder";
import {
  ColorGradingLutPassController,
  DEFAULT_COLOR_GRADING_LUT_SIZE,
  LUT_CROSSFADE_DURATION_SEC,
  TIME_OF_DAY_LUT_PROFILES,
  WEATHER_LUT_INTENSITY_SCALE,
  evaluateTimeOfDayLutRgb,
  generateCubeLutText,
  getCachedProceduralCubeLut,
  isColorGradingLutSupportedOnRenderer,
} from "../shaders/colorGradingLutPass";
import { DepthFogPass } from "../shaders/depthFog";
import {
  FilmFinishPassController,
  TIME_OF_DAY_FILM_FINISH_PRESETS,
} from "../shaders/filmFinishPass";
import { RenderPipeline } from "../shaders/renderPipeline";
import type { TimeOfDay, WeatherCondition } from "../types";
import {
  COASTAL_TIME_WEATHER_HEIGHT_FOG_TABLE,
  TIME_WEATHER_HEIGHT_FOG_TABLE,
  WeatherSystem,
  getHeightFogProfileForEnvironment,
} from "../weather/weatherSystem";

function createMockWebGLRenderer(options: { isWebGL2?: boolean; maxSamples?: number } = {}) {
  const renderCalls: Array<{
    scene: THREE.Object3D;
    target: THREE.WebGLRenderTarget | null;
  }> = [];
  let currentTarget: THREE.WebGLRenderTarget | null = null;
  const clearColor = new THREE.Color(0x000000);
  let clearAlpha = 1.0;

  const renderer = {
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
      has: () => true,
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
      renderCalls.push({ scene, target: currentTarget });
    }),
    clear: vi.fn(),
  } as unknown as THREE.WebGLRenderer;

  return { renderer, renderCalls };
}

describe("PR7 カラーグレーディング（3D LUT・最終仕上げパス）と大気フォグ拡張", () => {
  it("4時間帯の 32^3 .cube LUT をプロシージャル生成し、LUTCubeLoader パース・黒白点保持・単調性・時間帯別色調方向を保証する", () => {
    const timesOfDay: readonly TimeOfDay[] = ["morning", "day", "sunset", "night"];
    const loader = new LUTCubeLoader();

    for (const tod of timesOfDay) {
      const cubeText = generateCubeLutText(tod, DEFAULT_COLOR_GRADING_LUT_SIZE);
      expect(cubeText).toContain(`TITLE "${TIME_OF_DAY_LUT_PROFILES[tod].title}"`);
      expect(cubeText).toContain("LUT_3D_SIZE 32");
      expect(cubeText).toContain("DOMAIN_MIN 0.0 0.0 0.0");
      expect(cubeText).toContain("DOMAIN_MAX 1.0 1.0 1.0");

      const parsedDirect = loader.parse(cubeText);
      const cached = getCachedProceduralCubeLut(tod, DEFAULT_COLOR_GRADING_LUT_SIZE);
      expect(parsedDirect.size).toBe(32);
      expect(cached.size).toBe(32);
      expect(cached.data.length).toBe(32 * 32 * 32 * 4);
      expect(Array.from(cached.data.slice(0, 64))).toEqual(
        Array.from((parsedDirect.texture3D.image.data as Uint8Array).slice(0, 64)),
      );

      // 純黒 (0,0,0) と純白 (1,1,1) のアンカー保持（黒浮き・白線の色かぶりを防止）
      const [br, bg, bb] = evaluateTimeOfDayLutRgb(tod, 0, 0, 0);
      expect(br).toBeCloseTo(0, 5);
      expect(bg).toBeCloseTo(0, 5);
      expect(bb).toBeCloseTo(0, 5);

      const [wr, wg, wb] = evaluateTimeOfDayLutRgb(tod, 1, 1, 1);
      expect(wr).toBeCloseTo(1, 5);
      expect(wg).toBeCloseTo(1, 5);
      expect(wb).toBeCloseTo(1, 5);

      // グレースケール軸で厳密に単調増加すること（階調反転・バンディング防止）
      let prevLuma = -1;
      for (let i = 0; i <= 31; i++) {
        const v = i / 31;
        const [r, g, b] = evaluateTimeOfDayLutRgb(tod, v, v, v);
        const luma = 0.2126 * r + 0.7152 * g + 0.0722 * b;
        expect(luma).toBeGreaterThan(prevLuma);
        prevLuma = luma;
      }
    }

    // 時間帯別の意図した色調方向（朝の清涼シャドウ・夕景の暖色・夜の青み）
    const [mShR, , mShB] = evaluateTimeOfDayLutRgb("morning", 0.22, 0.22, 0.22);
    const [mHiR, , mHiB] = evaluateTimeOfDayLutRgb("morning", 0.78, 0.78, 0.78);
    expect(mShB).toBeGreaterThan(mShR); // 朝の日陰は清涼な青寄り
    expect(mHiR).toBeGreaterThan(mHiB); // 朝のハイライトは淡い陽光暖色

    const [dMidR, dMidG, dMidB] = evaluateTimeOfDayLutRgb("day", 0.5, 0.5, 0.5);
    expect(Math.abs(dMidR - dMidG)).toBeLessThan(0.015); // 昼はニュートラル
    expect(Math.abs(dMidB - dMidG)).toBeLessThan(0.015);

    const [sMidR, , sMidB] = evaluateTimeOfDayLutRgb("sunset", 0.55, 0.55, 0.55);
    const [sHiR, , sHiB] = evaluateTimeOfDayLutRgb("sunset", 0.78, 0.78, 0.78);
    expect(sMidR).toBeGreaterThan(sMidB + 0.03); // 夕景は一貫した暖色
    expect(sHiR).toBeGreaterThan(sHiB + 0.04);

    const [nMidR, , nMidB] = evaluateTimeOfDayLutRgb("night", 0.35, 0.35, 0.35);
    const [nShR, , nShB] = evaluateTimeOfDayLutRgb("night", 0.16, 0.16, 0.16);
    expect(nMidB).toBeGreaterThan(nMidR + 0.03); // 夜は一貫した青み
    expect(nShB).toBeGreaterThan(nShR + 0.02);
  });

  it("ColorGradingLutPassController が時間帯切替クロスフェード・逆戻り連続性・天候強度・WebGL1 バイパス・独立 ON/OFF を保証する", () => {
    const { renderer } = createMockWebGLRenderer({ isWebGL2: true });
    const webgl1 = createMockWebGLRenderer({ isWebGL2: false });
    expect(isColorGradingLutSupportedOnRenderer(renderer)).toBe(true);
    expect(isColorGradingLutSupportedOnRenderer(webgl1.renderer)).toBe(false);

    const controller = new ColorGradingLutPassController(renderer, "high", "day");
    expect(controller.supported).toBe(true);
    expect(controller.getLutTexture("day").colorSpace).toBe(THREE.NoColorSpace);
    expect(controller.getLutTexture("day").image.width).toBe(32);
    expect(controller.isEffectivelyEnabled("high")).toBe(true);
    expect(controller.isEffectivelyEnabled("medium")).toBe(true);
    expect(controller.isEffectivelyEnabled("low")).toBe(false);

    // 昼 -> 夕暮れ: クロスフェードが開始し、フレーム経過で 0 -> 1 へ滑らかに進行すること
    controller.setEnvironment("sunset", "clear");
    expect(controller.getDiagnostics().fromTimeOfDay).toBe("day");
    expect(controller.getDiagnostics().targetTimeOfDay).toBe("sunset");
    expect(controller.getDiagnostics().blendProgress).toBe(0);
    expect(controller.pass.material.uniforms.lutMix.value).toBe(0);
    expect(controller.pass.lut).toBe(controller.getLutTexture("sunset"));
    expect(controller.pass.material.uniforms.lutFrom.value).toBe(controller.getLutTexture("day"));

    controller.update(LUT_CROSSFADE_DURATION_SEC * 0.25);
    const midProgress = controller.getDiagnostics().blendProgress;
    expect(midProgress).toBeGreaterThan(0.2);
    expect(midProgress).toBeLessThan(0.4);
    expect(controller.pass.material.uniforms.lutMix.value as number).toBeGreaterThan(0.05);

    // 遷移途中で元の時間帯 (day) へ戻したとき、色飛びなく反転継続すること
    controller.setEnvironment("day", "rain");
    expect(controller.getDiagnostics().fromTimeOfDay).toBe("sunset");
    expect(controller.getDiagnostics().targetTimeOfDay).toBe("day");
    expect(controller.getDiagnostics().blendProgress).toBeCloseTo(1 - midProgress, 4);
    expect(controller.pass.intensity).toBeCloseTo(WEATHER_LUT_INTENSITY_SCALE.rain, 4);

    // 十分なフレーム更新で完了し、定常状態 (lutMix = 1.0) へ収束すること
    for (let i = 0; i < 10; i++) {
      controller.update(0.15);
    }
    expect(controller.getDiagnostics().isTransitioning).toBe(false);
    expect(controller.pass.material.uniforms.lutMix.value).toBe(1.0);

    // 独立 ON/OFF と WebGL1 フォールバック
    controller.setUserEnabled(false);
    expect(controller.isEffectivelyEnabled("high")).toBe(false);
    controller.setUserEnabled(true);
    expect(controller.isEffectivelyEnabled("high")).toBe(true);
    controller.dispose();

    const fallback = new ColorGradingLutPassController(webgl1.renderer, "high", "day");
    expect(fallback.supported).toBe(false);
    expect(fallback.isEffectivelyEnabled("high")).toBe(false);
    fallback.dispose();
  });

  it("FilmFinishPassController がグレイン(0.03〜0.05)・ビネット・周辺限定色収差を1枚の最終 ShaderPass に集約し、品質連動と独立 ON/OFF を保証する", () => {
    const timesOfDay: readonly TimeOfDay[] = ["morning", "day", "sunset", "night"];
    for (const tod of timesOfDay) {
      const preset = TIME_OF_DAY_FILM_FINISH_PRESETS[tod];
      expect(preset.grainIntensity).toBeGreaterThanOrEqual(0.03);
      expect(preset.grainIntensity).toBeLessThanOrEqual(0.05);
      expect(preset.vignetteIntensity).toBeGreaterThan(0.05);
      expect(preset.vignetteIntensity).toBeLessThanOrEqual(0.2);
      expect(preset.chromaticAberration).toBeLessThanOrEqual(0.001);
    }

    const controller = new FilmFinishPassController("high", "sunset");
    expect(controller.isEffectivelyEnabled("high")).toBe(true);
    expect(controller.pass.uniforms.uGrainIntensity.value).toBeCloseTo(
      TIME_OF_DAY_FILM_FINISH_PRESETS.sunset.grainIntensity,
      5,
    );
    expect(controller.pass.uniforms.uVignetteIntensity.value).toBeCloseTo(
      TIME_OF_DAY_FILM_FINISH_PRESETS.sunset.vignetteIntensity,
      5,
    );
    expect(controller.pass.uniforms.uChromaticAberration.value).toBeGreaterThan(0);

    // Medium: グレイン + ビネット有効、色収差は負荷削減と解像度鮮明化のため OFF
    controller.setQuality("medium");
    expect(controller.isEffectivelyEnabled("medium")).toBe(true);
    expect(controller.pass.uniforms.uGrainIntensity.value).toBeGreaterThan(0);
    expect(controller.pass.uniforms.uVignetteIntensity.value).toBeGreaterThan(0);
    expect(controller.pass.uniforms.uChromaticAberration.value).toBe(0);

    // Low: パス全体 OFF
    controller.setQuality("low");
    expect(controller.isEffectivelyEnabled("low")).toBe(false);
    expect(controller.pass.uniforms.uGrainIntensity.value).toBe(0);
    expect(controller.pass.uniforms.uVignetteIntensity.value).toBe(0);

    // High で独立 OFF 可能、かつボディカム上書き加算も安全クランプされること
    controller.setQuality("high");
    controller.setUserEnabled(false);
    expect(controller.isEffectivelyEnabled("high")).toBe(false);
    controller.setUserEnabled(true);
    controller.setBodycamOverride({ chromaticAberration: 0.0009, filmGrainIntensity: 0.015 });
    expect(controller.getDiagnostics().bodycamActive).toBe(true);
    expect(controller.pass.uniforms.uChromaticAberration.value).toBeCloseTo(
      TIME_OF_DAY_FILM_FINISH_PRESETS.sunset.chromaticAberration + 0.0009,
      5,
    );
    controller.dispose();
  });

  it("WeatherSystem と DepthFogPass が時間帯×天候の height fog テーブル・skyShader 空色連動・雨/曇天視程低下・距離デサチュレーションを保証する", () => {
    const timesOfDay: readonly TimeOfDay[] = ["morning", "day", "sunset", "night"];
    const weathers: readonly WeatherCondition[] = ["clear", "cloudy", "rain"];

    for (const tod of timesOfDay) {
      const clearProfile = TIME_WEATHER_HEIGHT_FOG_TABLE[tod].clear;
      const cloudyProfile = TIME_WEATHER_HEIGHT_FOG_TABLE[tod].cloudy;
      const rainProfile = TIME_WEATHER_HEIGHT_FOG_TABLE[tod].rain;

      // 曇天・雨天では density が単調増加して視程が落ち、heightFalloff が下がって上層まで自然に霞むこと
      expect(cloudyProfile.density).toBeGreaterThan(clearProfile.density);
      expect(rainProfile.density).toBeGreaterThan(cloudyProfile.density);
      expect(cloudyProfile.heightFalloff).toBeLessThan(clearProfile.heightFalloff);
      expect(rainProfile.heightFalloff).toBeLessThan(cloudyProfile.heightFalloff);
      expect(rainProfile.aerialDesaturation).toBeGreaterThan(clearProfile.aerialDesaturation);

      // 沿岸プリセットでも同様に clear < cloudy < rain の視程低下が成立すること
      const coastalClear = COASTAL_TIME_WEATHER_HEIGHT_FOG_TABLE[tod].clear;
      const coastalCloudy = COASTAL_TIME_WEATHER_HEIGHT_FOG_TABLE[tod].cloudy;
      const coastalRain = COASTAL_TIME_WEATHER_HEIGHT_FOG_TABLE[tod].rain;
      expect(coastalCloudy.density).toBeGreaterThan(coastalClear.density);
      expect(coastalRain.density).toBeGreaterThan(coastalCloudy.density);
      expect(coastalRain.density).toBeLessThan(rainProfile.density);
    }

    for (const tod of timesOfDay) {
      for (const w of weathers) {
        const fetched = getHeightFogProfileForEnvironment(tod, w, false);
        expect(fetched).toBe(TIME_WEATHER_HEIGHT_FOG_TABLE[tod][w]);
      }
    }

    // WeatherSystem ライブ skyShader 地平線色・天頂色との一致検証
    const scene = new THREE.Scene();
    const weatherSystem = new WeatherSystem(scene);
    weatherSystem.setEnvironment("sunset", "clear");
    const sunsetFog = weatherSystem.getHeightFogParams();
    expect(sunsetFog.skyHorizonColor.getHex()).toBe(
      (weatherSystem.sky.material.uniforms.uHorizonColor.value as THREE.Color).getHex(),
    );
    expect(sunsetFog.skyZenithColor.getHex()).toBe(
      (weatherSystem.sky.material.uniforms.uZenithColor.value as THREE.Color).getHex(),
    );
    expect(weatherSystem.fogColorHex).toBe(sunsetFog.skyHorizonColor.getHex());

    weatherSystem.setEnvironment("day", "rain");
    const rainFog = weatherSystem.getHeightFogParams();
    expect(rainFog.density).toBe(TIME_WEATHER_HEIGHT_FOG_TABLE.day.rain.density);
    expect(rainFog.heightFalloff).toBe(TIME_WEATHER_HEIGHT_FOG_TABLE.day.rain.heightFalloff);

    // DepthFogPass の空色連動・距離デサチュレーション GLSL & uniform 更新検証
    const camera = new THREE.PerspectiveCamera(60, 16 / 9, 0.1, 12000);
    const fogPass = new DepthFogPass(1280, 720, camera);
    fogPass.setFogParams({
      fogColor: sunsetFog.skyHorizonColor,
      skyZenithColor: sunsetFog.skyZenithColor,
      skyZenithBlend: sunsetFog.skyZenithBlend,
      density: sunsetFog.density,
      heightFalloff: sunsetFog.heightFalloff,
      startDistance: sunsetFog.startDistance,
      aerialDesaturation: sunsetFog.aerialDesaturation,
      aerialDesatDistance: sunsetFog.aerialDesatDistance,
    });
    expect((fogPass.material.uniforms.uFogColor.value as THREE.Color).getHex()).toBe(
      sunsetFog.skyHorizonColor.getHex(),
    );
    expect((fogPass.material.uniforms.uSkyZenithColor.value as THREE.Color).getHex()).toBe(
      sunsetFog.skyZenithColor.getHex(),
    );
    expect(fogPass.material.uniforms.uAerialDesaturation.value).toBeCloseTo(
      sunsetFog.aerialDesaturation,
      5,
    );
    expect(fogPass.material.fragmentShader).toContain("uSkyZenithColor");
    expect(fogPass.material.fragmentShader).toContain("uAerialDesaturation");
    expect(fogPass.material.fragmentShader).toContain("emissivePreserve");
    expect(fogPass.material.fragmentShader).toContain("depth >= 0.999994");

    fogPass.dispose();
    weatherSystem.dispose();
  });

  it("RenderPipeline 統合: OutputPass 後（表示空間）に LUT → FilmFinish が実行され、BloomFxaa ビネット二重適用なし・独立 ON/OFF・Medium FXAA バッファ交換を保証する", async () => {
    const { renderer } = createMockWebGLRenderer({ isWebGL2: true, maxSamples: 4 });
    const camera = new THREE.PerspectiveCamera(60, 16 / 9, 0.1, 12000);
    const scene = new THREE.Scene();
    const weatherSystem = new WeatherSystem(scene);
    const pipeline = new RenderPipeline(renderer, camera, 1280, 720, "high");

    weatherSystem.setEnvironment("sunset", "clear");
    pipeline.syncEnvironment(scene, weatherSystem, "high");

    // BloomFxaa 側の旧ビネットが 0 になっており二重ビネットが発生しないこと
    expect(pipeline.bloomFxaaPass.compositeMaterial.uniforms.uVignetteIntensity.value).toBe(0);
    // DepthFog が skyShader のライブ地平線色と一致していること
    expect((pipeline.depthFogPass.material.uniforms.uFogColor.value as THREE.Color).getHex()).toBe(
      weatherSystem.getSkyHorizonColor().getHex(),
    );

    // 実行順序の厳密検証（High: Output -> ColorGradingLut -> FilmFinish）
    const order: string[] = [];
    const outputSpy = vi.spyOn(pipeline.outputPass, "render").mockImplementation(() => {
      order.push("Output");
    });
    const fxaaSpy = vi.spyOn(pipeline.bloomFxaaPass, "renderFxaa").mockImplementation(() => {
      order.push("Fxaa");
    });
    const lutSpy = vi.spyOn(pipeline.colorGradingLutPass, "render").mockImplementation(() => {
      order.push("ColorGradingLut");
    });
    const filmSpy = vi.spyOn(pipeline.filmFinishPass, "render").mockImplementation(() => {
      order.push("FilmFinish");
    });

    pipeline.render({
      scene,
      camera,
      quality: "high",
      isTitleScreenDismissed: true,
      motionBlurEnabled: false,
      speedKmh: 0,
      cameraMode: "cockpit",
      dt: 1 / 60,
      elapsedSec: 1.5,
    });
    expect(order).toEqual(["Output", "ColorGradingLut", "FilmFinish"]);

    // Medium: Output -> Fxaa (needsSwap=true) -> ColorGradingLut -> FilmFinish
    order.length = 0;
    pipeline.setSize(1280, 720, "medium");
    pipeline.render({
      scene,
      camera,
      quality: "medium",
      isTitleScreenDismissed: true,
      motionBlurEnabled: false,
      speedKmh: 0,
      cameraMode: "cockpit",
      dt: 1 / 60,
      elapsedSec: 2.0,
    });
    expect(order).toEqual(["Output", "Fxaa", "ColorGradingLut", "FilmFinish"]);

    // レンズフレア・モーションブラーを無効のまま LUT / FilmFinish を独立に ON/OFF できること
    order.length = 0;
    pipeline.setSize(1280, 720, "high");
    pipeline.setFilmFinishEnabled(false);
    pipeline.render({
      scene,
      camera,
      quality: "high",
      isTitleScreenDismissed: true,
      motionBlurEnabled: false,
      speedKmh: 0,
      cameraMode: "cockpit",
    });
    expect(order).toEqual(["Output", "ColorGradingLut"]);

    order.length = 0;
    pipeline.setColorGradingEnabled(false);
    pipeline.setFilmFinishEnabled(true);
    pipeline.render({
      scene,
      camera,
      quality: "high",
      isTitleScreenDismissed: true,
      motionBlurEnabled: false,
      speedKmh: 0,
      cameraMode: "cockpit",
    });
    expect(order).toEqual(["Output", "FilmFinish"]);

    // 時間帯切替で LUT クロスフェードが開始し、render() の dt 進行で収束すること
    pipeline.setColorGradingEnabled(true);
    weatherSystem.setEnvironment("night", "clear");
    pipeline.syncEnvironment(scene, weatherSystem, "high");
    expect(pipeline.getColorGradingDiagnostics().fromTimeOfDay).toBe("sunset");
    expect(pipeline.getColorGradingDiagnostics().targetTimeOfDay).toBe("night");
    expect(pipeline.getColorGradingDiagnostics().isTransitioning).toBe(true);
    for (let i = 0; i < 10; i++) {
      pipeline.render({
        scene,
        camera,
        quality: "high",
        isTitleScreenDismissed: true,
        motionBlurEnabled: false,
        speedKmh: 0,
        cameraMode: "cockpit",
        dt: 0.12,
      });
    }
    expect(pipeline.getColorGradingDiagnostics().isTransitioning).toBe(false);

    // /boost prebuildSceneShaders で新規 2 パスも含め例外なく事前コンパイルできること
    const prebuildRenderer: ShaderCompileRenderer = {
      compileAsync: vi.fn(async () => {}),
    };
    const targets = pipeline.getPostProcessCompileTargets();
    expect(targets.slice(-2).map((t) => t.name)).toEqual(["ColorGradingLut", "FilmFinish"]);
    const report = await prebuildSceneShaders({
      renderer: prebuildRenderer,
      scene,
      cameras: [camera],
      postProcessPasses: targets,
    });
    expect(report.compiledPostProcessCount).toBe(targets.length);

    outputSpy.mockRestore();
    fxaaSpy.mockRestore();
    lutSpy.mockRestore();
    filmSpy.mockRestore();
    pipeline.dispose();
    weatherSystem.dispose();
  });
});
