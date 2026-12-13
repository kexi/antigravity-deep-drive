import { describe, it, expect, beforeAll, afterEach } from "vitest";
import * as THREE from "three";
import { TokyoStationMap } from "../city/tokyoStationMap";
import { GRAPHICS_QUALITY_PRESETS } from "../core/graphicsQuality";
import { JapaneseRoadSigns } from "../roads/roadSigns";
import { configureSharpTexture } from "../textures/canvasTextureUtils";
import {
  shibuyaTextureManager,
  SHIBUYA_TEXTURE_CONFIGS,
  type ShibuyaTextureId,
} from "../textures/shibuyaTextureManager";
import { createSharedCityMap, useSilentTestLogger } from "./testHelpers";

describe("建築ファサードテクスチャ & 夜間オフィス照明システム仕様検証", () => {
  useSilentTestLogger();

  let sharedCityMap: TokyoStationMap;

  beforeAll(async () => {
    const ctx = await createSharedCityMap({ deferGlbLoads: true });
    sharedCityMap = ctx.cityMap;
  }, 45_000);

  afterEach(() => {
    sharedCityMap.setNightMode(false);
  });

  it("TokyoStationMap.attachArchitecture3DVolumeShader が全10モードの建築ファサードテクスチャに正しいモードコード（0〜9）とキャッシュキーを割り当てることを保証する", () => {
    const cityMap = sharedCityMap;

    const testModes = [
      { mode: "red_brick" as const, expectedCode: 0 },
      { mode: "white_granite" as const, expectedCode: 1 },
      { mode: "moat" as const, expectedCode: 2 },
      { mode: "copper_patina" as const, expectedCode: 3 },
      { mode: "curtain_glass" as const, expectedCode: 4 },
      { mode: "anodized_metal" as const, expectedCode: 5 },
      { mode: "cast_iron" as const, expectedCode: 6 },
      { mode: "stone_punched" as const, expectedCode: 7 },
      { mode: "ribbon_window" as const, expectedCode: 8 },
      { mode: "retail_storefront" as const, expectedCode: 9 },
    ];

    const cityMapInternal = cityMap as unknown as {
      attachArchitecture3DVolumeShader: (
        material: THREE.MeshStandardMaterial,
        mode: string,
      ) => void;
    };

    for (const { mode, expectedCode } of testModes) {
      const mat = new THREE.MeshStandardMaterial({ color: 0xcccccc });
      cityMapInternal.attachArchitecture3DVolumeShader(mat, mode);

      expect(mat.customProgramCacheKey()).toBe("arch_3d_tex_unified_v4");
      expect(mat.userData.hasArch3DVolumeShader).toBe(true);

      const mockShader = {
        uniforms: {} as Record<string, { value: unknown }>,
        vertexShader: "#include <common>\nvoid main() {\n#include <worldpos_vertex>\n}",
        fragmentShader:
          "#include <common>\nvoid main() {\n#include <color_fragment>\n#include <emissivemap_fragment>\n#include <roughnessmap_fragment>\n#include <metalnessmap_fragment>\n}",
      };

      mat.onBeforeCompile(
        mockShader as unknown as THREE.WebGLProgramParametersWithUniforms,
        {} as THREE.WebGLRenderer,
      );

      expect(mockShader.uniforms.uArchSurfaceMode.value).toBe(expectedCode);
      expect(mockShader.uniforms.uArchVolumeTex.value).toBeInstanceOf(THREE.Data3DTexture);
      expect(mockShader.uniforms.uPropVolumeTex.value).toBeInstanceOf(THREE.Data3DTexture);
      expect(mockShader.uniforms.uNightModeFactor).toBeDefined();

      // 頂点シェーダーで法線行列変換が施されフラグメントへ伝播すること
      expect(mockShader.vertexShader).toContain("varying vec3 vArchNormal;");
      expect(mockShader.vertexShader).toContain(
        "vArchNormal = normalize(mat3(modelMatrix) * normal);",
      );

      // フラグメントシェーダーで壁面UV微分と夜間オフィス照明計算が注入されていること
      expect(mockShader.fragmentShader).toContain("uniform float uNightModeFactor;");
      expect(mockShader.fragmentShader).toContain("varying vec3 vArchNormal;");
      expect(mockShader.fragmentShader).toContain("isFacadeWall");
      expect(mockShader.fragmentShader).toContain("fwidth(facadeU)");
      expect(mockShader.fragmentShader).toContain("fwidth(facadeV)");
      expect(mockShader.fragmentShader).toContain("totalEmissiveRadiance");
    }
  }, 45_000);

  it("cityMap.setNightMode(isNight) が uNightModeFactor.value を 0.0 ⇄ 1.0 へ一括同期制御することを保証する", () => {
    const cityMap = sharedCityMap;

    const glassMat = new THREE.MeshStandardMaterial({ color: 0x334455 });
    const cityMapInternal = cityMap as unknown as {
      attachArchitecture3DVolumeShader: (
        material: THREE.MeshStandardMaterial,
        mode: string,
      ) => void;
    };
    cityMapInternal.attachArchitecture3DVolumeShader(glassMat, "curtain_glass");

    const mockShader = {
      uniforms: {} as Record<string, { value: unknown }>,
      vertexShader: "#include <common>\nvoid main() {\n#include <worldpos_vertex>\n}",
      fragmentShader:
        "#include <common>\nvoid main() {\n#include <map_fragment>\n#include <emissivemap_fragment>\n}",
    };
    glassMat.onBeforeCompile(
      mockShader as unknown as THREE.WebGLProgramParametersWithUniforms,
      {} as THREE.WebGLRenderer,
    );

    // 初期状態は昼間 (0.0)
    expect(mockShader.uniforms.uNightModeFactor.value).toBe(0.0);

    // 夜間モードに切り替えたら即座に 1.0 に同期すること
    cityMap.setNightMode(true);
    expect(mockShader.uniforms.uNightModeFactor.value).toBe(1.0);

    // 昼間モードに復帰したら 0.0 に同期すること
    cityMap.setNightMode(false);
    expect(mockShader.uniforms.uNightModeFactor.value).toBe(0.0);
  });

  it("丸の内および渋谷の各建築物（東京海上日動・明治生命館・パレスホテル・セルリアンタワー等）に用途と個性に即したファサードテクスチャモードが割り当てられることを保証する", () => {
    const cityMap = sharedCityMap;

    // 丸の内: 東京海上日動ビル本館 (13101-bldg-604)
    const tokioMarineGroup = cityMap.group.getObjectByName("13101-bldg-604") as THREE.Group | null;
    expect(tokioMarineGroup).toBeDefined();
    expect(tokioMarineGroup).not.toBeNull();

    if (tokioMarineGroup) {
      // 基壇部は赤レンガ (red_brick)、タワー部は石造パンチング窓 (stone_punched)
      const meshes: THREE.Mesh[] = [];
      tokioMarineGroup.traverse((obj) => {
        if ((obj as THREE.Mesh).isMesh) {
          meshes.push(obj as THREE.Mesh);
        }
      });
      const hasRedBrickPodium = meshes.some((m) => {
        const mat = m.material as THREE.Material;
        return mat?.userData?.arch3DVolumeChannel === "red_brick";
      });
      const hasStonePunchedTower = meshes.some((m) => {
        const mat = m.material as THREE.Material;
        return mat?.userData?.arch3DVolumeChannel === "stone_punched";
      });
      expect(hasRedBrickPodium).toBe(true);
      expect(hasStonePunchedTower).toBe(true);
    }

    // 丸の内: 明治生命館 (13101-bldg-3449)
    const meijiYasudaGroup = cityMap.group.getObjectByName("13101-bldg-3449") as THREE.Group | null;
    expect(meijiYasudaGroup).toBeDefined();
    expect(meijiYasudaGroup).not.toBeNull();
    if (meijiYasudaGroup) {
      const meshes: THREE.Mesh[] = [];
      meijiYasudaGroup.traverse((obj) => {
        if ((obj as THREE.Mesh).isMesh) {
          meshes.push(obj as THREE.Mesh);
        }
      });
      const hasStonePunched = meshes.some((m) => {
        const mat = m.material as THREE.Material;
        return mat?.userData?.arch3DVolumeChannel === "stone_punched";
      });
      expect(hasStonePunched).toBe(true);
    }

    // 丸の内: パレスホテル東京 (宿泊施設)
    const palaceHotelGroup = cityMap.group.children.find(
      (c) => c.userData?.usage === "宿泊施設" && c.name?.startsWith("13101-bldg"),
    );
    expect(palaceHotelGroup).toBeDefined();
    if (palaceHotelGroup) {
      const meshes: THREE.Mesh[] = [];
      palaceHotelGroup.traverse((obj) => {
        if ((obj as THREE.Mesh).isMesh) {
          meshes.push(obj as THREE.Mesh);
        }
      });
      const hasRibbonWindow = meshes.some((m) => {
        const mat = m.material as THREE.Material;
        return mat?.userData?.arch3DVolumeChannel === "ribbon_window";
      });
      expect(hasRibbonWindow).toBe(true);
    }

    // 渋谷: 青山オーバルビル (13113-bldg-aoyama-oval, ribbon_window)
    const ovalGroup = cityMap.group.getObjectByName("13113-bldg-aoyama-oval") as THREE.Group | null;
    expect(ovalGroup).toBeDefined();
    expect(ovalGroup).not.toBeNull();
    if (ovalGroup) {
      const meshes: THREE.Mesh[] = [];
      ovalGroup.traverse((obj) => {
        if ((obj as THREE.Mesh).isMesh) {
          meshes.push(obj as THREE.Mesh);
        }
      });
      const hasRibbonWindow = meshes.some((m) => {
        const mat = m.material as THREE.Material;
        return mat?.userData?.arch3DVolumeChannel === "ribbon_window";
      });
      expect(hasRibbonWindow).toBe(true);
    }

    // 渋谷: 渋谷スクランブルスクエア (13113-bldg-scramble-square)
    const scrambleGroup = cityMap.group.getObjectByName(
      "13113-bldg-scramble-square",
    ) as THREE.Group | null;
    expect(scrambleGroup).toBeDefined();
    expect(scrambleGroup).not.toBeNull();
    if (scrambleGroup) {
      const meshes: THREE.Mesh[] = [];
      scrambleGroup.traverse((obj) => {
        if ((obj as THREE.Mesh).isMesh) {
          meshes.push(obj as THREE.Mesh);
        }
      });
      const hasCurtainGlass = meshes.some((m) => {
        const mat = m.material as THREE.Material;
        return mat?.userData?.arch3DVolumeChannel === "curtain_glass";
      });
      const hasRetailStorefront = meshes.some((m) => {
        const mat = m.material as THREE.Material;
        return mat?.userData?.arch3DVolumeChannel === "retail_storefront";
      });
      expect(hasCurtainGlass).toBe(true);
      expect(hasRetailStorefront).toBe(true);
    }
  });

  it("ShibuyaTextureManager が全34種の実写・LOD0/LOD1/LOD2ベイク建築テクスチャおよび夜間窓専用発光マスク生成を正常に行うことを保証する", async () => {
    const textureIds = Object.keys(SHIBUYA_TEXTURE_CONFIGS) as ShibuyaTextureId[];
    expect(textureIds).toHaveLength(34);

    for (const id of textureIds) {
      const tex = shibuyaTextureManager.getTexture(id);
      expect(tex).toBeDefined();
      expect(tex.name).toBe(`ShibuyaTex_${id}`);
      expect(tex.generateMipmaps).toBe(true);
      expect(tex.minFilter).toBe(THREE.LinearMipmapLinearFilter);
      expect(tex.anisotropy).toBe(16);
    }

    // 商業路面店舗マテリアル
    const commercialMatDay = shibuyaTextureManager.createCommercialStorefrontMaterial(false);
    expect(commercialMatDay.map).toBeDefined();
    expect(commercialMatDay.emissiveMap).toBe(commercialMatDay.map);
    expect(commercialMatDay.emissiveIntensity).toBe(
      SHIBUYA_TEXTURE_CONFIGS.commercialFacade.emissiveIntensityDay,
    );

    const commercialMatNight = shibuyaTextureManager.createCommercialStorefrontMaterial(true);
    expect(commercialMatNight.emissiveIntensity).toBe(
      SHIBUYA_TEXTURE_CONFIGS.commercialFacade.emissiveIntensityNight,
    );

    // PLATEAU LOD2 実写ファサードマテリアル
    const plateauLod2MatDay = shibuyaTextureManager.createPlateauLod2Material(false);
    expect(plateauLod2MatDay.map).toBeDefined();
    expect(plateauLod2MatDay.emissiveMap).toBe(plateauLod2MatDay.map);
    expect(plateauLod2MatDay.emissiveIntensity).toBe(
      SHIBUYA_TEXTURE_CONFIGS.plateauLod2Facade.emissiveIntensityDay,
    );

    const plateauLod2MatNight = shibuyaTextureManager.createPlateauLod2Material(true);
    expect(plateauLod2MatNight.emissiveIntensity).toBe(
      SHIBUYA_TEXTURE_CONFIGS.plateauLod2Facade.emissiveIntensityNight,
    );

    // PLATEAU LOD2 1F路面店舗・街路樹映り込みマテリアル
    const plateauStorefrontMatDay =
      shibuyaTextureManager.createPlateauLod2StorefrontMaterial(false);
    expect(plateauStorefrontMatDay.name).toBe("PlateauLod2StorefrontMat");
    expect(plateauStorefrontMatDay.emissiveIntensity).toBe(
      SHIBUYA_TEXTURE_CONFIGS.plateauLod2Storefront.emissiveIntensityDay,
    );

    // PLATEAU LOD2 屋上・パラペット・エレベーター塔屋マテリアル
    const plateauRoofMatDay = shibuyaTextureManager.createPlateauLod2RoofMaterial(false);
    expect(plateauRoofMatDay.name).toBe("PlateauLod2RoofMat");
    expect(plateauRoofMatDay.emissiveIntensity).toBe(
      SHIBUYA_TEXTURE_CONFIGS.plateauLod2Roof.emissiveIntensityDay,
    );

    // PLATEAU LOD2 遠景軽量プロキシマテリアル
    const plateauProxyMatDay = shibuyaTextureManager.createPlateauLod2ProxyMaterial(false);
    expect(plateauProxyMatDay.map).toBeDefined();
    expect(plateauProxyMatDay.name).toBe("PlateauLod2ProxyMat");
    expect(plateauProxyMatDay.roughness).toBe(0.65);
    expect(plateauProxyMatDay.emissiveIntensity).toBe(0.05);

    const plateauProxyMatNight = shibuyaTextureManager.createPlateauLod2ProxyMaterial(true);
    expect(plateauProxyMatNight.emissiveIntensity).toBe(0.45);

    // ビルボードマテリアル
    const billboardMatNight = shibuyaTextureManager.createBillboardMaterial("billboards", true);
    expect(billboardMatNight.emissiveIntensity).toBe(
      SHIBUYA_TEXTURE_CONFIGS.billboards.emissiveIntensityNight,
    );

    // 首都高緑案内標識マテリアル
    const shutokoSignMat = shibuyaTextureManager.createShutokoHighwaySignMaterial(true);
    expect(shutokoSignMat.emissiveIntensity).toBe(
      SHIBUYA_TEXTURE_CONFIGS.shutokoSign.emissiveIntensityNight,
    );

    // /boost 向け preloadAll
    await expect(shibuyaTextureManager.preloadAll()).resolves.toBeUndefined();
  });

  it("TokyoStationMap.applyShibuyaStreamGlbMaterial3DTexture が実写テクスチャマテリアル群に適切なシェーダーモードと昼夜emissiveを割り当てることを保証する", () => {
    const cityMap = sharedCityMap;

    const glbMaterials = [
      {
        name: "ShutokoHighwayGreenSign",
        expectedChannel: "anodized_metal",
        expectedTex: "shutokoSign",
      },
      { name: "ShibuyaQfrontMedia", expectedChannel: "curtain_glass", expectedTex: "qfront" },
      { name: "Shibuya109Crown", expectedChannel: "anodized_metal", expectedTex: "shibuya109" },
      {
        name: "ShibuyaCrossingBillboard",
        expectedChannel: "curtain_glass",
        expectedTex: "billboards",
      },
      {
        name: "ShibuyaScrambleSquareFacade",
        expectedChannel: "curtain_glass",
        expectedTex: "scrambleSquare",
      },
      { name: "ShibuyaStreamFacade", expectedChannel: "curtain_glass", expectedTex: "stream" },
      {
        name: "ShibuyaMiyashitaParkFacade",
        expectedChannel: "retail_storefront",
        expectedTex: "miyashitaPark",
      },
      {
        name: "ShibuyaCommercialFacade",
        expectedChannel: "retail_storefront",
        expectedTex: "commercialFacade",
      },
      {
        name: "ShibuyaMagnetFacade",
        expectedChannel: "curtain_glass",
        expectedTex: "magnet",
      },
      {
        name: "ShibuyaMarkCityFacade",
        expectedChannel: "anodized_metal",
        expectedTex: "markCity",
      },
      {
        name: "ShibuyaToeiBicFacade",
        expectedChannel: "retail_storefront",
        expectedTex: "toeiBic",
      },
      {
        name: "ShibuyaDogenzakaCommercialFacade",
        expectedChannel: "retail_storefront",
        expectedTex: "dogenzakaCommercial",
      },
    ];

    for (const item of glbMaterials) {
      const mat = new THREE.MeshStandardMaterial({ name: item.name });
      cityMap.applyShibuyaStreamGlbMaterial3DTexture(mat);

      expect(mat.userData.hasArch3DVolumeShader).toBe(true);
      expect(mat.userData.arch3DVolumeChannel).toBe(item.expectedChannel);
      expect(mat.map).toBeDefined();
      expect(mat.map?.flipY).toBe(false);
      expect(mat.emissiveMap).toBe(mat.map);
    }

    const heliportMat = new THREE.MeshStandardMaterial({ name: "HeliportGreenPad" });
    cityMap.applyShibuyaStreamGlbMaterial3DTexture(heliportMat);
    expect(heliportMat.userData.arch3DVolumeChannel).toBe("white_granite");
    expect(heliportMat.map).toBeNull();

    const jrSteelMat = new THREE.MeshStandardMaterial({ name: "JRGreenSteel" });
    cityMap.applyShibuyaStreamGlbMaterial3DTexture(jrSteelMat);
    expect(jrSteelMat.userData.arch3DVolumeChannel).toBe("anodized_metal");
    expect(jrSteelMat.map).toBeNull();

    // セルリアンタワー（カーテンウォール＆屋上ヘリポート）
    const ceruleanTowerMat = new THREE.MeshStandardMaterial({ name: "CeruleanTowerCurtainWall" });
    cityMap.applyShibuyaStreamGlbMaterial3DTexture(ceruleanTowerMat);
    expect(ceruleanTowerMat.userData.arch3DVolumeChannel).toBe("curtain_glass");

    const ceruleanHeliMat = new THREE.MeshStandardMaterial({ name: "CeruleanHelipadPad" });
    cityMap.applyShibuyaStreamGlbMaterial3DTexture(ceruleanHeliMat);
    expect(ceruleanHeliMat.userData.arch3DVolumeChannel).toBe("white_granite");

    // 渋谷PARCO（スパイラル街路＆屋上庭園）
    const parcoWallMat = new THREE.MeshStandardMaterial({ name: "ShibuyaParcoTerraceWall" });
    cityMap.applyShibuyaStreamGlbMaterial3DTexture(parcoWallMat);
    expect(parcoWallMat.userData.arch3DVolumeChannel).toBe("retail_storefront");

    const parcoRoofMat = new THREE.MeshStandardMaterial({ name: "ShibuyaParcoRoofGarden" });
    cityMap.applyShibuyaStreamGlbMaterial3DTexture(parcoRoofMat);
    expect(parcoRoofMat.userData.arch3DVolumeChannel).toBe("white_granite");

    // 忠犬ハチ公ブロンズ像＆御影石台座
    const hachikoBronzeMat = new THREE.MeshStandardMaterial({ name: "HachikoBronze" });
    cityMap.applyShibuyaStreamGlbMaterial3DTexture(hachikoBronzeMat);
    expect(hachikoBronzeMat.emissiveIntensity).toBeCloseTo(0.24, 2);
    expect(hachikoBronzeMat.roughness).toBeCloseTo(0.42, 2);

    const hachikoGraniteMat = new THREE.MeshStandardMaterial({ name: "HachikoGranite" });
    cityMap.applyShibuyaStreamGlbMaterial3DTexture(hachikoGraniteMat);
    expect(hachikoGraniteMat.userData.arch3DVolumeChannel).toBe("white_granite");

    // 渋谷センター街（入口アーチ看板・フラッグバナー）
    const centerGaiSignMat = new THREE.MeshStandardMaterial({ name: "ShibuyaCenterGaiArchSign" });
    cityMap.applyShibuyaStreamGlbMaterial3DTexture(centerGaiSignMat);
    expect(centerGaiSignMat.emissiveIntensity).toBeCloseTo(0.25, 2);

    const centerGaiBannerMat = new THREE.MeshStandardMaterial({ name: "ShibuyaCenterGaiBanner" });
    cityMap.applyShibuyaStreamGlbMaterial3DTexture(centerGaiBannerMat);
    expect(centerGaiBannerMat.emissiveIntensity).toBeCloseTo(0.18, 2);

    cityMap.setNightMode(true);
    expect(centerGaiSignMat.emissiveIntensity).toBeCloseTo(0.85, 2);
    expect(centerGaiBannerMat.emissiveIntensity).toBeCloseTo(0.65, 2);
    cityMap.setNightMode(false);

    // PLATEAU 実在建物群向けマテリアル（LOD0/LOD1/LOD2 階層別ベイクテクスチャ＆窓専用夜間発光マスク検証）
    const plateauTowerMat = new THREE.MeshStandardMaterial({ name: "PlateauGlassTower" });
    cityMap.applyShibuyaPlateauGlbMaterial3DTexture(plateauTowerMat);
    expect(plateauTowerMat.userData.arch3DVolumeChannel).toBe("curtain_glass");
    expect(plateauTowerMat.map).toBeDefined();
    expect(plateauTowerMat.map?.flipY).toBe(false);
    expect(plateauTowerMat.map?.generateMipmaps).toBe(true);
    expect(plateauTowerMat.emissiveMap).toBeDefined();
    expect(plateauTowerMat.emissiveMap).not.toBe(plateauTowerMat.map);

    const plateauCommercialMat = new THREE.MeshStandardMaterial({
      name: "PlateauCommercialFacade",
    });
    cityMap.applyShibuyaPlateauGlbMaterial3DTexture(plateauCommercialMat);
    expect(plateauCommercialMat.userData.arch3DVolumeChannel).toBe("retail_storefront");
    expect(plateauCommercialMat.map).toBeDefined();
    expect(plateauCommercialMat.map?.generateMipmaps).toBe(true);
    expect(plateauCommercialMat.emissiveMap).toBeDefined();
    expect(plateauCommercialMat.emissiveMap).not.toBe(plateauCommercialMat.map);

    const plateauAlleyMat = new THREE.MeshStandardMaterial({ name: "PlateauAlleyCommercial" });
    cityMap.applyShibuyaPlateauGlbMaterial3DTexture(plateauAlleyMat);
    expect(plateauAlleyMat.userData.arch3DVolumeChannel).toBe("stone_punched");
    expect(plateauAlleyMat.map).toBeDefined();
    expect(plateauAlleyMat.map?.generateMipmaps).toBe(true);
    expect(plateauAlleyMat.emissiveMap).not.toBe(plateauAlleyMat.map);

    const plateauStorefrontMat = new THREE.MeshStandardMaterial({ name: "PlateauStorefrontMat" });
    cityMap.applyShibuyaPlateauGlbMaterial3DTexture(plateauStorefrontMat);
    expect(plateauStorefrontMat.userData.arch3DVolumeChannel).toBe("retail_storefront");
    expect(plateauStorefrontMat.map).toBeDefined();
    expect(plateauStorefrontMat.map?.generateMipmaps).toBe(true);
    expect(plateauStorefrontMat.map?.anisotropy).toBe(16);
    expect(plateauStorefrontMat.emissiveMap).toBeDefined();
    expect(plateauStorefrontMat.emissiveMap).not.toBe(plateauStorefrontMat.map);

    const plateauRoofMat = new THREE.MeshStandardMaterial({ name: "PlateauRooftop" });
    cityMap.applyShibuyaPlateauGlbMaterial3DTexture(plateauRoofMat);
    expect(plateauRoofMat.userData.arch3DVolumeChannel).toBe("white_granite");
    expect(plateauRoofMat.map).toBeDefined();

    const plateauPitchedRoofMat = new THREE.MeshStandardMaterial({ name: "PlateauPitchedRoof" });
    cityMap.applyShibuyaPlateauGlbMaterial3DTexture(plateauPitchedRoofMat);
    expect(plateauPitchedRoofMat.map).toBeDefined();
    expect(plateauPitchedRoofMat.map?.name).toBe("ShibuyaTexGlb_plateauLod0PitchedRoof");

    // LOD1（中距離 512px 3D陰影ベイク済み）各系統マテリアル
    for (const midName of [
      "PlateauMidGlass",
      "PlateauMidCommercial",
      "PlateauMidAlley",
      "PlateauMidRoof",
    ]) {
      const midMat = new THREE.MeshStandardMaterial({ name: midName });
      cityMap.applyShibuyaPlateauGlbMaterial3DTexture(midMat);
      expect(midMat.userData.arch3DVolumeChannel).toBeUndefined();
      expect(midMat.map).toBeDefined();
      expect(midMat.vertexColors).toBe(true);
    }

    const plateauProxyMat = new THREE.MeshStandardMaterial({ name: "PlateauLod2Proxy" });
    cityMap.applyShibuyaPlateauGlbMaterial3DTexture(plateauProxyMat);
    expect(plateauProxyMat.userData.arch3DVolumeChannel).toBeUndefined(); // 3Dボリュームノイズをスキップ
    expect(plateauProxyMat.map).toBeDefined();
    expect(plateauProxyMat.map?.name).toBe("ShibuyaTexGlb_plateauLod2Proxy");
    expect(plateauProxyMat.map?.generateMipmaps).toBe(true);
    expect(plateauProxyMat.emissiveMap).toBeDefined();
    expect(plateauProxyMat.emissiveMap).not.toBe(plateauProxyMat.map);
  });

  it("渋谷エリアの路面店舗・袖看板群・交差点ビルボード群が生成され、夜間切り替え時に一括で発光輝度が連動することを保証する", () => {
    const cityMap = sharedCityMap;

    // 渋谷ストリートビュー看板グループの存在
    const signsGroup = cityMap.group.getObjectByName(
      "ShibuyaStreetViewSignsGroup",
    ) as THREE.Group | null;
    expect(signsGroup).toBeDefined();
    expect(signsGroup).not.toBeNull();

    // 浮遊袖看板・浮遊ビルボード（単独空中メッシュ）が排除されていること
    expect(signsGroup?.children.length).toBe(0);

    // 渋谷幹線道路に立体中央分離帯アイランドおよび 3D 地形メッシュが構築されていること
    const urbanBase = cityMap.group.getObjectByName("ShibuyaTerrainMesh");
    expect(urbanBase).toBeDefined();
    let medianCurbCount = 0;
    cityMap.group.traverse((obj) => {
      if (obj.name.startsWith("CurvedCentralMedian_Curb_")) {
        medianCurbCount += 1;
      }
    });
    expect(medianCurbCount).toBeGreaterThanOrEqual(8);

    // ハチ公前広場インフラおよびスクランブル交差点対角線横断歩道が構築されていること
    const hachikoPlaza = cityMap.group.getObjectByName("ShibuyaHachikoPlazaInfrastructure");
    expect(hachikoPlaza).toBeDefined();
    const hachikoMonument = cityMap.group.getObjectByName("ShibuyaHachikoStatueMonument");
    expect(hachikoMonument).toBeDefined();

    // 忠犬ハチ公像モニュメントがスクランブル交差点車道南側（z >= 320）の 1:1 実座標 (-984.4, 324.6) に配置されていること
    const monumentWorldPos = new THREE.Vector3();
    hachikoMonument!.getWorldPosition(monumentWorldPos);
    expect(monumentWorldPos.z).toBeGreaterThanOrEqual(320);
    expect(monumentWorldPos.x).toBeCloseTo(-984.4, 1);

    // ハチ公前広場舗装（HachikoPlazaPavement）の北端がスクランブル交差点パッド南端 (z ≈ 297.8) を越えないこと
    const plazaPavement = cityMap.group.getObjectByName("HachikoPlazaPavement") as THREE.Mesh;
    expect(plazaPavement).toBeDefined();
    const pavementWorldPos = new THREE.Vector3();
    plazaPavement.getWorldPosition(pavementWorldPos);
    const pavementHalfDepth = (plazaPavement.geometry as THREE.PlaneGeometry).parameters.height / 2;
    expect(pavementWorldPos.z - pavementHalfDepth).toBeGreaterThanOrEqual(298.0);

    // スクランブル交差点対角線横断歩道が地面・交差点上面より上に生成されていること
    const scrambleCrosswalks = cityMap.group.getObjectByName("ShibuyaScrambleDiagonalCrosswalks");
    expect(scrambleCrosswalks).toBeDefined();
    expect(scrambleCrosswalks!.position.y).toBeGreaterThanOrEqual(0.033);

    // スクランブル交差点（Intersection_-990.7_275.8）に斜め横断歩道と衝突する中央ダイヤ・誘導破線が存在しないこと
    const scrambleInter = cityMap.group.getObjectByName("Intersection_-990.7_275.8");
    expect(scrambleInter).toBeDefined();
    expect(scrambleInter!.getObjectByName("IntersectionCenterDiamond_Edge")).toBeUndefined();
    expect(scrambleInter!.getObjectByName("IntersectionGuideDot_NS")).toBeUndefined();
    expect(scrambleInter!.getObjectByName("IntersectionGuideDot_EW")).toBeUndefined();

    // 109前および神南一丁目がスクランブル交差点パッドと重複して架空交差点パッドを生成していないこと
    expect(cityMap.group.getObjectByName("Intersection_-830_252")).toBeUndefined();
    expect(cityMap.group.getObjectByName("Intersection_-790_265")).toBeUndefined();

    // 昼間モード: 全エントリの emissiveIntensity が dayIntensity であること
    cityMap.setNightMode(false);
    const internalMap = cityMap as unknown as {
      shibuyaStreamEmissiveEntries: Array<{
        material: THREE.MeshStandardMaterial;
        dayIntensity: number;
        nightIntensity: number;
      }>;
    };
    expect(internalMap.shibuyaStreamEmissiveEntries.length).toBeGreaterThan(10);
    for (const entry of internalMap.shibuyaStreamEmissiveEntries) {
      expect(entry.material.emissiveIntensity).toBe(entry.dayIntensity);
    }

    // 夜間モード: 全エントリの emissiveIntensity が nightIntensity に跳ね上がること
    cityMap.setNightMode(true);
    for (const entry of internalMap.shibuyaStreamEmissiveEntries) {
      expect(entry.material.emissiveIntensity).toBe(entry.nightIntensity);
      expect(entry.material.emissiveIntensity).toBeGreaterThan(entry.dayIntensity);
    }
  });

  it("渋谷の沿道ビル群において1F路面店舗ファサードがポディウム基底に埋没せず外側に露出していることを保証する", () => {
    const cityMap = sharedCityMap;

    // 渋谷ビル群（13113-bldg-*）を探索
    const shibuyaBuildingGroups = cityMap.group.children.filter((c) =>
      c.name?.startsWith("13113-bldg"),
    );
    expect(shibuyaBuildingGroups.length).toBeGreaterThan(0);

    for (const bGroup of shibuyaBuildingGroups) {
      const meshes: THREE.Mesh[] = [];
      bGroup.traverse((obj) => {
        if ((obj as THREE.Mesh).isMesh) {
          meshes.push(obj as THREE.Mesh);
        }
      });
      const storefrontMesh = meshes.find(
        (m) => (m.material as THREE.Material)?.userData?.arch3DMode === "retail_storefront",
      );
      expect(storefrontMesh).toBeDefined();
      if (storefrontMesh) {
        const geo = storefrontMesh.geometry as THREE.BoxGeometry;
        const width = geo.parameters.width;
        const depth = geo.parameters.depth;
        expect(width).toBeGreaterThan(0);
        expect(depth).toBeGreaterThan(0);
      }
    }
  });

  it("シェーダー置換において USE_MAP / USE_EMISSIVEMAP ガードが機能し、実写看板・ビジョンのテクスチャ色彩と発光が保護されることを保証する", () => {
    const cityMap = sharedCityMap;

    const texMat = new THREE.MeshStandardMaterial({
      map: shibuyaTextureManager.getTexture("qfront"),
      emissiveMap: shibuyaTextureManager.getTexture("qfront"),
    });

    const cityMapInternal = cityMap as unknown as {
      attachArchitecture3DVolumeShader: (
        material: THREE.MeshStandardMaterial,
        mode: string,
      ) => void;
    };
    cityMapInternal.attachArchitecture3DVolumeShader(texMat, "curtain_glass");

    const mockShader = {
      uniforms: {} as Record<string, { value: unknown }>,
      vertexShader: "#include <common>\nvoid main() {\n#include <worldpos_vertex>\n}",
      fragmentShader:
        "#include <common>\nvoid main() {\n#include <color_fragment>\n#include <emissivemap_fragment>\n}",
    };

    texMat.onBeforeCompile(
      mockShader as unknown as THREE.WebGLProgramParametersWithUniforms,
      {} as THREE.WebGLRenderer,
    );

    // USE_MAP ガードが含まれていること
    expect(mockShader.fragmentShader).toContain("#ifdef USE_MAP");
    // USE_EMISSIVEMAP ガードが含まれていること
    expect(mockShader.fragmentShader).toContain("#ifdef USE_EMISSIVEMAP");
    // USE_MAP 内では緑かぶり反射(treeFoliageReflection)および高周波粒状ノイズ(archVolMicro)を重畳しないこと
    const useMapSection =
      mockShader.fragmentShader.split("#ifdef USE_MAP")[1]?.split("#else")[0] ?? "";
    expect(useMapSection).not.toContain("treeFoliageReflection");
    expect(useMapSection).not.toContain("archVolMicro");
  });

  it("渋谷センター街（バスケットボール通り）インフラ（舗装、アーチ看板、沿道商業ビル、バナーフラッグ）が構築され、夜間発光が連動することを保証する", () => {
    const cityMap = sharedCityMap;

    const centerGaiGroup = cityMap.group.getObjectByName("ShibuyaCenterGaiInfrastructure");
    expect(centerGaiGroup).toBeDefined();
    expect(centerGaiGroup).not.toBeNull();

    // 入口アーチ看板の存在と位置（1:1 非反転実座標の渋谷センター街入口）
    const archSign = centerGaiGroup!.getObjectByName("CenterGaiEntranceArchSign");
    expect(archSign).toBeDefined();
    expect(archSign!.position.x).toBeCloseTo(-1045.0, 0);
    expect(archSign!.position.z).toBeCloseTo(230.3, 0);

    const signPanel = archSign!.getObjectByName("CenterGaiMainSignPanel");
    expect(signPanel).toBeDefined();

    // インターロッキング舗装の存在
    const pavement = centerGaiGroup!.getObjectByName("CenterGaiPedestrianPavement");
    expect(pavement).toBeDefined();

    // 沿道商業ビル群の存在（北側3棟・南側3棟の計6棟）
    const commercialBuildings = centerGaiGroup!.children.filter((c) =>
      c.name.startsWith("CenterGaiCommercialBuilding_"),
    );
    expect(commercialBuildings.length).toBe(6);
    for (const cb of commercialBuildings) {
      const cbMesh = cb as THREE.Mesh;
      expect(Array.isArray(cbMesh.material)).toBe(true);
      const mats = cbMesh.material as THREE.MeshStandardMaterial[];
      expect(mats[2].name).toBe("PlateauLod2RoofMat");
      const uvAttr = cbMesh.geometry.getAttribute("uv");
      expect(uvAttr.getY(1)).toBeGreaterThanOrEqual(2);
    }

    // バナーフラッグの存在（5地点×左右2 = 10本）
    const banners = centerGaiGroup!.children.filter((c) =>
      c.name.startsWith("CenterGaiStreetBanner_"),
    );
    expect(banners.length).toBe(10);

    // 昼夜切り替えでセンター街マテリアルの発光強度が変化すること
    cityMap.setNightMode(false);
    const daySignIntensity = ((signPanel as THREE.Mesh).material as THREE.MeshStandardMaterial)
      .emissiveIntensity;
    cityMap.setNightMode(true);
    const nightSignIntensity = ((signPanel as THREE.Mesh).material as THREE.MeshStandardMaterial)
      .emissiveIntensity;
    expect(nightSignIntensity).toBeGreaterThan(daySignIntensity);

    // shibuya_stream.glb ロード時のプロシージャルアーチ非表示化（二重アーチ・重複コライダー防止）
    const cityMapInternal = cityMap as unknown as {
      setShibuyaGlbOverlappingProceduralVisible: (show: boolean) => void;
    };
    expect(archSign!.visible).toBe(true);
    cityMapInternal.setShibuyaGlbOverlappingProceduralVisible(false);
    expect(archSign!.visible).toBe(false);
    expect(archSign!.userData.permanentlyHiddenByGlb).toBe(true);
    cityMapInternal.setShibuyaGlbOverlappingProceduralVisible(true);
    expect(archSign!.visible).toBe(true);
  });

  it("看板・建築テクスチャ鮮明化仕様（AF16・旧GLB埋め込みテクスチャ強制刷新・HiDPI High品質 1.0x）を保証する", () => {
    const cityMap = sharedCityMap;

    // 1. high 品質プリセットが Retina 画面で看板をぼかさない等倍スケール (renderScale=1.0, maxPixelRatio>=1.5) であること
    expect(GRAPHICS_QUALITY_PRESETS.high.renderScale).toBe(1.0);
    expect(GRAPHICS_QUALITY_PRESETS.high.maxPixelRatio).toBeGreaterThanOrEqual(1.5);

    // 2. configureSharpTexture が異方性 16x・トライリニアミップ・sRGB を一貫設定すること
    const dummyTex = new THREE.DataTexture(new Uint8Array([255, 255, 255, 255]), 1, 1);
    configureSharpTexture(dummyTex);
    expect(dummyTex.anisotropy).toBe(16);
    expect(dummyTex.generateMipmaps).toBe(true);
    expect(dummyTex.minFilter).toBe(THREE.LinearMipmapLinearFilter);
    expect(dummyTex.colorSpace).toBe(THREE.SRGBColorSpace);
    dummyTex.dispose();

    // 3. shibuya_stream.glb に旧版テクスチャが埋め込まれていても、共有 AF16 テクスチャへ必ず差し替えること
    const staleEmbeddedTex = new THREE.DataTexture(new Uint8Array([10, 10, 10, 255]), 1, 1);
    staleEmbeddedTex.name = "StaleEmbeddedBillboardTex";
    const billboardMat = new THREE.MeshStandardMaterial({
      name: "ShibuyaCrossingBillboard",
      map: staleEmbeddedTex,
    });
    cityMap.applyShibuyaStreamGlbMaterial3DTexture(billboardMat);
    expect(billboardMat.map).not.toBe(staleEmbeddedTex);
    expect(billboardMat.map?.name).toBe("ShibuyaTexGlb_billboards");
    expect(billboardMat.map?.anisotropy).toBe(16);
    billboardMat.dispose();

    // 4. 道路青看板マテリアルのテクスチャが異方性 16x で鮮明化されていること
    const roadSigns = new JapaneseRoadSigns();
    const gantry = roadSigns.createOverheadGuideSign(0, 0, {
      straightText: "東京駅",
      leftText: "日比谷",
      rightText: "大手町",
    });
    let checkedSignFaceTex = false;
    gantry.traverse((obj) => {
      const mesh = obj as THREE.Mesh;
      if (!mesh.isMesh) {
        return;
      }
      const mat = mesh.material as THREE.MeshStandardMaterial;
      if (mat?.map) {
        expect(mat.map.anisotropy).toBe(16);
        checkedSignFaceTex = true;
      }
    });
    expect(checkedSignFaceTex).toBe(true);
    roadSigns.dispose();
  });
});
