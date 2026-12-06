import * as THREE from "three";
import type RAPIER from "@dimforge/rapier3d-compat";
import {
  getOpenDataCurvedRoadCorridors,
  sampleShibuyaTerrainY,
} from "../openData/gsiPlateauLoader";

export interface RoadClearanceCorridor {
  readonly id: string;
  readonly points: ReadonlyArray<{ x: number; z: number }>;
  readonly halfDriveableWidth: number;
}

export interface GroundSliceExtractionOptions {
  /** 任意の (x, z) における路面標高サンプラー */
  getGroundY?: (x: number, z: number) => number;
  /** 路面からの下限相対高さ [m]（デフォルト: -0.25） */
  minRelY?: number;
  /** 路面からの上限相対高さ [m]（デフォルト: 3.2 — 頭上歩道橋・アーチ桁を除外し地上柱・壁のみ抽出） */
  maxRelY?: number;
  /** 車道中心線からの非侵入フィルタ用コリドー一覧（未指定時は渋谷オープンデータ道路を自動使用） */
  roadCorridors?: ReadonlyArray<RoadClearanceCorridor>;
  /** 車道境界からの許容侵入マージン [m]（負値で車道内侵入を除外、デフォルト: -0.25） */
  minRoadGapM?: number;
  /** 除外するメッシュ判定関数（プロキシタイルや路面メッシュのスキップ用） */
  shouldSkipMesh?: (mesh: THREE.Mesh) => boolean;
  /** 中距離軽量躯体（`PlateauMidTile_*`）をコライダー抽出対象に含めるか（既定: false） */
  includeMidLodMeshes?: boolean;
}

export interface ExtractedCollisionMeshData {
  vertices: Float32Array;
  indices: Uint32Array;
  triangleCount: number;
  filteredRoadTriangles: number;
}

export interface CreatedGlbTrimeshColliders {
  body: RAPIER.RigidBody | null;
  colliders: RAPIER.Collider[];
  triangleCount: number;
  filteredRoadTriangles: number;
}

let cachedShibuyaRoadClearanceCorridors: RoadClearanceCorridor[] | null = null;

/**
 * 渋谷オープンデータ曲線道路の車道半幅とサンプリング点列をキャッシュ構築する。
 * GLB トライメッシュ抽出時に走行車線内へ微小にはみ出す三角形を自動除外し、見えない壁を防ぐ。
 */
export function getShibuyaRoadClearanceCorridors(): ReadonlyArray<RoadClearanceCorridor> {
  if (cachedShibuyaRoadClearanceCorridors !== null) {
    return cachedShibuyaRoadClearanceCorridors;
  }
  cachedShibuyaRoadClearanceCorridors = getOpenDataCurvedRoadCorridors().map((c) => {
    const curve = new THREE.CatmullRomCurve3(
      c.points.map((p) => new THREE.Vector3(p.x, 0, p.z)),
      false,
      "centripetal",
      0.5,
    );
    const isHikarieAccess = c.id === "nav-road-shibuya-hikarie-access";
    const lanes =
      c.widthMeters >= 20 ? 3 : Math.max(1, Math.min(3, Math.round(c.widthMeters / 8.5)));
    const halfDriveableWidth =
      lanes * (isHikarieAccess ? 2.9 : 3.4) + (isHikarieAccess ? 0.5 : 1.2);
    const sampleCount = Math.max(40, Math.ceil(curve.getLength() / 2.5));
    const sampled = curve.getPoints(sampleCount).map((pt) => ({ x: pt.x, z: pt.z }));
    return {
      id: c.id,
      points: sampled,
      halfDriveableWidth,
    };
  });
  return cachedShibuyaRoadClearanceCorridors;
}

interface RoadSegmentEntry {
  readonly ax: number;
  readonly az: number;
  readonly dx: number;
  readonly dz: number;
  readonly lenSq: number;
  readonly halfDriveableWidth: number;
  readonly minX: number;
  readonly maxX: number;
  readonly minZ: number;
  readonly maxZ: number;
}

interface RoadCorridorSpatialIndex {
  readonly cellSize: number;
  readonly minX: number;
  readonly maxX: number;
  readonly minZ: number;
  readonly maxZ: number;
  readonly segments: ReadonlyArray<RoadSegmentEntry>;
  readonly cells: ReadonlyMap<number, ReadonlyArray<number>>;
}

const SPATIAL_GRID_CELL_SIZE = 24.0;
const SPATIAL_GRID_PADDING_M = 2.0;
const VERTEX_WELD_INV_EPS = 1000.0; // 1mm 精度で近接頂点を共有化

const corridorSpatialIndexCache = new WeakMap<
  ReadonlyArray<RoadClearanceCorridor>,
  RoadCorridorSpatialIndex
>();

function encodeGridCellKey(cx: number, cz: number): number {
  // ±32,768 セル (±786 km) を衝突なく32bit安全整数へパック
  return (cx + 32768) * 65536 + (cz + 32768);
}

/**
 * 道路コリドー線分群を 2D 空間グリッドへ事前登録する。
 * Why not 三角形ごとに全コリドー全線分を O(C * S) で線形走査しないか:
 * 57本の曲線道路×40+セグメントに対して 10万+ 三角形を総当たりするとメインスレッドが数百ms〜数秒停止するため。
 */
function getOrBuildRoadSpatialIndex(
  corridors: ReadonlyArray<RoadClearanceCorridor>,
): RoadCorridorSpatialIndex {
  const cached = corridorSpatialIndexCache.get(corridors);
  if (cached !== undefined) {
    return cached;
  }

  const segments: RoadSegmentEntry[] = [];
  const mutableCells = new Map<number, number[]>();
  let globalMinX = Infinity;
  let globalMaxX = -Infinity;
  let globalMinZ = Infinity;
  let globalMaxZ = -Infinity;

  for (let ci = 0; ci < corridors.length; ci += 1) {
    const corr = corridors[ci];
    const pts = corr.points;
    const inflate = corr.halfDriveableWidth + SPATIAL_GRID_PADDING_M;

    for (let i = 0; i < pts.length - 1; i += 1) {
      const a = pts[i];
      const b = pts[i + 1];
      const dx = b.x - a.x;
      const dz = b.z - a.z;
      const lenSq = dx * dx + dz * dz;
      const minX = Math.min(a.x, b.x) - inflate;
      const maxX = Math.max(a.x, b.x) + inflate;
      const minZ = Math.min(a.z, b.z) - inflate;
      const maxZ = Math.max(a.z, b.z) + inflate;

      if (minX < globalMinX) globalMinX = minX;
      if (maxX > globalMaxX) globalMaxX = maxX;
      if (minZ < globalMinZ) globalMinZ = minZ;
      if (maxZ > globalMaxZ) globalMaxZ = maxZ;

      const segIdx = segments.length;
      segments.push({
        ax: a.x,
        az: a.z,
        dx,
        dz,
        lenSq,
        halfDriveableWidth: corr.halfDriveableWidth,
        minX,
        maxX,
        minZ,
        maxZ,
      });

      const cellMinX = Math.floor(minX / SPATIAL_GRID_CELL_SIZE);
      const cellMaxX = Math.floor(maxX / SPATIAL_GRID_CELL_SIZE);
      const cellMinZ = Math.floor(minZ / SPATIAL_GRID_CELL_SIZE);
      const cellMaxZ = Math.floor(maxZ / SPATIAL_GRID_CELL_SIZE);

      for (let gx = cellMinX; gx <= cellMaxX; gx += 1) {
        for (let gz = cellMinZ; gz <= cellMaxZ; gz += 1) {
          const key = encodeGridCellKey(gx, gz);
          let bucket = mutableCells.get(key);
          if (bucket === undefined) {
            bucket = [];
            mutableCells.set(key, bucket);
          }
          bucket.push(segIdx);
        }
      }
    }
  }

  const index: RoadCorridorSpatialIndex = {
    cellSize: SPATIAL_GRID_CELL_SIZE,
    minX: globalMinX,
    maxX: globalMaxX,
    minZ: globalMinZ,
    maxZ: globalMaxZ,
    segments,
    cells: mutableCells,
  };
  corridorSpatialIndexCache.set(corridors, index);
  return index;
}

function isInsideRoadClearanceXZ(
  px: number,
  pz: number,
  spatialIndex: RoadCorridorSpatialIndex,
  minRoadGapM: number,
): boolean {
  const isOutsideGlobalBounds =
    px < spatialIndex.minX ||
    px > spatialIndex.maxX ||
    pz < spatialIndex.minZ ||
    pz > spatialIndex.maxZ;
  if (isOutsideGlobalBounds) {
    return false;
  }

  const gx = Math.floor(px / spatialIndex.cellSize);
  const gz = Math.floor(pz / spatialIndex.cellSize);
  const bucket = spatialIndex.cells.get(encodeGridCellKey(gx, gz));
  if (bucket === undefined) {
    return false;
  }

  const segments = spatialIndex.segments;
  for (let i = 0; i < bucket.length; i += 1) {
    const seg = segments[bucket[i]];
    const isOutsideSegBox = px < seg.minX || px > seg.maxX || pz < seg.minZ || pz > seg.maxZ;
    if (isOutsideSegBox) {
      continue;
    }

    const threshold = seg.halfDriveableWidth + minRoadGapM;
    if (threshold <= 0) {
      continue;
    }

    const t =
      seg.lenSq > 1e-8
        ? Math.max(0, Math.min(1, ((px - seg.ax) * seg.dx + (pz - seg.az) * seg.dz) / seg.lenSq))
        : 0;
    const cx = seg.ax + seg.dx * t;
    const cz = seg.az + seg.dz * t;
    const dSq = (px - cx) * (px - cx) + (pz - cz) * (pz - cz);
    const isIntruding = dSq < threshold * threshold;
    if (isIntruding) {
      return true;
    }
  }
  return false;
}

/**
 * Three.js の GLB / Object3D サブツリーから車両衝突高さ帯（路面 -0.25m 〜 +3.2m）に掛かる
 * 実体壁面・支柱・基壇の三角形のみをワールド座標で抽出し、Rapier Trimesh コライダー用バッファを生成する。
 *
 * Why 地上高さ帯スライス抽出を行うか:
 * - 高層ビルの上層階（地上 30m〜355m）は車両が到達しないため除外することで、BVH 構築と衝突判定を数倍高速化できる。
 * - 頭上歩道橋デッキ（地上 7.2m）やセンター街アーチ看板上部（地上 6.7m）を除外し、地上の支柱・階段のみに衝突させることで
 *   車両が高架下やアーチ下をスムーズに通過しつつ支柱には確実に衝突する実寸物理を実現できる。
 * - 走行車線内へ微小にはみ出す三角形は道路コリドー離隔フィルタで自動除外し、見えない壁の発生を防ぐ。
 */
export function extractGroundLevelCollisionTriangles(
  root: THREE.Object3D,
  options: GroundSliceExtractionOptions = {},
): ExtractedCollisionMeshData {
  const getGroundY =
    options.getGroundY ?? ((x: number, z: number) => (x < -395 ? sampleShibuyaTerrainY(x, z) : 0));
  const minRelY = options.minRelY ?? -0.25;
  const maxRelY = options.maxRelY ?? 3.2;
  const minRoadGapM = options.minRoadGapM ?? -0.25;
  const roadCorridors = options.roadCorridors ?? getShibuyaRoadClearanceCorridors();
  const roadSpatialIndex =
    roadCorridors.length > 0 ? getOrBuildRoadSpatialIndex(roadCorridors) : null;
  const shouldSkipMesh = options.shouldSkipMesh;

  root.updateMatrixWorld(true);

  const outPositions: number[] = [];
  const outIndices: number[] = [];
  const weldedVertexMap = new Map<string, number>();
  let filteredRoadTriangles = 0;

  const getOrAddWeldedVertex = (x: number, y: number, z: number): number => {
    const qx = Math.round(x * VERTEX_WELD_INV_EPS);
    const qy = Math.round(y * VERTEX_WELD_INV_EPS);
    const qz = Math.round(z * VERTEX_WELD_INV_EPS);
    const key = `${qx},${qy},${qz}`;
    const existing = weldedVertexMap.get(key);
    if (existing !== undefined) {
      return existing;
    }
    const nextIdx = outPositions.length / 3;
    outPositions.push(x, y, z);
    weldedVertexMap.set(key, nextIdx);
    return nextIdx;
  };

  const v0 = new THREE.Vector3();
  const v1 = new THREE.Vector3();
  const v2 = new THREE.Vector3();
  const e1 = new THREE.Vector3();
  const e2 = new THREE.Vector3();
  const cross = new THREE.Vector3();
  const worldBox = new THREE.Box3();
  const boxCenter = new THREE.Vector3();

  root.traverse((obj) => {
    const isMesh = (obj as THREE.Mesh).isMesh === true;
    if (!isMesh) {
      return;
    }
    const mesh = obj as THREE.Mesh;
    const isMidLod =
      Boolean(mesh.userData?.isPlateauMid) ||
      mesh.name.startsWith("PlateauMidTile_") ||
      Boolean(mesh.parent?.name.startsWith("PlateauMidTile_"));
    const isProxy =
      Boolean(mesh.userData?.isPlateauProxy) ||
      mesh.name.startsWith("PlateauProxyTile_") ||
      (isMidLod && !options.includeMidLodMeshes) ||
      Boolean(mesh.userData?.isRoadInfrastructure);
    if (isProxy) {
      return;
    }
    if (shouldSkipMesh && shouldSkipMesh(mesh)) {
      return;
    }
    const geom = mesh.geometry;
    const posAttr = geom?.getAttribute("position");
    if (!posAttr || posAttr.count < 3) {
      return;
    }

    // メッシュ全体が明らかに上空（例: ShibuyaStream_HighRise / MidVoid）にある場合は早期スキップ
    if (!geom.boundingBox) {
      geom.computeBoundingBox();
    }
    if (geom.boundingBox) {
      worldBox.copy(geom.boundingBox).applyMatrix4(mesh.matrixWorld);
      worldBox.getCenter(boxCenter);
      const approxGroundY = getGroundY(boxCenter.x, boxCenter.z);
      const isEntirelyHighAboveGround = worldBox.min.y > approxGroundY + maxRelY + 12.0;
      if (isEntirelyHighAboveGround) {
        return;
      }
    }

    const indexAttr = geom.getIndex();
    const triCount = indexAttr ? Math.floor(indexAttr.count / 3) : Math.floor(posAttr.count / 3);
    const matWorld = mesh.matrixWorld;

    for (let t = 0; t < triCount; t += 1) {
      const i0 = indexAttr ? indexAttr.getX(t * 3) : t * 3;
      const i1 = indexAttr ? indexAttr.getX(t * 3 + 1) : t * 3 + 1;
      const i2 = indexAttr ? indexAttr.getX(t * 3 + 2) : t * 3 + 2;

      v0.fromBufferAttribute(posAttr, i0).applyMatrix4(matWorld);
      v1.fromBufferAttribute(posAttr, i1).applyMatrix4(matWorld);
      v2.fromBufferAttribute(posAttr, i2).applyMatrix4(matWorld);

      const cx = (v0.x + v1.x + v2.x) / 3;
      const cz = (v0.z + v1.z + v2.z) / 3;
      const groundY = getGroundY(cx, cz);

      const triMinY = Math.min(v0.y, v1.y, v2.y);
      const triMaxY = Math.max(v0.y, v1.y, v2.y);
      const isOutsideHeightBand = triMaxY < groundY + minRelY || triMinY > groundY + maxRelY;
      if (isOutsideHeightBand) {
        continue;
      }

      e1.subVectors(v1, v0);
      e2.subVectors(v2, v0);
      cross.crossVectors(e1, e2);
      const doubleArea = cross.length();
      const isDegenerate = doubleArea < 1e-4;
      if (isDegenerate) {
        continue;
      }

      // 路面スラブ・広場エプロン等の平坦水平床面 (|ny| > 0.92 かつ地上 0.35m 未満) は除外し、壁面・支柱・段差のみ残す
      const absNormalY = Math.abs(cross.y / doubleArea);
      const isFlatGroundCap = absNormalY > 0.92 && triMaxY < groundY + 0.35;
      if (isFlatGroundCap) {
        continue;
      }

      if (
        roadSpatialIndex !== null &&
        isInsideRoadClearanceXZ(cx, cz, roadSpatialIndex, minRoadGapM)
      ) {
        filteredRoadTriangles += 1;
        continue;
      }

      const w0 = getOrAddWeldedVertex(v0.x, v0.y, v0.z);
      const w1 = getOrAddWeldedVertex(v1.x, v1.y, v1.z);
      const w2 = getOrAddWeldedVertex(v2.x, v2.y, v2.z);
      const isWeldedDegenerate = w0 === w1 || w1 === w2 || w2 === w0;
      if (isWeldedDegenerate) {
        continue;
      }
      outIndices.push(w0, w1, w2);
    }
  });

  return {
    vertices: new Float32Array(outPositions),
    indices: new Uint32Array(outIndices),
    triangleCount: outIndices.length / 3,
    filteredRoadTriangles,
  };
}

/**
 * GLB ルートオブジェクトから地上帯 Rapier Trimesh 障害物コライダーを生成する。
 */
export function createGlbGroundSliceColliders(
  root: THREE.Object3D,
  world: RAPIER.World,
  rapier: typeof RAPIER,
  options: GroundSliceExtractionOptions = {},
): CreatedGlbTrimeshColliders {
  const extracted = extractGroundLevelCollisionTriangles(root, options);
  const hasTriangles = extracted.triangleCount > 0;
  if (!hasTriangles) {
    return {
      body: null,
      colliders: [],
      triangleCount: 0,
      filteredRoadTriangles: extracted.filteredRoadTriangles,
    };
  }

  const fixedBody = world.createRigidBody(rapier.RigidBodyDesc.fixed().setTranslation(0, 0, 0));
  const trimeshDesc = rapier.ColliderDesc.trimesh(extracted.vertices, extracted.indices)
    .setFriction(0.55)
    .setRestitution(0.08);
  const collider = world.createCollider(trimeshDesc, fixedBody);

  return {
    body: fixedBody,
    colliders: [collider],
    triangleCount: extracted.triangleCount,
    filteredRoadTriangles: extracted.filteredRoadTriangles,
  };
}
