import * as THREE from "three";
import { afterEach, beforeAll, describe, expect, it } from "vitest";
import {
  EXCLUDED_ROOFTOP_LANDMARK_IDS,
  extractFlatRooftopPadsFromGlb,
  isEligibleRooftopBuilding,
  JapaneseRooftopPropsSystem,
} from "../city/japaneseRooftopPropsSystem";
import {
  applyStreetTreeVariationToObject,
  DEFAULT_STREET_TREE_VARIATION_SEED,
  resolveStreetTreeVariation,
} from "../city/streetTreeVariation";
import { TokyoStationMap } from "../city/tokyoStationMap";
import {
  DEFAULT_JAPANESE_STREET_PROPS_SEED,
  JapaneseStreetPropsSystem,
  resolveStreetPropDistrictStyle,
} from "../roads/japaneseStreetPropsSystem";
import { GinkgoFoliageMaterial } from "../shaders/treeShader";
import {
  BUS_STOP_PANEL_DEFS,
  getSharedJapaneseStreetPropTextures,
  ROAD_SIGN_ATLAS_DEFS,
  VENDING_MACHINE_VARIANT_DEFS,
} from "../textures/japaneseStreetPropTextures";
import { WeatherSystem } from "../weather/weatherSystem";
import { createSharedCityMap, useSilentTestLogger } from "./testHelpers";

describe("日本の街並み J4「街路プロップ密度と屋上」仕様検証", () => {
  useSilentTestLogger();

  let sharedCityMap: TokyoStationMap;
  let sharedScene: THREE.Scene;

  beforeAll(async () => {
    const ctx = await createSharedCityMap({ deferGlbLoads: true });
    sharedCityMap = ctx.cityMap;
    sharedScene = ctx.scene;
  }, 45_000);

  afterEach(() => {
    sharedCityMap.setNightMode(false);
    sharedCityMap.setGraphicsQuality("high");
    sharedCityMap.rooftopPropsSystem.setDistrictSuppression("test_suppression", null);
  });

  it("プロシージャル街路プロップアトラステクスチャ群が sRGB・異方性フィルタ付きで生成され、全バリエーション定義が揃うことを保証する", () => {
    const bundle = getSharedJapaneseStreetPropTextures();
    expect(VENDING_MACHINE_VARIANT_DEFS.length).toBe(4);
    expect(ROAD_SIGN_ATLAS_DEFS.length).toBe(8);
    expect(BUS_STOP_PANEL_DEFS.length).toBe(4);

    for (const tex of [
      bundle.vendingDisplayAtlas,
      bundle.roadSignAtlas,
      bundle.busStopPanelAtlas,
    ]) {
      expect(tex.colorSpace).toBe(THREE.SRGBColorSpace);
      expect(tex.anisotropy).toBeGreaterThanOrEqual(4);
    }
  });

  it("日本固有プロップ（自販機・ガードパイプ・道路標識・バス停）が既存道路・エリア情報に沿って高密度・多バリエーション配置され、車道侵入ゼロと歩道上配置を満たすことを保証する", () => {
    const summary = sharedCityMap.getStreetPropsSummary();
    const placements = sharedCityMap.streetPropsSystem.getPlacements();
    const swSys = sharedCityMap.getRoadInfrastructure().sidewalks;

    expect(summary.seed).toBe(DEFAULT_JAPANESE_STREET_PROPS_SEED);
    expect(summary.vendingMachineCount).toBeGreaterThanOrEqual(20);
    expect(summary.vendingRecycleBinCount).toBeGreaterThan(0);
    expect(summary.guardrailModuleCount).toBeGreaterThanOrEqual(40);
    expect(summary.roadSignCount).toBeGreaterThanOrEqual(20);
    expect(summary.busShelterCount + summary.busStopPoleCount).toBeGreaterThanOrEqual(8);

    // 複数バリエーションが実際に使い分けられていること
    expect(Object.keys(summary.vendingVariantBreakdown).length).toBeGreaterThanOrEqual(3);
    expect(Object.keys(summary.guardrailVariantBreakdown).length).toBeGreaterThanOrEqual(2);
    expect(Object.keys(summary.roadSignVariantBreakdown).length).toBeGreaterThanOrEqual(4);
    expect(Object.keys(summary.busStopBrandBreakdown).length).toBeGreaterThanOrEqual(2);

    // ドローコール上限（InstancedMesh 集約により最大 10 ドローコール）
    expect(summary.totalDrawCalls).toBeLessThanOrEqual(10);
    expect(summary.visibleDrawCalls).toBe(summary.totalDrawCalls);

    // エリア差ポリシー検証（渋谷商業は丸の内格式より自販機高密、皇居お堀沿いは自販機なし）
    const shibuyaPolicy = resolveStreetPropDistrictStyle(-950, 260, "shibuya_brick");
    const marunouchiPolicy = resolveStreetPropDistrictStyle(80, 90, "marunouchi_granite");
    const moatPolicy = resolveStreetPropDistrictStyle(0, 380, "imperial_moat");
    expect(shibuyaPolicy.policy.vendingSpacingMeters).toBeLessThan(
      marunouchiPolicy.policy.vendingSpacingMeters,
    );
    expect(moatPolicy.policy.allowVending).toBe(false);

    // 皇居お堀沿いには自販機が配置されていないこと
    const moatVending = placements.filter(
      (p) => p.category === "vending_machine" && p.districtStyle === "imperial_moat",
    );
    expect(moatVending.length).toBe(0);

    // 全プロップが歩道上にあり、車道へ侵入していないこと
    for (let i = 0; i < placements.length; i += 1) {
      const p = placements[i]!;
      expect(Number.isFinite(p.x) && Number.isFinite(p.y) && Number.isFinite(p.z)).toBe(true);
      expect(
        swSys.isPointOnSidewalk(p.x, p.z),
        `Prop ${p.category}@(${p.x.toFixed(1)}, ${p.z.toFixed(1)}) is outside sidewalk`,
      ).toBe(true);
      expect(
        sharedCityMap.isPointOnDrivableRoad(p.x, p.z, 0.25),
        `Prop ${p.category}@(${p.x.toFixed(1)}, ${p.z.toFixed(1)}) encroaches carriageway`,
      ).toBe(false);
    }

    // シーン内 PointLight / SpotLight が増えていないこと
    let dynamicLights = 0;
    sharedCityMap.streetPropsSystem.group.traverse((obj) => {
      if ((obj as THREE.PointLight).isPointLight || (obj as THREE.SpotLight).isSpotLight) {
        dynamicLights += 1;
      }
    });
    expect(dynamicLights).toBe(0);
  });

  it("自販機発光面・バス停電照パネルが時間帯×天候システムと連動し、品質プリセット（High/Medium/Low）でペア整合を保ちながらドローコールを段階削減することを保証する", () => {
    const weather = new WeatherSystem(new THREE.Scene());

    weather.setEnvironment("day", "clear");
    sharedCityMap.updateRainWetness(weather.wetness, 1.0, weather.getPuddleEnvironmentParams());
    expect(sharedCityMap.streetPropsSystem.getWindowLightFactor()).toBe(0.0);

    const vendingDisplay = sharedCityMap.streetPropsSystem.group.getObjectByName(
      "J4VendingMachineDisplays",
    ) as THREE.InstancedMesh | undefined;
    expect(vendingDisplay).toBeDefined();
    const dayEmissive = (vendingDisplay!.material as THREE.MeshStandardMaterial).emissiveIntensity;

    weather.setEnvironment("sunset", "clear");
    sharedCityMap.updateRainWetness(weather.wetness, 2.0, weather.getPuddleEnvironmentParams());
    const sunsetEmissive = (vendingDisplay!.material as THREE.MeshStandardMaterial)
      .emissiveIntensity;

    weather.setEnvironment("night", "rain");
    sharedCityMap.updateRainWetness(weather.wetness, 3.0, weather.getPuddleEnvironmentParams());
    const nightEmissive = (vendingDisplay!.material as THREE.MeshStandardMaterial)
      .emissiveIntensity;

    // 昼間も控えめな陳列照明を持ち、夕景→夜間で単調増加すること
    expect(dayEmissive).toBeGreaterThan(0.1);
    expect(sunsetEmissive).toBeGreaterThan(dayEmissive);
    expect(nightEmissive).toBeGreaterThan(sunsetEmissive);
    expect(nightEmissive).toBeGreaterThanOrEqual(1.4);

    weather.dispose();

    // 品質プリセット切替とペア表示整合性検証
    const highSummary = sharedCityMap.getStreetPropsSummary();
    sharedCityMap.setGraphicsQuality("medium");
    const medSummary = sharedCityMap.getStreetPropsSummary();
    expect(medSummary.visibleDrawCalls).toBeLessThan(highSummary.visibleDrawCalls);
    expect(medSummary.visibleDrawCalls).toBeGreaterThan(0);

    sharedCityMap.setGraphicsQuality("low");
    const lowSummary = sharedCityMap.getStreetPropsSummary();
    expect(lowSummary.visibleDrawCalls).toBeLessThanOrEqual(3);
    expect(lowSummary.visibleDrawCalls).toBeGreaterThan(0);

    // 距離カリング実行後も品質 Low で非表示のバケットが再表示されないこと
    sharedCityMap.updateDistanceCulling(new THREE.Vector3(-750, 1.5, 480), 380, true);
    const vendingBodies =
      sharedCityMap.streetPropsSystem.group.getObjectByName("J4VendingMachineBodies");
    expect(vendingBodies?.visible).toBe(false);
    expect(vendingDisplay?.visible).toBe(false);

    // High 復帰時にペア一致で再表示されること
    sharedCityMap.setGraphicsQuality("high");
    expect(sharedCityMap.getStreetPropsSummary().visibleDrawCalls).toBe(highSummary.totalDrawCalls);
    expect(vendingBodies?.visible).toBe(true);
    expect(vendingDisplay?.visible).toBe(true);
  });

  it("街路樹にシード付き乱数による個体差（樹冠サイズ・楕円比・色揺らぎ）が再現性高く付与され、Tree_Guard 寸法保護と既存風揺れシェーダーが維持されることを保証する", () => {
    // 1. 決定論と個体差分布（3樹種）
    const g1a = resolveStreetTreeVariation({ x: 11.5, z: 40, index: 1, species: "ginkgo" });
    const g1b = resolveStreetTreeVariation({ x: 11.5, z: 40, index: 1, species: "ginkgo" });
    expect(g1a).toEqual(g1b);
    expect(g1a.seed).toBeGreaterThan(0);

    for (const species of ["ginkgo", "zelkova", "sakura"] as const) {
      const samples = Array.from({ length: 24 }, (_, idx) =>
        resolveStreetTreeVariation({
          x: -900 + idx * 18,
          z: 200 + idx * 14,
          index: idx,
          species,
          seed: DEFAULT_STREET_TREE_VARIATION_SEED,
        }),
      );
      const uniqueHeights = new Set(samples.map((s) => s.heightScale));
      const uniqueCrownX = new Set(samples.map((s) => s.crownScaleX));
      const uniqueTints = new Set(samples.map((s) => s.foliageTintHex));
      expect(uniqueHeights.size).toBeGreaterThanOrEqual(16);
      expect(uniqueCrownX.size).toBeGreaterThanOrEqual(16);
      expect(uniqueTints.size).toBeGreaterThanOrEqual(16);
      // 楕円非対称性が少なくとも一部の個体で生じていること
      expect(samples.some((s) => Math.abs(s.crownScaleX - s.crownScaleZ) > 0.02)).toBe(true);
    }

    // 2. Tree_Guard 逆スケール保護
    const treeRoot = new THREE.Group();
    const guard = new THREE.Mesh(new THREE.BoxGeometry(1.4, 0.08, 1.4));
    guard.name = "Tree_Guard";
    treeRoot.add(guard);
    applyStreetTreeVariationToObject(treeRoot, g1a);
    expect(treeRoot.scale.x).toBeCloseTo(g1a.crownScaleX, 4);
    expect(treeRoot.scale.y).toBeCloseTo(g1a.heightScale, 4);
    expect(treeRoot.scale.z).toBeCloseTo(g1a.crownScaleZ, 4);
    expect(guard.scale.x * treeRoot.scale.x).toBeCloseTo(1.0, 4);
    expect(guard.scale.y * treeRoot.scale.y).toBeCloseTo(1.0, 4);
    expect(guard.scale.z * treeRoot.scale.z).toBeCloseTo(1.0, 4);

    // 3. TokyoStationMap 実配置ツリー群の個体差反映
    const mapTreeVars = sharedCityMap.getStreetTreeVariations();
    expect(mapTreeVars.length).toBeGreaterThanOrEqual(50);
    const minH = Math.min(...mapTreeVars.map((v) => v.heightScale));
    const maxH = Math.max(...mapTreeVars.map((v) => v.heightScale));
    const minW = Math.min(...mapTreeVars.map((v) => v.crownScaleX));
    const maxW = Math.max(...mapTreeVars.map((v) => v.crownScaleX));
    expect(maxH - minH).toBeGreaterThan(0.2);
    expect(maxW - minW).toBeGreaterThan(0.22);

    // 4. GinkgoFoliageMaterial の既存3段階風揺れシェーダー非破壊＋個体色揺らぎ注入検証
    const foliageMat = new GinkgoFoliageMaterial();
    expect(foliageMat.uTreeVariationSeed.value).toBeGreaterThan(0);
    expect(foliageMat.uTreeColorVariationStrength.value).toBeCloseTo(1.0);
    const mockShader = {
      uniforms: {} as Record<string, { value: unknown }>,
      vertexShader: `
        #include <common>
        void main() {
          #include <begin_vertex>
          #include <worldpos_vertex>
        }
      `,
      fragmentShader: `
        #include <common>
        void main() {
          #include <color_fragment>
          #include <metalnessmap_fragment>
          #include <normal_fragment_maps>
        }
      `,
    };
    foliageMat.onBeforeCompile(
      mockShader as unknown as THREE.WebGLProgramParametersWithUniforms,
      {} as unknown as THREE.WebGLRenderer,
    );
    // 既存の風揺れコードが完全維持されていること
    expect(mockShader.vertexShader).toContain("primarySwayX");
    expect(mockShader.vertexShader).toContain("branchGust");
    expect(mockShader.vertexShader).toContain("leafFlutter");
    expect(mockShader.vertexShader).toContain("bladeTipWeight");
    // 新規の原点ハッシュ色揺らぎが注入されていること
    expect(mockShader.vertexShader).toContain("treeOriginWorld");
    expect(mockShader.vertexShader).toContain("vTreeColorVar");
    expect(mockShader.fragmentShader).toContain("uTreeColorVariationStrength");
    expect(mockShader.fragmentShader).toContain("treeHueBias");
    foliageMat.dispose();
  });

  it("屋上プロップ（空調室外機・給水タンク・冷却塔・アンテナ・塔屋）が対象建物判定・底面厳密接地（浮き/めり込みゼロ）・フットプリント内包・GLB抑止・品質プリセットを満たすことを保証する", () => {
    // 1. 対象建物判定ロジック検証
    expect(
      isEligibleRooftopBuilding({
        buildingId: "normal-office-1",
        source: "core_procedural",
        x: 100,
        z: 100,
        roofTopY: 42,
        roofWidth: 24,
        roofDepth: 20,
        buildingHeight: 42,
        rotY: 0,
        roofShape: "flat",
        hasExistingCrown: false,
        hasCornerBeacons: false,
        hasCenterBeacon: false,
      }),
    ).toBe(true);

    // ランドマーク・勾配屋根・狭小・低層・江ノ島は確実に除外されること
    for (const landmarkId of [
      "13113-bldg-shibuya-stream",
      "gt-lm-tokyo-tower",
      "13113-bldg-shibuya-parco",
    ]) {
      expect(EXCLUDED_ROOFTOP_LANDMARK_IDS.has(landmarkId)).toBe(true);
      expect(
        isEligibleRooftopBuilding({
          buildingId: landmarkId,
          source: "core_procedural",
          x: -750,
          z: 527,
          roofTopY: 180,
          roofWidth: 44,
          roofDepth: 92,
          buildingHeight: 180,
          rotY: 0,
          roofShape: "flat",
          hasExistingCrown: false,
          hasCornerBeacons: false,
          hasCenterBeacon: false,
        }),
      ).toBe(false);
    }
    expect(
      isEligibleRooftopBuilding({
        buildingId: "pitched-house",
        source: "core_procedural",
        x: 50,
        z: 50,
        roofTopY: 16,
        roofWidth: 14,
        roofDepth: 14,
        buildingHeight: 16,
        rotY: 0,
        roofShape: "pitched",
        hasExistingCrown: false,
        hasCornerBeacons: false,
        hasCenterBeacon: false,
      }),
    ).toBe(false);
    expect(
      isEligibleRooftopBuilding({
        buildingId: "too-low-kiosk",
        source: "core_procedural",
        x: 50,
        z: 50,
        roofTopY: 5,
        roofWidth: 12,
        roofDepth: 12,
        buildingHeight: 5,
        rotY: 0,
        roofShape: "flat",
        hasExistingCrown: false,
        hasCornerBeacons: false,
        hasCenterBeacon: false,
      }),
    ).toBe(false);
    expect(
      isEligibleRooftopBuilding({
        buildingId: "too-narrow-pencil",
        source: "core_procedural",
        x: 50,
        z: 50,
        roofTopY: 24,
        roofWidth: 4.5,
        roofDepth: 12,
        buildingHeight: 24,
        rotY: 0,
        roofShape: "flat",
        hasExistingCrown: false,
        hasCornerBeacons: false,
        hasCenterBeacon: false,
      }),
    ).toBe(false);
    expect(
      isEligibleRooftopBuilding({
        buildingId: "enoshima-hotel",
        source: "core_procedural",
        x: -20800,
        z: 39100,
        roofTopY: 22,
        roofWidth: 20,
        roofDepth: 20,
        buildingHeight: 22,
        rotY: 0,
        roofShape: "flat",
        hasExistingCrown: false,
        hasCornerBeacons: false,
        hasCenterBeacon: false,
      }),
    ).toBe(false);

    // 2. 全都市統合配置と 5 ドローコール予算検証
    const summary = sharedCityMap.getRooftopPropsSummary();
    expect(summary.eligibleBuildingCount).toBeGreaterThanOrEqual(500);
    expect(summary.hvacUnitCount).toBeGreaterThan(0);
    expect(summary.waterTankCount).toBeGreaterThan(0);
    expect(summary.coolingTowerCount).toBeGreaterThan(0);
    expect(summary.antennaCount).toBeGreaterThan(0);
    expect(summary.penthouseCount).toBeGreaterThan(0);
    expect(summary.totalDrawCalls).toBeLessThanOrEqual(5);
    expect(summary.visibleDrawCalls).toBe(summary.totalDrawCalls);

    // 3. 底面原点 y = 0.000m 厳密接地（浮き・めり込みゼロ）検証
    sharedCityMap.rooftopPropsSystem.group.traverse((child) => {
      const inst = child as THREE.InstancedMesh;
      if (!inst.isInstancedMesh) {
        return;
      }
      inst.geometry.computeBoundingBox();
      const minY = inst.geometry.boundingBox!.min.y;
      expect(Math.abs(minY), `${inst.name} geometry min.y must be 0.000m`).toBeLessThan(1e-3);
    });

    const rooftopPlacements = sharedCityMap.rooftopPropsSystem.getPlacements();
    expect(rooftopPlacements.length).toBe(summary.totalProps);
    for (let i = 0; i < rooftopPlacements.length; i += 1) {
      const p = rooftopPlacements[i]!;
      expect(Math.abs(p.y - p.roofTopY)).toBeLessThan(1e-6);
    }

    // 4. 回転建物上でのフットプリント厳密内包＆GLB抑止（zero-scale）検証
    const isolated = new JapaneseRooftopPropsSystem();
    const rotY = 0.72;
    const bx = -950;
    const bz = 240;
    const rw = 26;
    const rd = 20;
    isolated.build({
      buildings: [
        {
          buildingId: "rot-test-bldg",
          source: "shibuya_streetscape",
          x: bx,
          z: bz,
          roofTopY: 38.5,
          roofWidth: rw,
          roofDepth: rd,
          buildingHeight: 35,
          rotY,
          roofShape: "flat",
          hasExistingCrown: false,
          hasCornerBeacons: false,
          hasCenterBeacon: false,
        },
      ],
    });
    const isoPlacements = isolated.getPlacements();
    expect(isoPlacements.length).toBeGreaterThanOrEqual(2);
    const cosNeg = Math.cos(-rotY);
    const sinNeg = Math.sin(-rotY);
    for (const p of isoPlacements) {
      expect(p.y).toBeCloseTo(38.5, 5);
      const dx = p.x - bx;
      const dz = p.z - bz;
      // 建物ローカル座標へ逆回転してフットプリント内包を確認
      const lx = dx * cosNeg + dz * sinNeg;
      const lz = -dx * sinNeg + dz * cosNeg;
      expect(Math.abs(lx) + p.footprintRadius).toBeLessThanOrEqual(rw * 0.5);
      expect(Math.abs(lz) + p.footprintRadius).toBeLessThanOrEqual(rd * 0.5);
    }

    // GLB 抑止時は zero-scale、解除時は元スケールへ戻ること
    isolated.setDistrictSuppression("shibuya", { minX: -1000, maxX: -900, minZ: 200, maxZ: 280 });
    const hvacMesh = isolated.group.getObjectByName("RooftopHvacUnits") as THREE.InstancedMesh;
    const m = new THREE.Matrix4();
    hvacMesh.getMatrixAt(0, m);
    const suppressedScaleX = Math.hypot(m.elements[0]!, m.elements[1]!, m.elements[2]!);
    const suppressedScaleY = Math.hypot(m.elements[4]!, m.elements[5]!, m.elements[6]!);
    const suppressedScaleZ = Math.hypot(m.elements[8]!, m.elements[9]!, m.elements[10]!);
    expect(suppressedScaleX).toBe(0);
    expect(suppressedScaleY).toBe(0);
    expect(suppressedScaleZ).toBe(0);

    isolated.setDistrictSuppression("shibuya", null);
    hvacMesh.getMatrixAt(0, m);
    const restoredScaleX = Math.hypot(m.elements[0]!, m.elements[1]!, m.elements[2]!);
    expect(restoredScaleX).toBeGreaterThan(0.5);
    isolated.dispose();

    // 5. 品質プリセット切替（High -> Medium -> Low -> High）と距離カリング非再表示検証
    sharedCityMap.setGraphicsQuality("medium");
    expect(sharedCityMap.getRooftopPropsSummary().visibleDrawCalls).toBe(3);

    sharedCityMap.setGraphicsQuality("low");
    expect(sharedCityMap.getRooftopPropsSummary().visibleDrawCalls).toBe(0);
    expect(sharedCityMap.rooftopPropsSystem.group.visible).toBe(false);
    sharedCityMap.updateDistanceCulling(new THREE.Vector3(0, 1.5, 80), 380, true);
    expect(sharedCityMap.rooftopPropsSystem.group.visible).toBe(false);

    sharedCityMap.setGraphicsQuality("high");
    expect(sharedCityMap.getRooftopPropsSummary().visibleDrawCalls).toBe(summary.totalDrawCalls);
  });

  it("extractFlatRooftopPadsFromGlb & attachPlateauGlbRooftopProps が水平フラット屋根のみ抽出し勾配屋根を完全除外することを保証する", () => {
    const mockGlb = new THREE.Group();

    // 水平フラット屋根 (y = 28.0m, 20m × 20m -> 三角形2枚、inradius ≈ 5.85m)
    const flatGeo = new THREE.PlaneGeometry(20, 20);
    flatGeo.rotateX(-Math.PI / 2);
    flatGeo.translate(40, 28.0, 40);
    const flatMat = new THREE.MeshStandardMaterial({ name: "PlateauRooftop" });
    mockGlb.add(new THREE.Mesh(flatGeo, flatMat));

    // 勾配屋根（傾斜 30° & PlateauPitchedRoof -> 除外されること）
    const pitchedGeo = new THREE.PlaneGeometry(20, 20);
    pitchedGeo.rotateX(-Math.PI / 2 + 0.52);
    pitchedGeo.translate(-40, 28.0, -40);
    const pitchedMat = new THREE.MeshStandardMaterial({ name: "PlateauPitchedRoof" });
    mockGlb.add(new THREE.Mesh(pitchedGeo, pitchedMat));

    const pads = extractFlatRooftopPadsFromGlb(mockGlb);
    expect(pads.length).toBeGreaterThanOrEqual(1);
    for (const pad of pads) {
      expect(Math.abs(pad.y - 28.0)).toBeLessThan(1e-3);
      expect(pad.x).toBeGreaterThan(25);
      expect(pad.z).toBeGreaterThan(25);
    }

    const rooftopSys = new JapaneseRooftopPropsSystem();
    const addonRes = rooftopSys.attachPlateauGlbRooftopProps("test_district", mockGlb);
    expect(addonRes.placedCount).toBe(pads.length);
    expect(addonRes.drawCalls).toBeGreaterThanOrEqual(1);
    expect(addonRes.drawCalls).toBeLessThanOrEqual(4);

    rooftopSys.setGraphicsQuality("low");
    const addonGroup = mockGlb.getObjectByName("PlateauGlbRooftopProps_test_district");
    expect(addonGroup?.visible).toBe(false);

    rooftopSys.dispose();
    flatGeo.dispose();
    flatMat.dispose();
    pitchedGeo.dispose();
    pitchedMat.dispose();
  });

  it("J4 統合後も既存の道路全8系統インフラ統合監査（auditAll）がゼロ違反を通過し、シード決定論が保たれることを保証する", () => {
    const audit = sharedCityMap.getRoadInfrastructure().auditAll(sharedScene);
    expect(audit.passed).toBe(true);
    expect(audit.furniture.violations).toEqual([]);
    expect(audit.barriers.violations).toEqual([]);
    expect(audit.signs.violations).toEqual([]);
    expect(audit.ruleConsistency.violations).toEqual([]);

    // 同一入力で JapaneseStreetPropsSystem が完全再現性を持つこと
    const swSys = sharedCityMap.getRoadInfrastructure().sidewalks;
    const laneGraph = sharedCityMap.getRoadInfrastructure().lanes();
    const sysA = new JapaneseStreetPropsSystem();
    const sysB = new JapaneseStreetPropsSystem();
    const opts = {
      sidewalkSegments: swSys.getSidewalkNetwork().segments.slice(0, 25),
      laneGraph,
      sampleGroundY: () => 0,
      isPointOnSidewalk: (x: number, z: number) => swSys.isPointOnSidewalk(x, z),
      isBlockedByRoad: (x: number, z: number, c: number) =>
        sharedCityMap.isPointOnDrivableRoad(x, z, c),
      seed: 123456,
    };
    const sumA = sysA.build(opts);
    const sumB = sysB.build(opts);
    expect(sumA).toEqual(sumB);
    sysA.dispose();
    sysB.dispose();
  });
});
