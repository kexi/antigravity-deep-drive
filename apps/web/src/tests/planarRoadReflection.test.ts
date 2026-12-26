import { describe, expect, it, vi } from "vitest";
import * as THREE from "three";
import {
  PLANAR_REFLECTION_CLOUD_MAX_MARCH_STEPS,
  PLANAR_REFLECTION_LAYER,
  PLANAR_REFLECTION_WETNESS_THRESHOLD,
  PlanarRoadReflectionController,
  SHARED_PLANAR_REFLECTION_UNIFORMS,
  WET_ROAD_PBR_COEFFICIENTS,
  isPlanarReflectionEligibleObject,
} from "../shaders/planarRoadReflection";
import { WetRoadMaterial } from "../shaders/wetRoad";
import { JapaneseRoadMaterial } from "../roads/japaneseRoadMaterial";
import { PuddleMaterial } from "../shaders/puddleShader";
import { WaterSurfaceMaterial } from "../shaders/waterShader";
import { AtmosphericSky } from "../shaders/skyShader";
import { PlateauRoadNetworkStreamer } from "../openData/plateauRoadNetworkStreamer";

function createMockWebGLRenderer() {
  let currentTarget: THREE.WebGLRenderTarget | null = null;
  let depthMaskVal = true;
  const renderHistory: Array<{
    camera: THREE.Camera;
    target: THREE.WebGLRenderTarget | null;
    planarStrengthDuringPass: number;
    planarMapNameDuringPass: string;
    shadowAutoUpdateDuringPass: boolean;
  }> = [];

  const renderer = {
    autoClear: true,
    xr: { enabled: false },
    shadowMap: { enabled: true, autoUpdate: true },
    capabilities: { isWebGL2: true, maxSamples: 4 },
    extensions: {
      has: (ext: string) =>
        ext === "EXT_color_buffer_float" || ext === "EXT_color_buffer_half_float",
    },
    info: {
      render: { calls: 0, triangles: 0 },
    },
    state: {
      buffers: {
        depth: {
          setMask: vi.fn((mask: boolean) => {
            depthMaskVal = mask;
          }),
          getMask: () => depthMaskVal,
        },
      },
    },
    getRenderTarget: vi.fn(() => currentTarget),
    setRenderTarget: vi.fn((rt: THREE.WebGLRenderTarget | null) => {
      currentTarget = rt;
    }),
    clear: vi.fn(),
    render: vi.fn((_scene: THREE.Scene, camera: THREE.Camera) => {
      renderer.info.render.calls += 18;
      renderer.info.render.triangles += 12000;
      renderHistory.push({
        camera,
        target: currentTarget,
        planarStrengthDuringPass: SHARED_PLANAR_REFLECTION_UNIFORMS.uPlanarReflectionStrength.value,
        planarMapNameDuringPass: SHARED_PLANAR_REFLECTION_UNIFORMS.uPlanarReflectionMap.value.name,
        shadowAutoUpdateDuringPass: renderer.shadowMap.autoUpdate,
      });
    }),
  } as unknown as THREE.WebGLRenderer;

  return { renderer, renderHistory };
}

describe("PlanarRoadReflectionController & WetRoad 実測係数（PR6 雨天反射）", () => {
  it("濡れ路面 PBR 係数 SSOT が実測ベース範囲（albedo 30〜50% 暗化・roughness 水たまり 0.05〜0.15 / 湿り 0.30〜0.50・誘電体 metalness）に収まることを保証する", () => {
    const { wetRoad, japaneseRoad, puddleMaterial, plateauRoad } = WET_ROAD_PBR_COEFFICIENTS;

    // Albedo 暗化率: 乗算係数 0.50〜0.70（= 30〜50% 暗化）
    expect(wetRoad.albedoDarkenMultiplier).toBeGreaterThanOrEqual(0.5);
    expect(wetRoad.albedoDarkenMultiplier).toBeLessThanOrEqual(0.7);
    expect(japaneseRoad.dampAlbedoMultiplier).toBeGreaterThanOrEqual(0.5);
    expect(japaneseRoad.dampAlbedoMultiplier).toBeLessThanOrEqual(0.7);
    expect(puddleMaterial.dampAlbedoMultiplier).toBeGreaterThanOrEqual(0.5);
    expect(puddleMaterial.dampAlbedoMultiplier).toBeLessThanOrEqual(0.7);
    expect(plateauRoad.wetAlbedoMultiplier).toBeGreaterThanOrEqual(0.5);
    expect(plateauRoad.wetAlbedoMultiplier).toBeLessThanOrEqual(0.7);

    // 湿り roughness: 0.30〜0.50
    expect(wetRoad.dampRoughness).toBeGreaterThanOrEqual(0.3);
    expect(wetRoad.dampRoughness).toBeLessThanOrEqual(0.5);
    expect(japaneseRoad.dampRoughness).toBeGreaterThanOrEqual(0.3);
    expect(japaneseRoad.dampRoughness).toBeLessThanOrEqual(0.5);
    expect(puddleMaterial.dampRoughness).toBeGreaterThanOrEqual(0.3);
    expect(puddleMaterial.dampRoughness).toBeLessThanOrEqual(0.5);
    expect(plateauRoad.carriagewayWetRoughness).toBeGreaterThanOrEqual(0.3);
    expect(plateauRoad.carriagewayWetRoughness).toBeLessThanOrEqual(0.5);

    // 水たまり roughness: 0.05〜0.15（降雨リップル最大加算時も範囲内）
    expect(wetRoad.puddleRoughness).toBeGreaterThanOrEqual(0.05);
    expect(wetRoad.puddleRoughness).toBeLessThanOrEqual(0.15);
    expect(japaneseRoad.puddleRoughnessBase).toBeGreaterThanOrEqual(0.05);
    expect(
      japaneseRoad.puddleRoughnessBase + japaneseRoad.puddleRoughnessRippleBoost,
    ).toBeLessThanOrEqual(0.15);
    expect(puddleMaterial.puddleRoughnessBase).toBeGreaterThanOrEqual(0.05);
    expect(
      puddleMaterial.puddleRoughnessBase + puddleMaterial.puddleRoughnessRippleBoost,
    ).toBeLessThanOrEqual(0.15);

    // 水は誘電体（IOR = 1.333）のため metalness <= 0.05
    expect(wetRoad.puddleMetalness).toBeLessThanOrEqual(0.05);
    expect(japaneseRoad.puddleMetalness).toBeLessThanOrEqual(0.05);
    expect(puddleMaterial.puddleMetalness).toBeLessThanOrEqual(0.05);
  });

  it("WetRoadMaterial が実測係数・水たまり内法線平坦化・Planar Reflection ブレンド GLSL を正しく注入することを保証する", () => {
    const mat = new WetRoadMaterial();
    const mockShader = {
      uniforms: {} as Record<string, unknown>,
      vertexShader: "#include <common>\nvoid main() {\n#include <worldpos_vertex>\n}",
      fragmentShader:
        "#include <common>\nvoid main() {\n#include <metalnessmap_fragment>\n#include <normal_fragment_maps>\n#include <lights_fragment_end>\n}",
    };

    mat.onBeforeCompile(
      mockShader as unknown as THREE.WebGLProgramParametersWithUniforms,
      {} as unknown as THREE.WebGLRenderer,
    );

    expect(mat.customProgramCacheKey()).toBe("wet-road-planar-v2");
    expect(mockShader.uniforms.uPlanarReflectionMap).toBe(
      SHARED_PLANAR_REFLECTION_UNIFORMS.uPlanarReflectionMap,
    );
    expect(mockShader.fragmentShader).toContain("mix(1.0, 0.58, uRainWetness)");
    expect(mockShader.fragmentShader).toContain("mix(roughnessFactor, 0.38");
    expect(mockShader.fragmentShader).toContain("mix(roughnessFactor, 0.09, isPuddle)");
    expect(mockShader.fragmentShader).toContain("mix(metalnessFactor, 0.04, isPuddle)");
    expect(mockShader.fragmentShader).toContain("viewFlatWaterNormal");
    expect(mockShader.fragmentShader).toContain("samplePlanarRoadReflection");
    expect(mockShader.fragmentShader).toContain("reflectedLight.indirectSpecular");

    mat.dispose();
  });

  it("鏡映反射カメラ・右手系姿勢・射影テクスチャ行列・Oblique Near-Plane Clipping が幾何学的に正しく構築されることを保証する", () => {
    const { renderer } = createMockWebGLRenderer();
    const controller = new PlanarRoadReflectionController(renderer, 1920, 1080, "high");

    const mainCamera = new THREE.PerspectiveCamera(60, 16 / 9, 0.1, 12000);
    mainCamera.position.set(10, 22, 30);
    mainCamera.lookAt(10, 20, -20);
    mainCamera.updateMatrixWorld();
    mainCamera.updateProjectionMatrix();

    // 渋谷の標高 planeY = 20.0m での鏡映カメラ検証（カメラ高さ +2.0m → 反射カメラは 18.0m）
    const ok = controller.updateReflectionCamera(mainCamera, 20.0, 260);
    expect(ok).toBe(true);
    expect(controller.reflectionCamera.position.x).toBeCloseTo(10, 4);
    expect(controller.reflectionCamera.position.y).toBeCloseTo(18.0, 4);
    expect(controller.reflectionCamera.position.z).toBeCloseTo(30, 4);
    expect(controller.reflectionCamera.far).toBe(260);
    expect(controller.reflectionCamera.layers.mask).toBe(1 << PLANAR_REFLECTION_LAYER);

    // 回転行列の行列式が +1（右手系維持 → 背面カリング破綻なし）
    const det = new THREE.Matrix3()
      .setFromMatrix4(controller.reflectionCamera.matrixWorld)
      .determinant();
    expect(det).toBeCloseTo(1.0, 4);

    // 路面上の前方点 Q = (10, 20, 10) を textureMatrix で射影すると画面中央付近の有効 UV ∈ (0, 1) に収まる
    const qOnRoad = new THREE.Vector4(10, 20, 10, 1).applyMatrix4(controller.textureMatrix);
    expect(qOnRoad.w).toBeGreaterThan(0);
    const u = qOnRoad.x / qOnRoad.w;
    const v = qOnRoad.y / qOnRoad.w;
    expect(u).toBeCloseTo(0.5, 2);
    expect(v).toBeGreaterThan(0.0);
    expect(v).toBeLessThan(1.0);

    // カメラが平面以下（planeY = 25m > camera.y = 22m）では安全にスキップされること
    expect(controller.updateReflectionCamera(mainCamera, 25.0, 260)).toBe(false);

    controller.dispose();
  });

  it("晴天・乾燥時および Low プリセット時はコスト 0（描画コール 0・RT 未生成）でスキップされ、雨天・雨上がり時のみ High=1/2・Medium=1/4 で 1 平面描画されることを保証する", () => {
    const { renderer, renderHistory } = createMockWebGLRenderer();
    const controller = new PlanarRoadReflectionController(renderer, 1920, 1080, "high");
    const scene = new THREE.Scene();
    const camera = new THREE.PerspectiveCamera(60, 16 / 9, 0.1, 12000);
    camera.position.set(0, 2.2, 10);
    camera.lookAt(0, 1.5, -20);
    camera.updateMatrixWorld();

    const sky = new AtmosphericSky({ cloudMarchSteps: 14, cloudSunSteps: 2 });
    scene.add(sky.mesh);

    // 1. 晴天・乾燥（wetness = 0.0 <= 0.02）: 描画 0 回・RT 未確保・strength 0.0
    const didRenderDry = controller.render({
      renderer,
      scene,
      camera,
      quality: "high",
      wetness: PLANAR_REFLECTION_WETNESS_THRESHOLD,
      planeY: 0,
      sky,
    });
    expect(didRenderDry).toBe(false);
    expect(renderHistory).toHaveLength(0);
    expect(controller.getRenderTarget()).toBeNull();
    expect(SHARED_PLANAR_REFLECTION_UNIFORMS.uPlanarReflectionStrength.value).toBe(0);
    expect(controller.getDiagnostics().skippedDryFrames).toBe(1);

    // 2. 雨天（wetness = 1.0）High プリセット: 半解像度 960×540・1 回描画・フィードバックループ防止・雲ステップ軽減と復元
    const didRenderHighRain = controller.render({
      renderer,
      scene,
      camera,
      quality: "high",
      wetness: 1.0,
      planeY: 0,
      sky,
    });
    expect(didRenderHighRain).toBe(true);
    expect(renderHistory).toHaveLength(1);
    expect(controller.getRenderTarget()?.width).toBe(960);
    expect(controller.getRenderTarget()?.height).toBe(540);
    expect(controller.getRenderTarget()?.texture.type).toBe(THREE.HalfFloatType);
    expect(controller.getRenderTarget()?.samples).toBe(0);
    // 反射パス中は強度 0 かつダミーテクスチャへ切替わり自己フィードバックループ不可能であること
    expect(renderHistory[0]!.planarStrengthDuringPass).toBe(0);
    expect(renderHistory[0]!.planarMapNameDuringPass).toBe("PlanarRoadReflection.DummyBlack1x1");
    expect(renderHistory[0]!.shadowAutoUpdateDuringPass).toBe(false);
    // パス終了後に本番テクスチャと強度 1.0 が設定され、shadowAutoUpdate と雲ステップが復元されること
    expect(SHARED_PLANAR_REFLECTION_UNIFORMS.uPlanarReflectionStrength.value).toBeCloseTo(1.0, 5);
    expect(SHARED_PLANAR_REFLECTION_UNIFORMS.uPlanarReflectionMap.value).toBe(
      controller.getRenderTarget()?.texture,
    );
    expect(renderer.shadowMap.autoUpdate).toBe(true);
    expect(sky.material.uniforms.uCloudMarchSteps.value).toBe(14);
    expect(sky.material.uniforms.uCloudSunSteps.value).toBe(2);
    expect(PLANAR_REFLECTION_CLOUD_MAX_MARCH_STEPS).toBe(4);

    // 3. 雨上がり（wetness = 0.72）Medium プリセット: 1/4 解像度 480×270（baseWidth=1920 基準）
    renderHistory.length = 0;
    const didRenderMediumWet = controller.render({
      renderer,
      scene,
      camera,
      quality: "medium",
      wetness: 0.72,
      planeY: 0,
      sky,
    });
    expect(didRenderMediumWet).toBe(true);
    expect(renderHistory).toHaveLength(1);
    expect(controller.getRenderTarget()?.width).toBe(480);
    expect(controller.getRenderTarget()?.height).toBe(270);
    expect(controller.reflectionCamera.far).toBe(180);

    // 4. Low プリセット: 雨天でも完全 OFF（描画 0 回・strength 0）
    renderHistory.length = 0;
    const didRenderLowRain = controller.render({
      renderer,
      scene,
      camera,
      quality: "low",
      wetness: 1.0,
      planeY: 0,
      sky,
    });
    expect(didRenderLowRain).toBe(false);
    expect(renderHistory).toHaveLength(0);
    expect(SHARED_PLANAR_REFLECTION_UNIFORMS.uPlanarReflectionStrength.value).toBe(0);

    sky.dispose();
    controller.dispose();
  });

  it("反射対象レイヤー分類が空・建築物・1階・街灯・信号・車両のみを採用し、路面・歩道・水面・雨粒・屋上・微細プロップを除外することを保証する", () => {
    const { renderer } = createMockWebGLRenderer();
    const controller = new PlanarRoadReflectionController(renderer, 1280, 720, "high");
    const scene = new THREE.Scene();

    const boxGeo = new THREE.BoxGeometry(1, 1, 1);
    const stdMat = new THREE.MeshStandardMaterial();

    // 採用対象
    const sky = new AtmosphericSky();
    const building = new THREE.Mesh(boxGeo, stdMat);
    building.name = "MarunouchiBuilding";
    const groundFloorGroup = new THREE.Group();
    groundFloorGroup.name = "JapaneseGroundFloorSystem";
    const storefront = new THREE.Mesh(boxGeo, stdMat);
    groundFloorGroup.add(storefront);
    const lightingGroup = new THREE.Group();
    lightingGroup.name = "RoadLightingInstancedBatch";
    const lamp = new THREE.Mesh(boxGeo, stdMat);
    lightingGroup.add(lamp);
    const signalGroup = new THREE.Group();
    signalGroup.name = "JapaneseTrafficSignalGroup";
    const signalPole = new THREE.Mesh(boxGeo, stdMat);
    signalPole.name = "TrafficSignalPole";
    const signalGlow = new THREE.Mesh(boxGeo, stdMat);
    signalGlow.name = "VehicleLampGlow_Red";
    signalGlow.visible = false; // 消灯中でも事前登録され点灯フレームから即座に反射されること
    const signalLens = new THREE.Mesh(boxGeo, stdMat);
    signalLens.name = "VehicleLamp_Red";
    signalGroup.add(signalPole, signalGlow, signalLens);
    const npcGroup = new THREE.Group();
    npcGroup.name = "NpcTrafficSystemGroup";
    const npcCar = new THREE.Mesh(boxGeo, stdMat);
    npcGroup.add(npcCar);

    // 除外対象（自己反射路面・水面・雨粒・広域街路プロップ・屋上・接触影・電線・微細プロップ）
    const roadMat = new JapaneseRoadMaterial();
    const roadMesh = new THREE.Mesh(boxGeo, roadMat);
    const puddleMat = new PuddleMaterial();
    const sidewalkMesh = new THREE.Mesh(boxGeo, puddleMat);
    const waterMat = new WaterSurfaceMaterial();
    const moatMesh = new THREE.Mesh(boxGeo, waterMat);
    const rainMesh = new THREE.Mesh(boxGeo, stdMat);
    rainMesh.name = "RainParticles";
    const contactShadow = new THREE.Mesh(boxGeo, stdMat);
    contactShadow.name = "VehicleContactShadow";
    const streetscapeGroup = new THREE.Group();
    streetscapeGroup.name = "UrbanStreetscapeSystem";
    const distantTree = new THREE.Mesh(boxGeo, stdMat);
    streetscapeGroup.add(distantTree);
    const rooftopGroup = new THREE.Group();
    rooftopGroup.name = "JapaneseRooftopPropsSystem";
    const acUnit = new THREE.Mesh(boxGeo, stdMat);
    rooftopGroup.add(acUnit);
    const catenaryWire = new THREE.Mesh(boxGeo, stdMat);
    catenaryWire.name = "OverheadCatenaryWires_high_c0";
    const roadInfraMesh = new THREE.Mesh(boxGeo, stdMat);
    roadInfraMesh.userData.isRoadInfrastructure = true;

    scene.add(
      sky.mesh,
      building,
      groundFloorGroup,
      lightingGroup,
      signalGroup,
      npcGroup,
      roadMesh,
      sidewalkMesh,
      moatMesh,
      rainMesh,
      contactShadow,
      streetscapeGroup,
      rooftopGroup,
      catenaryWire,
      roadInfraMesh,
    );

    controller.syncReflectionLayers(scene, true);

    const hasLayer = (obj: THREE.Object3D): boolean =>
      obj.layers.test(controller.reflectionCamera.layers);

    expect(hasLayer(sky.mesh)).toBe(true);
    expect(hasLayer(building)).toBe(true);
    expect(hasLayer(storefront)).toBe(true);
    expect(hasLayer(lamp)).toBe(true);
    expect(hasLayer(signalGlow)).toBe(true);
    expect(hasLayer(npcCar)).toBe(true);

    expect(hasLayer(signalPole)).toBe(false);
    expect(hasLayer(signalLens)).toBe(false);
    expect(hasLayer(roadMesh)).toBe(false);
    expect(hasLayer(sidewalkMesh)).toBe(false);
    expect(hasLayer(moatMesh)).toBe(false);
    expect(hasLayer(rainMesh)).toBe(false);
    expect(hasLayer(contactShadow)).toBe(false);
    expect(hasLayer(distantTree)).toBe(false);
    expect(hasLayer(acUnit)).toBe(false);
    expect(hasLayer(catenaryWire)).toBe(false);
    expect(hasLayer(roadInfraMesh)).toBe(false);

    expect(isPlanarReflectionEligibleObject(building)).toBe(true);
    expect(isPlanarReflectionEligibleObject(roadMesh)).toBe(false);

    boxGeo.dispose();
    stdMat.dispose();
    roadMat.dispose();
    puddleMat.dispose();
    waterMat.dispose();
    sky.dispose();
    controller.dispose();
  });

  it("PlateauRoadNetworkStreamer.setRainWetness が実測ベース範囲（albedo 40% 暗化・roughness 0.36〜0.46・誘電体 metalness）を適用し乾燥時に完全復元することを保証する", () => {
    const streamer = new PlateauRoadNetworkStreamer({ enabled: false });
    const mats = (
      streamer as unknown as {
        materials: {
          carriagewayMat: THREE.MeshStandardMaterial;
          roadLod1Mat: THREE.MeshStandardMaterial;
          sidewalkMat: THREE.MeshStandardMaterial;
        };
      }
    ).materials;

    const dryColorHex = mats.carriagewayMat.color.getHex();
    const dryRoughness = mats.carriagewayMat.roughness;

    streamer.setRainWetness(1.0);
    expect(mats.carriagewayMat.roughness).toBeCloseTo(
      WET_ROAD_PBR_COEFFICIENTS.plateauRoad.carriagewayWetRoughness,
      5,
    );
    expect(mats.carriagewayMat.metalness).toBeCloseTo(0.05, 5);
    expect(mats.roadLod1Mat.roughness).toBeCloseTo(
      WET_ROAD_PBR_COEFFICIENTS.plateauRoad.lod1WetRoughness,
      5,
    );
    expect(mats.sidewalkMat.roughness).toBeCloseTo(
      WET_ROAD_PBR_COEFFICIENTS.plateauRoad.sidewalkWetRoughness,
      5,
    );
    // 暗化により RGB が乾燥時より明確に下がること
    expect(mats.carriagewayMat.color.r).toBeLessThan(new THREE.Color(dryColorHex).r * 0.7);

    // 乾燥時 (wetness = 0.0) に元の色・粗さへ完全復元されること
    streamer.setRainWetness(0.0);
    expect(mats.carriagewayMat.roughness).toBeCloseTo(dryRoughness, 5);
    expect(mats.carriagewayMat.color.getHex()).toBe(dryColorHex);

    streamer.dispose();
  });
});
