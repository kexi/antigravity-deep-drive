import type RAPIER from "@dimforge/rapier3d-compat";
import * as THREE from "three";
import { assetManager } from "../assets/assetManager";
import { createGltfLoader } from "../assets/gltfLoaderFactory";
import { getGraphicsQualityPreset } from "../core/graphicsQuality";
import { configureSharpTexture } from "../textures/canvasTextureUtils";
import {
  configureFoliageCutoutMaterial,
  DEFAULT_FOLIAGE_ALPHA_TEST,
  syncFoliageCutoutAlphaToCoverage,
} from "../textures/foliageAlphaMipmap";
import { logger } from "../core/logger";
import {
  applyVegetationWindAndTranslucency,
  createVegetationWindUniformBundle,
  syncVegetationWindUniformBundle,
} from "../shaders/treeShader";
import {
  ENOSHIMA_BEACH_RAMP_POINTS,
  ENOSHIMA_BRIDGE_SPEC,
  ENOSHIMA_COASTAL_FLOORS,
  ENOSHIMA_CROSSING_LOCAL,
  ENOSHIMA_DRIVE_DECK_PLATFORMS_REL,
  ENOSHIMA_ISLAND_DRIVE_POINTS,
  ENOSHIMA_KATASE_STATION_ACCESS_POINTS,
  ENOSHIMA_KATASE_TO_SUBANA_POINTS,
  ENOSHIMA_NAKAMISE_POINTS,
  ENOSHIMA_R134_EAST_CORRIDOR,
  ENOSHIMA_R134_WEST_POINTS,
  ENOSHIMA_SHRINE_SWITCHBACK_POINTS,
  ENOSHIMA_STATION_ACCESS_POINTS,
  ENOSHIMA_SUBANA_DORI_POINTS,
  ENOSHIMA_SUMMIT_LOOP_POINTS,
  ENOSHIMA_TERRAIN_BOUNDS,
  ENOSHIMA_WEST_RIDGE_CHIGOGAFUCHI_POINTS,
  getEnoshimaOpenData,
  isOnEnoshimaIsland,
  sampleEnoshimaBridgeY,
  sampleEnoshimaTerrainY,
} from "../openData/enoshimaTerrain";
import {
  createEnoshimaStandardMaterial,
  getEnoshimaTextures,
  type EnoshimaTextureSuite,
} from "../textures/enoshimaTextures";
import type { GraphicsQuality, TimeOfDay, WeatherCondition } from "../types";

/**
 * 江の島全域（片瀬江ノ島駅・すばな通り・弁天橋/江の島大橋・青銅鳥居・仲見世・
 * 江島神社（辺津宮/中津宮/奥津宮）・瑞心門・龍恋の鐘・サムエル・コッキング苑/シーキャンドル・
 * 稚児ヶ淵・岩屋・湘南港ヨットハーバー・えのすぱ駐車場）アンカー相対ビルダー。
 *
 * 厳守規約:
 * - 全メッシュは鎌倉高校前1号踏切 (0, 0, 0) 相対座標で構築。
 * - `THREE.PointLight` / `SpotLight` を一切追加しない（HDR emissive + 加算グローのみ）。
 */

export interface EnoshimaSpawnTransform {
  readonly id: string;
  readonly label: string;
  readonly xRel: number;
  readonly y: number;
  readonly zRel: number;
  readonly worldX: number;
  readonly worldZ: number;
  /** Three.js Y-up 車両ローカル +Z 前方基準のヨー角 [rad] */
  readonly yawRad: number;
}

const BRIDGE_NORTH_REL = new THREE.Vector2(
  ENOSHIMA_BRIDGE_SPEC.northLocal.x - ENOSHIMA_CROSSING_LOCAL.x,
  ENOSHIMA_BRIDGE_SPEC.northLocal.z - ENOSHIMA_CROSSING_LOCAL.z,
);
const BRIDGE_SOUTH_REL = new THREE.Vector2(
  ENOSHIMA_BRIDGE_SPEC.southLocal.x - ENOSHIMA_CROSSING_LOCAL.x,
  ENOSHIMA_BRIDGE_SPEC.southLocal.z - ENOSHIMA_CROSSING_LOCAL.z,
);
const BRIDGE_VEC_X = BRIDGE_SOUTH_REL.x - BRIDGE_NORTH_REL.x;
const BRIDGE_VEC_Z = BRIDGE_SOUTH_REL.y - BRIDGE_NORTH_REL.y;
const BRIDGE_LEN_M = Math.hypot(BRIDGE_VEC_X, BRIDGE_VEC_Z);
const BRIDGE_DIR_X = BRIDGE_VEC_X / BRIDGE_LEN_M;
const BRIDGE_DIR_Z = BRIDGE_VEC_Z / BRIDGE_LEN_M;
// 橋進行方向(南南西)に対する右側ベクトル（実際には西側=江の島大橋寄り、負側が東側=弁天橋寄り）
const BRIDGE_EAST_X = -BRIDGE_DIR_Z;
const BRIDGE_EAST_Z = BRIDGE_DIR_X;
const BRIDGE_YAW_RAD = Math.atan2(BRIDGE_DIR_X, BRIDGE_DIR_Z);

function makeSpawn(
  id: string,
  label: string,
  xRel: number,
  y: number,
  zRel: number,
  yawRad: number,
): EnoshimaSpawnTransform {
  return {
    id,
    label,
    xRel,
    y,
    zRel,
    worldX: Number((ENOSHIMA_CROSSING_LOCAL.x + xRel).toFixed(2)),
    worldZ: Number((ENOSHIMA_CROSSING_LOCAL.z + zRel).toFixed(2)),
    yawRad,
  };
}

/**
 * ドライブモード用ワープ・スポーン地点 SSOT（アンカー相対 & ワールド座標、日本の左側通行準拠）。
 */
export const ENOSHIMA_PHASE2_SPAWNS: Readonly<Record<string, EnoshimaSpawnTransform>> = {
  r134_kamakura: makeSpawn(
    "r134_kamakura",
    "国道134号・鎌倉高校前",
    45.0,
    10.2,
    14.0,
    -Math.PI * 0.5,
  ),
  r134_koshigoe: makeSpawn(
    "r134_koshigoe",
    "国道134号・腰越",
    -729.3,
    5.8,
    79.4,
    Math.atan2(-180, 50),
  ),
  bridge_north_approach: makeSpawn(
    "bridge_north_approach",
    "江の島大橋 北詰",
    BRIDGE_NORTH_REL.x + BRIDGE_EAST_X * 4.1,
    3.55,
    BRIDGE_NORTH_REL.y + BRIDGE_EAST_Z * 4.1,
    BRIDGE_YAW_RAD,
  ),
  enoshima_ohashi_mid: makeSpawn(
    "enoshima_ohashi_mid",
    "江の島大橋 中央",
    (BRIDGE_NORTH_REL.x + BRIDGE_SOUTH_REL.x) * 0.5 + BRIDGE_EAST_X * 4.1,
    ENOSHIMA_BRIDGE_SPEC.crestElevationM + 0.05,
    (BRIDGE_NORTH_REL.y + BRIDGE_SOUTH_REL.y) * 0.5 + BRIDGE_EAST_Z * 4.1,
    BRIDGE_YAW_RAD,
  ),
  enoshima_spa_parking: makeSpawn(
    "enoshima_spa_parking",
    "えのすぱ駐車場",
    -1782.0,
    2.92,
    575.6,
    // 駐車場中央メインドライブウェイ東行き左車線（前方に湘南港ヨットハーバーへのシーサイド道路）
    Math.PI * 0.5,
  ),
  enoshima_harbor: makeSpawn(
    "enoshima_harbor",
    "湘南港ヨットハーバー",
    -1535.0,
    2.1,
    793.0,
    // 北岸壁プロムナード東向き（すぐ右手に係留ヨット群・赤白防波堤灯台・相模湾）
    Math.PI * 0.5,
  ),
  // 旧歩行専用11視点 + 片瀬江ノ島駅・すばな通り連絡（全地点車両運転可能 SSOT）
  slope_classic: makeSpawn("slope_classic", "日坂・坂道定番", 0.4, 13.01, -27.5, 0),
  crossing_closeup: makeSpawn("crossing_closeup", "鎌倉高校前1号踏切", -1.5, 11.05, -8.5, 0),
  r134_enoshima: makeSpawn("r134_enoshima", "R134・江の島望見", -1.5, 10.2, 15.2, -Math.PI * 0.5),
  beach_lookback: makeSpawn(
    "beach_lookback",
    "七里ヶ浜海岸",
    -18.0,
    1.2,
    40.0,
    Math.atan2(Math.sin(THREE.MathUtils.degToRad(75)), -Math.cos(THREE.MathUtils.degToRad(75))),
  ),
  station_platform: makeSpawn(
    "station_platform",
    "鎌倉高校前駅ホーム",
    -126.4,
    11.04,
    -8.2,
    Math.atan2(-144.35, -12.54),
  ),
  katase_bridge: makeSpawn("katase_bridge", "弁天橋・片瀬", -1725.2, 4.16, -53.1, BRIDGE_YAW_RAD),
  katase_subana: makeSpawn("katase_subana", "片瀬江ノ島駅・すばな通り", -1746.5, 2.8, -264.0, 0),
  bronze_torii_nakamise: makeSpawn(
    "bronze_torii_nakamise",
    "青銅鳥居・仲見世",
    -1900.0,
    8.75,
    545.0,
    Math.atan2(-72.9, 94.3),
  ),
  shrine_zuishinmon: makeSpawn(
    "shrine_zuishinmon",
    "瑞心門・辺津宮",
    -1995.3,
    19.32,
    671.4,
    Math.atan2(-34.8, 51.3),
  ),
  seacandle_summit: makeSpawn(
    "seacandle_summit",
    "シーキャンドル展望",
    -2102.0,
    60.2,
    775.0,
    Math.atan2(-16.0, -1.0),
  ),
  chigogafuchi_iwaya: makeSpawn(
    "chigogafuchi_iwaya",
    "稚児ヶ淵・岩屋",
    -2542.0,
    1.85,
    992.0,
    Math.atan2(2.5, 14.7),
  ),
  yacht_harbor: makeSpawn("yacht_harbor", "ヨットハーバー西岸壁", -1548.0, 2.1, 822.0, 0),
};

const LANDMARKS_MODEL_URL = "/models/enoshima_island_landmarks.glb";
const ARCH_KIT_MODEL_URL = "/models/enoshima_architecture_kit.glb";
const NPC_VEHICLES_MODEL_URL = "/models/npc_vehicles.glb";

// 鎌倉高校前相対の主要座標 (#39 / #42 実測検証済み)
const COORDS = {
  kataseSta: [-1746.5, -299.4] as const,
  enoshimaSta: [-1317.9, -490.3] as const,
  subanaMid: [-1512.2, -342.7] as const,
  bronzeTorii: [-1904.3, 550.4] as const,
  nakamiseMid: [-1977.2, 644.7] as const,
  vermilionTorii: [-2012.0, 696.0] as const,
  zuishinmon: [-2027.4, 722.4] as const,
  hetsumiya: [-2040.0, 742.0] as const,
  nakatsumiya: [-2100.3, 794.5] as const,
  seaCandle: [-2145.9, 753.4] as const,
  yamaFutatsu: [-2360.2, 811.1] as const,
  okutsumiya: [-2433.2, 888.8] as const,
  // plateau-data (#42): 元座標は崖落ち込み (6.5m) のため尾根上の実測地盤へ寄せ、さらに擁壁スカートで接地保証
  ryurenBell: [-2346.5, 912.0] as const,
  chigogafuchi: [
    ENOSHIMA_COASTAL_FLOORS.chigogafuchi.x - ENOSHIMA_CROSSING_LOCAL.x,
    ENOSHIMA_COASTAL_FLOORS.chigogafuchi.z - ENOSHIMA_CROSSING_LOCAL.z,
  ] as const,
  iwaya: [
    ENOSHIMA_COASTAL_FLOORS.iwaya.x - ENOSHIMA_CROSSING_LOCAL.x,
    ENOSHIMA_COASTAL_FLOORS.iwaya.z - ENOSHIMA_CROSSING_LOCAL.z,
  ] as const,
  yachtHarbor: [-1539.5, 811.1] as const,
  spaParking: [-1767.5, 578.1] as const,
  koshigoeWest: [-810.0, -143.0] as const,
};

interface BobbingYachtSlot {
  readonly group: THREE.Group;
  readonly baseY: number;
  readonly phase: number;
  readonly baseRoll: number;
}

interface CoastalTrafficCarSlot {
  readonly group: THREE.Group;
  readonly paint: number;
  readonly useVan: boolean;
  readonly route: ReadonlyArray<readonly [number, number, number]>;
  readonly cumulativeLens: readonly number[];
  readonly totalLen: number;
  readonly direction: 1 | -1;
  readonly laneOffsetM: number;
  readonly speedMps: number;
  readonly phaseOffsetM: number;
}

function buildPolylineCumulativeLengths(points: ReadonlyArray<readonly [number, number, number]>): {
  cumulativeLens: number[];
  totalLen: number;
} {
  const cumulativeLens: number[] = [0];
  let totalLen = 0;
  for (let i = 1; i < points.length; i += 1) {
    const prev = points[i - 1]!;
    const curr = points[i]!;
    totalLen += Math.hypot(curr[0] - prev[0], curr[2] - prev[2]);
    cumulativeLens.push(totalLen);
  }
  return { cumulativeLens, totalLen };
}

function sampleCoastalTrafficPose(
  slot: CoastalTrafficCarSlot,
  elapsedSec: number,
): { x: number; y: number; z: number; yaw: number; pitch: number } {
  const rawDist = (slot.phaseOffsetM + elapsedSec * slot.speedMps) % slot.totalLen;
  const routeDist = slot.direction === 1 ? rawDist : slot.totalLen - rawDist;
  let segIdx = 0;
  for (let i = 0; i < slot.cumulativeLens.length - 1; i += 1) {
    if (routeDist >= slot.cumulativeLens[i]! && routeDist <= slot.cumulativeLens[i + 1]!) {
      segIdx = i;
      break;
    }
  }
  const a = slot.route[segIdx]!;
  const b = slot.route[segIdx + 1]!;
  const segStart = slot.cumulativeLens[segIdx]!;
  const segLen = Math.max(1e-4, slot.cumulativeLens[segIdx + 1]! - segStart);
  const t = Math.max(0, Math.min(1, (routeDist - segStart) / segLen));

  const cx = a[0] + (b[0] - a[0]) * t;
  const cy = a[1] + (b[1] - a[1]) * t;
  const cz = a[2] + (b[2] - a[2]) * t;

  const dx = (b[0] - a[0]) * slot.direction;
  const dy = (b[1] - a[1]) * slot.direction;
  const dz = (b[2] - a[2]) * slot.direction;
  const invLen = 1 / Math.max(1e-4, Math.hypot(dx, dz));
  const tx = dx * invLen;
  const tz = dz * invLen;
  // 右手系 (+X=東, +Y=上, +Z=南) で進行方向 (tx, tz) に対する左側ベクトル = (tz, -tx)
  const leftX = tz;
  const leftZ = -tx;

  return {
    x: cx + leftX * slot.laneOffsetM,
    y: cy,
    z: cz + leftZ * slot.laneOffsetM,
    yaw: Math.atan2(tx, tz),
    pitch: -Math.atan2(dy, segLen),
  };
}

interface LandmarkPlacement {
  readonly nodeName: string;
  readonly xRel: number;
  readonly y: number;
  readonly zRel: number;
  readonly yawRad: number;
  readonly scale?: number;
  readonly isBeacon?: boolean;
  readonly isLamp?: boolean;
  readonly isYacht?: boolean;
}

export interface EnoshimaIslandBuilderOptions {
  readonly deferGlbLoads?: boolean;
}

function mulberry32(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = state;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function sampleWorldY(xRel: number, zRel: number): number {
  return sampleEnoshimaTerrainY(ENOSHIMA_CROSSING_LOCAL.x + xRel, ENOSHIMA_CROSSING_LOCAL.z + zRel);
}

function distToSegment2D(
  px: number,
  pz: number,
  ax: number,
  az: number,
  bx: number,
  bz: number,
): { dist: number; t: number } {
  const dx = bx - ax;
  const dz = bz - az;
  const lenSq = dx * dx + dz * dz;
  if (lenSq < 1e-6) {
    return { dist: Math.hypot(px - ax, pz - az), t: 0 };
  }
  const t = Math.max(0, Math.min(1, ((px - ax) * dx + (pz - az) * dz) / lenSq));
  return { dist: Math.hypot(px - (ax + dx * t), pz - (az + dz * t)), t };
}

function hash2D(ix: number, iz: number, seed: number): number {
  let h = (Math.imul(ix, 374761393) + Math.imul(iz, 668265263) + Math.imul(seed, 1442695041)) | 0;
  h = Math.imul(h ^ (h >>> 13), 1274126177);
  return ((h ^ (h >>> 16)) >>> 0) / 4294967296;
}

function coherentNoise2D(x: number, z: number, seed: number): number {
  const ix = Math.floor(x);
  const iz = Math.floor(z);
  const fx = x - ix;
  const fz = z - iz;
  const sx = fx * fx * (3 - 2 * fx);
  const sz = fz * fz * (3 - 2 * fz);
  const n00 = hash2D(ix, iz, seed);
  const n10 = hash2D(ix + 1, iz, seed);
  const n01 = hash2D(ix, iz + 1, seed);
  const n11 = hash2D(ix + 1, iz + 1, seed);
  const nx0 = n00 + (n10 - n00) * sx;
  const nx1 = n01 + (n11 - n01) * sx;
  return nx0 + (nx1 - nx0) * sz;
}

function coherentFbm2D(x: number, z: number, seed: number, octaves = 4): number {
  let sum = 0;
  let amp = 0.5;
  let norm = 0;
  let freq = 1;
  for (let o = 0; o < octaves; o += 1) {
    sum += coherentNoise2D(x * freq, z * freq, seed + o * 97) * amp;
    norm += amp;
    amp *= 0.5;
    freq *= 2;
  }
  return norm > 0 ? sum / norm : 0;
}

function smoothstepRange(edge0: number, edge1: number, x: number): number {
  const t = Math.max(0, Math.min(1, (x - edge0) / Math.max(1e-6, edge1 - edge0)));
  return t * t * (3 - 2 * t);
}

/**
 * 2点間を結ぶわずかな勾配付きの路面・舗装リボンメッシュを構築する（法線 +Y 上向き）。
 */
function buildRibbonGeometry(
  points: ReadonlyArray<readonly [number, number, number]>,
  halfWidthM: number,
  uvScaleV = 0.08,
): THREE.BufferGeometry {
  const positions: number[] = [];
  const uvs: number[] = [];
  const indices: number[] = [];
  let accumLen = 0;

  for (let i = 0; i < points.length; i += 1) {
    const [cx, cy, cz] = points[i]!;
    if (i > 0) {
      const [px, , pz] = points[i - 1]!;
      accumLen += Math.hypot(cx - px, cz - pz);
    }
    const prev = points[Math.max(0, i - 1)]!;
    const next = points[Math.min(points.length - 1, i + 1)]!;
    const tx = next[0] - prev[0];
    const tz = next[2] - prev[2];
    const len = Math.max(1e-4, Math.hypot(tx, tz));
    const rx = -tz / len;
    const rz = tx / len;

    positions.push(cx - rx * halfWidthM, cy, cz - rz * halfWidthM);
    positions.push(cx + rx * halfWidthM, cy, cz + rz * halfWidthM);
    const vCoord = accumLen * uvScaleV;
    uvs.push(0, vCoord, 1, vCoord);

    if (i < points.length - 1) {
      const a = i * 2;
      // tx=0,tz=+1 のとき r=(-1,0) のため (a,a+1,a+2) が +Y 上向き法線になる
      indices.push(a, a + 1, a + 2, a + 1, a + 3, a + 2);
    }
  }

  const geo = new THREE.BufferGeometry();
  geo.setAttribute("position", new THREE.Float32BufferAttribute(positions, 3));
  geo.setAttribute("uv", new THREE.Float32BufferAttribute(uvs, 2));
  geo.setIndex(indices);
  geo.computeVertexNormals();
  return geo;
}

/**
 * 橋デッキ両端のコンクリート側面桁・底版（厚み表現）を構築する。
 */
function buildBridgeGirderGeometry(
  points: ReadonlyArray<readonly [number, number, number]>,
  halfWidthM: number,
  thicknessM: number,
): THREE.BufferGeometry {
  const positions: number[] = [];
  const uvs: number[] = [];
  const indices: number[] = [];
  let accumLen = 0;

  for (let i = 0; i < points.length; i += 1) {
    const [cx, cy, cz] = points[i]!;
    if (i > 0) {
      const [px, , pz] = points[i - 1]!;
      accumLen += Math.hypot(cx - px, cz - pz);
    }
    const prev = points[Math.max(0, i - 1)]!;
    const next = points[Math.min(points.length - 1, i + 1)]!;
    const tx = next[0] - prev[0];
    const tz = next[2] - prev[2];
    const len = Math.max(1e-4, Math.hypot(tx, tz));
    const rx = -tz / len;
    const rz = tx / len;

    const lx = cx - rx * halfWidthM;
    const lz = cz - rz * halfWidthM;
    const rxp = cx + rx * halfWidthM;
    const rzp = cz + rz * halfWidthM;
    const vCoord = accumLen * 0.08;

    // 4 頂点/断面: 左上(0), 左下(1), 右下(2), 右上(3)
    positions.push(lx, cy - 0.02, lz);
    positions.push(lx, cy - thicknessM, lz);
    positions.push(rxp, cy - thicknessM, rzp);
    positions.push(rxp, cy - 0.02, rzp);
    uvs.push(0, vCoord, 0.25, vCoord, 0.75, vCoord, 1, vCoord);

    if (i < points.length - 1) {
      const a = i * 4;
      const b = a + 4;
      // 左側面外向き
      indices.push(a + 0, b + 0, a + 1, a + 1, b + 0, b + 1);
      // 底面下向き
      indices.push(a + 1, b + 1, a + 2, a + 2, b + 1, b + 2);
      // 右側面外向き
      indices.push(a + 2, b + 2, a + 3, a + 3, b + 2, b + 3);
    }
  }

  const geo = new THREE.BufferGeometry();
  geo.setAttribute("position", new THREE.Float32BufferAttribute(positions, 3));
  geo.setAttribute("uv", new THREE.Float32BufferAttribute(uvs, 2));
  geo.setIndex(indices);
  geo.computeVertexNormals();
  return geo;
}

/**
 * 江の島全域ランドスケープ・双子橋・神社・展望台・岩礁・マリーナを構築・管理するビルダー。
 */
export class EnoshimaIslandBuilder {
  public readonly group: THREE.Group;

  private readonly textures: EnoshimaTextureSuite;
  private readonly ownedGeometries: THREE.BufferGeometry[] = [];
  private readonly ownedMaterials: THREE.Material[] = [];
  private readonly ownedClonedTextures: THREE.Texture[] = [];
  private readonly foliageWindUniforms = createVegetationWindUniformBundle({
    windSpeed: 1.75,
    windStrength: 0.24,
  });
  private quality: GraphicsQuality = "high";

  private readonly demTerrainGroup = new THREE.Group();
  private readonly fallbackLandmarksGroup = new THREE.Group();
  private readonly glbLandmarksGroup = new THREE.Group();
  private readonly nakamiseFallbackShopsGroup = new THREE.Group();
  private readonly cockingFallbackGroup = new THREE.Group();
  private readonly fallbackForestGroup = new THREE.Group();
  private readonly archKitGroup = new THREE.Group();
  private readonly parkedCarsGroup = new THREE.Group();
  private readonly coastalTrafficGroup = new THREE.Group();
  private readonly bobbingYachts: BobbingYachtSlot[] = [];
  private readonly lampEmissiveMats: THREE.MeshStandardMaterial[] = [];
  private readonly shopEmissiveMats: THREE.MeshStandardMaterial[] = [];
  private readonly dragonEmissiveMats: THREE.MeshStandardMaterial[] = [];
  private readonly nakamiseShopAnchors: Array<{
    x: number;
    y: number;
    z: number;
    yaw: number;
    side: -1 | 1;
    variant: number;
  }> = [];
  private readonly shrubAnchors: Array<{
    x: number;
    y: number;
    z: number;
    yaw: number;
    scale: number;
  }> = [];
  private readonly palmAnchors: Array<{
    x: number;
    y: number;
    z: number;
    yaw: number;
    scale: number;
  }> = [];
  private readonly pineAnchors: Array<{
    x: number;
    y: number;
    z: number;
    yaw: number;
    scale: number;
  }> = [];
  private readonly boatTrailerAnchors: Array<{ x: number; y: number; z: number; yaw: number }> = [];
  private readonly marinaLampAnchors: Array<{ x: number; y: number; z: number; yaw: number }> = [];
  private readonly parkedCarSlots: Array<{ group: THREE.Group; paint: number; useVan: boolean }> =
    [];
  private readonly coastalTrafficSlots: CoastalTrafficCarSlot[] = [];
  private ohashiRoutePoints: Array<readonly [number, number, number]> = [];
  private readonly forestEvergreenMatrices: THREE.Matrix4[] = [];
  private readonly forestPineMatrices: THREE.Matrix4[] = [];
  private demDetailTexture: THREE.CanvasTexture | null = null;

  private seaCandleBeaconMat: THREE.MeshStandardMaterial | null = null;
  private seaCandleHaloMat: THREE.MeshBasicMaterial | null = null;
  private harborBeaconMat: THREE.MeshStandardMaterial | null = null;
  private glbLoadPromise: Promise<void> | null = null;
  private glbLoaded = false;
  private archKitLoaded = false;
  private demBuiltWithBundle = false;
  private disposed = false;

  private timeOfDay: TimeOfDay = "sunset";
  private weather: WeatherCondition = "clear";

  private physicsWorldRef: RAPIER.World | null = null;
  private physicsBody: RAPIER.RigidBody | null = null;
  private physicsColliders: RAPIER.Collider[] = [];
  private drivableColliderHandles: number[] = [];
  private obstacleColliderHandles: number[] = [];

  constructor(options: EnoshimaIslandBuilderOptions = {}) {
    this.group = new THREE.Group();
    this.group.name = "EnoshimaIslandFullGroup";

    this.textures = getEnoshimaTextures();
    this.demTerrainGroup.name = "EnoshimaIslandDemTerrain";
    this.fallbackLandmarksGroup.name = "EnoshimaIslandFallbackLandmarks";
    this.glbLandmarksGroup.name = "EnoshimaIslandGlbLandmarks";
    this.nakamiseFallbackShopsGroup.name = "NakamiseFallbackShops";
    this.cockingFallbackGroup.name = "SamuelCockingFallbackPavilion";
    this.fallbackForestGroup.name = "EnoshimaFallbackForest";
    this.archKitGroup.name = "EnoshimaArchitectureKitGroup";
    this.parkedCarsGroup.name = "EnoshimaSpaParkedCars";
    this.coastalTrafficGroup.name = "EnoshimaCoastalTraffic";

    this.group.add(this.demTerrainGroup);
    this.group.add(this.fallbackLandmarksGroup);
    this.group.add(this.glbLandmarksGroup);
    this.group.add(this.nakamiseFallbackShopsGroup);
    this.group.add(this.cockingFallbackGroup);
    this.group.add(this.fallbackForestGroup);
    this.group.add(this.archKitGroup);
    this.group.add(this.parkedCarsGroup);
    this.group.add(this.coastalTrafficGroup);

    this.buildDemTerrain();
    this.buildRoute134Extension();
    this.buildTwinSeaBridges();
    this.buildCoastalTraffic();
    this.buildKataseGatewayAndSubana();
    this.buildNakamiseAndShrinePaths();
    this.buildSeaCandleGardenTerrace();
    this.buildChigogafuchiAndIwaya();
    this.buildShonanPortHarborAndParking();
    this.buildIslandForestCanopy();
    this.buildFallbackLandmarks();

    const shouldLoad = !options.deferGlbLoads && typeof window !== "undefined";
    if (shouldLoad) {
      void this.ensureGlbAssetsLoaded();
    }

    this.applyEnvironmentVisuals();
  }

  private trackGeo<T extends THREE.BufferGeometry>(geo: T): T {
    this.ownedGeometries.push(geo);
    return geo;
  }

  private trackMat<T extends THREE.Material>(mat: T): T {
    this.ownedMaterials.push(mat);
    if (mat instanceof THREE.MeshStandardMaterial) {
      const baseSet = new Set<THREE.Texture | null>([
        this.textures.asphalt.map,
        this.textures.asphalt.normalMap,
        this.textures.asphalt.roughnessMap,
        this.textures.retainingConcrete.map,
        this.textures.retainingConcrete.normalMap,
        this.textures.retainingConcrete.roughnessMap,
        this.textures.beachSand.map,
        this.textures.beachSand.normalMap,
        this.textures.beachSand.roughnessMap,
        this.textures.coastalFoliage.map,
        this.textures.weatheredWood.map,
        this.textures.nakamisePaving.map,
        this.textures.nakamisePaving.normalMap,
        this.textures.nakamisePaving.roughnessMap,
        this.textures.chigogafuchiRock.map,
        this.textures.chigogafuchiRock.normalMap,
        this.textures.chigogafuchiRock.roughnessMap,
        this.textures.bridgeTile.map,
        this.textures.bridgeTile.normalMap,
        this.textures.bridgeTile.roughnessMap,
        this.textures.bridgeTile.aoMap,
        this.textures.shrineSteps.map,
        this.textures.shrineSteps.normalMap,
        this.textures.shrineSteps.roughnessMap,
        this.textures.shrineSteps.aoMap,
        this.textures.harborConcrete.map,
        this.textures.harborConcrete.normalMap,
        this.textures.harborConcrete.roughnessMap,
        this.textures.harborConcrete.aoMap,
        this.textures.plazaGranite.map,
        this.textures.plazaGranite.normalMap,
        this.textures.plazaGranite.roughnessMap,
        this.textures.plazaGranite.aoMap,
        this.textures.nakamisePaving.aoMap,
        this.textures.chigogafuchiRock.aoMap,
        this.textures.stoneWall.map,
        this.textures.stoneWall.normalMap,
        this.textures.stoneWall.roughnessMap,
        this.textures.stoneWall.aoMap,
        this.textures.cliffRock.map,
        this.textures.cliffRock.normalMap,
        this.textures.cliffRock.roughnessMap,
        this.textures.coastalFoliage.normalMap,
        this.textures.coastalFoliage.aoMap,
        this.textures.tactilePaving.map,
        this.textures.tactilePaving.normalMap,
        this.textures.asphalt.map,
        this.textures.asphalt.normalMap,
        this.textures.asphalt.roughnessMap,
        this.textures.asphalt.aoMap,
        this.textures.retainingConcrete.aoMap,
        this.textures.beachSand.aoMap,
        this.textures.galvanizedMetal.map,
        this.textures.galvanizedMetal.normalMap,
        this.textures.galvanizedMetal.roughnessMap,
        this.textures.galvanizedMetal.metalnessMap,
        this.textures.decalOrangeCenter.map,
      ]);
      for (const tex of [mat.map, mat.normalMap, mat.roughnessMap, mat.metalnessMap, mat.aoMap]) {
        if (tex && !baseSet.has(tex)) {
          this.ownedClonedTextures.push(tex);
        }
      }
    }
    return mat;
  }

  /**
   * 外部 `enoshima_opendata.json` の `islandDemGrid` 読込完了後に地形を高精細再構築する。
   */
  public rebuildDemTerrain(): void {
    const bundle = getEnoshimaOpenData();
    const hasIslandGrid = Boolean(bundle?.islandDemGrid);
    if (this.demBuiltWithBundle && hasIslandGrid) {
      return;
    }
    this.buildDemTerrain();
  }

  private getDemDetailTexture(): THREE.CanvasTexture | null {
    if (this.demDetailTexture) {
      return this.demDetailTexture;
    }
    if (typeof document === "undefined") {
      return null;
    }
    const size = 256;
    const canvas = document.createElement("canvas");
    canvas.width = size;
    canvas.height = size;
    const ctx = canvas.getContext("2d");
    if (!ctx) {
      return null;
    }
    // 頂点カラー乗算しても黒潰れしない高明度グレースケールの有機ディテールノイズ
    const img = ctx.createImageData(size, size);
    const rng = mulberry32(84017);
    const grid = new Float32Array(size * size);
    for (let i = 0; i < grid.length; i += 1) {
      grid[i] = rng();
    }
    for (let y = 0; y < size; y += 1) {
      for (let x = 0; x < size; x += 1) {
        let acc = 0;
        for (let oy = -2; oy <= 2; oy += 1) {
          const yy = (y + oy + size) % size;
          for (let ox = -2; ox <= 2; ox += 1) {
            const xx = (x + ox + size) % size;
            acc += grid[yy * size + xx]!;
          }
        }
        const coarse =
          0.5 +
          0.25 * Math.sin((x / size) * Math.PI * 6 + Math.cos((y / size) * Math.PI * 4)) +
          0.25 * Math.cos((y / size) * Math.PI * 8 - Math.sin((x / size) * Math.PI * 6));
        const val = Math.max(182, Math.min(252, Math.round(196 + (acc / 25) * 34 + coarse * 20)));
        const idx = (y * size + x) * 4;
        img.data[idx + 0] = val;
        img.data[idx + 1] = val;
        img.data[idx + 2] = val;
        img.data[idx + 3] = 255;
      }
    }
    ctx.putImageData(img, 0, 0);
    const tex = configureSharpTexture(new THREE.CanvasTexture(canvas), {
      srgb: true,
      wrapRepeat: true,
      tier: "ground",
    });
    tex.repeat.set(40, 40);
    this.demDetailTexture = tex;
    this.ownedClonedTextures.push(tex);
    return tex;
  }

  private buildDemTerrain(): void {
    while (this.demTerrainGroup.children.length > 0) {
      const child = this.demTerrainGroup.children[0]!;
      this.demTerrainGroup.remove(child);
    }

    const bundle = getEnoshimaOpenData();
    this.demBuiltWithBundle = Boolean(bundle?.islandDemGrid);

    // 8m islandDemGrid 範囲 (x ∈ [-21900,-20300], z ∈ [39050,40650]) を踏切アンカー相対へ変換
    const xMin = -21900 - ENOSHIMA_CROSSING_LOCAL.x;
    const xMax = -20300 - ENOSHIMA_CROSSING_LOCAL.x;
    const zMin = 39050 - ENOSHIMA_CROSSING_LOCAL.z;
    const zMax = 40650 - ENOSHIMA_CROSSING_LOCAL.z;

    const segs = 160;
    const width = xMax - xMin;
    const depth = zMax - zMin;
    const geo = this.trackGeo(new THREE.PlaneGeometry(width, depth, segs, segs));
    geo.rotateX(-Math.PI * 0.5);

    const pos = geo.attributes.position as THREE.BufferAttribute;
    const colors = new Float32Array(pos.count * 3);
    const centerX = (xMin + xMax) * 0.5;
    const centerZ = (zMin + zMax) * 0.5;

    const approachCorridor: ReadonlyArray<{
      ax: number;
      ay: number;
      az: number;
      bx: number;
      by: number;
      bz: number;
    }> = [
      {
        ax: BRIDGE_SOUTH_REL.x,
        ay: 3.6,
        az: BRIDGE_SOUTH_REL.y,
        bx: COORDS.bronzeTorii[0],
        by: 9.25,
        bz: COORDS.bronzeTorii[1],
      },
      {
        ax: COORDS.bronzeTorii[0],
        ay: 9.25,
        az: COORDS.bronzeTorii[1],
        bx: COORDS.nakamiseMid[0],
        by: 14.8,
        bz: COORDS.nakamiseMid[1],
      },
      {
        ax: COORDS.nakamiseMid[0],
        ay: 14.8,
        az: COORDS.nakamiseMid[1],
        bx: COORDS.vermilionTorii[0],
        by: 23.5,
        bz: COORDS.vermilionTorii[1],
      },
      {
        ax: COORDS.vermilionTorii[0],
        ay: 23.5,
        az: COORDS.vermilionTorii[1],
        bx: COORDS.zuishinmon[0],
        by: 45.8,
        bz: COORDS.zuishinmon[1],
      },
      {
        ax: COORDS.zuishinmon[0],
        ay: 45.8,
        az: COORDS.zuishinmon[1],
        bx: COORDS.hetsumiya[0],
        by: 46.2,
        bz: COORDS.hetsumiya[1],
      },
      {
        ax: COORDS.hetsumiya[0],
        ay: 46.2,
        az: COORDS.hetsumiya[1],
        bx: COORDS.nakatsumiya[0],
        by: 60.6,
        bz: COORDS.nakatsumiya[1],
      },
    ];

    for (let i = 0; i < pos.count; i += 1) {
      const xRel = pos.getX(i) + centerX;
      const zRel = pos.getZ(i) + centerZ;
      const worldX = ENOSHIMA_CROSSING_LOCAL.x + xRel;
      const worldZ = ENOSHIMA_CROSSING_LOCAL.z + zRel;

      // 橋の海上スパンは terrain 側で海底 (-0.8m) へ下げ、橋デッキ構造物に任せる
      const bridgeY = sampleEnoshimaBridgeY(worldX, worldZ);
      let y = sampleEnoshimaTerrainY(worldX, worldZ);
      const isSeaBridgeSpan = bridgeY !== null && zRel > -75 && zRel < 465;
      if (isSeaBridgeSpan) {
        y = -0.8;
      } else if (y <= 0.05) {
        y = -0.85;
      }

      // 片瀬江ノ島駅前広場・アプローチ（p2_10 前景の DEM 突き抜け防止）
      const inKatasePlaza =
        Math.abs(xRel - COORDS.kataseSta[0]) < 36 &&
        zRel > COORDS.kataseSta[1] - 26 &&
        zRel < COORDS.kataseSta[1] + 58;
      if (inKatasePlaza) {
        y = Math.min(y, 1.35);
      }

      // えのすぱ駐車場・片瀬大橋北詰ジャンクション広場
      const inSpaParking =
        Math.abs(xRel - COORDS.spaParking[0]) < 50 && Math.abs(zRel - COORDS.spaParking[1]) < 34;
      if (inSpaParking) {
        y = Math.min(y, 1.35);
      }
      const junctionDeck = ENOSHIMA_DRIVE_DECK_PLATFORMS_REL.kataseJunction;
      const inKataseJunction =
        Math.abs(xRel - junctionDeck.cx) < junctionDeck.halfX + 6 &&
        Math.abs(zRel - junctionDeck.cz) < junctionDeck.halfZ + 6;
      if (inKataseJunction) {
        y = Math.min(y, junctionDeck.topY - 1.0);
      }

      // 国道134号西延長・島内シーサイドドライブ道路・すばな通り・全島連絡参道下の DEM 突き抜け防止
      for (const roadPts of [
        ENOSHIMA_R134_WEST_POINTS,
        ENOSHIMA_ISLAND_DRIVE_POINTS,
        ENOSHIMA_SUBANA_DORI_POINTS,
        ENOSHIMA_KATASE_STATION_ACCESS_POINTS,
        ENOSHIMA_KATASE_TO_SUBANA_POINTS,
        ENOSHIMA_SHRINE_SWITCHBACK_POINTS,
        ENOSHIMA_SUMMIT_LOOP_POINTS,
        ENOSHIMA_WEST_RIDGE_CHIGOGAFUCHI_POINTS,
      ]) {
        for (let rIdx = 0; rIdx < roadPts.length - 1; rIdx += 1) {
          const rA = roadPts[rIdx]!;
          const rB = roadPts[rIdx + 1]!;
          const { dist, t } = distToSegment2D(xRel, zRel, rA[0], rA[2], rB[0], rB[2]);
          if (dist < 16) {
            const roadY = rA[1] + (rB[1] - rA[1]) * t;
            const carveY = roadY - 0.85;
            if (y > carveY) {
              const blend = smoothstepRange(8, 16, dist);
              y = carveY + (y - carveY) * blend;
            }
          }
        }
      }
      for (const plazaDeck of [
        ENOSHIMA_DRIVE_DECK_PLATFORMS_REL.bridgeSouthPlaza,
        ENOSHIMA_DRIVE_DECK_PLATFORMS_REL.vermilionToriiPlaza,
        ENOSHIMA_DRIVE_DECK_PLATFORMS_REL.zuishinmonHetsumiyaPlaza,
      ]) {
        const isInPlazaCarve =
          Math.abs(xRel - plazaDeck.cx) < plazaDeck.halfX + 6 &&
          Math.abs(zRel - plazaDeck.cz) < plazaDeck.halfZ + 6;
        if (isInPlazaCarve) {
          y = Math.min(y, plazaDeck.topY - 0.85);
        }
      }

      // 湘南港マリーナ水面（浮き桟橋と係留ヨットの間へ海面を通す）
      const inMarinaBasin =
        xRel > COORDS.yachtHarbor[0] + 2 &&
        xRel < COORDS.yachtHarbor[0] + 144 &&
        zRel > COORDS.yachtHarbor[1] + 10 &&
        zRel < COORDS.yachtHarbor[1] + 105;
      const inHarborNorthQuay =
        xRel > COORDS.yachtHarbor[0] - 98 &&
        xRel < COORDS.yachtHarbor[0] + 152 &&
        zRel > COORDS.yachtHarbor[1] - 48 &&
        zRel <= COORDS.yachtHarbor[1] + 10;
      const inHarborWestQuay =
        xRel > COORDS.yachtHarbor[0] - 98 &&
        xRel <= COORDS.yachtHarbor[0] + 2 &&
        zRel > COORDS.yachtHarbor[1] + 10 &&
        zRel < COORDS.yachtHarbor[1] + 108;
      if (inMarinaBasin) {
        y = -1.25;
      } else if (inHarborNorthQuay || inHarborWestQuay) {
        y = Math.min(y, 1.15);
      }

      // 稚児ヶ淵の岩棚を邪魔しないよう海食崖裾を抑える
      const distChigo = Math.hypot(xRel - COORDS.chigogafuchi[0], zRel - COORDS.chigogafuchi[1]);
      if (distChigo < 46) {
        const target = 0.2;
        const blend = smoothstepRange(30, 46, distChigo);
        y = Math.min(y, target + (y - target) * blend);
      }

      // 仲見世・石段・瑞心門・辺津宮コリドーを舗装/石段より下へ彫り込む
      for (const seg of approachCorridor) {
        const { dist, t } = distToSegment2D(xRel, zRel, seg.ax, seg.az, seg.bx, seg.bz);
        if (dist < 22) {
          const segY = seg.ay + (seg.by - seg.ay) * t;
          const carveY = segY - 1.85;
          if (y > carveY) {
            const blend = smoothstepRange(10, 22, dist);
            y = carveY + (y - carveY) * blend;
          }
        }
      }
      const distZuishin = Math.hypot(xRel - COORDS.zuishinmon[0], zRel - COORDS.zuishinmon[1]);
      if (distZuishin < 14) {
        y = Math.min(y, 44.2);
      }
      const distHetsu = Math.hypot(xRel - COORDS.hetsumiya[0], zRel - COORDS.hetsumiya[1]);
      if (distHetsu < 16) {
        y = Math.min(y, 44.5);
      }

      // サムエル・コッキング苑広場（シーキャンドル台座下のタイル面を露出）
      const distGarden = Math.hypot(xRel - COORDS.seaCandle[0], zRel - COORDS.seaCandle[1]);
      if (distGarden < 44) {
        const target = 56.4;
        if (y > target) {
          const blend = smoothstepRange(30, 44, distGarden);
          y = target + (y - target) * blend;
        }
      }

      pos.setXYZ(i, xRel, y, zRel);
    }
    geo.computeVertexNormals();

    const norm = geo.attributes.normal as THREE.BufferAttribute;
    for (let i = 0; i < pos.count; i += 1) {
      const y = pos.getY(i);
      const ny = norm.getY(i);
      const zRel = pos.getZ(i);
      const xRel = pos.getX(i);

      let r = 0.4;
      let g = 0.49;
      let b = 0.34;

      const isUnderSea = y < 0.05;
      const isSteepCliff = ny < 0.8 && y >= 1.0;
      const isBeach = y >= 0.05 && y < 2.6 && zRel < 220;
      const isHarborOrSpa = y >= 0.5 && y < 4.5 && xRel > -1860 && zRel > 440;

      if (isUnderSea) {
        r = 0.16;
        g = 0.21;
        b = 0.23;
      } else if (isSteepCliff) {
        // 鎌倉・江の島特有の暗灰褐色凝灰岩海食崖
        r = 0.42;
        g = 0.4;
        b = 0.37;
      } else if (isBeach) {
        // 片瀬東浜・西浜の暗褐色火山砂
        r = 0.4;
        g = 0.38;
        b = 0.34;
      } else if (isHarborOrSpa) {
        r = 0.59;
        g = 0.6;
        b = 0.59;
      } else if (y < 11.0) {
        r = 0.52;
        g = 0.53;
        b = 0.51;
      } else {
        // 山頂部の常緑樹林（明るめに持ち上げて夕日・月光・ディテール乗算で黒潰れしないトーン）
        r = 0.38 + Math.min(0.11, y * 0.0014);
        g = 0.5 + Math.min(0.13, y * 0.0016);
        b = 0.32;
      }

      colors[i * 3 + 0] = r;
      colors[i * 3 + 1] = g;
      colors[i * 3 + 2] = b;
    }
    geo.setAttribute("color", new THREE.BufferAttribute(colors, 3));

    const detailMap = this.getDemDetailTexture();
    const demMat = new THREE.MeshStandardMaterial({
      vertexColors: true,
      roughness: 0.92,
      metalness: 0.02,
      polygonOffset: true,
      polygonOffsetFactor: 1,
      polygonOffsetUnits: 1,
    });
    if (detailMap) {
      demMat.map = detailMap;
    }
    const cliffTex = this.textures.cliffRock.map;
    const sandTex = this.textures.beachSand.map;
    const foliageTex = this.textures.coastalFoliage.map;
    const groundTex = this.textures.retainingConcrete.map;
    const canTriplanar = Boolean(cliffTex && sandTex && foliageTex && groundTex);
    if (canTriplanar) {
      // 急斜面は 1024px cliffRock、海岸は beachSand、山頂尾根は coastalFoliage をワールド空間トライプラナー合成
      demMat.customProgramCacheKey = () => "enoshima-island-triplanar-v1";
      demMat.onBeforeCompile = (shader) => {
        shader.uniforms.uCliffTex = { value: cliffTex };
        shader.uniforms.uSandTex = { value: sandTex };
        shader.uniforms.uFoliageTex = { value: foliageTex };
        shader.uniforms.uGroundTex = { value: groundTex };
        shader.vertexShader = shader.vertexShader
          .replace(
            "#include <common>",
            `#include <common>
varying vec3 vEnoshimaLocalPos;
varying vec3 vEnoshimaWorldNormal;`,
          )
          .replace(
            "#include <begin_vertex>",
            `#include <begin_vertex>
vEnoshimaLocalPos = transformed;
vEnoshimaWorldNormal = normalize(mat3(modelMatrix) * objectNormal);`,
          );
        shader.fragmentShader = shader.fragmentShader
          .replace(
            "#include <common>",
            `#include <common>
uniform sampler2D uCliffTex;
uniform sampler2D uSandTex;
uniform sampler2D uFoliageTex;
uniform sampler2D uGroundTex;
varying vec3 vEnoshimaLocalPos;
varying vec3 vEnoshimaWorldNormal;
vec3 enoSampleTriplanar(sampler2D tex, vec3 p, vec3 bw, float scale) {
  vec2 uvX = p.zy * scale;
  vec2 uvY = p.xz * scale;
  vec2 uvZ = p.xy * scale;
  return texture2D(tex, uvX).rgb * bw.x +
         texture2D(tex, uvY).rgb * bw.y +
         texture2D(tex, uvZ).rgb * bw.z;
}`,
          )
          .replace(
            "#include <color_fragment>",
            `#include <color_fragment>
vec3 enoN = normalize(vEnoshimaWorldNormal);
vec3 enoBw = pow(max(abs(enoN), vec3(0.0001)), vec3(4.0));
enoBw /= max(enoBw.x + enoBw.y + enoBw.z, 0.0001);
vec3 enoP = vEnoshimaLocalPos;
vec3 enoCliff = mix(
  enoSampleTriplanar(uCliffTex, enoP, enoBw, 0.022),
  enoSampleTriplanar(uCliffTex, enoP + vec3(17.3, 5.1, 11.7), enoBw, 0.075),
  0.42
);
vec3 enoSand = mix(
  enoSampleTriplanar(uSandTex, enoP, enoBw, 0.03),
  enoSampleTriplanar(uSandTex, enoP + vec3(9.4, 0.0, 23.1), enoBw, 0.09),
  0.35
);
vec3 enoFoliage = mix(
  enoSampleTriplanar(uFoliageTex, enoP, enoBw, 0.028),
  enoSampleTriplanar(uFoliageTex, enoP + vec3(13.2, 2.7, 19.5), enoBw, 0.088),
  0.45
);
vec3 enoGround = mix(
  enoSampleTriplanar(uGroundTex, enoP, enoBw, 0.026),
  enoSampleTriplanar(uGroundTex, enoP + vec3(4.1, 8.3, 15.9), enoBw, 0.08),
  0.35
);
// Why not ここで pow(..., vec3(2.2)) で再ガンマ展開しないか:
// uCliffTex/uSandTex/uFoliageTex/uGroundTex は SRGBColorSpace (WebGL2 GL_SRGB8_ALPHA8) で
// アップロード済みのため texture2D() 時点で既にハードウェア Linear 展開されており、
// 追加の pow(2.2) は二重ガンマ変換（約 ^4.84）による過剰な暗化・彩度破綻を引き起こすため。
float enoSlopeUp = smoothstep(0.62, 0.84, enoN.y);
float enoCliffMask = 1.0 - enoSlopeUp;
float enoBeachMask = (1.0 - smoothstep(1.2, 4.2, enoP.y)) * enoSlopeUp;
float enoForestMask = smoothstep(7.5, 16.0, enoP.y) * smoothstep(0.52, 0.78, enoN.y);
float enoWetMask = 1.0 - smoothstep(-0.3, 1.8, enoP.y);
vec3 enoCol = mix(enoGround * 0.9, enoFoliage * 1.18, enoForestMask);
enoCol = mix(enoCol, enoSand * 1.04, enoBeachMask);
enoCol = mix(enoCol, enoCliff * 1.1, enoCliffMask);
enoCol = mix(enoCol, enoCol * 0.56, enoWetMask * 0.72);
diffuseColor.rgb = mix(enoCol, enoCol * (0.85 + 0.3 * diffuseColor.rgb), 0.35);`,
          )
          .replace(
            "#include <roughnessmap_fragment>",
            `#include <roughnessmap_fragment>
float enoWetR = 1.0 - smoothstep(-0.3, 1.6, vEnoshimaLocalPos.y);
roughnessFactor = mix(roughnessFactor, 0.24, enoWetR * 0.72);`,
          );
      };
    }
    const mat = this.trackMat(demMat);
    const mesh = new THREE.Mesh(geo, mat);
    mesh.name = "EnoshimaIslandDemMesh";
    mesh.receiveShadow = true;
    mesh.castShadow = true;
    this.demTerrainGroup.add(mesh);
  }

  private buildRoute134Extension(): void {
    // 視覚メッシュは xRel = -245.0（Route134Carriageway 西端）から開始して Z-fighting 無しでシームレス接続
    const r134VisualPts = ENOSHIMA_R134_WEST_POINTS.slice(1);
    const roadGeo = this.trackGeo(buildRibbonGeometry(r134VisualPts, 6.4, 0.08));
    const roadMat = this.trackMat(
      createEnoshimaStandardMaterial(this.textures.asphalt, {
        repeatX: 1,
        repeatY: 1,
        normalScaleOverride: 0.16,
        polygonOffset: true,
      }),
    );
    const road = new THREE.Mesh(roadGeo, roadMat);
    road.name = "Route134WestExtension";
    road.receiveShadow = true;
    this.group.add(road);

    // オレンジ中央線
    const centerGeo = this.trackGeo(
      buildRibbonGeometry(
        r134VisualPts.map(([x, y, z]) => [x, y + 0.025, z] as const),
        0.13,
        0.2,
      ),
    );
    const centerMat = this.trackMat(
      createEnoshimaStandardMaterial(this.textures.decalOrangeCenter, {
        polygonOffset: true,
      }),
    );
    this.group.add(new THREE.Mesh(centerGeo, centerMat));

    // R134 西延長の両路肩白線
    const shoulderWhiteMat = this.trackMat(
      new THREE.MeshStandardMaterial({
        color: 0xd8dad6,
        roughness: 0.84,
        polygonOffset: true,
        polygonOffsetFactor: -2,
        polygonOffsetUnits: -2,
      }),
    );
    const buildOffsetPolyline = (
      pts: ReadonlyArray<readonly [number, number, number]>,
      lateralOffsetM: number,
      yOffsetM: number,
    ): Array<readonly [number, number, number]> =>
      pts.map(([cx, cy, cz], idx) => {
        const prev = pts[Math.max(0, idx - 1)]!;
        const next = pts[Math.min(pts.length - 1, idx + 1)]!;
        const tx = next[0] - prev[0];
        const tz = next[2] - prev[2];
        const len = Math.max(1e-4, Math.hypot(tx, tz));
        // 進行方向に対する左側ベクトル = (tz/len, -tx/len)
        const lx = tz / len;
        const lz = -tx / len;
        return [cx + lx * lateralOffsetM, cy + yOffsetM, cz + lz * lateralOffsetM] as const;
      });

    for (const sideOffset of [-5.2, 5.2]) {
      const shoulderMesh = new THREE.Mesh(
        this.trackGeo(
          buildRibbonGeometry(buildOffsetPolyline(r134VisualPts, sideOffset, 0.022), 0.1, 0.12),
        ),
        shoulderWhiteMat,
      );
      this.group.add(shoulderMesh);
    }

    // 片瀬・江の島大橋北詰ジャンクション広場（R134 西延長 ↔ 江の島大橋の広幅接続面）
    const junctionDeck = ENOSHIMA_DRIVE_DECK_PLATFORMS_REL.kataseJunction;
    const junctionGeo = this.trackGeo(
      new THREE.BoxGeometry(junctionDeck.halfX * 2, 1.4, junctionDeck.halfZ * 2),
    );
    const junctionApron = new THREE.Mesh(junctionGeo, roadMat);
    junctionApron.name = "KataseBridgeJunctionApron";
    junctionApron.position.set(junctionDeck.cx, junctionDeck.topY - 0.7, junctionDeck.cz);
    junctionApron.receiveShadow = true;
    this.group.add(junctionApron);

    // 島内連続シーサイドドライブ道路（江の島大橋南詰 → えのすぱ駐車場 → 湘南港ヨットハーバー北岸壁）
    const islandRoadGeo = this.trackGeo(
      buildRibbonGeometry(ENOSHIMA_ISLAND_DRIVE_POINTS, 5.4, 0.08),
    );
    const islandRoad = new THREE.Mesh(islandRoadGeo, roadMat);
    islandRoad.name = "EnoshimaIslandSeasideDrive";
    islandRoad.receiveShadow = true;
    this.group.add(islandRoad);

    const islandCenter = new THREE.Mesh(
      this.trackGeo(
        buildRibbonGeometry(
          ENOSHIMA_ISLAND_DRIVE_POINTS.map(([x, y, z]) => [x, y + 0.024, z] as const),
          0.11,
          0.2,
        ),
      ),
      centerMat,
    );
    this.group.add(islandCenter);

    for (const sideOffset of [-4.4, 4.4]) {
      const islandShoulder = new THREE.Mesh(
        this.trackGeo(
          buildRibbonGeometry(
            buildOffsetPolyline(ENOSHIMA_ISLAND_DRIVE_POINTS, sideOffset, 0.02),
            0.09,
            0.12,
          ),
        ),
        shoulderWhiteMat,
      );
      this.group.add(islandShoulder);
    }

    // 島内シーサイド道路の海側（北東側）ガードレール視覚メッシュ（駐車場横断区間は開放）
    const guardrailMat = this.trackMat(
      createEnoshimaStandardMaterial(this.textures.galvanizedMetal, {
        colorOverride: 0xd0d4d8,
        roughnessOverride: 0.52,
        metalnessOverride: 0.42,
      }),
    );
    const addSeaGuardrailForPoints = (
      pts: ReadonlyArray<readonly [number, number, number]>,
      lateralOffsetM: number,
      skipSegmentPredicate: (segIdx: number, midX: number, midZ: number) => boolean,
    ): void => {
      const postGeo = this.trackGeo(new THREE.CylinderGeometry(0.055, 0.06, 0.92, 6));
      for (let i = 0; i < pts.length - 1; i += 1) {
        const a = pts[i]!;
        const b = pts[i + 1]!;
        const midX = (a[0] + b[0]) * 0.5;
        const midZ = (a[2] + b[2]) * 0.5;
        if (skipSegmentPredicate(i, midX, midZ)) {
          continue;
        }
        const dx = b[0] - a[0];
        const dy = b[1] - a[1];
        const dz = b[2] - a[2];
        const len = Math.hypot(dx, dz);
        if (len < 2.0) {
          continue;
        }
        const lx = dz / len;
        const lz = -dx / len;
        const yaw = Math.atan2(dx, dz);
        const pitch = Math.atan2(dy, len);
        const railGeo = this.trackGeo(new THREE.BoxGeometry(0.14, 0.28, len));
        const rail = new THREE.Mesh(railGeo, guardrailMat);
        rail.position.set(
          midX + lx * lateralOffsetM,
          (a[1] + b[1]) * 0.5 + 0.64,
          midZ + lz * lateralOffsetM,
        );
        rail.rotation.order = "YXZ";
        rail.rotation.set(-pitch, yaw, 0);
        this.group.add(rail);

        const postCount = Math.max(2, Math.floor(len / 8));
        for (let k = 0; k <= postCount; k += 1) {
          const u = k / postCount;
          const post = new THREE.Mesh(postGeo, guardrailMat);
          post.position.set(
            a[0] + dx * u + lx * lateralOffsetM,
            a[1] + dy * u + 0.46,
            a[2] + dz * u + lz * lateralOffsetM,
          );
          this.group.add(post);
        }
      }
    };
    addSeaGuardrailForPoints(r134VisualPts, 6.25, (_segIdx, mx, mz) => {
      const distToJunction = Math.hypot(mx - junctionDeck.cx, mz - junctionDeck.cz);
      return distToJunction < 42.0;
    });
    addSeaGuardrailForPoints(
      ENOSHIMA_ISLAND_DRIVE_POINTS,
      5.25,
      (segIdx) => segIdx === 4 || segIdx === 7,
    );

    // 片瀬東浜・西浜の連続砂浜ゾーン（ジオメトリに水平回転を焼き込み +Y 法線保証）
    const sandMat = this.trackMat(
      createEnoshimaStandardMaterial(this.textures.beachSand, {
        repeatX: 28,
        repeatY: 6,
        colorOverride: 0xd0cec8,
        roughnessOverride: 0.92,
        normalScaleOverride: 0.12,
      }),
    );
    const eastBeachGeo = this.trackGeo(new THREE.PlaneGeometry(540, 82, 24, 4));
    eastBeachGeo.rotateX(-Math.PI * 0.5);
    const eastBeach = new THREE.Mesh(eastBeachGeo, sandMat);
    eastBeach.name = "KataseEastBeach";
    eastBeach.position.set(-1420, 0.85, -95);
    eastBeach.rotation.y = -0.14;
    eastBeach.receiveShadow = true;
    this.group.add(eastBeach);

    const westBeachGeo = this.trackGeo(new THREE.PlaneGeometry(620, 96, 24, 4));
    westBeachGeo.rotateX(-Math.PI * 0.5);
    const westBeach = new THREE.Mesh(westBeachGeo, sandMat);
    westBeach.name = "KataseWestBeach";
    westBeach.position.set(-2060, 0.78, -110);
    westBeach.rotation.y = 0.16;
    westBeach.receiveShadow = true;
    this.group.add(westBeach);
  }

  /**
   * 双子海橋: 東側「江の島大橋」（2車線車道）＆西側「江の島弁天橋」（歩行者プロムナード）。
   */
  private buildTwinSeaBridges(): void {
    const segs = 32;
    const ohashiPts: Array<readonly [number, number, number]> = [];
    const bentenPts: Array<readonly [number, number, number]> = [];
    for (let i = 0; i <= segs; i += 1) {
      const t = i / segs;
      const cx = BRIDGE_NORTH_REL.x + BRIDGE_VEC_X * t;
      const cz = BRIDGE_NORTH_REL.y + BRIDGE_VEC_Z * t;
      const archY =
        ENOSHIMA_BRIDGE_SPEC.endElevationM +
        (ENOSHIMA_BRIDGE_SPEC.crestElevationM - ENOSHIMA_BRIDGE_SPEC.endElevationM) *
          Math.sin(t * Math.PI);
      ohashiPts.push([cx + BRIDGE_EAST_X * 6.5, archY, cz + BRIDGE_EAST_Z * 6.5]);
      bentenPts.push([cx - BRIDGE_EAST_X * 7.8, archY + 0.08, cz - BRIDGE_EAST_Z * 7.8]);
    }
    this.ohashiRoutePoints = ohashiPts;

    // 江の島大橋（車道）
    const ohashiMat = this.trackMat(
      createEnoshimaStandardMaterial(this.textures.asphalt, {
        normalScaleOverride: 0.16,
      }),
    );
    const ohashiDeck = new THREE.Mesh(
      this.trackGeo(buildRibbonGeometry(ohashiPts, 5.8, 0.08)),
      ohashiMat,
    );
    ohashiDeck.name = "EnoshimaOhashiDeck";
    ohashiDeck.receiveShadow = true;
    ohashiDeck.castShadow = true;
    this.group.add(ohashiDeck);

    // 弁天橋（歩行者プロムナード: 1024px bridgeTile PBR、チェッカー感なし）
    const bentenMat = this.trackMat(
      createEnoshimaStandardMaterial(this.textures.bridgeTile, {
        repeatX: 2.0,
        repeatY: 1,
        normalScaleOverride: 0.22,
      }),
    );
    const bentenDeck = new THREE.Mesh(
      this.trackGeo(buildRibbonGeometry(bentenPts, 4.8, 0.25)),
      bentenMat,
    );
    bentenDeck.name = "EnoshimaBentenBridgeDeck";
    bentenDeck.receiveShadow = true;
    bentenDeck.castShadow = true;
    this.group.add(bentenDeck);

    // 弁天橋・点字ブロック誘導ライン（歩行者側）
    const tactileMat = this.trackMat(
      createEnoshimaStandardMaterial(this.textures.tactilePaving, {
        repeatX: 1,
        repeatY: 1,
        normalScaleOverride: 0.26,
      }),
    );
    const bentenTactile = new THREE.Mesh(
      this.trackGeo(
        buildRibbonGeometry(
          bentenPts.map(
            ([x, y, z]) => [x + BRIDGE_EAST_X * 1.4, y + 0.018, z + BRIDGE_EAST_Z * 1.4] as const,
          ),
          0.22,
          2.0,
        ),
      ),
      tactileMat,
    );
    bentenTactile.name = "BentenBridgeTactileLine";
    this.group.add(bentenTactile);

    // 橋桁・コンクリート側面スラブ & 海中橋脚 (12_benten_bridge_approach.jpg)
    const pierMat = this.trackMat(
      createEnoshimaStandardMaterial(this.textures.retainingConcrete, {
        colorOverride: 0x9aa0a6,
        roughnessOverride: 0.9,
        normalScaleOverride: 0.16,
      }),
    );
    const railMat = this.trackMat(
      createEnoshimaStandardMaterial(this.textures.galvanizedMetal, {
        colorOverride: 0xd0d4d8,
        roughnessOverride: 0.52,
        metalnessOverride: 0.38,
      }),
    );
    const jointMat = this.trackMat(
      createEnoshimaStandardMaterial(this.textures.galvanizedMetal, {
        colorOverride: 0x4b4f54,
        roughnessOverride: 0.56,
        metalnessOverride: 0.62,
      }),
    );
    const whiteLineMat = this.trackMat(
      new THREE.MeshStandardMaterial({
        color: 0xd8dad6,
        roughness: 0.82,
        polygonOffset: true,
        polygonOffsetFactor: -2,
        polygonOffsetUnits: -2,
      }),
    );
    const tireWearMat = this.trackMat(
      new THREE.MeshStandardMaterial({
        color: 0x202226,
        transparent: true,
        opacity: 0.24,
        roughness: 0.52,
        depthWrite: false,
      }),
    );
    const ohashiCenterMat = this.trackMat(
      createEnoshimaStandardMaterial(this.textures.decalOrangeCenter, {
        polygonOffset: true,
      }),
    );
    const ohashiCenter = new THREE.Mesh(
      this.trackGeo(
        buildRibbonGeometry(
          ohashiPts.map(([x, y, z]) => [x, y + 0.025, z] as const),
          0.12,
          0.2,
        ),
      ),
      ohashiCenterMat,
    );
    this.group.add(ohashiCenter);

    // 江の島大橋 白線（両路肩）＋タイヤ痕摩耗帯
    for (const side of [-1, 1]) {
      const shoulder = new THREE.Mesh(
        this.trackGeo(
          buildRibbonGeometry(
            ohashiPts.map(
              ([x, y, z]) =>
                [
                  x + BRIDGE_EAST_X * side * 4.85,
                  y + 0.022,
                  z + BRIDGE_EAST_Z * side * 4.85,
                ] as const,
            ),
            0.09,
            0.12,
          ),
        ),
        whiteLineMat,
      );
      this.group.add(shoulder);

      for (const rut of [-0.75, 0.75]) {
        const wear = new THREE.Mesh(
          this.trackGeo(
            buildRibbonGeometry(
              ohashiPts.map(
                ([x, y, z]) =>
                  [
                    x + BRIDGE_EAST_X * (side * 2.4 + rut),
                    y + 0.015,
                    z + BRIDGE_EAST_Z * (side * 2.4 + rut),
                  ] as const,
              ),
              0.38,
              0.08,
            ),
          ),
          tireWearMat,
        );
        this.group.add(wear);
      }
    }

    // コンクリート桁厚・側面ファサード
    const ohashiGirder = new THREE.Mesh(
      this.trackGeo(buildBridgeGirderGeometry(ohashiPts, 5.95, 1.05)),
      pierMat,
    );
    ohashiGirder.receiveShadow = true;
    ohashiGirder.castShadow = true;
    this.group.add(ohashiGirder);

    const bentenGirder = new THREE.Mesh(
      this.trackGeo(buildBridgeGirderGeometry(bentenPts, 4.95, 0.92)),
      pierMat,
    );
    bentenGirder.receiveShadow = true;
    bentenGirder.castShadow = true;
    this.group.add(bentenGirder);

    const segLenM = BRIDGE_LEN_M / segs;
    const pierGeo = this.trackGeo(new THREE.CylinderGeometry(1.02, 1.22, 10.0, 10));
    const ohashiRailGeo = this.trackGeo(new THREE.BoxGeometry(0.14, 0.11, segLenM + 0.18));
    const bentenTopRailGeo = this.trackGeo(new THREE.BoxGeometry(0.11, 0.08, segLenM + 0.18));
    const bentenMidRailGeo = this.trackGeo(new THREE.BoxGeometry(0.06, 0.05, segLenM + 0.14));
    const slimPostGeo = this.trackGeo(new THREE.CylinderGeometry(0.042, 0.048, 1.08, 6));
    const ohashiCurbGeo = this.trackGeo(new THREE.BoxGeometry(0.36, 0.42, segLenM + 0.18));
    const bentenCurbGeo = this.trackGeo(new THREE.BoxGeometry(0.28, 0.22, segLenM + 0.18));
    const expJointOhashiGeo = this.trackGeo(new THREE.BoxGeometry(11.6, 0.04, 0.34));
    const expJointBentenGeo = this.trackGeo(new THREE.BoxGeometry(9.6, 0.04, 0.26));

    // 弁天橋の密な垂直バラスター支柱（約 1.6m ピッチ、InstancedMesh で軽量描画）
    const balusterCount = Math.floor(BRIDGE_LEN_M / 1.6);
    const balusterGeo = this.trackGeo(new THREE.CylinderGeometry(0.025, 0.028, 0.98, 5));
    const balusterInst = new THREE.InstancedMesh(balusterGeo, railMat, balusterCount * 2);
    balusterInst.name = "BentenBridgeBalusters";
    const dummy = new THREE.Object3D();
    let bIdx = 0;
    for (let k = 0; k < balusterCount; k += 1) {
      const t = (k + 0.5) / balusterCount;
      const cx = BRIDGE_NORTH_REL.x + BRIDGE_VEC_X * t - BRIDGE_EAST_X * 7.8;
      const cz = BRIDGE_NORTH_REL.y + BRIDGE_VEC_Z * t - BRIDGE_EAST_Z * 7.8;
      const archY =
        ENOSHIMA_BRIDGE_SPEC.endElevationM +
        (ENOSHIMA_BRIDGE_SPEC.crestElevationM - ENOSHIMA_BRIDGE_SPEC.endElevationM) *
          Math.sin(t * Math.PI) +
        0.08;
      for (const side of [-1, 1]) {
        dummy.position.set(
          cx + BRIDGE_EAST_X * side * 4.72,
          archY + 0.56,
          cz + BRIDGE_EAST_Z * side * 4.72,
        );
        dummy.rotation.set(0, 0, 0);
        dummy.scale.setScalar(1);
        dummy.updateMatrix();
        balusterInst.setMatrixAt(bIdx, dummy.matrix);
        bIdx += 1;
      }
    }
    balusterInst.instanceMatrix.needsUpdate = true;
    this.group.add(balusterInst);

    // 橋詰の花崗岩親柱（北詰・南詰）＋弁天橋展望ベンチ
    const pillarMat = this.trackMat(
      createEnoshimaStandardMaterial(this.textures.plazaGranite, {
        repeatX: 1,
        repeatY: 1,
        colorOverride: 0xbcb8b0,
      }),
    );
    const pillarGeo = this.trackGeo(new THREE.BoxGeometry(0.68, 1.55, 0.68));
    for (const endIdx of [0, segs]) {
      for (const [pts, hw] of [
        [ohashiPts, 5.7],
        [bentenPts, 4.7],
      ] as const) {
        const p = pts[endIdx]!;
        for (const side of [-1, 1]) {
          const pillar = new THREE.Mesh(pillarGeo, pillarMat);
          pillar.position.set(
            p[0] + BRIDGE_EAST_X * side * hw,
            p[1] + 0.78,
            p[2] + BRIDGE_EAST_Z * side * hw,
          );
          pillar.rotation.y = BRIDGE_YAW_RAD;
          pillar.castShadow = true;
          pillar.receiveShadow = true;
          this.group.add(pillar);
        }
      }
    }

    const woodBenchMat = this.trackMat(
      createEnoshimaStandardMaterial(this.textures.weatheredWood, {
        colorOverride: 0xb8a288,
        roughnessOverride: 0.84,
      }),
    );
    for (const t of [0.22, 0.42, 0.62, 0.82]) {
      const cx = BRIDGE_NORTH_REL.x + BRIDGE_VEC_X * t - BRIDGE_EAST_X * 7.8;
      const cz = BRIDGE_NORTH_REL.y + BRIDGE_VEC_Z * t - BRIDGE_EAST_Z * 7.8;
      const archY =
        ENOSHIMA_BRIDGE_SPEC.endElevationM +
        (ENOSHIMA_BRIDGE_SPEC.crestElevationM - ENOSHIMA_BRIDGE_SPEC.endElevationM) *
          Math.sin(t * Math.PI) +
        0.08;
      const seat = new THREE.Mesh(
        this.trackGeo(new THREE.BoxGeometry(0.5, 0.08, 1.9)),
        woodBenchMat,
      );
      seat.position.set(cx + BRIDGE_EAST_X * 3.85, archY + 0.44, cz + BRIDGE_EAST_Z * 3.85);
      seat.rotation.y = BRIDGE_YAW_RAD;
      seat.castShadow = true;
      this.group.add(seat);
      for (const lz of [-0.72, 0.72]) {
        const leg = new THREE.Mesh(
          this.trackGeo(new THREE.BoxGeometry(0.42, 0.42, 0.08)),
          jointMat,
        );
        leg.position.set(
          cx + BRIDGE_EAST_X * 3.85 + BRIDGE_DIR_X * lz,
          archY + 0.21,
          cz + BRIDGE_EAST_Z * 3.85 + BRIDGE_DIR_Z * lz,
        );
        leg.rotation.y = BRIDGE_YAW_RAD;
        this.group.add(leg);
      }
    }

    // 約 32m おきの鋼製伸縮継手（エクスパンションジョイント）
    const jointStep = Math.max(1, Math.round((32.0 / BRIDGE_LEN_M) * segs));
    for (let i = jointStep; i < segs; i += jointStep) {
      const oPt = ohashiPts[i]!;
      const bPt = bentenPts[i]!;
      const oj = new THREE.Mesh(expJointOhashiGeo, jointMat);
      oj.position.set(oPt[0], oPt[1] + 0.025, oPt[2]);
      oj.rotation.y = BRIDGE_YAW_RAD;
      this.group.add(oj);

      const bj = new THREE.Mesh(expJointBentenGeo, jointMat);
      bj.position.set(bPt[0], bPt[1] + 0.025, bPt[2]);
      bj.rotation.y = BRIDGE_YAW_RAD;
      this.group.add(bj);
    }

    for (let i = 0; i <= segs; i += 1) {
      const oPt = ohashiPts[i]!;
      const bPt = bentenPts[i]!;
      // 海中橋脚の天端は base[1] - 0.6（桁下に完全に納め突き抜け防止）
      if (i > 0 && i < segs && i % 2 === 0) {
        for (const base of [oPt, bPt]) {
          for (const lat of [-3.2, 3.2]) {
            const pier = new THREE.Mesh(pierGeo, pierMat);
            pier.position.set(
              base[0] + BRIDGE_EAST_X * lat,
              base[1] - 5.6,
              base[2] + BRIDGE_EAST_Z * lat,
            );
            this.group.add(pier);
          }
        }
      }
      if (i < segs) {
        for (const side of [-1, 1]) {
          const post = new THREE.Mesh(slimPostGeo, railMat);
          post.position.set(
            bPt[0] + BRIDGE_EAST_X * side * 4.72,
            bPt[1] + 0.54,
            bPt[2] + BRIDGE_EAST_Z * side * 4.72,
          );
          this.group.add(post);

          const oPost = new THREE.Mesh(slimPostGeo, railMat);
          oPost.position.set(
            oPt[0] + BRIDGE_EAST_X * side * 5.72,
            oPt[1] + 0.54,
            oPt[2] + BRIDGE_EAST_Z * side * 5.72,
          );
          this.group.add(oPost);
        }
      }
      if (i < segs) {
        const oNext = ohashiPts[i + 1]!;
        const bNext = bentenPts[i + 1]!;
        const segPitch = Math.atan2(
          oNext[1] - oPt[1],
          Math.hypot(oNext[0] - oPt[0], oNext[2] - oPt[2]),
        );
        const oMidX = (oPt[0] + oNext[0]) * 0.5;
        const oMidY = (oPt[1] + oNext[1]) * 0.5;
        const oMidZ = (oPt[2] + oNext[2]) * 0.5;
        const bMidX = (bPt[0] + bNext[0]) * 0.5;
        const bMidY = (bPt[1] + bNext[1]) * 0.5;
        const bMidZ = (bPt[2] + bNext[2]) * 0.5;
        for (const side of [-1, 1]) {
          const oCurb = new THREE.Mesh(ohashiCurbGeo, pierMat);
          oCurb.position.set(
            oMidX + BRIDGE_EAST_X * side * 5.65,
            oMidY + 0.2,
            oMidZ + BRIDGE_EAST_Z * side * 5.65,
          );
          oCurb.rotation.order = "YXZ";
          oCurb.rotation.y = BRIDGE_YAW_RAD;
          oCurb.rotation.x = -segPitch;
          this.group.add(oCurb);

          const bCurb = new THREE.Mesh(bentenCurbGeo, pierMat);
          bCurb.position.set(
            bMidX + BRIDGE_EAST_X * side * 4.72,
            bMidY + 0.1,
            bMidZ + BRIDGE_EAST_Z * side * 4.72,
          );
          bCurb.rotation.order = "YXZ";
          bCurb.rotation.y = BRIDGE_YAW_RAD;
          bCurb.rotation.x = -segPitch;
          this.group.add(bCurb);

          const oBar = new THREE.Mesh(ohashiRailGeo, railMat);
          oBar.position.set(
            oMidX + BRIDGE_EAST_X * side * 5.72,
            oMidY + 1.06,
            oMidZ + BRIDGE_EAST_Z * side * 5.72,
          );
          oBar.rotation.order = "YXZ";
          oBar.rotation.y = BRIDGE_YAW_RAD;
          oBar.rotation.x = -segPitch;
          this.group.add(oBar);

          const bTop = new THREE.Mesh(bentenTopRailGeo, railMat);
          bTop.position.set(
            bMidX + BRIDGE_EAST_X * side * 4.72,
            bMidY + 1.05,
            bMidZ + BRIDGE_EAST_Z * side * 4.72,
          );
          bTop.rotation.order = "YXZ";
          bTop.rotation.y = BRIDGE_YAW_RAD;
          bTop.rotation.x = -segPitch;
          this.group.add(bTop);

          const bMid = new THREE.Mesh(bentenMidRailGeo, railMat);
          bMid.position.set(
            bMidX + BRIDGE_EAST_X * side * 4.72,
            bMidY + 0.56,
            bMidZ + BRIDGE_EAST_Z * side * 4.72,
          );
          bMid.rotation.order = "YXZ";
          bMid.rotation.y = BRIDGE_YAW_RAD;
          bMid.rotation.x = -segPitch;
          this.group.add(bMid);
        }
      }
    }
  }

  private buildKataseGatewayAndSubana(): void {
    const plazaMat = this.trackMat(
      createEnoshimaStandardMaterial(this.textures.plazaGranite, {
        repeatX: 12,
        repeatY: 16,
        normalScaleOverride: 0.22,
      }),
    );
    // p3_10 駅前アプローチ全体（10_katase_enoshima_station_ext.jpg 準拠・plazaGranite）
    const plaza = new THREE.Mesh(this.trackGeo(new THREE.BoxGeometry(52, 1.4, 72)), plazaMat);
    plaza.name = "KataseStationPlaza";
    plaza.position.set(COORDS.kataseSta[0], 2.1, COORDS.kataseSta[1] + 19);
    plaza.receiveShadow = true;
    this.group.add(plaza);

    // 改札中央アーチへ真っすぐ伸びる黄色点字誘導ブロック
    const tactileMat = this.trackMat(
      createEnoshimaStandardMaterial(this.textures.tactilePaving, { repeatX: 1, repeatY: 48 }),
    );
    const tacStrip = new THREE.Mesh(
      this.trackGeo(new THREE.BoxGeometry(0.45, 0.02, 34)),
      tactileMat,
    );
    tacStrip.position.set(COORDS.kataseSta[0], 2.815, COORDS.kataseSta[1] + 24);
    this.group.add(tacStrip);

    // 曲線石縁プランター（両脇）＋ヤシ・低木アンカー
    const curbMat = this.trackMat(
      createEnoshimaStandardMaterial(this.textures.stoneWall, { repeatX: 3, repeatY: 1 }),
    );
    const mulchMat = this.trackMat(
      new THREE.MeshStandardMaterial({ color: 0x3b3126, roughness: 0.96 }),
    );
    for (const side of [-1, 1]) {
      const px = COORDS.kataseSta[0] + side * 14.5;
      const pz = COORDS.kataseSta[1] + 22;
      const planter = new THREE.Mesh(
        this.trackGeo(new THREE.CylinderGeometry(4.2, 4.4, 0.56, 20)),
        curbMat,
      );
      planter.scale.set(1.0, 1.0, 1.7);
      planter.position.set(px, 3.05, pz);
      planter.receiveShadow = true;
      planter.castShadow = true;
      this.group.add(planter);

      const soil = new THREE.Mesh(
        this.trackGeo(new THREE.CylinderGeometry(3.85, 3.85, 0.14, 18)),
        mulchMat,
      );
      soil.scale.set(1.0, 1.0, 1.66);
      soil.position.set(px, 3.32, pz);
      this.group.add(soil);

      this.palmAnchors.push({ x: px, y: 3.32, z: pz, yaw: side > 0 ? 0.4 : -0.6, scale: 0.95 });
      this.shrubAnchors.push({ x: px - side * 1.4, y: 3.3, z: pz + 2.8, yaw: 0.8, scale: 1.1 });
      this.shrubAnchors.push({ x: px + side * 1.4, y: 3.3, z: pz - 2.6, yaw: 2.1, scale: 1.0 });
    }

    // ステンレスボラード列・ベンチ・案内サイン・広場灯
    const metalMat = this.trackMat(
      createEnoshimaStandardMaterial(this.textures.galvanizedMetal, {
        colorOverride: 0xcbd2d9,
        roughnessOverride: 0.34,
        metalnessOverride: 0.72,
      }),
    );
    const bollardGeo = this.trackGeo(new THREE.CylinderGeometry(0.08, 0.08, 0.82, 10));
    for (let i = -5; i <= 5; i += 1) {
      // 中央 12m (i = -1, 0, 1) は片瀬江ノ島駅からの車両進入開口部として空ける
      if (Math.abs(i) <= 1) {
        continue;
      }
      const bol = new THREE.Mesh(bollardGeo, metalMat);
      bol.position.set(COORDS.kataseSta[0] + i * 3.4, 3.21, COORDS.kataseSta[1] + 46);
      bol.castShadow = true;
      this.group.add(bol);
    }

    const woodMat = this.trackMat(
      createEnoshimaStandardMaterial(this.textures.weatheredWood, { colorOverride: 0xbda88f }),
    );
    for (const side of [-1, 1]) {
      const bench = new THREE.Mesh(this.trackGeo(new THREE.BoxGeometry(2.2, 0.1, 0.55)), woodMat);
      bench.position.set(COORDS.kataseSta[0] + side * 8.5, 3.22, COORDS.kataseSta[1] + 29);
      bench.castShadow = true;
      this.group.add(bench);
    }

    // 周辺観光案内板（駅前）
    const signPost = new THREE.Mesh(
      this.trackGeo(new THREE.BoxGeometry(0.14, 2.2, 0.14)),
      metalMat,
    );
    signPost.position.set(COORDS.kataseSta[0] + 6.4, 3.9, COORDS.kataseSta[1] + 18);
    this.group.add(signPost);
    const signBoard = new THREE.Mesh(
      this.trackGeo(new THREE.BoxGeometry(1.7, 1.05, 0.09)),
      this.trackMat(
        new THREE.MeshStandardMaterial({ color: 0x263748, roughness: 0.45, metalness: 0.15 }),
      ),
    );
    signBoard.position.set(COORDS.kataseSta[0] + 6.4, 4.35, COORDS.kataseSta[1] + 18);
    this.group.add(signBoard);

    const lampGlobeMat = this.trackMat(
      new THREE.MeshStandardMaterial({
        color: 0xfff0cc,
        emissive: 0xffd088,
        emissiveIntensity: 1.5,
      }),
    );
    this.lampEmissiveMats.push(lampGlobeMat);
    for (const side of [-1, 1]) {
      const lx = COORDS.kataseSta[0] + side * 11.2;
      const lz = COORDS.kataseSta[1] + 13;
      const pole = new THREE.Mesh(
        this.trackGeo(new THREE.CylinderGeometry(0.08, 0.11, 4.8, 8)),
        metalMat,
      );
      pole.position.set(lx, 5.2, lz);
      this.group.add(pole);
      const globe = new THREE.Mesh(
        this.trackGeo(new THREE.SphereGeometry(0.28, 10, 8)),
        lampGlobeMat,
      );
      globe.position.set(lx, 7.65, lz);
      this.group.add(globe);
    }

    // すばな通り（江ノ電 江ノ島駅 → すばな中央 → 弁天橋北詰、SSOT ポリライン共有）
    const subanaGeo = this.trackGeo(buildRibbonGeometry(ENOSHIMA_SUBANA_DORI_POINTS, 4.4, 0.12));
    const subanaMat = this.trackMat(
      createEnoshimaStandardMaterial(this.textures.asphalt, { normalScaleOverride: 0.16 }),
    );
    const subana = new THREE.Mesh(subanaGeo, subanaMat);
    subana.name = "SubanaDoriStreet";
    subana.receiveShadow = true;
    this.group.add(subana);

    // 片瀬江ノ島駅前広場 ↔ 大橋北詰 / すばな通り 車両連絡道路（SSOT 共有）
    const kataseAccessGroup = new THREE.Group();
    kataseAccessGroup.name = "KataseStationAccessRoad";
    for (const accessPts of [
      ENOSHIMA_KATASE_STATION_ACCESS_POINTS,
      ENOSHIMA_KATASE_TO_SUBANA_POINTS,
    ]) {
      const roadMesh = new THREE.Mesh(
        this.trackGeo(buildRibbonGeometry(accessPts, 4.2, 0.12)),
        subanaMat,
      );
      roadMesh.receiveShadow = true;
      kataseAccessGroup.add(roadMesh);
    }
    this.group.add(kataseAccessGroup);
  }

  /**
   * 青銅鳥居 → 仲見世通り（両脇の木造商店列）→ 朱塗鳥居 → 瑞心門 → 辺津宮・中津宮・奥津宮。
   */
  private buildNakamiseAndShrinePaths(): void {
    const nakamiseMat = this.trackMat(
      createEnoshimaStandardMaterial(this.textures.nakamisePaving, {
        repeatX: 2.0,
        repeatY: 1,
        normalScaleOverride: 0.3,
      }),
    );
    const nakamiseMesh = new THREE.Mesh(
      this.trackGeo(buildRibbonGeometry(ENOSHIMA_NAKAMISE_POINTS, 3.8, 0.35)),
      nakamiseMat,
    );
    nakamiseMesh.name = "NakamisePromenade";
    nakamiseMesh.receiveShadow = true;
    this.group.add(nakamiseMesh);

    // 仲見世両縁の排水グレーチング・電柱＋架空配線（18_bronze_torii_exterior.jpg 準拠）
    const grateMat = this.trackMat(
      new THREE.MeshStandardMaterial({ color: 0x2a2e32, roughness: 0.78, metalness: 0.45 }),
    );
    const wireMat = this.trackMat(
      new THREE.MeshStandardMaterial({ color: 0x1a1c20, roughness: 0.85, metalness: 0.2 }),
    );
    const poleMat = this.trackMat(
      createEnoshimaStandardMaterial(this.textures.retainingConcrete, {
        colorOverride: 0x9ea2a6,
        roughnessOverride: 0.9,
      }),
    );
    const nDx = COORDS.vermilionTorii[0] - COORDS.bronzeTorii[0];
    const nDz = COORDS.vermilionTorii[1] - COORDS.bronzeTorii[1];
    const nLen = Math.hypot(nDx, nDz);
    const nYaw = Math.atan2(nDx, nDz);
    const rightX = -nDz / nLen;
    const rightZ = nDx / nLen;

    const grateGeo = this.trackGeo(new THREE.BoxGeometry(0.28, 0.02, 2.2));
    for (let s = 4; s < nLen - 4; s += 3.0) {
      const t = s / nLen;
      const bx = COORDS.bronzeTorii[0] + nDx * t;
      const bz = COORDS.bronzeTorii[1] + nDz * t;
      const by =
        t < 0.5 ? 9.25 + (14.8 - 9.25) * (t / 0.5) : 14.8 + (23.5 - 14.8) * ((t - 0.5) / 0.5);
      for (const side of [-1, 1]) {
        const g = new THREE.Mesh(grateGeo, grateMat);
        g.position.set(bx + rightX * side * 3.55, by + 0.015, bz + rightZ * side * 3.55);
        g.rotation.y = nYaw;
        this.group.add(g);
      }
    }

    const poleTopsEast: THREE.Vector3[] = [];
    for (const s of [-6, 36, 82, 132]) {
      const t = Math.max(0, Math.min(1, s / nLen));
      const bx = COORDS.bronzeTorii[0] + nDx * (s / nLen) + rightX * 5.2;
      const bz = COORDS.bronzeTorii[1] + nDz * (s / nLen) + rightZ * 5.2;
      const by =
        s < 0
          ? 7.8
          : t < 0.5
            ? 9.25 + (14.8 - 9.25) * (t / 0.5)
            : 14.8 + (23.5 - 14.8) * ((t - 0.5) / 0.5);
      const pole = new THREE.Mesh(
        this.trackGeo(new THREE.CylinderGeometry(0.11, 0.16, 9.2, 8)),
        poleMat,
      );
      pole.position.set(bx, by + 4.4, bz);
      this.group.add(pole);
      poleTopsEast.push(new THREE.Vector3(bx, by + 8.6, bz));
    }
    for (let i = 0; i < poleTopsEast.length - 1; i += 1) {
      const a = poleTopsEast[i]!;
      const b = poleTopsEast[i + 1]!;
      for (const wy of [0, -0.45]) {
        const pts: THREE.Vector3[] = [];
        for (let k = 0; k <= 8; k += 1) {
          const u = k / 8;
          const p = new THREE.Vector3().lerpVectors(a, b, u);
          p.y += wy - Math.sin(u * Math.PI) * 0.65;
          pts.push(p);
        }
        const curve = new THREE.CatmullRomCurve3(pts);
        this.group.add(
          new THREE.Mesh(this.trackGeo(new THREE.TubeGeometry(curve, 8, 0.022, 4, false)), wireMat),
        );
      }
    }

    // 仲見世通り両側の木造2階建て商店（GLB 読込前フォールバック＋アンカー記録）
    const timberMat = this.trackMat(
      createEnoshimaStandardMaterial(this.textures.weatheredWood, {
        colorOverride: 0xc2aa8c,
        roughnessOverride: 0.86,
      }),
    );
    const plasterMat = this.trackMat(
      new THREE.MeshStandardMaterial({ color: 0xded7c8, roughness: 0.9 }),
    );
    const roofTileMat = this.trackMat(
      new THREE.MeshStandardMaterial({ color: 0x3b4046, roughness: 0.78, metalness: 0.12 }),
    );
    const awningMat = this.trackMat(
      new THREE.MeshStandardMaterial({ color: 0xd6cdb8, roughness: 0.86 }),
    );
    const shopGlowMat = this.trackMat(
      new THREE.MeshStandardMaterial({
        color: 0x3b3126,
        emissive: 0xffc670,
        emissiveIntensity: 1.2,
        roughness: 0.35,
      }),
    );
    this.shopEmissiveMats.push(shopGlowMat);

    const rng = mulberry32(21001);
    let shopSeq = 0;
    // NakamiseShop_A/B/C は実幅 ~5.5–6.5m・軒先 +4.3m（#71）。6.3m 間隔で隙間なく整列
    for (let s = 10; s < nLen - 10; s += 6.3) {
      const t = s / nLen;
      const bx = COORDS.bronzeTorii[0] + nDx * t;
      const bz = COORDS.bronzeTorii[1] + nDz * t;
      const by =
        t < 0.5 ? 9.25 + (14.8 - 9.25) * (t / 0.5) : 14.8 + (23.5 - 14.8) * ((t - 0.5) / 0.5);
      for (const side of [-1, 1] as const) {
        const sx = bx + rightX * side * 7.6;
        const sz = bz + rightZ * side * 7.6;
        // 商店正面 (+Z) を仲見世通り中央へ向ける
        const faceYaw = Math.atan2(-rightX * side, -rightZ * side);
        this.nakamiseShopAnchors.push({
          x: sx,
          y: by,
          z: sz,
          yaw: faceYaw,
          side,
          variant: shopSeq % 3,
        });
        // 青銅鳥居直後の先頭商店妻面（p3_02）へ木造付け柱・格子・小庇・常緑鉢植を添えて馴染ませる
        if (s === 10) {
          const dirX = nDx / nLen;
          const dirZ = nDz / nLen;
          const gableX = sx - dirX * 3.15;
          const gableZ = sz - dirZ * 3.15;
          const trimGeo = this.trackGeo(new THREE.BoxGeometry(5.6, 0.22, 0.24));
          const trim = new THREE.Mesh(trimGeo, timberMat);
          trim.position.set(gableX, by + 3.4, gableZ);
          trim.rotation.y = faceYaw + Math.PI * 0.5;
          this.group.add(trim);
          const miniEave = new THREE.Mesh(
            this.trackGeo(new THREE.BoxGeometry(5.8, 0.22, 0.72)),
            roofTileMat,
          );
          miniEave.position.set(gableX - dirX * 0.28, by + 3.55, gableZ - dirZ * 0.28);
          miniEave.rotation.order = "YXZ";
          miniEave.rotation.y = nYaw;
          // -Z (青銅鳥居側) を下向きに傾けて自然な庇勾配にする
          miniEave.rotation.x = -0.28;
          this.group.add(miniEave);
          // 妻面両脇の縦格子バー
          const mullionGeo = this.trackGeo(new THREE.BoxGeometry(0.12, 2.2, 0.14));
          for (let m = -2; m <= 2; m += 1) {
            const bar = new THREE.Mesh(mullionGeo, timberMat);
            bar.position.set(
              gableX + rightX * m * 0.95 - dirX * 0.08,
              by + 4.7,
              gableZ + rightZ * m * 0.95 - dirZ * 0.08,
            );
            bar.rotation.y = nYaw;
            this.group.add(bar);
          }
          // 妻面前隅の常緑低木プランター
          this.shrubAnchors.push({
            x: gableX - dirX * 1.15 - rightX * side * 1.5,
            y: by + 0.1,
            z: gableZ - dirZ * 1.15 - rightZ * side * 1.5,
            yaw: nYaw,
            scale: 0.78,
          });
          this.shrubAnchors.push({
            x: gableX - dirX * 1.1 + rightX * side * 1.6,
            y: by + 0.1,
            z: gableZ - dirZ * 1.1 + rightZ * side * 1.6,
            yaw: nYaw + 1.2,
            scale: 0.85,
          });
        }
        shopSeq += 1;

        const h = 6.2 + rng() * 1.4;
        const w = 5.6;
        const d = 5.9;
        const shop = new THREE.Mesh(this.trackGeo(new THREE.BoxGeometry(w, h, d)), timberMat);
        shop.position.set(sx, by + h * 0.48 - 0.4, sz);
        shop.rotation.y = nYaw;
        shop.castShadow = true;
        shop.receiveShadow = true;
        this.nakamiseFallbackShopsGroup.add(shop);

        const upperPlaster = new THREE.Mesh(
          this.trackGeo(new THREE.BoxGeometry(w + 0.14, h * 0.42, d + 0.12)),
          plasterMat,
        );
        upperPlaster.position.set(sx, by + h * 0.72 - 0.2, sz);
        upperPlaster.rotation.y = nYaw;
        upperPlaster.receiveShadow = true;
        this.nakamiseFallbackShopsGroup.add(upperPlaster);

        const roofEave = new THREE.Mesh(
          this.trackGeo(new THREE.BoxGeometry(w + 2.2, 0.42, d + 0.8)),
          roofTileMat,
        );
        roofEave.position.set(
          bx + rightX * side * 7.0,
          by + h * 0.96 - 0.1,
          bz + rightZ * side * 7.0,
        );
        roofEave.rotation.order = "YXZ";
        roofEave.rotation.y = nYaw;
        roofEave.rotation.z = side * -0.18;
        roofEave.castShadow = true;
        this.nakamiseFallbackShopsGroup.add(roofEave);

        const awning = new THREE.Mesh(
          this.trackGeo(new THREE.BoxGeometry(1.75, 0.26, d)),
          awningMat,
        );
        awning.position.set(bx + rightX * side * 4.45, by + 2.85, bz + rightZ * side * 4.45);
        awning.rotation.order = "YXZ";
        awning.rotation.y = nYaw;
        awning.rotation.z = side * -0.25;
        this.nakamiseFallbackShopsGroup.add(awning);

        const win = new THREE.Mesh(
          this.trackGeo(new THREE.BoxGeometry(0.12, 2.2, d * 0.72)),
          shopGlowMat,
        );
        win.position.set(bx + rightX * side * 4.72, by + 1.35, bz + rightZ * side * 4.72);
        win.rotation.y = nYaw;
        this.nakamiseFallbackShopsGroup.add(win);
      }
    }

    // 瑞心門→辺津宮→中津宮：実体 3D 御影石石段＋石垣擁壁＋二重ステンレス手すり（14 / 19 Street View）
    const stepsMat = this.trackMat(
      createEnoshimaStandardMaterial(this.textures.shrineSteps, {
        repeatX: 1,
        repeatY: 1,
        normalScaleOverride: 0.34,
      }),
    );
    const stairEmbankMat = this.trackMat(
      createEnoshimaStandardMaterial(this.textures.stoneWall, {
        repeatX: 6,
        repeatY: 2,
        normalScaleOverride: 0.38,
      }),
    );
    const stainlessMat = this.trackMat(
      createEnoshimaStandardMaterial(this.textures.galvanizedMetal, {
        colorOverride: 0xd0d4d8,
        roughnessOverride: 0.28,
        metalnessOverride: 0.78,
      }),
    );
    const stairSegments: ReadonlyArray<{
      from: readonly [number, number, number];
      to: readonly [number, number, number];
      halfW: number;
      stepCount: number;
    }> = [
      {
        from: [COORDS.vermilionTorii[0], 23.5, COORDS.vermilionTorii[1]],
        to: [COORDS.zuishinmon[0], 45.8, COORDS.zuishinmon[1]],
        halfW: 3.5,
        stepCount: 56,
      },
      {
        from: [COORDS.zuishinmon[0], 45.8, COORDS.zuishinmon[1]],
        to: [COORDS.hetsumiya[0], 46.2, COORDS.hetsumiya[1]],
        halfW: 4.5,
        stepCount: 0,
      },
      {
        from: [COORDS.hetsumiya[0], 46.2, COORDS.hetsumiya[1]],
        to: [COORDS.nakatsumiya[0], 60.6, COORDS.nakatsumiya[1]],
        halfW: 3.1,
        stepCount: 38,
      },
    ];
    for (const seg of stairSegments) {
      const dx = seg.to[0] - seg.from[0];
      const dy = seg.to[1] - seg.from[1];
      const dz = seg.to[2] - seg.from[2];
      const len = Math.hypot(dx, dz);
      const yaw = Math.atan2(dx, dz);
      const sx = -dz / len;
      const sz = dx / len;

      if (seg.stepCount === 0) {
        const mesh = new THREE.Mesh(
          this.trackGeo(buildRibbonGeometry([seg.from, seg.to], seg.halfW, 0.5)),
          nakamiseMat,
        );
        mesh.receiveShadow = true;
        this.group.add(mesh);
        continue;
      }

      const treadDepth = len / seg.stepCount;
      const riserH = Math.abs(dy) / seg.stepCount;
      const stepGeo = this.trackGeo(
        new THREE.BoxGeometry(seg.halfW * 2.0, riserH * 1.45, treadDepth + 0.14),
      );
      const stepsInst = new THREE.InstancedMesh(stepGeo, stepsMat, seg.stepCount);
      stepsInst.receiveShadow = true;
      stepsInst.castShadow = true;
      const dummy = new THREE.Object3D();
      for (let i = 0; i < seg.stepCount; i += 1) {
        const t = (i + 0.5) / seg.stepCount;
        dummy.position.set(
          seg.from[0] + dx * t,
          seg.from[1] + dy * t - riserH * 0.22,
          seg.from[2] + dz * t,
        );
        dummy.rotation.set(0, yaw, 0);
        dummy.scale.setScalar(1);
        dummy.updateMatrix();
        stepsInst.setMatrixAt(i, dummy.matrix);
      }
      stepsInst.instanceMatrix.needsUpdate = true;
      this.group.add(stepsInst);

      // 左右の御影石縁石・石垣擁壁（削り出した斜面の土壁露出を遮蔽）
      const pitch = Math.atan2(dy, len);
      const curbLen = Math.hypot(len, dy);
      for (const side of [-1, 1]) {
        const embGeo = this.trackGeo(new THREE.BoxGeometry(2.4, 3.8, curbLen + 1.0));
        const emb = new THREE.Mesh(embGeo, stairEmbankMat);
        emb.position.set(
          (seg.from[0] + seg.to[0]) * 0.5 + sx * side * (seg.halfW + 1.15),
          (seg.from[1] + seg.to[1]) * 0.5 - 0.1,
          (seg.from[2] + seg.to[2]) * 0.5 + sz * side * (seg.halfW + 1.15),
        );
        emb.rotation.order = "YXZ";
        emb.rotation.y = yaw;
        emb.rotation.x = -pitch;
        emb.receiveShadow = true;
        emb.castShadow = true;
        this.group.add(emb);

        // 斜面沿いに垂れ下がる常緑低木アンカー（14/19 Street View）
        for (const t of [0.22, 0.48, 0.74, 0.92]) {
          this.shrubAnchors.push({
            x: seg.from[0] + dx * t + sx * side * (seg.halfW + 1.65),
            y: seg.from[1] + dy * t + 1.4,
            z: seg.from[2] + dz * t + sz * side * (seg.halfW + 1.65),
            yaw: yaw + side * 0.6,
            scale: 1.35 + t * 0.3,
          });
        }
      }

      // 両側縁の二重ステンレス手すり＋垂直支柱（中央を車両走行空間として開放）
      for (const side of [-1, 1]) {
        const edgeOff = side * (seg.halfW - 0.12);
        for (const railY of [0.82, 1.04]) {
          const rail = new THREE.Mesh(
            this.trackGeo(new THREE.CylinderGeometry(0.028, 0.028, curbLen + 0.6, 6)),
            stainlessMat,
          );
          rail.position.set(
            (seg.from[0] + seg.to[0]) * 0.5 + sx * edgeOff,
            (seg.from[1] + seg.to[1]) * 0.5 + railY,
            (seg.from[2] + seg.to[2]) * 0.5 + sz * edgeOff,
          );
          rail.rotation.order = "YXZ";
          rail.rotation.y = yaw;
          rail.rotation.x = Math.PI * 0.5 - pitch;
          this.group.add(rail);
        }
        const postCount = Math.max(4, Math.floor(seg.stepCount / 6));
        for (let p = 0; p <= postCount; p += 1) {
          const t = p / postCount;
          const post = new THREE.Mesh(
            this.trackGeo(new THREE.CylinderGeometry(0.028, 0.032, 1.05, 6)),
            stainlessMat,
          );
          post.position.set(
            seg.from[0] + dx * t + sx * edgeOff,
            seg.from[1] + dy * t + 0.52,
            seg.from[2] + dz * t + sz * edgeOff,
          );
          this.group.add(post);
        }
      }
    }

    // 瑞心門脇の木製由緒案内板（19_zuishinmon_exterior.jpg 準拠）
    const infoWoodMat = this.trackMat(
      createEnoshimaStandardMaterial(this.textures.weatheredWood, { colorOverride: 0xa48a6a }),
    );
    const infoBoard = new THREE.Mesh(
      this.trackGeo(new THREE.BoxGeometry(1.85, 1.25, 0.1)),
      this.trackMat(new THREE.MeshStandardMaterial({ color: 0xded9cf, roughness: 0.85 })),
    );
    infoBoard.position.set(COORDS.zuishinmon[0] + 6.4, 47.4, COORDS.zuishinmon[1] - 2.6);
    infoBoard.rotation.y = nYaw;
    this.group.add(infoBoard);
    const infoRoof = new THREE.Mesh(
      this.trackGeo(new THREE.BoxGeometry(2.15, 0.14, 0.55)),
      infoWoodMat,
    );
    infoRoof.position.set(COORDS.zuishinmon[0] + 6.4, 48.18, COORDS.zuishinmon[1] - 2.6);
    infoRoof.rotation.y = nYaw;
    this.group.add(infoRoof);

    // 山二つ・奥津宮・龍恋の鐘（支持擁壁スカートで崖でも浮かない）
    const terraceMat = this.trackMat(
      createEnoshimaStandardMaterial(this.textures.retainingConcrete, {
        colorOverride: 0x9aa0a6,
        roughnessOverride: 0.9,
      }),
    );
    const ryurenGroundY = Math.max(26.0, sampleWorldY(COORDS.ryurenBell[0], COORDS.ryurenBell[1]));
    const ryurenBase = new THREE.Mesh(
      this.trackGeo(new THREE.CylinderGeometry(11.0, 13.0, 26.0, 12)),
      terraceMat,
    );
    ryurenBase.position.set(COORDS.ryurenBell[0], ryurenGroundY - 13.0, COORDS.ryurenBell[1]);
    ryurenBase.receiveShadow = true;
    this.group.add(ryurenBase);

    // 弁天橋南詰・朱鳥居広場・瑞心門辺津宮広場の平坦舗装パッド
    const harborConcreteMat = this.trackMat(
      createEnoshimaStandardMaterial(this.textures.harborConcrete, {
        repeatX: 4,
        repeatY: 4,
        normalScaleOverride: 0.24,
      }),
    );
    for (const [name, deck] of [
      ["BridgeSouthPlazaDeck", ENOSHIMA_DRIVE_DECK_PLATFORMS_REL.bridgeSouthPlaza],
      ["VermilionToriiPlazaDeck", ENOSHIMA_DRIVE_DECK_PLATFORMS_REL.vermilionToriiPlaza],
      ["ZuishinmonHetsumiyaPlazaDeck", ENOSHIMA_DRIVE_DECK_PLATFORMS_REL.zuishinmonHetsumiyaPlaza],
    ] as const) {
      const pad = new THREE.Mesh(
        this.trackGeo(new THREE.BoxGeometry(deck.halfX * 2.0, 0.7, deck.halfZ * 2.0)),
        nakamiseMat,
      );
      pad.name = name;
      pad.position.set(deck.cx, deck.topY - 0.35, deck.cz);
      pad.receiveShadow = true;
      this.group.add(pad);
    }

    // 女坂（東側緩勾配ドライブ参道: <=20%）およびコッキング苑南弧〜西尾根〜稚児ヶ淵ドライブ道路
    const switchbackMesh = new THREE.Mesh(
      this.trackGeo(buildRibbonGeometry(ENOSHIMA_SHRINE_SWITCHBACK_POINTS.slice(0, 5), 3.8, 0.3)),
      nakamiseMat,
    );
    switchbackMesh.name = "EnoshimaShrineSwitchbackDrive";
    switchbackMesh.receiveShadow = true;
    this.group.add(switchbackMesh);

    const summitLoopMesh = new THREE.Mesh(
      this.trackGeo(buildRibbonGeometry(ENOSHIMA_SUMMIT_LOOP_POINTS, 3.8, 0.25)),
      nakamiseMat,
    );
    summitLoopMesh.name = "EnoshimaSummitLoopDrive";
    summitLoopMesh.receiveShadow = true;
    this.group.add(summitLoopMesh);

    const westRidgeMesh = new THREE.Mesh(
      this.trackGeo(
        buildRibbonGeometry(ENOSHIMA_WEST_RIDGE_CHIGOGAFUCHI_POINTS.slice(0, 10), 3.8, 0.25),
      ),
      harborConcreteMat,
    );
    westRidgeMesh.name = "EnoshimaWestRidgeDrive";
    westRidgeMesh.receiveShadow = true;
    this.group.add(westRidgeMesh);
  }

  /**
   * サムエル・コッキング苑テラス舗装・石縁花壇・外周手すり・コロネード（15_seacandle_garden.jpg）。
   */
  private buildSeaCandleGardenTerrace(): void {
    const plazaMat = this.trackMat(
      createEnoshimaStandardMaterial(this.textures.plazaGranite, {
        repeatX: 16,
        repeatY: 16,
        normalScaleOverride: 0.24,
      }),
    );
    const deck = new THREE.Mesh(
      this.trackGeo(new THREE.CylinderGeometry(31.0, 33.0, 2.2, 32)),
      plazaMat,
    );
    deck.name = "SamuelCockingGardenPlaza";
    deck.position.set(COORDS.seaCandle[0], 58.7, COORDS.seaCandle[1]);
    deck.receiveShadow = true;
    this.group.add(deck);

    // 外周リム縁石＆ガラス/スチール手すり
    const rimMat = this.trackMat(
      createEnoshimaStandardMaterial(this.textures.stoneWall, { repeatX: 18, repeatY: 1 }),
    );
    const steelMat = this.trackMat(
      createEnoshimaStandardMaterial(this.textures.galvanizedMetal, {
        colorOverride: 0xcad0d6,
        roughnessOverride: 0.38,
        metalnessOverride: 0.65,
      }),
    );
    // 外周手すり（東入口 [0.35..0.90] および西出口 [2.30..2.85] を車両進入用に開口）
    const railArcSpans: ReadonlyArray<readonly [number, number]> = [
      [0.9, 2.3],
      [2.85, Math.PI * 2 + 0.35],
    ];
    for (const [startA, endA] of railArcSpans) {
      const arcSegs = Math.max(8, Math.round(((endA - startA) / (Math.PI * 2)) * 48));
      const arcPts: THREE.Vector3[] = [];
      for (let i = 0; i <= arcSegs; i += 1) {
        const a = startA + ((endA - startA) * i) / arcSegs;
        arcPts.push(
          new THREE.Vector3(
            COORDS.seaCandle[0] + Math.cos(a) * 30.6,
            60.85,
            COORDS.seaCandle[1] + Math.sin(a) * 30.6,
          ),
        );
      }
      const arcCurve = new THREE.CatmullRomCurve3(arcPts);
      this.group.add(
        new THREE.Mesh(
          this.trackGeo(new THREE.TubeGeometry(arcCurve, arcSegs, 0.06, 6, false)),
          steelMat,
        ),
      );
    }

    const postGeo = this.trackGeo(new THREE.CylinderGeometry(0.04, 0.04, 1.05, 6));
    for (let i = 0; i < 32; i += 1) {
      const a = (i / 32) * Math.PI * 2;
      const isEastEntry = a >= 0.35 && a <= 0.9;
      const isWestExit = a >= 2.3 && a <= 2.85;
      if (isEastEntry || isWestExit) {
        continue;
      }
      const p = new THREE.Mesh(postGeo, steelMat);
      p.position.set(
        COORDS.seaCandle[0] + Math.cos(a) * 30.6,
        60.32,
        COORDS.seaCandle[1] + Math.sin(a) * 30.6,
      );
      this.group.add(p);
    }

    // 石縁花壇・植栽ベッド（東西ドライブ入口を避けて配置）＋象徴的な風曲がりクロマツ位置
    const mulchMat = this.trackMat(
      new THREE.MeshStandardMaterial({ color: 0x3b2f24, roughness: 0.96 }),
    );
    const bedAngles = [-0.25, 3.35, 4.15];
    for (const a of bedAngles) {
      const bx = COORDS.seaCandle[0] + Math.cos(a) * 20.5;
      const bz = COORDS.seaCandle[1] + Math.sin(a) * 20.5;
      const bed = new THREE.Mesh(
        this.trackGeo(new THREE.CylinderGeometry(3.8, 4.0, 0.48, 16)),
        rimMat,
      );
      bed.position.set(bx, 60.04, bz);
      bed.receiveShadow = true;
      this.group.add(bed);
      const soil = new THREE.Mesh(
        this.trackGeo(new THREE.CylinderGeometry(3.4, 3.4, 0.14, 14)),
        mulchMat,
      );
      soil.position.set(bx, 60.28, bz);
      this.group.add(soil);
      this.shrubAnchors.push({ x: bx, y: 60.28, z: bz, yaw: a, scale: 1.25 });
    }
    // Sea Candle 右手（北東側）の風曲がりクロマツ（+X 傾斜を画面右へ向け塔中央を塞がない）
    this.pineAnchors.push({
      x: COORDS.seaCandle[0] + 15.5,
      y: 59.8,
      z: COORDS.seaCandle[1] - 11.5,
      yaw: Math.atan2(-43.9, -21.6),
      scale: 1.25,
    });

    // SamuelCockingPavilion 仮コロネード（GLB 読込後に非表示）
    const colMat = this.trackMat(
      createEnoshimaStandardMaterial(this.textures.retainingConcrete, {
        colorOverride: 0xc8c6c0,
        roughnessOverride: 0.85,
      }),
    );
    for (let i = 0; i < 6; i += 1) {
      const a = 1.65 + i * 0.24;
      const cx = COORDS.seaCandle[0] + Math.cos(a) * 18.5;
      const cz = COORDS.seaCandle[1] + Math.sin(a) * 18.5;
      const col = new THREE.Mesh(
        this.trackGeo(new THREE.CylinderGeometry(0.32, 0.36, 4.2, 10)),
        colMat,
      );
      col.position.set(cx, 61.9, cz);
      this.cockingFallbackGroup.add(col);
    }
  }

  /**
   * 稚児ヶ淵の層状凝灰岩テラス・潮溜まり・滑らかな層理ボルダー・赤い欄干の岩屋遊歩道（16_chigogafuchi_cliff.jpg）。
   */
  private buildChigogafuchiAndIwaya(): void {
    const rockMat = this.trackMat(
      createEnoshimaStandardMaterial(this.textures.chigogafuchiRock, {
        repeatX: 12,
        repeatY: 10,
        roughnessOverride: 0.86,
        normalScaleOverride: 0.28,
      }),
    );
    // ランダムスパイク廃止：96x72 高分割＋コヒーレント FBM＋地質層状テラス
    const shelfGeo = this.trackGeo(new THREE.PlaneGeometry(92, 72, 96, 72));
    shelfGeo.rotateX(-Math.PI * 0.5);
    const pos = shelfGeo.attributes.position as THREE.BufferAttribute;
    for (let i = 0; i < pos.count; i += 1) {
      const lx = pos.getX(i);
      const lz = pos.getZ(i);
      const radial = Math.hypot(lx / 44, lz / 34);
      const fbm = coherentFbm2D(lx * 0.045, lz * 0.045, 61003, 4);
      const ridge = coherentFbm2D(lx * 0.11 + 8.0, lz * 0.11, 61099, 3);
      // 滑らかな階段状の海食棚（段差に丸みをつけて地層感を出）
      const rawH = 0.25 + fbm * 1.45 + (ridge - 0.5) * 0.35;
      const terrace = Math.floor(rawH * 2.2) / 2.2;
      let y = rawH * 0.55 + terrace * 0.45;
      // 南西中央は波が洗い込む自然のタイドプール
      const poolMask =
        (1.0 - smoothstepRange(6.0, 22.0, Math.abs(lx))) * smoothstepRange(4.0, 20.0, lz);
      y -= poolMask * 0.85;
      // 崖側（北・左右縁）は高く盛り上げる
      const flankLift = Math.max(
        smoothstepRange(18.0, 38.0, Math.abs(lx)),
        smoothstepRange(-8.0, -28.0, lz),
      );
      y += flankLift * 1.05;
      const edgeDrop = smoothstepRange(0.76, 1.04, radial);
      y -= edgeDrop * 2.4;
      // 中央ドライブ帯（岩棚を滑らかに整地しタイヤと完全接地させる）
      const wxRel = COORDS.chigogafuchi[0] + lx;
      const wzRel = COORDS.chigogafuchi[1] + lz;
      const dDriveA = distToSegment2D(wxRel, wzRel, -2522.0, 982.0, -2542.0, 992.0).dist;
      const dDriveB = distToSegment2D(wxRel, wzRel, -2542.0, 992.0, -2539.5, 1006.7).dist;
      const dDrive = Math.min(dDriveA, dDriveB);
      if (dDrive < 6.0) {
        const blend = smoothstepRange(2.5, 6.0, dDrive);
        y = 1.82 + (y - 1.82) * blend;
      }
      pos.setY(i, y);
    }
    shelfGeo.computeVertexNormals();
    const shelf = new THREE.Mesh(shelfGeo, rockMat);
    shelf.name = "ChigogafuchiRockShelf";
    shelf.position.set(COORDS.chigogafuchi[0], 0.0, COORDS.chigogafuchi[1]);
    shelf.receiveShadow = true;
    shelf.castShadow = true;
    this.group.add(shelf);

    // 層状コヒーレント変位ボルダー（トゲなし、16_chigogafuchi_cliff.jpg 左右の岩礁）
    const boulderGeo = this.trackGeo(new THREE.IcosahedronGeometry(1.0, 2));
    const bPos = boulderGeo.attributes.position as THREE.BufferAttribute;
    for (let i = 0; i < bPos.count; i += 1) {
      const vx = bPos.getX(i);
      const vy = bPos.getY(i);
      const vz = bPos.getZ(i);
      const n = coherentFbm2D(vx * 1.8 + vz * 0.6, vy * 2.4 + vz * 1.4, 62011, 3);
      const strata = 1.0 + Math.sin(vy * 7.0) * 0.06;
      const s = (0.76 + n * 0.36) * strata;
      bPos.setXYZ(i, vx * s, vy * s * 0.56, vz * s);
    }
    boulderGeo.computeVertexNormals();
    const rng = mulberry32(61003);
    for (let b = 0; b < 18; b += 1) {
      const side = b < 9 ? -1 : 1;
      const rock = new THREE.Mesh(boulderGeo, rockMat);
      rock.position.set(
        COORDS.chigogafuchi[0] + side * (16 + rng() * 26),
        0.35 + rng() * 0.9,
        COORDS.chigogafuchi[1] - 12 + rng() * 28,
      );
      rock.scale.set(2.8 + rng() * 4.2, 1.3 + rng() * 2.0, 2.5 + rng() * 3.8);
      rock.rotation.y = rng() * Math.PI * 2;
      rock.receiveShadow = true;
      rock.castShadow = true;
      this.group.add(rock);
    }

    // 岩屋洞窟へ向かう赤い欄干の海沿い遊歩道（支柱・中桟・橋脚・板目舗装）
    const bridgeMat = this.trackMat(
      createEnoshimaStandardMaterial(this.textures.harborConcrete, {
        repeatX: 2,
        repeatY: 8,
        normalScaleOverride: 0.28,
      }),
    );
    const redRailMat = this.trackMat(
      new THREE.MeshStandardMaterial({ color: 0xb83526, roughness: 0.5, metalness: 0.24 }),
    );
    const walkPts: ReadonlyArray<readonly [number, number, number]> = [
      [COORDS.chigogafuchi[0] + 12, 2.0, COORDS.chigogafuchi[1] + 18],
      [COORDS.iwaya[0] - 18, 2.2, COORDS.iwaya[1] - 8],
      [COORDS.iwaya[0], 2.2, COORDS.iwaya[1]],
    ];
    // 車両が赤い欄干の間を余裕をもって走行できるよう有効幅 5.04m（halfW = 2.6m）へ拡幅
    this.group.add(
      new THREE.Mesh(this.trackGeo(buildRibbonGeometry(walkPts, 2.6, 0.3)), bridgeMat),
    );
    this.group.add(
      new THREE.Mesh(this.trackGeo(buildBridgeGirderGeometry(walkPts, 2.7, 0.65)), bridgeMat),
    );
    for (let i = 0; i < walkPts.length - 1; i += 1) {
      const a = walkPts[i]!;
      const b = walkPts[i + 1]!;
      const dx = b[0] - a[0];
      const dz = b[2] - a[2];
      const len = Math.hypot(dx, dz);
      const yaw = Math.atan2(dx, dz);
      const pitch = Math.atan2(b[1] - a[1], len);
      const rx = -dz / len;
      const rz = dx / len;
      const topRailGeo = this.trackGeo(new THREE.BoxGeometry(0.1, 0.1, len + 0.2));
      const midRailGeo = this.trackGeo(new THREE.BoxGeometry(0.06, 0.06, len + 0.2));
      const postGeo = this.trackGeo(new THREE.CylinderGeometry(0.04, 0.045, 1.04, 6));
      for (const side of [-1, 1]) {
        const rail = new THREE.Mesh(topRailGeo, redRailMat);
        rail.position.set(
          (a[0] + b[0]) * 0.5 + rx * side * 2.52,
          (a[1] + b[1]) * 0.5 + 1.04,
          (a[2] + b[2]) * 0.5 + rz * side * 2.52,
        );
        rail.rotation.order = "YXZ";
        rail.rotation.y = yaw;
        rail.rotation.x = -pitch;
        this.group.add(rail);

        const mid = new THREE.Mesh(midRailGeo, redRailMat);
        mid.position.set(
          (a[0] + b[0]) * 0.5 + rx * side * 2.52,
          (a[1] + b[1]) * 0.5 + 0.58,
          (a[2] + b[2]) * 0.5 + rz * side * 2.52,
        );
        mid.rotation.order = "YXZ";
        mid.rotation.y = yaw;
        mid.rotation.x = -pitch;
        this.group.add(mid);

        const posts = Math.max(4, Math.floor(len / 1.8));
        for (let k = 0; k <= posts; k += 1) {
          const u = k / posts;
          const post = new THREE.Mesh(postGeo, redRailMat);
          post.position.set(
            a[0] + dx * u + rx * side * 2.52,
            a[1] + (b[1] - a[1]) * u + 0.52,
            a[2] + dz * u + rz * side * 2.52,
          );
          this.group.add(post);
        }
      }
      // 岩棚へ接地するコンクリート支持橋脚
      const supportGeo = this.trackGeo(new THREE.CylinderGeometry(0.32, 0.38, 3.0, 8));
      for (const u of [0.25, 0.75]) {
        const sup = new THREE.Mesh(supportGeo, bridgeMat);
        sup.position.set(a[0] + dx * u, a[1] + (b[1] - a[1]) * u - 1.5, a[2] + dz * u);
        this.group.add(sup);
      }
    }

    const caveMat = this.trackMat(
      new THREE.MeshStandardMaterial({ color: 0x16181c, roughness: 0.96 }),
    );
    for (const dx of [-6.0, 6.0]) {
      const portal = new THREE.Mesh(
        this.trackGeo(new THREE.CylinderGeometry(3.8, 4.2, 6.0, 12, 1, false, 0, Math.PI)),
        caveMat,
      );
      portal.rotation.z = Math.PI * 0.5;
      portal.rotation.y = 0.45;
      portal.position.set(COORDS.iwaya[0] + dx, 2.2, COORDS.iwaya[1] + 4.0);
      this.group.add(portal);
    }
  }

  /**
   * 湘南港ヨットハーバー L字プロムナード（harborConcrete）・木製手すり・係留水面・えのすぱ駐車場（17_yacht_harbor_promenade.jpg）。
   */
  private buildShonanPortHarborAndParking(): void {
    const concreteMat = this.trackMat(
      createEnoshimaStandardMaterial(this.textures.retainingConcrete, {
        repeatX: 16,
        repeatY: 12,
        colorOverride: 0xa8aeb4,
        roughnessOverride: 0.88,
        normalScaleOverride: 0.16,
      }),
    );
    const harborMat = this.trackMat(
      createEnoshimaStandardMaterial(this.textures.harborConcrete, {
        repeatX: 22,
        repeatY: 10,
        normalScaleOverride: 0.34,
      }),
    );
    const westHarborMat = this.trackMat(
      createEnoshimaStandardMaterial(this.textures.harborConcrete, {
        repeatX: 10,
        repeatY: 12,
        normalScaleOverride: 0.34,
      }),
    );

    const northQuay = new THREE.Mesh(this.trackGeo(new THREE.BoxGeometry(246, 3.6, 56)), harborMat);
    northQuay.name = "ShonanPortHarborApron";
    northQuay.position.set(COORDS.yachtHarbor[0] + 27, 0.3, COORDS.yachtHarbor[1] - 18);
    northQuay.receiveShadow = true;
    this.group.add(northQuay);

    const westQuay = new THREE.Mesh(
      this.trackGeo(new THREE.BoxGeometry(98, 3.6, 98)),
      westHarborMat,
    );
    westQuay.name = "ShonanPortHarborWestQuay";
    westQuay.position.set(COORDS.yachtHarbor[0] - 47, 0.3, COORDS.yachtHarbor[1] + 59);
    westQuay.receiveShadow = true;
    this.group.add(westQuay);

    // 岸壁縁石＆色褪せたテラコッタ色の艇置バース線（17_yacht_harbor_promenade.jpg）
    const curbMat = this.trackMat(
      new THREE.MeshStandardMaterial({ color: 0x9aa0a6, roughness: 0.88 }),
    );
    const northCurb = new THREE.Mesh(this.trackGeo(new THREE.BoxGeometry(142, 0.35, 0.8)), curbMat);
    northCurb.position.set(COORDS.yachtHarbor[0] + 72, 2.25, COORDS.yachtHarbor[1] + 9.6);
    this.group.add(northCurb);

    const westCurb = new THREE.Mesh(this.trackGeo(new THREE.BoxGeometry(0.8, 0.35, 98)), curbMat);
    westCurb.position.set(COORDS.yachtHarbor[0] + 1.6, 2.25, COORDS.yachtHarbor[1] + 59);
    this.group.add(westCurb);

    const terracottaMat = this.trackMat(
      new THREE.MeshStandardMaterial({ color: 0xb07058, roughness: 0.88 }),
    );
    for (let i = 0; i < 8; i += 1) {
      const strip = new THREE.Mesh(
        this.trackGeo(new THREE.BoxGeometry(18, 0.03, 0.22)),
        terracottaMat,
      );
      strip.position.set(COORDS.yachtHarbor[0] - 24, 2.12, COORDS.yachtHarbor[1] + 14 + i * 9);
      this.group.add(strip);
    }

    // 木製プロムナード手すり＋支柱＋係留ボラード（17_yacht_harbor_promenade.jpg）
    const railWoodMat = this.trackMat(
      createEnoshimaStandardMaterial(this.textures.weatheredWood, {
        colorOverride: 0xa29078,
        roughnessOverride: 0.86,
      }),
    );
    const bollardMat = this.trackMat(
      createEnoshimaStandardMaterial(this.textures.galvanizedMetal, {
        colorOverride: 0x3b3e42,
        roughnessOverride: 0.65,
        metalnessOverride: 0.45,
      }),
    );
    const quayRailN = new THREE.Mesh(
      this.trackGeo(new THREE.BoxGeometry(140, 0.1, 0.12)),
      railWoodMat,
    );
    quayRailN.position.set(COORDS.yachtHarbor[0] + 72, 3.05, COORDS.yachtHarbor[1] + 9.6);
    this.group.add(quayRailN);
    const quayMidN = new THREE.Mesh(
      this.trackGeo(new THREE.BoxGeometry(140, 0.07, 0.08)),
      railWoodMat,
    );
    quayMidN.position.set(COORDS.yachtHarbor[0] + 72, 2.65, COORDS.yachtHarbor[1] + 9.6);
    this.group.add(quayMidN);
    for (let x = 4; x <= 140; x += 6) {
      const post = new THREE.Mesh(this.trackGeo(new THREE.BoxGeometry(0.1, 0.9, 0.1)), railWoodMat);
      post.position.set(COORDS.yachtHarbor[0] + x, 2.62, COORDS.yachtHarbor[1] + 9.6);
      this.group.add(post);
      if (x % 18 === 4) {
        const bol = new THREE.Mesh(
          this.trackGeo(new THREE.CylinderGeometry(0.16, 0.2, 0.44, 8)),
          bollardMat,
        );
        bol.position.set(COORDS.yachtHarbor[0] + x, 2.42, COORDS.yachtHarbor[1] + 8.6);
        this.group.add(bol);
      }
    }

    const quayRailW = new THREE.Mesh(
      this.trackGeo(new THREE.BoxGeometry(0.12, 0.1, 96)),
      railWoodMat,
    );
    quayRailW.position.set(COORDS.yachtHarbor[0] + 1.6, 3.05, COORDS.yachtHarbor[1] + 59);
    this.group.add(quayRailW);
    const quayMidW = new THREE.Mesh(
      this.trackGeo(new THREE.BoxGeometry(0.08, 0.07, 96)),
      railWoodMat,
    );
    quayMidW.position.set(COORDS.yachtHarbor[0] + 1.6, 2.65, COORDS.yachtHarbor[1] + 59);
    this.group.add(quayMidW);
    for (let z = 12; z <= 104; z += 6) {
      const post = new THREE.Mesh(this.trackGeo(new THREE.BoxGeometry(0.1, 0.9, 0.1)), railWoodMat);
      post.position.set(COORDS.yachtHarbor[0] + 1.6, 2.62, COORDS.yachtHarbor[1] + z);
      this.group.add(post);
    }

    // 陸置きディンギー / 双灯マリーナランプ / 防波堤ヤシ列アンカー
    for (let k = 0; k < 5; k += 1) {
      this.boatTrailerAnchors.push({
        x: COORDS.yachtHarbor[0] - 20,
        y: 2.1,
        z: COORDS.yachtHarbor[1] + 22 + k * 11,
        yaw: Math.PI * 0.5,
      });
    }
    for (let k = 0; k < 4; k += 1) {
      this.marinaLampAnchors.push({
        x: COORDS.yachtHarbor[0] + 24 + k * 34,
        y: 2.1,
        z: COORDS.yachtHarbor[1] + 4,
        yaw: 0,
      });
    }
    for (let k = 0; k < 5; k += 1) {
      this.palmAnchors.push({
        x: COORDS.yachtHarbor[0] + 150,
        y: 3.1,
        z: COORDS.yachtHarbor[1] - 75 + k * 38,
        yaw: k * 0.9,
        scale: 1.0,
      });
    }

    // 外洋防波堤（東・南）
    const eastWall = new THREE.Mesh(
      this.trackGeo(new THREE.BoxGeometry(18, 5.4, 210)),
      concreteMat,
    );
    eastWall.position.set(COORDS.yachtHarbor[0] + 150, 0.5, COORDS.yachtHarbor[1] - 10);
    eastWall.receiveShadow = true;
    this.group.add(eastWall);

    const southWall = new THREE.Mesh(
      this.trackGeo(new THREE.BoxGeometry(240, 5.0, 16)),
      concreteMat,
    );
    southWall.position.set(COORDS.yachtHarbor[0] + 40, 0.3, COORDS.yachtHarbor[1] + 110);
    southWall.receiveShadow = true;
    this.group.add(southWall);

    // えのすぱ・島側駐車場（白枠線・車止め・照明柱・ヤシプランター・駐車車両 9台）
    const asphaltMat = this.trackMat(
      createEnoshimaStandardMaterial(this.textures.asphalt, { normalScaleOverride: 0.16 }),
    );
    const parking = new THREE.Mesh(this.trackGeo(new THREE.BoxGeometry(92, 2.8, 60)), asphaltMat);
    parking.name = "EnoshimaSpaParking";
    parking.position.set(COORDS.spaParking[0], 1.5, COORDS.spaParking[1]);
    parking.receiveShadow = true;
    this.group.add(parking);

    const bayLineMat = this.trackMat(
      new THREE.MeshStandardMaterial({ color: 0xcfd2d4, roughness: 0.85 }),
    );
    const stopBlockMat = this.trackMat(
      new THREE.MeshStandardMaterial({ color: 0x9fa3a6, roughness: 0.9 }),
    );
    const paints = [
      0xe8edf2, 0x263547, 0xa8b1ba, 0x7c2d23, 0x1e4e6e, 0xd4c8b2, 0x3b444c, 0xc8c2b4, 0x5c3a32,
    ];
    const parkedFallbackBodyMat = (hex: number): THREE.MeshStandardMaterial =>
      this.trackMat(
        new THREE.MeshStandardMaterial({
          color: hex,
          roughness: 0.3,
          metalness: 0.42,
          envMapIntensity: 1.25,
        }),
      );
    const parkedGlassMat = this.trackMat(
      new THREE.MeshStandardMaterial({
        color: 0x1e293b,
        roughness: 0.14,
        metalness: 0.72,
        envMapIntensity: 1.55,
      }),
    );

    let carSeq = 0;
    for (const rowZ of [-18, 18]) {
      for (let bx = -32; bx <= 32; bx += 6.4) {
        const line = new THREE.Mesh(
          this.trackGeo(new THREE.BoxGeometry(0.14, 0.02, 5.4)),
          bayLineMat,
        );
        line.position.set(COORDS.spaParking[0] + bx, 2.915, COORDS.spaParking[1] + rowZ);
        this.group.add(line);

        if (bx <= 26) {
          const stop = new THREE.Mesh(
            this.trackGeo(new THREE.BoxGeometry(1.6, 0.14, 0.18)),
            stopBlockMat,
          );
          stop.position.set(
            COORDS.spaParking[0] + bx + 3.2,
            2.97,
            COORDS.spaParking[1] + rowZ + (rowZ < 0 ? -1.8 : 1.8),
          );
          this.group.add(stop);

          // 駐車車両スロット（一部空き枠を残して自然な駐車場）
          if ((carSeq % 2 === 0 || rowZ > 0) && this.parkedCarSlots.length < 9) {
            const g = new THREE.Group();
            g.position.set(COORDS.spaParking[0] + bx + 3.2, 2.9, COORDS.spaParking[1] + rowZ);
            g.rotation.y = rowZ < 0 ? 0 : Math.PI;
            const paint = paints[this.parkedCarSlots.length % paints.length]!;
            const b = new THREE.Mesh(
              this.trackGeo(new THREE.BoxGeometry(1.76, 0.72, 4.2)),
              parkedFallbackBodyMat(paint),
            );
            b.position.y = 0.68;
            b.castShadow = true;
            g.add(b);
            const c = new THREE.Mesh(
              this.trackGeo(new THREE.BoxGeometry(1.58, 0.58, 2.1)),
              parkedGlassMat,
            );
            c.position.set(0, 1.32, -0.15);
            g.add(c);
            this.parkedCarsGroup.add(g);
            this.parkedCarSlots.push({
              group: g,
              paint,
              useVan: this.parkedCarSlots.length % 3 === 1,
            });
          }
          carSeq += 1;
        }
      }
    }

    // 駐車場照明ポールを駐車枠外縁（北側・南側）へ配置し中央 28m ドライブウェイを完全開放
    const poleMat = this.trackMat(
      createEnoshimaStandardMaterial(this.textures.galvanizedMetal, {
        colorOverride: 0xc2c8ce,
        roughnessOverride: 0.42,
        metalnessOverride: 0.62,
      }),
    );
    const pGlobeMat = this.trackMat(
      new THREE.MeshStandardMaterial({
        color: 0xfff0cc,
        emissive: 0xffd088,
        emissiveIntensity: 1.4,
      }),
    );
    this.lampEmissiveMats.push(pGlobeMat);
    for (const pzOffset of [-25.5, 25.5]) {
      for (const px of [-24, 0, 24]) {
        const pole = new THREE.Mesh(
          this.trackGeo(new THREE.CylinderGeometry(0.08, 0.12, 6.2, 8)),
          poleMat,
        );
        pole.position.set(COORDS.spaParking[0] + px, 6.0, COORDS.spaParking[1] + pzOffset);
        this.group.add(pole);
        const lamp = new THREE.Mesh(this.trackGeo(new THREE.SphereGeometry(0.26, 8, 8)), pGlobeMat);
        lamp.position.set(COORDS.spaParking[0] + px, 9.1, COORDS.spaParking[1] + pzOffset);
        this.group.add(lamp);
      }
    }
    this.palmAnchors.push({
      x: COORDS.spaParking[0] - 38,
      y: 2.9,
      z: COORDS.spaParking[1] - 24,
      yaw: 0.4,
      scale: 1.0,
    });
    this.palmAnchors.push({
      x: COORDS.spaParking[0] + 38,
      y: 2.9,
      z: COORDS.spaParking[1] - 24,
      yaw: 1.2,
      scale: 1.0,
    });

    // 浮き桟橋（係留ヨット列：水面上 y=0.4m に浮かせる）
    for (const pz of [COORDS.yachtHarbor[1] + 35, COORDS.yachtHarbor[1] + 72]) {
      const pier = new THREE.Mesh(this.trackGeo(new THREE.BoxGeometry(92, 0.9, 3.2)), concreteMat);
      pier.position.set(COORDS.yachtHarbor[0] + 58, 0.4, pz);
      pier.receiveShadow = true;
      this.group.add(pier);
    }
  }

  /**
   * 島全域の尾根を覆う常緑照葉樹・クロマツ林（GLB 読込後はアルファカットアウト樹木 InstancedMesh へ置換）。
   */
  private buildIslandForestCanopy(): void {
    const foliageMat = this.trackMat(
      createEnoshimaStandardMaterial(this.textures.coastalFoliage, {
        repeatX: 2,
        repeatY: 2,
        colorOverride: 0xc2d4a4,
        roughnessOverride: 0.9,
        metalnessOverride: 0.0,
      }),
    );
    const geo = this.trackGeo(new THREE.IcosahedronGeometry(1.0, 1));
    const rng = mulberry32(31007);
    const matrices: THREE.Matrix4[] = [];
    const dummy = new THREE.Object3D();

    for (let x = -2560; x <= -1840; x += 24) {
      for (let z = 540; z <= 960; z += 24) {
        const y = sampleWorldY(x, z);
        if (y < 14.0) {
          continue;
        }
        // コッキング苑広場・主要神社・仲見世通りを空ける（p2_04 視界 (-2102, 775) から 60m 以内を伐採）
        const nearSeaCandle = Math.hypot(x - COORDS.seaCandle[0], z - COORDS.seaCandle[1]) < 60;
        const nearZuishin = Math.hypot(x - COORDS.zuishinmon[0], z - COORDS.zuishinmon[1]) < 28;
        const nearHetsu = Math.hypot(x - COORDS.hetsumiya[0], z - COORDS.hetsumiya[1]) < 26;
        const nearNakatsu = Math.hypot(x - COORDS.nakatsumiya[0], z - COORDS.nakatsumiya[1]) < 24;
        let nearIslandDrive = false;
        for (let rIdx = 0; rIdx < ENOSHIMA_ISLAND_DRIVE_POINTS.length - 1; rIdx += 1) {
          const rA = ENOSHIMA_ISLAND_DRIVE_POINTS[rIdx]!;
          const rB = ENOSHIMA_ISLAND_DRIVE_POINTS[rIdx + 1]!;
          if (distToSegment2D(x, z, rA[0], rA[2], rB[0], rB[2]).dist < 18) {
            nearIslandDrive = true;
            break;
          }
        }
        if (nearSeaCandle || nearZuishin || nearHetsu || nearNakatsu || nearIslandDrive) {
          continue;
        }
        if (rng() < 0.25) {
          continue;
        }
        const tx = x + (rng() - 0.5) * 14;
        const tz = z + (rng() - 0.5) * 14;
        const ty = sampleWorldY(tx, tz);
        // GLB 樹木用の地表接地トランスフォーム（高さ ~8.6m → 12–18m 級の密な亜熱帯照葉樹林へ）
        dummy.position.set(tx, ty - 0.5, tz);
        dummy.rotation.set(0, rng() * Math.PI * 2, 0);
        const treeScale = 1.45 + rng() * 0.75;
        dummy.scale.setScalar(treeScale);
        dummy.updateMatrix();
        if (rng() < 0.28) {
          this.forestPineMatrices.push(dummy.matrix.clone());
        } else {
          this.forestEvergreenMatrices.push(dummy.matrix.clone());
        }

        // フォールバック用キャノピー（GLB 読込後に非表示）
        dummy.position.set(tx, y + 3.8 + rng() * 2.5, tz);
        dummy.rotation.set(0, rng() * Math.PI * 2, 0);
        const s = 9.0 + rng() * 6.5;
        dummy.scale.set(s, s * 0.56, s * (0.9 + rng() * 0.25));
        dummy.updateMatrix();
        matrices.push(dummy.matrix.clone());
      }
    }

    const inst = new THREE.InstancedMesh(geo, foliageMat, matrices.length);
    inst.name = "EnoshimaIslandForestCanopy";
    inst.receiveShadow = true;
    const tint = new THREE.Color();
    for (let i = 0; i < matrices.length; i += 1) {
      inst.setMatrixAt(i, matrices[i]!);
      const lum = 0.8 + rng() * 0.34;
      tint.setRGB(lum * 0.9, lum, lum * 0.86);
      inst.setColorAt(i, tint);
    }
    inst.instanceMatrix.needsUpdate = true;
    if (inst.instanceColor) {
      inst.instanceColor.needsUpdate = true;
    }
    this.fallbackForestGroup.add(inst);
  }

  private getLandmarkPlacements(): ReadonlyArray<LandmarkPlacement> {
    const ryurenGroundY = Math.max(26.0, sampleWorldY(COORDS.ryurenBell[0], COORDS.ryurenBell[1]));
    const placements: LandmarkPlacement[] = [
      {
        nodeName: "KataseDragonStation",
        xRel: COORDS.kataseSta[0],
        y: 2.8,
        zRel: COORDS.kataseSta[1],
        yawRad: 0.12,
      },
      {
        nodeName: "BronzeTorii",
        xRel: COORDS.bronzeTorii[0],
        y: 9.2,
        zRel: COORDS.bronzeTorii[1],
        // blender-assets (#44): 扁額・正面は +Z。弁天橋から北北東向きに来る参拝客へ正面を向ける
        yawRad: Math.atan2(
          BRIDGE_SOUTH_REL.x - COORDS.bronzeTorii[0],
          BRIDGE_SOUTH_REL.y - COORDS.bronzeTorii[1],
        ),
      },
      {
        nodeName: "VermilionTorii",
        xRel: COORDS.vermilionTorii[0],
        y: 23.5,
        zRel: COORDS.vermilionTorii[1],
        yawRad: Math.atan2(
          COORDS.nakamiseMid[0] - COORDS.vermilionTorii[0],
          COORDS.nakamiseMid[1] - COORDS.vermilionTorii[1],
        ),
      },
      {
        nodeName: "ZuishinmonGate",
        xRel: COORDS.zuishinmon[0],
        y: 45.8,
        zRel: COORDS.zuishinmon[1],
        yawRad: Math.atan2(
          COORDS.vermilionTorii[0] - COORDS.zuishinmon[0],
          COORDS.vermilionTorii[1] - COORDS.zuishinmon[1],
        ),
      },
      {
        nodeName: "EnoshimaShrineHall",
        xRel: COORDS.hetsumiya[0],
        y: 46.2,
        zRel: COORDS.hetsumiya[1],
        yawRad: Math.atan2(
          COORDS.zuishinmon[0] - COORDS.hetsumiya[0],
          COORDS.zuishinmon[1] - COORDS.hetsumiya[1],
        ),
      },
      {
        nodeName: "EnoshimaShrineHall",
        xRel: COORDS.nakatsumiya[0],
        y: 60.6,
        zRel: COORDS.nakatsumiya[1],
        yawRad: Math.atan2(
          COORDS.hetsumiya[0] - COORDS.nakatsumiya[0],
          COORDS.hetsumiya[1] - COORDS.nakatsumiya[1],
        ),
        scale: 0.9,
      },
      {
        nodeName: "EnoshimaShrineHall",
        xRel: COORDS.okutsumiya[0],
        y: Math.max(38.5, sampleWorldY(COORDS.okutsumiya[0], COORDS.okutsumiya[1])),
        zRel: COORDS.okutsumiya[1],
        yawRad: Math.atan2(
          COORDS.yamaFutatsu[0] - COORDS.okutsumiya[0],
          COORDS.yamaFutatsu[1] - COORDS.okutsumiya[1],
        ),
        scale: 0.85,
      },
      {
        nodeName: "RyurenBellPavilion",
        xRel: COORDS.ryurenBell[0],
        y: ryurenGroundY,
        zRel: COORDS.ryurenBell[1],
        yawRad: -0.35,
      },
      {
        nodeName: "SeaCandleTower",
        xRel: COORDS.seaCandle[0],
        y: 59.8,
        zRel: COORDS.seaCandle[1],
        yawRad: 0,
        isBeacon: true,
      },
      {
        nodeName: "YachtHarborLighthouse",
        xRel: COORDS.yachtHarbor[0] + 150,
        y: 3.1,
        zRel: COORDS.yachtHarbor[1] + 98,
        yawRad: 0,
        isBeacon: true,
      },
    ];

    // 弁天橋装飾街灯
    for (let i = 1; i <= 9; i += 1) {
      const t = i / 10;
      const bx = BRIDGE_NORTH_REL.x + BRIDGE_VEC_X * t - BRIDGE_EAST_X * 12.1;
      const bz = BRIDGE_NORTH_REL.y + BRIDGE_VEC_Z * t - BRIDGE_EAST_Z * 12.1;
      const archY =
        ENOSHIMA_BRIDGE_SPEC.endElevationM +
        (ENOSHIMA_BRIDGE_SPEC.crestElevationM - ENOSHIMA_BRIDGE_SPEC.endElevationM) *
          Math.sin(t * Math.PI);
      placements.push({
        nodeName: "BentenBridgeLamp",
        xRel: bx,
        y: archY + 0.08,
        zRel: bz,
        yawRad: BRIDGE_YAW_RAD + Math.PI * 0.5,
        isLamp: true,
      });
    }

    // 参道石灯籠（仲見世両脇に法線オフセットで整列）
    const nDx = COORDS.vermilionTorii[0] - COORDS.bronzeTorii[0];
    const nDz = COORDS.vermilionTorii[1] - COORDS.bronzeTorii[1];
    const nLen = Math.hypot(nDx, nDz);
    const nRightX = -nDz / nLen;
    const nRightZ = nDx / nLen;
    for (let i = 1; i <= 5; i += 1) {
      const t = i / 6;
      const lx = COORDS.bronzeTorii[0] + nDx * t;
      const lz = COORDS.bronzeTorii[1] + nDz * t;
      const ly = 9.2 + (23.5 - 9.2) * t;
      placements.push({
        nodeName: "ShrineStoneLantern",
        xRel: lx - nRightX * 3.1,
        y: ly,
        zRel: lz - nRightZ * 3.1,
        yawRad: Math.atan2(nRightX, nRightZ),
        isLamp: true,
      });
    }

    // 湘南港 係留ヨット群（17_yacht_harbor_promenade.jpg）
    const rng = mulberry32(42001);
    for (let r = 0; r < 2; r += 1) {
      const baseZ = COORDS.yachtHarbor[1] + (r === 0 ? 44 : 82);
      for (let c = 0; c < 10; c += 1) {
        placements.push({
          nodeName: "MooredYacht",
          xRel: COORDS.yachtHarbor[0] + 18 + c * 9.5 + (rng() - 0.5) * 2.0,
          y: 0.05,
          zRel: baseZ + (rng() - 0.5) * 2.5,
          yawRad: r === 0 ? 0.15 : -Math.PI + 0.15,
          scale: 0.9 + rng() * 0.25,
          isYacht: true,
        });
      }
    }

    return placements;
  }

  private buildFallbackLandmarks(): void {
    const whiteMat = this.trackMat(
      new THREE.MeshStandardMaterial({ color: 0xebeae4, roughness: 0.5, metalness: 0.2 }),
    );
    const vermilionMat = this.trackMat(
      new THREE.MeshStandardMaterial({ color: 0xb83324, roughness: 0.55, metalness: 0.1 }),
    );
    const bronzeMat = this.trackMat(
      new THREE.MeshStandardMaterial({ color: 0x3b5848, roughness: 0.45, metalness: 0.65 }),
    );
    const lampMat = this.trackMat(
      new THREE.MeshStandardMaterial({
        color: 0xfff0c8,
        emissive: 0xffc66e,
        emissiveIntensity: 1.4,
      }),
    );
    this.lampEmissiveMats.push(lampMat);

    // シーキャンドル仮シルエット（GLB 読込前）
    const tower = new THREE.Mesh(
      this.trackGeo(new THREE.CylinderGeometry(3.4, 8.2, 59.8, 12)),
      whiteMat,
    );
    tower.position.set(COORDS.seaCandle[0], 59.8 + 29.9, COORDS.seaCandle[1]);
    this.fallbackLandmarksGroup.add(tower);

    const beaconMat = this.trackMat(
      new THREE.MeshStandardMaterial({
        color: 0xfff7dc,
        emissive: 0xffd07a,
        emissiveIntensity: 3.2,
      }),
    );
    const beacon = new THREE.Mesh(this.trackGeo(new THREE.SphereGeometry(4.0, 12, 10)), beaconMat);
    beacon.name = "SeaCandleBeacon";
    // blender-assets (#44): SeaCandleBeacon はタワー基準 y ∈ [51.90, 54.10] (中心 +53.0m)
    beacon.position.set(COORDS.seaCandle[0], 59.8 + 53.0, COORDS.seaCandle[1]);
    this.fallbackLandmarksGroup.add(beacon);
    this.seaCandleBeaconMat = beaconMat;

    const haloMat = this.trackMat(
      new THREE.MeshBasicMaterial({
        color: 0xffe4a0,
        transparent: true,
        opacity: 0.08,
        blending: THREE.AdditiveBlending,
        depthWrite: false,
      }),
    );
    // ガラス展望室を覆い潰さないコンパクトな灯台グロー（6m 半径）
    const halo = new THREE.Mesh(this.trackGeo(new THREE.SphereGeometry(6.0, 14, 10)), haloMat);
    halo.position.set(COORDS.seaCandle[0], 59.8 + 53.0, COORDS.seaCandle[1]);
    this.group.add(halo);
    this.seaCandleHaloMat = haloMat;

    // 簡易鳥居・竜宮駅・防波堤灯台
    const addTorii = (x: number, y: number, z: number, mat: THREE.Material): void => {
      const top = new THREE.Mesh(this.trackGeo(new THREE.BoxGeometry(8.2, 0.7, 0.9)), mat);
      top.position.set(x, y + 6.4, z);
      this.fallbackLandmarksGroup.add(top);
      for (const ox of [-2.8, 2.8]) {
        const p = new THREE.Mesh(
          this.trackGeo(new THREE.CylinderGeometry(0.32, 0.38, 6.4, 8)),
          mat,
        );
        p.position.set(x + ox, y + 3.2, z);
        this.fallbackLandmarksGroup.add(p);
      }
    };
    addTorii(COORDS.bronzeTorii[0], 9.2, COORDS.bronzeTorii[1], bronzeMat);
    addTorii(COORDS.vermilionTorii[0], 23.5, COORDS.vermilionTorii[1], vermilionMat);

    const dragon = new THREE.Mesh(this.trackGeo(new THREE.BoxGeometry(26, 9.5, 11)), vermilionMat);
    dragon.position.set(COORDS.kataseSta[0], 2.8 + 4.75, COORDS.kataseSta[1]);
    this.fallbackLandmarksGroup.add(dragon);

    const harborLh = new THREE.Mesh(
      this.trackGeo(new THREE.CylinderGeometry(1.1, 1.9, 13.5, 10)),
      whiteMat,
    );
    harborLh.position.set(COORDS.yachtHarbor[0] + 150, 3.1 + 6.75, COORDS.yachtHarbor[1] + 98);
    this.fallbackLandmarksGroup.add(harborLh);

    const hbMat = this.trackMat(
      new THREE.MeshStandardMaterial({
        color: 0xffd0c0,
        emissive: 0xff4433,
        emissiveIntensity: 2.8,
      }),
    );
    const hb = new THREE.Mesh(this.trackGeo(new THREE.SphereGeometry(0.85, 8, 8)), hbMat);
    // blender-assets (#44): YachtHarborLighthouse 高さ 16.50m
    hb.position.set(COORDS.yachtHarbor[0] + 150, 3.1 + 15.6, COORDS.yachtHarbor[1] + 98);
    this.group.add(hb);
    this.harborBeaconMat = hbMat;

    // 簡易ヨット（マストの森シルエット）
    const mastGeo = this.trackGeo(new THREE.CylinderGeometry(0.06, 0.08, 9.5, 6));
    const hullGeo = this.trackGeo(new THREE.BoxGeometry(2.4, 0.85, 6.2));
    for (const p of this.getLandmarkPlacements()) {
      if (!p.isYacht) {
        continue;
      }
      const yg = new THREE.Group();
      yg.position.set(p.xRel, p.y, p.zRel);
      yg.rotation.y = p.yawRad;
      const hull = new THREE.Mesh(hullGeo, whiteMat);
      hull.position.y = 0.25;
      yg.add(hull);
      const mast = new THREE.Mesh(mastGeo, whiteMat);
      mast.position.y = 5.1;
      yg.add(mast);
      this.fallbackLandmarksGroup.add(yg);
      this.bobbingYachts.push({
        group: yg,
        baseY: p.y,
        phase: p.xRel * 0.13 + p.zRel * 0.07,
        baseRoll: 0.02,
      });
    }
  }

  /**
   * 遅延読込モードでも江の島11種ランドマーク・建築キット・駐車車両 GLB を確実に読込・差し替える（冪等）。
   */
  public ensureGlbAssetsLoaded(): Promise<void> {
    const canLoad = typeof window !== "undefined" && !this.disposed;
    if (!canLoad) {
      return Promise.resolve();
    }
    if (this.glbLoadPromise !== null) {
      return this.glbLoadPromise;
    }
    this.glbLoadPromise = Promise.allSettled([
      this.loadLandmarksGlb(),
      this.loadArchitectureKitGlb(),
      this.loadParkedCarsGlb(),
    ]).then(() => undefined);
    return this.glbLoadPromise;
  }

  private instantiatePrototypeList(
    proto: THREE.Object3D,
    matrices: ReadonlyArray<THREE.Matrix4>,
    name: string,
    castShadow = false,
  ): void {
    if (matrices.length === 0) {
      return;
    }
    proto.updateMatrixWorld(true);
    const invRoot = proto.matrixWorld.clone().invert();
    const localMat = new THREE.Matrix4();
    const combined = new THREE.Matrix4();
    let meshIdx = 0;

    proto.traverse((child) => {
      if (!(child instanceof THREE.Mesh)) {
        return;
      }
      const baseMat = child.material;
      let mat: THREE.Material = baseMat;
      let syncedDepthMat: THREE.MeshDepthMaterial | null = null;
      if (baseMat instanceof THREE.MeshStandardMaterial) {
        const lower = `${proto.name} ${child.name} ${baseMat.name}`.toLowerCase();
        const isTrunkOrBark =
          child.name.toLowerCase().includes("trunk") || baseMat.name.toLowerCase().includes("bark");
        // アルファ付き葉・松葉・ヤシ葉カードは alphaTest: 0.45 + alphaToCoverage (MSAA連動) + alpha coverage 保存ミップ + DoubleSide で描画
        const needsCutout =
          !isTrunkOrBark &&
          (Boolean(baseMat.alphaMap) ||
            baseMat.transparent ||
            lower.includes("cutout") ||
            lower.includes("leaf") ||
            lower.includes("needle") ||
            lower.includes("frond") ||
            lower.includes("foliage") ||
            lower.includes("canopy") ||
            lower.includes("shrub"));
        const isBotanicalPart =
          needsCutout ||
          lower.includes("coastalpine") ||
          lower.includes("coastalevergreen") ||
          lower.includes("coastalshrub") ||
          lower.includes("coastalpalm");
        if (isBotanicalPart) {
          const cloned = baseMat.clone();
          if (needsCutout) {
            const preset = getGraphicsQualityPreset(this.quality);
            const cutoutRes = configureFoliageCutoutMaterial(cloned, {
              alphaTest: DEFAULT_FOLIAGE_ALPHA_TEST,
              msaaSamples: preset.msaaSamples,
              preserveMipCoverage: true,
            });
            if (cutoutRes.alphaCoverageTexture) {
              this.ownedClonedTextures.push(cutoutRes.alphaCoverageTexture);
            }
          }
          const windRes = applyVegetationWindAndTranslucency(cloned, {
            isFoliage: needsCutout,
            sharedUniforms: this.foliageWindUniforms,
            minWindHeightM: 0.35,
            maxWindHeightM: 7.2,
            leafFlutterScale: needsCutout ? 1.0 : 0.0,
            translucencyIntensity: needsCutout ? 0.48 : 0.0,
            translucencyColor: 0x8cc63f,
            cacheKeyTag: needsCutout ? "enoshima_island_leaf" : "enoshima_island_trunk",
          });
          syncedDepthMat = windRes.depthMaterial;
          this.ownedMaterials.push(cloned, windRes.depthMaterial);
          mat = cloned;
        }
      }
      const inst = new THREE.InstancedMesh(child.geometry, mat, matrices.length);
      inst.name = `${name}_${meshIdx}`;
      inst.castShadow = castShadow;
      inst.receiveShadow = true;
      if (syncedDepthMat) {
        inst.customDepthMaterial = syncedDepthMat;
      }
      localMat.multiplyMatrices(invRoot, child.matrixWorld);
      for (let i = 0; i < matrices.length; i += 1) {
        combined.multiplyMatrices(matrices[i]!, localMat);
        inst.setMatrixAt(i, combined);
      }
      inst.instanceMatrix.needsUpdate = true;
      this.archKitGroup.add(inst);
      meshIdx += 1;
    });
  }

  private async loadArchitectureKitGlb(): Promise<void> {
    try {
      const loader = createGltfLoader({ withDraco: true });
      const url = assetManager.resolveAssetUrl(ARCH_KIT_MODEL_URL);
      const gltf = await loader.loadAsync(url);
      if (this.disposed || this.archKitLoaded) {
        return;
      }
      const templateByName = new Map<string, THREE.Object3D>();
      gltf.scene.traverse((obj) => {
        if (obj.name && obj.parent === gltf.scene) {
          templateByName.set(obj.name, obj);
        }
      });
      if (templateByName.size === 0) {
        gltf.scene.traverse((obj) => {
          if (obj.name) {
            templateByName.set(obj.name, obj);
          }
        });
      }
      if (templateByName.size === 0) {
        return;
      }
      this.archKitLoaded = true;

      // 1. 仲見世通り NakamiseShop_A/B/C
      const shopProtos = ["NakamiseShop_A", "NakamiseShop_B", "NakamiseShop_C"]
        .map((n) => templateByName.get(n))
        .filter((p): p is THREE.Object3D => Boolean(p));
      if (shopProtos.length > 0 && this.nakamiseShopAnchors.length > 0) {
        this.nakamiseFallbackShopsGroup.visible = false;
        for (const a of this.nakamiseShopAnchors) {
          const proto = shopProtos[a.variant % shopProtos.length]!;
          const clone = proto.clone(true);
          clone.position.set(a.x, a.y, a.z);
          clone.rotation.y = a.yaw;
          clone.traverse((c) => {
            if (c instanceof THREE.Mesh) {
              c.castShadow = true;
              c.receiveShadow = true;
            }
          });
          this.archKitGroup.add(clone);
        }
      }

      // 2. サムエル・コッキング苑パビリオン（#71: 原点同心円 r=18.6m, +Z 側に弧が展開）
      const pavilionProto = templateByName.get("SamuelCockingPavilion");
      if (pavilionProto) {
        this.cockingFallbackGroup.visible = false;
        const pav = pavilionProto.clone(true);
        pav.position.set(COORDS.seaCandle[0], 59.8, COORDS.seaCandle[1]);
        pav.rotation.y = Math.atan2(43.9, 21.6) - 0.55;
        pav.traverse((c) => {
          if (c instanceof THREE.Mesh) {
            c.castShadow = true;
            c.receiveShadow = true;
          }
        });
        this.archKitGroup.add(pav);
      }

      // 3. 島尾根の常緑樹林・クロマツ（IcosahedronGeometry 廃止！）
      const dummy = new THREE.Object3D();
      const evergreenProto = templateByName.get("CoastalEvergreenTree");
      const pineProto = templateByName.get("CoastalPineTree");
      if (evergreenProto || pineProto) {
        this.fallbackForestGroup.visible = false;
        if (evergreenProto) {
          this.instantiatePrototypeList(
            evergreenProto,
            this.forestEvergreenMatrices,
            "EnoshimaEvergreenTrees",
            false,
          );
        }
        if (pineProto) {
          const extraPines = this.pineAnchors.map((a) => {
            dummy.position.set(a.x, a.y, a.z);
            dummy.rotation.set(0, a.yaw, 0);
            dummy.scale.setScalar(a.scale);
            dummy.updateMatrix();
            return dummy.matrix.clone();
          });
          this.instantiatePrototypeList(
            pineProto,
            [...this.forestPineMatrices, ...extraPines],
            "EnoshimaPineTrees",
            true,
          );
        }
      }

      // 4. 低木・ヤシ・陸置きボート・双灯マリーナランプ
      const shrubProto = templateByName.get("CoastalShrubCluster");
      if (shrubProto && this.shrubAnchors.length > 0) {
        const mats = this.shrubAnchors.map((a) => {
          dummy.position.set(a.x, a.y, a.z);
          dummy.rotation.set(0, a.yaw, 0);
          dummy.scale.setScalar(a.scale);
          dummy.updateMatrix();
          return dummy.matrix.clone();
        });
        this.instantiatePrototypeList(shrubProto, mats, "EnoshimaShrubClusters", false);
      }

      const palmProto = templateByName.get("CoastalPalmTree");
      if (palmProto && this.palmAnchors.length > 0) {
        const mats = this.palmAnchors.map((a) => {
          dummy.position.set(a.x, a.y, a.z);
          dummy.rotation.set(0, a.yaw, 0);
          dummy.scale.setScalar(a.scale);
          dummy.updateMatrix();
          return dummy.matrix.clone();
        });
        this.instantiatePrototypeList(palmProto, mats, "EnoshimaPalmTrees", true);
      }

      const trailerProto = templateByName.get("HarborBoatTrailer");
      if (trailerProto && this.boatTrailerAnchors.length > 0) {
        for (const a of this.boatTrailerAnchors) {
          const clone = trailerProto.clone(true);
          clone.position.set(a.x, a.y, a.z);
          clone.rotation.y = a.yaw;
          clone.traverse((c) => {
            if (c instanceof THREE.Mesh) {
              c.castShadow = true;
              c.receiveShadow = true;
            }
          });
          this.archKitGroup.add(clone);
        }
      }

      const marinaLampProto = templateByName.get("MarinaTwinLamp");
      if (marinaLampProto && this.marinaLampAnchors.length > 0) {
        for (const a of this.marinaLampAnchors) {
          const clone = marinaLampProto.clone(true);
          clone.position.set(a.x, a.y, a.z);
          clone.rotation.y = a.yaw;
          clone.traverse((c) => {
            if (!(c instanceof THREE.Mesh)) {
              return;
            }
            const std = c.material instanceof THREE.MeshStandardMaterial ? c.material : null;
            if (std && (std.emissiveIntensity > 0.1 || c.name.toLowerCase().includes("globe"))) {
              const lm = std.clone();
              c.material = lm;
              this.ownedMaterials.push(lm);
              this.lampEmissiveMats.push(lm);
            }
          });
          this.archKitGroup.add(clone);
        }
      }

      this.applyEnvironmentVisuals();
      logger.info("enoshimaIsland", "glb.arch_kit_loaded", "Loaded enoshima_architecture_kit.glb", {
        nodeCount: templateByName.size,
      });
    } catch (err) {
      logger.debug("enoshimaIsland", "glb.arch_kit_fallback", "Using fallback architecture kit", {
        error: err instanceof Error ? err.message : String(err),
      });
    }
  }

  private buildCoastalTraffic(): void {
    const r134Route = ENOSHIMA_R134_WEST_POINTS.slice(1);
    const r134Meta = buildPolylineCumulativeLengths(r134Route);
    const ohashiMeta = buildPolylineCumulativeLengths(this.ohashiRoutePoints);

    const paints = [
      0xf1f5f9, 0x1f2937, 0xb8c0c8, 0x8b2c22, 0x1e4e6e, 0xd8cdb8, 0x2f3b4a, 0xe2e8f0, 0x5c3b2e,
      0x34495e,
    ];
    const fallbackBodyGeo = this.trackGeo(new THREE.BoxGeometry(1.78, 0.72, 4.35));
    const fallbackCabinGeo = this.trackGeo(new THREE.BoxGeometry(1.62, 0.62, 2.2));
    const fallbackGlassMat = this.trackMat(
      new THREE.MeshStandardMaterial({ color: 0x1e293b, roughness: 0.14, metalness: 0.72 }),
    );

    const spawnTrafficSlot = (
      route: ReadonlyArray<readonly [number, number, number]>,
      meta: { cumulativeLens: number[]; totalLen: number },
      direction: 1 | -1,
      laneOffsetM: number,
      speedMps: number,
      phaseRatio: number,
      index: number,
    ): void => {
      if (meta.totalLen < 20) {
        return;
      }
      const paint = paints[index % paints.length]!;
      const group = new THREE.Group();
      const bodyMat = this.trackMat(
        new THREE.MeshStandardMaterial({ color: paint, roughness: 0.28, metalness: 0.42 }),
      );
      const body = new THREE.Mesh(fallbackBodyGeo, bodyMat);
      body.position.y = 0.68;
      body.castShadow = true;
      group.add(body);
      const cabin = new THREE.Mesh(fallbackCabinGeo, fallbackGlassMat);
      cabin.position.set(0, 1.32, -0.18);
      group.add(cabin);
      this.coastalTrafficGroup.add(group);

      const slot: CoastalTrafficCarSlot = {
        group,
        paint,
        useVan: index % 3 === 1,
        route,
        cumulativeLens: meta.cumulativeLens,
        totalLen: meta.totalLen,
        direction,
        laneOffsetM,
        speedMps,
        phaseOffsetM: meta.totalLen * phaseRatio,
      };
      const pose = sampleCoastalTrafficPose(slot, 0);
      group.position.set(pose.x, pose.y, pose.z);
      group.rotation.order = "YXZ";
      group.rotation.set(pose.pitch, pose.yaw, 0);
      this.coastalTrafficSlots.push(slot);
    };

    // 国道134号西延長（腰越〜片瀬）: 西行き 3台（海側左車線）＋ 東行き 3台（山側左車線）
    const r134Specs: ReadonlyArray<{ dir: 1 | -1; speed: number; phase: number }> = [
      { dir: 1, speed: 12.2, phase: 0.14 },
      { dir: 1, speed: 13.4, phase: 0.48 },
      { dir: 1, speed: 11.6, phase: 0.79 },
      { dir: -1, speed: 12.6, phase: 0.08 },
      { dir: -1, speed: 11.8, phase: 0.42 },
      { dir: -1, speed: 13.0, phase: 0.74 },
    ];
    for (let i = 0; i < r134Specs.length; i += 1) {
      const s = r134Specs[i]!;
      spawnTrafficSlot(r134Route, r134Meta, s.dir, 2.55, s.speed, s.phase, i);
    }

    // 江の島大橋: 南行き（片瀬→島）2台 ＋ 北行き（島→片瀬）2台（各左側車線）
    const bridgeSpecs: ReadonlyArray<{ dir: 1 | -1; speed: number; phase: number }> = [
      { dir: 1, speed: 10.6, phase: 0.18 },
      { dir: 1, speed: 11.2, phase: 0.72 },
      { dir: -1, speed: 10.8, phase: 0.28 },
      { dir: -1, speed: 11.4, phase: 0.78 },
    ];
    for (let i = 0; i < bridgeSpecs.length; i += 1) {
      const s = bridgeSpecs[i]!;
      spawnTrafficSlot(
        this.ohashiRoutePoints,
        ohashiMeta,
        s.dir,
        2.4,
        s.speed,
        s.phase,
        r134Specs.length + i,
      );
    }
  }

  private async loadParkedCarsGlb(): Promise<void> {
    try {
      const loader = createGltfLoader({ withDraco: true });
      const url = assetManager.resolveAssetUrl(NPC_VEHICLES_MODEL_URL);
      const gltf = await loader.loadAsync(url);
      const totalCarSlots = this.parkedCarSlots.length + this.coastalTrafficSlots.length;
      if (this.disposed || totalCarSlots === 0) {
        return;
      }
      const sedanParts: THREE.Mesh[] = [];
      const vanParts: THREE.Mesh[] = [];
      gltf.scene.traverse((obj) => {
        if (!(obj instanceof THREE.Mesh)) {
          return;
        }
        if (obj.name.startsWith("NpcVan_")) {
          vanParts.push(obj);
        } else if (obj.name.startsWith("NpcSedan_")) {
          sedanParts.push(obj);
        }
      });
      if (sedanParts.length === 0) {
        return;
      }
      const applyCarParts = (
        slot: { readonly group: THREE.Group; readonly paint: number; readonly useVan: boolean },
        enableLights: boolean,
      ): void => {
        const parts = slot.useVan && vanParts.length > 0 ? vanParts : sedanParts;
        slot.group.clear();
        for (const src of parts) {
          const clone = src.clone();
          clone.position.copy(src.position);
          clone.quaternion.copy(src.quaternion);
          clone.scale.copy(src.scale);
          clone.castShadow = true;
          clone.receiveShadow = true;
          if (
            clone.name.includes("_Body") &&
            clone.material instanceof THREE.MeshStandardMaterial
          ) {
            const m = clone.material.clone();
            m.color.setHex(slot.paint);
            clone.material = m;
            this.ownedMaterials.push(m);
          } else if (
            enableLights &&
            clone.name.includes("_Headlight") &&
            clone.material instanceof THREE.MeshStandardMaterial
          ) {
            const hl = clone.material.clone();
            hl.emissive = new THREE.Color(0xffe6b0);
            clone.material = hl;
            this.ownedMaterials.push(hl);
            this.lampEmissiveMats.push(hl);
          } else if (
            enableLights &&
            clone.name.includes("_Taillight") &&
            clone.material instanceof THREE.MeshStandardMaterial
          ) {
            const tl = clone.material.clone();
            tl.emissive = new THREE.Color(0xff2e20);
            tl.emissiveIntensity = 1.6;
            clone.material = tl;
            this.ownedMaterials.push(tl);
            this.lampEmissiveMats.push(tl);
          }
          slot.group.add(clone);
        }
      };
      for (const slot of this.parkedCarSlots) {
        applyCarParts(slot, false);
      }
      for (const slot of this.coastalTrafficSlots) {
        applyCarParts(slot, true);
      }
      this.applyEnvironmentVisuals();
      logger.info(
        "enoshimaIsland",
        "glb.parked_cars_loaded",
        "Loaded Blender npc_vehicles.glb for Spa Parking and coastal traffic",
        {
          parkedCount: this.parkedCarSlots.length,
          trafficCount: this.coastalTrafficSlots.length,
        },
      );
    } catch (err) {
      logger.debug("enoshimaIsland", "glb.parked_cars_fallback", "Using fallback parked cars", {
        error: err instanceof Error ? err.message : String(err),
      });
    }
  }

  private async loadLandmarksGlb(): Promise<void> {
    try {
      const loader = createGltfLoader({ withDraco: true });
      const url = assetManager.resolveAssetUrl(LANDMARKS_MODEL_URL);
      const gltf = await loader.loadAsync(url);
      if (this.disposed || this.glbLoaded) {
        return;
      }
      const templateByName = new Map<string, THREE.Object3D>();
      gltf.scene.traverse((obj) => {
        if (obj.name) {
          templateByName.set(obj.name, obj);
        }
      });
      if (templateByName.size === 0) {
        return;
      }
      this.glbLoaded = true;
      this.fallbackLandmarksGroup.visible = false;
      this.bobbingYachts.length = 0;

      for (const spec of this.getLandmarkPlacements()) {
        const proto = templateByName.get(spec.nodeName);
        if (!proto) {
          continue;
        }
        const clone = proto.clone(true);
        clone.position.set(spec.xRel, spec.y, spec.zRel);
        clone.rotation.y = spec.yawRad;
        if (spec.scale !== undefined) {
          clone.scale.setScalar(spec.scale);
        }
        clone.traverse((child) => {
          if (!(child instanceof THREE.Mesh)) {
            return;
          }
          child.castShadow = spec.nodeName !== "MooredYacht";
          child.receiveShadow = true;
          const std = child.material instanceof THREE.MeshStandardMaterial ? child.material : null;
          if (!std) {
            return;
          }
          if (child.name.includes("SeaCandleBeacon")) {
            const bm = std.clone();
            bm.emissive = new THREE.Color(0xffd07a);
            child.material = bm;
            this.ownedMaterials.push(bm);
            this.seaCandleBeaconMat = bm;
          } else if (
            spec.nodeName === "KataseDragonStation" &&
            (std.emissiveIntensity > 0.25 || std.emissive.r + std.emissive.g + std.emissive.b > 0.4)
          ) {
            // p2_10 竜宮城アーチ開口の白飛びを抑えるため専用制御へ分離
            const dm = std.clone();
            child.material = dm;
            this.ownedMaterials.push(dm);
            this.dragonEmissiveMats.push(dm);
          } else if (
            spec.isLamp &&
            (std.emissiveIntensity > 0.1 ||
              child.name.toLowerCase().includes("lantern") ||
              child.name.toLowerCase().includes("globe"))
          ) {
            const lm = std.clone();
            child.material = lm;
            this.ownedMaterials.push(lm);
            this.lampEmissiveMats.push(lm);
          }
        });
        this.glbLandmarksGroup.add(clone);
        if (spec.isYacht) {
          this.bobbingYachts.push({
            group: clone as THREE.Group,
            baseY: spec.y,
            phase: spec.xRel * 0.13 + spec.zRel * 0.07,
            baseRoll: 0.015,
          });
        }
      }
      this.applyEnvironmentVisuals();
      logger.info(
        "enoshimaIsland",
        "glb.landmarks_loaded",
        "Loaded enoshima_island_landmarks.glb",
        {
          nodeCount: templateByName.size,
        },
      );
    } catch (err) {
      logger.debug("enoshimaIsland", "glb.landmarks_fallback", "Using fallback island landmarks", {
        error: err instanceof Error ? err.message : String(err),
      });
    }
  }

  /**
   * 島地形 Trimesh + 双子橋デッキ/欄干 + R134 延長 + 駐車場の Rapier 物理コライダーを接続する。
   */
  public attachPhysics(world: RAPIER.World, rapier: typeof RAPIER): void {
    this.physicsWorldRef = world;
    this.detachPhysics();

    const body = world.createRigidBody(
      rapier.RigidBodyDesc.fixed().setTranslation(
        ENOSHIMA_CROSSING_LOCAL.x,
        0,
        ENOSHIMA_CROSSING_LOCAL.z,
      ),
    );
    const created: RAPIER.Collider[] = [];
    const drivableHandles: number[] = [];
    const obstacleHandles: number[] = [];
    const registerCol = (col: RAPIER.Collider, kind: "drivable" | "obstacle"): void => {
      created.push(col);
      if (typeof col?.handle !== "number") {
        return;
      }
      if (kind === "drivable") {
        drivableHandles.push(col.handle);
      } else {
        obstacleHandles.push(col.handle);
      }
    };

    // 1. 地形物理 Trimesh 群（江の島本島 96x96 + 沿岸本土 96x32 + 江の島リージョン全域 96x64）
    // Why 舗装道路・橋・駐車場・岸壁コリドー下を明示的に彫り込み、さらにリージョン全域へ広げるか:
    // - 粗い島 Trimesh が R134 西延長 (-1340..-1500m) や島内シーサイド道路 (-1870, +540m) の上へ
    //   最大 +4.4m〜+9.8m 突き出して路面走行を阻害するのを防ぐため。
    // - 鎌倉高校前・腰越・片瀬・すばな通り北側・七里ヶ浜に広がる PLATEAU MVT 道路全域で
    //   コライダー空白地帯（すり抜け落下）をゼロにするため。
    const drivePlatforms = Object.values(ENOSHIMA_DRIVE_DECK_PLATFORMS_REL);
    const drivePolylines: ReadonlyArray<{
      readonly pts: ReadonlyArray<readonly [number, number, number]>;
      readonly carveRadiusM: number;
    }> = [
      { pts: ENOSHIMA_R134_WEST_POINTS, carveRadiusM: 22.0 },
      { pts: ENOSHIMA_ISLAND_DRIVE_POINTS, carveRadiusM: 20.0 },
      { pts: ENOSHIMA_SUBANA_DORI_POINTS, carveRadiusM: 18.0 },
      { pts: ENOSHIMA_NAKAMISE_POINTS.slice(1), carveRadiusM: 12.0 },
      { pts: ENOSHIMA_KATASE_STATION_ACCESS_POINTS, carveRadiusM: 16.0 },
      { pts: ENOSHIMA_KATASE_TO_SUBANA_POINTS, carveRadiusM: 14.0 },
      { pts: ENOSHIMA_SHRINE_SWITCHBACK_POINTS, carveRadiusM: 14.0 },
      { pts: ENOSHIMA_SUMMIT_LOOP_POINTS, carveRadiusM: 14.0 },
      { pts: ENOSHIMA_WEST_RIDGE_CHIGOGAFUCHI_POINTS, carveRadiusM: 14.0 },
      { pts: ENOSHIMA_BEACH_RAMP_POINTS, carveRadiusM: 12.0 },
      { pts: ENOSHIMA_STATION_ACCESS_POINTS, carveRadiusM: 12.0 },
    ];
    const sampleCarvedPhysicsY = (
      xRel: number,
      zRel: number,
      patchMarginM: number,
      depressMask: { hero: boolean; island: boolean; mainland: boolean },
    ): number => {
      const worldX = ENOSHIMA_CROSSING_LOCAL.x + xRel;
      const worldZ = ENOSHIMA_CROSSING_LOCAL.z + zRel;
      let y = sampleWorldY(xRel, zRel);
      const bridgeY = sampleEnoshimaBridgeY(worldX, worldZ);
      const isSeaBridgeSpan = bridgeY !== null && zRel > -75 && zRel < 465;
      const isInMarinaBasin =
        xRel > COORDS.yachtHarbor[0] + 2 &&
        xRel < COORDS.yachtHarbor[0] + 144 &&
        zRel > COORDS.yachtHarbor[1] + 10 &&
        zRel < COORDS.yachtHarbor[1] + 105;
      const isOpenSeaFloor = y <= 0.05 && !isOnEnoshimaIsland(worldX, worldZ) && bridgeY === null;
      if (isSeaBridgeSpan || isInMarinaBasin || isOpenSeaFloor) {
        return -2.5;
      }

      // 格子幅分のマージン (patchMarginM) を加えて彫り込むことで、三角形線形補間の凸性により
      // 隣接する崖頂点から伸びる斜辺が舗装道路スラブ上へ突き抜けるのを数学的にゼロにする。
      const isUnderHeroR134 =
        xRel >= ENOSHIMA_R134_EAST_CORRIDOR.minXRel - patchMarginM &&
        xRel <= ENOSHIMA_R134_EAST_CORRIDOR.maxXRel + patchMarginM &&
        Math.abs(zRel - ENOSHIMA_R134_EAST_CORRIDOR.centerZRel) <=
          ENOSHIMA_R134_EAST_CORRIDOR.halfWidthM + patchMarginM;
      if (isUnderHeroR134) {
        y = Math.min(y, ENOSHIMA_R134_EAST_CORRIDOR.elevationM - 0.45);
      }

      for (let pIdx = 0; pIdx < drivePlatforms.length; pIdx += 1) {
        const deck = drivePlatforms[pIdx]!;
        const isNearPlatform =
          Math.abs(xRel - deck.cx) <= deck.halfX + patchMarginM &&
          Math.abs(zRel - deck.cz) <= deck.halfZ + patchMarginM;
        if (isNearPlatform) {
          y = Math.min(y, deck.topY - 0.45);
        }
      }

      for (let r = 0; r < drivePolylines.length; r += 1) {
        const { pts, carveRadiusM } = drivePolylines[r]!;
        const effectiveRadius = Math.max(carveRadiusM, 7.5 + patchMarginM);
        for (let k = 0; k < pts.length - 1; k += 1) {
          const a = pts[k]!;
          const b = pts[k + 1]!;
          const { dist, t } = distToSegment2D(xRel, zRel, a[0], a[2], b[0], b[2]);
          if (dist < effectiveRadius) {
            const roadY = a[1] + (b[1] - a[1]) * t;
            y = Math.min(y, roadY - 0.45);
          }
        }
      }

      const isInsideHeroPatch =
        depressMask.hero && xRel >= -176 && xRel <= 176 && zRel >= -131 && zRel <= 52;
      const isInsideIslandPatch =
        depressMask.island &&
        worldX >= -21890 &&
        worldX <= -20310 &&
        worldZ >= 39060 &&
        worldZ <= 40640;
      const isInsideMainlandPatch =
        depressMask.mainland &&
        worldX >= -20990 &&
        worldX <= -17810 &&
        worldZ >= 38710 &&
        worldZ <= 39590;
      if (isInsideHeroPatch || isInsideIslandPatch || isInsideMainlandPatch) {
        y -= 0.45;
      }

      return y;
    };

    const addTerrainTrimeshPatch = (
      xMinWorld: number,
      xMaxWorld: number,
      zMinWorld: number,
      zMaxWorld: number,
      segsX: number,
      segsZ: number,
      depressMask: { hero: boolean; island: boolean; mainland: boolean },
    ): void => {
      const xMinRel = xMinWorld - ENOSHIMA_CROSSING_LOCAL.x;
      const xMaxRel = xMaxWorld - ENOSHIMA_CROSSING_LOCAL.x;
      const zMinRel = zMinWorld - ENOSHIMA_CROSSING_LOCAL.z;
      const zMaxRel = zMaxWorld - ENOSHIMA_CROSSING_LOCAL.z;
      const cellStepX = (xMaxWorld - xMinWorld) / segsX;
      const cellStepZ = (zMaxWorld - zMinWorld) / segsZ;
      const patchMarginM = Math.max(cellStepX, cellStepZ) * 1.15;
      const verts = new Float32Array((segsX + 1) * (segsZ + 1) * 3);
      const indices = new Uint32Array(segsX * segsZ * 6);
      for (let j = 0; j <= segsZ; j += 1) {
        const zRel = zMinRel + (zMaxRel - zMinRel) * (j / segsZ);
        for (let i = 0; i <= segsX; i += 1) {
          const xRel = xMinRel + (xMaxRel - xMinRel) * (i / segsX);
          const y = sampleCarvedPhysicsY(xRel, zRel, patchMarginM, depressMask);
          const idx = j * (segsX + 1) + i;
          verts[idx * 3 + 0] = xRel;
          verts[idx * 3 + 1] = y;
          verts[idx * 3 + 2] = zRel;
        }
      }
      let cursor = 0;
      for (let j = 0; j < segsZ; j += 1) {
        for (let i = 0; i < segsX; i += 1) {
          const a = j * (segsX + 1) + i;
          const b = a + 1;
          const c = a + (segsX + 1);
          const d = c + 1;
          indices[cursor++] = a;
          indices[cursor++] = c;
          indices[cursor++] = b;
          indices[cursor++] = b;
          indices[cursor++] = c;
          indices[cursor++] = d;
        }
      }
      registerCol(
        world.createCollider(rapier.ColliderDesc.trimesh(verts, indices).setFriction(0.85), body),
        "drivable",
      );
    };

    // 1a. 江の島本島・片瀬高解像度 Trimesh (96x96, 約16.7m格子)
    addTerrainTrimeshPatch(-21900, -20300, 39050, 40650, 96, 96, {
      hero: false,
      island: false,
      mainland: false,
    });
    // 1b. 腰越・片瀬北・鎌倉高校前北丘陵・七里ヶ浜 沿岸本土 Trimesh (96x32, 約30m格子)
    addTerrainTrimeshPatch(-21000, -17800, 38700, 39600, 96, 32, {
      hero: true,
      island: true,
      mainland: false,
    });
    // 1c. 江の島・鎌倉・藤沢リージョン全域外周 Trimesh (ENOSHIMA_TERRAIN_BOUNDS 6km×4km を隙間ゼロで網羅)
    addTerrainTrimeshPatch(
      ENOSHIMA_TERRAIN_BOUNDS.xMin,
      ENOSHIMA_TERRAIN_BOUNDS.xMax,
      ENOSHIMA_TERRAIN_BOUNDS.zMin,
      ENOSHIMA_TERRAIN_BOUNDS.zMax,
      96,
      64,
      {
        hero: true,
        island: true,
        mainland: true,
      },
    );

    // 2. 双子橋車両/歩行デッキ（24分割滑らかアーチ）＋ 江の島大橋の両側転落防止ガードレールコライダー
    const deckSegs = 24;
    const segLen = BRIDGE_LEN_M / deckSegs;
    const quat = new THREE.Quaternion();
    const euler = new THREE.Euler();
    const applyQuatIfSupported = (
      desc: RAPIER.ColliderDesc,
      q: THREE.Quaternion,
    ): RAPIER.ColliderDesc => {
      if (typeof desc.setRotation === "function") {
        desc.setRotation({ x: q.x, y: q.y, z: q.z, w: q.w });
      }
      return desc;
    };

    for (let i = 0; i < deckSegs; i += 1) {
      const t0 = i / deckSegs;
      const t1 = (i + 1) / deckSegs;
      const tMid = (t0 + t1) * 0.5;
      const y0 =
        ENOSHIMA_BRIDGE_SPEC.endElevationM +
        (ENOSHIMA_BRIDGE_SPEC.crestElevationM - ENOSHIMA_BRIDGE_SPEC.endElevationM) *
          Math.sin(t0 * Math.PI);
      const y1 =
        ENOSHIMA_BRIDGE_SPEC.endElevationM +
        (ENOSHIMA_BRIDGE_SPEC.crestElevationM - ENOSHIMA_BRIDGE_SPEC.endElevationM) *
          Math.sin(t1 * Math.PI);
      const yMid = (y0 + y1) * 0.5;
      const pitch = Math.atan2(y1 - y0, segLen);
      const cx = BRIDGE_NORTH_REL.x + BRIDGE_VEC_X * tMid;
      const cz = BRIDGE_NORTH_REL.y + BRIDGE_VEC_Z * tMid;
      euler.set(-pitch, BRIDGE_YAW_RAD, 0, "YXZ");
      quat.setFromEuler(euler);
      const slabDesc = applyQuatIfSupported(
        rapier.ColliderDesc.cuboid(14.5, 0.3, segLen * 0.53).setTranslation(
          cx - BRIDGE_EAST_X * 0.65,
          yMid - 0.3,
          cz - BRIDGE_EAST_Z * 0.65,
        ),
        quat,
      );
      registerCol(world.createCollider(slabDesc.setFriction(0.85), body), "drivable");

      // 江の島大橋（車道中心 +6.5m, 幅 ±5.8m → +0.7m..+12.3m）両側の転落防止ガード
      for (const railLatOffset of [0.85, 12.15]) {
        const railDesc = applyQuatIfSupported(
          rapier.ColliderDesc.cuboid(0.25, 0.75, segLen * 0.54).setTranslation(
            cx + BRIDGE_EAST_X * railLatOffset,
            yMid + 0.75,
            cz + BRIDGE_EAST_Z * railLatOffset,
          ),
          quat,
        );
        registerCol(world.createCollider(railDesc.setFriction(0.35), body), "obstacle");
      }
      // 弁天橋（歩行者/車両兼用デッキ -12.45..-3.15m）両側の転落防止ガード（南北端は接続開放）
      const isMiddleBridgeSeg = i >= 1 && i <= deckSegs - 2;
      if (isMiddleBridgeSeg) {
        for (const railLatOffset of [-12.45, -3.15]) {
          const railDesc = applyQuatIfSupported(
            rapier.ColliderDesc.cuboid(0.25, 0.75, segLen * 0.54).setTranslation(
              cx + BRIDGE_EAST_X * railLatOffset,
              yMid + 0.75,
              cz + BRIDGE_EAST_Z * railLatOffset,
            ),
            quat,
          );
          registerCol(world.createCollider(railDesc.setFriction(0.35), body), "obstacle");
        }
      }
    }

    // 3. 片瀬・江の島大橋北詰ジャンクション広場スラブ（R134 ↔ 江の島大橋を段差ゼロで接続）
    const junctionDeck = ENOSHIMA_DRIVE_DECK_PLATFORMS_REL.kataseJunction;
    registerCol(
      world.createCollider(
        rapier.ColliderDesc.cuboid(junctionDeck.halfX, 0.5, junctionDeck.halfZ)
          .setTranslation(junctionDeck.cx, junctionDeck.topY - 0.5, junctionDeck.cz)
          .setFriction(0.85),
        body,
      ),
      "drivable",
    );

    // 4. 国道134号西延長（xRel = -170m から開始して鎌倉高校前スラブと 80m 重複）＋ 両側ガードレール ＋ 折れ点ジョイントパッド
    const hasCylinderDesc = typeof rapier.ColliderDesc.cylinder === "function";
    const addRoadRibbonColliders = (
      pts: ReadonlyArray<readonly [number, number, number]>,
      halfWidthM: number,
      guardLateralOffsetsM: readonly number[],
      skipGuardPredicate?: (segIdx: number, midX: number, midZ: number) => boolean,
    ): void => {
      const slabHalfHeight = 0.45;
      for (let i = 0; i < pts.length - 1; i += 1) {
        const a = pts[i]!;
        const b = pts[i + 1]!;
        const dx = b[0] - a[0];
        const dy = b[1] - a[1];
        const dz = b[2] - a[2];
        const len = Math.hypot(dx, dz);
        if (len < 1e-3) {
          continue;
        }
        const yaw = Math.atan2(dx, dz);
        const pitch = Math.atan2(dy, len);
        euler.set(-pitch, yaw, 0, "YXZ");
        quat.setFromEuler(euler);
        const midX = (a[0] + b[0]) * 0.5;
        const midY = (a[1] + b[1]) * 0.5;
        const midZ = (a[2] + b[2]) * 0.5;
        const roadDesc = applyQuatIfSupported(
          rapier.ColliderDesc.cuboid(halfWidthM, slabHalfHeight, len * 0.52).setTranslation(
            midX,
            midY - slabHalfHeight,
            midZ,
          ),
          quat,
        );
        registerCol(world.createCollider(roadDesc.setFriction(0.85), body), "drivable");

        const shouldSkipGuard = Boolean(skipGuardPredicate && skipGuardPredicate(i, midX, midZ));
        const shouldAddGuard = !shouldSkipGuard && guardLateralOffsetsM.length > 0;
        if (shouldAddGuard) {
          const lx = dz / len;
          const lz = -dx / len;
          const guardHalfLen = Math.max(1.0, len * 0.5 - 1.6);
          for (const latOffset of guardLateralOffsetsM) {
            const guardDesc = applyQuatIfSupported(
              rapier.ColliderDesc.cuboid(0.28, 0.75, guardHalfLen).setTranslation(
                midX + lx * latOffset,
                midY + 0.75,
                midZ + lz * latOffset,
              ),
              quat,
            );
            registerCol(world.createCollider(guardDesc.setFriction(0.35), body), "obstacle");
          }
        }
      }

      // 折れ点（内角コーナー）外側の楔形すき間を円盤/角丸パッドで完全封止する
      for (let i = 1; i < pts.length - 1; i += 1) {
        const v = pts[i]!;
        const jointDesc = hasCylinderDesc
          ? rapier.ColliderDesc.cylinder(slabHalfHeight, halfWidthM)
          : rapier.ColliderDesc.cuboid(halfWidthM, slabHalfHeight, halfWidthM);
        jointDesc.setTranslation(v[0], v[1] - slabHalfHeight, v[2]).setFriction(0.85);
        registerCol(world.createCollider(jointDesc, body), "drivable");
      }
    };

    addRoadRibbonColliders(ENOSHIMA_R134_WEST_POINTS, 7.2, [6.95, -6.95], (segIdx, mx, mz) => {
      // segIdx === 0 は鎌倉高校前駅西スロープ合流区間のため北側ガードを外側で別処理
      const distToJunction = Math.hypot(mx - junctionDeck.cx, mz - junctionDeck.cz);
      return segIdx === 0 || distToJunction < 42.0;
    });
    // segIdx === 0 の海側（+6.95m）ガードのみ維持し、北側の駅連絡スロープ進入を開放する
    {
      const a0 = ENOSHIMA_R134_WEST_POINTS[0]!;
      const b0 = ENOSHIMA_R134_WEST_POINTS[1]!;
      const dx0 = b0[0] - a0[0];
      const dy0 = b0[1] - a0[1];
      const dz0 = b0[2] - a0[2];
      const len0 = Math.hypot(dx0, dz0);
      if (len0 >= 1e-3) {
        const yaw0 = Math.atan2(dx0, dz0);
        const pitch0 = Math.atan2(dy0, len0);
        euler.set(-pitch0, yaw0, 0, "YXZ");
        quat.setFromEuler(euler);
        const lx0 = dz0 / len0;
        const lz0 = -dx0 / len0;
        const guardDesc = applyQuatIfSupported(
          rapier.ColliderDesc.cuboid(0.28, 0.75, Math.max(1.0, len0 * 0.5 - 1.6)).setTranslation(
            (a0[0] + b0[0]) * 0.5 + lx0 * 6.95,
            (a0[1] + b0[1]) * 0.5 + 0.75,
            (a0[2] + b0[2]) * 0.5 + lz0 * 6.95,
          ),
          quat,
        );
        registerCol(world.createCollider(guardDesc.setFriction(0.35), body), "obstacle");
      }
    }

    // 5. 島内シーサイドドライブ道路（江の島大橋南詰 → えのすぱ駐車場 → 湘南港ヨットハーバー）
    addRoadRibbonColliders(
      ENOSHIMA_ISLAND_DRIVE_POINTS,
      6.2,
      [5.8],
      (segIdx) => segIdx === 4 || segIdx === 7,
    );

    // 5b. すばな通り（江ノ電 江ノ島駅 ↔ 片瀬・江の島大橋北詰）および仲見世参道（青銅鳥居〜朱塗鳥居）の連続舗装コライダー
    // Why 仲見世コライダーを slice(1)（青銅鳥居以南）から始めるか:
    // 弁天橋南詰→青銅鳥居区間は江の島大橋南詰の車道 (ENOSHIMA_ISLAND_DRIVE_POINTS) と近接交差するため、
    // 車道へ 0.8m 高い参道スロープが被さって走行を妨げるのを防ぐため。
    addRoadRibbonColliders(ENOSHIMA_SUBANA_DORI_POINTS, 5.2, []);
    addRoadRibbonColliders(ENOSHIMA_NAKAMISE_POINTS.slice(1), 3.8, []);
    // 弁天橋南詰西側 → 青銅鳥居アプローチ（ENOSHIMA_ISLAND_DRIVE_POINTS の西側 13m を通り車道と干渉しない）
    addRoadRibbonColliders(
      [
        [-1888.0, 3.52, 492.0],
        [-1900.0, 8.75, 545.0],
        [-1904.3, 9.25, 550.4],
      ],
      3.8,
      [],
    );
    addRoadRibbonColliders(ENOSHIMA_KATASE_STATION_ACCESS_POINTS, 4.8, []);
    addRoadRibbonColliders(ENOSHIMA_KATASE_TO_SUBANA_POINTS, 4.4, []);
    addRoadRibbonColliders(ENOSHIMA_SHRINE_SWITCHBACK_POINTS, 4.2, []);
    // 朱鳥居 → 瑞心門の直接石段（踏み入れ時の落下防止・下り補助スロープ）
    addRoadRibbonColliders(
      [
        [COORDS.vermilionTorii[0], 23.5, COORDS.vermilionTorii[1]],
        [COORDS.zuishinmon[0], 45.8, COORDS.zuishinmon[1]],
      ],
      3.6,
      [],
    );
    addRoadRibbonColliders(ENOSHIMA_SUMMIT_LOOP_POINTS, 4.4, []);
    addRoadRibbonColliders(ENOSHIMA_WEST_RIDGE_CHIGOGAFUCHI_POINTS, 4.0, []);

    // 5c. 片瀬駅前広場・弁天橋南詰・朱鳥居・瑞心門辺津宮・稚児ヶ淵・コッキング苑円形テラスの平坦走行デッキ
    for (const plazaDeck of [
      ENOSHIMA_DRIVE_DECK_PLATFORMS_REL.kataseStationPlaza,
      ENOSHIMA_DRIVE_DECK_PLATFORMS_REL.bridgeSouthPlaza,
      ENOSHIMA_DRIVE_DECK_PLATFORMS_REL.vermilionToriiPlaza,
      ENOSHIMA_DRIVE_DECK_PLATFORMS_REL.zuishinmonHetsumiyaPlaza,
      ENOSHIMA_DRIVE_DECK_PLATFORMS_REL.chigogafuchiRockShelf,
    ]) {
      registerCol(
        world.createCollider(
          rapier.ColliderDesc.cuboid(plazaDeck.halfX, 0.5, plazaDeck.halfZ)
            .setTranslation(plazaDeck.cx, plazaDeck.topY - 0.5, plazaDeck.cz)
            .setFriction(0.9),
          body,
        ),
        "drivable",
      );
    }
    const gardenTerraceDesc = hasCylinderDesc
      ? rapier.ColliderDesc.cylinder(0.6, 31.0)
      : rapier.ColliderDesc.cuboid(26.0, 0.6, 26.0);
    gardenTerraceDesc
      .setTranslation(COORDS.seaCandle[0], 59.8 - 0.6, COORDS.seaCandle[1])
      .setFriction(0.9);
    registerCol(world.createCollider(gardenTerraceDesc, body), "drivable");

    // 6. えのすぱ駐車場スラブ + 湘南港ヨットハーバー北/西岸壁スラブ + 岸壁転落防止ガード
    const spaDeck = ENOSHIMA_DRIVE_DECK_PLATFORMS_REL.spaParking;
    registerCol(
      world.createCollider(
        rapier.ColliderDesc.cuboid(spaDeck.halfX, 0.5, spaDeck.halfZ)
          .setTranslation(spaDeck.cx, spaDeck.topY - 0.5, spaDeck.cz)
          .setFriction(0.85),
        body,
      ),
      "drivable",
    );
    const northQuayDeck = ENOSHIMA_DRIVE_DECK_PLATFORMS_REL.harborNorthQuay;
    const westQuayDeck = ENOSHIMA_DRIVE_DECK_PLATFORMS_REL.harborWestQuay;
    registerCol(
      world.createCollider(
        rapier.ColliderDesc.cuboid(northQuayDeck.halfX, 0.5, northQuayDeck.halfZ)
          .setTranslation(northQuayDeck.cx, northQuayDeck.topY - 0.5, northQuayDeck.cz)
          .setFriction(0.85),
        body,
      ),
      "drivable",
    );
    registerCol(
      world.createCollider(
        rapier.ColliderDesc.cuboid(westQuayDeck.halfX, 0.5, westQuayDeck.halfZ)
          .setTranslation(westQuayDeck.cx, westQuayDeck.topY - 0.5, westQuayDeck.cz)
          .setFriction(0.85),
        body,
      ),
      "drivable",
    );
    // 湘南港 北岸壁マリーナ側木製手すり転落防止ガード
    registerCol(
      world.createCollider(
        rapier.ColliderDesc.cuboid(71.0, 0.75, 0.35)
          .setTranslation(
            COORDS.yachtHarbor[0] + 72,
            northQuayDeck.topY + 0.75,
            COORDS.yachtHarbor[1] + 9.6,
          )
          .setFriction(0.35),
        body,
      ),
      "obstacle",
    );
    // 湘南港 西岸壁マリーナ側手すり転落防止ガード
    registerCol(
      world.createCollider(
        rapier.ColliderDesc.cuboid(0.35, 0.75, 49.0)
          .setTranslation(
            COORDS.yachtHarbor[0] + 1.6,
            westQuayDeck.topY + 0.75,
            COORDS.yachtHarbor[1] + 59,
          )
          .setFriction(0.35),
        body,
      ),
      "obstacle",
    );
    // 湘南港 北岸壁東端・北縁の外海落下防止ガード
    registerCol(
      world.createCollider(
        rapier.ColliderDesc.cuboid(0.35, 0.75, northQuayDeck.halfZ)
          .setTranslation(
            northQuayDeck.cx + northQuayDeck.halfX - 0.5,
            northQuayDeck.topY + 0.75,
            northQuayDeck.cz,
          )
          .setFriction(0.35),
        body,
      ),
      "obstacle",
    );
    registerCol(
      world.createCollider(
        rapier.ColliderDesc.cuboid(88.0, 0.75, 0.35)
          .setTranslation(
            northQuayDeck.cx + 35.0,
            northQuayDeck.topY + 0.75,
            northQuayDeck.cz - northQuayDeck.halfZ + 0.5,
          )
          .setFriction(0.35),
        body,
      ),
      "obstacle",
    );

    this.physicsBody = body;
    this.physicsColliders = created;
    this.drivableColliderHandles = drivableHandles;
    this.obstacleColliderHandles = obstacleHandles;
    logger.info("enoshimaIsland", "physics.attached", "Attached Enoshima island Rapier colliders", {
      colliderCount: created.length,
      drivableCount: drivableHandles.length,
      obstacleCount: obstacleHandles.length,
    });
  }

  public getPhysicsColliderCount(): number {
    return this.physicsColliders.length;
  }

  public getDrivableColliderHandles(): ReadonlyArray<number> {
    return this.drivableColliderHandles;
  }

  public getObstacleColliderHandles(): ReadonlyArray<number> {
    return this.obstacleColliderHandles;
  }

  public detachPhysics(): void {
    if (!this.physicsWorldRef) {
      return;
    }
    if (this.physicsBody && typeof this.physicsWorldRef.removeRigidBody === "function") {
      this.physicsWorldRef.removeRigidBody(this.physicsBody);
    }
    this.physicsBody = null;
    this.physicsColliders = [];
    this.drivableColliderHandles = [];
    this.obstacleColliderHandles = [];
  }

  public setEnvironment(
    timeOfDay: TimeOfDay,
    weather: WeatherCondition,
    sunDir?: THREE.Vector3,
    sunColor?: THREE.Color,
  ): void {
    this.timeOfDay = timeOfDay;
    this.weather = weather;
    const isRain = weather === "rain";
    const nightFactor = timeOfDay === "night" ? 1.0 : timeOfDay === "sunset" ? 0.35 : 0.0;
    syncVegetationWindUniformBundle(this.foliageWindUniforms, {
      time: this.foliageWindUniforms.uTime.value,
      windSpeed: isRain ? 2.4 : 1.75,
      windStrength: isRain ? 0.36 : 0.24,
      sunDirection: sunDir,
      sunColor,
      nightFactor,
    });
    this.applyEnvironmentVisuals();
  }

  public setGraphicsQuality(quality: GraphicsQuality): void {
    this.quality = quality;
    const msaaSamples = getGraphicsQualityPreset(quality).msaaSamples;
    for (let i = 0; i < this.ownedMaterials.length; i += 1) {
      syncFoliageCutoutAlphaToCoverage(this.ownedMaterials[i]!, msaaSamples);
    }
  }

  private applyEnvironmentVisuals(): void {
    const isNight = this.timeOfDay === "night";
    const isSunset = this.timeOfDay === "sunset";
    const isLowLight = isNight || isSunset || this.weather !== "clear";

    const lampIntensity = isNight ? 3.8 : isSunset ? 1.6 : isLowLight ? 0.85 : 0.08;
    for (const mat of this.lampEmissiveMats) {
      mat.emissiveIntensity = lampIntensity;
    }
    const shopIntensity = isNight ? 2.6 : isSunset ? 1.4 : isLowLight ? 0.65 : 0.12;
    for (const mat of this.shopEmissiveMats) {
      mat.emissiveIntensity = shopIntensity;
    }
    const dragonIntensity = isNight ? 1.35 : isSunset ? 0.32 : isLowLight ? 0.22 : 0.08;
    for (const mat of this.dragonEmissiveMats) {
      mat.emissiveIntensity = dragonIntensity;
    }
    if (this.seaCandleBeaconMat) {
      this.seaCandleBeaconMat.emissiveIntensity = isNight ? 4.4 : isSunset ? 2.4 : 0.5;
    }
    if (this.seaCandleHaloMat) {
      this.seaCandleHaloMat.opacity = isNight ? 0.18 : isSunset ? 0.08 : 0.0;
    }
  }

  public update(elapsedSec: number): void {
    if (this.disposed) {
      return;
    }
    this.foliageWindUniforms.uTime.value = elapsedSec;
    // R134 西延長・江の島大橋の沿岸 NPC 車両群を左側通行で周回移動
    for (const car of this.coastalTrafficSlots) {
      const pose = sampleCoastalTrafficPose(car, elapsedSec);
      car.group.position.set(pose.x, pose.y, pose.z);
      car.group.rotation.set(pose.pitch, pose.yaw, 0);
    }
    // 係留ヨットの穏やかなローリング・ヒービング
    for (const yacht of this.bobbingYachts) {
      yacht.group.position.y = yacht.baseY + Math.sin(elapsedSec * 1.15 + yacht.phase) * 0.12;
      yacht.group.rotation.z = Math.sin(elapsedSec * 0.9 + yacht.phase) * yacht.baseRoll;
    }
    // シーキャンドル灯台・防波堤灯台のパルス
    if (this.seaCandleBeaconMat && this.timeOfDay !== "day") {
      const base = this.timeOfDay === "night" ? 4.4 : 2.4;
      this.seaCandleBeaconMat.emissiveIntensity = base * (0.85 + 0.15 * Math.sin(elapsedSec * 1.4));
    }
    if (this.harborBeaconMat) {
      const isDark = this.timeOfDay === "night" || this.timeOfDay === "sunset";
      const blink = Math.sin(elapsedSec * 2.2) > 0.2 ? 1.0 : 0.25;
      this.harborBeaconMat.emissiveIntensity = (isDark ? 4.2 : 1.0) * blink;
    }
  }

  public dispose(): void {
    this.disposed = true;
    this.detachPhysics();
    for (const geo of this.ownedGeometries) {
      geo.dispose();
    }
    this.ownedGeometries.length = 0;
    for (const mat of this.ownedMaterials) {
      mat.dispose();
    }
    this.ownedMaterials.length = 0;
    for (const tex of this.ownedClonedTextures) {
      tex.dispose();
    }
    this.ownedClonedTextures.length = 0;
    this.group.clear();
  }
}
