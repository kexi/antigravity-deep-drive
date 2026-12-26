import { afterEach, describe, expect, it } from "vitest";
import * as THREE from "three";
import { createGltfLoader } from "../assets/gltfLoaderFactory";
import {
  AERIAL_SEAM_BROAD_BAND_WIDTH_M,
  AERIAL_SEAM_INNER_COLLAR_WIDTH_M,
  buildRoadSeamProximityTexture,
  GsiAerialGroundSystem,
} from "../city/gsiAerialGroundSystem";
import { JapaneseRoadMaterial } from "../roads/japaneseRoadMaterial";
import type { LaneGraph } from "../roads/lanes/laneSchema";
import {
  applyCurb3DTexture,
  setCurbDetailGraphicsQuality,
} from "../roads/sidewalks/sidewalkMaterials";
import { PuddleMaterial } from "../shaders/puddleShader";
import { configureSharpTexture } from "../textures/canvasTextureUtils";
import { Procedural3DTextureGenerator } from "../textures/procedural3DTexture";
import {
  applyTextureAnisotropy,
  configureTextureAnisotropyContext,
  getRendererMaxAnisotropy,
  inferTextureAnisotropyTier,
  normalizeMaterialTextures,
  normalizeObject3DTextures,
  resetTextureAnisotropyContext,
  resolveTextureAnisotropy,
} from "../textures/textureAnisotropy";

function buildMockLaneGraphForSeamTest(): LaneGraph {
  return {
    version: "1.0.0",
    edges: [
      {
        laneId: "gyoko:inbound:0",
        roadId: "gyoko",
        roadName: "行幸通り",
        direction: "inbound",
        laneIndex: 0,
        arrow: "straight",
        speedLimit: 40,
        leftAdjacentLaneId: null,
        rightAdjacentLaneId: null,
        startJunctionId: null,
        endJunctionId: null,
        samples: [
          { x: 0, y: 0, z: 0, s: 0, tx: 0, tz: 1, width: 3.5 },
          { x: 0, y: 0, z: 100, s: 100, tx: 0, tz: 1, width: 3.5 },
        ],
      },
    ],
    junctions: [
      {
        id: "junc_center",
        name: "テスト交差点",
        x: 0,
        z: 100,
        widthX: 20,
        depthZ: 20,
        boundaryPolygon: [
          { x: -10, z: 90 },
          { x: 10, z: 90 },
          { x: 10, z: 110 },
          { x: -10, z: 110 },
        ],
        arms: [],
        isScramble: false,
        hasCenterDiamond: false,
        hasGuideDots: false,
        turnGuideArcs: [],
      },
    ],
    junctionArcs: [],
  };
}

describe("フォトリアル化 PR5: 地面の質感（異方性最大化・タイリング解消・航空写真境界継ぎ目処理）", () => {
  afterEach(() => {
    resetTextureAnisotropyContext();
    JapaneseRoadMaterial.setGraphicsQuality("high");
    PuddleMaterial.setGraphicsQuality("high");
    setCurbDetailGraphicsQuality("high");
  });

  it("textureAnisotropy が GPU ハードウェア maxAnisotropy を上限に用途階層別（ground最大 / building 8 / signage）と品質プリセットを厳密制御することを保証する", () => {
    configureTextureAnisotropyContext(16, "high");
    expect(getRendererMaxAnisotropy()).toBe(16);
    expect(resolveTextureAnisotropy("ground", "high")).toBe(16);
    expect(resolveTextureAnisotropy("ground", "medium")).toBe(16);
    expect(resolveTextureAnisotropy("ground", "low")).toBe(4);
    expect(resolveTextureAnisotropy("signage", "high")).toBe(16);
    expect(resolveTextureAnisotropy("signage", "medium")).toBe(8);
    expect(resolveTextureAnisotropy("building", "high")).toBe(8);
    expect(resolveTextureAnisotropy("building", "medium")).toBe(4);
    expect(resolveTextureAnisotropy("building", "low")).toBe(1);

    // ハードウェア上限が 8 や 4 の GPU では必ずその上限でクランプされること
    configureTextureAnisotropyContext(8, "high");
    expect(resolveTextureAnisotropy("ground", "high")).toBe(8);
    expect(resolveTextureAnisotropy("building", "high")).toBe(8);
    configureTextureAnisotropyContext(4, "high");
    expect(resolveTextureAnisotropy("ground", "high")).toBe(4);
    expect(resolveTextureAnisotropy("building", "high")).toBe(4);

    // 追跡済みテクスチャが品質・上限更新時に自動追従すること
    const groundTex = new THREE.DataTexture(new Uint8Array([128, 128, 128, 255]), 1, 1);
    const bldgTex = new THREE.DataTexture(new Uint8Array([128, 128, 128, 255]), 1, 1);
    configureSharpTexture(groundTex, { tier: "ground", anisotropy: 16 });
    applyTextureAnisotropy(bldgTex, "building");
    expect(groundTex.anisotropy).toBe(4);
    expect(bldgTex.anisotropy).toBe(4);

    configureTextureAnisotropyContext(16, "high");
    expect(groundTex.anisotropy).toBe(16);
    expect(bldgTex.anisotropy).toBe(8);

    configureTextureAnisotropyContext(16, "low");
    expect(groundTex.anisotropy).toBe(4);
    expect(bldgTex.anisotropy).toBe(1);

    // Data3DTexture には WebGL2 非対応の anisotropy を上書きしないこと
    const vol3D = new THREE.Data3DTexture(new Uint8Array(8 * 4), 2, 2, 2);
    const before3DAniso = vol3D.anisotropy;
    applyTextureAnisotropy(vol3D, "ground");
    expect(vol3D.anisotropy).toBe(before3DAniso);

    groundTex.dispose();
    bldgTex.dispose();
    vol3D.dispose();
  });

  it("normalizeMaterialTextures / normalizeObject3DTextures / createGltfLoader が色マップ=sRGB・データマップ=NoColorSpace と用途別異方性を一括正規化することを保証する", () => {
    configureTextureAnisotropyContext(16, "high");

    const colorMap = new THREE.DataTexture(new Uint8Array([200, 200, 200, 255]), 1, 1);
    colorMap.colorSpace = THREE.NoColorSpace;
    const emissiveMap = new THREE.DataTexture(new Uint8Array([255, 220, 180, 255]), 1, 1);
    emissiveMap.colorSpace = THREE.NoColorSpace;
    const normalMap = new THREE.DataTexture(new Uint8Array([128, 128, 255, 255]), 1, 1);
    normalMap.colorSpace = THREE.SRGBColorSpace;
    const roughnessMap = new THREE.DataTexture(new Uint8Array([200, 200, 200, 255]), 1, 1);
    roughnessMap.colorSpace = THREE.SRGBColorSpace;
    const aoMap = new THREE.DataTexture(new Uint8Array([220, 220, 220, 255]), 1, 1);
    aoMap.colorSpace = THREE.SRGBColorSpace;

    const roadMat = new THREE.MeshStandardMaterial({
      name: "AsphaltRoadSurface",
      map: colorMap,
      emissiveMap,
      normalMap,
      roughnessMap,
      aoMap,
    });
    const bldgMap = new THREE.DataTexture(new Uint8Array([180, 180, 180, 255]), 1, 1);
    const bldgMat = new THREE.MeshStandardMaterial({
      name: "OfficeTowerFacade",
      map: bldgMap,
    });

    const root = new THREE.Group();
    const roadMesh = new THREE.Mesh(new THREE.PlaneGeometry(4, 4), roadMat);
    roadMesh.name = "RoadMesh";
    const bldgMesh = new THREE.Mesh(new THREE.BoxGeometry(2, 10, 2), bldgMat);
    bldgMesh.name = "BuildingTower";
    root.add(roadMesh, bldgMesh);

    expect(inferTextureAnisotropyTier("RoadMesh", "AsphaltRoadSurface")).toBe("ground");
    expect(inferTextureAnisotropyTier("BuildingTower", "OfficeTowerFacade")).toBe("building");
    expect(inferTextureAnisotropyTier("GuideSign", "OverheadBoard")).toBe("signage");

    normalizeObject3DTextures(root, "building");
    expect(colorMap.colorSpace).toBe(THREE.SRGBColorSpace);
    expect(emissiveMap.colorSpace).toBe(THREE.SRGBColorSpace);
    expect(normalMap.colorSpace).toBe(THREE.NoColorSpace);
    expect(roughnessMap.colorSpace).toBe(THREE.NoColorSpace);
    expect(aoMap.colorSpace).toBe(THREE.NoColorSpace);
    // 路面系メッシュは全マップで最大異方性 (16)、建物メッシュは 8
    expect(colorMap.anisotropy).toBe(16);
    expect(normalMap.anisotropy).toBe(16);
    expect(roughnessMap.anisotropy).toBe(16);
    expect(aoMap.anisotropy).toBe(16);
    expect(bldgMap.anisotropy).toBe(8);

    // createGltfLoader が afterRoot プラグインを登録済みであること
    const loader = createGltfLoader({ withDraco: false });
    const pluginCallbacks = (loader as unknown as { pluginCallbacks?: Array<() => unknown> })
      .pluginCallbacks;
    expect(Array.isArray(pluginCallbacks)).toBe(true);
    const registeredPlugin = pluginCallbacks
      ?.map((cb) => cb())
      .find((ext): ext is { name: string; afterRoot?: (gltf: { scene: THREE.Group }) => unknown } =>
        Boolean(
          ext &&
          typeof ext === "object" &&
          "name" in ext &&
          (ext as { name: unknown }).name === "DEEP_DRIVE_texture_anisotropy_and_colorspace",
        ),
      );
    expect(registeredPlugin?.name).toBe("DEEP_DRIVE_texture_anisotropy_and_colorspace");
    expect(typeof registeredPlugin?.afterRoot).toBe("function");

    // プラグイン afterRoot 実行で埋め込みテクスチャが正規化されること
    const pluginTestMap = new THREE.DataTexture(new Uint8Array([120, 120, 120, 255]), 1, 1);
    pluginTestMap.anisotropy = 1;
    const pluginTestNormal = new THREE.DataTexture(new Uint8Array([128, 128, 255, 255]), 1, 1);
    pluginTestNormal.colorSpace = THREE.SRGBColorSpace;
    pluginTestNormal.anisotropy = 1;
    const glbGroup = new THREE.Group();
    const glbRoadMesh = new THREE.Mesh(
      new THREE.PlaneGeometry(2, 2),
      new THREE.MeshStandardMaterial({
        name: "SidewalkPaving",
        map: pluginTestMap,
        normalMap: pluginTestNormal,
      }),
    );
    glbGroup.add(glbRoadMesh);
    registeredPlugin!.afterRoot!({ scene: glbGroup });
    expect(pluginTestMap.colorSpace).toBe(THREE.SRGBColorSpace);
    expect(pluginTestMap.anisotropy).toBe(16);
    expect(pluginTestNormal.colorSpace).toBe(THREE.NoColorSpace);
    expect(pluginTestNormal.anisotropy).toBe(16);

    normalizeMaterialTextures(null);
    colorMap.dispose();
    emissiveMap.dispose();
    normalMap.dispose();
    roughnessMap.dispose();
    aoMap.dispose();
    bldgMap.dispose();
    pluginTestMap.dispose();
    pluginTestNormal.dispose();
    roadMat.dispose();
    bldgMat.dispose();
  });

  it("Procedural3DTextureGenerator が 2D 路面ディテール（粒立ち・タールライン・補修パッチ・粗さ）と 2D 舗装バリエーションテクスチャを Linear・最大異方性で生成することを保証する", () => {
    configureTextureAnisotropyContext(16, "high");

    const roadDetail = Procedural3DTextureGenerator.generateRoadDetail2DTexture(128);
    expect(roadDetail.colorSpace).toBe(THREE.NoColorSpace);
    expect(roadDetail.wrapS).toBe(THREE.RepeatWrapping);
    expect(roadDetail.wrapT).toBe(THREE.RepeatWrapping);
    expect(roadDetail.anisotropy).toBe(16);
    expect(roadDetail.minFilter).toBe(THREE.LinearMipmapLinearFilter);

    const roadData = (roadDetail.image as { data?: Uint8Array }).data;
    expect(roadData).toBeDefined();
    let hasGrainVariation = false;
    let hasTarLine = false;
    let hasDarkPatch = false;
    let hasBrightPatch = false;
    let hasLowRoughTar = false;
    for (let i = 0; i < roadData!.length; i += 4) {
      if (roadData![i]! > 170) hasGrainVariation = true;
      if (roadData![i + 1]! > 140) hasTarLine = true;
      if (roadData![i + 2]! < 95) hasDarkPatch = true;
      if (roadData![i + 2]! > 165) hasBrightPatch = true;
      if (roadData![i + 3]! < 75) hasLowRoughTar = true;
    }
    expect(hasGrainVariation).toBe(true);
    expect(hasTarLine).toBe(true);
    expect(hasDarkPatch).toBe(true);
    expect(hasBrightPatch).toBe(true);
    expect(hasLowRoughTar).toBe(true);

    const pavingVar = Procedural3DTextureGenerator.generatePavingVariation2DTexture(64);
    expect(pavingVar.colorSpace).toBe(THREE.NoColorSpace);
    expect(pavingVar.wrapS).toBe(THREE.RepeatWrapping);
    expect(pavingVar.wrapT).toBe(THREE.RepeatWrapping);
    expect(pavingVar.anisotropy).toBe(16);

    roadDetail.dispose();
    pavingVar.dispose();
  });

  it("JapaneseRoadMaterial・PuddleMaterial・applyCurb3DTexture がタイリング解消（macro variation + detail / 2スケール UV ブレンド）と品質プリセット連動を備えることを保証する", () => {
    const roadMat = new JapaneseRoadMaterial();
    const roadShader = {
      uniforms: {} as Record<string, { value: unknown }>,
      vertexShader: "#include <common>\nvoid main() {\n#include <worldpos_vertex>\n}",
      fragmentShader:
        "#include <common>\nvoid main() {\n#include <metalnessmap_fragment>\n#include <normal_fragment_maps>\n}",
    };
    roadMat.onBeforeCompile(
      roadShader as unknown as THREE.WebGLProgramParametersWithUniforms,
      {} as unknown as THREE.WebGLRenderer,
    );

    expect(roadShader.uniforms.uRoadDetail2D.value).toBeDefined();
    expect(roadShader.uniforms.uMacroVariationStrength).toBe(roadMat.uMacroVariationStrength);
    expect(roadShader.uniforms.uRoadDetailLevel).toBe(roadMat.uRoadDetailLevel);
    expect(roadShader.fragmentShader).toContain("sampleRoadMacroVariation");
    expect(roadShader.fragmentShader).toContain("roadMacroAlbedoMult");
    expect(roadShader.fragmentShader).toContain("roadMacroRoughMult");
    expect(roadShader.fragmentShader).toContain("roadTarSeamMask");
    expect(roadShader.fragmentShader).toContain("closeDetailUv");
    // 品質切替が即座に共有ユニフォームへ反映され、Low で追加 2D フェッチを落とせること
    JapaneseRoadMaterial.setGraphicsQuality("medium");
    expect(roadMat.uRoadDetailLevel.value).toBe(1.0);
    expect(roadMat.uMacroVariationStrength.value).toBe(0.85);
    JapaneseRoadMaterial.setGraphicsQuality("low");
    expect(roadMat.uRoadDetailLevel.value).toBe(0.0);
    expect(roadMat.uMacroVariationStrength.value).toBe(0.65);

    // 歩道・広場（PuddleMaterial）の 2 スケール UV ブレンド
    const puddleMat = new PuddleMaterial({ sidewalkPavingStyle: "interlocking_brick" });
    const puddleShader = {
      uniforms: {} as Record<string, { value: unknown }>,
      vertexShader: "#include <common>\nvoid main() {\n#include <worldpos_vertex>\n}",
      fragmentShader:
        "#include <common>\nvoid main() {\n#include <color_fragment>\n#include <metalnessmap_fragment>\n#include <normal_fragment_maps>\n}",
    };
    puddleMat.onBeforeCompile(
      puddleShader as unknown as THREE.WebGLProgramParametersWithUniforms,
      {} as unknown as THREE.WebGLRenderer,
    );
    expect(puddleShader.uniforms.uPavingVariation2D.value).toBeDefined();
    expect(puddleShader.fragmentShader).toContain("pavingMacroUv");
    expect(puddleShader.fragmentShader).toContain("pavingDetailUv");
    expect(puddleShader.fragmentShader).toContain("pavingRoughBlendDelta");
    PuddleMaterial.setGraphicsQuality("low");
    expect(puddleMat.uPavingDetailLevel.value).toBe(0.0);

    // 縁石・側溝（applyCurb3DTexture）の 2 スケール UV ブレンド
    const curbMat = new THREE.MeshStandardMaterial({ color: 0x86857f });
    applyCurb3DTexture(curbMat);
    const curbShader = {
      uniforms: {} as Record<string, { value: unknown }>,
      vertexShader: "#include <common>\nvoid main() {\n#include <begin_vertex>\n}",
      fragmentShader:
        "#include <common>\nvoid main() {\n#include <color_fragment>\n#include <metalnessmap_fragment>\n#include <normal_fragment_maps>\n}",
    };
    curbMat.onBeforeCompile(
      curbShader as unknown as THREE.WebGLProgramParametersWithUniforms,
      {} as unknown as THREE.WebGLRenderer,
    );
    expect(curbShader.uniforms.uCurbVariation2D.value).toBeDefined();
    expect(curbShader.fragmentShader).toContain("curbMacroUv");
    expect(curbShader.fragmentShader).toContain("curbDetailUv");
    setCurbDetailGraphicsQuality("low");
    expect(curbShader.uniforms.uCurbDetailLevel.value).toBe(0.0);

    roadMat.dispose();
    puddleMat.dispose();
    curbMat.dispose();
  });

  it("GsiAerialGroundSystem が道路境界距離場グラデーション帯を生成し、航空写真地表＋渋谷起伏地形へ色調調和・エッジフェザー・品質連動シェーダーを適用することを保証する", () => {
    const laneGraph = buildMockLaneGraphForSeamTest();
    const maskRes = buildRoadSeamProximityTexture(laneGraph, {
      bounds: { minX: -100, maxX: 100, minZ: -50, maxZ: 150 },
      resolution: 128,
    });

    expect(maskRes.texture).toBeInstanceOf(THREE.DataTexture);
    expect(maskRes.texture.colorSpace).toBe(THREE.NoColorSpace);
    expect(maskRes.rasterizedSegmentCount).toBe(1);
    expect(maskRes.rasterizedJunctionCount).toBe(1);
    expect(maskRes.broadBandWidthM).toBe(AERIAL_SEAM_BROAD_BAND_WIDTH_M);
    expect(maskRes.innerCollarWidthM).toBe(AERIAL_SEAM_INNER_COLLAR_WIDTH_M);

    const data = maskRes.texture.image.data as Uint8Array;
    const sampleRG = (wx: number, wz: number): { r: number; g: number } => {
      const ix = Math.round(((wx - -100) / 200) * 127);
      const iz = Math.round(((wz - -50) / 200) * 127);
      const idx = (iz * 128 + ix) * 4;
      return { r: data[idx]! / 255, g: data[idx + 1]! / 255 };
    };

    // 道路中心 (0, 50) は最大値 1.0、グラデーション帯の中間 (13, 50) は中間値、遠方 (60, 50) は 0.0
    const onRoad = sampleRG(0, 50);
    const inBand = sampleRG(13, 50);
    const farAway = sampleRG(60, 50);
    expect(onRoad.r).toBeCloseTo(1.0, 2);
    expect(onRoad.g).toBeCloseTo(1.0, 2);
    expect(inBand.r).toBeGreaterThan(0.05);
    expect(inBand.r).toBeLessThan(0.95);
    expect(inBand.g).toBeLessThan(inBand.r);
    expect(farAway.r).toBe(0);
    expect(farAway.g).toBe(0);

    // 交差点中心 (0, 100) 付近もカバーされていること
    const onJunction = sampleRG(12, 100);
    expect(onJunction.r).toBeGreaterThan(0.5);
    maskRes.texture.dispose();

    // GsiAerialGroundSystem 本体への接続とシェーダー注入検証
    const aerial = new GsiAerialGroundSystem({
      quality: "high",
      enableLiveTiles: false,
      maxAnisotropy: 8,
    });
    const attached = aerial.attachRoadCorridors(laneGraph, {
      bounds: { minX: -100, maxX: 100, minZ: -50, maxZ: 150 },
      resolution: 64,
    });
    expect(attached.rasterizedSegmentCount).toBe(1);
    expect(aerial.getRoadSeamStats().rasterizedJunctionCount).toBe(1);

    const maruMesh = aerial.group.getObjectByName("GsiAerialMarunouchiBase") as THREE.Mesh;
    const globalMesh = aerial.group.getObjectByName("GsiAerialGreaterTokyoBase") as THREE.Mesh;
    expect(maruMesh).toBeDefined();
    expect(globalMesh).toBeDefined();

    const maruMat = maruMesh.material as THREE.MeshStandardMaterial;
    const globalMat = globalMesh.material as THREE.MeshStandardMaterial;
    expect(maruMat.transparent).toBe(true);
    expect(maruMat.depthWrite).toBe(false);
    expect(maruMesh.renderOrder).toBe(-2);
    expect(globalMat.transparent).toBe(false);
    expect(maruMat.customProgramCacheKey()).toBe("gsi-aerial-ground-seam-feathered-v1");
    expect(globalMat.customProgramCacheKey()).toBe("gsi-aerial-ground-seam-opaque-v1");

    const mockShader = {
      uniforms: {} as Record<string, { value: unknown }>,
      vertexShader: "#include <common>\nvoid main() {\n#include <worldpos_vertex>\n}",
      fragmentShader:
        "#include <common>\nvoid main() {\n#include <map_fragment>\n#include <roughnessmap_fragment>\n}",
    };
    maruMat.onBeforeCompile(
      mockShader as unknown as THREE.WebGLProgramParametersWithUniforms,
      {} as unknown as THREE.WebGLRenderer,
    );
    expect(mockShader.fragmentShader).toContain("uAerialRoadSeamMap");
    expect(mockShader.fragmentShader).toContain("aerialBoundaryBandMix");
    expect(mockShader.fragmentShader).toContain("aerialParkGreen");
    expect(mockShader.fragmentShader).toContain("uAerialEdgeFeatherUv");
    expect(mockShader.uniforms.uAerialDetailLevel.value).toBe(2.0);

    // 品質切替（Low）でディテール層が無効化されること
    aerial.setGraphicsQuality("low", 8);
    expect(mockShader.uniforms.uAerialDetailLevel.value).toBe(0.0);

    // ShibuyaTerrainMesh へも境界シェーダーが適用されること
    const mockShibuyaGeo = new THREE.PlaneGeometry(50, 50, 2, 2);
    mockShibuyaGeo.rotateX(-Math.PI / 2);
    const mockShibuyaMat = new THREE.MeshStandardMaterial();
    const mockShibuyaMesh = new THREE.Mesh(mockShibuyaGeo, mockShibuyaMat);
    aerial.applyAerialTextureToShibuyaTerrain(mockShibuyaMesh);
    expect(mockShibuyaMat.userData.hasAerialGroundSeamShader).toBe(true);

    mockShibuyaGeo.dispose();
    mockShibuyaMat.dispose();
    aerial.dispose();
  });
});
