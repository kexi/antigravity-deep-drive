import * as THREE from "three";
import { describe, expect, it } from "vitest";
import urbanOpenDataRaw from "../../public/data/tokyo_urban_opendata.json?raw";
import { parseAppUrlQuery } from "../core/appStore";
import { localToWgs84, wgs84ToLocal } from "../openData/geoCoords";
import {
  decodeMvtTile,
  latLonToTileCoord,
  mvtCoordToWgs84,
  pointInMvtPolygon,
  queryMvtPointFeatures,
  splitMvtPolygonRings,
  type DecodedMvtTile,
} from "../openData/plateauMvtDecoder";
import {
  ALL_PLATEAU_3D_TILE_LAYERS,
  computeFeatureCoverageBounds,
  groundB3dmSceneToWorldTerrain,
  parseB3dmPacket,
  PER_LAYER_LRU_BUDGET,
  Plateau3DTilesStreamer,
  resolvePlateauThematicColor,
  WARD_APPROX_CENTERS,
  type ExclusionBox2D,
  type PlateauB3dmFeatureAttributes,
  type PlateauPhysicsContext,
} from "../openData/plateau3dTilesStreamer";
import {
  buildPlateauRoadTileMeshes,
  PLATEAU_ROAD_LAYER_OFFSETS_M,
  PlateauRoadNetworkStreamer,
} from "../openData/plateauRoadNetworkStreamer";
import {
  parsePlateauBorderGeoJson,
  parsePlateauEmergencyRouteGeoJson,
  parsePlateauLandmarkCzml,
  parsePlateauParkGeoJson,
  parsePlateauRailwayGeoJson,
  parsePlateauShelterGeoJson,
  parsePlateauStationCzml,
  PlateauVectorDataSystem,
} from "../openData/plateauVectorDataSystem";
import { UrbanOpenDataBundleSchema } from "../openData/urbanOpenData";

function encodeVarint(val: number): number[] {
  const out: number[] = [];
  let v = val >>> 0;
  while (v >= 0x80) {
    out.push((v & 0x7f) | 0x80);
    v >>>= 7;
  }
  out.push(v);
  return out;
}

function encodeZigZag(n: number): number {
  return ((n << 1) ^ (n >> 31)) >>> 0;
}

function encodeFieldVarint(field: number, val: number): number[] {
  return [...encodeVarint((field << 3) | 0), ...encodeVarint(val)];
}

function encodeFieldBytes(field: number, bytes: number[]): number[] {
  return [...encodeVarint((field << 3) | 2), ...encodeVarint(bytes.length), ...bytes];
}

function encodeString(str: string): number[] {
  return Array.from(new TextEncoder().encode(str));
}

function buildSyntheticMvtSquareTile(): ArrayBuffer {
  const cmd = (id: number, count: number): number => (count << 3) | (id & 0x7);
  // Square covering [500, 3500] x [500, 3500] in extent=4096
  const geom: number[] = [
    cmd(1, 1),
    encodeZigZag(500),
    encodeZigZag(500),
    cmd(2, 3),
    encodeZigZag(3000),
    encodeZigZag(0),
    encodeZigZag(0),
    encodeZigZag(3000),
    encodeZigZag(-3000),
    encodeZigZag(0),
    cmd(7, 1),
  ];
  const geomPacked: number[] = [];
  for (const g of geom) geomPacked.push(...encodeVarint(g));

  const valZone = encodeFieldBytes(1, encodeString("商業地域"));
  const valCov = encodeFieldVarint(4, 80);
  const valFar = encodeFieldVarint(4, 900);

  const tags: number[] = [0, 0, 1, 1, 2, 2];
  const tagsPacked: number[] = [];
  for (const t of tags) tagsPacked.push(...encodeVarint(t));

  const feature = [
    ...encodeFieldBytes(2, tagsPacked),
    ...encodeFieldVarint(3, 3), // Polygon
    ...encodeFieldBytes(4, geomPacked),
  ];
  const layer = [
    ...encodeFieldBytes(1, encodeString("UseDistrict")),
    ...encodeFieldBytes(2, feature),
    ...encodeFieldBytes(3, encodeString("urf_function")),
    ...encodeFieldBytes(3, encodeString("urf_buildingCoverageRate")),
    ...encodeFieldBytes(3, encodeString("urf_floorAreaRate")),
    ...encodeFieldBytes(4, valZone),
    ...encodeFieldBytes(4, valCov),
    ...encodeFieldBytes(4, valFar),
    ...encodeFieldVarint(5, 4096),
  ];
  const tile = encodeFieldBytes(3, layer);
  return new Uint8Array(tile).buffer;
}

function buildSyntheticB3dmWithAttributes(): ArrayBuffer {
  const ftJson = JSON.stringify({ BATCH_LENGTH: 1 });
  const btJson = JSON.stringify({
    gml_id: ["bldg_test_1"],
    "gml:name": ["テスト商業ビル"],
    "bldg:measuredHeight": { byteOffset: 0, componentType: "DOUBLE", type: "SCALAR" },
    attributes: [
      {
        feature_type: "bldg:Building",
        "gml:id": "bldg_test_1",
        "gml:name": "テスト商業ビル",
        "bldg:address": "東京都渋谷区渋谷二丁目",
        "bldg:usage": "商業施設",
        "bldg:storeysAboveGround": 18,
        "bldg:storeysBelowGround": 2,
        "uro:BuildingDetailAttribute": [
          {
            "uro:districtsAndZonesType": "商業地域",
            "uro:landUseType": "商業用地",
            "uro:fireproofStructureType": "耐火",
            "uro:specifiedBuildingCoverageRate": 80,
            "uro:specifiedFloorAreaRate": 900,
          },
        ],
        "uro:RiverFloodingRiskAttribute": [
          {
            "uro:description": "渋谷川流域",
            "uro:rank": "0.5m以上3m未満",
            "uro:depth": 1.6,
          },
        ],
        "uro:KeyValuePairAttribute": [
          { "uro:key": "防火及び準防火地域", "uro:codeValue": "防火地域" },
        ],
      },
    ],
  });

  const enc = new TextEncoder();
  const pad4 = (bytes: Uint8Array): Uint8Array => {
    const paddedLen = Math.ceil(bytes.byteLength / 4) * 4;
    const out = new Uint8Array(paddedLen);
    out.fill(0x20);
    out.set(bytes);
    return out;
  };
  const ftBytes = pad4(enc.encode(ftJson));
  const btBytes = pad4(enc.encode(btJson));
  const btBin = new ArrayBuffer(8);
  new DataView(btBin).setFloat64(0, 78.5, true);

  const gltfJson = pad4(
    enc.encode(
      JSON.stringify({
        asset: { version: "2.0" },
        extensionsUsed: ["CESIUM_RTC"],
        extensionsRequired: ["CESIUM_RTC"],
        extensions: { CESIUM_RTC: { center: [-3958900, 3350000, 3697000] } },
      }),
    ),
  );
  const glbLen = 12 + 8 + gltfJson.byteLength;
  const glb = new Uint8Array(glbLen);
  const gv = new DataView(glb.buffer);
  gv.setUint32(0, 0x46546c67, true);
  gv.setUint32(4, 2, true);
  gv.setUint32(8, glbLen, true);
  gv.setUint32(12, gltfJson.byteLength, true);
  gv.setUint32(16, 0x4e4f534a, true);
  glb.set(gltfJson, 20);

  const totalLen = 28 + ftBytes.byteLength + btBytes.byteLength + btBin.byteLength + glb.byteLength;
  const out = new Uint8Array(totalLen);
  const dv = new DataView(out.buffer);
  out.set(enc.encode("b3dm"), 0);
  dv.setUint32(4, 1, true);
  dv.setUint32(8, totalLen, true);
  dv.setUint32(12, ftBytes.byteLength, true);
  dv.setUint32(16, 0, true);
  dv.setUint32(20, btBytes.byteLength, true);
  dv.setUint32(24, btBin.byteLength, true);
  let off = 28;
  out.set(ftBytes, off);
  off += ftBytes.byteLength;
  out.set(btBytes, off);
  off += btBytes.byteLength;
  out.set(new Uint8Array(btBin), off);
  off += btBin.byteLength;
  out.set(glb, off);
  return out.buffer;
}

describe("Project PLATEAU 2025 全25自治体（東京23区 + 鎌倉市・藤沢市）・全25データセット種別統合検証", () => {
  it("tokyo_urban_opendata.json が東京23区 + 鎌倉市(14204) + 藤沢市(14205) の全25自治体と25データセット種別を網羅し、WARD_APPROX_CENTERS と1:1一致することを保証する", () => {
    const parsed = UrbanOpenDataBundleSchema.parse(JSON.parse(urbanOpenDataRaw));
    expect(parsed.plateau3dTilesCatalog.length).toBe(25);

    const expectedWardCodes = [
      ...Array.from({ length: 23 }, (_, i) => `131${String(i + 1).padStart(2, "0")}`),
      "14204",
      "14205",
    ].sort();
    const actualCodes = parsed.plateau3dTilesCatalog.map((w) => w.wardCode).sort();
    expect(actualCodes).toEqual(expectedWardCodes);

    const allDatasetTypes = new Set<string>();
    for (const ward of parsed.plateau3dTilesCatalog) {
      expect(ward.bldgLod2TextureUrl).toBeTruthy();
      expect(ward.bldgLod1Url).toBeTruthy();
      expect(ward.tranLod1MvtUrl).toBeTruthy();
      const isTokyoWard = ward.wardCode.startsWith("131");
      if (isTokyoWard) {
        expect(ward.tranLod2MvtUrl).toBeTruthy();
        expect(ward.wtrLod1Url).toBeTruthy();
      } else {
        expect(ward.tnmUrl).toBeTruthy();
        expect(ward.ifldUrl).toBeTruthy();
      }
      expect(WARD_APPROX_CENTERS[ward.wardCode]).toBeDefined();
      for (const tc of ward.datasetTypeCodes) {
        allDatasetTypes.add(tc);
      }
    }
    expect(allDatasetTypes.size).toBe(25);
    for (const requiredType of [
      "bldg",
      "brid",
      "frn",
      "veg",
      "wtr",
      "tran",
      "trk",
      "ubld",
      "fld",
      "htd",
      "lsld",
      "urf",
      "luse",
      "area",
      "border",
      "landmark",
      "station",
      "railway",
      "park",
      "shelter",
      "emergency_route",
      "usecase",
      "tnm",
      "ifld",
      "gen",
    ]) {
      expect(allDatasetTypes.has(requiredType)).toBe(true);
    }
  });

  it("parseB3dmPacket がネストされた PLATEAU BatchTable 属性と btBin DOUBLE を完全抽出することを保証する", () => {
    const packet = parseB3dmPacket(buildSyntheticB3dmWithAttributes());
    expect(packet.features.length).toBe(1);
    const f = packet.features[0]!;
    expect(f.gmlId).toBe("bldg_test_1");
    expect(f.name).toBe("テスト商業ビル");
    expect(f.address).toBe("東京都渋谷区渋谷二丁目");
    expect(f.usage).toBe("商業施設");
    expect(f.storeysAboveGround).toBe(18);
    expect(f.storeysBelowGround).toBe(2);
    expect(f.measuredHeightM).toBeCloseTo(78.5, 4);
    expect(f.districtsAndZonesType).toBe("商業地域");
    expect(f.landUseType).toBe("商業用地");
    expect(f.fireproofStructureType).toBe("耐火");
    expect(f.firePreventionZone).toBe("防火地域");
    expect(f.buildingCoverageRate).toBe(80);
    expect(f.floorAreaRate).toBe(900);
    expect(f.floodRiskRank).toBe("0.5m以上3m未満");
    expect(f.floodDepthM).toBeCloseTo(1.6, 4);
  });

  it("resolvePlateauThematicColor が全6テーマモードで用途・用途地域・浸水・高さ・防火色分けを返すことを保証する", () => {
    const sampleAttrs: PlateauB3dmFeatureAttributes = {
      gmlId: "1",
      name: "Sample",
      featureType: "bldg:Building",
      address: null,
      usage: "商業施設",
      detailedUsage: null,
      buildingClass: null,
      measuredHeightM: 120,
      storeysAboveGround: 30,
      storeysBelowGround: 2,
      districtsAndZonesType: "第一種低層住居専用地域",
      landUseType: null,
      fireproofStructureType: "耐火",
      firePreventionZone: "防火地域",
      buildingCoverageRate: 50,
      floorAreaRate: 100,
      floodRiskDesc: null,
      floodRiskRank: "3m以上5m未満",
      floodDepthM: 3.5,
      layerFunction: null,
      layerClass: null,
    };
    expect(resolvePlateauThematicColor("realistic", sampleAttrs, 120)).toBe(0xffffff);
    expect(resolvePlateauThematicColor("usage", sampleAttrs, 120)).toBe(0xef4444);
    expect(resolvePlateauThematicColor("zoning", sampleAttrs, 120)).toBe(0x22c55e);
    expect(resolvePlateauThematicColor("flood_risk", sampleAttrs, 120)).toBe(0xef4444);
    expect(resolvePlateauThematicColor("height", sampleAttrs, 120)).toBe(0xf97316);
    expect(resolvePlateauThematicColor("fireproof", sampleAttrs, 120)).toBe(0x38bdf8);
  });

  it("groundB3dmSceneToWorldTerrain が全10層で正しい接地高さと車道除外ポリシーを適用することを保証する", () => {
    const makeCubeScene = (x = -1200, z = 400, minY = 20, height = 8): THREE.Group => {
      const g = new THREE.Group();
      const geo = new THREE.BoxGeometry(4, height, 4);
      geo.translate(x, minY + height * 0.5, z);
      const count = geo.getAttribute("position").count;
      geo.setAttribute("_batchid", new THREE.BufferAttribute(new Float32Array(count), 1));
      g.add(new THREE.Mesh(geo, new THREE.MeshStandardMaterial()));
      return g;
    };

    const sampleGroundY = () => 10;
    const alwaysOnRoad = () => true;

    for (const layer of ALL_PLATEAU_3D_TILE_LAYERS) {
      const sceneOnRoad = makeCubeScene(-1200, 400, 20, 8);
      const resRoad = groundB3dmSceneToWorldTerrain(sceneOnRoad, {
        rtcCenter: null,
        layer,
        mode: "hybrid",
        exclusionBoxes: [],
        sampleGroundY,
        isBlockedByRoad: alwaysOnRoad,
      });
      const allowsRoadOverlap =
        layer === "tran_lod3" || layer === "ubld" || layer === "hazard_flood";
      expect(resRoad.groundedBuildings).toBe(allowsRoadOverlap ? 1 : 0);
      expect(resRoad.culledBuildings).toBe(allowsRoadOverlap ? 0 : 1);
    }

    // 地下街 ubld は地表面 -6.5m へ配置されること
    const ubldScene = makeCubeScene(-1200, 400, 20, 4);
    groundB3dmSceneToWorldTerrain(ubldScene, {
      rtcCenter: null,
      layer: "ubld",
      mode: "hybrid",
      exclusionBoxes: [],
      sampleGroundY,
      isBlockedByRoad: () => false,
    });
    const ubldMesh = ubldScene.children[0] as THREE.Mesh;
    ubldMesh.geometry.computeBoundingBox();
    expect(ubldMesh.geometry.boundingBox!.min.y).toBeCloseTo(10 - 6.5, 3);

    // 洪水浸水想定区域 hazard_flood は BatchTable の浸水深だけ地表上へ配置されること
    const fldScene = makeCubeScene(-1200, 400, 20, 1);
    groundB3dmSceneToWorldTerrain(fldScene, {
      rtcCenter: null,
      layer: "hazard_flood",
      mode: "hybrid",
      exclusionBoxes: [],
      sampleGroundY,
      isBlockedByRoad: () => false,
      features: [
        {
          gmlId: null,
          name: null,
          featureType: null,
          address: null,
          usage: null,
          detailedUsage: null,
          buildingClass: null,
          measuredHeightM: null,
          storeysAboveGround: null,
          storeysBelowGround: null,
          districtsAndZonesType: null,
          landUseType: null,
          fireproofStructureType: null,
          firePreventionZone: null,
          buildingCoverageRate: null,
          floorAreaRate: null,
          floodRiskDesc: null,
          floodRiskRank: "0.5m以上3m未満",
          floodDepthM: 2.2,
          layerFunction: null,
          layerClass: null,
        },
      ],
    });
    const fldMesh = fldScene.children[0] as THREE.Mesh;
    fldMesh.geometry.computeBoundingBox();
    expect(fldMesh.geometry.boundingBox!.min.y).toBeCloseTo(10 + 2.2, 3);
  });

  it("ゼロ依存 MVT デコーダが合成 PBF ポリゴンと属性を復号しポイント内包判定できることを保証する", () => {
    const buf = buildSyntheticMvtSquareTile();
    const decoded = decodeMvtTile(buf);
    expect(decoded.layers.length).toBe(1);
    expect(decoded.layers[0]!.name).toBe("UseDistrict");
    expect(decoded.layers[0]!.features.length).toBe(1);
    const feat = decoded.layers[0]!.features[0]!;
    expect(feat.type).toBe("polygon");
    expect(feat.properties.urf_function).toBe("商業地域");
    expect(feat.properties.urf_buildingCoverageRate).toBe(80);
    expect(feat.properties.urf_floorAreaRate).toBe(900);
    expect(pointInMvtPolygon(2000, 2000, feat.rings)).toBe(true);
    expect(pointInMvtPolygon(100, 100, feat.rings)).toBe(false);

    const { tx, ty } = latLonToTileCoord(35.658, 139.7016, 16);
    const hits = queryMvtPointFeatures(decoded, 35.658, 139.7016, 16, tx, ty);
    expect(hits.length).toBeLessThanOrEqual(1);
  });

  it("GeoJSON/CZML 7パーサと PlateauVectorDataSystem の空間検索・3Dオーバーレイ・URLクエリ解析が機能することを保証する", () => {
    const shelters = parsePlateauShelterGeoJson(
      {
        features: [
          {
            geometry: { type: "Point", coordinates: [139.702, 35.658] },
            properties: {
              名称: "渋谷区立テスト小学校",
              住所: "東京都渋谷区渋谷2丁目",
              施設の種類: "避難所",
              収容人数: 850,
            },
          },
        ],
      },
      "13113",
    );
    const routes = parsePlateauEmergencyRouteGeoJson(
      {
        features: [
          {
            geometry: {
              type: "LineString",
              coordinates: [
                [139.701, 35.658],
                [139.703, 35.658],
              ],
            },
            properties: { 区分: "第１次緊急輸送道路", 道路種別: "国道", 路線名称: "国道246号" },
          },
        ],
      },
      "13113",
    );
    const parks = parsePlateauParkGeoJson(
      {
        features: [
          {
            geometry: { type: "Point", coordinates: [139.702, 35.659] },
            properties: { 公園名: "宮下公園", 公園種別: "近隣公園", 供用済面積: 10800 },
          },
        ],
      },
      "13113",
    );
    const borders = parsePlateauBorderGeoJson(
      {
        features: [
          {
            geometry: {
              type: "LineString",
              coordinates: [
                [139.7, 35.65],
                [139.71, 35.66],
              ],
            },
            properties: { prefecture_name: "東京都", city_name: "渋谷区" },
          },
        ],
      },
      "13113",
    );
    const railways = parsePlateauRailwayGeoJson(
      {
        features: [
          {
            geometry: {
              type: "LineString",
              coordinates: [
                [139.701, 35.655],
                [139.701, 35.662],
              ],
            },
            properties: { 路線名: "山手線", 運営会社: "JR東日本" },
          },
        ],
      },
      "13113",
    );
    const stations = parsePlateauStationCzml(
      [
        { id: "document" },
        {
          id: "st1",
          name: "渋谷駅",
          billboard: { image: "data:image/png;base64,AAAA" },
          position: { cartographicDegrees: [139.7016, 35.658, 16] },
          properties: { 駅名: "渋谷駅", 路線名: "山手線", 運営会社: "JR東日本", 高さ: 16 },
        },
      ],
      "13113",
    );
    const landmarks = parsePlateauLandmarkCzml(
      [
        { id: "document" },
        {
          id: "lm1",
          name: "渋谷区役所",
          billboard: { image: "data:image/png;base64,BBBB" },
          position: { cartographicDegrees: [139.698, 35.664, 52] },
          properties: { 名称: "渋谷区役所", 種類: "官公庁", 高さ: 52 },
        },
      ],
      "13113",
    );

    expect(shelters[0]?.capacity).toBe(850);
    expect(routes[0]?.routeName).toBe("国道246号");
    expect(parks[0]?.areaM2).toBe(10800);
    expect(borders.length).toBe(1);
    expect(railways[0]?.subLabel).toBe("JR東日本");
    expect(stations[0]?.name).toBe("渋谷駅");
    expect(landmarks[0]?.kind).toBe("官公庁");

    const vec = new PlateauVectorDataSystem({ networkEnabled: false, sampleGroundY: () => 15 });
    vec.registerWardDataForTest({
      wardCode: "13113",
      shelters,
      emergencyRoutes: routes,
      parks,
      borders,
      railways,
      stations,
      landmarks,
    });
    vec.setOverlayEnabled("emergency_routes", true);
    vec.setOverlayEnabled("shelters", true);
    vec.setOverlayEnabled("pois", true);
    vec.setOverlayEnabled("borders_railways", true);

    const ctx = vec.queryUrbanContext(shelters[0]!.x, shelters[0]!.z);
    expect(ctx.nearestShelter?.name).toBe("渋谷区立テスト小学校");
    expect(ctx.nearestStation?.name).toBe("渋谷駅");
    expect(ctx.nearestLandmark?.name).toBe("渋谷区役所");
    expect(ctx.activeEmergencyRoute?.isOnRoute).toBe(true);
    expect(vec.getStats().enabledOverlays.length).toBe(4);
    vec.dispose();

    const parsedAll = parseAppUrlQuery("?plateauTheme=zoning&plateauLayers=all");
    expect(parsedAll.plateauTheme).toBe("zoning");
    expect(parsedAll.plateauLayers?.length).toBe(ALL_PLATEAU_3D_TILE_LAYERS.length);

    const parsedSubset = parseAppUrlQuery(
      "?plateauTheme=flood_risk&plateauLayers=bldg_lod2,ubld,hazard_flood,invalid",
    );
    expect(parsedSubset.plateauTheme).toBe("flood_risk");
    expect(parsedSubset.plateauLayers).toEqual(["bldg_lod2", "ubld", "hazard_flood"]);

    const streamer = new Plateau3DTilesStreamer({
      mode: "hybrid",
      thematicMode: "zoning",
      enabledLayers: ["bldg_lod2", "ubld", "hazard_flood"],
      networkEnabled: false,
    });
    expect(streamer.getThematicMode()).toBe("zoning");
    expect(streamer.isLayerEnabled("ubld")).toBe(true);
    expect(streamer.isLayerEnabled("frn_lod3")).toBe(false);
    streamer.setLayerEnabled("ubld", false);
    expect(streamer.isLayerEnabled("ubld")).toBe(false);
    streamer.dispose();
  });

  it("splitMvtPolygonRings が外輪・内孔分離および先頭負面積リング反転を行うことを保証する", () => {
    const outer1: Array<[number, number]> = [
      [100, 100],
      [900, 100],
      [900, 900],
      [100, 900],
      [100, 100],
    ];
    const hole1: Array<[number, number]> = [
      [300, 300],
      [300, 600],
      [600, 600],
      [600, 300],
      [300, 300],
    ];
    const outer2: Array<[number, number]> = [
      [1200, 100],
      [2000, 100],
      [2000, 900],
      [1200, 900],
      [1200, 100],
    ];
    const groups = splitMvtPolygonRings([outer1, hole1, outer2]);
    expect(groups.length).toBe(2);
    expect(groups[0]!.holes.length).toBe(1);
    expect(groups[1]!.holes.length).toBe(0);

    // 先頭が負面積（CCW）リングでも反転して外輪として救済すること
    const leadingNeg = splitMvtPolygonRings([hole1]);
    expect(leadingNeg.length).toBe(1);
    expect(leadingNeg[0]!.holes.length).toBe(0);
  });

  it("buildPlateauRoadTileMeshes と PlateauRoadNetworkStreamer が +Y 法線・層別Y階層・LOD2優先クエリ・濡れ同期を満たすことを保証する", () => {
    // 渋谷エリア外周（丸の内除外域外）にタイル中心を置く
    const sampleLocalX = -1500;
    const sampleLocalZ = 300;
    const wgs = localToWgs84(sampleLocalX, sampleLocalZ);
    const { tx, ty } = latLonToTileCoord(wgs.lat, wgs.lon, 16);

    const makeSquare = (
      x0: number,
      y0: number,
      x1: number,
      y1: number,
      cw = true,
    ): Array<[number, number]> =>
      cw
        ? [
            [x0, y0],
            [x1, y0],
            [x1, y1],
            [x0, y1],
            [x0, y0],
          ]
        : [
            [x0, y0],
            [x0, y1],
            [x1, y1],
            [x1, y0],
            [x0, y0],
          ];

    const lod1Tile: DecodedMvtTile = {
      layers: [
        {
          name: "Road",
          extent: 4096,
          features: [
            {
              type: "polygon",
              properties: { gml_name: "裏道テスト通り", tran_class: "区道" },
              rings: [makeSquare(200, 200, 3800, 3800, true)],
            },
          ],
        },
      ],
    };

    const lod2Tile: DecodedMvtTile = {
      layers: [
        {
          name: "TrafficArea",
          extent: 4096,
          features: [
            {
              type: "polygon",
              properties: { tran_function: "車道部", gml_name: "幹線車道" },
              rings: [
                makeSquare(600, 600, 3200, 2400, true),
                makeSquare(1600, 1200, 2200, 1800, false), // 内孔
              ],
            },
            {
              type: "polygon",
              properties: { tran_function: "歩道部" },
              rings: [makeSquare(600, 2400, 3200, 3000, true)],
            },
          ],
        },
        {
          name: "AuxiliaryTrafficArea",
          extent: 4096,
          features: [
            {
              type: "polygon",
              properties: { tran_function: "島" },
              rings: [makeSquare(1600, 1200, 2200, 1800, true)],
            },
          ],
        },
      ],
    };

    const builtLod2 = buildPlateauRoadTileMeshes(lod2Tile, 16, tx, ty, "lod2", {
      wardCode: "13113",
      sampleGroundY: () => 12.0,
    });
    expect(builtLod2.triangleCount).toBeGreaterThan(0);
    expect(builtLod2.hasLod2).toBe(true);

    // 垂直Y階層順を厳密検証
    expect(PLATEAU_ROAD_LAYER_OFFSETS_M.road_lod1).toBeLessThan(
      PLATEAU_ROAD_LAYER_OFFSETS_M.carriageway,
    );
    expect(PLATEAU_ROAD_LAYER_OFFSETS_M.carriageway).toBeLessThan(
      PLATEAU_ROAD_LAYER_OFFSETS_M.edge_line,
    );
    expect(PLATEAU_ROAD_LAYER_OFFSETS_M.edge_line).toBeLessThan(
      PLATEAU_ROAD_LAYER_OFFSETS_M.sidewalk,
    );
    expect(PLATEAU_ROAD_LAYER_OFFSETS_M.sidewalk).toBeLessThan(PLATEAU_ROAD_LAYER_OFFSETS_M.island);

    // 全頂点が非 NaN かつ全法線が +Y 上向きであること
    builtLod2.group.traverse((obj) => {
      const mesh = obj as THREE.Mesh;
      if (!mesh.isMesh) return;
      const pos = mesh.geometry.getAttribute("position");
      const norm = mesh.geometry.getAttribute("normal");
      for (let i = 0; i < pos.count; i++) {
        expect(Number.isFinite(pos.getX(i))).toBe(true);
        expect(Number.isFinite(pos.getY(i))).toBe(true);
        expect(Number.isFinite(pos.getZ(i))).toBe(true);
        expect(norm.getY(i)).toBeGreaterThan(0.99);
      }
    });

    const streamer = new PlateauRoadNetworkStreamer({
      enabled: true,
      quality: "high",
      sampleGroundY: () => 12.0,
      networkEnabled: false,
    });
    streamer.setRainWetness(0.8);
    streamer.ingestDecodedTilePair({
      wardCode: "13113",
      zoom: 16,
      tx,
      ty,
      lod1Tile,
      lod2Tile,
    });

    const stats = streamer.getStats();
    expect(stats.activeTiles).toBe(1);
    expect(stats.lod2CoverageTiles).toBe(1);
    expect(stats.totalFeatures).toBe(4);

    // LOD2 車道内は LOD1 より LOD2 が優先されること
    const cwWgs = mvtCoordToWgs84(1000, 1500, 4096, 16, tx, ty);
    const cwLocal = wgs84ToLocal(cwWgs.lat, cwWgs.lon);
    const cwHit = streamer.queryRoadAtPoint(cwLocal.x, cwLocal.z);
    expect(cwHit?.category).toBe("carriageway");
    expect(cwHit?.label).toBe("幹線車道");
    expect(streamer.isPointOnPlateauRoad(cwLocal.x, cwLocal.z, 0)).toBe(true);

    // 島 (island) 領域は queryRoadAtPoint では返るが、isPointOnPlateauRoad(margin=0) では LOD1 側にフォールバックする
    const islWgs = mvtCoordToWgs84(1900, 1500, 4096, 16, tx, ty);
    const islLocal = wgs84ToLocal(islWgs.lat, islWgs.lon);
    expect(streamer.queryRoadAtPoint(islLocal.x, islLocal.z)?.category).toBe("island");

    // 歩道外かつ LOD1 内の点は LOD1 道路としてヒットすること
    const lod1OnlyWgs = mvtCoordToWgs84(300, 300, 4096, 16, tx, ty);
    const lod1OnlyLocal = wgs84ToLocal(lod1OnlyWgs.lat, lod1OnlyWgs.lon);
    expect(streamer.queryRoadAtPoint(lod1OnlyLocal.x, lod1OnlyLocal.z)?.category).toBe("road_lod1");
    streamer.dispose();
  });

  it("層別LRUバジェットが bldg_lod2 を保護し、建物コライダー生成/解放および抑止コールバックが動作することを保証する", async () => {
    // PER_LAYER_LRU_BUDGET は補助層より bldg_lod2 を優先して大容量確保していること
    expect(PER_LAYER_LRU_BUDGET.bldg_lod2.high).toBeGreaterThanOrEqual(56);
    expect(PER_LAYER_LRU_BUDGET.bldg_lod2.medium).toBeGreaterThanOrEqual(32);
    expect(PER_LAYER_LRU_BUDGET.bldg_lod2.low).toBeGreaterThanOrEqual(14);
    expect(PER_LAYER_LRU_BUDGET.frn_lod3.medium).toBe(0);
    expect(PER_LAYER_LRU_BUDGET.wtr_lod1.low).toBe(0);

    const bounds = computeFeatureCoverageBounds([
      {
        batchId: 0,
        cx: -1200,
        cz: 400,
        minX: -1210,
        maxX: -1190,
        minY: 10,
        maxY: 30,
        minZ: 390,
        maxZ: 410,
        radiusM: 14,
        heightM: 20,
      },
    ]);
    expect(bounds).toEqual({ minX: -1210, maxX: -1190, minZ: 390, maxZ: 410 });

    // モック Rapier ワールド＋合成 b3dm リーフでコライダー生成・解放と抑止通知を実経路検証
    const createdColliders: Array<{ enabled: boolean; removed: boolean }> = [];
    const removedCount = { value: 0 };
    const coverageEvents: Array<{ tileId: string; bounds: ExclusionBox2D | null }> = [];
    const mockPhysics: PlateauPhysicsContext = {
      world: {
        createCollider: () => {
          const handle = {
            enabled: true,
            removed: false,
            setEnabled(v: boolean) {
              this.enabled = v;
            },
          };
          createdColliders.push(handle);
          return handle as unknown as ReturnType<PlateauPhysicsContext["world"]["createCollider"]>;
        },
        removeCollider: () => {
          removedCount.value += 1;
        },
      } as unknown as PlateauPhysicsContext["world"],
      rapier: {
        ColliderDesc: {
          cuboid: () => ({
            setTranslation: function () {
              return this;
            },
            setFriction: function () {
              return this;
            },
            setRestitution: function () {
              return this;
            },
          }),
        },
      } as unknown as PlateauPhysicsContext["rapier"],
      staticBody: {} as PlateauPhysicsContext["staticBody"],
    };

    const streamer = new Plateau3DTilesStreamer({
      mode: "full_lod2",
      quality: "low",
      enabledLayers: ["bldg_lod2", "ubld"],
      physics: mockPhysics,
      onBuildingTileCoverageChange: (tileId, nextBounds) => {
        coverageEvents.push({ tileId, bounds: nextBounds });
      },
      sampleGroundY: () => 0,
      isBlockedByRoad: () => false,
      networkEnabled: false,
    });

    // 内部ロード済みリーフに合成データを入れて層別LRUと解放経路を検証
    const internals = streamer as unknown as {
      loadedLeaves: Map<string, Record<string, unknown>>;
      enforceLruBudget: () => void;
    };

    const fakeBldg = {
      tile: {
        id: "13113:bldg_lod2:keep",
        wardCode: "13113",
        layer: "bldg_lod2",
        url: "https://example.invalid/b.b3dm",
        centerX: -1200,
        centerZ: 400,
        radiusM: 50,
        geometricError: 0,
      },
      group: new THREE.Group(),
      triangles: 12,
      groundedBuildings: 1,
      culledBuildings: 0,
      floatingBuildings: 0,
      maxFloatAboveGroundM: 0,
      emissiveMaterials: [],
      features: [],
      groundedFeatures: [],
      colliders: [mockPhysics.world.createCollider({} as never, mockPhysics.staticBody)],
      coverageBounds: bounds,
      emergeProgress: 1,
      lastUsedMs: 1,
    };
    internals.loadedLeaves.set(fakeBldg.tile.id, fakeBldg);

    // ubld を low 上限 (4) を大幅に超えて 10 枚投入しても bldg_lod2 は保護されること
    for (let i = 0; i < 10; i++) {
      const id = `13113:ubld:${i}`;
      internals.loadedLeaves.set(id, {
        tile: {
          id,
          wardCode: "13113",
          layer: "ubld",
          url: `https://example.invalid/u${i}.b3dm`,
          centerX: -1200,
          centerZ: 400,
          radiusM: 50,
          geometricError: 0,
        },
        group: new THREE.Group(),
        triangles: 6,
        groundedBuildings: 1,
        culledBuildings: 0,
        floatingBuildings: 0,
        maxFloatAboveGroundM: 0,
        emissiveMaterials: [],
        features: [],
        groundedFeatures: [],
        colliders: [],
        coverageBounds: null,
        emergeProgress: 1,
        lastUsedMs: 10 + i,
      });
    }
    internals.enforceLruBudget();
    const afterLru = streamer.getStats();
    expect(afterLru.activeTilesByLayer.bldg_lod2).toBe(1);
    expect(afterLru.activeTilesByLayer.ubld).toBe(PER_LAYER_LRU_BUDGET.ubld.low);
    expect(afterLru.activeBuildingColliderCount).toBe(1);

    // dispose 時に建物コライダー解放＋抑止解除通知が飛ぶこと
    coverageEvents.length = 0;
    streamer.dispose();
    expect(removedCount.value).toBe(1);
    expect(coverageEvents).toEqual([{ tileId: "13113:bldg_lod2:keep", bounds: null }]);
  });
});
