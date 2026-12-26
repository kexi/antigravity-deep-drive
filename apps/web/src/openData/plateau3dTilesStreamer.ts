import type RAPIER from "@dimforge/rapier3d-compat";
import * as THREE from "three";
import { createGltfLoader } from "../assets/gltfLoaderFactory";
import { applyTextureAnisotropy } from "../textures/textureAnisotropy";
import { JAPANESE_FACADE_GLSL_HELPERS } from "../shaders/japaneseFacadeShader";
import { logger } from "../core/logger";
import type { GraphicsQuality } from "../types";
import { localToWgs84, wgs84ToLocal } from "./geoCoords";
import {
  ENOSHIMA_HERO_EXCLUSION_BOX,
  isInsideEnoshimaHeroBox,
  isInsideEnoshimaRegion,
  isOnEnoshimaIsland,
  isPointOnEnoshimaDriveCorridor,
  sampleEnoshimaTerrainY,
} from "./enoshimaTerrain";
import { sampleWorldGroundY } from "./gsiPlateauLoader";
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

export const FACADE_PROGRAM_CACHE_ID = "plateau-bldg-lod2-facade-v1";

/**
 * 無テクスチャの PLATEAU `bldg_lod2` 建物メッシュに対し、
 * ワールド空間トリプラナー建築ファサード（建物単位・フロア単位の窓サイズ/間隔/階高/ガラス色味バリエーション・
 * 基調色差・下層汚れ＆上層退色グラデーション・1階エリア別作り分け・時間帯連動ランダム窓明かり・屋上スレート）を注入する。
 * `USE_COLOR`（テーマ着色モード）が有効な場合は自動的に標準頂点カラーへ譲る。
 */
export function applyUntexturedFacadeShader(
  mat: THREE.MeshStandardMaterial,
  nightUniform: { value: number },
): void {
  if (mat.userData.hasFacadeShader === true) {
    return;
  }
  mat.userData.hasFacadeShader = true;
  // 窓部 (roughness=0.14) に空 IBL を映し込みつつ、壁部 (roughness=0.86) は粗面拡散で落ち着かせる
  mat.envMapIntensity = 1.35;
  mat.customProgramCacheKey = () => FACADE_PROGRAM_CACHE_ID;
  mat.onBeforeCompile = (shader) => {
    shader.uniforms.uFacadeNightFactor = nightUniform;

    shader.vertexShader = shader.vertexShader
      .replace(
        "#include <common>",
        `#include <common>
varying vec3 vFacadeWorldPos;
varying vec3 vFacadeWorldNormal;`,
      )
      .replace(
        "#include <beginnormal_vertex>",
        `#include <beginnormal_vertex>
vec3 pFacadeLocalNormal = objectNormal;
#ifdef USE_INSTANCING
  mat3 pFacadeInstNormalMat = mat3(instanceMatrix);
  vFacadeWorldNormal = normalize(mat3(modelMatrix) * (pFacadeInstNormalMat * pFacadeLocalNormal));
#else
  vFacadeWorldNormal = normalize(mat3(modelMatrix) * pFacadeLocalNormal);
#endif`,
      )
      .replace(
        "#include <project_vertex>",
        `#include <project_vertex>
vec4 pFacadeLocalPos = vec4(transformed, 1.0);
#ifdef USE_INSTANCING
  pFacadeLocalPos = instanceMatrix * pFacadeLocalPos;
#endif
vFacadeWorldPos = (modelMatrix * pFacadeLocalPos).xyz;`,
      );

    shader.fragmentShader = shader.fragmentShader
      .replace(
        "#include <common>",
        `#include <common>
uniform float uFacadeNightFactor;
varying vec3 vFacadeWorldPos;
varying vec3 vFacadeWorldNormal;
${JAPANESE_FACADE_GLSL_HELPERS}

float pFacadeHash21(vec2 p) {
  return j3Hash21(p);
}

float pFacadeNoise2(vec2 p) {
  return j3ValueNoise2(p);
}

vec4 pFacadeSampleWall(vec2 uv, vec4 bSeeds, vec2 districtWeights, float floorTintSeed, out vec2 outCellId, out float outFloorSeed, out float outWinNormV) {
  // 建物単位シード付きの階高・窓ベイ間隔・窓開口サイズバリエーション
  vec4 gridParams = j3ComputeBuildingWindowGrid(7, bSeeds, districtWeights);
  float bayW = mix(1.95, 3.55, bSeeds.y) * mix(1.0, 1.08, districtWeights.y) * mix(1.0, 0.92, districtWeights.x);
  float floorH = gridParams.x;
  vec2 cellScale = vec2(bayW, floorH);
  vec2 gridUv = uv / cellScale;
  vec2 cellId = floor(gridUv);
  vec2 f = fract(gridUv);
  outCellId = cellId;

  float floorSeed = pFacadeHash21(vec2(cellId.y + bSeeds.x * 31.0, floorTintSeed * 7.3 + bSeeds.w * 19.0));
  outFloorSeed = floorSeed;
  float cellRand = pFacadeHash21(cellId + vec2(bSeeds.x * 19.7 + bSeeds.z * 11.3, floorTintSeed * 7.3));

  // フロア単位の開口幅・高さ揺らぎ（設備階・上層ペントハウス・テナント階で変化）
  float winMarginX = mix(0.11, 0.24, bSeeds.z) + (floorSeed - 0.5) * 0.04;
  float winBotY = mix(0.18, 0.30, bSeeds.w) + (floorSeed - 0.5) * 0.03;
  float winTopY = mix(0.76, 0.88, fract(bSeeds.x * 3.7 + bSeeds.y));
  float hasWindowX = step(winMarginX, f.x) * (1.0 - step(1.0 - winMarginX, f.x));
  float hasWindowY = step(winBotY, f.y) * (1.0 - step(winTopY, f.y));
  float windowMask = hasWindowX * hasWindowY;
  outWinNormV = clamp((f.y - winBotY) / max(winTopY - winBotY, 0.05), 0.0, 1.0);

  // 窓枠アルミマリオン（建物ごとに 1 本中央縦桟 or 2 本三連桟を切り替え）
  float hasDualMullion = step(0.55, bSeeds.y);
  float centerMullion = (1.0 - smoothstep(0.0, 0.026, abs(f.x - 0.5))) * (1.0 - hasDualMullion);
  float dualMullion = max(
    1.0 - smoothstep(0.0, 0.022, abs(f.x - 0.37)),
    1.0 - smoothstep(0.0, 0.022, abs(f.x - 0.63))
  ) * hasDualMullion;
  float innerMullion = clamp(centerMullion + dualMullion, 0.0, 1.0) * windowMask;

  float framePad = 0.025;
  float frameOuterX = (step(winMarginX - framePad, f.x) * (1.0 - step(1.0 - winMarginX + framePad, f.x))) - hasWindowX;
  float frameOuterY = (step(winBotY - framePad, f.y) * (1.0 - step(winTopY + framePad, f.y))) - hasWindowY;
  float frameMask = clamp(
    max(
      frameOuterX * step(winBotY - framePad, f.y) * (1.0 - step(winTopY + framePad, f.y)),
      frameOuterY * step(winMarginX - framePad, f.x) * (1.0 - step(1.0 - winMarginX + framePad, f.x))
    ),
    0.0,
    1.0
  );
  float sillShadow = (1.0 - smoothstep(winBotY - 0.09, winBotY, f.y)) * step(winMarginX - 0.02, f.x) * (1.0 - step(1.0 - winMarginX + 0.02, f.x)) * (1.0 - windowMask);

  // 階ごとのコーニス・スラブ陰影
  float slabBand = 1.0 - smoothstep(0.0, 0.055, abs(f.y - 0.02));
  float dripShadow = (1.0 - smoothstep(0.05, 0.16, 1.0 - f.y)) * 0.12;

  float glass = clamp(windowMask - innerMullion * 0.85, 0.0, 1.0);
  float frame = clamp(frameMask + innerMullion * 0.85, 0.0, 1.0);
  float ao = clamp(slabBand * 0.18 + sillShadow * 0.22 + dripShadow, 0.0, 0.45);
  return vec4(glass, frame, ao, cellRand);
}`,
      )
      .replace(
        "#include <color_fragment>",
        `#include <color_fragment>
#ifndef USE_COLOR
  vec3 pFacN = abs(vFacadeWorldNormal);
  float pFacRoofBlend = smoothstep(0.48, 0.62, pFacN.y);
  float pFacWallLen = max(pFacN.x + pFacN.z, 0.001);
  float pFacBlendX = smoothstep(0.32, 0.68, pFacN.x / pFacWallLen);

  vec4 pFacSeeds = j3ComputeBuildingSeeds(vFacadeWorldPos, vFacadeWorldNormal);
  vec2 pFacDistrict = j3ResolveDistrictWeights(vFacadeWorldPos.xz);
  float pFacGroundY = j3ApproxGroundElevation(vFacadeWorldPos.xz);
  float pFacRelHeight = max(0.0, vFacadeWorldPos.y - pFacGroundY);
  float pFacWallU = (pFacBlendX > 0.5) ? vFacadeWorldPos.z : vFacadeWorldPos.x;
  float pFacDU = max(fwidth(pFacWallU) * 1.4, 0.004);
  float pFacDV = max(fwidth(vFacadeWorldPos.y) * 1.4, 0.004);

  float pFacFineGrain = pFacadeNoise2(vFacadeWorldPos.xz * 2.4 + vFacadeWorldPos.y * 1.9);

  // 日本の都市建築パレット（linear 色空間）＋建物シードによる基調色差＋丸の内石調寄せ
  vec3 pFacStuccoA = vec3(0.52, 0.49, 0.43);
  vec3 pFacStuccoB = vec3(0.39, 0.43, 0.47);
  vec3 pFacStuccoC = vec3(0.49, 0.41, 0.33);
  vec3 pFacMarunouchiStone = vec3(0.54, 0.51, 0.46);
  vec3 pFacWallBase = mix(
    mix(pFacStuccoA, pFacStuccoB, clamp(pFacSeeds.x * 1.45, 0.0, 1.0)),
    pFacStuccoC,
    smoothstep(0.55, 0.95, pFacSeeds.x)
  );
  pFacWallBase = mix(pFacWallBase, pFacMarunouchiStone, pFacDistrict.y * 0.48);
  pFacWallBase *= j3ComputeBuildingBaseTint(pFacSeeds, pFacDistrict) * mix(0.86, 1.04, pFacFineGrain);
  // 汚れグラデーション（下層ほど暗く、上部は紫外線退色）
  pFacWallBase = j3ApplyFacadeWeatheringGradient(
    pFacWallBase,
    pFacRelHeight,
    pFacWallU,
    pFacSeeds,
    pFacDistrict,
    1.5
  );

  vec2 pFacCellX;
  vec2 pFacCellZ;
  float pFacFloorSeedX;
  float pFacFloorSeedZ;
  float pFacWinNormX;
  float pFacWinNormZ;
  vec4 pFacSampleX = pFacadeSampleWall(vec2(vFacadeWorldPos.z, pFacRelHeight), pFacSeeds, pFacDistrict, 1.7, pFacCellX, pFacFloorSeedX, pFacWinNormX);
  vec4 pFacSampleZ = pFacadeSampleWall(vec2(vFacadeWorldPos.x, pFacRelHeight), pFacSeeds, pFacDistrict, 4.3, pFacCellZ, pFacFloorSeedZ, pFacWinNormZ);
  vec4 pFacWallFeat = mix(pFacSampleZ, pFacSampleX, pFacBlendX);
  float pFacFloorSeed = mix(pFacFloorSeedZ, pFacFloorSeedX, pFacBlendX);

  float pFacGlass = pFacWallFeat.x;
  float pFacFrame = pFacWallFeat.y;
  float pFacAO = pFacWallFeat.z;
  float pFacCellRand = pFacWallFeat.w;

  // 窓ガラス色味バリエーション（5 系統パレット＋フロア差＋ブラインド変化）
  float pFacHasBlind = step(0.44, pFacCellRand);
  vec3 pFacBaseGlass = vec3(0.022, 0.032, 0.048) * j3ComputeBuildingGlassTint(pFacSeeds, pFacFloorSeed);
  vec3 pFacGlassTint = mix(pFacBaseGlass, vec3(0.14, 0.13, 0.11) * mix(0.88, 1.08, pFacFloorSeed), pFacHasBlind * 0.62);
  vec3 pFacFrameCol = mix(vec3(0.20, 0.22, 0.24), vec3(0.16, 0.14, 0.12), pFacDistrict.y * 0.6);

  vec3 pFacWallFinal = pFacWallBase * (1.0 - pFacAO);
  pFacWallFinal = mix(pFacWallFinal, pFacFrameCol, pFacFrame * 0.85);
  pFacWallFinal = mix(pFacWallFinal, pFacGlassTint, pFacGlass);

  // 1階作り分け（庇・シャッター・ガラス面・看板スペース、渋谷＝看板高密度 / 丸の内＝石調格式）
  vec3 pFacGroundEmissive = vec3(0.0);
  float pFacShutterMask = 0.0;
  float pFacCombinedGlass = pFacGlass;
  if (pFacRoofBlend < 0.5) {
    j3EvaluateGroundFloorFacade(
      pFacWallFinal,
      pFacCombinedGlass,
      pFacGroundEmissive,
      pFacShutterMask,
      pFacWallU,
      pFacRelHeight,
      pFacDU,
      pFacDV,
      pFacSeeds,
      pFacDistrict,
      uFacadeNightFactor
    );
  }

  // 屋上（風化ダークスレート／コンクリート防水層、linear 色空間）
  float pFacRoofGrain = pFacadeNoise2(vFacadeWorldPos.xz * 0.55);
  vec2 pFacRoofGrid = abs(fract(vFacadeWorldPos.xz / 6.0) - 0.5);
  float pFacRoofSeam = 1.0 - smoothstep(0.46, 0.50, max(pFacRoofGrid.x, pFacRoofGrid.y));
  vec3 pFacRoofCol = mix(vec3(0.085, 0.095, 0.115), vec3(0.15, 0.16, 0.18), pFacRoofGrain);
  pFacRoofCol *= mix(0.86, 1.0, pFacRoofSeam);

  diffuseColor.rgb = mix(pFacWallFinal, pFacRoofCol, pFacRoofBlend);
#endif`,
      )
      .replace(
        "#include <roughnessmap_fragment>",
        `#include <roughnessmap_fragment>
#ifndef USE_COLOR
  float pFacWallRough = mix(0.86, 0.42, pFacFrame);
  pFacWallRough = mix(pFacWallRough, 0.52, pFacShutterMask);
  pFacWallRough = mix(pFacWallRough, 0.14, pFacCombinedGlass);
  roughnessFactor = mix(pFacWallRough, 0.90, pFacRoofBlend);
#endif`,
      )
      .replace(
        "#include <emissivemap_fragment>",
        `#include <emissivemap_fragment>
#ifndef USE_COLOR
  if (uFacadeNightFactor > 0.02 && pFacRoofBlend < 0.5) {
    vec2 pFacActiveCell = (pFacBlendX > 0.5) ? pFacCellX : pFacCellZ;
    float pFacActiveWinV = (pFacBlendX > 0.5) ? pFacWinNormX : pFacWinNormZ;
    vec3 pFacUpperGlow = j3ComputeWindowLightEmissive(
      pFacSeeds,
      pFacActiveCell.y,
      pFacActiveCell.x,
      pFacActiveWinV,
      uFacadeNightFactor,
      7,
      pFacDistrict
    );
    float pFacAboveGroundMask = smoothstep(4.2, 4.7, pFacRelHeight);
    totalEmissiveRadiance += pFacUpperGlow * pFacGlass * pFacAboveGroundMask * 0.85 * (1.0 - pFacRoofBlend);
    totalEmissiveRadiance += pFacGroundEmissive * (1.0 - pFacRoofBlend);
  }
#endif`,
      );
  };
  mat.needsUpdate = true;
}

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

export type Plateau3DTileLayerId =
  | "bldg_lod2"
  | "brid_lod2"
  | "veg_tree_lod3"
  | "veg_cover_lod3"
  | "frn_lod3"
  | "wtr_lod1"
  | "tran_lod3"
  | "ubld"
  | "hazard_flood"
  | "usecase";

export const ALL_PLATEAU_3D_TILE_LAYERS: ReadonlyArray<Plateau3DTileLayerId> = [
  "bldg_lod2",
  "brid_lod2",
  "veg_tree_lod3",
  "veg_cover_lod3",
  "frn_lod3",
  "wtr_lod1",
  "tran_lod3",
  "ubld",
  "hazard_flood",
  "usecase",
];

export type PlateauThematicMode =
  | "realistic"
  | "usage"
  | "zoning"
  | "flood_risk"
  | "height"
  | "fireproof";

export interface PlateauB3dmFeatureAttributes {
  readonly gmlId: string | null;
  readonly name: string | null;
  readonly featureType: string | null;
  readonly address: string | null;
  readonly usage: string | null;
  readonly detailedUsage: string | null;
  readonly buildingClass: string | null;
  readonly measuredHeightM: number | null;
  readonly storeysAboveGround: number | null;
  readonly storeysBelowGround: number | null;
  readonly districtsAndZonesType: string | null;
  readonly landUseType: string | null;
  readonly fireproofStructureType: string | null;
  readonly firePreventionZone: string | null;
  readonly buildingCoverageRate: number | null;
  readonly floorAreaRate: number | null;
  readonly floodRiskDesc: string | null;
  readonly floodRiskRank: string | null;
  readonly floodDepthM: number | null;
  readonly layerFunction: string | null;
  readonly layerClass: string | null;
}

export interface StreamedBuildingQueryResult {
  readonly attributes: PlateauB3dmFeatureAttributes;
  readonly distanceM: number;
  readonly wardCode: string;
  readonly centerX: number;
  readonly centerZ: number;
  readonly heightM: number;
}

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
  readonly features: readonly PlateauB3dmFeatureAttributes[];
}

export interface Plateau3DTilesUpdateOptions {
  readonly velocityX?: number;
  readonly velocityZ?: number;
  readonly headingAngleRad?: number;
  readonly speedKmh?: number;
  readonly forceScan?: boolean;
}

export interface Plateau3DTilesStats {
  readonly mode: Plateau3DTilesMode;
  readonly thematicMode: PlateauThematicMode;
  readonly enabled: boolean;
  readonly enabledLayers: readonly Plateau3DTileLayerId[];
  readonly catalogWardCount: number;
  readonly loadedTilesets: number;
  readonly indexedLeafTiles: number;
  readonly activeLeafTiles: number;
  readonly activeTransitionCount: number;
  readonly inFlightDownloads: number;
  readonly failedRequests: number;
  readonly totalLoadedTriangles: number;
  readonly groundedBuildingCount: number;
  readonly culledOverlapBuildingCount: number;
  readonly floatingBuildingCount: number;
  readonly activeBuildingColliderCount: number;
  readonly activeTilesByLayer: Readonly<Record<string, number>>;
}

/**
 * 建築物の BatchTable 属性からテーマ可視化用 16 進 RGB カラーを決定する純粋関数。
 */
export function resolvePlateauThematicColor(
  mode: PlateauThematicMode,
  attrs: PlateauB3dmFeatureAttributes | null,
  fallbackHeightM: number,
): number {
  if (mode === "realistic") {
    return 0xffffff;
  }
  if (mode === "height") {
    const h = attrs?.measuredHeightM ?? fallbackHeightM;
    if (h >= 160) return 0xef4444;
    if (h >= 100) return 0xf97316;
    if (h >= 45) return 0xfbbf24;
    if (h >= 15) return 0x34d399;
    return 0x60a5fa;
  }
  if (mode === "usage") {
    const u = `${attrs?.usage ?? ""} ${attrs?.detailedUsage ?? ""}`;
    if (u.includes("併用")) return 0xf59e0b;
    if (u.includes("商業") || u.includes("店舗") || u.includes("宿泊")) return 0xef4444;
    if (u.includes("業務") || u.includes("事務所")) return 0x3b82f6;
    if (u.includes("住宅")) return 0x84cc16;
    if (u.includes("官公庁")) return 0x8b5cf6;
    if (u.includes("文教") || u.includes("厚生") || u.includes("病院") || u.includes("学校")) {
      return 0x06b6d4;
    }
    if (u.includes("運輸") || u.includes("倉庫")) return 0xf97316;
    if (u.includes("工場") || u.includes("作業")) return 0x6366f1;
    return 0x94a3b8;
  }
  if (mode === "zoning") {
    const z = attrs?.districtsAndZonesType ?? "";
    if (z.includes("近隣商業")) return 0xf472b6;
    if (z.includes("商業")) return 0xef4444;
    if (z.includes("準工業")) return 0x8b5cf6;
    if (z.includes("工業専用")) return 0x2563eb;
    if (z.includes("工業")) return 0x38bdf8;
    if (z.includes("低層")) return 0x22c55e;
    if (z.includes("中高層")) return 0x84cc16;
    if (z.includes("準住居")) return 0xfb923c;
    if (z.includes("住居")) return 0xfacc15;
    return 0x94a3b8;
  }
  if (mode === "flood_risk") {
    const depth = attrs?.floodDepthM;
    const rank = attrs?.floodRiskRank ?? "";
    if ((depth !== null && depth !== undefined && depth >= 5.0) || rank.includes("5m以上")) {
      return 0x9333ea;
    }
    if ((depth !== null && depth !== undefined && depth >= 3.0) || rank.includes("3m")) {
      return 0xef4444;
    }
    if ((depth !== null && depth !== undefined && depth >= 0.5) || rank.includes("0.5m以上")) {
      return 0xf97316;
    }
    if ((depth !== null && depth !== undefined && depth > 0) || rank.includes("0.5m未満")) {
      return 0xfde047;
    }
    return 0x475569;
  }
  // fireproof
  const fp = attrs?.fireproofStructureType ?? "";
  if (fp.includes("準耐火")) return 0x34d399;
  if (fp.includes("耐火")) return 0x38bdf8;
  if (fp.includes("木造") || fp.includes("非耐火") || fp.includes("裸")) return 0xf97316;
  return 0x94a3b8;
}

function resolveFloodPolygonDepthM(attrs: PlateauB3dmFeatureAttributes | null): number {
  if (attrs?.floodDepthM !== null && attrs?.floodDepthM !== undefined && attrs.floodDepthM > 0) {
    return Math.min(8.0, Math.max(0.35, attrs.floodDepthM));
  }
  const rank = attrs?.floodRiskRank ?? "";
  if (rank.includes("5m以上") || rank.includes("10m")) return 6.0;
  if (rank.includes("3m以上") || rank.includes("3m～5m") || rank.includes("3.0m")) return 3.8;
  if (rank.includes("0.5m以上") || rank.includes("0.5m～3m")) return 1.8;
  return 0.45;
}

export const LEAF_EMERGE_DEPTH_M = 0.9;

/**
 * リーフ `.b3dm` 出現アニメーションの垂直オフセット (m) を計算する。
 * Why `position.y` のみを使い `scale.y` や `transparent` を使わないか:
 * ワールド座標ベイク済みメッシュ（標高 +35m 等）に `scale.y` を掛けると高地ほど大きく沈み、
 * `transparent = true` を設定すると不透明建物の深度ソートが破綻するため。
 */
export function computeEmergeOffsetY(progress01: number): number {
  const t = Math.max(0, Math.min(1, progress01));
  if (t >= 1) {
    return 0;
  }
  const eased = 1 - Math.pow(1 - t, 3);
  return -LEAF_EMERGE_DEPTH_M * (1 - eased);
}

/**
 * 進行方向・予測位置を考慮した PLATEAU 3D Tiles リーフタイルの優先距離を算出する（小さいほど高優先）。
 */
export function computeLeafTilePriorityDistance(params: {
  tileCenterX: number;
  tileCenterZ: number;
  tileRadiusM: number;
  playerX: number;
  playerZ: number;
  forwardX: number;
  forwardZ: number;
  lookaheadM: number;
}): {
  radialDistM: number;
  predDistM: number;
  effectivePriorityDistM: number;
  forwardAlignment: number;
} {
  const {
    tileCenterX,
    tileCenterZ,
    tileRadiusM,
    playerX,
    playerZ,
    forwardX,
    forwardZ,
    lookaheadM,
  } = params;
  const radialDistM = Math.hypot(tileCenterX - playerX, tileCenterZ - playerZ) - tileRadiusM;
  const fwdLen = Math.hypot(forwardX, forwardZ);
  const hasForward = fwdLen > 1e-4;
  const nx = hasForward ? forwardX / fwdLen : 0;
  const nz = hasForward ? forwardZ / fwdLen : 0;

  const predX = playerX + nx * lookaheadM;
  const predZ = playerZ + nz * lookaheadM;
  const predDistM = Math.hypot(tileCenterX - predX, tileCenterZ - predZ) - tileRadiusM;

  const toTileX = tileCenterX - playerX;
  const toTileZ = tileCenterZ - playerZ;
  const toTileLen = Math.hypot(toTileX, toTileZ);
  const forwardAlignment =
    hasForward && toTileLen > 1e-3 ? (toTileX * nx + toTileZ * nz) / toTileLen : 0;
  const effectivePriorityDistM =
    radialDistM * 0.55 + predDistM * 0.45 - Math.max(0, forwardAlignment) * 180;

  return {
    radialDistM,
    predDistM,
    effectivePriorityDistM,
    forwardAlignment,
  };
}

export interface Plateau3DTilesGroundingAudit {
  readonly totalGroundedBuildings: number;
  readonly totalCulledBuildings: number;
  readonly floatingBuildingCount: number;
  readonly maxFloatAboveGroundM: number;
}

export interface GroundedFeatureRecord {
  readonly batchId: number;
  readonly cx: number;
  readonly cz: number;
  readonly minX: number;
  readonly maxX: number;
  readonly minY: number;
  readonly maxY: number;
  readonly minZ: number;
  readonly maxZ: number;
  readonly radiusM: number;
  readonly heightM: number;
}

export interface B3dmGroundingOptions {
  readonly rtcCenter: readonly [number, number, number] | null;
  readonly layer: Plateau3DTileLayerId;
  readonly mode: Plateau3DTilesMode;
  readonly exclusionBoxes: ReadonlyArray<ExclusionBox2D>;
  readonly sampleGroundY: (x: number, z: number) => number;
  readonly isBlockedByRoad: (x: number, z: number, clearanceM: number) => boolean;
  readonly features?: readonly PlateauB3dmFeatureAttributes[];
}

export interface B3dmGroundingResult {
  readonly groundedBuildings: number;
  readonly culledBuildings: number;
  readonly floatingBuildings: number;
  readonly maxFloatAboveGroundM: number;
  readonly survivingTriangles: number;
  readonly groundedFeatures: readonly GroundedFeatureRecord[];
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
  readonly layer: Plateau3DTileLayerId;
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
  readonly features: readonly PlateauB3dmFeatureAttributes[];
  readonly groundedFeatures: readonly GroundedFeatureRecord[];
  readonly colliders: RAPIER.Collider[];
  readonly coverageBounds: ExclusionBox2D | null;
  emergeProgress: number;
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

function pickStr(v: unknown): string | null {
  if (typeof v === "string") {
    const t = v.trim();
    return t.length > 0 && t !== "Null" && t !== "-" ? t : null;
  }
  return null;
}

function pickNum(
  v: unknown,
  btBinView: DataView | null,
  index: number,
  byteLen: number,
): number | null {
  if (typeof v === "number" && Number.isFinite(v)) {
    return v;
  }
  if (typeof v === "string") {
    const parsed = Number(v);
    return Number.isFinite(parsed) ? parsed : null;
  }
  if (v && typeof v === "object" && btBinView) {
    const ref = v as { byteOffset?: unknown; componentType?: unknown };
    const off = typeof ref.byteOffset === "number" ? ref.byteOffset : -1;
    if (off >= 0 && ref.componentType === "DOUBLE") {
      const target = off + index * 8;
      if (target + 8 <= byteLen) {
        const val = btBinView.getFloat64(target, true);
        return Number.isFinite(val) ? val : null;
      }
    }
    if (off >= 0 && ref.componentType === "FLOAT") {
      const target = off + index * 4;
      if (target + 4 <= byteLen) {
        const val = btBinView.getFloat32(target, true);
        return Number.isFinite(val) ? val : null;
      }
    }
  }
  return null;
}

function readBatchColumn(
  btJson: Record<string, unknown>,
  key: string,
  idx: number,
  btBinView: DataView | null,
  btBinLen: number,
): unknown {
  const col = btJson[key];
  if (Array.isArray(col)) {
    return col[idx];
  }
  if (col && typeof col === "object") {
    const ref = col as { byteOffset?: unknown; componentType?: unknown };
    if (typeof ref.byteOffset === "number") {
      return pickNum(col, btBinView, idx, btBinLen);
    }
  }
  return undefined;
}

function extractBatchFeatures(
  btJson: Record<string, unknown>,
  btBinView: DataView | null,
  btBinLen: number,
  fallbackCount: number,
): PlateauB3dmFeatureAttributes[] {
  const rawAttrsList = Array.isArray(btJson.attributes)
    ? (btJson.attributes as Array<Record<string, unknown> | null>)
    : null;
  const gmlIdCol = Array.isArray(btJson.gml_id) ? btJson.gml_id : [];
  const nameCol = Array.isArray(btJson["gml:name"]) ? btJson["gml:name"] : [];
  const count = Math.max(rawAttrsList?.length ?? 0, gmlIdCol.length, nameCol.length, fallbackCount);
  const features: PlateauB3dmFeatureAttributes[] = [];

  for (let i = 0; i < count; i++) {
    const attrObj = rawAttrsList?.[i] ?? {};
    const detailArr = Array.isArray(attrObj["uro:BuildingDetailAttribute"])
      ? (attrObj["uro:BuildingDetailAttribute"] as Array<Record<string, unknown>>)
      : [];
    const detail = detailArr[0] ?? {};
    const floodArr = Array.isArray(attrObj["uro:RiverFloodingRiskAttribute"])
      ? (attrObj["uro:RiverFloodingRiskAttribute"] as Array<Record<string, unknown>>)
      : [];
    const flood = floodArr[0] ?? {};
    const kvArr = Array.isArray(attrObj["uro:KeyValuePairAttribute"])
      ? (attrObj["uro:KeyValuePairAttribute"] as Array<Record<string, unknown>>)
      : [];
    let firePreventionFromKv: string | null = null;
    for (let k = 0; k < kvArr.length; k++) {
      const kv = kvArr[k];
      if (pickStr(kv?.["uro:key"])?.includes("防火")) {
        firePreventionFromKv = pickStr(kv?.["uro:codeValue"]);
        break;
      }
    }

    const gmlId =
      pickStr(attrObj["gml:id"]) ??
      pickStr(readBatchColumn(btJson, "gml_id", i, btBinView, btBinLen));
    const name =
      pickStr(attrObj["gml:name"]) ??
      pickStr(readBatchColumn(btJson, "gml:name", i, btBinView, btBinLen));
    const featureType =
      pickStr(attrObj.feature_type) ??
      pickStr(readBatchColumn(btJson, "feature_type", i, btBinView, btBinLen));
    const address =
      pickStr(attrObj["bldg:address"]) ??
      pickStr(readBatchColumn(btJson, "bldg:address", i, btBinView, btBinLen));
    const usage =
      pickStr(attrObj["bldg:usage"]) ??
      pickStr(readBatchColumn(btJson, "bldg:usage", i, btBinView, btBinLen));
    const detailedUsage = pickStr(detail["uro:detailedUsage"]);
    const buildingClass =
      pickStr(attrObj["bldg:class"]) ??
      pickStr(readBatchColumn(btJson, "bldg:class", i, btBinView, btBinLen));
    const measuredHeightM =
      pickNum(attrObj["bldg:measuredHeight"], btBinView, i, btBinLen) ??
      pickNum(
        readBatchColumn(btJson, "bldg:measuredHeight", i, btBinView, btBinLen),
        btBinView,
        i,
        btBinLen,
      );
    const storeysAboveGround =
      pickNum(attrObj["bldg:storeysAboveGround"], btBinView, i, btBinLen) ??
      pickNum(
        readBatchColumn(btJson, "bldg:storeysAboveGround", i, btBinView, btBinLen),
        btBinView,
        i,
        btBinLen,
      );
    const storeysBelowGround =
      pickNum(attrObj["bldg:storeysBelowGround"], btBinView, i, btBinLen) ??
      pickNum(
        readBatchColumn(btJson, "bldg:storeysBelowGround", i, btBinView, btBinLen),
        btBinView,
        i,
        btBinLen,
      );
    const districtsAndZonesType =
      pickStr(detail["uro:districtsAndZonesType"]) ??
      pickStr(
        readBatchColumn(
          btJson,
          "uro:BuildingDetailAttribute_uro:districtsAndZonesType",
          i,
          btBinView,
          btBinLen,
        ),
      );
    const landUseType =
      pickStr(detail["uro:landUseType"]) ??
      pickStr(
        readBatchColumn(
          btJson,
          "uro:BuildingDetailAttribute_uro:landUseType",
          i,
          btBinView,
          btBinLen,
        ),
      );
    const fireproofStructureType =
      pickStr(detail["uro:fireproofStructureType"]) ??
      pickStr(
        readBatchColumn(
          btJson,
          "uro:BuildingDetailAttribute_uro:fireproofStructureType",
          i,
          btBinView,
          btBinLen,
        ),
      );
    const buildingCoverageRate =
      pickNum(detail["uro:specifiedBuildingCoverageRate"], btBinView, i, btBinLen) ??
      pickNum(
        readBatchColumn(
          btJson,
          "uro:BuildingDetailAttribute_uro:specifiedBuildingCoverageRate",
          i,
          btBinView,
          btBinLen,
        ),
        btBinView,
        i,
        btBinLen,
      );
    const floorAreaRate =
      pickNum(detail["uro:specifiedFloorAreaRate"], btBinView, i, btBinLen) ??
      pickNum(
        readBatchColumn(
          btJson,
          "uro:BuildingDetailAttribute_uro:specifiedFloorAreaRate",
          i,
          btBinView,
          btBinLen,
        ),
        btBinView,
        i,
        btBinLen,
      );
    const floodRiskDesc =
      pickStr(flood["uro:description"]) ??
      pickStr(readBatchColumn(btJson, "uro:description", i, btBinView, btBinLen));
    const floodRiskRank =
      pickStr(flood["uro:rank"]) ??
      pickStr(readBatchColumn(btJson, "uro:rank", i, btBinView, btBinLen));
    const floodDepthM =
      pickNum(flood["uro:depth"], btBinView, i, btBinLen) ??
      pickNum(readBatchColumn(btJson, "uro:depth", i, btBinView, btBinLen), btBinView, i, btBinLen);
    const layerFunction =
      pickStr(attrObj["frn:function"]) ??
      pickStr(attrObj["tran:function"]) ??
      pickStr(attrObj["wtr:function"]) ??
      pickStr(attrObj["veg:function"]) ??
      pickStr(readBatchColumn(btJson, "tran:function", i, btBinView, btBinLen)) ??
      pickStr(readBatchColumn(btJson, "wtr:function", i, btBinView, btBinLen));
    const layerClass =
      pickStr(attrObj["frn:class"]) ??
      pickStr(attrObj["tran:class"]) ??
      pickStr(attrObj["wtr:class"]) ??
      pickStr(attrObj["veg:class"]) ??
      pickStr(readBatchColumn(btJson, "tran:class", i, btBinView, btBinLen)) ??
      pickStr(readBatchColumn(btJson, "wtr:class", i, btBinView, btBinLen));

    features.push({
      gmlId,
      name,
      featureType,
      address,
      usage,
      detailedUsage,
      buildingClass,
      measuredHeightM,
      storeysAboveGround,
      storeysBelowGround,
      districtsAndZonesType,
      landUseType,
      fireproofStructureType,
      firePreventionZone: firePreventionFromKv,
      buildingCoverageRate,
      floorAreaRate,
      floodRiskDesc,
      floodRiskRank,
      floodDepthM,
      layerFunction,
      layerClass,
    });
  }
  return features;
}

/**
 * 3D Tiles 1.1 生 `.glb` パケットを解析し、glTF ノードの ECEF (glTF Y-up) `translation` から
 * `rtcCenter = [tx, -tz, ty]` を抽出してノード側平行移動をゼロ化する。
 * Three.js `GLTFLoader.parse()` + `computeB3dmLocalTransformMatrix()` へそのまま渡せる形式に正規化する。
 */
export function parseGlbTilePacket(arrayBuffer: ArrayBuffer): B3dmParsedPacket {
  const isTooShort = arrayBuffer.byteLength < 20;
  if (isTooShort) {
    throw new Error("Invalid GLB tile: buffer smaller than 20-byte header");
  }

  const view = new DataView(arrayBuffer);
  const glbMagic = view.getUint32(0, true);
  // 0x46546c67 === "glTF"
  const isGlb = glbMagic === 0x46546c67;
  if (!isGlb) {
    throw new Error(`Invalid GLB tile magic: 0x${glbMagic.toString(16)}`);
  }

  const version = view.getUint32(4, true);
  const jsonChunkLen = view.getUint32(12, true);
  const jsonChunkType = view.getUint32(16, true);
  const decoder = new TextDecoder("utf-8");
  const jsonBytes = new Uint8Array(arrayBuffer, 20, jsonChunkLen);
  const jsonText = decoder.decode(jsonBytes).replace(/\0+$/, "").trim();
  const gltf = JSON.parse(jsonText) as {
    scene?: number;
    scenes?: Array<{ nodes?: number[] }>;
    nodes?: Array<{ translation?: number[] }>;
    extensions?: { CESIUM_RTC?: { center?: number[] } };
    extensionsRequired?: string[];
    extensionsUsed?: string[];
  };

  let rtcCenter: [number, number, number] | null = null;
  const extRtc = gltf.extensions?.CESIUM_RTC?.center;
  if (Array.isArray(extRtc) && extRtc.length === 3) {
    rtcCenter = [Number(extRtc[0]), Number(extRtc[1]), Number(extRtc[2])];
  }

  const nodes = Array.isArray(gltf.nodes) ? gltf.nodes : [];
  const defaultSceneIdx = typeof gltf.scene === "number" ? gltf.scene : 0;
  const rootNodeIndices = gltf.scenes?.[defaultSceneIdx]?.nodes ?? nodes.map((_, i) => i);
  const candidateIndices = rootNodeIndices.length > 0 ? rootNodeIndices : nodes.map((_, i) => i);

  for (let i = 0; i < candidateIndices.length; i++) {
    const node = nodes[candidateIndices[i]];
    const tr = node?.translation;
    const hasEcefTranslation =
      Array.isArray(tr) && tr.length === 3 && Math.hypot(tr[0], tr[1], tr[2]) > 1e5;
    if (!hasEcefTranslation || !tr) {
      continue;
    }
    if (!rtcCenter) {
      // glTF Y-up ECEF (tx, ty, tz) -> ECEF Z-up (tx, -tz, ty)
      rtcCenter = [Number(tr[0]), -Number(tr[2]), Number(tr[1])];
    }
    node.translation = [0, 0, 0];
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
  const binTail = new Uint8Array(arrayBuffer, 20 + jsonChunkLen);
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

  return {
    glbBuffer: outBytes.buffer,
    rtcCenter,
    batchCount: 0,
    gmlIds: [],
    names: [],
    features: [],
  };
}

/**
 * 3D Tiles 1.0 `.b3dm` / 1.1 `.glb` バイナリを magic で自動判別して正規化する。
 */
export function parse3dTilePacket(arrayBuffer: ArrayBuffer): B3dmParsedPacket {
  if (arrayBuffer.byteLength >= 4) {
    const magic = new DataView(arrayBuffer).getUint32(0, true);
    if (magic === 0x46546c67) {
      return parseGlbTilePacket(arrayBuffer);
    }
  }
  return parseB3dmPacket(arrayBuffer);
}

/**
 * 3D Tiles 1.0 `.b3dm` バイナリを解析し、Three.js `GLTFLoader.parse()` 互換の GLB（`CESIUM_RTC` 除去済み）と
 * `RTC_CENTER`・BatchTable 全セマンティック属性を抽出する。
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
  const btBinStart = btStart + btJsonLen;
  const btBinView = btBinLen > 0 ? new DataView(arrayBuffer, btBinStart, btBinLen) : null;

  const glbStart = btBinStart + btBinLen;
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
  const batchLength = typeof ftJson.BATCH_LENGTH === "number" ? ftJson.BATCH_LENGTH : 0;
  const features = extractBatchFeatures(btJson, btBinView, btBinLen, batchLength);

  return {
    glbBuffer: stripped.glbBuffer,
    rtcCenter: stripped.rtcCenter,
    batchCount: Math.max(rawGmlIds.length, features.length),
    gmlIds: rawGmlIds,
    names: rawNames,
    features,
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
    if (hasExplicitBatchId) {
      mesh.userData.plateauBatchIds = rawIds;
    }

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

  // Pass 2: 統合されたフィーチャ 1 件ごとにレイヤー別の除外判定＆単一の接地 deltaY を決定
  const deltaYByFeature = new Map<string, number>();
  const conformHazardFeatures = new Set<string>();
  const culledFeatures = new Set<string>();
  const groundedFeatures: GroundedFeatureRecord[] = [];
  let totalGrounded = 0;
  let totalCulled = 0;
  let totalFloating = 0;
  let maxFloatGap = 0.0;

  const isOverlayNoRoadCull =
    options.layer === "tran_lod3" || options.layer === "ubld" || options.layer === "hazard_flood";
  const isExclusionEligibleLayer = options.layer === "bldg_lod2" || options.layer === "brid_lod2";
  const roadClearanceCenterM =
    options.layer === "frn_lod3" || options.layer === "usecase"
      ? 1.4
      : options.layer === "veg_tree_lod3" || options.layer === "veg_cover_lod3"
        ? 1.2
        : options.layer === "wtr_lod1"
          ? 0.5
          : 2.0;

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
    const shouldCheckExclusionBoxes = options.mode === "hybrid" && isExclusionEligibleLayer;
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

    // 中心＋フットプリント四隅で車道侵入を検査し、大型ビル・都市設備・植生が車道へ張り出すのを防止
    const worldGroundY = options.sampleGroundY(cx, cz);
    const isEnoshimaZone = isInsideEnoshimaRegion(cx, cz);
    const isOnEnoshimaDriveRoad =
      !isOverlayNoRoadCull &&
      isEnoshimaZone &&
      (isPointOnEnoshimaDriveCorridor(cx, cz, 2.8) ||
        isPointOnEnoshimaDriveCorridor(b.minX, b.minZ, 1.2) ||
        isPointOnEnoshimaDriveCorridor(b.maxX, b.minZ, 1.2) ||
        isPointOnEnoshimaDriveCorridor(b.minX, b.maxZ, 1.2) ||
        isPointOnEnoshimaDriveCorridor(b.maxX, b.maxZ, 1.2));
    const isOnDrivableRoad = isOverlayNoRoadCull
      ? false
      : isOnEnoshimaDriveRoad ||
        options.isBlockedByRoad(cx, cz, roadClearanceCenterM) ||
        options.isBlockedByRoad(b.minX, b.minZ, 1.0) ||
        options.isBlockedByRoad(b.maxX, b.minZ, 1.0) ||
        options.isBlockedByRoad(b.minX, b.maxZ, 1.0) ||
        options.isBlockedByRoad(b.maxX, b.maxZ, 1.0);
    const isBridgeLayer = options.layer === "brid_lod2";
    const isOffshoreBridge = isBridgeLayer && isEnoshimaZone && worldGroundY <= 0.2;

    let isFloatingBridgeFragment = false;
    if (isBridgeLayer && !isOffshoreBridge) {
      const demTp = isEnoshimaZone
        ? sampleEnoshimaTerrainY(cx, cz)
        : sampleGreaterTokyoDem1aElevation(cx, cz);
      const relBaseAboveDem = b.minY - demTp;
      const spanHeight = b.maxY - b.minY;
      isFloatingBridgeFragment =
        relBaseAboveDem > MAX_UNSUPPORTED_BRIDGE_BASE_CLEARANCE_M || spanHeight < 3.5;
    }

    const isOffshoreSeaBuilding =
      options.layer === "bldg_lod2" &&
      isEnoshimaZone &&
      !isOnEnoshimaIsland(cx, cz) &&
      worldGroundY <= 0.15;

    const isEnoshimaHazard = options.layer === "hazard_flood" && isEnoshimaZone;
    const isHazardInsideHero =
      isEnoshimaHazard &&
      doesAabbOverlapBox(b.minX, b.maxX, b.minZ, b.maxZ, ENOSHIMA_HERO_EXCLUSION_BOX, 0.0) &&
      b.minX >= ENOSHIMA_HERO_EXCLUSION_BOX.minX &&
      b.maxX <= ENOSHIMA_HERO_EXCLUSION_BOX.maxX &&
      b.minZ >= ENOSHIMA_HERO_EXCLUSION_BOX.minZ &&
      b.maxZ <= ENOSHIMA_HERO_EXCLUSION_BOX.maxZ;

    const shouldCull =
      overlapsMarunouchi ||
      overlapsExclusion ||
      isOnDrivableRoad ||
      isFloatingBridgeFragment ||
      isOffshoreSeaBuilding ||
      isHazardInsideHero;
    if (shouldCull) {
      culledFeatures.add(fKey);
      totalCulled += 1;
      continue;
    }

    const numericBatchId = fKey.startsWith("b:") ? Number(fKey.slice(2)) : -1;
    const featureAttrs =
      numericBatchId >= 0 && options.features ? (options.features[numericBatchId] ?? null) : null;

    let targetBaseY = worldGroundY - BUILDING_FOUNDATION_EMBED_M;
    if (isEnoshimaHazard) {
      // 沿岸津波・高潮・内水ポリゴンは高台重心へ一括浮上させず、Pass 3 で頂点単位に地形沿いへ投影する
      conformHazardFeatures.add(fKey);
      targetBaseY = b.minY;
    } else if (isOffshoreBridge) {
      // 江ノ島大橋・弁天橋等の海上橋梁は実測 TP 標高を保持して水面上に橋桁を通す
      const hasValidBridgeElevation = b.minY >= -5.0 && b.minY <= 15.0;
      targetBaseY = hasValidBridgeElevation ? b.minY : worldGroundY - BRIDGE_FOUNDATION_EMBED_M;
    } else if (isBridgeLayer) {
      targetBaseY = worldGroundY - BRIDGE_FOUNDATION_EMBED_M;
    } else if (options.layer === "veg_tree_lod3") {
      targetBaseY = worldGroundY - 0.15;
    } else if (options.layer === "veg_cover_lod3") {
      targetBaseY = worldGroundY + 0.02;
    } else if (options.layer === "frn_lod3") {
      targetBaseY = worldGroundY - 0.06;
    } else if (options.layer === "wtr_lod1") {
      targetBaseY = worldGroundY - 0.18;
    } else if (options.layer === "tran_lod3") {
      targetBaseY = worldGroundY + 0.045;
    } else if (options.layer === "ubld") {
      targetBaseY = worldGroundY - 6.5;
    } else if (options.layer === "hazard_flood") {
      targetBaseY = worldGroundY + resolveFloodPolygonDepthM(featureAttrs);
    } else if (options.layer === "usecase") {
      targetBaseY = worldGroundY - 0.5;
    }

    const deltaY = targetBaseY - b.minY;
    deltaYByFeature.set(fKey, deltaY);

    const groundedMinY = b.minY + deltaY;
    const shouldCheckFloating =
      !isOffshoreBridge &&
      (options.layer === "bldg_lod2" ||
        options.layer === "brid_lod2" ||
        options.layer === "veg_tree_lod3" ||
        options.layer === "frn_lod3" ||
        options.layer === "usecase");
    const floatGap = shouldCheckFloating ? Math.max(0.0, groundedMinY - worldGroundY) : 0.0;
    if (floatGap > maxFloatGap) {
      maxFloatGap = floatGap;
    }
    if (floatGap > 0.05) {
      totalFloating += 1;
    }
    if (numericBatchId >= 0) {
      groundedFeatures.push({
        batchId: numericBatchId,
        cx,
        cz,
        minX: b.minX,
        maxX: b.maxX,
        minY: b.minY + deltaY,
        maxY: b.maxY + deltaY,
        minZ: b.minZ,
        maxZ: b.maxZ,
        radiusM: Math.max(2, Math.hypot(b.maxX - b.minX, b.maxZ - b.minZ) * 0.5),
        heightM: Math.max(0, b.maxY - b.minY),
      });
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
    const hazardDroppedVerts = new Uint8Array(vertCount);

    for (let v = 0; v < vertCount; v++) {
      const fKey = featureKeys[v];
      if (culledFeatures.has(fKey)) {
        meshHasCulledVert = true;
        continue;
      }
      let nextY: number;
      if (conformHazardFeatures.has(fKey)) {
        const vx = posAttr.getX(v);
        const vz = posAttr.getZ(v);
        const gy = options.sampleGroundY(vx, vz);
        const shouldDropHazardVert = isInsideEnoshimaHeroBox(vx, vz) || gy > 11.5;
        if (shouldDropHazardVert) {
          hazardDroppedVerts[v] = 1;
          meshHasCulledVert = true;
          continue;
        }
        nextY = gy + 0.08;
      } else {
        const dy = deltaYByFeature.get(fKey) ?? 0;
        nextY = posAttr.getY(v) + dy;
      }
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
        if (culledFeatures.has(featureKeys[v]) || hazardDroppedVerts[v] === 1) {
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
          culledFeatures.has(featureKeys[i2]) ||
          hazardDroppedVerts[i0] === 1 ||
          hazardDroppedVerts[i1] === 1 ||
          hazardDroppedVerts[i2] === 1;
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
    groundedFeatures,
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
 * 東京特別区 23 区すべての代表的な境界中心（最寄り区から段階的に tileset.json / GeoJSON / CZML をロードするため）。
 */
export const WARD_APPROX_CENTERS: Readonly<
  Record<string, { lat: number; lon: number; radiusM: number }>
> = {
  "13101": { lat: 35.694, lon: 139.754, radiusM: 3200 }, // 千代田
  "13102": { lat: 35.671, lon: 139.772, radiusM: 3200 }, // 中央
  "13103": { lat: 35.658, lon: 139.751, radiusM: 4200 }, // 港
  "13104": { lat: 35.694, lon: 139.703, radiusM: 4200 }, // 新宿
  "13105": { lat: 35.718, lon: 139.749, radiusM: 3200 }, // 文京
  "13106": { lat: 35.713, lon: 139.78, radiusM: 3200 }, // 台東
  "13107": { lat: 35.711, lon: 139.811, radiusM: 3800 }, // 墨田
  "13108": { lat: 35.65, lon: 139.805, radiusM: 5200 }, // 江東
  "13109": { lat: 35.619, lon: 139.738, radiusM: 4200 }, // 品川
  "13110": { lat: 35.641, lon: 139.698, radiusM: 3800 }, // 目黒
  "13111": { lat: 35.561, lon: 139.716, radiusM: 5800 }, // 大田
  "13112": { lat: 35.646, lon: 139.653, radiusM: 5500 }, // 世田谷
  "13113": { lat: 35.664, lon: 139.698, radiusM: 3800 }, // 渋谷
  "13114": { lat: 35.707, lon: 139.664, radiusM: 4000 }, // 中野
  "13115": { lat: 35.699, lon: 139.636, radiusM: 4500 }, // 杉並
  "13116": { lat: 35.729, lon: 139.714, radiusM: 3600 }, // 豊島
  "13117": { lat: 35.753, lon: 139.734, radiusM: 4200 }, // 北
  "13118": { lat: 35.736, lon: 139.783, radiusM: 3200 }, // 荒川
  "13119": { lat: 35.751, lon: 139.709, radiusM: 4500 }, // 板橋
  "13120": { lat: 35.736, lon: 139.652, radiusM: 5200 }, // 練馬
  "13121": { lat: 35.775, lon: 139.804, radiusM: 5600 }, // 足立
  "13122": { lat: 35.743, lon: 139.847, radiusM: 4800 }, // 葛飾
  "13123": { lat: 35.707, lon: 139.868, radiusM: 5800 }, // 江戸川
  "14204": { lat: 35.319, lon: 139.546, radiusM: 5800 }, // 鎌倉市
  "14205": { lat: 35.339, lon: 139.488, radiusM: 6800 }, // 藤沢市（江ノ島含む）
};

function resolveDefaultEnabledLayers(
  mode: Plateau3DTilesMode,
  quality: GraphicsQuality,
): Set<Plateau3DTileLayerId> {
  const layers = new Set<Plateau3DTileLayerId>(["bldg_lod2"]);
  if (quality === "medium" || quality === "high") {
    layers.add("wtr_lod1");
  }
  if (quality === "high") {
    layers.add("veg_cover_lod3");
    layers.add("frn_lod3");
  }
  if (mode === "full_lod2") {
    layers.add("brid_lod2");
  }
  return layers;
}

export interface PlateauPhysicsContext {
  readonly world: RAPIER.World;
  readonly rapier: typeof RAPIER;
  readonly staticBody: RAPIER.RigidBody;
}

export interface Plateau3DTilesStreamerOptions {
  readonly mode?: Plateau3DTilesMode;
  readonly thematicMode?: PlateauThematicMode;
  readonly enabledLayers?: ReadonlyArray<Plateau3DTileLayerId>;
  readonly quality?: GraphicsQuality;
  readonly exclusionBoxes?: ReadonlyArray<ExclusionBox2D>;
  readonly sampleGroundY?: (x: number, z: number) => number;
  readonly isBlockedByRoad?: (x: number, z: number, clearanceM: number) => boolean;
  readonly physics?: PlateauPhysicsContext;
  readonly onBuildingTileCoverageChange?: (tileId: string, bounds: ExclusionBox2D | null) => void;
  readonly maxConcurrentDownloads?: number;
  readonly networkEnabled?: boolean;
}

/**
 * 層別 LRU タイル上限バジェット。
 * Why 単一グローバル上限を使わないか: 補助層（街具・植被・洪水）が増えると主役である `bldg_lod2` 建物タイルが
 * 追い出され、視界内のビルが欠落するため。
 */
export const PER_LAYER_LRU_BUDGET: Record<
  Plateau3DTileLayerId,
  { readonly high: number; readonly medium: number; readonly low: number }
> = {
  bldg_lod2: { high: 56, medium: 32, low: 14 },
  wtr_lod1: { high: 12, medium: 8, low: 0 },
  veg_cover_lod3: { high: 12, medium: 6, low: 0 },
  frn_lod3: { high: 10, medium: 0, low: 0 },
  veg_tree_lod3: { high: 8, medium: 4, low: 0 },
  brid_lod2: { high: 12, medium: 6, low: 0 },
  tran_lod3: { high: 16, medium: 8, low: 0 },
  ubld: { high: 10, medium: 6, low: 4 },
  hazard_flood: { high: 20, medium: 12, low: 6 },
  usecase: { high: 10, medium: 6, low: 0 },
};

/**
 * 接地済み建築物群から外周プロシージャル箱建物を抑止するための 2D カバレッジ矩形を算出する。
 */
export function computeFeatureCoverageBounds(
  groundedFeatures: ReadonlyArray<GroundedFeatureRecord>,
): ExclusionBox2D | null {
  if (groundedFeatures.length === 0) {
    return null;
  }
  let minX = Number.POSITIVE_INFINITY;
  let maxX = Number.NEGATIVE_INFINITY;
  let minZ = Number.POSITIVE_INFINITY;
  let maxZ = Number.NEGATIVE_INFINITY;
  for (let i = 0; i < groundedFeatures.length; i++) {
    const gf = groundedFeatures[i];
    if (gf.minX < minX) minX = gf.minX;
    if (gf.maxX > maxX) maxX = gf.maxX;
    if (gf.minZ < minZ) minZ = gf.minZ;
    if (gf.maxZ > maxZ) maxZ = gf.maxZ;
  }
  if (
    !Number.isFinite(minX) ||
    !Number.isFinite(maxX) ||
    !Number.isFinite(minZ) ||
    !Number.isFinite(maxZ)
  ) {
    return null;
  }
  return { minX, maxX, minZ, maxZ };
}

/**
 * 国土交通省 Project PLATEAU 全 25 自治体（東京23区・鎌倉市・藤沢市）・全 10 層 3D Tiles 1.0 ランタイムストリーミングエンジン。
 */
export class Plateau3DTilesStreamer {
  public readonly group = new THREE.Group();

  private mode: Plateau3DTilesMode;
  private thematicMode: PlateauThematicMode;
  private enabledLayers: Set<Plateau3DTileLayerId>;
  private hasExplicitLayerSelection: boolean;
  private quality: GraphicsQuality;
  private readonly exclusionBoxes: ReadonlyArray<ExclusionBox2D>;
  private readonly sampleGroundY: (x: number, z: number) => number;
  private readonly isBlockedByRoad: (x: number, z: number, clearanceM: number) => boolean;
  private readonly physics: PlateauPhysicsContext | null;
  private readonly onBuildingTileCoverageChange:
    | ((tileId: string, bounds: ExclusionBox2D | null) => void)
    | null;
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
  private readonly facadeNightUniform = { value: 0.0 };
  private lastScanMs = 0;
  private disposed = false;

  constructor(options: Plateau3DTilesStreamerOptions = {}) {
    this.group.name = "Plateau3DTilesStreamerRoot";
    this.mode = options.mode ?? "hybrid";
    this.thematicMode = options.thematicMode ?? "realistic";
    this.quality = options.quality ?? "high";
    this.hasExplicitLayerSelection = Boolean(options.enabledLayers);
    this.enabledLayers = options.enabledLayers
      ? new Set(options.enabledLayers)
      : resolveDefaultEnabledLayers(this.mode, this.quality);
    this.exclusionBoxes = options.exclusionBoxes ?? [];
    this.sampleGroundY = options.sampleGroundY ?? ((x, z) => sampleWorldGroundY(x, z));
    this.isBlockedByRoad = options.isBlockedByRoad ?? (() => false);
    this.physics = options.physics ?? null;
    this.onBuildingTileCoverageChange = options.onBuildingTileCoverageChange ?? null;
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
    if (!this.hasExplicitLayerSelection) {
      this.enabledLayers = resolveDefaultEnabledLayers(nextMode, this.quality);
    }
    this.evictAllLoadedLeaves();
    logger.info("plateau3dTiles", "mode_changed", "PLATEAU 3D Tiles ストリーミングモード切替", {
      mode: nextMode,
    });
  }

  public getMode(): Plateau3DTilesMode {
    return this.mode;
  }

  public getThematicMode(): PlateauThematicMode {
    return this.thematicMode;
  }

  public setThematicMode(nextMode: PlateauThematicMode): void {
    if (this.thematicMode === nextMode) {
      return;
    }
    this.thematicMode = nextMode;
    for (const entry of this.loadedLeaves.values()) {
      if (entry.tile.layer === "bldg_lod2") {
        this.applyThematicModeToLeaf(entry);
      }
    }
    logger.info("plateau3dTiles", "thematic_mode_changed", "PLATEAU 建築テーマ着色切替", {
      thematicMode: nextMode,
    });
  }

  public getEnabledLayers(): ReadonlyArray<Plateau3DTileLayerId> {
    return Array.from(this.enabledLayers);
  }

  public isLayerEnabled(layer: Plateau3DTileLayerId): boolean {
    return this.enabledLayers.has(layer);
  }

  public setLayerEnabled(layer: Plateau3DTileLayerId, enabled: boolean): void {
    this.hasExplicitLayerSelection = true;
    const wasEnabled = this.enabledLayers.has(layer);
    if (wasEnabled === enabled) {
      return;
    }
    if (enabled) {
      this.enabledLayers.add(layer);
    } else {
      this.enabledLayers.delete(layer);
      for (const [id, entry] of this.loadedLeaves.entries()) {
        if (entry.tile.layer === layer) {
          this.evictLeafEntry(entry);
          this.loadedLeaves.delete(id);
        }
      }
    }
    this.lastScanMs = 0;
    logger.info("plateau3dTiles", "layer_toggled", "PLATEAU 3D Tiles レイヤー切替", {
      layer,
      enabled,
    });
  }

  public setGraphicsQuality(quality: GraphicsQuality): void {
    this.quality = quality;
    if (!this.hasExplicitLayerSelection) {
      this.enabledLayers = resolveDefaultEnabledLayers(this.mode, quality);
    }
    this.enforceLruBudget();
  }

  /**
   * ロード済み `bldg_lod2` リーフ内の接地済み建築物から最寄りのセマンティック情報を検索する。
   */
  public queryNearestStreamedBuilding(
    x: number,
    z: number,
    maxDistM = 140,
  ): StreamedBuildingQueryResult | null {
    let best: StreamedBuildingQueryResult | null = null;
    let bestDist = maxDistM;

    for (const entry of this.loadedLeaves.values()) {
      if (entry.tile.layer !== "bldg_lod2" || !entry.group.visible) {
        continue;
      }
      for (let i = 0; i < entry.groundedFeatures.length; i++) {
        const gf = entry.groundedFeatures[i];
        const attrs = entry.features[gf.batchId];
        if (!attrs) {
          continue;
        }
        const d = Math.max(0, Math.hypot(gf.cx - x, gf.cz - z) - gf.radiusM);
        if (d < bestDist) {
          bestDist = d;
          best = {
            attributes: attrs,
            distanceM: Math.round(d * 10) / 10,
            wardCode: entry.tile.wardCode,
            centerX: gf.cx,
            centerZ: gf.cz,
            heightM: gf.heightM,
          };
        }
      }
    }
    return best;
  }

  public setNightFactor(nightFactor: number): void {
    this.nightFactor = Math.max(0, Math.min(1, nightFactor));
    this.facadeNightUniform.value = this.nightFactor;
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
    let activeTransitionCount = 0;
    let activeBuildingColliderCount = 0;
    const activeTilesByLayer: Record<string, number> = {};
    for (const entry of this.loadedLeaves.values()) {
      totalTris += entry.triangles;
      activeBuildingColliderCount += entry.colliders.length;
      activeTilesByLayer[entry.tile.layer] = (activeTilesByLayer[entry.tile.layer] ?? 0) + 1;
      if (entry.emergeProgress < 1) {
        activeTransitionCount += 1;
      }
    }
    const audit = this.getGroundingAudit();
    return {
      mode: this.mode,
      thematicMode: this.thematicMode,
      enabled: this.mode !== "off" && this.networkEnabled,
      enabledLayers: Array.from(this.enabledLayers),
      catalogWardCount: getUrbanOpenData().plateau3dTilesCatalog.length,
      loadedTilesets: this.loadedTilesetKeys.size,
      indexedLeafTiles: this.indexedLeaves.size,
      activeLeafTiles: this.loadedLeaves.size,
      activeTransitionCount,
      inFlightDownloads: this.inFlightCount,
      failedRequests: this.failedRequests,
      totalLoadedTriangles: totalTris,
      groundedBuildingCount: audit.totalGroundedBuildings,
      culledOverlapBuildingCount: audit.totalCulledBuildings,
      floatingBuildingCount: audit.floatingBuildingCount,
      activeBuildingColliderCount,
      activeTilesByLayer,
    };
  }

  /**
   * ロード済みリーフ `.b3dm` の滑らかな出現トランジションを毎フレーム進行させる。
   */
  public advanceTransitions(deltaSeconds: number): void {
    const isInactive = this.disposed || this.mode === "off";
    if (isInactive) {
      return;
    }
    const clampedDt = Math.max(0, Math.min(0.1, deltaSeconds));
    if (clampedDt <= 0) {
      return;
    }
    for (const entry of this.loadedLeaves.values()) {
      if (entry.emergeProgress >= 1) {
        continue;
      }
      entry.emergeProgress = Math.min(1, entry.emergeProgress + clampedDt * 2.85);
      entry.group.position.y = computeEmergeOffsetY(entry.emergeProgress);
    }
  }

  /**
   * 起動直後やワープ・画質変更直後にクールダウンを無視して即時スキャンを開始する。
   */
  public prewarmAround(playerX: number, playerZ: number, headingAngleRad?: number): void {
    this.update(playerX, playerZ, { headingAngleRad, forceScan: true });
  }

  /**
   * プレイヤー現在地 `(playerX, playerZ)` および進行方向に応じて、近傍区の PLATEAU 2025 tileset.json および
   * リーフ `.b3dm` を前方優先ストリーミング・LRU 退避する。
   */
  public update(playerX: number, playerZ: number, options?: Plateau3DTilesUpdateOptions): void {
    const isInactive = this.disposed || this.mode === "off" || !this.networkEnabled;
    if (isInactive) {
      return;
    }

    const nowMs = typeof performance !== "undefined" ? performance.now() : Date.now();
    const isTooSoon = !options?.forceScan && nowMs - this.lastScanMs < 300;
    if (isTooSoon) {
      return;
    }
    this.lastScanMs = nowMs;

    const catalog = getUrbanOpenData().plateau3dTilesCatalog;
    const hasCatalog = catalog.length > 0;
    if (!hasCatalog) {
      return;
    }

    const velocityX = options?.velocityX ?? 0;
    const velocityZ = options?.velocityZ ?? 0;
    const speedMs = Math.hypot(velocityX, velocityZ);
    const hasVelocity = speedMs > 1.2;
    const hasHeading = options?.headingAngleRad !== undefined;
    const dirX = hasVelocity
      ? velocityX / speedMs
      : hasHeading
        ? Math.sin(options!.headingAngleRad!)
        : 0;
    const dirZ = hasVelocity
      ? velocityZ / speedMs
      : hasHeading
        ? Math.cos(options!.headingAngleRad!)
        : 0;
    const hasForward = hasVelocity || hasHeading;
    const lookaheadM = hasForward ? Math.min(260, Math.max(40, speedMs * 4.0 + 40)) : 0;
    const predX = playerX + dirX * lookaheadM;
    const predZ = playerZ + dirZ * lookaheadM;

    const playerWgs = localToWgs84(playerX, playerZ);
    const maxTilesetRangeM =
      this.quality === "low" ? 1800 : this.quality === "medium" ? 2600 : 3400;

    // 1. プレイヤー現在地・予測到達地点の近傍区の tileset.json を遅延取得
    for (let i = 0; i < catalog.length; i++) {
      const ward = catalog[i];
      const approx = WARD_APPROX_CENTERS[ward.wardCode];
      if (!approx) {
        continue;
      }
      const wardLocal = wgs84ToLocal(approx.lat, approx.lon);
      const distToWardFromPlayer = Math.hypot(playerX - wardLocal.x, playerZ - wardLocal.z);
      const distToWardFromPred = Math.hypot(predX - wardLocal.x, predZ - wardLocal.z);
      const isWardNear =
        Math.min(distToWardFromPlayer, distToWardFromPred) <= approx.radiusM + maxTilesetRangeM;
      if (!isWardNear) {
        continue;
      }
      this.ensureWardTilesetsLoaded(ward);
    }

    // 2. インデックス済みリーフタイルからレイヤー別取得半径＆進行方向優先度順で近傍候補を選出
    const baseLeafRadiusM = this.quality === "low" ? 420 : this.quality === "medium" ? 680 : 950;
    const candidates: Array<{ tile: IndexedLeafTile; priorityDist: number }> = [];

    for (const tile of this.indexedLeaves.values()) {
      if (!this.enabledLayers.has(tile.layer)) {
        continue;
      }
      const layerRadiusM = this.resolveLayerFetchRadiusM(tile.layer, baseLeafRadiusM);
      if (PER_LAYER_LRU_BUDGET[tile.layer][this.quality] <= 0) {
        continue;
      }
      const priority = computeLeafTilePriorityDistance({
        tileCenterX: tile.centerX,
        tileCenterZ: tile.centerZ,
        tileRadiusM: tile.radiusM,
        playerX,
        playerZ,
        forwardX: dirX,
        forwardZ: dirZ,
        lookaheadM,
      });
      const isInRadialRange = priority.radialDistM <= layerRadiusM;
      const isInForwardCone =
        hasForward &&
        priority.forwardAlignment >= 0.25 &&
        priority.predDistM <= layerRadiusM * 0.9 &&
        priority.radialDistM <= layerRadiusM + lookaheadM * 0.85;
      if (!isInRadialRange && !isInForwardCone) {
        continue;
      }
      const isFullyExcluded = this.isTileCompletelyExcluded(tile);
      if (isFullyExcluded) {
        continue;
      }
      const existing = this.loadedLeaves.get(tile.id);
      if (existing) {
        existing.lastUsedMs = nowMs;
        const shouldShow = existing.triangles > 0;
        existing.group.visible = shouldShow;
        this.syncEntryColliderEnabled(existing, shouldShow);
        continue;
      }
      const canEnqueue = !this.loadingLeafIds.has(tile.id) && !this.failedUrls.has(tile.url);
      if (canEnqueue) {
        // 建築レイヤーが他レイヤーのダウンロード待ちで遅延しないよう -120m の優先ボーナスを付与
        const layerBonus = tile.layer === "bldg_lod2" ? -120 : 0;
        candidates.push({ tile, priorityDist: priority.effectivePriorityDistM + layerBonus });
      }
    }

    // 進行方向予測を考慮した優先距離の昇順にロードキュー投入
    candidates.sort((a, b) => a.priorityDist - b.priorityDist);
    for (let i = 0; i < candidates.length; i++) {
      const reachedConcurrency = this.inFlightCount >= this.maxConcurrentDownloads;
      if (reachedConcurrency) {
        break;
      }
      void this.loadLeafTile(candidates[i].tile, nowMs, playerWgs.lat);
    }

    // 範囲外タイルを非表示化し、LRU バジェットを超えたら解放
    for (const entry of this.loadedLeaves.values()) {
      const layerRadiusM = this.resolveLayerFetchRadiusM(entry.tile.layer, baseLeafRadiusM);
      const hideDistM = layerRadiusM + Math.max(260, lookaheadM + 140);
      const d =
        Math.hypot(entry.tile.centerX - playerX, entry.tile.centerZ - playerZ) - entry.tile.radiusM;
      if (d > hideDistM || !this.enabledLayers.has(entry.tile.layer)) {
        entry.group.visible = false;
        this.syncEntryColliderEnabled(entry, false);
      }
    }
    this.enforceLruBudget();
  }

  private resolveLayerFetchRadiusM(layer: Plateau3DTileLayerId, baseLeafRadiusM: number): number {
    if (layer === "bldg_lod2") return baseLeafRadiusM;
    if (layer === "wtr_lod1" || layer === "hazard_flood" || layer === "ubld") {
      return Math.min(baseLeafRadiusM, 850);
    }
    if (
      layer === "veg_cover_lod3" ||
      layer === "tran_lod3" ||
      layer === "brid_lod2" ||
      layer === "usecase"
    ) {
      return Math.min(baseLeafRadiusM, 520);
    }
    // frn_lod3 / veg_tree_lod3 は単価が重いため近距離に絞る
    return Math.min(baseLeafRadiusM, 280);
  }

  private isTileCompletelyExcluded(tile: IndexedLeafTile): boolean {
    if (!this.enabledLayers.has(tile.layer)) {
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
    const shouldCheckExclusion =
      this.mode === "hybrid" && (tile.layer === "bldg_lod2" || tile.layer === "brid_lod2");
    if (!shouldCheckExclusion) {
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
    const targets: Array<{
      layer: Plateau3DTileLayerId;
      url: string | null;
      fallbackUrls?: string[];
      keySuffix?: string;
    }> = [];

    if (this.enabledLayers.has("bldg_lod2")) {
      const candidates = [
        ward.bldgLod2TextureUrl,
        ward.bldgLod2NoTextureUrl,
        ward.bldgLod1Url,
      ].filter((u): u is string => Boolean(u));
      if (candidates.length > 0) {
        targets.push({
          layer: "bldg_lod2",
          url: candidates[0],
          fallbackUrls: candidates.slice(1),
        });
      }
    }
    if (this.enabledLayers.has("brid_lod2")) {
      targets.push({ layer: "brid_lod2", url: ward.bridLod3Url ?? ward.bridLod2Url });
    }
    if (this.enabledLayers.has("veg_tree_lod3")) {
      targets.push({ layer: "veg_tree_lod3", url: ward.vegTreeLod3Url });
    }
    if (this.enabledLayers.has("veg_cover_lod3")) {
      targets.push({ layer: "veg_cover_lod3", url: ward.vegCoverLod3Url });
    }
    if (this.enabledLayers.has("frn_lod3")) {
      targets.push({ layer: "frn_lod3", url: ward.frnLod3Url });
    }
    if (this.enabledLayers.has("wtr_lod1")) {
      targets.push({ layer: "wtr_lod1", url: ward.wtrLod1Url });
    }
    if (this.enabledLayers.has("tran_lod3")) {
      targets.push({ layer: "tran_lod3", url: ward.tranLod3Url, keySuffix: "road" });
      targets.push({ layer: "tran_lod3", url: ward.trkLod3Url, keySuffix: "walk" });
    }
    if (this.enabledLayers.has("ubld")) {
      targets.push({ layer: "ubld", url: ward.ubldLod1Url ?? ward.ubldLod4Url });
    }
    if (this.enabledLayers.has("hazard_flood")) {
      for (let idx = 0; idx < ward.fldL2Urls.length; idx++) {
        targets.push({
          layer: "hazard_flood",
          url: ward.fldL2Urls[idx].url,
          keySuffix: `fld_${idx}`,
        });
      }
      targets.push({ layer: "hazard_flood", url: ward.htdUrl, keySuffix: "htd" });
      targets.push({ layer: "hazard_flood", url: ward.tnmUrl, keySuffix: "tnm" });
      targets.push({ layer: "hazard_flood", url: ward.ifldUrl, keySuffix: "ifld" });
    }
    if (this.enabledLayers.has("usecase")) {
      for (let idx = 0; idx < ward.usecase3dTilesUrls.length; idx++) {
        targets.push({
          layer: "usecase",
          url: ward.usecase3dTilesUrls[idx].url,
          keySuffix: `uc_${idx}`,
        });
      }
    }

    for (let i = 0; i < targets.length; i++) {
      const target = targets[i];
      if (!target.url) {
        continue;
      }
      const key = `${ward.wardCode}:${target.layer}${target.keySuffix ? `:${target.keySuffix}` : ""}`;
      const isAlreadyHandled =
        this.loadedTilesetKeys.has(key) ||
        this.loadingTilesetKeys.has(key) ||
        this.failedUrls.has(target.url);
      if (isAlreadyHandled) {
        continue;
      }
      this.loadingTilesetKeys.add(key);
      void this.fetchAndIndexTileset(
        ward.wardCode,
        target.layer,
        target.url,
        key,
        0,
        target.fallbackUrls ?? [],
      );
    }
  }

  private async fetchAndIndexTileset(
    wardCode: string,
    layer: Plateau3DTileLayerId,
    tilesetUrl: string,
    key: string,
    depth: number,
    fallbackUrls: ReadonlyArray<string> = [],
  ): Promise<void> {
    const shouldAbort = this.disposed || depth > 3;
    if (shouldAbort) {
      return;
    }
    try {
      const res = await fetch(tilesetUrl);
      if (!res.ok) {
        this.failedUrls.add(tilesetUrl);
        if (fallbackUrls.length > 0) {
          await this.fetchAndIndexTileset(
            wardCode,
            layer,
            fallbackUrls[0],
            key,
            depth,
            fallbackUrls.slice(1),
          );
          return;
        }
        this.failedRequests += 1;
        return;
      }
      const json = (await res.json()) as { root?: RawTilesetNode };
      if (!json.root) {
        if (fallbackUrls.length > 0) {
          await this.fetchAndIndexTileset(
            wardCode,
            layer,
            fallbackUrls[0],
            key,
            depth,
            fallbackUrls.slice(1),
          );
          return;
        }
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
          void this.fetchAndIndexTileset(wardCode, layer, subUrl, subKey, depth + 1, []);
        }
      }
    } catch {
      this.failedUrls.add(tilesetUrl);
      if (fallbackUrls.length > 0) {
        await this.fetchAndIndexTileset(
          wardCode,
          layer,
          fallbackUrls[0],
          key,
          depth,
          fallbackUrls.slice(1),
        );
        return;
      }
      this.failedRequests += 1;
    } finally {
      this.loadingTilesetKeys.delete(key);
    }
  }

  private collectLeavesFromNode(
    wardCode: string,
    layer: Plateau3DTileLayerId,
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
    const lowerUri = uri?.toLowerCase() ?? "";
    const isLeafB3dmOrGlb =
      isLeafNode && Boolean(uri) && (lowerUri.endsWith(".b3dm") || lowerUri.endsWith(".glb"));
    if (isLeafB3dmOrGlb && uri) {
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

  private applyThematicModeToLeaf(entry: LoadedLeafEntry): void {
    const isRealistic = this.thematicMode === "realistic";
    entry.group.traverse((child) => {
      const mesh = child as THREE.Mesh;
      if (!mesh.isMesh || !mesh.geometry) {
        return;
      }
      const mats = Array.isArray(mesh.material) ? mesh.material : [mesh.material];
      const batchIds = mesh.userData.plateauBatchIds as Int32Array | undefined;
      const posAttr = mesh.geometry.getAttribute("position");

      if (isRealistic) {
        for (let i = 0; i < mats.length; i++) {
          const mat = mats[i] as THREE.MeshStandardMaterial;
          if (!mat || !("roughness" in mat)) continue;
          const saved = mat.userData as {
            origMap?: THREE.Texture | null;
            origEmissiveMap?: THREE.Texture | null;
            origColorHex?: number;
          };
          if (saved.origMap !== undefined) {
            mat.map = saved.origMap;
          }
          if (saved.origEmissiveMap !== undefined) {
            mat.emissiveMap = saved.origEmissiveMap;
          }
          if (saved.origColorHex !== undefined) {
            mat.color.setHex(saved.origColorHex);
          }
          mat.vertexColors = false;
          mat.needsUpdate = true;
        }
        return;
      }

      if (posAttr) {
        const vertCount = posAttr.count;
        const colors = new Float32Array(vertCount * 3);
        const tmpColor = new THREE.Color();
        const heightMap = new Map<number, number>();
        for (let f = 0; f < entry.groundedFeatures.length; f++) {
          heightMap.set(entry.groundedFeatures[f].batchId, entry.groundedFeatures[f].heightM);
        }
        for (let v = 0; v < vertCount; v++) {
          const bid = batchIds ? batchIds[v] : -1;
          const attrs = bid >= 0 ? (entry.features[bid] ?? null) : null;
          const hex = resolvePlateauThematicColor(
            this.thematicMode,
            attrs,
            heightMap.get(bid) ?? 20,
          );
          tmpColor.setHex(hex);
          colors[v * 3] = tmpColor.r;
          colors[v * 3 + 1] = tmpColor.g;
          colors[v * 3 + 2] = tmpColor.b;
        }
        mesh.geometry.setAttribute("color", new THREE.BufferAttribute(colors, 3));
      }

      for (let i = 0; i < mats.length; i++) {
        const mat = mats[i] as THREE.MeshStandardMaterial;
        if (!mat || !("roughness" in mat)) continue;
        const saved = mat.userData as {
          origMap?: THREE.Texture | null;
          origEmissiveMap?: THREE.Texture | null;
          origColorHex?: number;
        };
        if (saved.origMap === undefined) {
          saved.origMap = mat.map ?? null;
          saved.origEmissiveMap = mat.emissiveMap ?? null;
          saved.origColorHex = mat.color.getHex();
        }
        mat.map = null;
        mat.emissiveMap = null;
        mat.color.setHex(0xffffff);
        mat.vertexColors = true;
        mat.needsUpdate = true;
      }
    });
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
      const packet = parse3dTilePacket(rawBuf);
      const loader = createGltfLoader({ withDraco: true });
      const gltf = await new Promise<{ scene: THREE.Group }>((resolve, reject) => {
        loader.parse(packet.glbBuffer, "", resolve, reject);
      });
      if (this.disposed || !this.enabledLayers.has(tile.layer)) {
        this.disposeObject3D(gltf.scene);
        return;
      }

      // ワールド座標ベイク＋_batchid 1 フィーチャ単位での厳密地面接地＆重複除外
      const grounding = groundB3dmSceneToWorldTerrain(gltf.scene, {
        rtcCenter: packet.rtcCenter,
        layer: tile.layer,
        mode: this.mode,
        exclusionBoxes: this.exclusionBoxes,
        sampleGroundY: this.sampleGroundY,
        isBlockedByRoad: this.isBlockedByRoad,
        features: packet.features,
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
        mesh.receiveShadow = tile.layer !== "ubld" && tile.layer !== "hazard_flood";
        if (tile.layer === "ubld") {
          mesh.renderOrder = 5;
        }

        const mats = Array.isArray(mesh.material) ? mesh.material : [mesh.material];
        for (let i = 0; i < mats.length; i++) {
          const mat = mats[i] as THREE.MeshStandardMaterial;
          const isStandardMat = Boolean(mat) && "roughness" in mat;
          if (!isStandardMat) {
            continue;
          }
          const isGroundLayer =
            tile.layer === "tran_lod3" ||
            tile.layer === "veg_cover_lod3" ||
            tile.layer === "hazard_flood";
          const layerTextureTier = isGroundLayer ? "ground" : "building";
          if (mat.map) {
            mat.map.colorSpace = THREE.SRGBColorSpace;
            applyTextureAnisotropy(mat.map, layerTextureTier, { ensureTrilinearMipmaps: true });
          }
          if (mat.emissiveMap) {
            mat.emissiveMap.colorSpace = THREE.SRGBColorSpace;
            applyTextureAnisotropy(mat.emissiveMap, layerTextureTier, {
              ensureTrilinearMipmaps: true,
            });
          }
          for (const dataTex of [
            mat.normalMap,
            mat.roughnessMap,
            mat.metalnessMap,
            mat.aoMap,
            mat.bumpMap,
            mat.alphaMap,
          ]) {
            if (dataTex) {
              dataTex.colorSpace = THREE.NoColorSpace;
              applyTextureAnisotropy(dataTex, layerTextureTier, { ensureTrilinearMipmaps: true });
            }
          }

          if (tile.layer === "bldg_lod2") {
            mat.roughness = mat.map ? 0.62 : 0.82;
            mat.metalness = mat.map ? 0.12 : 0.06;
            if (mat.map) {
              mat.emissive = new THREE.Color(0xfff1d6);
              mat.emissiveMap = mat.map;
              mat.emissiveIntensity = 0.03 + this.nightFactor * 0.42;
              mat.envMapIntensity = 1.25;
              emissiveMaterials.push(mat);
            } else {
              // 無テクスチャの下層壁・一般建築プリミティブにワールド空間ファサードシェーダーを注入
              mat.color.setHex(0xffffff);
              applyUntexturedFacadeShader(mat, this.facadeNightUniform);
            }
          } else if (tile.layer === "brid_lod2") {
            mat.roughness = 0.78;
            mat.metalness = 0.14;
            mat.envMapIntensity = 0.65;
          } else if (tile.layer === "wtr_lod1") {
            mat.color.setHex(0x1e5c78);
            mat.roughness = 0.15;
            mat.metalness = 0.35;
            mat.envMapIntensity = 1.35;
            mat.transparent = true;
            mat.opacity = 0.78;
          } else if (tile.layer === "veg_cover_lod3") {
            mat.roughness = 0.9;
            mat.metalness = 0.0;
            mat.polygonOffset = true;
            mat.polygonOffsetFactor = 1;
            mat.polygonOffsetUnits = 1;
          } else if (tile.layer === "tran_lod3") {
            const isTexturedCoastalRoad = tile.wardCode === "14205" && Boolean(mat.map);
            if (isTexturedCoastalRoad) {
              mat.roughness = 0.86;
              mat.metalness = 0.05;
              mat.polygonOffset = true;
              mat.polygonOffsetFactor = -1;
              mat.polygonOffsetUnits = -1;
            } else {
              mat.color.setHex(0x22d3ee);
              mat.emissive = new THREE.Color(0x0891b2);
              mat.emissiveIntensity = 0.25;
              mat.transparent = true;
              mat.opacity = 0.52;
              mat.depthWrite = false;
              mat.polygonOffset = true;
              mat.polygonOffsetFactor = -1;
              mat.polygonOffsetUnits = -1;
            }
          } else if (tile.layer === "ubld") {
            mat.color.setHex(0x38bdf8);
            mat.emissive = new THREE.Color(0x06b6d4);
            mat.emissiveIntensity = 0.85;
            mat.transparent = true;
            mat.opacity = 0.42;
            mat.depthTest = false;
            mat.depthWrite = false;
            mat.side = THREE.DoubleSide;
          } else if (tile.layer === "hazard_flood") {
            const isCoastalHazard = tile.wardCode === "14204" || tile.wardCode === "14205";
            const firstFeature = packet.features[0] ?? null;
            const floodColor = resolvePlateauThematicColor("flood_risk", firstFeature, 0);
            const tintColor = isCoastalHazard
              ? 0x0ea5e9
              : floodColor === 0x475569
                ? 0x0ea5e9
                : floodColor;
            mat.color.setHex(tintColor);
            mat.emissive = new THREE.Color(isCoastalHazard ? 0x0369a1 : tintColor);
            mat.emissiveIntensity = isCoastalHazard ? 0.06 : 0.16;
            mat.transparent = true;
            mat.opacity = isCoastalHazard ? 0.2 : 0.36;
            mat.depthWrite = false;
            mat.polygonOffset = true;
            mat.polygonOffsetFactor = -1;
            mat.polygonOffsetUnits = -1;
            mat.side = THREE.DoubleSide;
          } else if (tile.layer === "usecase") {
            mat.transparent = true;
            mat.opacity = 0.72;
          } else {
            mat.roughness = mat.map ? 0.7 : 0.85;
            mat.metalness = 0.08;
          }
        }
      });

      tileGroup.add(gltf.scene);
      const isInstantOverlay =
        tile.layer === "ubld" || tile.layer === "hazard_flood" || tile.layer === "tran_lod3";
      const initialEmergeProgress = grounding.survivingTriangles > 0 && !isInstantOverlay ? 0 : 1;
      tileGroup.position.y = computeEmergeOffsetY(initialEmergeProgress);
      this.group.add(tileGroup);
      const colliders =
        tile.layer === "bldg_lod2" && grounding.survivingTriangles > 0
          ? this.createBuildingColliders(grounding.groundedFeatures)
          : [];
      const coverageBounds =
        tile.layer === "bldg_lod2" && grounding.groundedFeatures.length > 0
          ? computeFeatureCoverageBounds(grounding.groundedFeatures)
          : null;
      const entry: LoadedLeafEntry = {
        tile,
        group: tileGroup,
        triangles: grounding.survivingTriangles,
        groundedBuildings: grounding.groundedBuildings,
        culledBuildings: grounding.culledBuildings,
        floatingBuildings: grounding.floatingBuildings,
        maxFloatAboveGroundM: grounding.maxFloatAboveGroundM,
        emissiveMaterials,
        features: packet.features,
        groundedFeatures: grounding.groundedFeatures,
        colliders,
        coverageBounds,
        emergeProgress: initialEmergeProgress,
        lastUsedMs: nowMs,
      };
      if (tile.layer === "bldg_lod2" && this.thematicMode !== "realistic") {
        this.applyThematicModeToLeaf(entry);
      }
      this.loadedLeaves.set(tile.id, entry);
      if (coverageBounds && this.onBuildingTileCoverageChange) {
        this.onBuildingTileCoverageChange(tile.id, coverageBounds);
      }
      this.enforceLruBudget();
    } catch {
      this.failedUrls.add(tile.url);
      this.failedRequests += 1;
    } finally {
      this.loadingLeafIds.delete(tile.id);
      this.inFlightCount = Math.max(0, this.inFlightCount - 1);
    }
  }

  private createBuildingColliders(
    groundedFeatures: ReadonlyArray<GroundedFeatureRecord>,
  ): RAPIER.Collider[] {
    if (!this.physics) {
      return [];
    }
    const { world, rapier, staticBody } = this.physics;
    const colliders: RAPIER.Collider[] = [];
    for (let i = 0; i < groundedFeatures.length; i++) {
      const gf = groundedFeatures[i];
      const w = gf.maxX - gf.minX;
      const d = gf.maxZ - gf.minZ;
      const h = gf.maxY - gf.minY;
      const isValidBuilding = w >= 2.0 && d >= 2.0 && h >= 2.5;
      if (!isValidBuilding) {
        continue;
      }
      const desc = rapier.ColliderDesc.cuboid(w * 0.48, h * 0.5, d * 0.48)
        .setTranslation(gf.cx, (gf.minY + gf.maxY) * 0.5, gf.cz)
        .setFriction(0.65)
        .setRestitution(0.08);
      colliders.push(world.createCollider(desc, staticBody));
    }
    return colliders;
  }

  private syncEntryColliderEnabled(entry: LoadedLeafEntry, enabled: boolean): void {
    for (let i = 0; i < entry.colliders.length; i++) {
      const col = entry.colliders[i];
      if (typeof col.setEnabled === "function") {
        col.setEnabled(enabled);
      }
    }
  }

  private evictLeafEntry(entry: LoadedLeafEntry): void {
    this.group.remove(entry.group);
    this.disposeObject3D(entry.group);
    if (this.physics) {
      for (let i = 0; i < entry.colliders.length; i++) {
        try {
          this.physics.world.removeCollider(entry.colliders[i], false);
        } catch {
          // 既に解放済みのコライダーは無視
        }
      }
    }
    if (entry.coverageBounds && this.onBuildingTileCoverageChange) {
      this.onBuildingTileCoverageChange(entry.tile.id, null);
    }
  }

  private enforceLruBudget(): void {
    const byLayer = new Map<Plateau3DTileLayerId, LoadedLeafEntry[]>();
    for (const entry of this.loadedLeaves.values()) {
      const list = byLayer.get(entry.tile.layer);
      if (list) {
        list.push(entry);
      } else {
        byLayer.set(entry.tile.layer, [entry]);
      }
    }

    for (const [layer, entries] of byLayer.entries()) {
      const budget = PER_LAYER_LRU_BUDGET[layer][this.quality];
      if (entries.length <= budget) {
        continue;
      }
      entries.sort((a, b) => a.lastUsedMs - b.lastUsedMs);
      const excess = entries.length - budget;
      for (let i = 0; i < excess; i++) {
        const victim = entries[i];
        this.evictLeafEntry(victim);
        this.loadedLeaves.delete(victim.tile.id);
      }
    }
  }

  private evictAllLoadedLeaves(): void {
    for (const entry of this.loadedLeaves.values()) {
      this.evictLeafEntry(entry);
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
        const saved = m.userData as {
          origMap?: THREE.Texture | null;
          origEmissiveMap?: THREE.Texture | null;
        };
        if (saved.origMap && saved.origMap !== m.map) {
          saved.origMap.dispose();
        }
        if (
          saved.origEmissiveMap &&
          saved.origEmissiveMap !== m.emissiveMap &&
          saved.origEmissiveMap !== saved.origMap
        ) {
          saved.origEmissiveMap.dispose();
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
