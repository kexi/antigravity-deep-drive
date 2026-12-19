import {
  isInsideEnoshimaRegion,
  isOnEnoshimaIsland,
  isOutsideEnoshimaMunicipalityLon,
  sampleEnoshimaTerrainY,
} from "./enoshimaTerrain";
import { wgs84ToLocal } from "./geoCoords";
import type { PlateauWardTilesetEntry } from "./urbanOpenData";

export type MvtPropertyValue = string | number | boolean;

export interface DecodedMvtFeature {
  readonly type: "unknown" | "point" | "linestring" | "polygon";
  readonly properties: Readonly<Record<string, MvtPropertyValue>>;
  readonly rings: ReadonlyArray<ReadonlyArray<readonly [number, number]>>;
}

export interface DecodedMvtLayer {
  readonly name: string;
  readonly extent: number;
  readonly features: ReadonlyArray<DecodedMvtFeature>;
}

export interface DecodedMvtTile {
  readonly layers: ReadonlyArray<DecodedMvtLayer>;
}

export interface PlateauUrbanPlanningSnapshot {
  readonly useDistrict: string | null;
  readonly buildingCoverageRate: number | null;
  readonly floorAreaRate: number | null;
  readonly firePreventionZone: string | null;
  readonly heightControlDistrict: string | null;
  readonly scenicDistrict: string | null;
  readonly landscapeZone: string | null;
  readonly historicalLandscapeZone: string | null;
  readonly sedimentDisasterType: string | null;
  readonly sedimentAreaType: string | null;
  readonly areaZone: string | null;
  readonly landUse: string | null;
  readonly localAgreements: readonly string[];
  readonly locationName: string | null;
}

class PbfReader {
  private readonly bytes: Uint8Array;
  private readonly view: DataView;
  public pos: number;
  public readonly end: number;

  constructor(bytes: Uint8Array, start = 0, end = bytes.byteLength) {
    this.bytes = bytes;
    this.view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    this.pos = start;
    this.end = end;
  }

  public readVarint(): number {
    let result = 0;
    let shift = 0;
    while (this.pos < this.end) {
      const b = this.bytes[this.pos++];
      result |= (b & 0x7f) << shift;
      if ((b & 0x80) === 0) {
        return result >>> 0;
      }
      shift += 7;
      if (shift > 35) {
        break;
      }
    }
    return result >>> 0;
  }

  public readSVarint(): number {
    const raw = this.readVarint();
    return (raw >>> 1) ^ -(raw & 1);
  }

  public readVarint64AsNumber(): number {
    let low = 0;
    let high = 0;
    let shift = 0;
    while (this.pos < this.end) {
      const b = this.bytes[this.pos++];
      if (shift < 28) {
        low |= (b & 0x7f) << shift;
      } else if (shift === 28) {
        low |= (b & 0x0f) << 28;
        high |= (b & 0x70) >> 4;
      } else {
        high |= (b & 0x7f) << (shift - 32);
      }
      if ((b & 0x80) === 0) {
        return (high >>> 0) * 0x100000000 + (low >>> 0);
      }
      shift += 7;
      if (shift > 70) {
        break;
      }
    }
    return (high >>> 0) * 0x100000000 + (low >>> 0);
  }

  public readFloat(): number {
    const val = this.view.getFloat32(this.pos, true);
    this.pos += 4;
    return val;
  }

  public readDouble(): number {
    const val = this.view.getFloat64(this.pos, true);
    this.pos += 8;
    return val;
  }

  public readString(len: number): string {
    const slice = this.bytes.subarray(this.pos, this.pos + len);
    this.pos += len;
    return new TextDecoder("utf-8").decode(slice);
  }

  public skip(wireType: number): void {
    if (wireType === 0) {
      this.readVarint64AsNumber();
    } else if (wireType === 1) {
      this.pos += 8;
    } else if (wireType === 2) {
      const len = this.readVarint();
      this.pos += len;
    } else if (wireType === 5) {
      this.pos += 4;
    } else {
      this.pos = this.end;
    }
  }
}

function decodeMvtValue(reader: PbfReader): MvtPropertyValue | null {
  while (reader.pos < reader.end) {
    const tag = reader.readVarint();
    const field = tag >> 3;
    const wire = tag & 7;
    if (field === 1 && wire === 2) {
      return reader.readString(reader.readVarint());
    }
    if (field === 2 && wire === 5) {
      return reader.readFloat();
    }
    if (field === 3 && wire === 1) {
      return reader.readDouble();
    }
    if ((field === 4 || field === 6) && wire === 0) {
      return reader.readVarint64AsNumber();
    }
    if (field === 5 && wire === 0) {
      return reader.readSVarint();
    }
    if (field === 7 && wire === 0) {
      return reader.readVarint() !== 0;
    }
    reader.skip(wire);
  }
  return null;
}

function decodeMvtGeometry(commands: readonly number[]): Array<Array<[number, number]>> {
  const rings: Array<Array<[number, number]>> = [];
  let currentRing: Array<[number, number]> | null = null;
  let cx = 0;
  let cy = 0;
  let i = 0;

  while (i < commands.length) {
    const cmdInt = commands[i++];
    const cmdId = cmdInt & 0x7;
    const count = cmdInt >>> 3;

    if (cmdId === 1) {
      // MoveTo
      for (let k = 0; k < count && i + 1 < commands.length; k++) {
        const dx = commands[i++];
        const dy = commands[i++];
        cx += (dx >>> 1) ^ -(dx & 1);
        cy += (dy >>> 1) ^ -(dy & 1);
        if (currentRing && currentRing.length > 0) {
          rings.push(currentRing);
        }
        currentRing = [[cx, cy]];
      }
    } else if (cmdId === 2) {
      // LineTo
      if (!currentRing) {
        currentRing = [[cx, cy]];
      }
      for (let k = 0; k < count && i + 1 < commands.length; k++) {
        const dx = commands[i++];
        const dy = commands[i++];
        cx += (dx >>> 1) ^ -(dx & 1);
        cy += (dy >>> 1) ^ -(dy & 1);
        currentRing.push([cx, cy]);
      }
    } else if (cmdId === 7) {
      // ClosePath
      if (currentRing && currentRing.length > 0) {
        const first = currentRing[0];
        const last = currentRing[currentRing.length - 1];
        if (first[0] !== last[0] || first[1] !== last[1]) {
          currentRing.push([first[0], first[1]]);
        }
        rings.push(currentRing);
        currentRing = null;
      }
    } else {
      break;
    }
  }

  if (currentRing && currentRing.length > 0) {
    rings.push(currentRing);
  }
  return rings;
}

function decodeMvtFeature(
  reader: PbfReader,
  keys: readonly string[],
  values: readonly (MvtPropertyValue | null)[],
): DecodedMvtFeature {
  const tags: number[] = [];
  const geomCommands: number[] = [];
  let geomType: DecodedMvtFeature["type"] = "unknown";

  while (reader.pos < reader.end) {
    const tag = reader.readVarint();
    const field = tag >> 3;
    const wire = tag & 7;
    if (field === 2 && wire === 2) {
      const len = reader.readVarint();
      const end = reader.pos + len;
      while (reader.pos < end) {
        tags.push(reader.readVarint());
      }
    } else if (field === 3 && wire === 0) {
      const code = reader.readVarint();
      geomType =
        code === 1 ? "point" : code === 2 ? "linestring" : code === 3 ? "polygon" : "unknown";
    } else if (field === 4 && wire === 2) {
      const len = reader.readVarint();
      const end = reader.pos + len;
      while (reader.pos < end) {
        geomCommands.push(reader.readVarint());
      }
    } else {
      reader.skip(wire);
    }
  }

  const properties: Record<string, MvtPropertyValue> = {};
  for (let i = 0; i + 1 < tags.length; i += 2) {
    const k = keys[tags[i]];
    const v = values[tags[i + 1]];
    if (k !== undefined && v !== null && v !== undefined) {
      properties[k] = v;
    }
  }

  return {
    type: geomType,
    properties,
    rings: decodeMvtGeometry(geomCommands),
  };
}

function decodeMvtLayer(reader: PbfReader): DecodedMvtLayer {
  let name = "";
  let extent = 4096;
  const keys: string[] = [];
  const values: Array<MvtPropertyValue | null> = [];
  const rawFeatureSlices: Array<{ start: number; end: number }> = [];
  const srcBytes = (reader as unknown as { bytes: Uint8Array }).bytes;

  while (reader.pos < reader.end) {
    const tag = reader.readVarint();
    const field = tag >> 3;
    const wire = tag & 7;
    if (field === 1 && wire === 2) {
      name = reader.readString(reader.readVarint());
    } else if (field === 2 && wire === 2) {
      const len = reader.readVarint();
      rawFeatureSlices.push({ start: reader.pos, end: reader.pos + len });
      reader.pos += len;
    } else if (field === 3 && wire === 2) {
      keys.push(reader.readString(reader.readVarint()));
    } else if (field === 4 && wire === 2) {
      const len = reader.readVarint();
      values.push(decodeMvtValue(new PbfReader(srcBytes, reader.pos, reader.pos + len)));
      reader.pos += len;
    } else if (field === 5 && wire === 0) {
      extent = reader.readVarint() || 4096;
    } else {
      reader.skip(wire);
    }
  }

  const features: DecodedMvtFeature[] = [];
  for (let i = 0; i < rawFeatureSlices.length; i++) {
    const slice = rawFeatureSlices[i];
    features.push(decodeMvtFeature(new PbfReader(srcBytes, slice.start, slice.end), keys, values));
  }
  return { name, extent, features };
}

/**
 * 外部依存ゼロの Mapbox Vector Tile v2 (PBF) デコーダ。
 * PLATEAU の都市計画 (`urf`)・土地利用 (`luse`)・土砂災害警戒区域 (`lsld`)・区域 (`area`) タイルを復号する。
 */
export function decodeMvtTile(buffer: ArrayBuffer): DecodedMvtTile {
  const bytes = new Uint8Array(buffer);
  const reader = new PbfReader(bytes, 0, bytes.byteLength);
  const layers: DecodedMvtLayer[] = [];

  while (reader.pos < reader.end) {
    const tag = reader.readVarint();
    const field = tag >> 3;
    const wire = tag & 7;
    if (field === 3 && wire === 2) {
      const len = reader.readVarint();
      const layerReader = new PbfReader(bytes, reader.pos, reader.pos + len);
      reader.pos += len;
      layers.push(decodeMvtLayer(layerReader));
    } else {
      reader.skip(wire);
    }
  }
  return { layers };
}

/**
 * Ray-casting 偶奇判定で点 `(px, py)` が MVT ポリゴンリング集合（外輪＋内孔）の内部にあるか判定する。
 */
export function pointInMvtPolygon(
  px: number,
  py: number,
  rings: ReadonlyArray<ReadonlyArray<readonly [number, number]>>,
): boolean {
  let inside = false;
  for (let r = 0; r < rings.length; r++) {
    const ring = rings[r];
    if (ring.length < 3) {
      continue;
    }
    for (let i = 0, j = ring.length - 1; i < ring.length; j = i++) {
      const xi = ring[i][0];
      const yi = ring[i][1];
      const xj = ring[j][0];
      const yj = ring[j][1];
      const crossesY = yi > py !== yj > py;
      if (!crossesY) {
        continue;
      }
      const intersectX = ((xj - xi) * (py - yi)) / (yj - yi) + xi;
      if (px < intersectX) {
        inside = !inside;
      }
    }
  }
  return inside;
}

export function latLonToTileCoord(
  lat: number,
  lon: number,
  zoom: number,
): { tx: number; ty: number; fracX: number; fracY: number } {
  const n = 2 ** zoom;
  const xFloat = ((lon + 180.0) / 360.0) * n;
  const latRad = (lat * Math.PI) / 180.0;
  const yFloat = ((1.0 - Math.asinh(Math.tan(latRad)) / Math.PI) / 2.0) * n;
  const tx = Math.floor(xFloat);
  const ty = Math.floor(yFloat);
  return {
    tx,
    ty,
    fracX: xFloat - tx,
    fracY: yFloat - ty,
  };
}

export interface MvtGroupedPolygon {
  readonly outer: ReadonlyArray<readonly [number, number]>;
  readonly holes: ReadonlyArray<ReadonlyArray<readonly [number, number]>>;
}

function computeMvtRingSignedArea(ring: ReadonlyArray<readonly [number, number]>): number {
  let twiceArea = 0;
  for (let i = 0; i < ring.length; i++) {
    const a = ring[i];
    const b = ring[(i + 1) % ring.length];
    twiceArea += a[0] * b[1] - b[0] * a[1];
  }
  return twiceArea * 0.5;
}

/**
 * MVT v2.1 ポリゴンリング列を「外輪＋内孔」のグループ配列へ分割する。
 * Y 下向きタイル座標系では符号付き面積 > 0 が外輪 (CW)、< 0 が内孔 (CCW)。
 * 先頭が負面積のリングだった場合のみ反転して外輪扱いし、縮退リングを除外する。
 */
export function splitMvtPolygonRings(
  rings: ReadonlyArray<ReadonlyArray<readonly [number, number]>>,
): MvtGroupedPolygon[] {
  const grouped: MvtGroupedPolygon[] = [];
  let currentOuter: Array<readonly [number, number]> | null = null;
  let currentHoles: Array<ReadonlyArray<readonly [number, number]>> = [];

  for (let i = 0; i < rings.length; i++) {
    const ring = rings[i];
    if (ring.length < 3) {
      continue;
    }
    const area = computeMvtRingSignedArea(ring);
    if (Math.abs(area) < 1e-4) {
      continue;
    }
    if (area > 0) {
      if (currentOuter) {
        grouped.push({ outer: currentOuter, holes: currentHoles });
      }
      currentOuter = ring.slice();
      currentHoles = [];
    } else if (!currentOuter) {
      currentOuter = ring.slice().reverse();
      currentHoles = [];
    } else {
      currentHoles.push(ring.slice());
    }
  }

  if (currentOuter) {
    grouped.push({ outer: currentOuter, holes: currentHoles });
  }
  return grouped;
}

/**
 * MVT タイル内ローカル座標 `(px, py)` を WGS84 緯度・経度 (度) へ変換する。
 */
export function mvtCoordToWgs84(
  px: number,
  py: number,
  extent: number,
  zoom: number,
  tx: number,
  ty: number,
): { lat: number; lon: number } {
  const n = 2 ** zoom;
  const xFloat = tx + px / extent;
  const yFloat = ty + py / extent;
  const lon = (xFloat / n) * 360.0 - 180.0;
  const latRad = Math.atan(Math.sinh(Math.PI * (1.0 - (2.0 * yFloat) / n)));
  return {
    lat: (latRad * 180.0) / Math.PI,
    lon,
  };
}

/**
 * 指定 WGS84 座標を内包する MVT ポリゴンフィーチャ属性一覧を返す。
 */
export function queryMvtPointFeatures(
  tile: DecodedMvtTile,
  lat: number,
  lon: number,
  zoom: number,
  tx: number,
  ty: number,
): Array<Readonly<Record<string, MvtPropertyValue>>> {
  const n = 2 ** zoom;
  const xFloat = ((lon + 180.0) / 360.0) * n;
  const latRad = (lat * Math.PI) / 180.0;
  const yFloat = ((1.0 - Math.asinh(Math.tan(latRad)) / Math.PI) / 2.0) * n;
  const normX = xFloat - tx;
  const normY = yFloat - ty;
  if (normX < 0 || normX > 1 || normY < 0 || normY > 1) {
    return [];
  }

  const hits: Array<Readonly<Record<string, MvtPropertyValue>>> = [];
  for (let l = 0; l < tile.layers.length; l++) {
    const layer = tile.layers[l];
    const px = normX * layer.extent;
    const py = normY * layer.extent;
    for (let f = 0; f < layer.features.length; f++) {
      const feat = layer.features[f];
      if (feat.type !== "polygon") {
        continue;
      }
      if (pointInMvtPolygon(px, py, feat.rings)) {
        hits.push(feat.properties);
      }
    }
  }
  return hits;
}

type MvtLayerKind =
  | "use_district"
  | "fire_prevention"
  | "height_control"
  | "scenic_district"
  | "landscape_zone"
  | "historical_landscape"
  | "lsld"
  | "area"
  | "gen"
  | "luse";

interface CachedMvtEntry {
  readonly kind: MvtLayerKind;
  readonly label?: string;
  readonly zoom: number;
  readonly tx: number;
  readonly ty: number;
  readonly tile: DecodedMvtTile;
  lastUsedMs: number;
}

const MAX_MVT_CACHE_TILES = 36;

function asString(val: MvtPropertyValue | undefined): string | null {
  if (typeof val === "string") {
    const trimmed = val.trim();
    return trimmed.length > 0 && trimmed !== "Null" && trimmed !== "-" ? trimmed : null;
  }
  return null;
}

function asNumber(val: MvtPropertyValue | undefined): number | null {
  if (typeof val === "number" && Number.isFinite(val)) {
    return val;
  }
  if (typeof val === "string") {
    const n = Number(val);
    return Number.isFinite(n) ? n : null;
  }
  return null;
}

/**
 * PLATEAU 2025 公式 MVT タイル（用途地域・防火地域・高度地区・土砂災害警戒区域・区域・土地利用）を
 * オンデマンド取得＋LRU キャッシュし、走行地点の都市計画・防災属性を即時返却するクライアント。
 */
export class PlateauMvtUrbanClient {
  private readonly cache = new Map<string, CachedMvtEntry>();
  private readonly inFlightKeys = new Set<string>();
  private readonly failedKeys = new Set<string>();
  private readonly networkEnabled: boolean;
  private disposed = false;

  constructor(options?: { readonly networkEnabled?: boolean }) {
    const isBrowserOnline =
      typeof window !== "undefined" &&
      typeof fetch === "function" &&
      !(typeof navigator !== "undefined" && navigator.onLine === false);
    this.networkEnabled = options?.networkEnabled ?? isBrowserOnline;
  }

  public updateAround(
    lat: number,
    lon: number,
    ward: PlateauWardTilesetEntry | null,
    options?: { readonly includeLandUse?: boolean },
  ): void {
    const shouldSkip = this.disposed || !this.networkEnabled || !ward;
    if (shouldSkip || !ward) {
      return;
    }
    const localPt = wgs84ToLocal(lat, lon);
    const inEnoshima = isInsideEnoshimaRegion(localPt.x, localPt.z);
    if (inEnoshima) {
      const isOpenSea =
        !isOnEnoshimaIsland(localPt.x, localPt.z) &&
        sampleEnoshimaTerrainY(localPt.x, localPt.z) <= 0.1;
      const isWrongCity = isOutsideEnoshimaMunicipalityLon(ward.wardCode, lon, lon);
      if (isOpenSea || isWrongCity) {
        return;
      }
    }
    const specs: Array<{
      kind: MvtLayerKind;
      template: string | null;
      zoom: number;
      keySuffix?: string;
      label?: string;
    }> = [
      { kind: "use_district", template: ward.urfUseDistrictMvtUrl, zoom: 16 },
      { kind: "fire_prevention", template: ward.urfFirePreventionMvtUrl, zoom: 16 },
      { kind: "height_control", template: ward.urfHeightControlMvtUrl, zoom: 15 },
      { kind: "scenic_district", template: ward.urfScenicDistrictMvtUrl, zoom: 15 },
      { kind: "landscape_zone", template: ward.urfLandscapeZoneMvtUrl, zoom: 15 },
      { kind: "historical_landscape", template: ward.urfHistoricalLandscapeMvtUrl, zoom: 15 },
      { kind: "lsld", template: ward.lsldMvtUrl, zoom: 14 },
      { kind: "area", template: ward.areaMvtUrl, zoom: 14 },
    ];
    for (let gIdx = 0; gIdx < Math.min(4, ward.genMvtUrls.length); gIdx++) {
      const genEntry = ward.genMvtUrls[gIdx];
      specs.push({
        kind: "gen",
        template: genEntry.url,
        zoom: 15,
        keySuffix: `gen_${gIdx}`,
        label: genEntry.name,
      });
    }
    // luse MVT は 1 タイル 500KB〜6MB と大きいため、明示要求時のみ取得する
    if (options?.includeLandUse && ward.luseMvtUrl) {
      specs.push({ kind: "luse", template: ward.luseMvtUrl, zoom: 16 });
    }

    const nowMs = typeof performance !== "undefined" ? performance.now() : Date.now();
    for (let i = 0; i < specs.length; i++) {
      const spec = specs[i];
      if (!spec.template) {
        continue;
      }
      const { tx, ty } = latLonToTileCoord(lat, lon, spec.zoom);
      const kindKey = spec.keySuffix ? `${spec.kind}_${spec.keySuffix}` : spec.kind;
      const key = `${ward.wardCode}:${kindKey}:${spec.zoom}/${tx}/${ty}`;
      const existing = this.cache.get(key);
      if (existing) {
        existing.lastUsedMs = nowMs;
        continue;
      }
      const alreadyPending = this.inFlightKeys.has(key) || this.failedKeys.has(key);
      if (alreadyPending) {
        continue;
      }
      const url = spec.template
        .replace("{z}", String(spec.zoom))
        .replace("{x}", String(tx))
        .replace("{y}", String(ty));
      void this.fetchTile(key, spec.kind, spec.zoom, tx, ty, url, nowMs, spec.label);
    }
  }

  private async fetchTile(
    key: string,
    kind: MvtLayerKind,
    zoom: number,
    tx: number,
    ty: number,
    url: string,
    nowMs: number,
    label?: string,
  ): Promise<void> {
    this.inFlightKeys.add(key);
    try {
      const res = await fetch(url);
      if (!res.ok) {
        this.failedKeys.add(key);
        return;
      }
      const buf = await res.arrayBuffer();
      if (this.disposed || buf.byteLength === 0) {
        return;
      }
      const tile = decodeMvtTile(buf);
      this.cache.set(key, { kind, label, zoom, tx, ty, tile, lastUsedMs: nowMs });
      this.enforceBudget();
    } catch {
      this.failedKeys.add(key);
    } finally {
      this.inFlightKeys.delete(key);
    }
  }

  private enforceBudget(): void {
    if (this.cache.size <= MAX_MVT_CACHE_TILES) {
      return;
    }
    const entries = Array.from(this.cache.entries()).sort(
      (a, b) => a[1].lastUsedMs - b[1].lastUsedMs,
    );
    const excess = entries.length - MAX_MVT_CACHE_TILES;
    for (let i = 0; i < excess; i++) {
      this.cache.delete(entries[i][0]);
    }
  }

  public getUrbanPlanningSnapshot(lat: number, lon: number): PlateauUrbanPlanningSnapshot {
    let useDistrict: string | null = null;
    let buildingCoverageRate: number | null = null;
    let floorAreaRate: number | null = null;
    let firePreventionZone: string | null = null;
    let heightControlDistrict: string | null = null;
    let scenicDistrict: string | null = null;
    let landscapeZone: string | null = null;
    let historicalLandscapeZone: string | null = null;
    let sedimentDisasterType: string | null = null;
    let sedimentAreaType: string | null = null;
    let areaZone: string | null = null;
    let landUse: string | null = null;
    const localAgreementSet = new Set<string>();
    let locationName: string | null = null;

    for (const entry of this.cache.values()) {
      const hits = queryMvtPointFeatures(entry.tile, lat, lon, entry.zoom, entry.tx, entry.ty);
      if (hits.length === 0) {
        continue;
      }
      const props = hits[0];
      locationName = locationName ?? asString(props.urf_location);
      if (entry.kind === "use_district") {
        useDistrict = useDistrict ?? asString(props.urf_function);
        buildingCoverageRate = buildingCoverageRate ?? asNumber(props.urf_buildingCoverageRate);
        floorAreaRate = floorAreaRate ?? asNumber(props.urf_floorAreaRate);
      } else if (entry.kind === "fire_prevention") {
        firePreventionZone = firePreventionZone ?? asString(props.urf_function);
      } else if (entry.kind === "height_control") {
        heightControlDistrict = heightControlDistrict ?? asString(props.urf_function);
      } else if (entry.kind === "scenic_district") {
        scenicDistrict = scenicDistrict ?? asString(props.urf_function) ?? asString(props.gml_name);
      } else if (entry.kind === "landscape_zone") {
        landscapeZone = landscapeZone ?? asString(props.urf_function) ?? asString(props.gml_name);
      } else if (entry.kind === "historical_landscape") {
        historicalLandscapeZone =
          historicalLandscapeZone ?? asString(props.urf_function) ?? asString(props.gml_name);
      } else if (entry.kind === "lsld") {
        sedimentDisasterType = sedimentDisasterType ?? asString(props.urf_disasterType);
        sedimentAreaType = sedimentAreaType ?? asString(props.urf_areaType);
      } else if (entry.kind === "area") {
        areaZone = areaZone ?? asString(props.urf_function);
      } else if (entry.kind === "gen") {
        const agreement =
          asString(props.gml_name) ?? asString(props.gen_name) ?? entry.label ?? null;
        if (agreement) {
          localAgreementSet.add(agreement);
        }
      } else if (entry.kind === "luse") {
        landUse = landUse ?? asString(props.luse_class) ?? asString(props.urf_function);
      }
    }

    return {
      useDistrict,
      buildingCoverageRate,
      floorAreaRate,
      firePreventionZone,
      heightControlDistrict,
      scenicDistrict,
      landscapeZone,
      historicalLandscapeZone,
      sedimentDisasterType,
      sedimentAreaType,
      areaZone,
      landUse,
      localAgreements: Array.from(localAgreementSet),
      locationName,
    };
  }

  public getCachedTileCount(): number {
    return this.cache.size;
  }

  public dispose(): void {
    this.disposed = true;
    this.cache.clear();
    this.inFlightKeys.clear();
  }
}
