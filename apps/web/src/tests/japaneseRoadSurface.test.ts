import { afterEach, describe, expect, it } from "vitest";
import * as THREE from "three";
import RAPIER from "@dimforge/rapier3d-compat";
import { TokyoStationMap } from "../city/tokyoStationMap";
import {
  createJapaneseManholeAtlasTextures,
  createJapaneseRepairPatchTexture,
  createJapaneseRoadGratingTextures,
  createJapaneseStopTextTexture,
  DEFAULT_ROAD_WEATHERING_CONFIG,
  MARKING_WEAR_CATEGORY,
  sampleMarkingWearAt,
  setRoadWeatheringGraphicsQuality,
  setRoadWeatheringRainWetness,
  SHARED_ROAD_WEATHERING_UNIFORMS,
} from "../roads/japaneseRoadWeathering";
import {
  buildLGutterRibbonGeometry,
  buildProfiledCurbRibbonGeometry,
  buildStraightRoadFrames,
  computeRoadCrossSection,
} from "../roads/roadCrossSection";
import { RoadMarkings } from "../roads/roadMarkings";
import { RoadProps } from "../roads/roadProps";
import { SidewalkMaterialLibrary } from "../roads/sidewalks/sidewalkMaterials";
import {
  configureTextureAnisotropyContext,
  resetTextureAnisotropyContext,
} from "../textures/textureAnisotropy";
import { useSilentTestLogger } from "./testHelpers";

describe("日本の街並み J2: 道路の日本化（路面標示摩耗・止まれ・補修パッチ・マンホール・グレーチング・歩道点字ブロック・縁石明度差・接地AO）", () => {
  useSilentTestLogger();

  afterEach(() => {
    resetTextureAnisotropyContext();
    setRoadWeatheringGraphicsQuality("high");
    setRoadWeatheringRainWetness(0);
  });

  it("シード付き乱数が路面標示カテゴリ別の摩耗・退色に決定論的かつ有意な個体差を与えることを保証する", () => {
    const a1 = sampleMarkingWearAt("crosswalk", 12.5, 48.0, 3);
    const a2 = sampleMarkingWearAt("crosswalk", 12.5, 48.0, 3);
    expect(a1).toEqual(a2);

    const crosswalkWears = new Set<number>();
    const centerFades = new Set<number>();
    const cwRange = DEFAULT_ROAD_WEATHERING_CONFIG.wearRanges.crosswalk;
    const clRange = DEFAULT_ROAD_WEATHERING_CONFIG.wearRanges.centerLine;

    for (let i = 0; i < 24; i += 1) {
      const cw = sampleMarkingWearAt("crosswalk", i * 0.9, 100.0, i * 19);
      expect(cw.wear).toBeGreaterThanOrEqual(cwRange.wearMin);
      expect(cw.wear).toBeLessThanOrEqual(cwRange.wearMax);
      expect(cw.fade).toBeGreaterThanOrEqual(cwRange.fadeMin);
      expect(cw.fade).toBeLessThanOrEqual(cwRange.fadeMax);
      expect(cw.categoryCode).toBe(MARKING_WEAR_CATEGORY.crosswalk);
      crosswalkWears.add(Number(cw.wear.toFixed(3)));

      const cl = sampleMarkingWearAt("centerLine", 0, i * 10.0, i * 7);
      expect(cl.fade).toBeGreaterThanOrEqual(clRange.fadeMin);
      expect(cl.fade).toBeLessThanOrEqual(clRange.fadeMax);
      expect(cl.categoryCode).toBe(MARKING_WEAR_CATEGORY.centerLine);
      centerFades.add(Number(cl.fade.toFixed(3)));
    }

    expect(crosswalkWears.size).toBeGreaterThanOrEqual(16);
    expect(centerFades.size).toBeGreaterThanOrEqual(16);
  });

  it("路面標示（止まれ・横断歩道・センターライン・車線境界線・点状/線状点字ブロック）のシェーダーと属性・プロシージャルテクスチャを保証する", () => {
    configureTextureAnisotropyContext(16, "high");

    const stopTex = createJapaneseStopTextTexture();
    const patchTex = createJapaneseRepairPatchTexture();
    const manholeTex = createJapaneseManholeAtlasTextures();
    const gratingTex = createJapaneseRoadGratingTextures();

    expect(stopTex.colorSpace).toBe(THREE.SRGBColorSpace);
    expect(stopTex.anisotropy).toBe(16);
    expect(patchTex.colorSpace).toBe(THREE.SRGBColorSpace);
    expect(patchTex.anisotropy).toBe(16);
    expect(manholeTex.map.colorSpace).toBe(THREE.SRGBColorSpace);
    expect(manholeTex.bumpMap.colorSpace).toBe(THREE.NoColorSpace);
    expect(manholeTex.map.anisotropy).toBe(16);
    expect(manholeTex.bumpMap.anisotropy).toBe(16);
    expect(gratingTex.map.colorSpace).toBe(THREE.SRGBColorSpace);
    expect(gratingTex.bumpMap.colorSpace).toBe(THREE.NoColorSpace);
    expect(gratingTex.map.anisotropy).toBe(16);

    const markings = new RoadMarkings();

    // 横断歩道ストライプごとに aMarkingWear が付与され、新品均一ではなく個体差があること
    const cwGroup = markings.createCrosswalk(16.0, 20.0, 2);
    const stripeWears: number[] = [];
    cwGroup.traverse((obj) => {
      if (obj instanceof THREE.Mesh && obj.name === "CrosswalkStripe") {
        const attr = obj.geometry.getAttribute("aMarkingWear") as THREE.BufferAttribute | undefined;
        expect(attr).toBeDefined();
        expect(attr!.getZ(0)).toBe(MARKING_WEAR_CATEGORY.crosswalk);
        stripeWears.push(Number(attr!.getX(0).toFixed(4)));
      }
    });
    expect(stripeWears.length).toBeGreaterThanOrEqual(8);
    expect(new Set(stripeWears).size).toBeGreaterThanOrEqual(5);

    // 「止まれ」路面文字が aMarkingWear (category=stopText) とテクスチャ付き共有マテリアルを持つこと
    const stopA = markings.createStopTextRoadMarking(1.75, 10, 0);
    const stopB = markings.createStopTextRoadMarking(-1.75, 42, Math.PI);
    const stopMeshA = stopA.children[0] as THREE.Mesh;
    const stopMeshB = stopB.children[0] as THREE.Mesh;
    expect(stopMeshA.material).toBe(stopMeshB.material);
    const stopAttrA = stopMeshA.geometry.getAttribute("aMarkingWear") as THREE.BufferAttribute;
    const stopAttrB = stopMeshB.geometry.getAttribute("aMarkingWear") as THREE.BufferAttribute;
    expect(stopAttrA.getZ(0)).toBe(MARKING_WEAR_CATEGORY.stopText);
    expect(stopAttrA.getX(0)).not.toBeCloseTo(stopAttrB.getX(0), 4);

    // 白線・黄線・点状/線状点字ブロックのシェーダー注入検証
    const compileMock = (mat: THREE.MeshStandardMaterial) => {
      const shader = {
        uniforms: {} as Record<string, { value: unknown }>,
        vertexShader: "#include <common>\nvoid main() {\n#include <begin_vertex>\n}",
        fragmentShader:
          "#include <common>\nvoid main() {\n#include <color_fragment>\n#include <metalnessmap_fragment>\n#include <normal_fragment_maps>\n#include <emissivemap_fragment>\n}",
      };
      mat.onBeforeCompile(
        shader as unknown as THREE.WebGLProgramParametersWithUniforms,
        {} as unknown as THREE.WebGLRenderer,
      );
      return shader;
    };

    const whiteShader = compileMock(markings.getWhitePaintMaterial());
    const guidanceShader = compileMock(markings.getBrailleGuidanceMaterial());
    expect(whiteShader.vertexShader).toContain("attribute vec4 aMarkingWear");
    expect(whiteShader.fragmentShader).toContain("peelAmount");
    expect(whiteShader.fragmentShader).toContain("fadedTarget");
    expect(whiteShader.uniforms.uMarkingWearQuality).toBe(
      SHARED_ROAD_WEATHERING_UNIFORMS.uMarkingWearQuality,
    );
    expect(guidanceShader.uniforms.uMarkingVariant.value).toBe(3);
    expect(guidanceShader.fragmentShader).toContain("ribProfileX");

    stopTex.dispose();
    patchTex.dispose();
    manholeTex.map.dispose();
    manholeTex.bumpMap.dispose();
    gratingTex.map.dispose();
    gratingTex.bumpMap.dispose();
  });

  it("縁石の 60cm ブロック明度差・面別コントラスト・歩車道境界接地AOおよびマンホール/グレーチング高精細化を保証する", () => {
    const cross = computeRoadCrossSection({
      lanesPerDirection: 2,
      laneWidth: 3.5,
      shoulderWidth: 1.0,
      sidewalkWidth: 3.5,
      curbHeight: 0.15,
      length: 40,
    });
    const frames = buildStraightRoadFrames([-20, 0, 20]);

    // L 型側溝 UV.x が左右とも 0=車道アスファルト側、1=縁石立ち上がり付け根へ統一されていること
    for (const sideSign of [-1, 1] as const) {
      const gutterGeo = buildLGutterRibbonGeometry(frames, sideSign, cross, 0);
      const pos = gutterGeo.getAttribute("position") as THREE.BufferAttribute;
      const uv = gutterGeo.getAttribute("uv") as THREE.BufferAttribute;
      for (let i = 0; i < pos.count; i += 1) {
        const absX = Math.abs(pos.getX(i));
        const u = uv.getX(i);
        if (Math.abs(absX - cross.halfDriveable) < 0.01) {
          expect(u).toBeCloseTo(1, 3);
        } else {
          expect(u).toBeCloseTo(0, 3);
        }
      }

      // 縁石 UV.x が左右とも車道側底面 (absX ≈ halfDriveable, y ≈ 0) で u ≈ 0 になること
      const curbGeo = buildProfiledCurbRibbonGeometry(frames, sideSign, cross, 0);
      const cPos = curbGeo.getAttribute("position") as THREE.BufferAttribute;
      const cUv = curbGeo.getAttribute("uv") as THREE.BufferAttribute;
      let checkedRoadBaseVerts = 0;
      for (let i = 0; i < cPos.count; i += 1) {
        const isRoadsideFoot =
          Math.abs(Math.abs(cPos.getX(i)) - cross.halfDriveable) < 0.01 &&
          Math.abs(cPos.getY(i)) < 0.01 &&
          cUv.getX(i) <= 0.05;
        if (isRoadsideFoot) {
          checkedRoadBaseVerts += 1;
        }
      }
      expect(checkedRoadBaseVerts).toBeGreaterThanOrEqual(4);
    }

    // SidewalkMaterialLibrary の縁石・L型側溝シェーダーに J2 明度差・接地AO が注入され PR5 UV ブレンドも維持されること
    const swLib = new SidewalkMaterialLibrary();
    const curbMat = swLib.getCurbMaterial();
    const gutterMat = swLib.getLGutterMaterial();

    const compileCurb = (mat: THREE.MeshStandardMaterial) => {
      const shader = {
        uniforms: {} as Record<string, { value: unknown }>,
        vertexShader: "#include <common>\nvoid main() {\n#include <begin_vertex>\n}",
        fragmentShader:
          "#include <common>\nvoid main() {\n#include <color_fragment>\n#include <metalnessmap_fragment>\n#include <normal_fragment_maps>\n}",
      };
      mat.onBeforeCompile(
        shader as unknown as THREE.WebGLProgramParametersWithUniforms,
        {} as unknown as THREE.WebGLRenderer,
      );
      return shader;
    };

    const curbShader = compileCurb(curbMat);
    const gutterShader = compileCurb(gutterMat);
    expect(curbShader.uniforms.uCurbSurfaceKind.value).toBe(0);
    expect(gutterShader.uniforms.uCurbSurfaceKind.value).toBe(1);
    expect(curbShader.fragmentShader).toContain("evaluateCurbJapanContrastAndAo");
    expect(curbShader.fragmentShader).toContain("curbMacroUv");
    expect(gutterShader.fragmentShader).toContain("curbCreaseDeep");
    expect(gutterShader.fragmentShader).toContain("asphaltSeamAo");

    // マンホールは単一円形デカール＋段差メッシュ（1 メッシュ）で 4 バリアント・バンプマップ付きであること
    const props = new RoadProps();
    const variants = new Set<number>();
    for (let i = 0; i < 20; i += 1) {
      const mh = props.createManhole(i * 11.3, i * 17.7);
      expect(mh.children.length).toBe(1);
      const mesh = mh.children[0] as THREE.Mesh;
      expect(mesh.userData.roadSurfacePropKind).toBe("manhole");
      const mat = mesh.material as THREE.MeshStandardMaterial;
      expect(mat.map).not.toBeNull();
      expect(mat.bumpMap).not.toBeNull();
      variants.add(mesh.userData.roadSurfacePropVariant as number);
    }
    expect(variants.size).toBeGreaterThanOrEqual(3);

    const grating = props.createGrating(6.2, 14.0);
    expect(grating.userData.roadSurfacePropKind).toBe("grating");
    const gratingMat = grating.material as THREE.MeshStandardMaterial;
    expect(gratingMat.map).not.toBeNull();
    expect(gratingMat.bumpMap).not.toBeNull();
  });

  it("全都市マップで矩形補修パッチ・線状/点状点字ブロック・Instanced マンホール＆グレーチング・止まれ文字がドローコール削減かつ品質プリセット連動で構築されることを保証する", async () => {
    await RAPIER.init();
    const world = new RAPIER.World({ x: 0, y: -9.81, z: 0 });
    const scene = new THREE.Scene();
    const cityMap = new TokyoStationMap(scene, world, RAPIER, { deferGlbLoads: true });

    const summary = cityMap.getRoadSurfaceSummary();
    let stopTextCount = 0;
    let warningTactileCount = 0;
    scene.traverse((obj) => {
      if (obj.name === "StopTextGroup") {
        stopTextCount += 1;
      }
      if (obj.userData?.markingType === "TactilePaving") {
        warningTactileCount += 1;
      }
    });
    expect(summary.repairPatchCount).toBeGreaterThanOrEqual(80);
    expect(summary.repairPatchCount).toBeLessThanOrEqual(4000);
    expect(summary.tactileGuidanceSegmentCount).toBeGreaterThanOrEqual(40);
    expect(summary.tactileGuidanceTotalLengthM).toBeGreaterThanOrEqual(1000);
    expect(summary.tactileJunctionPadCount).toBeGreaterThanOrEqual(80);
    expect(warningTactileCount).toBeGreaterThanOrEqual(100);
    expect(summary.batchedManholeCount).toBeGreaterThanOrEqual(80);
    expect(summary.batchedGratingCount).toBeGreaterThanOrEqual(150);
    expect(summary.surfaceSystemDrawCalls).toBeLessThanOrEqual(8);
    // 既存個別マンホール/グレーチングを InstancedMesh へ統合したことでトータルドローコールは大幅削減されること
    expect(summary.netDrawCallDelta).toBeLessThan(0);

    // 「止まれ」路面文字が細街路網へ複数配置されていること
    expect(stopTextCount).toBeGreaterThanOrEqual(6);

    // 品質プリセット切替（High -> Medium -> Low -> High）と距離カリング非競合
    const patchMesh = scene.getObjectByName("JapaneseRoadRepairPatchesBatch") as THREE.Mesh;
    const guidanceMesh = scene.getObjectByName("SidewalkTactileGuidanceBatch") as THREE.Mesh;
    const junctionDotsMesh = scene.getObjectByName(
      "SidewalkTactileJunctionDotsBatch",
    ) as THREE.Mesh;
    const propsBatch = scene.getObjectByName("RoadSurfacePropsInstancedBatch") as THREE.Group;

    expect(patchMesh).toBeDefined();
    expect(guidanceMesh).toBeDefined();
    expect(junctionDotsMesh).toBeDefined();
    expect(propsBatch).toBeDefined();
    expect(patchMesh.visible).toBe(true);
    expect(guidanceMesh.visible).toBe(true);
    expect(propsBatch.visible).toBe(true);

    cityMap.setGraphicsQuality("medium");
    expect(SHARED_ROAD_WEATHERING_UNIFORMS.uMarkingWearQuality.value).toBe(1.0);
    expect(SHARED_ROAD_WEATHERING_UNIFORMS.uCurbContrastQuality.value).toBe(1.0);
    expect(patchMesh.visible).toBe(true);

    cityMap.setGraphicsQuality("low");
    expect(SHARED_ROAD_WEATHERING_UNIFORMS.uMarkingWearQuality.value).toBe(0.0);
    expect(SHARED_ROAD_WEATHERING_UNIFORMS.uCurbContrastQuality.value).toBe(0.0);
    expect(patchMesh.visible).toBe(false);
    expect(guidanceMesh.visible).toBe(false);
    expect(junctionDotsMesh.visible).toBe(false);
    expect(propsBatch.visible).toBe(false);

    // Low 品質で距離カリングを実行しても品質非表示フラグが尊重されること
    cityMap.updateDistanceCulling(new THREE.Vector3(0, 2, 100), 380, true);
    expect(patchMesh.visible).toBe(false);
    expect(guidanceMesh.visible).toBe(false);

    // 雨天同期が路面標示・補修パッチへ反映されること
    cityMap.updateRainWetness(0.85, 1.5);
    expect(SHARED_ROAD_WEATHERING_UNIFORMS.uRoadMarkingRainWetness.value).toBeCloseTo(0.85, 3);
    const patchMat = patchMesh.material as THREE.MeshStandardMaterial;
    expect(patchMat.roughness).toBeLessThan(0.5);

    cityMap.setGraphicsQuality("high");
    expect(patchMesh.visible).toBe(true);
    expect(guidanceMesh.visible).toBe(true);
    expect(propsBatch.visible).toBe(true);

    cityMap.dispose();
  }, 45_000);
});
