import {
  findNearestGsiRoad,
  findNearestPlateauBuilding,
  getGreaterTokyoPlateauBuildingsForMap,
  getNavigationIntersections,
  getPlateauBuildingsForMap,
  getShibuyaPlateauBuildingsForMap,
} from "../openData/gsiPlateauLoader";
import { detectDriveArea } from "../openData/geoCoords";
import type { SupportedLocale } from "./i18n";

export type NearestGsiRoadSample = ReturnType<typeof findNearestGsiRoad>;
export type NearestPlateauBuildingSample = ReturnType<typeof findNearestPlateauBuilding>;
type PlateauMapBuildingItem = ReturnType<typeof getPlateauBuildingsForMap>[number];

export type StreetReaderRelativePosition =
  | "FRONT LEFT"
  | "FRONT RIGHT"
  | "BEHIND LEFT"
  | "BEHIND RIGHT";

export interface StreetReaderRelativePoiItem {
  id: string;
  name: string;
  usage: string;
  distanceMeters: number;
  relativePosition: StreetReaderRelativePosition;
  localizedRelativeLabel: string;
}

export interface StreetReaderSpatialContext {
  currentStreetName: string;
  intersectionAnnouncement: string;
  nearestIntersectionName: string;
  nearestIntersectionDistanceMeters: number;
  nearestBuildingRelativePosition: StreetReaderRelativePosition;
  nearestBuildingLocalizedRelativeLabel: string;
  nearbyPois: StreetReaderRelativePoiItem[];
  sceneSummary: string;
}

export interface StreetReaderSampleResult {
  nearestRoad: NearestGsiRoadSample;
  nearestBuilding: NearestPlateauBuildingSample;
  context: StreetReaderSpatialContext;
}

/**
 * StreetReaderAI (`LocationProviderService.getRelativePosition`) 準拠の自車進行方向基準・4象限相対位置判定。
 */
export function getObserverRelativePosition(
  observerX: number,
  observerZ: number,
  headingAngleRad: number,
  targetX: number,
  targetZ: number,
): StreetReaderRelativePosition {
  const dx = targetX - observerX;
  const dz = targetZ - observerZ;
  const fwdX = Math.sin(headingAngleRad);
  const fwdZ = Math.cos(headingAngleRad);
  const rightX = -Math.cos(headingAngleRad);
  const rightZ = Math.sin(headingAngleRad);
  const forwardProj = dx * fwdX + dz * fwdZ;
  const rightProj = dx * rightX + dz * rightZ;
  const depth = forwardProj >= 0 ? "FRONT" : "BEHIND";
  const side = rightProj >= 0 ? "RIGHT" : "LEFT";
  return `${depth} ${side}`;
}

function localizeStreetReaderRelativePosition(
  rel: StreetReaderRelativePosition,
  locale: SupportedLocale,
): string {
  if (locale === "en") {
    return rel;
  }
  if (locale === "zh") {
    const zhMap: Record<StreetReaderRelativePosition, string> = {
      "FRONT LEFT": "左前方",
      "FRONT RIGHT": "右前方",
      "BEHIND LEFT": "左后方",
      "BEHIND RIGHT": "右后方",
    };
    return zhMap[rel];
  }
  const jaMap: Record<StreetReaderRelativePosition, string> = {
    "FRONT LEFT": "左前方",
    "FRONT RIGHT": "右前方",
    "BEHIND LEFT": "左後方",
    "BEHIND RIGHT": "右後方",
  };
  return jaMap[rel];
}

/**
 * 近傍道路・近傍PLATEAU建築物・交差点案内を1パスで算出し、二重探索を排除する。
 */
export function sampleStreetReaderTelemetry(
  x: number,
  z: number,
  headingAngleRad: number,
  locale: SupportedLocale = "ja",
  maxPoiItems = 3,
): StreetReaderSampleResult {
  const nearestRoad = findNearestGsiRoad(x, z);
  const nearestBldg = findNearestPlateauBuilding(x, z);
  const area = detectDriveArea(x, z);
  const rawCandidateBuildings =
    area === "shibuya"
      ? getShibuyaPlateauBuildingsForMap()
      : area === "tokyo"
        ? getPlateauBuildingsForMap()
        : getGreaterTokyoPlateauBuildingsForMap(area);
  const candidateBuildings =
    rawCandidateBuildings.length > 0 ? rawCandidateBuildings : getPlateauBuildingsForMap();

  const limit = Math.max(1, maxPoiItems);
  const topPois: Array<{ dist: number; bldg: PlateauMapBuildingItem }> = [];
  for (let i = 0; i < candidateBuildings.length; i += 1) {
    const b = candidateBuildings[i]!;
    const dist = Math.hypot(x - b.x, z - b.z);
    if (topPois.length < limit) {
      topPois.push({ dist, bldg: b });
      topPois.sort((a, c) => a.dist - c.dist);
    } else if (dist < topPois[topPois.length - 1]!.dist) {
      topPois[topPois.length - 1] = { dist, bldg: b };
      topPois.sort((a, c) => a.dist - c.dist);
    }
  }

  const nearbyPois: StreetReaderRelativePoiItem[] = topPois.map(({ dist, bldg }) => {
    const rel = getObserverRelativePosition(x, z, headingAngleRad, bldg.x, bldg.z);
    return {
      id: bldg.buildingId,
      name: locale === "en" ? bldg.nameEn : bldg.name,
      usage: bldg.usage,
      distanceMeters: Number(dist.toFixed(1)),
      relativePosition: rel,
      localizedRelativeLabel: localizeStreetReaderRelativePosition(rel, locale),
    };
  });

  const primaryBuildingPoi = nearbyPois.find((p) => p.id === nearestBldg.buildingId) ??
    nearbyPois[0] ?? {
      id: nearestBldg.buildingId,
      name: locale === "en" ? nearestBldg.nameEn : nearestBldg.name,
      usage: nearestBldg.usage,
      distanceMeters: nearestBldg.centerDistanceMeters,
      relativePosition: "FRONT RIGHT" as StreetReaderRelativePosition,
      localizedRelativeLabel: localizeStreetReaderRelativePosition("FRONT RIGHT", locale),
    };

  const intersections = getNavigationIntersections();
  const fwdX = Math.sin(headingAngleRad);
  const fwdZ = Math.cos(headingAngleRad);
  let bestAheadInt: { name: string; dist: number; isAhead: boolean } | null = null;
  let closestInt: { name: string; dist: number; isAhead: boolean } | null = null;

  for (let i = 0; i < intersections.length; i += 1) {
    const intSpec = intersections[i]!;
    const dx = intSpec.x - x;
    const dz = intSpec.z - z;
    const dist = Math.hypot(dx, dz);
    const forwardProj = dx * fwdX + dz * fwdZ;
    const isAhead = forwardProj > -8 && (dist < 18 || forwardProj / Math.max(dist, 1) > 0.35);
    if (!closestInt || dist < closestInt.dist) {
      closestInt = { name: intSpec.name, dist, isAhead };
    }
    if (isAhead && (!bestAheadInt || dist < bestAheadInt.dist)) {
      bestAheadInt = { name: intSpec.name, dist, isAhead: true };
    }
  }

  const targetInt = bestAheadInt ?? closestInt;
  const intName = targetInt?.name ?? "";
  const intDistM = Number((targetInt?.dist ?? 0).toFixed(0));
  const directionPrefix = targetInt?.isAhead
    ? locale === "en"
      ? "Ahead"
      : "前方"
    : locale === "en"
      ? "Nearby"
      : "近傍";
  const intersectionAnnouncement = intName
    ? `${directionPrefix}: ${intName} (${intDistM}m)`
    : nearestRoad.displayName;

  const poiSummary = nearbyPois
    .map((p) => `${p.name} [${p.localizedRelativeLabel} ${Math.round(p.distanceMeters)}m]`)
    .join(" / ");
  const sceneSummary = `${nearestRoad.displayName} · ${intersectionAnnouncement}${poiSummary ? ` · POI: ${poiSummary}` : ""}`;

  return {
    nearestRoad,
    nearestBuilding: nearestBldg,
    context: {
      currentStreetName: nearestRoad.displayName,
      intersectionAnnouncement,
      nearestIntersectionName: intName,
      nearestIntersectionDistanceMeters: intDistM,
      nearestBuildingRelativePosition: primaryBuildingPoi.relativePosition,
      nearestBuildingLocalizedRelativeLabel: primaryBuildingPoi.localizedRelativeLabel,
      nearbyPois,
      sceneSummary,
    },
  };
}

/**
 * 既存呼び出し元・テスト互換の空間コンテキスト生成関数。
 */
export function computeStreetReaderContext(
  x: number,
  z: number,
  headingAngleRad: number,
  locale: SupportedLocale = "ja",
  maxPoiItems = 3,
): StreetReaderSpatialContext {
  return sampleStreetReaderTelemetry(x, z, headingAngleRad, locale, maxPoiItems).context;
}
