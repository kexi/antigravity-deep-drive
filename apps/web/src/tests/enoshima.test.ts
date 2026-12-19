import * as THREE from "three";
import { describe, expect, it } from "vitest";
import enoshimaOpenDataRaw from "../../public/data/enoshima_opendata.json?raw";
import urbanOpenDataRaw from "../../public/data/tokyo_urban_opendata.json?raw";
import { buildLiveAerialTileGeometry } from "../city/gsiAerialGroundSystem";
import {
  ENOSHIMA_CROSSING_CYCLE_SEC,
  ENOSHIMA_FLASH_HDR_EMISSIVE,
  EnoshimaCrossingController,
  evaluateEnoshimaCrossingState,
} from "../city/enoshimaCrossingController";
import { EnoshimaSceneBuilder } from "../city/enoshimaSceneBuilder";
import { CameraController } from "../core/cameraController";
import {
  ENOSHIMA_VIEWPOINTS,
  FirstPersonWalkController,
  type EnoshimaViewpointId,
} from "../core/firstPersonWalkController";
import {
  ENOSHIMA_CROSSING_LOCAL,
  ENOSHIMA_CROSSING_WGS84,
  ENOSHIMA_HERO_EXCLUSION_BOX,
  EnoshimaOpenDataBundleSchema,
  isInsideEnoshimaHeroBox,
  isInsideEnoshimaRegion,
  isOnEnoshimaIsland,
  sampleEnoshimaTerrainY,
  setEnoshimaOpenDataForTest,
} from "../openData/enoshimaTerrain";
import { GREATER_TOKYO_LANDMARK_COORDS, localToWgs84, wgs84ToLocal } from "../openData/geoCoords";
import { sampleWorldGroundY } from "../openData/gsiPlateauLoader";
import { UrbanOpenDataBundleSchema } from "../openData/urbanOpenData";
import { BloomFxaaPass } from "../shaders/bloomFxaaPass";
import { EnoshimaOceanMaterial } from "../shaders/enoshimaOceanShader";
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
});
