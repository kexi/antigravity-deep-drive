import { describe, expect, it, vi } from "vitest";
import * as THREE from "three";
import {
  computeCsmLightDirectionFromSunDirection,
  CSM_COASTAL_BIAS_SCALE,
  CSM_COASTAL_RADIUS_SCALE,
  CsmSunController,
  isCsmEligibleMaterial,
  resolveCsmQualityConfig,
  resolveCsmSafeShadowMapType,
  resolveEffectiveCascadeBiases,
} from "../shaders/csmSun";
import { RenderPipeline } from "../shaders/renderPipeline";
import { WeatherSystem } from "../weather/weatherSystem";
import { JapaneseRoadMaterial } from "../roads/japaneseRoadMaterial";
import { PuddleMaterial } from "../shaders/puddleShader";
import { WaterSurfaceMaterial } from "../shaders/waterShader";
import { GinkgoFoliageMaterial } from "../shaders/treeShader";
import { EnoshimaOceanMaterial } from "../shaders/enoshimaOceanShader";
import { createWindshieldMaterial } from "../shaders/windshield";
import { MirrorRenderer } from "../vehicle/mirrorRenderer";
import { prebuildSceneShaders, type ShaderCompileRenderer } from "../core/shaderPrebuilder";
import { useSilentTestLogger } from "./testHelpers";

function createMockWebGlRendererForCsm(
  initialShadowMapType: THREE.ShadowMapType = THREE.PCFShadowMap,
) {
  let currentTarget: THREE.WebGLRenderTarget | null = null;
  const renderer = {
    toneMapping: THREE.ACESFilmicToneMapping,
    toneMappingExposure: 1.0,
    outputColorSpace: THREE.SRGBColorSpace,
    autoClear: true,
    autoClearColor: true,
    autoClearDepth: true,
    autoClearStencil: true,
    shadowMap: {
      enabled: true,
      type: initialShadowMapType,
      autoUpdate: false,
      needsUpdate: false,
    },
    capabilities: {
      isWebGL2: true,
      maxSamples: 4,
    },
    extensions: {
      has: (name: string) =>
        name === "EXT_color_buffer_float" || name === "EXT_color_buffer_half_float",
    },
    getPixelRatio: vi.fn(() => 1),
    getRenderTarget: vi.fn(() => currentTarget),
    setRenderTarget: vi.fn((target: THREE.WebGLRenderTarget | null) => {
      currentTarget = target;
    }),
    render: vi.fn(),
    clear: vi.fn(),
  } as unknown as THREE.WebGLRenderer;

  return renderer;
}

describe("CsmSunController - Cascaded Shadow Maps 導入・カスケード別バイアス・マテリアル分離検証", () => {
  useSilentTestLogger();

  it("品質プリセット別の CSM 構成と PCFSoftShadowMap 誤併用ガードが正しく機能することを保証する", () => {
    const highCfg = resolveCsmQualityConfig("high");
    const mediumCfg = resolveCsmQualityConfig("medium");
    const lowCfg = resolveCsmQualityConfig("low");

    expect(highCfg.enabled).toBe(true);
    expect(highCfg.cascades).toBe(4);
    expect(highCfg.mode).toBe("practical");
    expect(highCfg.maxFar).toBe(480);
    expect(highCfg.shadowMapSize).toBe(2048);
    expect(highCfg.fade).toBe(false);
    expect(highCfg.cascadeBiases).toHaveLength(4);

    expect(mediumCfg.enabled).toBe(true);
    expect(mediumCfg.cascades).toBe(3);
    expect(mediumCfg.mode).toBe("practical");
    expect(mediumCfg.maxFar).toBe(400);
    expect(mediumCfg.shadowMapSize).toBe(1024);
    expect(mediumCfg.cascadeBiases).toHaveLength(3);

    expect(lowCfg.enabled).toBe(false);
    expect(lowCfg.cascades).toBe(0);
    expect(lowCfg.cascadeBiases).toHaveLength(0);

    // カスケードごとの |bias| / normalBias / radius が単調増加していること
    for (const cfg of [highCfg, mediumCfg]) {
      for (let i = 1; i < cfg.cascadeBiases.length; i += 1) {
        const prev = cfg.cascadeBiases[i - 1]!;
        const curr = cfg.cascadeBiases[i]!;
        expect(curr.bias).toBeLessThan(0);
        expect(Math.abs(curr.bias)).toBeGreaterThan(Math.abs(prev.bias));
        expect(curr.normalBias).toBeGreaterThan(prev.normalBias);
        expect(curr.radius).toBeGreaterThan(prev.radius);
      }
    }

    // 沿岸スケーリング係数の適用
    const coastalBiases = resolveEffectiveCascadeBiases(highCfg.cascadeBiases, true);
    expect(coastalBiases[0]!.bias).toBeCloseTo(
      highCfg.cascadeBiases[0]!.bias * CSM_COASTAL_BIAS_SCALE,
      6,
    );
    expect(coastalBiases[0]!.normalBias).toBeCloseTo(
      highCfg.cascadeBiases[0]!.normalBias * CSM_COASTAL_BIAS_SCALE,
      4,
    );
    expect(coastalBiases[0]!.radius).toBeCloseTo(
      highCfg.cascadeBiases[0]!.radius * CSM_COASTAL_RADIUS_SCALE,
      2,
    );

    // PCFSoftShadowMap / VSMShadowMap と CSM の誤併用が PCFShadowMap へ正規化されること
    expect(resolveCsmSafeShadowMapType(THREE.PCFSoftShadowMap, true)).toBe(THREE.PCFShadowMap);
    expect(resolveCsmSafeShadowMapType(THREE.VSMShadowMap, true)).toBe(THREE.PCFShadowMap);
    expect(resolveCsmSafeShadowMapType(THREE.PCFShadowMap, true)).toBe(THREE.PCFShadowMap);
    expect(resolveCsmSafeShadowMapType(THREE.BasicShadowMap, true)).toBe(THREE.BasicShadowMap);
    // CSM 無効時は元の種別を維持すること
    expect(resolveCsmSafeShadowMapType(THREE.BasicShadowMap, false)).toBe(THREE.BasicShadowMap);
    expect(resolveCsmSafeShadowMapType(THREE.PCFSoftShadowMap, false)).toBe(THREE.PCFSoftShadowMap);
  });

  it("CSM 対象（組み込み PBR・道路・水たまり・お堀水面・植生）と対象外（カスタム ShaderMaterial・非ライティング）を正確に分離することを保証する", () => {
    const scene = new THREE.Scene();
    const weather = new WeatherSystem(scene);
    const mirrorRenderer = new MirrorRenderer();

    // 対象マテリアル群
    const eligibleMaterials: THREE.Material[] = [
      new THREE.MeshStandardMaterial(),
      new THREE.MeshPhysicalMaterial(),
      new THREE.MeshLambertMaterial(),
      new THREE.MeshPhongMaterial(),
      new THREE.MeshToonMaterial(),
      new JapaneseRoadMaterial(),
      new PuddleMaterial(),
      new WaterSurfaceMaterial(),
      new GinkgoFoliageMaterial(),
    ];

    for (const mat of eligibleMaterials) {
      expect(isCsmEligibleMaterial(mat)).toBe(true);
    }

    // 対象外マテリアル群（カスタム ShaderMaterial ＆ 非ライティング ＆ 明示除外）
    const explicitExcludedStd = new THREE.MeshStandardMaterial();
    explicitExcludedStd.userData.excludeFromCsm = true;

    const ineligibleMaterials: THREE.Material[] = [
      weather.sky.material,
      weather.rainMaterial,
      weather.rainSplashMaterial,
      new EnoshimaOceanMaterial(),
      createWindshieldMaterial(),
      mirrorRenderer.rearviewMirrorMaterial,
      new THREE.ShaderMaterial(),
      new THREE.RawShaderMaterial(),
      new THREE.MeshBasicMaterial(),
      new THREE.LineBasicMaterial(),
      new THREE.PointsMaterial(),
      new THREE.SpriteMaterial(),
      new THREE.ShadowMaterial(),
      explicitExcludedStd,
    ];

    for (const mat of ineligibleMaterials) {
      expect(isCsmEligibleMaterial(mat)).toBe(false);
    }

    for (const mat of [...eligibleMaterials, ...ineligibleMaterials]) {
      mat.dispose();
    }
    mirrorRenderer.dispose();
    weather.dispose();
  });

  it("High(4) → Medium(3) → Low(無効) → High(4) 切替時に既存 onBeforeCompile / customProgramCacheKey を破壊せずチェイン・完全復元し、単一 dirLight と排他制御することを保証する", () => {
    const scene = new THREE.Scene();
    const camera = new THREE.PerspectiveCamera(60, 16 / 9, 0.1, 12000);
    camera.position.set(0, 1.5, 10);
    camera.lookAt(0, 1.2, 0);
    camera.updateMatrixWorld(true);

    const weather = new WeatherSystem(scene);
    const csmSun = new CsmSunController();

    // 1. 既存 onBeforeCompile を持つ路面・カスタム PBR・標準 PBR・対象外 ShaderMaterial をシーンへ配置
    const roadMat = new JapaneseRoadMaterial();
    const originalRoadOnBeforeCompile = roadMat.onBeforeCompile;
    const originalRoadCacheKey = roadMat.customProgramCacheKey;

    let customCompileCalls = 0;
    const customPbrMat = new THREE.MeshStandardMaterial({ color: 0xcccccc });
    customPbrMat.customProgramCacheKey = () => "custom-building-v1";
    const originalCustomOnBeforeCompile: THREE.Material["onBeforeCompile"] = (shader) => {
      customCompileCalls += 1;
      shader.uniforms.uCustomBuildingFlag = { value: 1.0 };
    };
    customPbrMat.onBeforeCompile = originalCustomOnBeforeCompile;

    const plainStdMat = new THREE.MeshStandardMaterial({ color: 0x888888 });
    const oceanMat = new EnoshimaOceanMaterial();
    const basicMat = new THREE.MeshBasicMaterial({ color: 0xffffff });

    const roadMesh = new THREE.Mesh(new THREE.PlaneGeometry(10, 10), roadMat);
    roadMesh.receiveShadow = true;
    const bldgMesh = new THREE.Mesh(new THREE.BoxGeometry(4, 10, 4), customPbrMat);
    bldgMesh.castShadow = true;
    bldgMesh.receiveShadow = true;
    // receiveShadow = false の PBR マテリアルも 4 倍白飛び防止のため USE_CSM 対象になること
    const unshadowedStdMesh = new THREE.Mesh(new THREE.BoxGeometry(2, 2, 2), plainStdMat);
    unshadowedStdMesh.receiveShadow = false;
    const oceanMesh = new THREE.Mesh(new THREE.PlaneGeometry(10, 10), oceanMat);
    const basicMesh = new THREE.Mesh(new THREE.BoxGeometry(1, 1, 1), basicMat);

    scene.add(roadMesh, bldgMesh, unshadowedStdMesh, oceanMesh, basicMesh);

    // 2. High プリセット適用（4 cascades × 2048px, maxFar 480m）
    csmSun.configure(scene, camera, weather, "high");
    expect(csmSun.isEnabled()).toBe(true);
    expect(weather.isExternalSunShadowActive()).toBe(true);
    expect(weather.dirLight.parent).toBeNull();
    expect(weather.dirLight.castShadow).toBe(false);
    expect(weather.dirLight.visible).toBe(false);

    const csmHigh = csmSun.getCsmInstance()!;
    expect(csmHigh.lights).toHaveLength(4);
    expect(csmHigh.maxFar).toBe(480);
    expect(csmHigh.lights[0]!.shadow.mapSize.width).toBe(2048);
    expect(csmHigh.lights[0]!.shadow.bias).toBeCloseTo(-0.00004, 6);
    expect(csmHigh.lights[3]!.shadow.bias).toBeCloseTo(-0.00055, 6);
    expect(csmHigh.lights[0]!.shadow.normalBias).toBeCloseTo(0.024, 4);
    expect(csmHigh.lights[3]!.shadow.normalBias).toBeCloseTo(0.28, 4);

    // シーン内の影あり DirectionalLight は厳密に CSM の 4 本のみ
    const shadowDirLightsHigh = scene.children.filter(
      (obj): obj is THREE.DirectionalLight =>
        obj instanceof THREE.DirectionalLight && obj.castShadow,
    );
    expect(shadowDirLightsHigh).toHaveLength(4);

    // 対象マテリアルへ USE_CSM / CSM_CASCADES=4 が付き、対象外には一切付かないこと
    expect(roadMat.defines?.USE_CSM).toBe(1);
    expect(roadMat.defines?.CSM_CASCADES).toBe(4);
    expect(customPbrMat.defines?.USE_CSM).toBe(1);
    expect(customPbrMat.defines?.CSM_CASCADES).toBe(4);
    expect(plainStdMat.defines?.USE_CSM).toBe(1);
    expect(plainStdMat.defines?.CSM_CASCADES).toBe(4);
    expect(oceanMat.defines?.USE_CSM).toBeUndefined();
    expect(basicMat.defines?.USE_CSM).toBeUndefined();
    expect(weather.sky.material.defines?.USE_CSM).toBeUndefined();

    // 既存 onBeforeCompile と CSM uniform 注入が両方実行されること
    const mockShader = {
      uniforms: {} as Record<string, { value: unknown }>,
      vertexShader: "#include <common>\n#include <worldpos_vertex>",
      fragmentShader: "#include <common>",
    } as Parameters<THREE.Material["onBeforeCompile"]>[0];
    const mockRenderer = {} as THREE.WebGLRenderer;

    customPbrMat.onBeforeCompile(mockShader, mockRenderer);
    expect(customCompileCalls).toBe(1);
    expect(mockShader.uniforms.uCustomBuildingFlag?.value).toBe(1.0);
    expect(mockShader.uniforms.cameraNear?.value).toBeCloseTo(0.1, 5);
    expect(mockShader.uniforms.shadowFar?.value).toBeCloseTo(480, 5);
    const csmCascadesValue = mockShader.uniforms.CSM_cascades?.value;
    expect(Array.isArray(csmCascadesValue)).toBe(true);
    expect((csmCascadesValue as THREE.Vector2[]).length).toBe(4);
    const highKey = customPbrMat.customProgramCacheKey();
    expect(highKey).toMatch(/^custom-building-v1\|csm:4:e\d+$/);

    // 既存の複雑な onBeforeCompile を持つ JapaneseRoadMaterial でも路面 uniform と CSM uniform が共存し、
    // ShaderChunk.lights_fragment_begin / lights_pars_begin に CSM 定義が組み込まれていること
    const roadMockShader = {
      uniforms: {} as Record<string, { value: unknown }>,
      vertexShader: "#include <common>\n#include <worldpos_vertex>",
      fragmentShader:
        "#include <common>\n#include <map_fragment>\n#include <roughnessmap_fragment>",
    } as Parameters<THREE.Material["onBeforeCompile"]>[0];
    roadMat.onBeforeCompile(roadMockShader, mockRenderer);
    expect(roadMockShader.uniforms.uRainWetness).toBeDefined();
    expect(roadMockShader.uniforms.uRoadNoise3D).toBeDefined();
    const roadCascadesValue = roadMockShader.uniforms.CSM_cascades?.value;
    expect(roadCascadesValue).toBeInstanceOf(Array);
    expect((roadCascadesValue as THREE.Vector2[]).length).toBe(4);
    expect(THREE.ShaderChunk.lights_fragment_begin).toContain("USE_CSM");
    expect(THREE.ShaderChunk.lights_pars_begin).toContain("CSM_cascades");

    // 3. Medium プリセットへ切替（旧 4 本の shadow.map が dispose され、3 本 × 1024px へ再構築）
    let disposedShadowMaps = 0;
    for (const light of csmHigh.lights) {
      light.shadow.map = {
        dispose: () => {
          disposedShadowMaps += 1;
        },
      } as unknown as THREE.WebGLRenderTarget;
    }

    csmSun.configure(scene, camera, weather, "medium");
    expect(disposedShadowMaps).toBe(4);
    const csmMed = csmSun.getCsmInstance()!;
    expect(csmMed.lights).toHaveLength(3);
    expect(csmMed.maxFar).toBe(400);
    expect(csmMed.lights[0]!.shadow.mapSize.width).toBe(1024);
    expect(customPbrMat.defines?.CSM_CASCADES).toBe(3);
    expect(roadMat.defines?.CSM_CASCADES).toBe(3);
    const medKey = customPbrMat.customProgramCacheKey();
    expect(medKey).toMatch(/^custom-building-v1\|csm:3:e\d+$/);
    expect(medKey).not.toBe(highKey);

    // 4. Low プリセットへ切替（CSM 完全停止、単一 dirLight 復帰、元の onBeforeCompile / cacheKey 完全復元）
    csmSun.configure(scene, camera, weather, "low");
    expect(csmSun.isEnabled()).toBe(false);
    expect(csmSun.getCsmInstance()).toBeNull();
    expect(weather.isExternalSunShadowActive()).toBe(false);
    expect(weather.dirLight.parent).toBe(scene);
    expect(weather.dirLight.visible).toBe(true);
    expect(customPbrMat.defines?.USE_CSM).toBeUndefined();
    expect(customPbrMat.defines?.CSM_CASCADES).toBeUndefined();
    expect(customPbrMat.onBeforeCompile).toBe(originalCustomOnBeforeCompile);
    expect(customPbrMat.customProgramCacheKey()).toBe("custom-building-v1");
    expect(roadMat.onBeforeCompile).toBe(originalRoadOnBeforeCompile);
    expect(roadMat.customProgramCacheKey).toBe(originalRoadCacheKey);

    // 5. Low → High へ再切替: 新世代キーで再セットアップされ、Three.js キャッシュ不整合が起きないこと
    csmSun.configure(scene, camera, weather, "high");
    expect(csmSun.isEnabled()).toBe(true);
    expect(customPbrMat.defines?.USE_CSM).toBe(1);
    expect(customPbrMat.defines?.CSM_CASCADES).toBe(4);
    const reEnabledHighKey = customPbrMat.customProgramCacheKey();
    expect(reEnabledHighKey).toMatch(/^custom-building-v1\|csm:4:e\d+$/);
    expect(reEnabledHighKey).not.toBe(highKey);

    csmSun.dispose();
    weather.dispose();
    roadMesh.geometry.dispose();
    bldgMesh.geometry.dispose();
    unshadowedStdMesh.geometry.dispose();
    oceanMesh.geometry.dispose();
    basicMesh.geometry.dispose();
    roadMat.dispose();
    customPbrMat.dispose();
    plainStdMat.dispose();
    oceanMat.dispose();
    basicMat.dispose();
  });

  it("時間帯×天候・沿岸切替・カメラ移動/FOV変更に CSM 太陽方向とカスケードが毎フレーム連動することを保証する", () => {
    const scene = new THREE.Scene();
    const camera = new THREE.PerspectiveCamera(60, 16 / 9, 0.1, 12000);
    const weather = new WeatherSystem(scene);
    const csmSun = new CsmSunController();

    csmSun.configure(scene, camera, weather, "high");
    const csm = csmSun.getCsmInstance()!;

    // 太陽方向変換は常に下向き (y < 0) の単位ベクトルになること
    const expectedDayLightDir = computeCsmLightDirectionFromSunDirection(weather.getSunDirection());
    expect(expectedDayLightDir.y).toBeLessThan(0);
    expect(csm.lightDirection.distanceTo(expectedDayLightDir)).toBeLessThan(1e-5);

    // 夕暮れ × 雨天へ切替 → 光色・減光強度・低角太陽方向が全カスケードライトへ同期されること
    weather.setEnvironment("sunset", "rain");
    csmSun.update(camera, weather);
    const expectedSunsetDir = computeCsmLightDirectionFromSunDirection(weather.getSunDirection());
    expect(csm.lightDirection.distanceTo(expectedSunsetDir)).toBeLessThan(1e-5);
    for (const light of csm.lights) {
      expect(light.color.getHex()).toBe(weather.dirLight.color.getHex());
      expect(light.intensity).toBeCloseTo(weather.dirLight.intensity, 5);
    }

    // 沿岸プリセット有効化 → バイアスが自動引き締めされること
    const urbanBias0 = csm.lights[0]!.shadow.bias;
    weather.setCoastalPreset(true);
    csmSun.update(camera, weather);
    expect(Math.abs(csm.lights[0]!.shadow.bias)).toBeLessThan(Math.abs(urbanBias0));

    // カメラ位置移動と FOV 変更 (60° -> 74°) でライト位置とシャドウ境界幅が追従更新されること
    const prevPos = csm.lights[0]!.position.clone();
    const prevSpan = csm.lights[0]!.shadow.camera.right - csm.lights[0]!.shadow.camera.left;
    camera.position.set(120, 2.0, -240);
    camera.fov = 74;
    camera.updateProjectionMatrix();
    csmSun.update(camera, weather);

    expect(csm.lights[0]!.position.distanceTo(prevPos)).toBeGreaterThan(50);
    const nextSpan = csm.lights[0]!.shadow.camera.right - csm.lights[0]!.shadow.camera.left;
    expect(nextSpan).toBeGreaterThan(prevSpan);

    csmSun.dispose();
    weather.dispose();
  });

  it("RenderPipeline 統合: PCFSoft 指定時も PCFShadowMap へ正規化し、後から追加された非同期ロード相当メッシュも描画直前に CSM 対応化し、shaderPrebuilder と競合しないことを保証する", async () => {
    const renderer = createMockWebGlRendererForCsm(THREE.PCFSoftShadowMap);
    const camera = new THREE.PerspectiveCamera(60, 16 / 9, 0.1, 12000);
    const scene = new THREE.Scene();
    const weather = new WeatherSystem(scene);
    const pipeline = new RenderPipeline(renderer, camera, 1280, 720, "high");

    pipeline.syncEnvironment(scene, weather, "high");
    expect(pipeline.csmSun.isEnabled()).toBe(true);
    expect(renderer.shadowMap.type).toBe(THREE.PCFShadowMap);

    // 初期化後に非同期ロード / チャンクストリーミングされた PBR メッシュを追加
    const streamedMat = new THREE.MeshStandardMaterial({ color: 0x999999 });
    const streamedMesh = new THREE.Mesh(new THREE.BoxGeometry(5, 12, 5), streamedMat);
    streamedMesh.receiveShadow = true;
    streamedMesh.castShadow = true;
    scene.add(streamedMesh);

    expect(streamedMat.defines?.USE_CSM).toBeUndefined();

    // RenderPipeline.render() の冒頭で可視マテリアルが自動捕捉され CSM 対応化されること
    pipeline.render({
      scene,
      camera,
      quality: "high",
      isTitleScreenDismissed: true,
      motionBlurEnabled: false,
      speedKmh: 30,
      cameraMode: "cockpit",
    });
    expect(streamedMat.defines?.USE_CSM).toBe(1);
    expect(streamedMat.defines?.CSM_CASCADES).toBe(4);

    // prebuildSceneShaders を実行しても退避済み単一 dirLight がシーン内へ復活・混入しないこと
    let maxShadowDirLightsDuringPrebuild = 0;
    const prebuildRenderer: ShaderCompileRenderer = {
      compileAsync: async (targetScene: THREE.Object3D) => {
        let count = 0;
        targetScene.traverse((obj) => {
          if (obj instanceof THREE.DirectionalLight && obj.visible && obj.castShadow) {
            count += 1;
          }
        });
        maxShadowDirLightsDuringPrebuild = Math.max(maxShadowDirLightsDuringPrebuild, count);
      },
    };
    pipeline.syncAllCsmMaterials(scene);
    await prebuildSceneShaders({
      renderer: prebuildRenderer,
      scene,
      cameras: [camera],
      postProcessPasses: pipeline.getPostProcessCompileTargets(),
    });
    expect(maxShadowDirLightsDuringPrebuild).toBe(4);
    expect(weather.dirLight.parent).toBeNull();

    // dispose で CSM ライト除去・マテリアル復元・単一 dirLight 復帰が完了すること
    pipeline.dispose();
    expect(pipeline.csmSun.isEnabled()).toBe(false);
    expect(streamedMat.defines?.USE_CSM).toBeUndefined();
    expect(weather.dirLight.parent).toBe(scene);

    streamedMesh.geometry.dispose();
    streamedMat.dispose();
    weather.dispose();
  });
});
