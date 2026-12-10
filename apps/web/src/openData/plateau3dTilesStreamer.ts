import * as THREE from "three";
import { createGltfLoader } from "../assets/gltfLoaderFactory";
import { logger } from "../core/logger";
import type { GraphicsQuality } from "../types";
import { localToWgs84, wgs84ToLocal } from "./geoCoords";
import { getUrbanOpenData, type PlateauWardTilesetEntry } from "./urbanOpenData";

/** WGS84 楕円体定数 */
const WGS84_A = 6378137.0;
const WGS84_F = 1.0 / 298.257223563;
const WGS84_B = WGS84_A * (1.0 - WGS84_F);
const WGS84_E2 = 1.0 - (WGS84_B * WGS84_B) / (WGS84_A * WGS84_A);
const WGS84_EP2 = (WGS84_A * WGS84_A) / (WGS84_B * WGS84_B) - 1.0;

/** 東京湾平均海面 (TP) に対する WGS84 楕円体ジオイド高 (GSIGEO2011 東京付近 ≈ +36.7m) */
const TOKYO_GEOID_HEIGHT_M = 36.7;

export type Plateau3DTilesMode = "off" | "hybrid" | "full_lod2";

export interface ExclusionBox2D {
  readonly minX: number;
  readonly maxX: number;
  readonly minZ: number;
  readonly maxZ: number;
}

export interface B3dmParsedPacket {
  readonly glbBuffer: ArrayBuffer;
  readonly rtcCenter: readonly [number, number, number] | null;
  readonly batchCount: number;
  readonly gmlIds: readonly string[];
  readonly names: readonly (string | null)[];
}

export interface Plateau3DTilesStats {
  readonly mode: Plateau3DTilesMode;
  readonly enabled: boolean;
  readonly catalogWardCount: number;
  readonly loadedTilesets: number;
  readonly activeLeafTiles: number;
  readonly inFlightDownloads: number;
  readonly failedRequests: number;
  readonly totalLoadedTriangles: number;
}

interface TilesetBoundingVolume {
  region?: [number, number, number, number, number, number];
  box?: number[];
  sphere?: [number, number, number, number];
}

interface RawTilesetNode {
  boundingVolume?: TilesetBoundingVolume;
  geometricError?: number;
  refine?: "ADD" | "REPLACE";
  content?: { uri?: string; url?: string };
  children?: RawTilesetNode[];
}

interface IndexedLeafTile {
  readonly id: string;
  readonly wardCode: string;
  readonly layer: "bldg_lod2" | "brid_lod2";
  readonly url: string;
  readonly centerX: number;
  readonly centerZ: number;
  readonly radiusM: number;
  readonly geometricError: number;
}

interface LoadedLeafEntry {
  readonly tile: IndexedLeafTile;
  readonly group: THREE.Group;
  readonly triangles: number;
  readonly emissiveMaterials: THREE.MeshStandardMaterial[];
  lastUsedMs: number;
}

/**
 * ECEF 地心直交座標 (m) を WGS84 緯度・経度 (度) および楕円体高 (m) へ変換する。
 */
export function ecefToWgs84(
  x: number,
  y: number,
  z: number,
): { lat: number; lon: number; alt: number } {
  const p = Math.hypot(x, y);
  const th = Math.atan2(WGS84_A * z, WGS84_B * p);
  const sinTh = Math.sin(th);
  const cosTh = Math.cos(th);
  const lonRad = Math.atan2(y, x);
  const latRad = Math.atan2(
    z + WGS84_EP2 * WGS84_B * sinTh * sinTh * sinTh,
    p - WGS84_E2 * WGS84_A * cosTh * cosTh * cosTh,
  );
  const sinLat = Math.sin(latRad);
  const nVal = WGS84_A / Math.sqrt(1.0 - WGS84_E2 * sinLat * sinLat);
  const alt = p / Math.cos(latRad) - nVal;
  return {
    lat: (latRad * 180.0) / Math.PI,
    lon: (lonRad * 180.0) / Math.PI,
    alt,
  };
}

/**
 * 3D Tiles 1.0 `.b3dm` バイナリを解析し、Three.js `GLTFLoader.parse()` 互換の GLB（`CESIUM_RTC` 除去済み）と
 * `RTC_CENTER`・BatchTable メタデータを抽出する。
 *
 * Why not そのまま GLTFLoader.parse に渡さないか:
 * Project PLATEAU の `.b3dm` 内包 GLB は `extensionsRequired: ["CESIUM_RTC"]` を宣言しており、
 * 標準の Three.js GLTFLoader は未対応拡張として例外を送出するため。
 */
export function parseB3dmPacket(arrayBuffer: ArrayBuffer): B3dmParsedPacket {
  const isTooSmall = arrayBuffer.byteLength < 28;
  if (isTooSmall) {
    throw new Error("Invalid b3dm: buffer smaller than 28-byte header");
  }

  const view = new DataView(arrayBuffer);
  const magic = String.fromCharCode(
    view.getUint8(0),
    view.getUint8(1),
    view.getUint8(2),
    view.getUint8(3),
  );
  const isB3dm = magic === "b3dm";
  if (!isB3dm) {
    throw new Error(`Invalid b3dm magic: ${magic}`);
  }

  const ftJsonLen = view.getUint32(12, true);
  const ftBinLen = view.getUint32(16, true);
  const btJsonLen = view.getUint32(20, true);
  const btBinLen = view.getUint32(24, true);

  const decoder = new TextDecoder("utf-8");
  const ftJsonRaw = decoder
    .decode(new Uint8Array(arrayBuffer, 28, ftJsonLen))
    .replace(/\0+$/, "")
    .trim();
  const ftJson = ftJsonRaw ? (JSON.parse(ftJsonRaw) as Record<string, unknown>) : {};

  const btStart = 28 + ftJsonLen + ftBinLen;
  const btJsonRaw = decoder
    .decode(new Uint8Array(arrayBuffer, btStart, btJsonLen))
    .replace(/\0+$/, "")
    .trim();
  const btJson = btJsonRaw ? (JSON.parse(btJsonRaw) as Record<string, unknown>) : {};

  const glbStart = btStart + btJsonLen + btBinLen;
  const rawGlbBytes = new Uint8Array(arrayBuffer, glbStart);

  let rtcCenter: [number, number, number] | null = null;
  const ftRtc = ftJson.RTC_CENTER;
  if (Array.isArray(ftRtc) && ftRtc.length === 3) {
    rtcCenter = [Number(ftRtc[0]), Number(ftRtc[1]), Number(ftRtc[2])];
  }

  const stripped = stripCesiumRtcFromGlb(rawGlbBytes, rtcCenter);
  const rawGmlIds = Array.isArray(btJson.gml_id) ? (btJson.gml_id as string[]) : [];
  const rawNames = Array.isArray(btJson["gml:name"])
    ? (btJson["gml:name"] as (string | null)[])
    : [];

  return {
    glbBuffer: stripped.glbBuffer,
    rtcCenter: stripped.rtcCenter,
    batchCount: rawGmlIds.length,
    gmlIds: rawGmlIds,
    names: rawNames,
  };
}

function stripCesiumRtcFromGlb(
  rawGlb: Uint8Array,
  fallbackRtc: [number, number, number] | null,
): { glbBuffer: ArrayBuffer; rtcCenter: [number, number, number] | null } {
  if (rawGlb.byteLength < 20) {
    return { glbBuffer: rawGlb.slice().buffer, rtcCenter: fallbackRtc };
  }

  const view = new DataView(rawGlb.buffer, rawGlb.byteOffset, rawGlb.byteLength);
  const glbMagic = view.getUint32(0, true);
  // 0x46546c67 === "glTF"
  const isGlb = glbMagic === 0x46546c67;
  if (!isGlb) {
    return { glbBuffer: rawGlb.slice().buffer, rtcCenter: fallbackRtc };
  }

  const version = view.getUint32(4, true);
  const jsonChunkLen = view.getUint32(12, true);
  const jsonChunkType = view.getUint32(16, true);
  const decoder = new TextDecoder("utf-8");
  const jsonText = decoder.decode(rawGlb.subarray(20, 20 + jsonChunkLen)).trim();
  const gltf = JSON.parse(jsonText) as {
    extensions?: { CESIUM_RTC?: { center?: number[] } };
    extensionsRequired?: string[];
    extensionsUsed?: string[];
  };

  let rtcCenter = fallbackRtc;
  const extRtc = gltf.extensions?.CESIUM_RTC?.center;
  if (!rtcCenter && Array.isArray(extRtc) && extRtc.length === 3) {
    rtcCenter = [Number(extRtc[0]), Number(extRtc[1]), Number(extRtc[2])];
  }

  if (Array.isArray(gltf.extensionsRequired)) {
    gltf.extensionsRequired = gltf.extensionsRequired.filter((e) => e !== "CESIUM_RTC");
  }
  if (Array.isArray(gltf.extensionsUsed)) {
    gltf.extensionsUsed = gltf.extensionsUsed.filter((e) => e !== "CESIUM_RTC");
  }

  const encoder = new TextEncoder();
  const encodedJson = encoder.encode(JSON.stringify(gltf));
  const paddedJsonLen = Math.ceil(encodedJson.byteLength / 4) * 4;
  const binTail = rawGlb.subarray(20 + jsonChunkLen);
  const totalLen = 12 + 8 + paddedJsonLen + binTail.byteLength;

  const outBytes = new Uint8Array(totalLen);
  const outView = new DataView(outBytes.buffer);
  outView.setUint32(0, glbMagic, true);
  outView.setUint32(4, version, true);
  outView.setUint32(8, totalLen, true);
  outView.setUint32(12, paddedJsonLen, true);
  outView.setUint32(16, jsonChunkType, true);
  outBytes.set(encodedJson, 20);
  for (let i = encodedJson.byteLength; i < paddedJsonLen; i++) {
    outBytes[20 + i] = 0x20;
  }
  outBytes.set(binTail, 20 + paddedJsonLen);

  return { glbBuffer: outBytes.buffer, rtcCenter };
}

/**
 * 3D Tiles `.b3dm` (glTF Y-up + ECEF `RTC_CENTER`) を単一右手法線ローカル 3D 座標系 (+X=東, +Y=上, -Z=北) へ
 * 厳密配置する 4×4 アフィン変換行列を計算する。
 */
export function computeB3dmLocalTransformMatrix(
  rtcCenter: readonly [number, number, number],
  groundOffsetY = 0.0,
): THREE.Matrix4 {
  const { lat, lon, alt } = ecefToWgs84(rtcCenter[0], rtcCenter[1], rtcCenter[2]);
  const localOrigin = wgs84ToLocal(lat, lon);
  const tpHeight = alt - TOKYO_GEOID_HEIGHT_M;

  const latRad = (lat * Math.PI) / 180.0;
  const lonRad = (lon * Math.PI) / 180.0;
  const sinLat = Math.sin(latRad);
  const cosLat = Math.cos(latRad);
  const sinLon = Math.sin(lonRad);
  const cosLon = Math.cos(lonRad);

  // ECEF 基底ベクトルに対する ENU (East, North, Up)
  // glTF Y-up (gx, gy, gz) -> ECEF delta = (gx, -gz, gy)
  // よって glTF 列基底:
  //   colX (gx=1) -> ecef=(1,0,0)  -> E=-sinLon, N=-sinLat*cosLon, U=cosLat*cosLon
  //   colY (gy=1) -> ecef=(0,0,1)  -> E=0,       N=cosLat,         U=sinLat
  //   colZ (gz=1) -> ecef=(0,-1,0) -> E=-cosLon, N=sinLat*sinLon,  U=-cosLat*sinLon
  // ローカル座標は (X=East, Y=Up, Z=-North)
  const m = new THREE.Matrix4();
  m.set(
    -sinLon,
    0.0,
    -cosLon,
    localOrigin.x,
    cosLat * cosLon,
    sinLat,
    -cosLat * sinLon,
    tpHeight + groundOffsetY,
    sinLat * cosLon,
    -cosLat,
    -sinLat * sinLon,
    localOrigin.z,
    0.0,
    0.0,
    0.0,
    1.0,
  );
  return m;
}

function boundingVolumeToLocalCircle(
  bv: TilesetBoundingVolume | undefined,
): { centerX: number; centerZ: number; radiusM: number } | null {
  if (!bv) {
    return null;
  }
  if (Array.isArray(bv.region) && bv.region.length >= 4) {
    const westDeg = (bv.region[0] * 180.0) / Math.PI;
    const southDeg = (bv.region[1] * 180.0) / Math.PI;
    const eastDeg = (bv.region[2] * 180.0) / Math.PI;
    const northDeg = (bv.region[3] * 180.0) / Math.PI;
    const cLat = (southDeg + northDeg) * 0.5;
    const cLon = (westDeg + eastDeg) * 0.5;
    const pMin = wgs84ToLocal(southDeg, westDeg);
    const pMax = wgs84ToLocal(northDeg, eastDeg);
    const center = wgs84ToLocal(cLat, cLon);
    const radiusM = Math.max(25.0, Math.hypot(pMax.x - pMin.x, pMax.z - pMin.z) * 0.5);
    return { centerX: center.x, centerZ: center.z, radiusM };
  }
  if (Array.isArray(bv.sphere) && bv.sphere.length === 4) {
    const { lat, lon } = ecefToWgs84(bv.sphere[0], bv.sphere[1], bv.sphere[2]);
    const center = wgs84ToLocal(lat, lon);
    return { centerX: center.x, centerZ: center.z, radiusM: Math.max(25.0, bv.sphere[3]) };
  }
  if (Array.isArray(bv.box) && bv.box.length === 12) {
    const { lat, lon } = ecefToWgs84(bv.box[0], bv.box[1], bv.box[2]);
    const center = wgs84ToLocal(lat, lon);
    const rx = Math.hypot(bv.box[3], bv.box[4], bv.box[5]);
    const ry = Math.hypot(bv.box[6], bv.box[7], bv.box[8]);
    return { centerX: center.x, centerZ: center.z, radiusM: Math.max(25.0, Math.hypot(rx, ry)) };
  }
  return null;
}

function resolveRelativeUrl(baseUrl: string, relUri: string): string {
  try {
    return new URL(relUri, baseUrl).toString();
  } catch {
    const slash = baseUrl.lastIndexOf("/");
    const prefix = slash >= 0 ? baseUrl.slice(0, slash + 1) : "";
    return `${prefix}${relUri.replace(/^\//, "")}`;
  }
}

/**
 * 東京23区 12区の代表的な境界中心（最寄り区から段階的に tileset.json をロードするため）。
 */
const WARD_APPROX_CENTERS: Readonly<Record<string, { lat: number; lon: number; radiusM: number }>> =
  {
    "13101": { lat: 35.694, lon: 139.754, radiusM: 3200 }, // 千代田
    "13102": { lat: 35.671, lon: 139.772, radiusM: 3200 }, // 中央
    "13103": { lat: 35.658, lon: 139.751, radiusM: 4200 }, // 港
    "13104": { lat: 35.694, lon: 139.703, radiusM: 4200 }, // 新宿
    "13106": { lat: 35.713, lon: 139.78, radiusM: 3200 }, // 台東
    "13107": { lat: 35.711, lon: 139.811, radiusM: 3800 }, // 墨田
    "13108": { lat: 35.65, lon: 139.805, radiusM: 5200 }, // 江東
    "13109": { lat: 35.619, lon: 139.738, radiusM: 4200 }, // 品川
    "13110": { lat: 35.641, lon: 139.698, radiusM: 3800 }, // 目黒
    "13112": { lat: 35.646, lon: 139.653, radiusM: 5500 }, // 世田谷
    "13113": { lat: 35.664, lon: 139.698, radiusM: 3800 }, // 渋谷
    "13114": { lat: 35.707, lon: 139.664, radiusM: 4000 }, // 中野
  };

export interface Plateau3DTilesStreamerOptions {
  readonly mode?: Plateau3DTilesMode;
  readonly quality?: GraphicsQuality;
  readonly exclusionBoxes?: ReadonlyArray<ExclusionBox2D>;
  readonly maxConcurrentDownloads?: number;
  readonly networkEnabled?: boolean;
}

/**
 * 国土交通省 Project PLATEAU 2025 3D Tiles 1.0 ランタイムストリーミングエンジン。
 *
 * - `hybrid` モード（既定）:
 *   - 既存 6 地区 GLB の外側（外周 28 チャンク：六本木・赤坂・表参道北・銀座・上野・浅草・品川・中目黒等）で
 *     PLATEAU 2025 `bldg` LOD2（実写テクスチャ付き）をリアルタイムストリーミング。
 *   - 全エリアで PLATEAU 2025 `brid`（橋梁 LOD2）を重畳ストリーミング。
 * - `full_lod2` モード:
 *   - 除外ボックスを解除し、都心全域で PLATEAU 2025 `bldg` LOD2 実写テクスチャ建築をストリーミング。
 * - オフライン/テスト環境ではネットワーク失敗を安全に無視し、エラーゼロでフォールバックする。
 */
export class Plateau3DTilesStreamer {
  public readonly group = new THREE.Group();

  private mode: Plateau3DTilesMode;
  private quality: GraphicsQuality;
  private readonly exclusionBoxes: ReadonlyArray<ExclusionBox2D>;
  private readonly maxConcurrentDownloads: number;
  private readonly networkEnabled: boolean;

  private readonly loadedTilesetKeys = new Set<string>();
  private readonly loadingTilesetKeys = new Set<string>();
  private readonly indexedLeaves = new Map<string, IndexedLeafTile>();
  private readonly loadedLeaves = new Map<string, LoadedLeafEntry>();
  private readonly loadingLeafIds = new Set<string>();
  private readonly failedUrls = new Set<string>();
  private inFlightCount = 0;
  private failedRequests = 0;
  private nightFactor = 0.0;
  private lastScanMs = 0;
  private disposed = false;

  constructor(options: Plateau3DTilesStreamerOptions = {}) {
    this.group.name = "Plateau3DTilesStreamerRoot";
    this.mode = options.mode ?? "hybrid";
    this.quality = options.quality ?? "high";
    this.exclusionBoxes = options.exclusionBoxes ?? [];
    this.maxConcurrentDownloads = options.maxConcurrentDownloads ?? 3;
    const isBrowserOnline =
      typeof window !== "undefined" &&
      typeof fetch === "function" &&
      !(typeof navigator !== "undefined" && navigator.onLine === false);
    this.networkEnabled = options.networkEnabled ?? isBrowserOnline;
  }

  public setMode(nextMode: Plateau3DTilesMode): void {
    const unchanged = this.mode === nextMode;
    if (unchanged) {
      return;
    }
    this.mode = nextMode;
    this.group.visible = nextMode !== "off";
    if (nextMode === "off") {
      this.evictAllLoadedLeaves();
    }
    logger.info("plateau3dTiles", "mode_changed", "PLATEAU 3D Tiles ストリーミングモード切替", {
      mode: nextMode,
    });
  }

  public getMode(): Plateau3DTilesMode {
    return this.mode;
  }

  public setGraphicsQuality(quality: GraphicsQuality): void {
    this.quality = quality;
    this.enforceLruBudget();
  }

  public setNightFactor(nightFactor: number): void {
    this.nightFactor = Math.max(0, Math.min(1, nightFactor));
    for (const entry of this.loadedLeaves.values()) {
      for (let i = 0; i < entry.emissiveMaterials.length; i++) {
        const mat = entry.emissiveMaterials[i];
        mat.emissiveIntensity = 0.03 + this.nightFactor * 0.42;
      }
    }
  }

  public getStats(): Plateau3DTilesStats {
    let totalTris = 0;
    for (const entry of this.loadedLeaves.values()) {
      totalTris += entry.triangles;
    }
    return {
      mode: this.mode,
      enabled: this.mode !== "off" && this.networkEnabled,
      catalogWardCount: getUrbanOpenData().plateau3dTilesCatalog.length,
      loadedTilesets: this.loadedTilesetKeys.size,
      activeLeafTiles: this.loadedLeaves.size,
      inFlightDownloads: this.inFlightCount,
      failedRequests: this.failedRequests,
      totalLoadedTriangles: totalTris,
    };
  }

  /**
   * プレイヤー現在地 `(playerX, playerZ)` に応じて、近傍区の PLATEAU 2025 tileset.json および
   * リーフ `.b3dm` を非同期ストリーミング・LRU 退避する。
   */
  public update(playerX: number, playerZ: number): void {
    if (this.disposed || this.mode === "off" || !this.networkEnabled) {
      return;
    }

    const nowMs = typeof performance !== "undefined" ? performance.now() : Date.now();
    const isTooSoon = nowMs - this.lastScanMs < 450;
    if (isTooSoon) {
      return;
    }
    this.lastScanMs = nowMs;

    const catalog = getUrbanOpenData().plateau3dTilesCatalog;
    if (catalog.length === 0) {
      return;
    }

    const playerWgs = localToWgs84(playerX, playerZ);
    const maxTilesetRangeM =
      this.quality === "low" ? 1800 : this.quality === "medium" ? 2600 : 3400;

    // 1. プレイヤー近傍区の tileset.json を遅延取得
    for (let i = 0; i < catalog.length; i++) {
      const ward = catalog[i];
      const approx = WARD_APPROX_CENTERS[ward.wardCode];
      if (!approx) {
        continue;
      }
      const wardLocal = wgs84ToLocal(approx.lat, approx.lon);
      const distToWardCenter = Math.hypot(playerX - wardLocal.x, playerZ - wardLocal.z);
      const isWardNear = distToWardCenter <= approx.radiusM + maxTilesetRangeM;
      if (!isWardNear) {
        continue;
      }
      this.ensureWardTilesetsLoaded(ward);
    }

    // 2. インデックス済みリーフタイルから距離順で近傍候補を選出
    const leafRadiusM = this.quality === "low" ? 420 : this.quality === "medium" ? 680 : 950;
    const candidates: Array<{ tile: IndexedLeafTile; dist: number }> = [];

    for (const tile of this.indexedLeaves.values()) {
      const dist = Math.hypot(tile.centerX - playerX, tile.centerZ - playerZ) - tile.radiusM;
      if (dist > leafRadiusM) {
        continue;
      }
      const isExcludedInHybrid =
        this.mode === "hybrid" &&
        tile.layer === "bldg_lod2" &&
        this.isPointInExclusionBox(tile.centerX, tile.centerZ);
      if (isExcludedInHybrid) {
        continue;
      }
      const existing = this.loadedLeaves.get(tile.id);
      if (existing) {
        existing.lastUsedMs = nowMs;
        existing.group.visible = true;
        continue;
      }
      if (!this.loadingLeafIds.has(tile.id) && !this.failedUrls.has(tile.url)) {
        candidates.push({ tile, dist });
      }
    }

    // 距離の近い順にロードキュー投入
    candidates.sort((a, b) => a.dist - b.dist);
    for (let i = 0; i < candidates.length; i++) {
      if (this.inFlightCount >= this.maxConcurrentDownloads) {
        break;
      }
      void this.loadLeafTile(candidates[i].tile, nowMs, playerWgs.lat);
    }

    // 範囲外タイルを非表示化し、LRU バジェットを超えたら解放
    const hideDistM = leafRadiusM + 260;
    for (const entry of this.loadedLeaves.values()) {
      const d =
        Math.hypot(entry.tile.centerX - playerX, entry.tile.centerZ - playerZ) - entry.tile.radiusM;
      if (d > hideDistM) {
        entry.group.visible = false;
      }
    }
    this.enforceLruBudget();
  }

  private isPointInExclusionBox(x: number, z: number): boolean {
    for (let i = 0; i < this.exclusionBoxes.length; i++) {
      const box = this.exclusionBoxes[i];
      if (x >= box.minX && x <= box.maxX && z >= box.minZ && z <= box.maxZ) {
        return true;
      }
    }
    return false;
  }

  private ensureWardTilesetsLoaded(ward: PlateauWardTilesetEntry): void {
    const targets: Array<{ layer: "bldg_lod2" | "brid_lod2"; url: string | null }> = [
      { layer: "bldg_lod2", url: ward.bldgLod2TextureUrl },
      { layer: "brid_lod2", url: ward.bridLod2Url },
    ];
    for (const target of targets) {
      if (!target.url) {
        continue;
      }
      const key = `${ward.wardCode}:${target.layer}`;
      if (
        this.loadedTilesetKeys.has(key) ||
        this.loadingTilesetKeys.has(key) ||
        this.failedUrls.has(target.url)
      ) {
        continue;
      }
      this.loadingTilesetKeys.add(key);
      void this.fetchAndIndexTileset(ward.wardCode, target.layer, target.url, key, 0);
    }
  }

  private async fetchAndIndexTileset(
    wardCode: string,
    layer: "bldg_lod2" | "brid_lod2",
    tilesetUrl: string,
    key: string,
    depth: number,
  ): Promise<void> {
    if (this.disposed || depth > 3) {
      return;
    }
    try {
      const res = await fetch(tilesetUrl);
      if (!res.ok) {
        this.failedUrls.add(tilesetUrl);
        this.failedRequests += 1;
        return;
      }
      const json = (await res.json()) as { root?: RawTilesetNode };
      if (!json.root) {
        return;
      }
      const externalSubsets: string[] = [];
      this.collectLeavesFromNode(wardCode, layer, tilesetUrl, json.root, externalSubsets);
      this.loadedTilesetKeys.add(key);

      // 子 tileset.json がある場合は上限8本まで再帰展開
      for (let i = 0; i < Math.min(8, externalSubsets.length); i++) {
        const subUrl = externalSubsets[i];
        const subKey = `${key}:sub:${i}`;
        if (!this.loadedTilesetKeys.has(subKey) && !this.loadingTilesetKeys.has(subKey)) {
          this.loadingTilesetKeys.add(subKey);
          void this.fetchAndIndexTileset(wardCode, layer, subUrl, subKey, depth + 1);
        }
      }
    } catch {
      this.failedUrls.add(tilesetUrl);
      this.failedRequests += 1;
    } finally {
      this.loadingTilesetKeys.delete(key);
    }
  }

  private collectLeavesFromNode(
    wardCode: string,
    layer: "bldg_lod2" | "brid_lod2",
    baseUrl: string,
    node: RawTilesetNode,
    externalSubsets: string[],
  ): void {
    const children = node.children ?? [];
    const uri = node.content?.uri ?? node.content?.url;

    if (uri && uri.endsWith(".json")) {
      externalSubsets.push(resolveRelativeUrl(baseUrl, uri));
    }

    const isLeafNode = children.length === 0;
    if (isLeafNode && uri && uri.endsWith(".b3dm")) {
      const fullUrl = resolveRelativeUrl(baseUrl, uri);
      const circle = boundingVolumeToLocalCircle(node.boundingVolume);
      if (circle) {
        const id = `${wardCode}:${layer}:${fullUrl}`;
        this.indexedLeaves.set(id, {
          id,
          wardCode,
          layer,
          url: fullUrl,
          centerX: circle.centerX,
          centerZ: circle.centerZ,
          radiusM: circle.radiusM,
          geometricError: node.geometricError ?? 0,
        });
      }
      return;
    }

    for (let i = 0; i < children.length; i++) {
      this.collectLeavesFromNode(wardCode, layer, baseUrl, children[i], externalSubsets);
    }
  }

  private async loadLeafTile(
    tile: IndexedLeafTile,
    nowMs: number,
    _playerLat: number,
  ): Promise<void> {
    this.loadingLeafIds.add(tile.id);
    this.inFlightCount += 1;

    try {
      const res = await fetch(tile.url);
      if (!res.ok) {
        this.failedUrls.add(tile.url);
        this.failedRequests += 1;
        return;
      }
      const rawBuf = await res.arrayBuffer();
      if (this.disposed) {
        return;
      }
      const packet = parseB3dmPacket(rawBuf);
      const loader = createGltfLoader({ withDraco: true });
      const gltf = await new Promise<{ scene: THREE.Group }>((resolve, reject) => {
        loader.parse(packet.glbBuffer, "", resolve, reject);
      });
      if (this.disposed) {
        this.disposeObject3D(gltf.scene);
        return;
      }

      const tileGroup = new THREE.Group();
      tileGroup.name = `Plateau3DTile_${tile.wardCode}_${tile.layer}`;
      tileGroup.userData.isPlateau3dTile = true;
      tileGroup.userData.wardCode = tile.wardCode;
      tileGroup.userData.layer = tile.layer;

      if (packet.rtcCenter) {
        // 標高オフセット: PLATEAU モデルの基準標高と走行平坦面 (y=0) の差を補正
        const groundBiasY = tile.layer === "brid_lod2" ? -3.2 : -3.5;
        const m = computeB3dmLocalTransformMatrix(packet.rtcCenter, groundBiasY);
        tileGroup.matrixAutoUpdate = false;
        tileGroup.matrix.copy(m);
        tileGroup.matrixWorldNeedsUpdate = true;
      }

      let triangles = 0;
      const emissiveMaterials: THREE.MeshStandardMaterial[] = [];

      gltf.scene.traverse((child) => {
        const mesh = child as THREE.Mesh;
        if (!mesh.isMesh) {
          return;
        }
        mesh.castShadow = false;
        mesh.receiveShadow = true;
        const idxAttr = mesh.geometry.index;
        const posAttr = mesh.geometry.getAttribute("position");
        if (idxAttr) {
          triangles += Math.floor(idxAttr.count / 3);
        } else if (posAttr) {
          triangles += Math.floor(posAttr.count / 3);
        }

        const mats = Array.isArray(mesh.material) ? mesh.material : [mesh.material];
        for (let i = 0; i < mats.length; i++) {
          const mat = mats[i] as THREE.MeshStandardMaterial;
          if (!mat || !("roughness" in mat)) {
            continue;
          }
          mat.roughness = tile.layer === "brid_lod2" ? 0.78 : 0.62;
          mat.metalness = tile.layer === "brid_lod2" ? 0.14 : 0.12;
          if (tile.layer === "bldg_lod2" && mat.map) {
            mat.emissive = new THREE.Color(0xfff1d6);
            mat.emissiveMap = mat.map;
            mat.emissiveIntensity = 0.03 + this.nightFactor * 0.42;
            emissiveMaterials.push(mat);
          }
        }
      });

      tileGroup.add(gltf.scene);
      this.group.add(tileGroup);
      this.loadedLeaves.set(tile.id, {
        tile,
        group: tileGroup,
        triangles,
        emissiveMaterials,
        lastUsedMs: nowMs,
      });
      this.enforceLruBudget();
    } catch {
      this.failedUrls.add(tile.url);
      this.failedRequests += 1;
    } finally {
      this.loadingLeafIds.delete(tile.id);
      this.inFlightCount = Math.max(0, this.inFlightCount - 1);
    }
  }

  private enforceLruBudget(): void {
    const maxTiles = this.quality === "low" ? 10 : this.quality === "medium" ? 24 : 44;
    if (this.loadedLeaves.size <= maxTiles) {
      return;
    }
    const entries = Array.from(this.loadedLeaves.values()).sort(
      (a, b) => a.lastUsedMs - b.lastUsedMs,
    );
    const excess = entries.length - maxTiles;
    for (let i = 0; i < excess; i++) {
      const victim = entries[i];
      this.group.remove(victim.group);
      this.disposeObject3D(victim.group);
      this.loadedLeaves.delete(victim.tile.id);
    }
  }

  private evictAllLoadedLeaves(): void {
    for (const entry of this.loadedLeaves.values()) {
      this.group.remove(entry.group);
      this.disposeObject3D(entry.group);
    }
    this.loadedLeaves.clear();
  }

  private disposeObject3D(root: THREE.Object3D): void {
    root.traverse((obj) => {
      const mesh = obj as THREE.Mesh;
      if (!mesh.isMesh) {
        return;
      }
      mesh.geometry?.dispose();
      const mats = Array.isArray(mesh.material) ? mesh.material : [mesh.material];
      for (let i = 0; i < mats.length; i++) {
        const m = mats[i] as THREE.MeshStandardMaterial | undefined;
        if (!m) {
          continue;
        }
        m.map?.dispose();
        if (m.emissiveMap && m.emissiveMap !== m.map) {
          m.emissiveMap.dispose();
        }
        m.normalMap?.dispose();
        m.roughnessMap?.dispose();
        m.dispose();
      }
    });
  }

  public dispose(): void {
    this.disposed = true;
    this.evictAllLoadedLeaves();
    this.indexedLeaves.clear();
    this.loadedTilesetKeys.clear();
    this.loadingTilesetKeys.clear();
    this.loadingLeafIds.clear();
    this.failedUrls.clear();
  }
}
