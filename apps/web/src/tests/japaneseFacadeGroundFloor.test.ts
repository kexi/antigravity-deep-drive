import { describe, it, expect, beforeAll, afterEach } from "vitest";
import * as THREE from "three";
import { TokyoStationMap } from "../city/tokyoStationMap";
import { JapaneseGroundFloorSystem } from "../city/japaneseGroundFloorSystem";
import {
  applyUntexturedFacadeShader,
  FACADE_PROGRAM_CACHE_ID,
} from "../openData/plateau3dTilesStreamer";
import {
  attachLodWindowEmissiveVariation,
  computeWindowLightingFromFactor,
  DEFAULT_JAPANESE_FACADE_SEED,
  evaluateFacadeWeatheringFactor,
  evaluateWindowLightColorRgb,
  FACADE_DISTRICT_POLICIES,
  getWindowLightFactorForTimeOfDay,
  JAPANESE_FACADE_GLSL_HELPERS,
  LOD_WINDOW_EMISSIVE_PROGRAM_CACHE_KEY,
  resolveBuildingFacadeProfile,
  resolveFacadeDetailQualityLevel,
  resolveFacadeDistrictStyle,
} from "../shaders/japaneseFacadeShader";
import { getSharedJapaneseFacadeTextures } from "../textures/japaneseFacadeTextures";
import { WeatherSystem } from "../weather/weatherSystem";
import { createSharedCityMap, useSilentTestLogger } from "./testHelpers";

describe("日本の街並み J3「ファサードと1階」仕様検証", () => {
  useSilentTestLogger();

  let sharedCityMap: TokyoStationMap;

  beforeAll(async () => {
    const ctx = await createSharedCityMap({ deferGlbLoads: true });
    sharedCityMap = ctx.cityMap;
  }, 45_000);

  afterEach(() => {
    sharedCityMap.setNightMode(false);
    sharedCityMap.setGraphicsQuality("high");
  });

  it("窓グリッドに建物単位・フロア単位のシード付きバリエーション（階高・窓間隔・窓サイズ比・ガラス色味）が付与され、再現性と個体差を両立することを保証する", () => {
    const profileA1 = resolveBuildingFacadeProfile({
      buildingKey: "13101-bldg-maru-a",
      x: 110,
      z: 90,
      heightM: 120,
      usage: "業務施設",
    });
    const profileA2 = resolveBuildingFacadeProfile({
      buildingKey: "13101-bldg-maru-a",
      x: 110,
      z: 90,
      heightM: 120,
      usage: "業務施設",
    });
    // 同一入力なら完全決定論で一致すること
    expect(profileA1).toEqual(profileA2);

    // 複数棟を比較し、階高・窓間隔・窓サイズ比・ガラス色味・基調色差が均一な繰り返しにならないこと
    const samples = Array.from({ length: 16 }, (_, idx) =>
      resolveBuildingFacadeProfile({
        buildingKey: `sample-bldg-${idx}`,
        x: idx < 8 ? -950 + idx * 24 : 80 + (idx - 8) * 28,
        z: idx < 8 ? 220 + idx * 18 : 60 + (idx - 8) * 22,
        heightM: 28 + idx * 9,
        usage: idx < 8 ? "商業施設" : "業務施設",
      }),
    );

    const uniqueFloorH = new Set(samples.map((p) => p.floorHeightM));
    const uniqueBayW = new Set(samples.map((p) => p.bayWidthM));
    const uniqueWinW = new Set(samples.map((p) => p.windowWidthRatio));
    const uniqueGlass = new Set(samples.map((p) => p.glassTintRgb.join(",")));
    const uniqueTint = new Set(samples.map((p) => p.facadeTintMultiplier.join(",")));

    expect(uniqueFloorH.size).toBeGreaterThanOrEqual(8);
    expect(uniqueBayW.size).toBeGreaterThanOrEqual(8);
    expect(uniqueWinW.size).toBeGreaterThanOrEqual(8);
    expect(uniqueGlass.size).toBeGreaterThanOrEqual(8);
    expect(uniqueTint.size).toBeGreaterThanOrEqual(10);

    // GLSL ヘルパーに建物単位グリッド・フロア単位シード・ガラス色味関数が含まれること
    expect(JAPANESE_FACADE_GLSL_HELPERS).toContain("j3ComputeBuildingWindowGrid");
    expect(JAPANESE_FACADE_GLSL_HELPERS).toContain("j3ComputeBuildingGlassTint");
  });

  it("夜間・夕景の窓明かりが時間帯連動（日中は非点灯・夕景から点灯率上昇・夜間本格点灯）かつ電球色〜昼白色でランダム点灯することを保証する", () => {
    // 1. 時間帯別の窓明かり係数と段階曲線
    expect(getWindowLightFactorForTimeOfDay("morning")).toBe(0.0);
    expect(getWindowLightFactorForTimeOfDay("day")).toBe(0.0);
    expect(getWindowLightFactorForTimeOfDay("sunset")).toBeCloseTo(0.35, 3);
    expect(getWindowLightFactorForTimeOfDay("night")).toBe(1.0);

    const dayState = computeWindowLightingFromFactor(0.0);
    const sunsetState = computeWindowLightingFromFactor(0.35);
    const nightState = computeWindowLightingFromFactor(1.0);

    expect(dayState.isLit).toBe(false);
    expect(dayState.litRatioScale).toBe(0);
    expect(dayState.emissiveIntensityScale).toBe(0);

    expect(sunsetState.isLit).toBe(true);
    expect(sunsetState.litRatioScale).toBeGreaterThan(0.35);
    expect(sunsetState.litRatioScale).toBeLessThan(nightState.litRatioScale);
    expect(sunsetState.emissiveIntensityScale).toBeGreaterThan(0.3);
    expect(sunsetState.emissiveIntensityScale).toBeLessThan(nightState.emissiveIntensityScale);
    expect(sunsetState.sunsetWarmShift).toBeGreaterThan(nightState.sunsetWarmShift);

    expect(nightState.isLit).toBe(true);
    expect(nightState.litRatioScale).toBeCloseTo(1.0, 3);
    expect(nightState.emissiveIntensityScale).toBeCloseTo(1.0, 3);

    // 2. 電球色（赤強め・青控えめ）と昼白色（青白め）の色温度差
    const bulbWarm = evaluateWindowLightColorRgb(0.0, 0.0);
    const daylightCool = evaluateWindowLightColorRgb(1.0, 0.0);
    expect(bulbWarm[0]).toBeGreaterThan(bulbWarm[2] * 2.0);
    expect(daylightCool[2]).toBeGreaterThan(bulbWarm[2] * 2.0);

    // 3. WeatherSystem の全時間帯×天候（特に「昼×雨天」）と TokyoStationMap の連動検証
    const scene = new THREE.Scene();
    const weather = new WeatherSystem(scene);
    const internal = sharedCityMap as unknown as {
      sharedArchUniforms: {
        uNightModeFactor: { value: number };
        uWindowLightFactor: { value: number };
        uFacadeDetailQuality: { value: number };
      };
    };

    // 昼 × 雨天: ヘッドライトは ON でも、建築窓は時間帯基準で点灯しないこと (uWindowLightFactor === 0)
    weather.setEnvironment("day", "rain");
    sharedCityMap.setNightMode(weather.shouldEnableHeadlights());
    sharedCityMap.updateRainWetness(weather.wetness, 1.0, weather.getPuddleEnvironmentParams());
    expect(internal.sharedArchUniforms.uWindowLightFactor.value).toBe(0.0);
    expect(sharedCityMap.groundFloorSystem.getWindowLightFactor()).toBe(0.0);

    // 夕景 × 晴天: 夕景から段階的に点灯率が立ち上がること (uWindowLightFactor === 0.35)
    weather.setEnvironment("sunset", "clear");
    sharedCityMap.setNightMode(weather.shouldEnableHeadlights());
    sharedCityMap.updateRainWetness(weather.wetness, 2.0, weather.getPuddleEnvironmentParams());
    expect(internal.sharedArchUniforms.uWindowLightFactor.value).toBeCloseTo(0.35, 3);
    expect(sharedCityMap.groundFloorSystem.getWindowLightFactor()).toBeCloseTo(0.35, 3);

    // 夜間 × 雨天: 夜間フル点灯へ上昇すること (uWindowLightFactor === 1.0)
    weather.setEnvironment("night", "rain");
    sharedCityMap.setNightMode(weather.shouldEnableHeadlights());
    sharedCityMap.updateRainWetness(weather.wetness, 3.0, weather.getPuddleEnvironmentParams());
    expect(internal.sharedArchUniforms.uWindowLightFactor.value).toBe(1.0);
    expect(sharedCityMap.groundFloorSystem.getWindowLightFactor()).toBe(1.0);

    weather.dispose();
  });

  it("ファサードの汚れグラデーション（下層ほど暗く、上部は退色）が高さに対して単調かつ適切な範囲で機能することを保証する", () => {
    const low = evaluateFacadeWeatheringFactor(0.5, 0.24, 0.14);
    const mid = evaluateFacadeWeatheringFactor(12.0, 0.24, 0.14);
    const high = evaluateFacadeWeatheringFactor(55.0, 0.24, 0.14);

    // 下層は中層より明確に暗い（接地・跳ね水・排気汚れ）
    expect(low.darkeningFactor).toBeLessThan(mid.darkeningFactor);
    expect(low.darkeningFactor).toBeGreaterThanOrEqual(0.74);
    expect(mid.darkeningFactor).toBeCloseTo(1.0, 2);

    // 上層は脱彩（退色）とわずかな明度上昇が進む
    expect(high.fadeDesaturation).toBeGreaterThan(mid.fadeDesaturation);
    expect(high.brightnessBoost).toBeGreaterThan(mid.brightnessBoost);
  });

  it("既存エリア判定（detectDriveArea / resolveChunkIdAtPosition）に乗せて渋谷＝看板高密度・丸の内＝石調格式寄りのエリア差が付くことを保証する", () => {
    // 丸の内コア（行幸通り・丸ビル周辺）
    const marunouchi = resolveFacadeDistrictStyle(90, 80, { buildingId: "13101-bldg-604" });
    expect(marunouchi.style).toBe("marunouchi_prestige");
    expect(marunouchi.policy.stonePrestigeWeight).toBeGreaterThan(0.85);
    expect(marunouchi.policy.signageDensity).toBeLessThan(0.25);
    expect(marunouchi.policy.shutterRatio).toBeLessThan(0.1);

    // 渋谷コア（道玄坂・センター街・スクランブル周辺）
    const shibuya = resolveFacadeDistrictStyle(-1040, 220, {
      buildingId: "CenterGaiCommercialBuilding_North_1",
    });
    expect(shibuya.style).toBe("shibuya_commercial");
    expect(shibuya.policy.signageDensity).toBeGreaterThan(0.8);
    expect(shibuya.policy.shutterRatio).toBeGreaterThan(0.18);
    expect(shibuya.policy.stonePrestigeWeight).toBeLessThan(0.25);

    // 渋谷は丸の内より明確に看板密度・シャッター比率が高く、丸の内は石調格式重みが圧倒的に高いこと
    expect(FACADE_DISTRICT_POLICIES.shibuya_commercial.signageDensity).toBeGreaterThan(
      FACADE_DISTRICT_POLICIES.marunouchi_prestige.signageDensity * 4,
    );
    expect(FACADE_DISTRICT_POLICIES.marunouchi_prestige.stonePrestigeWeight).toBeGreaterThan(
      FACADE_DISTRICT_POLICIES.shibuya_commercial.stonePrestigeWeight * 4,
    );
  });

  it("JapaneseGroundFloorSystem が庇・シャッター・ガラス面・看板スペース・丸の内石調ピラスターを最大6ドローコールの InstancedMesh で構築し、エリア差と品質プリセット・GLB抑止が正しく連動することを保証する", () => {
    const summary = sharedCityMap.getGroundFloorSummary();

    expect(summary.seed).toBe(DEFAULT_JAPANESE_FACADE_SEED);
    expect(summary.buildingCount).toBeGreaterThanOrEqual(20);
    expect(summary.awningCount).toBeGreaterThan(0);
    expect(summary.shutterCount).toBeGreaterThan(0);
    expect(summary.glassFrontCount).toBeGreaterThan(0);
    expect(summary.shibuyaSignCount).toBeGreaterThan(0);
    expect(summary.marunouchiPlaqueCount).toBeGreaterThan(0);
    expect(summary.stonePilasterCount).toBeGreaterThan(0);

    // ドローコール予算: 全都市合計 最大 6 ドローコール
    expect(summary.totalDrawCalls).toBeLessThanOrEqual(6);
    expect(summary.visibleDrawCalls).toBe(summary.totalDrawCalls);

    // 品質プリセット連動（High -> Medium -> Low -> High）
    sharedCityMap.setGraphicsQuality("medium");
    const medSummary = sharedCityMap.getGroundFloorSummary();
    expect(medSummary.quality).toBe("medium");
    expect(medSummary.visibleDrawCalls).toBeLessThanOrEqual(4);
    expect(medSummary.visibleDrawCalls).toBeGreaterThan(0);

    sharedCityMap.setGraphicsQuality("low");
    const lowSummary = sharedCityMap.getGroundFloorSummary();
    expect(lowSummary.quality).toBe("low");
    expect(lowSummary.visibleDrawCalls).toBe(0);
    expect(sharedCityMap.groundFloorSystem.group.visible).toBe(false);
    expect(sharedCityMap.groundFloorSystem.group.userData.hiddenByGraphicsQuality).toBe(true);

    const internal = sharedCityMap as unknown as {
      sharedArchUniforms: { uFacadeDetailQuality: { value: number } };
    };
    expect(internal.sharedArchUniforms.uFacadeDetailQuality.value).toBe(
      resolveFacadeDetailQualityLevel("low"),
    );

    sharedCityMap.setGraphicsQuality("high");
    expect(sharedCityMap.getGroundFloorSummary().visibleDrawCalls).toBe(summary.totalDrawCalls);
    expect(internal.sharedArchUniforms.uFacadeDetailQuality.value).toBe(
      resolveFacadeDetailQualityLevel("high"),
    );

    // 単独インスタンスでのエリア差対比検証（同規模ビル 1 棟ずつ渋谷 vs 丸の内）
    const isolated = new JapaneseGroundFloorSystem();
    const shibuyaOnly = isolated.build({
      buildings: [
        {
          buildingId: "test-shibuya-1",
          x: -980,
          z: 210,
          groundY: 0,
          w: 24,
          d: 20,
          h: 36,
          usage: "商業施設",
        },
      ],
    });
    const marunouchiOnly = isolated.build({
      buildings: [
        {
          buildingId: "13101-test-maru-1",
          x: 90,
          z: 90,
          groundY: 0,
          w: 24,
          d: 20,
          h: 36,
          usage: "業務施設",
        },
      ],
    });

    expect(shibuyaOnly.shibuyaSignCount).toBeGreaterThan(0);
    expect(shibuyaOnly.stonePilasterCount).toBe(0);
    expect(marunouchiOnly.shibuyaSignCount).toBe(0);
    expect(marunouchiOnly.stonePilasterCount).toBeGreaterThan(0);
    expect(marunouchiOnly.marunouchiPlaqueCount).toBeGreaterThanOrEqual(0);
    expect(shibuyaOnly.shibuyaSignCount).toBeGreaterThan(marunouchiOnly.marunouchiPlaqueCount);

    // GLB 抑止（setDistrictSuppression）で丸の内範囲内インスタンスが zero-scale へ抑止・解除できること
    isolated.setDistrictSuppression("tokyo", { minX: -100, maxX: 300, minZ: -100, maxZ: 300 });
    const mat4 = new THREE.Matrix4();
    const pilasterMesh = isolated.group.getObjectByName(
      "GroundFloorStonePilasters",
    ) as THREE.InstancedMesh;
    expect(pilasterMesh).toBeDefined();
    pilasterMesh.getMatrixAt(0, mat4);
    const suppressedColNorm =
      Math.hypot(mat4.elements[0], mat4.elements[1], mat4.elements[2]) +
      Math.hypot(mat4.elements[4], mat4.elements[5], mat4.elements[6]) +
      Math.hypot(mat4.elements[8], mat4.elements[9], mat4.elements[10]);
    expect(suppressedColNorm).toBeCloseTo(0, 5);

    isolated.setDistrictSuppression("tokyo", null);
    pilasterMesh.getMatrixAt(0, mat4);
    const restoredColNorm =
      Math.hypot(mat4.elements[0], mat4.elements[1], mat4.elements[2]) +
      Math.hypot(mat4.elements[4], mat4.elements[5], mat4.elements[6]) +
      Math.hypot(mat4.elements[8], mat4.elements[9], mat4.elements[10]);
    expect(restoredColNorm).toBeGreaterThan(1.0);

    isolated.dispose();
  });

  it("プロシージャル 1F テクスチャ群および既存建築シェーダー（arch_3d_tex_unified_v4 / plateau-bldg-lod2-facade-v1）が PR2 IBL 土台を保ったまま J3 拡張を注入していることを保証する", () => {
    const texBundle = getSharedJapaneseFacadeTextures();
    expect(texBundle.shibuyaSignAtlas.colorSpace).toBe(THREE.SRGBColorSpace);
    expect(texBundle.marunouchiPlaqueAtlas.colorSpace).toBe(THREE.SRGBColorSpace);
    expect(texBundle.shutterAlbedo.colorSpace).toBe(THREE.SRGBColorSpace);
    expect(texBundle.shutterBump.colorSpace).toBe(THREE.NoColorSpace);
    expect(texBundle.stonePilasterAlbedo.colorSpace).toBe(THREE.SRGBColorSpace);
    expect(texBundle.awningFabricAlbedo.colorSpace).toBe(THREE.SRGBColorSpace);

    // 1. arch_3d_tex_unified_v4 に J3 ユニフォーム・汚れ・窓バリエーション・1F作り分け・PR2 envMapIntensity が共存すること
    const cityInternal = sharedCityMap as unknown as {
      attachArchitecture3DVolumeShader: (mat: THREE.MeshStandardMaterial, mode: string) => void;
    };
    const glassMat = new THREE.MeshStandardMaterial({ color: 0x3b4d63 });
    cityInternal.attachArchitecture3DVolumeShader(glassMat, "curtain_glass");
    expect(glassMat.envMapIntensity).toBeCloseTo(1.55, 2);
    expect(glassMat.customProgramCacheKey()).toBe("arch_3d_tex_unified_v4");

    const mockArchShader = {
      uniforms: {} as Record<string, { value: unknown }>,
      vertexShader: "#include <common>\nvoid main() {\n#include <worldpos_vertex>\n}",
      fragmentShader:
        "#include <common>\nvoid main() {\n#include <color_fragment>\n#include <emissivemap_fragment>\n#include <roughnessmap_fragment>\n#include <metalnessmap_fragment>\n}",
    };
    glassMat.onBeforeCompile(
      mockArchShader as unknown as THREE.WebGLProgramParametersWithUniforms,
      {} as THREE.WebGLRenderer,
    );
    expect(mockArchShader.uniforms.uWindowLightFactor).toBeDefined();
    expect(mockArchShader.uniforms.uFacadeDetailQuality).toBeDefined();
    expect(mockArchShader.uniforms.uArchPreservePureMap.value).toBe(0.0);
    expect(mockArchShader.fragmentShader).toContain("j3ComputeBuildingWindowGrid");
    expect(mockArchShader.fragmentShader).toContain("j3ApplyFacadeWeatheringGradient");
    expect(mockArchShader.fragmentShader).toContain("j3ComputeWindowLightEmissive");
    expect(mockArchShader.fragmentShader).toContain("j3EvaluateGroundFloorFacade");
    glassMat.dispose();

    // 純粋看板マテリアルは uArchPreservePureMap = 1.0 で保護されること
    const signMat = new THREE.MeshStandardMaterial({ name: "ShibuyaQfrontMedia" });
    cityInternal.attachArchitecture3DVolumeShader(signMat, "curtain_glass");
    const mockSignShader = {
      uniforms: {} as Record<string, { value: unknown }>,
      vertexShader: "#include <common>\nvoid main() {\n#include <worldpos_vertex>\n}",
      fragmentShader:
        "#include <common>\nvoid main() {\n#include <color_fragment>\n#include <emissivemap_fragment>\n}",
    };
    signMat.onBeforeCompile(
      mockSignShader as unknown as THREE.WebGLProgramParametersWithUniforms,
      {} as THREE.WebGLRenderer,
    );
    expect(mockSignShader.uniforms.uArchPreservePureMap.value).toBe(1.0);
    signMat.dispose();

    // 2. applyUntexturedFacadeShader (PLATEAU 3D Tiles 無テクスチャ建物) にも J3 が統合され、PR2 envMapIntensity=1.35 とキャッシュキーが維持されること
    const untexturedMat = new THREE.MeshStandardMaterial({ color: 0xcbd5e1 });
    const nightU = { value: 0.35 };
    applyUntexturedFacadeShader(untexturedMat, nightU);
    expect(untexturedMat.customProgramCacheKey()).toBe(FACADE_PROGRAM_CACHE_ID);
    expect(untexturedMat.envMapIntensity).toBeCloseTo(1.35, 2);

    const mockUntexShader = {
      uniforms: {} as Record<string, { value: unknown }>,
      vertexShader:
        "#include <common>\nvoid main() {\n#include <beginnormal_vertex>\n#include <project_vertex>\n}",
      fragmentShader:
        "#include <common>\nvoid main() {\n#include <color_fragment>\n#include <roughnessmap_fragment>\n#include <emissivemap_fragment>\n}",
    };
    untexturedMat.onBeforeCompile(
      mockUntexShader as unknown as THREE.WebGLProgramParametersWithUniforms,
      {} as THREE.WebGLRenderer,
    );
    expect(mockUntexShader.fragmentShader).toContain("j3ComputeBuildingWindowGrid");
    expect(mockUntexShader.fragmentShader).toContain("j3ApplyFacadeWeatheringGradient");
    expect(mockUntexShader.fragmentShader).toContain("j3ComputeWindowLightEmissive");
    expect(mockUntexShader.fragmentShader).toContain("j3EvaluateGroundFloorFacade");
    untexturedMat.dispose();

    // 3. GreaterTokyo 外周 InstancedMesh 共有マテリアルにも J3 シェーダーフックが 0 ドローコール増で注入されていること
    let checkedGreaterTokyoFacadeMat = 0;
    sharedCityMap.group.traverse((obj) => {
      const mesh = obj as THREE.InstancedMesh;
      if (!mesh.isInstancedMesh) {
        return;
      }
      const mat = mesh.material as THREE.MeshStandardMaterial;
      if (mat?.userData?.hasGreaterTokyoFacadeVariation === true) {
        expect(mat.customProgramCacheKey()).toBe("greater-tokyo-facade-j3-v1");
        checkedGreaterTokyoFacadeMat += 1;
      }
    });
    expect(checkedGreaterTokyoFacadeMat).toBeGreaterThan(0);
  });

  it("PLATEAU LOD1/LOD2 マテリアルへ 3D ボリューム無しの軽量窓 emissive 色温度ばらつきフックが適用され、丸の内・渋谷の地区別点灯傾向が維持されることを保証する", () => {
    const midMat = new THREE.MeshStandardMaterial({ name: "PlateauMidGlass" });
    sharedCityMap.applyShibuyaPlateauGlbMaterial3DTexture(midMat);

    // LOD1/LOD2 は 3D ボリュームノイズを付けず、軽量窓 emissive 変調だけが付与されること
    expect(midMat.userData.arch3DVolumeChannel).toBeUndefined();
    expect(midMat.userData.hasLodWindowEmissiveVariation).toBe(true);
    expect(midMat.customProgramCacheKey()).toContain(LOD_WINDOW_EMISSIVE_PROGRAM_CACHE_KEY);

    const mockLodShader = {
      uniforms: {} as Record<string, { value: unknown }>,
      vertexShader:
        "#include <common>\nvoid main() {\n#include <beginnormal_vertex>\n#include <worldpos_vertex>\n}",
      fragmentShader: "#include <common>\nvoid main() {\n#include <emissivemap_fragment>\n}",
    };
    midMat.onBeforeCompile(
      mockLodShader as unknown as THREE.WebGLProgramParametersWithUniforms,
      {} as THREE.WebGLRenderer,
    );
    expect(mockLodShader.uniforms.uLodWindowLightFactor).toBeDefined();
    expect(mockLodShader.fragmentShader).toContain("uLodWindowLightFactor <= 0.02");
    expect(mockLodShader.fragmentShader).toContain("j3ComputeWindowLightEmissive");
    expect(mockLodShader.fragmentShader).toContain("j3ResolveDistrictWeights");

    // 冪等性: 二重呼び出しでフックが重複しないこと
    const singleKey = midMat.customProgramCacheKey();
    attachLodWindowEmissiveVariation(midMat, { value: 1.0 }, 4);
    expect(midMat.customProgramCacheKey()).toBe(singleKey);

    // 地区別の夜間点灯傾向（渋谷商業のサンプル群は丸の内オフィスより平均的に暖色寄り・点灯率高め）
    const shibuyaProfiles = Array.from({ length: 24 }, (_, i) =>
      resolveBuildingFacadeProfile({
        buildingKey: `13113-shib-${i}`,
        x: -1020 + i * 12,
        z: 210 + (i % 5) * 18,
        heightM: 42 + i * 2,
        usage: "商業施設",
      }),
    );
    const marunouchiProfiles = Array.from({ length: 24 }, (_, i) =>
      resolveBuildingFacadeProfile({
        buildingKey: `13101-maru-${i}`,
        x: 60 + i * 14,
        z: 40 + (i % 5) * 20,
        heightM: 42 + i * 2,
        usage: "業務施設",
      }),
    );
    const avgShibuyaWarm =
      shibuyaProfiles.reduce((sum, p) => sum + p.warmColorRatio, 0) / shibuyaProfiles.length;
    const avgMarunouchiWarm =
      marunouchiProfiles.reduce((sum, p) => sum + p.warmColorRatio, 0) / marunouchiProfiles.length;
    const avgShibuyaLit =
      shibuyaProfiles.reduce((sum, p) => sum + p.nightLitRatio, 0) / shibuyaProfiles.length;
    const avgMarunouchiLit =
      marunouchiProfiles.reduce((sum, p) => sum + p.nightLitRatio, 0) / marunouchiProfiles.length;

    expect(avgShibuyaWarm).toBeGreaterThan(avgMarunouchiWarm + 0.15);
    expect(avgShibuyaLit).toBeGreaterThan(avgMarunouchiLit + 0.05);

    midMat.dispose();
  });
});
