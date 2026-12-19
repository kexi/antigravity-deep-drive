import { z } from "zod";
import { assetManager } from "../assets/assetManager";
import { logger } from "../core/logger";
import type { DriveAreaId } from "./geoCoords";

export const PlateauNamedUrlSchema = z.object({
  name: z.string(),
  url: z.string(),
});
export type PlateauNamedUrl = z.infer<typeof PlateauNamedUrlSchema>;

export const PlateauWardTilesetEntrySchema = z.object({
  wardCode: z.string(),
  wardName: z.string(),
  year: z.number().int(),
  bldgLod2TextureUrl: z.string().nullable(),
  bldgLod2NoTextureUrl: z.string().nullable(),
  bldgLod1Url: z.string().nullable(),
  bridLod2Url: z.string().nullable(),
  bridLod3Url: z.string().nullable().default(null),
  frnLod3Url: z.string().nullable(),
  vegTreeLod3Url: z.string().nullable(),
  vegCoverLod3Url: z.string().nullable().default(null),
  wtrLod1Url: z.string().nullable().default(null),
  tranLod3Url: z.string().nullable(),
  tranLod1MvtUrl: z.string().nullable().default(null),
  tranLod2MvtUrl: z.string().nullable().default(null),
  trkLod3Url: z.string().nullable().default(null),
  ubldLod1Url: z.string().nullable().default(null),
  ubldLod4Url: z.string().nullable().default(null),
  fldL2Urls: z.array(PlateauNamedUrlSchema).default([]),
  htdUrl: z.string().nullable().default(null),
  tnmUrl: z.string().nullable().default(null),
  ifldUrl: z.string().nullable().default(null),
  lsldMvtUrl: z.string().nullable().default(null),
  urfUseDistrictMvtUrl: z.string().nullable(),
  urfFirePreventionMvtUrl: z.string().nullable().default(null),
  urfHeightControlMvtUrl: z.string().nullable().default(null),
  urfScenicDistrictMvtUrl: z.string().nullable().default(null),
  urfLandscapeZoneMvtUrl: z.string().nullable().default(null),
  urfHistoricalLandscapeMvtUrl: z.string().nullable().default(null),
  luseMvtUrl: z.string().nullable(),
  areaMvtUrl: z.string().nullable().default(null),
  genMvtUrls: z.array(PlateauNamedUrlSchema).default([]),
  borderGeoJsonUrl: z.string().nullable().default(null),
  landmarkCzmlUrl: z.string().nullable().default(null),
  stationCzmlUrl: z.string().nullable().default(null),
  railwayGeoJsonUrl: z.string().nullable().default(null),
  parkGeoJsonUrl: z.string().nullable().default(null),
  shelterGeoJsonUrl: z.string().nullable().default(null),
  emergencyRouteGeoJsonUrl: z.string().nullable().default(null),
  usecase3dTilesUrls: z.array(PlateauNamedUrlSchema).default([]),
  datasetTypeCodes: z.array(z.string()).default([]),
});
export type PlateauWardTilesetEntry = z.infer<typeof PlateauWardTilesetEntrySchema>;

export const UrbanStreetTreeRecordSchema = z.object({
  area: z.enum(["shibuya", "tokyo", "shinjuku", "odaiba", "skytree", "sangenjaya"]),
  x: z.number(),
  z: z.number(),
  species: z.enum(["ginkgo", "zelkova", "sakura", "broadleaf"]),
  speciesJa: z.string(),
  heightM: z.number().positive(),
  crownM: z.number().positive(),
  road: z.string(),
});
export type UrbanStreetTreeRecord = z.infer<typeof UrbanStreetTreeRecordSchema>;

export const UrbanPoiRecordSchema = z.object({
  area: z.enum(["shibuya", "tokyo", "shinjuku", "odaiba", "skytree", "sangenjaya"]),
  x: z.number(),
  z: z.number(),
  name: z.string(),
  category: z.enum([
    "convenience",
    "cafe",
    "dining",
    "drugstore",
    "retail",
    "bank",
    "hotel",
    "koban",
    "subway",
    "parking",
  ]),
  color: z.string(),
});
export type UrbanPoiRecord = z.infer<typeof UrbanPoiRecordSchema>;

export const UrbanBusStopRecordSchema = z.object({
  area: z.enum(["shibuya", "tokyo", "shinjuku", "odaiba", "skytree", "sangenjaya"]),
  x: z.number(),
  z: z.number(),
  name: z.string(),
  operator: z.string(),
});
export type UrbanBusStopRecord = z.infer<typeof UrbanBusStopRecordSchema>;

export const UrbanUtilityPoleRecordSchema = z.object({
  area: z.enum(["shibuya", "tokyo", "shinjuku", "odaiba", "skytree", "sangenjaya"]),
  x: z.number(),
  z: z.number(),
});
export type UrbanUtilityPoleRecord = z.infer<typeof UrbanUtilityPoleRecordSchema>;

export const UrbanParkRecordSchema = z.object({
  area: z.enum(["shibuya", "tokyo", "shinjuku", "odaiba", "skytree", "sangenjaya"]),
  name: z.string(),
  kind: z.enum(["park", "forest"]),
  x: z.number(),
  z: z.number(),
  w: z.number().positive(),
  d: z.number().positive(),
});
export type UrbanParkRecord = z.infer<typeof UrbanParkRecordSchema>;

export const UrbanRailwayRecordSchema = z.object({
  area: z.enum(["shibuya", "tokyo", "shinjuku", "odaiba", "skytree", "sangenjaya"]),
  name: z.string(),
  kind: z.enum([
    "shinkansen",
    "yamanote",
    "ginza",
    "yurikamome",
    "tobu_skytree",
    "chuo",
    "setagaya",
    "jr_main",
    "jr_other",
  ]),
  elevationM: z.number(),
  isElevated: z.boolean(),
  points: z.array(z.tuple([z.number(), z.number()])).min(2),
});
export type UrbanRailwayRecord = z.infer<typeof UrbanRailwayRecordSchema>;

export const TrafficCensusRouteSchema = z.object({
  routeKey: z.string(),
  nameJa: z.string(),
  dailyVolume: z.number().nonnegative(),
  heavyRatio: z.number().min(0).max(1),
  busRatio: z.number().min(0).max(1),
  taxiRatio: z.number().min(0).max(1),
  densityMultiplier: z.number().positive(),
});
export type TrafficCensusRoute = z.infer<typeof TrafficCensusRouteSchema>;

export const AerialMosaicSpecSchema = z.object({
  texturePath: z.string(),
  bounds: z.object({
    minX: z.number(),
    maxX: z.number(),
    minZ: z.number(),
    maxZ: z.number(),
  }),
  zoom: z.number().int(),
  resolution: z.number().int(),
  tilesFetched: z.number().int(),
});
export type AerialMosaicSpec = z.infer<typeof AerialMosaicSpecSchema>;

export const Dem1aGridSchema = z.object({
  xMin: z.number(),
  xMax: z.number(),
  zMin: z.number(),
  zMax: z.number(),
  cols: z.number().int().min(2),
  rows: z.number().int().min(2),
  elevationGrid: z.array(z.array(z.number())),
});

export const UrbanOpenDataBundleSchema = z.object({
  schemaVersion: z.string(),
  generatedAt: z.string(),
  attributions: z.array(z.string()),
  areas: z.array(
    z.object({
      id: z.enum(["shibuya", "tokyo", "shinjuku", "odaiba", "skytree", "sangenjaya"]),
      nameJa: z.string(),
      zoning: z.string(),
      undergroundUtilities: z.boolean(),
      projection: z.enum(["global", "marunouchi"]),
    }),
  ),
  plateau3dTilesCatalog: z.array(PlateauWardTilesetEntrySchema),
  aerialMosaics: z.object({
    global: AerialMosaicSpecSchema,
    marunouchi: AerialMosaicSpecSchema,
  }),
  dem1a: z.object({
    areas: z.record(
      z.string(),
      z.object({
        sourceLayer: z.string(),
        centerElevationTpM: z.number(),
        minElevationTpM: z.number(),
        maxElevationTpM: z.number(),
        sampleCount: z.number().int(),
      }),
    ),
    greaterTokyoGrid: Dem1aGridSchema,
  }),
  streetTrees: z.array(UrbanStreetTreeRecordSchema),
  streetTreeSpeciesSummary: z.record(z.string(), z.number().int()),
  pois: z.array(UrbanPoiRecordSchema),
  busStops: z.array(UrbanBusStopRecordSchema),
  utilityPoles: z.array(UrbanUtilityPoleRecordSchema),
  parks: z.array(UrbanParkRecordSchema),
  railways: z.array(UrbanRailwayRecordSchema),
  trafficCensus: z.array(TrafficCensusRouteSchema),
});
export type UrbanOpenDataBundle = z.infer<typeof UrbanOpenDataBundleSchema>;

/**
 * オフライン・テスト環境向けフォールバック（主要東京路線・センサス・基本エリア定義）。
 * Why not 空配列だけ返さないか: ネットワーク遮断や単体テスト環境でも、交通センサス・鉄道・街路樹・3D Tiles カタログの
 * 全機能が破綻なく動作し回帰検証できるようにするため。
 */
export const FALLBACK_URBAN_OPEN_DATA: UrbanOpenDataBundle = {
  schemaVersion: "1.0.0",
  generatedAt: "2026-12-11T00:00:00Z",
  attributions: [
    "国土交通省 Project PLATEAU (2025年度版, CC BY 4.0)",
    "国土地理院 地理院タイル (DEM1A / DEM5A / 全国最新写真 seamlessphoto)",
    "東京都建設局「都道の街路樹」オープンデータ (CC BY 4.0)",
    "OpenStreetMap contributors (ODbL)",
    "国土交通省 全国道路・街路交通情勢調査（道路交通センサス）",
  ],
  areas: [
    {
      id: "shibuya",
      nameJa: "渋谷",
      zoning: "commercial_core",
      undergroundUtilities: true,
      projection: "global",
    },
    {
      id: "tokyo",
      nameJa: "東京駅・丸の内",
      zoning: "business_cbd",
      undergroundUtilities: true,
      projection: "marunouchi",
    },
    {
      id: "shinjuku",
      nameJa: "西新宿",
      zoning: "commercial_core",
      undergroundUtilities: true,
      projection: "global",
    },
    {
      id: "odaiba",
      nameJa: "お台場",
      zoning: "waterfront",
      undergroundUtilities: true,
      projection: "global",
    },
    {
      id: "skytree",
      nameJa: "押上・墨田",
      zoning: "mixed_shitamachi",
      undergroundUtilities: false,
      projection: "global",
    },
    {
      id: "sangenjaya",
      nameJa: "三軒茶屋",
      zoning: "mixed_residential",
      undergroundUtilities: false,
      projection: "global",
    },
  ],
  plateau3dTilesCatalog: [],
  aerialMosaics: {
    global: {
      texturePath: "/textures/tokyo_aerial_base.jpg",
      bounds: { minX: -5600, maxX: 9800, minZ: -6000, maxZ: 4600 },
      zoom: 13,
      resolution: 2048,
      tilesFetched: 0,
    },
    marunouchi: {
      texturePath: "/textures/marunouchi_aerial_base.jpg",
      bounds: { minX: -600, maxX: 900, minZ: -950, maxZ: 950 },
      zoom: 15,
      resolution: 1024,
      tilesFetched: 0,
    },
  },
  dem1a: {
    areas: {},
    greaterTokyoGrid: {
      xMin: -5600,
      xMax: 9800,
      zMin: -6000,
      zMax: 4600,
      cols: 2,
      rows: 2,
      elevationGrid: [
        [20, 4],
        [30, 3],
      ],
    },
  },
  streetTrees: [],
  streetTreeSpeciesSummary: {},
  pois: [],
  busStops: [],
  utilityPoles: [],
  parks: [],
  railways: [],
  trafficCensus: [
    {
      routeKey: "r246",
      nameJa: "国道246号（青山通り・玉川通り）",
      dailyVolume: 52400,
      heavyRatio: 0.14,
      busRatio: 0.08,
      taxiRatio: 0.24,
      densityMultiplier: 1.35,
    },
    {
      routeKey: "meiji",
      nameJa: "明治通り（都道305号）",
      dailyVolume: 44800,
      heavyRatio: 0.12,
      busRatio: 0.11,
      taxiRatio: 0.26,
      densityMultiplier: 1.25,
    },
    {
      routeKey: "kannana",
      nameJa: "環状七号線（環七通り）",
      dailyVolume: 61200,
      heavyRatio: 0.22,
      busRatio: 0.06,
      taxiRatio: 0.14,
      densityMultiplier: 1.4,
    },
    {
      routeKey: "marunouchi_local",
      nameJa: "行幸通り・丸の内仲通り",
      dailyVolume: 14500,
      heavyRatio: 0.04,
      busRatio: 0.06,
      taxiRatio: 0.42,
      densityMultiplier: 0.72,
    },
  ],
};

let activeUrbanOpenData: UrbanOpenDataBundle = FALLBACK_URBAN_OPEN_DATA;

export function getUrbanOpenData(): UrbanOpenDataBundle {
  return activeUrbanOpenData;
}

export function setUrbanOpenDataForTest(bundle: UrbanOpenDataBundle): void {
  activeUrbanOpenData = bundle;
}

/**
 * `/data/tokyo_urban_opendata.json` を非同期読込・Zod 検証し、アクティブデータへ反映する。
 */
export async function loadUrbanOpenData(
  customUrl = "/data/tokyo_urban_opendata.json",
): Promise<UrbanOpenDataBundle> {
  const isBrowser = typeof window !== "undefined" && typeof fetch === "function";
  if (!isBrowser) {
    return activeUrbanOpenData;
  }

  return logger.withAsyncTrace("openData", "openData.urban.load", async () => {
    try {
      const resolvedUrl = assetManager.resolveAssetUrl(customUrl);
      const response = await fetch(resolvedUrl);
      const isOk = response.ok;
      if (!isOk) {
        logger.warn(
          "openData",
          "urban_bundle_http_error",
          "都市オープンデータ取得失敗（フォールバック継続）",
          {
            url: resolvedUrl,
            status: response.status,
          },
        );
        return activeUrbanOpenData;
      }
      const rawJson: unknown = await response.json();
      const parsed = UrbanOpenDataBundleSchema.safeParse(rawJson);
      if (!parsed.success) {
        logger.warn("openData", "urban_bundle_schema_invalid", "都市オープンデータ検証失敗", {
          issueCount: parsed.error.issues.length,
        });
        return activeUrbanOpenData;
      }
      activeUrbanOpenData = parsed.data;
      logger.info("openData", "urban_bundle_loaded", "大東京実測都市オープンデータを読込完了", {
        plateauWards: parsed.data.plateau3dTilesCatalog.length,
        streetTrees: parsed.data.streetTrees.length,
        pois: parsed.data.pois.length,
        railways: parsed.data.railways.length,
        parks: parsed.data.parks.length,
        utilityPoles: parsed.data.utilityPoles.length,
      });
      return activeUrbanOpenData;
    } catch (err) {
      logger.warn(
        "openData",
        "urban_bundle_load_error",
        "都市オープンデータ読込例外（フォールバック継続）",
        {
          error: err instanceof Error ? err.message : String(err),
        },
      );
      return activeUrbanOpenData;
    }
  });
}

/**
 * GSI DEM1A/DEM5A 大東京広域グリッドから任意座標 `(x, z)` の実測標高 (TP +m) をバイリニア補間する。
 */
export function sampleGreaterTokyoDem1aElevation(x: number, z: number): number {
  const gridSpec = activeUrbanOpenData.dem1a.greaterTokyoGrid;
  const rows = gridSpec.rows;
  const cols = gridSpec.cols;
  const hasValidGrid = rows >= 2 && cols >= 2 && gridSpec.elevationGrid.length >= rows;
  if (!hasValidGrid) {
    return 4.0;
  }

  const u = Math.max(0, Math.min(1, (x - gridSpec.xMin) / (gridSpec.xMax - gridSpec.xMin)));
  const v = Math.max(0, Math.min(1, (z - gridSpec.zMin) / (gridSpec.zMax - gridSpec.zMin)));
  const fc = u * (cols - 1);
  const fr = v * (rows - 1);
  const c0 = Math.min(cols - 2, Math.floor(fc));
  const r0 = Math.min(rows - 2, Math.floor(fr));
  const tx = fc - c0;
  const tz = fr - r0;

  const row0 = gridSpec.elevationGrid[r0];
  const row1 = gridSpec.elevationGrid[r0 + 1];
  const e00 = row0?.[c0] ?? 4.0;
  const e10 = row0?.[c0 + 1] ?? e00;
  const e01 = row1?.[c0] ?? e00;
  const e11 = row1?.[c0 + 1] ?? e00;

  const top = e00 * (1 - tx) + e10 * tx;
  const bottom = e01 * (1 - tx) + e11 * tx;
  return Number((top * (1 - tz) + bottom * tz).toFixed(2));
}

/**
 * 指定座標 `(x, z)` の最寄り実在 POI を検索する（StreetReader・ナビ連携用）。
 */
export function findNearestUrbanPoi(
  x: number,
  z: number,
  maxDistanceM = 120,
): (UrbanPoiRecord & { distanceMeters: number }) | null {
  const pois = activeUrbanOpenData.pois;
  if (pois.length === 0) {
    return null;
  }
  let best: UrbanPoiRecord | null = null;
  let bestDistSq = maxDistanceM * maxDistanceM;
  for (let i = 0; i < pois.length; i++) {
    const p = pois[i];
    const dx = p.x - x;
    const dz = p.z - z;
    const distSq = dx * dx + dz * dz;
    if (distSq < bestDistSq) {
      bestDistSq = distSq;
      best = p;
    }
  }
  if (!best) {
    return null;
  }
  return {
    ...best,
    distanceMeters: Number(Math.sqrt(bestDistSq).toFixed(1)),
  };
}

/**
 * 道路ID・路線名と時間帯から、道路交通センサスに基づく交通密度倍率と車種構成比率を解決する。
 */
export function resolveTrafficCensusProfile(
  roadLabel: string,
  timeOfDay: "morning" | "day" | "sunset" | "night",
): {
  densityMultiplier: number;
  busRatio: number;
  taxiRatio: number;
  heavyRatio: number;
} {
  const lower = roadLabel.toLowerCase();
  const routes = activeUrbanOpenData.trafficCensus;

  let matched: TrafficCensusRoute | undefined;
  if (
    lower.includes("246") ||
    lower.includes("aoyama") ||
    lower.includes("tamagawa") ||
    lower.includes("dogenzaka")
  ) {
    matched = routes.find((r) => r.routeKey === "r246");
  } else if (lower.includes("meiji") || lower.includes("明治")) {
    matched = routes.find((r) => r.routeKey === "meiji");
  } else if (lower.includes("kannana") || lower.includes("ring7") || lower.includes("環七")) {
    matched = routes.find((r) => r.routeKey === "kannana");
  } else if (lower.includes("yamate") || lower.includes("山手")) {
    matched = routes.find((r) => r.routeKey === "yamate");
  } else if (lower.includes("hibiya") || lower.includes("日比谷")) {
    matched = routes.find((r) => r.routeKey === "hibiya");
  } else if (lower.includes("showa") || lower.includes("keihin") || lower.includes("昭和")) {
    matched = routes.find((r) => r.routeKey === "showa");
  } else if (
    lower.includes("gyoko") ||
    lower.includes("marunouchi") ||
    lower.includes("nakadori")
  ) {
    matched = routes.find((r) => r.routeKey === "marunouchi_local");
  } else if (lower.includes("harumi") || lower.includes("odaiba") || lower.includes("rainbow")) {
    matched = routes.find((r) => r.routeKey === "harumi_rinkai");
  }

  // 時間帯別交通量補正（朝夕ラッシュ > 昼 > 夜間）
  const timeFactor =
    timeOfDay === "morning"
      ? 1.15
      : timeOfDay === "sunset"
        ? 1.22
        : timeOfDay === "day"
          ? 1.0
          : 0.62;

  const baseDensity = matched?.densityMultiplier ?? 1.0;
  return {
    densityMultiplier: Number((baseDensity * timeFactor).toFixed(2)),
    busRatio: matched?.busRatio ?? 0.08,
    taxiRatio: matched?.taxiRatio ?? 0.24,
    heavyRatio: matched?.heavyRatio ?? 0.12,
  };
}

export function getAreaZoningInfo(areaId: DriveAreaId): {
  zoning: string;
  undergroundUtilities: boolean;
} {
  const found = activeUrbanOpenData.areas.find((a) => a.id === areaId);
  if (!found) {
    return { zoning: "commercial_core", undergroundUtilities: true };
  }
  return {
    zoning: found.zoning,
    undergroundUtilities: found.undergroundUtilities,
  };
}
