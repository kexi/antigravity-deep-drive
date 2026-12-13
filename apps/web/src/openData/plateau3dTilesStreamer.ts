import * as THREE from "three";
import { createGltfLoader } from "../assets/gltfLoaderFactory";
import { logger } from "../core/logger";
import type { GraphicsQuality } from "../types";
import { localToWgs84, wgs84ToLocal } from "./geoCoords";
import { sampleShibuyaTerrainY } from "./gsiPlateauLoader";
import {
  getUrbanOpenData,
  sampleGreaterTokyoDem1aElevation,
  type PlateauWardTilesetEntry,
} from "./urbanOpenData";

/** WGS84 楕円体定数 */
const WGS84_A = 6378137.0;
const WGS84_F = 1.0 / 298.257223563;
const WGS84_B = WGS84_A * (1.0 - WGS84_F);
const WGS84_E2 = 1.0 - (WGS84_B * WGS84_B) / (WGS84_A * WGS84_A);
const WGS84_EP2 = (WGS84_A * WGS84_A) / (WGS84_B * WGS84_B) - 1.0;

/** 東京湾平均海面 (TP) に対する WGS84 楕円体ジオイド高 (GSIGEO2011 東京付近 ≈ +36.7m) */
const TOKYO_GEOID_HEIGHT_M = 36.7;

/** 建物基礎を地表の下へ根入れして傾斜地での微小浮きを防ぐ深さ (m) */
const BUILDING_FOUNDATION_EMBED_M = 0.65;
const BRIDGE_FOUNDATION_EMBED_M = 0.5;
/** 橋脚を持たず実地盤から大きく浮いた橋梁スラブ断片を除外する閾値 (m) */
const MAX_UNSUPPORTED_BRIDGE_BASE_CLEARANCE_M = 2.2;

/**
 * 東京駅・丸の内コアは独自回転ローカル座標系 (az=284.9°) で構築されており、
 * 単一グローバル GIS 座標系 `(wgs84ToLocal)` の `(0, 0)` 付近（港区・青山）と重なるため、
 * グローバル GIS 投影の 3D Tiles 建物が混入しないよう常時除外する領域。
 */
const MARUNOUCHI_ROTATED_FRAME_EXCLUSION: ExclusionBox2D = {
  minX: -420,
  maxX: 880,
  minZ: -920,
  maxZ: 960,
};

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
  readonly groundedBuildingCount: number;
  readonly culledOverlapBuildingCount: number;
  readonly floatingBuildingCount: number;
}

export interface Plateau3DTilesGroundingAudit {
  readonly totalGroundedBuildings: number;
  readonly totalCulledBuildings: number;
  readonly floatingBuildingCount: number;
  readonly maxFloatAboveGroundM: number;
}

export interface B3dmGroundingOptions {
  readonly rtcCenter: readonly [number, number, number] | null;
  readonly layer: "bldg_lod2" | "brid_lod2";
  readonly mode: Plateau3DTilesMode;
  readonly exclusionBoxes: ReadonlyArray<ExclusionBox2D>;
  readonly sampleGroundY: (x: number, z: number) => number;
  readonly isBlockedByRoad: (x: number, z: number, clearanceM: number) => boolean;
}

export interface B3dmGroundingResult {
  readonly groundedBuildings: number;
  readonly culledBuildings: number;
  readonly floatingBuildings: number;
  readonly maxFloatAboveGroundM: number;
  readonly survivingTriangles: number;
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
  readonly groundedBuildings: number;
  readonly culledBuildings: number;
  readonly floatingBuildings: number;
  readonly maxFloatAboveGroundM: number;
  readonly emissiveMaterials: THREE.MeshStandardMaterial[];
  lastUsedMs: number;
}

interface BatchBounds {
  minX: number;
  maxX: number;
  minY: number;
  maxY: number;
  minZ: number;
  maxZ: number;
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
  const hasFtRtc = Array.isArray(ftRtc) && ftRtc.length === 3;
  if (hasFtRtc) {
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
  const isTooShort = rawGlb.byteLength < 20;
  if (isTooShort) {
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
  const shouldUseExtRtc = !rtcCenter && Array.isArray(extRtc) && extRtc.length === 3;
  if (shouldUseExtRtc && extRtc) {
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
 * 変換する 4×4 アフィン変換行列を計算する。Y 成分は T.P. 標高 (`alt - TOKYO_GEOID_HEIGHT_M`) + `groundOffsetY`。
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

function doesAabbOverlapBox(
  minX: number,
  maxX: number,
  minZ: number,
  maxZ: number,
  box: ExclusionBox2D,
  marginM: number,
): boolean {
  return (
    maxX >= box.minX - marginM &&
    minX <= box.maxX + marginM &&
    maxZ >= box.minZ - marginM &&
    minZ <= box.maxZ + marginM
  );
}

function isCircleCompletelyInsideBox(
  cx: number,
  cz: number,
  radiusM: number,
  box: ExclusionBox2D,
): boolean {
  return (
    cx - radiusM >= box.minX &&
    cx + radiusM <= box.maxX &&
    cz - radiusM >= box.minZ &&
    cz + radiusM <= box.maxZ
  );
}

function buildFeatureIdPerVertex(
  geo: THREE.BufferGeometry,
  posAttr: THREE.BufferAttribute | THREE.InterleavedBufferAttribute,
  vertCount: number,
  batchAttr: THREE.BufferAttribute | THREE.InterleavedBufferAttribute | undefined,
): Int32Array {
  const out = new Int32Array(vertCount);
  if (batchAttr) {
    for (let v = 0; v < vertCount; v++) {
      out[v] = Math.round(batchAttr.getX(v));
    }
    return out;
  }

  // _batchid が無いタイルでも、同一座標頂点のウェルディング＋三角形接続の Union-Find で
  // フラットシェーディング（面ごとに頂点分割）された建物も 1 棟単位に正確に統合して接地させる
  const parent = new Int32Array(vertCount);
  for (let i = 0; i < vertCount; i++) {
    parent[i] = i;
  }
  const find = (x: number): number => {
    let cur = x;
    while (parent[cur] !== cur) {
      parent[cur] = parent[parent[cur]];
      cur = parent[cur];
    }
    return cur;
  };
  const unite = (a: number, b: number): void => {
    const ra = find(a);
    const rb = find(b);
    if (ra !== rb) {
      parent[rb] = ra;
    }
  };

  // 1. 同一空間座標 (1cm 精度) を共有する分割頂点（壁と屋根の稜線等）を同一棟へ統合
  const posKeyToFirstVert = new Map<string, number>();
  for (let v = 0; v < vertCount; v++) {
    const qx = Math.round(posAttr.getX(v) * 100);
    const qy = Math.round(posAttr.getY(v) * 100);
    const qz = Math.round(posAttr.getZ(v) * 100);
    const key = `${qx},${qy},${qz}`;
    const existing = posKeyToFirstVert.get(key);
    if (existing !== undefined) {
      unite(existing, v);
    } else {
      posKeyToFirstVert.set(key, v);
    }
  }

  // 2. 三角形辺で接続された頂点同士を統合
  const idx = geo.index;
  const triCount = idx ? Math.floor(idx.count / 3) : Math.floor(vertCount / 3);
  for (let t = 0; t < triCount; t++) {
    const i0 = idx ? idx.getX(t * 3) : t * 3;
    const i1 = idx ? idx.getX(t * 3 + 1) : t * 3 + 1;
    const i2 = idx ? idx.getX(t * 3 + 2) : t * 3 + 2;
    unite(i0, i1);
    unite(i1, i2);
  }
  for (let v = 0; v < vertCount; v++) {
    out[v] = find(v);
  }
  return out;
}

/**
 * `.b3dm` シーン内の全メッシュをローカル 3D ワールド空間へベイクした上で、
 * `_batchid`（未付与時は連結成分）単位で以下を実行し「宙に浮いている建物」を構造的にゼロにする。
 *
 * 1. **実標高 T.P. → 走行地盤 Y への 1 棟単位厳密接地**:
 *    PLATEAU 2025 `.b3dm` は東京湾平均海面基準 (T.P. +15m〜+45m) で格納されているため、
 *    そのまま配置すると平坦面 `y = 0` や渋谷起伏面の上空 15m〜40m に宙浮きする。
 *    さらに 1 タイル内（200m四方）の傾斜地でも上り側と下り側の建物で地盤標高が 5m〜15m 異なるため、
 *    建物 1 棟ごとに底面 `minY` を実測し、`sampleGroundY(cx, cz) - 0.65m` へ平行移動して接地させる。
 * 2. **既存 6 地区 GLB / 丸の内回転座標系 / 車道コリドーとの重複カリング**:
 *    除外領域や車道に掛かる建物・橋脚のない空中橋梁スラブ断片の三角形をインデックス除去する。
 */
export function groundB3dmSceneToWorldTerrain(
  sceneRoot: THREE.Object3D,
  options: B3dmGroundingOptions,
): B3dmGroundingResult {
  const baseMatrix = options.rtcCenter
    ? computeB3dmLocalTransformMatrix(options.rtcCenter, 0.0)
    : new THREE.Matrix4().identity();

  sceneRoot.updateMatrixWorld(true);

  const meshes: THREE.Mesh[] = [];
  sceneRoot.traverse((child) => {
    const mesh = child as THREE.Mesh;
    if (mesh.isMesh && mesh.geometry) {
      meshes.push(mesh);
    }
  });

  const combinedMat = new THREE.Matrix4();
  const normalMat = new THREE.Matrix3();
  const vPos = new THREE.Vector3();
  const vNorm = new THREE.Vector3();

  interface PreparedMesh {
    readonly mesh: THREE.Mesh;
    readonly geo: THREE.BufferGeometry;
    readonly posAttr: THREE.BufferAttribute | THREE.InterleavedBufferAttribute;
    readonly normAttr: THREE.BufferAttribute | THREE.InterleavedBufferAttribute | undefined;
    readonly featureKeys: string[];
  }

  // Pass 1: タイル内の全プリミティブ（例: 無テクスチャ下層 Primitive 0 ＋ 実写テクスチャ上層 Primitive 1）を
  // ワールド空間へ変換しつつ、同一 _batchid を持つプリミティブ同士を 1 棟の統合 AABB へ集約する。
  // Why タイル横断で集約するか: プリミティブごとに独立して接地・除外すると、下層と上層が異なる deltaY で
  // ズレて Z-fighting や上層タワーの宙浮き・片側欠損が発生するため。
  const preparedMeshes: PreparedMesh[] = [];
  const boundsByFeature = new Map<string, BatchBounds>();

  for (let mIdx = 0; mIdx < meshes.length; mIdx++) {
    const mesh = meshes[mIdx];
    const geo = mesh.geometry;
    const posAttr = geo.getAttribute("position");
    if (!posAttr || posAttr.count === 0) {
      continue;
    }

    combinedMat.copy(baseMatrix).multiply(mesh.matrixWorld);
    normalMat.getNormalMatrix(combinedMat);

    const normAttr = geo.getAttribute("normal");
    const batchAttr = geo.getAttribute("_batchid") ?? geo.getAttribute("_BATCHID");
    const vertCount = posAttr.count;
    const rawIds = buildFeatureIdPerVertex(geo, posAttr, vertCount, batchAttr);
    const hasExplicitBatchId = Boolean(batchAttr);
    const featureKeys: string[] = [];

    for (let v = 0; v < vertCount; v++) {
      vPos.set(posAttr.getX(v), posAttr.getY(v), posAttr.getZ(v)).applyMatrix4(combinedMat);
      posAttr.setXYZ(v, vPos.x, vPos.y, vPos.z);

      if (normAttr) {
        vNorm
          .set(normAttr.getX(v), normAttr.getY(v), normAttr.getZ(v))
          .applyMatrix3(normalMat)
          .normalize();
        normAttr.setXYZ(v, vNorm.x, vNorm.y, vNorm.z);
      }

      // _batchid ありなら全プリミティブ共通キー ("b:<id>")、なしならメッシュ固有キー ("m<idx>:<id>")
      const fKey = hasExplicitBatchId ? `b:${rawIds[v]}` : `m${mIdx}:${rawIds[v]}`;
      featureKeys.push(fKey);

      let b = boundsByFeature.get(fKey);
      if (!b) {
        b = {
          minX: vPos.x,
          maxX: vPos.x,
          minY: vPos.y,
          maxY: vPos.y,
          minZ: vPos.z,
          maxZ: vPos.z,
        };
        boundsByFeature.set(fKey, b);
      } else {
        if (vPos.x < b.minX) b.minX = vPos.x;
        if (vPos.x > b.maxX) b.maxX = vPos.x;
        if (vPos.y < b.minY) b.minY = vPos.y;
        if (vPos.y > b.maxY) b.maxY = vPos.y;
        if (vPos.z < b.minZ) b.minZ = vPos.z;
        if (vPos.z > b.maxZ) b.maxZ = vPos.z;
      }
    }

    preparedMeshes.push({ mesh, geo, posAttr, normAttr, featureKeys });
  }

  // Pass 2: 統合された建物 1 棟ごとに除外判定＆単一の接地 deltaY を決定
  const deltaYByFeature = new Map<string, number>();
  const culledFeatures = new Set<string>();
  let totalGrounded = 0;
  let totalCulled = 0;
  let totalFloating = 0;
  let maxFloatGap = 0.0;

  for (const [fKey, b] of boundsByFeature.entries()) {
    const cx = (b.minX + b.maxX) * 0.5;
    const cz = (b.minZ + b.maxZ) * 0.5;

    const overlapsMarunouchi = doesAabbOverlapBox(
      b.minX,
      b.maxX,
      b.minZ,
      b.maxZ,
      MARUNOUCHI_ROTATED_FRAME_EXCLUSION,
      20.0,
    );
    let overlapsExclusion = false;
    const shouldCheckExclusionBoxes = options.mode === "hybrid";
    if (shouldCheckExclusionBoxes) {
      for (let eIdx = 0; eIdx < options.exclusionBoxes.length; eIdx++) {
        if (
          doesAabbOverlapBox(b.minX, b.maxX, b.minZ, b.maxZ, options.exclusionBoxes[eIdx], 12.0)
        ) {
          overlapsExclusion = true;
          break;
        }
      }
    }

    // 中心＋フットプリント四隅で車道侵入を検査し、大型ビルが第一京浜等へ張り出すのを防止
    const isOnDrivableRoad =
      options.isBlockedByRoad(cx, cz, 2.0) ||
      options.isBlockedByRoad(b.minX, b.minZ, 1.0) ||
      options.isBlockedByRoad(b.maxX, b.minZ, 1.0) ||
      options.isBlockedByRoad(b.minX, b.maxZ, 1.0) ||
      options.isBlockedByRoad(b.maxX, b.maxZ, 1.0);

    let isFloatingBridgeFragment = false;
    const isBridgeLayer = options.layer === "brid_lod2";
    if (isBridgeLayer) {
      const demTp = sampleGreaterTokyoDem1aElevation(cx, cz);
      const relBaseAboveDem = b.minY - demTp;
      const spanHeight = b.maxY - b.minY;
      isFloatingBridgeFragment =
        relBaseAboveDem > MAX_UNSUPPORTED_BRIDGE_BASE_CLEARANCE_M || spanHeight < 3.5;
    }

    const shouldCull =
      overlapsMarunouchi || overlapsExclusion || isOnDrivableRoad || isFloatingBridgeFragment;
    if (shouldCull) {
      culledFeatures.add(fKey);
      totalCulled += 1;
      continue;
    }

    const worldGroundY = options.sampleGroundY(cx, cz);
    const embedDepth = isBridgeLayer ? BRIDGE_FOUNDATION_EMBED_M : BUILDING_FOUNDATION_EMBED_M;
    const targetBaseY = worldGroundY - embedDepth;
    const deltaY = targetBaseY - b.minY;
    deltaYByFeature.set(fKey, deltaY);

    const groundedMinY = b.minY + deltaY;
    const floatGap = Math.max(0.0, groundedMinY - worldGroundY);
    if (floatGap > maxFloatGap) {
      maxFloatGap = floatGap;
    }
    if (floatGap > 0.05) {
      totalFloating += 1;
    }
    totalGrounded += 1;
  }

  // Pass 3: 全プリミティブへ同一 deltaY と同一除外マスクを一貫適用
  let totalSurvivingTris = 0;

  for (let pIdx = 0; pIdx < preparedMeshes.length; pIdx++) {
    const { mesh, geo, posAttr, normAttr, featureKeys } = preparedMeshes[pIdx];
    const vertCount = posAttr.count;

    let firstSurvivorX = 0;
    let firstSurvivorY = 0;
    let firstSurvivorZ = 0;
    let hasAnySurvivor = false;
    let meshHasCulledVert = false;

    for (let v = 0; v < vertCount; v++) {
      const fKey = featureKeys[v];
      if (culledFeatures.has(fKey)) {
        meshHasCulledVert = true;
        continue;
      }
      const dy = deltaYByFeature.get(fKey) ?? 0;
      const nextY = posAttr.getY(v) + dy;
      posAttr.setY(v, nextY);
      if (!hasAnySurvivor) {
        firstSurvivorX = posAttr.getX(v);
        firstSurvivorY = nextY;
        firstSurvivorZ = posAttr.getZ(v);
        hasAnySurvivor = true;
      }
    }

    if (!hasAnySurvivor) {
      mesh.visible = false;
      continue;
    }

    if (meshHasCulledVert) {
      for (let v = 0; v < vertCount; v++) {
        if (culledFeatures.has(featureKeys[v])) {
          posAttr.setXYZ(v, firstSurvivorX, firstSurvivorY, firstSurvivorZ);
        }
      }

      const srcIndex = geo.index;
      const keptIndices: number[] = [];
      const triCount = srcIndex ? Math.floor(srcIndex.count / 3) : Math.floor(vertCount / 3);
      for (let t = 0; t < triCount; t++) {
        const i0 = srcIndex ? srcIndex.getX(t * 3) : t * 3;
        const i1 = srcIndex ? srcIndex.getX(t * 3 + 1) : t * 3 + 1;
        const i2 = srcIndex ? srcIndex.getX(t * 3 + 2) : t * 3 + 2;
        const isCulledTri =
          culledFeatures.has(featureKeys[i0]) ||
          culledFeatures.has(featureKeys[i1]) ||
          culledFeatures.has(featureKeys[i2]);
        if (!isCulledTri) {
          keptIndices.push(i0, i1, i2);
        }
      }
      if (keptIndices.length === 0) {
        mesh.visible = false;
        continue;
      }
      geo.setIndex(keptIndices);
      totalSurvivingTris += Math.floor(keptIndices.length / 3);
    } else {
      const idxAttr = geo.index;
      totalSurvivingTris += idxAttr ? Math.floor(idxAttr.count / 3) : Math.floor(vertCount / 3);
    }

    posAttr.needsUpdate = true;
    if (normAttr) {
      normAttr.needsUpdate = true;
    }
    geo.computeBoundingBox();
    geo.computeBoundingSphere();
  }

  // 全ノードのローカル変換を単位行列へリセット（ジオメトリ側へワールド座標ベイク済みのため二重変換を防止）
  sceneRoot.traverse((node) => {
    node.position.set(0, 0, 0);
    node.rotation.set(0, 0, 0);
    node.scale.set(1, 1, 1);
    node.updateMatrix();
  });

  return {
    groundedBuildings: totalGrounded,
    culledBuildings: totalCulled,
    floatingBuildings: totalFloating,
    maxFloatAboveGroundM: maxFloatGap,
    survivingTriangles: totalSurvivingTris,
  };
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
  readonly sampleGroundY?: (x: number, z: number) => number;
  readonly isBlockedByRoad?: (x: number, z: number, clearanceM: number) => boolean;
  readonly maxConcurrentDownloads?: number;
  readonly networkEnabled?: boolean;
}

/**
 * 国土交通省 Project PLATEAU 2025 3D Tiles 1.0 ランタイムストリーミングエンジン。
 *
 * - 全ダウンロード済み `.b3dm` を `_batchid`（建物 1 棟）単位で `sampleGroundY(cx, cz) - 0.65m` へ
 *   厳密接地するため、山手台地や傾斜地でも「宙に浮いている建物」を発生させない。
 * - `hybrid` モード（既定）では既存 6 地区 GLB カバー領域および丸の内回転座標系領域との重複を
 *   タイル単位＋建物 1 棟単位の 2 段階で除外する。
 * - オフライン/テスト環境ではネットワーク失敗を安全に無視し、エラーゼロでフォールバックする。
 */
export class Plateau3DTilesStreamer {
  public readonly group = new THREE.Group();

  private mode: Plateau3DTilesMode;
  private quality: GraphicsQuality;
  private readonly exclusionBoxes: ReadonlyArray<ExclusionBox2D>;
  private readonly sampleGroundY: (x: number, z: number) => number;
  private readonly isBlockedByRoad: (x: number, z: number, clearanceM: number) => boolean;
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
    this.sampleGroundY = options.sampleGroundY ?? ((x, z) => sampleShibuyaTerrainY(x, z));
    this.isBlockedByRoad = options.isBlockedByRoad ?? (() => false);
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
    this.evictAllLoadedLeaves();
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

  public getGroundingAudit(): Plateau3DTilesGroundingAudit {
    let totalGroundedBuildings = 0;
    let totalCulledBuildings = 0;
    let floatingBuildingCount = 0;
    let maxFloatAboveGroundM = 0.0;

    for (const entry of this.loadedLeaves.values()) {
      totalGroundedBuildings += entry.groundedBuildings;
      totalCulledBuildings += entry.culledBuildings;
      floatingBuildingCount += entry.floatingBuildings;
      if (entry.maxFloatAboveGroundM > maxFloatAboveGroundM) {
        maxFloatAboveGroundM = entry.maxFloatAboveGroundM;
      }
    }

    return {
      totalGroundedBuildings,
      totalCulledBuildings,
      floatingBuildingCount,
      maxFloatAboveGroundM,
    };
  }

  public getStats(): Plateau3DTilesStats {
    let totalTris = 0;
    for (const entry of this.loadedLeaves.values()) {
      totalTris += entry.triangles;
    }
    const audit = this.getGroundingAudit();
    return {
      mode: this.mode,
      enabled: this.mode !== "off" && this.networkEnabled,
      catalogWardCount: getUrbanOpenData().plateau3dTilesCatalog.length,
      loadedTilesets: this.loadedTilesetKeys.size,
      activeLeafTiles: this.loadedLeaves.size,
      inFlightDownloads: this.inFlightCount,
      failedRequests: this.failedRequests,
      totalLoadedTriangles: totalTris,
      groundedBuildingCount: audit.totalGroundedBuildings,
      culledOverlapBuildingCount: audit.totalCulledBuildings,
      floatingBuildingCount: audit.floatingBuildingCount,
    };
  }

  /**
   * プレイヤー現在地 `(playerX, playerZ)` に応じて、近傍区の PLATEAU 2025 tileset.json および
   * リーフ `.b3dm` を非同期ストリーミング・LRU 退避する。
   */
  public update(playerX: number, playerZ: number): void {
    const isInactive = this.disposed || this.mode === "off" || !this.networkEnabled;
    if (isInactive) {
      return;
    }

    const nowMs = typeof performance !== "undefined" ? performance.now() : Date.now();
    const isTooSoon = nowMs - this.lastScanMs < 450;
    if (isTooSoon) {
      return;
    }
    this.lastScanMs = nowMs;

    const catalog = getUrbanOpenData().plateau3dTilesCatalog;
    const hasCatalog = catalog.length > 0;
    if (!hasCatalog) {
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
      const isOutOfRange = dist > leafRadiusM;
      if (isOutOfRange) {
        continue;
      }
      const isFullyExcluded = this.isTileCompletelyExcluded(tile);
      if (isFullyExcluded) {
        continue;
      }
      const existing = this.loadedLeaves.get(tile.id);
      if (existing) {
        existing.lastUsedMs = nowMs;
        existing.group.visible = existing.triangles > 0;
        continue;
      }
      const canEnqueue = !this.loadingLeafIds.has(tile.id) && !this.failedUrls.has(tile.url);
      if (canEnqueue) {
        candidates.push({ tile, dist });
      }
    }

    // 距離の近い順にロードキュー投入
    candidates.sort((a, b) => a.dist - b.dist);
    for (let i = 0; i < candidates.length; i++) {
      const reachedConcurrency = this.inFlightCount >= this.maxConcurrentDownloads;
      if (reachedConcurrency) {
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

  private isTileCompletelyExcluded(tile: IndexedLeafTile): boolean {
    // hybrid モードの外周平坦道路網では実世界橋梁 (brid_lod2) が橋脚なし孤立スラブになりやすいため除外
    const isBridgeDisabledInHybrid = this.mode === "hybrid" && tile.layer === "brid_lod2";
    if (isBridgeDisabledInHybrid) {
      return true;
    }
    const isInsideMarunouchi = isCircleCompletelyInsideBox(
      tile.centerX,
      tile.centerZ,
      tile.radiusM,
      MARUNOUCHI_ROTATED_FRAME_EXCLUSION,
    );
    if (isInsideMarunouchi) {
      return true;
    }
    const isHybridMode = this.mode === "hybrid";
    if (!isHybridMode) {
      return false;
    }
    for (let i = 0; i < this.exclusionBoxes.length; i++) {
      if (
        isCircleCompletelyInsideBox(
          tile.centerX,
          tile.centerZ,
          tile.radiusM,
          this.exclusionBoxes[i],
        )
      ) {
        return true;
      }
    }
    return false;
  }

  private ensureWardTilesetsLoaded(ward: PlateauWardTilesetEntry): void {
    const targets: Array<{ layer: "bldg_lod2" | "brid_lod2"; url: string | null }> = [
      { layer: "bldg_lod2", url: ward.bldgLod2TextureUrl },
      ...(this.mode === "full_lod2"
        ? [{ layer: "brid_lod2" as const, url: ward.bridLod2Url }]
        : []),
    ];
    for (let i = 0; i < targets.length; i++) {
      const target = targets[i];
      if (!target.url) {
        continue;
      }
      const key = `${ward.wardCode}:${target.layer}`;
      const isAlreadyHandled =
        this.loadedTilesetKeys.has(key) ||
        this.loadingTilesetKeys.has(key) ||
        this.failedUrls.has(target.url);
      if (isAlreadyHandled) {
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
    const shouldAbort = this.disposed || depth > 3;
    if (shouldAbort) {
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
        const canFetchSub =
          !this.loadedTilesetKeys.has(subKey) && !this.loadingTilesetKeys.has(subKey);
        if (canFetchSub) {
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
    const isLeafB3dm = isLeafNode && Boolean(uri) && Boolean(uri?.endsWith(".b3dm"));
    if (isLeafB3dm && uri) {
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

      // ワールド座標ベイク＋_batchid 建物 1 棟単位での厳密地面接地＆重複除外
      const grounding = groundB3dmSceneToWorldTerrain(gltf.scene, {
        rtcCenter: packet.rtcCenter,
        layer: tile.layer,
        mode: this.mode,
        exclusionBoxes: this.exclusionBoxes,
        sampleGroundY: this.sampleGroundY,
        isBlockedByRoad: this.isBlockedByRoad,
      });

      const tileGroup = new THREE.Group();
      tileGroup.name = `Plateau3DTile_${tile.wardCode}_${tile.layer}`;
      tileGroup.userData.isPlateau3dTile = true;
      tileGroup.userData.wardCode = tile.wardCode;
      tileGroup.userData.layer = tile.layer;
      tileGroup.visible = grounding.survivingTriangles > 0;

      const emissiveMaterials: THREE.MeshStandardMaterial[] = [];

      gltf.scene.traverse((child) => {
        const mesh = child as THREE.Mesh;
        if (!mesh.isMesh) {
          return;
        }
        mesh.castShadow = false;
        mesh.receiveShadow = true;

        const mats = Array.isArray(mesh.material) ? mesh.material : [mesh.material];
        for (let i = 0; i < mats.length; i++) {
          const mat = mats[i] as THREE.MeshStandardMaterial;
          const isStandardMat = Boolean(mat) && "roughness" in mat;
          if (!isStandardMat) {
            continue;
          }
          mat.roughness = tile.layer === "brid_lod2" ? 0.78 : mat.map ? 0.62 : 0.82;
          mat.metalness = tile.layer === "brid_lod2" ? 0.14 : mat.map ? 0.12 : 0.06;
          if (mat.map) {
            mat.map.anisotropy = 16;
            mat.map.generateMipmaps = true;
            mat.map.minFilter = THREE.LinearMipmapLinearFilter;
            mat.map.magFilter = THREE.LinearFilter;
            mat.map.needsUpdate = true;
          }
          if (tile.layer === "bldg_lod2" && mat.map) {
            mat.emissive = new THREE.Color(0xfff1d6);
            mat.emissiveMap = mat.map;
            mat.emissiveIntensity = 0.03 + this.nightFactor * 0.42;
            emissiveMaterials.push(mat);
          } else if (tile.layer === "bldg_lod2" && !mat.map) {
            // 無テクスチャの下層壁プリミティブが純白で地平線フォグに溶け込み上層だけ浮いて見えるのを防ぐ
            mat.color.setHex(0xb8c2cc);
          }
        }
      });

      tileGroup.add(gltf.scene);
      this.group.add(tileGroup);
      this.loadedLeaves.set(tile.id, {
        tile,
        group: tileGroup,
        triangles: grounding.survivingTriangles,
        groundedBuildings: grounding.groundedBuildings,
        culledBuildings: grounding.culledBuildings,
        floatingBuildings: grounding.floatingBuildings,
        maxFloatAboveGroundM: grounding.maxFloatAboveGroundM,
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
    const isWithinBudget = this.loadedLeaves.size <= maxTiles;
    if (isWithinBudget) {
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
