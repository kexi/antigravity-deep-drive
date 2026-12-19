import { z } from "zod";
import { assetManager } from "../assets/assetManager";
import { logger } from "../core/logger";
import { wgs84ToLocal, type LocalCoordinate, type Wgs84Coordinate } from "./geoCoords";

/**
 * 鎌倉高校前1号踏切（江ノ島エリア SSOT ヒーローアンカー）。
 * WGS84 (35.306611, 139.502083) -> 単一右手法線 GIS ローカル (-19088.55, 39426.27)
 */
export const ENOSHIMA_CROSSING_WGS84: Wgs84Coordinate = {
  lat: 35.306611,
  lon: 139.502083,
} as const;

export const ENOSHIMA_CROSSING_LOCAL: LocalCoordinate = wgs84ToLocal(
  ENOSHIMA_CROSSING_WGS84.lat,
  ENOSHIMA_CROSSING_WGS84.lon,
);

/**
 * 江ノ島・鎌倉高校前・七里ヶ浜・腰越・片瀬を覆う地形領域境界 (m)。
 */
export const ENOSHIMA_TERRAIN_BOUNDS = {
  xMin: -23200,
  xMax: -17200,
  zMin: 37600,
  zMax: 41600,
} as const;

/**
 * ヒーロー踏切・日坂・国道134号コア除外矩形（踏切アンカー相対座標 m）。
 */
export const ENOSHIMA_HERO_EXCLUSION_RELATIVE = {
  minX: -65,
  maxX: 65,
  minZ: -125,
  maxZ: 30,
} as const;

/**
 * ヒーロー踏切・日坂・国道134号コア除外矩形（グローバルローカル座標 m）。
 * PLATEAU 3D Tiles 建物・MVT 道路の重なり・Z-fighting を防止する SSOT。
 */
export const ENOSHIMA_HERO_EXCLUSION_BOX = {
  minX: Number((ENOSHIMA_CROSSING_LOCAL.x + ENOSHIMA_HERO_EXCLUSION_RELATIVE.minX).toFixed(2)),
  maxX: Number((ENOSHIMA_CROSSING_LOCAL.x + ENOSHIMA_HERO_EXCLUSION_RELATIVE.maxX).toFixed(2)),
  minZ: Number((ENOSHIMA_CROSSING_LOCAL.z + ENOSHIMA_HERO_EXCLUSION_RELATIVE.minZ).toFixed(2)),
  maxZ: Number((ENOSHIMA_CROSSING_LOCAL.z + ENOSHIMA_HERO_EXCLUSION_RELATIVE.maxZ).toFixed(2)),
  relative: ENOSHIMA_HERO_EXCLUSION_RELATIVE,
} as const;

/**
 * 江ノ島本島の DEM 実測フットプリント + 漁港・防波堤マージン境界 (m)。
 * 実測 DEM1A 陸域を内包し、海上誤配置建物のみカリングする。
 */
export const ENOSHIMA_ISLAND_BOUNDS = {
  minX: -21950,
  maxX: -20250,
  minZ: 39720,
  maxZ: 40650,
} as const;

/**
 * 江ノ島大橋・弁天橋のデッキ幾何仕様（片瀬北詰 ↔ 江ノ島南詰）。
 */
export const ENOSHIMA_BRIDGE_SPEC = {
  northLocal: { x: -20810.5, z: 39327.6 },
  southLocal: { x: -20956.3, z: 39915.7 },
  halfWidthM: 16.0,
  endElevationM: 3.5,
  crestElevationM: 6.2,
} as const;

const ENOSHIMA_BRIDGE_NORTH_REL_X = Number(
  (ENOSHIMA_BRIDGE_SPEC.northLocal.x - ENOSHIMA_CROSSING_LOCAL.x).toFixed(2),
);
const ENOSHIMA_BRIDGE_NORTH_REL_Z = Number(
  (ENOSHIMA_BRIDGE_SPEC.northLocal.z - ENOSHIMA_CROSSING_LOCAL.z).toFixed(2),
);

/**
 * 国道134号 鎌倉高校前〜七里ヶ浜区間の直線車道コリドー（アンカー相対座標 m）。
 * Route134Carriageway 視覚メッシュ (`xRel ∈ [-245, +1200]`) 全域を余裕付きで覆う。
 */
export const ENOSHIMA_R134_EAST_CORRIDOR = {
  minXRel: -250.0,
  maxXRel: 1210.0,
  centerZRel: 11.4,
  halfWidthM: 7.4,
  elevationM: 10.2,
} as const;

/**
 * 国道134号 鎌倉高校前西側〜小動岬南側海沿い〜腰越漁港〜片瀬東浜〜片瀬・江の島大橋北詰〜片瀬西浜の
 * 実測海岸ルート連続走行ポリライン（アンカー相対 `[xRel, y, zRel]`）。
 * 先頭を `-170.0m` として鎌倉高校前 Trimesh (`[-180, +180]`) と 10m 重複させ、物理空白地帯をゼロにする。
 */
export const ENOSHIMA_R134_WEST_POINTS: ReadonlyArray<readonly [number, number, number]> = [
  [-170.0, 10.2, 11.4],
  [-245.0, 10.2, 11.4],
  [-450.0, 8.2, 18.0],
  [-640.0, 6.4, 52.0],
  [-820.0, 5.2, 102.0],
  [-950.0, 4.6, 26.0],
  [-1145.0, 4.2, -108.0],
  [-1415.0, 3.8, -165.0],
  [-1595.0, 3.6, -134.0],
  [ENOSHIMA_BRIDGE_NORTH_REL_X, 3.5, ENOSHIMA_BRIDGE_NORTH_REL_Z],
  [-1990.0, 3.2, -182.0],
  [-2250.0, 3.0, -305.0],
];

/**
 * 江の島大橋南詰 → えのすぱ駐車場 → 湘南港ヨットハーバー北岸壁を結ぶ島内シーサイドドライブポリライン（アンカー相対 `[xRel, y, zRel]`）。
 */
export const ENOSHIMA_ISLAND_DRIVE_POINTS: ReadonlyArray<readonly [number, number, number]> = [
  [-1874.1, 3.5, 487.9],
  [-1878.0, 3.36, 514.0],
  [-1866.0, 3.2, 540.0],
  [-1842.0, 3.04, 562.0],
  [-1808.0, 2.92, 578.1],
  [-1726.0, 2.92, 578.1],
  [-1680.0, 2.72, 622.0],
  [-1634.0, 2.42, 694.0],
  [-1592.0, 2.12, 774.0],
];

/**
 * すばな通り（江ノ電 江ノ島駅 → すばな中央 → 片瀬江ノ島駅脇 → 片瀬・江の島大橋北詰）の連続ポリライン（アンカー相対 `[xRel, y, zRel]`）。
 */
export const ENOSHIMA_SUBANA_DORI_POINTS: ReadonlyArray<readonly [number, number, number]> = [
  [-1317.9, 5.05, -490.3],
  [-1512.2, 4.85, -342.7],
  [-1681.5, 3.85, -204.4],
  [ENOSHIMA_BRIDGE_NORTH_REL_X, 3.55, ENOSHIMA_BRIDGE_NORTH_REL_Z],
];

const ENOSHIMA_BRIDGE_SOUTH_REL_X = Number(
  (ENOSHIMA_BRIDGE_SPEC.southLocal.x - ENOSHIMA_CROSSING_LOCAL.x).toFixed(2),
);
const ENOSHIMA_BRIDGE_SOUTH_REL_Z = Number(
  (ENOSHIMA_BRIDGE_SPEC.southLocal.z - ENOSHIMA_CROSSING_LOCAL.z).toFixed(2),
);

/**
 * 弁天橋南詰 → 青銅鳥居 → 仲見世通り → 朱塗鳥居の参道ポリライン（アンカー相対 `[xRel, y, zRel]`）。
 */
export const ENOSHIMA_NAKAMISE_POINTS: ReadonlyArray<readonly [number, number, number]> = [
  [ENOSHIMA_BRIDGE_SOUTH_REL_X, 3.6, ENOSHIMA_BRIDGE_SOUTH_REL_Z],
  [-1904.3, 9.25, 550.4],
  [-1977.2, 14.8, 644.7],
  [-2012.0, 23.5, 696.0],
];

/**
 * 日坂〜鎌倉高校前1号踏切〜国道134号の連続坂道ポリライン（アンカー相対 `[xRel, y, zRel]`）。
 */
export const ENOSHIMA_NISSAKA_SLOPE_POINTS: ReadonlyArray<readonly [number, number, number]> = [
  [0.0, 26.8, -135.0],
  [0.0, 20.8, -98.0],
  [0.0, 17.1, -65.0],
  [0.0, 14.7, -43.0],
  [0.0, 12.3, -21.0],
  [0.0, 10.2, 0.0],
  [0.0, 10.2, 11.4],
];

/**
 * 国道134号 ↔ 鎌倉高校前駅海側ホーム（topY = 11.04m）連絡スロープポリライン（勾配 3.5%〜4.3%）。
 */
export const ENOSHIMA_STATION_ACCESS_POINTS: ReadonlyArray<readonly [number, number, number]> = [
  [-104.0, 10.2, 6.0],
  [-118.45, 11.04, -7.49],
  [-144.35, 11.04, -9.74],
  [-170.25, 11.04, -11.99],
  [-186.0, 10.2, 6.0],
];

/**
 * 国道134号西側護岸開口 (xRel = -16.0) → 浜降りスロープ (16.9%) → 七里ヶ浜砂浜・beach_lookback。
 */
export const ENOSHIMA_BEACH_RAMP_POINTS: ReadonlyArray<readonly [number, number, number]> = [
  [-16.0, 10.2, 18.0],
  [-16.0, 9.5, 22.8],
  [-58.0, 2.35, 27.6],
  [-62.0, 1.85, 35.5],
  [-18.0, 1.2, 40.0],
  [-12.0, 1.04, 42.0],
];

/**
 * 片瀬江ノ島駅前広場南端 → 片瀬大橋北詰ジャンクション連絡路（勾配 0.5%）。
 */
export const ENOSHIMA_KATASE_STATION_ACCESS_POINTS: ReadonlyArray<
  readonly [number, number, number]
> = [
  [-1746.5, 2.8, -246.0],
  [-1734.0, 3.15, -172.0],
  [ENOSHIMA_BRIDGE_NORTH_REL_X, 3.5, ENOSHIMA_BRIDGE_NORTH_REL_Z],
];

/**
 * 片瀬江ノ島駅前広場南端 → すばな通り接続路（勾配 1.4%）。
 */
export const ENOSHIMA_KATASE_TO_SUBANA_POINTS: ReadonlyArray<readonly [number, number, number]> = [
  [-1746.5, 2.8, -246.0],
  [-1714.0, 3.35, -225.0],
  [-1681.5, 3.85, -204.4],
];

/**
 * 朱鳥居広場 → 東側緩勾配「女坂・エスカー沿い参道スロープ」(8.9%〜20.0%) → 瑞心門 → 辺津宮 → 中津宮 (18.0%)。
 */
export const ENOSHIMA_SHRINE_SWITCHBACK_POINTS: ReadonlyArray<readonly [number, number, number]> = [
  [-2012.0, 23.5, 696.0],
  [-1976.0, 29.8, 704.0],
  [-1966.0, 36.2, 736.0],
  [-1996.0, 42.4, 744.0],
  [-2027.4, 45.8, 722.4],
  [-2040.0, 46.2, 742.0],
  [-2100.3, 60.6, 794.5],
];

/**
 * 中津宮 → seacandle_summit (-2102, 775) → サムエル・コッキング苑南側テラス弧 → 西出口。
 * Why シーキャンドル塔基部 (-2145.9, 753.4) から ≥ 26m 外側を通すか:
 * 塔本体との接触を防ぎつつ、isPointOnEnoshimaDriveCorridor(塔基部) === false の不変条件を保つため。
 */
export const ENOSHIMA_SUMMIT_LOOP_POINTS: ReadonlyArray<readonly [number, number, number]> = [
  [-2100.3, 60.6, 794.5],
  [-2102.0, 60.2, 775.0],
  [-2118.0, 59.8, 774.0],
  [-2136.0, 59.8, 780.0],
  [-2162.0, 59.7, 779.0],
  [-2175.0, 59.5, 771.4],
];

/**
 * コッキング苑西出口 → 山二つ → 奥津宮 → 龍恋の鐘 → 南岸シーサイドヘアピン (≤14.9%) → 稚児ヶ淵 → 岩屋。
 */
export const ENOSHIMA_WEST_RIDGE_CHIGOGAFUCHI_POINTS: ReadonlyArray<
  readonly [number, number, number]
> = [
  [-2175.0, 59.5, 771.4],
  [-2265.0, 51.8, 792.0],
  [-2360.2, 44.1, 811.1],
  [-2433.2, 39.2, 888.8],
  [-2392.0, 32.8, 914.0],
  [-2346.5, 26.0, 912.0],
  [-2395.0, 18.4, 956.0],
  [-2462.0, 10.2, 968.0],
  [-2522.0, 2.2, 982.0],
  [-2542.0, 1.85, 992.0],
  [-2539.5, 2.0, 1006.7],
  [-2505.5, 2.2, 1035.7],
  [-2487.5, 2.2, 1043.7],
];

const ENOSHIMA_DRIVE_POLYLINE_SPECS: ReadonlyArray<{
  readonly points: ReadonlyArray<readonly [number, number, number]>;
  readonly halfWidthM: number;
}> = [
  { points: ENOSHIMA_R134_WEST_POINTS, halfWidthM: 7.2 },
  { points: ENOSHIMA_ISLAND_DRIVE_POINTS, halfWidthM: 6.8 },
  { points: ENOSHIMA_SUBANA_DORI_POINTS, halfWidthM: 5.2 },
  { points: ENOSHIMA_NAKAMISE_POINTS, halfWidthM: 4.4 },
  { points: ENOSHIMA_NISSAKA_SLOPE_POINTS, halfWidthM: 4.8 },
  { points: ENOSHIMA_STATION_ACCESS_POINTS, halfWidthM: 2.8 },
  { points: ENOSHIMA_BEACH_RAMP_POINTS, halfWidthM: 3.2 },
  { points: ENOSHIMA_KATASE_STATION_ACCESS_POINTS, halfWidthM: 4.8 },
  { points: ENOSHIMA_KATASE_TO_SUBANA_POINTS, halfWidthM: 4.4 },
  { points: ENOSHIMA_SHRINE_SWITCHBACK_POINTS, halfWidthM: 4.2 },
  { points: ENOSHIMA_SUMMIT_LOOP_POINTS, halfWidthM: 4.4 },
  { points: ENOSHIMA_WEST_RIDGE_CHIGOGAFUCHI_POINTS, halfWidthM: 4.0 },
];

/**
 * 江の島エリア内の主要平坦舗装デッキ（片瀬大橋北詰交差点・駅前広場・参道広場・えのすぱ駐車場・湘南港岸壁・稚児ヶ淵、アンカー相対 m）。
 */
export const ENOSHIMA_DRIVE_DECK_PLATFORMS_REL = {
  kataseJunction: {
    cx: -1724.9,
    cz: -99.4,
    halfX: 22.0,
    halfZ: 22.0,
    topY: 3.5,
  },
  kataseStationPlaza: {
    cx: -1746.5,
    cz: -280.4,
    halfX: 26.0,
    halfZ: 36.0,
    topY: 2.8,
  },
  bridgeSouthPlaza: {
    cx: -1874.1,
    cz: 487.9,
    halfX: 16.0,
    halfZ: 14.0,
    topY: 3.52,
  },
  vermilionToriiPlaza: {
    cx: -2010.0,
    cz: 696.0,
    halfX: 12.0,
    halfZ: 10.0,
    topY: 23.5,
  },
  zuishinmonHetsumiyaPlaza: {
    cx: -2036.0,
    cz: 732.0,
    halfX: 12.0,
    halfZ: 14.0,
    topY: 46.0,
  },
  chigogafuchiRockShelf: {
    cx: -2551.5,
    cz: 988.7,
    halfX: 32.0,
    halfZ: 24.0,
    topY: 1.85,
  },
  spaParking: {
    cx: -1767.5,
    cz: 578.1,
    halfX: 46.0,
    halfZ: 30.0,
    topY: 2.9,
  },
  harborNorthQuay: {
    cx: -1512.5,
    cz: 793.1,
    halfX: 123.0,
    halfZ: 28.0,
    topY: 2.1,
  },
  harborWestQuay: {
    cx: -1586.5,
    cz: 870.1,
    halfX: 49.0,
    halfZ: 49.0,
    topY: 2.1,
  },
} as const;

/**
 * 稚児ヶ淵・岩屋の海食台・洞窟アプローチ最低地盤標高フロア (m)。
 */
export const ENOSHIMA_COASTAL_FLOORS = {
  chigogafuchi: { x: -21640, z: 40415, radiusM: 45, floorY: 1.8 },
  iwaya: { x: -21576, z: 40470, radiusM: 35, floorY: 2.2 },
} as const;

/**
 * 江ノ島島内・片瀬の主要ヒーロー造形用の最小限除外ボックス（一般 14205 bldg_lod2 は自由にストリーミング）。
 */
export const ENOSHIMA_ISLAND_HERO_EXCLUSIONS = [
  // 江の島シーキャンドル基部 (-21234.5, 40179.7) ±16m
  { minX: -21250.5, maxX: -21218.5, minZ: 40163.7, maxZ: 40195.7 },
  // 青銅の鳥居 (-20992.8, 39976.7) ±12m
  { minX: -21004.8, maxX: -20980.8, minZ: 39964.7, maxZ: 39988.7 },
  // 瑞心門・辺津宮 (-21115.9, 40148.6) ±18m
  { minX: -21133.9, maxX: -21097.9, minZ: 40130.6, maxZ: 40166.6 },
  // 片瀬江ノ島駅 竜宮造り駅舎 (-20835.1, 39126.8) ±18m
  { minX: -20853.1, maxX: -20817.1, minZ: 39108.8, maxZ: 39144.8 },
  // えのすぱ・江ノ島駐車場 (-20856.05, 40004.37) ±28m × ±20m
  { minX: -20884.05, maxX: -20828.05, minZ: 39984.37, maxZ: 40024.37 },
] as const;

/**
 * 鎌倉市 (14204) と藤沢市 (14205) の沿岸行政界経度（PLATEAU 14204 border GeoJSON 実測西端）。
 * 境川河口・腰越〜片瀬境界。
 */
export const KAMAKURA_FUJISAWA_BORDER_LON = 139.48867;
export const KAMAKURA_FUJISAWA_BORDER_MARGIN_DEG = 0.004;

/**
 * 鎌倉市 (14204) / 藤沢市 (14205) の MVT タイル取得対象外判定（市域外 404 抑止）。
 */
export function isOutsideEnoshimaMunicipalityLon(
  wardCode: string,
  westLon: number,
  eastLon: number,
): boolean {
  if (wardCode === "14205") {
    return westLon > KAMAKURA_FUJISAWA_BORDER_LON + KAMAKURA_FUJISAWA_BORDER_MARGIN_DEG;
  }
  if (wardCode === "14204") {
    return eastLon < KAMAKURA_FUJISAWA_BORDER_LON - KAMAKURA_FUJISAWA_BORDER_MARGIN_DEG;
  }
  return false;
}

/**
 * ワールド 2D 矩形（四隅＋中心）が江ノ島リージョン内の相模湾海上のみを占めるかを判定する。
 */
export function isEnoshimaBoxOpenSea(
  minX: number,
  maxX: number,
  minZ: number,
  maxZ: number,
): boolean {
  const cx = (minX + maxX) * 0.5;
  const cz = (minZ + maxZ) * 0.5;
  const pts: ReadonlyArray<readonly [number, number]> = [
    [minX, minZ],
    [maxX, minZ],
    [minX, maxZ],
    [maxX, maxZ],
    [cx, cz],
  ];
  for (let i = 0; i < pts.length; i++) {
    const [px, pz] = pts[i];
    if (!isInsideEnoshimaRegion(px, pz)) {
      return false;
    }
    if (isOnEnoshimaIsland(px, pz)) {
      return false;
    }
    if (sampleEnoshimaTerrainY(px, pz) > 0.1) {
      return false;
    }
  }
  return true;
}

const HERO_PROFILE_FEATHER_M = 45.0;
const REGION_OUTER_TAPER_M = 120.0;
const HERO_PROFILE_MIN_Z_REL = -135.0;
const HERO_PROFILE_MAX_Z_REL = 60.0;

export const EnoshimaDemGridSchema = z.object({
  xMin: z.number(),
  xMax: z.number(),
  zMin: z.number(),
  zMax: z.number(),
  gridStep: z.number().positive(),
  cols: z.number().int().min(2),
  rows: z.number().int().min(2),
  landSamples: z.number().int().nonnegative().optional(),
  minElevationTpM: z.number().optional(),
  maxElevationTpM: z.number().optional(),
  elevationGrid: z.array(z.array(z.number())),
});
export type EnoshimaDemGrid = z.infer<typeof EnoshimaDemGridSchema>;

export const EnoshimaLandmarkDemSchema = z.object({
  wgs84: z.object({ lat: z.number(), lon: z.number() }),
  local: z.object({ x: z.number(), z: z.number() }),
  demTpM: z.number(),
  demLayer: z.string(),
});

export const EnoshimaEnodenTrackSchema = z.object({
  sourceCityCode: z.string(),
  name: z.string(),
  operator: z.string(),
  inEnoshimaCorridor: z.boolean(),
  pointsLocal: z.array(z.tuple([z.number(), z.number()])).min(2),
});
export type EnoshimaEnodenTrack = z.infer<typeof EnoshimaEnodenTrackSchema>;

export const EnoshimaOpenDataBundleSchema = z.object({
  schemaVersion: z.string(),
  generatedAt: z.string(),
  attributions: z.array(z.string()),
  anchorCrossing: z.object({
    wgs84: z.object({ lat: z.number(), lon: z.number() }),
    local: z.object({ x: z.number(), z: z.number() }),
  }),
  landmarks: z.record(z.string(), EnoshimaLandmarkDemSchema),
  demLayerHits: z.record(z.string(), z.number().int()).optional(),
  coreDemGrid: EnoshimaDemGridSchema,
  wideDemGrid: EnoshimaDemGridSchema,
  islandDemGrid: EnoshimaDemGridSchema.optional(),
  enodenTracks: z.array(EnoshimaEnodenTrackSchema),
});
export type EnoshimaOpenDataBundle = z.infer<typeof EnoshimaOpenDataBundleSchema>;

let activeEnoshimaOpenData: EnoshimaOpenDataBundle | null = null;

export function getEnoshimaOpenData(): EnoshimaOpenDataBundle | null {
  return activeEnoshimaOpenData;
}

export function setEnoshimaOpenDataForTest(bundle: EnoshimaOpenDataBundle | null): void {
  activeEnoshimaOpenData = bundle;
}

/**
 * `/data/enoshima_opendata.json` を非同期読込・Zod 検証してキャッシュする。
 */
export async function loadEnoshimaOpenData(
  customUrl = "/data/enoshima_opendata.json",
): Promise<EnoshimaOpenDataBundle | null> {
  const isBrowser = typeof window !== "undefined" && typeof fetch === "function";
  if (!isBrowser) {
    return activeEnoshimaOpenData;
  }

  return logger.withAsyncTrace("openData", "openData.enoshima.load", async () => {
    try {
      const resolvedUrl = assetManager.resolveAssetUrl(customUrl);
      const response = await fetch(resolvedUrl);
      const isOk = response.ok;
      if (!isOk) {
        logger.warn(
          "openData",
          "enoshima_bundle_http_error",
          "江ノ島オープンデータ取得失敗（プロファイルフォールバック継続）",
          {
            url: resolvedUrl,
            status: response.status,
          },
        );
        return activeEnoshimaOpenData;
      }

      const rawJson: unknown = await response.json();
      const parsed = EnoshimaOpenDataBundleSchema.safeParse(rawJson);
      if (!parsed.success) {
        logger.warn(
          "openData",
          "enoshima_bundle_schema_invalid",
          "江ノ島オープンデータ Zod 検証失敗",
          {
            issueCount: parsed.error.issues.length,
          },
        );
        return activeEnoshimaOpenData;
      }

      activeEnoshimaOpenData = parsed.data;
      logger.info(
        "openData",
        "enoshima_bundle_loaded",
        "江ノ島・鎌倉高校前 DEM/江ノ電オープンデータ読込完了",
        {
          coreCols: parsed.data.coreDemGrid.cols,
          coreRows: parsed.data.coreDemGrid.rows,
          wideCols: parsed.data.wideDemGrid.cols,
          wideRows: parsed.data.wideDemGrid.rows,
          islandCols: parsed.data.islandDemGrid?.cols ?? 0,
          islandRows: parsed.data.islandDemGrid?.rows ?? 0,
          enodenSegments: parsed.data.enodenTracks.length,
        },
      );
      return activeEnoshimaOpenData;
    } catch (err) {
      logger.warn(
        "openData",
        "enoshima_bundle_load_error",
        "江ノ島オープンデータ読込例外（プロファイルフォールバック継続）",
        {
          error: err instanceof Error ? err.message : String(err),
        },
      );
      return activeEnoshimaOpenData;
    }
  });
}

/**
 * ワールド座標 `(x, z)` が江ノ島・鎌倉高校前リージョン内かを判定する。
 */
export function isInsideEnoshimaRegion(x: number, z: number): boolean {
  return (
    x >= ENOSHIMA_TERRAIN_BOUNDS.xMin &&
    x <= ENOSHIMA_TERRAIN_BOUNDS.xMax &&
    z >= ENOSHIMA_TERRAIN_BOUNDS.zMin &&
    z <= ENOSHIMA_TERRAIN_BOUNDS.zMax
  );
}

/**
 * ワールド座標 `(x, z)` がヒーロー踏切・日坂除外ボックス内かを判定する。
 */
export function isInsideEnoshimaHeroBox(x: number, z: number): boolean {
  return (
    x >= ENOSHIMA_HERO_EXCLUSION_BOX.minX &&
    x <= ENOSHIMA_HERO_EXCLUSION_BOX.maxX &&
    z >= ENOSHIMA_HERO_EXCLUSION_BOX.minZ &&
    z <= ENOSHIMA_HERO_EXCLUSION_BOX.maxZ
  );
}

/**
 * ワールド座標 `(x, z)` が江ノ島本島（漁港・防波堤含む）内かを判定する。
 */
export function isOnEnoshimaIsland(x: number, z: number): boolean {
  return (
    x >= ENOSHIMA_ISLAND_BOUNDS.minX &&
    x <= ENOSHIMA_ISLAND_BOUNDS.maxX &&
    z >= ENOSHIMA_ISLAND_BOUNDS.minZ &&
    z <= ENOSHIMA_ISLAND_BOUNDS.maxZ
  );
}

/**
 * SSOT 基準のヒーロー断面プロファイル (z_rel = z - ENOSHIMA_CROSSING_LOCAL.z) から TP 標高 (m) を返す。
 * - 日坂: z_rel -135m..0m (26.8m -> 20.8m @-98 -> 17.1m @-65 -> 14.7m @-43 -> 12.3m @-21 -> 10.2m @0)
 * - 江ノ電踏切・国道134号: z_rel 0m..+20m (10.2m)
 * - 擁壁・階段: z_rel +20m..+25m (10.2m -> 2.4m)
 * - 七里ヶ浜砂浜: z_rel +25m..+55m (2.4m -> 0.0m)
 * - 相模湾海面: z_rel >= +55m (0.0m)
 */
function sampleHeroCrossSectionY(zRel: number): number {
  if (zRel >= 55.0) {
    return 0.0;
  }
  if (zRel >= 25.0) {
    const t = (zRel - 25.0) / 30.0;
    return 2.4 * (1.0 - t);
  }
  if (zRel >= 20.0) {
    const t = (zRel - 20.0) / 5.0;
    return 10.2 + (2.4 - 10.2) * t;
  }
  if (zRel >= 0.0) {
    return 10.2;
  }
  if (zRel >= -21.0) {
    const t = (0.0 - zRel) / 21.0;
    return 10.2 + (12.3 - 10.2) * t;
  }
  if (zRel >= -43.0) {
    const t = (-21.0 - zRel) / 22.0;
    return 12.3 + (14.7 - 12.3) * t;
  }
  if (zRel >= -65.0) {
    const t = (-43.0 - zRel) / 22.0;
    return 14.7 + (17.1 - 14.7) * t;
  }
  if (zRel >= -98.0) {
    const t = (-65.0 - zRel) / 33.0;
    return 17.1 + (20.8 - 17.1) * t;
  }
  if (zRel >= -135.0) {
    const t = (-98.0 - zRel) / 37.0;
    return 20.8 + (26.8 - 20.8) * t;
  }
  return 26.8;
}

function bilinearSampleEnoshimaGrid(grid: EnoshimaDemGrid, x: number, z: number): number {
  const clampedX = Math.max(grid.xMin, Math.min(grid.xMax, x));
  const clampedZ = Math.max(grid.zMin, Math.min(grid.zMax, z));
  const fc = (clampedX - grid.xMin) / grid.gridStep;
  const fr = (clampedZ - grid.zMin) / grid.gridStep;
  const c0 = Math.max(0, Math.min(grid.cols - 2, Math.floor(fc)));
  const r0 = Math.max(0, Math.min(grid.rows - 2, Math.floor(fr)));
  const tx = fc - c0;
  const tz = fr - r0;

  const row0 = grid.elevationGrid[r0];
  const row1 = grid.elevationGrid[r0 + 1];
  const e00 = row0?.[c0] ?? 0.0;
  const e10 = row0?.[c0 + 1] ?? e00;
  const e01 = row1?.[c0] ?? e00;
  const e11 = row1?.[c0 + 1] ?? e00;

  const top = e00 * (1.0 - tx) + e10 * tx;
  const bottom = e01 * (1.0 - tx) + e11 * tx;
  return top * (1.0 - tz) + bottom * tz;
}

/**
 * 江ノ島大橋・弁天橋のデッキ標高 Y (m) を返す。橋廊下外 (`t ∉ [0, 1]` または幅 `±16m` 外) は `null`。
 * 片瀬北詰 (-20810.5, 39327.6, +3.5m) ↔ 江ノ島南詰 (-20956.3, 39915.7, +3.5m)、中央最高点 +6.2m。
 */
export function sampleEnoshimaBridgeY(x: number, z: number): number | null {
  const { northLocal, southLocal, halfWidthM, endElevationM, crestElevationM } =
    ENOSHIMA_BRIDGE_SPEC;
  const dx = southLocal.x - northLocal.x;
  const dz = southLocal.z - northLocal.z;
  const lenSq = dx * dx + dz * dz;
  if (lenSq < 1e-4) {
    return null;
  }
  const px = x - northLocal.x;
  const pz = z - northLocal.z;
  const t = (px * dx + pz * dz) / lenSq;
  const isOutsideSpan = t < 0.0 || t > 1.0;
  if (isOutsideSpan) {
    return null;
  }
  const len = Math.sqrt(lenSq);
  const perpDist = Math.abs(-px * dz + pz * dx) / len;
  if (perpDist > halfWidthM) {
    return null;
  }
  const archGain = (crestElevationM - endElevationM) * Math.sin(Math.PI * t);
  return Number((endElevationM + archGain).toFixed(3));
}

function samplePolylineSurfaceYRel(
  xRel: number,
  zRel: number,
  points: ReadonlyArray<readonly [number, number, number]>,
  halfWidthM: number,
): number | null {
  let bestY: number | null = null;
  for (let i = 0; i < points.length - 1; i += 1) {
    const start = points[i]!;
    const end = points[i + 1]!;
    const dx = end[0] - start[0];
    const dz = end[2] - start[2];
    const lenSq = dx * dx + dz * dz;
    if (lenSq < 1e-6) {
      continue;
    }
    const t = Math.max(
      0.0,
      Math.min(1.0, ((xRel - start[0]) * dx + (zRel - start[2]) * dz) / lenSq),
    );
    const projX = start[0] + dx * t;
    const projZ = start[2] + dz * t;
    const dist = Math.hypot(xRel - projX, zRel - projZ);
    const isWithinRoad = dist <= halfWidthM;
    if (!isWithinRoad) {
      continue;
    }
    const segY = start[1] + (end[1] - start[1]) * t;
    if (bestY === null || segY > bestY) {
      bestY = segY;
    }
  }
  return bestY;
}

/**
 * 江ノ島エリア内の舗装車道・橋梁・駐車場・ヨットハーバー岸壁の路面天端標高 Y (m) を返す（SSOT）。
 * 舗装道路・デッキ外は `null` を返す。
 * Why `sampleEnoshimaTerrainY` と独立に提供するか:
 * R134 西延長・えのすぱ駐車場・湘南港岸壁は DEM 地形より高い人工スラブ上に構築されるため、
 * 車両スポーン／テレポート時に DEM 標高だけを参照すると路面裏へ埋没して奈落落下するのを防ぐため。
 */
export function sampleEnoshimaDriveSurfaceY(x: number, z: number): number | null {
  const insideRegion = isInsideEnoshimaRegion(x, z);
  if (!insideRegion) {
    return null;
  }

  let bestY: number | null = sampleEnoshimaBridgeY(x, z);
  const xRel = x - ENOSHIMA_CROSSING_LOCAL.x;
  const zRel = z - ENOSHIMA_CROSSING_LOCAL.z;

  const isOnR134East =
    xRel >= ENOSHIMA_R134_EAST_CORRIDOR.minXRel &&
    xRel <= ENOSHIMA_R134_EAST_CORRIDOR.maxXRel &&
    Math.abs(zRel - ENOSHIMA_R134_EAST_CORRIDOR.centerZRel) <=
      ENOSHIMA_R134_EAST_CORRIDOR.halfWidthM;
  if (isOnR134East) {
    bestY =
      bestY === null
        ? ENOSHIMA_R134_EAST_CORRIDOR.elevationM
        : Math.max(bestY, ENOSHIMA_R134_EAST_CORRIDOR.elevationM);
  }

  for (let i = 0; i < ENOSHIMA_DRIVE_POLYLINE_SPECS.length; i += 1) {
    const spec = ENOSHIMA_DRIVE_POLYLINE_SPECS[i]!;
    const polyY = samplePolylineSurfaceYRel(xRel, zRel, spec.points, spec.halfWidthM);
    if (polyY !== null) {
      bestY = bestY === null ? polyY : Math.max(bestY, polyY);
    }
  }

  const platforms = Object.values(ENOSHIMA_DRIVE_DECK_PLATFORMS_REL);
  for (let i = 0; i < platforms.length; i += 1) {
    const deck = platforms[i]!;
    const isOnDeck =
      Math.abs(xRel - deck.cx) <= deck.halfX && Math.abs(zRel - deck.cz) <= deck.halfZ;
    if (isOnDeck) {
      bestY = bestY === null ? deck.topY : Math.max(bestY, deck.topY);
    }
  }

  return bestY === null ? null : Number(bestY.toFixed(3));
}

/**
 * ワールド座標 `(x, z)` が江ノ島エリア内の走行可能道路・橋梁・駐車場・湘南港岸壁コリドー（余裕幅 `extraMarginM` 込み）
 * に重なっているかを判定する（PLATEAU 3D Tiles 建物の道路・岸壁上への突き出しカリング用 SSOT）。
 */
export function isPointOnEnoshimaDriveCorridor(x: number, z: number, extraMarginM = 3.0): boolean {
  const insideRegion = isInsideEnoshimaRegion(x, z);
  if (!insideRegion) {
    return false;
  }
  if (sampleEnoshimaBridgeY(x, z) !== null) {
    return true;
  }
  const xRel = x - ENOSHIMA_CROSSING_LOCAL.x;
  const zRel = z - ENOSHIMA_CROSSING_LOCAL.z;
  const margin = Math.max(0, extraMarginM);

  const isOnR134East =
    xRel >= ENOSHIMA_R134_EAST_CORRIDOR.minXRel - margin &&
    xRel <= ENOSHIMA_R134_EAST_CORRIDOR.maxXRel + margin &&
    Math.abs(zRel - ENOSHIMA_R134_EAST_CORRIDOR.centerZRel) <=
      ENOSHIMA_R134_EAST_CORRIDOR.halfWidthM + margin;
  if (isOnR134East) {
    return true;
  }

  for (let i = 0; i < ENOSHIMA_DRIVE_POLYLINE_SPECS.length; i += 1) {
    const spec = ENOSHIMA_DRIVE_POLYLINE_SPECS[i]!;
    if (samplePolylineSurfaceYRel(xRel, zRel, spec.points, spec.halfWidthM + margin) !== null) {
      return true;
    }
  }

  const platforms = Object.values(ENOSHIMA_DRIVE_DECK_PLATFORMS_REL);
  for (let i = 0; i < platforms.length; i += 1) {
    const deck = platforms[i]!;
    const isOnDeck =
      Math.abs(xRel - deck.cx) <= deck.halfX + margin &&
      Math.abs(zRel - deck.cz) <= deck.halfZ + margin;
    if (isOnDeck) {
      return true;
    }
  }
  return false;
}

function sampleDemOrFallbackY(x: number, z: number): number {
  const bundle = activeEnoshimaOpenData;
  if (bundle) {
    const island = bundle.islandDemGrid;
    const isInsideIslandGrid =
      island !== undefined &&
      x >= island.xMin &&
      x <= island.xMax &&
      z >= island.zMin &&
      z <= island.zMax;
    if (isInsideIslandGrid && island) {
      return bilinearSampleEnoshimaGrid(island, x, z);
    }

    const core = bundle.coreDemGrid;
    const isInsideCore = x >= core.xMin && x <= core.xMax && z >= core.zMin && z <= core.zMax;
    if (isInsideCore) {
      return bilinearSampleEnoshimaGrid(core, x, z);
    }

    const wide = bundle.wideDemGrid;
    const isInsideWide = x >= wide.xMin && x <= wide.xMax && z >= wide.zMin && z <= wide.zMax;
    if (isInsideWide) {
      return bilinearSampleEnoshimaGrid(wide, x, z);
    }
  }

  // 未ロード / Node フォールバック時はヒーロー断面プロファイルを海側・山側へ滑らかに延長
  const zRel = z - ENOSHIMA_CROSSING_LOCAL.z;
  return sampleHeroCrossSectionY(zRel);
}

function smoothstep01(t: number): number {
  const c = Math.max(0.0, Math.min(1.0, t));
  return c * c * (3.0 - 2.0 * c);
}

/**
 * 江ノ島・鎌倉高校前リージョン内の標高 Y (m, TP 0.0m = 相模湾海面) を返す。
 * - ヒーローボックス内（および南側砂浜延長帯 z_rel ∈ [-135, +60]）は SSOT 断面プロファイルを厳密返却。
 * - その外周 45m で GSI DEM1A/DEM5A 実測グリッドへ smoothstep 補間。
 * - `ENOSHIMA_TERRAIN_BOUNDS` 最外周 120m ではコサインテーパーで 0.0m へ連続接続。
 */
export function sampleEnoshimaTerrainY(x: number, z: number): number {
  const insideRegion = isInsideEnoshimaRegion(x, z);
  if (!insideRegion) {
    return 0.0;
  }

  const xRel = x - ENOSHIMA_CROSSING_LOCAL.x;
  const zRel = z - ENOSHIMA_CROSSING_LOCAL.z;
  const heroY = sampleHeroCrossSectionY(zRel);

  const dxOutside = Math.max(
    0.0,
    ENOSHIMA_HERO_EXCLUSION_RELATIVE.minX - xRel,
    xRel - ENOSHIMA_HERO_EXCLUSION_RELATIVE.maxX,
  );
  const dzOutside = Math.max(0.0, HERO_PROFILE_MIN_Z_REL - zRel, zRel - HERO_PROFILE_MAX_Z_REL);
  const distFromHero = Math.hypot(dxOutside, dzOutside);

  let elevY: number;
  const isStrictHero = distFromHero <= 1e-4;
  if (isStrictHero) {
    elevY = heroY;
  } else {
    const demY = sampleDemOrFallbackY(x, z);
    const shouldBlendHero = distFromHero < HERO_PROFILE_FEATHER_M;
    if (shouldBlendHero) {
      const blendT = smoothstep01(distFromHero / HERO_PROFILE_FEATHER_M);
      elevY = heroY * (1.0 - blendT) + demY * blendT;
    } else {
      elevY = demY;
    }
  }

  const bridgeY = sampleEnoshimaBridgeY(x, z);
  if (bridgeY !== null) {
    elevY = Math.max(elevY, bridgeY);
  }

  const distChigo = Math.hypot(
    x - ENOSHIMA_COASTAL_FLOORS.chigogafuchi.x,
    z - ENOSHIMA_COASTAL_FLOORS.chigogafuchi.z,
  );
  if (distChigo <= ENOSHIMA_COASTAL_FLOORS.chigogafuchi.radiusM) {
    elevY = Math.max(elevY, ENOSHIMA_COASTAL_FLOORS.chigogafuchi.floorY);
  }

  const distIwaya = Math.hypot(
    x - ENOSHIMA_COASTAL_FLOORS.iwaya.x,
    z - ENOSHIMA_COASTAL_FLOORS.iwaya.z,
  );
  if (distIwaya <= ENOSHIMA_COASTAL_FLOORS.iwaya.radiusM) {
    elevY = Math.max(elevY, ENOSHIMA_COASTAL_FLOORS.iwaya.floorY);
  }

  const distToEdgeX = Math.min(x - ENOSHIMA_TERRAIN_BOUNDS.xMin, ENOSHIMA_TERRAIN_BOUNDS.xMax - x);
  const distToEdgeZ = Math.min(z - ENOSHIMA_TERRAIN_BOUNDS.zMin, ENOSHIMA_TERRAIN_BOUNDS.zMax - z);
  const distToEdge = Math.min(distToEdgeX, distToEdgeZ);
  if (distToEdge < REGION_OUTER_TAPER_M) {
    const edgeT = Math.max(0.0, distToEdge / REGION_OUTER_TAPER_M);
    const taper = 0.5 - 0.5 * Math.cos(Math.PI * edgeT);
    elevY *= taper;
  }

  return Number(elevY.toFixed(3));
}
