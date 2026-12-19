import * as THREE from "three";
import RAPIER from "@dimforge/rapier3d-compat";
import { describe, expect, it } from "vitest";
import publicAssetsYaml from "../../public/config/assets.yml?raw";
import urbanOpenDataRaw from "../../public/data/tokyo_urban_opendata.json?raw";
import {
  buildLiveAerialTileGeometry,
  computeAerialPrefetchTileCoords,
  GsiAerialGroundSystem,
  isTileEntirelyInMarunouchiRotated,
} from "../city/gsiAerialGroundSystem";
import { NpcTrafficSystem } from "../city/npcTrafficSystem";
import { shouldPlaceFlatParkLawn, UrbanStreetscapeSystem } from "../city/urbanStreetscapeSystem";
import { UrbanTransitSystem } from "../city/urbanTransitSystem";
import { parseAppUrlQuery } from "../core/appStore";
import { GIS_ANCHOR_LOCAL, GIS_ANCHOR_WGS84 } from "../openData/geoCoords";
import {
  computeShibuyaVisualTerrainOffset,
  resolveVehicleSpawnY,
  sampleShibuyaTerrainY,
  sampleWorldGroundY,
  SHIBUYA_TERRAIN_BOUNDS,
} from "../openData/gsiPlateauLoader";
import { VehiclePhysics } from "../physics/vehicle";
import {
  computeB3dmLocalTransformMatrix,
  computeEmergeOffsetY,
  computeLeafTilePriorityDistance,
  ecefToWgs84,
  groundB3dmSceneToWorldTerrain,
  LEAF_EMERGE_DEPTH_M,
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
    expect(publicAssetsYaml).toContain("/models/npc_vehicles.glb");
    expect(publicAssetsYaml).toContain("/models/urban_trains.glb");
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
    expect(streamer.getGroundingAudit().floatingBuildingCount).toBe(0);
    streamer.dispose();
  });

  it("groundB3dmSceneToWorldTerrain が高標高台地（T.P.+30m超）の複数棟 .b3dm 建物を _batchid / 連結成分単位で地表へ厳密接地し、車道・除外領域・空中橋梁スラブを除外することを保証する", () => {
    // ユーザー報告地点 (35.675570°N, 139.716230°E ≒ X:439.1, Z:-1508.2) の高標高 T.P.+33m 想定
    const buildBoxVerts = (
      cx: number,
      minY: number,
      maxY: number,
      cz: number,
      half = 6,
    ): number[] => [
      cx - half,
      minY,
      cz - half,
      cx + half,
      minY,
      cz - half,
      cx + half,
      maxY,
      cz + half,
      cx - half,
      minY,
      cz + half,
      cx + half,
      maxY,
      cz - half,
      cx - half,
      maxY,
      cz + half,
    ];

    // 1. _batchid あり: 傾斜地の上下 2 棟（T.P.+35m / +24m）＋車道重複 1 棟＋除外ボックス重複 1 棟
    const posA = buildBoxVerts(440, 35, 55, -1510); // 生存: 高さ 20m
    const posB = buildBoxVerts(480, 24, 36, -1520); // 生存: 高さ 12m
    const posRoad = buildBoxVerts(650, 32, 48, -1508); // 第一京浜車道上 -> 除外
    const posExcl = buildBoxVerts(500, 30, 50, -860); // tokyo 除外領域内 -> 除外

    const mergedPos = new Float32Array([...posA, ...posB, ...posRoad, ...posExcl]);
    const batchIds = new Float32Array([
      0, 0, 0, 0, 0, 0, 1, 1, 1, 1, 1, 1, 2, 2, 2, 2, 2, 2, 3, 3, 3, 3, 3, 3,
    ]);
    const geo = new THREE.BufferGeometry();
    geo.setAttribute("position", new THREE.BufferAttribute(mergedPos, 3));
    geo.setAttribute("_batchid", new THREE.BufferAttribute(batchIds, 1));
    const mesh = new THREE.Mesh(geo, new THREE.MeshStandardMaterial());
    const root = new THREE.Group();
    root.add(mesh);

    const res = groundB3dmSceneToWorldTerrain(root, {
      rtcCenter: null,
      layer: "bldg_lod2",
      mode: "hybrid",
      exclusionBoxes: [{ minX: -345, maxX: 820, minZ: -880, maxZ: 920 }],
      sampleGroundY: () => 0,
      isBlockedByRoad: (x, z, r) => Math.abs(x - 650) <= 12 + r && z < -766,
    });

    expect(res.groundedBuildings).toBe(2);
    expect(res.culledBuildings).toBe(2);
    expect(res.floatingBuildings).toBe(0);
    expect(res.maxFloatAboveGroundM).toBe(0);
    expect(res.survivingTriangles).toBe(4);
    expect(mesh.visible).toBe(true);

    // 生存した 2 棟（batch 0, 1）双方が y = -0.65m へ厳密接地し、建物高さ（20m / 12m）が保存されていること
    const posAttr = geo.getAttribute("position");
    const minMaxForBatch = (targetBid: number): { minY: number; maxY: number } => {
      let minY = Infinity;
      let maxY = -Infinity;
      for (let i = 0; i < posAttr.count; i++) {
        if (Math.round(batchIds[i]) !== targetBid) continue;
        const y = posAttr.getY(i);
        if (y < minY) minY = y;
        if (y > maxY) maxY = y;
      }
      return { minY, maxY };
    };
    const b0 = minMaxForBatch(0);
    const b1 = minMaxForBatch(1);
    expect(Math.abs(b0.minY - -0.65)).toBeLessThan(1e-4);
    expect(Math.abs(b0.maxY - 19.35)).toBeLessThan(1e-4);
    expect(Math.abs(b1.minY - -0.65)).toBeLessThan(1e-4);
    expect(Math.abs(b1.maxY - 11.35)).toBeLessThan(1e-4);
    geo.dispose();

    // 2. _batchid なし（面ごとに頂点分割された実 BoxGeometry 2 棟の結合）でも Union-Find + 頂点ウェルディングで 2 棟が個別に接地すること
    const box1 = new THREE.BoxGeometry(12, 14, 12).toNonIndexed();
    box1.translate(420, 39, -1550); // y ∈ [32, 46]
    const box2 = new THREE.BoxGeometry(12, 10, 12).toNonIndexed();
    box2.translate(460, 46, -1560); // y ∈ [41, 51]
    const p1 = box1.getAttribute("position").array as Float32Array;
    const p2 = box2.getAttribute("position").array as Float32Array;
    const ufPos = new Float32Array(p1.length + p2.length);
    ufPos.set(p1, 0);
    ufPos.set(p2, p1.length);
    const ufGeo = new THREE.BufferGeometry();
    ufGeo.setAttribute("position", new THREE.BufferAttribute(ufPos, 3));
    const ufMesh = new THREE.Mesh(ufGeo, new THREE.MeshStandardMaterial());
    const ufRoot = new THREE.Group();
    ufRoot.add(ufMesh);
    const ufRes = groundB3dmSceneToWorldTerrain(ufRoot, {
      rtcCenter: null,
      layer: "bldg_lod2",
      mode: "hybrid",
      exclusionBoxes: [],
      sampleGroundY: () => 0,
      isBlockedByRoad: () => false,
    });
    expect(ufRes.groundedBuildings).toBe(2);
    expect(ufRes.floatingBuildings).toBe(0);
    expect(ufRes.maxFloatAboveGroundM).toBe(0);
    box1.dispose();
    box2.dispose();
    ufGeo.dispose();

    // 3. 橋脚を持たない空中橋梁スラブ (brid_lod2) は宙浮き防止のため完全除外されること
    const bridGeo = new THREE.BoxGeometry(24, 1.5, 10).toNonIndexed();
    bridGeo.translate(440, 45.75, -1510); // y ∈ [45, 46.5]
    const bridMesh = new THREE.Mesh(bridGeo, new THREE.MeshStandardMaterial());
    const bridRoot = new THREE.Group();
    bridRoot.add(bridMesh);
    const bridRes = groundB3dmSceneToWorldTerrain(bridRoot, {
      rtcCenter: null,
      layer: "brid_lod2",
      mode: "full_lod2",
      exclusionBoxes: [],
      sampleGroundY: () => 0,
      isBlockedByRoad: () => false,
    });
    expect(bridRes.culledBuildings).toBe(1);
    expect(bridRes.survivingTriangles).toBe(0);
    expect(bridMesh.visible).toBe(false);
    bridGeo.dispose();

    // 4. マルチプリミティブ構成（無テクスチャ下層 Primitive 0 + 実写テクスチャ上層 Primitive 1 が同一 _batchid=7 を共有）で
    // 上下プリミティブが単一 deltaY で結合維持され、片側だけ浮いたりズレたりしないことを保証する
    const mpLower = new THREE.BoxGeometry(16, 15, 16).toNonIndexed();
    mpLower.translate(450, 37.5, -1580); // y ∈ [30, 45]
    mpLower.setAttribute(
      "_batchid",
      new THREE.BufferAttribute(
        new Float32Array(mpLower.getAttribute("position").count).fill(7),
        1,
      ),
    );
    const mpUpper = new THREE.BoxGeometry(12, 40, 12).toNonIndexed();
    mpUpper.translate(450, 65, -1580); // y ∈ [45, 85]
    mpUpper.setAttribute(
      "_batchid",
      new THREE.BufferAttribute(
        new Float32Array(mpUpper.getAttribute("position").count).fill(7),
        1,
      ),
    );
    const mpRoot = new THREE.Group();
    mpRoot.add(
      new THREE.Mesh(mpLower, new THREE.MeshStandardMaterial()),
      new THREE.Mesh(mpUpper, new THREE.MeshStandardMaterial()),
    );
    const mpRes = groundB3dmSceneToWorldTerrain(mpRoot, {
      rtcCenter: null,
      layer: "bldg_lod2",
      mode: "hybrid",
      exclusionBoxes: [],
      sampleGroundY: () => 0,
      isBlockedByRoad: () => false,
    });
    expect(mpRes.groundedBuildings).toBe(1);
    expect(mpRes.floatingBuildings).toBe(0);
    // 下層は [-0.65, 14.35]、上層は下層の上端 [14.35, 54.35] に 0.000m 誤差で接続していること
    expect(Math.abs(mpLower.boundingBox!.min.y - -0.65)).toBeLessThan(1e-4);
    expect(Math.abs(mpLower.boundingBox!.max.y - 14.35)).toBeLessThan(1e-4);
    expect(Math.abs(mpUpper.boundingBox!.min.y - 14.35)).toBeLessThan(1e-4);
    expect(Math.abs(mpUpper.boundingBox!.max.y - 54.35)).toBeLessThan(1e-4);
    mpLower.dispose();
    mpUpper.dispose();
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

  it("渋谷東端境界のライブ空中写真タイル (16/58200/25811) と丸の内ベース空中写真が道路・車両へ突き抜けないことを保証する", () => {
    setUrbanOpenDataForTest(parsedBundle);

    expect(computeShibuyaVisualTerrainOffset(-450, 100)).toBeCloseTo(-0.14, 6);
    expect(computeShibuyaVisualTerrainOffset(-392, 98)).toBeCloseTo(-0.015, 6);

    expect(isTileEntirelyInMarunouchiRotated(-300, 200, -200, 300)).toBe(true);
    expect(isTileEntirelyInMarunouchiRotated(-844.98, -344.07, 23.97, 519.14)).toBe(false);
    expect(isTileEntirelyInMarunouchiRotated(-400, 200, -200, 300)).toBe(false);

    const aerial = new GsiAerialGroundSystem({ enableLiveTiles: false });
    const maruMesh = aerial.group.getObjectByName("GsiAerialMarunouchiBase") as
      | THREE.Mesh
      | undefined;
    expect(maruMesh).toBeDefined();
    maruMesh!.updateMatrixWorld(true);
    const maruBox = new THREE.Box3().setFromObject(maruMesh!);
    expect(maruBox.min.x).toBeGreaterThanOrEqual(-392.0 - 1e-3);
    aerial.dispose();

    const tile = buildLiveAerialTileGeometry({
      minX: -844.98,
      maxX: -344.07,
      minZ: 23.97,
      maxZ: 519.14,
    });
    expect(tile.overlapsShibuya).toBe(true);

    const pos = tile.geometry.getAttribute("position");
    const index = tile.geometry.getIndex();
    expect(index).not.toBeNull();
    const a = new THREE.Vector3();
    const b = new THREE.Vector3();
    const c = new THREE.Vector3();
    const sampleTileY = (wx: number, wz: number): number => {
      const idxArr = index!.array;
      for (let i = 0; i < idxArr.length; i += 3) {
        const i0 = idxArr[i];
        const i1 = idxArr[i + 1];
        const i2 = idxArr[i + 2];
        const ax = pos.getX(i0) + tile.cx;
        const az = pos.getZ(i0) + tile.cz;
        const bx = pos.getX(i1) + tile.cx;
        const bz = pos.getZ(i1) + tile.cz;
        const cxv = pos.getX(i2) + tile.cx;
        const czv = pos.getZ(i2) + tile.cz;
        const denom = (bz - czv) * (ax - cxv) + (cxv - bx) * (az - czv);
        if (Math.abs(denom) < 1e-9) {
          continue;
        }
        const u = ((bz - czv) * (wx - cxv) + (cxv - bx) * (wz - czv)) / denom;
        const v = ((czv - az) * (wx - cxv) + (ax - cxv) * (wz - czv)) / denom;
        const w = 1 - u - v;
        const isInsideTri = u >= -1e-6 && v >= -1e-6 && w >= -1e-6;
        if (isInsideTri) {
          a.fromBufferAttribute(pos, i0);
          b.fromBufferAttribute(pos, i1);
          c.fromBufferAttribute(pos, i2);
          return u * a.y + v * b.y + w * c.y;
        }
      }
      throw new Error(`Point (${wx}, ${wz}) not covered by live tile triangles`);
    };

    const targetY = sampleTileY(-402.57, 98.24);
    expect(targetY).toBeLessThanOrEqual(sampleShibuyaTerrainY(-402.57, 98.24) - 0.02);

    for (let x = -500; x <= -394; x += 2) {
      for (let z = 60; z <= 140; z += 2) {
        const interpolatedY = sampleTileY(x, z);
        const terrainY = sampleShibuyaTerrainY(x, z);
        expect(interpolatedY, `tile Y at (${x}, ${z}) exceeded terrain - 0.02`).toBeLessThanOrEqual(
          terrainY - 0.02,
        );
      }
    }

    for (let x = -390; x <= -346; x += 2) {
      for (let z = 60; z <= 140; z += 4) {
        const eastY = sampleTileY(x, z);
        expect(eastY, `east tile Y at (${x}, ${z}) exceeded -0.10`).toBeLessThanOrEqual(-0.1);
      }
    }

    expect(
      shouldPlaceFlatParkLawn(
        { x: -430.03, z: 117.28, w: 113.4, d: 95.5 },
        sampleShibuyaTerrainY,
        () => false,
      ),
    ).toBe(false);
    expect(
      shouldPlaceFlatParkLawn({ x: 100, z: 100, w: 40, d: 40 }, sampleShibuyaTerrainY, () => false),
    ).toBe(true);

    tile.geometry.dispose();
    setUrbanOpenDataForTest(FALLBACK_URBAN_OPEN_DATA);
  });

  it("渋谷外周テーパー帯（北側 x=-623.25, z=-566.33 等）で sampleWorldGroundY と車両スポーン高さが Trimesh 地表へ正しく接地し奈落落下しないことを保証する", async () => {
    const northX = -623.25;
    const northZ = -566.33;
    const northY = sampleWorldGroundY(northX, northZ);
    expect(northY).toBe(sampleShibuyaTerrainY(northX, northZ));
    expect(northY).toBeGreaterThan(1.5);

    const southY = sampleWorldGroundY(-800, 1180);
    expect(southY).toBe(sampleShibuyaTerrainY(-800, 1180));
    expect(southY).toBeGreaterThan(0);

    const westY = sampleWorldGroundY(-1780, 300);
    expect(westY).toBe(sampleShibuyaTerrainY(-1780, 300));
    expect(westY).toBeGreaterThan(0);

    expect(sampleWorldGroundY(0, 0)).toBe(0);
    expect(sampleWorldGroundY(northX, -700)).toBe(0);

    for (let x = SHIBUYA_TERRAIN_BOUNDS.xMin; x <= SHIBUYA_TERRAIN_BOUNDS.xMax; x += 120) {
      for (let z = SHIBUYA_TERRAIN_BOUNDS.zMin; z <= SHIBUYA_TERRAIN_BOUNDS.zMax; z += 120) {
        expect(resolveVehicleSpawnY(x, z)).toBeGreaterThanOrEqual(
          sampleShibuyaTerrainY(x, z) + 0.65,
        );
      }
    }

    await RAPIER.init();
    const world = new RAPIER.World(new RAPIER.Vector3(0, -9.81, 0));
    const step = 8;
    const xMin = -664;
    const xMax = -584;
    const zMin = -608;
    const zMax = -528;
    const cols = (xMax - xMin) / step + 1;
    const rows = (zMax - zMin) / step + 1;
    const verts = new Float32Array(cols * rows * 3);
    const indices = new Uint32Array((rows - 1) * (cols - 1) * 6);
    for (let r = 0; r < rows; r++) {
      const z = zMin + r * step;
      for (let c = 0; c < cols; c++) {
        const x = xMin + c * step;
        const idx3 = (r * cols + c) * 3;
        verts[idx3] = x;
        verts[idx3 + 1] = sampleShibuyaTerrainY(x, z);
        verts[idx3 + 2] = z;
      }
    }
    let cursor = 0;
    for (let r = 0; r < rows - 1; r++) {
      for (let c = 0; c < cols - 1; c++) {
        const i00 = r * cols + c;
        const i10 = i00 + 1;
        const i01 = (r + 1) * cols + c;
        const i11 = i01 + 1;
        indices[cursor++] = i00;
        indices[cursor++] = i01;
        indices[cursor++] = i10;
        indices[cursor++] = i10;
        indices[cursor++] = i01;
        indices[cursor++] = i11;
      }
    }
    const terrainBody = world.createRigidBody(RAPIER.RigidBodyDesc.fixed());
    const terrainCollider = world.createCollider(
      RAPIER.ColliderDesc.trimesh(verts, indices).setFriction(0.9),
      terrainBody,
    );

    const spawnY = resolveVehicleSpawnY(northX, northZ);
    const vehicle = new VehiclePhysics(world, RAPIER, new THREE.Vector3(northX, spawnY, northZ));
    vehicle.setDrivableColliderHandles([terrainCollider.handle]);

    const dt = 1 / 60;
    for (let i = 0; i < 180; i++) {
      vehicle.update(dt, { throttle: 0, brake: 1, steer: 0, handbrake: true });
      world.step();
    }

    const pos = vehicle.rigidBody.translation();
    expect(pos.y).toBeGreaterThan(northY);
    expect(Math.abs(pos.y - (northY + 0.622))).toBeLessThan(0.4);
    expect(Math.hypot(pos.x - northX, pos.z - northZ)).toBeLessThan(2.0);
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

  it("Blender 生成 urban_trains.glb が全3車種6アーキタイプ33パーツ・Draco圧縮・車輪接地 Y=0.000m を満たし、UrbanTransitSystem へ安全統合できることを保証する", async () => {
    const fsSpec = "node:fs";
    const nodeFs = (await import(/* @vite-ignore */ fsSpec)) as {
      readFileSync: (fileUrl: URL) => Uint8Array;
    };
    const glbUrl = new URL("../../public/models/urban_trains.glb", import.meta.url);
    const buf = nodeFs.readFileSync(glbUrl);
    const view = new DataView(buf.buffer, buf.byteOffset, buf.byteLength);
    expect(view.getUint32(0, true)).toBe(0x46546c67);
    const jsonLen = view.getUint32(12, true);
    const gltf = JSON.parse(
      new TextDecoder().decode(new Uint8Array(buf.buffer, buf.byteOffset + 20, jsonLen)).trim(),
    ) as {
      extensionsUsed?: string[];
      nodes?: Array<{ name?: string }>;
      accessors?: Array<{ type?: string; min?: number[]; max?: number[] }>;
    };
    expect(gltf.extensionsUsed ?? []).toContain("KHR_draco_mesh_compression");

    const prefixes = [
      { prefix: "TrainCommuterLead", hasHeadlight: true },
      { prefix: "TrainCommuterMid", hasHeadlight: false },
      { prefix: "TrainShinkansenLead", hasHeadlight: true },
      { prefix: "TrainShinkansenMid", hasHeadlight: false },
      { prefix: "TrainMonorailLead", hasHeadlight: true },
      { prefix: "TrainMonorailMid", hasHeadlight: false },
    ] as const;

    const nodeNames = new Set((gltf.nodes ?? []).map((n) => n.name ?? ""));
    const expectedParts: string[] = [];
    for (const spec of prefixes) {
      const parts = spec.hasHeadlight
        ? ["Body", "Stripe", "Window", "Roof", "Bogie", "Headlight"]
        : ["Body", "Stripe", "Window", "Roof", "Bogie"];
      for (const p of parts) {
        const meshName = `${spec.prefix}_${p}`;
        expectedParts.push(meshName);
        expect(nodeNames.has(meshName), `Missing mesh node ${meshName} in urban_trains.glb`).toBe(
          true,
        );
      }
    }

    const vec3Mins = (gltf.accessors ?? [])
      .filter((a) => a.type === "VEC3" && Array.isArray(a.min) && a.min.length === 3)
      .map((a) => a.min![1]);
    expect(Math.abs(Math.min(...vec3Mins))).toBeLessThan(1e-3);

    setUrbanOpenDataForTest(parsedBundle);
    const transit = new UrbanTransitSystem({ deferGlbLoads: true });
    transit.buildFromOpenData();
    expect(transit.getModelSource()).toBe("fallback_box");

    const syntheticScene = new THREE.Group();
    for (const partName of expectedParts) {
      const geo = new THREE.BoxGeometry(1, 1, 1);
      geo.translate(0, 0.5, 0); // min.y === 0.000m
      const mesh = new THREE.Mesh(geo, new THREE.MeshStandardMaterial());
      mesh.name = partName;
      syntheticScene.add(mesh);
    }

    expect(transit.applyLoadedGlbScene(syntheticScene)).toBe(true);
    expect(transit.getModelSource()).toBe("blender_glb");
    expect(transit.getTrackSupportAudit().maxWheelToRailGapM).toBeLessThan(1e-5);

    transit.setNightFactor(0.95);
    transit.update(0.25);
    for (const child of syntheticScene.children) {
      if (child instanceof THREE.Mesh) {
        child.geometry.dispose();
        (child.material as THREE.Material).dispose();
      }
    }
    transit.dispose();
    setUrbanOpenDataForTest(FALLBACK_URBAN_OPEN_DATA);
  });

  it("PLATEAU 3D Tiles の進行方向優先スコア・出現トランジション補間・GSI 空中写真タイル前方先読みが仕様通り動作することを保証する", () => {
    const aheadPriority = computeLeafTilePriorityDistance({
      tileCenterX: 300,
      tileCenterZ: 0,
      tileRadiusM: 50,
      playerX: 0,
      playerZ: 0,
      forwardX: 1,
      forwardZ: 0,
      lookaheadM: 180,
    });
    const behindPriority = computeLeafTilePriorityDistance({
      tileCenterX: -300,
      tileCenterZ: 0,
      tileRadiusM: 50,
      playerX: 0,
      playerZ: 0,
      forwardX: 1,
      forwardZ: 0,
      lookaheadM: 180,
    });
    expect(aheadPriority.effectivePriorityDistM).toBeLessThan(
      behindPriority.effectivePriorityDistM,
    );

    expect(computeEmergeOffsetY(0)).toBeCloseTo(-LEAF_EMERGE_DEPTH_M, 5);
    expect(computeEmergeOffsetY(0.5)).toBeGreaterThan(-LEAF_EMERGE_DEPTH_M);
    expect(computeEmergeOffsetY(0.5)).toBeLessThan(0);
    expect(computeEmergeOffsetY(1)).toBe(0);

    const streamer = new Plateau3DTilesStreamer({ mode: "hybrid", networkEnabled: false });
    streamer.prewarmAround(-750, 527.6, Math.PI / 2);
    streamer.advanceTransitions(0.16);
    expect(streamer.getStats().activeTransitionCount).toBe(0);
    expect(streamer.getStats().indexedLeafTiles).toBe(0);
    streamer.dispose();

    const aerialCoordsStationary = computeAerialPrefetchTileCoords({
      playerX: -2600,
      playerZ: 400,
      quality: "high",
    });
    expect(aerialCoordsStationary.length).toBe(9);
    expect(aerialCoordsStationary[0]!.priority).toBe(0);

    const aerialCoordsMovingEast = computeAerialPrefetchTileCoords({
      playerX: -2600,
      playerZ: 400,
      quality: "high",
      velocityX: 30,
      velocityZ: 0,
      speedKmh: 108,
    });
    expect(aerialCoordsMovingEast[0]!.priority).toBe(0);
    expect(aerialCoordsMovingEast.length).toBeGreaterThanOrEqual(aerialCoordsStationary.length);
    const maxTxMovingEast = Math.max(...aerialCoordsMovingEast.map((c) => c.tx));
    const maxTxStationary = Math.max(...aerialCoordsStationary.map((c) => c.tx));
    expect(maxTxMovingEast).toBeGreaterThanOrEqual(maxTxStationary);
    expect(
      computeAerialPrefetchTileCoords({
        playerX: -2600,
        playerZ: 400,
        quality: "low",
      }),
    ).toEqual([]);
  });
});
