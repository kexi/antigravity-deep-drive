import * as THREE from "three";
import { describe, expect, it } from "vitest";
import publicAssetsYamlRaw from "../../public/config/assets.yml?raw";
import enoshimaOpenDataRaw from "../../public/data/enoshima_opendata.json?raw";
import urbanOpenDataRaw from "../../public/data/tokyo_urban_opendata.json?raw";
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
  ENOSHIMA_BRIDGE_SPEC,
  ENOSHIMA_COASTAL_FLOORS,
  ENOSHIMA_CROSSING_LOCAL,
  ENOSHIMA_CROSSING_WGS84,
  ENOSHIMA_HERO_EXCLUSION_BOX,
  ENOSHIMA_ISLAND_HERO_EXCLUSIONS,
  EnoshimaOpenDataBundleSchema,
  isInsideEnoshimaHeroBox,
  isInsideEnoshimaRegion,
  isOnEnoshimaIsland,
  sampleEnoshimaBridgeY,
  sampleEnoshimaTerrainY,
  setEnoshimaOpenDataForTest,
} from "../openData/enoshimaTerrain";
import { GREATER_TOKYO_LANDMARK_COORDS, localToWgs84, wgs84ToLocal } from "../openData/geoCoords";
import { sampleWorldGroundY } from "../openData/gsiPlateauLoader";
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
});
