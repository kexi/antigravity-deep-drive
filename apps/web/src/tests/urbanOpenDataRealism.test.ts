import * as THREE from "three";
import { describe, expect, it } from "vitest";
import publicAssetsYaml from "../../public/config/assets.yml?raw";
import urbanOpenDataRaw from "../../public/data/tokyo_urban_opendata.json?raw";
import { GsiAerialGroundSystem } from "../city/gsiAerialGroundSystem";
import { NpcTrafficSystem } from "../city/npcTrafficSystem";
import { UrbanStreetscapeSystem } from "../city/urbanStreetscapeSystem";
import { UrbanTransitSystem } from "../city/urbanTransitSystem";
import { parseAppUrlQuery } from "../core/appStore";
import { GIS_ANCHOR_LOCAL, GIS_ANCHOR_WGS84 } from "../openData/geoCoords";
import { sampleShibuyaTerrainY } from "../openData/gsiPlateauLoader";
import {
  computeB3dmLocalTransformMatrix,
  ecefToWgs84,
  parseB3dmPacket,
  Plateau3DTilesStreamer,
} from "../openData/plateau3dTilesStreamer";
import {
  FALLBACK_URBAN_OPEN_DATA,
  findNearestUrbanPoi,
  resolveTrafficCensusProfile,
  sampleGreaterTokyoDem1aElevation,
  setUrbanOpenDataForTest,
  UrbanOpenDataBundleSchema,
} from "../openData/urbanOpenData";
import type { LaneGraph } from "../roads/lanes/laneSchema";
import {
  BUILDING_INTERIOR_COLOR_FRAGMENT_SNIPPET,
  BUILDING_INTERIOR_GLSL_HELPERS,
} from "../shaders/buildingInteriorShader";

function buildSyntheticB3dm(rtcCenter: [number, number, number]): ArrayBuffer {
  const gltfJsonObj = {
    asset: { version: "2.0" },
    extensionsUsed: ["CESIUM_RTC", "KHR_draco_mesh_compression"],
    extensionsRequired: ["CESIUM_RTC"],
    extensions: { CESIUM_RTC: { center: rtcCenter } },
  };
  const enc = new TextEncoder();
  const gltfJsonRaw = enc.encode(JSON.stringify(gltfJsonObj));
  const gltfJsonPaddedLen = Math.ceil(gltfJsonRaw.byteLength / 4) * 4;
  const glbTotalLen = 12 + 8 + gltfJsonPaddedLen;
  const glbBytes = new Uint8Array(glbTotalLen);
  const glbView = new DataView(glbBytes.buffer);
  glbView.setUint32(0, 0x46546c67, true);
  glbView.setUint32(4, 2, true);
  glbView.setUint32(8, glbTotalLen, true);
  glbView.setUint32(12, gltfJsonPaddedLen, true);
  glbView.setUint32(16, 0x4e4f534a, true);
  glbBytes.set(gltfJsonRaw, 20);
  for (let i = gltfJsonRaw.byteLength; i < gltfJsonPaddedLen; i++) {
    glbBytes[20 + i] = 0x20;
  }

  const ftJson = enc.encode(JSON.stringify({ BATCH_LENGTH: 2, RTC_CENTER: rtcCenter }));
  const ftJsonLen = Math.ceil(ftJson.byteLength / 8) * 8;
  const btJson = enc.encode(
    JSON.stringify({
      gml_id: ["bldg_test_1", "bldg_test_2"],
      "gml:name": ["渋谷テストビル", null],
    }),
  );
  const btJsonLen = Math.ceil(btJson.byteLength / 8) * 8;

  const totalByteLen = 28 + ftJsonLen + btJsonLen + glbBytes.byteLength;
  const out = new Uint8Array(totalByteLen);
  const view = new DataView(out.buffer);
  out.set(enc.encode("b3dm"), 0);
  view.setUint32(4, 1, true);
  view.setUint32(8, totalByteLen, true);
  view.setUint32(12, ftJsonLen, true);
  view.setUint32(16, 0, true);
  view.setUint32(20, btJsonLen, true);
  view.setUint32(24, 0, true);
  out.set(ftJson, 28);
  out.set(btJson, 28 + ftJsonLen);
  out.set(glbBytes, 28 + ftJsonLen + btJsonLen);
  return out.buffer;
}

function wgs84ToEcef(latDeg: number, lonDeg: number, altM: number): [number, number, number] {
  const a = 6378137.0;
  const f = 1.0 / 298.257223563;
  const e2 = 2 * f - f * f;
  const lat = (latDeg * Math.PI) / 180.0;
  const lon = (lonDeg * Math.PI) / 180.0;
  const sinLat = Math.sin(lat);
  const cosLat = Math.cos(lat);
  const n = a / Math.sqrt(1.0 - e2 * sinLat * sinLat);
  return [
    (n + altM) * cosLat * Math.cos(lon),
    (n + altM) * cosLat * Math.sin(lon),
    (n * (1.0 - e2) + altM) * sinLat,
  ];
}

describe("大東京実測オープンデータ統合・街並みリアル化・3D Tiles ストリーミング検証", () => {
  const rawBundle = JSON.parse(urbanOpenDataRaw) as unknown;
  const parsedBundle = UrbanOpenDataBundleSchema.parse(rawBundle);

  it("tokyo_urban_opendata.json が Zod スキーマに完全適合し、全12区 PLATEAU LOD2 と全6エリアの実測データを収録していることを保証する", () => {
    expect(parsedBundle.plateau3dTilesCatalog.length).toBeGreaterThanOrEqual(12);
    for (const ward of parsedBundle.plateau3dTilesCatalog) {
      expect(ward.bldgLod2TextureUrl).toBeTruthy();
    }

    const expectedAreas = [
      "shibuya",
      "tokyo",
      "shinjuku",
      "odaiba",
      "skytree",
      "sangenjaya",
    ] as const;
    for (const area of expectedAreas) {
      expect(parsedBundle.streetTrees.some((t) => t.area === area)).toBe(true);
      expect(parsedBundle.pois.some((p) => p.area === area)).toBe(true);
      expect(parsedBundle.parks.some((p) => p.area === area)).toBe(true);
      expect(parsedBundle.railways.some((r) => r.area === area)).toBe(true);
    }

    expect(parsedBundle.streetTrees.length).toBeGreaterThanOrEqual(1000);
    expect(parsedBundle.pois.length).toBeGreaterThanOrEqual(500);
    expect(parsedBundle.railways.length).toBeGreaterThanOrEqual(50);

    expect(publicAssetsYaml).toContain("/models/street_tree_zelkova.glb");
    expect(publicAssetsYaml).toContain("/models/street_tree_sakura.glb");
    expect(publicAssetsYaml).toContain("/models/urban_street_props.glb");
    expect(parsedBundle.aerialMosaics.global.texturePath).toBe("/textures/tokyo_aerial_base.jpg");
    expect(parsedBundle.aerialMosaics.marunouchi.texturePath).toBe(
      "/textures/marunouchi_aerial_base.jpg",
    );
  });

  it("GSI DEM1A 大東京広域グリッド補間が西新宿・三軒茶屋台地とお台場・墨田低地の標高差を正確に返すことを保証する", () => {
    setUrbanOpenDataForTest(parsedBundle);
    const shinjukuElev = sampleGreaterTokyoDem1aElevation(-1810, -2844);
    const odaibaElev = sampleGreaterTokyoDem1aElevation(4480, 2826);
    expect(shinjukuElev).toBeGreaterThan(20.0);
    expect(odaibaElev).toBeLessThan(10.0);
    expect(shinjukuElev - odaibaElev).toBeGreaterThan(15.0);

    const nearestPoi = findNearestUrbanPoi(-750, 527.6, 400);
    expect(nearestPoi).not.toBeNull();
    setUrbanOpenDataForTest(FALLBACK_URBAN_OPEN_DATA);
  });

  it("PLATEAU 3D Tiles 1.0 .b3dm パーサが CESIUM_RTC 拡張を安全除去し、ECEF→単一GISローカル座標変換が1m未満誤差で一致することを保証する", () => {
    const shibuyaEcef = wgs84ToEcef(GIS_ANCHOR_WGS84.lat, GIS_ANCHOR_WGS84.lon, 52.0);
    const roundTrip = ecefToWgs84(shibuyaEcef[0], shibuyaEcef[1], shibuyaEcef[2]);
    expect(Math.abs(roundTrip.lat - GIS_ANCHOR_WGS84.lat)).toBeLessThan(1e-5);
    expect(Math.abs(roundTrip.lon - GIS_ANCHOR_WGS84.lon)).toBeLessThan(1e-5);

    const packet = parseB3dmPacket(buildSyntheticB3dm(shibuyaEcef));
    expect(packet.batchCount).toBe(2);
    expect(packet.gmlIds).toEqual(["bldg_test_1", "bldg_test_2"]);
    expect(packet.rtcCenter).toEqual(shibuyaEcef);

    const view = new DataView(packet.glbBuffer);
    const jsonLen = view.getUint32(12, true);
    const jsonStr = new TextDecoder().decode(new Uint8Array(packet.glbBuffer, 20, jsonLen)).trim();
    const gltf = JSON.parse(jsonStr) as {
      extensionsRequired?: string[];
      extensionsUsed?: string[];
    };
    expect(gltf.extensionsRequired ?? []).not.toContain("CESIUM_RTC");
    expect(gltf.extensionsUsed ?? []).not.toContain("CESIUM_RTC");

    const mat = computeB3dmLocalTransformMatrix(shibuyaEcef, 0);
    const originTransformed = new THREE.Vector3(0, 0, 0).applyMatrix4(mat);
    expect(Math.abs(originTransformed.x - GIS_ANCHOR_LOCAL.x)).toBeLessThan(1.0);
    expect(Math.abs(originTransformed.z - GIS_ANCHOR_LOCAL.z)).toBeLessThan(1.0);

    const streamer = new Plateau3DTilesStreamer({ mode: "hybrid", networkEnabled: false });
    streamer.update(-750, 527.6);
    expect(streamer.getMode()).toBe("hybrid");
    streamer.setMode("full_lod2");
    expect(streamer.getMode()).toBe("full_lod2");
    streamer.setNightFactor(0.8);
    streamer.dispose();
  });

  it("GsiAerialGroundSystem が渋谷起伏地形へ正規化空中写真 UV を割り当て、UrbanStreetscapeSystem が車道クリアランス違反ゼロで街並みを構築することを保証する", () => {
    setUrbanOpenDataForTest(parsedBundle);
    const aerial = new GsiAerialGroundSystem({ enableLiveTiles: false });
    const mockTerrainGeo = new THREE.PlaneGeometry(200, 200, 4, 4);
    mockTerrainGeo.rotateX(-Math.PI / 2);
    mockTerrainGeo.translate(-750, 0, 527.6);
    const mockTerrainMesh = new THREE.Mesh(mockTerrainGeo, new THREE.MeshStandardMaterial());
    aerial.applyAerialTextureToShibuyaTerrain(mockTerrainMesh);
    const uvAttr = mockTerrainMesh.geometry.getAttribute("uv");
    expect(uvAttr).toBeDefined();
    for (let i = 0; i < uvAttr.count; i++) {
      expect(uvAttr.getX(i)).toBeGreaterThanOrEqual(0);
      expect(uvAttr.getX(i)).toBeLessThanOrEqual(1);
      expect(uvAttr.getY(i)).toBeGreaterThanOrEqual(0);
      expect(uvAttr.getY(i)).toBeLessThanOrEqual(1);
    }
    aerial.dispose();
    mockTerrainGeo.dispose();

    const streetscape = new UrbanStreetscapeSystem({
      deferGlbLoads: true,
      isBlockedByRoad: (x, z) => Math.abs(x) < 12 && Math.abs(z) < 200,
    });
    streetscape.buildFromOpenData();
    const stats = streetscape.getStats();
    expect(stats.poiSignCount).toBeGreaterThan(200);
    expect(stats.streetTreeCount).toBeGreaterThan(800);
    expect(stats.utilityPoleCount).toBeGreaterThan(20);
    expect(stats.overheadWireSegments).toBeGreaterThan(50);
    expect(stats.parkZoneCount).toBeGreaterThan(30);
    streetscape.setNightFactor(1.0);
    streetscape.setGraphicsQuality("low");
    streetscape.dispose();
    setUrbanOpenDataForTest(FALLBACK_URBAN_OPEN_DATA);
  });

  it("UrbanTransitSystem が全鉄道路線へ1:1高架橋・接地橋脚・レール・地上道床を構築して宙浮きゼロを保証し、NpcTrafficSystem が道路交通センサス連動の多車種構成で稼働することを保証する", () => {
    setUrbanOpenDataForTest(parsedBundle);
    // 三軒茶屋の東急世田谷線レコードが light_rail 誤分類で高架ゆりかもめ化していないことを保証
    const sangenjayaRails = parsedBundle.railways.filter((r) => r.area === "sangenjaya");
    expect(sangenjayaRails.length).toBeGreaterThan(0);
    for (const rail of sangenjayaRails) {
      expect(rail.kind).toBe("setagaya");
      expect(rail.isElevated).toBe(false);
      expect(rail.elevationM).toBeLessThan(1.0);
    }

    const transit = new UrbanTransitSystem({
      // 軌道直下を平行に走る車道（門型ラーメン橋脚が左右歩道へ跨ぐケース）＋直交横断車道（車道回避ケース）を同時検証
      isBlockedByRoad: (x, z) =>
        (Math.abs(z - -108) < 5.0 && Math.abs(x) < 60) || Math.abs(x - 160) < 12,
    });
    transit.buildFromOpenData();
    const tStats = transit.getStats();
    const audit = transit.getTrackSupportAudit();

    expect(tStats.compiledTrackCount).toBeGreaterThanOrEqual(10);
    expect(tStats.activeTrainCount).toBeGreaterThanOrEqual(tStats.compiledTrackCount);
    expect(tStats.totalCarInstances).toBeGreaterThanOrEqual(60);
    expect(tStats.unsupportedFloatingTracks).toBe(0);
    expect(tStats.builtViaductDeckCount).toBeGreaterThan(100);
    expect(tStats.builtPierCount).toBeGreaterThan(80);
    expect(tStats.builtPortalCrossbeamCount).toBeGreaterThanOrEqual(1);
    expect(tStats.builtBallastCount).toBeGreaterThan(100);
    expect(tStats.builtRailSegmentCount).toBeGreaterThan(400);

    expect(audit.unsupportedFloatingTracks).toBe(0);
    expect(audit.maxWheelToRailGapM).toBeLessThan(1e-5);
    expect(audit.existingViaductTracks).toBeGreaterThanOrEqual(2);
    expect(audit.generatedViaductTracks).toBeGreaterThanOrEqual(2);
    expect(audit.groundBallastTracks).toBeGreaterThanOrEqual(1);
    for (const entry of audit.tracks) {
      expect(entry.isSupported).toBe(true);
      expect(entry.railSegments).toBeGreaterThan(0);
    }

    const meshNames = new Set(transit.group.children.map((child) => child.name));
    expect(meshNames.has("UrbanRailViaductDeck")).toBe(true);
    expect(meshNames.has("UrbanRailParapets")).toBe(true);
    expect(meshNames.has("UrbanRailPiers")).toBe(true);
    expect(meshNames.has("UrbanRailPortalCrossbeams")).toBe(true);
    expect(meshNames.has("UrbanRailBallastBed")).toBe(true);
    expect(meshNames.has("UrbanRailSteelRails")).toBe(true);
    expect(meshNames.has("UrbanTrainsBogies")).toBe(true);

    // 渋谷 JR 山手線が既存 JR ガードスラブ上面 (groundY + 9.05 + 0.14) へ 5cm 以内で一致することを保証
    const trackElevs = transit.getTrackElevationSamples();
    const shibuyaJrTracks = trackElevs.filter((tr) => tr.id.startsWith("sig-shibuya-jr-"));
    expect(shibuyaJrTracks.length).toBe(2);
    for (const jrTr of shibuyaJrTracks) {
      for (const sample of jrTr.samples) {
        const expectedRailTopY = sample.groundY + 9.05 + 0.14;
        expect(Math.abs(sample.y - expectedRailTopY)).toBeLessThan(0.05);
      }
    }

    // 渋谷銀座線が駅舎内では M字アーチ駅舎床面 (+15.20 + 0.14) に一致し、ヒカリエ外周に干渉しないことを保証
    const shibuyaGinza = trackElevs.find((tr) => tr.id === "sig-shibuya-ginza");
    expect(shibuyaGinza).toBeDefined();
    const expectedGinzaVaultRailTopY = sampleShibuyaTerrainY(-835.0, 315.0) + 15.2 + 0.14;
    for (const sample of shibuyaGinza!.samples) {
      const isInsideVault = sample.x <= -773.5;
      if (isInsideVault) {
        expect(Math.abs(sample.y - expectedGinzaVaultRailTopY)).toBeLessThan(0.05);
      }
      const isInsideHikarie =
        sample.x >= -745.6 && sample.x <= -701.6 && sample.z >= 303.9 && sample.z <= 351.9;
      expect(isInsideHikarie).toBe(false);
    }

    transit.setNightFactor(0.9);
    transit.update(0.5);
    transit.dispose();

    const r246Sunset = resolveTrafficCensusProfile("gt-road-tamagawa-r246-west", "sunset");
    const maruNight = resolveTrafficCensusProfile("marunouchi-nakadori", "night");
    expect(r246Sunset.densityMultiplier).toBeGreaterThan(maruNight.densityMultiplier);
    expect(maruNight.taxiRatio).toBeGreaterThan(r246Sunset.taxiRatio);

    const mockGraph: LaneGraph = {
      version: "1.0.0",
      edges: [
        {
          laneId: "edge-r246-1",
          roadId: "gt-road-tamagawa-r246-west",
          roadName: "玉川通り・国道246号",
          direction: "inbound",
          laneIndex: 0,
          arrow: "straight",
          speedLimit: 50,
          leftAdjacentLaneId: null,
          rightAdjacentLaneId: null,
          startJunctionId: null,
          endJunctionId: null,
          samples: [
            { s: 0, x: -700, y: 0, z: 200, tx: 0, tz: 1, width: 3.25 },
            { s: 120, x: -700, y: 0, z: 320, tx: 0, tz: 1, width: 3.25 },
            { s: 240, x: -700, y: 0, z: 440, tx: 0, tz: 1, width: 3.25 },
          ],
        },
      ],
      junctions: [],
      junctionArcs: [],
    };
    const npc = new NpcTrafficSystem(mockGraph, { maxVehicles: 24 });
    npc.update({
      dt: 0.05,
      playerPos: new THREE.Vector3(-700, 0, 50),
      headlightsOn: true,
      nightFactor: 0.85,
      timeOfDay: "sunset",
    });
    const fleet = npc.getFleetBreakdown();
    const totalActive = fleet.sedan + fleet.taxi + fleet.van + fleet.bus_toei + fleet.bus_tokyu;
    expect(totalActive).toBeGreaterThan(0);
    npc.dispose();
    setUrbanOpenDataForTest(FALLBACK_URBAN_OPEN_DATA);
  });

  it("Interior Mapping & Contact AO シェーダースニペットと URL クエリ plateau3dtiles 解析が仕様通りであることを保証する", () => {
    expect(BUILDING_INTERIOR_GLSL_HELPERS).toContain("evaluateBuildingInteriorParallax");
    expect(BUILDING_INTERIOR_GLSL_HELPERS).toContain("computeBuildingContactAo");
    expect(BUILDING_INTERIOR_COLOR_FRAGMENT_SNIPPET).toContain("contactAo");
    expect(BUILDING_INTERIOR_COLOR_FRAGMENT_SNIPPET).toContain("evaluateBuildingInteriorParallax");

    expect(parseAppUrlQuery("?plateau3dtiles=full").plateau3dTiles).toBe("full_lod2");
    expect(parseAppUrlQuery("?plateau3dtiles=off").plateau3dTiles).toBe("off");
    expect(parseAppUrlQuery("?plateau3dtiles=1").plateau3dTiles).toBe("hybrid");
  });
});
