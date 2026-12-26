import { describe, expect, it, vi } from "vitest";
import * as THREE from "three";
import { RenderPipeline } from "../shaders/renderPipeline";
import { SkyEnvironmentIbl, type PmremGeneratorLike } from "../shaders/skyEnvironmentIbl";
import {
  COASTAL_TIME_WEATHER_ENVIRONMENT_INTENSITY_TABLE,
  getEnvironmentIntensityForEnvironment,
  TIME_WEATHER_ENVIRONMENT_INTENSITY_TABLE,
  WeatherSystem,
} from "../weather/weatherSystem";
import { CarModel } from "../vehicle/carModel";
import { shibuyaTextureManager } from "../textures/shibuyaTextureManager";
import { applyUntexturedFacadeShader } from "../openData/plateau3dTilesStreamer";
import { useSilentTestLogger } from "./testHelpers";

interface MockBakedTarget {
  target: THREE.WebGLRenderTarget;
  disposeSpy: ReturnType<typeof vi.fn>;
  sigma: number | undefined;
  scene: THREE.Scene;
  cloudCoverageAtBake: number;
  cloudDensityAtBake: number;
  cloudMarchStepsAtBake: number;
  cloudSunStepsAtBake: number;
  zenithHexAtBake: number;
}

function createMockPmremHarness() {
  const bakedTargets: MockBakedTarget[] = [];
  const compileCubemapSpy = vi.fn();
  const generatorDisposeSpy = vi.fn();

  const generator: PmremGeneratorLike = {
    compileCubemapShader: compileCubemapSpy,
    fromScene: vi.fn((bakeScene: THREE.Scene, sigma?: number) => {
      const skyMesh = bakeScene.getObjectByName("AtmosphericSkyDome") as THREE.Mesh | undefined;
      const skyMat = skyMesh?.material as THREE.ShaderMaterial | undefined;
      const skyU = skyMat?.uniforms;

      const texture = new THREE.Texture();
      texture.name = `MockPMREM_${bakedTargets.length + 1}`;
      const disposeSpy = vi.fn();
      const target = {
        texture,
        dispose: disposeSpy,
      } as unknown as THREE.WebGLRenderTarget;

      bakedTargets.push({
        target,
        disposeSpy,
        sigma,
        scene: bakeScene,
        cloudCoverageAtBake: Number(skyU?.uCloudCoverage?.value ?? -1),
        cloudDensityAtBake: Number(skyU?.uCloudDensity?.value ?? -1),
        cloudMarchStepsAtBake: Number(skyU?.uCloudMarchSteps?.value ?? -1),
        cloudSunStepsAtBake: Number(skyU?.uCloudSunSteps?.value ?? -1),
        zenithHexAtBake: skyU?.uZenithColor?.value
          ? (skyU.uZenithColor.value as THREE.Color).getHex()
          : -1,
      });
      return target;
    }),
    dispose: generatorDisposeSpy,
  };

  const rendererWithGl = {
    getContext: vi.fn(() => ({})),
    toneMappingExposure: 1.1,
    setRenderTarget: vi.fn(),
    render: vi.fn(),
    clear: vi.fn(),
  } as unknown as THREE.WebGLRenderer;

  return {
    rendererWithGl,
    generator,
    bakedTargets,
    compileCubemapSpy,
    generatorDisposeSpy,
  };
}

describe("SkyEnvironmentIbl - スカイ→PMREM ベイク・再ベイク制御・environmentIntensity・マテリアル整合検証", () => {
  useSilentTestLogger();

  it("専用シーンに既存の AtmosphericSky（雲シェーダー含む）と下半球バウンス球を構築し、時間帯・天候切替時のみ再ベイクして前ターゲットを dispose することを保証する", () => {
    const { rendererWithGl, generator, bakedTargets, compileCubemapSpy, generatorDisposeSpy } =
      createMockPmremHarness();
    const scene = new THREE.Scene();
    const weather = new WeatherSystem(scene);
    const ibl = new SkyEnvironmentIbl(rendererWithGl, {
      createPmremGenerator: () => generator,
    });

    // 専用シーンに AtmosphericSkyDome（shaders/skyShader.ts）と下半球地面バウンス球が含まれること
    expect(ibl.bakeScene.getObjectByName("AtmosphericSkyDome")).toBe(ibl.bakeSky.mesh);
    expect(ibl.bakeScene.getObjectByName("SkyIblGroundBounceDome")).toBe(ibl.groundBounceMesh);
    expect(ibl.bakeSky.material.fragmentShader).toContain("evaluateVolumetricClouds");
    expect(ibl.groundBounceMaterial.fragmentShader).toContain("discard;");

    // 1. 初回ベイク（昼 × 晴天 × high）
    weather.setEnvironment("day", "clear", "dry");
    const first = ibl.sync(scene, weather, "high", false);
    expect(first.baked).toBe(true);
    expect(first.disposedPreviousTarget).toBe(false);
    expect(compileCubemapSpy).toHaveBeenCalledTimes(1);
    expect(bakedTargets).toHaveLength(1);
    expect(scene.environment).toBe(bakedTargets[0].target.texture);
    expect(scene.environmentIntensity).toBeCloseTo(1.0, 5);
    expect(bakedTargets[0].cloudMarchStepsAtBake).toBe(8);
    expect(bakedTargets[0].cloudSunStepsAtBake).toBe(1);
    expect(bakedTargets[0].sigma).toBeCloseTo(0.015, 5);
    expect(bakedTargets[0].zenithHexAtBake).toBe(
      (weather.sky.material.uniforms.uZenithColor.value as THREE.Color).getHex(),
    );

    // 2. 同一条件（毎フレーム相当の繰り返し呼び出しや路面状態 dry -> wet のみ変更）では絶対に再ベイクしないこと
    for (let i = 0; i < 5; i += 1) {
      const repeated = ibl.sync(scene, weather, "high", false);
      expect(repeated.baked).toBe(false);
      expect(repeated.disposedPreviousTarget).toBe(false);
    }
    weather.setRoadSurface("wet");
    const surfaceOnly = ibl.sync(scene, weather, "high", false);
    expect(surfaceOnly.baked).toBe(false);
    expect(bakedTargets).toHaveLength(1);
    expect(bakedTargets[0].disposeSpy).not.toHaveBeenCalled();

    // 3. 天候切替（晴天 -> 曇天）: 雲シェーダーの雲量・密度が増えて再ベイクされ、前ターゲットが dispose されること
    weather.setEnvironment("day", "cloudy");
    const cloudy = ibl.sync(scene, weather, "high", false);
    expect(cloudy.baked).toBe(true);
    expect(cloudy.disposedPreviousTarget).toBe(true);
    expect(bakedTargets).toHaveLength(2);
    expect(bakedTargets[0].disposeSpy).toHaveBeenCalledTimes(1);
    expect(scene.environment).toBe(bakedTargets[1].target.texture);
    expect(scene.environmentIntensity).toBeCloseTo(0.85, 5);
    expect(bakedTargets[1].cloudCoverageAtBake).toBeGreaterThan(
      bakedTargets[0].cloudCoverageAtBake,
    );
    expect(bakedTargets[1].cloudDensityAtBake).toBeGreaterThan(bakedTargets[0].cloudDensityAtBake);

    // 4. 時間帯切替（昼 -> 夜間 × 晴天）: 再ベイクされ前ターゲットが dispose、夜の environmentIntensity が大幅に下がること
    weather.setEnvironment("night", "clear");
    const night = ibl.sync(scene, weather, "high", false);
    expect(night.baked).toBe(true);
    expect(night.disposedPreviousTarget).toBe(true);
    expect(bakedTargets).toHaveLength(3);
    expect(bakedTargets[1].disposeSpy).toHaveBeenCalledTimes(1);
    expect(scene.environment).toBe(bakedTargets[2].target.texture);
    expect(scene.environmentIntensity).toBeCloseTo(0.22, 5);

    // 5. 品質プリセット切替（high -> medium -> low）: ベイクコストパラメータが段階的に下がり、旧ターゲットが毎回 dispose されること
    const med = ibl.sync(scene, weather, "medium", false);
    expect(med.baked).toBe(true);
    expect(bakedTargets[2].disposeSpy).toHaveBeenCalledTimes(1);
    expect(bakedTargets[3].cloudMarchStepsAtBake).toBe(5);
    expect(bakedTargets[3].cloudSunStepsAtBake).toBe(0);
    expect(bakedTargets[3].sigma).toBeCloseTo(0.02, 5);

    const low = ibl.sync(scene, weather, "low", false);
    expect(low.baked).toBe(true);
    expect(bakedTargets[3].disposeSpy).toHaveBeenCalledTimes(1);
    expect(bakedTargets[4].cloudMarchStepsAtBake).toBe(3);
    expect(bakedTargets[4].cloudSunStepsAtBake).toBe(0);
    expect(bakedTargets[4].sigma).toBeCloseTo(0.025, 5);

    // 6. dispose() で最新ターゲットおよび PMREMGenerator が破棄されること
    ibl.dispose();
    expect(bakedTargets[4].disposeSpy).toHaveBeenCalledTimes(1);
    expect(generatorDisposeSpy).toHaveBeenCalledTimes(1);
    expect(ibl.getCurrentTarget()).toBeNull();
    expect(ibl.getBakeCount()).toBe(5);
    expect(ibl.getDisposedTargetCount()).toBe(5);

    weather.dispose();
  });

  it("時間帯×天候の environmentIntensity テーブルが全12条件（都市・沿岸）で単調かつ夜間減衰を満たすことを保証する", () => {
    const times = ["morning", "day", "sunset", "night"] as const;
    const weathers = ["clear", "cloudy", "rain"] as const;

    for (const time of times) {
      const urban = TIME_WEATHER_ENVIRONMENT_INTENSITY_TABLE[time];
      const coastal = COASTAL_TIME_WEATHER_ENVIRONMENT_INTENSITY_TABLE[time];

      // 晴天 > 曇天 > 雨天 > 0
      expect(urban.clear).toBeGreaterThan(urban.cloudy);
      expect(urban.cloudy).toBeGreaterThan(urban.rain);
      expect(urban.rain).toBeGreaterThan(0);

      expect(coastal.clear).toBeGreaterThan(coastal.cloudy);
      expect(coastal.cloudy).toBeGreaterThan(coastal.rain);
      expect(coastal.rain).toBeGreaterThan(0);

      // 沿岸は開けた海空と照り返しにより同一条件で都市部以上
      for (const w of weathers) {
        expect(coastal[w]).toBeGreaterThanOrEqual(urban[w]);
      }
    }

    // 時間帯の序列: 昼 > 朝 > 夕暮れ > 夜間（夜は昼の 1/3 以下へ大幅に落とす）
    for (const w of weathers) {
      expect(TIME_WEATHER_ENVIRONMENT_INTENSITY_TABLE.day[w]).toBeGreaterThan(
        TIME_WEATHER_ENVIRONMENT_INTENSITY_TABLE.morning[w],
      );
      expect(TIME_WEATHER_ENVIRONMENT_INTENSITY_TABLE.morning[w]).toBeGreaterThan(
        TIME_WEATHER_ENVIRONMENT_INTENSITY_TABLE.sunset[w],
      );
      expect(TIME_WEATHER_ENVIRONMENT_INTENSITY_TABLE.sunset[w]).toBeGreaterThan(
        TIME_WEATHER_ENVIRONMENT_INTENSITY_TABLE.night[w],
      );
      expect(TIME_WEATHER_ENVIRONMENT_INTENSITY_TABLE.night[w]).toBeLessThan(
        TIME_WEATHER_ENVIRONMENT_INTENSITY_TABLE.day[w] * 0.35,
      );
    }

    expect(getEnvironmentIntensityForEnvironment("day", "clear", false)).toBe(1.0);
    expect(getEnvironmentIntensityForEnvironment("night", "clear", false)).toBe(0.22);
    expect(getEnvironmentIntensityForEnvironment("sunset", "clear", true)).toBe(0.86);
  });

  it("RenderPipeline.syncEnvironment がヘッドレス環境でも例外なく environmentIntensity を同期し、毎フレーム render() で PMREM を再ベイクしないことを保証する", () => {
    let currentTarget: THREE.WebGLRenderTarget | null = null;
    // Why getContext を持たせないか:
    // WebGL コンテキストが存在しないヘッドレス環境で PMREM ベイクをスキップする経路を検証するため。
    const headlessRenderer = {
      toneMapping: THREE.ACESFilmicToneMapping,
      toneMappingExposure: 1.0,
      outputColorSpace: THREE.SRGBColorSpace,
      autoClear: true,
      autoClearColor: true,
      autoClearDepth: true,
      autoClearStencil: true,
      capabilities: { isWebGL2: false, maxSamples: 0 },
      extensions: { has: () => false },
      getPixelRatio: vi.fn(() => 1),
      getRenderTarget: vi.fn(() => currentTarget),
      setRenderTarget: vi.fn((target: THREE.WebGLRenderTarget | null) => {
        currentTarget = target;
      }),
      render: vi.fn(),
      clear: vi.fn(),
    } as unknown as THREE.WebGLRenderer;
    const camera = new THREE.PerspectiveCamera(60, 16 / 9, 0.1, 1000);
    const scene = new THREE.Scene();
    const weather = new WeatherSystem(scene);
    const pipeline = new RenderPipeline(headlessRenderer, camera, 1280, 720, "high");

    weather.setEnvironment("sunset", "cloudy");
    pipeline.syncEnvironment(scene, weather, "high");
    expect(scene.environmentIntensity).toBeCloseTo(
      getEnvironmentIntensityForEnvironment("sunset", "cloudy", false),
      5,
    );

    const syncSpy = vi.spyOn(pipeline, "updateEnvironmentIbl");
    pipeline.render({
      scene,
      camera,
      quality: "high",
      isTitleScreenDismissed: true,
      motionBlurEnabled: false,
      speedKmh: 0,
      cameraMode: "cockpit",
    });
    expect(syncSpy).not.toHaveBeenCalled();

    pipeline.dispose();
    weather.dispose();
  });

  it("車体塗装・車内インテリア・建物窓ガラス・屋上マテリアルの envMapIntensity が IBL 前提で適切に差別化されていることを保証する", () => {
    const car = new CarModel();
    let bodyPaintEnv: number | null = null;
    let chromeEnv: number | null = null;
    let tireEnv: number | null = null;
    let interiorLeatherEnv: number | null = null;

    car.group.traverse((obj) => {
      const mesh = obj as THREE.Mesh;
      if (!mesh.isMesh) {
        return;
      }
      const mats = Array.isArray(mesh.material) ? mesh.material : [mesh.material];
      for (const m of mats) {
        const std = m as THREE.MeshStandardMaterial;
        if (!std || !std.isMeshStandardMaterial) {
          continue;
        }
        if (std.name === "BodyPaint") {
          bodyPaintEnv = std.envMapIntensity;
        } else if (std.name === "Chrome") {
          chromeEnv = std.envMapIntensity;
        } else if (std.name === "TireRubber") {
          tireEnv = std.envMapIntensity;
        } else if (std.name === "InteriorDark") {
          interiorLeatherEnv = std.envMapIntensity;
        }
      }
    });

    expect(bodyPaintEnv).toBeCloseTo(1.45, 2);
    expect(chromeEnv).toBeCloseTo(1.5, 2);
    expect(tireEnv).toBeCloseTo(0.45, 2);
    expect(interiorLeatherEnv).toBeCloseTo(0.35, 2);
    // 外装塗装・クロームは車内本革やタイヤより明確に高い IBL 反射強度を持つこと
    expect(bodyPaintEnv!).toBeGreaterThan(interiorLeatherEnv! * 3);

    // 建物窓ファサードは屋上コンクリートより明確に高い envMapIntensity を持つこと
    const facadeMat = shibuyaTextureManager.createPlateauLod2Material(false);
    const roofMat = shibuyaTextureManager.createPlateauLod2RoofMaterial(false);
    expect(facadeMat.envMapIntensity).toBeGreaterThan(roofMat.envMapIntensity * 2);

    // 無テクスチャ PLATEAU 建物の窓ファサードシェーダーにも IBL 映り込み用の envMapIntensity が設定されること
    const untexturedMat = new THREE.MeshStandardMaterial({ color: 0xffffff });
    applyUntexturedFacadeShader(untexturedMat, { value: 0.0 });
    expect(untexturedMat.envMapIntensity).toBeCloseTo(1.35, 2);

    untexturedMat.dispose();
    car.dispose();
  });
});
