import * as THREE from "three";
import { logger } from "../core/logger";
import { Procedural3DTextureGenerator } from "../textures/procedural3DTexture";
import { WET_ROAD_PBR_COEFFICIENTS } from "../shaders/planarRoadReflection";
import type { GraphicsQuality } from "../types";
import {
  ENOSHIMA_HERO_EXCLUSION_BOX,
  ENOSHIMA_TERRAIN_BOUNDS,
  isEnoshimaBoxOpenSea,
  isOutsideEnoshimaMunicipalityLon,
} from "./enoshimaTerrain";
import { localToWgs84, wgs84ToLocal } from "./geoCoords";
import { sampleWorldGroundY } from "./gsiPlateauLoader";
import { WARD_APPROX_CENTERS } from "./plateau3dTilesStreamer";
import {
  decodeMvtTile,
  latLonToTileCoord,
  mvtCoordToWgs84,
  splitMvtPolygonRings,
  type DecodedMvtTile,
  type MvtPropertyValue,
} from "./plateauMvtDecoder";
import { getUrbanOpenData, type PlateauWardTilesetEntry } from "./urbanOpenData";

const PLATEAU_ROAD_ZOOM = 16;
const SHIBUYA_EDGE_SUBDIVIDE_M = 14.0;
const MIN_POINT_SPACING_SQ = 0.05 * 0.05;

const SHIBUYA_TERRAIN_BOUNDS = {
  minX: -1944,
  maxX: -392,
  minZ: -680,
  maxZ: 1360,
} as const;

/**
 * 東京駅・丸の内コアは独自回転ローカル座標系 (az=284.9°) のため、
 * グローバル GIS 投影の道路 MVT ポリゴンが混入しないよう常時除外する領域。
 */
const MARUNOUCHI_ROTATED_FRAME_EXCLUSION = {
  minX: -420,
  maxX: 880,
  minZ: -920,
  maxZ: 960,
} as const;

/**
 * 厳密な垂直描画階層（GSI 航空写真 y=-0.005m < LOD1 < LOD2車道 < 縁線 < LOD2歩道 < LOD2中央分離帯 < 既存プロシージャル道路 +0.020..+0.050m）。
 */
export const PLATEAU_ROAD_LAYER_OFFSETS_M = {
  road_lod1: 0.004,
  carriageway: 0.008,
  intersection: 0.008,
  edge_line: 0.012,
  sidewalk: 0.014,
  island: 0.018,
} as const;

export type PlateauRoadCategory =
  | "road_lod1"
  | "carriageway"
  | "intersection"
  | "sidewalk"
  | "island";

export interface PlateauRoadFeatureRecord {
  readonly category: PlateauRoadCategory;
  readonly wardCode: string;
  readonly label: string | null;
  readonly tranClass: string | null;
  readonly tranFunction: string | null;
  readonly sectionType: string | null;
  readonly centerX: number;
  readonly centerZ: number;
  readonly minX: number;
  readonly maxX: number;
  readonly minZ: number;
  readonly maxZ: number;
  readonly outerLocal: ReadonlyArray<readonly [number, number]>;
  readonly holesLocal: ReadonlyArray<ReadonlyArray<readonly [number, number]>>;
}

export interface PlateauRoadQueryResult {
  readonly category: PlateauRoadCategory;
  readonly wardCode: string;
  readonly label: string | null;
  readonly tranFunction: string | null;
  readonly sectionType: string | null;
}

export interface PlateauRoadTileMaterials {
  readonly roadLod1Mat: THREE.MeshStandardMaterial;
  readonly carriagewayMat: THREE.MeshStandardMaterial;
  readonly intersectionMat: THREE.MeshStandardMaterial;
  readonly sidewalkMat: THREE.MeshStandardMaterial;
  readonly islandMat: THREE.MeshStandardMaterial;
  readonly edgeLineMat: THREE.LineBasicMaterial;
}

export interface PlateauRoadTileBuildResult {
  readonly group: THREE.Group;
  readonly features: PlateauRoadFeatureRecord[];
  readonly triangleCount: number;
  readonly hasLod2: boolean;
}

export interface PlateauRoadNetworkStats {
  readonly enabled: boolean;
  readonly activeTiles: number;
  readonly inFlightDownloads: number;
  readonly failedRequests: number;
  readonly totalFeatures: number;
  readonly totalTriangles: number;
  readonly lod2CoverageTiles: number;
  readonly lod1OnlyTiles: number;
}

export interface PlateauRoadNetworkUpdateOptions {
  readonly velocityX?: number;
  readonly velocityZ?: number;
  readonly headingAngleRad?: number;
  readonly speedKmh?: number;
  readonly forceScan?: boolean;
}

export interface PlateauRoadNetworkStreamerOptions {
  readonly enabled?: boolean;
  readonly quality?: GraphicsQuality;
  readonly sampleGroundY?: (x: number, z: number) => number;
  readonly maxConcurrentDownloads?: number;
  readonly networkEnabled?: boolean;
  readonly resolveNearestWards?: (
    lat: number,
    lon: number,
    maxCount: number,
  ) => PlateauWardTilesetEntry[];
}

interface LoadedRoadTileEntry {
  readonly key: string;
  readonly wardCode: string;
  readonly zoom: number;
  readonly tx: number;
  readonly ty: number;
  readonly centerX: number;
  readonly centerZ: number;
  readonly group: THREE.Group;
  readonly features: PlateauRoadFeatureRecord[];
  readonly triangleCount: number;
  readonly hasLod2: boolean;
  lastUsedMs: number;
}

function asString(value: MvtPropertyValue | undefined): string | null {
  if (typeof value !== "string") {
    return null;
  }
  const trimmed = value.trim();
  if (trimmed.length === 0 || trimmed === "Null" || trimmed === "-") {
    return null;
  }
  return trimmed;
}

function applyPlateauRoadSurfaceVariationShader(
  mat: THREE.MeshStandardMaterial,
  detailTex: THREE.Texture,
  detailLevelUniform: { value: number },
  isAsphalt: boolean,
): void {
  mat.userData.hasPlateauRoadSurfaceVariation = true;
  mat.userData.plateauRoadDetailTex = detailTex;
  mat.customProgramCacheKey = () =>
    isAsphalt ? "plateau-mvt-road-asphalt-var-v1" : "plateau-mvt-road-paving-var-v1";
  mat.onBeforeCompile = (shader) => {
    shader.uniforms.uPlateauRoadDetail2D = { value: detailTex };
    shader.uniforms.uPlateauRoadDetailLevel = detailLevelUniform;
    shader.uniforms.uPlateauRoadIsAsphalt = { value: isAsphalt ? 1.0 : 0.0 };

    shader.vertexShader = shader.vertexShader
      .replace(
        "#include <common>",
        `#include <common>
varying vec3 vPlateauRoadWorldPos;`,
      )
      .replace(
        "#include <worldpos_vertex>",
        `#include <worldpos_vertex>
vPlateauRoadWorldPos = (modelMatrix * vec4(transformed, 1.0)).xyz;`,
      );

    shader.fragmentShader = shader.fragmentShader
      .replace(
        "#include <common>",
        `#include <common>
uniform sampler2D uPlateauRoadDetail2D;
uniform float uPlateauRoadDetailLevel;
uniform float uPlateauRoadIsAsphalt;
varying vec3 vPlateauRoadWorldPos;

vec2 mvtRoadHash2D(vec2 p) {
  vec3 p3 = fract(vec3(p.xyx) * vec3(0.1031, 0.1030, 0.0973));
  p3 += dot(p3, p3.yzx + 33.33);
  return fract((p3.xx + p3.yz) * p3.zy);
}

float mvtRoadNoise2D(vec2 p) {
  vec2 i = floor(p);
  vec2 f = fract(p);
  vec2 u = f * f * (3.0 - 2.0 * f);
  float n00 = dot(mvtRoadHash2D(i) - 0.5, f);
  float n10 = dot(mvtRoadHash2D(i + vec2(1.0, 0.0)) - 0.5, f - vec2(1.0, 0.0));
  float n01 = dot(mvtRoadHash2D(i + vec2(0.0, 1.0)) - 0.5, f - vec2(0.0, 1.0));
  float n11 = dot(mvtRoadHash2D(i + vec2(1.0, 1.0)) - 0.5, f - vec2(1.0, 1.0));
  return 0.5 + 0.5 * mix(mix(n00, n10, u.x), mix(n01, n11, u.x), u.y);
}`,
      )
      .replace(
        "#include <color_fragment>",
        `#include <color_fragment>
float mvtCamDist = length(cameraPosition - vPlateauRoadWorldPos);
vec2 mvtRotLong = vec2(
  vPlateauRoadWorldPos.x * 0.9205 - vPlateauRoadWorldPos.z * 0.3907,
  vPlateauRoadWorldPos.x * 0.3907 + vPlateauRoadWorldPos.z * 0.9205
);
float mvtMacroLong = mvtRoadNoise2D(mvtRotLong * 0.0195 + vec2(2.7, -5.1));
float mvtMacroMid = mvtRoadNoise2D(vPlateauRoadWorldPos.xz * 0.048 + vec2(-6.3, 4.9));
float mvtMacroSigned = (clamp(mvtMacroLong * 0.62 + mvtMacroMid * 0.38, 0.0, 1.0) - 0.5) * 2.0;
diffuseColor.rgb *= 1.0 + mvtMacroSigned * 0.15;
float mvtRoughDelta = -mvtMacroSigned * 0.12;
if (uPlateauRoadDetailLevel >= 0.5 && mvtCamDist < 90.0) {
  float mvtDetailFade = (1.0 - smoothstep(32.0, 90.0, mvtCamDist)) * clamp(uPlateauRoadDetailLevel * 0.5, 0.0, 1.0);
  vec2 mvtDetailUv = (uPlateauRoadIsAsphalt > 0.5)
    ? vec2(vPlateauRoadWorldPos.x * 0.42 - vPlateauRoadWorldPos.z * 0.16, vPlateauRoadWorldPos.x * 0.16 + vPlateauRoadWorldPos.z * 0.42)
    : vec2(vPlateauRoadWorldPos.x * 0.28 + vPlateauRoadWorldPos.z * 0.14, -vPlateauRoadWorldPos.x * 0.14 + vPlateauRoadWorldPos.z * 0.28);
  vec4 mvtDetailTex = texture2D(uPlateauRoadDetail2D, mvtDetailUv);
  float mvtGrain = (uPlateauRoadIsAsphalt > 0.5) ? mvtDetailTex.r : mvtDetailTex.g;
  diffuseColor.rgb *= mix(1.0, mix(0.90, 1.10, mvtGrain), mvtDetailFade);
  if (uPlateauRoadIsAsphalt > 0.5) {
    float mvtTar = smoothstep(0.36, 0.78, mvtDetailTex.g) * mvtDetailFade;
    diffuseColor.rgb = mix(diffuseColor.rgb, vec3(0.024, 0.027, 0.034), mvtTar * 0.48);
    mvtRoughDelta -= mvtTar * 0.22;
  }
  mvtRoughDelta += (mvtDetailTex.a - 0.5) * 0.14 * mvtDetailFade;
}`,
      )
      .replace(
        "#include <roughnessmap_fragment>",
        `#include <roughnessmap_fragment>
roughnessFactor = clamp(roughnessFactor + mvtRoughDelta, 0.18, 0.96);`,
      );
  };
  mat.needsUpdate = true;
}

function createSharedRoadMaterials(
  detailLevelUniform: { value: number } = { value: 2.0 },
): PlateauRoadTileMaterials {
  const asphaltDetailTex = Procedural3DTextureGenerator.getSharedRoadDetail2DTexture();
  const pavingDetailTex = Procedural3DTextureGenerator.getSharedPavingVariation2DTexture();

  const roadLod1Mat = new THREE.MeshStandardMaterial({
    name: "PlateauRoadLod1Asphalt",
    color: 0x2d323a,
    roughness: 0.9,
    metalness: 0.04,
    polygonOffset: true,
    polygonOffsetFactor: 1.6,
    polygonOffsetUnits: 1.6,
  });
  applyPlateauRoadSurfaceVariationShader(roadLod1Mat, asphaltDetailTex, detailLevelUniform, true);
  const carriagewayMat = new THREE.MeshStandardMaterial({
    name: "PlateauRoadLod2Carriageway",
    color: 0x262a31,
    roughness: 0.88,
    metalness: 0.05,
    polygonOffset: true,
    polygonOffsetFactor: 1.3,
    polygonOffsetUnits: 1.3,
  });
  applyPlateauRoadSurfaceVariationShader(
    carriagewayMat,
    asphaltDetailTex,
    detailLevelUniform,
    true,
  );
  const intersectionMat = new THREE.MeshStandardMaterial({
    name: "PlateauRoadLod2Intersection",
    color: 0x2a2f37,
    roughness: 0.88,
    metalness: 0.05,
    polygonOffset: true,
    polygonOffsetFactor: 1.3,
    polygonOffsetUnits: 1.3,
  });
  applyPlateauRoadSurfaceVariationShader(
    intersectionMat,
    asphaltDetailTex,
    detailLevelUniform,
    true,
  );
  const sidewalkMat = new THREE.MeshStandardMaterial({
    name: "PlateauRoadLod2Sidewalk",
    color: 0x9aa2ab,
    roughness: 0.84,
    metalness: 0.02,
    polygonOffset: true,
    polygonOffsetFactor: 1.0,
    polygonOffsetUnits: 1.0,
  });
  applyPlateauRoadSurfaceVariationShader(sidewalkMat, pavingDetailTex, detailLevelUniform, false);
  const islandMat = new THREE.MeshStandardMaterial({
    name: "PlateauRoadLod2Island",
    color: 0xb6bec6,
    roughness: 0.8,
    metalness: 0.04,
    polygonOffset: true,
    polygonOffsetFactor: 0.9,
    polygonOffsetUnits: 0.9,
  });
  applyPlateauRoadSurfaceVariationShader(islandMat, pavingDetailTex, detailLevelUniform, false);
  const edgeLineMat = new THREE.LineBasicMaterial({
    color: 0xd0d7e2,
    transparent: true,
    opacity: 0.34,
    depthWrite: false,
  });
  return {
    roadLod1Mat,
    carriagewayMat,
    intersectionMat,
    sidewalkMat,
    islandMat,
    edgeLineMat,
  };
}

function disposeRoadMaterials(mats: PlateauRoadTileMaterials): void {
  mats.roadLod1Mat.dispose();
  mats.carriagewayMat.dispose();
  mats.intersectionMat.dispose();
  mats.sidewalkMat.dispose();
  mats.islandMat.dispose();
  mats.edgeLineMat.dispose();
}

function isBoxInsideMarunouchiExclusion(
  minX: number,
  maxX: number,
  minZ: number,
  maxZ: number,
): boolean {
  return (
    minX >= MARUNOUCHI_ROTATED_FRAME_EXCLUSION.minX &&
    maxX <= MARUNOUCHI_ROTATED_FRAME_EXCLUSION.maxX &&
    minZ >= MARUNOUCHI_ROTATED_FRAME_EXCLUSION.minZ &&
    maxZ <= MARUNOUCHI_ROTATED_FRAME_EXCLUSION.maxZ
  );
}

function intersectsSlopeTerrain(minX: number, maxX: number, minZ: number, maxZ: number): boolean {
  const hitsShibuya =
    maxX >= SHIBUYA_TERRAIN_BOUNDS.minX &&
    minX <= SHIBUYA_TERRAIN_BOUNDS.maxX &&
    maxZ >= SHIBUYA_TERRAIN_BOUNDS.minZ &&
    minZ <= SHIBUYA_TERRAIN_BOUNDS.maxZ;
  if (hitsShibuya) {
    return true;
  }
  return (
    maxX >= ENOSHIMA_TERRAIN_BOUNDS.xMin &&
    minX <= ENOSHIMA_TERRAIN_BOUNDS.xMax &&
    maxZ >= ENOSHIMA_TERRAIN_BOUNDS.zMin &&
    minZ <= ENOSHIMA_TERRAIN_BOUNDS.zMax
  );
}

function overlapsEnoshimaHeroExclusion(
  minX: number,
  maxX: number,
  minZ: number,
  maxZ: number,
): boolean {
  return (
    maxX >= ENOSHIMA_HERO_EXCLUSION_BOX.minX &&
    minX <= ENOSHIMA_HERO_EXCLUSION_BOX.maxX &&
    maxZ >= ENOSHIMA_HERO_EXCLUSION_BOX.minZ &&
    minZ <= ENOSHIMA_HERO_EXCLUSION_BOX.maxZ
  );
}

function cleanLocalRing(
  ring: ReadonlyArray<readonly [number, number]>,
  shouldSubdivide: boolean,
): Array<[number, number]> {
  const deduped: Array<[number, number]> = [];
  for (let i = 0; i < ring.length; i++) {
    const pt = ring[i];
    if (!Number.isFinite(pt[0]) || !Number.isFinite(pt[1])) {
      continue;
    }
    const prev = deduped[deduped.length - 1];
    if (prev) {
      const dx = pt[0] - prev[0];
      const dz = pt[1] - prev[1];
      if (dx * dx + dz * dz < MIN_POINT_SPACING_SQ) {
        continue;
      }
    }
    deduped.push([pt[0], pt[1]]);
  }
  if (deduped.length >= 2) {
    const first = deduped[0];
    const last = deduped[deduped.length - 1];
    const dx = first[0] - last[0];
    const dz = first[1] - last[1];
    if (dx * dx + dz * dz < MIN_POINT_SPACING_SQ) {
      deduped.pop();
    }
  }
  if (deduped.length < 3 || !shouldSubdivide) {
    return deduped;
  }

  // 渋谷盆地斜面で長大な辺が地形を貫通・浮上するのを防ぐため 14m 間隔で細分化する。
  const subdivided: Array<[number, number]> = [];
  for (let i = 0; i < deduped.length; i++) {
    const a = deduped[i];
    const b = deduped[(i + 1) % deduped.length];
    subdivided.push(a);
    const len = Math.hypot(b[0] - a[0], b[1] - a[1]);
    if (len > SHIBUYA_EDGE_SUBDIVIDE_M) {
      const segs = Math.min(24, Math.ceil(len / SHIBUYA_EDGE_SUBDIVIDE_M));
      for (let s = 1; s < segs; s++) {
        const t = s / segs;
        subdivided.push([a[0] + (b[0] - a[0]) * t, a[1] + (b[1] - a[1]) * t]);
      }
    }
  }
  return subdivided;
}

function pointInLocalRing(
  x: number,
  z: number,
  ring: ReadonlyArray<readonly [number, number]>,
): boolean {
  let inside = false;
  for (let i = 0, j = ring.length - 1; i < ring.length; j = i++) {
    const xi = ring[i][0];
    const zi = ring[i][1];
    const xj = ring[j][0];
    const zj = ring[j][1];
    const crossesZ = zi > z !== zj > z;
    if (!crossesZ) {
      continue;
    }
    const intersectX = ((xj - xi) * (z - zi)) / (zj - zi) + xi;
    if (x < intersectX) {
      inside = !inside;
    }
  }
  return inside;
}

function distSqToRingEdge(
  x: number,
  z: number,
  ring: ReadonlyArray<readonly [number, number]>,
): number {
  let minDistSq = Number.POSITIVE_INFINITY;
  for (let i = 0; i < ring.length; i++) {
    const a = ring[i];
    const b = ring[(i + 1) % ring.length];
    const dx = b[0] - a[0];
    const dz = b[1] - a[1];
    const lenSq = dx * dx + dz * dz;
    const t =
      lenSq > 1e-6 ? Math.max(0, Math.min(1, ((x - a[0]) * dx + (z - a[1]) * dz) / lenSq)) : 0;
    const px = a[0] + dx * t;
    const pz = a[1] + dz * t;
    const dSq = (x - px) * (x - px) + (z - pz) * (z - pz);
    if (dSq < minDistSq) {
      minDistSq = dSq;
    }
  }
  return minDistSq;
}

interface CategoryGeometryAccumulator {
  positions: number[];
  uvs: number[];
  triangles: number;
}

function createAccumulator(): CategoryGeometryAccumulator {
  return { positions: [], uvs: [], triangles: 0 };
}

function appendPolygonToAccumulator(
  acc: CategoryGeometryAccumulator,
  edgeLinePositions: number[] | null,
  outer: Array<[number, number]>,
  holes: Array<Array<[number, number]>>,
  yOffset: number,
  sampleGroundY: (x: number, z: number) => number,
): boolean {
  const contourVec = outer.map(([x, z]) => new THREE.Vector2(x, z));
  const holeVecs = holes
    .filter((h) => h.length >= 3)
    .map((h) => h.map(([x, z]) => new THREE.Vector2(x, z)));

  let tris: number[][];
  try {
    tris = THREE.ShapeUtils.triangulateShape(contourVec, holeVecs);
  } catch {
    return false;
  }
  if (tris.length === 0) {
    return false;
  }

  const allPts: Array<[number, number]> = [...outer];
  for (let h = 0; h < holes.length; h++) {
    if (holes[h].length < 3) {
      continue;
    }
    for (let k = 0; k < holes[h].length; k++) {
      allPts.push(holes[h][k]);
    }
  }

  const sampledY = new Float32Array(allPts.length);
  for (let i = 0; i < allPts.length; i++) {
    const gy = sampleGroundY(allPts[i][0], allPts[i][1]);
    sampledY[i] = (Number.isFinite(gy) ? gy : 0) + yOffset;
  }

  for (let t = 0; t < tris.length; t++) {
    const tri = tris[t];
    const ia = tri[0];
    let ib = tri[1];
    let ic = tri[2];
    const a = allPts[ia];
    const b = allPts[ib];
    const c = allPts[ic];
    if (!a || !b || !c) {
      continue;
    }
    // 3D (x, y, z) における (b - a) x (c - a) の Y 成分が正になるよう巻き順を +Y 上向きに揃える。
    const crossY = (b[1] - a[1]) * (c[0] - a[0]) - (b[0] - a[0]) * (c[1] - a[1]);
    if (crossY < 0) {
      const tmp = ib;
      ib = ic;
      ic = tmp;
    } else if (Math.abs(crossY) < 1e-6) {
      continue;
    }

    const p0 = allPts[ia];
    const p1 = allPts[ib];
    const p2 = allPts[ic];
    acc.positions.push(
      p0[0],
      sampledY[ia],
      p0[1],
      p1[0],
      sampledY[ib],
      p1[1],
      p2[0],
      sampledY[ic],
      p2[1],
    );
    acc.uvs.push(
      p0[0] * 0.08,
      p0[1] * 0.08,
      p1[0] * 0.08,
      p1[1] * 0.08,
      p2[0] * 0.08,
      p2[1] * 0.08,
    );
    acc.triangles += 1;
  }

  if (edgeLinePositions) {
    const edgeYOffset = PLATEAU_ROAD_LAYER_OFFSETS_M.edge_line;
    for (let i = 0; i < outer.length; i++) {
      const a = outer[i];
      const b = outer[(i + 1) % outer.length];
      if (Math.hypot(b[0] - a[0], b[1] - a[1]) < 0.4) {
        continue;
      }
      const ga = sampleGroundY(a[0], a[1]);
      const gb = sampleGroundY(b[0], b[1]);
      edgeLinePositions.push(
        a[0],
        (Number.isFinite(ga) ? ga : 0) + edgeYOffset,
        a[1],
        b[0],
        (Number.isFinite(gb) ? gb : 0) + edgeYOffset,
        b[1],
      );
    }
  }
  return true;
}

function finalizeCategoryMesh(
  name: string,
  acc: CategoryGeometryAccumulator,
  material: THREE.MeshStandardMaterial,
  renderOrder: number,
): THREE.Mesh | null {
  if (acc.triangles === 0 || acc.positions.length === 0) {
    return null;
  }
  const geo = new THREE.BufferGeometry();
  geo.setAttribute("position", new THREE.Float32BufferAttribute(acc.positions, 3));
  geo.setAttribute("uv", new THREE.Float32BufferAttribute(acc.uvs, 2));
  geo.computeVertexNormals();
  geo.computeBoundingSphere();

  const mesh = new THREE.Mesh(geo, material);
  mesh.name = name;
  mesh.userData.isRoadInfrastructure = true;
  mesh.userData.isPlateauRoadMesh = true;
  mesh.receiveShadow = true;
  mesh.castShadow = false;
  mesh.renderOrder = renderOrder;
  return mesh;
}

function resolveLod2Category(layerName: string, tranFunction: string | null): PlateauRoadCategory {
  if (layerName === "AuxiliaryTrafficArea" || tranFunction?.includes("島")) {
    return "island";
  }
  if (tranFunction?.includes("歩道")) {
    return "sidewalk";
  }
  if (tranFunction?.includes("交差")) {
    return "intersection";
  }
  return "carriageway";
}

function projectMvtRingToLocal(
  ring: ReadonlyArray<readonly [number, number]>,
  extent: number,
  zoom: number,
  tx: number,
  ty: number,
): Array<[number, number]> {
  const out: Array<[number, number]> = [];
  for (let i = 0; i < ring.length; i++) {
    const wgs = mvtCoordToWgs84(ring[i][0], ring[i][1], extent, zoom, tx, ty);
    const local = wgs84ToLocal(wgs.lat, wgs.lon);
    out.push([local.x, local.z]);
  }
  return out;
}

function computeLocalBounds(ring: ReadonlyArray<readonly [number, number]>): {
  minX: number;
  maxX: number;
  minZ: number;
  maxZ: number;
} {
  let minX = Number.POSITIVE_INFINITY;
  let maxX = Number.NEGATIVE_INFINITY;
  let minZ = Number.POSITIVE_INFINITY;
  let maxZ = Number.NEGATIVE_INFINITY;
  for (let i = 0; i < ring.length; i++) {
    const x = ring[i][0];
    const z = ring[i][1];
    if (x < minX) minX = x;
    if (x > maxX) maxX = x;
    if (z < minZ) minZ = z;
    if (z > maxZ) maxZ = z;
  }
  return { minX, maxX, minZ, maxZ };
}

/**
 * デコード済み PLATEAU `tran` MVT タイル（LOD1 / LOD2）から、
 * 3D PBR 道路メッシュ群・縁線・空間クエリ用レコードを構築する純粋ビルダー。
 */
export function buildPlateauRoadTileMeshes(
  tile: DecodedMvtTile,
  zoom: number,
  tx: number,
  ty: number,
  kind: "lod1" | "lod2",
  options: {
    readonly wardCode?: string;
    readonly sampleGroundY: (x: number, z: number) => number;
    readonly materials?: PlateauRoadTileMaterials;
  },
): PlateauRoadTileBuildResult {
  const wardCode = options.wardCode ?? "unknown";
  const ownsMaterials = !options.materials;
  const mats = options.materials ?? createSharedRoadMaterials();

  const group = new THREE.Group();
  group.name = `PlateauRoadTile_${wardCode}_${kind}_${zoom}_${tx}_${ty}`;
  group.userData.isRoadInfrastructure = true;
  group.userData.isPlateauRoadTile = true;
  group.userData.ownsSharedMaterials = ownsMaterials;

  const accumulators: Record<PlateauRoadCategory, CategoryGeometryAccumulator> = {
    road_lod1: createAccumulator(),
    carriageway: createAccumulator(),
    intersection: createAccumulator(),
    sidewalk: createAccumulator(),
    island: createAccumulator(),
  };
  const edgeLinePositions: number[] = [];
  const features: PlateauRoadFeatureRecord[] = [];
  let hasLod2 = false;

  for (let l = 0; l < tile.layers.length; l++) {
    const layer = tile.layers[l];
    const isLod1Target = kind === "lod1" && layer.name === "Road";
    const isLod2Target =
      kind === "lod2" && (layer.name === "TrafficArea" || layer.name === "AuxiliaryTrafficArea");
    if (!isLod1Target && !isLod2Target) {
      continue;
    }

    for (let f = 0; f < layer.features.length; f++) {
      const feat = layer.features[f];
      if (feat.type !== "polygon" || feat.rings.length === 0) {
        continue;
      }
      const tranFunction = asString(feat.properties.tran_function);
      const tranClass = asString(feat.properties.tran_class);
      const sectionType = asString(feat.properties.uro_RoadStructureAttribute_uro_sectionType);
      const label = asString(feat.properties.gml_name);
      const category: PlateauRoadCategory =
        kind === "lod1" ? "road_lod1" : resolveLod2Category(layer.name, tranFunction);
      if (kind === "lod2") {
        hasLod2 = true;
      }

      const groupedPolys = splitMvtPolygonRings(feat.rings);
      for (let p = 0; p < groupedPolys.length; p++) {
        const poly = groupedPolys[p];
        const rawOuter = projectMvtRingToLocal(poly.outer, layer.extent, zoom, tx, ty);
        const rawBounds = computeLocalBounds(rawOuter);
        const isInMarunouchi = isBoxInsideMarunouchiExclusion(
          rawBounds.minX,
          rawBounds.maxX,
          rawBounds.minZ,
          rawBounds.maxZ,
        );
        const isInEnoshimaHero = overlapsEnoshimaHeroExclusion(
          rawBounds.minX,
          rawBounds.maxX,
          rawBounds.minZ,
          rawBounds.maxZ,
        );
        if (isInMarunouchi || isInEnoshimaHero) {
          continue;
        }
        const shouldSubdivide = intersectsSlopeTerrain(
          rawBounds.minX,
          rawBounds.maxX,
          rawBounds.minZ,
          rawBounds.maxZ,
        );
        const outer = cleanLocalRing(rawOuter, shouldSubdivide);
        if (outer.length < 3) {
          continue;
        }
        const holes: Array<Array<[number, number]>> = [];
        for (let h = 0; h < poly.holes.length; h++) {
          const rawHole = projectMvtRingToLocal(poly.holes[h], layer.extent, zoom, tx, ty);
          const cleanedHole = cleanLocalRing(rawHole, shouldSubdivide);
          if (cleanedHole.length >= 3) {
            holes.push(cleanedHole);
          }
        }

        const wantEdgeLines = category === "road_lod1" || category === "carriageway";
        const appended = appendPolygonToAccumulator(
          accumulators[category],
          wantEdgeLines ? edgeLinePositions : null,
          outer,
          holes,
          PLATEAU_ROAD_LAYER_OFFSETS_M[category],
          options.sampleGroundY,
        );
        if (!appended) {
          continue;
        }

        features.push({
          category,
          wardCode,
          label,
          tranClass,
          tranFunction,
          sectionType,
          centerX: (rawBounds.minX + rawBounds.maxX) * 0.5,
          centerZ: (rawBounds.minZ + rawBounds.maxZ) * 0.5,
          minX: rawBounds.minX,
          maxX: rawBounds.maxX,
          minZ: rawBounds.minZ,
          maxZ: rawBounds.maxZ,
          outerLocal: outer,
          holesLocal: holes,
        });
      }
    }
  }

  const meshConfigs: Array<{
    category: PlateauRoadCategory;
    mat: THREE.MeshStandardMaterial;
    renderOrder: number;
  }> = [
    { category: "road_lod1", mat: mats.roadLod1Mat, renderOrder: 1 },
    { category: "carriageway", mat: mats.carriagewayMat, renderOrder: 2 },
    { category: "intersection", mat: mats.intersectionMat, renderOrder: 2 },
    { category: "sidewalk", mat: mats.sidewalkMat, renderOrder: 3 },
    { category: "island", mat: mats.islandMat, renderOrder: 4 },
  ];

  let triangleCount = 0;
  for (let i = 0; i < meshConfigs.length; i++) {
    const cfg = meshConfigs[i];
    const acc = accumulators[cfg.category];
    const mesh = finalizeCategoryMesh(
      `PlateauRoad_${kind}_${cfg.category}_${tx}_${ty}`,
      acc,
      cfg.mat,
      cfg.renderOrder,
    );
    if (mesh) {
      group.add(mesh);
      triangleCount += acc.triangles;
    }
  }

  if (edgeLinePositions.length > 0) {
    const lineGeo = new THREE.BufferGeometry();
    lineGeo.setAttribute("position", new THREE.Float32BufferAttribute(edgeLinePositions, 3));
    const lines = new THREE.LineSegments(lineGeo, mats.edgeLineMat);
    lines.name = `PlateauRoad_${kind}_edge_lines_${tx}_${ty}`;
    lines.userData.isRoadInfrastructure = true;
    lines.renderOrder = 3;
    group.add(lines);
  }

  return { group, features, triangleCount, hasLod2 };
}

function defaultResolveNearestWards(
  lat: number,
  lon: number,
  maxCount: number,
): PlateauWardTilesetEntry[] {
  // 全 25 自治体（東京23区・鎌倉市・藤沢市）カタログから中心距離の近い順に選出する。
  const catalog = getUrbanOpenData().plateau3dTilesCatalog;
  if (catalog.length === 0) {
    return [];
  }
  const localPt = wgs84ToLocal(lat, lon);
  const inEnoshima =
    localPt.x >= ENOSHIMA_TERRAIN_BOUNDS.xMin &&
    localPt.x <= ENOSHIMA_TERRAIN_BOUNDS.xMax &&
    localPt.z >= ENOSHIMA_TERRAIN_BOUNDS.zMin &&
    localPt.z <= ENOSHIMA_TERRAIN_BOUNDS.zMax;

  return catalog
    .filter((w) => {
      if (!w.tranLod1MvtUrl && !w.tranLod2MvtUrl) {
        return false;
      }
      if (inEnoshima && isOutsideEnoshimaMunicipalityLon(w.wardCode, lon, lon)) {
        return false;
      }
      return true;
    })
    .map((ward) => {
      const center = WARD_APPROX_CENTERS[ward.wardCode];
      const dist = center ? Math.hypot(center.lat - lat, (center.lon - lon) * 0.81) : 99;
      return { ward, dist };
    })
    .sort((a, b) => a.dist - b.dist)
    .slice(0, maxCount)
    .map((item) => item.ward);
}

/**
 * 東京 23 区・鎌倉市・藤沢市全域の Project PLATEAU `tran` MVT（LOD1 全細街路＋LOD2 車道/交差部/歩道/島）を
 * 進行方向先読み付きでリアルタイムに 3D PBR 道路メッシュへ変換・ストリーミングするエンジン。
 */
export class PlateauRoadNetworkStreamer {
  public readonly group = new THREE.Group();

  private enabled: boolean;
  private quality: GraphicsQuality;
  private readonly sampleGroundY: (x: number, z: number) => number;
  private readonly maxConcurrentDownloads: number;
  private readonly networkEnabled: boolean;
  private readonly resolveNearestWards: (
    lat: number,
    lon: number,
    maxCount: number,
  ) => PlateauWardTilesetEntry[];
  private readonly detailLevelUniform = { value: 2.0 };
  private readonly materials: PlateauRoadTileMaterials;

  private readonly loadedTiles = new Map<string, LoadedRoadTileEntry>();
  private readonly loadingKeys = new Set<string>();
  private readonly emptyKeys = new Set<string>();
  private inFlightCount = 0;
  private failedRequests = 0;
  private lastScanMs = 0;
  private disposed = false;

  constructor(options: PlateauRoadNetworkStreamerOptions = {}) {
    this.group.name = "PlateauRoadNetworkStreamerRoot";
    this.group.userData.isRoadInfrastructure = true;
    this.enabled = options.enabled ?? true;
    this.group.visible = this.enabled;
    this.quality = options.quality ?? "high";
    this.sampleGroundY = options.sampleGroundY ?? ((x, z) => sampleWorldGroundY(x, z));
    this.maxConcurrentDownloads = options.maxConcurrentDownloads ?? 4;
    this.resolveNearestWards = options.resolveNearestWards ?? defaultResolveNearestWards;
    const isBrowserOnline =
      typeof window !== "undefined" &&
      typeof fetch === "function" &&
      !(typeof navigator !== "undefined" && navigator.onLine === false);
    this.networkEnabled = options.networkEnabled ?? isBrowserOnline;
    this.detailLevelUniform.value =
      this.quality === "low" ? 0.0 : this.quality === "medium" ? 1.0 : 2.0;
    this.materials = createSharedRoadMaterials(this.detailLevelUniform);
  }

  public isEnabled(): boolean {
    return this.enabled;
  }

  public setEnabled(enabled: boolean): void {
    if (this.enabled === enabled) {
      return;
    }
    this.enabled = enabled;
    this.group.visible = enabled;
    this.lastScanMs = 0;
    logger.info("plateauRoads", "enabled_changed", "PLATEAU 全道路 MVT ストリーミング切替", {
      enabled,
    });
  }

  public setGraphicsQuality(quality: GraphicsQuality): void {
    this.quality = quality;
    this.detailLevelUniform.value = quality === "low" ? 0.0 : quality === "medium" ? 1.0 : 2.0;
    this.enforceLruBudget();
    this.lastScanMs = 0;
  }

  /**
   * 天候システムの路面濡れ率 (0..1) を道路 PBR マテリアルへ同期する（PR6 実測係数準拠）。
   * - albedo: 濡れで 40% 暗化（×0.60、目安 30〜50%）
   * - roughness: 湿り車道 0.36 / LOD1 0.40 / 歩道 0.44（目安 0.30〜0.50）
   * - metalness: 誘電体水膜として乾燥時の値を維持（非物理な金属化を避ける）
   */
  public setRainWetness(wetness: number): void {
    const w = Math.max(0, Math.min(1, wetness));
    const coeffs = WET_ROAD_PBR_COEFFICIENTS.plateauRoad;
    const roadAlbedoScale = THREE.MathUtils.lerp(1.0, coeffs.wetAlbedoMultiplier, w);
    const sidewalkAlbedoScale = THREE.MathUtils.lerp(1.0, 0.65, w);

    this.materials.roadLod1Mat.roughness = THREE.MathUtils.lerp(0.9, coeffs.lod1WetRoughness, w);
    this.materials.roadLod1Mat.metalness = 0.04;
    this.materials.roadLod1Mat.color.setHex(0x2d323a).multiplyScalar(roadAlbedoScale);

    this.materials.carriagewayMat.roughness = THREE.MathUtils.lerp(
      0.88,
      coeffs.carriagewayWetRoughness,
      w,
    );
    this.materials.carriagewayMat.metalness = 0.05;
    this.materials.carriagewayMat.color.setHex(0x262a31).multiplyScalar(roadAlbedoScale);

    this.materials.intersectionMat.roughness = THREE.MathUtils.lerp(
      0.88,
      coeffs.carriagewayWetRoughness,
      w,
    );
    this.materials.intersectionMat.metalness = 0.05;
    this.materials.intersectionMat.color.setHex(0x2a2f37).multiplyScalar(roadAlbedoScale);

    this.materials.sidewalkMat.roughness = THREE.MathUtils.lerp(
      0.84,
      coeffs.sidewalkWetRoughness,
      w,
    );
    this.materials.sidewalkMat.color.setHex(0x9aa2ab).multiplyScalar(sidewalkAlbedoScale);

    this.materials.islandMat.roughness = THREE.MathUtils.lerp(0.8, coeffs.islandWetRoughness, w);
    this.materials.islandMat.color.setHex(0xb6bec6).multiplyScalar(sidewalkAlbedoScale);
  }

  /**
   * テスト・オフライン事前読込・初期化向けに、指定タイルのデコード済み MVT を直接登録する。
   */
  public ingestDecodedTilePair(params: {
    wardCode: string;
    zoom: number;
    tx: number;
    ty: number;
    lod1Tile?: DecodedMvtTile | null;
    lod2Tile?: DecodedMvtTile | null;
  }): PlateauRoadFeatureRecord[] {
    const key = `${params.wardCode}:${params.zoom}/${params.tx}/${params.ty}`;
    const existing = this.loadedTiles.get(key);
    if (existing) {
      this.group.remove(existing.group);
      this.disposeTileGroup(existing.group);
      this.loadedTiles.delete(key);
    }

    const tileGroup = new THREE.Group();
    tileGroup.name = `PlateauRoadPair_${key}`;
    tileGroup.userData.isRoadInfrastructure = true;
    const allFeatures: PlateauRoadFeatureRecord[] = [];
    let triangleCount = 0;
    let hasLod2 = false;

    if (params.lod1Tile) {
      const lod1Res = buildPlateauRoadTileMeshes(
        params.lod1Tile,
        params.zoom,
        params.tx,
        params.ty,
        "lod1",
        {
          wardCode: params.wardCode,
          sampleGroundY: this.sampleGroundY,
          materials: this.materials,
        },
      );
      if (lod1Res.triangleCount > 0) {
        tileGroup.add(lod1Res.group);
        allFeatures.push(...lod1Res.features);
        triangleCount += lod1Res.triangleCount;
      }
    }

    if (params.lod2Tile) {
      const lod2Res = buildPlateauRoadTileMeshes(
        params.lod2Tile,
        params.zoom,
        params.tx,
        params.ty,
        "lod2",
        {
          wardCode: params.wardCode,
          sampleGroundY: this.sampleGroundY,
          materials: this.materials,
        },
      );
      if (lod2Res.triangleCount > 0) {
        tileGroup.add(lod2Res.group);
        allFeatures.push(...lod2Res.features);
        triangleCount += lod2Res.triangleCount;
        hasLod2 = lod2Res.hasLod2;
      }
    }

    if (triangleCount === 0) {
      return [];
    }

    const centerWgs = mvtCoordToWgs84(2048, 2048, 4096, params.zoom, params.tx, params.ty);
    const centerLocal = wgs84ToLocal(centerWgs.lat, centerWgs.lon);
    const nowMs = typeof performance !== "undefined" ? performance.now() : Date.now();
    this.group.add(tileGroup);
    this.loadedTiles.set(key, {
      key,
      wardCode: params.wardCode,
      zoom: params.zoom,
      tx: params.tx,
      ty: params.ty,
      centerX: centerLocal.x,
      centerZ: centerLocal.z,
      group: tileGroup,
      features: allFeatures,
      triangleCount,
      hasLod2,
      lastUsedMs: nowMs,
    });
    this.enforceLruBudget();
    return allFeatures;
  }

  public prewarmAround(playerX: number, playerZ: number, headingAngleRad?: number): void {
    this.lastScanMs = 0;
    this.update(playerX, playerZ, { headingAngleRad, forceScan: true });
  }

  public update(
    playerX: number,
    playerZ: number,
    options: PlateauRoadNetworkUpdateOptions = {},
  ): void {
    const canUpdate = this.enabled && this.networkEnabled && !this.disposed;
    if (!canUpdate) {
      return;
    }
    const nowMs = typeof performance !== "undefined" ? performance.now() : Date.now();
    if (!options.forceScan && nowMs - this.lastScanMs < 450) {
      return;
    }
    this.lastScanMs = nowMs;

    const wgs = localToWgs84(playerX, playerZ);
    const wards = this.resolveNearestWards(wgs.lat, wgs.lon, 2);
    if (wards.length === 0) {
      return;
    }

    let dirX = options.velocityX ?? 0;
    let dirZ = options.velocityZ ?? 0;
    const speedMag = Math.hypot(dirX, dirZ);
    if (speedMag < 0.8 && options.headingAngleRad !== undefined) {
      dirX = Math.sin(options.headingAngleRad);
      dirZ = Math.cos(options.headingAngleRad);
    }
    const dirLen = Math.hypot(dirX, dirZ);
    const nx = dirLen > 1e-4 ? dirX / dirLen : 0;
    const nz = dirLen > 1e-4 ? dirZ / dirLen : 0;
    const speedKmh = options.speedKmh ?? speedMag * 3.6;
    const lookaheadM = Math.min(480, Math.max(120, speedKmh * 5.0));

    const gridRadius = this.quality === "low" ? 0 : 1;
    const baseCoord = latLonToTileCoord(wgs.lat, wgs.lon, PLATEAU_ROAD_ZOOM);

    interface TileCandidate {
      ward: PlateauWardTilesetEntry;
      tx: number;
      ty: number;
      key: string;
      priorityDist: number;
    }
    const candidates: TileCandidate[] = [];

    for (let wIdx = 0; wIdx < wards.length; wIdx++) {
      const ward = wards[wIdx];
      for (let dx = -gridRadius; dx <= gridRadius; dx++) {
        for (let dy = -gridRadius; dy <= gridRadius; dy++) {
          const tx = baseCoord.tx + dx;
          const ty = baseCoord.ty + dy;
          const key = `${ward.wardCode}:${PLATEAU_ROAD_ZOOM}/${tx}/${ty}`;
          const existing = this.loadedTiles.get(key);
          if (existing) {
            existing.lastUsedMs = nowMs;
            existing.group.visible = true;
            continue;
          }
          if (this.loadingKeys.has(key) || this.emptyKeys.has(key)) {
            continue;
          }
          const tileWgs = mvtCoordToWgs84(2048, 2048, 4096, PLATEAU_ROAD_ZOOM, tx, ty);
          const tileNw = mvtCoordToWgs84(0, 0, 4096, PLATEAU_ROAD_ZOOM, tx, ty);
          const tileSe = mvtCoordToWgs84(4096, 4096, 4096, PLATEAU_ROAD_ZOOM, tx, ty);
          const outsideMunicipality = isOutsideEnoshimaMunicipalityLon(
            ward.wardCode,
            tileNw.lon,
            tileSe.lon,
          );
          if (outsideMunicipality) {
            this.emptyKeys.add(key);
            continue;
          }
          const cornerA = wgs84ToLocal(tileNw.lat, tileNw.lon);
          const cornerB = wgs84ToLocal(tileSe.lat, tileSe.lon);
          const isOpenSeaTile = isEnoshimaBoxOpenSea(
            Math.min(cornerA.x, cornerB.x),
            Math.max(cornerA.x, cornerB.x),
            Math.min(cornerA.z, cornerB.z),
            Math.max(cornerA.z, cornerB.z),
          );
          if (isOpenSeaTile) {
            this.emptyKeys.add(key);
            continue;
          }
          const tileLocal = wgs84ToLocal(tileWgs.lat, tileWgs.lon);
          const predX = playerX + nx * lookaheadM;
          const predZ = playerZ + nz * lookaheadM;
          const radialDist = Math.hypot(tileLocal.x - playerX, tileLocal.z - playerZ);
          const predDist = Math.hypot(tileLocal.x - predX, tileLocal.z - predZ);
          candidates.push({
            ward,
            tx,
            ty,
            key,
            priorityDist: radialDist * 0.55 + predDist * 0.45 + wIdx * 180,
          });
        }
      }
    }

    candidates.sort((a, b) => a.priorityDist - b.priorityDist);
    for (let i = 0; i < candidates.length; i++) {
      if (this.inFlightCount >= this.maxConcurrentDownloads) {
        break;
      }
      const c = candidates[i];
      void this.fetchAndBuildTilePair(c.ward, c.tx, c.ty, c.key, nowMs);
    }

    this.enforceLruBudget();
  }

  private async fetchMvtOrNull(
    template: string | null,
    tx: number,
    ty: number,
    ignore404: boolean,
  ): Promise<DecodedMvtTile | null> {
    if (!template) {
      return null;
    }
    const url = template
      .replace("{z}", String(PLATEAU_ROAD_ZOOM))
      .replace("{x}", String(tx))
      .replace("{y}", String(ty));
    const res = await fetch(url);
    if (res.status === 404) {
      if (!ignore404) {
        this.failedRequests += 1;
      }
      return null;
    }
    if (!res.ok) {
      this.failedRequests += 1;
      return null;
    }
    const buf = await res.arrayBuffer();
    if (buf.byteLength === 0) {
      return null;
    }
    return decodeMvtTile(buf);
  }

  private async fetchAndBuildTilePair(
    ward: PlateauWardTilesetEntry,
    tx: number,
    ty: number,
    key: string,
    nowMs: number,
  ): Promise<void> {
    this.loadingKeys.add(key);
    this.inFlightCount += 1;
    try {
      // LOD2 MVT は幹線道路のない住宅街タイルで HTTP 404 を返すため正常扱いで LOD1 へフォールバックする。
      const [lod1Tile, lod2Tile] = await Promise.all([
        this.fetchMvtOrNull(ward.tranLod1MvtUrl, tx, ty, true),
        this.fetchMvtOrNull(ward.tranLod2MvtUrl, tx, ty, true),
      ]);
      if (this.disposed) {
        return;
      }
      const features = this.ingestDecodedTilePair({
        wardCode: ward.wardCode,
        zoom: PLATEAU_ROAD_ZOOM,
        tx,
        ty,
        lod1Tile,
        lod2Tile,
      });
      if (features.length === 0) {
        this.emptyKeys.add(key);
      } else {
        const entry = this.loadedTiles.get(key);
        if (entry) {
          entry.lastUsedMs = nowMs;
        }
      }
    } catch {
      this.failedRequests += 1;
      this.emptyKeys.add(key);
    } finally {
      this.loadingKeys.delete(key);
      this.inFlightCount = Math.max(0, this.inFlightCount - 1);
    }
  }

  /**
   * 指定ワールド座標 `(x, z)` の直下にある PLATEAU 道路属性を返す（LOD2 優先）。
   */
  public queryRoadAtPoint(x: number, z: number): PlateauRoadQueryResult | null {
    let lod1Match: PlateauRoadQueryResult | null = null;
    for (const entry of this.loadedTiles.values()) {
      for (let i = 0; i < entry.features.length; i++) {
        const f = entry.features[i];
        if (x < f.minX || x > f.maxX || z < f.minZ || z > f.maxZ) {
          continue;
        }
        if (!pointInLocalRing(x, z, f.outerLocal)) {
          continue;
        }
        let inHole = false;
        for (let h = 0; h < f.holesLocal.length; h++) {
          if (pointInLocalRing(x, z, f.holesLocal[h])) {
            inHole = true;
            break;
          }
        }
        if (inHole) {
          continue;
        }
        const hit: PlateauRoadQueryResult = {
          category: f.category,
          wardCode: f.wardCode,
          label: f.label,
          tranFunction: f.tranFunction,
          sectionType: f.sectionType,
        };
        if (f.category !== "road_lod1") {
          return hit;
        }
        lod1Match = lod1Match ?? hit;
      }
    }
    return lod1Match;
  }

  /**
   * 指定座標 `(x, z)` がロード済み PLATEAU 道路領域（＋安全マージン `marginM`）上かを判定する。
   */
  public isPointOnPlateauRoad(x: number, z: number, marginM = 1.2): boolean {
    const marginSq = marginM * marginM;
    for (const entry of this.loadedTiles.values()) {
      for (let i = 0; i < entry.features.length; i++) {
        const f = entry.features[i];
        if (f.category === "island") {
          continue;
        }
        if (
          x < f.minX - marginM ||
          x > f.maxX + marginM ||
          z < f.minZ - marginM ||
          z > f.maxZ + marginM
        ) {
          continue;
        }
        if (pointInLocalRing(x, z, f.outerLocal)) {
          let inHole = false;
          for (let h = 0; h < f.holesLocal.length; h++) {
            if (pointInLocalRing(x, z, f.holesLocal[h])) {
              inHole = true;
              break;
            }
          }
          if (!inHole) {
            return true;
          }
        }
        if (marginM > 0 && distSqToRingEdge(x, z, f.outerLocal) <= marginSq) {
          return true;
        }
      }
    }
    return false;
  }

  private resolveMaxTiles(): number {
    if (this.quality === "low") return 4;
    if (this.quality === "medium") return 9;
    return 16;
  }

  private enforceLruBudget(): void {
    const maxTiles = this.resolveMaxTiles();
    if (this.loadedTiles.size <= maxTiles) {
      return;
    }
    const entries = Array.from(this.loadedTiles.values()).sort(
      (a, b) => a.lastUsedMs - b.lastUsedMs,
    );
    const excess = entries.length - maxTiles;
    for (let i = 0; i < excess; i++) {
      const victim = entries[i];
      this.group.remove(victim.group);
      this.disposeTileGroup(victim.group);
      this.loadedTiles.delete(victim.key);
    }
  }

  private disposeTileGroup(root: THREE.Object3D): void {
    root.traverse((obj) => {
      const asMesh = obj as THREE.Mesh;
      if (asMesh.isMesh) {
        asMesh.geometry?.dispose();
      }
      const asLines = obj as THREE.LineSegments;
      if (asLines.isLineSegments) {
        asLines.geometry?.dispose();
      }
    });
  }

  public getStats(): PlateauRoadNetworkStats {
    let totalFeatures = 0;
    let totalTriangles = 0;
    let lod2CoverageTiles = 0;
    let lod1OnlyTiles = 0;
    for (const entry of this.loadedTiles.values()) {
      totalFeatures += entry.features.length;
      totalTriangles += entry.triangleCount;
      if (entry.hasLod2) {
        lod2CoverageTiles += 1;
      } else {
        lod1OnlyTiles += 1;
      }
    }
    return {
      enabled: this.enabled,
      activeTiles: this.loadedTiles.size,
      inFlightDownloads: this.inFlightCount,
      failedRequests: this.failedRequests,
      totalFeatures,
      totalTriangles,
      lod2CoverageTiles,
      lod1OnlyTiles,
    };
  }

  public dispose(): void {
    this.disposed = true;
    for (const entry of this.loadedTiles.values()) {
      this.group.remove(entry.group);
      this.disposeTileGroup(entry.group);
    }
    this.loadedTiles.clear();
    this.loadingKeys.clear();
    this.emptyKeys.clear();
    disposeRoadMaterials(this.materials);
  }
}
