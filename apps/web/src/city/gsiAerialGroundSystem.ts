import * as THREE from "three";
import { assetManager } from "../assets/assetManager";
import { localToWgs84, wgs84ToLocal } from "../openData/geoCoords";
import {
  ENOSHIMA_BRIDGE_SPEC,
  ENOSHIMA_COASTAL_FLOORS,
  ENOSHIMA_CROSSING_LOCAL,
  ENOSHIMA_DRIVE_DECK_PLATFORMS_REL,
  ENOSHIMA_ISLAND_DRIVE_POINTS,
  ENOSHIMA_ISLAND_HERO_EXCLUSIONS,
  ENOSHIMA_KATASE_STATION_ACCESS_POINTS,
  ENOSHIMA_KATASE_TO_SUBANA_POINTS,
  ENOSHIMA_R134_WEST_POINTS,
  ENOSHIMA_SHRINE_SWITCHBACK_POINTS,
  ENOSHIMA_SUBANA_DORI_POINTS,
  ENOSHIMA_SUMMIT_LOOP_POINTS,
  ENOSHIMA_TERRAIN_BOUNDS,
  ENOSHIMA_WEST_RIDGE_CHIGOGAFUCHI_POINTS,
  isInsideEnoshimaHeroBox,
  isInsideEnoshimaRegion,
  sampleEnoshimaBridgeY,
  sampleEnoshimaTerrainY,
} from "../openData/enoshimaTerrain";
import {
  computeShibuyaVisualTerrainOffset,
  sampleShibuyaTerrainY,
  SHIBUYA_TERRAIN_BOUNDS,
} from "../openData/gsiPlateauLoader";
import { getUrbanOpenData } from "../openData/urbanOpenData";
import type { LaneGraph } from "../roads/lanes/laneSchema";
import { Procedural3DTextureGenerator } from "../textures/procedural3DTexture";
import { applyTextureAnisotropy, resolveTextureAnisotropy } from "../textures/textureAnisotropy";
import type { GraphicsQuality } from "../types";

/**
 * 東京駅丸の内（回転座標系）専用空中写真オーバーレイの有効境界 (m)。
 * Why minX を -392 に制限するか: `marunouchi` モザイク原画像は x = -600 まで広がるが、
 * 渋谷盆地 (`x <= -392`) の起伏地形へ平坦面を侵入させると道路・坂道下端へ突き抜けるため。
 */
export const MARUNOUCHI_ROTATED_AERIAL_BOUNDS = {
  minX: -392,
  maxX: 900,
  minZ: -950,
  maxZ: 950,
} as const;

export function isTileEntirelyInMarunouchiRotated(
  minX: number,
  maxX: number,
  minZ: number,
  maxZ: number,
): boolean {
  return (
    minX >= MARUNOUCHI_ROTATED_AERIAL_BOUNDS.minX &&
    maxX <= MARUNOUCHI_ROTATED_AERIAL_BOUNDS.maxX &&
    minZ >= MARUNOUCHI_ROTATED_AERIAL_BOUNDS.minZ &&
    maxZ <= MARUNOUCHI_ROTATED_AERIAL_BOUNDS.maxZ
  );
}

const ENOSHIMA_BRIDGE_NORTH_REL_X = ENOSHIMA_BRIDGE_SPEC.northLocal.x - ENOSHIMA_CROSSING_LOCAL.x;
const ENOSHIMA_BRIDGE_NORTH_REL_Z = ENOSHIMA_BRIDGE_SPEC.northLocal.z - ENOSHIMA_CROSSING_LOCAL.z;
const ENOSHIMA_BRIDGE_SOUTH_REL_X = ENOSHIMA_BRIDGE_SPEC.southLocal.x - ENOSHIMA_CROSSING_LOCAL.x;
const ENOSHIMA_BRIDGE_SOUTH_REL_Z = ENOSHIMA_BRIDGE_SPEC.southLocal.z - ENOSHIMA_CROSSING_LOCAL.z;

const ENOSHIMA_AERIAL_DIP_RECTS_REL = [
  // 鎌倉高校前〜七里ヶ浜クラフト域
  { minX: -240, maxX: 240, minZ: -150, maxZ: 65 },
  // 湘南港ヨットハーバー・マリーナ水面・浮き桟橋・東/南防波堤
  { minX: -1650, maxX: -1365, minZ: 680, maxZ: 945 },
  // えのすぱ・島側駐車場
  { minX: -1830, maxX: -1705, minZ: 535, maxZ: 620 },
  // 片瀬江ノ島駅 竜宮造り駅前広場 (52×72m, zRel ∈ [-316.4, -244.4] + 8m 余白)
  { minX: -1782, maxX: -1711, minZ: -328, maxZ: -236 },
  // 片瀬・江の島大橋北詰ジャンクション広場
  {
    minX:
      ENOSHIMA_DRIVE_DECK_PLATFORMS_REL.kataseJunction.cx -
      ENOSHIMA_DRIVE_DECK_PLATFORMS_REL.kataseJunction.halfX -
      8,
    maxX:
      ENOSHIMA_DRIVE_DECK_PLATFORMS_REL.kataseJunction.cx +
      ENOSHIMA_DRIVE_DECK_PLATFORMS_REL.kataseJunction.halfX +
      8,
    minZ:
      ENOSHIMA_DRIVE_DECK_PLATFORMS_REL.kataseJunction.cz -
      ENOSHIMA_DRIVE_DECK_PLATFORMS_REL.kataseJunction.halfZ -
      8,
    maxZ:
      ENOSHIMA_DRIVE_DECK_PLATFORMS_REL.kataseJunction.cz +
      ENOSHIMA_DRIVE_DECK_PLATFORMS_REL.kataseJunction.halfZ +
      8,
  },
  // 弁天橋南詰・朱鳥居・瑞心門辺津宮広場
  {
    minX:
      ENOSHIMA_DRIVE_DECK_PLATFORMS_REL.bridgeSouthPlaza.cx -
      ENOSHIMA_DRIVE_DECK_PLATFORMS_REL.bridgeSouthPlaza.halfX -
      6,
    maxX:
      ENOSHIMA_DRIVE_DECK_PLATFORMS_REL.bridgeSouthPlaza.cx +
      ENOSHIMA_DRIVE_DECK_PLATFORMS_REL.bridgeSouthPlaza.halfX +
      6,
    minZ:
      ENOSHIMA_DRIVE_DECK_PLATFORMS_REL.bridgeSouthPlaza.cz -
      ENOSHIMA_DRIVE_DECK_PLATFORMS_REL.bridgeSouthPlaza.halfZ -
      6,
    maxZ:
      ENOSHIMA_DRIVE_DECK_PLATFORMS_REL.bridgeSouthPlaza.cz +
      ENOSHIMA_DRIVE_DECK_PLATFORMS_REL.bridgeSouthPlaza.halfZ +
      6,
  },
  {
    minX:
      ENOSHIMA_DRIVE_DECK_PLATFORMS_REL.vermilionToriiPlaza.cx -
      ENOSHIMA_DRIVE_DECK_PLATFORMS_REL.vermilionToriiPlaza.halfX -
      6,
    maxX:
      ENOSHIMA_DRIVE_DECK_PLATFORMS_REL.vermilionToriiPlaza.cx +
      ENOSHIMA_DRIVE_DECK_PLATFORMS_REL.vermilionToriiPlaza.halfX +
      6,
    minZ:
      ENOSHIMA_DRIVE_DECK_PLATFORMS_REL.vermilionToriiPlaza.cz -
      ENOSHIMA_DRIVE_DECK_PLATFORMS_REL.vermilionToriiPlaza.halfZ -
      6,
    maxZ:
      ENOSHIMA_DRIVE_DECK_PLATFORMS_REL.vermilionToriiPlaza.cz +
      ENOSHIMA_DRIVE_DECK_PLATFORMS_REL.vermilionToriiPlaza.halfZ +
      6,
  },
  {
    minX:
      ENOSHIMA_DRIVE_DECK_PLATFORMS_REL.zuishinmonHetsumiyaPlaza.cx -
      ENOSHIMA_DRIVE_DECK_PLATFORMS_REL.zuishinmonHetsumiyaPlaza.halfX -
      6,
    maxX:
      ENOSHIMA_DRIVE_DECK_PLATFORMS_REL.zuishinmonHetsumiyaPlaza.cx +
      ENOSHIMA_DRIVE_DECK_PLATFORMS_REL.zuishinmonHetsumiyaPlaza.halfX +
      6,
    minZ:
      ENOSHIMA_DRIVE_DECK_PLATFORMS_REL.zuishinmonHetsumiyaPlaza.cz -
      ENOSHIMA_DRIVE_DECK_PLATFORMS_REL.zuishinmonHetsumiyaPlaza.halfZ -
      6,
    maxZ:
      ENOSHIMA_DRIVE_DECK_PLATFORMS_REL.zuishinmonHetsumiyaPlaza.cz +
      ENOSHIMA_DRIVE_DECK_PLATFORMS_REL.zuishinmonHetsumiyaPlaza.halfZ +
      6,
  },
] as const;

const ENOSHIMA_NAKAMISE_SHRINE_CORRIDOR_REL: ReadonlyArray<readonly [number, number]> = [
  [ENOSHIMA_BRIDGE_SOUTH_REL_X, ENOSHIMA_BRIDGE_SOUTH_REL_Z],
  [-1904.3, 550.4], // 青銅の鳥居
  [-1977.2, 644.7], // 仲見世中央
  [-2012.0, 696.0], // 朱塗の鳥居
  [-2027.4, 722.4], // 瑞心門
  [-2040.0, 742.0], // 辺津宮
  [-2100.3, 794.5], // 中津宮
];

const ENOSHIMA_SEACANDLE_PLAZA_REL = { x: -2145.9, z: 753.4, radiusM: 38.0 } as const;
const ENOSHIMA_NAKAMISE_DIP_HALF_WIDTH_M = 18.0;
const ENOSHIMA_BRIDGE_AERIAL_HALF_WIDTH_M = 24.0;
const ENOSHIMA_COASTAL_AERIAL_MARGIN_M = 8.0;

function distanceToSegment2D(
  px: number,
  pz: number,
  ax: number,
  az: number,
  bx: number,
  bz: number,
): number {
  const abx = bx - ax;
  const abz = bz - az;
  const lenSq = abx * abx + abz * abz;
  if (lenSq < 1e-6) {
    return Math.hypot(px - ax, pz - az);
  }
  const t = Math.max(0, Math.min(1, ((px - ax) * abx + (pz - az) * abz) / lenSq));
  return Math.hypot(px - (ax + abx * t), pz - (az + abz * t));
}

function isNearBridgeSpanForAerialDip(relX: number, relZ: number): boolean {
  const dx = ENOSHIMA_BRIDGE_SOUTH_REL_X - ENOSHIMA_BRIDGE_NORTH_REL_X;
  const dz = ENOSHIMA_BRIDGE_SOUTH_REL_Z - ENOSHIMA_BRIDGE_NORTH_REL_Z;
  const lenSq = dx * dx + dz * dz;
  if (lenSq < 1e-6) {
    return false;
  }
  const px = relX - ENOSHIMA_BRIDGE_NORTH_REL_X;
  const pz = relZ - ENOSHIMA_BRIDGE_NORTH_REL_Z;
  const t = (px * dx + pz * dz) / lenSq;
  const isOutsideExtendedSpan = t < -0.03 || t > 1.03;
  if (isOutsideExtendedSpan) {
    return false;
  }
  const perpDist = Math.abs(-px * dz + pz * dx) / Math.sqrt(lenSq);
  return perpDist <= ENOSHIMA_BRIDGE_AERIAL_HALF_WIDTH_M;
}

/**
 * zoom=16 ライブ空中写真タイルを -0.25m へ沈めるべき江ノ島クラフト域かを判定する。
 * Why 7.8m タイル頂点間隔に余白を持たせるか: 境界を跨ぐ三角形の補間面が広場舗装・橋梁・
 * マリーナ水面へ Z-fight しながら浮かび上がるのを確実に防ぐため。
 */
export function isInsideEnoshimaCraftedDipZone(wx: number, wz: number): boolean {
  if (isInsideEnoshimaHeroBox(wx, wz)) {
    return true;
  }
  if (sampleEnoshimaBridgeY(wx, wz) !== null) {
    return true;
  }

  const relX = wx - ENOSHIMA_CROSSING_LOCAL.x;
  const relZ = wz - ENOSHIMA_CROSSING_LOCAL.z;
  const inCraftedRect = ENOSHIMA_AERIAL_DIP_RECTS_REL.some(
    (rect) => relX >= rect.minX && relX <= rect.maxX && relZ >= rect.minZ && relZ <= rect.maxZ,
  );
  if (inCraftedRect) {
    return true;
  }
  if (isNearBridgeSpanForAerialDip(relX, relZ)) {
    return true;
  }

  const inIslandHeroExclusion = ENOSHIMA_ISLAND_HERO_EXCLUSIONS.some(
    (box) => wx >= box.minX && wx <= box.maxX && wz >= box.minZ && wz <= box.maxZ,
  );
  if (inIslandHeroExclusion) {
    return true;
  }

  const distSeaCandlePlaza = Math.hypot(
    relX - ENOSHIMA_SEACANDLE_PLAZA_REL.x,
    relZ - ENOSHIMA_SEACANDLE_PLAZA_REL.z,
  );
  if (distSeaCandlePlaza <= ENOSHIMA_SEACANDLE_PLAZA_REL.radiusM) {
    return true;
  }

  for (let i = 0; i < ENOSHIMA_NAKAMISE_SHRINE_CORRIDOR_REL.length - 1; i += 1) {
    const start = ENOSHIMA_NAKAMISE_SHRINE_CORRIDOR_REL[i]!;
    const end = ENOSHIMA_NAKAMISE_SHRINE_CORRIDOR_REL[i + 1]!;
    const dist = distanceToSegment2D(relX, relZ, start[0], start[1], end[0], end[1]);
    if (dist <= ENOSHIMA_NAKAMISE_DIP_HALF_WIDTH_M) {
      return true;
    }
  }

  // 国道134号西延長・島内シーサイドドライブ道路直下も -0.25m へ退避させ Z-fighting を防止
  const driveCorridorDipHalfWidthM = 16.0;
  for (let i = 0; i < ENOSHIMA_R134_WEST_POINTS.length - 1; i += 1) {
    const start = ENOSHIMA_R134_WEST_POINTS[i]!;
    const end = ENOSHIMA_R134_WEST_POINTS[i + 1]!;
    const dist = distanceToSegment2D(relX, relZ, start[0], start[2], end[0], end[2]);
    if (dist <= driveCorridorDipHalfWidthM) {
      return true;
    }
  }
  for (let i = 0; i < ENOSHIMA_ISLAND_DRIVE_POINTS.length - 1; i += 1) {
    const start = ENOSHIMA_ISLAND_DRIVE_POINTS[i]!;
    const end = ENOSHIMA_ISLAND_DRIVE_POINTS[i + 1]!;
    const dist = distanceToSegment2D(relX, relZ, start[0], start[2], end[0], end[2]);
    if (dist <= driveCorridorDipHalfWidthM) {
      return true;
    }
  }
  const extraDriveDipPolylines: ReadonlyArray<ReadonlyArray<readonly [number, number, number]>> = [
    ENOSHIMA_SUBANA_DORI_POINTS,
    ENOSHIMA_KATASE_STATION_ACCESS_POINTS,
    ENOSHIMA_KATASE_TO_SUBANA_POINTS,
    ENOSHIMA_SHRINE_SWITCHBACK_POINTS,
    ENOSHIMA_SUMMIT_LOOP_POINTS,
    ENOSHIMA_WEST_RIDGE_CHIGOGAFUCHI_POINTS,
  ];
  const extraDipHalfWidthM = 14.0;
  for (let r = 0; r < extraDriveDipPolylines.length; r += 1) {
    const pts = extraDriveDipPolylines[r]!;
    for (let i = 0; i < pts.length - 1; i += 1) {
      const start = pts[i]!;
      const end = pts[i + 1]!;
      const dist = distanceToSegment2D(relX, relZ, start[0], start[2], end[0], end[2]);
      if (dist <= extraDipHalfWidthM) {
        return true;
      }
    }
  }

  const distChigo = Math.hypot(
    wx - ENOSHIMA_COASTAL_FLOORS.chigogafuchi.x,
    wz - ENOSHIMA_COASTAL_FLOORS.chigogafuchi.z,
  );
  const distIwaya = Math.hypot(
    wx - ENOSHIMA_COASTAL_FLOORS.iwaya.x,
    wz - ENOSHIMA_COASTAL_FLOORS.iwaya.z,
  );
  return (
    distChigo <= ENOSHIMA_COASTAL_FLOORS.chigogafuchi.radiusM + ENOSHIMA_COASTAL_AERIAL_MARGIN_M ||
    distIwaya <= ENOSHIMA_COASTAL_FLOORS.iwaya.radiusM + ENOSHIMA_COASTAL_AERIAL_MARGIN_M
  );
}

/**
 * ライブ GSI 空中写真タイル (`zoom=16`) の地形追従ジオメトリを生成する。
 * How: 渋谷盆地と重なるタイルは `ShibuyaTerrainMesh` (8m 間隔) と同等の 64 分割メッシュ
 * (`~7.8m` 間隔) とし、丸の内回転座標系内は `-0.14m` へ退避させて侵入を防ぐ。
 * Why not 12 分割 (41.7m 間隔) にしないか: 渋谷東端の凹状コサインテーパー (`x ∈ [-500, -395]`) を
 * 粗い弦で跨ぐと、国道 246 号等の路面・車両より約 0.9m 上へ空中写真メッシュが突き抜けるため。
 */
export function buildLiveAerialTileGeometry(bounds: {
  minX: number;
  maxX: number;
  minZ: number;
  maxZ: number;
}): {
  geometry: THREE.PlaneGeometry;
  overlapsShibuya: boolean;
  overlapsEnoshima: boolean;
  cx: number;
  cz: number;
} {
  const w = Math.max(10, bounds.maxX - bounds.minX);
  const d = Math.max(10, bounds.maxZ - bounds.minZ);
  const cx = (bounds.minX + bounds.maxX) * 0.5;
  const cz = (bounds.minZ + bounds.maxZ) * 0.5;

  const overlapsShibuya =
    bounds.maxX >= SHIBUYA_TERRAIN_BOUNDS.xMin &&
    bounds.minX <= SHIBUYA_TERRAIN_BOUNDS.xMax &&
    bounds.maxZ >= SHIBUYA_TERRAIN_BOUNDS.zMin &&
    bounds.minZ <= SHIBUYA_TERRAIN_BOUNDS.zMax;
  const overlapsEnoshima =
    bounds.maxX >= ENOSHIMA_TERRAIN_BOUNDS.xMin &&
    bounds.minX <= ENOSHIMA_TERRAIN_BOUNDS.xMax &&
    bounds.maxZ >= ENOSHIMA_TERRAIN_BOUNDS.zMin &&
    bounds.minZ <= ENOSHIMA_TERRAIN_BOUNDS.zMax;
  const overlapsTerrain = overlapsShibuya || overlapsEnoshima;
  const segs = overlapsTerrain ? 64 : 1;
  const geometry = new THREE.PlaneGeometry(w, d, segs, segs);
  geometry.rotateX(-Math.PI / 2);

  if (overlapsTerrain) {
    const pos = geometry.attributes.position;
    for (let i = 0; i < pos.count; i++) {
      const wx = pos.getX(i) + cx;
      const wz = pos.getZ(i) + cz;
      const isInsideMarunouchi =
        wx >= MARUNOUCHI_ROTATED_AERIAL_BOUNDS.minX &&
        wx <= MARUNOUCHI_ROTATED_AERIAL_BOUNDS.maxX &&
        wz >= MARUNOUCHI_ROTATED_AERIAL_BOUNDS.minZ &&
        wz <= MARUNOUCHI_ROTATED_AERIAL_BOUNDS.maxZ;
      const isInsideShibuya =
        wx >= SHIBUYA_TERRAIN_BOUNDS.xMin &&
        wx <= SHIBUYA_TERRAIN_BOUNDS.xMax &&
        wz >= SHIBUYA_TERRAIN_BOUNDS.zMin &&
        wz <= SHIBUYA_TERRAIN_BOUNDS.zMax;
      if (isInsideMarunouchi) {
        pos.setY(i, -0.14);
      } else if (isInsideShibuya) {
        const y = sampleShibuyaTerrainY(wx, wz) + computeShibuyaVisualTerrainOffset(wx, wz) + 0.015;
        pos.setY(i, y);
      } else if (overlapsEnoshima && isInsideEnoshimaRegion(wx, wz)) {
        // Why 海面 (y <= 0.1m)・橋梁スパン・鎌倉高校前〜七里ヶ浜・湘南港マリーナ・片瀬広場・
        // 仲見世/瑞心門参道・サムエルコッキング苑・稚児ヶ淵/岩屋で -0.25m へ沈めるか:
        // zoom=16 空中写真の平坦タイルが EnoshimaIslandBuilder のデッキ・舗装・水面と Z-fight するのを防ぐため。
        const shouldDipUnder = isInsideEnoshimaCraftedDipZone(wx, wz);
        const terrainY = shouldDipUnder ? -0.25 : sampleEnoshimaTerrainY(wx, wz);
        const isOpenSeaOrCrafted = shouldDipUnder || terrainY <= 0.1;
        pos.setY(i, isOpenSeaOrCrafted ? -0.25 : terrainY + 0.02);
      } else {
        pos.setY(i, overlapsEnoshima ? -0.25 : -0.005);
      }
    }
    geometry.computeVertexNormals();
  }

  return { geometry, overlapsShibuya, overlapsEnoshima, cx, cz };
}

export interface AerialRoadSeamBounds {
  readonly minX: number;
  readonly maxX: number;
  readonly minZ: number;
  readonly maxZ: number;
}

export interface RoadSeamProximityMaskResult {
  readonly texture: THREE.DataTexture;
  readonly bounds: AerialRoadSeamBounds;
  readonly resolution: number;
  readonly rasterizedSegmentCount: number;
  readonly rasterizedJunctionCount: number;
  readonly broadBandWidthM: number;
  readonly innerCollarWidthM: number;
}

export const DEFAULT_AERIAL_ROAD_SEAM_BOUNDS: AerialRoadSeamBounds = {
  minX: -2200,
  maxX: 1200,
  minZ: -1100,
  maxZ: 1600,
};

export const AERIAL_SEAM_BROAD_BAND_WIDTH_M = 14.0;
export const AERIAL_SEAM_INNER_COLLAR_WIDTH_M = 5.5;
const AERIAL_MARUNOUCHI_EDGE_FEATHER_M = 18.0;
const AERIAL_LIVE_TILE_EDGE_FEATHER_M = 14.0;

function smoothstep01(edge0: number, edge1: number, x: number): number {
  const denom = edge1 - edge0;
  if (Math.abs(denom) < 1e-6) {
    return x < edge0 ? 0 : 1;
  }
  const t = Math.max(0, Math.min(1, (x - edge0) / denom));
  return t * t * (3 - 2 * t);
}

/**
 * プロシージャル道路ネットワーク（LaneGraph）から、航空写真地表面との境界に色調調和グラデーション帯を
 * 描画するためのワールド空間距離場マスクテクスチャ（RGBAFormat / NoColorSpace）を生成する。
 *
 * - R チャンネル: 広域グラデーション帯（道路外縁から 0〜14m で 1.0 → 0.0 に滑らか減衰）
 * - G チャンネル: 路肩直近カラー調和帯（道路外縁から 0〜5.5m で 1.0 → 0.0 に滑らか減衰）
 *
 * Why ジオメトリのスカートリボンではなく地表シェーダー内距離場マスクを使うか:
 * 渋谷盆地の 8m DEM 起伏斜面や zoom=16 ライブ空中写真タイル上で別リボンを重ねると
 * 勾配差で Z-fighting や宙浮きが発生するため、すべての航空写真地表シェーダー自体が
 * 道路境界近接度を参照して色調・粗さ・ディテールを連続補間する方式を採る。
 */
export function buildRoadSeamProximityTexture(
  laneGraph: LaneGraph,
  options: {
    readonly bounds?: AerialRoadSeamBounds;
    readonly resolution?: number;
    readonly broadBandWidthM?: number;
    readonly innerCollarWidthM?: number;
  } = {},
): RoadSeamProximityMaskResult {
  const bounds = options.bounds ?? DEFAULT_AERIAL_ROAD_SEAM_BOUNDS;
  const resolution = Math.max(64, Math.min(1024, Math.floor(options.resolution ?? 512)));
  const broadBandWidthM = Math.max(2.0, options.broadBandWidthM ?? AERIAL_SEAM_BROAD_BAND_WIDTH_M);
  const innerCollarWidthM = Math.max(
    1.0,
    options.innerCollarWidthM ?? AERIAL_SEAM_INNER_COLLAR_WIDTH_M,
  );

  const spanX = Math.max(1.0, bounds.maxX - bounds.minX);
  const spanZ = Math.max(1.0, bounds.maxZ - bounds.minZ);
  const data = new Uint8Array(resolution * resolution * 4);
  for (let i = 0; i < resolution * resolution; i += 1) {
    data[i * 4 + 2] = 128;
    data[i * 4 + 3] = 255;
  }

  const worldToTexelX = (wx: number): number => ((wx - bounds.minX) / spanX) * (resolution - 1);
  const worldToTexelZ = (wz: number): number => ((wz - bounds.minZ) / spanZ) * (resolution - 1);
  const texelToWorldX = (ix: number): number => bounds.minX + (ix / (resolution - 1)) * spanX;
  const texelToWorldZ = (iz: number): number => bounds.minZ + (iz / (resolution - 1)) * spanZ;

  const stampDistance = (ix: number, iz: number, distM: number, coreHalfW: number): void => {
    const outerMax = coreHalfW + broadBandWidthM;
    if (distM >= outerMax) {
      return;
    }
    const broadWeight = distM <= coreHalfW ? 1.0 : 1.0 - smoothstep01(coreHalfW, outerMax, distM);
    const collarMax = coreHalfW + innerCollarWidthM;
    const collarWeight =
      distM <= coreHalfW
        ? 1.0
        : distM >= collarMax
          ? 0.0
          : 1.0 - smoothstep01(coreHalfW, collarMax, distM);
    const broadByte = Math.round(broadWeight * 255);
    const collarByte = Math.round(collarWeight * 255);
    const idx = (iz * resolution + ix) * 4;
    if (broadByte > data[idx]!) {
      data[idx] = broadByte;
    }
    if (collarByte > data[idx + 1]!) {
      data[idx + 1] = collarByte;
    }
  };

  let rasterizedSegmentCount = 0;
  for (let e = 0; e < laneGraph.edges.length; e += 1) {
    const edge = laneGraph.edges[e]!;
    const samples = edge.samples;
    for (let s = 0; s < samples.length - 1; s += 1) {
      const a = samples[s]!;
      const b = samples[s + 1]!;
      // 車線幅の半分 + 隣接路肩・歩道帯（約 4.5m）をコア外縁としてグラデーション帯を外側へ広げる
      const coreHalfW = Math.max(2.0, (a.width + b.width) * 0.25) + 4.5;
      const padM = coreHalfW + broadBandWidthM;
      const segMinX = Math.min(a.x, b.x) - padM;
      const segMaxX = Math.max(a.x, b.x) + padM;
      const segMinZ = Math.min(a.z, b.z) - padM;
      const segMaxZ = Math.max(a.z, b.z) + padM;

      const isOutsideBounds =
        segMaxX < bounds.minX ||
        segMinX > bounds.maxX ||
        segMaxZ < bounds.minZ ||
        segMinZ > bounds.maxZ;
      if (isOutsideBounds) {
        continue;
      }

      const ix0 = Math.max(0, Math.floor(worldToTexelX(segMinX)));
      const ix1 = Math.min(resolution - 1, Math.ceil(worldToTexelX(segMaxX)));
      const iz0 = Math.max(0, Math.floor(worldToTexelZ(segMinZ)));
      const iz1 = Math.min(resolution - 1, Math.ceil(worldToTexelZ(segMaxZ)));
      rasterizedSegmentCount += 1;

      for (let iz = iz0; iz <= iz1; iz += 1) {
        const wz = texelToWorldZ(iz);
        for (let ix = ix0; ix <= ix1; ix += 1) {
          const wx = texelToWorldX(ix);
          const distM = distanceToSegment2D(wx, wz, a.x, a.z, b.x, b.z);
          stampDistance(ix, iz, distM, coreHalfW);
        }
      }
    }
  }

  let rasterizedJunctionCount = 0;
  for (let j = 0; j < laneGraph.junctions.length; j += 1) {
    const junc = laneGraph.junctions[j]!;
    const halfX = Math.max(4.0, junc.widthX * 0.5) + 3.0;
    const halfZ = Math.max(4.0, junc.depthZ * 0.5) + 3.0;
    const padX = halfX + broadBandWidthM;
    const padZ = halfZ + broadBandWidthM;
    const isOutside =
      junc.x + padX < bounds.minX ||
      junc.x - padX > bounds.maxX ||
      junc.z + padZ < bounds.minZ ||
      junc.z - padZ > bounds.maxZ;
    if (isOutside) {
      continue;
    }

    const ix0 = Math.max(0, Math.floor(worldToTexelX(junc.x - padX)));
    const ix1 = Math.min(resolution - 1, Math.ceil(worldToTexelX(junc.x + padX)));
    const iz0 = Math.max(0, Math.floor(worldToTexelZ(junc.z - padZ)));
    const iz1 = Math.min(resolution - 1, Math.ceil(worldToTexelZ(junc.z + padZ)));
    rasterizedJunctionCount += 1;

    for (let iz = iz0; iz <= iz1; iz += 1) {
      const wz = texelToWorldZ(iz);
      const dzOut = Math.max(0, Math.abs(wz - junc.z) - halfZ);
      for (let ix = ix0; ix <= ix1; ix += 1) {
        const wx = texelToWorldX(ix);
        const dxOut = Math.max(0, Math.abs(wx - junc.x) - halfX);
        const boxDistM = Math.hypot(dxOut, dzOut);
        stampDistance(ix, iz, boxDistM, 0.0);
      }
    }
  }

  const texture = new THREE.DataTexture(data, resolution, resolution, THREE.RGBAFormat);
  texture.name = "GsiAerialRoadSeamProximityMask";
  texture.colorSpace = THREE.NoColorSpace;
  texture.minFilter = THREE.LinearFilter;
  texture.magFilter = THREE.LinearFilter;
  texture.wrapS = THREE.ClampToEdgeWrapping;
  texture.wrapT = THREE.ClampToEdgeWrapping;
  texture.generateMipmaps = false;
  texture.needsUpdate = true;

  return {
    texture,
    bounds,
    resolution,
    rasterizedSegmentCount,
    rasterizedJunctionCount,
    broadBandWidthM,
    innerCollarWidthM,
  };
}

function createNeutralRoadSeamMaskTexture(): THREE.DataTexture {
  const tex = new THREE.DataTexture(new Uint8Array([0, 0, 128, 255]), 1, 1, THREE.RGBAFormat);
  tex.name = "GsiAerialRoadSeamMaskFallback";
  tex.colorSpace = THREE.NoColorSpace;
  tex.minFilter = THREE.LinearFilter;
  tex.magFilter = THREE.LinearFilter;
  tex.wrapS = THREE.ClampToEdgeWrapping;
  tex.wrapT = THREE.ClampToEdgeWrapping;
  tex.generateMipmaps = false;
  tex.needsUpdate = true;
  return tex;
}

export interface AerialGroundSeamShaderConfig {
  readonly roadSeamMapUniform: { value: THREE.Texture };
  readonly roadSeamBoundsUniform: { value: THREE.Vector4 };
  readonly detailTexUniform: { value: THREE.Texture };
  readonly detailLevelUniform: { value: number };
  readonly macroStrengthUniform: { value: number };
  readonly uvRange?: readonly [number, number, number, number];
  readonly edgeFeatherUv?: readonly [number, number];
}

/**
 * 航空写真地表面マテリアルへ「プロシージャル路面境界の色調調和グラデーション帯 +
 * ワールド空間 Macro Variation + 近〜中距離高異方性地表ディテール + タイル外周フェザー」を注入する。
 */
export function applyAerialGroundSeamShader(
  material: THREE.MeshStandardMaterial,
  config: AerialGroundSeamShaderConfig,
): void {
  const uvRange = config.uvRange ?? [0.0, 0.0, 1.0, 1.0];
  const edgeFeatherUv = config.edgeFeatherUv ?? [0.0, 0.0];
  const hasEdgeFeather = edgeFeatherUv[0] > 0 || edgeFeatherUv[1] > 0;
  material.userData.hasAerialGroundSeamShader = true;
  material.userData.aerialEdgeFeatherUv = edgeFeatherUv;
  material.customProgramCacheKey = () =>
    hasEdgeFeather ? "gsi-aerial-ground-seam-feathered-v1" : "gsi-aerial-ground-seam-opaque-v1";

  material.onBeforeCompile = (shader) => {
    shader.uniforms.uAerialRoadSeamMap = config.roadSeamMapUniform;
    shader.uniforms.uAerialSeamBounds = config.roadSeamBoundsUniform;
    shader.uniforms.uAerialDetail2D = config.detailTexUniform;
    shader.uniforms.uAerialDetailLevel = config.detailLevelUniform;
    shader.uniforms.uAerialMacroStrength = config.macroStrengthUniform;
    shader.uniforms.uAerialUvRange = {
      value: new THREE.Vector4(uvRange[0], uvRange[1], uvRange[2], uvRange[3]),
    };
    shader.uniforms.uAerialEdgeFeatherUv = {
      value: new THREE.Vector2(edgeFeatherUv[0], edgeFeatherUv[1]),
    };

    shader.vertexShader = shader.vertexShader
      .replace(
        "#include <common>",
        `#include <common>
varying vec3 vAerialWorldPos;
varying vec2 vAerialTileUv;`,
      )
      .replace(
        "#include <worldpos_vertex>",
        `#include <worldpos_vertex>
vAerialWorldPos = (modelMatrix * vec4(transformed, 1.0)).xyz;
vAerialTileUv = uv;`,
      );

    shader.fragmentShader = shader.fragmentShader
      .replace(
        "#include <common>",
        `#include <common>
uniform sampler2D uAerialRoadSeamMap;
uniform vec4 uAerialSeamBounds;
uniform sampler2D uAerialDetail2D;
uniform float uAerialDetailLevel;
uniform float uAerialMacroStrength;
uniform vec4 uAerialUvRange;
uniform vec2 uAerialEdgeFeatherUv;
varying vec3 vAerialWorldPos;
varying vec2 vAerialTileUv;

vec2 aerialHash2D(vec2 p) {
  vec3 p3 = fract(vec3(p.xyx) * vec3(0.1031, 0.1030, 0.0973));
  p3 += dot(p3, p3.yzx + 33.33);
  return fract((p3.xx + p3.yz) * p3.zy);
}

float aerialNoise2D(vec2 p) {
  vec2 i = floor(p);
  vec2 f = fract(p);
  vec2 u = f * f * (3.0 - 2.0 * f);
  float n00 = dot(aerialHash2D(i) - 0.5, f);
  float n10 = dot(aerialHash2D(i + vec2(1.0, 0.0)) - 0.5, f - vec2(1.0, 0.0));
  float n01 = dot(aerialHash2D(i + vec2(0.0, 1.0)) - 0.5, f - vec2(0.0, 1.0));
  float n11 = dot(aerialHash2D(i + vec2(1.0, 1.0)) - 0.5, f - vec2(1.0, 1.0));
  return 0.5 + 0.5 * mix(mix(n00, n10, u.x), mix(n01, n11, u.x), u.y);
}`,
      )
      .replace(
        "#include <map_fragment>",
        `#include <map_fragment>
float aerialCamDist = length(cameraPosition - vAerialWorldPos);

// 1. プロシージャル道路ネットワークとの境界距離場からグラデーション帯強度を取得
vec2 aerialSeamUv = (vAerialWorldPos.xz - uAerialSeamBounds.xy) * uAerialSeamBounds.zw;
float aerialInBoundsX = smoothstep(0.0, 0.02, aerialSeamUv.x) * (1.0 - smoothstep(0.98, 1.0, aerialSeamUv.x));
float aerialInBoundsZ = smoothstep(0.0, 0.02, aerialSeamUv.y) * (1.0 - smoothstep(0.98, 1.0, aerialSeamUv.y));
float aerialInBounds = aerialInBoundsX * aerialInBoundsZ;
vec2 aerialSeamRG = texture2D(uAerialRoadSeamMap, clamp(aerialSeamUv, 0.0, 1.0)).rg * aerialInBounds;
float aerialSeamBroad = aerialSeamRG.r;
float aerialSeamCollar = aerialSeamRG.g;

// 2. 公園・街路樹の緑を保護しつつ、白飛びしやすい航空写真の舗装色調をプロシージャル路面・歩道へ連続調和
float aerialLuma = dot(diffuseColor.rgb, vec3(0.2126, 0.7152, 0.0722));
float aerialMaxC = max(diffuseColor.r, max(diffuseColor.g, diffuseColor.b));
float aerialMinC = min(diffuseColor.r, min(diffuseColor.g, diffuseColor.b));
float aerialChroma = aerialMaxC - aerialMinC;
float aerialParkGreen = smoothstep(0.015, 0.075, diffuseColor.g - max(diffuseColor.r, diffuseColor.b));
float aerialPavingMask = smoothstep(0.18, 0.04, aerialChroma) * (1.0 - aerialParkGreen * 0.85);
vec3 aerialHarmonizedTone = vec3(0.088, 0.095, 0.108) * mix(0.62, 1.48, clamp(aerialLuma * 2.1, 0.0, 1.0));
float aerialGlobalToneMix = aerialPavingMask * 0.22;
float aerialBoundaryBandMix = clamp(aerialSeamBroad * 0.42 + aerialSeamCollar * 0.34, 0.0, 0.78) * (1.0 - aerialParkGreen * 0.78);
diffuseColor.rgb = mix(diffuseColor.rgb, aerialHarmonizedTone, max(aerialGlobalToneMix, aerialBoundaryBandMix));

// 3. ワールド空間 Macro Variation（54m / 22m 周期: 衛星オルソの平坦領域へ自然な明暗・粗さムラを付与）
vec2 aerialRotLong = vec2(
  vAerialWorldPos.x * 0.9063 - vAerialWorldPos.z * 0.4226,
  vAerialWorldPos.x * 0.4226 + vAerialWorldPos.z * 0.9063
);
float aerialMacroLong = aerialNoise2D(aerialRotLong * 0.0185 + vec2(3.7, -4.1));
float aerialMacroMid = aerialNoise2D(vAerialWorldPos.xz * 0.045 + vec2(-7.2, 5.4));
float aerialMacroSigned = (clamp(aerialMacroLong * 0.6 + aerialMacroMid * 0.4, 0.0, 1.0) - 0.5) * 2.0;
diffuseColor.rgb *= 1.0 + aerialMacroSigned * 0.12 * uAerialMacroStrength;

// 4. 近〜中距離の高異方性地表ディテール層（境界グラデーション帯では粒立ちを強めて解像度差を緩和）
float aerialDetailRoughDelta = -aerialMacroSigned * 0.10 * uAerialMacroStrength;
if (uAerialDetailLevel >= 0.5 && aerialCamDist < 95.0) {
  float aerialDetailScale = clamp(uAerialDetailLevel * 0.5, 0.0, 1.0);
  float aerialDetailFade = (1.0 - smoothstep(28.0, 95.0, aerialCamDist)) * aerialDetailScale;
  vec2 aerialDetailMidUv = vAerialWorldPos.xz * 0.056 + vec2(0.17, 0.43);
  vec2 aerialDetailFineUv = vec2(
    vAerialWorldPos.x * 0.42 - vAerialWorldPos.z * 0.19,
    vAerialWorldPos.x * 0.19 + vAerialWorldPos.z * 0.42
  );
  vec4 aerialMidTex = texture2D(uAerialDetail2D, aerialDetailMidUv);
  vec4 aerialFineTex = texture2D(uAerialDetail2D, aerialDetailFineUv);
  float aerialDetailBoost = 1.0 + aerialSeamCollar * 0.65;
  float aerialGrainSigned = ((aerialFineTex.g * 0.65 + aerialMidTex.r * 0.35) - 0.5) * 2.0;
  diffuseColor.rgb *= 1.0 + aerialGrainSigned * 0.085 * aerialDetailFade * aerialDetailBoost;
  aerialDetailRoughDelta += (aerialFineTex.a - 0.5) * 0.14 * aerialDetailFade;
}

// 5. 航空写真オーバーレイ／ライブタイル外周のフェザーグラデーション（矩形境界シーム消去）
if (uAerialEdgeFeatherUv.x > 0.0 || uAerialEdgeFeatherUv.y > 0.0) {
  vec2 normTileUv = (vAerialTileUv - uAerialUvRange.xy) / max(uAerialUvRange.zw, vec2(0.0001));
  float edgeDistX = min(normTileUv.x, 1.0 - normTileUv.x);
  float edgeDistY = min(normTileUv.y, 1.0 - normTileUv.y);
  float featherX = (uAerialEdgeFeatherUv.x > 0.0) ? smoothstep(0.0, uAerialEdgeFeatherUv.x, edgeDistX) : 1.0;
  float featherY = (uAerialEdgeFeatherUv.y > 0.0) ? smoothstep(0.0, uAerialEdgeFeatherUv.y, edgeDistY) : 1.0;
  diffuseColor.a *= featherX * featherY;
}`,
      )
      .replace(
        "#include <roughnessmap_fragment>",
        `#include <roughnessmap_fragment>
roughnessFactor = mix(roughnessFactor, 0.86, aerialSeamCollar * 0.6);
roughnessFactor = clamp(roughnessFactor + aerialDetailRoughDelta, 0.62, 0.99);`,
      );
  };
  material.needsUpdate = true;
}

export interface GsiAerialGroundOptions {
  readonly quality?: GraphicsQuality;
  readonly enableLiveTiles?: boolean;
  readonly maxAnisotropy?: number;
}

export interface GsiAerialUpdateOptions {
  readonly velocityX?: number;
  readonly velocityZ?: number;
  readonly headingAngleRad?: number;
  readonly speedKmh?: number;
  readonly forceScan?: boolean;
}

export interface GsiAerialGroundStats {
  readonly loadedLiveTiles: number;
  readonly loadingLiveTiles: number;
  readonly failedLiveTiles: number;
  readonly maxLiveTiles: number;
  readonly currentTileKey: string | null;
}

interface LiveAerialTileEntry {
  readonly key: string;
  readonly mesh: THREE.Mesh;
  readonly texture: THREE.Texture;
  lastUsedMs: number;
}

function wgs84ToTileIndex(lat: number, lon: number, zoom: number): { tx: number; ty: number } {
  const n = 2 ** zoom;
  const tx = Math.floor(((lon + 180.0) / 360.0) * n);
  const latRad = (lat * Math.PI) / 180.0;
  const ty = Math.floor(((1.0 - Math.asinh(Math.tan(latRad)) / Math.PI) / 2.0) * n);
  return { tx, ty };
}

function tileIndexToWgs84Bounds(
  tx: number,
  ty: number,
  zoom: number,
): { north: number; south: number; west: number; east: number } {
  const n = 2 ** zoom;
  const west = (tx / n) * 360.0 - 180.0;
  const east = ((tx + 1) / n) * 360.0 - 180.0;
  const northRad = Math.atan(Math.sinh(Math.PI * (1.0 - (2.0 * ty) / n)));
  const southRad = Math.atan(Math.sinh(Math.PI * (1.0 - (2.0 * (ty + 1)) / n)));
  return {
    north: (northRad * 180.0) / Math.PI,
    south: (southRad * 180.0) / Math.PI,
    west,
    east,
  };
}

/**
 * プレイヤー現在地・進行方向・速度に基づき、取得すべき GSI zoom=16 空中写真タイル座標を
 * 優先度順（現在タイル最優先 → 前方先読みタイル → 近傍タイル）で返す。
 */
export function computeAerialPrefetchTileCoords(params: {
  playerX: number;
  playerZ: number;
  quality: GraphicsQuality;
  zoom?: number;
  velocityX?: number;
  velocityZ?: number;
  headingAngleRad?: number;
  speedKmh?: number;
}): Array<{ tx: number; ty: number; priority: number }> {
  if (params.quality === "low") {
    return [];
  }
  const zoom = params.zoom ?? 16;
  const centerWgs = localToWgs84(params.playerX, params.playerZ);
  const center = wgs84ToTileIndex(centerWgs.lat, centerWgs.lon, zoom);
  const radius = params.quality === "high" ? 1 : 0;

  const velocityX = params.velocityX ?? 0;
  const velocityZ = params.velocityZ ?? 0;
  const speedMs = Math.hypot(velocityX, velocityZ);
  const hasVelocity = speedMs > 1.2;
  const hasHeading = params.headingAngleRad !== undefined;
  const dirX = hasVelocity
    ? velocityX / speedMs
    : hasHeading
      ? Math.sin(params.headingAngleRad!)
      : 0;
  const dirZ = hasVelocity
    ? velocityZ / speedMs
    : hasHeading
      ? Math.cos(params.headingAngleRad!)
      : 0;
  const hasForward = hasVelocity || hasHeading;

  const candidateMap = new Map<string, { tx: number; ty: number; priority: number }>();
  const registerCandidate = (tx: number, ty: number): void => {
    const key = `${tx}/${ty}`;
    if (candidateMap.has(key)) {
      return;
    }
    const isCenterTile = tx === center.tx && ty === center.ty;
    if (isCenterTile) {
      candidateMap.set(key, { tx, ty, priority: 0 });
      return;
    }
    const bounds = tileIndexToWgs84Bounds(tx, ty, zoom);
    const tileCenterLocal = wgs84ToLocal(
      (bounds.north + bounds.south) * 0.5,
      (bounds.west + bounds.east) * 0.5,
    );
    const toTileX = tileCenterLocal.x - params.playerX;
    const toTileZ = tileCenterLocal.z - params.playerZ;
    const dist = Math.hypot(toTileX, toTileZ);
    const alignment = hasForward && dist > 1e-3 ? (toTileX * dirX + toTileZ * dirZ) / dist : 0;
    const priority = Math.max(1, dist - Math.max(0, alignment) * 280);
    candidateMap.set(key, { tx, ty, priority });
  };

  for (let dy = -radius; dy <= radius; dy++) {
    for (let dx = -radius; dx <= radius; dx++) {
      registerCandidate(center.tx + dx, center.ty + dy);
    }
  }

  if (hasForward) {
    const speedFromKmh = params.speedKmh !== undefined ? params.speedKmh / 3.6 : 0;
    const effectiveSpeedMs = Math.max(speedMs, speedFromKmh);
    const leadM = Math.min(520, Math.max(220, effectiveSpeedMs * 5.0 + 220));
    for (const factor of [0.55, 1.0]) {
      const lookWgs = localToWgs84(
        params.playerX + dirX * leadM * factor,
        params.playerZ + dirZ * leadM * factor,
      );
      const lookTile = wgs84ToTileIndex(lookWgs.lat, lookWgs.lon, zoom);
      registerCandidate(lookTile.tx, lookTile.ty);
    }
  }

  return Array.from(candidateMap.values()).sort((a, b) => a.priority - b.priority);
}

/**
 * 国土地理院 (GSI) 全国最新空中写真 (`seamlessphoto`) を都市地面へ重畳する二段ハイブリッドシステム。
 *
 * - Layer 1 (オフライン保証): 事前合成済みの `tokyo_aerial_base.jpg`（大東京全域）および
 *   `marunouchi_aerial_base.jpg`（東京駅丸の内回転座標系）を即時適用。
 * - Layer 2 (オンライン高精細): カメラ近傍 3×3 枚の GSI `seamlessphoto` zoom=16 タイルを
 *   非同期ストリーミングし、公園・線路敷・建物間・遠景の地表をフォトリアルに補完する。
 *
 * Why polygonOffset (factor=4, units=4) を設定するか:
 * 道路アスファルト・歩道・横断歩道・水面メッシュより常に背面へ描画させ、走行面の Z-fighting を防ぐため。
 */
export class GsiAerialGroundSystem {
  public readonly group = new THREE.Group();

  private quality: GraphicsQuality;
  private maxAnisotropyOverride?: number;
  private readonly enableLiveTiles: boolean;
  private readonly baseTextures: THREE.Texture[] = [];
  private readonly baseMaterials: THREE.MeshStandardMaterial[] = [];
  private readonly baseGeometries: THREE.BufferGeometry[] = [];
  private readonly liveTiles = new Map<string, LiveAerialTileEntry>();
  private readonly loadingKeys = new Set<string>();
  private readonly failedKeys = new Set<string>();
  private readonly maxConcurrentLiveDownloads = 4;
  private readonly textureLoader = new THREE.TextureLoader();
  private readonly roadSeamMapUniform: { value: THREE.Texture };
  private readonly roadSeamBoundsUniform: { value: THREE.Vector4 };
  private readonly detailTexUniform: { value: THREE.Texture };
  private readonly detailLevelUniform: { value: number };
  private readonly macroStrengthUniform: { value: number };
  private ownedRoadSeamTexture: THREE.DataTexture;
  private lastRoadSeamStats: {
    rasterizedSegmentCount: number;
    rasterizedJunctionCount: number;
  } = { rasterizedSegmentCount: 0, rasterizedJunctionCount: 0 };
  private lastScanMs = 0;
  private lastPlayerTileKey: string | null = null;
  private disposed = false;

  constructor(options: GsiAerialGroundOptions = {}) {
    this.group.name = "GsiAerialGroundSystem";
    this.quality = options.quality ?? "high";
    this.maxAnisotropyOverride = options.maxAnisotropy;
    const isBrowser =
      typeof window !== "undefined" &&
      typeof Image !== "undefined" &&
      !(typeof navigator !== "undefined" && navigator.onLine === false);
    this.enableLiveTiles = options.enableLiveTiles ?? isBrowser;
    this.textureLoader.setCrossOrigin("anonymous");

    this.ownedRoadSeamTexture = createNeutralRoadSeamMaskTexture();
    const defBounds = DEFAULT_AERIAL_ROAD_SEAM_BOUNDS;
    this.roadSeamMapUniform = { value: this.ownedRoadSeamTexture };
    this.roadSeamBoundsUniform = {
      value: new THREE.Vector4(
        defBounds.minX,
        defBounds.minZ,
        1.0 / (defBounds.maxX - defBounds.minX),
        1.0 / (defBounds.maxZ - defBounds.minZ),
      ),
    };
    this.detailTexUniform = {
      value: Procedural3DTextureGenerator.getSharedPavingVariation2DTexture(),
    };
    this.detailLevelUniform = {
      value: this.quality === "low" ? 0.0 : this.quality === "medium" ? 1.0 : 2.0,
    };
    this.macroStrengthUniform = {
      value: this.quality === "low" ? 0.65 : this.quality === "medium" ? 0.85 : 1.0,
    };

    this.buildBaseOverlays();
  }

  private configureAerialTexture(texture: THREE.Texture): void {
    texture.colorSpace = THREE.SRGBColorSpace;
    const targetAniso = resolveTextureAnisotropy(
      "ground",
      this.quality,
      this.maxAnisotropyOverride,
    );
    applyTextureAnisotropy(texture, "ground", {
      requestedAnisotropy: targetAniso,
      ensureTrilinearMipmaps: true,
    });
  }

  private buildBaseOverlays(): void {
    const isBrowser = typeof window !== "undefined" && typeof Image !== "undefined";
    const mosaics = getUrbanOpenData().aerialMosaics;

    // 1. 大東京全域 空中写真オーバーレイ（渋谷盆地と丸の内コアの外周・遠景をシームレス被覆）
    const gb = mosaics.global.bounds;
    const gWidth = gb.maxX - gb.minX;
    const gDepth = gb.maxZ - gb.minZ;
    const globalGeo = new THREE.PlaneGeometry(gWidth, gDepth, 96, 64);
    globalGeo.rotateX(-Math.PI / 2);
    const gPos = globalGeo.attributes.position;
    const gCx = (gb.minX + gb.maxX) * 0.5;
    const gCz = (gb.minZ + gb.maxZ) * 0.5;
    for (let i = 0; i < gPos.count; i++) {
      const wx = gPos.getX(i) + gCx;
      const wz = gPos.getZ(i) + gCz;
      const isInShibuyaBasin =
        wx >= SHIBUYA_TERRAIN_BOUNDS.xMin &&
        wx <= SHIBUYA_TERRAIN_BOUNDS.xMax &&
        wz >= SHIBUYA_TERRAIN_BOUNDS.zMin &&
        wz <= SHIBUYA_TERRAIN_BOUNDS.zMax;
      const isInMarunouchi =
        wx >= MARUNOUCHI_ROTATED_AERIAL_BOUNDS.minX &&
        wx <= MARUNOUCHI_ROTATED_AERIAL_BOUNDS.maxX &&
        wz >= MARUNOUCHI_ROTATED_AERIAL_BOUNDS.minZ &&
        wz <= MARUNOUCHI_ROTATED_AERIAL_BOUNDS.maxZ;
      // 渋谷盆地と丸の内コアは専用メッシュへ譲るためわずかに沈める
      const y = isInShibuyaBasin ? -0.62 : isInMarunouchi ? -0.09 : -0.008;
      gPos.setY(i, y);
    }
    globalGeo.computeVertexNormals();

    const globalMat = new THREE.MeshStandardMaterial({
      color: 0xbcc2ca,
      roughness: 0.98,
      metalness: 0.0,
      envMapIntensity: 0.3,
      polygonOffset: true,
      polygonOffsetFactor: 4,
      polygonOffsetUnits: 4,
    });
    applyAerialGroundSeamShader(globalMat, {
      roadSeamMapUniform: this.roadSeamMapUniform,
      roadSeamBoundsUniform: this.roadSeamBoundsUniform,
      detailTexUniform: this.detailTexUniform,
      detailLevelUniform: this.detailLevelUniform,
      macroStrengthUniform: this.macroStrengthUniform,
    });
    if (isBrowser) {
      const tex = this.textureLoader.load(assetManager.resolveAssetUrl(mosaics.global.texturePath));
      this.configureAerialTexture(tex);
      globalMat.map = tex;
      this.baseTextures.push(tex);
    }
    const globalMesh = new THREE.Mesh(globalGeo, globalMat);
    globalMesh.name = "GsiAerialGreaterTokyoBase";
    globalMesh.position.set(gCx, 0, gCz);
    globalMesh.receiveShadow = true;
    globalMesh.userData.isRoadInfrastructure = true;
    this.group.add(globalMesh);
    this.baseGeometries.push(globalGeo);
    this.baseMaterials.push(globalMat);

    // 2. 東京駅丸の内（回転座標系）専用 空中写真オーバーレイ（渋谷盆地 x <= -392 をクリップ）
    const mb = mosaics.marunouchi.bounds;
    const effMinX = Math.max(mb.minX, MARUNOUCHI_ROTATED_AERIAL_BOUNDS.minX);
    const fullWidth = mb.maxX - mb.minX;
    const mWidth = Math.max(1, mb.maxX - effMinX);
    const mDepth = mb.maxZ - mb.minZ;
    const maruGeo = new THREE.PlaneGeometry(mWidth, mDepth, 1, 1);
    maruGeo.rotateX(-Math.PI / 2);
    const uMin = (effMinX - mb.minX) / fullWidth;
    const maruUv = maruGeo.getAttribute("uv");
    for (let i = 0; i < maruUv.count; i++) {
      maruUv.setX(i, uMin + maruUv.getX(i) * (1 - uMin));
    }
    const maruMat = new THREE.MeshStandardMaterial({
      color: 0xbec4cc,
      roughness: 0.98,
      metalness: 0.0,
      envMapIntensity: 0.3,
      transparent: true,
      depthWrite: false,
      polygonOffset: true,
      polygonOffsetFactor: 4,
      polygonOffsetUnits: 4,
    });
    applyAerialGroundSeamShader(maruMat, {
      roadSeamMapUniform: this.roadSeamMapUniform,
      roadSeamBoundsUniform: this.roadSeamBoundsUniform,
      detailTexUniform: this.detailTexUniform,
      detailLevelUniform: this.detailLevelUniform,
      macroStrengthUniform: this.macroStrengthUniform,
      uvRange: [uMin, 0.0, Math.max(1e-4, 1.0 - uMin), 1.0],
      edgeFeatherUv: [
        Math.min(0.12, AERIAL_MARUNOUCHI_EDGE_FEATHER_M / mWidth),
        Math.min(0.12, AERIAL_MARUNOUCHI_EDGE_FEATHER_M / mDepth),
      ],
    });
    if (isBrowser) {
      const mTex = this.textureLoader.load(
        assetManager.resolveAssetUrl(mosaics.marunouchi.texturePath),
      );
      this.configureAerialTexture(mTex);
      maruMat.map = mTex;
      this.baseTextures.push(mTex);
    }
    const maruMesh = new THREE.Mesh(maruGeo, maruMat);
    maruMesh.name = "GsiAerialMarunouchiBase";
    maruMesh.position.set((effMinX + mb.maxX) * 0.5, -0.006, (mb.minZ + mb.maxZ) * 0.5);
    maruMesh.receiveShadow = true;
    maruMesh.renderOrder = -2;
    maruMesh.userData.isRoadInfrastructure = true;
    this.group.add(maruMesh);
    this.baseGeometries.push(maruGeo);
    this.baseMaterials.push(maruMat);
  }

  /**
   * 都市のプロシージャル道路ネットワーク（LaneGraph）を航空写真地表面の境界グラデーション帯へ接続する。
   */
  public attachRoadCorridors(
    laneGraph: LaneGraph,
    options?: {
      readonly bounds?: AerialRoadSeamBounds;
      readonly resolution?: number;
      readonly broadBandWidthM?: number;
      readonly innerCollarWidthM?: number;
    },
  ): RoadSeamProximityMaskResult {
    const result = buildRoadSeamProximityTexture(laneGraph, options);
    this.ownedRoadSeamTexture.dispose();
    this.ownedRoadSeamTexture = result.texture;
    this.roadSeamMapUniform.value = result.texture;
    this.roadSeamBoundsUniform.value.set(
      result.bounds.minX,
      result.bounds.minZ,
      1.0 / Math.max(1.0, result.bounds.maxX - result.bounds.minX),
      1.0 / Math.max(1.0, result.bounds.maxZ - result.bounds.minZ),
    );
    this.lastRoadSeamStats = {
      rasterizedSegmentCount: result.rasterizedSegmentCount,
      rasterizedJunctionCount: result.rasterizedJunctionCount,
    };
    return result;
  }

  public getRoadSeamStats(): {
    rasterizedSegmentCount: number;
    rasterizedJunctionCount: number;
  } {
    return { ...this.lastRoadSeamStats };
  }

  /**
   * 既存の `ShibuyaTerrainMesh` に大東京モザイク空中写真の厳密な UV と境界色調調和シェーダーを適用する。
   * Why not 別メッシュを重ねないか: 渋谷盆地は 8m 解像度 DEM5A 起伏斜面のため、既存地形メッシュ自体へ
   * UV 投影する方が斜面密着度が 100% 一致し、Z-fighting も完全に防止できるため。
   */
  public applyAerialTextureToShibuyaTerrain(shibuyaTerrainMesh: THREE.Mesh): void {
    const geo = shibuyaTerrainMesh.geometry;
    const pos = geo.getAttribute("position");
    if (!pos) {
      return;
    }
    const gb = getUrbanOpenData().aerialMosaics.global.bounds;
    const spanX = gb.maxX - gb.minX;
    const spanZ = gb.maxZ - gb.minZ;
    const uvs = new Float32Array(pos.count * 2);
    for (let i = 0; i < pos.count; i++) {
      const wx = pos.getX(i);
      const wz = pos.getZ(i);
      uvs[i * 2] = Math.max(0, Math.min(1, (wx - gb.minX) / spanX));
      // PlaneGeometry(-PI/2) の v=1 が zMin、v=0 が zMax に対応
      uvs[i * 2 + 1] = Math.max(0, Math.min(1, 1.0 - (wz - gb.minZ) / spanZ));
    }
    geo.setAttribute("uv", new THREE.BufferAttribute(uvs, 2));

    const mat = shibuyaTerrainMesh.material as THREE.MeshStandardMaterial;
    if (!mat) {
      return;
    }
    const hasBaseTex = this.baseTextures.length > 0;
    if (hasBaseTex) {
      mat.map = this.baseTextures[0];
      mat.color = new THREE.Color(0xc2c5c8);
    }
    applyAerialGroundSeamShader(mat, {
      roadSeamMapUniform: this.roadSeamMapUniform,
      roadSeamBoundsUniform: this.roadSeamBoundsUniform,
      detailTexUniform: this.detailTexUniform,
      detailLevelUniform: this.detailLevelUniform,
      macroStrengthUniform: this.macroStrengthUniform,
    });
  }

  public setGraphicsQuality(quality: GraphicsQuality, maxAnisotropy?: number): void {
    this.quality = quality;
    const hasMaxAniso =
      maxAnisotropy !== undefined && Number.isFinite(maxAnisotropy) && maxAnisotropy >= 1;
    if (hasMaxAniso) {
      this.maxAnisotropyOverride = Math.max(1, Math.floor(maxAnisotropy!));
    }
    this.detailLevelUniform.value = quality === "low" ? 0.0 : quality === "medium" ? 1.0 : 2.0;
    this.macroStrengthUniform.value = quality === "low" ? 0.65 : quality === "medium" ? 0.85 : 1.0;

    for (let i = 0; i < this.baseTextures.length; i += 1) {
      this.configureAerialTexture(this.baseTextures[i]!);
    }
    for (const entry of this.liveTiles.values()) {
      this.configureAerialTexture(entry.texture);
    }
    this.enforceTileBudget();
  }

  /**
   * 起動直後やワープ・画質変更直後にクールダウンを無視して即時プリウォームする。
   */
  public prewarmAround(playerX: number, playerZ: number, headingAngleRad?: number): void {
    this.update(playerX, playerZ, { headingAngleRad, forceScan: true });
  }

  /**
   * カメラ近傍および進行方向前方の GSI `seamlessphoto` zoom=16 高精細タイルを動的に重畳する（グローバル座標系エリア対象）。
   */
  public update(playerX: number, playerZ: number, options?: GsiAerialUpdateOptions): void {
    if (this.disposed || !this.enableLiveTiles || this.quality === "low") {
      return;
    }
    // 東京駅丸の内回転座標系コアは専用モザイク (`marunouchi_aerial_base.jpg`, zoom=15) がカバーするため除外
    const isInMarunouchiRotated =
      playerX >= -390 && playerX <= 860 && playerZ >= -920 && playerZ <= 920;
    if (isInMarunouchiRotated) {
      return;
    }

    const zoom = 16;
    const wgs = localToWgs84(playerX, playerZ);
    const center = wgs84ToTileIndex(wgs.lat, wgs.lon, zoom);
    const currentTileKey = `${zoom}/${center.tx}/${center.ty}`;
    const hasCrossedTile = currentTileKey !== this.lastPlayerTileKey;

    const nowMs = typeof performance !== "undefined" ? performance.now() : Date.now();
    const isCooldownActive =
      !options?.forceScan && !hasCrossedTile && nowMs - this.lastScanMs < 350;
    if (isCooldownActive) {
      return;
    }
    this.lastScanMs = nowMs;
    this.lastPlayerTileKey = currentTileKey;

    const coords = computeAerialPrefetchTileCoords({
      playerX,
      playerZ,
      quality: this.quality,
      zoom,
      velocityX: options?.velocityX,
      velocityZ: options?.velocityZ,
      headingAngleRad: options?.headingAngleRad,
      speedKmh: options?.speedKmh,
    });

    for (let i = 0; i < coords.length; i++) {
      const { tx, ty } = coords[i];
      const key = `${zoom}/${tx}/${ty}`;
      const existing = this.liveTiles.get(key);
      if (existing) {
        existing.lastUsedMs = nowMs;
        existing.mesh.visible = true;
        continue;
      }
      const isAlreadyHandled = this.loadingKeys.has(key) || this.failedKeys.has(key);
      if (isAlreadyHandled) {
        continue;
      }
      const reachedConcurrency = this.loadingKeys.size >= this.maxConcurrentLiveDownloads;
      if (reachedConcurrency) {
        continue;
      }
      this.loadLiveTile(zoom, tx, ty, key, nowMs);
    }
    this.enforceTileBudget();
  }

  private loadLiveTile(zoom: number, tx: number, ty: number, key: string, nowMs: number): void {
    const bounds = tileIndexToWgs84Bounds(tx, ty, zoom);
    const nw = wgs84ToLocal(bounds.north, bounds.west);
    const se = wgs84ToLocal(bounds.south, bounds.east);
    const tileBounds = {
      minX: Math.min(nw.x, se.x),
      maxX: Math.max(nw.x, se.x),
      minZ: Math.min(nw.z, se.z),
      maxZ: Math.max(nw.z, se.z),
    };
    const isCoveredByMarunouchi = isTileEntirelyInMarunouchiRotated(
      tileBounds.minX,
      tileBounds.maxX,
      tileBounds.minZ,
      tileBounds.maxZ,
    );
    if (isCoveredByMarunouchi) {
      return;
    }

    this.loadingKeys.add(key);
    const url = `https://cyberjapandata.gsi.go.jp/xyz/seamlessphoto/${zoom}/${tx}/${ty}.jpg`;
    this.textureLoader.load(
      url,
      (texture) => {
        this.loadingKeys.delete(key);
        if (this.disposed) {
          texture.dispose();
          return;
        }
        this.configureAerialTexture(texture);
        texture.wrapS = THREE.ClampToEdgeWrapping;
        texture.wrapT = THREE.ClampToEdgeWrapping;

        const {
          geometry: geo,
          overlapsShibuya,
          overlapsEnoshima,
          cx,
          cz,
        } = buildLiveAerialTileGeometry(tileBounds);

        const tileWidthM = Math.max(10, tileBounds.maxX - tileBounds.minX);
        const tileDepthM = Math.max(10, tileBounds.maxZ - tileBounds.minZ);
        const mat = new THREE.MeshStandardMaterial({
          map: texture,
          color: 0xc2c7ce,
          roughness: 0.98,
          metalness: 0.0,
          envMapIntensity: 0.3,
          transparent: true,
          depthWrite: false,
          polygonOffset: true,
          polygonOffsetFactor: 2.5,
          polygonOffsetUnits: 2.5,
        });
        applyAerialGroundSeamShader(mat, {
          roadSeamMapUniform: this.roadSeamMapUniform,
          roadSeamBoundsUniform: this.roadSeamBoundsUniform,
          detailTexUniform: this.detailTexUniform,
          detailLevelUniform: this.detailLevelUniform,
          macroStrengthUniform: this.macroStrengthUniform,
          edgeFeatherUv: [
            Math.min(0.12, AERIAL_LIVE_TILE_EDGE_FEATHER_M / tileWidthM),
            Math.min(0.12, AERIAL_LIVE_TILE_EDGE_FEATHER_M / tileDepthM),
          ],
        });
        const mesh = new THREE.Mesh(geo, mat);
        mesh.name = `GsiAerialLiveTile_${zoom}_${tx}_${ty}`;
        mesh.position.set(cx, overlapsShibuya || overlapsEnoshima ? 0 : -0.005, cz);
        mesh.receiveShadow = true;
        mesh.renderOrder = -1;
        mesh.userData.isRoadInfrastructure = true;
        this.group.add(mesh);

        this.liveTiles.set(key, { key, mesh, texture, lastUsedMs: nowMs });
        this.enforceTileBudget();
      },
      undefined,
      () => {
        this.loadingKeys.delete(key);
        this.failedKeys.add(key);
      },
    );
  }

  private getMaxLiveTileBudget(): number {
    return this.quality === "high" ? 20 : this.quality === "medium" ? 10 : 0;
  }

  private enforceTileBudget(): void {
    const maxLive = this.getMaxLiveTileBudget();
    if (this.liveTiles.size <= maxLive) {
      return;
    }
    const sorted = Array.from(this.liveTiles.values()).sort((a, b) => a.lastUsedMs - b.lastUsedMs);
    const excess = sorted.length - maxLive;
    for (let i = 0; i < excess; i++) {
      const victim = sorted[i];
      this.group.remove(victim.mesh);
      victim.mesh.geometry.dispose();
      (victim.mesh.material as THREE.Material).dispose();
      victim.texture.dispose();
      this.liveTiles.delete(victim.key);
    }
  }

  public getLoadedLiveTileCount(): number {
    return this.liveTiles.size;
  }

  public getStats(): GsiAerialGroundStats {
    return {
      loadedLiveTiles: this.liveTiles.size,
      loadingLiveTiles: this.loadingKeys.size,
      failedLiveTiles: this.failedKeys.size,
      maxLiveTiles: this.getMaxLiveTileBudget(),
      currentTileKey: this.lastPlayerTileKey,
    };
  }

  public dispose(): void {
    this.disposed = true;
    for (const entry of this.liveTiles.values()) {
      this.group.remove(entry.mesh);
      entry.mesh.geometry.dispose();
      (entry.mesh.material as THREE.Material).dispose();
      entry.texture.dispose();
    }
    this.liveTiles.clear();
    for (let i = 0; i < this.baseGeometries.length; i++) {
      this.baseGeometries[i].dispose();
    }
    for (let i = 0; i < this.baseMaterials.length; i++) {
      this.baseMaterials[i].dispose();
    }
    for (let i = 0; i < this.baseTextures.length; i++) {
      this.baseTextures[i].dispose();
    }
    this.ownedRoadSeamTexture.dispose();
    this.baseGeometries.length = 0;
    this.baseMaterials.length = 0;
    this.baseTextures.length = 0;
  }
}
