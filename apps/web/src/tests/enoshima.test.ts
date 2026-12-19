import RAPIER from "@dimforge/rapier3d-compat";
import * as THREE from "three";
import { describe, expect, it } from "vitest";
import publicAssetsYamlRaw from "../../public/config/assets.yml?raw";
import enoshimaOpenDataRaw from "../../public/data/enoshima_opendata.json?raw";
import urbanOpenDataRaw from "../../public/data/tokyo_urban_opendata.json?raw";
import indexHtmlRaw from "../../drive.html?raw";
import enoshimaIslandBuilderRaw from "../city/enoshimaIslandBuilder?raw";
import { buildLiveAerialTileGeometry } from "../city/gsiAerialGroundSystem";
import {
  ENOSHIMA_CROSSING_CYCLE_SEC,
  ENOSHIMA_FLASH_HDR_EMISSIVE,
  EnoshimaCrossingController,
  evaluateEnoshimaCrossingState,
} from "../city/enoshimaCrossingController";
import { EnoshimaSceneBuilder, ENOSHIMA_PHASE2_SPAWNS } from "../city/enoshimaSceneBuilder";
import { CameraController } from "../core/cameraController";
import { InputManager } from "../core/inputManager";
import {
  ENOSHIMA_VIEWPOINTS,
  FirstPersonWalkController,
  type EnoshimaViewpointId,
} from "../core/firstPersonWalkController";
import { getUiTranslations, SUPPORTED_LOCALES } from "../core/i18n";
import {
  ENOSHIMA_BEACH_RAMP_POINTS,
  ENOSHIMA_BRIDGE_SPEC,
  ENOSHIMA_COASTAL_FLOORS,
  ENOSHIMA_CROSSING_LOCAL,
  ENOSHIMA_CROSSING_WGS84,
  ENOSHIMA_DRIVE_DECK_PLATFORMS_REL,
  ENOSHIMA_HERO_EXCLUSION_BOX,
  ENOSHIMA_ISLAND_DRIVE_POINTS,
  ENOSHIMA_ISLAND_HERO_EXCLUSIONS,
  ENOSHIMA_KATASE_STATION_ACCESS_POINTS,
  ENOSHIMA_KATASE_TO_SUBANA_POINTS,
  ENOSHIMA_NISSAKA_SLOPE_POINTS,
  ENOSHIMA_R134_WEST_POINTS,
  ENOSHIMA_SHRINE_SWITCHBACK_POINTS,
  ENOSHIMA_STATION_ACCESS_POINTS,
  ENOSHIMA_SUBANA_DORI_POINTS,
  ENOSHIMA_SUMMIT_LOOP_POINTS,
  ENOSHIMA_TERRAIN_BOUNDS,
  ENOSHIMA_WEST_RIDGE_CHIGOGAFUCHI_POINTS,
  EnoshimaOpenDataBundleSchema,
  isInsideEnoshimaHeroBox,
  isInsideEnoshimaRegion,
  isOnEnoshimaIsland,
  isPointOnEnoshimaDriveCorridor,
  sampleEnoshimaBridgeY,
  sampleEnoshimaDriveSurfaceY,
  sampleEnoshimaTerrainY,
  setEnoshimaOpenDataForTest,
} from "../openData/enoshimaTerrain";
import {
  DRIVE_AREA_DEFINITIONS,
  GREATER_TOKYO_LANDMARK_COORDS,
  localToWgs84,
  wgs84ToLocal,
} from "../openData/geoCoords";
import { resolveVehicleSpawnY, sampleWorldGroundY } from "../openData/gsiPlateauLoader";
import { VehiclePhysics } from "../physics/vehicle";
import {
  applyUntexturedFacadeShader,
  FACADE_PROGRAM_CACHE_ID,
  parse3dTilePacket,
  parseGlbTilePacket,
} from "../openData/plateau3dTilesStreamer";
import { UrbanOpenDataBundleSchema } from "../openData/urbanOpenData";
import { BloomFxaaPass } from "../shaders/bloomFxaaPass";
import { CLOUD_SHADER_GLSL } from "../shaders/cloudShader";
import { EnoshimaOceanMaterial } from "../shaders/enoshimaOceanShader";
import { disposeEnoshimaTextures, getEnoshimaTextures } from "../textures/enoshimaTextures";
import { WeatherSystem } from "../weather/weatherSystem";
import { useSilentTestLogger } from "./testHelpers";

describe("Enoshima & Kamakura-koko-mae 総合統合検証", () => {
  useSilentTestLogger();

  it("SSOT 座標・江の島シーキャンドルまでの方位/距離・オープンデータ Zod スキーマが厳密一致することを保証する", () => {
    const crossingLocal = wgs84ToLocal(ENOSHIMA_CROSSING_WGS84.lat, ENOSHIMA_CROSSING_WGS84.lon);
    expect(crossingLocal.x).toBeCloseTo(ENOSHIMA_CROSSING_LOCAL.x, 1);
    expect(crossingLocal.z).toBeCloseTo(ENOSHIMA_CROSSING_LOCAL.z, 1);

    const roundTrip = localToWgs84(crossingLocal.x, crossingLocal.z);
    expect(roundTrip.lat).toBeCloseTo(ENOSHIMA_CROSSING_WGS84.lat, 5);
    expect(roundTrip.lon).toBeCloseTo(ENOSHIMA_CROSSING_WGS84.lon, 5);

    const seaCandle = GREATER_TOKYO_LANDMARK_COORDS.enoshimaSeaCandle;
    expect(seaCandle).toBeDefined();
    const dx = seaCandle.local.x - ENOSHIMA_CROSSING_LOCAL.x;
    const dz = seaCandle.local.z - ENOSHIMA_CROSSING_LOCAL.z;
    const distM = Math.hypot(dx, dz);
    // 北=0°, 東=90°, 南=180°, 西=270°（+X=東, -Z=北 のため dNorth = -dz）
    const bearingDeg = ((Math.atan2(dx, -dz) * 180) / Math.PI + 360) % 360;
    expect(distM).toBeGreaterThan(2240);
    expect(distM).toBeLessThan(2310);
    expect(bearingDeg).toBeCloseTo(250.7, 0);

    const enoshimaBundle = EnoshimaOpenDataBundleSchema.parse(JSON.parse(enoshimaOpenDataRaw));
    setEnoshimaOpenDataForTest(enoshimaBundle);
    expect(enoshimaBundle.coreDemGrid.cols).toBeGreaterThan(50);
    expect(enoshimaBundle.wideDemGrid.cols).toBeGreaterThan(50);
    expect(enoshimaBundle.enodenTracks.length).toBeGreaterThan(0);

    const urbanBundle = UrbanOpenDataBundleSchema.parse(JSON.parse(urbanOpenDataRaw));
    const kamakura = urbanBundle.plateau3dTilesCatalog.find((w) => w.wardCode === "14204");
    const fujisawa = urbanBundle.plateau3dTilesCatalog.find((w) => w.wardCode === "14205");
    expect(kamakura?.tnmUrl).toBeTruthy();
    expect(kamakura?.ifldUrl).toBeTruthy();
    expect(kamakura?.urfHistoricalLandscapeMvtUrl).toBeTruthy();
    expect(kamakura?.genMvtUrls.length).toBeGreaterThan(0);
    expect(fujisawa?.tnmUrl).toBeTruthy();
    expect(fujisawa?.ifldUrl).toBeTruthy();
    expect(fujisawa?.bridLod3Url).toBeTruthy();
    expect(fujisawa?.tranLod3Url).toBeTruthy();
  });

  it("sampleWorldGroundY が日坂勾配・踏切・国道134号・護岸・七里ヶ浜海岸・相模湾へ連続遷移し、空中写真タイルが海面と踏切除外域で -0.25m へ退避することを保証する", () => {
    const enoshimaBundle = EnoshimaOpenDataBundleSchema.parse(JSON.parse(enoshimaOpenDataRaw));
    setEnoshimaOpenDataForTest(enoshimaBundle);

    const ax = ENOSHIMA_CROSSING_LOCAL.x;
    const az = ENOSHIMA_CROSSING_LOCAL.z;
    expect(isInsideEnoshimaRegion(ax, az)).toBe(true);
    expect(isInsideEnoshimaHeroBox(ax, az)).toBe(true);
    expect(isOnEnoshimaIsland(-21234.47, 40179.7)).toBe(true);
    expect(isOnEnoshimaIsland(ax, az + 500)).toBe(false);

    const yUpper = sampleWorldGroundY(ax, az - 135);
    const yMid = sampleWorldGroundY(ax, az - 65);
    const yCrossing = sampleWorldGroundY(ax, az);
    const yR134 = sampleWorldGroundY(ax, az + 14);
    const yBeach = sampleWorldGroundY(ax, az + 35);
    const ySea = sampleWorldGroundY(ax, az + 80);

    expect(yUpper).toBeCloseTo(26.8, 1);
    expect(yMid).toBeGreaterThan(yCrossing);
    expect(yUpper).toBeGreaterThan(yMid);
    expect(yCrossing).toBeCloseTo(10.2, 1);
    expect(yR134).toBeCloseTo(10.2, 1);
    expect(yBeach).toBeLessThan(yR134);
    expect(yBeach).toBeGreaterThan(0);
    expect(ySea).toBeCloseTo(0.0, 2);
    expect(sampleEnoshimaTerrainY(ax, az)).toBeCloseTo(yCrossing, 4);

    // 踏切除外域＋相模湾を含む zoom=16 タイル相当のジオメトリは 64 分割され、除外域・海面が -0.25m に沈む
    const { geometry, overlapsEnoshima } = buildLiveAerialTileGeometry({
      minX: ENOSHIMA_HERO_EXCLUSION_BOX.minX - 10,
      maxX: ENOSHIMA_HERO_EXCLUSION_BOX.maxX + 10,
      minZ: ENOSHIMA_HERO_EXCLUSION_BOX.minZ - 10,
      maxZ: ENOSHIMA_HERO_EXCLUSION_BOX.maxZ + 120,
    });
    expect(overlapsEnoshima).toBe(true);
    const pos = geometry.getAttribute("position");
    expect(pos.count).toBe(65 * 65);
    let minY = Number.POSITIVE_INFINITY;
    for (let i = 0; i < pos.count; i += 1) {
      minY = Math.min(minY, pos.getY(i));
    }
    expect(minY).toBeCloseTo(-0.25, 2);
    geometry.dispose();

    // 七里ヶ浜海岸 (z_rel=+42) および鎌倉高校前駅ホーム (x_rel=-132, z_rel=-8) の周辺も -0.25m に退避する
    const beachTile = buildLiveAerialTileGeometry({
      minX: ax - 140,
      maxX: ax - 120,
      minZ: az - 18,
      maxZ: az + 50,
    });
    const bPos = beachTile.geometry.getAttribute("position");
    let maxCraftedY = Number.NEGATIVE_INFINITY;
    for (let i = 0; i < bPos.count; i += 1) {
      maxCraftedY = Math.max(maxCraftedY, bPos.getY(i));
    }
    expect(maxCraftedY).toBeCloseTo(-0.25, 2);
    beachTile.geometry.dispose();
  });

  it("EnoshimaCrossingController が全5フェーズ遷移・交互赤色HDRフラッシャー・強制オーバーライド・ミュート制御を満たすことを保証する", () => {
    const idleSnap = evaluateEnoshimaCrossingState(0.5, 0, ENOSHIMA_CROSSING_CYCLE_SEC, 15);
    const approachSnap = evaluateEnoshimaCrossingState(2.5, 0, ENOSHIMA_CROSSING_CYCLE_SEC, 15);
    const closingSnap = evaluateEnoshimaCrossingState(6.0, 0, ENOSHIMA_CROSSING_CYCLE_SEC, 15);
    const passingSnap = evaluateEnoshimaCrossingState(10.5, 0, ENOSHIMA_CROSSING_CYCLE_SEC, 15);
    const openingSnap = evaluateEnoshimaCrossingState(15.0, 0, ENOSHIMA_CROSSING_CYCLE_SEC, 15);

    expect(idleSnap.phase).toBe("idle");
    expect(idleSnap.bellActive).toBe(false);
    expect(approachSnap.phase).toBe("approaching");
    expect(approachSnap.bellActive).toBe(true);
    expect(approachSnap.flashLeftActive !== approachSnap.flashRightActive).toBe(true);
    expect(Math.max(approachSnap.flashLeftEmissive, approachSnap.flashRightEmissive)).toBeCloseTo(
      ENOSHIMA_FLASH_HDR_EMISSIVE,
      2,
    );
    expect(closingSnap.phase).toBe("closing");
    expect(closingSnap.gateProgress).toBeGreaterThan(0);
    expect(passingSnap.phase).toBe("passing");
    expect(passingSnap.trainVisible).toBe(true);
    expect(passingSnap.gateProgress).toBeCloseTo(1.0, 1);
    expect(openingSnap.phase).toBe("opening");

    const controller = new EnoshimaCrossingController({ muted: true });
    controller.forceCrossingPhase("passing", 0);
    const forced = controller.getSnapshot();
    expect(forced.phase).toBe("passing");
    expect(forced.trainOffsetM).toBe(0);
    expect(forced.trainVisible).toBe(true);
    controller.setMuted(false);
    controller.setMuted(true);
    controller.dispose();
  });

  it("FirstPersonWalkController が実寸目線高 1.62m・歩行/走行速度・ヘッドボブ・海岸境界クランプ・全5視点プリセットを満たすことを保証する", () => {
    const controller = new FirstPersonWalkController({
      anchorX: ENOSHIMA_CROSSING_LOCAL.x,
      anchorZ: ENOSHIMA_CROSSING_LOCAL.z,
      sampleGroundY: sampleWorldGroundY,
    });
    const camera = new THREE.PerspectiveCamera(74, 16 / 9, 0.1, 12000);

    const viewpointIds: EnoshimaViewpointId[] = [
      "slope_classic",
      "crossing_closeup",
      "r134_enoshima",
      "beach_lookback",
      "station_platform",
      "katase_bridge",
      "bronze_torii_nakamise",
      "shrine_zuishinmon",
      "seacandle_summit",
      "chigogafuchi_iwaya",
      "yacht_harbor",
    ];
    for (const vpId of viewpointIds) {
      controller.setViewpoint(vpId);
      controller.applyToCamera(camera);
      expect(controller.currentViewpoint).toBe(vpId);
      const spec = ENOSHIMA_VIEWPOINTS[vpId];
      const rel = controller.getAnchorRelativePosition();
      expect(rel.x).toBeCloseTo(spec.xRel, 2);
      expect(rel.z).toBeCloseTo(spec.zRel, 2);
      const groundY = sampleWorldGroundY(controller.position.x, controller.position.z);
      expect(camera.position.y).toBeCloseTo(groundY + FirstPersonWalkController.EYE_HEIGHT_M, 1);
    }

    controller.setViewpoint("slope_classic");
    const startPos = controller.position.clone();
    for (let i = 0; i < 10; i += 1) {
      controller.update(
        0.05,
        { forward: true, backward: false, left: false, right: false, sprint: false },
        camera,
      );
    }
    const walkDist = Math.hypot(
      controller.position.x - startPos.x,
      controller.position.z - startPos.z,
    );
    expect(walkDist).toBeGreaterThan(0.5);
    expect(controller.getHeadbobOffset().y).not.toBe(0);

    const sprintStart = controller.position.clone();
    for (let i = 0; i < 10; i += 1) {
      controller.update(
        0.05,
        { forward: true, backward: false, left: false, right: false, sprint: true },
        camera,
      );
    }
    const sprintDist = Math.hypot(
      controller.position.x - sprintStart.x,
      controller.position.z - sprintStart.z,
    );
    expect(sprintDist).toBeGreaterThan(walkDist * 1.6);

    // 浅瀬 (groundY < 0.25m) へは侵入しないようクランプされる
    controller.setPose(ENOSHIMA_CROSSING_LOCAL.x, ENOSHIMA_CROSSING_LOCAL.z + 48, 180, 0);
    for (let i = 0; i < 20; i += 1) {
      controller.update(
        0.2,
        { forward: true, backward: false, left: false, right: false, sprint: true },
        camera,
      );
    }
    expect(sampleWorldGroundY(controller.position.x, controller.position.z)).toBeGreaterThanOrEqual(
      FirstPersonWalkController.MIN_GROUND_Y - 0.05,
    );
    controller.dispose();
  });

  it("EnoshimaOceanMaterial・WeatherSystem 沿岸プリセット（直交分離）・Bodycam ポストプロセス・CameraController 12km far plane が機能することを保証する", () => {
    const ocean = new EnoshimaOceanMaterial({ shoreZ: 55 });
    ocean.update(
      12.3,
      new THREE.Vector3(-0.92, 0.15, 0.36),
      new THREE.Color(0xffb366),
      new THREE.Color(0xfc8d3c),
      new THREE.Color(0x262f6e),
      0.0,
      "sunset",
    );
    expect(ocean.uniforms.uTime.value).toBeCloseTo(12.3, 3);
    expect(ocean.uniforms.uShoreZ.value).toBe(55);
    ocean.dispose();

    const scene = new THREE.Scene();
    const weather = new WeatherSystem(scene);
    weather.setCoastalPreset(true);
    weather.setEnvironment("sunset", "rain", "puddle");
    expect(weather.isCoastalPresetActive()).toBe(true);
    expect(weather.currentTimeOfDay).toBe("sunset");
    expect(weather.currentWeatherCondition).toBe("rain");
    expect(weather.seaBounceLight.visible).toBe(true);
    weather.setCoastalPreset(false);
    expect(weather.seaBounceLight.visible).toBe(false);

    const bloom = new BloomFxaaPass(640, 360);
    expect(bloom.compositeMaterial.uniforms.uBarrelDistortion.value).toBe(0);
    bloom.setBodycamParams({
      barrelDistortion: 0.03,
      chromaticAberration: 0.0012,
      filmGrainIntensity: 0.02,
      time: 5.0,
    });
    expect(bloom.compositeMaterial.uniforms.uBarrelDistortion.value).toBeCloseTo(0.03, 4);
    expect(bloom.compositeMaterial.uniforms.uChromaticAberration.value).toBeCloseTo(0.0012, 5);
    expect(bloom.compositeMaterial.uniforms.uFilmGrainIntensity.value).toBeCloseTo(0.02, 4);
    bloom.dispose();

    const cam = new CameraController(16 / 9);
    expect(cam.camera.far).toBeGreaterThanOrEqual(12000);
    cam.setMode("walk");
    expect(cam.camera.fov).toBeCloseTo(CameraController.WALK_FOV_DEG, 2);
    cam.dispose();
  });

  it("EnoshimaSceneBuilder が Node 環境で安全に初期化・物理アタッチ・環境切替・更新・破棄できることを保証する", async () => {
    const builder = new EnoshimaSceneBuilder({ deferGlbLoads: true, muted: true });
    expect(builder.group.position.x).toBeCloseTo(ENOSHIMA_CROSSING_LOCAL.x, 2);
    expect(builder.group.position.z).toBeCloseTo(ENOSHIMA_CROSSING_LOCAL.z, 2);

    const mockWorld = {
      createRigidBody: () => ({}),
      createCollider: () => ({ handle: 1 }),
      removeRigidBody: () => {},
    } as unknown as Parameters<EnoshimaSceneBuilder["attachPhysics"]>[0];
    const chain = {
      setTranslation() {
        return this;
      },
      setFriction() {
        return this;
      },
    };
    const mockRapier = {
      RigidBodyDesc: {
        fixed: () => ({
          setTranslation() {
            return this;
          },
        }),
      },
      ColliderDesc: {
        trimesh: () => chain,
        cuboid: () => chain,
      },
    } as unknown as Parameters<EnoshimaSceneBuilder["attachPhysics"]>[1];

    builder.attachPhysics(mockWorld, mockRapier);
    builder.setEnvironment("sunset", "clear");
    builder.update(
      0.016,
      4.0,
      new THREE.Vector3(ENOSHIMA_CROSSING_LOCAL.x, 15, ENOSHIMA_CROSSING_LOCAL.z - 25),
    );
    await builder.ensureGlbAssetsLoaded();
    builder.dispose();
  });

  it("歩行モードのコンパス方位角が +Math.PI 補正後に南・西・北の正しい方位角と一致することを保証する", () => {
    const controller = new FirstPersonWalkController({
      anchorX: ENOSHIMA_CROSSING_LOCAL.x,
      anchorZ: ENOSHIMA_CROSSING_LOCAL.z,
      sampleGroundY: sampleWorldGroundY,
    });
    for (const expectedDeg of [202, 162, 248, 22, 242]) {
      controller.setPose(ENOSHIMA_CROSSING_LOCAL.x, ENOSHIMA_CROSSING_LOCAL.z - 25, expectedDeg, 0);
      const compassYaw = controller.yawRad + Math.PI;
      const fwdX = Math.sin(compassYaw);
      const fwdZ = Math.cos(compassYaw);
      // 北=-Z, 東=+X のコンパス方位角
      const computedDeg = ((Math.atan2(fwdX, -fwdZ) * 180) / Math.PI + 360) % 360;
      expect(computedDeg).toBeCloseTo(expectedDeg, 2);
    }
    controller.dispose();
  });

  it("Phase 2: 3D Tiles 1.1 raw .glb パケットの node.translation から rtcCenter 抽出・JSONゼロ化が正しく動作することを保証する", () => {
    const enc = new TextEncoder();
    const dec = new TextDecoder();
    const ecefTx = -3961394.75;
    const ecefTy = 3665307.5;
    const ecefTz = -3385699.75;
    const rawJsonStr = JSON.stringify({
      asset: { version: "2.0" },
      scenes: [{ nodes: [0] }],
      nodes: [{ translation: [ecefTx, ecefTy, ecefTz] }],
    });
    const paddedLen = Math.ceil(rawJsonStr.length / 4) * 4;
    const jsonBytes = new Uint8Array(paddedLen);
    jsonBytes.fill(0x20);
    jsonBytes.set(enc.encode(rawJsonStr));

    const glbLen = 12 + 8 + jsonBytes.byteLength;
    const buf = new ArrayBuffer(glbLen);
    const dv = new DataView(buf);
    dv.setUint32(0, 0x46546c67, true);
    dv.setUint32(4, 2, true);
    dv.setUint32(8, glbLen, true);
    dv.setUint32(12, jsonBytes.byteLength, true);
    dv.setUint32(16, 0x4e4f534a, true);
    new Uint8Array(buf, 20).set(jsonBytes);

    const parsed = parseGlbTilePacket(buf);
    expect(parsed.rtcCenter).toEqual([ecefTx, -ecefTz, ecefTy]);
    const patchedJsonLen = new DataView(parsed.glbBuffer).getUint32(12, true);
    const patchedJson = JSON.parse(
      dec.decode(new Uint8Array(parsed.glbBuffer, 20, patchedJsonLen)),
    );
    expect(patchedJson.nodes[0].translation).toEqual([0, 0, 0]);

    const dispatched = parse3dTilePacket(buf);
    expect(dispatched.rtcCenter).toEqual(parsed.rtcCenter);
  });

  it("Phase 2: 8m islandDemGrid・江の島大橋アーチ・稚児ヶ淵/岩屋フロア・除外ボックス・橋下航空写真退避を保証する", () => {
    const enoshimaBundle = EnoshimaOpenDataBundleSchema.parse(JSON.parse(enoshimaOpenDataRaw));
    setEnoshimaOpenDataForTest(enoshimaBundle);
    expect(enoshimaBundle.islandDemGrid).toBeDefined();
    expect(enoshimaBundle.islandDemGrid!.cols).toBe(201);
    expect(enoshimaBundle.islandDemGrid!.gridStep).toBe(8);

    const n = ENOSHIMA_BRIDGE_SPEC.northLocal;
    const s = ENOSHIMA_BRIDGE_SPEC.southLocal;
    const midX = (n.x + s.x) * 0.5;
    const midZ = (n.z + s.z) * 0.5;
    expect(sampleEnoshimaBridgeY(n.x, n.z)).toBeCloseTo(3.5, 1);
    expect(sampleEnoshimaBridgeY(midX, midZ)).toBeCloseTo(6.2, 1);
    expect(sampleEnoshimaBridgeY(s.x, s.z)).toBeCloseTo(3.5, 1);
    expect(sampleEnoshimaBridgeY(midX + 30, midZ)).toBeNull();
    expect(sampleEnoshimaTerrainY(midX, midZ)).toBeCloseTo(6.2, 1);

    expect(
      sampleEnoshimaTerrainY(
        ENOSHIMA_COASTAL_FLOORS.chigogafuchi.x,
        ENOSHIMA_COASTAL_FLOORS.chigogafuchi.z,
      ),
    ).toBeGreaterThanOrEqual(ENOSHIMA_COASTAL_FLOORS.chigogafuchi.floorY);
    expect(
      sampleEnoshimaTerrainY(ENOSHIMA_COASTAL_FLOORS.iwaya.x, ENOSHIMA_COASTAL_FLOORS.iwaya.z),
    ).toBeGreaterThanOrEqual(ENOSHIMA_COASTAL_FLOORS.iwaya.floorY);

    expect(ENOSHIMA_ISLAND_HERO_EXCLUSIONS).toHaveLength(5);
    for (const box of ENOSHIMA_ISLAND_HERO_EXCLUSIONS) {
      expect(box.maxX - box.minX).toBeLessThanOrEqual(60);
      expect(box.maxZ - box.minZ).toBeLessThanOrEqual(40);
    }

    const bridgeTile = buildLiveAerialTileGeometry({
      minX: midX - 10,
      maxX: midX + 10,
      minZ: midZ - 10,
      maxZ: midZ + 10,
    });
    const bPos = bridgeTile.geometry.getAttribute("position");
    let maxBridgeAerialY = Number.NEGATIVE_INFINITY;
    for (let i = 0; i < bPos.count; i += 1) {
      maxBridgeAerialY = Math.max(maxBridgeAerialY, bPos.getY(i));
    }
    expect(maxBridgeAerialY).toBeCloseTo(-0.25, 2);
    bridgeTile.geometry.dispose();

    // 湘南港マリーナ・えのすぱ駐車場・片瀬広場・仲見世/瑞心門・コッキング苑も -0.25m 退避を保証
    const craftedZonesRel: ReadonlyArray<readonly [string, number, number]> = [
      ["shonan_port_harbor_apron", -1539.5, 811.1],
      ["shonan_port_marina_basin", -1480.0, 860.0],
      ["enoshima_spa_parking", -1767.5, 578.1],
      ["katase_dragon_plaza", -1769.0, -299.4],
      ["nakamise_mid", -1977.2, 644.7],
      ["vermilion_torii", -2012.0, 696.0],
      ["seacandle_plaza_outer_ring", -2145.9 + 26.0, 753.4],
      [
        "chigogafuchi_shelf",
        ENOSHIMA_COASTAL_FLOORS.chigogafuchi.x - ENOSHIMA_CROSSING_LOCAL.x,
        ENOSHIMA_COASTAL_FLOORS.chigogafuchi.z - ENOSHIMA_CROSSING_LOCAL.z,
      ],
    ];
    for (const [, rx, rz] of craftedZonesRel) {
      const wx = ENOSHIMA_CROSSING_LOCAL.x + rx;
      const wz = ENOSHIMA_CROSSING_LOCAL.z + rz;
      const zoneTile = buildLiveAerialTileGeometry({
        minX: wx - 8,
        maxX: wx + 8,
        minZ: wz - 8,
        maxZ: wz + 8,
      });
      const zPos = zoneTile.geometry.getAttribute("position");
      let maxY = Number.NEGATIVE_INFINITY;
      for (let i = 0; i < zPos.count; i += 1) {
        maxY = Math.max(maxY, zPos.getY(i));
      }
      expect(maxY).toBeCloseTo(-0.25, 2);
      zoneTile.geometry.dispose();
    }
  });

  it("Phase 2: EnoshimaIslandBuilder 物理コライダー数・ゼロ動的ライト・波打ち際 uniform・11視点ショートカット & i18n を保証する", () => {
    const builder = new EnoshimaSceneBuilder({ deferGlbLoads: true, muted: true });
    let lightCount = 0;
    builder.group.traverse((obj) => {
      if ((obj as THREE.Light).isLight) {
        lightCount += 1;
      }
    });
    expect(lightCount).toBe(0);

    const mockWorld = {
      createRigidBody: () => ({}),
      createCollider: () => ({ handle: 1 }),
      removeRigidBody: () => {},
    } as unknown as Parameters<EnoshimaSceneBuilder["attachPhysics"]>[0];
    const chain = {
      setTranslation() {
        return this;
      },
      setRotation() {
        return this;
      },
      setFriction() {
        return this;
      },
    };
    const mockRapier = {
      RigidBodyDesc: {
        fixed: () => ({
          setTranslation() {
            return this;
          },
        }),
      },
      ColliderDesc: {
        trimesh: () => chain,
        cuboid: () => chain,
      },
    } as unknown as Parameters<EnoshimaSceneBuilder["attachPhysics"]>[1];

    builder.attachPhysics(mockWorld, mockRapier);
    expect(builder.islandBuilder.getPhysicsColliderCount()).toBeGreaterThan(10);
    expect(builder.oceanMaterial.uniforms.uIslandSurfEnabled.value).toBe(1.0);
    expect(builder.oceanMaterial.uniforms.uChigoCenterXZ.value).toBeDefined();
    expect(builder.oceanMaterial.uniforms.uHarborCenterXZ.value).toBeDefined();
    expect(ENOSHIMA_PHASE2_SPAWNS.r134_koshigoe).toBeDefined();
    expect(ENOSHIMA_PHASE2_SPAWNS.enoshima_ohashi_mid).toBeDefined();
    expect(ENOSHIMA_PHASE2_SPAWNS.enoshima_spa_parking).toBeDefined();
    builder.dispose();

    for (const locale of SUPPORTED_LOCALES) {
      const dict = getUiTranslations(locale);
      expect(dict.enoshimaViewpointKataseBridge.length).toBeGreaterThan(0);
      expect(dict.enoshimaViewpointBronzeTorii.length).toBeGreaterThan(0);
      expect(dict.enoshimaViewpointShrineZuishinmon.length).toBeGreaterThan(0);
      expect(dict.enoshimaViewpointSeaCandleSummit.length).toBeGreaterThan(0);
      expect(dict.enoshimaViewpointChigogafuchiIwaya.length).toBeGreaterThan(0);
      expect(dict.enoshimaViewpointYachtHarbor.length).toBeGreaterThan(0);
      expect(dict.enoshimaDriveR134Koshigoe.length).toBeGreaterThan(0);
    }

    const input = new InputManager();
    const emitted: number[] = [];
    let rulesTriggered = 0;
    input.onWalkViewpoint = (idx) => emitted.push(idx);
    input.onDrivingRulesToggle = () => {
      rulesTriggered += 1;
    };
    const dispatchKey = (key: string) => {
      window.dispatchEvent(new KeyboardEvent("keydown", { key }));
    };
    if (typeof window !== "undefined") {
      input.setWalkMode(false);
      dispatchKey("1");
      expect(rulesTriggered).toBe(1);
      expect(emitted).toEqual([]);

      input.setWalkMode(true);
      for (const k of ["1", "6", "9", "0", "-"]) {
        dispatchKey(k);
      }
      expect(emitted).toEqual([1, 6, 9, 10, 11]);
    }
    input.dispose();
  });

  it("Phase 3: architecture_kit 登録・1024px PBR aoMap・トライプラナー地形 & 未テクスチャ建物ファサードシェーダー・IGN 雲 & 距離減衰海波・ゼロ動的ライトを保証する", async () => {
    expect(publicAssetsYamlRaw).toContain('id: "enoshima_architecture_kit"');
    expect(publicAssetsYamlRaw).toContain('path: "/models/enoshima_architecture_kit.glb"');

    // Node 環境でも 7 種の 1024px PBR マテリアル定義と aoMapIntensity が安全に解決される
    const suite = getEnoshimaTextures();
    const p3Keys = [
      "harborConcrete",
      "plazaGranite",
      "bridgeTile",
      "nakamisePaving",
      "shrineSteps",
      "chigogafuchiRock",
      "brickWall",
    ] as const;
    for (const key of p3Keys) {
      const spec = suite[key];
      expect(spec).toBeDefined();
      expect(spec.aoMapIntensity).toBeGreaterThan(0);
      expect(spec.normalScale).toBeGreaterThan(0);
      expect(spec.roughness).toBeGreaterThan(0);
    }
    disposeEnoshimaTextures();

    // トライプラナー地形シェーダーフック & 未テクスチャ bldg_lod2 ファサードシェーダーフック
    expect(enoshimaIslandBuilderRaw).toContain("enoshima-island-triplanar-v1");
    expect(enoshimaIslandBuilderRaw).toContain("demMat.onBeforeCompile");
    expect(enoshimaIslandBuilderRaw).toContain("uCliffTex");
    expect(enoshimaIslandBuilderRaw).toContain("uSandTex");
    expect(enoshimaIslandBuilderRaw).toContain("uFoliageTex");

    const facadeMat = new THREE.MeshStandardMaterial({ color: 0xb8c2cc });
    const nightUniform = { value: 0.75 };
    applyUntexturedFacadeShader(facadeMat, nightUniform);
    expect(facadeMat.customProgramCacheKey?.()).toBe(FACADE_PROGRAM_CACHE_ID);
    expect(facadeMat.userData.hasFacadeShader).toBe(true);
    const firstOnBeforeCompile = facadeMat.onBeforeCompile;
    applyUntexturedFacadeShader(facadeMat, nightUniform);
    expect(facadeMat.onBeforeCompile).toBe(firstOnBeforeCompile);
    facadeMat.dispose();

    // cloudShader: IGN ディザ + 球殻レイ交差 + 低スケール化
    expect(CLOUD_SHADER_GLSL).toContain("cloudInterleavedGradientNoise");
    expect(CLOUD_SHADER_GLSL).toContain("cloudSphereShellDist");
    expect(CLOUD_SHADER_GLSL).toContain("0.00028");
    expect(CLOUD_SHADER_GLSL).not.toContain("jitter = (hash(");

    // enoshimaOceanShader: 距離減衰 4 うねり + 断片シェーダー中波/毛細波
    const ocean = new EnoshimaOceanMaterial({ shoreZ: 55 });
    expect(ocean.vertexShader).toContain("swellDistFade");
    expect(ocean.vertexShader).toContain("smoothstep(180.0, 1600.0, camDist)");
    expect(ocean.fragmentShader).toContain("mediumWaveGrad");
    expect(ocean.fragmentShader).toContain("capillaryHeight");
    ocean.setIslandSurfParams({
      islandSurfEnabled: true,
      islandCenterXZ: [-2150, 770],
      islandRadiiXZ: [405, 255],
    });
    expect(ocean.uniforms.uIslandSurfEnabled.value).toBe(1.0);
    ocean.dispose();

    // EnoshimaSceneBuilder & EnoshimaIslandBuilder 全体で動的 PointLight / SpotLight がゼロ
    const builder = new EnoshimaSceneBuilder({ deferGlbLoads: true, muted: true });
    await builder.ensureGlbAssetsLoaded();
    let sceneLights = 0;
    let islandLights = 0;
    let hasDemMesh = false;
    builder.group.traverse((obj) => {
      if ((obj as THREE.Light).isLight) {
        sceneLights += 1;
      }
      if (obj.name === "EnoshimaIslandDemMesh") {
        hasDemMesh = true;
      }
    });
    builder.islandBuilder.group.traverse((obj) => {
      if ((obj as THREE.Light).isLight) {
        islandLights += 1;
      }
    });
    expect(hasDemMesh).toBe(true);
    expect(sceneLights).toBe(0);
    expect(islandLights).toBe(0);
    builder.dispose();
  });

  it("Phase 4: 江の島連続ドライブ網（R134 鎌倉〜腰越・江の島大橋・島内シーサイド道路・湘南港）の路面標高 SSOT・実 Rapier 4輪接地走行・5ドライブワープ i18n を保証する", async () => {
    const enoshimaBundle = EnoshimaOpenDataBundleSchema.parse(JSON.parse(enoshimaOpenDataRaw));
    setEnoshimaOpenDataForTest(enoshimaBundle);

    // 1. デフォルトスポーンが国道134号鎌倉高校前・西行き海側左車線であることを保証
    const enoshimaDef = DRIVE_AREA_DEFINITIONS.enoshima;
    expect(enoshimaDef.spawnLocal.x - ENOSHIMA_CROSSING_LOCAL.x).toBeCloseTo(45.0, 1);
    expect(enoshimaDef.spawnLocal.z - ENOSHIMA_CROSSING_LOCAL.z).toBeCloseTo(14.0, 1);
    expect(enoshimaDef.spawnYawRadians).toBeCloseTo(-Math.PI * 0.5, 4);

    // 2. R134 西延長が -170m から開始し、旧物理空白地帯 (-180..-240m) および東延長 (+500m)・島内道路・岸壁まで路面標高が連続する
    expect(ENOSHIMA_R134_WEST_POINTS[0]?.[0]).toBe(-170.0);
    expect(ENOSHIMA_ISLAND_DRIVE_POINTS.length).toBeGreaterThanOrEqual(8);

    const ax = ENOSHIMA_CROSSING_LOCAL.x;
    const az = ENOSHIMA_CROSSING_LOCAL.z;
    expect(sampleEnoshimaDriveSurfaceY(ax + 45, az + 14)).toBeCloseTo(10.2, 1);
    expect(sampleEnoshimaDriveSurfaceY(ax - 210, az + 11.4)).toBeCloseTo(10.2, 1);
    expect(sampleEnoshimaDriveSurfaceY(ax + 500, az + 14.0)).toBeCloseTo(10.2, 1);
    expect(
      sampleEnoshimaDriveSurfaceY(
        ax + ENOSHIMA_DRIVE_DECK_PLATFORMS_REL.kataseJunction.cx,
        az + ENOSHIMA_DRIVE_DECK_PLATFORMS_REL.kataseJunction.cz,
      ),
    ).toBeCloseTo(3.5, 1);
    expect(sampleEnoshimaDriveSurfaceY(ax - 1657, az + 658)).toBeGreaterThan(2.4);
    expect(sampleEnoshimaDriveSurfaceY(ax - 1535, az + 793)).toBeCloseTo(2.1, 1);
    expect(isPointOnEnoshimaDriveCorridor(ax - 729.3, az + 79.4)).toBe(true);
    expect(isPointOnEnoshimaDriveCorridor(ax - 1535, az + 793)).toBe(true);
    expect(isPointOnEnoshimaDriveCorridor(ax - 2145.9, az + 753.4)).toBe(false);

    // 3. 全5ドライブワープ地点のスポーン高さが路面直上に解決されること
    const warpIds = [
      "r134_kamakura",
      "r134_koshigoe",
      "enoshima_ohashi_mid",
      "enoshima_spa_parking",
      "enoshima_harbor",
    ] as const;
    for (const id of warpIds) {
      const spot = ENOSHIMA_PHASE2_SPAWNS[id];
      expect(spot, `Missing spawn ${id}`).toBeDefined();
      const driveY = sampleEnoshimaDriveSurfaceY(spot!.worldX, spot!.worldZ);
      expect(driveY, `driveSurfaceY null at ${id}`).not.toBeNull();
      const spawnY = resolveVehicleSpawnY(spot!.worldX, spot!.worldZ);
      expect(spawnY).toBeGreaterThanOrEqual(driveY! + 0.7);
    }

    // 4. 島内シーサイド道路・片瀬北詰ジャンクション下もライブ空中写真タイルが -0.25m へ退避する
    for (const [rx, rz] of [
      [
        ENOSHIMA_DRIVE_DECK_PLATFORMS_REL.kataseJunction.cx,
        ENOSHIMA_DRIVE_DECK_PLATFORMS_REL.kataseJunction.cz,
      ],
      [-1657, 658],
    ] as const) {
      const tile = buildLiveAerialTileGeometry({
        minX: ax + rx - 6,
        maxX: ax + rx + 6,
        minZ: az + rz - 6,
        maxZ: az + rz + 6,
      });
      const posAttr = tile.geometry.getAttribute("position");
      let maxY = Number.NEGATIVE_INFINITY;
      for (let i = 0; i < posAttr.count; i += 1) {
        maxY = Math.max(maxY, posAttr.getY(i));
      }
      expect(maxY).toBeCloseTo(-0.25, 2);
      tile.geometry.dispose();
    }

    // 5. 実 Rapier 物理エンジンで全5ドライブワープ地点の4輪接地・加速走行および -180..-240m 境界の無落下通過を実証
    await RAPIER.init();
    const world = new RAPIER.World({ x: 0, y: -9.81, z: 0 });
    world.timestep = 1 / 60;
    const builder = new EnoshimaSceneBuilder({ deferGlbLoads: true, muted: true });
    builder.attachPhysics(world, RAPIER);

    expect(builder.group.getObjectByName("EnoshimaIslandSeasideDrive")).toBeDefined();
    expect(builder.group.getObjectByName("KataseBridgeJunctionApron")).toBeDefined();
    expect(builder.group.getObjectByName("EnoshimaCoastalTraffic")).toBeDefined();
    expect(builder.getDrivableColliderHandles().length).toBeGreaterThan(40);
    expect(builder.getObstacleColliderHandles().length).toBeGreaterThan(55);

    const firstSpot = ENOSHIMA_PHASE2_SPAWNS.r134_kamakura!;
    const vehicle = new VehiclePhysics(
      world,
      RAPIER,
      new THREE.Vector3(
        firstSpot.worldX,
        resolveVehicleSpawnY(firstSpot.worldX, firstSpot.worldZ),
        firstSpot.worldZ,
      ),
    );
    vehicle.setDrivableColliderHandles(builder.getDrivableColliderHandles());
    vehicle.setObstacleColliderHandles(builder.getObstacleColliderHandles());

    const stepDrive = (steps: number, throttle: number): void => {
      const dt = 1 / 60;
      for (let i = 0; i < steps; i += 1) {
        vehicle.update(dt, { throttle, brake: 0, steer: 0, handbrake: false });
        world.step();
      }
    };

    try {
      for (const id of warpIds) {
        const spot = ENOSHIMA_PHASE2_SPAWNS[id]!;
        const startPos = new THREE.Vector3(
          spot.worldX,
          resolveVehicleSpawnY(spot.worldX, spot.worldZ),
          spot.worldZ,
        );
        vehicle.resetPosition(startPos, spot.yawRad);
        stepDrive(110, 0.9);
        const st = vehicle.getState();
        const travelDist = Math.hypot(st.position.x - startPos.x, st.position.z - startPos.z);
        expect(st.position.y, `${id} fell below deck`).toBeGreaterThan(1.5);
        expect(st.speedKmh, `${id} failed to accelerate on drivable collider`).toBeGreaterThan(15);
        expect(travelDist, `${id} failed to advance`).toBeGreaterThan(4.0);
      }

      // 旧物理空白地帯 (-180..-240m) の西向き連続走行で落下ゼロを保証
      const seamStart = new THREE.Vector3(
        ax - 172,
        resolveVehicleSpawnY(ax - 172, az + 14),
        az + 14,
      );
      vehicle.resetPosition(seamStart, -Math.PI * 0.5);
      stepDrive(260, 0.95);
      const afterSeam = vehicle.getState();
      expect(afterSeam.position.x - ax).toBeLessThan(-205);
      expect(afterSeam.position.y).toBeGreaterThan(9.5);
    } finally {
      builder.dispose();
      world.free();
    }

    // 6. 5ドライブワープ + 運転ヒントの 3 言語 i18n を検証
    for (const locale of SUPPORTED_LOCALES) {
      const dict = getUiTranslations(locale);
      expect(dict.enoshimaDriveR134Kamakura.length).toBeGreaterThan(0);
      expect(dict.enoshimaDriveR134Koshigoe.length).toBeGreaterThan(0);
      expect(dict.enoshimaDriveOhashi.length).toBeGreaterThan(0);
      expect(dict.enoshimaDriveParking.length).toBeGreaterThan(0);
      expect(dict.enoshimaDriveHarbor.length).toBeGreaterThan(0);
      expect(dict.enoshimaDriveHint.length).toBeGreaterThan(0);
      expect(dict.enoshimaWalkHint.length).toBeGreaterThan(0);
    }
  }, 20000);

  it("実測 enoshima_opendata.json 読込時の R134 すり抜け (-170..-65m) / 崖突出 (+65..+170m)・島 Trimesh 突出・すばな通り/腰越/七里ヶ浜/日坂上の物理空白ゼロを保証する", async () => {
    const parsedBundle = EnoshimaOpenDataBundleSchema.parse(JSON.parse(enoshimaOpenDataRaw));
    setEnoshimaOpenDataForTest(parsedBundle);
    await RAPIER.init();
    const world = new RAPIER.World({ x: 0, y: -9.81, z: 0 });
    world.timestep = 1 / 60;
    const builder = new EnoshimaSceneBuilder({ deferGlbLoads: true, muted: true });
    try {
      builder.attachPhysics(world, RAPIER);
      world.step();
      const drivableSet = new Set(builder.getDrivableColliderHandles());
      const obstacleSet = new Set(builder.getObstacleColliderHandles());
      const ax = ENOSHIMA_CROSSING_LOCAL.x;
      const az = ENOSHIMA_CROSSING_LOCAL.z;

      const probeDrivableY = (x: number, z: number): number | null => {
        const ray = new RAPIER.Ray({ x, y: 120, z }, { x: 0, y: -1, z: 0 });
        const hit = world.castRay(
          ray,
          200,
          true,
          undefined,
          undefined,
          undefined,
          undefined,
          (c) => {
            if (obstacleSet.has(c.handle)) {
              return false;
            }
            if (drivableSet.has(c.handle)) {
              return true;
            }
            return c.translation().y <= 0.2;
          },
        );
        return hit ? 120 - hit.timeOfImpact : null;
      };

      // 1. Route134Carriageway 全長 (-245..+1200m, zRel=6..17m) で y=10.2m から 15cm 以上ズレないこと
      for (let xr = -245; xr <= 1200; xr += 25) {
        for (const zr of [6.5, 11.4, 14.0, 17.0]) {
          const hitY = probeDrivableY(ax + xr, az + zr);
          expect(hitY, `R134 hole at xRel=${xr}, zRel=${zr}`).not.toBeNull();
          expect(
            Math.abs(hitY! - 10.2),
            `R134 height mismatch at xRel=${xr}, zRel=${zr}`,
          ).toBeLessThan(0.15);
        }
      }

      // 2. R134 西延長・島内シーサイド道路・すばな通りの全区間で島 Trimesh 突き出し・すき間ゼロを検証
      for (const route of [
        ENOSHIMA_R134_WEST_POINTS,
        ENOSHIMA_ISLAND_DRIVE_POINTS,
        ENOSHIMA_SUBANA_DORI_POINTS,
      ]) {
        for (let i = 0; i < route.length - 1; i += 1) {
          const [x0, y0, z0] = route[i]!;
          const [x1, y1, z1] = route[i + 1]!;
          for (const t of [0, 0.25, 0.5, 0.75, 1]) {
            const xr = x0 + (x1 - x0) * t;
            const yr = y0 + (y1 - y0) * t;
            const zr = z0 + (z1 - z0) * t;
            const hitY = probeDrivableY(ax + xr, az + zr);
            expect(hitY, `Route hole at (${xr.toFixed(1)}, ${zr.toFixed(1)})`).not.toBeNull();
            expect(
              Math.abs(hitY! - yr),
              `Route protrusion/drop at (${xr.toFixed(1)}, ${zr.toFixed(1)}): expect ${yr}, got ${hitY}`,
            ).toBeLessThan(0.35);
          }
        }
      }

      // 3. 鎌倉高校前日坂上 (-145m)・腰越市街・七里ヶ浜・江ノ島駅・リージョン全域陸地に穴がないこと
      const townChecks: ReadonlyArray<readonly [string, number, number]> = [
        ["nissaka_top", 0, -145],
        ["koshigoe_town", -810, -143],
        ["shichirigahama_inland", 500, -80],
        ["enoshima_sta", -1317.9, -490.3],
        ["katase_enoshima_sta", -1746.5, -299.4],
      ];
      for (const [label, xr, zr] of townChecks) {
        const hitY = probeDrivableY(ax + xr, az + zr);
        expect(hitY, `${label} has no drivable ground`).not.toBeNull();
        expect(hitY!, `${label} dropped into sea`).toBeGreaterThan(1.0);
      }

      // リージョン全域グリッドで1点も null（奈落）が無いこと
      for (
        let x = ENOSHIMA_TERRAIN_BOUNDS.xMin + 100;
        x <= ENOSHIMA_TERRAIN_BOUNDS.xMax - 100;
        x += 600
      ) {
        for (
          let z = ENOSHIMA_TERRAIN_BOUNDS.zMin + 100;
          z <= ENOSHIMA_TERRAIN_BOUNDS.zMax - 100;
          z += 600
        ) {
          expect(probeDrivableY(x, z), `Enoshima void at (${x}, ${z})`).not.toBeNull();
        }
      }

      // 4. 実車西向き連続走行 (xRel = -45 -> -190m) で旧落ち込み区間 (-65..-170m) を 10.2m 平坦のまま通過できること
      const vehicle = new VehiclePhysics(
        world,
        RAPIER,
        new THREE.Vector3(ax - 45, resolveVehicleSpawnY(ax - 45, az + 14), az + 14),
      );
      vehicle.setDrivableColliderHandles(builder.getDrivableColliderHandles());
      vehicle.setObstacleColliderHandles(builder.getObstacleColliderHandles());
      vehicle.resetPosition(
        new THREE.Vector3(ax - 45, resolveVehicleSpawnY(ax - 45, az + 14), az + 14),
        -Math.PI * 0.5,
      );

      let minY = Number.POSITIVE_INFINITY;
      let maxY = Number.NEGATIVE_INFINITY;
      for (let step = 0; step < 660; step += 1) {
        vehicle.update(1 / 60, { throttle: 0.9, brake: 0, steer: 0, handbrake: false });
        world.step();
        const st = vehicle.getState();
        minY = Math.min(minY, st.position.y);
        maxY = Math.max(maxY, st.position.y);
      }
      const endState = vehicle.getState();
      expect(endState.position.x - ax).toBeLessThan(-185);
      expect(minY).toBeGreaterThan(9.9);
      expect(maxY).toBeLessThan(10.6);
    } finally {
      builder.dispose();
      world.free();
      setEnoshimaOpenDataForTest(null);
    }
  }, 20000);

  it("Phase 5: 全11歩行スポット＋片瀬江ノ島駅・すばな通り・全島連絡路の路面 SSOT・無隙間物理コライダー・実 Rapier 4輪走行＆登坂を保証する", async () => {
    const parsedBundle = EnoshimaOpenDataBundleSchema.parse(JSON.parse(enoshimaOpenDataRaw));
    setEnoshimaOpenDataForTest(parsedBundle);
    await RAPIER.init();
    const world = new RAPIER.World({ x: 0, y: -9.81, z: 0 });
    world.timestep = 1 / 60;
    const builder = new EnoshimaSceneBuilder({ deferGlbLoads: true, muted: true });
    const ax = ENOSHIMA_CROSSING_LOCAL.x;
    const az = ENOSHIMA_CROSSING_LOCAL.z;

    const allNewSpotIds = [
      "slope_classic",
      "crossing_closeup",
      "r134_enoshima",
      "beach_lookback",
      "station_platform",
      "katase_bridge",
      "katase_subana",
      "bronze_torii_nakamise",
      "shrine_zuishinmon",
      "seacandle_summit",
      "chigogafuchi_iwaya",
      "yacht_harbor",
    ] as const;

    const allSpotIds = [
      "r134_kamakura",
      "r134_koshigoe",
      "enoshima_ohashi_mid",
      "enoshima_spa_parking",
      "enoshima_harbor",
      ...allNewSpotIds,
    ] as const;

    try {
      // 1. 全17ドライブ地点で sampleEnoshimaDriveSurfaceY が非 null かつ塔基部除外が不変
      for (const id of allSpotIds) {
        const spot = ENOSHIMA_PHASE2_SPAWNS[id];
        expect(spot, `Missing spawn ${id}`).toBeDefined();
        const driveY = sampleEnoshimaDriveSurfaceY(spot!.worldX, spot!.worldZ);
        expect(driveY, `driveSurfaceY null at ${id}`).not.toBeNull();
        expect(resolveVehicleSpawnY(spot!.worldX, spot!.worldZ)).toBeGreaterThanOrEqual(
          driveY! + 0.7,
        );
      }
      expect(isPointOnEnoshimaDriveCorridor(ax - 2145.9, az + 753.4)).toBe(false);

      // 2. 新設 7 本の全ポリラインで Rapier レイキャストに穴・突起がないこと
      builder.attachPhysics(world, RAPIER);
      world.step();
      const drivableSet = new Set(builder.getDrivableColliderHandles());
      const obstacleSet = new Set(builder.getObstacleColliderHandles());
      const probeDrivableY = (x: number, z: number): number | null => {
        const ray = new RAPIER.Ray({ x, y: 120, z }, { x: 0, y: -1, z: 0 });
        const hit = world.castRay(
          ray,
          200,
          true,
          undefined,
          undefined,
          undefined,
          undefined,
          (c) => {
            if (obstacleSet.has(c.handle)) {
              return false;
            }
            if (drivableSet.has(c.handle)) {
              return true;
            }
            return c.translation().y <= 0.2;
          },
        );
        return hit ? 120 - hit.timeOfImpact : null;
      };

      const newRoutes = [
        { name: "nissaka", pts: ENOSHIMA_NISSAKA_SLOPE_POINTS },
        { name: "station_access", pts: ENOSHIMA_STATION_ACCESS_POINTS },
        { name: "beach_ramp", pts: ENOSHIMA_BEACH_RAMP_POINTS },
        { name: "katase_access", pts: ENOSHIMA_KATASE_STATION_ACCESS_POINTS },
        { name: "katase_subana", pts: ENOSHIMA_KATASE_TO_SUBANA_POINTS },
        { name: "shrine_switchback", pts: ENOSHIMA_SHRINE_SWITCHBACK_POINTS },
        { name: "summit_loop", pts: ENOSHIMA_SUMMIT_LOOP_POINTS },
        { name: "west_ridge_chigo", pts: ENOSHIMA_WEST_RIDGE_CHIGOGAFUCHI_POINTS },
      ] as const;
      const probeIssues: string[] = [];
      for (const route of newRoutes) {
        for (let i = 0; i < route.pts.length - 1; i += 1) {
          const [x0, y0, z0] = route.pts[i]!;
          const [x1, y1, z1] = route.pts[i + 1]!;
          for (const t of [0, 0.25, 0.5, 0.75, 1]) {
            const xr = x0 + (x1 - x0) * t;
            const yr = y0 + (y1 - y0) * t;
            const zr = z0 + (z1 - z0) * t;
            const hitY = probeDrivableY(ax + xr, az + zr);
            if (hitY === null) {
              probeIssues.push(
                `${route.name} NULL (${xr.toFixed(1)}, ${zr.toFixed(1)}) expect=${yr}`,
              );
            } else if (Math.abs(hitY - yr) >= 0.35) {
              probeIssues.push(
                `${route.name} DIFF (${xr.toFixed(1)}, ${zr.toFixed(1)}) expect=${yr.toFixed(2)} got=${hitY.toFixed(2)}`,
              );
            }
          }
        }
      }
      expect(probeIssues, probeIssues.join("; ")).toEqual([]);

      // 3. 新設12地点すべてで実 Rapier 4輪接地・加速走行が成立すること
      const firstSpot = ENOSHIMA_PHASE2_SPAWNS.slope_classic!;
      const vehicle = new VehiclePhysics(
        world,
        RAPIER,
        new THREE.Vector3(
          firstSpot.worldX,
          resolveVehicleSpawnY(firstSpot.worldX, firstSpot.worldZ),
          firstSpot.worldZ,
        ),
      );
      vehicle.setDrivableColliderHandles(builder.getDrivableColliderHandles());
      vehicle.setObstacleColliderHandles(builder.getObstacleColliderHandles());

      const stepDrive = (steps: number, throttle: number): void => {
        const dt = 1 / 60;
        for (let i = 0; i < steps; i += 1) {
          vehicle.update(dt, { throttle, brake: 0, steer: 0, handbrake: false });
          world.step();
        }
      };

      for (const id of allNewSpotIds) {
        const spot = ENOSHIMA_PHASE2_SPAWNS[id]!;
        const startPos = new THREE.Vector3(
          spot.worldX,
          resolveVehicleSpawnY(spot.worldX, spot.worldZ),
          spot.worldZ,
        );
        vehicle.resetPosition(startPos, spot.yawRad);
        // 14% 登坂を含む全12地点でサスペンション接地後の実車加速を確認するため 140 step (2.33s) 走行
        stepDrive(140, 0.9);
        const st = vehicle.getState();
        const travelDist = Math.hypot(st.position.x - startPos.x, st.position.z - startPos.z);
        expect(
          st.position.y,
          `${id} fell into sea (y=${st.position.y.toFixed(2)})`,
        ).toBeGreaterThan(0.35);
        expect(
          st.speedKmh,
          `${id} failed to accelerate (speed=${st.speedKmh.toFixed(1)})`,
        ).toBeGreaterThan(12);
        expect(
          travelDist,
          `${id} failed to advance (dist=${travelDist.toFixed(2)})`,
        ).toBeGreaterThan(3.5);
      }

      // 4. 連続通過・実車登坂検証（駅ホーム・七里ヶ浜浜降りスロープ上り・女坂スロープ上り）
      const platStart = new THREE.Vector3(
        ax - 120.0,
        resolveVehicleSpawnY(ax - 120.0, az - 7.62),
        az - 7.62,
      );
      vehicle.resetPosition(platStart, Math.atan2(-144.35, -12.54));
      let minPlatY = Number.POSITIVE_INFINITY;
      for (let i = 0; i < 180; i += 1) {
        vehicle.update(1 / 60, { throttle: 0.85, brake: 0, steer: 0, handbrake: false });
        world.step();
        minPlatY = Math.min(minPlatY, vehicle.getState().position.y);
      }
      expect(vehicle.getState().position.x - ax).toBeLessThan(-130.0);
      expect(minPlatY).toBeGreaterThan(10.7);

      const beachClimbStart = new THREE.Vector3(
        ax - 54.0,
        resolveVehicleSpawnY(ax - 54.0, az + 27.14),
        az + 27.14,
      );
      vehicle.resetPosition(beachClimbStart, Math.atan2(42.0, -4.8));
      stepDrive(240, 1.0);
      expect(
        vehicle.getState().position.y,
        `Beach ramp climb failed: start=${beachClimbStart.y.toFixed(2)}, end=${vehicle.getState().position.y.toFixed(2)}`,
      ).toBeGreaterThan(beachClimbStart.y + 1.5);

      const switchbackStart = new THREE.Vector3(
        ax - 2010.0,
        resolveVehicleSpawnY(ax - 2010.0, az + 696.5),
        az + 696.5,
      );
      vehicle.resetPosition(switchbackStart, Math.atan2(36.0, 8.0));
      stepDrive(240, 1.0);
      expect(
        vehicle.getState().position.y,
        `Switchback climb failed: start=${switchbackStart.y.toFixed(2)}, end=${vehicle.getState().position.y.toFixed(2)}`,
      ).toBeGreaterThan(switchbackStart.y + 1.5);

      // 5. 3言語 i18n と index.html の katase_subana ボタン存在確認
      for (const locale of SUPPORTED_LOCALES) {
        const dict = getUiTranslations(locale);
        expect(dict.enoshimaDriveKataseStation.length).toBeGreaterThan(0);
        expect(dict.enoshimaDriveHint.length).toBeGreaterThan(0);
      }
      expect(indexHtmlRaw).toContain('data-enoshima-drive="katase_subana"');
    } finally {
      builder.dispose();
      world.free();
      setEnoshimaOpenDataForTest(null);
    }
  }, 25000);
});
