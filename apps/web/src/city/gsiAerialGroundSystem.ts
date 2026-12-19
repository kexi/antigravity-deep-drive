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
import { getUrbanOpenData } from "../openData/urbanOpenData";
import type { GraphicsQuality } from "../types";

export interface GsiAerialGroundOptions {
  readonly quality?: GraphicsQuality;
  readonly enableLiveTiles?: boolean;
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
  private readonly enableLiveTiles: boolean;
  private readonly baseTextures: THREE.Texture[] = [];
  private readonly baseMaterials: THREE.MeshStandardMaterial[] = [];
  private readonly baseGeometries: THREE.BufferGeometry[] = [];
  private readonly liveTiles = new Map<string, LiveAerialTileEntry>();
  private readonly loadingKeys = new Set<string>();
  private readonly failedKeys = new Set<string>();
  private readonly maxConcurrentLiveDownloads = 4;
  private readonly textureLoader = new THREE.TextureLoader();
  private lastScanMs = 0;
  private lastPlayerTileKey: string | null = null;
  private disposed = false;

  constructor(options: GsiAerialGroundOptions = {}) {
    this.group.name = "GsiAerialGroundSystem";
    this.quality = options.quality ?? "high";
    const isBrowser =
      typeof window !== "undefined" &&
      typeof Image !== "undefined" &&
      !(typeof navigator !== "undefined" && navigator.onLine === false);
    this.enableLiveTiles = options.enableLiveTiles ?? isBrowser;
    this.textureLoader.setCrossOrigin("anonymous");
    this.buildBaseOverlays();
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
    if (isBrowser) {
      const tex = this.textureLoader.load(assetManager.resolveAssetUrl(mosaics.global.texturePath));
      tex.colorSpace = THREE.SRGBColorSpace;
      tex.anisotropy = 16;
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
      polygonOffset: true,
      polygonOffsetFactor: 4,
      polygonOffsetUnits: 4,
    });
    if (isBrowser) {
      const mTex = this.textureLoader.load(
        assetManager.resolveAssetUrl(mosaics.marunouchi.texturePath),
      );
      mTex.colorSpace = THREE.SRGBColorSpace;
      mTex.anisotropy = 16;
      maruMat.map = mTex;
      this.baseTextures.push(mTex);
    }
    const maruMesh = new THREE.Mesh(maruGeo, maruMat);
    maruMesh.name = "GsiAerialMarunouchiBase";
    maruMesh.position.set((effMinX + mb.maxX) * 0.5, -0.006, (mb.minZ + mb.maxZ) * 0.5);
    maruMesh.receiveShadow = true;
    maruMesh.userData.isRoadInfrastructure = true;
    this.group.add(maruMesh);
    this.baseGeometries.push(maruGeo);
    this.baseMaterials.push(maruMat);
  }

  /**
   * 既存の `ShibuyaTerrainMesh` に大東京モザイク空中写真の厳密な UV を割り当ててテクスチャ適用する。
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
    const hasBaseTex = this.baseTextures.length > 0;
    if (mat && hasBaseTex) {
      mat.map = this.baseTextures[0];
      mat.color = new THREE.Color(0xc2c5c8);
      mat.needsUpdate = true;
    }
  }

  public setGraphicsQuality(quality: GraphicsQuality): void {
    this.quality = quality;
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
        texture.colorSpace = THREE.SRGBColorSpace;
        texture.anisotropy = 16;
        texture.wrapS = THREE.ClampToEdgeWrapping;
        texture.wrapT = THREE.ClampToEdgeWrapping;

        const {
          geometry: geo,
          overlapsShibuya,
          overlapsEnoshima,
          cx,
          cz,
        } = buildLiveAerialTileGeometry(tileBounds);

        const mat = new THREE.MeshStandardMaterial({
          map: texture,
          color: 0xc2c7ce,
          roughness: 0.98,
          metalness: 0.0,
          envMapIntensity: 0.3,
          polygonOffset: true,
          polygonOffsetFactor: 2.5,
          polygonOffsetUnits: 2.5,
        });
        const mesh = new THREE.Mesh(geo, mat);
        mesh.name = `GsiAerialLiveTile_${zoom}_${tx}_${ty}`;
        mesh.position.set(cx, overlapsShibuya || overlapsEnoshima ? 0 : -0.005, cz);
        mesh.receiveShadow = true;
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
    this.baseGeometries.length = 0;
    this.baseMaterials.length = 0;
    this.baseTextures.length = 0;
  }
}
