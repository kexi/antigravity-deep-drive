import * as THREE from "three";
import { logger } from "../core/logger";
import { isInsideEnoshimaRegion, KAMAKURA_FUJISAWA_BORDER_LON } from "./enoshimaTerrain";
import { localToWgs84, wgs84ToLocal } from "./geoCoords";
import { sampleWorldGroundY } from "./gsiPlateauLoader";
import { PlateauMvtUrbanClient, type PlateauUrbanPlanningSnapshot } from "./plateauMvtDecoder";
import { WARD_APPROX_CENTERS } from "./plateau3dTilesStreamer";
import { getUrbanOpenData, type PlateauWardTilesetEntry } from "./urbanOpenData";

export type PlateauVectorOverlayId = "emergency_routes" | "shelters" | "pois" | "borders_railways";

export const ALL_PLATEAU_VECTOR_OVERLAYS: ReadonlyArray<PlateauVectorOverlayId> = [
  "emergency_routes",
  "shelters",
  "pois",
  "borders_railways",
];

export interface PlateauShelterRecord {
  readonly wardCode: string;
  readonly name: string;
  readonly address: string | null;
  readonly facilityType: string | null;
  readonly capacity: number | null;
  readonly disasterTypes: string | null;
  readonly x: number;
  readonly z: number;
}

export interface PlateauEmergencyRouteRecord {
  readonly wardCode: string;
  readonly rank: string;
  readonly roadType: string | null;
  readonly routeName: string | null;
  readonly points: ReadonlyArray<readonly [number, number]>;
}

export interface PlateauParkRecord {
  readonly wardCode: string;
  readonly name: string;
  readonly parkType: string | null;
  readonly areaM2: number | null;
  readonly openedYear: number | null;
  readonly x: number;
  readonly z: number;
}

export interface PlateauLineFeature {
  readonly wardCode: string;
  readonly label: string;
  readonly subLabel: string | null;
  readonly points: ReadonlyArray<readonly [number, number]>;
}

export interface PlateauStationRecord {
  readonly wardCode: string;
  readonly name: string;
  readonly lineName: string | null;
  readonly operator: string | null;
  readonly heightM: number | null;
  readonly x: number;
  readonly z: number;
}

export interface PlateauLandmarkRecord {
  readonly wardCode: string;
  readonly name: string;
  readonly kind: string | null;
  readonly heightM: number | null;
  readonly x: number;
  readonly z: number;
}

export interface PlateauUrbanContext {
  readonly planning: PlateauUrbanPlanningSnapshot;
  readonly nearestShelter: (PlateauShelterRecord & { readonly distanceM: number }) | null;
  readonly nearestStation: (PlateauStationRecord & { readonly distanceM: number }) | null;
  readonly nearestLandmark: (PlateauLandmarkRecord & { readonly distanceM: number }) | null;
  readonly nearestPark: (PlateauParkRecord & { readonly distanceM: number }) | null;
  readonly activeEmergencyRoute:
    | (PlateauEmergencyRouteRecord & { readonly distanceM: number; readonly isOnRoute: boolean })
    | null;
  readonly nearestWardCode: string | null;
  readonly nearestWardName: string | null;
}

export interface PlateauVectorDataStats {
  readonly loadedWardCount: number;
  readonly shelterCount: number;
  readonly emergencyRouteCount: number;
  readonly parkCount: number;
  readonly stationCount: number;
  readonly landmarkCount: number;
  readonly borderSegmentCount: number;
  readonly railwaySegmentCount: number;
  readonly mvtCachedTileCount: number;
  readonly enabledOverlays: readonly PlateauVectorOverlayId[];
}

function asOptionalStr(val: unknown): string | null {
  if (typeof val === "string") {
    const t = val.trim();
    return t.length > 0 && t !== "Null" && t !== "-" ? t : null;
  }
  return null;
}

function asOptionalNum(val: unknown): number | null {
  if (typeof val === "number" && Number.isFinite(val)) {
    return val;
  }
  if (typeof val === "string") {
    const n = Number(val);
    return Number.isFinite(n) ? n : null;
  }
  return null;
}

function extractLineStrings(geometry: Record<string, unknown> | null | undefined): number[][][] {
  if (!geometry) {
    return [];
  }
  const type = geometry.type;
  const coords = geometry.coordinates;
  if (type === "LineString" && Array.isArray(coords)) {
    return [coords as number[][]];
  }
  if (type === "MultiLineString" && Array.isArray(coords)) {
    return coords as number[][][];
  }
  return [];
}

function extractPoint(
  geometry: Record<string, unknown> | null | undefined,
): [number, number] | null {
  if (!geometry || geometry.type !== "Point" || !Array.isArray(geometry.coordinates)) {
    return null;
  }
  const lon = Number(geometry.coordinates[0]);
  const lat = Number(geometry.coordinates[1]);
  if (!Number.isFinite(lat) || !Number.isFinite(lon)) {
    return null;
  }
  return [lat, lon];
}

function toLocalPolyline(rawLine: readonly number[][]): Array<[number, number]> {
  const out: Array<[number, number]> = [];
  for (let i = 0; i < rawLine.length; i++) {
    const pt = rawLine[i];
    if (!Array.isArray(pt) || pt.length < 2) {
      continue;
    }
    const lon = Number(pt[0]);
    const lat = Number(pt[1]);
    if (!Number.isFinite(lat) || !Number.isFinite(lon)) {
      continue;
    }
    const local = wgs84ToLocal(lat, lon);
    out.push([local.x, local.z]);
  }
  return out;
}

export function parsePlateauShelterGeoJson(
  json: unknown,
  wardCode: string,
): PlateauShelterRecord[] {
  const features = (json as { features?: Array<Record<string, unknown>> })?.features;
  if (!Array.isArray(features)) {
    return [];
  }
  const out: PlateauShelterRecord[] = [];
  for (let i = 0; i < features.length; i++) {
    const f = features[i];
    const pt = extractPoint(f.geometry as Record<string, unknown>);
    if (!pt) continue;
    const props = (f.properties as Record<string, unknown>) ?? {};
    const name = asOptionalStr(props["名称"]);
    if (!name) continue;
    const local = wgs84ToLocal(pt[0], pt[1]);
    out.push({
      wardCode,
      name,
      address: asOptionalStr(props["住所"]),
      facilityType: asOptionalStr(props["施設の種類"]),
      capacity: asOptionalNum(props["収容人数"]),
      disasterTypes: asOptionalStr(props["対象とする災害の分類"]),
      x: local.x,
      z: local.z,
    });
  }
  return out;
}

export function parsePlateauEmergencyRouteGeoJson(
  json: unknown,
  wardCode: string,
): PlateauEmergencyRouteRecord[] {
  const features = (json as { features?: Array<Record<string, unknown>> })?.features;
  if (!Array.isArray(features)) {
    return [];
  }
  const out: PlateauEmergencyRouteRecord[] = [];
  for (let i = 0; i < features.length; i++) {
    const f = features[i];
    const props = (f.properties as Record<string, unknown>) ?? {};
    const lines = extractLineStrings(f.geometry as Record<string, unknown>);
    for (let l = 0; l < lines.length; l++) {
      const points = toLocalPolyline(lines[l]);
      if (points.length < 2) continue;
      out.push({
        wardCode,
        rank: asOptionalStr(props["区分"]) ?? "緊急輸送道路",
        roadType: asOptionalStr(props["道路種別"]),
        routeName: asOptionalStr(props["路線名称"]),
        points,
      });
    }
  }
  return out;
}

export function parsePlateauParkGeoJson(json: unknown, wardCode: string): PlateauParkRecord[] {
  const features = (json as { features?: Array<Record<string, unknown>> })?.features;
  if (!Array.isArray(features)) {
    return [];
  }
  const out: PlateauParkRecord[] = [];
  for (let i = 0; i < features.length; i++) {
    const f = features[i];
    const pt = extractPoint(f.geometry as Record<string, unknown>);
    if (!pt) continue;
    const props = (f.properties as Record<string, unknown>) ?? {};
    const name = asOptionalStr(props["公園名"]);
    if (!name) continue;
    const local = wgs84ToLocal(pt[0], pt[1]);
    out.push({
      wardCode,
      name,
      parkType: asOptionalStr(props["公園種別"]),
      areaM2: asOptionalNum(props["供用済面積"]),
      openedYear: asOptionalNum(props["供用開始年"]),
      x: local.x,
      z: local.z,
    });
  }
  return out;
}

export function parsePlateauBorderGeoJson(json: unknown, wardCode: string): PlateauLineFeature[] {
  const features = (json as { features?: Array<Record<string, unknown>> })?.features;
  if (!Array.isArray(features)) {
    return [];
  }
  const out: PlateauLineFeature[] = [];
  for (let i = 0; i < features.length; i++) {
    const f = features[i];
    const props = (f.properties as Record<string, unknown>) ?? {};
    const label = asOptionalStr(props.city_name) ?? wardCode;
    const lines = extractLineStrings(f.geometry as Record<string, unknown>);
    for (let l = 0; l < lines.length; l++) {
      const points = toLocalPolyline(lines[l]);
      if (points.length < 2) continue;
      out.push({ wardCode, label, subLabel: asOptionalStr(props.prefecture_name), points });
    }
  }
  return out;
}

export function parsePlateauRailwayGeoJson(json: unknown, wardCode: string): PlateauLineFeature[] {
  const features = (json as { features?: Array<Record<string, unknown>> })?.features;
  if (!Array.isArray(features)) {
    return [];
  }
  const out: PlateauLineFeature[] = [];
  for (let i = 0; i < features.length; i++) {
    const f = features[i];
    const props = (f.properties as Record<string, unknown>) ?? {};
    const label = asOptionalStr(props["路線名"]) ?? "鉄道路線";
    const subLabel = asOptionalStr(props["運営会社"]);
    const lines = extractLineStrings(f.geometry as Record<string, unknown>);
    for (let l = 0; l < lines.length; l++) {
      const points = toLocalPolyline(lines[l]);
      if (points.length < 2) continue;
      out.push({ wardCode, label, subLabel, points });
    }
  }
  return out;
}

/**
 * PLATEAU 鉄道駅 CZML を軽量パースする。
 * Why billboard.image を即座に捨てるか:
 * 1 区あたり数百 KB の base64 PNG 画像を保持すると 23 区で数 MB〜十数 MB の無駄なヒープ消費になるため。
 */
export function parsePlateauStationCzml(json: unknown, wardCode: string): PlateauStationRecord[] {
  if (!Array.isArray(json)) {
    return [];
  }
  const out: PlateauStationRecord[] = [];
  for (let i = 0; i < json.length; i++) {
    const item = json[i] as Record<string, unknown>;
    if (!item || item.id === "document") {
      continue;
    }
    const pos = (item.position as { cartographicDegrees?: number[] } | undefined)
      ?.cartographicDegrees;
    if (!Array.isArray(pos) || pos.length < 2) {
      continue;
    }
    const lon = Number(pos[0]);
    const lat = Number(pos[1]);
    if (!Number.isFinite(lat) || !Number.isFinite(lon)) {
      continue;
    }
    const props = (item.properties as Record<string, unknown>) ?? {};
    const name = asOptionalStr(props["駅名"]) ?? asOptionalStr(item.name);
    if (!name) continue;
    const local = wgs84ToLocal(lat, lon);
    out.push({
      wardCode,
      name,
      lineName: asOptionalStr(props["路線名"]),
      operator: asOptionalStr(props["運営会社"]),
      heightM: asOptionalNum(props["高さ"]) ?? (pos.length >= 3 ? asOptionalNum(pos[2]) : null),
      x: local.x,
      z: local.z,
    });
  }
  return out;
}

/**
 * PLATEAU ランドマーク CZML を軽量パースする（base64 アイコン画像は即破棄）。
 */
export function parsePlateauLandmarkCzml(json: unknown, wardCode: string): PlateauLandmarkRecord[] {
  if (!Array.isArray(json)) {
    return [];
  }
  const out: PlateauLandmarkRecord[] = [];
  for (let i = 0; i < json.length; i++) {
    const item = json[i] as Record<string, unknown>;
    if (!item || item.id === "document") {
      continue;
    }
    const pos = (item.position as { cartographicDegrees?: number[] } | undefined)
      ?.cartographicDegrees;
    if (!Array.isArray(pos) || pos.length < 2) {
      continue;
    }
    const lon = Number(pos[0]);
    const lat = Number(pos[1]);
    if (!Number.isFinite(lat) || !Number.isFinite(lon)) {
      continue;
    }
    const props = (item.properties as Record<string, unknown>) ?? {};
    const name = asOptionalStr(props["名称"]) ?? asOptionalStr(item.name);
    if (!name) continue;
    const local = wgs84ToLocal(lat, lon);
    out.push({
      wardCode,
      name,
      kind: asOptionalStr(props["種類"]),
      heightM: asOptionalNum(props["高さ"]) ?? (pos.length >= 3 ? asOptionalNum(pos[2]) : null),
      x: local.x,
      z: local.z,
    });
  }
  return out;
}

function distToSegment2D(
  px: number,
  pz: number,
  ax: number,
  az: number,
  bx: number,
  bz: number,
): number {
  const dx = bx - ax;
  const dz = bz - az;
  const lenSq = dx * dx + dz * dz;
  if (lenSq < 1e-6) {
    return Math.hypot(px - ax, pz - az);
  }
  const t = Math.max(0, Math.min(1, ((px - ax) * dx + (pz - az) * dz) / lenSq));
  return Math.hypot(px - (ax + dx * t), pz - (az + dz * t));
}

interface LoadedWardVectorData {
  readonly wardCode: string;
  readonly shelters: PlateauShelterRecord[];
  readonly emergencyRoutes: PlateauEmergencyRouteRecord[];
  readonly parks: PlateauParkRecord[];
  readonly borders: PlateauLineFeature[];
  readonly railways: PlateauLineFeature[];
  readonly stations: PlateauStationRecord[];
  readonly landmarks: PlateauLandmarkRecord[];
}

export interface PlateauVectorDataSystemOptions {
  readonly sampleGroundY?: (x: number, z: number) => number;
  readonly networkEnabled?: boolean;
  readonly enabledOverlays?: ReadonlyArray<PlateauVectorOverlayId>;
}

/**
 * 東京 23 区・鎌倉市・藤沢市 PLATEAU の GeoJSON / CZML（避難施設・緊急輸送道路・公園・行政界・鉄道・駅・ランドマーク）と
 * 公式 MVT（用途地域・防火地域・高度地区・風致地区・景観地区・歴史的風土・土砂災害警戒・区域・汎用都市オブジェクト）を統合管理するランタイムシステム。
 */
export class PlateauVectorDataSystem {
  public readonly group = new THREE.Group();

  private readonly sampleGroundY: (x: number, z: number) => number;
  private readonly networkEnabled: boolean;
  private readonly mvtClient: PlateauMvtUrbanClient;
  private readonly enabledOverlays: Set<PlateauVectorOverlayId>;

  private readonly loadedWards = new Map<string, LoadedWardVectorData>();
  private readonly loadingWardCodes = new Set<string>();
  private readonly overlayGroups = new Map<PlateauVectorOverlayId, THREE.Group>();
  private readonly overlayDirty = new Set<PlateauVectorOverlayId>();
  private lastScanMs = 0;
  private disposed = false;

  constructor(options: PlateauVectorDataSystemOptions = {}) {
    this.group.name = "PlateauVectorDataSystemRoot";
    this.sampleGroundY = options.sampleGroundY ?? ((x, z) => sampleWorldGroundY(x, z));
    const isBrowserOnline =
      typeof window !== "undefined" &&
      typeof fetch === "function" &&
      !(typeof navigator !== "undefined" && navigator.onLine === false);
    this.networkEnabled = options.networkEnabled ?? isBrowserOnline;
    this.mvtClient = new PlateauMvtUrbanClient({ networkEnabled: this.networkEnabled });
    this.enabledOverlays = new Set(options.enabledOverlays ?? []);

    for (const id of ALL_PLATEAU_VECTOR_OVERLAYS) {
      const g = new THREE.Group();
      g.name = `PlateauVectorOverlay_${id}`;
      g.visible = this.enabledOverlays.has(id);
      this.group.add(g);
      this.overlayGroups.set(id, g);
    }
  }

  public isOverlayEnabled(id: PlateauVectorOverlayId): boolean {
    return this.enabledOverlays.has(id);
  }

  public getEnabledOverlays(): ReadonlyArray<PlateauVectorOverlayId> {
    return Array.from(this.enabledOverlays);
  }

  public setOverlayEnabled(id: PlateauVectorOverlayId, enabled: boolean): void {
    const g = this.overlayGroups.get(id);
    if (!g) {
      return;
    }
    if (enabled) {
      this.enabledOverlays.add(id);
      g.visible = true;
      if (this.overlayDirty.has(id) || g.children.length === 0) {
        this.rebuildOverlay(id);
      }
    } else {
      this.enabledOverlays.delete(id);
      g.visible = false;
    }
    logger.info("plateau3dTiles", "vector_overlay_toggled", "PLATEAU ベクターオーバーレイ切替", {
      overlay: id,
      enabled,
    });
  }

  public prewarmAround(playerX: number, playerZ: number): void {
    this.update(playerX, playerZ, { forceScan: true });
  }

  public update(
    playerX: number,
    playerZ: number,
    options?: { readonly forceScan?: boolean; readonly includeLandUse?: boolean },
  ): void {
    if (this.disposed) {
      return;
    }
    const nowMs = typeof performance !== "undefined" ? performance.now() : Date.now();
    if (!options?.forceScan && nowMs - this.lastScanMs < 800) {
      return;
    }
    this.lastScanMs = nowMs;

    const nearestWard = this.findNearestWard(playerX, playerZ);
    const wgs = localToWgs84(playerX, playerZ);
    this.mvtClient.updateAround(wgs.lat, wgs.lon, nearestWard, {
      includeLandUse: options?.includeLandUse,
    });

    if (!this.networkEnabled) {
      return;
    }

    const catalog = getUrbanOpenData().plateau3dTilesCatalog;
    for (let i = 0; i < catalog.length; i++) {
      const ward = catalog[i];
      const approx = WARD_APPROX_CENTERS[ward.wardCode];
      if (!approx) {
        continue;
      }
      const wardLocal = wgs84ToLocal(approx.lat, approx.lon);
      const dist = Math.hypot(playerX - wardLocal.x, playerZ - wardLocal.z);
      const isNear = dist <= approx.radiusM + 1400;
      if (!isNear) {
        continue;
      }
      const isHandled =
        this.loadedWards.has(ward.wardCode) || this.loadingWardCodes.has(ward.wardCode);
      if (isHandled) {
        continue;
      }
      void this.loadWardVectorBundle(ward);
    }
  }

  private findNearestWard(playerX: number, playerZ: number): PlateauWardTilesetEntry | null {
    const catalog = getUrbanOpenData().plateau3dTilesCatalog;
    if (isInsideEnoshimaRegion(playerX, playerZ)) {
      const { lon } = localToWgs84(playerX, playerZ);
      const preferredCode = lon >= KAMAKURA_FUJISAWA_BORDER_LON ? "14204" : "14205";
      const preferredWard = catalog.find((w) => w.wardCode === preferredCode);
      if (preferredWard) {
        return preferredWard;
      }
    }
    let best: PlateauWardTilesetEntry | null = null;
    let bestDist = Number.POSITIVE_INFINITY;
    for (let i = 0; i < catalog.length; i++) {
      const ward = catalog[i];
      const approx = WARD_APPROX_CENTERS[ward.wardCode];
      if (!approx) continue;
      const wl = wgs84ToLocal(approx.lat, approx.lon);
      const d = Math.hypot(playerX - wl.x, playerZ - wl.z);
      if (d < bestDist) {
        bestDist = d;
        best = ward;
      }
    }
    return best;
  }

  private async fetchJsonSafe(url: string | null): Promise<unknown | null> {
    if (!url || this.disposed) {
      return null;
    }
    try {
      const res = await fetch(url);
      if (!res.ok) {
        return null;
      }
      return (await res.json()) as unknown;
    } catch {
      return null;
    }
  }

  private async loadWardVectorBundle(ward: PlateauWardTilesetEntry): Promise<void> {
    this.loadingWardCodes.add(ward.wardCode);
    try {
      const [shelterRaw, routeRaw, parkRaw, borderRaw, railwayRaw, stationRaw, landmarkRaw] =
        await Promise.all([
          this.fetchJsonSafe(ward.shelterGeoJsonUrl),
          this.fetchJsonSafe(ward.emergencyRouteGeoJsonUrl),
          this.fetchJsonSafe(ward.parkGeoJsonUrl),
          this.fetchJsonSafe(ward.borderGeoJsonUrl),
          this.fetchJsonSafe(ward.railwayGeoJsonUrl),
          this.fetchJsonSafe(ward.stationCzmlUrl),
          this.fetchJsonSafe(ward.landmarkCzmlUrl),
        ]);
      if (this.disposed) {
        return;
      }
      this.loadedWards.set(ward.wardCode, {
        wardCode: ward.wardCode,
        shelters: shelterRaw ? parsePlateauShelterGeoJson(shelterRaw, ward.wardCode) : [],
        emergencyRoutes: routeRaw ? parsePlateauEmergencyRouteGeoJson(routeRaw, ward.wardCode) : [],
        parks: parkRaw ? parsePlateauParkGeoJson(parkRaw, ward.wardCode) : [],
        borders: borderRaw ? parsePlateauBorderGeoJson(borderRaw, ward.wardCode) : [],
        railways: railwayRaw ? parsePlateauRailwayGeoJson(railwayRaw, ward.wardCode) : [],
        stations: stationRaw ? parsePlateauStationCzml(stationRaw, ward.wardCode) : [],
        landmarks: landmarkRaw ? parsePlateauLandmarkCzml(landmarkRaw, ward.wardCode) : [],
      });

      for (const id of ALL_PLATEAU_VECTOR_OVERLAYS) {
        this.overlayDirty.add(id);
        if (this.enabledOverlays.has(id)) {
          this.rebuildOverlay(id);
        }
      }
    } finally {
      this.loadingWardCodes.delete(ward.wardCode);
    }
  }

  /**
   * テスト・オフライン注入用: パース済み区データを登録する。
   */
  public registerWardDataForTest(data: LoadedWardVectorData): void {
    this.loadedWards.set(data.wardCode, data);
    for (const id of ALL_PLATEAU_VECTOR_OVERLAYS) {
      this.overlayDirty.add(id);
      if (this.enabledOverlays.has(id)) {
        this.rebuildOverlay(id);
      }
    }
  }

  private clearGroup(g: THREE.Group): void {
    for (let i = g.children.length - 1; i >= 0; i--) {
      const child = g.children[i];
      child.traverse((obj) => {
        const mesh = obj as THREE.Mesh | THREE.Line;
        if ("geometry" in mesh && mesh.geometry) {
          mesh.geometry.dispose();
        }
        if ("material" in mesh && mesh.material) {
          const mats = Array.isArray(mesh.material) ? mesh.material : [mesh.material];
          for (let m = 0; m < mats.length; m++) {
            mats[m]?.dispose();
          }
        }
      });
      g.remove(child);
    }
  }

  private rebuildOverlay(id: PlateauVectorOverlayId): void {
    const target = this.overlayGroups.get(id);
    if (!target) {
      return;
    }
    this.clearGroup(target);
    this.overlayDirty.delete(id);

    if (id === "emergency_routes") {
      const rankBuckets: Record<string, number[]> = { r1: [], r2: [], r3: [] };
      for (const data of this.loadedWards.values()) {
        for (let r = 0; r < data.emergencyRoutes.length; r++) {
          const route = data.emergencyRoutes[r];
          const bucket =
            route.rank.includes("１") || route.rank.includes("1")
              ? rankBuckets.r1
              : route.rank.includes("２") || route.rank.includes("2")
                ? rankBuckets.r2
                : rankBuckets.r3;
          for (let p = 0; p < route.points.length - 1; p++) {
            const [ax, az] = route.points[p];
            const [bx, bz] = route.points[p + 1];
            const ay = this.sampleGroundY(ax, az) + 0.35;
            const by = this.sampleGroundY(bx, bz) + 0.35;
            bucket.push(ax, ay, az, bx, by, bz);
          }
        }
      }
      const styles: Array<[keyof typeof rankBuckets, number]> = [
        ["r1", 0xef4444],
        ["r2", 0xf97316],
        ["r3", 0xfacc15],
      ];
      for (const [k, hex] of styles) {
        const verts = rankBuckets[k];
        if (verts.length === 0) continue;
        const geo = new THREE.BufferGeometry();
        geo.setAttribute("position", new THREE.Float32BufferAttribute(verts, 3));
        const mat = new THREE.LineBasicMaterial({ color: hex, transparent: true, opacity: 0.92 });
        target.add(new THREE.LineSegments(geo, mat));
      }
      return;
    }

    if (id === "shelters") {
      const shelters: PlateauShelterRecord[] = [];
      for (const data of this.loadedWards.values()) {
        shelters.push(...data.shelters);
      }
      if (shelters.length === 0) return;
      const geo = new THREE.CylinderGeometry(1.1, 1.4, 24, 8);
      const mat = new THREE.MeshBasicMaterial({
        color: 0x10b981,
        transparent: true,
        opacity: 0.65,
        depthWrite: false,
      });
      const inst = new THREE.InstancedMesh(geo, mat, shelters.length);
      const dummy = new THREE.Object3D();
      for (let i = 0; i < shelters.length; i++) {
        const s = shelters[i];
        dummy.position.set(s.x, this.sampleGroundY(s.x, s.z) + 12, s.z);
        dummy.updateMatrix();
        inst.setMatrixAt(i, dummy.matrix);
      }
      inst.instanceMatrix.needsUpdate = true;
      target.add(inst);
      return;
    }

    if (id === "pois") {
      const stations: PlateauStationRecord[] = [];
      const landmarks: PlateauLandmarkRecord[] = [];
      for (const data of this.loadedWards.values()) {
        stations.push(...data.stations);
        landmarks.push(...data.landmarks);
      }
      const dummy = new THREE.Object3D();
      if (stations.length > 0) {
        const geo = new THREE.OctahedronGeometry(2.4, 0);
        const mat = new THREE.MeshBasicMaterial({
          color: 0x22d3ee,
          transparent: true,
          opacity: 0.85,
        });
        const inst = new THREE.InstancedMesh(geo, mat, stations.length);
        for (let i = 0; i < stations.length; i++) {
          const st = stations[i];
          dummy.position.set(st.x, this.sampleGroundY(st.x, st.z) + 22, st.z);
          dummy.updateMatrix();
          inst.setMatrixAt(i, dummy.matrix);
        }
        inst.instanceMatrix.needsUpdate = true;
        target.add(inst);
      }
      if (landmarks.length > 0) {
        const geo = new THREE.ConeGeometry(2.0, 6.0, 6);
        const mat = new THREE.MeshBasicMaterial({
          color: 0xf59e0b,
          transparent: true,
          opacity: 0.8,
        });
        const inst = new THREE.InstancedMesh(geo, mat, landmarks.length);
        for (let i = 0; i < landmarks.length; i++) {
          const lm = landmarks[i];
          dummy.position.set(lm.x, this.sampleGroundY(lm.x, lm.z) + 26, lm.z);
          dummy.updateMatrix();
          inst.setMatrixAt(i, dummy.matrix);
        }
        inst.instanceMatrix.needsUpdate = true;
        target.add(inst);
      }
      return;
    }

    if (id === "borders_railways") {
      const borderVerts: number[] = [];
      const railVerts: number[] = [];
      for (const data of this.loadedWards.values()) {
        for (const seg of data.borders) {
          for (let p = 0; p < seg.points.length - 1; p++) {
            const [ax, az] = seg.points[p];
            const [bx, bz] = seg.points[p + 1];
            borderVerts.push(
              ax,
              this.sampleGroundY(ax, az) + 1.8,
              az,
              bx,
              this.sampleGroundY(bx, bz) + 1.8,
              bz,
            );
          }
        }
        for (const seg of data.railways) {
          for (let p = 0; p < seg.points.length - 1; p++) {
            const [ax, az] = seg.points[p];
            const [bx, bz] = seg.points[p + 1];
            railVerts.push(
              ax,
              this.sampleGroundY(ax, az) + 1.2,
              az,
              bx,
              this.sampleGroundY(bx, bz) + 1.2,
              bz,
            );
          }
        }
      }
      if (borderVerts.length > 0) {
        const geo = new THREE.BufferGeometry();
        geo.setAttribute("position", new THREE.Float32BufferAttribute(borderVerts, 3));
        target.add(
          new THREE.LineSegments(
            geo,
            new THREE.LineBasicMaterial({ color: 0xc084fc, transparent: true, opacity: 0.85 }),
          ),
        );
      }
      if (railVerts.length > 0) {
        const geo = new THREE.BufferGeometry();
        geo.setAttribute("position", new THREE.Float32BufferAttribute(railVerts, 3));
        target.add(
          new THREE.LineSegments(
            geo,
            new THREE.LineBasicMaterial({ color: 0x38bdf8, transparent: true, opacity: 0.78 }),
          ),
        );
      }
    }
  }

  public queryUrbanContext(playerX: number, playerZ: number): PlateauUrbanContext {
    const wgs = localToWgs84(playerX, playerZ);
    const planning = this.mvtClient.getUrbanPlanningSnapshot(wgs.lat, wgs.lon);
    const nearestWard = this.findNearestWard(playerX, playerZ);

    let nearestShelter: (PlateauShelterRecord & { readonly distanceM: number }) | null = null;
    let nearestStation: (PlateauStationRecord & { readonly distanceM: number }) | null = null;
    let nearestLandmark: (PlateauLandmarkRecord & { readonly distanceM: number }) | null = null;
    let nearestPark: (PlateauParkRecord & { readonly distanceM: number }) | null = null;
    let activeEmergencyRoute:
      | (PlateauEmergencyRouteRecord & { readonly distanceM: number; readonly isOnRoute: boolean })
      | null = null;

    let minShelterDist = Number.POSITIVE_INFINITY;
    let minStationDist = Number.POSITIVE_INFINITY;
    let minLandmarkDist = Number.POSITIVE_INFINITY;
    let minParkDist = Number.POSITIVE_INFINITY;
    let minRouteDist = 180;

    for (const data of this.loadedWards.values()) {
      for (const s of data.shelters) {
        const d = Math.hypot(s.x - playerX, s.z - playerZ);
        if (d < minShelterDist) {
          minShelterDist = d;
          nearestShelter = { ...s, distanceM: Math.round(d) };
        }
      }
      for (const st of data.stations) {
        const d = Math.hypot(st.x - playerX, st.z - playerZ);
        if (d < minStationDist) {
          minStationDist = d;
          nearestStation = { ...st, distanceM: Math.round(d) };
        }
      }
      for (const lm of data.landmarks) {
        const d = Math.hypot(lm.x - playerX, lm.z - playerZ);
        if (d < minLandmarkDist) {
          minLandmarkDist = d;
          nearestLandmark = { ...lm, distanceM: Math.round(d) };
        }
      }
      for (const pk of data.parks) {
        const d = Math.hypot(pk.x - playerX, pk.z - playerZ);
        if (d < minParkDist) {
          minParkDist = d;
          nearestPark = { ...pk, distanceM: Math.round(d) };
        }
      }
      for (const route of data.emergencyRoutes) {
        for (let p = 0; p < route.points.length - 1; p++) {
          const [ax, az] = route.points[p];
          const [bx, bz] = route.points[p + 1];
          const d = distToSegment2D(playerX, playerZ, ax, az, bx, bz);
          if (d < minRouteDist) {
            minRouteDist = d;
            activeEmergencyRoute = {
              ...route,
              distanceM: Math.round(d),
              isOnRoute: d <= 45,
            };
          }
        }
      }
    }

    return {
      planning,
      nearestShelter,
      nearestStation,
      nearestLandmark,
      nearestPark,
      activeEmergencyRoute,
      nearestWardCode: nearestWard?.wardCode ?? null,
      nearestWardName: nearestWard?.wardName ?? null,
    };
  }

  public getStats(): PlateauVectorDataStats {
    let shelterCount = 0;
    let emergencyRouteCount = 0;
    let parkCount = 0;
    let stationCount = 0;
    let landmarkCount = 0;
    let borderSegmentCount = 0;
    let railwaySegmentCount = 0;
    for (const data of this.loadedWards.values()) {
      shelterCount += data.shelters.length;
      emergencyRouteCount += data.emergencyRoutes.length;
      parkCount += data.parks.length;
      stationCount += data.stations.length;
      landmarkCount += data.landmarks.length;
      borderSegmentCount += data.borders.length;
      railwaySegmentCount += data.railways.length;
    }
    return {
      loadedWardCount: this.loadedWards.size,
      shelterCount,
      emergencyRouteCount,
      parkCount,
      stationCount,
      landmarkCount,
      borderSegmentCount,
      railwaySegmentCount,
      mvtCachedTileCount: this.mvtClient.getCachedTileCount(),
      enabledOverlays: Array.from(this.enabledOverlays),
    };
  }

  public dispose(): void {
    this.disposed = true;
    this.mvtClient.dispose();
    for (const g of this.overlayGroups.values()) {
      this.clearGroup(g);
    }
    this.loadedWards.clear();
  }
}
