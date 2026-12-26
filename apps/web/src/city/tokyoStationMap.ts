import * as THREE from "three";
import type RAPIER from "@dimforge/rapier3d-compat";
import { createGltfLoader } from "../assets/gltfLoaderFactory";
import { JapaneseRoadBuilder } from "../roads/roadBuilder";
import {
  JapaneseRoadSurfaceSystem,
  type JapaneseRoadSurfaceSummary,
} from "../roads/japaneseRoadSurfaceSystem";
import { RoadProps } from "../roads/roadProps";
import {
  RoadSignSystem,
  type CreatedRoadSignInstance,
  type SignPhysicsContext,
} from "../roads/roadSignSystem";
import type { RoadSignPlacement, RoadDefinition } from "../assets/schema";
import { JapaneseRoadMaterial } from "../roads/japaneseRoadMaterial";
import type {
  JapaneseIntersectionConfig,
  JapaneseRoadSegmentConfig,
  RoadExclusionBox,
  RoadExclusionCorridor,
} from "../roads/types";
import { computeRoadCrossSection } from "../roads/roadCrossSection";
import {
  buildRectanglePolygon,
  isPointInPolygon2D,
  resolveJunctionTopology,
  type JunctionConnectionArc,
  type JunctionTopology,
  type LaneGraph,
  type LaneGraphEdge,
  type Point2D,
} from "../roads/lanes";
import {
  alignSignalYawToRoadOverhang,
  computeIntersectionSignalPlacements,
  resolveSignalIntersectionBinding,
  type TrafficSignalController,
} from "../roads/signals";
import type { SidewalkNetwork, SidewalkSystem } from "../roads/sidewalks";
import { RoadLightingSystem } from "../roads/lighting";
import { BarrierSystem } from "../roads/barriers";
import {
  RoadUtilitySystem,
  UtilityPoleNetworkSystem,
  type UtilityPoleAreaPolicyOverrides,
  type UtilityPoleNetworkSummary,
} from "../roads/utilities";
import type { GraphicsQuality } from "../types";
import { StreetFurnitureSystem } from "../roads/furniture";
import { JapaneseRoadInfrastructure } from "../roads/infrastructure";
import { logger } from "../core/logger";
import { PuddleMaterial, type PuddleEnvironmentSyncParams } from "../shaders/puddleShader";
import {
  BUILDING_INTERIOR_COLOR_FRAGMENT_SNIPPET,
  BUILDING_INTERIOR_GLSL_HELPERS,
} from "../shaders/buildingInteriorShader";
import {
  attachLodWindowEmissiveVariation,
  computeWindowLightingFromFactor,
  JAPANESE_FACADE_GLSL_HELPERS,
  resolveFacadeDetailQualityLevel,
  type GroundFloorFeatureSummary,
} from "../shaders/japaneseFacadeShader";
import {
  JapaneseGroundFloorSystem,
  type GroundFloorBuildingTarget,
} from "./japaneseGroundFloorSystem";
import {
  JapaneseRooftopPropsSystem,
  type JapaneseRooftopPropsSummary,
  type RooftopBuildingTarget,
} from "./japaneseRooftopPropsSystem";
import {
  JapaneseStreetPropsSystem,
  type JapaneseStreetPropsSummary,
} from "../roads/japaneseStreetPropsSystem";
import {
  applyStreetTreeVariationToObject,
  resolveStreetTreeVariation,
  type StreetTreeVariation,
} from "./streetTreeVariation";
import {
  attachTreeShadowDepthMaterials,
  GinkgoFoliageMaterial,
  TreeBarkMaterial,
  createGinkgoBilobaCanopyGeometry,
} from "../shaders/treeShader";
import { WaterSurfaceMaterial } from "../shaders/waterShader";
import { Procedural3DTextureGenerator } from "../textures/procedural3DTexture";
import { shibuyaTextureManager } from "../textures/shibuyaTextureManager";
import { assetManager } from "../assets/assetManager";
import { getDriveAreaDefinition, type DriveAreaId } from "../openData/geoCoords";
import {
  computeShibuyaVisualTerrainOffset,
  getOpenDataCurvedRoadCorridors,
  getPlateauBuildingsForMap,
  getPlateauWaterBodies,
  getRelativeTerrainDisplacement,
  resolveVehicleSpawnY,
  sampleShibuyaTerrainY,
  SHIBUYA_PLATEAU_BUILDINGS,
} from "../openData/gsiPlateauLoader";
import { EnoshimaSceneBuilder } from "./enoshimaSceneBuilder";
import {
  WORLD_CHUNK_DEFINITIONS,
  resolveChunkIdAtPosition,
  type WorldChunkId,
} from "./openWorldStreaming";
import {
  buildGreaterTokyoExpansion,
  buildGreaterTokyoLaneGraphEdges,
  GREATER_TOKYO_ARTERIAL_ROADS,
  OUTER_GREATER_TOKYO_CHUNK_IDS,
  type GreaterTokyoExpansionBundle,
} from "./greaterTokyoExpansion";
import {
  ShibuyaProceduralLandmarksBuilder,
  type ShibuyaProceduralHost,
} from "./shibuyaProceduralLandmarks";
import { createGlbGroundSliceColliders } from "../physics/meshColliderBuilder";

export type { DriveAreaId };

export interface TokyoStationMapOptions {
  /**
   * true の場合、コンストラクタ時点で全エリアのGLBモデルを一斉ロードせず、
   * オープンワールドストリーミング（`activateWorldChunk`）に応じて必要なチャンクのGLBのみを優先・遅延ロードする。
   */
  deferGlbLoads?: boolean;
  /**
   * true の場合、コンストラクタで全10構築ステージを同期実行せず、
   * `buildProgressive()` / `TokyoStationMap.createProgressive()` でフレーム分割構築する。
   */
  deferBuildStages?: boolean;
  /**
   * エリア別電柱ポリシーの上書き指定（例: 丸の内地中化区間の電柱有効化・渋谷密度調整）。
   */
  utilityPoleAreaOverrides?: UtilityPoleAreaPolicyOverrides;
  /**
   * 初期グラフィック品質プリセット（電柱・架空電線ディテール等の初期設定に使用）。
   */
  graphicsQuality?: GraphicsQuality;
}

export type TokyoStationMapBuildStageId =
  | "roads"
  | "tokyo_station"
  | "shibuya_landmarks"
  | "marunouchi_skyscrapers"
  | "metropolitan_districts"
  | "greater_tokyo"
  | "street_props"
  | "street_signs"
  | "imperial_moat"
  | "chunk_assignment";

export const TOKYO_STATION_MAP_BUILD_STAGES: ReadonlyArray<TokyoStationMapBuildStageId> = [
  "roads",
  "tokyo_station",
  "shibuya_landmarks",
  "marunouchi_skyscrapers",
  "metropolitan_districts",
  "greater_tokyo",
  "street_props",
  "street_signs",
  "imperial_moat",
  "chunk_assignment",
];

/**
 * メインスレッドへ 1 フレーム譲歩する。
 * Why rAF + setTimeout(32ms) を競合させるか:
 * ブラウザ前景時は次フレーム描画へ確実に譲歩しつつ、バックグラウンドタブ等で rAF が停止して
 * 起動処理やチャンクコライダー構築が永久にハングするのを防ぐため。
 */
export function yieldToMainThread(): Promise<void> {
  return new Promise<void>((resolve) => {
    const isBrowser = typeof window !== "undefined" && typeof document !== "undefined";
    const canUseRaf =
      isBrowser && !document.hidden && typeof window.requestAnimationFrame === "function";
    if (!canUseRaf) {
      setTimeout(resolve, 0);
      return;
    }

    let settled = false;
    let rafId = 0;
    const timeoutId = window.setTimeout(() => {
      if (settled) {
        return;
      }
      settled = true;
      if (typeof window.cancelAnimationFrame === "function" && rafId !== 0) {
        window.cancelAnimationFrame(rafId);
      }
      resolve();
    }, 32);

    rafId = window.requestAnimationFrame(() => {
      if (settled) {
        return;
      }
      settled = true;
      window.clearTimeout(timeoutId);
      resolve();
    });
  });
}

export interface AreaSpawnTransform {
  area: DriveAreaId;
  areaLabel: string;
  position: THREE.Vector3;
  yawRadians: number;
}

export type ModelLodTier = "high" | "medium" | "low" | "culled";

export interface PlateauDistrictSpec {
  readonly districtId: DriveAreaId;
  readonly assetId: string;
  readonly defaultPath: string;
  readonly primaryChunkId: WorldChunkId;
  readonly chunkIds: ReadonlyArray<WorldChunkId>;
  readonly coverageBounds: {
    readonly minX: number;
    readonly maxX: number;
    readonly minZ: number;
    readonly maxZ: number;
  };
  readonly isTokyoCore?: boolean;
  readonly isOuterDistrict?: boolean;
}

export interface PlateauDistrictRuntime {
  readonly spec: PlateauDistrictSpec;
  group: THREE.Group | null;
  tileMeshes: THREE.Mesh[];
  loadingPromise: Promise<void> | null;
  colliders: RAPIER.Collider[];
  body: RAPIER.RigidBody | null;
}

export const PLATEAU_DISTRICT_SPECS: ReadonlyArray<PlateauDistrictSpec> = [
  {
    districtId: "shibuya",
    assetId: "shibuya_plateau_buildings",
    defaultPath: "/models/shibuya_plateau_buildings.glb",
    primaryChunkId: "shibuya-core",
    chunkIds: [
      "shibuya-core",
      "shibuya-north",
      "shibuya-south",
      "shibuya-west",
      "harajuku-yoyogi",
      "ebisu-daikanyama",
      "aoyama-west",
      "roppongi-nishiazabu",
      "omotesando-aoyama-north",
    ],
    coverageBounds: { minX: -1740, maxX: -345, minZ: -560, maxZ: 1270 },
  },
  {
    districtId: "tokyo",
    assetId: "tokyo_plateau_buildings",
    defaultPath: "/models/tokyo_plateau_buildings.glb",
    primaryChunkId: "marunouchi-core",
    chunkIds: [
      "marunouchi-core",
      "otemachi-west",
      "kokyo-north",
      "yurakucho-east",
      "ginza-sukiyabashi",
      "shimbashi-shiodome",
      "yaesu-showadori-east",
      "kanda-akihabara",
      "kokyo-west-hanzomon",
      "kokyo-north-takebashi",
      "aoyama-east",
    ],
    coverageBounds: { minX: -345, maxX: 820, minZ: -880, maxZ: 920 },
    isTokyoCore: true,
  },
  {
    districtId: "shinjuku",
    assetId: "shinjuku_plateau_buildings",
    defaultPath: "/models/shinjuku_plateau_buildings.glb",
    primaryChunkId: "shinjuku-west-tocho",
    chunkIds: [
      "shinjuku-west-tocho",
      "yoyogi-shinjuku-south",
      "shinjuku-kabukicho-east",
      "hatsudai-sasazuka",
      "nakano-sakaue-honcho",
    ],
    coverageBounds: { minX: -2650, maxX: -750, minZ: -3750, maxZ: -2050 },
    isOuterDistrict: true,
  },
  {
    districtId: "odaiba",
    assetId: "odaiba_plateau_buildings",
    defaultPath: "/models/odaiba_plateau_buildings.glb",
    primaryChunkId: "odaiba-rainbow-bridge",
    chunkIds: [
      "odaiba-rainbow-bridge",
      "ariake-tokyo-bigsight",
      "toyosu-harumi",
      "kiba-toyosu-east",
    ],
    coverageBounds: { minX: 3500, maxX: 6650, minZ: 1950, maxZ: 4450 },
    isOuterDistrict: true,
  },
  {
    districtId: "skytree",
    assetId: "skytree_plateau_buildings",
    defaultPath: "/models/skytree_plateau_buildings.glb",
    primaryChunkId: "kinshicho-skytree",
    chunkIds: ["kinshicho-skytree", "asakusa-kuramae", "ryogoku-sumida", "monzennakacho-kiyosumi"],
    coverageBounds: { minX: 7950, maxX: 9750, minZ: -5980, maxZ: -4300 },
    isOuterDistrict: true,
  },
  {
    districtId: "sangenjaya",
    assetId: "sangenjaya_plateau_buildings",
    defaultPath: "/models/sangenjaya_plateau_buildings.glb",
    primaryChunkId: "sangenjaya-ikejiri",
    chunkIds: [
      "sangenjaya-ikejiri",
      "setagaya-komazawa",
      "shimokitazawa-daita",
      "gakugeidaigaku-yutenji",
      "meguro-nakameguro",
    ],
    coverageBounds: { minX: -4580, maxX: -2700, minZ: 1180, maxZ: 2880 },
    isOuterDistrict: true,
  },
];

export const PLATEAU_DISTRICT_SPEC_MAP: ReadonlyMap<DriveAreaId, PlateauDistrictSpec> = new Map(
  PLATEAU_DISTRICT_SPECS.map((s) => [s.districtId, s]),
);

export interface DistanceLodStats {
  /** 現在 visible = true になっているトップレベルシーンオブジェクト数 */
  visibleObjects: number;
  /** 近距離・最高ディテール（LOD0: GLB / フルサブメッシュ表示）のオブジェクト数 */
  lod0HighCount: number;
  /** 中距離・中ディテール（LOD1: 微細装飾・GLB省略）のオブジェクト数 */
  lod1MediumCount: number;
  /** 遠距離・低ディテール（LOD2: 主要シルエット塊のみ表示）のオブジェクト数 */
  lod2LowCount: number;
  /** 距離カリングにより非表示化されたオブジェクト数 */
  culledByDistanceCount: number;
  /** LOD1/LOD2 簡略化によって非表示化されたサブメッシュ・GLB子要素の総数 */
  simplifiedSubMeshCount: number;
  /** 大型ランドマーク（東京駅・渋谷ストリーム）でGLBの代わりに軽量プロシージャルProxyが表示されている数 */
  landmarkProxyActiveCount: number;
}

/**
 * 渋谷（渋谷ストリーム）& 東京駅丸の内周辺 3D都市環境
 * 東京都デジタルツイン / 国土交通省 Project PLATEAU（千代田区 13101・渋谷区 13113・2025年度版）および
 * 国土地理院 地理院タイル DEM5A（5mメッシュ数値標高モデル）・ベクトルタイル道路中心線統合
 * - 渋谷ストリーム（Blender CLI生成GLBモデル & 3Dテクスチャ・ライムイエローアクセントサイン）
 * - 東京駅丸の内赤レンガ駅舎（Blender CLI生成GLBモデル & プロシージャル）
 * - 行幸通り・丸の内中央通り・日比谷通り・明治通り・国道246号・曲線道路網（日本の道路規格準拠・凸凹シェーダー & 平坦Rapierコライダー）
 * - 東京都 PLATEAU 千代田区・渋谷区の実在建築物（丸ビル・新丸ビル・渋谷スクランブルスクエア・渋谷ヒカリエ・渋谷サクラステージ等）
 * - 皇居内濠・渋谷川清流復活水路（3Dコースティクス水面シェーダー）
 * - 街路樹（Blender CLI生成イチョウ並木GLBモデル + 葉っぱシェーダー・木シェーダー）、街灯
 */
export class TokyoStationMap {
  public group: THREE.Group;
  public roadMaterials: JapaneseRoadMaterial[] = [];
  public puddleMaterials: PuddleMaterial[] = [];
  public foliageMaterials: GinkgoFoliageMaterial[] = [];
  public barkMaterials: TreeBarkMaterial[] = [];
  public waterMaterials: WaterSurfaceMaterial[] = [];
  public streetLights: THREE.PointLight[] = [];
  public signSpotLights: THREE.SpotLight[] = [];
  public colliders: RAPIER.Collider[] = [];
  public obstacleColliderHandles: number[] = [];
  public onObstacleCollidersChanged?: (handles: ReadonlyArray<number>) => void;
  public onDrivableCollidersChanged?: (handles: ReadonlyArray<number>) => void;
  private shibuyaTerrainMeshRef: THREE.Mesh | null = null;
  private drivableColliderHandles: number[] = [];
  private physicsWorld!: RAPIER.World;
  private rapier!: typeof RAPIER;
  private worldOriginStaticBody!: RAPIER.RigidBody;
  public plateauBuildingGroups: THREE.Group[] = [];
  public glbStationGroup: THREE.Group | null = null;
  public glbShibuyaStreamGroup: THREE.Group | null = null;
  public glbShibuyaPlateauGroup: THREE.Group | null = null;
  public plateauTileMeshes: THREE.Mesh[] = [];
  public plateauDistrictRuntimes = new Map<DriveAreaId, PlateauDistrictRuntime>();
  public glbTreeTemplate: THREE.Group | null = null;
  public enoshimaSceneBuilder: EnoshimaSceneBuilder | null = null;
  public readonly signSystem: RoadSignSystem;
  public readonly lightingSystem: RoadLightingSystem;
  public readonly barrierSystem: BarrierSystem;
  public readonly utilitySystem: RoadUtilitySystem;
  public readonly utilityPoleSystem: UtilityPoleNetworkSystem;
  public readonly roadSurfaceSystem: JapaneseRoadSurfaceSystem;
  public readonly groundFloorSystem: JapaneseGroundFloorSystem;
  public readonly streetPropsSystem: JapaneseStreetPropsSystem;
  public readonly rooftopPropsSystem: JapaneseRooftopPropsSystem;
  public readonly furnitureSystem: StreetFurnitureSystem;
  public readonly roadInfrastructure: JapaneseRoadInfrastructure;
  private readonly utilityPoleAreaOverrides?: UtilityPoleAreaPolicyOverrides;
  private currentGraphicsQuality: GraphicsQuality = "high";
  private readonly shibuyaProceduralBuilder: ShibuyaProceduralLandmarksBuilder;

  private roadBuilder: JapaneseRoadBuilder;
  private builtSignInstances: CreatedRoadSignInstance[] = [];
  private laneGraph: LaneGraph = {
    version: "1.0.0",
    edges: [],
    junctions: [],
    junctionArcs: [],
  };
  private signPhysicsContext: SignPhysicsContext | null = null;
  private customSignInstances = new Map<string, CreatedRoadSignInstance>();
  private roadOverrides = new Map<string, RoadDefinition>();
  private proceduralStationGroup: THREE.Group | null = null;
  private proceduralShibuyaStreamGroup: THREE.Group | null = null;
  private proceduralScrambleSquareGroup: THREE.Group | null = null;
  private proceduralHikarieGroup: THREE.Group | null = null;
  private proceduralSakuraStageGroup: THREE.Group | null = null;
  private proceduralFukurasGroup: THREE.Group | null = null;
  private proceduralMiyashitaParkGroup: THREE.Group | null = null;
  private proceduralQfront109Group: THREE.Group | null = null;
  private proceduralParcoGroup: THREE.Group | null = null;
  private proceduralCeruleanGroup: THREE.Group | null = null;
  private proceduralMarkCityGroup: THREE.Group | null = null;
  private proceduralCenterGaiArchGroup: THREE.Group | null = null;
  private proceduralHachikoStatueGroup: THREE.Group | null = null;
  private proceduralShutokoCoreMeshes: THREE.Mesh[] = [];
  private proceduralGlbOverlappingColliders: RAPIER.Collider[] = [];
  private shibuyaStreamGlbColliders: RAPIER.Collider[] = [];
  private shibuyaStreamGlbBody: RAPIER.RigidBody | null = null;
  private shibuyaPlateauGlbColliders: RAPIER.Collider[] = [];
  private shibuyaPlateauGlbBody: RAPIER.RigidBody | null = null;
  private greaterTokyoExpansion: GreaterTokyoExpansionBundle | null = null;
  private treeSlots: {
    slotGroup: THREE.Group;
    fallbackGroup: THREE.Group;
    scale: number;
    rotationY: number;
    variation: StreetTreeVariation;
    chunkId: WorldChunkId;
    glbInstance: THREE.Object3D | null;
  }[] = [];
  private sharedFoliageMaterial: GinkgoFoliageMaterial;
  private sharedBarkMaterial: TreeBarkMaterial;
  private sharedGinkgoCanopyGeometry: THREE.BufferGeometry;
  private streetLampCounter = 0;
  private isNightActive = false;
  private sharedArchUniforms = {
    uNightModeFactor: { value: 0.0 },
    uWindowLightFactor: { value: 0.0 },
    uFacadeDetailQuality: { value: 2.0 },
  };
  private shibuyaStreamEmissiveEntries: Array<{
    material: THREE.MeshStandardMaterial;
    dayIntensity: number;
    nightIntensity: number;
  }> = [];
  private cullingBoundsCache = new WeakMap<THREE.Object3D, THREE.Box3>();
  private lastCulledFocusPos = new THREE.Vector3(Number.NaN, Number.NaN, Number.NaN);
  private lastCulledMaxDrawDistance = Number.NaN;
  private lastLodStats: DistanceLodStats = {
    visibleObjects: 0,
    lod0HighCount: 0,
    lod1MediumCount: 0,
    lod2LowCount: 0,
    culledByDistanceCount: 0,
    simplifiedSubMeshCount: 0,
    landmarkProxyActiveCount: 0,
  };
  private glbLoadPromises: Promise<void>[] = [];
  private readonly deferGlbLoads: boolean;
  private hasBuiltWorldStages = false;
  private readonly chunkObjectsMap = new Map<WorldChunkId, THREE.Object3D[]>();
  private readonly objectToChunkId = new WeakMap<THREE.Object3D, WorldChunkId>();
  private readonly unloadedChunkIds = new Set<WorldChunkId>();
  private readonly chunkTransitionAlphas = new Map<WorldChunkId, number>();
  private stationGlbLoadingPromise: Promise<void> | null = null;
  private shibuyaStreamGlbLoadingPromise: Promise<void> | null = null;
  private treeTemplateLoadingPromise: Promise<void> | null = null;
  private readonly sharedTextures = new WeakSet<THREE.Texture>();
  private isDisposed = false;

  private getSharedGlbTexture(
    id: Parameters<typeof shibuyaTextureManager.getGlbTexture>[0],
  ): THREE.Texture {
    const tex = shibuyaTextureManager.getGlbTexture(id);
    this.sharedTextures.add(tex);
    return tex;
  }

  /**
   * GLB 埋め込み済み旧テクスチャを最新の高精細・AF16 共有テクスチャへ安全に差し替える。
   * Why not `if (!stdMat.map)` のままにしないか:
   * `shibuya_stream.glb` に旧版の低解像度・文字崩れ看板テクスチャが埋め込まれていると、
   * `/textures/shibuya/*.jpg` を刷新しても画面へ反映されず異方性フィルタリングも効かないため。
   */
  private assignSharedGlbMap(
    stdMat: THREE.MeshStandardMaterial,
    id: Parameters<typeof shibuyaTextureManager.getGlbTexture>[0],
  ): THREE.Texture {
    const sharedTex = this.getSharedGlbTexture(id);
    const prevMap = stdMat.map;
    const shouldDisposePrev = Boolean(
      prevMap && prevMap !== sharedTex && !this.isProtectedSharedTexture(prevMap),
    );
    if (shouldDisposePrev) {
      prevMap!.dispose();
    }
    stdMat.map = sharedTex;
    return sharedTex;
  }

  private isProtectedSharedTexture(tex: THREE.Texture): boolean {
    const isData3D = Boolean(
      (tex as THREE.Texture & { isData3DTexture?: boolean }).isData3DTexture,
    );
    const isMarkedShared = Boolean(tex.userData?.isSharedTexture);
    return this.sharedTextures.has(tex) || isData3D || isMarkedShared;
  }

  public getDrivableColliderHandles(): ReadonlyArray<number> {
    return this.drivableColliderHandles;
  }

  private registerCollider(col: RAPIER.Collider, isObstacle = true, isDrivable = false): void {
    this.colliders.push(col);
    const hasValidHandle = isObstacle && typeof col?.handle === "number";
    if (hasValidHandle) {
      this.obstacleColliderHandles.push(col.handle);
    }
    if (isDrivable && typeof col?.handle === "number") {
      this.drivableColliderHandles.push(col.handle);
    }
  }

  private createCylinderDesc(
    rapier: typeof RAPIER,
    halfHeight: number,
    radius: number,
  ): RAPIER.ColliderDesc {
    const hasCylinder = typeof rapier.ColliderDesc.cylinder === "function";
    return hasCylinder
      ? rapier.ColliderDesc.cylinder(halfHeight, radius)
      : rapier.ColliderDesc.cuboid(radius, halfHeight, radius);
  }

  private notifyObstacleCollidersChanged(): void {
    this.onObstacleCollidersChanged?.(this.obstacleColliderHandles);
  }

  private notifyDrivableCollidersChanged(): void {
    this.onDrivableCollidersChanged?.(this.drivableColliderHandles);
  }

  private disposeGlbColliderBundle(
    colliders: RAPIER.Collider[],
    body: RAPIER.RigidBody | null,
  ): void {
    for (let i = 0; i < colliders.length; i += 1) {
      const col = colliders[i];
      const colIdx = this.colliders.indexOf(col);
      if (colIdx !== -1) {
        this.colliders.splice(colIdx, 1);
      }
      const handleIdx = this.obstacleColliderHandles.indexOf(col.handle);
      if (handleIdx !== -1) {
        this.obstacleColliderHandles.splice(handleIdx, 1);
      }
      if (typeof this.physicsWorld?.removeCollider === "function") {
        this.physicsWorld.removeCollider(col, false);
      }
    }
    colliders.length = 0;
    if (body && typeof this.physicsWorld?.removeRigidBody === "function") {
      this.physicsWorld.removeRigidBody(body);
    }
  }

  /**
   * ロード済み GLB ランドマーク (`shibuya_stream.glb`) の実体メッシュから地上帯 Rapier Trimesh コライダーを構築する。
   * Why: 旧実装は GLB ロード時にプロシージャル直方体コライダーを無効化 (`setEnabled(false)`) するだけで
   * GLB 側の物理形状を生成していなかったため、渋谷ストリーム・スクランブルスクエア・ヒカリエ・109・PARCO・ハチ公像等が
   * すべてすり抜ける状態になっていた。実体メッシュの地上スライスから Trimesh を生成することで見た目と当たり判定を完全一致させる。
   */
  public attachShibuyaStreamGlbColliders(glbModel: THREE.Object3D, enabled = true): number {
    this.disposeGlbColliderBundle(this.shibuyaStreamGlbColliders, this.shibuyaStreamGlbBody);
    this.shibuyaStreamGlbBody = null;

    const created = createGlbGroundSliceColliders(glbModel, this.physicsWorld, this.rapier, {
      getGroundY: (x, z) => (x < -395 ? sampleShibuyaTerrainY(x, z) : 0),
    });
    this.shibuyaStreamGlbBody = created.body;
    for (let i = 0; i < created.colliders.length; i += 1) {
      const col = created.colliders[i];
      if (typeof col.setEnabled === "function") {
        col.setEnabled(enabled);
      }
      this.registerCollider(col, true);
      this.shibuyaStreamGlbColliders.push(col);
    }
    this.notifyObstacleCollidersChanged();
    return created.triangleCount;
  }

  /**
   * ロード済み渋谷 PLATEAU 建物群 (`shibuya_plateau_buildings.glb`) の各タイルから地上帯 Rapier Trimesh コライダーを構築する。
   * Why LOD1 軽量躯体 (`PlateauMidTile_*`) を優先使用するか:
   * LOD0 の微細 3D マリオン・庇・コーニス等の装飾メッシュを物理判定に含めると三角形数が数倍に膨張し車両が引っ掛かるため、
   * 実測外壁と完全一致するクリーンな `PlateauMidTile_*` から地上帯 Trimesh を抽出して高速・滑らかな衝突応答を実現する。
   */
  public attachShibuyaPlateauGlbColliders(glbModel: THREE.Object3D, enabled = true): number {
    this.disposeGlbColliderBundle(this.shibuyaPlateauGlbColliders, this.shibuyaPlateauGlbBody);
    this.shibuyaPlateauGlbBody = null;

    const { body, colliders, triangleCount } = this.buildPlateauColliderBundle(
      glbModel,
      "shibuya",
      enabled,
    );
    this.shibuyaPlateauGlbBody = body;
    this.shibuyaPlateauGlbColliders.push(...colliders);
    const shibuyaRuntime = this.plateauDistrictRuntimes.get("shibuya");
    if (shibuyaRuntime) {
      shibuyaRuntime.body = body;
      shibuyaRuntime.colliders = colliders;
    }
    this.notifyObstacleCollidersChanged();
    return triangleCount;
  }

  private buildPlateauColliderBundle(
    glbModel: THREE.Object3D,
    districtId: DriveAreaId,
    enabled = true,
  ): {
    body: RAPIER.RigidBody | null;
    colliders: RAPIER.Collider[];
    triangleCount: number;
  } {
    const isMidTileMesh = (obj: THREE.Object3D): boolean =>
      Boolean(obj.userData?.isPlateauMid) ||
      obj.name.startsWith("PlateauMidTile_") ||
      Boolean(obj.parent?.name.startsWith("PlateauMidTile_"));

    let hasMidTiles = false;
    glbModel.traverse((obj) => {
      if ((obj as THREE.Mesh).isMesh && isMidTileMesh(obj)) {
        hasMidTiles = true;
      }
    });

    const created = createGlbGroundSliceColliders(glbModel, this.physicsWorld, this.rapier, {
      getGroundY:
        districtId === "shibuya" ? (x, z) => (x < -395 ? sampleShibuyaTerrainY(x, z) : 0) : () => 0,
      includeMidLodMeshes: hasMidTiles,
      shouldSkipMesh: hasMidTiles ? (mesh) => !isMidTileMesh(mesh) : undefined,
    });
    const colliders: RAPIER.Collider[] = [];
    for (let i = 0; i < created.colliders.length; i += 1) {
      const col = created.colliders[i];
      if (typeof col.setEnabled === "function") {
        col.setEnabled(enabled);
      }
      this.registerCollider(col, true);
      colliders.push(col);
    }
    return {
      body: created.body,
      colliders,
      triangleCount: created.triangleCount,
    };
  }

  constructor(
    scene: THREE.Scene,
    world: RAPIER.World,
    rapier: typeof RAPIER,
    options?: TokyoStationMapOptions,
  ) {
    this.physicsWorld = world;
    this.rapier = rapier;
    this.worldOriginStaticBody = world.createRigidBody(
      rapier.RigidBodyDesc.fixed().setTranslation(0, 0, 0),
    );
    this.deferGlbLoads = Boolean(options?.deferGlbLoads);
    this.group = new THREE.Group();
    scene.add(this.group);
    this.roadBuilder = new JapaneseRoadBuilder();
    this.signSystem = new RoadSignSystem();
    this.lightingSystem = new RoadLightingSystem();
    this.barrierSystem = new BarrierSystem();
    this.utilitySystem = new RoadUtilitySystem();
    this.utilityPoleSystem = new UtilityPoleNetworkSystem();
    this.roadSurfaceSystem = new JapaneseRoadSurfaceSystem();
    this.groundFloorSystem = new JapaneseGroundFloorSystem();
    this.streetPropsSystem = new JapaneseStreetPropsSystem();
    this.rooftopPropsSystem = new JapaneseRooftopPropsSystem();
    this.utilityPoleAreaOverrides = options?.utilityPoleAreaOverrides;
    this.currentGraphicsQuality = options?.graphicsQuality ?? "high";
    this.sharedArchUniforms.uFacadeDetailQuality.value = resolveFacadeDetailQualityLevel(
      this.currentGraphicsQuality,
    );
    this.furnitureSystem = new StreetFurnitureSystem();
    this.roadInfrastructure = new JapaneseRoadInfrastructure({
      getLaneGraph: () => this.laneGraph,
      sidewalks: this.roadBuilder.getSidewalkSystem(),
      signals: this.roadBuilder.getSignalController(),
      getSignInstances: () => [
        ...this.builtSignInstances,
        ...Array.from(this.customSignInstances.values()),
      ],
      lighting: this.lightingSystem,
      barriers: this.barrierSystem,
      utilities: this.utilitySystem,
      furniture: this.furnitureSystem,
    });

    const getMap = (): TokyoStationMap => this;
    const shibuyaHost: ShibuyaProceduralHost = {
      get group() {
        return getMap().group;
      },
      get worldOriginStaticBody() {
        return getMap().worldOriginStaticBody;
      },
      get deferGlbLoads() {
        return getMap().deferGlbLoads;
      },
      get glbLoadPromises() {
        return getMap().glbLoadPromises;
      },
      get puddleMaterials() {
        return getMap().puddleMaterials;
      },
      get waterMaterials() {
        return getMap().waterMaterials;
      },
      get plateauBuildingGroups() {
        return getMap().plateauBuildingGroups;
      },
      get shibuyaStreamEmissiveEntries() {
        return getMap().shibuyaStreamEmissiveEntries;
      },
      get proceduralGlbOverlappingColliders() {
        return getMap().proceduralGlbOverlappingColliders;
      },
      get proceduralShutokoCoreMeshes() {
        return getMap().proceduralShutokoCoreMeshes;
      },
      get proceduralShibuyaStreamGroup() {
        return getMap().proceduralShibuyaStreamGroup;
      },
      set proceduralShibuyaStreamGroup(v) {
        getMap().proceduralShibuyaStreamGroup = v;
      },
      get proceduralScrambleSquareGroup() {
        return getMap().proceduralScrambleSquareGroup;
      },
      set proceduralScrambleSquareGroup(v) {
        getMap().proceduralScrambleSquareGroup = v;
      },
      get proceduralHikarieGroup() {
        return getMap().proceduralHikarieGroup;
      },
      set proceduralHikarieGroup(v) {
        getMap().proceduralHikarieGroup = v;
      },
      get proceduralSakuraStageGroup() {
        return getMap().proceduralSakuraStageGroup;
      },
      set proceduralSakuraStageGroup(v) {
        getMap().proceduralSakuraStageGroup = v;
      },
      get proceduralFukurasGroup() {
        return getMap().proceduralFukurasGroup;
      },
      set proceduralFukurasGroup(v) {
        getMap().proceduralFukurasGroup = v;
      },
      get proceduralMiyashitaParkGroup() {
        return getMap().proceduralMiyashitaParkGroup;
      },
      set proceduralMiyashitaParkGroup(v) {
        getMap().proceduralMiyashitaParkGroup = v;
      },
      get proceduralQfront109Group() {
        return getMap().proceduralQfront109Group;
      },
      set proceduralQfront109Group(v) {
        getMap().proceduralQfront109Group = v;
      },
      get proceduralParcoGroup() {
        return getMap().proceduralParcoGroup;
      },
      set proceduralParcoGroup(v) {
        getMap().proceduralParcoGroup = v;
      },
      get proceduralCeruleanGroup() {
        return getMap().proceduralCeruleanGroup;
      },
      set proceduralCeruleanGroup(v) {
        getMap().proceduralCeruleanGroup = v;
      },
      get proceduralMarkCityGroup() {
        return getMap().proceduralMarkCityGroup;
      },
      set proceduralMarkCityGroup(v) {
        getMap().proceduralMarkCityGroup = v;
      },
      get proceduralCenterGaiArchGroup() {
        return getMap().proceduralCenterGaiArchGroup;
      },
      set proceduralCenterGaiArchGroup(v) {
        getMap().proceduralCenterGaiArchGroup = v;
      },
      get proceduralHachikoStatueGroup() {
        return getMap().proceduralHachikoStatueGroup;
      },
      set proceduralHachikoStatueGroup(v) {
        getMap().proceduralHachikoStatueGroup = v;
      },
      getIsNightActive: () => this.isNightActive,
      applyArchitecture3DTexture: (mat, mode) => this.applyArchitecture3DTexture(mat, mode),
      createCylinderDesc: (rapierRef, halfHeight, radius) =>
        this.createCylinderDesc(rapierRef, halfHeight, radius),
      registerCollider: (col, isObstacle, isDrivable) =>
        this.registerCollider(col, isObstacle, isDrivable),
      createGinkgoTree: (x, z, seed, worldRef, rapierRef, body) =>
        this.createGinkgoTree(x, z, seed, worldRef, rapierRef, body),
      loadGlbShibuyaStreamModel: () => this.loadGlbShibuyaStreamModel(),
      loadGlbShibuyaPlateauModel: () => this.loadGlbShibuyaPlateauModel(),
      disposeHierarchy: (root) => this.disposeGlbHierarchy(root),
    };
    this.shibuyaProceduralBuilder = new ShibuyaProceduralLandmarksBuilder(shibuyaHost);

    for (const def of WORLD_CHUNK_DEFINITIONS) {
      this.chunkObjectsMap.set(def.id, []);
      this.chunkTransitionAlphas.set(def.id, 1.0);
    }

    this.sharedFoliageMaterial = new GinkgoFoliageMaterial({
      baseColor: 0xeab308,
      tipColor: 0xfef08a,
      autumnAccentColor: 0xf97316,
      roughness: 0.5,
      windSpeed: 1.65,
      windStrength: 0.24,
      sssIntensity: 0.9,
    });
    this.sharedBarkMaterial = new TreeBarkMaterial({
      barkDarkColor: 0x261710,
      barkLightColor: 0x6b4c3b,
      mossColor: 0x365314,
      roughness: 0.88,
      windSpeed: 1.65,
      windStrength: 0.24,
    });
    this.sharedGinkgoCanopyGeometry = createGinkgoBilobaCanopyGeometry();
    this.foliageMaterials.push(this.sharedFoliageMaterial);
    this.barkMaterials.push(this.sharedBarkMaterial);

    const shouldBuildSync = !options?.deferBuildStages;
    if (shouldBuildSync) {
      this.runAllBuildStagesSync();
    }
  }

  private runBuildStage(stageId: TokyoStationMapBuildStageId): void {
    switch (stageId) {
      case "roads":
        // 1. 日本の道路網（行幸通り、丸の内中央通り、日比谷通り、明治通り、国道246号、オープンデータ曲線道路）
        this.buildJapaneseRoadNetwork(this.physicsWorld, this.rapier);
        return;
      case "tokyo_station":
        // 2. 東京駅丸の内赤レンガ駅舎（GLBモデル読み込み + プロシージャル初期表示）
        this.buildTokyoStationBuilding(this.physicsWorld, this.rapier);
        return;
      case "shibuya_landmarks":
        // 3. 渋谷ストリーム & 渋谷駅南口・渋谷川周辺街区（GLBモデル + 3Dテクスチャ + 周辺ランドマーク）
        this.buildShibuyaStreamDistrict(this.physicsWorld, this.rapier);
        return;
      case "marunouchi_skyscrapers":
        // 4. 周辺高層ビル群（丸ビル、新丸ビル、大手町・丸の内オフィス群）
        this.buildSurroundingSkyscrapers(this.physicsWorld, this.rapier);
        return;
      case "metropolitan_districts":
        // 4b. 広域マップ拡張エリアの都市街並み・ビル群（原宿、恵比寿、六本木、赤坂、銀座、新橋、神田、八重洲）
        this.buildExpandedMetropolitanDistricts(this.physicsWorld, this.rapier);
        return;
      case "greater_tokyo":
        // 4c. 大東京10倍大拡張（86.0km²: 28外周チャンク・125km超幹線道路・約2,200棟ビル・東京湾/隅田川・7大象徴ランドマーク）
        this.buildGreaterTokyoTenfoldExpansion(this.physicsWorld, this.rapier);
        // 4d. 江ノ島・鎌倉高校前1号踏切・日坂・R134・七里ヶ浜（アンカー相対構築・浮動小数点ジッター回避）
        this.mountEnoshimaCoastalScene();
        return;
      case "street_props":
        // 5. 街灯・街路樹・環境小物
        this.buildStreetProps(this.physicsWorld, this.rapier);
        return;
      case "street_signs":
        // 6. 日本の道路標識（大型案内青看板、規制標識、警戒標識、指示標識、通称名標識）
        this.buildTokyoStreetSigns(this.physicsWorld, this.rapier);
        // 6b. 日本の街並み J4: 沿道プロップ（自販機・ガードパイプ・道路標識・バス停）統合 InstancedMesh
        this.buildJapaneseStreetProps();
        return;
      case "imperial_moat":
        // 7. 皇居のお堀（和田倉濠・日比谷濠）と水面シェーダー・石垣
        this.buildImperialPalaceMoat(this.physicsWorld, this.rapier);
        return;
      case "chunk_assignment":
        // 8. シーン内の全子オブジェクトを空間チャンク（48セクター）へ割り当て
        this.assignObjectsToWorldChunks();
        if (this.deferGlbLoads) {
          for (const def of WORLD_CHUNK_DEFINITIONS) {
            this.unloadedChunkIds.add(def.id);
            this.chunkTransitionAlphas.set(def.id, 0);
          }
          this.syncChunkVisibilityState();
        }
        return;
    }
  }

  private runAllBuildStagesSync(): void {
    if (this.hasBuiltWorldStages) {
      return;
    }
    for (let i = 0; i < TOKYO_STATION_MAP_BUILD_STAGES.length; i += 1) {
      this.runBuildStage(TOKYO_STATION_MAP_BUILD_STAGES[i]);
    }
    this.hasBuiltWorldStages = true;
  }

  /**
   * 都市構築の 10 ステージ間にフレーム譲歩を挟みながら非ブロッキングで構築を完了させる。
   */
  public async buildProgressive(
    onStageProgress?: (progress01: number, stageId: TokyoStationMapBuildStageId) => void,
  ): Promise<void> {
    if (this.hasBuiltWorldStages) {
      return;
    }
    const totalStages = TOKYO_STATION_MAP_BUILD_STAGES.length;
    for (let i = 0; i < totalStages; i += 1) {
      const stageId = TOKYO_STATION_MAP_BUILD_STAGES[i];
      this.runBuildStage(stageId);
      onStageProgress?.((i + 1) / totalStages, stageId);
      const isNotLastStage = i < totalStages - 1;
      if (isNotLastStage) {
        await yieldToMainThread();
      }
    }
    this.hasBuiltWorldStages = true;
  }

  /**
   * オープンワールド起動向けに、ステージ間でメインスレッドを譲歩しつつ `TokyoStationMap` を生成する。
   */
  public static async createProgressive(
    scene: THREE.Scene,
    world: RAPIER.World,
    rapier: typeof RAPIER,
    options?: TokyoStationMapOptions & {
      onBuildProgress?: (progress01: number, stageId: TokyoStationMapBuildStageId) => void;
    },
  ): Promise<TokyoStationMap> {
    const map = new TokyoStationMap(scene, world, rapier, {
      ...options,
      deferBuildStages: true,
    });
    await map.buildProgressive(options?.onBuildProgress);
    return map;
  }

  /**
   * 指定したドライブエリア（渋谷 / 東京駅・丸の内 / 西新宿都庁 / お台場レインボーブリッジ / 東京スカイツリー / 三軒茶屋）の
   * 初期スポーン位置・向きを単一 GIS 座標系 SSOT (`openData/geoCoords.ts`) から取得する。
   */
  public static getAreaSpawnTransform(area: DriveAreaId = "shibuya"): AreaSpawnTransform {
    const def = getDriveAreaDefinition(area);
    const spawnX = def.spawnLocal.x;
    const spawnZ = def.spawnLocal.z;
    const spawnY =
      area === "shibuya"
        ? sampleShibuyaTerrainY(spawnX, spawnZ) + def.spawnGroundOffsetY
        : area === "enoshima"
          ? resolveVehicleSpawnY(spawnX, spawnZ, def.spawnGroundOffsetY)
          : def.spawnGroundOffsetY;
    return {
      area: def.id,
      areaLabel: def.labelJa,
      position: new THREE.Vector3(spawnX, spawnY, spawnZ),
      yawRadians: def.spawnYawRadians,
    };
  }

  private mountEnoshimaCoastalScene(): void {
    if (this.enoshimaSceneBuilder) {
      return;
    }
    const builder = new EnoshimaSceneBuilder({
      deferGlbLoads: this.deferGlbLoads,
    });
    // Why 初期 visible = false にするか: 大東京走行中（44km 北側）に相模湾 10km 水面や踏切群を余分に描画・シャドウ収集しないため。
    builder.group.visible = false;
    builder.attachPhysics(this.physicsWorld, this.rapier);
    // Why drivable/obstacle ハンドルを登録するか:
    // VehiclePhysics.wheelRaycastFilter は未登録の y > 0.2m コライダーを垂直構造物とみなして除外するため、
    // 標高 y=2.1..10.2m の R134・江の島大橋・駐車場・湘南港岸壁を走行可能面へ明示登録し、ガードレールを障害物へ分離する。
    for (const handle of builder.getDrivableColliderHandles()) {
      this.drivableColliderHandles.push(handle);
    }
    for (const handle of builder.getObstacleColliderHandles()) {
      this.obstacleColliderHandles.push(handle);
    }
    this.notifyObstacleCollidersChanged();
    this.notifyDrivableCollidersChanged();
    this.enoshimaSceneBuilder = builder;
    this.group.add(builder.group);
  }

  public getAreaSpawnTransform(area: DriveAreaId = "shibuya"): AreaSpawnTransform {
    return TokyoStationMap.getAreaSpawnTransform(area);
  }

  /**
   * 非同期ロードされる都市 GLB モデル（`tokyo_station.glb`, `shibuya_stream.glb`, `street_tree.glb`）の
   * 読み込みおよび 3D ボリュームテクスチャシェーダー設定完了を待機する。
   */
  public async waitForModelsLoaded(timeoutMs = 4000): Promise<void> {
    const hasNoPendingLoads = this.glbLoadPromises.length === 0;
    if (hasNoPendingLoads) {
      return;
    }

    let timeoutId: ReturnType<typeof setTimeout> | null = null;
    const timeoutPromise = new Promise<void>((resolve) => {
      timeoutId = setTimeout(resolve, timeoutMs);
    });
    try {
      await Promise.race([Promise.all(this.glbLoadPromises), timeoutPromise]);
    } finally {
      const hasTimeout = timeoutId !== null;
      if (hasTimeout) {
        clearTimeout(timeoutId!);
      }
    }
  }

  /**
   * 道路・信号アセット内の動的 Light ノードをシーングラフから除外する。
   * Why 信号機 PointLight をシーングラフから削除するか:
   * 道路セグメント・渋谷交差点それぞれの信号機に PointLight が残っていると、
   * visible = false でも Three.js のシーングラフ走査やライト配列収集のオーバーヘッドが発生するため、
   * 信号機の視覚的発光は LED レンズの MeshBasicMaterial のみで表現し、PointLight ノード自体は親から除外する。
   */
  private removeAttachedLights(root: THREE.Object3D): void {
    const lightsToRemove: THREE.Object3D[] = [];
    root.traverse((child) => {
      const isLight = (child as THREE.Light).isLight === true;
      if (isLight) {
        child.visible = false;
        lightsToRemove.push(child);
      }
    });
    for (const lightNode of lightsToRemove) {
      lightNode.removeFromParent();
    }
  }

  private buildJapaneseRoadNetwork(world: RAPIER.World, rapier: typeof RAPIER): void {
    // 基礎地面（40000m × 40000m = 1,600 km²）- 東京23区全域（東西~24km×南北~22km）＋外周地平線まで隙間なく網羅
    // How: 渋谷盆地外周のコサインテーパーと丸の内・大東京平坦面を継ぎ目なく接続し、車道領域の物理高さと完全一致させる
    const groundGeo = new THREE.PlaneGeometry(40000, 40000, 192, 192);
    groundGeo.rotateX(-Math.PI / 2);
    const posAttr = groundGeo.attributes.position;
    for (let i = 0; i < posAttr.count; i++) {
      const vx = posAttr.getX(i);
      const vz = posAttr.getZ(i);
      // Why 渋谷盆地内の CityWideGroundMesh 頂点を -0.55m に沈め、盆地外も <= 0 に制限するか:
      // 166.7m 間隔の粗い PlaneGeometry 頂点を sampleShibuyaTerrainY(vx, vz) で +Y へ持ち上げると、
      // 渋谷盆地外周のコサインテーパーおよび隣接する平坦道路（例: 外苑東通り x=-380..-367, y=0）を
      // 巨大な濃紺三角形が斜めに突き破って最大 +2.3m もの「黒い闇の平面」を空中に露出させてしまうため。
      // 渋谷盆地の起伏は直下で構築する 8m 解像度 ShibuyaTerrainMesh（最低 y ≈ -0.435m）が全面カバーする。
      const isInShibuyaBasin = vx >= -1944 && vx < -395 && vz >= -680 && vz <= 1360;
      const terrainDeltaY = isInShibuyaBasin
        ? -0.55
        : vx >= -395 && vx <= 1200 && vz >= -1200 && vz <= 1400
          ? Math.min(0, getRelativeTerrainDisplacement(vx, vz))
          : 0;
      posAttr.setY(i, terrainDeltaY);
    }
    groundGeo.computeVertexNormals();

    const groundMat = new THREE.MeshStandardMaterial({
      color: 0x383d45,
      roughness: 0.94,
      metalness: 0.02,
      envMapIntensity: 0.35,
    });
    this.applyArchitecture3DTexture(groundMat, "white_granite");
    const groundMesh = new THREE.Mesh(groundGeo, groundMat);
    groundMesh.name = "CityWideGroundMesh";
    groundMesh.position.y = -0.01;
    groundMesh.receiveShadow = true;
    this.group.add(groundMesh);

    // 渋谷全域（x ∈ [-1944, -392], z ∈ [-680, 1360]）連続 3D 起伏地形メッシュ＆Rapier Trimesh 走行コライダー
    // 8m 間隔グリッドで標高差と谷・坂道勾配を連続表現し、東西南北4辺のコサインテーパーで大東京平坦面 (y=0) へ無縫着地させる。
    const terrainXMin = -1944;
    const terrainXMax = -392;
    const terrainZMin = -680;
    const terrainZMax = 1360;
    const terrainStep = 8;
    const terrainCols = Math.floor((terrainXMax - terrainXMin) / terrainStep) + 1;
    const terrainRows = Math.floor((terrainZMax - terrainZMin) / terrainStep) + 1;
    const terrainVertCount = terrainCols * terrainRows;
    const visualTerrainVerts = new Float32Array(terrainVertCount * 3);
    const physicsTerrainVerts = new Float32Array(terrainVertCount * 3);
    const terrainIndices = new Uint32Array((terrainRows - 1) * (terrainCols - 1) * 6);

    for (let r = 0; r < terrainRows; r++) {
      const z = terrainZMin + r * terrainStep;
      for (let c = 0; c < terrainCols; c++) {
        const x = terrainXMin + c * terrainStep;
        const y = sampleShibuyaTerrainY(x, z);
        const idx3 = (r * terrainCols + c) * 3;
        physicsTerrainVerts[idx3] = x;
        physicsTerrainVerts[idx3 + 1] = y;
        physicsTerrainVerts[idx3 + 2] = z;

        // Why ビジュアル地形頂点を物理地形より下げ polygonOffset を付与するか:
        // 8m 解像度の粗い三角形は渋谷の谷底・坂道凹曲面で路面曲面より最大 10cm 近く上へ張り出し、
        // 明治通りやスクランブル交差点のアスファルト上に灰色の三角形が突き抜ける原因になっていたため。
        // 外周 8m の平坦リムでは隣接する丸の内・広域地面との段差を防ぐため -0.015m へ滑らかに戻す。
        // 物理走行コライダー (physicsTerrainVerts) は厳密な標高 y を維持しつつ描画側のみ沈める。
        visualTerrainVerts[idx3] = x;
        visualTerrainVerts[idx3 + 1] = y + computeShibuyaVisualTerrainOffset(x, z);
        visualTerrainVerts[idx3 + 2] = z;
      }
    }

    let triCursor = 0;
    for (let r = 0; r < terrainRows - 1; r++) {
      for (let c = 0; c < terrainCols - 1; c++) {
        const i00 = r * terrainCols + c;
        const i10 = i00 + 1;
        const i01 = (r + 1) * terrainCols + c;
        const i11 = i01 + 1;
        // 反時計回り（+Y 上向き法線）
        terrainIndices[triCursor++] = i00;
        terrainIndices[triCursor++] = i01;
        terrainIndices[triCursor++] = i10;
        terrainIndices[triCursor++] = i10;
        terrainIndices[triCursor++] = i01;
        terrainIndices[triCursor++] = i11;
      }
    }

    const shibuyaTerrainGeo = new THREE.BufferGeometry();
    shibuyaTerrainGeo.setAttribute("position", new THREE.BufferAttribute(visualTerrainVerts, 3));
    shibuyaTerrainGeo.setIndex(new THREE.BufferAttribute(terrainIndices, 1));
    shibuyaTerrainGeo.computeVertexNormals();
    const shibuyaTerrainMat = new THREE.MeshStandardMaterial({
      color: 0x52524e,
      roughness: 0.93,
      metalness: 0.02,
      envMapIntensity: 0.35,
      polygonOffset: true,
      polygonOffsetFactor: 3,
      polygonOffsetUnits: 3,
    });
    this.applyArchitecture3DTexture(shibuyaTerrainMat, "white_granite");
    const shibuyaTerrainMesh = new THREE.Mesh(shibuyaTerrainGeo, shibuyaTerrainMat);
    shibuyaTerrainMesh.name = "ShibuyaTerrainMesh";
    shibuyaTerrainMesh.userData.isRoadInfrastructure = true;
    shibuyaTerrainMesh.receiveShadow = true;
    this.shibuyaTerrainMeshRef = shibuyaTerrainMesh;
    this.group.add(shibuyaTerrainMesh);

    const shibuyaTerrainBody = world.createRigidBody(
      rapier.RigidBodyDesc.fixed().setTranslation(0, 0, 0),
    );
    const shibuyaTrimeshDesc = rapier.ColliderDesc.trimesh(physicsTerrainVerts, terrainIndices)
      .setFriction(0.9)
      .setRestitution(0.01);
    const shibuyaTerrainCollider = world.createCollider(shibuyaTrimeshDesc, shibuyaTerrainBody);
    this.registerCollider(shibuyaTerrainCollider, false, true);

    // 大東京・23区全域（40km × 40km: x,z ∈ [-20000, +20000]）の無縫平坦地面コライダー群
    // 渋谷起伏 Trimesh 領域 (x ∈ [-1944, -392], z ∈ [-680, +1360]) の周囲4象限を隙間なく囲み、
    // 世田谷・練馬・足立・江戸川・お台場・豊洲・東京スカイツリー方面のどこへ走行しても落下ゼロを保証する。
    const groundBody = world.createRigidBody(
      rapier.RigidBodyDesc.fixed().setTranslation(0, -0.5, 0),
    );
    const groundQuadrants: Array<{ hx: number; hz: number; cx: number; cz: number }> = [
      // 東側全域: x ∈ [-395, +20000], z ∈ [-20000, +20000]
      { hx: 10197.5, hz: 20000, cx: 9802.5, cz: 0 },
      // 西側全域: x ∈ [-20000, -1940], z ∈ [-20000, +20000]
      { hx: 9030.0, hz: 20000, cx: -10970.0, cz: 0 },
      // 渋谷北側外帯: x ∈ [-1948, -390], z ∈ [-20000, -676]
      { hx: 779.0, hz: 9662.0, cx: -1169.0, cz: -10338.0 },
      // 渋谷南側外帯: x ∈ [-1948, -390], z ∈ [+1356, +20000]
      { hx: 779.0, hz: 9322.0, cx: -1169.0, cz: 10678.0 },
    ];
    for (const q of groundQuadrants) {
      const desc = rapier.ColliderDesc.cuboid(q.hx, 0.5, q.hz)
        .setTranslation(q.cx, 0, q.cz)
        .setFriction(0.9);
      this.registerCollider(world.createCollider(desc, groundBody), false, true);
    }

    // 登録済み直線道路・交差点パッドのメタデータを保持し、交差点隅切り・曲線歩道クリッピングで共有する
    interface StraightRoadRecord {
      cx: number;
      cz: number;
      minX: number;
      maxX: number;
      minZ: number;
      maxZ: number;
      isEastWest: boolean;
      carriagewayWidth: number;
      sidewalkWidth: number;
    }
    interface PendingIntersectionSpec {
      ix: number;
      iz: number;
      widthX: number;
      depthZ: number;
      lanesX: number;
      lanesZ: number;
      hasCrosswalks: boolean;
      hasCenterDiamond?: boolean;
      hasGuideDots?: boolean;
      crosswalkN?: boolean;
      crosswalkS?: boolean;
      crosswalkE?: boolean;
      crosswalkW?: boolean;
      hasCornerSidewalks?: boolean;
    }
    const registeredStraightRoads: StraightRoadRecord[] = [];
    const pendingIntersections: PendingIntersectionSpec[] = [];
    const collectedLaneEdges: LaneGraphEdge[] = [];
    const collectedJunctionTopologies: JunctionTopology[] = [];
    const collectedJunctionArcs: JunctionConnectionArc[] = [];
    let straightRoadCounter = 0;

    // ヘルパー: 道路セグメントを構築しマテリアル・コライダー・空間メタデータを登録する
    const addRoadSegment = (
      config: JapaneseRoadSegmentConfig,
      center: THREE.Vector3,
      rotationY: number,
    ): void => {
      const segRoadId = config.roadId ?? `${config.name ?? "straight"}-${straightRoadCounter++}`;
      const res = this.roadBuilder.buildSegment(
        { ...config, roadId: segRoadId },
        world,
        rapier,
        center,
        rotationY,
      );
      this.removeAttachedLights(res.group);
      res.group.userData.roadName = config.name;
      this.group.add(res.group);
      for (const m of res.materials) {
        if (config.name && !m.userData.roadName) {
          m.userData.roadName = config.name;
        }
      }
      this.roadMaterials.push(...res.materials);
      for (const pm of res.puddleMaterials) {
        if (!this.puddleMaterials.includes(pm)) {
          this.puddleMaterials.push(pm);
        }
      }
      this.colliders.push(...res.colliders);
      this.obstacleColliderHandles.push(...res.obstacleColliderHandles);
      collectedLaneEdges.push(...res.laneGraphEdges);

      const cross = computeRoadCrossSection(config);
      const isEastWest = Math.abs(Math.sin(rotationY)) > 0.7;
      const halfSpanX = isEastWest ? config.length * 0.5 : cross.halfDriveable;
      const halfSpanZ = isEastWest ? cross.halfDriveable : config.length * 0.5;
      registeredStraightRoads.push({
        cx: center.x,
        cz: center.z,
        minX: center.x - halfSpanX,
        maxX: center.x + halfSpanX,
        minZ: center.z - halfSpanZ,
        maxZ: center.z + halfSpanZ,
        isEastWest,
        carriagewayWidth: cross.driveableWidth,
        sidewalkWidth: config.sidewalkWidth,
      });
    };

    // --- A. 行幸通り（メインアベニュー: 丸の内中央通り z=5・丸の内仲通り z=165・日比谷通り z=250 の各交差点で分割） ---
    // Why not 1本の長尺セグメント（length=280）で生成するか:
    // ガードレールや歩道縁石の物理コライダーが丸の内中央通り（z=5）・仲通り（z=165）・日比谷通り（z=250）の交差点を塞いでしまい、
    // 交差点での右左折ができなくなるため、永代通り等と同様に街区間ごとに分割して交差点開口部を確保する。
    for (const gyokoSeg of [
      { cz: 85.0, len: 138 }, // z = 16 .. 154（丸の内ビル・新丸ビル街区）
      { cz: 205.0, len: 58 }, // z = 176 .. 234（丸の内北街区〜和田倉門交差点手前）
    ]) {
      const gyokoConfig: JapaneseRoadSegmentConfig = {
        name: "Gyoko-dori",
        lanesPerDirection: 2,
        laneWidth: 3.5,
        shoulderWidth: 1.5,
        sidewalkWidth: 4.5,
        curbHeight: 0.15,
        length: gyokoSeg.len,
        hasYellowCenterLine: false,
        hasWhiteDashedLines: true,
        hasCrosswalk: true,
        hasGuardrails: true,
        hasManholes: true,
        // Why len >= 100 のみ途中横断歩道信号を残すか:
        // 短区間（len=58）は両端の交差点（丸の内仲通り・和田倉門）に正規の交差点信号が自動配置されるため、
        // 道路途中に不要な信号が乱立するのを防ぐ。
        hasTrafficLights: gyokoSeg.len >= 100,
        speedLimitSign: 40,
      };
      addRoadSegment(gyokoConfig, new THREE.Vector3(0, 0.01, gyokoSeg.cz), 0);
    }

    // A-2. 行幸通り・和田倉橋〜皇居外苑内堀通り連絡路（z = 266 .. 354, 和田倉濠と日比谷濠の間の土橋・皇居前広場アプローチ）
    const kokyoApproachConfig: JapaneseRoadSegmentConfig = {
      name: "Kokyo-Gaien-Approach",
      lanesPerDirection: 2,
      laneWidth: 3.5,
      shoulderWidth: 1.5,
      sidewalkWidth: 4.0,
      curbHeight: 0.15,
      length: 86,
      hasYellowCenterLine: false,
      hasWhiteDashedLines: true,
      hasCrosswalk: true,
      hasGuardrails: false,
      hasManholes: true,
      // 和田倉門(z=250)・皇居外苑(z=365)の両端交差点に正規交差点信号が配置されるため橋中央の不要信号を抑止
      hasTrafficLights: false,
      speedLimitSign: 40,
    };
    addRoadSegment(kokyoApproachConfig, new THREE.Vector3(0, 0.01, 309), 0);

    // --- B. 丸の内中央通り（z = 5: 大手町 x=-440 〜 東京駅前広場 〜 有楽町 x=+440） ---
    // Why not: 交差する南北幹線（x = -268, 0, +270）および丸の内西通り・東通り（x = -156, +156）を1本の長尺メッシュで重ねると
    // Zファイティングや歩道縁石による車線閉塞が起きるため、5箇所の交差点ごとに6区間へ分割して街区周回走行を可能にする。
    const centralInnerSegments: Array<{ cx: number; len: number; rot: number }> = [
      { cx: -415.5, len: 49, rot: Math.PI / 2 },
      { cx: -325.0, len: 88, rot: Math.PI / 2 },
      { cx: -210.5, len: 89, rot: Math.PI / 2 },
      { cx: -79.5, len: 133, rot: Math.PI / 2 },
      { cx: 79.5, len: 133, rot: -Math.PI / 2 },
      { cx: 211.5, len: 91, rot: -Math.PI / 2 },
      { cx: 361.5, len: 157, rot: -Math.PI / 2 },
    ];
    for (const seg of centralInnerSegments) {
      addRoadSegment(
        {
          name: "Marunouchi-Central-Ave",
          lanesPerDirection: 1,
          laneWidth: 3.25,
          shoulderWidth: 1.0,
          sidewalkWidth: 3.0,
          curbHeight: 0.15,
          length: seg.len,
          hasYellowCenterLine: true,
          hasWhiteDashedLines: false,
          hasCrosswalk: true,
          hasGuardrails: false,
          hasManholes: true,
          hasTrafficLights: true,
          speedLimitSign: 40,
        },
        new THREE.Vector3(seg.cx, 0.012, 5),
        seg.rot,
      );
    }

    // --- C. 丸の内仲通り（z = 165: 大手町仲通り x=-440 〜 丸の内ブリックスクエア 〜 有楽町 x=+440） ---
    for (const seg of centralInnerSegments) {
      addRoadSegment(
        {
          name: "Marunouchi-Naka-dori",
          lanesPerDirection: 1,
          laneWidth: 3.25,
          shoulderWidth: 1.0,
          sidewalkWidth: 3.5,
          curbHeight: 0.15,
          length: seg.len,
          hasYellowCenterLine: false,
          hasWhiteDashedLines: true,
          hasCrosswalk: true,
          hasGuardrails: false,
          hasManholes: true,
          hasTrafficLights: true,
          speedLimitSign: 30,
        },
        new THREE.Vector3(seg.cx, 0.012, 165),
        seg.rot,
      );
    }

    // --- D. 日比谷通り（z = 250: 国道1号・都道403号 大手町・和田倉門 〜 馬場先門・日比谷 x=-268..+480） ---
    // Why not cx: -381（x = -480..-282）: 渋谷・宮益坂（x = -560..-400, z = 250..232）と衝突・貫通し、
    // 宮益坂の車道中央にガードレールを生成してしまうため撤去。永代通り（x = -268）以東のみ直線維持。
    const hibiyaSegments: Array<{ cx: number; len: number; rot: number }> = [
      { cx: -210.5, len: 89, rot: Math.PI / 2 },
      { cx: -90.0, len: 112, rot: Math.PI / 2 }, // x=-146 .. -34 (楠公通りアプローチ合流西側まで)
      { cx: 79.5, len: 133, rot: -Math.PI / 2 },
      { cx: 211.5, len: 91, rot: -Math.PI / 2 },
      { cx: 381.5, len: 197, rot: -Math.PI / 2 },
    ];
    for (const seg of hibiyaSegments) {
      addRoadSegment(
        {
          name: "Hibiya-dori",
          lanesPerDirection: 3,
          laneWidth: 3.5,
          shoulderWidth: 1.5,
          sidewalkWidth: 4.0,
          curbHeight: 0.15,
          length: seg.len,
          hasYellowCenterLine: false,
          hasWhiteDashedLines: true,
          hasCrosswalk: true,
          hasGuardrails: true,
          hasManholes: true,
          hasTrafficLights: true,
          speedLimitSign: 60,
        },
        new THREE.Vector3(seg.cx, 0.012, 250),
        seg.rot,
      );
    }

    // --- E. 内堀通り（z = 365: 都道301号 大手門 x=-480 〜 皇居前広場・二重橋前 〜 祝田橋・桜田門 x=+480） ---
    // Why 外側2区間のみ直線で構築するか:
    // 中央区間（x = -253 .. +255）は国土地理院オープンデータの曲線道路コリドー（nav-road-uchibori-dori）として
    // 皇居前広場に沿って緩やかに湾曲して構築されるため、直線セグメントを重複配置すると縁石が交差してしまうため。
    for (const seg of [
      { cx: -437.0, len: 86, rot: Math.PI / 2 },
      { cx: -307.5, len: 53, rot: Math.PI / 2 },
      { cx: 381.5, len: 197, rot: -Math.PI / 2 },
    ]) {
      addRoadSegment(
        {
          name: "Uchibori-dori",
          lanesPerDirection: 2,
          laneWidth: 3.5,
          shoulderWidth: 1.5,
          sidewalkWidth: 4.0,
          curbHeight: 0.15,
          length: seg.len,
          hasYellowCenterLine: false,
          hasWhiteDashedLines: true,
          hasCrosswalk: true,
          hasGuardrails: true,
          hasManholes: true,
          hasTrafficLights: true,
          speedLimitSign: 50,
        },
        new THREE.Vector3(seg.cx, 0.012, 365),
        seg.rot,
      );
    }

    // --- F. 永代通り・大手町大通り（x = -268: 国道1号 日本橋口 z=-85 〜 大手町交差点 z=250 〜 大手門 z=365） ---
    // --- G. 鍛冶橋通り・馬場先門通り（x = +270: 都道406号 京橋口 z=-85 〜 馬場先門交差点 z=250 〜 皇居外苑楠公前 z=365） ---
    // Why Eitai-dori (x = -268) のみ z = 95 前後を分割するか:
    // 渋谷から東へ伸びる国道246号・青山通り（z = 95, x = -735 .. -283）が永代通り（x = -268）にT字接続するため、
    // 分割しないと永代通りの西側歩道縁石・ガードレール・信号柱が国道246号の車道を塞いでしまうため。
    for (const arterial of [
      {
        x: -268,
        name: "Eitai-dori",
        speedLimit: 50,
        segments: [
          { cz: -45.5, len: 79 }, // z = -85 .. -6
          { cz: 49.0, len: 66 }, // z = 16 .. 82（国道246号交差点 z = 95 南側まで）
          { cz: 131.0, len: 46 }, // z = 108 .. 154（国道246号交差点 z = 95 北側から）
          { cz: 205.0, len: 58 }, // z = 176 .. 234
          { cz: 309.0, len: 86 }, // z = 266 .. 352
        ],
      },
      {
        x: 270,
        name: "Babasakimon-Kajibashi-dori",
        speedLimit: 50,
        segments: [
          { cz: -45.5, len: 79 }, // z = -85 .. -6
          { cz: 85.0, len: 138 }, // z = 16 .. 154
          { cz: 205.0, len: 58 }, // z = 176 .. 234
          { cz: 309.0, len: 86 }, // z = 266 .. 352
        ],
      },
    ]) {
      for (const zSeg of arterial.segments) {
        addRoadSegment(
          {
            name: arterial.name,
            lanesPerDirection: 2,
            laneWidth: 3.5,
            shoulderWidth: 1.5,
            sidewalkWidth: 4.0,
            curbHeight: 0.15,
            length: zSeg.len,
            hasYellowCenterLine: false,
            hasWhiteDashedLines: true,
            hasCrosswalk: true,
            hasGuardrails: true,
            hasManholes: true,
            hasTrafficLights: true,
            speedLimitSign: arterial.speedLimit,
          },
          new THREE.Vector3(arterial.x, 0.011, zSeg.cz),
          0,
        );
      }
    }

    // --- G-2. 丸の内西通り（x = -156）＆ 丸の内東通り・大名小路（x = +156）の街区縦断通り ---
    // How: 丸ビル・新丸ビル・KITTE・明治安田生命ビル等の街区裏通りへ右左折進入できるよう、
    // 中央通り(z=5)〜仲通り(z=165)〜日比谷通り(z=250)を結ぶ南北街路を生成する。
    for (const sideStreet of [
      { x: -156, name: "Marunouchi-West-St" },
      { x: 156, name: "Marunouchi-East-St" },
    ]) {
      for (const zSeg of [
        { cz: 85.0, len: 138 }, // z = 16 .. 154
        { cz: 205.0, len: 58 }, // z = 176 .. 234
      ]) {
        addRoadSegment(
          {
            name: sideStreet.name,
            lanesPerDirection: 1,
            laneWidth: 3.25,
            shoulderWidth: 1.0,
            sidewalkWidth: 2.5,
            curbHeight: 0.15,
            length: zSeg.len,
            hasYellowCenterLine: false,
            hasWhiteDashedLines: true,
            hasCrosswalk: true,
            hasGuardrails: false,
            hasManholes: true,
            hasTrafficLights: true,
            speedLimitSign: 30,
          },
          new THREE.Vector3(sideStreet.x, 0.011, zSeg.cz),
          0,
        );
      }
    }

    // --- H. 交差点フラットアスファルト接続パッド＆交差点路面標示（x ∈ {-268, -156, 0, +156, +270} × z ∈ {5, 165, 250, 365}） ---
    // Why not PuddleMaterial を交差点パッドに使うか:
    // PuddleMaterial は歩道・広場タイル用の単色シェーダーであり、前後の車道セグメント（JapaneseRoadMaterial）と
    // アスファルト砕石骨材・石英チップ・微細クラック・3D法線バンプ・色調が異なるため、交差点だけ真っ黒な別マテリアルの板に見えてしまう。
    // 車道と同一の JapaneseRoadMaterial({ isIntersection: true }) を共有し、さらに交差点内の横断歩道・車線誘導ドット破線を重畳する。
    const intersectionPadMat = new JapaneseRoadMaterial({
      baseRoughness: 0.85,
      baseMetalness: 0.12,
      isIntersection: true,
    });
    this.roadMaterials.push(intersectionPadMat);

    const addIntersectionPadAndMarkings = (
      ix: number,
      iz: number,
      widthX: number,
      depthZ: number,
      lanesX: number,
      lanesZ: number,
      hasCrosswalks = true,
      options?: {
        hasCenterDiamond?: boolean;
        hasGuideDots?: boolean;
        crosswalkN?: boolean;
        crosswalkS?: boolean;
        crosswalkE?: boolean;
        crosswalkW?: boolean;
        hasCornerSidewalks?: boolean;
      },
    ): void => {
      pendingIntersections.push({
        ix,
        iz,
        widthX,
        depthZ,
        lanesX,
        lanesZ,
        hasCrosswalks,
        hasCenterDiamond: options?.hasCenterDiamond,
        hasGuideDots: options?.hasGuideDots,
        crosswalkN: options?.crosswalkN,
        crosswalkS: options?.crosswalkS,
        crosswalkE: options?.crosswalkE,
        crosswalkW: options?.crosswalkW,
        hasCornerSidewalks: options?.hasCornerSidewalks,
      });
    };

    const intersectionXs = [-268, 0, 270];
    const intersectionZs = [
      { z: 5, depth: 22, lanesZ: 1 },
      { z: 165, depth: 22, lanesZ: 1 },
      { z: 250, depth: 32, lanesZ: 3 },
      { z: 365, depth: 26, lanesZ: 2 },
    ];
    for (const ix of intersectionXs) {
      for (const iz of intersectionZs) {
        addIntersectionPadAndMarkings(ix, iz.z, 26, iz.depth, 2, iz.lanesZ, true);
      }
    }
    for (const sideIx of [-156, 156]) {
      for (const iz of [
        { z: 5, depth: 22, lanesZ: 1 },
        { z: 165, depth: 22, lanesZ: 1 },
        { z: 250, depth: 32, lanesZ: 3 },
      ]) {
        addIntersectionPadAndMarkings(sideIx, iz.z, 20, iz.depth, 1, iz.lanesZ, true);
      }
    }

    // 丸の内駅前広場の石畳歩道（グレータイル・水たまりシェーダー適用：行幸通り南端 z = -10m の手前に配置）
    const plazaGeo = new THREE.PlaneGeometry(220, 28);
    plazaGeo.rotateX(-Math.PI / 2);
    const plazaMat = new PuddleMaterial({
      baseColor: 0x64748b,
      baseRoughness: 0.72,
      baseMetalness: 0.08,
      puddleThreshold: 0.44,
    });
    this.puddleMaterials.push(plazaMat);
    const plaza = new THREE.Mesh(plazaGeo, plazaMat);
    plaza.userData.isRoadInfrastructure = true;
    plaza.position.set(0, 0.025, -24.5);
    plaza.receiveShadow = true;
    this.group.add(plaza);

    // 行幸通りサイドエスプラネード石畳広場（丸の内中央通り〜仲通り〜日比谷通りの間の街区歩道外側に分割配置し、交差道路車道との重なりを回避）
    const esplanadeMat = new PuddleMaterial({
      baseColor: 0x475569,
      baseRoughness: 0.75,
      baseMetalness: 0.1,
      puddleThreshold: 0.43,
    });
    this.puddleMaterials.push(esplanadeMat);

    for (const espSeg of [
      { cz: 85, len: 132 },
      { cz: 205, len: 54 },
    ]) {
      const esplanadeGeo = new THREE.PlaneGeometry(22, espSeg.len);
      esplanadeGeo.rotateX(-Math.PI / 2);
      for (const sideX of [-25, 25]) {
        const espMesh = new THREE.Mesh(esplanadeGeo, esplanadeMat);
        espMesh.userData.isRoadInfrastructure = true;
        espMesh.position.set(sideX, 0.02, espSeg.cz);
        espMesh.receiveShadow = true;
        this.group.add(espMesh);
      }
    }

    // 皇居外苑（Kokyo Gaien）の玉砂利・大芝生苑地（和田倉濠・日比谷濠と内堀通りの間の緑地広場 z = 342）
    const kokyoLawnMat = new THREE.MeshStandardMaterial({
      color: 0x2d4c2b,
      roughness: 0.92,
      metalness: 0.04,
      envMapIntensity: 0.35,
    });
    for (const lawnX of [-135, 135, -380, 382]) {
      const lawnGeo = new THREE.PlaneGeometry(180, 26);
      lawnGeo.rotateX(-Math.PI / 2);
      const lawnMesh = new THREE.Mesh(lawnGeo, kokyoLawnMat);
      lawnMesh.userData.isRoadInfrastructure = true;
      lawnMesh.position.set(lawnX, 0.015, 340);
      lawnMesh.receiveShadow = true;
      this.group.add(lawnMesh);
    }

    // --- I. 渋谷エリア実在幹線道路網: 明治通り（都道305号）渋谷駅前本線および放射状接続 ---
    // Why not addRoadSegment による直線明治通り・東西連絡路:
    // 直線板道路はスポーン直前（z = -49, z = 124）に架空の直角横断歩道・停止線スタンプを自動生成し、
    // 渋谷の景色を「碁盤の目」に見せる最大の幾何学的要因であったため完全廃止。
    // 明治通り渋谷駅前本線（nav-road-meiji-dori）は Section J にて国土地理院オープンデータに基づく
    // 多頂点 Catmull-Rom スプライン曲線道路（buildPolylineSegment: 3車線・白破線・縁石・歩道）として構築する。
    // また東西連絡路（Shibuya-Station-Link-St）も nav-road-shibuya-scramble に完全包含されているため直線生成を廃止。

    // 渋谷スクランブル交差点 (-990.7, 275.8) および宮益坂下交差点 (-818.4, 245.8)
    addIntersectionPadAndMarkings(-990.7, 275.8, 44, 44, 3, 3, false, {
      hasCenterDiamond: false,
      hasGuideDots: false,
      hasCornerSidewalks: false,
    });
    addIntersectionPadAndMarkings(-818.4, 245.8, 32, 24, 3, 2, false, {
      hasCenterDiamond: false,
      hasGuideDots: false,
      hasCornerSidewalks: false,
    });

    // 渋谷スクランブル交差点 象徴の対角線X字型スクランブル横断歩道（斜め横断歩道、3D地形追従）
    const scrambleGroundY = sampleShibuyaTerrainY(-990.7, 275.8);
    const scrambleDiagonalCrosswalks = this.roadBuilder.buildScrambleDiagonalCrosswalks(
      44,
      sampleShibuyaTerrainY,
      -990.7,
      275.8,
      scrambleGroundY,
    );
    scrambleDiagonalCrosswalks.position.set(-990.7, scrambleGroundY + 0.0336, 275.8);
    this.group.add(scrambleDiagonalCrosswalks);

    // 永代通り×国道246号T字交差点（x = -268 × z = 95）フラットアスファルト接続パッド＆路面標示
    addIntersectionPadAndMarkings(-268, 95, 26, 26, 2, 2, true);

    // I-6. 渋谷放射状曲線道路合流点 3D起伏追従アスファルト接続パッド（非鏡像 1:1 座標）
    const shibuyaRadialIntersections = [
      { x: -1440.0, z: 675.0, w: 34, d: 32, lx: 2, lz: 2 }, // 道玄坂上交差点（玉川通り合流）
      { x: -1530.0, z: 705.0, w: 32, d: 30, lx: 2, lz: 2 }, // 神泉町交差点（南平台）
      { x: -1625.0, z: 740.0, w: 34, d: 30, lx: 3, lz: 2 }, // 山手通り・山手神泉交差点
      { x: -1325.0, z: 151.3, w: 30, d: 28, lx: 2, lz: 2 }, // 東急本店前交差点（松濤文化村通り×センター街）
      { x: -1445.0, z: 75.0, w: 28, d: 26, lx: 1, lz: 1 }, // 松濤二丁目交差点
      { x: -981.6, z: 185.0, w: 26, d: 24, lx: 2, lz: 1 }, // 神南一丁目交差点（MODI/公園通り入口）
      { x: -1108.1, z: -43.6, w: 28, d: 26, lx: 2, lz: 1 }, // 渋谷PARCO前交差点（オルガン坂合流）
      { x: -1165.0, z: -120.0, w: 28, d: 26, lx: 2, lz: 1 }, // 勤労福祉会館前交差点（神南二丁目連絡路）
      { x: -1210.0, z: -202.0, w: 30, d: 28, lx: 2, lz: 2 }, // 渋谷区役所・NHK放送センター前交差点
      { x: -1155.0, z: 128.0, w: 26, d: 24, lx: 1, lz: 1 }, // 宇田川町交番前交差点（センター街×オルガン坂）
      { x: -995.0, z: 675.0, w: 26, d: 24, lx: 1, lz: 1 }, // さくら坂上・インフォスタワー前交差点
      { x: -974.8, z: 519.7, w: 32, d: 28, lx: 2, lz: 2 }, // セルリアンタワー前・玉川通り
      { x: -1177.4, z: 600.6, w: 28, d: 26, lx: 2, lz: 1 }, // さくら坂西口・玉川通り合流交差点
      { x: -762.8, z: 435.5, w: 36, d: 32, lx: 3, lz: 2 }, // 渋谷駅東口・明治通り×国道246号×六本木通り
      { x: -501.1, z: 194.8, w: 30, d: 28, lx: 2, lz: 2 }, // 宮益坂上交差点（宮益坂×青山通り）
      { x: -841.2, z: -61.2, w: 30, d: 26, lx: 2, lz: 2 }, // 神宮前・美竹通り北交差点
      { x: -457.3, z: 725.0, w: 30, d: 28, lx: 2, lz: 2 }, // 渋谷橋（明治通り×恵比寿カーブ接続）
    ];
    for (const ri of shibuyaRadialIntersections) {
      addIntersectionPadAndMarkings(ri.x, ri.z, ri.w, ri.d, ri.lx, ri.lz, false, {
        hasCenterDiamond: false,
        hasGuideDots: false,
        hasCornerSidewalks: false,
      });
    }

    // I-6b. SHIBUYA109前Y字路（道玄坂 SW × 文化村通り NW 分岐 (-1159.4, 272.4) 有機的Y字拡幅アスファルト＋三角広場基壇）
    const yForkGroup = new THREE.Group();
    yForkGroup.name = "Intersection_-1159_272";
    yForkGroup.userData.isRoadInfrastructure = true;
    yForkGroup.position.set(0, 0.0155, 0);

    const drapeHorizontalShape = (geom: THREE.BufferGeometry): void => {
      const posAttr = geom.getAttribute("position");
      if (!posAttr) {
        return;
      }
      for (let i = 0; i < posAttr.count; i++) {
        const vx = posAttr.getX(i);
        const vz = posAttr.getZ(i);
        posAttr.setY(i, posAttr.getY(i) + sampleShibuyaTerrainY(vx, vz));
      }
      posAttr.needsUpdate = true;
      geom.computeVertexNormals();
    };

    const yForkShape = new THREE.Shape();
    yForkShape.moveTo(-1148.0, -261.0);
    yForkShape.lineTo(-1182.0, -240.0);
    yForkShape.lineTo(-1192.0, -251.0);
    yForkShape.quadraticCurveTo(-1178.0, -272.4, -1194.0, -294.0);
    yForkShape.lineTo(-1184.0, -305.0);
    yForkShape.lineTo(-1148.0, -284.0);
    yForkShape.closePath();
    const yForkGeo = new THREE.ShapeGeometry(yForkShape, 12);
    yForkGeo.rotateX(-Math.PI / 2);
    drapeHorizontalShape(yForkGeo);
    const yForkMesh = new THREE.Mesh(yForkGeo, intersectionPadMat);
    yForkMesh.name = "Shibuya109YForkAsphalt";
    yForkMesh.userData.isRoadInfrastructure = true;
    yForkMesh.receiveShadow = true;
    yForkGroup.add(yForkMesh);

    const yForkCorePlaneGeo = new THREE.PlaneGeometry(16, 16, 4, 4);
    yForkCorePlaneGeo.rotateX(-Math.PI / 2);
    yForkCorePlaneGeo.translate(-1162.0, -0.0005, 272.4);
    drapeHorizontalShape(yForkCorePlaneGeo);
    const yForkCorePlane = new THREE.Mesh(yForkCorePlaneGeo, intersectionPadMat);
    yForkCorePlane.userData.isRoadInfrastructure = true;
    yForkGroup.add(yForkCorePlane);
    this.group.add(yForkGroup);

    const plaza109IslandShape = new THREE.Shape();
    plaza109IslandShape.moveTo(-1176.0, -272.4);
    plaza109IslandShape.lineTo(-1190.0, -255.0);
    plaza109IslandShape.lineTo(-1226.0, -252.0);
    plaza109IslandShape.lineTo(-1226.0, -293.0);
    plaza109IslandShape.lineTo(-1190.0, -290.0);
    plaza109IslandShape.quadraticCurveTo(-1176.0, -280.0, -1176.0, -272.4);
    const plaza109IslandGeo = new THREE.ShapeGeometry(plaza109IslandShape, 12);
    plaza109IslandGeo.rotateX(-Math.PI / 2);
    drapeHorizontalShape(plaza109IslandGeo);
    const plaza109IslandMat = new THREE.MeshStandardMaterial({
      color: 0xa8a6a0,
      roughness: 0.72,
      metalness: 0.06,
    });
    this.applyArchitecture3DTexture(plaza109IslandMat, "white_granite");
    const plaza109IslandMesh = new THREE.Mesh(plaza109IslandGeo, plaza109IslandMat);
    plaza109IslandMesh.name = "Shibuya109TriangularPlazaApron";
    plaza109IslandMesh.userData.isRoadInfrastructure = true;
    plaza109IslandMesh.position.set(0, 0.022, 0);
    plaza109IslandMesh.receiveShadow = true;
    this.group.add(plaza109IslandMesh);

    const plaza109CurbPts: Array<[number, number]> = [
      [-1218.0, 252.5],
      [-1190.0, 255.0],
      [-1182.5, 263.5],
      [-1176.0, 272.4],
      [-1182.5, 281.5],
      [-1190.0, 290.0],
      [-1218.0, 292.5],
    ];
    const plaza109CurbMat = new THREE.MeshStandardMaterial({
      color: 0xc2bfb8,
      roughness: 0.66,
      metalness: 0.05,
    });
    this.applyArchitecture3DTexture(plaza109CurbMat, "white_granite");
    const plaza109CurbGroup = new THREE.Group();
    plaza109CurbGroup.name = "Shibuya109TriangularPlazaCurb";
    plaza109CurbGroup.userData.isRoadInfrastructure = true;
    for (let ci = 0; ci < plaza109CurbPts.length - 1; ci++) {
      const [ax, az] = plaza109CurbPts[ci];
      const [bx, bz] = plaza109CurbPts[ci + 1];
      const segLen = Math.hypot(bx - ax, bz - az);
      const midX = (ax + bx) * 0.5;
      const midZ = (az + bz) * 0.5;
      const midY = sampleShibuyaTerrainY(midX, midZ);
      const segMesh = new THREE.Mesh(
        new THREE.BoxGeometry(0.32, 0.24, segLen + 0.16),
        plaza109CurbMat,
      );
      segMesh.name = `Shibuya109TriangularPlazaCurb_${ci}`;
      segMesh.userData.isRoadInfrastructure = true;
      segMesh.position.set(midX, midY + 0.04, midZ);
      const curbYaw = Math.atan2(bx - ax, bz - az);
      segMesh.rotation.y = curbYaw;
      segMesh.receiveShadow = true;
      plaza109CurbGroup.add(segMesh);

      const curbColDesc = rapier.ColliderDesc.cuboid(0.16, 0.12, segLen * 0.5 + 0.08)
        .setTranslation(midX, midY + 0.04, midZ)
        .setRotation({ x: 0, y: Math.sin(curbYaw * 0.5), z: 0, w: Math.cos(curbYaw * 0.5) })
        .setFriction(0.75)
        .setRestitution(0.05);
      this.registerCollider(world.createCollider(curbColDesc, this.worldOriginStaticBody), true);
    }
    this.group.add(plaza109CurbGroup);

    // I-7. 渋谷ハチ公前広場インフラ（忠犬ハチ公像・石畳舗装・植栽・ベンチ・照明灯・JR駅前キャノピー）
    this.shibuyaProceduralBuilder.buildHachikoPlazaInfrastructure(world, rapier, groundBody);

    // I-8. 渋谷センター街（バスケットボール通り）インフラ（歩行者天国タイル舗装・入口アーチ看板・フラッグ・沿道商業テナントビル群）
    this.shibuyaProceduralBuilder.buildShibuyaCenterGaiInfrastructure(world, rapier, groundBody);

    // I-9. 公園通り北側（西武・マルイ・MODI・神南）＆道玄坂沿道の連続歩道広場・商業ビル街並み補完
    this.shibuyaProceduralBuilder.buildShibuyaStreetscapeFillInfrastructure(
      world,
      rapier,
      groundBody,
    );

    // --- J. 曲線・屈曲道路区間（Section P で全直線道路・交差点が登録された後に一括構築して片側クリッピングを適用） ---

    // --- K. 10倍広域マップ拡張: 渋谷南北・西側延伸大動脈（原宿・代々木・恵比寿・山手通り・神泉・駒沢通り） ---
    // Why not addRoadSegment による直線グリッド道路:
    // 直線板道路（明治通り北・明治通り南・山手通り・駒沢通り）は直角・平行なグリッド構造を生み出し、
    // 渋谷の景色を「碁盤の目」に見せる根本原因であったため完全撤去。
    // 原宿方面・恵比寿方面・山手通りはすべて Section J の Catmull-Rom スプライン曲線道路
    // （nav-road-meiji-dori-harajuku-curve, nav-road-meiji-dori-ebisu-curve, nav-road-yamate-dori）として構築する。

    // --- L. 10倍広域マップ拡張: 青山・六本木・赤坂大動脈（六本木通り・外苑東通り・青山通り本線） ---
    // 1. 六本木通り（都道412号: z = -350, 六本木ヒルズ〜赤坂アークヒルズ〜日比谷公園）
    // Why not cx: -465（西麻布〜渋谷区間）: 直角東西グリッド道路となるため撤去し、港区側（六本木〜溜池〜日比谷公園）のみ直線維持。
    for (const roppongiSeg of [
      { cx: -280, len: 168 }, // 六本木 x=-364 .. 溜池 x=-196
      { cx: -90, len: 148 }, // 溜池 x=-164 .. 日比谷公園 x=-16
    ]) {
      addRoadSegment(
        {
          name: "Roppongi-dori",
          lanesPerDirection: 3,
          laneWidth: 3.5,
          shoulderWidth: 1.5,
          sidewalkWidth: 4.0,
          curbHeight: 0.15,
          length: roppongiSeg.len,
          hasYellowCenterLine: false,
          hasWhiteDashedLines: true,
          hasCrosswalk: true,
          hasGuardrails: true,
          hasManholes: true,
          hasTrafficLights: true,
          speedLimitSign: 50,
        },
        new THREE.Vector3(roppongiSeg.cx, 0.012, -350),
        Math.PI / 2,
      );
    }

    // 2. 外苑西通り（キラー通り: x = -550 南北幹線）
    // Why not addRoadSegment: 明治通り（x = -750）と完全平行に走る直線板道路であり、
    // 渋谷エリアを直角格子状にする主要因であったため撤去。

    // 3. 外苑東通り（x = -380 南北幹線: 六本木〜青山一丁目〜信濃町、z = 98 国道246号・z = 400 六本木通り交差で分割開口）
    for (const gaienEastSeg of [
      { cz: -168.5, len: 331 }, // 六本木東 z=-334 .. 新宿通り南側 z=-3
      { cz: 45.5, len: 65 }, // 新宿通り北側 z=13 .. 国道246号南側 z=78
      { cz: 137.5, len: 39 }, // 国道246号北側 z=118 .. 仲通り延長南側 z=157
      { cz: 203.5, len: 61 }, // 仲通り延長北側 z=173 .. 青山一丁目 z=234
      { cz: 309, len: 86 }, // 青山一丁目 z=266 .. 内堀通り南側 z=352
      { cz: 473.5, len: 121 }, // 六本木通り北側 z=413 .. 信濃町方面 z=534
    ]) {
      addRoadSegment(
        {
          name: "Gaien-Higashi-dori",
          lanesPerDirection: 2,
          laneWidth: 3.5,
          shoulderWidth: 1.2,
          sidewalkWidth: 3.5,
          curbHeight: 0.15,
          length: gaienEastSeg.len,
          hasYellowCenterLine: false,
          hasWhiteDashedLines: true,
          hasCrosswalk: true,
          hasGuardrails: true,
          hasManholes: true,
          // Why hasTrafficLights: false:
          // 直線板道路の自動信号機配置は、スプライン道路である国道246号連絡路（nav-road-route246: z=98, x=-371.4）
          // や宮益坂（nav-road-shibuya-miyamasuzaka）の走行車線内に信号柱コライダーを突き刺し
          // 「見えない壁」を発生させるため無効化する。
          hasTrafficLights: false,
          speedLimitSign: 50,
        },
        new THREE.Vector3(-380, 0.011, gaienEastSeg.cz),
        0,
      );
    }
    addIntersectionPadAndMarkings(-380, 98, 28, 40, 2, 2, false, {
      hasCenterDiamond: false,
      hasGuideDots: false,
      hasCornerSidewalks: false,
    });
    addIntersectionPadAndMarkings(-380, 400, 28, 26, 2, 2, false, {
      hasCenterDiamond: false,
      hasGuideDots: false,
      hasCornerSidewalks: false,
    });

    // 4. 青山通り（国道246号）本線東西（z = 250: 青山一丁目〜赤坂見附）
    // Why not cx: -465（表参道区間）: 表参道区間（z = 250, x = -534..-396）は宮益坂・スクランブル（z = 248）と
    // 水平直角グリッドを形成するため撤去。赤坂見附永代通り接続区間のみ直線維持。
    for (const r246Main of [
      { cx: -322.5, len: 83 }, // 青山一丁目 x=-364 .. 赤坂見附永代通り西端 x=-281
    ]) {
      addRoadSegment(
        {
          name: "Route-246-Aoyama-dori-Main",
          lanesPerDirection: 3,
          laneWidth: 3.5,
          shoulderWidth: 1.5,
          sidewalkWidth: 4.0,
          curbHeight: 0.15,
          length: r246Main.len,
          hasYellowCenterLine: false,
          hasWhiteDashedLines: true,
          hasCrosswalk: true,
          hasGuardrails: true,
          hasManholes: true,
          hasTrafficLights: false,
          speedLimitSign: 60,
        },
        new THREE.Vector3(r246Main.cx, 0.012, 250),
        Math.PI / 2,
      );
    }

    // --- M. 10倍広域マップ拡張: 皇居一周パノラマ大周回道路（内堀通り周回コース） ---
    // 1. 皇居西側・内堀通り（三宅坂〜半蔵門〜イギリス大使館前: x = -350）
    addRoadSegment(
      {
        name: "Uchibori-dori-West-Hanzomon",
        lanesPerDirection: 3,
        laneWidth: 3.5,
        shoulderWidth: 1.5,
        sidewalkWidth: 4.0,
        curbHeight: 0.15,
        length: 453,
        hasYellowCenterLine: false,
        hasWhiteDashedLines: true,
        hasCrosswalk: true,
        hasGuardrails: true,
        hasManholes: true,
        hasTrafficLights: true,
        speedLimitSign: 50,
      },
      new THREE.Vector3(-350, 0.011, 607.5),
      0,
    );

    // 2. 皇居北側・内堀通り（千鳥ヶ淵〜北の丸公園〜竹橋: z = 850）
    addRoadSegment(
      {
        name: "Uchibori-dori-North-Takebashi",
        lanesPerDirection: 3,
        laneWidth: 3.5,
        shoulderWidth: 1.5,
        sidewalkWidth: 4.0,
        curbHeight: 0.15,
        length: 318,
        hasYellowCenterLine: false,
        hasWhiteDashedLines: true,
        hasCrosswalk: true,
        hasGuardrails: true,
        hasManholes: true,
        hasTrafficLights: true,
        speedLimitSign: 50,
      },
      new THREE.Vector3(-175, 0.012, 850),
      Math.PI / 2,
    );

    // 3. 皇居東側・内堀通り（竹橋〜気象庁前〜大手門・大手町: x = 0）
    // Why cz: 626, len: 420:
    // 内堀通り皇居外苑カーブ区間（nav-road-uchibori-dori: z=390）との重複を解消し、
    // 端部の制限速度標識（x=13.2, z=387.1）がカーブ車道内に突き刺さる「見えない壁」を防止する。
    addRoadSegment(
      {
        name: "Uchibori-dori-East-Otemon",
        lanesPerDirection: 3,
        laneWidth: 3.5,
        shoulderWidth: 1.5,
        sidewalkWidth: 4.0,
        curbHeight: 0.15,
        length: 418,
        hasYellowCenterLine: false,
        hasWhiteDashedLines: true,
        hasCrosswalk: true,
        hasGuardrails: true,
        hasManholes: true,
        hasTrafficLights: false,
      },
      new THREE.Vector3(0, 0.011, 625),
      0,
    );

    // --- N. 10倍広域マップ拡張: 神田・秋葉原・日本橋（北側大動脈） ---
    // 1. 中央通り北延伸（日本橋〜神田駅前〜万世橋・秋葉原: x = 156）
    // Why split around (156, 379): 内堀通りカーブ区間（z = 379）を跨いで単一長尺セグメントにすると
    // 中央通り歩道ガードレールが内堀通り車道を横断してしまうため、交差点南北で分割する
    for (const chuoNorthSeg of [
      { cz: 316.5, len: 101 }, // 大手町北 z=266 .. 内堀通り交点南 z=367
      { cz: 614.0, len: 446 }, // 内堀通り交点北 z=391 .. 竹橋・秋葉原交差点南端 z=837
    ]) {
      addRoadSegment(
        {
          name: "Chuo-dori-North-Kanda",
          lanesPerDirection: 2,
          laneWidth: 3.5,
          shoulderWidth: 1.2,
          sidewalkWidth: 4.0,
          curbHeight: 0.15,
          length: chuoNorthSeg.len,
          hasYellowCenterLine: false,
          hasWhiteDashedLines: true,
          hasCrosswalk: true,
          hasGuardrails: true,
          hasManholes: true,
          hasTrafficLights: true,
          speedLimitSign: 40,
        },
        new THREE.Vector3(156, 0.011, chuoNorthSeg.cz),
        0,
      );
    }

    // 2. 昭和通り（都道316号: x = 650, 新橋〜銀座〜宝町〜日本橋〜神田〜秋葉原の片側4車線メガコリドー）
    for (const showaSeg of [
      { cz: -550, len: 368 }, // 新橋 z=-734 .. 晴海通り z=-366
      { cz: -171, len: 326 }, // 晴海通り z=-334 .. 鍛冶橋通り z=-8
      { cz: 126, len: 216 }, // 鍛冶橋通り z=18 .. 永代通り z=234
      { cz: 550, len: 568 }, // 永代通り z=266 .. 神田・秋葉原 z=834
    ]) {
      addRoadSegment(
        {
          name: "Showa-dori-Mega-Arterial",
          lanesPerDirection: 4,
          laneWidth: 3.5,
          shoulderWidth: 1.8,
          sidewalkWidth: 5.0,
          curbHeight: 0.15,
          length: showaSeg.len,
          hasYellowCenterLine: false,
          hasWhiteDashedLines: true,
          hasCrosswalk: true,
          hasGuardrails: true,
          hasManholes: true,
          hasTrafficLights: true,
          speedLimitSign: 60,
        },
        new THREE.Vector3(650, 0.011, showaSeg.cz),
        0,
      );
    }

    // --- O. 10倍広域マップ拡張: 銀座・数寄屋橋・晴海通り・新橋・汐留（南東エリア） ---
    // 1. 銀座中央通り（京橋〜銀座一丁目〜銀座四丁目〜新橋: x = 156）
    for (const ginzaSeg of [
      { cz: -170, len: 328 }, // 京橋 z=-6 .. 銀座四丁目 z=-334
      { cz: -550, len: 368 }, // 銀座四丁目 z=-366 .. 新橋 z=-734
    ]) {
      addRoadSegment(
        {
          name: "Ginza-Chuo-dori",
          lanesPerDirection: 2,
          laneWidth: 3.5,
          shoulderWidth: 1.2,
          sidewalkWidth: 5.0,
          curbHeight: 0.15,
          length: ginzaSeg.len,
          hasYellowCenterLine: false,
          hasWhiteDashedLines: true,
          hasCrosswalk: true,
          hasGuardrails: false,
          hasManholes: true,
          hasTrafficLights: true,
          speedLimitSign: 40,
        },
        new THREE.Vector3(156, 0.011, ginzaSeg.cz),
        0,
      );
    }

    // 2. 晴海通り（日比谷公園〜数寄屋橋〜銀座四丁目〜歌舞伎座〜昭和通り: z = -350）
    for (const harumiSeg of [
      { cx: 78, len: 124 }, // 数寄屋橋 x=16 .. 銀座四丁目 x=140
      { cx: 400.5, len: 457 }, // 銀座四丁目 x=172 .. 昭和通り交差点西端 x=629
      { cx: 735.5, len: 129 }, // 昭和通り交差点東端 x=671 .. 勝鬨橋方面 x=800
    ]) {
      addRoadSegment(
        {
          name: "Harumi-dori-Ginza",
          lanesPerDirection: 3,
          laneWidth: 3.5,
          shoulderWidth: 1.5,
          sidewalkWidth: 4.0,
          curbHeight: 0.15,
          length: harumiSeg.len,
          hasYellowCenterLine: false,
          hasWhiteDashedLines: true,
          hasCrosswalk: true,
          hasGuardrails: true,
          hasManholes: true,
          hasTrafficLights: true,
          speedLimitSign: 50,
        },
        new THREE.Vector3(harumiSeg.cx, 0.012, -350),
        Math.PI / 2,
      );
    }

    // 3. 日比谷通り南延伸（内幸町〜新橋SL広場〜第一京浜・汐留: x = 0）
    for (const hibiyaSouthSeg of [
      { cz: -170, len: 328 }, // 日比谷 z=-6 .. 数寄屋橋 z=-334
      { cz: -550, len: 368 }, // 数寄屋橋 z=-366 .. 新橋 z=-734
      { cz: -908, len: 284 }, // 新橋 z=-766 .. 第一京浜南端 z=-1050
    ]) {
      addRoadSegment(
        {
          name: "Hibiya-dori-South-Shimbashi",
          lanesPerDirection: 3,
          laneWidth: 3.5,
          shoulderWidth: 1.5,
          sidewalkWidth: 4.0,
          curbHeight: 0.15,
          length: hibiyaSouthSeg.len,
          hasYellowCenterLine: false,
          hasWhiteDashedLines: true,
          hasCrosswalk: true,
          hasGuardrails: true,
          hasManholes: true,
          hasTrafficLights: true,
          speedLimitSign: 50,
        },
        new THREE.Vector3(0, 0.011, hibiyaSouthSeg.cz),
        0,
      );
    }

    // 4. 新橋・汐留東西大通り（虎ノ門〜新橋SL広場〜汐留シオサイト: z = -750）
    for (const shimbashiSeg of [
      { cx: -134, len: 236 }, // 虎ノ門 x=-252 .. 新橋 x=-16
      { cx: 78, len: 124 }, // 新橋 x=16 .. 銀座南 x=140
      { cx: 400.5, len: 457 }, // 銀座南 x=172 .. 昭和通り交差点西端 x=629
    ]) {
      addRoadSegment(
        {
          name: "Shimbashi-Shiodome-Avenue",
          lanesPerDirection: 3,
          laneWidth: 3.5,
          shoulderWidth: 1.5,
          sidewalkWidth: 4.0,
          curbHeight: 0.15,
          length: shimbashiSeg.len,
          hasYellowCenterLine: false,
          hasWhiteDashedLines: true,
          hasCrosswalk: true,
          hasGuardrails: true,
          hasManholes: true,
          hasTrafficLights: true,
          speedLimitSign: 50,
        },
        new THREE.Vector3(shimbashiSeg.cx, 0.012, -750),
        Math.PI / 2,
      );
    }

    // --- P. 10倍広域マップ拡張: 新規主要交差点フラット接続パッド＆路面標示群 ---
    const expandedIntersections: Array<{
      x: number;
      z: number;
      width: number;
      depth: number;
      lanesX: number;
      lanesZ: number;
      hasCornerSidewalks?: boolean;
    }> = [
      // 青山・六本木・赤坂（港区側交差点のみ維持）
      { x: -380, z: -350, width: 32, depth: 32, lanesX: 3, lanesZ: 2 }, // 六本木交差点
      { x: -380, z: 5, width: 22, depth: 16, lanesX: 1, lanesZ: 2 }, // 新宿通り・外苑東通り交差点
      { x: -380, z: 165, width: 22, depth: 16, lanesX: 1, lanesZ: 2 }, // 丸の内仲通り延長・外苑東通り交差点
      { x: -380, z: 250, width: 32, depth: 32, lanesX: 3, lanesZ: 2 }, // 青山一丁目交差点
      { x: -380, z: 365, width: 28, depth: 26, lanesX: 2, lanesZ: 2 }, // 四谷・外苑東通り・内堀通り西交差点
      // 皇居周回（三宅坂・半蔵門・竹橋・楠公通り）
      {
        x: -23.5,
        z: 250,
        width: 21,
        depth: 32,
        lanesX: 1,
        lanesZ: 3,
      }, // 楠公通りアプローチ拡幅接続（日比谷通り側南連続歩道＋北側隅切り接続）
      { x: 156, z: 379, width: 24, depth: 24, lanesX: 2, lanesZ: 2 }, // 内堀通り・中央通り交点
      { x: -350, z: 365, width: 32, depth: 32, lanesX: 3, lanesZ: 2 }, // 三宅坂交差点
      { x: -350, z: 850, width: 32, depth: 32, lanesX: 3, lanesZ: 3 }, // 半蔵門・千鳥ヶ淵交差点
      { x: 0, z: 850, width: 32, depth: 32, lanesX: 3, lanesZ: 3 }, // 竹橋交差点
      // 銀座・数寄屋橋・晴海通り・新橋・汐留
      { x: 0, z: -350, width: 32, depth: 32, lanesX: 3, lanesZ: 3 }, // 数寄屋橋交差点
      { x: 156, z: -350, width: 32, depth: 32, lanesX: 3, lanesZ: 2 }, // 銀座四丁目交差点（世界的大交差点）
      { x: 650, z: -350, width: 42, depth: 32, lanesX: 4, lanesZ: 3 }, // 東銀座・三原橋交差点
      { x: 0, z: -750, width: 32, depth: 32, lanesX: 3, lanesZ: 3 }, // 新橋交差点（SL広場前）
      { x: 650, z: -750, width: 42, depth: 32, lanesX: 4, lanesZ: 3 }, // 汐留交差点
      // 昭和通り（鍛冶橋・永代）
      { x: 650, z: 5, width: 42, depth: 26, lanesX: 4, lanesZ: 2 },
      { x: 650, z: 250, width: 42, depth: 32, lanesX: 4, lanesZ: 3 },
      // 神田・秋葉原
      { x: 156, z: 850, width: 32, depth: 26, lanesX: 2, lanesZ: 2 },
    ];
    for (const expInt of expandedIntersections) {
      addIntersectionPadAndMarkings(
        expInt.x,
        expInt.z,
        expInt.width,
        expInt.depth,
        expInt.lanesX,
        expInt.lanesZ,
        true,
        { hasCornerSidewalks: expInt.hasCornerSidewalks },
      );
    }

    // --- J(再配置). 国土地理院 & PLATEAU 曲線・屈曲道路区間（全直線・交差点登録後に片側別クリッピング付きで構築） ---
    const curvedRoadCorridors = getOpenDataCurvedRoadCorridors();
    const resolveCorridorCrossParams = (curvedCorridor: (typeof curvedRoadCorridors)[number]) => {
      const id = curvedCorridor.id;
      const isScrambleLink = id === "nav-road-shibuya-scramble";
      const isCenterGai = id === "nav-road-shibuya-center-gai";
      const isHikarieAccess = id === "nav-road-shibuya-hikarie-access";
      const isInokashiraOrgan = id === "nav-road-shibuya-inokashira-organ";
      const isSakurazakaLoop = id === "nav-road-shibuya-sakurazaka-loop";
      const lanesPerDir =
        curvedCorridor.widthMeters >= 20.0
          ? 3
          : Math.max(1, Math.min(3, Math.round(curvedCorridor.widthMeters / 8.5)));
      const laneWidth = isHikarieAccess ? 2.9 : 3.4;
      const shoulderWidth = isHikarieAccess ? 0.5 : 1.2;

      let medianWidth = 0;
      if (
        id === "nav-road-meiji-dori" ||
        id === "nav-road-meiji-dori-ebisu-curve" ||
        id === "nav-road-meiji-dori-harajuku-curve" ||
        id === "nav-road-yamate-dori"
      ) {
        medianWidth = 1.4;
      } else if (id === "nav-road-shibuya-tamagawa-west" || id === "nav-road-uchibori-dori") {
        medianWidth = 1.2;
      } else if (id === "nav-road-route246" || id === "nav-road-shibuya-roppongi-dori") {
        medianWidth = 1.0;
      }

      const isDoubleYellowCenter = id === "nav-road-shibuya-miyamasuzaka";
      const halfWidth = lanesPerDir * laneWidth + shoulderWidth + medianWidth * 0.5;
      const sidewalkWidth = isCenterGai
        ? 0
        : isInokashiraOrgan
          ? 2.2
          : isSakurazakaLoop || isHikarieAccess
            ? 2.0
            : id === "nav-road-meiji-dori"
              ? 5.0
              : 3.2;

      return {
        lanesPerDir,
        laneWidth,
        shoulderWidth,
        medianWidth,
        halfWidth,
        sidewalkWidth,
        isDoubleYellowCenter,
        isScrambleLink,
        isCenterGai,
        isHikarieAccess,
        isInokashiraOrgan,
        isSakurazakaLoop,
      };
    };

    const corridorDescriptors = curvedRoadCorridors.map((c) => {
      const spec = resolveCorridorCrossParams(c);
      const pts = c.points.map((p) => new THREE.Vector3(p.x, 0, p.z));
      const curve = new THREE.CatmullRomCurve3(pts, false, "centripetal", 0.5);
      const totalLen = Math.max(1, curve.getLength());
      const steps = Math.max(40, Math.ceil(totalLen / 2.0));
      const sampledPoints: Array<{ x: number; z: number; tx: number; tz: number }> = [];
      for (let i = 0; i <= steps; i++) {
        const t = i / steps;
        const p = curve.getPointAt(t);
        const tan = curve.getTangentAt(t);
        sampledPoints.push({ x: p.x, z: p.z, tx: tan.x, tz: tan.z });
      }
      return {
        id: c.id,
        corridor: c,
        spec,
        samples: sampledPoints,
        exclusionCorridor: {
          id: c.id,
          sampledPoints,
          halfWidth: spec.halfWidth,
          sidewalkClearance: spec.sidewalkWidth,
          endCapMargin: 1.5,
        } satisfies RoadExclusionCorridor,
      };
    });

    // Why 渋谷・斜交交差点を巨大矩形 sidewalkExclusionBoxes から除外するか:
    // 渋谷の放射状・T字・通過交差点に 26m〜44m の軸平行矩形除外ボックスを掛けると、T字路の非合流側や
    // 通過点の連続歩道まで大きく穴あき切断される。直交隅切り交差点のみ矩形除外とし、渋谷・斜交交差点は
    // exclusionCorridors（実車道＋歩道幅員＋T字端キャップ判定）と JunctionSidewalkConnectors で厳密接続する。
    const sidewalkExclusionBoxes: RoadExclusionBox[] = [
      ...pendingIntersections
        .filter((p) => p.ix >= -395 && p.hasCornerSidewalks !== false)
        .map((p) => ({
          minX: p.ix - p.widthX * 0.5,
          maxX: p.ix + p.widthX * 0.5,
          minZ: p.iz - p.depthZ * 0.5,
          maxZ: p.iz + p.depthZ * 0.5,
        })),
      // 外苑東通り (x=-380) の斜交2交差点（R246 z=98 / 六本木通り z=400）は南北幹線幅 (x=-391.7..-368.3) のみ確保
      { minX: -391.7, maxX: -368.3, minZ: 78.0, maxZ: 118.0 },
      { minX: -391.7, maxX: -368.3, minZ: 387.0, maxZ: 413.0 },
      ...registeredStraightRoads.map((r) => ({
        minX: r.minX,
        maxX: r.maxX,
        minZ: r.minZ,
        maxZ: r.maxZ,
      })),
    ];

    // 全交差点の境界ポリゴンを事前生成し、すべての曲線道路標示が交差点内部へ侵入しないよう自動クリッピングする
    const junctionBoundaryPolygons: ReadonlyArray<ReadonlyArray<Point2D>> = [
      ...pendingIntersections.map((p) => buildRectanglePolygon(p.ix, p.iz, p.widthX, p.depthZ)),
      buildRectanglePolygon(-1159.4, 272.4, 24, 24), // SHIBUYA109前 Y字路コア
    ];

    for (let corridorIdx = 0; corridorIdx < corridorDescriptors.length; corridorIdx++) {
      const desc = corridorDescriptors[corridorIdx];
      const curvedCorridor = desc.corridor;
      const spec = desc.spec;
      const corridorBaseY = 0.011 + corridorIdx * 0.00012;
      const isShibuyaCorridor = curvedCorridor.points.some((p) => p.x < -395);
      const isDogenzaka = curvedCorridor.id === "nav-road-shibuya-dogenzaka";
      const isArterialCategory = curvedCorridor.category !== "local_street";
      // 実写（Street View 道玄坂）で確認された縁石の駐車禁止黄色破線ペイントを都心商業幹線へ適用
      const isNoParkingCurbPaintCorridor =
        isShibuyaCorridor &&
        (isDogenzaka ||
          curvedCorridor.id === "nav-road-shibuya-miyamasuzaka" ||
          curvedCorridor.id === "nav-road-shibuya-roppongi-dori" ||
          curvedCorridor.id === "nav-road-route246" ||
          curvedCorridor.id.includes("meiji-dori"));

      let medianExclusionZones: Array<{ x: number; z: number; radius: number }> | undefined;
      let startTrimMeters: number | undefined;
      let endTrimMeters: number | undefined;
      let skipStartCrosswalk = false;
      const skipEndCrosswalk = false;

      if (curvedCorridor.id === "nav-road-meiji-dori") {
        medianExclusionZones = [{ x: -762.8, z: 435.5, radius: 24 }];
        startTrimMeters = 18.0;
        skipStartCrosswalk = true;
      } else if (curvedCorridor.id === "nav-road-meiji-dori-ebisu-curve") {
        startTrimMeters = 0.0;
        skipStartCrosswalk = true;
        medianExclusionZones = [{ x: -457.3, z: 725.0, radius: 18 }];
      } else if (curvedCorridor.id === "nav-road-meiji-dori-harajuku-curve") {
        startTrimMeters = 20.0;
        medianExclusionZones = [{ x: -841.2, z: -61.2, radius: 18 }];
      } else if (curvedCorridor.id === "nav-road-yamate-dori") {
        medianExclusionZones = [{ x: -1625.0, z: 740.0, radius: 26 }];
      } else if (curvedCorridor.id === "nav-road-shibuya-scramble") {
        startTrimMeters = 18.0;
        endTrimMeters = 18.0;
        medianExclusionZones = [
          { x: -1159.4, z: 272.4, radius: 18 },
          { x: -990.7, z: 275.8, radius: 24 },
          { x: -818.4, z: 245.8, radius: 18 },
        ];
      } else if (curvedCorridor.id === "nav-road-shibuya-tamagawa-west") {
        startTrimMeters = 18.0;
        medianExclusionZones = [
          { x: -762.8, z: 435.5, radius: 24 },
          { x: -974.8, z: 519.7, radius: 15 },
          { x: -1177.4, z: 600.6, radius: 15 },
          { x: -1440.0, z: 675.0, radius: 24 },
          { x: -1530.0, z: 705.0, radius: 16 },
          { x: -1625.0, z: 740.0, radius: 24 },
        ];
      } else if (curvedCorridor.id === "nav-road-route246") {
        startTrimMeters = 18.0;
        medianExclusionZones = [
          { x: -762.8, z: 435.5, radius: 24 },
          { x: -672.0, z: 413.0, radius: 10 },
          { x: -501.1, z: 194.8, radius: 20 },
          { x: -380.0, z: 98.0, radius: 22 },
        ];
      } else if (curvedCorridor.id === "nav-road-shibuya-roppongi-dori") {
        startTrimMeters = 42.0;
        endTrimMeters = 18.0;
        medianExclusionZones = [
          { x: -762.8, z: 435.5, radius: 42 },
          { x: -380.0, z: 400.0, radius: 20 },
        ];
      } else if (curvedCorridor.id === "nav-road-shibuya-miyamasuzaka") {
        startTrimMeters = 18.0;
        endTrimMeters = 18.0;
        medianExclusionZones = [
          { x: -818.4, z: 245.8, radius: 20 },
          { x: -715.0, z: 229.0, radius: 12 },
          { x: -501.1, z: 194.8, radius: 20 },
        ];
      } else if (isDogenzaka) {
        startTrimMeters = 10.0;
        medianExclusionZones = [
          { x: -1159.4, z: 272.4, radius: 14 },
          { x: -1440.0, z: 675.0, radius: 24 },
        ];
      } else if (curvedCorridor.id === "nav-road-shibuya-shinsen-nakadori") {
        medianExclusionZones = [
          { x: -1440.0, z: 675.0, radius: 22 },
          { x: -1445.0, z: 75.0, radius: 16 },
        ];
      } else if (curvedCorridor.id === "nav-road-shibuya-koen-dori") {
        startTrimMeters = 16.0;
        skipStartCrosswalk = true;
        medianExclusionZones = [
          { x: -990.7, z: 275.8, radius: 24 },
          { x: -981.6, z: 185.0, radius: 14 },
          { x: -1108.1, z: -43.6, radius: 16 },
          { x: -1165.0, z: -120.0, radius: 15 },
        ];
      } else if (curvedCorridor.id === "nav-road-shibuya-jinnan-cross") {
        medianExclusionZones = [
          { x: -841.2, z: -61.2, radius: 18 },
          { x: -1165.0, z: -120.0, radius: 16 },
        ];
      } else if (curvedCorridor.id === "nav-road-shibuya-bunkamura-dori") {
        startTrimMeters = 10.0;
        medianExclusionZones = [
          { x: -1159.4, z: 272.4, radius: 14 },
          { x: -1325.0, z: 151.3, radius: 18 },
          { x: -1445.0, z: 75.0, radius: 16 },
        ];
      } else if (spec.isCenterGai) {
        startTrimMeters = 8.0;
        endTrimMeters = 15.0;
        medianExclusionZones = [
          { x: -1155.0, z: 128.0, radius: 15 },
          { x: -1325.0, z: 151.3, radius: 18 },
        ];
      } else if (spec.isInokashiraOrgan) {
        startTrimMeters = 11.0;
        endTrimMeters = 18.0;
        medianExclusionZones = [
          { x: -1155.0, z: 128.0, radius: 14 },
          { x: -1108.1, z: -43.6, radius: 16 },
        ];
      } else if (spec.isSakurazakaLoop) {
        medianExclusionZones = [
          { x: -974.8, z: 519.7, radius: 20 },
          { x: -1177.4, z: 600.6, radius: 20 },
        ];
        endTrimMeters = 18.0;
      } else if (spec.isHikarieAccess) {
        startTrimMeters = 10.0;
        endTrimMeters = 14.0;
        medianExclusionZones = [{ x: -672.0, z: 413.0, radius: 14 }];
      } else if (curvedCorridor.id === "nav-road-uchibori-dori") {
        medianExclusionZones = [
          { x: 156, z: 379, radius: 14 },
          { x: 0, z: 390, radius: 15 },
        ];
      }

      const isTamagawaWest = curvedCorridor.id === "nav-road-shibuya-tamagawa-west";
      const markingExclusionZones: Array<{ x: number; z: number; radius: number }> = isTamagawaWest
        ? [
            { x: -762.8, z: 435.5, radius: 22 },
            { x: -974.8, z: 519.7, radius: 8 },
            { x: -1177.4, z: 600.6, radius: 8 },
            { x: -1440.0, z: 675.0, radius: 22 },
            { x: -1625.0, z: 740.0, radius: 22 },
          ]
        : [
            ...(medianExclusionZones ?? []),
            { x: -990.7, z: 275.8, radius: 26 },
            { x: -818.4, z: 245.8, radius: 18 },
            { x: -762.8, z: 435.5, radius: 20 },
          ];

      // 明治通り本線 (-457.3, 725.0) と恵比寿カーブは直列接続のため相互除外から外す
      const sidewalkExclusionCorridors = corridorDescriptors
        .filter((other) => {
          if (other.id === curvedCorridor.id) {
            return false;
          }
          const isMeijiEbisuHeadJoin =
            (curvedCorridor.id === "nav-road-meiji-dori" &&
              other.id === "nav-road-meiji-dori-ebisu-curve") ||
            (curvedCorridor.id === "nav-road-meiji-dori-ebisu-curve" &&
              other.id === "nav-road-meiji-dori");
          return !isMeijiEbisuHeadJoin;
        })
        .map((other) => other.exclusionCorridor);

      const sidewalkExclusionZones: Array<{ x: number; z: number; radius: number }> = [
        { x: -1159.4, z: 272.4, radius: 14 }, // SHIBUYA109前 Y字路
        ...(curvedCorridor.id === "nav-road-shibuya-koen-dori" ||
        curvedCorridor.id === "nav-road-shibuya-bunkamura-dori" ||
        isDogenzaka ||
        spec.isScrambleLink
          ? [{ x: -990.7, z: 275.8, radius: 23 }]
          : []),
      ];

      const polyRes = this.roadBuilder.buildPolylineSegment(
        {
          roadId: curvedCorridor.id,
          name: curvedCorridor.displayName,
          lanesPerDirection: spec.lanesPerDir,
          laneWidth: spec.laneWidth,
          shoulderWidth: spec.shoulderWidth,
          medianWidth: spec.medianWidth,
          medianExclusionZones,
          markingExclusionZones,
          junctionPolygons: junctionBoundaryPolygons,
          sidewalkExclusionCorridors,
          sidewalkExclusionBoxes,
          sidewalkExclusionZones,
          startTrimMeters,
          endTrimMeters,
          skipStartCrosswalk,
          skipEndCrosswalk,
          sidewalkWidth: spec.sidewalkWidth,
          sidewalkPavingStyle:
            curvedCorridor.id === "nav-road-uchibori-dori" ? "granite_slab" : "interlocking_brick",
          curbHeight: 0.15,
          length: 120,
          elevationSampler: isShibuyaCorridor ? sampleShibuyaTerrainY : undefined,
          skipRoadCollider: isShibuyaCorridor,
          hasDoubleYellowCenterLine: spec.isDoubleYellowCenter,
          hasCenterLine: !spec.isCenterGai,
          hasShoulderLines: !spec.isCenterGai,
          hasStopLines: !spec.isScrambleLink && !spec.isCenterGai,
          hasYellowCenterLine: spec.lanesPerDir === 1 && isArterialCategory && !spec.isScrambleLink,
          hasWhiteDashedLines: spec.lanesPerDir >= 2,
          hasCrosswalk: isArterialCategory && !spec.isScrambleLink && !spec.isCenterGai,
          hasGuardrails:
            isArterialCategory &&
            !spec.isScrambleLink &&
            !spec.isCenterGai &&
            // 実写の道玄坂には白い連続ガードパイプが無い（縁石＋植栽枡＋街路灯のみ）ため除外
            !isDogenzaka &&
            curvedCorridor.id !== "nav-road-shibuya-tamagawa-west",
          hasManholes: !spec.isScrambleLink && !spec.isCenterGai,
          hasTrafficLights: false,
          speedLimitSign:
            curvedCorridor.id.includes("meiji-dori") ||
            curvedCorridor.id === "nav-road-route246" ||
            curvedCorridor.id === "nav-road-shibuya-tamagawa-west" ||
            curvedCorridor.id === "nav-road-yamate-dori" ||
            curvedCorridor.category === "national_highway"
              ? 50
              : 40,
          hasNoParkingCurbPaint: isNoParkingCurbPaintCorridor,
          points: curvedCorridor.points,
        },
        curvedCorridor.points,
        world,
        rapier,
        corridorBaseY,
      );
      this.removeAttachedLights(polyRes.group);
      polyRes.group.userData.roadName = curvedCorridor.displayName;
      for (const m of polyRes.materials) {
        if (!m.userData.roadName) {
          m.userData.roadName = curvedCorridor.displayName;
        }
      }
      this.group.add(polyRes.group);
      this.roadMaterials.push(...polyRes.materials);
      for (const pm of polyRes.puddleMaterials) {
        if (!this.puddleMaterials.includes(pm)) {
          this.puddleMaterials.push(pm);
        }
      }
      this.colliders.push(...polyRes.colliders);
      this.obstacleColliderHandles.push(...polyRes.obstacleColliderHandles);
      collectedLaneEdges.push(...polyRes.laneGraphEdges);
    }

    const curvedTopologyInputs = corridorDescriptors.map((desc) => ({
      id: desc.id,
      samples: desc.samples,
      carriagewayWidth: desc.spec.halfWidth * 2,
      lanesPerDirection: desc.spec.lanesPerDir,
      laneWidth: desc.spec.laneWidth,
      medianWidth: desc.spec.medianWidth,
      hasStopText:
        desc.spec.isHikarieAccess || desc.spec.isSakurazakaLoop || desc.spec.isInokashiraOrgan,
    }));

    // --- Q. 予約済み全交差点の自動アーム解決＆統一構築（隅切り R 歩道・T字路閉鎖辺連続歩道・安全コライダー） ---
    for (const spec of pendingIntersections) {
      const halfW = spec.widthX * 0.5;
      const halfD = spec.depthZ * 0.5;
      const arms: NonNullable<JapaneseIntersectionConfig["arms"]> = {};

      // 1. 直線道路との接続判定
      for (const r of registeredStraightRoads) {
        const armSidewalkSpec = {
          carriagewayWidth: r.carriagewayWidth,
          sidewalkLeft: r.sidewalkWidth,
          sidewalkRight: r.sidewalkWidth,
        };
        if (!r.isEastWest && Math.abs(r.cx - spec.ix) <= halfW * 0.65) {
          const isNorthConn = Math.abs(r.minZ - (spec.iz + halfD)) <= 4.0;
          if (isNorthConn) {
            arms.north = armSidewalkSpec;
          }
          const isSouthConn = Math.abs(r.maxZ - (spec.iz - halfD)) <= 4.0;
          if (isSouthConn) {
            arms.south = armSidewalkSpec;
          }
        } else if (r.isEastWest && Math.abs(r.cz - spec.iz) <= halfD * 0.65) {
          const isEastConn = Math.abs(r.minX - (spec.ix + halfW)) <= 4.0;
          if (isEastConn) {
            arms.east = armSidewalkSpec;
          }
          const isWestConn = Math.abs(r.maxX - (spec.ix - halfW)) <= 4.0;
          if (isWestConn) {
            arms.west = armSidewalkSpec;
          }
        }
      }

      // 2. 曲線道路コリドーの通過・端点接続を補完
      for (const desc of corridorDescriptors) {
        const cw = desc.spec.halfWidth * 2;
        const sw = desc.spec.sidewalkWidth;
        const curvedArmSpec = { carriagewayWidth: cw, sidewalkLeft: sw, sidewalkRight: sw };
        const nTol = Math.max(halfW * 0.75, desc.spec.halfWidth + 2.5);
        const eTol = Math.max(halfD * 0.75, desc.spec.halfWidth + 2.5);

        for (const s of desc.samples) {
          if (!arms.north && Math.abs(s.tx) < Math.abs(s.tz) * 1.4) {
            if (Math.hypot(s.x - spec.ix, s.z - (spec.iz + halfD)) <= nTol) {
              arms.north = curvedArmSpec;
            }
          }
          if (!arms.south && Math.abs(s.tx) < Math.abs(s.tz) * 1.4) {
            if (Math.hypot(s.x - spec.ix, s.z - (spec.iz - halfD)) <= nTol) {
              arms.south = curvedArmSpec;
            }
          }
          if (!arms.east && Math.abs(s.tz) < Math.abs(s.tx) * 1.4) {
            if (Math.hypot(s.x - (spec.ix + halfW), s.z - spec.iz) <= eTol) {
              arms.east = curvedArmSpec;
            }
          }
          if (!arms.west && Math.abs(s.tz) < Math.abs(s.tx) * 1.4) {
            if (Math.hypot(s.x - (spec.ix - halfW), s.z - spec.iz) <= eTol) {
              arms.west = curvedArmSpec;
            }
          }
        }
      }

      // 3. 隣接交差点パッドとの直接辺接触を補完（例: 日比谷通り・楠公アプローチ西辺）
      for (const other of pendingIntersections) {
        if (other === spec) {
          continue;
        }
        const oHalfW = other.widthX * 0.5;
        const oHalfD = other.depthZ * 0.5;
        if (Math.abs(other.iz - spec.iz) <= 4.0) {
          const ewCarry = other.lanesZ >= 3 ? 24 : Math.min(other.depthZ - 4, 20);
          if (!arms.east && Math.abs(spec.ix + halfW - (other.ix - oHalfW)) <= 1.5) {
            arms.east = { carriagewayWidth: ewCarry, sidewalkLeft: 4.0, sidewalkRight: 4.0 };
          }
          if (!arms.west && Math.abs(spec.ix - halfW - (other.ix + oHalfW)) <= 1.5) {
            arms.west = { carriagewayWidth: ewCarry, sidewalkLeft: 4.0, sidewalkRight: 4.0 };
          }
        }
        if (Math.abs(other.ix - spec.ix) <= 4.0) {
          const nsCarry = other.lanesX >= 3 ? 24 : Math.min(other.widthX - 4, 20);
          if (!arms.north && Math.abs(spec.iz + halfD - (other.iz - oHalfD)) <= 1.5) {
            arms.north = { carriagewayWidth: nsCarry, sidewalkLeft: 4.0, sidewalkRight: 4.0 };
          }
          if (!arms.south && Math.abs(spec.iz - halfD - (other.iz + oHalfD)) <= 1.5) {
            arms.south = { carriagewayWidth: nsCarry, sidewalkLeft: 4.0, sidewalkRight: 4.0 };
          }
        }
      }

      // 4. 皇居外苑×内堀通り (0, 365): 北側の湾曲内堀通り (z=390) へ抜けるアプローチのため北アームを明示補完
      const isKokyoUchiboriApproach = spec.ix === 0 && spec.iz === 365;
      if (isKokyoUchiboriApproach && !arms.north) {
        arms.north = { carriagewayWidth: 17.0, sidewalkLeft: 4.0, sidewalkRight: 4.0 };
      }

      // 5. 大東京拡張幹線道路（GREATER_TOKYO_ARTERIAL_ROADS）の端点接続を自動補完
      // Why: 外苑東通り北進 (-380, -366)・永代通り東 (671, 250)・第一京浜 (650, -766) 等が接続する辺を
      //      閉鎖辺と誤判定して「車道を直角に塞ぐ L字/T字外周歩道」を生成してしまう不具合を防ぐため。
      for (const gtRoad of GREATER_TOKYO_ARTERIAL_ROADS) {
        if (gtRoad.points.length < 2) {
          continue;
        }
        const gtArmSpec = {
          carriagewayWidth: gtRoad.widthMeters,
          sidewalkLeft: gtRoad.sidewalkWidthMeters,
          sidewalkRight: gtRoad.sidewalkWidthMeters,
        };
        const endpoints = [
          { p: gtRoad.points[0], next: gtRoad.points[1] },
          {
            p: gtRoad.points[gtRoad.points.length - 1],
            next: gtRoad.points[gtRoad.points.length - 2],
          },
        ];
        for (const ep of endpoints) {
          const dx = ep.next.x - ep.p.x;
          const dz = ep.next.z - ep.p.z;
          const isVertical = Math.abs(dz) >= Math.abs(dx);
          if (isVertical && Math.abs(ep.p.x - spec.ix) <= halfW * 0.65) {
            if (!arms.north && dz > 0 && Math.abs(ep.p.z - (spec.iz + halfD)) <= 4.0) {
              arms.north = gtArmSpec;
            }
            if (!arms.south && dz < 0 && Math.abs(ep.p.z - (spec.iz - halfD)) <= 4.0) {
              arms.south = gtArmSpec;
            }
          } else if (!isVertical && Math.abs(ep.p.z - spec.iz) <= halfD * 0.65) {
            if (!arms.east && dx > 0 && Math.abs(ep.p.x - (spec.ix + halfW)) <= 4.0) {
              arms.east = gtArmSpec;
            }
            if (!arms.west && dx < 0 && Math.abs(ep.p.x - (spec.ix - halfW)) <= 4.0) {
              arms.west = gtArmSpec;
            }
          }
        }
      }

      const armCount = [arms.north, arms.south, arms.east, arms.west].filter(Boolean).length;
      const shouldBuildCorners = spec.hasCornerSidewalks ?? armCount >= 1;
      const isShibuyaIntersection = spec.ix < -395;
      const isScrambleIntersection = Math.hypot(spec.ix - -990.7, spec.iz - 275.8) < 2.0;
      const junctionId = `Intersection_${spec.ix}_${spec.iz}`;
      const junctionTopology = resolveJunctionTopology({
        id: junctionId,
        name: junctionId,
        x: spec.ix,
        z: spec.iz,
        widthX: spec.widthX,
        depthZ: spec.depthZ,
        lanesX: spec.lanesX,
        lanesZ: spec.lanesZ,
        isScramble: isScrambleIntersection,
        hasCrosswalks: spec.hasCrosswalks,
        hasCenterDiamond: spec.hasCenterDiamond,
        hasGuideDots: spec.hasGuideDots,
        crosswalkN: spec.crosswalkN ?? (armCount > 0 ? Boolean(arms.north) : true),
        crosswalkS: spec.crosswalkS ?? (armCount > 0 ? Boolean(arms.south) : true),
        crosswalkE: spec.crosswalkE ?? (armCount > 0 ? Boolean(arms.east) : true),
        crosswalkW: spec.crosswalkW ?? (armCount > 0 ? Boolean(arms.west) : true),
        straightRoads: registeredStraightRoads,
        curvedCorridors: curvedTopologyInputs,
      });

      const interRes = this.roadBuilder.buildIntersection(
        {
          x: spec.ix,
          z: spec.iz,
          widthX: spec.widthX,
          depthZ: spec.depthZ,
          baseY: isShibuyaIntersection ? 0.0155 : 0.0115,
          lanesX: spec.lanesX,
          lanesZ: spec.lanesZ,
          hasCrosswalks: spec.hasCrosswalks,
          hasCenterDiamond: spec.hasCenterDiamond,
          hasGuideDots: spec.hasGuideDots,
          isScramble: isScrambleIntersection,
          junctionTopology,
          crosswalkN: spec.crosswalkN,
          crosswalkS: spec.crosswalkS,
          crosswalkE: spec.crosswalkE,
          crosswalkW: spec.crosswalkW,
          arms: armCount > 0 ? arms : undefined,
          hasCornerSidewalks: shouldBuildCorners,
          sidewalkPavingStyle: isShibuyaIntersection ? "interlocking_brick" : "granite_slab",
          elevationSampler: isShibuyaIntersection ? sampleShibuyaTerrainY : undefined,
          skipRoadCollider: isShibuyaIntersection,
        },
        world,
        rapier,
        groundBody,
        intersectionPadMat,
      );
      this.group.add(interRes.group);
      for (const pm of interRes.puddleMaterials) {
        if (!this.puddleMaterials.includes(pm)) {
          this.puddleMaterials.push(pm);
        }
      }
      this.colliders.push(...interRes.colliders);
      this.obstacleColliderHandles.push(...interRes.obstacleColliderHandles);
      collectedJunctionTopologies.push(interRes.junctionTopology);
      collectedJunctionArcs.push(...interRes.junctionArcs);
    }

    // --- Q-2. 任意角度交差点（渋谷放射状・スクランブル・109 Y字・外苑東斜交・無パッドT字合流・曲線×直線継ぎ目）の歩道シームレス接続 ---
    const isPointInActiveCarriageway = (px: number, pz: number): boolean => {
      for (const r of registeredStraightRoads) {
        if (px > r.minX + 0.55 && px < r.maxX - 0.55 && pz > r.minZ + 0.55 && pz < r.maxZ - 0.55) {
          return true;
        }
      }
      for (const desc of corridorDescriptors) {
        const safeHalf = desc.spec.halfWidth - 0.55;
        if (safeHalf <= 0.5) {
          continue;
        }
        const safeSq = safeHalf * safeHalf;
        const pts = desc.samples;
        let minSq = Infinity;
        let bestIdx = -1;
        let bestRawT = 0;
        let bestLen = 0;
        const lastIdx = pts.length - 2;
        for (let i = 0; i <= lastIdx; i++) {
          const a = pts[i];
          const b = pts[i + 1];
          const dx = b.x - a.x;
          const dz = b.z - a.z;
          const lenSq = dx * dx + dz * dz;
          const rawT = lenSq > 1e-8 ? ((px - a.x) * dx + (pz - a.z) * dz) / lenSq : 0;
          const t = Math.max(0, Math.min(1, rawT));
          const dSq = (px - (a.x + dx * t)) ** 2 + (pz - (a.z + dz * t)) ** 2;
          if (dSq < minSq) {
            minSq = dSq;
            bestIdx = i;
            bestRawT = rawT;
            bestLen = Math.sqrt(lenSq);
          }
        }
        const isOutsideEnd =
          (bestIdx === 0 && bestRawT < 0 && -bestRawT * bestLen > 0.35) ||
          (bestIdx === lastIdx && bestRawT > 1 && (bestRawT - 1) * bestLen > 0.35);
        if (!isOutsideEnd && minSq < safeSq) {
          return true;
        }
      }
      return false;
    };

    const connectorTargets: Array<{
      id: string;
      x: number;
      z: number;
      searchRadius: number;
      protectedCenterRadius?: number;
      elevationSampler?: (x: number, z: number) => number;
      maxBridgeDist?: number;
    }> = [];

    for (const spec of pendingIntersections) {
      const isShibuya = spec.ix < -395;
      const isScramble = Math.hypot(spec.ix - -990.7, spec.iz - 275.8) < 2.0;
      const needsArbitraryConnector =
        isShibuya || spec.hasCornerSidewalks === false || (spec.ix === 0 && spec.iz === 365);
      if (!needsArbitraryConnector) {
        continue;
      }
      connectorTargets.push({
        id: `Intersection_${spec.ix}_${spec.iz}`,
        x: spec.ix,
        z: spec.iz,
        searchRadius: isScramble ? 38.0 : Math.max(spec.widthX, spec.depthZ) * 0.9 + 18.0,
        protectedCenterRadius: isScramble ? 21.8 : undefined,
        elevationSampler: isShibuya ? sampleShibuyaTerrainY : undefined,
        maxBridgeDist: isScramble ? 52.0 : 44.0,
      });
    }

    // 非パッド交差点・Y字分岐・T字曲線合流点も一括接続
    connectorTargets.push(
      {
        id: "Shibuya109YFork",
        x: -1159.4,
        z: 272.4,
        searchRadius: 34.0,
        protectedCenterRadius: 13.5,
        elevationSampler: sampleShibuyaTerrainY,
        maxBridgeDist: 36.0,
      },
      {
        id: "OrganZakaMeijiJoin",
        x: -839.2,
        z: -16.0,
        searchRadius: 30.0,
        elevationSampler: sampleShibuyaTerrainY,
        maxBridgeDist: 32.0,
      },
      {
        id: "KoenOrganGraze",
        x: -1083.5,
        z: 0.0,
        searchRadius: 24.0,
        elevationSampler: sampleShibuyaTerrainY,
        maxBridgeDist: 24.0,
      },
      {
        id: "HikarieMiyamasuJoin",
        x: -715.0,
        z: 229.0,
        searchRadius: 30.0,
        elevationSampler: sampleShibuyaTerrainY,
        maxBridgeDist: 32.0,
      },
      {
        id: "HikarieR246Join",
        x: -672.0,
        z: 413.0,
        searchRadius: 30.0,
        elevationSampler: sampleShibuyaTerrainY,
        maxBridgeDist: 32.0,
      },
      {
        id: "KokyoPlazaUchiboriJoin",
        x: -18.0,
        z: 378.0,
        searchRadius: 34.0,
        maxBridgeDist: 36.0,
      },
    );

    const connectorRes = this.roadBuilder.getSidewalkSystem().connectOpenJunctionSidewalks({
      targets: connectorTargets,
      brailleMaterial: this.roadBuilder.getMarkings().getBrailleTileMaterial(),
      physicsWorld: world,
      rapier,
      staticBody: this.worldOriginStaticBody,
      colliders: this.colliders,
      isPointInCarriageway: isPointInActiveCarriageway,
      resolveElevationSampler: (x) => (x < -395 ? sampleShibuyaTerrainY : undefined),
    });
    this.group.add(connectorRes.group);
    for (const pm of connectorRes.puddleMaterials) {
      if (!this.puddleMaterials.includes(pm)) {
        this.puddleMaterials.push(pm);
      }
    }
    logger.info("roads", "sidewalk_junction_connectors.built", "任意角度交差点歩道コネクタを構築", {
      targetCount: connectorTargets.length,
      createdBridgeCount: connectorRes.createdBridgeCount,
    });

    this.laneGraph = {
      version: "1.0.0",
      edges: collectedLaneEdges,
      junctions: collectedJunctionTopologies,
      junctionArcs: collectedJunctionArcs,
    };
    logger.info("roads", "lane_graph.built", "統一車線グラフを構築", {
      edgeCount: collectedLaneEdges.length,
      junctionCount: collectedJunctionTopologies.length,
      junctionArcCount: collectedJunctionArcs.length,
    });

    // --- R. 統一交差点トポロジー連動 交通信号機の自動配置（丸の内・銀座・皇居外苑の全主要交差点） ---
    // How: 各交差点の遠方左歩道（far-side left sidewalk）に支柱を自動計算し、
    // 交差点パッド外・車道外・接続道路歩道上の3条件をすべて満たす位置のみへ信号機＋物理コライダーを配置し、
    // 同一交差点内の南北軸(axis_a)・東西軸(axis_b)を TrafficSignalController の排他フェーズ制御へ登録する。
    const placedIntersectionSignalPts: Array<{ x: number; z: number }> = [];
    const signalController = this.roadBuilder.getSignalController();
    const groundBodyYForSignals =
      typeof groundBody?.translation === "function" ? groundBody.translation().y : -0.5;
    let intersectionSignalsPlaced = 0;

    const isValidIntersectionSignalSidewalkPos = (px: number, pz: number): boolean => {
      // 1. 交差点パッド内部は不可
      for (const p of pendingIntersections) {
        if (
          px >= p.ix - p.widthX * 0.5 - 0.15 &&
          px <= p.ix + p.widthX * 0.5 + 0.15 &&
          pz >= p.iz - p.depthZ * 0.5 - 0.15 &&
          pz <= p.iz + p.depthZ * 0.5 + 0.15
        ) {
          return false;
        }
      }
      // 2. いずれかの直線車道内部は不可
      for (const r of registeredStraightRoads) {
        if (
          px >= r.minX - 0.15 &&
          px <= r.maxX + 0.15 &&
          pz >= r.minZ - 0.15 &&
          pz <= r.maxZ + 0.15
        ) {
          return false;
        }
      }
      // 3. いずれかの曲線車道内部は不可
      for (const desc of corridorDescriptors) {
        const threshSq = (desc.spec.halfWidth + 0.35) ** 2;
        for (const s of desc.samples) {
          if ((px - s.x) ** 2 + (pz - s.z) ** 2 < threshSq) {
            return false;
          }
        }
      }
      // 4. 既配置の交差点信号柱と近接しすぎないこと
      for (const prev of placedIntersectionSignalPts) {
        if (Math.hypot(px - prev.x, pz - prev.z) < 4.5) {
          return false;
        }
      }
      // 5. 接続直線道路の実在歩道スラブ上に確実に支持されていること
      for (const r of registeredStraightRoads) {
        if (r.sidewalkWidth < 1.2) {
          continue;
        }
        const halfCarry = r.carriagewayWidth * 0.5;
        if (!r.isEastWest) {
          const inZ = pz >= r.minZ + 0.4 && pz <= r.maxZ - 0.4;
          const distX = Math.abs(px - r.cx);
          if (inZ && distX >= halfCarry + 0.25 && distX <= halfCarry + r.sidewalkWidth - 0.35) {
            return true;
          }
        } else {
          const inX = px >= r.minX + 0.4 && px <= r.maxX - 0.4;
          const distZ = Math.abs(pz - r.cz);
          if (inX && distZ >= halfCarry + 0.25 && distZ <= halfCarry + r.sidewalkWidth - 0.35) {
            return true;
          }
        }
      }
      return false;
    };

    for (const jTopo of collectedJunctionTopologies) {
      const hasAnyCrosswalk = jTopo.arms.some((a) => a.hasCrosswalk);
      if (!hasAnyCrosswalk || jTopo.x < -395) {
        continue;
      }
      const placements = computeIntersectionSignalPlacements(jTopo, {
        padClearanceM: 1.45,
        sidewalkInsetM: 0.65,
        validatePosition: isValidIntersectionSignalSidewalkPos,
      });
      const phaseOffsetSec = Math.abs(Math.round(jTopo.x * 0.07 + jTopo.z * 0.05)) % 24;
      for (const spec of placements) {
        const managed = this.roadBuilder.props.createManagedTrafficLight(
          spec.x,
          spec.z,
          spec.rotationY,
          {
            activeSignal: spec.axisGroup === "axis_a" ? "green" : "red",
            intersectionNameJa: spec.intersectionNameJa,
            intersectionNameEn: spec.intersectionNameEn,
            showArrowSignal: spec.showArrowSignal,
            armLengthMeters: spec.armLengthMeters,
            hasDualPedestrianHeads: spec.hasDualPedestrianHeads,
            includePointLight: false,
          },
          {
            id: spec.id,
            intersectionId: spec.intersectionId,
            axisGroup: spec.axisGroup,
          },
        );
        signalController.registerSignal(managed.handle, {
          isScramble: spec.isScramble,
          timing: { phaseOffsetSec },
        });
        this.group.add(managed.group);
        placedIntersectionSignalPts.push({ x: spec.x, z: spec.z });
        intersectionSignalsPlaced += 1;

        const hasCyl = typeof rapier.ColliderDesc.cylinder === "function";
        const poleDesc = (
          hasCyl
            ? rapier.ColliderDesc.cylinder(2.5, 0.16)
            : rapier.ColliderDesc.cuboid(0.16, 2.5, 0.16)
        )
          .setTranslation(spec.x, 2.5 - groundBodyYForSignals, spec.z)
          .setFriction(0.4)
          .setRestitution(0.12);
        const col = world.createCollider(poleDesc, groundBody);
        this.colliders.push(col);
        if (typeof col?.handle === "number") {
          this.obstacleColliderHandles.push(col.handle);
        }
      }
    }

    logger.info("roads", "traffic_signals.intersection_placed", "交差点連動交通信号機を配置", {
      intersectionSignalsPlaced,
      totalManagedSignals: signalController.getAllSignalHandles().length,
      managedIntersections: signalController.getIntersectionSummaries().length,
    });

    const swSummary = this.roadBuilder.getSidewalkSystem().getNetworkSummary();
    logger.info("roads", "sidewalk_network.built", "統一歩道ネットワークを構築", {
      totalSegments: swSummary.totalSegments,
      straightSegments: swSummary.straightSegments,
      curvedSegments: swSummary.curvedSegments,
      intersectionCorners: swSummary.intersectionCorners,
      intersectionEdges: swSummary.intersectionEdges,
      totalAreaSqMeters: swSummary.totalAreaSqMeters,
      totalRampCount: swSummary.totalRampCount,
      totalTactilePadCount: swSummary.totalTactilePadCount,
      totalCatchBasinCount: swSummary.totalCatchBasinCount,
      materialStats: this.roadBuilder.getSidewalkSystem().materials.getCachedMaterialStats(),
    });
  }

  /**
   * 都市全体の統一歩道作成システム（SidewalkSystem）を取得する
   */
  public getSidewalkSystem(): SidewalkSystem {
    return this.roadBuilder.getSidewalkSystem();
  }

  /**
   * 統一歩道システムが構築した構造化歩道ネットワーク（SidewalkNetwork / SSOT）を取得する
   */
  public getSidewalkNetwork(): SidewalkNetwork {
    return this.roadBuilder.getSidewalkSystem().getSidewalkNetwork();
  }

  /**
   * 日本の道路全8系統（車線・歩道・信号・標識・照明・防護安全・路面インフラ・沿道ファニチャー）を
   * 統括するマスターインフラファサードを取得する
   */
  public getRoadInfrastructure(): JapaneseRoadInfrastructure {
    return this.roadInfrastructure;
  }

  /**
   * 統一車線システムが生成した都市全体の構造化車線グラフ（LaneGraph）を取得する
   */
  public getLaneGraph(): LaneGraph {
    return this.laneGraph;
  }

  /**
   * 都市内の全交差点トポロジー一覧を取得する
   */
  public getJunctionTopologies(): ReadonlyArray<JunctionTopology> {
    return this.laneGraph.junctions;
  }

  /**
   * 都市全体のリアルタイム交通信号制御コントローラを取得する
   */
  public getTrafficSignalController(): TrafficSignalController {
    return this.roadBuilder.getSignalController();
  }

  /**
   * 渋谷盆地 DEM5A 起伏地形メッシュを取得する（GSI 空中写真 UV 適用用）。
   */
  public getShibuyaTerrainMesh(): THREE.Mesh | null {
    return this.shibuyaTerrainMeshRef;
  }

  /**
   * 事前生成済み 6 地区 PLATEAU GLB の空間カバー領域一覧を取得する（3D Tiles ハイブリッド重複回避用）。
   */
  public getPlateauDistrictCoverageBoxes(): ReadonlyArray<{
    readonly minX: number;
    readonly maxX: number;
    readonly minZ: number;
    readonly maxZ: number;
  }> {
    return PLATEAU_DISTRICT_SPECS.map((spec) => spec.coverageBounds);
  }

  /**
   * 動的ストリーミングされた PLATEAU 3D Tiles 建物リーフの領域に対して、
   * 重複する大東京外周プロシージャル箱建物を非表示・物理無効化する。
   */
  public setDynamicPlateauTileSuppression(
    tileId: string,
    bounds: { minX: number; maxX: number; minZ: number; maxZ: number } | null,
  ): void {
    if (!this.greaterTokyoExpansion) {
      return;
    }
    this.greaterTokyoExpansion.setPlateauCoverageSuppression(`stream_${tileId}`, bounds);
    this.rooftopPropsSystem.setDistrictSuppression(`stream_${tileId}`, bounds);
  }

  /**
   * ワールド原点に配置された静的物理ボディを返す（動的 PLATEAU 建物コライダーのアタッチ先）。
   */
  public getWorldOriginStaticBody(): RAPIER.RigidBody {
    return this.worldOriginStaticBody;
  }

  /**
   * 指定座標 `(x, z)` が車道・交差点・大東京幹線コリドー上（＋安全マージン `marginM`）に
   * 重なるかを判定する（街路樹・電柱・看板・自販機の車道侵入ゼロ保証用）。
   */
  public isPointOnDrivableRoad(x: number, z: number, marginM = 2.0): boolean {
    const junctions = this.laneGraph.junctions;
    for (let i = 0; i < junctions.length; i++) {
      const j = junctions[i];
      const rad = Math.max(j.widthX, j.depthZ) * 0.55 + marginM;
      const dx = x - j.x;
      const dz = z - j.z;
      if (dx * dx + dz * dz <= rad * rad) {
        return true;
      }
    }

    const edges = this.laneGraph.edges;
    for (let i = 0; i < edges.length; i++) {
      const edge = edges[i];
      const samples = edge.samples;
      const sampleWidth = samples[0]?.width ?? 3.25;
      const halfSpan = Math.max(2.0, sampleWidth * 0.5) + marginM;
      const halfSpanSq = halfSpan * halfSpan;
      for (let s = 0; s < samples.length - 1; s++) {
        const a = samples[s];
        const b = samples[s + 1];
        const segDx = b.x - a.x;
        const segDz = b.z - a.z;
        const lenSq = segDx * segDx + segDz * segDz;
        const t =
          lenSq > 1e-4
            ? Math.max(0, Math.min(1, ((x - a.x) * segDx + (z - a.z) * segDz) / lenSq))
            : 0;
        const px = a.x + segDx * t;
        const pz = a.z + segDz * t;
        const dSq = (x - px) * (x - px) + (z - pz) * (z - pz);
        if (dSq <= halfSpanSq) {
          return true;
        }
      }
    }

    for (let i = 0; i < GREATER_TOKYO_ARTERIAL_ROADS.length; i++) {
      const road = GREATER_TOKYO_ARTERIAL_ROADS[i];
      const halfW = road.widthMeters * 0.5 + marginM;
      const halfWSq = halfW * halfW;
      const pts = road.points;
      for (let p = 0; p < pts.length - 1; p++) {
        const a = pts[p];
        const b = pts[p + 1];
        const segDx = b.x - a.x;
        const segDz = b.z - a.z;
        const lenSq = segDx * segDx + segDz * segDz;
        const t =
          lenSq > 1e-4
            ? Math.max(0, Math.min(1, ((x - a.x) * segDx + (z - a.z) * segDz) / lenSq))
            : 0;
        const px = a.x + segDx * t;
        const pz = a.z + segDz * t;
        const dSq = (x - px) * (x - px) + (z - pz) * (z - pz);
        if (dSq <= halfWSq) {
          return true;
        }
      }
    }

    return false;
  }

  /**
   * 毎フレーム呼び出し：全交差点の信号フェーズ（青→黄→赤→右折矢印・歩行者青点滅・スクランブル）を更新する
   */
  public updateTrafficSignals(deltaSeconds: number): void {
    this.roadBuilder.getSignalController().update(deltaSeconds);
  }

  /**
   * 建築石材・赤レンガ・ドーム緑青銅板・カーテンウォールガラス・陽極酸化アルミ・黒鋳鉄マテリアルに
   * 3D ボリュームテクスチャ (`sampler3D`) を注入する
   * Why not: 2D UV テクスチャではプロシージャル Box / Cylinder や非同期 GLB メッシュ間で
   * タイリング継ぎ目やアスペクト比歪みが生じるため、3次元ワールド座標 `vArchWorldPos` で
   * `uArchVolumeTex` と `uPropVolumeTex` を直接サンプリングして完全シームレスな立体質感を付与する。
   */
  private applyArchitecture3DTexture(
    mat: THREE.MeshStandardMaterial,
    mode:
      | "brick"
      | "red_brick"
      | "granite"
      | "white_granite"
      | "moat"
      | "copper_patina"
      | "curtain_glass"
      | "anodized_metal"
      | "cast_iron"
      | "stone_punched"
      | "ribbon_window"
      | "retail_storefront",
  ): void {
    const isAlreadyApplied = Boolean(mat.userData?.hasArch3DVolumeShader);
    if (isAlreadyApplied) {
      return;
    }
    mat.userData = {
      ...mat.userData,
      hasArch3DVolumeShader: true,
      arch3DMode: mode,
      arch3DVolumeChannel: mode,
    };

    const archVolumeTex = Procedural3DTextureGenerator.getSharedArchitecture3DTexture();
    const propVolumeTex = Procedural3DTextureGenerator.getSharedRoadMarkingProp3DTexture();

    const isRedBrick = mode === "brick" || mode === "red_brick";
    const isWhiteGranite = mode === "granite" || mode === "white_granite";
    const isMoatWall = mode === "moat";
    const isCopperPatina = mode === "copper_patina";
    const isCurtainGlass = mode === "curtain_glass";
    const isAnodizedMetal = mode === "anodized_metal";
    const isStonePunched = mode === "stone_punched";
    const isRibbonWindow = mode === "ribbon_window";
    const isRetailStorefront = mode === "retail_storefront";

    let modeCode = 6; // "cast_iron"
    let defaultEnvMapIntensity = 0.85;
    if (isRedBrick) {
      modeCode = 0;
      defaultEnvMapIntensity = 0.5;
    } else if (isWhiteGranite) {
      modeCode = 1;
      defaultEnvMapIntensity = 0.55;
    } else if (isMoatWall) {
      modeCode = 2;
      defaultEnvMapIntensity = 0.5;
    } else if (isCopperPatina) {
      modeCode = 3;
      defaultEnvMapIntensity = 0.9;
    } else if (isCurtainGlass) {
      modeCode = 4;
      defaultEnvMapIntensity = 1.55;
    } else if (isAnodizedMetal) {
      modeCode = 5;
      defaultEnvMapIntensity = 1.15;
    } else if (isStonePunched) {
      modeCode = 7;
      defaultEnvMapIntensity = 0.85;
    } else if (isRibbonWindow) {
      modeCode = 8;
      defaultEnvMapIntensity = 1.35;
    } else if (isRetailStorefront) {
      modeCode = 9;
      defaultEnvMapIntensity = 1.3;
    }

    // 既に明示的な envMapIntensity が設定されているマテリアル（地表面など）を尊重しつつ、
    // 既定値 (1.0) のままの建築ファサードには素材別（ガラス高反射 / 石材・レンガ低反射）の IBL 強度を適用する
    const usesDefaultEnvIntensity = Math.abs(mat.envMapIntensity - 1.0) < 1e-4;
    if (usesDefaultEnvIntensity) {
      mat.envMapIntensity = defaultEnvMapIntensity;
    }

    const matName = mat.name || "";
    const isPureSignageOrMedia =
      mat.userData?.preservePureMapColor === true ||
      matName.includes("Billboard") ||
      matName.includes("QfrontMedia") ||
      matName.includes("109Crown") ||
      matName.includes("ShutokoHighwayGreenSign") ||
      matName.includes("MagnetFacade") ||
      matName.includes("CenterGai") ||
      matName.includes("SkyEdgeGlow") ||
      matName.includes("Searchlight") ||
      matName.includes("GoldOrb") ||
      matName.includes("PinkGlow") ||
      matName.includes("109Accent") ||
      matName.includes("YellowAccent");
    const preservePureMapFlag = isPureSignageOrMedia ? 1.0 : 0.0;

    // Why 単一のシェーダープログラムと uniform int uArchSurfaceMode 分岐を使うか:
    // モードごとに異なる GLSL 文字列をコンパイルすると、Three.js の複雑な PBR シェーダーが10種類別々にリンクされ、
    // ANGLE Metal バックエンドでのシェーダーコンパイル時間およびコマンドバッファ切り替え負荷が増大するため。
    mat.customProgramCacheKey = () => "arch_3d_tex_unified_v4";
    mat.onBeforeCompile = (shader) => {
      shader.uniforms.uArchVolumeTex = { value: archVolumeTex };
      shader.uniforms.uPropVolumeTex = { value: propVolumeTex };
      shader.uniforms.uArchSurfaceMode = { value: modeCode };
      shader.uniforms.uNightModeFactor = this.sharedArchUniforms.uNightModeFactor;
      shader.uniforms.uWindowLightFactor = this.sharedArchUniforms.uWindowLightFactor;
      shader.uniforms.uFacadeDetailQuality = this.sharedArchUniforms.uFacadeDetailQuality;
      shader.uniforms.uArchPreservePureMap = { value: preservePureMapFlag };

      shader.vertexShader = shader.vertexShader.replace(
        "#include <common>",
        /* glsl */ `
        #include <common>
        varying vec3 vArchWorldPos;
        varying vec3 vArchNormal;
        `,
      );
      shader.vertexShader = shader.vertexShader.replace(
        "#include <worldpos_vertex>",
        /* glsl */ `
        #include <worldpos_vertex>
        vArchWorldPos = (modelMatrix * vec4(transformed, 1.0)).xyz;
        vArchNormal = normalize(mat3(modelMatrix) * normal);
        `,
      );

      shader.fragmentShader = shader.fragmentShader.replace(
        "#include <common>",
        /* glsl */ `
        #include <common>
        uniform sampler3D uArchVolumeTex;
        uniform sampler3D uPropVolumeTex;
        uniform int uArchSurfaceMode;
        uniform float uNightModeFactor;
        uniform float uWindowLightFactor;
        uniform float uFacadeDetailQuality;
        uniform float uArchPreservePureMap;
        varying vec3 vArchWorldPos;
        varying vec3 vArchNormal;
        ${JAPANESE_FACADE_GLSL_HELPERS}
        ${BUILDING_INTERIOR_GLSL_HELPERS}
        `,
      );
      shader.fragmentShader = shader.fragmentShader.replace(
        "#include <color_fragment>",
        /* glsl */ `
        #include <color_fragment>
        float archViewDist = length(vViewPosition);
        vec4 archVolMacro = vec4(0.5);
        vec4 archVolMicro = vec4(0.5);
        vec4 propVolSample = vec4(0.5);

        // 3D ボリュームテクスチャ（USE_MAP 時は未使用の propVolSample を完全省略し、72..135m の不要フェッチを削減）
        #ifdef USE_MAP
        if (archViewDist < 72.0 || (archViewDist < 135.0 && (uArchSurfaceMode == 1 || uArchSurfaceMode == 3))) {
          archVolMacro = texture(uArchVolumeTex, vArchWorldPos * 0.22);
        }
        #else
        if (archViewDist < 135.0) {
          archVolMacro = texture(uArchVolumeTex, vArchWorldPos * 0.22);
          if (uArchSurfaceMode >= 3 && uArchSurfaceMode <= 6) {
            if (archViewDist < 30.0) {
              propVolSample = texture(uPropVolumeTex, vArchWorldPos * 0.48);
            } else {
              propVolSample = archVolMacro;
            }
          }
        }
        #endif
        if (archViewDist < 28.0) {
          archVolMicro = texture(uArchVolumeTex, vArchWorldPos * 0.65);
        } else {
          archVolMicro = archVolMacro;
        }

        // 壁面幾何グリッド座標（Screen-space anti-aliased procedural facade）
        vec3 absArchNorm = abs(vArchNormal);
        bool isFacadeWall = absArchNorm.y < 0.68;
        float facadeU = (absArchNorm.x > absArchNorm.z) ? vArchWorldPos.z : vArchWorldPos.x;
        float facadeV = vArchWorldPos.y;
        float dWallU = max(fwidth(facadeU) * 1.5, 0.002);
        float dWallV = max(fwidth(facadeV) * 1.5, 0.002);

        // J3: 建物単位シード・エリア重み（渋谷商業 vs 丸の内格式）・相対地上高・窓グリッドパラメータ
        vec4 j3Seeds = j3ComputeBuildingSeeds(vArchWorldPos, vArchNormal);
        vec2 j3District = j3ResolveDistrictWeights(vArchWorldPos.xz);
        float j3GroundY = j3ApproxGroundElevation(vArchWorldPos.xz);
        float j3RelHeight = max(0.0, vArchWorldPos.y - j3GroundY);
        vec4 j3GridParams = j3ComputeBuildingWindowGrid(uArchSurfaceMode, j3Seeds, j3District);
        float j3FacadeGlassMask = 0.0;
        float j3ShutterMask = 0.0;
        vec3 j3GroundEmissive = vec3(0.0);
        float j3FloorId = floor(j3RelHeight / j3GridParams.x);
        float j3BayId = floor(facadeU / j3GridParams.y);
        float j3WinNormV = clamp((mod(j3RelHeight, j3GridParams.x) - j3GridParams.z) / max(j3GridParams.x - j3GridParams.z, 0.05), 0.0, 1.0);

        #ifdef USE_MAP
        // 実写テクスチャ（PLATEAU LOD2建築、看板、電子ビジョン、道路標識等）が存在する場合は、
        // テクスチャ本来のクリーンな建築色彩を尊重しつつ、純粋看板以外の建物壁面には
        // J3 の建物単位色差・汚れグラデーション（下層暗化・上層退色）・フロアガラス色味差を控えめに重畳する
        if (archViewDist < 160.0 && (uArchSurfaceMode == 1 || uArchSurfaceMode == 3)) {
          diffuseColor.rgb *= mix(0.97, 1.02, archVolMacro.r);
        }
        if (isFacadeWall && uArchPreservePureMap < 0.5 && archViewDist < 360.0) {
          vec3 j3MapBaseTint = mix(vec3(1.0), j3ComputeBuildingBaseTint(j3Seeds, j3District), 0.72);
          diffuseColor.rgb *= j3MapBaseTint;
          diffuseColor.rgb = j3ApplyFacadeWeatheringGradient(
            diffuseColor.rgb,
            j3RelHeight,
            facadeU,
            j3Seeds,
            j3District,
            uFacadeDetailQuality
          );
          // 窓ガラス領域へ建物・フロアごとのガラス色味差を付与
          float j3MapFloorSeed = j3Hash21(vec2(j3FloorId + j3Seeds.x * 29.0, j3Seeds.y * 47.0));
          float j3MapLuma = dot(diffuseColor.rgb, vec3(0.299, 0.587, 0.114));
          float j3MapGlassLike = 1.0 - smoothstep(0.26, 0.58, j3MapLuma);
          diffuseColor.rgb = mix(
            diffuseColor.rgb,
            diffuseColor.rgb * j3ComputeBuildingGlassTint(j3Seeds, j3MapFloorSeed),
            j3MapGlassLike * 0.42
          );
          // 1F 帯（0..4.5m）のエリア差アクセント（丸の内は石調基壇を引き締め、渋谷は商業1F帯のコントラストを保つ）
          if (j3RelHeight < 4.5 && archViewDist < 140.0) {
            float j3GfFactor = 1.0 - smoothstep(3.8, 4.5, j3RelHeight);
            if (j3District.y > 0.25 && uArchSurfaceMode != 4) {
              vec3 maruStoneBase = vec3(0.56, 0.53, 0.48) * j3MapBaseTint;
              float courseLine = 1.0 - smoothstep(0.015 - dWallV, 0.015 + dWallV, mod(j3RelHeight, 0.55));
              diffuseColor.rgb = mix(
                diffuseColor.rgb,
                mix(diffuseColor.rgb * 0.86, maruStoneBase, 0.32) * (1.0 - courseLine * 0.14),
                j3GfFactor * j3District.y * (1.0 - j3MapGlassLike * 0.7)
              );
            }
          }
        }
        ${BUILDING_INTERIOR_COLOR_FRAGMENT_SNIPPET}
        #else
        // テクスチャ無しプロシージャル壁面への環境映り込み（街路樹の緑・路面の照り返し）
        if (archViewDist < 135.0 && isFacadeWall) {
          float treeReflectionFactor = smoothstep(1.5, 4.5, j3RelHeight) * (1.0 - smoothstep(8.5, 15.0, j3RelHeight));
          float groundReflectionFactor = 1.0 - smoothstep(0.0, 3.2, j3RelHeight);
          vec3 treeFoliageReflection = vec3(0.12, 0.26, 0.14) * (0.8 + 0.4 * archVolMacro.g);
          vec3 groundWarmReflection = vec3(0.24, 0.22, 0.20) * (0.85 + 0.3 * archVolMacro.r);
          diffuseColor.rgb = mix(diffuseColor.rgb, diffuseColor.rgb + treeFoliageReflection, treeReflectionFactor * 0.28);
          diffuseColor.rgb = mix(diffuseColor.rgb, diffuseColor.rgb + groundWarmReflection, groundReflectionFactor * 0.22);
        }
        // J3: 全プロシージャル外壁へ建物単位の基調色差を付与
        if (isFacadeWall && uArchPreservePureMap < 0.5) {
          diffuseColor.rgb *= j3ComputeBuildingBaseTint(j3Seeds, j3District);
        }
        float j3FloorSeed = j3Hash21(vec2(j3FloorId + j3Seeds.x * 31.0, j3Seeds.y * 47.0));
        vec3 j3GlassTint = j3ComputeBuildingGlassTint(j3Seeds, j3FloorSeed);
        // 高層ビルの中間設備階（ルーバー暗帯）判定
        float j3MechFloor = floor(10.0 + j3Seeds.w * 5.0);
        bool j3IsMechFloor = (uArchSurfaceMode == 4 || uArchSurfaceMode == 7 || uArchSurfaceMode == 8) &&
                             abs(j3FloorId - j3MechFloor) < 0.5 && j3Seeds.z > 0.35;

        if (archViewDist > 235.0) {
          // 遠距離（LOD2）: 複雑なプロシージャル計算を完全スキップして軽量均一シェーディング
          diffuseColor.rgb *= mix(0.92, 1.02, archVolMacro.r);
        } else if (uArchSurfaceMode == 0) {
          // 赤レンガ・テラコッタ（東京駅丸の内駅舎・東京海上日動ビルなど）
          float clayGrain = mix(archVolMacro.r, archVolMicro.r, 0.45);
          float mortarJoint = smoothstep(0.62, 0.88, archVolMacro.g);
          if (archViewDist < 60.0 && isFacadeWall) {
            float brickH = 0.075;
            float brickL = 0.225;
            float rowIdx = floor(facadeV / brickH);
            float uShift = mod(rowIdx, 2.0) * (brickL * 0.5);
            float uInBrick = mod(facadeU + uShift, brickL);
            float vInBrick = mod(facadeV, brickH);
            float edgeH = 1.0 - smoothstep(0.012 - dWallV, 0.012 + dWallV, vInBrick);
            float edgeV = 1.0 - smoothstep(0.012 - dWallU, 0.012 + dWallU, uInBrick);
            mortarJoint = max(mortarJoint, max(edgeH, edgeV) * 0.72);
          }
          vec3 brickTone = diffuseColor.rgb * mix(0.82, 1.16, clayGrain) * mix(0.88, 1.04, archVolMacro.b);
          vec3 mortarColor = vec3(0.76, 0.73, 0.69);
          diffuseColor.rgb = mix(brickTone, mortarColor, mortarJoint * 0.32) * mix(0.90, 1.05, archVolMicro.a);
        } else if (uArchSurfaceMode == 1) {
          // 白御影石・ポディウム石張りパネル
          float biotiteCrystal = mix(archVolMacro.r, archVolMicro.r, 0.52);
          float panelJoint = 0.0;
          if (archViewDist < 180.0 && isFacadeWall) {
            float panelW = mix(1.05, 1.45, j3Seeds.y);
            float panelH = mix(0.75, 1.05, j3Seeds.x);
            float pRow = floor(facadeV / panelH);
            float pShift = mod(pRow, 2.0) * (panelW * 0.5);
            float uInPanel = mod(facadeU + pShift, panelW);
            float vInPanel = mod(facadeV, panelH);
            float edgeH = 1.0 - smoothstep(0.022 - dWallV, 0.022 + dWallV, vInPanel);
            float edgeV = 1.0 - smoothstep(0.022 - dWallU, 0.022 + dWallU, uInPanel);
            panelJoint = max(edgeH, edgeV) * (1.0 - smoothstep(120.0, 180.0, archViewDist));
          }
          float stoneJoint = max(smoothstep(0.66, 0.90, archVolMacro.g), panelJoint * 0.6);
          diffuseColor.rgb *= mix(0.86, 1.12, biotiteCrystal) * (1.0 - stoneJoint * 0.22) * mix(0.92, 1.04, archVolMacro.b);
        } else if (uArchSurfaceMode == 2) {
          // 皇居石垣・巨石
          float megalithJoint = smoothstep(0.55, 0.85, archVolMacro.g);
          vec3 stoneShade = diffuseColor.rgb * mix(0.78, 1.15, archVolMicro.r) * (1.0 - megalithJoint * 0.26);
          vec3 dampMossTint = vec3(0.22, 0.29, 0.24);
          diffuseColor.rgb = mix(stoneShade, dampMossTint, smoothstep(0.58, 0.86, archVolMacro.b) * 0.32);
        } else if (uArchSurfaceMode == 3) {
          // 緑青銅板屋根
          vec3 verdigrisTint = vec3(0.11, 0.52, 0.46);
          vec3 agedBronzeTint = diffuseColor.rgb * mix(0.84, 1.16, archVolMacro.r * 0.6 + propVolSample.b * 0.4);
          diffuseColor.rgb = mix(agedBronzeTint, verdigrisTint, smoothstep(0.42, 0.78, archVolMacro.b) * 0.35);
        } else if (uArchSurfaceMode == 4) {
          // 全面ガラスカーテンウォール高層タワー（建物・フロア個体差付き Low-E ガラス＋マリオン＋スパンドレル）
          if (isFacadeWall && archViewDist < 360.0) {
            float floorH = j3GridParams.x;
            float bayW = j3GridParams.y;
            float spandrelH = j3GridParams.z + (j3FloorSeed - 0.5) * 0.16;
            float mullionW = j3GridParams.w;

            float vInFloor = mod(j3RelHeight, floorH);
            float uInBay = mod(facadeU, bayW);

            float isSpandrel = 1.0 - smoothstep(spandrelH - dWallV, spandrelH + dWallV, vInFloor);
            float isMullion = 1.0 - smoothstep(mullionW - dWallU, mullionW + dWallU, uInBay);
            float isGlass = (1.0 - isSpandrel) * (1.0 - isMullion);
            j3FacadeGlassMask = isGlass;

            float topShadow = mix(0.84, 1.06, smoothstep(spandrelH, floorH, vInFloor));
            vec3 glassColor = diffuseColor.rgb * j3GlassTint * topShadow;
            vec3 spandrelColor = diffuseColor.rgb * mix(0.60, 0.74, j3Seeds.w);
            vec3 mullionColor = mix(diffuseColor.rgb, vec3(0.85, 0.88, 0.92), 0.55);

            if (j3IsMechFloor) {
              float louver = 0.5 + 0.5 * sin(vInFloor * 34.0);
              glassColor = spandrelColor * mix(0.62, 0.82, louver);
              j3FacadeGlassMask = 0.0;
            }

            diffuseColor.rgb = mix(spandrelColor, glassColor, isGlass);
            diffuseColor.rgb = mix(diffuseColor.rgb, mullionColor, isMullion * 0.85);
            diffuseColor.rgb *= mix(0.92, 1.08, archVolMacro.r);
          } else {
            float floorDepthMod = mix(0.88, 1.14, archVolMacro.r * 0.6 + archVolMacro.b * 0.4);
            float coatingShimmer = mix(0.94, 1.08, propVolSample.r);
            diffuseColor.rgb *= floorDepthMod * coatingShimmer;
          }
        } else if (uArchSurfaceMode == 5) {
          // アルミマリオン・ルーバー
          diffuseColor.rgb *= mix(0.88, 1.14, propVolSample.b) * mix(0.92, 1.05, archVolMacro.b);
        } else if (uArchSurfaceMode == 6) {
          // 鋳鉄・ダークフレーム
          diffuseColor.rgb *= mix(0.84, 1.16, propVolSample.a * 0.65 + propVolSample.b * 0.35) * mix(0.90, 1.06, archVolMacro.b);
        } else if (uArchSurfaceMode == 7) {
          // 石張り連窓ファサード（建物・フロア単位の窓サイズ・間隔・階高・ガラス色味バリエーション）
          if (isFacadeWall && archViewDist < 360.0) {
            float floorH = j3GridParams.x;
            float bayW = j3GridParams.y;
            float spandrelH = j3GridParams.z + (j3FloorSeed - 0.5) * 0.18;
            float pillarW = j3GridParams.w;

            float vInFloor = mod(j3RelHeight, floorH);
            float uInBay = mod(facadeU, bayW);

            float isSpandrel = 1.0 - smoothstep(spandrelH - dWallV, spandrelH + dWallV, vInFloor);
            float isPillar = 1.0 - smoothstep(pillarW - dWallU, pillarW + dWallU, uInBay);
            float isGlass = (1.0 - isSpandrel) * (1.0 - isPillar);
            j3FacadeGlassMask = isGlass;

            float biotiteCrystal = mix(archVolMacro.r, archVolMicro.r, 0.45);
            vec3 stoneColor = diffuseColor.rgb * mix(0.88, 1.12, biotiteCrystal);
            vec3 windowDark = diffuseColor.rgb * 0.32 * j3GlassTint;
            if (j3IsMechFloor) {
              windowDark = stoneColor * 0.45;
              j3FacadeGlassMask = 0.0;
            }
            diffuseColor.rgb = mix(stoneColor, windowDark, isGlass * 0.80);
          } else {
            diffuseColor.rgb *= mix(0.86, 1.12, archVolMacro.r);
          }
        } else if (uArchSurfaceMode == 8) {
          // 水平リボン連窓ファサード（建物・フロア個体差付き帯状ガラス窓＋スパンドレル）
          if (isFacadeWall && archViewDist < 360.0) {
            float floorH = j3GridParams.x;
            float spandrelH = j3GridParams.z + (j3FloorSeed - 0.5) * 0.16;
            float vInFloor = mod(j3RelHeight, floorH);
            float isSpandrel = 1.0 - smoothstep(spandrelH - dWallV, spandrelH + dWallV, vInFloor);
            float isGlass = 1.0 - isSpandrel;

            vec3 spandrelColor = diffuseColor.rgb * mix(0.92, 1.06, archVolMacro.b);
            vec3 glassColor = diffuseColor.rgb * 0.50 * j3GlassTint * mix(0.84, 1.08, smoothstep(spandrelH, floorH, vInFloor));

            float bayW = j3GridParams.y;
            float mullionW = max(0.08, j3GridParams.w * 0.85);
            float uInBay = mod(facadeU, bayW);
            float isMullion = 1.0 - smoothstep(mullionW - dWallU, mullionW + dWallU, uInBay);
            j3FacadeGlassMask = isGlass * (1.0 - isMullion);

            if (j3IsMechFloor) {
              glassColor = spandrelColor * 0.52;
              j3FacadeGlassMask = 0.0;
            }

            diffuseColor.rgb = mix(spandrelColor, glassColor, isGlass);
            diffuseColor.rgb = mix(diffuseColor.rgb, spandrelColor * 1.15, isGlass * isMullion * 0.65);
          } else {
            diffuseColor.rgb *= mix(0.90, 1.10, archVolMacro.r);
          }
        } else if (uArchSurfaceMode == 9) {
          // 1F〜2F路面店舗・ショーウィンドウ・ロビーガラス（エリア差付き1F作り分けの土台）
          if (isFacadeWall && archViewDist < 250.0) {
            float bayW = j3GridParams.y;
            float uInBay = mod(facadeU, bayW);
            float columnW = j3GridParams.w;
            float isColumn = 1.0 - smoothstep(columnW - dWallU, columnW + dWallU, uInBay);

            float vStore = mod(j3RelHeight, 7.0);
            float baseH = 0.4;
            float transomH = 1.2;
            float isBase = 1.0 - smoothstep(baseH - dWallV, baseH + dWallV, vStore);
            float isTransom = smoothstep(7.0 - transomH - dWallV, 7.0 - transomH + dWallV, vStore);
            float isGlass = (1.0 - isBase) * (1.0 - isTransom) * (1.0 - isColumn);
            j3FacadeGlassMask = isGlass;

            vec3 frameColor = diffuseColor.rgb * 0.72;
            vec3 glassDisplay = diffuseColor.rgb * 1.14 * j3GlassTint;
            diffuseColor.rgb = mix(frameColor, glassDisplay, isGlass * 0.85);
          } else {
            diffuseColor.rgb *= 1.08;
          }
        }

        // J3: 1階帯（0..4.65m）の作り分け（庇影・シャッター・ガラス面・看板スペース、渋谷 vs 丸の内エリア差）
        if (
          isFacadeWall &&
          uArchPreservePureMap < 0.5 &&
          archViewDist < 190.0 &&
          (uArchSurfaceMode == 1 || uArchSurfaceMode == 4 || uArchSurfaceMode == 7 || uArchSurfaceMode == 8 || uArchSurfaceMode == 9)
        ) {
          j3EvaluateGroundFloorFacade(
            diffuseColor.rgb,
            j3FacadeGlassMask,
            j3GroundEmissive,
            j3ShutterMask,
            facadeU,
            j3RelHeight,
            dWallU,
            dWallV,
            j3Seeds,
            j3District,
            uWindowLightFactor
          );
        }

        // J3: ファサード高さ方向の汚れグラデーション（下層ほど暗く、上部は日射退色）
        if (isFacadeWall && uArchPreservePureMap < 0.5 && uArchSurfaceMode != 2 && uArchSurfaceMode != 3) {
          diffuseColor.rgb = j3ApplyFacadeWeatheringGradient(
            diffuseColor.rgb,
            j3RelHeight,
            facadeU,
            j3Seeds,
            j3District,
            uFacadeDetailQuality
          );
        }
        #endif
        `,
      );
      shader.fragmentShader = shader.fragmentShader.replace(
        "#include <emissivemap_fragment>",
        /* glsl */ `
        #include <emissivemap_fragment>
        #ifdef USE_EMISSIVEMAP
        // 純粋看板・LEDビジョン以外の建築窓発光マップへ、時間帯連動のランダム点灯率＆電球色/昼白色色温度変調を適用
        if (
          isFacadeWall &&
          uArchPreservePureMap < 0.5 &&
          (uArchSurfaceMode == 4 || uArchSurfaceMode == 7 || uArchSurfaceMode == 8 || uArchSurfaceMode == 9)
        ) {
          if (uWindowLightFactor <= 0.02) {
            totalEmissiveRadiance = vec3(0.0);
          } else {
            float emissiveLuma = dot(totalEmissiveRadiance, vec3(0.299, 0.587, 0.114));
            if (emissiveLuma > 0.015) {
              vec3 j3ModGlow = j3ComputeWindowLightEmissive(
                j3Seeds,
                j3FloorId,
                j3BayId,
                j3WinNormV,
                uWindowLightFactor,
                uArchSurfaceMode,
                j3District
              );
              // 元の窓専用発光マスク形状を 100% 維持しつつ、窓ごとの点灯ON/OFFと電球色/昼白色へ変調
              totalEmissiveRadiance = j3ModGlow * clamp(emissiveLuma * 1.25, 0.0, 1.4);
              if (archViewDist < 110.0) {
                float parallaxFade = 1.0 - smoothstep(70.0, 110.0, archViewDist);
                float floorH = (uArchSurfaceMode == 9) ? 4.2 : j3GridParams.x;
                float bayW = (uArchSurfaceMode == 4) ? max(2.2, j3GridParams.y * 1.15) : max(2.4, j3GridParams.y * 1.1);
                vec3 roomGlow = evaluateBuildingInteriorParallax(
                  vArchWorldPos,
                  vArchNormal,
                  cameraPosition,
                  uWindowLightFactor,
                  floorH,
                  bayW
                );
                totalEmissiveRadiance += roomGlow * clamp(emissiveLuma, 0.0, 1.0) * parallaxFade * 0.36;
              }
            }
          }
        }
        #else
        if (uWindowLightFactor > 0.02 && isFacadeWall && archViewDist < 360.0) {
          bool hasWindows = (uArchSurfaceMode == 4 || uArchSurfaceMode == 7 || uArchSurfaceMode == 8 || uArchSurfaceMode == 9);
          if (hasWindows && j3FacadeGlassMask > 0.05) {
            float distFade = 1.0 - smoothstep(280.0, 360.0, archViewDist);
            float aboveGroundMask = smoothstep(4.2, 4.65, j3RelHeight);
            vec3 j3RoomGlow = j3ComputeWindowLightEmissive(
              j3Seeds,
              j3FloorId,
              j3BayId,
              j3WinNormV,
              uWindowLightFactor,
              uArchSurfaceMode,
              j3District
            );
            totalEmissiveRadiance += j3RoomGlow * j3FacadeGlassMask * aboveGroundMask * distFade;
          }
          totalEmissiveRadiance += j3GroundEmissive * (1.0 - smoothstep(160.0, 220.0, archViewDist));
        }
        #endif
        `,
      );
      shader.fragmentShader = shader.fragmentShader.replace(
        "#include <normal_fragment_maps>",
        /* glsl */ `
        #include <normal_fragment_maps>
        if (archViewDist < 28.0) {
          float archPerturbScale = (uArchSurfaceMode == 2) ? 0.11 : (uArchSurfaceMode == 4 ? 0.035 : 0.065);
          vec3 archPerturb = vec3(
            (archVolMicro.r - 0.5) * archPerturbScale,
            (archVolMicro.g - 0.5) * archPerturbScale,
            0.0
          );
          normal = normalize(normal + mat3(viewMatrix) * archPerturb);
        }
        `,
      );
      shader.fragmentShader = shader.fragmentShader.replace(
        "#include <roughnessmap_fragment>",
        /* glsl */ `
        #include <roughnessmap_fragment>
        if (archViewDist < 72.0) {
          roughnessFactor = clamp(roughnessFactor + (archVolMacro.a - 0.5) * 0.14, 0.08, 0.96);
        }
        float archGlassMask = 0.0;
        if (isFacadeWall && (uArchSurfaceMode == 4 || uArchSurfaceMode == 7 || uArchSurfaceMode == 8 || uArchSurfaceMode == 9)) {
          archGlassMask = j3FacadeGlassMask;
          if (j3ShutterMask > 0.05) {
            roughnessFactor = mix(roughnessFactor, 0.54, j3ShutterMask);
          }
          if (archGlassMask > 0.01) {
            roughnessFactor = mix(roughnessFactor, 0.07, archGlassMask * 0.7);
          }
        }
        `,
      );
      shader.fragmentShader = shader.fragmentShader.replace(
        "#include <metalnessmap_fragment>",
        /* glsl */ `
        #include <metalnessmap_fragment>
        if (archGlassMask > 0.0) {
          metalnessFactor = mix(metalnessFactor, 0.90, archGlassMask * 0.42);
        }
        if (j3ShutterMask > 0.05) {
          metalnessFactor = mix(metalnessFactor, 0.42, j3ShutterMask);
        }
        `,
      );
    };
    mat.needsUpdate = true;
  }

  private attachArchitecture3DVolumeShader(
    mat: THREE.MeshStandardMaterial,
    channel:
      | "brick"
      | "red_brick"
      | "granite"
      | "white_granite"
      | "moat"
      | "copper_patina"
      | "curtain_glass"
      | "anodized_metal"
      | "cast_iron"
      | "stone_punched"
      | "ribbon_window"
      | "retail_storefront",
  ): void {
    this.applyArchitecture3DTexture(mat, channel);
  }

  private buildTokyoStationBuilding(world: RAPIER.World, rapier: typeof RAPIER): void {
    const stationGroup = new THREE.Group();
    stationGroup.position.set(0, 0, -45); // 丸の内駅前広場の東側
    stationGroup.userData.isLargeStructure = true;
    this.proceduralStationGroup = stationGroup;

    // 赤レンガマテリアル（3D ボリュームテクスチャ統合）
    const redBrickMat = new THREE.MeshStandardMaterial({
      color: 0xb91c1c,
      roughness: 0.82,
      metalness: 0.05,
    });
    this.applyArchitecture3DTexture(redBrickMat, "red_brick");

    // 白御影石トリム（3D ボリュームテクスチャ統合）
    const whiteStoneMat = new THREE.MeshStandardMaterial({
      color: 0xf3f4f6,
      roughness: 0.58,
      metalness: 0.1,
    });
    this.applyArchitecture3DTexture(whiteStoneMat, "white_granite");

    // スレート屋根・ドーム（青緑銅板パティナ＆スレート結晶 3D ボリュームテクスチャ統合）
    const roofMat = new THREE.MeshStandardMaterial({
      color: 0x0f766e, // 酸化銅グリーン
      roughness: 0.45,
      metalness: 0.4,
    });
    this.applyArchitecture3DTexture(roofMat, "copper_patina");

    // 1. 中央部（皇居正対中央棟: 幅50m, 奥行き24m, 高さ26m）
    const centerGeo = new THREE.BoxGeometry(50, 24, 22);
    const centerMesh = new THREE.Mesh(centerGeo, redBrickMat);
    centerMesh.position.y = 12;
    centerMesh.castShadow = true;
    centerMesh.receiveShadow = true;
    stationGroup.add(centerMesh);

    // 中央棟の三角形ペディメント（切妻装飾）
    const pedimentGeo = new THREE.ConeGeometry(8, 6, 4);
    pedimentGeo.rotateY(Math.PI / 4);
    const pediment = new THREE.Mesh(pedimentGeo, whiteStoneMat);
    pediment.position.set(0, 26, 0);
    stationGroup.add(pediment);

    // 2. 南北の主翼（ウィング棟: 全長約330mを再現）
    const wingGeo = new THREE.BoxGeometry(110, 18, 20);
    const northWing = new THREE.Mesh(wingGeo, redBrickMat);
    northWing.position.set(-85, 9, 0);
    northWing.castShadow = true;
    stationGroup.add(northWing);

    const southWing = new THREE.Mesh(wingGeo, redBrickMat);
    southWing.position.set(85, 9, 0);
    southWing.castShadow = true;
    stationGroup.add(southWing);

    // 3. 南北八角形ドーム（特徴的な象徴シンボル）
    const domePositions = [-145, 145];
    for (const domeX of domePositions) {
      // 8角形塔
      const towerGeo = new THREE.CylinderGeometry(14, 15, 24, 8);
      const tower = new THREE.Mesh(towerGeo, redBrickMat);
      tower.position.set(domeX, 12, 0);
      stationGroup.add(tower);

      // 八角形ドーム屋根
      const domeRoofGeo = new THREE.ConeGeometry(15, 14, 8);
      const domeRoof = new THREE.Mesh(domeRoofGeo, roofMat);
      domeRoof.position.set(domeX, 30, 0);
      stationGroup.add(domeRoof);
    }

    // 白い窓枠・ストライプ装飾帯（実物の赤レンガと白帯のデザイン）
    for (let y = 5; y <= 20; y += 5) {
      const stripeGeo = new THREE.BoxGeometry(320, 0.6, 22.4);
      const stripe = new THREE.Mesh(stripeGeo, whiteStoneMat);
      stripe.position.set(0, y, 0);
      stripe.userData.lodDetailTier = "medium";
      stationGroup.add(stripe);
    }

    this.group.add(stationGroup);

    // 駅舎全体の物理コライダー（Rapier: 主棟 + 南北八角形ドーム塔の張り出し部）
    const stationBodyDesc = rapier.RigidBodyDesc.fixed().setTranslation(0, 12, -45);
    const stationBody = world.createRigidBody(stationBodyDesc);
    const stationCollider = rapier.ColliderDesc.cuboid(165, 15, 15)
      .setFriction(0.5)
      .setRestitution(0.1);
    this.registerCollider(world.createCollider(stationCollider, stationBody), true);

    for (const domeX of domePositions) {
      const domeTowerCol = this.createCylinderDesc(rapier, 15, 15.5)
        .setTranslation(domeX, 0, 0)
        .setFriction(0.5)
        .setRestitution(0.1);
      this.registerCollider(world.createCollider(domeTowerCol, stationBody), true);
    }

    // 4. Blender CLI で生成した PLATEAU 準拠 GLB 駅舎モデルの非同期ロード
    if (!this.deferGlbLoads) {
      this.glbLoadPromises.push(this.loadGlbStationModel());
    }
  }

  /**
   * GLB東京駅モデル内の各メッシュマテリアルを名前・メッシュ名・色から判定し、対応する3Dボリュームテクスチャを適用する
   */
  private applyStationGlbMaterial3DTexture(
    mat: THREE.Material | null | undefined,
    meshName: string,
  ): void {
    const isStandardMat = Boolean(
      mat && (mat as THREE.MeshStandardMaterial).isMeshStandardMaterial,
    );
    if (!isStandardMat) {
      return;
    }

    const stdMat = mat as THREE.MeshStandardMaterial;
    const matName = stdMat.name || "";
    const r = stdMat.color?.r ?? 0.5;
    const g = stdMat.color?.g ?? 0.5;
    const b = stdMat.color?.b ?? 0.5;

    const isBrickByName = matName.includes("RedBrick") || matName.includes("Brick");
    const isBrickByColor = r > 0.42 && r > g * 1.7 && r > b * 1.7;
    const isRedBrick = isBrickByName || isBrickByColor;
    if (isRedBrick) {
      this.applyArchitecture3DTexture(stdMat, "red_brick");
      return;
    }

    const isStoneByName =
      matName.includes("WhiteStone") ||
      matName.includes("Stone") ||
      matName.includes("ClockDial") ||
      meshName.includes("FacadeDetails");
    const isStoneByColor = r > 0.72 && g > 0.72 && b > 0.7;
    const isWhiteGranite = isStoneByName || isStoneByColor;
    if (isWhiteGranite) {
      this.applyArchitecture3DTexture(stdMat, "white_granite");
      return;
    }

    const isRoofByName =
      matName.includes("CopperRoof") ||
      matName.includes("SlateRoof") ||
      matName.includes("Roof") ||
      meshName.includes("Dome");
    const isCopperByColor = g > r * 1.3 && b > r * 1.2;
    const isCopperOrSlateRoof = isRoofByName || isCopperByColor;
    if (isCopperOrSlateRoof) {
      this.applyArchitecture3DTexture(stdMat, "copper_patina");
      return;
    }

    const isWindowGlass = matName.includes("WindowGlass") || matName.includes("Glass");
    if (isWindowGlass) {
      this.applyArchitecture3DTexture(stdMat, "curtain_glass");
      return;
    }

    const isDarkBronze = matName.includes("DarkBronze") || matName.includes("Bronze");
    if (isDarkBronze) {
      this.applyArchitecture3DTexture(stdMat, "cast_iron");
      return;
    }

    this.applyArchitecture3DTexture(stdMat, "red_brick");
  }

  private loadGlbStationModel(): Promise<void> {
    const isBrowser = typeof window !== "undefined";
    if (!isBrowser) {
      return Promise.resolve();
    }
    const isAlreadyLoaded = this.glbStationGroup !== null;
    if (isAlreadyLoaded) {
      return Promise.resolve();
    }
    const hasInflightPromise = this.stationGlbLoadingPromise !== null;
    if (hasInflightPromise && this.stationGlbLoadingPromise) {
      return this.stationGlbLoadingPromise;
    }

    const config = assetManager.getModelConfig("tokyo_station");
    const rawPath = config?.path ?? "/models/tokyo_station.glb";
    const modelPath = assetManager.resolveAssetUrl(rawPath);
    const loader = createGltfLoader();
    const loadPromise = new Promise<void>((resolve) => {
      loader.load(
        modelPath,
        (gltf) => {
          const glbModel = gltf.scene;
          const hasLoadedScene = Boolean(glbModel);
          if (!hasLoadedScene) {
            this.stationGlbLoadingPromise = null;
            resolve();
            return;
          }

          const zOffset = config?.offset[2] ?? -45;
          glbModel.position.set(0, 0, zOffset);
          glbModel.userData.basePositionY = 0;
          glbModel.userData.baseScaleY = 1;
          glbModel.traverse((child) => {
            const isMesh = (child as THREE.Mesh).isMesh;
            if (!isMesh) {
              return;
            }
            const mesh = child as THREE.Mesh;
            mesh.castShadow = true;
            mesh.receiveShadow = true;

            // How: GLB内の単一または配列マテリアルを走査し、赤レンガ・白御影石・緑青銅板屋根等の3Dテクスチャを適用する
            const isMaterialArray = Array.isArray(mesh.material);
            if (isMaterialArray) {
              const matList = mesh.material as THREE.Material[];
              for (let i = 0; i < matList.length; i++) {
                this.applyStationGlbMaterial3DTexture(matList[i], mesh.name);
              }
            } else {
              this.applyStationGlbMaterial3DTexture(mesh.material as THREE.Material, mesh.name);
            }
          });

          this.glbStationGroup = glbModel;
          this.group.add(glbModel);
          this.registerObjectInChunk(glbModel, "marunouchi-core");

          // GLBモデルが正常に配置されたら初期状態としてプロシージャル駅舎を非表示に切り替え（185m超の遠距離では updateDistanceCulling が軽量プロキシとして再表示する）
          const hasProceduralGroup = Boolean(this.proceduralStationGroup);
          if (hasProceduralGroup) {
            this.proceduralStationGroup!.visible = false;
          }
          const isMarunouchiUnloaded = this.unloadedChunkIds.has("marunouchi-core");
          glbModel.visible = !isMarunouchiUnloaded;

          const hasValidLastFocus = !Number.isNaN(this.lastCulledFocusPos.x);
          if (hasValidLastFocus) {
            const prevFocus = this.lastCulledFocusPos.clone();
            this.updateDistanceCulling(prevFocus, 380, true);
          }
          this.stationGlbLoadingPromise = null;
          resolve();
        },
        undefined,
        (error) => {
          console.warn("Notice: Using procedural Tokyo Station model (GLB load skipped):", error);
          this.stationGlbLoadingPromise = null;
          resolve();
        },
      );
    });
    this.stationGlbLoadingPromise = loadPromise;
    return loadPromise;
  }

  /**
   * 渋谷ストリーム（Shibuya Stream）および渋谷駅南口・渋谷川・稲荷橋広場の構築。
   * How:
   * 1. Blender MCP / CLI で実写を参照してモデリングした `shibuya_stream.glb` をロードし、
   *    白アルミ千鳥フィン・溶融亜鉛メッキ鉄骨・杉板本実型枠コンクリート・Low-Eカーテンウォールに
   *    WebGL2 3D ボリュームテクスチャ (`sampler3D`) を適用する。
   * 2. 稲荷橋広場（Inaribashi Plaza）と渋谷川清流復活水路（3Dコースティクス水面シェーダー + 壁泉ウォーターウォール）、
   *    および周辺の渋谷スクランブルスクエア・渋谷ヒカリエ・渋谷サクラステージ・渋谷フクラスを構築する。
   */
  private buildShibuyaStreamDistrict(world: RAPIER.World, rapier: typeof RAPIER): void {
    this.shibuyaProceduralBuilder.buildShibuyaStreamDistrict(world, rapier);
  }

  private createCenterGaiArchCanvasTexture(flipY: boolean): THREE.CanvasTexture | null {
    return this.shibuyaProceduralBuilder.createCenterGaiArchCanvasTexture(flipY);
  }

  private createCenterGaiBannerCanvasTexture(flipY: boolean): THREE.CanvasTexture | null {
    return this.shibuyaProceduralBuilder.createCenterGaiBannerCanvasTexture(flipY);
  }

  /**
   * `shibuya_stream.glb` 内のマテリアルを解析し、
   * 屋上航空障害灯・イエローアクセント・暖色ロビー窓・首都高緑標識・SHIBUYA SKY・ヒカリエシアターオーブは固有の発光と色調を保持し、
   * 白アルミ千鳥パネル・溶融亜鉛メッキ鉄骨・コンクリート橋脚・壁面緑化・カーテンウォールには WebGL2 3D ボリュームテクスチャを適用する。
   * Why not: メッシュ名のみで一括判定するとマルチマテリアルメッシュが共有参照する
   * `StreamDarkVoidSteel` や `StreamYellowAccent` のマテリアルインスタンスまで別属性に上書きされてしまうため、
   * マテリアル名 (`stdMat.name`) に基づいて厳密に振り分ける。
   */
  public applyShibuyaStreamGlbMaterial3DTexture(
    mat: THREE.Material | null | undefined,
    _meshName = "",
  ): void {
    const isStandardMat = Boolean(
      mat && (mat as THREE.MeshStandardMaterial).isMeshStandardMaterial,
    );
    if (!isStandardMat) {
      return;
    }

    const stdMat = mat as THREE.MeshStandardMaterial;
    const matName = stdMat.name || "";

    // 1. 屋上ヘリポート・クラウン四隅の赤色航空障害灯
    const isBeaconRed = matName.includes("BeaconRed");
    if (isBeaconRed) {
      stdMat.emissive = new THREE.Color(0xff2a1a);
      stdMat.emissiveIntensity = 2.8;
      stdMat.roughness = 0.15;
      stdMat.metalness = 0.0;
      stdMat.needsUpdate = true;
      return;
    }

    // 2. 渋谷ストリーム象徴のライムイエロー・デッキエッジ＆サインアクセント
    const isYellowAccent = matName.includes("StreamYellowAccent");
    if (isYellowAccent) {
      const dayIntensity = 0.08;
      const nightIntensity = 0.95;
      stdMat.emissive = new THREE.Color(0xd6e614);
      stdMat.emissiveIntensity = this.isNightActive ? nightIntensity : dayIntensity;
      stdMat.roughness = 0.24;
      stdMat.metalness = 0.15;
      this.shibuyaStreamEmissiveEntries.push({
        material: stdMat,
        dayIntensity,
        nightIntensity,
      });
      this.applyArchitecture3DTexture(stdMat, "anodized_metal");
      return;
    }

    // 3. 首都高速3号渋谷線 緑案内標識ボード（実写案内標識ストリートビューテクスチャ）
    const isShutokoGreenSign = matName.includes("ShutokoHighwayGreenSign");
    if (isShutokoGreenSign) {
      this.assignSharedGlbMap(stdMat, "shutokoSign");
      stdMat.emissiveMap = stdMat.map;
      stdMat.emissive = new THREE.Color(0xffffff);
      const dayIntensity = 0.06;
      const nightIntensity = 0.72;
      stdMat.emissiveIntensity = this.isNightActive ? nightIntensity : dayIntensity;
      stdMat.roughness = 0.28;
      stdMat.metalness = 0.12;
      this.shibuyaStreamEmissiveEntries.push({
        material: stdMat,
        dayIntensity,
        nightIntensity,
      });
      this.applyArchitecture3DTexture(stdMat, "anodized_metal");
      return;
    }

    // 4. 渋谷スクランブルスクエア 屋上展望施設「SHIBUYA SKY」スカイエッジ発光ガラス
    const isShibuyaSkyEdge = matName.includes("ShibuyaSkyEdgeGlow");
    if (isShibuyaSkyEdge) {
      const dayIntensity = 0.12;
      const nightIntensity = 1.42;
      stdMat.emissive = new THREE.Color(0x38bdf8);
      stdMat.emissiveIntensity = this.isNightActive ? nightIntensity : dayIntensity;
      stdMat.roughness = 0.12;
      stdMat.metalness = 0.28;
      this.shibuyaStreamEmissiveEntries.push({
        material: stdMat,
        dayIntensity,
        nightIntensity,
      });
      this.applyArchitecture3DTexture(stdMat, "curtain_glass");
      return;
    }

    // 4b. 渋谷スクランブルスクエア 屋上「SHIBUYA SKY」CROSSING LIGHT 天頂サーチライト
    const isSearchlight = matName.includes("ShibuyaSkySearchlightGlow");
    if (isSearchlight) {
      const dayIntensity = 0.0;
      const nightIntensity = 2.5;
      stdMat.color = new THREE.Color(0xa5f3fc);
      stdMat.emissive = new THREE.Color(0x38bdf8);
      stdMat.emissiveIntensity = this.isNightActive ? nightIntensity : dayIntensity;
      stdMat.roughness = 0.05;
      stdMat.metalness = 0.0;
      stdMat.transparent = true;
      stdMat.opacity = this.isNightActive ? 0.72 : 0.0;
      stdMat.depthWrite = false;
      this.shibuyaStreamEmissiveEntries.push({
        material: stdMat,
        dayIntensity,
        nightIntensity,
      });
      return;
    }

    // 5. 渋谷ヒカリエ 東急シアターオーブ球体劇場＆首都高高架下アンバーナトリウム照明
    const isHikarieGoldOrb = matName.includes("HikarieGoldOrb");
    if (isHikarieGoldOrb) {
      const dayIntensity = 0.0;
      const nightIntensity = 1.38;
      stdMat.emissive = new THREE.Color(0xf59e0b);
      stdMat.emissiveIntensity = this.isNightActive ? nightIntensity : dayIntensity;
      stdMat.roughness = 0.22;
      stdMat.metalness = 0.48;
      this.shibuyaStreamEmissiveEntries.push({
        material: stdMat,
        dayIntensity,
        nightIntensity,
      });
      this.applyArchitecture3DTexture(stdMat, "anodized_metal");
      return;
    }

    // 5b. 渋谷サクラステージ「KINETIC GATE（ときめきSTAGE）」チェリーピンク発光ガラス
    const isSakuraPinkGlow = matName.includes("SakuraStagePinkGlow");
    if (isSakuraPinkGlow) {
      const dayIntensity = 0.15;
      const nightIntensity = 1.45;
      stdMat.emissive = new THREE.Color(0xf43f5e);
      stdMat.emissiveIntensity = this.isNightActive ? nightIntensity : dayIntensity;
      stdMat.roughness = 0.14;
      stdMat.metalness = 0.22;
      this.shibuyaStreamEmissiveEntries.push({
        material: stdMat,
        dayIntensity,
        nightIntensity,
      });
      this.applyArchitecture3DTexture(stdMat, "curtain_glass");
      return;
    }

    // 5c. SHIBUYA109 シリンダークラウン＆立体ロゴ・QFRONT 大型ビジョン マゼンタレッド発光アクセント
    const isQfront109Accent = matName.includes("ShibuyaQfront109Accent");
    if (isQfront109Accent) {
      const dayIntensity = 0.65;
      const nightIntensity = 2.8;
      stdMat.emissive = new THREE.Color(0xec4899);
      stdMat.emissiveIntensity = this.isNightActive ? nightIntensity : dayIntensity;
      stdMat.roughness = 0.16;
      stdMat.metalness = 0.28;
      this.shibuyaStreamEmissiveEntries.push({
        material: stdMat,
        dayIntensity,
        nightIntensity,
      });
      this.applyArchitecture3DTexture(stdMat, "anodized_metal");
      return;
    }

    // 6. 首都高速3号渋谷線・鉄道高架のプレキャストコンクリート橋脚・床版・遮音壁
    const isShutokoConcrete = matName.includes("ShutokoConcretePier");
    if (isShutokoConcrete) {
      stdMat.roughness = 0.76;
      stdMat.metalness = 0.08;
      this.applyArchitecture3DTexture(stdMat, "white_granite");
      return;
    }

    // 7. 商業フロア・大階段アトリウム・オフィス点灯窓のウォームインテリア発光ガラス
    const isWarmPlazaGlow =
      matName.includes("WarmPlazaGlow") || matName.includes("StreamWarmLobby");
    if (isWarmPlazaGlow) {
      const dayIntensity = 0.04;
      const nightIntensity = 0.58;
      stdMat.emissive = new THREE.Color(0xffd28a);
      stdMat.emissiveIntensity = this.isNightActive ? nightIntensity : dayIntensity;
      stdMat.roughness = 0.18;
      stdMat.metalness = 0.12;
      this.shibuyaStreamEmissiveEntries.push({
        material: stdMat,
        dayIntensity,
        nightIntensity,
      });
      this.applyArchitecture3DTexture(stdMat, "curtain_glass");
      return;
    }

    // 8. 中層・低層ボイドおよび屋上テラスの垂直壁面緑化（グリーンウォール植栽）
    const isVerticalGreen =
      matName.includes("StreamVerticalGreen") || matName.includes("StreamFoliageGreen");
    if (isVerticalGreen) {
      stdMat.roughness = 0.84;
      stdMat.metalness = 0.02;
      this.applyArchitecture3DTexture(stdMat, "white_granite");
      return;
    }

    // 9. 白アルミカーテンウォールパネル（渋谷ストリーム象徴の白い縦横千鳥ルーバーフィン）
    const isWhiteAluminumFin = matName.includes("StreamWhitePanel");
    if (isWhiteAluminumFin) {
      stdMat.roughness = 0.24;
      stdMat.metalness = 0.22;
      this.applyArchitecture3DTexture(stdMat, "anodized_metal");
      return;
    }

    // 10. 屋上オープンフレーム＆デッキ梁の溶融亜鉛めっき鋼材（シルバーグレー）
    const isGalvanizedFrame = matName.includes("StreamGalvanizedFrame");
    if (isGalvanizedFrame) {
      stdMat.roughness = 0.36;
      stdMat.metalness = 0.65;
      this.applyArchitecture3DTexture(stdMat, "anodized_metal");
      return;
    }

    // 11. 中層ボイド・低層ピロティ・渋谷川護岸・大階段のダークチャコール鉄骨＆杉板本実コンクリート
    const isDarkVoidSteel =
      matName.includes("StreamDarkVoidSteel") || matName.includes("StreamConcretePodium");
    if (isDarkVoidSteel) {
      stdMat.roughness = 0.48;
      stdMat.metalness = 0.45;
      this.applyArchitecture3DTexture(stdMat, "cast_iron");
      return;
    }

    // 12. 高層 Low-E ブルーグレー反射カーテンウォールガラス
    const isGlassOrWater =
      matName.includes("StreamCurtainGlass") || matName.includes("StreamWaterWall");
    if (isGlassOrWater) {
      stdMat.roughness = 0.12;
      stdMat.metalness = 0.42;
      this.applyArchitecture3DTexture(stdMat, "curtain_glass");
      return;
    }

    // 13. QFRONT 巨大湾曲LEDビジョン「Q'S EYE」＆TSUTAYA実写ストリートビューテクスチャ
    const isQfrontMedia = matName.includes("ShibuyaQfrontMedia");
    if (isQfrontMedia) {
      this.assignSharedGlbMap(stdMat, "qfront");
      stdMat.emissiveMap = stdMat.map;
      stdMat.emissive = new THREE.Color(0xffffff);
      const dayIntensity = 0.52;
      const nightIntensity = 1.05;
      stdMat.emissiveIntensity = this.isNightActive ? nightIntensity : dayIntensity;
      stdMat.roughness = 0.14;
      stdMat.metalness = 0.35;
      this.shibuyaStreamEmissiveEntries.push({
        material: stdMat,
        dayIntensity,
        nightIntensity,
      });
      this.applyArchitecture3DTexture(stdMat, "curtain_glass");
      return;
    }

    // 14. SHIBUYA109 円筒クラウン「109」ロゴ＆ファサード実写ストリートビューテクスチャ
    const is109Crown = matName.includes("Shibuya109Crown");
    if (is109Crown) {
      this.assignSharedGlbMap(stdMat, "shibuya109");
      stdMat.emissiveMap = stdMat.map;
      stdMat.emissive = new THREE.Color(0xffffff);
      const dayIntensity = 0.32;
      const nightIntensity = 0.95;
      stdMat.emissiveIntensity = this.isNightActive ? nightIntensity : dayIntensity;
      stdMat.roughness = 0.22;
      stdMat.metalness = 0.38;
      this.shibuyaStreamEmissiveEntries.push({
        material: stdMat,
        dayIntensity,
        nightIntensity,
      });
      this.applyArchitecture3DTexture(stdMat, "anodized_metal");
      return;
    }

    // 15. 渋谷スクランブル交差点 屋外大型LEDビジョン＆ビルボード実写ストリートビューテクスチャ
    const isCrossingBillboard = matName.includes("ShibuyaCrossingBillboard");
    if (isCrossingBillboard) {
      this.assignSharedGlbMap(stdMat, "billboards");
      stdMat.emissiveMap = stdMat.map;
      stdMat.emissive = new THREE.Color(0xffffff);
      const dayIntensity = 0.55;
      const nightIntensity = 1.05;
      stdMat.emissiveIntensity = this.isNightActive ? nightIntensity : dayIntensity;
      stdMat.roughness = 0.15;
      stdMat.metalness = 0.22;
      this.shibuyaStreamEmissiveEntries.push({
        material: stdMat,
        dayIntensity,
        nightIntensity,
      });
      this.applyArchitecture3DTexture(stdMat, "curtain_glass");
      return;
    }

    // 16. 渋谷スクランブルスクエア 東棟超高層ファサード実写ストリートビューテクスチャ
    const isScrambleSquareFacade = matName.includes("ShibuyaScrambleSquareFacade");
    if (isScrambleSquareFacade) {
      this.assignSharedGlbMap(stdMat, "scrambleSquare");
      stdMat.emissiveMap = stdMat.map;
      stdMat.emissive = new THREE.Color(0xffffff);
      const dayIntensity = 0.1;
      const nightIntensity = 1.25;
      stdMat.emissiveIntensity = this.isNightActive ? nightIntensity : dayIntensity;
      stdMat.roughness = 0.12;
      stdMat.metalness = 0.45;
      this.shibuyaStreamEmissiveEntries.push({
        material: stdMat,
        dayIntensity,
        nightIntensity,
      });
      this.applyArchitecture3DTexture(stdMat, "curtain_glass");
      return;
    }

    // 17. 渋谷ストリーム 水流（Stream）千鳥ルーバーファサード実写ストリートビューテクスチャ
    const isStreamFacade = matName.includes("ShibuyaStreamFacade");
    if (isStreamFacade) {
      this.assignSharedGlbMap(stdMat, "stream");
      stdMat.emissiveMap = stdMat.map;
      stdMat.emissive = new THREE.Color(0xffffff);
      const dayIntensity = 0.06;
      const nightIntensity = 0.72;
      stdMat.emissiveIntensity = this.isNightActive ? nightIntensity : dayIntensity;
      stdMat.roughness = 0.24;
      stdMat.metalness = 0.32;
      this.shibuyaStreamEmissiveEntries.push({
        material: stdMat,
        dayIntensity,
        nightIntensity,
      });
      this.applyArchitecture3DTexture(stdMat, "curtain_glass");
      return;
    }

    // 18. MIYASHITA PARK 商業ファサード＆渋谷横丁実写ストリートビューテクスチャ
    const isMiyashitaParkFacade = matName.includes("ShibuyaMiyashitaParkFacade");
    if (isMiyashitaParkFacade) {
      this.assignSharedGlbMap(stdMat, "miyashitaPark");
      stdMat.emissiveMap = stdMat.map;
      stdMat.emissive = new THREE.Color(0xffffff);
      const dayIntensity = 0.22;
      const nightIntensity = 1.35;
      stdMat.emissiveIntensity = this.isNightActive ? nightIntensity : dayIntensity;
      stdMat.roughness = 0.32;
      stdMat.metalness = 0.25;
      this.shibuyaStreamEmissiveEntries.push({
        material: stdMat,
        dayIntensity,
        nightIntensity,
      });
      this.applyArchitecture3DTexture(stdMat, "retail_storefront");
      return;
    }

    // 19. 明治通り・国道246号 沿道商業ビル（コンビニ・ドラッグストア・飲食店）実写ストリートビューテクスチャ
    const isCommercialFacade = matName.includes("ShibuyaCommercialFacade");
    if (isCommercialFacade) {
      this.assignSharedGlbMap(stdMat, "commercialFacade");
      stdMat.emissiveMap = stdMat.map;
      stdMat.emissive = new THREE.Color(0xffffff);
      const dayIntensity = 0.25;
      const nightIntensity = 1.45;
      stdMat.emissiveIntensity = this.isNightActive ? nightIntensity : dayIntensity;
      stdMat.roughness = 0.38;
      stdMat.metalness = 0.18;
      this.shibuyaStreamEmissiveEntries.push({
        material: stdMat,
        dayIntensity,
        nightIntensity,
      });
      this.applyArchitecture3DTexture(stdMat, "retail_storefront");
      return;
    }

    // 20. 渋谷スクランブルスクエア 屋上ヘリポート着陸帯（緑色着陸パッド、道路標識ではない）
    const isHeliportGreenPad = matName.includes("HeliportGreenPad");
    if (isHeliportGreenPad) {
      stdMat.color = new THREE.Color(0x065f46);
      stdMat.roughness = 0.55;
      stdMat.metalness = 0.08;
      this.applyArchitecture3DTexture(stdMat, "white_granite");
      return;
    }

    // 21. JR跨道グリーンスチール鉄道橋
    const isJrGreenSteel = matName.includes("JRGreenSteel");
    if (isJrGreenSteel) {
      stdMat.color = new THREE.Color(0x0f5132);
      stdMat.roughness = 0.45;
      stdMat.metalness = 0.75;
      this.applyArchitecture3DTexture(stdMat, "anodized_metal");
      return;
    }

    // 22. MAGNET by SHIBUYA109（旧109MEN'S）ガラスカーテンウォール＆渋谷駅前大型LEDビジョン実写ストリートビューテクスチャ
    const isMagnetFacade = matName.includes("ShibuyaMagnetFacade");
    if (isMagnetFacade) {
      this.assignSharedGlbMap(stdMat, "magnet");
      stdMat.emissiveMap = stdMat.map;
      stdMat.emissive = new THREE.Color(0xffffff);
      const dayIntensity = 0.28;
      const nightIntensity = 1.05;
      stdMat.emissiveIntensity = this.isNightActive ? nightIntensity : dayIntensity;
      stdMat.roughness = 0.16;
      stdMat.metalness = 0.38;
      this.shibuyaStreamEmissiveEntries.push({
        material: stdMat,
        dayIntensity,
        nightIntensity,
      });
      this.applyArchitecture3DTexture(stdMat, "curtain_glass");
      return;
    }

    // 23. 渋谷マークシティ（イースト棟95.6m・ウエスト棟85m・空中回廊コンコース）アルミルーバー＆連窓実写ストリートビューテクスチャ
    const isMarkCityFacade = matName.includes("ShibuyaMarkCityFacade");
    if (isMarkCityFacade) {
      this.assignSharedGlbMap(stdMat, "markCity");
      stdMat.emissiveMap = stdMat.map;
      stdMat.emissive = new THREE.Color(0xffffff);
      const dayIntensity = 0.12;
      const nightIntensity = 0.52;
      stdMat.emissiveIntensity = this.isNightActive ? nightIntensity : dayIntensity;
      stdMat.roughness = 0.22;
      stdMat.metalness = 0.32;
      this.shibuyaStreamEmissiveEntries.push({
        material: stdMat,
        dayIntensity,
        nightIntensity,
      });
      this.applyArchitecture3DTexture(stdMat, "anodized_metal");
      return;
    }

    // 24. 渋谷東映プラザ / ビックカメラ渋谷東口店（宮益坂下）大看板＆商業ファサード実写ストリートビューテクスチャ
    const isToeiBicFacade = matName.includes("ShibuyaToeiBicFacade");
    if (isToeiBicFacade) {
      this.assignSharedGlbMap(stdMat, "toeiBic");
      stdMat.emissiveMap = stdMat.map;
      stdMat.emissive = new THREE.Color(0xffffff);
      const dayIntensity = 0.32;
      const nightIntensity = 1.05;
      stdMat.emissiveIntensity = this.isNightActive ? nightIntensity : dayIntensity;
      stdMat.roughness = 0.28;
      stdMat.metalness = 0.2;
      this.shibuyaStreamEmissiveEntries.push({
        material: stdMat,
        dayIntensity,
        nightIntensity,
      });
      this.applyArchitecture3DTexture(stdMat, "retail_storefront");
      return;
    }

    // 25. 道玄坂・宮益坂 沿道商業ビル（飲食店・ドラッグストア・雑居ビル）実写ストリートビューテクスチャ
    const isDogenzakaCommercialFacade = matName.includes("ShibuyaDogenzakaCommercialFacade");
    if (isDogenzakaCommercialFacade) {
      this.assignSharedGlbMap(stdMat, "dogenzakaCommercial");
      stdMat.emissiveMap = stdMat.map;
      stdMat.emissive = new THREE.Color(0xffffff);
      const dayIntensity = 0.28;
      const nightIntensity = 0.62;
      stdMat.emissiveIntensity = this.isNightActive ? nightIntensity : dayIntensity;
      stdMat.roughness = 0.36;
      stdMat.metalness = 0.18;
      this.shibuyaStreamEmissiveEntries.push({
        material: stdMat,
        dayIntensity,
        nightIntensity,
      });
      this.applyArchitecture3DTexture(stdMat, "retail_storefront");
      return;
    }

    // 25b. 忠犬ハチ公ブロンズ像＆ニュートラル花崗岩台座
    const isHachikoBronze = matName.includes("HachikoBronze");
    if (isHachikoBronze) {
      stdMat.color = new THREE.Color(0x8f6f47);
      stdMat.emissive = new THREE.Color(0x2d1f0e);
      const dayIntensity = 0.24;
      const nightIntensity = 0.42;
      stdMat.emissiveIntensity = this.isNightActive ? nightIntensity : dayIntensity;
      stdMat.roughness = 0.42;
      stdMat.metalness = 0.56;
      this.shibuyaStreamEmissiveEntries.push({
        material: stdMat,
        dayIntensity,
        nightIntensity,
      });
      return;
    }
    const isHachikoGranite = matName.includes("HachikoGranite");
    if (isHachikoGranite) {
      stdMat.color = new THREE.Color(0xc2bfb8);
      stdMat.roughness = 0.68;
      stdMat.metalness = 0.04;
      this.applyArchitecture3DTexture(stdMat, "white_granite");
      return;
    }

    // 26. セルリアンタワー（Cerulean Tower）外観カーテンウォール・ホテル基壇＆屋上ヘリポート
    const isCeruleanMat = matName.includes("Cerulean");
    if (isCeruleanMat) {
      if (matName.includes("Helipad")) {
        stdMat.color = new THREE.Color(0x065f46);
        stdMat.roughness = 0.52;
        stdMat.metalness = 0.12;
        this.applyArchitecture3DTexture(stdMat, "white_granite");
      } else {
        stdMat.roughness = 0.18;
        stdMat.metalness = 0.38;
        this.applyArchitecture3DTexture(stdMat, "curtain_glass");
      }
      return;
    }

    // 27. 渋谷PARCO（Shibuya PARCO）外観カーテンウォール・立体街路スパイラル＆屋上庭園
    const isParcoMat = matName.includes("Parco");
    if (isParcoMat) {
      if (matName.includes("Roof") || matName.includes("Garden")) {
        stdMat.roughness = 0.82;
        stdMat.metalness = 0.05;
        this.applyArchitecture3DTexture(stdMat, "white_granite");
      } else {
        stdMat.roughness = 0.25;
        stdMat.metalness = 0.32;
        this.applyArchitecture3DTexture(stdMat, "retail_storefront");
      }
      return;
    }

    // 28. 渋谷センター街 入口アーチ看板・ハンギングフラッグバナー（GLB UV flipY=false 用 CanvasTexture）
    const isCenterGaiMat = matName.includes("CenterGai");
    if (isCenterGaiMat) {
      const isBannerMat = matName.includes("Banner");
      if (isBannerMat) {
        const bannerTex = this.createCenterGaiBannerCanvasTexture(false);
        const hasBannerTex = bannerTex !== null;
        if (hasBannerTex && bannerTex) {
          stdMat.map = bannerTex;
          stdMat.emissiveMap = bannerTex;
        }
        stdMat.color = new THREE.Color(0xffffff);
        stdMat.emissive = new THREE.Color(hasBannerTex ? 0xffffff : 0x1d4ed8);
        const dayIntensity = 0.18;
        const nightIntensity = 0.65;
        stdMat.emissiveIntensity = this.isNightActive ? nightIntensity : dayIntensity;
        stdMat.roughness = 0.48;
        stdMat.metalness = 0.05;
        this.shibuyaStreamEmissiveEntries.push({
          material: stdMat,
          dayIntensity,
          nightIntensity,
        });
        stdMat.needsUpdate = true;
        return;
      }

      if (matName.includes("Sign") || matName.includes("Arch")) {
        const signTex = this.createCenterGaiArchCanvasTexture(false);
        const hasSignTex = signTex !== null;
        if (hasSignTex && signTex) {
          stdMat.map = signTex;
          stdMat.emissiveMap = signTex;
        }
        stdMat.color = new THREE.Color(0xffffff);
        stdMat.emissive = new THREE.Color(hasSignTex ? 0xffffff : 0x1e3a8a);
        const dayIntensity = 0.25;
        const nightIntensity = 0.85;
        stdMat.emissiveIntensity = this.isNightActive ? nightIntensity : dayIntensity;
        stdMat.roughness = 0.25;
        stdMat.metalness = 0.08;
        this.shibuyaStreamEmissiveEntries.push({
          material: stdMat,
          dayIntensity,
          nightIntensity,
        });
        stdMat.needsUpdate = true;
        return;
      }
      this.applyArchitecture3DTexture(stdMat, "anodized_metal");
      return;
    }

    this.applyArchitecture3DTexture(stdMat, "anodized_metal");
  }

  private loadGlbShibuyaStreamModel(): Promise<void> {
    const isBrowser = typeof window !== "undefined";
    if (!isBrowser) {
      return Promise.resolve();
    }
    const isAlreadyLoaded = this.glbShibuyaStreamGroup !== null;
    if (isAlreadyLoaded) {
      return Promise.resolve();
    }
    const hasInflightPromise = this.shibuyaStreamGlbLoadingPromise !== null;
    if (hasInflightPromise && this.shibuyaStreamGlbLoadingPromise) {
      return this.shibuyaStreamGlbLoadingPromise;
    }

    const config = assetManager.getModelConfig("shibuya_stream");
    const rawPath = config?.path ?? "/models/shibuya_stream.glb";
    const modelPath = assetManager.resolveAssetUrl(rawPath);
    const loader = createGltfLoader();

    const loadPromise = new Promise<void>((resolve) => {
      loader.load(
        modelPath,
        async (gltf) => {
          try {
            const glbModel = gltf.scene;
            const hasLoadedScene = Boolean(glbModel);
            if (!hasLoadedScene) {
              return;
            }

            const offsetX = config?.offset[0] ?? -750.0;
            const offsetY = config?.offset[1] ?? 0.0;
            const offsetZ = config?.offset[2] ?? 527.6;
            glbModel.position.set(offsetX, offsetY, offsetZ);
            glbModel.userData.basePositionY = offsetY;
            glbModel.userData.baseScaleY = 1;
            // 非鏡像 1:1 座標投影 (+X=東, -Z=北) へ Blender 出力を直接整合させるため回転 0 で配置
            glbModel.rotation.y = 0;

            glbModel.traverse((child) => {
              const isMesh = (child as THREE.Mesh).isMesh;
              if (!isMesh) {
                return;
              }
              const mesh = child as THREE.Mesh;
              mesh.castShadow = true;
              mesh.receiveShadow = true;

              const isMaterialArray = Array.isArray(mesh.material);
              if (isMaterialArray) {
                const matList = mesh.material as THREE.Material[];
                for (let i = 0; i < matList.length; i++) {
                  this.applyShibuyaStreamGlbMaterial3DTexture(matList[i], mesh.name);
                }
              } else {
                this.applyShibuyaStreamGlbMaterial3DTexture(
                  mesh.material as THREE.Material,
                  mesh.name,
                );
              }
            });

            this.glbShibuyaStreamGroup = glbModel;
            this.group.add(glbModel);
            this.registerObjectInChunk(glbModel, "shibuya-core");

            const isShibuyaInactiveInitially = !this.hasActiveShibuyaChunk();
            glbModel.visible = !isShibuyaInactiveInitially;
            this.setShibuyaGlbOverlappingProceduralVisible(isShibuyaInactiveInitially);

            const hasValidLastFocus = !Number.isNaN(this.lastCulledFocusPos.x);
            if (hasValidLastFocus) {
              const prevFocus = this.lastCulledFocusPos.clone();
              this.updateDistanceCulling(prevFocus, 380, true);
            }

            if (this.deferGlbLoads) {
              // 視覚表示を先行させ、重い Trimesh スライス生成は次フレームへ分割して地区横断ヒッチを防ぐ
              await yieldToMainThread();
              const wasEvictedDuringYield =
                this.isDisposed || this.glbShibuyaStreamGroup !== glbModel;
              if (wasEvictedDuringYield) {
                return;
              }
            }

            const isShibuyaInactive = !this.hasActiveShibuyaChunk();
            glbModel.visible = !isShibuyaInactive;
            this.setShibuyaGlbOverlappingProceduralVisible(isShibuyaInactive);
            this.attachShibuyaStreamGlbColliders(glbModel, !isShibuyaInactive);
          } finally {
            this.shibuyaStreamGlbLoadingPromise = null;
            resolve();
          }
        },
        undefined,
        (error) => {
          console.warn("Notice: Using procedural Shibuya Stream model (GLB load skipped):", error);
          this.shibuyaStreamGlbLoadingPromise = null;
          resolve();
        },
      );
    });
    this.shibuyaStreamGlbLoadingPromise = loadPromise;
    return loadPromise;
  }

  private loadGlbShibuyaPlateauModel(): Promise<void> {
    return this.loadGlbPlateauDistrict("shibuya");
  }

  private getOrCreatePlateauRuntime(spec: PlateauDistrictSpec): PlateauDistrictRuntime {
    let runtime = this.plateauDistrictRuntimes.get(spec.districtId);
    if (!runtime) {
      runtime = {
        spec,
        group: null,
        tileMeshes: [],
        loadingPromise: null,
        colliders: [],
        body: null,
      };
      this.plateauDistrictRuntimes.set(spec.districtId, runtime);
    }
    return runtime;
  }

  private hasActivePlateauDistrictChunk(spec: PlateauDistrictSpec): boolean {
    for (let i = 0; i < spec.chunkIds.length; i += 1) {
      if (!this.unloadedChunkIds.has(spec.chunkIds[i])) {
        return true;
      }
    }
    return false;
  }

  private setTokyoPlateauOverlappingProceduralVisible(
    showProcedural: boolean,
    bounds: PlateauDistrictSpec["coverageBounds"],
  ): void {
    const tokyoRuntime = this.plateauDistrictRuntimes.get("tokyo");
    const hasTokyoColliders = (tokyoRuntime?.colliders.length ?? 0) > 0;
    const enableProceduralColliders = showProcedural || !hasTokyoColliders;
    const isPermanentlyHidden = !showProcedural;

    this.groundFloorSystem.setDistrictSuppression("tokyo", showProcedural ? null : bounds);
    this.rooftopPropsSystem.setDistrictSuppression("tokyo", showProcedural ? null : bounds);

    for (let i = 0; i < this.plateauBuildingGroups.length; i += 1) {
      const bGroup = this.plateauBuildingGroups[i];
      const px = bGroup.position.x;
      const pz = bGroup.position.z;
      const isInsideTokyoBounds =
        px >= bounds.minX && px <= bounds.maxX && pz >= bounds.minZ && pz <= bounds.maxZ;
      if (!isInsideTokyoBounds) {
        continue;
      }
      bGroup.userData.permanentlyHiddenByGlb = isPermanentlyHidden;
      bGroup.visible = showProcedural;
      const col = bGroup.userData.physicsCollider as RAPIER.Collider | undefined;
      if (col && typeof col.setEnabled === "function") {
        col.setEnabled(enableProceduralColliders);
      }
    }
  }

  private parsePlateauGlbTileMeshes(glbModel: THREE.Group): THREE.Mesh[] {
    const tileMeshes: THREE.Mesh[] = [];
    const detailedTileMeshes: THREE.Mesh[] = [];
    const midTileMap = new Map<string, THREE.Object3D>();
    const proxyTileMap = new Map<string, THREE.Mesh>();

    glbModel.traverse((child) => {
      const isMesh = (child as THREE.Mesh).isMesh;
      if (!isMesh) {
        if ((child.name || "").startsWith("PlateauMidTile_")) {
          child.visible = false;
          child.userData.isPlateauMid = true;
          const tileId = child.name.replace("PlateauMidTile_", "");
          midTileMap.set(tileId, child);
        }
        return;
      }
      const mesh = child as THREE.Mesh;
      const meshName = mesh.name || "";
      const parentName = mesh.parent?.name || "";
      const isProxy =
        meshName.startsWith("PlateauProxyTile_") || parentName.startsWith("PlateauProxyTile_");
      const isMid =
        meshName.startsWith("PlateauMidTile_") || parentName.startsWith("PlateauMidTile_");

      if (isProxy) {
        mesh.castShadow = false;
        mesh.receiveShadow = false;
        mesh.visible = false;
        mesh.userData.isPlateauProxy = true;
        const rawProxyName = parentName.startsWith("PlateauProxyTile_") ? parentName : meshName;
        const tileId = rawProxyName.replace("PlateauProxyTile_", "");
        proxyTileMap.set(tileId, mesh);

        const isMaterialArray = Array.isArray(mesh.material);
        if (isMaterialArray) {
          const matList = mesh.material as THREE.Material[];
          for (let i = 0; i < matList.length; i++) {
            this.applyShibuyaPlateauGlbMaterial3DTexture(matList[i]);
          }
        } else {
          this.applyShibuyaPlateauGlbMaterial3DTexture(mesh.material as THREE.Material);
        }
        return;
      }

      if (isMid) {
        mesh.castShadow = false;
        mesh.receiveShadow = true;
        mesh.userData.isPlateauMid = true;
        const isGroupedMid = parentName.startsWith("PlateauMidTile_");
        if (isGroupedMid && mesh.parent) {
          mesh.visible = true;
          mesh.parent.visible = false;
          const tileId = parentName.replace("PlateauMidTile_", "");
          midTileMap.set(tileId, mesh.parent);
        } else {
          mesh.visible = false;
          const tileId = meshName.replace("PlateauMidTile_", "");
          midTileMap.set(tileId, mesh);
        }

        const isMaterialArray = Array.isArray(mesh.material);
        if (isMaterialArray) {
          const matList = mesh.material as THREE.Material[];
          for (let i = 0; i < matList.length; i++) {
            this.applyShibuyaPlateauGlbMaterial3DTexture(matList[i]);
          }
        } else {
          this.applyShibuyaPlateauGlbMaterial3DTexture(mesh.material as THREE.Material);
        }
        return;
      }

      mesh.castShadow = true;
      mesh.receiveShadow = true;
      mesh.userData.initialCastShadow = true;
      mesh.userData.isLargeStructure = true;
      mesh.userData.maxLodDrawDistance = 800;

      const tileBounds = new THREE.Box3().setFromObject(mesh);
      mesh.userData.cullingBounds = tileBounds;

      const isMaterialArray = Array.isArray(mesh.material);
      if (isMaterialArray) {
        const matList = mesh.material as THREE.Material[];
        for (let i = 0; i < matList.length; i++) {
          this.applyShibuyaPlateauGlbMaterial3DTexture(matList[i]);
        }
      } else {
        this.applyShibuyaPlateauGlbMaterial3DTexture(mesh.material as THREE.Material);
      }
      detailedTileMeshes.push(mesh);
    });

    const assignedMidTileIds = new Set<string>();
    const assignedProxyTileIds = new Set<string>();
    const tileBoundsCache = new Map<string, THREE.Box3>();
    for (let i = 0; i < detailedTileMeshes.length; i++) {
      const tileMesh = detailedTileMeshes[i];
      const parentTileName = tileMesh.parent?.name || "";
      const isGroupedUnderTileNode = parentTileName.startsWith("PlateauTile_");
      const rawTileName = isGroupedUnderTileNode ? parentTileName : tileMesh.name || "";
      const strippedName = rawTileName
        .replace(/^PlateauTile_/, "")
        .replace(/^ShibuyaPlateauTileMesh_/, "");
      const tileId =
        !isGroupedUnderTileNode && (tileMesh.name || "").startsWith("ShibuyaPlateauTileMesh_")
          ? strippedName.replace(/_\d+$/, "")
          : strippedName;

      if (isGroupedUnderTileNode && tileMesh.parent) {
        let sharedBounds = tileBoundsCache.get(tileId);
        if (!sharedBounds) {
          tileMesh.parent.updateMatrixWorld(true);
          sharedBounds = new THREE.Box3().setFromObject(tileMesh.parent);
          tileBoundsCache.set(tileId, sharedBounds);
        }
        // Why userData.cullingBounds も同一の共有バウンディングボックスへ統一するか:
        // マルチマテリアルで分割された同一タイルのサブメッシュ同士で距離判定がズレると、
        // 一部の材質だけ先に LOD1/LOD2 空ジオメトリへ切り替わりビル外壁やガラス面が部分消失するのを防ぐため。
        tileMesh.userData.cullingBounds = sharedBounds;
        this.cullingBoundsCache.set(tileMesh, sharedBounds);
      }

      tileMesh.userData.detailedGeometry = tileMesh.geometry;
      tileMesh.userData.detailedMaterial = tileMesh.material;

      const midNode = midTileMap.get(tileId);
      if (midNode) {
        const isPrimaryMidCarrier = !assignedMidTileIds.has(tileId);
        assignedMidTileIds.add(tileId);
        const isSingleMidMesh = (midNode as THREE.Mesh).isMesh === true;
        if (isSingleMidMesh) {
          const midMesh = midNode as THREE.Mesh;
          tileMesh.userData.midMesh = midMesh;
          tileMesh.userData.isSecondaryMidCarrier = !isPrimaryMidCarrier;
          tileMesh.userData.midGeometry = isPrimaryMidCarrier
            ? midMesh.geometry
            : new THREE.BufferGeometry();
          tileMesh.userData.midMaterial = midMesh.material;
        } else {
          // マルチマテリアル LOD1（512px Glass/Commercial/Alley + 256px Roof）グループ制御
          tileMesh.userData.midGroup = midNode;
          tileMesh.userData.isSecondaryMidCarrier = !isPrimaryMidCarrier;
        }
      }

      const proxyMesh = proxyTileMap.get(tileId);
      if (proxyMesh) {
        const isPrimaryProxyCarrier = !assignedProxyTileIds.has(tileId);
        assignedProxyTileIds.add(tileId);
        tileMesh.userData.proxyMesh = proxyMesh;
        tileMesh.userData.isSecondaryProxyCarrier = !isPrimaryProxyCarrier;
        tileMesh.userData.proxyGeometry = isPrimaryProxyCarrier
          ? proxyMesh.geometry
          : new THREE.BufferGeometry();
        tileMesh.userData.proxyMaterial = proxyMesh.material;
      } else {
        this.ensurePlateauTileProxy(tileMesh);
      }
      tileMeshes.push(tileMesh);
    }

    return tileMeshes;
  }

  public loadGlbPlateauDistrict(districtId: DriveAreaId): Promise<void> {
    const isBrowser = typeof window !== "undefined";
    if (!isBrowser) {
      return Promise.resolve();
    }
    const spec = PLATEAU_DISTRICT_SPEC_MAP.get(districtId);
    if (!spec) {
      return Promise.resolve();
    }
    const runtime = this.getOrCreatePlateauRuntime(spec);
    if (runtime.group !== null) {
      return Promise.resolve();
    }
    if (districtId === "shibuya" && this.glbShibuyaPlateauGroup !== null) {
      return Promise.resolve();
    }
    if (runtime.loadingPromise) {
      return runtime.loadingPromise;
    }

    const config = assetManager.getModelConfig(spec.assetId);
    const rawPath = config?.path ?? spec.defaultPath;
    const modelPath = assetManager.resolveAssetUrl(rawPath);
    const loader = createGltfLoader();
    const loadPromise = new Promise<void>((resolve) => {
      loader.load(
        modelPath,
        async (gltf) => {
          try {
            const glbModel = gltf.scene;
            const hasLoadedScene = Boolean(glbModel);
            if (!hasLoadedScene) {
              return;
            }

            const offsetX = config?.offset[0] ?? 0.0;
            const offsetY = config?.offset[1] ?? 0.0;
            const offsetZ = config?.offset[2] ?? 0.0;
            glbModel.position.set(offsetX, offsetY, offsetZ);
            glbModel.userData.basePositionY = offsetY;
            glbModel.userData.baseScaleY = 1;
            glbModel.userData.isLargeStructure = true;
            glbModel.userData.isPlateauDistrictGroup = true;
            glbModel.userData.plateauDistrictId = districtId;
            glbModel.userData.maxLodDrawDistance = 800;

            const tileMeshes = this.parsePlateauGlbTileMeshes(glbModel);
            this.rooftopPropsSystem.attachPlateauGlbRooftopProps(districtId, glbModel);
            runtime.group = glbModel;
            runtime.tileMeshes = tileMeshes;

            if (districtId === "shibuya") {
              this.glbShibuyaPlateauGroup = glbModel;
              this.plateauTileMeshes = tileMeshes;
            }

            this.group.add(glbModel);
            this.registerObjectInChunk(glbModel, spec.primaryChunkId);

            const isDistrictActiveInitially = this.hasActivePlateauDistrictChunk(spec);
            glbModel.visible = isDistrictActiveInitially;

            if (spec.isTokyoCore && isDistrictActiveInitially) {
              this.setTokyoPlateauOverlappingProceduralVisible(false, spec.coverageBounds);
            }
            if (spec.isOuterDistrict && this.greaterTokyoExpansion) {
              this.greaterTokyoExpansion.setPlateauCoverageSuppression(
                districtId,
                isDistrictActiveInitially ? spec.coverageBounds : null,
              );
              this.rooftopPropsSystem.setDistrictSuppression(
                districtId,
                isDistrictActiveInitially ? spec.coverageBounds : null,
              );
            }

            const hasValidLastFocus = !Number.isNaN(this.lastCulledFocusPos.x);
            if (hasValidLastFocus) {
              const prevFocus = this.lastCulledFocusPos.clone();
              this.updateDistanceCulling(prevFocus, 380, true);
            }

            if (this.deferGlbLoads) {
              // 視覚メッシュを先にフレームへ渡し、重い Trimesh コライダー生成を次フレームへ分割する
              await yieldToMainThread();
              const wasEvictedDuringYield = this.isDisposed || runtime.group !== glbModel;
              if (wasEvictedDuringYield) {
                return;
              }
            }

            const isDistrictActive = this.hasActivePlateauDistrictChunk(spec);
            glbModel.visible = isDistrictActive;
            if (spec.isTokyoCore) {
              this.setTokyoPlateauOverlappingProceduralVisible(
                !isDistrictActive,
                spec.coverageBounds,
              );
            }
            if (spec.isOuterDistrict && this.greaterTokyoExpansion) {
              this.greaterTokyoExpansion.setPlateauCoverageSuppression(
                districtId,
                isDistrictActive ? spec.coverageBounds : null,
              );
              this.rooftopPropsSystem.setDistrictSuppression(
                districtId,
                isDistrictActive ? spec.coverageBounds : null,
              );
            }

            if (districtId === "shibuya") {
              this.attachShibuyaPlateauGlbColliders(glbModel, isDistrictActive);
            } else {
              this.disposeGlbColliderBundle(runtime.colliders, runtime.body);
              runtime.body = null;
              const bundle = this.buildPlateauColliderBundle(
                glbModel,
                districtId,
                isDistrictActive,
              );
              runtime.body = bundle.body;
              runtime.colliders.push(...bundle.colliders);
              this.notifyObstacleCollidersChanged();
            }
          } finally {
            runtime.loadingPromise = null;
            resolve();
          }
        },
        undefined,
        (error) => {
          console.warn(`Notice: Plateau ${districtId} buildings GLB load skipped:`, error);
          runtime.loadingPromise = null;
          resolve();
        },
      );
    });

    runtime.loadingPromise = loadPromise;
    return loadPromise;
  }

  private evictPlateauDistrict(spec: PlateauDistrictSpec): void {
    const runtime = this.plateauDistrictRuntimes.get(spec.districtId);
    const group =
      runtime?.group ?? (spec.districtId === "shibuya" ? this.glbShibuyaPlateauGroup : null);
    if (!group) {
      return;
    }

    this.disposeGlbHierarchy(group);
    this.group.remove(group);
    const list = this.chunkObjectsMap.get(spec.primaryChunkId);
    if (list) {
      const idx = list.indexOf(group);
      if (idx !== -1) {
        list.splice(idx, 1);
      }
    }
    this.objectToChunkId.delete(group);
    this.cullingBoundsCache.delete(group);

    if (runtime) {
      runtime.group = null;
      runtime.tileMeshes = [];
      if (spec.districtId !== "shibuya") {
        this.disposeGlbColliderBundle(runtime.colliders, runtime.body);
      } else {
        runtime.colliders = [];
      }
      runtime.body = null;
    }

    if (spec.districtId === "shibuya") {
      this.glbShibuyaPlateauGroup = null;
      this.plateauTileMeshes = [];
      this.disposeGlbColliderBundle(this.shibuyaPlateauGlbColliders, this.shibuyaPlateauGlbBody);
      this.shibuyaPlateauGlbBody = null;
    }

    if (spec.isTokyoCore) {
      this.setTokyoPlateauOverlappingProceduralVisible(true, spec.coverageBounds);
    }
    if (spec.isOuterDistrict && this.greaterTokyoExpansion) {
      this.greaterTokyoExpansion.setPlateauCoverageSuppression(spec.districtId, null);
      this.rooftopPropsSystem.setDistrictSuppression(spec.districtId, null);
    }
    this.rooftopPropsSystem.removePlateauGlbRooftopProps(spec.districtId);
    this.notifyObstacleCollidersChanged();
  }

  private updatePlateauTileMeshesLod(
    tileMeshes: ReadonlyArray<THREE.Mesh>,
    isDistrictLoaded: boolean,
    focusPosition: THREE.Vector3,
    maxDrawDistance: number,
  ): {
    visibleCount: number;
    lod0HighCount: number;
    lod1MediumCount: number;
    lod2LowCount: number;
    culledByDistanceCount: number;
    simplifiedSubMeshCount: number;
  } {
    let visibleCount = 0;
    let lod0HighCount = 0;
    let lod1MediumCount = 0;
    let lod2LowCount = 0;
    let culledByDistanceCount = 0;
    let simplifiedSubMeshCount = 0;

    for (let i = 0; i < tileMeshes.length; i++) {
      const tileMesh = tileMeshes[i];
      if (!isDistrictLoaded) {
        tileMesh.visible = false;
        tileMesh.userData.appliedLodTier = "culled";
        tileMesh.userData.isMidLodActive = false;
        tileMesh.userData.isProxyActive = false;
        if (tileMesh.userData.midGroup) {
          tileMesh.userData.midGroup.visible = false;
        }
        if (tileMesh.userData.midMesh) {
          tileMesh.userData.midMesh.visible = false;
        }
        if (tileMesh.userData.proxyMesh) {
          tileMesh.userData.proxyMesh.visible = false;
        }
        culledByDistanceCount += 1;
        continue;
      }

      const tileBounds =
        (tileMesh.userData.cullingBounds as THREE.Box3) ?? this.getOrComputeBounds(tileMesh);
      const dist = tileBounds.distanceToPoint(focusPosition);
      const tileMaxDist = Math.min(maxDrawDistance * 2.2, 800);
      if (dist > tileMaxDist) {
        tileMesh.visible = false;
        tileMesh.userData.appliedLodTier = "culled";
        tileMesh.userData.isMidLodActive = false;
        tileMesh.userData.isProxyActive = false;
        if (tileMesh.userData.midGroup) {
          tileMesh.userData.midGroup.visible = false;
        }
        if (tileMesh.userData.midMesh) {
          tileMesh.userData.midMesh.visible = false;
        }
        if (tileMesh.userData.proxyMesh) {
          tileMesh.userData.proxyMesh.visible = false;
        }
        culledByDistanceCount += 1;
        continue;
      }

      tileMesh.visible = true;
      visibleCount += 1;
      const tileTier: "high" | "medium" | "low" =
        dist <= 135 ? "high" : dist <= 235 ? "medium" : "low";
      tileMesh.userData.appliedLodTier = tileTier;

      this.ensurePlateauTileProxy(tileMesh);

      if (tileTier === "high") {
        lod0HighCount += 1;
        tileMesh.castShadow = true;
        if (
          tileMesh.userData.detailedGeometry &&
          tileMesh.geometry !== tileMesh.userData.detailedGeometry
        ) {
          tileMesh.geometry = tileMesh.userData.detailedGeometry;
        }
        if (
          tileMesh.userData.detailedMaterial &&
          tileMesh.material !== tileMesh.userData.detailedMaterial
        ) {
          tileMesh.material = tileMesh.userData.detailedMaterial;
        }
        tileMesh.userData.isMidLodActive = false;
        tileMesh.userData.isProxyActive = false;
        if (tileMesh.userData.midGroup) {
          tileMesh.userData.midGroup.visible = false;
        }
        if (tileMesh.userData.midMesh) {
          tileMesh.userData.midMesh.visible = false;
        }
        if (tileMesh.userData.proxyMesh) {
          tileMesh.userData.proxyMesh.visible = false;
        }
      } else if (tileTier === "medium") {
        lod1MediumCount += 1;
        tileMesh.castShadow = false;
        const hasMidGroup = Boolean(tileMesh.userData.midGroup);
        const hasMidGeometry = Boolean(tileMesh.userData.midGeometry);
        if (hasMidGroup) {
          tileMesh.visible = false;
          tileMesh.userData.midGroup.visible = true;
          tileMesh.userData.isMidLodActive = true;
        } else if (hasMidGeometry) {
          if (tileMesh.userData.isSecondaryMidCarrier) {
            tileMesh.visible = false;
          }
          if (tileMesh.geometry !== tileMesh.userData.midGeometry) {
            tileMesh.geometry = tileMesh.userData.midGeometry;
          }
          if (
            tileMesh.userData.midMaterial &&
            tileMesh.material !== tileMesh.userData.midMaterial
          ) {
            tileMesh.material = tileMesh.userData.midMaterial;
          }
          tileMesh.userData.isMidLodActive = true;
        } else {
          if (
            tileMesh.userData.detailedGeometry &&
            tileMesh.geometry !== tileMesh.userData.detailedGeometry
          ) {
            tileMesh.geometry = tileMesh.userData.detailedGeometry;
          }
          if (
            tileMesh.userData.detailedMaterial &&
            tileMesh.material !== tileMesh.userData.detailedMaterial
          ) {
            tileMesh.material = tileMesh.userData.detailedMaterial;
          }
          tileMesh.userData.isMidLodActive = false;
        }
        tileMesh.userData.isProxyActive = false;
        if (tileMesh.userData.midMesh) {
          tileMesh.userData.midMesh.visible = false;
        }
        if (tileMesh.userData.proxyMesh) {
          tileMesh.userData.proxyMesh.visible = false;
        }
        simplifiedSubMeshCount += hasMidGroup || hasMidGeometry ? 3 : 1;
      } else {
        lod2LowCount += 1;
        tileMesh.castShadow = false;
        if (tileMesh.userData.midGroup) {
          tileMesh.userData.midGroup.visible = false;
        }
        if (tileMesh.userData.isSecondaryProxyCarrier) {
          tileMesh.visible = false;
        }
        if (
          tileMesh.userData.proxyGeometry &&
          tileMesh.geometry !== tileMesh.userData.proxyGeometry
        ) {
          tileMesh.geometry = tileMesh.userData.proxyGeometry;
        }
        if (
          tileMesh.userData.proxyMaterial &&
          tileMesh.material !== tileMesh.userData.proxyMaterial
        ) {
          tileMesh.material = tileMesh.userData.proxyMaterial;
        }
        tileMesh.userData.isMidLodActive = false;
        tileMesh.userData.isProxyActive = true;
        if (tileMesh.userData.midMesh) {
          tileMesh.userData.midMesh.visible = false;
        }
        if (tileMesh.userData.proxyMesh) {
          tileMesh.userData.proxyMesh.visible = false;
        }
        simplifiedSubMeshCount += 4;
      }
    }

    return {
      visibleCount,
      lod0HighCount,
      lod1MediumCount,
      lod2LowCount,
      culledByDistanceCount,
      simplifiedSubMeshCount,
    };
  }

  public applyShibuyaPlateauGlbMaterial3DTexture(mat: THREE.Material | null | undefined): void {
    const isStandardMat = Boolean(
      mat && (mat as THREE.MeshStandardMaterial).isMeshStandardMaterial,
    );
    if (!isStandardMat) {
      return;
    }
    const stdMat = mat as THREE.MeshStandardMaterial;
    const matName = stdMat.name || "";

    if (matName.includes("PlateauGlassTower")) {
      const tex = this.getSharedGlbTexture("plateauLod0Glass");
      const emissiveTex = this.getSharedGlbTexture("plateauLod0GlassEmissive");
      stdMat.color = new THREE.Color(0xffffff);
      stdMat.map = tex;
      stdMat.roughness = 0.2;
      stdMat.metalness = 0.48;
      const dayIntensity = 0.02;
      const nightIntensity = 1.15;
      stdMat.emissive = new THREE.Color(0xe6f1ff);
      stdMat.emissiveMap = emissiveTex;
      stdMat.emissiveIntensity = this.isNightActive ? nightIntensity : dayIntensity;
      this.shibuyaStreamEmissiveEntries.push({
        material: stdMat,
        dayIntensity,
        nightIntensity,
      });
      this.applyArchitecture3DTexture(stdMat, "curtain_glass");
      return;
    }

    if (matName.includes("PlateauCommercialFacade")) {
      const tex = this.getSharedGlbTexture("plateauLod0Commercial");
      const emissiveTex = this.getSharedGlbTexture("plateauLod0CommercialEmissive");
      stdMat.color = new THREE.Color(0xffffff);
      stdMat.map = tex;
      stdMat.roughness = 0.44;
      stdMat.metalness = 0.18;
      const dayIntensity = 0.02;
      const nightIntensity = 1.14;
      stdMat.emissive = new THREE.Color(0xfff2dc);
      stdMat.emissiveMap = emissiveTex;
      stdMat.emissiveIntensity = this.isNightActive ? nightIntensity : dayIntensity;
      this.shibuyaStreamEmissiveEntries.push({
        material: stdMat,
        dayIntensity,
        nightIntensity,
      });
      this.applyArchitecture3DTexture(stdMat, "retail_storefront");
      return;
    }

    if (matName.includes("PlateauStorefront")) {
      const tex = this.getSharedGlbTexture("plateauLod0Storefront");
      const emissiveTex = this.getSharedGlbTexture("plateauLod0StorefrontEmissive");
      stdMat.color = new THREE.Color(0xffffff);
      stdMat.map = tex;
      stdMat.roughness = 0.34;
      stdMat.metalness = 0.2;
      const dayIntensity = 0.04;
      const nightIntensity = 0.95;
      stdMat.emissive = new THREE.Color(0xfff0d4);
      stdMat.emissiveMap = emissiveTex;
      stdMat.emissiveIntensity = this.isNightActive ? nightIntensity : dayIntensity;
      this.shibuyaStreamEmissiveEntries.push({
        material: stdMat,
        dayIntensity,
        nightIntensity,
      });
      this.applyArchitecture3DTexture(stdMat, "retail_storefront");
      return;
    }

    if (matName.includes("PlateauAlleyCommercial")) {
      const tex = this.getSharedGlbTexture("plateauLod0Alley");
      const emissiveTex = this.getSharedGlbTexture("plateauLod0AlleyEmissive");
      stdMat.color = new THREE.Color(0xffffff);
      stdMat.map = tex;
      stdMat.roughness = 0.5;
      stdMat.metalness = 0.12;
      const dayIntensity = 0.02;
      const nightIntensity = 1.14;
      stdMat.emissive = new THREE.Color(0xfff0d4);
      stdMat.emissiveMap = emissiveTex;
      stdMat.emissiveIntensity = this.isNightActive ? nightIntensity : dayIntensity;
      this.shibuyaStreamEmissiveEntries.push({
        material: stdMat,
        dayIntensity,
        nightIntensity,
      });
      this.applyArchitecture3DTexture(stdMat, "stone_punched");
      return;
    }

    if (matName.includes("PlateauPitchedRoof")) {
      const tex = this.getSharedGlbTexture("plateauLod0PitchedRoof");
      stdMat.color = new THREE.Color(0xffffff);
      stdMat.map = tex;
      stdMat.roughness = 0.76;
      stdMat.metalness = 0.06;
      return;
    }

    if (matName.includes("PlateauMidGlass")) {
      const tex = this.getSharedGlbTexture("plateauLod1Glass");
      const emissiveTex = this.getSharedGlbTexture("plateauLod1GlassEmissive");
      stdMat.color = new THREE.Color(0xffffff);
      stdMat.vertexColors = true;
      stdMat.map = tex;
      stdMat.roughness = 0.28;
      stdMat.metalness = 0.38;
      const dayIntensity = 0.02;
      const nightIntensity = 1.18;
      stdMat.emissive = new THREE.Color(0xe6f1ff);
      stdMat.emissiveMap = emissiveTex;
      stdMat.emissiveIntensity = this.isNightActive ? nightIntensity : dayIntensity;
      this.shibuyaStreamEmissiveEntries.push({
        material: stdMat,
        dayIntensity,
        nightIntensity,
      });
      attachLodWindowEmissiveVariation(stdMat, this.sharedArchUniforms.uWindowLightFactor, 4);
      return;
    }

    if (matName.includes("PlateauMidCommercial") || matName.includes("PlateauMidLod")) {
      const tex = this.getSharedGlbTexture("plateauLod1Commercial");
      const emissiveTex = this.getSharedGlbTexture("plateauLod1CommercialEmissive");
      stdMat.color = new THREE.Color(0xffffff);
      stdMat.vertexColors = true;
      stdMat.map = tex;
      stdMat.roughness = 0.5;
      stdMat.metalness = 0.16;
      const dayIntensity = 0.02;
      const nightIntensity = 1.16;
      stdMat.emissive = new THREE.Color(0xfff2dc);
      stdMat.emissiveMap = emissiveTex;
      stdMat.emissiveIntensity = this.isNightActive ? nightIntensity : dayIntensity;
      this.shibuyaStreamEmissiveEntries.push({
        material: stdMat,
        dayIntensity,
        nightIntensity,
      });
      attachLodWindowEmissiveVariation(stdMat, this.sharedArchUniforms.uWindowLightFactor, 9);
      return;
    }

    if (matName.includes("PlateauMidAlley")) {
      const tex = this.getSharedGlbTexture("plateauLod1Alley");
      const emissiveTex = this.getSharedGlbTexture("plateauLod1AlleyEmissive");
      stdMat.color = new THREE.Color(0xffffff);
      stdMat.vertexColors = true;
      stdMat.map = tex;
      stdMat.roughness = 0.54;
      stdMat.metalness = 0.1;
      const dayIntensity = 0.02;
      const nightIntensity = 1.16;
      stdMat.emissive = new THREE.Color(0xfff0d4);
      stdMat.emissiveMap = emissiveTex;
      stdMat.emissiveIntensity = this.isNightActive ? nightIntensity : dayIntensity;
      this.shibuyaStreamEmissiveEntries.push({
        material: stdMat,
        dayIntensity,
        nightIntensity,
      });
      attachLodWindowEmissiveVariation(stdMat, this.sharedArchUniforms.uWindowLightFactor, 7);
      return;
    }

    if (matName.includes("PlateauMidRoof")) {
      const tex = this.getSharedGlbTexture("plateauLod1Roof");
      stdMat.color = new THREE.Color(0xffffff);
      stdMat.vertexColors = true;
      stdMat.map = tex;
      stdMat.roughness = 0.84;
      stdMat.metalness = 0.06;
      return;
    }

    if (matName.includes("PlateauLod2Proxy")) {
      const tex = this.getSharedGlbTexture("plateauLod2Proxy");
      const emissiveTex = this.getSharedGlbTexture("plateauLod2ProxyEmissive");
      stdMat.color = new THREE.Color(0xffffff);
      stdMat.vertexColors = true;
      stdMat.map = tex;
      stdMat.roughness = 0.68;
      stdMat.metalness = 0.14;
      const dayIntensity = 0.02;
      const nightIntensity = 1.16;
      stdMat.emissive = new THREE.Color(0xfff0d4);
      stdMat.emissiveMap = emissiveTex;
      stdMat.emissiveIntensity = this.isNightActive ? nightIntensity : dayIntensity;
      this.shibuyaStreamEmissiveEntries.push({
        material: stdMat,
        dayIntensity,
        nightIntensity,
      });
      attachLodWindowEmissiveVariation(stdMat, this.sharedArchUniforms.uWindowLightFactor, 4);
      return;
    }

    if (matName.includes("PlateauArchTrim")) {
      stdMat.color = new THREE.Color(0xa6acb4);
      stdMat.roughness = 0.4;
      stdMat.metalness = 0.26;
      this.applyArchitecture3DTexture(stdMat, "white_granite");
      return;
    }

    if (matName.includes("PlateauDarkFrame")) {
      stdMat.color = new THREE.Color(0x232832);
      stdMat.roughness = 0.36;
      stdMat.metalness = 0.52;
      this.applyArchitecture3DTexture(stdMat, "anodized_metal");
      return;
    }

    if (matName.includes("PlateauRooftop")) {
      const tex = this.getSharedGlbTexture("plateauLod0Roof");
      stdMat.color = new THREE.Color(0xffffff);
      stdMat.map = tex;
      stdMat.roughness = 0.82;
      stdMat.metalness = 0.08;
      this.applyArchitecture3DTexture(stdMat, "white_granite");
      return;
    }

    this.applyArchitecture3DTexture(stdMat, "anodized_metal");
  }

  /**
   * PLATEAU タイルメッシュに LOD2 軽量プロキシ表現（低ポリゴン・軽量マテリアル）を保証・付与する
   */
  public ensurePlateauTileProxy(tileMesh: THREE.Mesh): void {
    if (tileMesh.userData.proxyGeometry && tileMesh.userData.proxyMaterial) {
      return;
    }
    if (!tileMesh.userData.detailedGeometry) {
      tileMesh.userData.detailedGeometry = tileMesh.geometry;
    }
    if (!tileMesh.userData.detailedMaterial) {
      tileMesh.userData.detailedMaterial = tileMesh.material;
    }

    const bounds =
      (tileMesh.userData.cullingBounds as THREE.Box3) ?? this.getOrComputeBounds(tileMesh);
    const size = new THREE.Vector3();
    bounds.getSize(size);

    const proxyGeo = new THREE.BoxGeometry(
      Math.max(1, size.x),
      Math.max(1, size.y),
      Math.max(1, size.z),
    );
    const center = new THREE.Vector3();
    bounds.getCenter(center);
    const offset = center.clone().sub(tileMesh.position);
    proxyGeo.translate(offset.x, offset.y, offset.z);

    const proxyMat = shibuyaTextureManager.createPlateauLod2ProxyMaterial(this.isNightActive);
    if (proxyMat.map) {
      this.sharedTextures.add(proxyMat.map);
    }
    if (proxyMat.emissiveMap) {
      this.sharedTextures.add(proxyMat.emissiveMap);
    }
    this.shibuyaStreamEmissiveEntries.push({
      material: proxyMat,
      dayIntensity: 0.05,
      nightIntensity: 0.45,
    });

    tileMesh.userData.proxyGeometry = proxyGeo;
    tileMesh.userData.proxyMaterial = proxyMat;
  }

  private buildSurroundingSkyscrapers(world: RAPIER.World, rapier: typeof RAPIER): void {
    // 東京都 Project PLATEAU 千代田区 (13101) 実在18棟の3D都市モデルデータから構築
    // How: 実測の JGD2011 座標変換位置 (x, z)・実測高 (measuredHeight)・百尺基壇 (31m)・地上階数を反映する
    const buildingPositions = getPlateauBuildingsForMap();

    const mullionMetalMat = new THREE.MeshStandardMaterial({
      color: 0x475569,
      metalness: 0.78,
      roughness: 0.28,
    });
    this.applyArchitecture3DTexture(mullionMetalMat, "anodized_metal");

    const crownLouverMat = new THREE.MeshStandardMaterial({
      color: 0x64748b,
      metalness: 0.65,
      roughness: 0.35,
    });
    this.applyArchitecture3DTexture(crownLouverMat, "anodized_metal");

    const beaconRedMat = new THREE.MeshBasicMaterial({ color: 0xef4444 });

    for (const rawB of buildingPositions) {
      // 外苑東通り (x = -380, 車道+歩道 x ∈ [-392, -368]) への食い込みを防止するセットバックと
      // 宮益坂・青山エリア (x <= -380) へ重複する千代田区西端ビル (13101-bldg-5104/5105) の非表示化
      const isAoyamaEncroachingChiyoda = rawB.buildingId.startsWith("13101-") && rawB.x <= -380;
      const isGaienEastAdjacentChiyoda =
        rawB.buildingId.startsWith("13101-") && rawB.x > -380 && rawB.x - rawB.w * 0.5 < -364;
      const bWidth = isGaienEastAdjacentChiyoda ? Math.min(rawB.w, 60) : rawB.w;
      const bX = isGaienEastAdjacentChiyoda ? Math.max(rawB.x, -364 + bWidth * 0.5) : rawB.x;
      const b = { ...rawB, x: bX, w: bWidth };

      const bGroup = new THREE.Group();
      bGroup.name = b.buildingId;
      bGroup.userData = {
        buildingId: b.buildingId,
        gmlId: b.gmlId,
        name: b.name,
        nameEn: b.nameEn,
        usage: b.usage,
        measuredHeight: b.h,
        storeysAboveGround: b.storeysAboveGround,
        groundElevationM: b.groundElevationM,
        isLargeStructure: true,
        isChiyodaOtemachiOverlap: b.buildingId.startsWith("13101-") && rawB.x < -280,
        permanentlyHiddenByGlb: isAoyamaEncroachingChiyoda,
      };
      bGroup.position.set(b.x, b.h / 2, b.z);
      if (isAoyamaEncroachingChiyoda) {
        bGroup.visible = false;
      }

      // 丸の内百尺（31m）歴史的スカイライン階層（中層ビルの場合は建物高に応じて比率調整）
      const podiumHeight = Math.min(b.podiumHeight, b.h * 0.58);
      const crownHeight = Math.min(10, Math.max(4, b.h * 0.08));
      const towerHeight = Math.max(6, b.h - podiumHeight - crownHeight);

      // 1. 低層基壇部（丸の内31m歴史的百尺ポディウム：東京海上日動は赤レンガ、明治生命館は重厚石造パンチング、他は白御影石）
      const isTokioMarine = b.buildingId === "13101-bldg-604";
      const isMeijiYasuda = b.buildingId === "13101-bldg-3449";
      const isHotel = b.usage === "宿泊施設";

      let podiumTextureMode: "white_granite" | "red_brick" | "stone_punched" = "white_granite";
      if (isTokioMarine) {
        podiumTextureMode = "red_brick";
      } else if (isMeijiYasuda) {
        podiumTextureMode = "stone_punched";
      }

      const baseGeo = new THREE.BoxGeometry(b.w, podiumHeight, b.d);
      const marunouchiBaseTex = shibuyaTextureManager.getTexture("plateauLod2Storefront").clone();
      marunouchiBaseTex.needsUpdate = true;
      marunouchiBaseTex.repeat.set(
        Math.max(1, Math.round(b.w / 14)),
        Math.max(1, Math.round(podiumHeight / 14)),
      );
      const baseMat = new THREE.MeshStandardMaterial({
        color: b.podiumColor,
        map: marunouchiBaseTex,
        emissive: new THREE.Color(0xfff4db),
        emissiveMap: marunouchiBaseTex,
        emissiveIntensity: this.isNightActive ? 0.55 : 0.06,
        roughness: 0.62,
        metalness: 0.12,
      });
      this.shibuyaStreamEmissiveEntries.push({
        material: baseMat,
        dayIntensity: 0.06,
        nightIntensity: 0.55,
      });
      this.applyArchitecture3DTexture(baseMat, podiumTextureMode);
      const baseMesh = new THREE.Mesh(baseGeo, baseMat);
      baseMesh.position.y = -b.h / 2 + podiumHeight / 2;
      baseMesh.castShadow = true;
      baseMesh.receiveShadow = true;
      bGroup.add(baseMesh);

      // 1b. 低層1F〜2F 商業路面ショーウィンドウ・ロビーガラス＆コロネード（PLATEAU LOD2 実写ファサード・木々＆地面映り込み）
      const storefrontGeo = new THREE.BoxGeometry(b.w * 0.96, 6.5, b.d * 0.96);
      const lod2StorefrontTex = shibuyaTextureManager.getTexture("plateauLod2Facade");
      const lobbyGlassMat = new THREE.MeshStandardMaterial({
        map: lod2StorefrontTex,
        color: 0xffffff,
        emissive: b.warmInterior,
        emissiveMap: lod2StorefrontTex,
        emissiveIntensity: 0.38,
        roughness: 0.2,
        envMapIntensity: 1.3,
      });
      this.applyArchitecture3DTexture(lobbyGlassMat, "retail_storefront");
      const storefrontMesh = new THREE.Mesh(storefrontGeo, lobbyGlassMat);
      storefrontMesh.position.y = -b.h / 2 + 3.6;
      storefrontMesh.userData.lodDetailTier = "high";
      bGroup.add(storefrontMesh);

      // ポディウム最上部のコーニス（31m 水平軒蛇腹）
      const corniceGeo = new THREE.BoxGeometry(b.w + 1.4, 1.4, b.d + 1.4);
      const corniceMesh = new THREE.Mesh(corniceGeo, baseMat);
      corniceMesh.position.y = -b.h / 2 + podiumHeight;
      corniceMesh.userData.lodDetailTier = "high";
      bGroup.add(corniceMesh);

      // 2. セットバック高層タワー本体（ビルの個性に応じたファサードスタイル）
      let towerTextureMode: "curtain_glass" | "stone_punched" | "ribbon_window" = "curtain_glass";
      if (isTokioMarine) {
        // 東京海上日動ビル本館（前川國男設計の端正なパンチングウィンドウ）
        towerTextureMode = "stone_punched";
      } else if (isHotel) {
        // パレスホテル東京（皇居前の水平連窓リボンウィンドウ＆テラス）
        towerTextureMode = "ribbon_window";
      } else if (b.h < 85 && (b.storeysAboveGround ?? 0) <= 20) {
        // 中層モダニズムビルには水平連窓と石造パンチング窓を交互に配し、街並みの多様性を創出
        const isEvenStoreys = (b.storeysAboveGround ?? 0) % 2 === 0;
        towerTextureMode = isEvenStoreys ? "ribbon_window" : "stone_punched";
      }

      const towerW = b.w * 0.86;
      const towerD = b.d * 0.86;
      const towerCenterY = -b.h / 2 + podiumHeight + towerHeight / 2;
      const towerGeo = new THREE.BoxGeometry(towerW, towerHeight, towerD);
      const marunouchiTowerTexBase = shibuyaTextureManager.getTexture(
        towerTextureMode === "stone_punched" ? "plateauLod2Storefront" : "plateauLod2Facade",
      );
      const marunouchiTowerTex = marunouchiTowerTexBase.clone();
      marunouchiTowerTex.needsUpdate = true;
      marunouchiTowerTex.repeat.set(
        Math.max(1, Math.round(towerW / 14)),
        Math.max(1, Math.round(towerHeight / 14)),
      );
      const glassTowerMat = new THREE.MeshPhysicalMaterial({
        color: b.color,
        map: marunouchiTowerTex,
        emissive: new THREE.Color(0xe2e8f0),
        emissiveMap: marunouchiTowerTex,
        emissiveIntensity: this.isNightActive ? 0.78 : 0.08,
        metalness: 0.72,
        roughness: 0.18,
        reflectivity: 0.9,
        clearcoat: 0.75,
        envMapIntensity: 1.55,
      });
      this.shibuyaStreamEmissiveEntries.push({
        material: glassTowerMat,
        dayIntensity: 0.08,
        nightIntensity: 0.78,
      });
      this.applyArchitecture3DTexture(glassTowerMat, towerTextureMode);
      const towerMesh = new THREE.Mesh(towerGeo, glassTowerMat);
      towerMesh.position.y = towerCenterY;
      towerMesh.castShadow = true;
      towerMesh.receiveShadow = true;
      bGroup.add(towerMesh);

      // 3. 垂直アルミマリオン（方立）列
      const mullionCols = 7;
      for (let m = 0; m < mullionCols; m++) {
        const ratio = -0.42 + (m / (mullionCols - 1)) * 0.84;
        const mullionXGeo = new THREE.BoxGeometry(0.45, towerHeight, towerD + 0.35);
        const mullionXMesh = new THREE.Mesh(mullionXGeo, mullionMetalMat);
        mullionXMesh.position.set(towerW * ratio, towerCenterY, 0);
        mullionXMesh.userData.lodDetailTier = "high";
        bGroup.add(mullionXMesh);

        const mullionZGeo = new THREE.BoxGeometry(towerW + 0.35, towerHeight, 0.45);
        const mullionZMesh = new THREE.Mesh(mullionZGeo, mullionMetalMat);
        mullionZMesh.position.set(0, towerCenterY, towerD * ratio);
        mullionZMesh.userData.lodDetailTier = "high";
        bGroup.add(mullionZMesh);
      }

      // 4. 水平スパンドレル＆オフィス階層照明バンド
      const stripeCount = Math.max(3, Math.min(18, Math.floor(towerHeight / 8)));
      const stripeMat = new THREE.MeshStandardMaterial({
        color: b.glass,
        emissive: b.glass,
        emissiveIntensity: 0.32,
        roughness: 0.2,
      });
      this.applyArchitecture3DTexture(stripeMat, "curtain_glass");
      for (let i = 0; i < stripeCount; i++) {
        const stripeY =
          -b.h / 2 + podiumHeight + 3 + i * (Math.max(4, towerHeight - 5) / stripeCount);
        const stripeGeo = new THREE.BoxGeometry(towerW + 0.25, 1.05, towerD + 0.25);
        const stripeMesh = new THREE.Mesh(stripeGeo, stripeMat);
        stripeMesh.position.y = stripeY;
        stripeMesh.userData.lodDetailTier = "medium";
        bGroup.add(stripeMesh);
      }

      // 5. 屋上メカニカルルーバー冠部（Crown）＆航空障害灯（赤色ビーコン：60m以上の高層建築物）
      const crownCenterY = b.h / 2 - crownHeight / 2;
      const crownGeo = new THREE.BoxGeometry(towerW * 0.78, crownHeight, towerD * 0.78);
      const crownMesh = new THREE.Mesh(crownGeo, crownLouverMat);
      crownMesh.position.y = crownCenterY;
      bGroup.add(crownMesh);

      const requiresAviationBeacon = b.h >= 60;
      if (requiresAviationBeacon) {
        for (const [bx, bz] of [
          [towerW * 0.38, towerD * 0.38],
          [-towerW * 0.38, towerD * 0.38],
          [towerW * 0.38, -towerD * 0.38],
          [-towerW * 0.38, -towerD * 0.38],
        ]) {
          const beaconGeo = new THREE.SphereGeometry(0.45, 8, 8);
          const beaconMesh = new THREE.Mesh(beaconGeo, beaconRedMat);
          beaconMesh.position.set(bx, b.h / 2 + 0.6, bz);
          beaconMesh.userData.lodDetailTier = "medium";
          bGroup.add(beaconMesh);
        }
      }

      this.group.add(bGroup);
      this.plateauBuildingGroups.push(bGroup);

      // 物理コライダー（Rapier: 青山・宮益坂へ重複する千代田区西端ビルは物理コライダーを生成しない）
      if (!isAoyamaEncroachingChiyoda) {
        const bBodyDesc = rapier.RigidBodyDesc.fixed().setTranslation(b.x, b.h / 2, b.z);
        const bBody = world.createRigidBody(bBodyDesc);
        const bCollider = rapier.ColliderDesc.cuboid(b.w / 2, b.h / 2, b.d / 2)
          .setFriction(0.5)
          .setRestitution(0.1);
        const createdCol = world.createCollider(bCollider, bBody);
        bGroup.userData.physicsCollider = createdCol;
        this.registerCollider(createdCol, true);
      }
    }
  }

  /**
   * 10倍広域マップ拡張エリアの都市街並み・ビル群を構築する
   * 原宿・表参道、恵比寿・代官山、山手通り・神泉、六本木・赤坂、皇居周回、銀座・数寄屋橋、新橋・汐留、神田・秋葉原、八重洲東
   * の主要街区に実在スケールの都市高層ビル群・商業施設・ランドマークタワーを配置し、遠景のビル街スカイラインを形成する。
   */
  private buildExpandedMetropolitanDistricts(world: RAPIER.World, rapier: typeof RAPIER): void {
    const districts: Array<{
      id: string;
      name: string;
      nameEn: string;
      x: number;
      z: number;
      w: number;
      d: number;
      h: number;
      usage: string;
      mode:
        | "curtain_glass"
        | "white_granite"
        | "stone_punched"
        | "anodized_metal"
        | "ribbon_window";
      color: number;
      podiumColor: number;
    }> = [
      // 1. 原宿・表参道エリア (harajuku-yoyogi / omotesando-aoyama-north: 北方 -Z)
      {
        id: "exp-bldg-harajuku-fashion-1",
        name: "原宿ファッションプラザ",
        nameEn: "Harajuku Fashion Plaza",
        x: -915,
        z: -145,
        w: 42,
        d: 34,
        h: 48,
        usage: "商業施設",
        mode: "curtain_glass",
        color: 0x38bdf8,
        podiumColor: 0x1e293b,
      },
      {
        id: "exp-bldg-harajuku-boutique",
        name: "原宿ブティックタワー",
        nameEn: "Harajuku Boutique Tower",
        x: -790,
        z: -40,
        w: 36,
        d: 34,
        h: 56,
        usage: "商業施設",
        mode: "anodized_metal",
        color: 0xa3a19a,
        podiumColor: 0x334155,
      },
      {
        id: "exp-bldg-omotesando-complex",
        name: "表参道テラスコンプレックス",
        nameEn: "Omotesando Terrace Complex",
        x: -690,
        z: -140,
        w: 70,
        d: 32,
        h: 36,
        usage: "商業施設",
        mode: "curtain_glass",
        color: 0x0284c7,
        podiumColor: 0x0f172a,
      },
      {
        id: "exp-bldg-omotesando-luxury",
        name: "表参道ラグジュアリータワー",
        nameEn: "Omotesando Luxury Tower",
        x: -580,
        z: 10,
        w: 38,
        d: 38,
        h: 64,
        usage: "業務施設",
        mode: "white_granite",
        color: 0xe2e8f0,
        podiumColor: 0x64748b,
      },
      {
        id: "exp-bldg-yoyogi-gym-tower",
        name: "代々木パークタワー",
        nameEn: "Yoyogi Park Tower",
        x: -875,
        z: -310,
        w: 46,
        d: 40,
        h: 72,
        usage: "業務施設",
        mode: "ribbon_window",
        color: 0x475569,
        podiumColor: 0x1e293b,
      },
      {
        id: "exp-bldg-harajuku-station-front",
        name: "原宿駅前ゲートビル",
        nameEn: "Harajuku Station Gate Building",
        x: -830,
        z: -410,
        w: 40,
        d: 36,
        h: 52,
        usage: "商業施設",
        mode: "curtain_glass",
        color: 0x38bdf8,
        podiumColor: 0x0f172a,
      },

      // 2. 恵比寿・代官山エリア (ebisu-daikanyama: 南方 +Z)
      {
        id: "exp-bldg-ebisu-garden-tower",
        name: "恵比寿ガーデンタワー",
        nameEn: "Ebisu Garden Tower",
        x: -330,
        z: 1030,
        w: 52,
        d: 48,
        h: 167,
        usage: "業務施設",
        mode: "curtain_glass",
        color: 0x1e293b,
        podiumColor: 0x0f172a,
      },
      {
        id: "exp-bldg-ebisu-station-front",
        name: "恵比寿駅前ビル",
        nameEn: "Ebisu Station Front Building",
        x: -455,
        z: 970,
        w: 44,
        d: 38,
        h: 68,
        usage: "商業施設",
        mode: "anodized_metal",
        color: 0x64748b,
        podiumColor: 0x334155,
      },
      {
        id: "exp-bldg-daikanyama-terrace",
        name: "代官山テラスセンター",
        nameEn: "Daikanyama Terrace Center",
        x: -1020,
        z: 910,
        w: 44,
        d: 38,
        h: 42,
        usage: "商業施設",
        mode: "stone_punched",
        color: 0xd6d3d1,
        podiumColor: 0x57534e,
      },
      {
        id: "exp-bldg-ebisu-south-office",
        name: "恵比寿サウスオフィスタワー",
        nameEn: "Ebisu South Office Tower",
        x: -330,
        z: 1140,
        w: 42,
        d: 38,
        h: 84,
        usage: "業務施設",
        mode: "ribbon_window",
        color: 0x334155,
        podiumColor: 0x1e293b,
      },

      // 3. 山手通り・神泉・松濤エリア (shibuya-west: 西方 -X)
      {
        id: "exp-bldg-shinsen-crossing",
        name: "神泉交差点タワー",
        nameEn: "Shinsen Crossing Tower",
        x: -1550,
        z: 775,
        w: 42,
        d: 36,
        h: 78,
        usage: "業務施設",
        mode: "curtain_glass",
        color: 0x0f172a,
        podiumColor: 0x334155,
      },
      {
        id: "exp-bldg-shoto-heights",
        name: "松濤レジデンスハイツ",
        nameEn: "Shoto Residence Heights",
        x: -1530,
        z: 120,
        w: 48,
        d: 38,
        h: 46,
        usage: "共同住宅",
        mode: "white_granite",
        color: 0xf1f5f9,
        podiumColor: 0x64748b,
      },
      {
        id: "exp-bldg-yamate-shinsen-center",
        name: "山手神泉センタービル",
        nameEn: "Yamate Shinsen Center Building",
        x: -1700,
        z: 740,
        w: 52,
        d: 40,
        h: 96,
        usage: "業務施設",
        mode: "anodized_metal",
        color: 0x475569,
        podiumColor: 0x1e293b,
      },
      {
        id: "exp-bldg-yamate-komazawa-tower",
        name: "山手駒沢タワー",
        nameEn: "Yamate Komazawa Tower",
        x: -1700,
        z: 950,
        w: 48,
        d: 42,
        h: 88,
        usage: "業務施設",
        mode: "ribbon_window",
        color: 0x1e293b,
        podiumColor: 0x0f172a,
      },
      {
        id: "exp-bldg-yamate-tomigaya-tower",
        name: "山手富ヶ谷タワー",
        nameEn: "Yamate Tomigaya Tower",
        x: -1700,
        z: 80,
        w: 46,
        d: 40,
        h: 92,
        usage: "業務施設",
        mode: "curtain_glass",
        color: 0x0284c7,
        podiumColor: 0x1e293b,
      },

      // 4. 六本木・西麻布・赤坂エリア (roppongi-nishiazabu / aoyama-east: 南東 +X/+Z)
      {
        id: "exp-bldg-roppongi-hills-mori",
        name: "六本木ヒルズ森タワー",
        nameEn: "Roppongi Hills Mori Tower",
        x: -310,
        z: 510,
        w: 66,
        d: 60,
        h: 238,
        usage: "業務施設",
        mode: "curtain_glass",
        color: 0x0284c7,
        podiumColor: 0x0f172a,
      },
      {
        id: "exp-bldg-roppongi-grand-tower",
        name: "六本木グランドタワー",
        nameEn: "Roppongi Grand Tower",
        x: -230,
        z: 470,
        w: 54,
        d: 48,
        h: 180,
        usage: "業務施設",
        mode: "curtain_glass",
        color: 0x0f172a,
        podiumColor: 0x1e293b,
      },
      {
        id: "exp-bldg-nishi-azabu-crossing",
        name: "西麻布クロッシングビル",
        nameEn: "Nishi-Azabu Crossing Building",
        x: -520,
        z: 485,
        w: 42,
        d: 36,
        h: 62,
        usage: "商業施設",
        mode: "anodized_metal",
        color: 0x64748b,
        podiumColor: 0x334155,
      },
      {
        id: "exp-bldg-akasaka-ark-hills",
        name: "赤坂アークヒルズタワー",
        nameEn: "Akasaka Ark Hills Tower",
        x: -210,
        z: 220,
        w: 54,
        d: 48,
        h: 153,
        usage: "業務施設",
        mode: "stone_punched",
        color: 0x78716c,
        podiumColor: 0x44403c,
      },
      {
        id: "exp-bldg-akasaka-biz-tower",
        name: "赤坂Bizタワー",
        nameEn: "Akasaka Biz Tower",
        x: -210,
        z: 310,
        w: 50,
        d: 44,
        h: 179,
        usage: "業務施設",
        mode: "curtain_glass",
        color: 0x38bdf8,
        podiumColor: 0x0f172a,
      },

      // 5. 皇居周回（半蔵門・竹橋: kokyo-west-hanzomon / kokyo-north-takebashi）
      {
        id: "exp-bldg-national-theater",
        name: "国立劇場・伝統芸能館",
        nameEn: "National Theatre of Japan",
        x: -290,
        z: 480,
        w: 64,
        d: 52,
        h: 38,
        usage: "文教施設",
        mode: "stone_punched",
        color: 0x292524,
        podiumColor: 0x1c1917,
      },
      {
        id: "exp-bldg-hanzomon-media",
        name: "半蔵門メディアセンター",
        nameEn: "Hanzomon Media Center",
        x: -290,
        z: 750,
        w: 48,
        d: 42,
        h: 86,
        usage: "業務施設",
        mode: "white_granite",
        color: 0xe2e8f0,
        podiumColor: 0x475569,
      },
      {
        id: "exp-bldg-palace-side-takebashi",
        name: "パレスサイドビルディング",
        nameEn: "Palaceside Building",
        x: -50,
        z: 780,
        w: 84,
        d: 44,
        h: 48,
        usage: "業務施設",
        mode: "anodized_metal",
        color: 0x475569,
        podiumColor: 0x1e293b,
      },
      {
        id: "exp-bldg-kanda-nishikicho-square",
        name: "神田錦町スクエアタワー",
        nameEn: "Kanda Nishikicho Square Tower",
        x: 60,
        z: 780,
        w: 52,
        d: 46,
        h: 110,
        usage: "業務施設",
        mode: "curtain_glass",
        color: 0x0284c7,
        podiumColor: 0x0f172a,
      },

      // 6. 銀座・数寄屋橋・晴海通り (ginza-sukiyabashi)
      {
        id: "exp-bldg-ginza-wako-clock",
        name: "銀座和光クロックビル",
        nameEn: "Ginza Wako Clock Building",
        x: 110,
        z: -300,
        w: 44,
        d: 40,
        h: 58,
        usage: "商業施設",
        mode: "white_granite",
        color: 0xfef08a,
        podiumColor: 0x78716c,
      },
      {
        id: "exp-bldg-ginza-mitsukoshi",
        name: "銀座三越デパートメント",
        nameEn: "Ginza Mitsukoshi Department Store",
        x: 198,
        z: -300,
        w: 56,
        d: 48,
        h: 54,
        usage: "商業施設",
        mode: "stone_punched",
        color: 0x78716c,
        podiumColor: 0x44403c,
      },
      {
        id: "exp-bldg-sukiyabashi-plaza",
        name: "数寄屋橋東急プラザ",
        nameEn: "Sukiyabashi Tokyu Plaza",
        x: -50,
        z: -300,
        w: 58,
        d: 46,
        h: 66,
        usage: "商業施設",
        mode: "curtain_glass",
        color: 0x0284c7,
        podiumColor: 0x0f172a,
      },
      {
        id: "exp-bldg-kabukiza-tower",
        name: "歌舞伎座タワー",
        nameEn: "Kabukiza Tower",
        x: 480,
        z: -300,
        w: 54,
        d: 48,
        h: 143,
        usage: "業務施設",
        mode: "curtain_glass",
        color: 0x38bdf8,
        podiumColor: 0x1e293b,
      },

      // 7. 新橋・汐留エリア (shimbashi-shiodome)
      {
        id: "exp-bldg-shiodome-dentsu-tower",
        name: "汐留電通タワー",
        nameEn: "Shiodome Dentsu Tower",
        x: 480,
        z: -820,
        w: 62,
        d: 54,
        h: 213,
        usage: "業務施設",
        mode: "curtain_glass",
        color: 0x0284c7,
        podiumColor: 0x0f172a,
      },
      {
        id: "exp-bldg-shiodome-nippon-tv",
        name: "汐留日本テレビタワー",
        nameEn: "Shiodome NTV Tower",
        x: 400,
        z: -700,
        w: 54,
        d: 48,
        h: 192,
        usage: "業務施設",
        mode: "anodized_metal",
        color: 0x334155,
        podiumColor: 0x0f172a,
      },
      {
        id: "exp-bldg-shimbashi-sl-station",
        name: "新橋SLステーションビル",
        nameEn: "Shimbashi SL Station Building",
        x: 60,
        z: -700,
        w: 46,
        d: 40,
        h: 52,
        usage: "商業施設",
        mode: "ribbon_window",
        color: 0x64748b,
        podiumColor: 0x1e293b,
      },
      {
        id: "exp-bldg-shimbashi-keihin-tower",
        name: "新橋第一京浜タワー",
        nameEn: "Shimbashi Daiichi-Keihin Tower",
        x: 200,
        z: -820,
        w: 48,
        d: 44,
        h: 96,
        usage: "業務施設",
        mode: "curtain_glass",
        color: 0x0f172a,
        podiumColor: 0x1e293b,
      },

      // 8. 神田・秋葉原エリア (kanda-akihabara)
      {
        id: "exp-bldg-nihombashi-mitsukoshi-main",
        name: "日本橋三越本店",
        nameEn: "Nihombashi Mitsukoshi Main Store",
        x: 110,
        z: 320,
        w: 62,
        d: 52,
        h: 42,
        usage: "商業施設",
        mode: "white_granite",
        color: 0xf5f5f4,
        podiumColor: 0x78716c,
      },
      {
        id: "exp-bldg-kanda-station-tower",
        name: "神田駅前タワー",
        nameEn: "Kanda Station Front Tower",
        x: 210,
        z: 600,
        w: 48,
        d: 42,
        h: 98,
        usage: "業務施設",
        mode: "curtain_glass",
        color: 0x0284c7,
        podiumColor: 0x0f172a,
      },
      {
        id: "exp-bldg-akihabara-udx-cross",
        name: "秋葉原UDXクロスタワー",
        nameEn: "Akihabara UDX Cross Tower",
        x: 210,
        z: 800,
        w: 64,
        d: 54,
        h: 107,
        usage: "業務施設",
        mode: "curtain_glass",
        color: 0x0f172a,
        podiumColor: 0x334155,
      },

      // 9. 八重洲・昭和通り東エリア (yaesu-showadori-east)
      {
        id: "exp-bldg-yaesu-midtown-tower",
        name: "東京ミッドタウン八重洲",
        nameEn: "Tokyo Midtown Yaesu",
        x: 480,
        z: 80,
        w: 64,
        d: 56,
        h: 240,
        usage: "業務施設",
        mode: "curtain_glass",
        color: 0x0284c7,
        podiumColor: 0x0f172a,
      },
      {
        id: "exp-bldg-takaracho-complex",
        name: "宝町メガコンプレックス",
        nameEn: "Takaracho Mega Complex",
        x: 620,
        z: -120,
        w: 54,
        d: 48,
        h: 125,
        usage: "業務施設",
        mode: "ribbon_window",
        color: 0x334155,
        podiumColor: 0x1e293b,
      },
      {
        id: "exp-bldg-kabutocho-financial",
        name: "兜町フィナンシャルタワー",
        nameEn: "Kabutocho Financial Tower",
        x: 620,
        z: 280,
        w: 52,
        d: 46,
        h: 130,
        usage: "業務施設",
        mode: "anodized_metal",
        color: 0x475569,
        podiumColor: 0x1e293b,
      },
    ];

    const beaconRedMat = new THREE.MeshBasicMaterial({ color: 0xef4444 });

    for (const b of districts) {
      const groundY = b.x < -395 ? sampleShibuyaTerrainY(b.x, b.z) : 0;
      const podiumSkirt = b.x < -395 ? 3.5 : 0;
      const bGroup = new THREE.Group();
      bGroup.name = b.id;
      bGroup.userData = {
        buildingId: b.id,
        gmlId: `13100-expanded-${b.id}`,
        name: b.name,
        nameEn: b.nameEn,
        usage: b.usage,
        measuredHeight: b.h,
        storeysAboveGround: Math.round(b.h / 3.8),
        groundElevationM: groundY,
        isLargeStructure: true,
      };
      bGroup.position.set(b.x, groundY + b.h / 2, b.z);

      const podiumHeight = Math.min(28, b.h * 0.35);
      const crownHeight = Math.min(10, Math.max(4, b.h * 0.08));
      const towerHeight = Math.max(8, b.h - podiumHeight - crownHeight);

      // 1. 低層ポディウム（渋谷傾斜区間は -3.5m 地中スカートを延長して接地隙間を防止）
      const baseGeo = new THREE.BoxGeometry(b.w, podiumHeight + podiumSkirt, b.d);
      const expBaseTex = shibuyaTextureManager.getTexture("plateauLod2Storefront").clone();
      expBaseTex.needsUpdate = true;
      expBaseTex.repeat.set(
        Math.max(1, Math.round(b.w / 14)),
        Math.max(1, Math.round((podiumHeight + podiumSkirt) / 14)),
      );
      const baseMat = new THREE.MeshStandardMaterial({
        color: b.podiumColor,
        map: expBaseTex,
        emissive: new THREE.Color(0xfff4db),
        emissiveMap: expBaseTex,
        emissiveIntensity: this.isNightActive ? 0.55 : 0.06,
        roughness: 0.58,
        metalness: 0.15,
      });
      this.shibuyaStreamEmissiveEntries.push({
        material: baseMat,
        dayIntensity: 0.06,
        nightIntensity: 0.55,
      });
      this.applyArchitecture3DTexture(
        baseMat,
        b.mode === "white_granite" ? "white_granite" : "anodized_metal",
      );
      // 本体・塔屋に別々の lodDetailTier を付けると medium 距離で下部だけ消えて屋上スラブが宙に浮くため、
      // 丸の内ビル群と同様に基壇・本体・塔屋の 3 メッシュを全可視距離で一体表示する
      const baseMesh = new THREE.Mesh(baseGeo, baseMat);
      baseMesh.position.y = -b.h / 2 + (podiumHeight - podiumSkirt) / 2;
      baseMesh.castShadow = true;
      baseMesh.receiveShadow = true;
      bGroup.add(baseMesh);

      // 2. タワー部（遠景 LOD2 でも窓割が見える高精細実写ファサードテクスチャ＋3Dボリューム）
      const towerW = b.w * 0.94;
      const towerD = b.d * 0.94;
      const towerGeo = new THREE.BoxGeometry(towerW, towerHeight, towerD);
      const expTexBase = shibuyaTextureManager.getTexture(
        b.mode === "stone_punched" ? "plateauLod2Storefront" : "plateauLod2Facade",
      );
      const expTex = expTexBase.clone();
      expTex.needsUpdate = true;
      expTex.repeat.set(
        Math.max(1, Math.round(towerW / 14)),
        Math.max(1, Math.round(towerHeight / 14)),
      );
      const towerMat = new THREE.MeshStandardMaterial({
        map: expTex,
        emissiveMap: expTex,
        emissive: new THREE.Color(0xe2e8f0),
        emissiveIntensity: this.isNightActive ? 0.85 : 0.1,
        color: b.color,
        roughness: b.mode === "curtain_glass" ? 0.22 : 0.52,
        metalness: b.mode === "curtain_glass" ? 0.52 : 0.22,
      });
      this.shibuyaStreamEmissiveEntries.push({
        material: towerMat,
        dayIntensity: 0.1,
        nightIntensity: 0.85,
      });
      this.applyArchitecture3DTexture(towerMat, b.mode);
      const towerMesh = new THREE.Mesh(towerGeo, towerMat);
      towerMesh.position.y = -b.h / 2 + podiumHeight + towerHeight / 2;
      towerMesh.castShadow = true;
      towerMesh.receiveShadow = true;
      bGroup.add(towerMesh);

      // 3. 塔屋・クラウン
      const crownGeo = new THREE.BoxGeometry(b.w * 0.65, crownHeight, b.d * 0.65);
      const crownMat = new THREE.MeshStandardMaterial({
        color: 0x334155,
        metalness: 0.72,
        roughness: 0.32,
      });
      this.applyArchitecture3DTexture(crownMat, "anodized_metal");
      const crownMesh = new THREE.Mesh(crownGeo, crownMat);
      crownMesh.position.y = b.h / 2 - crownHeight / 2;
      bGroup.add(crownMesh);

      // 4. 超高層ビル (h >= 60m) の航空障害灯（遠距離では軽量化のため非表示）
      if (b.h >= 60) {
        const beaconGeo = new THREE.SphereGeometry(0.7, 8, 8);
        const beaconMesh = new THREE.Mesh(beaconGeo, beaconRedMat);
        beaconMesh.position.set(0, b.h / 2 + 0.5, 0);
        beaconMesh.userData.lodDetailTier = "medium";
        bGroup.add(beaconMesh);
      }

      this.group.add(bGroup);
      this.plateauBuildingGroups.push(bGroup);

      // 物理コライダー（Rapier）
      const bBodyDesc = rapier.RigidBodyDesc.fixed().setTranslation(
        b.x,
        groundY + (b.h - podiumSkirt) / 2,
        b.z,
      );
      const bBody = world.createRigidBody(bBodyDesc);
      const bCollider = rapier.ColliderDesc.cuboid(b.w / 2, (b.h + podiumSkirt) / 2, b.d / 2)
        .setFriction(0.5)
        .setRestitution(0.1);
      const createdCol = world.createCollider(bCollider, bBody);
      bGroup.userData.physicsCollider = createdCol;
      this.registerCollider(createdCol, true);
    }
  }

  /**
   * 大東京 10倍大拡張（86.0km²: 28外周チャンク・125km超幹線道路・約2,200棟ビル・東京湾/隅田川・7大象徴ランドマーク）を構築し
   * シーングラフ・チャンク管理・夜間発光同期へ統合する。
   */
  private buildGreaterTokyoTenfoldExpansion(world: RAPIER.World, rapier: typeof RAPIER): void {
    const bundle = buildGreaterTokyoExpansion({
      world,
      rapier,
      staticBody: this.worldOriginStaticBody,
      sampleTerrainY: sampleShibuyaTerrainY,
      isNightActive: this.isNightActive,
      registerObstacleCollider: (col) => this.registerCollider(col, true),
      sharedWindowLightUniform: this.sharedArchUniforms.uWindowLightFactor,
      sharedFacadeQualityUniform: this.sharedArchUniforms.uFacadeDetailQuality,
    });
    this.greaterTokyoExpansion = bundle;

    // 広域幹線道路・東京湾/隅田川水面・7大象徴ランドマークを直接シーングラフへ追加し遠景描画距離を拡張
    bundle.roadNetworkGroup.userData.extendedDrawDistanceM = 4800;
    bundle.waterGroup.userData.extendedDrawDistanceM = 5200;
    bundle.landmarksGroup.userData.extendedDrawDistanceM = 5400;
    this.group.add(bundle.waterGroup, bundle.roadNetworkGroup, bundle.landmarksGroup);

    // 28外周チャンクの InstancedMesh ビル群を直接シーングラフ＆所属チャンクへ登録
    for (const [chunkId, chunkGroup] of bundle.outerChunkGroups.entries()) {
      chunkGroup.userData.extendedDrawDistanceM = 2200;
      this.group.add(chunkGroup);
      this.registerObjectInChunk(chunkGroup, chunkId);
    }

    // 夜間発光マテリアル（外周ビル群・街灯・東京タワー・東京スカイツリー・レインボーブリッジ・東京ドーム）を昼夜切替へ同期
    for (let i = 0; i < bundle.emissiveEntries.length; i++) {
      this.shibuyaStreamEmissiveEntries.push(bundle.emissiveEntries[i]);
    }

    // 大東京外周エリア（西新宿・お台場・東京スカイツリー・三軒茶屋等）の車線エッジを統一 LaneGraph へ統合
    const outerLaneEdges = buildGreaterTokyoLaneGraphEdges(sampleShibuyaTerrainY);
    this.laneGraph = {
      ...this.laneGraph,
      edges: [...this.laneGraph.edges, ...outerLaneEdges],
    };

    logger.info("city", "greater_tokyo.tenfold_expansion_built", "大東京10倍拡張マップを構築完了", {
      areaSqKm: 86.0,
      outerChunkCount: bundle.outerChunkGroups.size,
      totalRoadLengthKm: bundle.totalRoadLengthKm,
      totalOuterBuildingCount: bundle.totalOuterBuildingCount,
      outerLaneEdgeCount: outerLaneEdges.length,
    });
  }

  private buildStreetProps(world: RAPIER.World, rapier: typeof RAPIER): void {
    // 街路樹・街灯・ボラード・道路標識用の共有固定剛体（ワールド原点配置）
    const streetPropsBody = world.createRigidBody(
      rapier.RigidBodyDesc.fixed().setTranslation(0, 0, 0),
    );

    // 1. 行幸通りのイチョウ並木（歩道 |x| = 8.75m..13.25m の中央 x = ±11.5m、およびサイドエスプラネード x = ±19.5m）
    // ※ 丸の内仲通り交差部（z ∈ [150, 180]）を除外して車道への樹木干渉を防止
    const treePositions = [-11.5, 11.5, -19.5, 19.5];
    let treeIndex = 0;
    // Why z = 22..232: Intersection_0_5 (z ∈ [-6, +16]) および Intersection_0_250 / 日比谷通り北縁 (z >= 234) 外側の歩道区間のみに植栽する
    for (let z = 22; z < 232; z += 18) {
      const isNearNakadoriIntersection = Math.abs(z - 165) < 16;
      if (isNearNakadoriIntersection) {
        continue;
      }
      for (const x of treePositions) {
        this.createGinkgoTree(x, z, treeIndex, world, rapier, streetPropsBody);
        treeIndex++;
      }
    }

    // 2. 丸の内仲通り（z = 165）のケヤキ・イチョウ並木（z = 165 ± 9.2m の歩道上、大手町〜丸の内〜有楽町）
    for (let x = -420; x <= 420; x += 28) {
      const isNearIntersection =
        Math.abs(x) < 22 ||
        Math.abs(x - -156) < 18 ||
        Math.abs(x - 156) < 18 ||
        Math.abs(x - -268) < 22 ||
        Math.abs(x - 270) < 22;
      if (isNearIntersection) {
        continue;
      }
      this.createGinkgoTree(x, 165 - 9.2, treeIndex++, world, rapier, streetPropsBody);
      this.createGinkgoTree(x, 165 + 9.2, treeIndex++, world, rapier, streetPropsBody);
    }

    // スプライン曲線道路の走行車線内に街路樹・街灯コライダーが混入しないよう中心線近傍判定を構築
    const curvedRoadClearances: Array<{ x: number; z: number; clearanceSq: number }> = [];
    for (const corridor of getOpenDataCurvedRoadCorridors()) {
      const isHikarieAccess = corridor.id === "nav-road-shibuya-hikarie-access";
      const lanesPerDir =
        corridor.widthMeters >= 20.0
          ? 3
          : Math.max(1, Math.min(3, Math.round(corridor.widthMeters / 8.5)));
      const laneW = isHikarieAccess ? 2.9 : 3.4;
      const shoulderW = isHikarieAccess ? 0.5 : 1.2;
      const halfDriveable = (lanesPerDir * 2 * laneW + shoulderW * 2 + 1.4) * 0.5;
      const clearance = halfDriveable + 1.2;
      const spline = new THREE.CatmullRomCurve3(
        corridor.points.map((p) => new THREE.Vector3(p.x, 0, p.z)),
        false,
        "centripetal",
        0.5,
      );
      const samples = Math.max(6, Math.ceil(spline.getLength() / 6.0));
      for (let i = 0; i <= samples; i++) {
        const pt = spline.getPointAt(i / samples);
        curvedRoadClearances.push({ x: pt.x, z: pt.z, clearanceSq: clearance * clearance });
      }
    }
    const isNearCurvedRoadway = (px: number, pz: number): boolean =>
      curvedRoadClearances.some((c) => {
        const dx = px - c.x;
        const dz = pz - c.z;
        return dx * dx + dz * dz < c.clearanceSq;
      });

    // 3. 日比谷通り（z = 250）＆ 内堀通り・皇居外苑（z = 365）の並木（丸の内都心ブロック x=-240 〜 x=+240）
    // Why x < -240 およびカーブ区間近傍の生成を抑制するか:
    // x < -240（永代通り以西）は渋谷・宮益坂（都道413号: x=-480..-400, z=242..232）のスプライン車道と交差し、
    // また皇居外苑・楠公通り曲線（nav-road-kokyo-gaien-plaza-curve: z=350..370, x=-30..0）および
    // 内堀通りカーブ区間（nav-road-uchibori-dori）の走行車線内に街路樹の幹コライダーが
    // 突き刺さって「見えない壁」となるため、安全な直線歩道上のみに限定配置する。
    for (let x = -240; x <= 240; x += 36) {
      const isNearIntersection =
        Math.abs(x) < 24 ||
        Math.abs(x - -23.5) < 13 ||
        Math.abs(x - -156) < 18 ||
        Math.abs(x - 156) < 18 ||
        Math.abs(x - -268) < 24 ||
        Math.abs(x - 270) < 24;
      if (isNearIntersection) {
        continue;
      }
      this.createGinkgoTree(x, 250 - 14.5, treeIndex++, world, rapier, streetPropsBody);
      const isInsideKokyoPlazaCurve = Math.abs(x - -24) < 12 || Math.abs(x - -132) < 12;
      if (Math.abs(x) < 160 && !isInsideKokyoPlazaCurve) {
        if (!isNearCurvedRoadway(x, 365 - 11.5)) {
          this.createGinkgoTree(x, 365 - 11.5, treeIndex++, world, rapier, streetPropsBody);
        }
        if (!isNearCurvedRoadway(x, 365 + 11.5)) {
          this.createGinkgoTree(x, 365 + 11.5, treeIndex++, world, rapier, streetPropsBody);
        }
      }
    }

    // 4. 永代通り（x = -268）＆ 鍛冶橋通り・馬場先門通り（x = +270）の街路樹
    for (const arterialX of [-268, 270]) {
      for (let z = 25; z <= 340; z += 32) {
        const isNearCrossRoad =
          Math.abs(z - 5) < 18 ||
          (arterialX === -268 && Math.abs(z - 95) < 18) ||
          Math.abs(z - 165) < 18 ||
          Math.abs(z - 250) < 22 ||
          Math.abs(z - 365) < 18;
        if (isNearCrossRoad) {
          continue;
        }
        this.createGinkgoTree(arterialX - 11.2, z, treeIndex++, world, rapier, streetPropsBody);
        this.createGinkgoTree(arterialX + 11.2, z, treeIndex++, world, rapier, streetPropsBody);
      }
    }

    // 5. 渋谷放射状スプライン路線（明治通り本線・六本木通り・道玄坂・宮益坂・公園通り・文化村通り・明治通り上下・国道246号・玉川通り西進）の並木・街灯・交差点信号機
    // Why this.loadBlenderStreetTreeGlb() の直前に樹木を配置するか:
    // 後続の GLB 街路樹モデル非同期ロード・置換処理が渋谷の全スプライン沿道樹木にも適用されるようにするため。
    const placedShibuyaProps: Array<{ x: number; z: number }> = [];

    const shibuyaRadialRoadIds = [
      "nav-road-meiji-dori",
      "nav-road-shibuya-roppongi-dori",
      "nav-road-shibuya-dogenzaka",
      "nav-road-shibuya-miyamasuzaka",
      "nav-road-shibuya-koen-dori",
      "nav-road-shibuya-bunkamura-dori",
      "nav-road-meiji-dori-harajuku-curve",
      "nav-road-meiji-dori-ebisu-curve",
      "nav-road-route246",
      "nav-road-shibuya-tamagawa-west",
    ];

    // 1:1 非反転 実座標 交差点開口部・除外ゾーン（樹木・街灯の交差点内生成を抑制）
    const shibuyaIntersectionExclusionZones: Array<{ x: number; z: number; radius: number }> = [
      { x: -990.7, z: 275.8, radius: 30 }, // スクランブル交差点
      { x: -818.4, z: 245.8, radius: 24 }, // 宮益坂下交差点
      { x: -1159.4, z: 272.4, radius: 26 }, // SHIBUYA109前Y字交差点
      { x: -1325.0, z: 151.3, radius: 24 }, // 東急本店前
      { x: -1440.0, z: 675.0, radius: 34 }, // 道玄坂上交差点
      { x: -1530.0, z: 705.0, radius: 26 }, // 神泉町交差点
      { x: -1625.0, z: 740.0, radius: 28 }, // 山手通り神泉合流
      { x: -762.8, z: 435.5, radius: 28 }, // 渋谷駅東口・国道246号
      { x: -672.0, z: 413.0, radius: 24 }, // 金王坂下
      { x: -501.1, z: 194.8, radius: 26 }, // 宮益坂上交差点
      { x: -380.0, z: 98.0, radius: 26 }, // 青山一丁目北接続
      { x: -981.6, z: 185.0, radius: 24 }, // 神南一丁目交差点
      { x: -1108.1, z: -43.6, radius: 24 }, // 渋谷PARCO前
      { x: -1165.0, z: -120.0, radius: 24 }, // 勤労福祉会館前
      { x: -974.8, z: 519.7, radius: 24 }, // セルリアンタワー前
      { x: -1155.0, z: 128.0, radius: 22 }, // 宇田川町交番前
    ];

    this.group.updateMatrixWorld(true);

    // 歩道メッシュ・道路メッシュ・交差点パッドの収集（テスト検証ロジックと100%同期待機）
    const shibuyaSidewalkMeshes: THREE.Mesh[] = [];
    const shibuyaCurvedRoadMeshes: THREE.Mesh[] = [];
    const testIntersectionPads: Array<{
      minX: number;
      maxX: number;
      minZ: number;
      maxZ: number;
    }> = [];
    const testStraightPlanes: Array<{ minX: number; maxX: number; minZ: number; maxZ: number }> =
      [];
    const testBox = new THREE.Box3();

    this.group.traverse((obj) => {
      const isMesh = obj instanceof THREE.Mesh;
      if (!isMesh) {
        return;
      }
      const pn = obj.parent?.name ?? "";
      const isSidewalkMesh =
        Boolean(obj.userData?.isSidewalkSurface) ||
        obj.name.startsWith("CurvedSidewalk_") ||
        obj.name.startsWith("CurvedCurb_");
      if (isSidewalkMesh) {
        shibuyaSidewalkMeshes.push(obj as THREE.Mesh);
      }

      if (pn.startsWith("Intersection_") && obj.geometry instanceof THREE.PlaneGeometry) {
        testBox.setFromObject(obj);
        testIntersectionPads.push({
          minX: testBox.min.x - 0.5,
          maxX: testBox.max.x + 0.5,
          minZ: testBox.min.z - 0.5,
          maxZ: testBox.max.z + 0.5,
        });
      } else if (
        obj.material instanceof JapaneseRoadMaterial &&
        !obj.name.includes("Marking") &&
        !obj.name.includes("Yellow") &&
        !obj.name.includes("White") &&
        !obj.name.includes("Shoulder") &&
        !obj.name.includes("Lane")
      ) {
        if (pn.startsWith("CurvedRoadSegment_")) {
          shibuyaCurvedRoadMeshes.push(obj as THREE.Mesh);
        } else if (obj.geometry instanceof THREE.PlaneGeometry) {
          testBox.setFromObject(obj);
          testStraightPlanes.push({
            minX: testBox.min.x - 0.5,
            maxX: testBox.max.x + 0.5,
            minZ: testBox.min.z - 0.5,
            maxZ: testBox.max.z + 0.5,
          });
        }
      }
    });

    const propRaycaster = new THREE.Raycaster();
    const propRayDown = new THREE.Vector3(0, -1, 0);

    const getTestHalfDriveable = (id: string, widthMeters: number): number => {
      const isHikarie = id === "nav-road-shibuya-hikarie-access";
      const lanes = widthMeters >= 20 ? 3 : Math.max(1, Math.min(3, Math.round(widthMeters / 8.5)));
      const laneW = isHikarie ? 2.9 : 3.4;
      const shW = isHikarie ? 0.5 : 1.2;
      let medW = 0;
      if (id.includes("meiji-dori") || id === "nav-road-yamate-dori") {
        medW = 1.4;
      } else if (id === "nav-road-shibuya-tamagawa-west" || id === "nav-road-uchibori-dori") {
        medW = 1.2;
      } else if (id === "nav-road-route246" || id === "nav-road-shibuya-roppongi-dori") {
        medW = 1.0;
      }
      return (lanes * 2 * laneW + shW * 2 + medW) * 0.5;
    };

    const allCorridorDatas = getOpenDataCurvedRoadCorridors().map((c) => {
      const curve = new THREE.CatmullRomCurve3(
        c.points.map((p) => new THREE.Vector3(p.x, 0, p.z)),
        false,
        "centripetal",
        0.5,
      );
      const testHalfDriveable = getTestHalfDriveable(c.id, c.widthMeters);
      const sampleCount = Math.max(40, Math.ceil(curve.getLength() / 2.0));
      return {
        id: c.id,
        testHalfDriveable,
        curve,
        length: curve.getLength(),
        sampledPts: curve.getPoints(sampleCount),
      };
    });

    const isSafeShibuyaStreetPropPosition = (
      px: number,
      pz: number,
      options?: {
        minRoadGap?: number;
        minPropGap?: number;
        requireSidewalk?: boolean;
        skipIntersectionExclusion?: boolean;
      },
    ): boolean => {
      const minRoadGap = options?.minRoadGap ?? 2.2;
      const minPropGap = options?.minPropGap ?? 8.0;
      const requireSidewalk = options?.requireSidewalk ?? false;
      const skipIntersectionExclusion = options?.skipIntersectionExclusion ?? false;

      // 丸の内・日比谷直線道路エリア（x > -440）の車道重複除外
      const isInsideMarunouchiStraightPlanes = px > -440;
      if (isInsideMarunouchiStraightPlanes) {
        return false;
      }

      if (!skipIntersectionExclusion) {
        // 交差点開口部・交差ゾーン内の除外
        const isInsideIntersectionZone = shibuyaIntersectionExclusionZones.some((ez) => {
          const dx = px - ez.x;
          const dz = pz - ez.z;
          return dx * dx + dz * dz < ez.radius * ez.radius;
        });
        if (isInsideIntersectionZone) {
          return false;
        }

        // 交差点パッド AABB 内の除外
        const inInter = testIntersectionPads.some(
          (p) => px >= p.minX && px <= p.maxX && pz >= p.minZ && pz <= p.maxZ,
        );
        if (inInter) {
          return false;
        }
      }

      // 直交道路 AABB 内の除外
      const inStraight = testStraightPlanes.some(
        (p) => px >= p.minX && px <= p.maxX && pz >= p.minZ && pz <= p.maxZ,
      );
      if (inStraight) {
        return false;
      }

      // スプライン道路路面メッシュへの Raycast チェック（坂道標高 y <= 15m に対応するため y = 60.0m 上空から真下照射）
      propRaycaster.set(new THREE.Vector3(px, 60.0, pz), propRayDown);
      const roadHits = propRaycaster.intersectObjects(shibuyaCurvedRoadMeshes, false);
      const hasRoadHit = roadHits.length > 0;
      if (hasRoadHit) {
        return false;
      }

      // 全コリドーの車道（testHalfDriveable）内侵入を絶対に防ぐ
      for (const cd of allCorridorDatas) {
        let minDistSq = Infinity;
        for (let i = 0; i < cd.sampledPts.length - 1; i++) {
          const a = cd.sampledPts[i];
          const b = cd.sampledPts[i + 1];
          const dx = b.x - a.x;
          const dz = b.z - a.z;
          const lenSq = dx * dx + dz * dz;
          const isNonDegenerate = lenSq > 1e-8;
          const t = isNonDegenerate
            ? Math.max(0, Math.min(1, ((px - a.x) * dx + (pz - a.z) * dz) / lenSq))
            : 0;
          const distSq = (px - (a.x + dx * t)) ** 2 + (pz - (a.z + dz * t)) ** 2;
          const isCloser = distSq < minDistSq;
          if (isCloser) {
            minDistSq = distSq;
          }
        }
        const dist = Math.sqrt(minDistSq);
        const gap = dist - cd.testHalfDriveable;
        const isTooCloseToRoad = gap < minRoadGap;
        if (isTooCloseToRoad) {
          return false;
        }
      }

      // 歩道メッシュの直上確認（必要な場合）
      if (requireSidewalk) {
        const swHits = propRaycaster.intersectObjects(shibuyaSidewalkMeshes, false);
        const hasSidewalkHit = swHits.length > 0;
        if (!hasSidewalkHit) {
          return false;
        }
      }

      // PLATEAU 建築物（外側 1.5m）との非干渉判定
      for (const b of SHIBUYA_PLATEAU_BUILDINGS) {
        const dx = Math.max(0, Math.abs(px - b.localX) - b.width * 0.5);
        const dz = Math.max(0, Math.abs(pz - b.localZ) - b.depth * 0.5);
        const distToBldg = Math.hypot(dx, dz);
        const isTooCloseToBuilding = distToBldg < 1.5;
        if (isTooCloseToBuilding) {
          return false;
        }
      }

      // センター街エリア（x ∈ [-1340, -1010], z ∈ [115, 265] かつセンター街道路から 14m 以内）の除外
      const isInsideCenterGaiBox = px >= -1340 && px <= -1010 && pz >= 115 && pz <= 265;
      if (isInsideCenterGaiBox) {
        const centerGaiCorridor = allCorridorDatas.find(
          (c) => c.id === "nav-road-shibuya-center-gai",
        );
        const hasCenterGai = Boolean(centerGaiCorridor);
        if (hasCenterGai) {
          let minCgDistSq = Infinity;
          for (const pt of centerGaiCorridor!.sampledPts) {
            const dSq = (px - pt.x) ** 2 + (pz - pt.z) ** 2;
            const isCloser = dSq < minCgDistSq;
            if (isCloser) {
              minCgDistSq = dSq;
            }
          }
          const isNearCenterGai = Math.sqrt(minCgDistSq) < 14.0;
          if (isNearCenterGai) {
            return false;
          }
        }
      }

      // JR山手線ガード下2箇所（スクランブル〜宮益坂下・玉川通り）の除外
      const isInsideJrUnderpass =
        (px >= -912 && px <= -878 && pz >= 242 && pz <= 278) ||
        (px >= -872 && px <= -838 && pz >= 445 && pz <= 490);
      if (isInsideJrUnderpass) {
        return false;
      }

      // 既存樹木・街灯・標識柱との最小距離チェック
      const minPropGapSq = minPropGap * minPropGap;
      for (const prop of placedShibuyaProps) {
        const distSq = (px - prop.x) ** 2 + (pz - prop.z) ** 2;
        const isTooCloseToProp = distSq < minPropGapSq;
        if (isTooCloseToProp) {
          return false;
        }
      }

      return true;
    };

    const shibuyaRadialCorridors = allCorridorDatas.filter((c) =>
      shibuyaRadialRoadIds.includes(c.id),
    );

    // A. 主要交差点の歩道角への信号機配置（街路樹・街灯より先に交差点信号を確保し、視認遮蔽を防止）
    const shibuyaIntersections = [
      {
        x: -968.0,
        z: 263.0,
        rotY: -Math.PI / 2,
        nameJa: "渋谷駅前スクランブル交差点",
        nameEn: "Shibuya Scramble Crossing",
      },
      {
        x: -1014.0,
        z: 286.0,
        rotY: Math.PI / 2,
        nameJa: "渋谷駅ハチ公前",
        nameEn: "Hachiko Entrance",
      },
      {
        x: -993.0,
        z: 249.0,
        rotY: 0,
        nameJa: "渋谷駅前・QFRONT前",
        nameEn: "Shibuya Station Front",
      },
      {
        x: -968.0,
        z: 282.0,
        rotY: Math.PI,
        nameJa: "渋谷駅ハチ公広場北",
        nameEn: "Hachiko Sq. North",
      },
      {
        x: -802.0,
        z: 232.0,
        rotY: Math.PI,
        nameJa: "宮益坂下交差点",
        nameEn: "Miyamasuzaka-shita",
      },
      {
        x: -794.0,
        z: 253.0,
        rotY: 0,
        nameJa: "宮益坂下・明治通り",
        nameEn: "Miyamasuzaka-shita",
      },
      {
        x: -758.0,
        z: 418.0,
        rotY: Math.PI,
        nameJa: "渋谷駅東口・国道246号",
        nameEn: "Shibuya Sta. East (R246)",
      },
      {
        x: -776.0,
        z: 456.0,
        rotY: 0,
        nameJa: "渋谷警察署前・明治通り",
        nameEn: "Shibuya Police Sta.",
      },
      {
        x: -972.0,
        z: 505.0,
        rotY: 0,
        nameJa: "セルリアンタワー前・R246",
        nameEn: "Cerulean Tower (R246)",
      },
      {
        x: -1140.0,
        z: 282.0,
        rotY: Math.PI / 3,
        nameJa: "SHIBUYA 109前",
        nameEn: "Shibuya 109",
      },
      {
        x: -1140.0,
        z: 262.0,
        rotY: -Math.PI / 3,
        nameJa: "道玄坂入口・109前",
        nameEn: "Dogenzaka Ent.",
      },
      {
        x: -1271.0,
        z: 349.0,
        rotY: -Math.PI / 4,
        nameJa: "道玄坂中腹",
        nameEn: "Dogenzaka",
      },
      {
        x: -1426.0,
        z: 650.0,
        rotY: -Math.PI * 0.7,
        nameJa: "道玄坂上交差点",
        nameEn: "Dogenzaka-ue",
      },
      {
        x: -660.0,
        z: 209.0,
        rotY: Math.PI,
        nameJa: "渋谷郵便局前・宮益坂",
        nameEn: "Shibuya Post Office",
      },
      {
        x: -518.0,
        z: 186.0,
        rotY: Math.PI * 0.5,
        nameJa: "宮益坂上交差点",
        nameEn: "Miyamasuzaka-ue",
      },
      {
        x: -1110.0,
        z: -29.0,
        rotY: Math.PI * 0.6,
        nameJa: "渋谷PARCO前",
        nameEn: "Shibuya PARCO",
      },
      {
        x: -1010.2,
        z: 108.0,
        rotY: -2.72,
        nameJa: "公園通り・神南一丁目",
        nameEn: "Koen-dori Jinnan 1",
      },
      {
        x: -1145.0,
        z: -102.0,
        rotY: 0.64,
        nameJa: "渋谷区役所前・公園通り",
        nameEn: "Shibuya City Office",
      },
      {
        x: -1279.6,
        z: 183.9,
        rotY: -2.07,
        nameJa: "文化村通り・東急本店前",
        nameEn: "Bunkamura-dori",
      },
      {
        x: -1405.1,
        z: 90.7,
        rotY: 1.05,
        nameJa: "松濤二丁目入口交差点",
        nameEn: "Shoto 2-chome",
      },
      {
        x: -600.2,
        z: 319.6,
        rotY: 2.53,
        nameJa: "金王坂中腹・渋谷二丁目",
        nameEn: "Konnozaka Shibuya 2",
      },
      {
        x: -530.3,
        z: 261.3,
        rotY: -0.56,
        nameJa: "金王坂上・渋谷二丁目東",
        nameEn: "Konnozaka-ue",
      },
      {
        x: -577.0,
        z: 599.0,
        rotY: 0.84,
        nameJa: "明治通り・並木橋方面",
        nameEn: "Meiji-dori Namikibashi",
      },
      {
        x: -1104.2,
        z: -21.1,
        rotY: -2.52,
        nameJa: "井の頭通り・宇田川町",
        nameEn: "Inokashira Udagawacho",
      },
    ];

    const shibuyaSignalController = this.roadBuilder.getSignalController();
    const shibuyaRoadPolylines: Point2D[][] = allCorridorDatas.map((cd) =>
      cd.sampledPts.map((pt) => ({ x: pt.x, z: pt.z })),
    );
    const shibuyaJunctionPolys: Point2D[][] = this.laneGraph.junctions
      .filter((j) => j.x < -395 && j.boundaryPolygon.length >= 3)
      .map((j) => j.boundaryPolygon);

    for (let sigIdx = 0; sigIdx < shibuyaIntersections.length; sigIdx++) {
      const inter = shibuyaIntersections[sigIdx];
      const isSafe = isSafeShibuyaStreetPropPosition(inter.x, inter.z, {
        minRoadGap: 0.25,
        minPropGap: 6.0,
        requireSidewalk: true,
        skipIntersectionExclusion: true,
      });
      if (isSafe) {
        const alignedRotY = alignSignalYawToRoadOverhang(
          inter.x,
          inter.z,
          inter.rotY,
          shibuyaRoadPolylines,
          shibuyaJunctionPolys,
        );
        const binding = resolveSignalIntersectionBinding(
          inter.x,
          inter.z,
          alignedRotY,
          this.laneGraph.junctions,
        );
        const managed = this.roadBuilder.props.createManagedTrafficLight(
          inter.x,
          inter.z,
          alignedRotY,
          {
            intersectionNameJa: inter.nameJa,
            intersectionNameEn: inter.nameEn,
            activeSignal: binding.axisGroup === "axis_a" ? "green" : "red",
            showArrowSignal: !binding.isScramble,
            armLengthMeters: 4.1,
            hasDualPedestrianHeads: true,
            includePointLight: false,
          },
          {
            id: `shibuya_sig_${sigIdx}`,
            intersectionId: binding.intersectionId,
            axisGroup: binding.axisGroup,
          },
        );
        if (binding.intersectionId.startsWith("standalone_")) {
          managed.handle.worldX = inter.x;
          managed.handle.worldZ = inter.z;
          managed.handle.worldRotationY = alignedRotY;
          managed.handle.stopLineBeforePoleM = 6.0;
          managed.handle.maxLateralWidthM = 12.0;
          managed.handle.isMidblockSpatial = true;
        }
        shibuyaSignalController.registerSignal(managed.handle, {
          isScramble: binding.isScramble,
          timing: { phaseOffsetSec: binding.phaseOffsetSec },
        });
        const signalGroundY = sampleShibuyaTerrainY(inter.x, inter.z);
        managed.group.position.y = signalGroundY;
        managed.group.userData.usesTerrainElevation = true;
        this.group.add(managed.group);
        placedShibuyaProps.push({ x: inter.x, z: inter.z });

        // 渋谷交差点の信号支柱へ物理コライダーを付与（すり抜け防止）
        const shibuyaSignalColDesc = this.createCylinderDesc(rapier, 2.5, 0.16)
          .setTranslation(inter.x, signalGroundY + 2.5, inter.z)
          .setFriction(0.4)
          .setRestitution(0.12);
        this.registerCollider(
          world.createCollider(shibuyaSignalColDesc, this.worldOriginStaticBody),
          true,
        );
      }
    }

    // B. 樹木の配置: s = 22m .. totalLen - 22m（30m 間隔、offset = ±(testHalfDriveable + 2.35m)）
    for (const corridor of shibuyaRadialCorridors) {
      const totalLen = corridor.length;
      const isShort = totalLen < 44;
      if (isShort) {
        continue;
      }
      for (let s = 22; s <= totalLen - 22; s += 30) {
        const u = s / totalLen;
        const pt = corridor.curve.getPointAt(u);
        const tan = corridor.curve.getTangentAt(u).normalize();
        const norm = new THREE.Vector3(tan.z, 0, -tan.x);

        for (const sideSign of [-1, 1]) {
          const offsetDist = corridor.testHalfDriveable + 2.35;
          const px = pt.x + norm.x * (sideSign * offsetDist);
          const pz = pt.z + norm.z * (sideSign * offsetDist);

          const isSidewalkRequiredCorridor =
            corridor.id === "nav-road-shibuya-koen-dori" ||
            corridor.id === "nav-road-shibuya-dogenzaka" ||
            corridor.id === "nav-road-shibuya-bunkamura-dori" ||
            corridor.id === "nav-road-shibuya-miyamasuzaka";
          const isSafe = isSafeShibuyaStreetPropPosition(px, pz, {
            minRoadGap: 2.2,
            minPropGap: 8.0,
            requireSidewalk: isSidewalkRequiredCorridor,
          });
          if (isSafe) {
            this.createGinkgoTree(px, pz, treeIndex++, world, rapier, streetPropsBody);
            placedShibuyaProps.push({ x: px, z: pz });
          }
        }
      }
    }

    // C. 街灯の配置: s = 36m .. totalLen - 22m（45m 間隔、offset = ±(testHalfDriveable + 2.35m)）
    for (const corridor of shibuyaRadialCorridors) {
      const totalLen = corridor.length;
      const isShort = totalLen < 58;
      if (isShort) {
        continue;
      }
      for (let s = 36; s <= totalLen - 22; s += 45) {
        const u = s / totalLen;
        const pt = corridor.curve.getPointAt(u);
        const tan = corridor.curve.getTangentAt(u).normalize();
        const norm = new THREE.Vector3(tan.z, 0, -tan.x);

        for (const sideSign of [-1, 1]) {
          const offsetDist = corridor.testHalfDriveable + 2.35;
          const px = pt.x + norm.x * (sideSign * offsetDist);
          const pz = pt.z + norm.z * (sideSign * offsetDist);

          const isSidewalkRequiredCorridor =
            corridor.id === "nav-road-shibuya-koen-dori" ||
            corridor.id === "nav-road-shibuya-dogenzaka" ||
            corridor.id === "nav-road-shibuya-bunkamura-dori" ||
            corridor.id === "nav-road-shibuya-miyamasuzaka";
          const isSafe = isSafeShibuyaStreetPropPosition(px, pz, {
            minRoadGap: 2.0,
            minPropGap: 8.0,
            requireSidewalk: isSidewalkRequiredCorridor,
          });
          if (isSafe) {
            const toRoadX = pt.x - px;
            const toRoadZ = pt.z - pz;
            const lampYaw = Math.atan2(-toRoadZ, toRoadX);
            this.createStreetLamp(px, pz, world, rapier, streetPropsBody, {
              rotationY: lampYaw,
              roadName: corridor.id,
            });
            placedShibuyaProps.push({ x: px, z: pz });
          }
        }
      }
    }

    // Blender CLI 生成 GLB 街路樹モデルの非同期ロード＆全スロットへの展開
    if (!this.deferGlbLoads) {
      this.glbLoadPromises.push(this.loadBlenderStreetTreeGlb());
    }

    // 街灯（丸の内・行幸通り・仲通りは黒鋳鉄2灯ランタン、日比谷通り・内堀通り幹線はLEDコブラ照明灯）
    for (let z = 18; z < 245; z += 35) {
      const isNearNakadori = Math.abs(z - 165) < 15;
      if (isNearNakadori) {
        continue;
      }
      this.createStreetLamp(-12.8, z, world, rapier, streetPropsBody, {
        rotationY: 0,
        roadName: "行幸通り",
      });
      this.createStreetLamp(12.8, z, world, rapier, streetPropsBody, {
        rotationY: Math.PI,
        roadName: "行幸通り",
      });
    }
    // 街灯（丸の内都心ブロック x=-240 〜 x=+240: 仲通り・日比谷通り・皇居外苑広場）
    for (let x = -240; x <= 240; x += 65) {
      const isNearIntersection =
        Math.abs(x) < 22 ||
        Math.abs(x - -156) < 18 ||
        Math.abs(x - 156) < 18 ||
        Math.abs(x - -268) < 22 ||
        Math.abs(x - 270) < 22;
      if (isNearIntersection) {
        continue;
      }
      this.createStreetLamp(x, 165 - 8.8, world, rapier, streetPropsBody, {
        rotationY: -Math.PI / 2,
        roadName: "丸の内仲通り",
      });
      this.createStreetLamp(x, 250 - 14.2, world, rapier, streetPropsBody, {
        rotationY: -Math.PI / 2,
        roadName: "日比谷通り",
      });
      if (Math.abs(x) < 160 && !isNearCurvedRoadway(x, 365 + 11.2)) {
        this.createStreetLamp(x, 365 + 11.2, world, rapier, streetPropsBody, {
          rotationY: Math.PI / 2,
          roadName: "内堀通り",
        });
      }
    }

    // 行幸通り石造ボラード（BarrierSystem へ統合）
    this.buildGraniteBollards(world, rapier, streetPropsBody);

    // 統一道路附属物システム群（カーブミラー・反射ボラード・地上変圧器・消火栓・ハンドホール・バス停・郵便ポスト・案内板・パーキングメーター・ベンチ）
    this.buildUnifiedJapaneseRoadAccessories(world, rapier, streetPropsBody);

    // 日本の街並み J1: 通り沿い電柱（InstancedMesh）＋カテナリー架空電線ネットワーク（エリア別密度・丸の内地中化対応）
    this.buildJapaneseUtilityPoleNetwork();

    // 日本の街並み J2: 矩形補修パッチ・歩道線状/点状点字ブロック・車道マンホール/側溝グレーチング統合バッチ
    this.buildJapaneseRoadSurfaceDetails();

    // 日本の街並み J3: 1階の作り分け（庇・シャッター・ガラス面・看板スペース・丸の内石調ピラスター）統合 InstancedMesh
    this.buildJapaneseGroundFloorDetails();

    // 日本の街並み J4: 屋上プロップ（空調室外機・給水タンク・冷却塔・通信アンテナ・塔屋）統合 InstancedMesh
    this.buildJapaneseRooftopProps();

    // コアエリア 4系統インフラ（街灯・防護安全・路面/地下ユーティリティ・沿道ファニチャー）を InstancedMesh へバッチ結合
    this.group.add(this.lightingSystem.bakeInstancedBatches());
    this.group.add(this.barrierSystem.bakeInstancedBatches());
    this.group.add(this.utilitySystem.bakeInstancedBatches());
    this.group.add(this.furnitureSystem.bakeInstancedBatches());
  }

  /**
   * グラフィック品質プリセット（High / Medium / Low）を都市プロップ（電柱・架空電線・道路サーフェス詳細・1階建築ディテール等）へ反映する。
   */
  public setGraphicsQuality(quality: GraphicsQuality): void {
    this.currentGraphicsQuality = quality;
    this.sharedArchUniforms.uFacadeDetailQuality.value = resolveFacadeDetailQualityLevel(quality);
    this.utilityPoleSystem.setGraphicsQuality(quality);
    this.roadSurfaceSystem.setGraphicsQuality(quality);
    this.groundFloorSystem.setGraphicsQuality(quality);
    this.streetPropsSystem.setGraphicsQuality(quality);
    this.rooftopPropsSystem.setGraphicsQuality(quality);
    this.enoshimaSceneBuilder?.setGraphicsQuality(quality);
    const hasValidFocus = !Number.isNaN(this.lastCulledFocusPos.x);
    if (hasValidFocus) {
      const prevFocus = this.lastCulledFocusPos.clone();
      this.updateDistanceCulling(prevFocus, this.lastCulledMaxDrawDistance || 380, true);
    }
  }

  public getUtilityPoleSummary(): UtilityPoleNetworkSummary {
    return this.utilityPoleSystem.getSummary();
  }

  public getRoadSurfaceSummary(): JapaneseRoadSurfaceSummary {
    return this.roadSurfaceSystem.getSummary();
  }

  public getGroundFloorSummary(): GroundFloorFeatureSummary {
    return this.groundFloorSystem.getSummary();
  }

  public getStreetPropsSummary(): JapaneseStreetPropsSummary {
    return this.streetPropsSystem.getSummary();
  }

  public getRooftopPropsSummary(): JapaneseRooftopPropsSummary {
    return this.rooftopPropsSystem.getSummary();
  }

  public getStreetTreeVariations(): ReadonlyArray<StreetTreeVariation> {
    return this.treeSlots.map((slot) => slot.variation);
  }

  /**
   * 日本の街並み J4: 既存道路・歩道・エリア情報に沿って日本固有プロップ（自販機・歩行者ガードパイプ・道路標識・バス停）を構築する。
   */
  private buildJapaneseStreetProps(): void {
    const swSys = this.roadBuilder.getSidewalkSystem();
    const swNetwork = swSys.getSidewalkNetwork();

    const occupiedPoints: Array<{ x: number; z: number }> = [];
    const existingSignPoints: Array<{ x: number; z: number }> = [];
    const existingBusStopPoints: Array<{ x: number; z: number }> = [];

    for (const sig of this.roadBuilder.getSignalController().getAllSignalHandles()) {
      occupiedPoints.push({ x: sig.group.position.x, z: sig.group.position.z });
    }
    for (const lamp of this.lightingSystem.getAllPlacements()) {
      occupiedPoints.push({ x: lamp.x, z: lamp.z });
    }
    for (const bar of this.barrierSystem.getAllPlacements()) {
      occupiedPoints.push({ x: bar.x, z: bar.z });
    }
    for (const util of this.utilitySystem.getAllPlacements()) {
      occupiedPoints.push({ x: util.x, z: util.z });
    }
    for (const pole of this.utilityPoleSystem.getAllPlacements()) {
      occupiedPoints.push({ x: pole.x, z: pole.z });
    }
    for (const furn of this.furnitureSystem.getAllPlacements()) {
      occupiedPoints.push({ x: furn.x, z: furn.z });
      const isBusStop = furn.type === "bus_stop_toei" || furn.type === "bus_stop_tokyu";
      if (isBusStop) {
        existingBusStopPoints.push({ x: furn.x, z: furn.z });
      }
    }
    for (const tree of this.treeSlots) {
      occupiedPoints.push({ x: tree.slotGroup.position.x, z: tree.slotGroup.position.z });
    }
    for (const sign of this.builtSignInstances) {
      existingSignPoints.push({ x: sign.group.position.x, z: sign.group.position.z });
    }

    const isInsideBuilding = (px: number, pz: number, marginM: number): boolean => {
      if (px < -395) {
        for (let i = 0; i < SHIBUYA_PLATEAU_BUILDINGS.length; i += 1) {
          const b = SHIBUYA_PLATEAU_BUILDINGS[i]!;
          const dx = Math.max(0, Math.abs(px - b.localX) - b.width * 0.5);
          const dz = Math.max(0, Math.abs(pz - b.localZ) - b.depth * 0.5);
          if (Math.hypot(dx, dz) < marginM) {
            return true;
          }
        }
      }
      return false;
    };

    const summary = this.streetPropsSystem.build({
      sidewalkSegments: swNetwork.segments,
      laneGraph: this.laneGraph,
      sampleGroundY: (x, z) => (x < -395 ? sampleShibuyaTerrainY(x, z) : 0),
      isPointOnSidewalk: (x, z) => swSys.isPointOnSidewalk(x, z),
      isBlockedByRoad: (x, z, clearance) => this.isPointOnDrivableRoad(x, z, clearance),
      occupiedPoints,
      existingSignPoints,
      existingBusStopPoints,
      isInsideBuilding,
      quality: this.currentGraphicsQuality,
      initialWindowLightFactor: this.sharedArchUniforms.uWindowLightFactor.value,
    });
    this.group.add(this.streetPropsSystem.group);

    logger.info(
      "roads",
      "japanese_street_props.built",
      "日本の街並み 沿道プロップ統合バッチを構築",
      {
        seed: summary.seed,
        quality: summary.quality,
        vendingMachineCount: summary.vendingMachineCount,
        vendingRecycleBinCount: summary.vendingRecycleBinCount,
        guardrailModuleCount: summary.guardrailModuleCount,
        roadSignCount: summary.roadSignCount,
        busShelterCount: summary.busShelterCount,
        busStopPoleCount: summary.busStopPoleCount,
        totalProps: summary.totalProps,
        totalDrawCalls: summary.totalDrawCalls,
        visibleDrawCalls: summary.visibleDrawCalls,
      },
    );
  }

  /**
   * 日本の街並み J4: 全都市のプロシージャル建物（丸の内・広域拡張・渋谷商業・大東京外周28チャンク）から
   * フラット屋上形状と厳密な屋上標高を抽出し、屋上プロップ（空調室外機・給水タンク・冷却塔・アンテナ・塔屋）を配置する。
   */
  private buildJapaneseRooftopProps(): void {
    const targets: RooftopBuildingTarget[] = [];
    const seenIds = new Set<string>();

    // 1. 丸の内・渋谷・広域拡張のプロシージャル高層・中層ビル群
    for (let i = 0; i < this.plateauBuildingGroups.length; i += 1) {
      const bGroup = this.plateauBuildingGroups[i]!;
      if (bGroup.userData?.permanentlyHiddenByGlb === true) {
        continue;
      }
      const buildingId = (bGroup.userData?.buildingId as string | undefined) ?? bGroup.name ?? "";
      if (!buildingId || seenIds.has(buildingId)) {
        continue;
      }

      let highestBoxTopY = -Infinity;
      let topBoxW = 0;
      let topBoxD = 0;
      let maxBaseArea = 0;
      let hasCornerBeacons = false;
      let hasCenterBeacon = false;

      for (let c = 0; c < bGroup.children.length; c += 1) {
        const mesh = bGroup.children[c] as THREE.Mesh;
        if (!mesh.isMesh) {
          continue;
        }
        const isSphereBeacon = mesh.geometry instanceof THREE.SphereGeometry;
        if (isSphereBeacon) {
          if (Math.hypot(mesh.position.x, mesh.position.z) > 1.5) {
            hasCornerBeacons = true;
          } else {
            hasCenterBeacon = true;
          }
          continue;
        }
        const params = (mesh.geometry as THREE.BoxGeometry)?.parameters;
        if (
          !params ||
          typeof params.width !== "number" ||
          typeof params.height !== "number" ||
          typeof params.depth !== "number"
        ) {
          continue;
        }
        const area = params.width * params.depth;
        if (area > maxBaseArea) {
          maxBaseArea = area;
        }
        const topY = bGroup.position.y + mesh.position.y + params.height * 0.5;
        if (topY > highestBoxTopY) {
          highestBoxTopY = topY;
          topBoxW = params.width;
          topBoxD = params.depth;
        }
      }

      const measuredH =
        typeof bGroup.userData?.measuredHeight === "number" ? bGroup.userData.measuredHeight : 36;
      if (!Number.isFinite(highestBoxTopY) || topBoxW < 6.5 || topBoxD < 6.5) {
        continue;
      }

      const hasExistingCrown = maxBaseArea > 0 && topBoxW * topBoxD < maxBaseArea * 0.85;
      seenIds.add(buildingId);
      targets.push({
        buildingId,
        source: "core_procedural",
        x: bGroup.position.x,
        z: bGroup.position.z,
        roofTopY: highestBoxTopY,
        roofWidth: topBoxW,
        roofDepth: topBoxD,
        buildingHeight: measuredH,
        rotY: bGroup.rotation.y,
        roofShape: "flat",
        hasExistingCrown,
        hasCornerBeacons,
        hasCenterBeacon,
        usage: typeof bGroup.userData?.usage === "string" ? bGroup.userData.usage : undefined,
      });
    }

    // 2. 渋谷沿道商業ビル群（センター街・公園通り・道玄坂・宮益坂）
    const streetscapeGroupNames = [
      "ShibuyaCenterGaiInfrastructure",
      "ShibuyaKoenDoriStreetscapeGroup",
      "ShibuyaDogenzakaStreetscapeGroup",
      "ShibuyaMiyamasuzakaStreetscapeGroup",
    ];
    for (let gIdx = 0; gIdx < streetscapeGroupNames.length; gIdx += 1) {
      const distGroup = this.group.getObjectByName(streetscapeGroupNames[gIdx]!);
      if (!distGroup) {
        continue;
      }
      const anchorX = distGroup.position.x;
      const anchorY = distGroup.position.y;
      const anchorZ = distGroup.position.z;
      for (let c = 0; c < distGroup.children.length; c += 1) {
        const child = distGroup.children[c] as THREE.Mesh;
        if (!child.isMesh) {
          continue;
        }
        const name = child.name || "";
        const isCommercialBldg =
          name.startsWith("CenterGaiCommercialBuilding_") ||
          name.startsWith("Koen") ||
          name.startsWith("Dogenzaka") ||
          name.startsWith("Miyamasuzaka");
        if (!isCommercialBldg || seenIds.has(name)) {
          continue;
        }
        const params = (child.geometry as THREE.BoxGeometry)?.parameters;
        if (
          !params ||
          typeof params.width !== "number" ||
          typeof params.height !== "number" ||
          typeof params.depth !== "number"
        ) {
          continue;
        }
        const wx = anchorX + child.position.x;
        const wz = anchorZ + child.position.z;
        const roofTopY = anchorY + child.position.y + params.height * 0.5;
        seenIds.add(name);
        targets.push({
          buildingId: name,
          source: "shibuya_streetscape",
          x: wx,
          z: wz,
          roofTopY,
          roofWidth: params.width,
          roofDepth: params.depth,
          buildingHeight: Math.max(8, params.height - 3.0),
          rotY: child.rotation.y,
          roofShape: "flat",
          hasExistingCrown: false,
          hasCornerBeacons: false,
          hasCenterBeacon: false,
          usage: "商業施設",
        });
      }
    }

    // 3. 大東京 10 倍拡張の外周 28 チャンクビル群（約 2,200 棟の遠景・高所フラット屋上）
    const outerRoofs = this.greaterTokyoExpansion?.outerBuildingRooftops ?? [];
    for (let i = 0; i < outerRoofs.length; i += 1) {
      const r = outerRoofs[i]!;
      if (seenIds.has(r.buildingId)) {
        continue;
      }
      seenIds.add(r.buildingId);
      targets.push({
        buildingId: r.buildingId,
        source: "greater_tokyo_outer",
        x: r.x,
        z: r.z,
        roofTopY: r.roofTopY,
        roofWidth: r.w,
        roofDepth: r.d,
        buildingHeight: r.h,
        rotY: r.yaw,
        roofShape: "flat",
        hasExistingCrown: false,
        hasCornerBeacons: false,
        hasCenterBeacon: false,
      });
    }

    const summary = this.rooftopPropsSystem.build({
      buildings: targets,
      quality: this.currentGraphicsQuality,
    });
    this.group.add(this.rooftopPropsSystem.group);

    logger.info(
      "city",
      "japanese_rooftop_props.built",
      "日本の街並み 屋上プロップ統合バッチを構築",
      {
        seed: summary.seed,
        quality: summary.quality,
        eligibleBuildingCount: summary.eligibleBuildingCount,
        hvacUnitCount: summary.hvacUnitCount,
        waterTankCount: summary.waterTankCount,
        coolingTowerCount: summary.coolingTowerCount,
        antennaCount: summary.antennaCount,
        penthouseCount: summary.penthouseCount,
        totalProps: summary.totalProps,
        totalDrawCalls: summary.totalDrawCalls,
        visibleDrawCalls: summary.visibleDrawCalls,
      },
    );
  }

  /**
   * 日本の街並み J3（ファサードと1階）の 3D 1階建築ディテール（庇・シャッター・ガラス面・看板スペース・丸の内石調ピラスター）を構築する。
   * 既存の丸の内・渋谷・広域拡張ビル群から対象建物を収集し、最大 6 ドローコールの InstancedMesh バッチへ統合する。
   */
  private buildJapaneseGroundFloorDetails(): void {
    const targets: GroundFloorBuildingTarget[] = [];
    const seenIds = new Set<string>();

    // 1. 丸の内・渋谷・広域拡張のプロシージャルビル群
    for (let i = 0; i < this.plateauBuildingGroups.length; i += 1) {
      const bGroup = this.plateauBuildingGroups[i]!;
      if (bGroup.userData?.permanentlyHiddenByGlb === true) {
        continue;
      }
      const buildingId = (bGroup.userData?.buildingId as string | undefined) ?? bGroup.name ?? "";
      if (!buildingId || seenIds.has(buildingId)) {
        continue;
      }

      // グループ内の最大ベース BoxGeometry から実寸 (w, d) を取得
      let maxW = 0;
      let maxD = 0;
      for (let c = 0; c < bGroup.children.length; c += 1) {
        const mesh = bGroup.children[c] as THREE.Mesh;
        if (!mesh.isMesh) {
          continue;
        }
        const params = (mesh.geometry as THREE.BoxGeometry)?.parameters;
        if (params && typeof params.width === "number" && typeof params.depth === "number") {
          if (params.width * params.depth > maxW * maxD) {
            maxW = params.width;
            maxD = params.depth;
          }
        }
      }
      const measuredH =
        typeof bGroup.userData?.measuredHeight === "number" ? bGroup.userData.measuredHeight : 36;
      if (maxW < 6 || maxD < 6 || measuredH < 6) {
        continue;
      }
      const bx = bGroup.position.x;
      const bz = bGroup.position.z;
      const groundY = bx < -395 ? sampleShibuyaTerrainY(bx, bz) : 0;

      seenIds.add(buildingId);
      targets.push({
        buildingId,
        x: bx,
        z: bz,
        groundY,
        w: maxW,
        d: maxD,
        h: measuredH,
        rotY: bGroup.rotation.y,
        usage: typeof bGroup.userData?.usage === "string" ? bGroup.userData.usage : undefined,
      });
    }

    // 2. 渋谷沿道商業ビル群（センター街・公園通り・道玄坂・宮益坂）の 1F シャッター・ガラス面・高密度看板を補完
    const streetscapeGroupNames = [
      "ShibuyaCenterGaiInfrastructure",
      "ShibuyaKoenDoriStreetscapeGroup",
      "ShibuyaDogenzakaStreetscapeGroup",
      "ShibuyaMiyamasuzakaStreetscapeGroup",
    ];
    for (let gIdx = 0; gIdx < streetscapeGroupNames.length; gIdx += 1) {
      const distGroup = this.group.getObjectByName(streetscapeGroupNames[gIdx]!);
      if (!distGroup) {
        continue;
      }
      const anchorX = distGroup.position.x;
      const anchorZ = distGroup.position.z;
      for (let c = 0; c < distGroup.children.length; c += 1) {
        const child = distGroup.children[c] as THREE.Mesh;
        if (!child.isMesh) {
          continue;
        }
        const name = child.name || "";
        const isCommercialBldg =
          name.startsWith("CenterGaiCommercialBuilding_") ||
          name.startsWith("Koen") ||
          name.startsWith("Dogenzaka") ||
          name.startsWith("Miyamasuzaka");
        if (!isCommercialBldg || seenIds.has(name)) {
          continue;
        }
        const params = (child.geometry as THREE.BoxGeometry)?.parameters;
        if (
          !params ||
          typeof params.width !== "number" ||
          typeof params.depth !== "number" ||
          typeof params.height !== "number"
        ) {
          continue;
        }
        const wx = anchorX + child.position.x;
        const wz = anchorZ + child.position.z;
        const groundY = sampleShibuyaTerrainY(wx, wz);
        seenIds.add(name);
        targets.push({
          buildingId: name,
          x: wx,
          z: wz,
          groundY,
          w: params.width,
          d: params.depth,
          h: Math.max(8, params.height - 3.0),
          rotY: child.rotation.y,
          usage: "商業施設",
          skipAwnings: true,
        });
      }
    }

    const summary = this.groundFloorSystem.build({
      buildings: targets,
      isBlockedByRoad: (x, z, clearance) => this.isPointOnDrivableRoad(x, z, clearance),
      quality: this.currentGraphicsQuality,
      initialWindowLightFactor: this.sharedArchUniforms.uWindowLightFactor.value,
    });
    this.group.add(this.groundFloorSystem.group);

    logger.info("city", "japanese_ground_floor.built", "日本の街並み 1階建築ディテールを構築", {
      seed: summary.seed,
      quality: summary.quality,
      buildingCount: summary.buildingCount,
      awningCount: summary.awningCount,
      shutterCount: summary.shutterCount,
      glassFrontCount: summary.glassFrontCount,
      shibuyaSignCount: summary.shibuyaSignCount,
      marunouchiPlaqueCount: summary.marunouchiPlaqueCount,
      stonePilasterCount: summary.stonePilasterCount,
      totalDrawCalls: summary.totalDrawCalls,
      visibleDrawCalls: summary.visibleDrawCalls,
    });
  }

  /**
   * 日本の街並み J2（道路の日本化）統合バッチレイヤーを構築する。
   * LaneGraph と SidewalkNetwork を土台に、道路軸整列の矩形補修パッチ・歩道線状/点状点字ブロック・
   * 全道路のマンホール＆側溝グレーチング InstancedMesh ベイクを一括実行する（物理コライダー非干渉）。
   */
  private buildJapaneseRoadSurfaceDetails(): void {
    const markings = this.roadBuilder.getMarkings();
    const summary = this.roadSurfaceSystem.build({
      laneGraph: this.laneGraph,
      sidewalkNetwork: this.roadBuilder.getSidewalkSystem().getSidewalkNetwork(),
      cityRoot: this.group,
      brailleGuidanceMaterial: markings.getBrailleGuidanceMaterial(),
      brailleWarningMaterial: markings.getBrailleTileMaterial(),
      elevationSampler: sampleShibuyaTerrainY,
      elevationRegionFilter: (x) => x < -395,
      quality: this.currentGraphicsQuality,
    });
    this.group.add(this.roadSurfaceSystem.group);

    logger.info("roads", "japanese_road_surface.built", "日本の道路ディテール統合バッチを構築", {
      seed: summary.seed,
      repairPatchCount: summary.repairPatchCount,
      tactileGuidanceSegmentCount: summary.tactileGuidanceSegmentCount,
      tactileGuidanceTotalLengthM: summary.tactileGuidanceTotalLengthM,
      tactileJunctionPadCount: summary.tactileJunctionPadCount,
      batchedManholeCount: summary.batchedManholeCount,
      batchedGratingCount: summary.batchedGratingCount,
      originalSurfacePropDrawCalls: summary.originalSurfacePropDrawCalls,
      surfaceSystemDrawCalls: summary.surfaceSystemDrawCalls,
      netDrawCallDelta: summary.netDrawCallDelta,
    });
  }

  /**
   * SidewalkNetwork（SSOT）とエリア判定に基づき、日本の電柱＋カテナリー架空電線を
   * チャンク単位の InstancedMesh / バッチチューブとして構築する（車両物理コライダーへは干渉しない表示専用レイヤー）。
   */
  private buildJapaneseUtilityPoleNetwork(): void {
    const swSys = this.roadBuilder.getSidewalkSystem();
    const swNetwork = swSys.getSidewalkNetwork();

    // 既存ストリートプロップ（信号・街灯・ボラード・地上機器・ファニチャー・街路樹）の占有座標を収集
    const occupiedPoints: Array<{ x: number; z: number }> = [];
    for (const sig of this.roadBuilder.getSignalController().getAllSignalHandles()) {
      occupiedPoints.push({ x: sig.group.position.x, z: sig.group.position.z });
    }
    for (const lamp of this.lightingSystem.getAllPlacements()) {
      occupiedPoints.push({ x: lamp.x, z: lamp.z });
    }
    for (const bar of this.barrierSystem.getAllPlacements()) {
      occupiedPoints.push({ x: bar.x, z: bar.z });
    }
    for (const util of this.utilitySystem.getAllPlacements()) {
      occupiedPoints.push({ x: util.x, z: util.z });
    }
    for (const furn of this.furnitureSystem.getAllPlacements()) {
      occupiedPoints.push({ x: furn.x, z: furn.z });
    }
    for (const tree of this.treeSlots) {
      occupiedPoints.push({ x: tree.slotGroup.position.x, z: tree.slotGroup.position.z });
    }

    // 首都高速3号渋谷線 高架橋センターライン（桁下高さ ~9.2m への電柱突き刺しを防止）
    const shutokoCenterline: ReadonlyArray<readonly [number, number]> = [
      [-1625, 740],
      [-1530, 705],
      [-1440, 675],
      [-1346.6, 654.1],
      [-1267.8, 634.6],
      [-1177.4, 600.6],
      [-1091.2, 565.1],
      [-974.8, 519.7],
      [-901.4, 488.7],
      [-841.3, 464.0],
      [-762.8, 435.5],
      [-661.0, 422.1],
      [-611.9, 436.5],
      [-484.3, 428.3],
      [-380.0, 400.0],
    ];
    const shutokoClearanceSq = 11.2 * 11.2;
    const isUnderShutokoViaduct = (px: number, pz: number): boolean => {
      const isOutsideShutokoBox = px < -1640 || px > -365 || pz < 385 || pz > 755;
      if (isOutsideShutokoBox) {
        return false;
      }
      for (let i = 0; i < shutokoCenterline.length - 1; i += 1) {
        const ax = shutokoCenterline[i][0];
        const az = shutokoCenterline[i][1];
        const bx = shutokoCenterline[i + 1][0];
        const bz = shutokoCenterline[i + 1][1];
        const dx = bx - ax;
        const dz = bz - az;
        const lenSq = dx * dx + dz * dz;
        const t =
          lenSq > 1e-4 ? Math.max(0, Math.min(1, ((px - ax) * dx + (pz - az) * dz) / lenSq)) : 0;
        const qx = ax + dx * t;
        const qz = az + dz * t;
        const distSq = (px - qx) * (px - qx) + (pz - qz) * (pz - qz);
        if (distSq < shutokoClearanceSq) {
          return true;
        }
      }
      return false;
    };

    const isBlockedPosition = (px: number, pz: number): boolean => {
      // JR 山手線ガード下 2 箇所を除外
      const isInsideJrUnderpass =
        (px >= -912 && px <= -878 && pz >= 242 && pz <= 278) ||
        (px >= -872 && px <= -838 && pz >= 445 && pz <= 490);
      if (isInsideJrUnderpass) {
        return true;
      }
      // 首都高3号渋谷線高架橋直下を除外
      if (isUnderShutokoViaduct(px, pz)) {
        return true;
      }
      // スクランブル交差点・渋谷駅東口・109 Y字路コアを除外
      const majorPlazaZones: ReadonlyArray<readonly [number, number, number]> = [
        [-990.7, 275.8, 28],
        [-762.8, 435.5, 25],
        [-1159.4, 272.4, 22],
      ];
      for (let i = 0; i < majorPlazaZones.length; i += 1) {
        const [zx, zz, zr] = majorPlazaZones[i];
        const dx = px - zx;
        const dz = pz - zz;
        if (dx * dx + dz * dz < zr * zr) {
          return true;
        }
      }
      // 交差点ポリゴン内部を除外
      for (let i = 0; i < this.laneGraph.junctions.length; i += 1) {
        const j = this.laneGraph.junctions[i];
        if (
          Math.abs(px - j.x) <= j.widthX * 0.62 &&
          Math.abs(pz - j.z) <= j.depthZ * 0.62 &&
          isPointInPolygon2D(px, pz, j.boundaryPolygon)
        ) {
          return true;
        }
      }
      // 車道中心線からの最小離隔チェック（車道侵入ゼロ保証）
      for (let e = 0; e < this.laneGraph.edges.length; e += 1) {
        const samples = this.laneGraph.edges[e].samples;
        for (let i = 0; i < samples.length; i += 2) {
          const s = samples[i];
          const dx = px - s.x;
          const dz = pz - s.z;
          const minDist = s.width * 0.5 + 0.65;
          if (dx * dx + dz * dz < minDist * minDist) {
            return true;
          }
        }
      }
      // 渋谷 PLATEAU 建築物との離隔チェック（腕金の外壁めり込み防止）
      const isShibuyaRegion = px < -395;
      if (isShibuyaRegion) {
        for (let i = 0; i < SHIBUYA_PLATEAU_BUILDINGS.length; i += 1) {
          const b = SHIBUYA_PLATEAU_BUILDINGS[i];
          const dx = Math.max(0, Math.abs(px - b.localX) - b.width * 0.5);
          const dz = Math.max(0, Math.abs(pz - b.localZ) - b.depth * 0.5);
          if (Math.hypot(dx, dz) < 1.4) {
            return true;
          }
        }
      }
      return false;
    };

    const chunkGroups = this.utilityPoleSystem.buildFromSidewalks({
      sidewalkSegments: swNetwork.segments,
      sampleGroundY: (x, z) => (x < -395 ? sampleShibuyaTerrainY(x, z) : 0),
      isPointOnSidewalk: (x, z) => swSys.isPointOnSidewalk(x, z),
      isBlockedPosition,
      occupiedPoints,
      areaPolicyOverrides: this.utilityPoleAreaOverrides,
      quality: this.currentGraphicsQuality,
    });

    for (let i = 0; i < chunkGroups.length; i += 1) {
      this.group.add(chunkGroups[i]);
    }
  }

  public getCoreRoadInstancedBatchStats(): {
    lighting: { originalMeshCount: number; instancedDrawCalls: number };
    barriers: { originalMeshCount: number; instancedDrawCalls: number };
    utilities: { originalMeshCount: number; instancedDrawCalls: number };
    furniture: { originalMeshCount: number; instancedDrawCalls: number };
  } {
    return {
      lighting: this.lightingSystem.getInstancedBatchStats(),
      barriers: this.barrierSystem.getInstancedBatchStats(),
      utilities: this.utilitySystem.getInstancedBatchStats(),
      furniture: this.furnitureSystem.getInstancedBatchStats(),
    };
  }

  public disposeShibuyaOverlappingProceduralMeshes(): void {
    this.shibuyaProceduralBuilder.disposeOverlappingProceduralMeshes();
  }

  private buildGraniteBollards(
    world: RAPIER.World,
    rapier: typeof RAPIER,
    streetPropsBody: RAPIER.RigidBody,
  ): void {
    for (let z = 18; z <= 232; z += 12) {
      const isNearNakadori = Math.abs(z - 165) < 15;
      if (isNearNakadori) {
        continue;
      }
      for (const x of [-9.15, 9.15]) {
        const res = this.barrierSystem.placeBarrier({
          type: "granite_bollard",
          x,
          y: 0,
          z,
          rotationY: 0,
          label: "行幸通り御影石ボラード",
        });
        this.group.add(res.group);

        const bollardColDesc = this.createCylinderDesc(
          rapier,
          res.colliderHeight * 0.5,
          res.colliderRadius,
        )
          .setTranslation(x, res.colliderHeight * 0.5, z)
          .setFriction(0.45)
          .setRestitution(0.15);
        this.registerCollider(world.createCollider(bollardColDesc, streetPropsBody), true);
      }
    }
  }

  /**
   * SidewalkNetwork（SSOT）と LaneGraph・JunctionTopology に連動し、
   * 日本の都市道路に実在する安全施設・路面/地下インフラ・沿道公共交通/ストリートファニチャーを
   * 歩道施設帯上（車道非侵入・既存支柱離隔・地形密着）へ体系配置する。
   */
  private buildUnifiedJapaneseRoadAccessories(
    world: RAPIER.World,
    rapier: typeof RAPIER,
    streetPropsBody: RAPIER.RigidBody,
  ): void {
    const swSys = this.roadBuilder.getSidewalkSystem();
    const swNetwork = swSys.getSidewalkNetwork();
    const occupiedPts: Array<{ x: number; z: number }> = [];

    for (const sig of this.roadBuilder.getSignalController().getAllSignalHandles()) {
      occupiedPts.push({ x: sig.group.position.x, z: sig.group.position.z });
    }
    for (const lamp of this.lightingSystem.getAllPlacements()) {
      occupiedPts.push({ x: lamp.x, z: lamp.z });
    }
    for (const bar of this.barrierSystem.getAllPlacements()) {
      occupiedPts.push({ x: bar.x, z: bar.z });
    }
    for (const tree of this.treeSlots) {
      occupiedPts.push({ x: tree.slotGroup.position.x, z: tree.slotGroup.position.z });
    }

    const isSafeAccessorySidewalkSpot = (
      px: number,
      pz: number,
      minClearance = 3.2,
      allowIntersectionCorner = false,
    ): boolean => {
      if (!swSys.isPointOnSidewalk(px, pz)) {
        return false;
      }
      // JR 山手線ガード下 2 箇所を除外
      const isInsideJrUnderpass =
        (px >= -912 && px <= -878 && pz >= 242 && pz <= 278) ||
        (px >= -872 && px <= -838 && pz >= 445 && pz <= 490);
      if (isInsideJrUnderpass) {
        return false;
      }
      // 交差点ポリゴン内部を除外（隅切り歩道専用の安全配置時は除外せず車線離隔＋歩道ポリゴンで検証）
      if (!allowIntersectionCorner) {
        for (const j of this.laneGraph.junctions) {
          if (
            Math.abs(px - j.x) <= j.widthX * 0.6 &&
            Math.abs(pz - j.z) <= j.depthZ * 0.6 &&
            isPointInPolygon2D(px, pz, j.boundaryPolygon)
          ) {
            return false;
          }
        }
      }
      // 全車線中心線からの最小離隔チェック（車道侵入ゼロ保証）
      for (const edge of this.laneGraph.edges) {
        const samples = edge.samples;
        for (let i = 0; i < samples.length; i += 2) {
          const s = samples[i];
          const dx = px - s.x;
          const dz = pz - s.z;
          const minDist = s.width * 0.5 + 0.55;
          if (dx * dx + dz * dz < minDist * minDist) {
            return false;
          }
        }
      }
      // 渋谷 PLATEAU 建築物との離隔チェック
      if (px < -395) {
        for (const b of SHIBUYA_PLATEAU_BUILDINGS) {
          const dx = Math.max(0, Math.abs(px - b.localX) - b.width * 0.5);
          const dz = Math.max(0, Math.abs(pz - b.localZ) - b.depth * 0.5);
          if (Math.hypot(dx, dz) < 1.35) {
            return false;
          }
        }
      }
      // 既存プロップ（信号・街灯・街路樹・ボラード・配置済み附属物）との離隔
      const minSq = minClearance * minClearance;
      for (const prev of occupiedPts) {
        const dx = px - prev.x;
        const dz = pz - prev.z;
        if (dx * dx + dz * dz < minSq) {
          return false;
        }
      }
      return true;
    };

    const attachObstacleCollider = (
      x: number,
      surfaceY: number,
      z: number,
      colSpec: {
        kind: "cuboid" | "cylinder";
        halfX: number;
        halfY: number;
        halfZ: number;
        radius: number;
      },
      rotationY = 0,
    ): void => {
      const desc =
        colSpec.kind === "cuboid"
          ? rapier.ColliderDesc.cuboid(colSpec.halfX, colSpec.halfY, colSpec.halfZ)
          : this.createCylinderDesc(rapier, colSpec.halfY, colSpec.radius);
      desc
        .setTranslation(x, surfaceY + colSpec.halfY, z)
        .setRotation({
          x: 0,
          y: Math.sin(rotationY * 0.5),
          z: 0,
          w: Math.cos(rotationY * 0.5),
        })
        .setFriction(0.45)
        .setRestitution(0.15);
      this.registerCollider(world.createCollider(desc, streetPropsBody), true);
    };

    // 1. 歩道ネットワーク（straight / curved）の施設帯に沿ってバス停・郵便ポスト・案内板・地上変圧器・消火栓・パーキングメーター・ベンチ・ハンドホールを配置
    let slotIndex = 0;
    for (const seg of swNetwork.segments) {
      const isLinearWalk = seg.kind === "straight" || seg.kind === "curved";
      if (
        !isLinearWalk ||
        seg.widthMeters < 2.3 ||
        seg.lengthMeters < 22 ||
        seg.walkableSpine.length < 3
      ) {
        continue;
      }
      const isShibuya = seg.presetId === "shibuya_brick";
      const isMarunouchiOrGinza =
        seg.presetId === "marunouchi_granite" || seg.presetId === "ginza_promenade";

      // 中間スパイン点（始端・終端の交差点付近を避け中央寄り）から候補点を最大 2 点抽出
      const midIndices =
        seg.lengthMeters >= 65
          ? [
              Math.floor(seg.walkableSpine.length * 0.35),
              Math.floor(seg.walkableSpine.length * 0.68),
            ]
          : [Math.floor(seg.walkableSpine.length * 0.5)];

      for (const idx of midIndices) {
        const sp = seg.walkableSpine[idx];
        if (!sp) {
          continue;
        }
        const px = sp.x;
        const pz = sp.z;
        if (!isSafeAccessorySidewalkSpot(px, pz, 4.2)) {
          continue;
        }
        const groundY = px < -395 ? sampleShibuyaTerrainY(px, pz) : 0;
        const surfaceY = groundY + seg.curbHeightMeters;
        // 歩道方向（sp.tx, sp.tz）から車道側へ正対するヨー角
        const sideSign = seg.side === "left" ? 1 : -1;
        const toRoadX = -sideSign * sp.tz;
        const toRoadZ = sideSign * sp.tx;
        const faceRoadYaw = Math.atan2(toRoadX, toRoadZ);
        const alongWalkYaw = Math.atan2(sp.tx, sp.tz);

        const mod = slotIndex % 9;
        slotIndex += 1;

        if (mod === 0) {
          // 都営バス停（丸の内・銀座・皇居）または東急バス停（渋谷）
          const res = this.furnitureSystem.placeFurniture({
            type: isShibuya ? "bus_stop_tokyu" : "bus_stop_toei",
            x: px,
            y: surfaceY,
            z: pz,
            rotationY: alongWalkYaw,
            titleJa: seg.roadName,
          });
          this.group.add(res.group);
          attachObstacleCollider(px, surfaceY, pz, res.collider, alongWalkYaw);
          occupiedPts.push({ x: px, z: pz });
        } else if (mod === 1) {
          // 無電柱化地上変圧器（TEPCO パッドマウント地上機器）
          const res = this.utilitySystem.placeUtility({
            type: "pad_transformer",
            x: px,
            y: surfaceY,
            z: pz,
            rotationY: faceRoadYaw,
            operator: "TEPCO",
          });
          this.group.add(res.group);
          if (res.collider) {
            attachObstacleCollider(px, surfaceY, pz, res.collider, faceRoadYaw);
          }
          occupiedPts.push({ x: px, z: pz });
        } else if (mod === 2) {
          // 日本の赤い郵便ポスト（〒）
          const res = this.furnitureSystem.placeFurniture({
            type: "japan_postbox",
            x: px,
            y: surfaceY,
            z: pz,
            rotationY: faceRoadYaw,
          });
          this.group.add(res.group);
          attachObstacleCollider(px, surfaceY, pz, res.collider, faceRoadYaw);
          occupiedPts.push({ x: px, z: pz });
        } else if (mod === 3) {
          // 赤ポール消火栓標識
          const res = this.utilitySystem.placeUtility({
            type: "fire_hydrant_sign",
            x: px,
            y: surfaceY,
            z: pz,
            rotationY: alongWalkYaw,
            operator: "東京消防庁",
          });
          this.group.add(res.group);
          if (res.collider) {
            attachObstacleCollider(px, surfaceY, pz, res.collider, alongWalkYaw);
          }
          occupiedPts.push({ x: px, z: pz });
        } else if (mod === 4) {
          // 街区・地下鉄出口案内サイン
          const res = this.furnitureSystem.placeFurniture({
            type: "district_info_kiosk",
            x: px,
            y: surfaceY,
            z: pz,
            rotationY: faceRoadYaw,
            titleJa: seg.roadName,
          });
          this.group.add(res.group);
          attachObstacleCollider(px, surfaceY, pz, res.collider, faceRoadYaw);
          occupiedPts.push({ x: px, z: pz });
        } else if (mod === 5 && isMarunouchiOrGinza) {
          // 丸の内・銀座の時間制限駐車区間パーキングメーター
          const res = this.furnitureSystem.placeFurniture({
            type: "parking_meter",
            x: px,
            y: surfaceY,
            z: pz,
            rotationY: faceRoadYaw,
          });
          this.group.add(res.group);
          attachObstacleCollider(px, surfaceY, pz, res.collider, faceRoadYaw);
          occupiedPts.push({ x: px, z: pz });
        } else if (mod === 6 && seg.widthMeters >= 3.4) {
          // 幅広歩道の都市ベンチ
          const res = this.furnitureSystem.placeFurniture({
            type: "sidewalk_bench",
            x: px,
            y: surfaceY,
            z: pz,
            rotationY: faceRoadYaw,
          });
          this.group.add(res.group);
          attachObstacleCollider(px, surfaceY, pz, res.collider, faceRoadYaw);
          occupiedPts.push({ x: px, z: pz });
        } else if (mod === 7) {
          // 通信・電力ハンドホール（歩道面とフラット）
          const res = this.utilitySystem.placeUtility({
            type: "telecom_handhole",
            x: px,
            y: surfaceY,
            z: pz,
            rotationY: alongWalkYaw,
            operator: "NTT/TEPCO",
          });
          this.group.add(res.group);
          occupiedPts.push({ x: px, z: pz });
        } else {
          // 反射帯付き車止めボラード（渋谷・都心歩道縁）
          const res = this.barrierSystem.placeBarrier({
            type: "reflective_bollard",
            x: px,
            y: surfaceY,
            z: pz,
            rotationY: faceRoadYaw,
          });
          this.group.add(res.group);
          attachObstacleCollider(px, surfaceY, pz, {
            kind: "cylinder",
            halfX: res.colliderRadius,
            halfY: res.colliderHeight * 0.5,
            halfZ: res.colliderRadius,
            radius: res.colliderRadius,
          });
          occupiedPts.push({ x: px, z: pz });
        }
      }
    }

    // 2. 交差点隅切りコーナー歩道（外角側オフセット位置）へ道路反射鏡（カーブミラー）および東京都桜マンホールを体系配置
    let mirrorCount = 0;
    let sakuraManholeCount = 0;
    for (const corner of swNetwork.segments) {
      if (
        corner.kind !== "intersection_corner" ||
        corner.id.startsWith("sw_bridge_") ||
        corner.polygonXZ.length < 4
      ) {
        continue;
      }
      // 外角頂点 polygonXZ[0] から円弧中央頂点方向へ 0.95m 控えた位置（隅切り歩道スラブ中央部）を算出
      const apex = corner.polygonXZ[0];
      const arcMid = corner.polygonXZ[Math.floor(corner.polygonXZ.length * 0.5)];
      const dx = arcMid.x - apex.x;
      const dz = arcMid.z - apex.z;
      const dist = Math.hypot(dx, dz);
      if (dist < 1.1) {
        continue;
      }
      const inset = Math.min(1.05, dist * 0.45);
      const cx = apex.x + (dx / dist) * inset;
      const cz = apex.z + (dz / dist) * inset;
      if (!isPointInPolygon2D(cx, cz, corner.polygonXZ)) {
        continue;
      }
      if (!isSafeAccessorySidewalkSpot(cx, cz, 2.6, true)) {
        continue;
      }
      const groundY = cx < -395 ? sampleShibuyaTerrainY(cx, cz) : 0;
      const surfaceY = groundY + corner.curbHeightMeters;

      if (mirrorCount < 20 && corner.side === "corner_NE") {
        const res = this.barrierSystem.placeBarrier({
          type: "convex_curve_mirror",
          x: cx,
          y: surfaceY,
          z: cz,
          rotationY: Math.atan2(dx, dz),
          mirrorDual: mirrorCount % 3 === 0,
          label: `${corner.roadName} カーブミラー`,
        });
        this.group.add(res.group);
        attachObstacleCollider(cx, surfaceY, cz, {
          kind: "cylinder",
          halfX: res.colliderRadius,
          halfY: res.colliderHeight * 0.5,
          halfZ: res.colliderRadius,
          radius: res.colliderRadius,
        });
        occupiedPts.push({ x: cx, z: cz });
        mirrorCount += 1;
      } else if (sakuraManholeCount < 24 && corner.side === "corner_SW") {
        const res = this.utilitySystem.placeUtility({
          type: "tokyo_sewer_manhole",
          x: cx,
          y: surfaceY,
          z: cz,
          rotationY: 0,
          operator: "東京都下水道局",
        });
        this.group.add(res.group);
        occupiedPts.push({ x: cx, z: cz });
        sakuraManholeCount += 1;
      }
    }

    const infraSummary = this.roadInfrastructure.getFullSummary();
    logger.info("roads", "road_infrastructure.built", "日本の道路全8系統インフラを構築", {
      lighting: infraSummary.subsystems.lighting.totalLamps,
      barriers: infraSummary.subsystems.barriers.totalBarriers,
      utilities: infraSummary.subsystems.utilities.totalUtilities,
      furniture: infraSummary.subsystems.furniture.totalItems,
      sidewalks: infraSummary.subsystems.sidewalks.totalSegments,
      signals: infraSummary.subsystems.signals.totalSignals,
    });
  }

  private createGinkgoTree(
    x: number,
    z: number,
    index: number,
    world: RAPIER.World,
    rapier: typeof RAPIER,
    streetPropsBody: RAPIER.RigidBody,
  ): void {
    const groundY = x < -395 ? sampleShibuyaTerrainY(x, z) : 0;
    const slotGroup = new THREE.Group();
    slotGroup.position.set(x, groundY, z);
    slotGroup.userData.isStreetTreeSlot = true;
    slotGroup.userData.maxLodDrawDistance = 260;

    // シード付き乱数で街路樹 1 本ごとの樹冠サイズ（高さ・横幅 X/Z の自然な楕円比）・回転・微細傾きを算出
    const variation = resolveStreetTreeVariation({ x, z, index, species: "ginkgo" });
    const scale = variation.heightScale;
    const rotationY = variation.rotationY;

    // 街路樹の幹の物理コライダー（根元半径 0.34m 基準を維持し、車両物理挙動を不変に保つ）
    const safeColliderScale = Math.max(
      0.95,
      Math.min(1.05, (variation.crownScaleX + variation.crownScaleZ) * 0.5),
    );
    const trunkColliderDesc = this.createCylinderDesc(rapier, 1.8, 0.34 * safeColliderScale)
      .setTranslation(x, groundY + 1.8, z)
      .setFriction(0.55)
      .setRestitution(0.1);
    this.registerCollider(world.createCollider(trunkColliderDesc, streetPropsBody), true);

    const fallbackGroup = new THREE.Group();
    applyStreetTreeVariationToObject(fallbackGroup, variation);

    // 1. 幹（木シェーダー TreeBarkMaterial + 風揺れ同期 DepthMaterial 適用）
    const trunkGeo = new THREE.CylinderGeometry(0.14, 0.38, 6.2, 10, 6);
    const trunk = new THREE.Mesh(trunkGeo, this.sharedBarkMaterial);
    trunk.customDepthMaterial = this.sharedBarkMaterial.customDepthMaterial;
    trunk.position.y = 3.1;
    trunk.castShadow = true;
    trunk.receiveShadow = true;
    fallbackGroup.add(trunk);

    // 2. 主枝・副枝（黄金角螺旋で広がる枝骨格）
    for (let b = 0; b < 6; b++) {
      const branchAngle = b * 2.399963 + 0.35;
      const branchGeo = new THREE.CylinderGeometry(0.035, 0.1, 2.35, 6);
      const branchMesh = new THREE.Mesh(branchGeo, this.sharedBarkMaterial);
      branchMesh.customDepthMaterial = this.sharedBarkMaterial.customDepthMaterial;
      branchMesh.position.set(
        Math.cos(branchAngle) * 0.72,
        3.55 + b * 0.48,
        Math.sin(branchAngle) * 0.72,
      );
      branchMesh.rotation.z = -Math.cos(branchAngle) * 0.58;
      branchMesh.rotation.x = Math.sin(branchAngle) * 0.58;
      branchMesh.castShadow = false;
      branchMesh.userData.lodDetailTier = "medium";
      fallbackGroup.add(branchMesh);
    }

    // 3. 実体3Dイチョウ扇形葉ロゼット樹冠（葉柄・左右2裂片・中央二股切れ込みを持つ葉の集合体）
    // Why not: 球体(IcosahedronGeometry)や円錐(ConeGeometry)では葉っぱの形が分からない塊に
    // なってしまうため、1枚ずつ葉柄・扇形葉身・二股切れ込みを造形した3Dイチョウ葉ジオメトリを使用する
    const canopyMesh = new THREE.Mesh(this.sharedGinkgoCanopyGeometry, this.sharedFoliageMaterial);
    canopyMesh.customDepthMaterial = this.sharedFoliageMaterial.customDepthMaterial;
    canopyMesh.castShadow = true;
    canopyMesh.receiveShadow = true;
    fallbackGroup.add(canopyMesh);

    slotGroup.add(fallbackGroup);
    this.group.add(slotGroup);

    // 街路樹根元の御影石植樹桝＋鋳鉄ツリーサークルグレーチング（RoadUtilitySystem 経由で共有キャッシュ配置）
    const treePit = this.utilitySystem.placeUtility({
      type: "tree_pit_curb",
      x,
      y: groundY,
      z,
      rotationY: 0,
      operator: "街路樹植樹桝",
    });
    this.group.add(treePit.group);

    const chunkId = resolveChunkIdAtPosition(x, z);
    this.treeSlots.push({
      slotGroup,
      fallbackGroup,
      scale,
      rotationY,
      variation,
      chunkId,
      glbInstance: null,
    });
  }

  private loadBlenderStreetTreeGlb(): Promise<void> {
    const isBrowser = typeof window !== "undefined";
    if (!isBrowser) {
      return Promise.resolve();
    }
    const isTemplateAlreadyLoaded = this.glbTreeTemplate !== null;
    if (isTemplateAlreadyLoaded) {
      return Promise.resolve();
    }
    const hasInflightTreeLoad = this.treeTemplateLoadingPromise !== null;
    if (hasInflightTreeLoad && this.treeTemplateLoadingPromise) {
      return this.treeTemplateLoadingPromise;
    }

    const treeConfig = assetManager.getModelConfig("street_tree");
    const rawTreePath = treeConfig?.path ?? "/models/street_tree.glb";
    const resolvedTreeUrl = assetManager.resolveAssetUrl(rawTreePath);
    const loader = createGltfLoader();

    const loadPromise = new Promise<void>((resolve) => {
      loader.load(
        resolvedTreeUrl,
        (gltf) => {
          const template = gltf.scene;
          template.traverse((child) => {
            const isMesh = (child as THREE.Mesh).isMesh;
            if (!isMesh) {
              return;
            }
            const mesh = child as THREE.Mesh;
            mesh.castShadow = true;
            mesh.receiveShadow = true;

            const meshName = mesh.name;
            const isFoliage = meshName.includes("Foliage");
            const isTrunk = meshName.includes("Trunk");

            if (isFoliage) {
              mesh.material = this.sharedFoliageMaterial;
              mesh.customDepthMaterial = this.sharedFoliageMaterial.customDepthMaterial;
            } else if (isTrunk) {
              mesh.material = this.sharedBarkMaterial;
              mesh.customDepthMaterial = this.sharedBarkMaterial.customDepthMaterial;
            }
          });

          this.glbTreeTemplate = template;

          for (let i = 0; i < this.treeSlots.length; i++) {
            const slot = this.treeSlots[i];
            const isChunkUnloaded = this.unloadedChunkIds.has(slot.chunkId);
            if (isChunkUnloaded) {
              continue;
            }
            const hasExistingInstance = slot.glbInstance !== null;
            if (hasExistingInstance) {
              continue;
            }
            const instance = template.clone(true);
            attachTreeShadowDepthMaterials(
              instance,
              this.sharedFoliageMaterial,
              this.sharedBarkMaterial,
            );
            applyStreetTreeVariationToObject(instance, slot.variation);
            slot.fallbackGroup.visible = false;
            slot.fallbackGroup.userData.permanentlyHiddenByGlb = true;
            slot.slotGroup.add(instance);
            slot.glbInstance = instance;
            this.cullingBoundsCache.delete(slot.slotGroup);
          }
          const hasValidLastFocus = !Number.isNaN(this.lastCulledFocusPos.x);
          if (hasValidLastFocus) {
            const prevFocus = this.lastCulledFocusPos.clone();
            this.lastCulledFocusPos.set(Number.NaN, Number.NaN, Number.NaN);
            this.updateDistanceCulling(prevFocus);
          }
          this.treeTemplateLoadingPromise = null;
          resolve();
        },
        undefined,
        (error) => {
          console.warn("Notice: Using procedural Ginkgo trees (GLB tree load skipped):", error);
          this.treeTemplateLoadingPromise = null;
          resolve();
        },
      );
    });
    this.treeTemplateLoadingPromise = loadPromise;
    return loadPromise;
  }

  private createStreetLamp(
    x: number,
    z: number,
    world: RAPIER.World,
    rapier: typeof RAPIER,
    streetPropsBody: RAPIER.RigidBody,
    options?: { rotationY?: number; roadName?: string },
  ): void {
    const groundY = x < -395 ? sampleShibuyaTerrainY(x, z) : 0;
    const lampRes = this.lightingSystem.placeLamp({
      x,
      y: groundY,
      z,
      rotationY: options?.rotationY ?? 0,
      roadName: options?.roadName,
    });

    // 街灯ポールの物理コライダー（台座半径 0.22m, 高さ 5.0m）
    const lampColDesc = this.createCylinderDesc(
      rapier,
      lampRes.colliderHeight * 0.5,
      lampRes.colliderRadius,
    )
      .setTranslation(x, groundY + lampRes.colliderHeight * 0.5, z)
      .setFriction(0.4)
      .setRestitution(0.15);
    this.registerCollider(world.createCollider(lampColDesc, streetPropsBody), true);

    // シーンツリーへ PointLight は一切追加せず、互換用の代表ダミー 1 基のみ配列に保持
    const shouldCreateRepresentativeLight = this.streetLampCounter === 0;
    this.streetLampCounter += 1;
    if (shouldCreateRepresentativeLight) {
      const light = new THREE.PointLight(0xffecd2, 0.0, 52);
      light.position.set(x > 0 ? -0.58 : 0.58, 6.0, 0);
      light.visible = false;
      this.streetLights.push(light);
    }

    this.group.add(lampRes.group);
  }

  private buildTokyoStreetSigns(world: RAPIER.World, rapier: typeof RAPIER): void {
    const signRigidBody = world.createRigidBody(
      rapier.RigidBodyDesc.fixed().setTranslation(0, 0, 0),
    );
    this.signPhysicsContext = {
      rapier,
      physicsWorld: world,
      fixedGroundBody: signRigidBody,
    };

    const signPlacements = assetManager.getSigns();
    const hasYamlSigns = signPlacements.length > 0;
    if (!hasYamlSigns) {
      // Why not: YAMLに標識設定が存在しない場合は何も配置せず早期リターン
      return;
    }

    for (const p of signPlacements) {
      const groundY =
        p.position[0] < -395 ? sampleShibuyaTerrainY(p.position[0], p.position[2]) : 0;
      const seatedSpec: RoadSignPlacement =
        groundY !== 0
          ? {
              ...p,
              position: [p.position[0], p.position[1] + groundY, p.position[2]],
            }
          : p;
      const isOverhead = seatedSpec.type === "overhead_guide";
      const isWadakuraGantry = seatedSpec.id === "overhead_guide_wadakura";
      const enrichedSpec: RoadSignPlacement = isOverhead
        ? {
            ...seatedSpec,
            label: seatedSpec.label ?? "皇居・大手町",
            subLabel: seatedSpec.subLabel ?? "Imperial Palace / Otemachi",
            leftLabel:
              seatedSpec.leftLabel ?? (isWadakuraGantry ? "桜田門・三宅坂" : "日比谷・有楽町"),
            leftSubLabel:
              seatedSpec.leftSubLabel ?? (isWadakuraGantry ? "Sakuradamon" : "Hibiya / Yurakucho"),
            rightLabel: seatedSpec.rightLabel ?? "大手町・神田",
            rightSubLabel: seatedSpec.rightSubLabel ?? "Otemachi / Kanda",
            roadNumber: seatedSpec.roadNumber ?? "1",
            subRoadNumber: seatedSpec.subRoadNumber ?? "404",
            intersectionName:
              seatedSpec.intersectionName ?? (isWadakuraGantry ? "和田倉門" : "行幸通り"),
            spanWidth: seatedSpec.spanWidth ?? 19.2,
            supportType: seatedSpec.supportType ?? "cantilever",
          }
        : seatedSpec;

      const instance = this.signSystem.createSignInstance(
        enrichedSpec,
        this.signPhysicsContext ?? undefined,
      );
      this.builtSignInstances.push(instance);
      for (const col of instance.colliders) {
        this.registerCollider(col, true);
      }
      // Why 頭上案内標識・小型道路標識の SpotLight をすべてシーングラフから除外するか:
      // 標識板自体はガラスビーズ再帰反射シェーダーと emissive で夜間視認性を確保しており、
      // visible = false でもシーンツリーに SpotLight を残すと Three.js のシーングラフ走査負荷が残るため、
      // 親ノードから remove してシーンツリーには SpotLight を追加しない。
      for (const light of instance.spotLights) {
        light.visible = false;
        light.intensity = this.isNightActive ? 32.0 : 0.0;
        light.target.parent?.remove(light.target);
        light.parent?.remove(light);
      }
      if (isOverhead) {
        instance.group.userData.isLargeStructure = true;
        for (const light of instance.spotLights) {
          this.signSpotLights.push(light);
        }
      } else {
        instance.spotLights.length = 0;
      }
      this.group.add(instance.group);
    }
  }

  /**
   * 実行時に新しいカスタム道路標識をマップへ追加し、物理コライダーと夜間照明（SpotLight）へ即座に反映する。
   */
  public addCustomRoadSign(spec: RoadSignPlacement): CreatedRoadSignInstance {
    const existing = this.customSignInstances.get(spec.id);
    if (existing) {
      this.removeCustomRoadSign(spec.id);
    }

    const groundY =
      spec.position[0] < -395 ? sampleShibuyaTerrainY(spec.position[0], spec.position[2]) : 0;
    const seatedSpec: RoadSignPlacement =
      groundY !== 0
        ? {
            ...spec,
            position: [spec.position[0], spec.position[1] + groundY, spec.position[2]],
          }
        : spec;
    const instance = this.signSystem.createSignInstance(
      seatedSpec,
      this.signPhysicsContext ?? undefined,
    );
    for (const col of instance.colliders) {
      this.registerCollider(col, true);
    }
    for (const light of instance.spotLights) {
      light.visible = false;
      light.target.parent?.remove(light.target);
      light.parent?.remove(light);
      this.signSpotLights.push(light);
    }
    this.group.add(instance.group);
    this.customSignInstances.set(spec.id, instance);
    return instance;
  }

  /**
   * 実行時に追加したカスタム道路標識をシーン・物理ワールド・夜間照明から削除する。
   */
  public removeCustomRoadSign(id: string): boolean {
    const instance = this.customSignInstances.get(id);
    if (!instance) return false;

    this.group.remove(instance.group);
    for (const light of instance.spotLights) {
      const idx = this.signSpotLights.indexOf(light);
      const isFound = idx !== -1;
      if (isFound) {
        this.signSpotLights.splice(idx, 1);
      }
    }

    const physicsWorld = this.signPhysicsContext?.physicsWorld;
    for (const col of instance.colliders) {
      const colIdx = this.colliders.indexOf(col);
      if (colIdx !== -1) {
        this.colliders.splice(colIdx, 1);
      }
      const handleIdx = this.obstacleColliderHandles.indexOf(col.handle);
      if (handleIdx !== -1) {
        this.obstacleColliderHandles.splice(handleIdx, 1);
      }
      const canRemoveCollider = Boolean(
        physicsWorld && typeof physicsWorld.removeCollider === "function",
      );
      if (canRemoveCollider && physicsWorld) {
        physicsWorld.removeCollider(col, false);
      }
    }

    this.customSignInstances.delete(id);
    return true;
  }

  public getCustomRoadSigns(): CreatedRoadSignInstance[] {
    return Array.from(this.customSignInstances.values());
  }

  private buildImperialPalaceMoat(world: RAPIER.World, rapier: typeof RAPIER): void {
    // 皇居外苑内濠（和田倉濠: TP+1.56m / 日比谷濠: TP+2.04m）国土地理院DEM5A・PLATEAU水部データ準拠
    const moatConfigs = getPlateauWaterBodies();

    // 石垣マテリアル（江戸城伝統の切込接ぎ・巨石石垣 + 3D ボリュームテクスチャ）
    const stoneWallMat = new THREE.MeshStandardMaterial({
      color: 0x475569,
      roughness: 0.85,
      metalness: 0.1,
    });
    this.attachArchitecture3DVolumeShader(stoneWallMat, "moat");

    for (const m of moatConfigs) {
      // 1. 水面メッシュ（Gerstner 波シェーダー用高密度グリッド）
      const waterGeo = new THREE.PlaneGeometry(m.w, m.d, 40, 20);
      waterGeo.rotateX(-Math.PI / 2);
      const waterMat = new WaterSurfaceMaterial({
        shallowColor: 0x14708c,
        deepColor: 0x031e2b,
        waveSpeed: 0.9,
        waveHeight: 0.28,
      });
      this.waterMaterials.push(waterMat);

      const waterMesh = new THREE.Mesh(waterGeo, waterMat);
      waterMesh.name = m.id;
      waterMesh.position.set(m.x, m.relativeWaterY, m.z);
      waterMesh.userData.isLargeStructure = true;
      this.group.add(waterMesh);

      // 2. お堀の4辺石垣（南岸・北岸・西岸・東岸の土手・転落防止擁壁）
      const wallThickness = 2.0;
      const wallHeight = 2.5;
      const wallCenterY = wallHeight / 2 - 1.0;
      const moatWallBody = world.createRigidBody(
        rapier.RigidBodyDesc.fixed().setTranslation(m.x, wallCenterY, m.z),
      );

      // 南岸・北岸（東西方向に伸びる石垣）
      const nsWallGeo = new THREE.BoxGeometry(m.w + wallThickness, wallHeight, wallThickness);
      for (const zOffset of [-m.d / 2, m.d / 2]) {
        const nsWallMesh = new THREE.Mesh(nsWallGeo, stoneWallMat);
        nsWallMesh.position.set(m.x, wallCenterY, m.z + zOffset);
        nsWallMesh.userData.isLargeStructure = true;
        nsWallMesh.castShadow = true;
        nsWallMesh.receiveShadow = true;
        this.group.add(nsWallMesh);

        const nsWallCol = rapier.ColliderDesc.cuboid(
          (m.w + wallThickness) / 2,
          wallHeight / 2,
          wallThickness / 2,
        )
          .setTranslation(0, 0, zOffset)
          .setFriction(0.55)
          .setRestitution(0.1);
        this.registerCollider(world.createCollider(nsWallCol, moatWallBody), true);
      }

      // 西岸・東岸（南北方向に伸びる石垣：行幸通り・内堀通り・永代通り・馬場先門通りからの転落を防止）
      const ewWallGeo = new THREE.BoxGeometry(wallThickness, wallHeight, m.d);
      for (const xOffset of [-m.w / 2, m.w / 2]) {
        const ewWallMesh = new THREE.Mesh(ewWallGeo, stoneWallMat);
        ewWallMesh.position.set(m.x + xOffset, wallCenterY, m.z);
        ewWallMesh.userData.isLargeStructure = true;
        ewWallMesh.castShadow = true;
        ewWallMesh.receiveShadow = true;
        this.group.add(ewWallMesh);

        const ewWallCol = rapier.ColliderDesc.cuboid(wallThickness / 2, wallHeight / 2, m.d / 2)
          .setTranslation(xOffset, 0, 0)
          .setFriction(0.55)
          .setRestitution(0.1);
        this.registerCollider(world.createCollider(ewWallCol, moatWallBody), true);
      }

      // お堀底面コライダー（水底）
      const waterFloorBodyDesc = rapier.RigidBodyDesc.fixed().setTranslation(m.x, -2.5, m.z);
      const waterFloorBody = world.createRigidBody(waterFloorBodyDesc);
      const waterFloorCollider = rapier.ColliderDesc.cuboid(m.w / 2, 0.5, m.d / 2);
      this.registerCollider(world.createCollider(waterFloorCollider, waterFloorBody), false);
    }
  }

  public updateRainWetness(
    wetness: number,
    time: number,
    envParams?: Omit<PuddleEnvironmentSyncParams, "wetness" | "time">,
  ): void {
    const syncPayload: PuddleEnvironmentSyncParams = {
      wetness,
      time,
      ...envParams,
    };
    for (let i = 0; i < this.roadMaterials.length; i++) {
      this.roadMaterials[i].syncEnvironment(syncPayload);
    }
    for (let i = 0; i < this.puddleMaterials.length; i++) {
      this.puddleMaterials[i].syncEnvironment(syncPayload);
    }
    this.roadSurfaceSystem.syncRainWetness(wetness);
    RoadProps.syncRetroreflectorEnvironment({
      nightFactor: envParams?.nightFactor ?? (this.isNightActive ? 1.0 : 0.0),
    });

    // 雨天時は風がやや強まり、晴天・夕暮れ・夜間は心地よい丸の内ビル風でイチョウが揺れる
    const isRainyWind = (envParams?.rippleIntensity ?? 0) > 0.1;
    const windSpeed = isRainyWind ? 2.25 : 1.55;
    const windStrength = isRainyWind ? 0.36 : 0.22;

    for (let i = 0; i < this.foliageMaterials.length; i++) {
      this.foliageMaterials[i].syncEnvironment({
        wetness,
        time,
        windSpeed,
        windStrength,
        sunDirection: envParams?.sunDirection,
        sunColor: envParams?.sunColor,
        nightFactor: envParams?.nightFactor,
      });
    }
    for (let i = 0; i < this.barkMaterials.length; i++) {
      this.barkMaterials[i].syncEnvironment({
        wetness,
        time,
        windSpeed,
        windStrength,
        nightFactor: envParams?.nightFactor,
      });
    }

    for (let i = 0; i < this.waterMaterials.length; i++) {
      this.waterMaterials[i].uRainWetness.value = wetness;
      this.waterMaterials[i].uTime.value = time;
    }

    if (typeof envParams?.nightFactor === "number") {
      const clampedNightFactor = THREE.MathUtils.clamp(envParams.nightFactor, 0, 1);
      this.lightingSystem.setNightFactor(clampedNightFactor);
      this.sharedArchUniforms.uWindowLightFactor.value = clampedNightFactor;
      this.groundFloorSystem.setWindowLightFactor(clampedNightFactor);
      this.streetPropsSystem.setWindowLightFactor(clampedNightFactor);

      // 建築窓の emissiveIntensity を時間帯（day/morning=0.0, sunset=0.35, night=1.0）へ滑らかに連動させる。
      // Why not 昼間の雨天に窓を全灯しないか: `shouldEnableHeadlights()` は雨天でも true を返すため、
      // `envParams.nightFactor`（時間帯基準）で建築窓側だけ日中消灯・夕景段階点灯・夜間本格点灯へ制御する。
      const windowTimeState = computeWindowLightingFromFactor(clampedNightFactor);
      for (let i = 0; i < this.shibuyaStreamEmissiveEntries.length; i += 1) {
        const entry = this.shibuyaStreamEmissiveEntries[i]!;
        const matName = entry.material.name || "";
        const isNonBuildingAccent =
          matName.includes("Billboard") ||
          matName.includes("Qfront") ||
          matName.includes("109") ||
          matName.includes("ShutokoHighwayGreenSign") ||
          matName.includes("CenterGai") ||
          matName.includes("LampHead") ||
          matName.includes("Searchlight") ||
          matName.includes("Skytree") ||
          matName.includes("TokyoTower") ||
          matName.includes("RainbowBridge");
        if (isNonBuildingAccent) {
          continue;
        }
        entry.material.emissiveIntensity = windowTimeState.isLit
          ? THREE.MathUtils.lerp(
              entry.dayIntensity,
              entry.nightIntensity,
              windowTimeState.emissiveIntensityScale,
            )
          : entry.dayIntensity;
      }
    }
  }

  public setNightMode(isNight: boolean): void {
    this.isNightActive = isNight;
    this.sharedArchUniforms.uNightModeFactor.value = isNight ? 1.0 : 0.0;
    this.sharedArchUniforms.uWindowLightFactor.value = isNight ? 1.0 : 0.0;
    this.groundFloorSystem.setWindowLightFactor(isNight ? 1.0 : 0.0);
    this.streetPropsSystem.setWindowLightFactor(isNight ? 1.0 : 0.0);
    this.lightingSystem.setNightFactor(isNight ? 1.0 : 0.0);
    for (let i = 0; i < this.streetLights.length; i++) {
      this.streetLights[i].intensity = isNight ? 22.0 : 0.0;
      this.streetLights[i].visible = false;
    }
    const signLightIntensity = isNight ? 32.0 : 0.0;
    for (let i = 0; i < this.signSpotLights.length; i++) {
      this.signSpotLights[i].intensity = signLightIntensity;
      this.signSpotLights[i].visible = false;
    }
    // 渋谷ストリームの建築アクセントサイン・イエローアクセント・ロビー窓の発光強度を夜間・夕暮れ時にブーストする
    for (let i = 0; i < this.shibuyaStreamEmissiveEntries.length; i++) {
      const entry = this.shibuyaStreamEmissiveEntries[i];
      entry.material.emissiveIntensity = isNight ? entry.nightIntensity : entry.dayIntensity;
      if (entry.material.name.includes("ShibuyaSkySearchlightGlow")) {
        entry.material.opacity = isNight ? 0.72 : 0.0;
        entry.material.visible = isNight;
      }
    }
  }

  /**
   * マップ内の全トップレベルオブジェクトを代表座標から空間チャンクに割り当てる。
   * - How: `this.group.children` を走査し、`CityWideGroundMesh` 以外の全メッシュ・グループに対して
   *   バウンディングボックス中心（または position）から `resolveChunkIdAtPosition(x, z)` で所属チャンクを決定する。
   */
  private assignObjectsToWorldChunks(): void {
    const centerVec = new THREE.Vector3();
    const children = this.group.children;
    for (let i = 0; i < children.length; i++) {
      const child = children[i];
      const isCityGround =
        child.name === "CityWideGroundMesh" ||
        child.name === "ShibuyaTerrainMesh" ||
        child.name === "EnoshimaSceneRoot" ||
        child === this.enoshimaSceneBuilder?.group;
      if (isCityGround) {
        continue;
      }

      if (typeof child.userData.basePositionY !== "number") {
        child.userData.basePositionY = child.position.y;
      }
      if (typeof child.userData.baseScaleY !== "number") {
        child.userData.baseScaleY = child.scale.y || 1;
      }

      const explicitOuterChunkId = child.userData?.outerChunkId as WorldChunkId | undefined;
      if (explicitOuterChunkId) {
        const chunkDef = WORLD_CHUNK_DEFINITIONS.find((d) => d.id === explicitOuterChunkId);
        if (chunkDef) {
          this.cullingBoundsCache.set(
            child,
            new THREE.Box3(
              new THREE.Vector3(chunkDef.bounds.minX, -2, chunkDef.bounds.minZ),
              new THREE.Vector3(chunkDef.bounds.maxX, 240, chunkDef.bounds.maxZ),
            ),
          );
        }
        this.registerObjectInChunk(child, explicitOuterChunkId);
        continue;
      }

      const isGreaterWorldSpan =
        child.name === "GreaterTokyoArterialRoadNetwork" ||
        child.name === "GreaterTokyoBayAndSumidaWater" ||
        child.name === "GreaterTokyoSignatureLandmarks";
      if (isGreaterWorldSpan) {
        this.cullingBoundsCache.set(
          child,
          new THREE.Box3(new THREE.Vector3(-5600, -10, -4200), new THREE.Vector3(4400, 650, 4400)),
        );
        this.registerObjectInChunk(child, "marunouchi-core");
        continue;
      }

      let bounds = this.cullingBoundsCache.get(child);
      if (!bounds) {
        bounds = new THREE.Box3().setFromObject(child);
        this.cullingBoundsCache.set(child, bounds);
      }

      const isEmptyBounds = bounds.isEmpty();
      if (isEmptyBounds) {
        centerVec.copy(child.position);
      } else {
        bounds.getCenter(centerVec);
      }

      const chunkId = resolveChunkIdAtPosition(centerVec.x, centerVec.z);
      this.registerObjectInChunk(child, chunkId);
    }
  }

  private registerObjectInChunk(obj: THREE.Object3D, chunkId: WorldChunkId): void {
    const prevChunkId = this.objectToChunkId.get(obj);
    if (prevChunkId && prevChunkId !== chunkId) {
      const prevList = this.chunkObjectsMap.get(prevChunkId);
      if (prevList) {
        const idx = prevList.indexOf(obj);
        if (idx !== -1) {
          prevList.splice(idx, 1);
        }
      }
    }
    this.objectToChunkId.set(obj, chunkId);
    const list = this.chunkObjectsMap.get(chunkId);
    if (list && !list.includes(obj)) {
      list.push(obj);
    }
  }

  /**
   * 各空間チャンクに属するオブジェクト数を返す（StreamingSystem へ通知するため）。
   */
  public getChunkObjectCounts(): Record<WorldChunkId, number> {
    const counts = {} as Record<WorldChunkId, number>;
    for (const def of WORLD_CHUNK_DEFINITIONS) {
      const list = this.chunkObjectsMap.get(def.id) ?? [];
      counts[def.id] = list.length;
    }
    return counts;
  }

  /**
   * 指定チャンクをアクティブ化し、必要なランドマークGLBや街路樹GLBクローンを非同期展開する。
   */
  public async activateWorldChunk(chunkId: WorldChunkId): Promise<void> {
    this.unloadedChunkIds.delete(chunkId);

    const loadTasks: Promise<void>[] = [];
    const isShibuyaZone =
      chunkId === "shibuya-core" ||
      chunkId === "shibuya-north" ||
      chunkId === "shibuya-south" ||
      chunkId === "shibuya-west" ||
      chunkId === "harajuku-yoyogi" ||
      chunkId === "ebisu-daikanyama" ||
      chunkId === "aoyama-west" ||
      chunkId === "roppongi-nishiazabu" ||
      chunkId === "omotesando-aoyama-north";
    const isMarunouchiCore = chunkId === "marunouchi-core";

    if (isShibuyaZone && this.glbShibuyaStreamGroup === null) {
      loadTasks.push(this.loadGlbShibuyaStreamModel());
    }
    for (let i = 0; i < PLATEAU_DISTRICT_SPECS.length; i += 1) {
      const spec = PLATEAU_DISTRICT_SPECS[i];
      const runtime = this.plateauDistrictRuntimes.get(spec.districtId);
      const isAlreadyLoaded =
        Boolean(runtime?.group) ||
        (spec.districtId === "shibuya" && this.glbShibuyaPlateauGroup !== null);
      if (spec.chunkIds.includes(chunkId) && !isAlreadyLoaded) {
        loadTasks.push(this.loadGlbPlateauDistrict(spec.districtId));
      }
    }
    if (isMarunouchiCore && this.glbStationGroup === null) {
      loadTasks.push(this.loadGlbStationModel());
    }
    if (this.glbTreeTemplate === null) {
      loadTasks.push(this.loadBlenderStreetTreeGlb());
    }

    const hasPendingLoads = loadTasks.length > 0;
    if (hasPendingLoads) {
      await Promise.all(loadTasks);
    }

    // 街路樹テンプレートがロード済みなら該当チャンクの未展開スロットにGLBインスタンスを割り当てる
    const hasTreeTemplate = this.glbTreeTemplate !== null;
    if (hasTreeTemplate && this.glbTreeTemplate) {
      for (let i = 0; i < this.treeSlots.length; i++) {
        const slot = this.treeSlots[i];
        const isTargetChunk = slot.chunkId === chunkId;
        const NeedsGlbClone = isTargetChunk && slot.glbInstance === null;
        if (!NeedsGlbClone) {
          continue;
        }
        const instance = this.glbTreeTemplate.clone(true);
        attachTreeShadowDepthMaterials(
          instance,
          this.sharedFoliageMaterial,
          this.sharedBarkMaterial,
        );
        applyStreetTreeVariationToObject(instance, slot.variation);
        slot.fallbackGroup.visible = false;
        slot.fallbackGroup.userData.permanentlyHiddenByGlb = true;
        slot.slotGroup.add(instance);
        slot.glbInstance = instance;
        this.cullingBoundsCache.delete(slot.slotGroup);
      }
    }

    // 大東京10倍拡張の外周28チャンク向けビル物理コライダーをオンデマンド展開
    if (this.greaterTokyoExpansion && OUTER_GREATER_TOKYO_CHUNK_IDS.has(chunkId)) {
      const created = this.greaterTokyoExpansion.activateOuterChunkColliders(chunkId);
      if (created.length > 0) {
        for (let i = 0; i < created.length; i++) {
          this.registerCollider(created[i], true);
        }
        this.notifyObstacleCollidersChanged();
      }
    }

    this.syncChunkVisibilityState();
  }

  /**
   * 遠方またはメモリ上限超過により不要となったチャンクをアンロード（解放）する。
   * - How:
   *   1. `unloadedChunkIds` に追加してチャンク内のオブジェクトを非表示にする。
   *   2. `marunouchi-core` / `shibuya-core` の大型ランドマークGLBが常駐している場合は、
   *      メッシュの geometry / material を `.dispose()` してシーングラフから除去し、GPU/ヒープメモリを解放する。
   *   3. 該当チャンクの街路樹GLBクローンも除去し、再度近づいた際に再展開できるようにする。
   */
  public evictWorldChunk(chunkId: WorldChunkId): void {
    this.unloadedChunkIds.add(chunkId);
    this.chunkTransitionAlphas.set(chunkId, 0);

    const isMarunouchiCore = chunkId === "marunouchi-core";
    if (isMarunouchiCore && this.glbStationGroup) {
      this.disposeGlbHierarchy(this.glbStationGroup);
      this.group.remove(this.glbStationGroup);
      const list = this.chunkObjectsMap.get("marunouchi-core");
      if (list) {
        const idx = list.indexOf(this.glbStationGroup);
        if (idx !== -1) {
          list.splice(idx, 1);
        }
      }
      this.objectToChunkId.delete(this.glbStationGroup);
      this.cullingBoundsCache.delete(this.glbStationGroup);
      this.glbStationGroup = null;
      if (this.proceduralStationGroup) {
        this.proceduralStationGroup.userData.permanentlyHiddenByGlb = false;
      }
    }

    const hasRemainingShibuyaChunks = this.hasActiveShibuyaChunk();

    if (!hasRemainingShibuyaChunks && this.glbShibuyaStreamGroup) {
      this.disposeGlbHierarchy(this.glbShibuyaStreamGroup);
      this.group.remove(this.glbShibuyaStreamGroup);
      const list = this.chunkObjectsMap.get("shibuya-core");
      if (list) {
        const idx = list.indexOf(this.glbShibuyaStreamGroup);
        if (idx !== -1) {
          list.splice(idx, 1);
        }
      }
      this.objectToChunkId.delete(this.glbShibuyaStreamGroup);
      this.cullingBoundsCache.delete(this.glbShibuyaStreamGroup);
      this.glbShibuyaStreamGroup = null;
      this.disposeGlbColliderBundle(this.shibuyaStreamGlbColliders, this.shibuyaStreamGlbBody);
      this.shibuyaStreamGlbBody = null;
      this.notifyObstacleCollidersChanged();
      this.setShibuyaGlbOverlappingProceduralVisible(true);
    }

    for (let i = 0; i < PLATEAU_DISTRICT_SPECS.length; i += 1) {
      const spec = PLATEAU_DISTRICT_SPECS[i];
      if (!this.hasActivePlateauDistrictChunk(spec)) {
        this.evictPlateauDistrict(spec);
      }
    }

    // 該当チャンクの街路樹GLBクローンを解放
    for (let i = 0; i < this.treeSlots.length; i++) {
      const slot = this.treeSlots[i];
      const isTargetChunk = slot.chunkId === chunkId;
      if (!isTargetChunk || !slot.glbInstance) {
        continue;
      }
      slot.slotGroup.remove(slot.glbInstance);
      slot.glbInstance = null;
      slot.fallbackGroup.userData.permanentlyHiddenByGlb = false;
      slot.fallbackGroup.visible = false;
      this.cullingBoundsCache.delete(slot.slotGroup);
    }

    // 大東京10倍拡張の外周チャンクが退避されたら該当チャンクのビル物理コライダーを解放
    if (this.greaterTokyoExpansion && OUTER_GREATER_TOKYO_CHUNK_IDS.has(chunkId)) {
      const removed = this.greaterTokyoExpansion.deactivateOuterChunkColliders(chunkId);
      if (removed.length > 0) {
        const removedSet = new Set(removed);
        const removedHandles = new Set(
          removed.map((c) => c.handle).filter((h): h is number => typeof h === "number"),
        );
        this.colliders = this.colliders.filter((c) => !removedSet.has(c));
        this.obstacleColliderHandles = this.obstacleColliderHandles.filter(
          (h) => !removedHandles.has(h),
        );
        this.notifyObstacleCollidersChanged();
      }
    }

    const objects = this.chunkObjectsMap.get(chunkId) ?? [];
    for (let i = 0; i < objects.length; i++) {
      const obj = objects[i];
      // Why 道路インフラメッシュ（車道・歩道・交差点パッド・曲線道路）および大型建築・ランドマーク構造物をチャンク Evict で非表示にしないか:
      // 1. 国道246号や明治通り・日比谷通りなどの道路セグメントは複数チャンクに跨っており、
      //    バウンディングボックス中心の1点だけで所属チャンクが Evict されると走行中の目の前の道路が突然消滅・点滅するため。
      // 2. 高層ビル（PLATEAU）・東京駅赤レンガ駅舎Proxy・渋谷ストリームProxy・お堀などの大型構造物は遠方からでも地平線のスカイラインとして視認されるため、
      //    チャンクアンロード時は高負荷GLBのみ解放しつつ、本体は超軽量な LOD2（low: 3ボックスシルエット・castShadow=false）へ降格して遠景描画を維持する。
      const isRoadInfra = Boolean(obj.userData?.isRoadInfrastructure);
      if (isRoadInfra) {
        continue;
      }
      const isLargeStructure = this.isLargeStructureObject(obj);
      if (isLargeStructure) {
        obj.visible = true;
        this.applySubtreeLodTier(obj, "low");
        continue;
      }
      obj.visible = false;
    }
  }

  /**
   * `shibuya_stream.glb` に一体収録されている渋谷ストリーム・渋谷スクランブルスクエア・渋谷ヒカリエ・
   * 渋谷サクラステージ・渋谷フクラス・MIYASHITA PARK・QFRONT/SHIBUYA109・
   * 首都高3号渋谷線コア区間（x = -865..-575）・東口歩道橋のプロシージャル Proxy メッシュ群の可視性を一括切り替えする。
   * - Why: GLB が近距離 LOD0 で表示されている間に同じワールド座標のプロシージャルメッシュも `visible = true` のままだと、
   *   高架床版・遮音壁・橋脚や各ランドマーク壁面で Z-fighting と二重描画が発生するため。
   */
  private setShibuyaGlbOverlappingProceduralVisible(showProcedural: boolean): void {
    const isPermanentlyHidden = !showProcedural;
    for (const procGroup of [
      this.proceduralShibuyaStreamGroup,
      this.proceduralScrambleSquareGroup,
      this.proceduralHikarieGroup,
      this.proceduralSakuraStageGroup,
      this.proceduralFukurasGroup,
      this.proceduralMiyashitaParkGroup,
      this.proceduralQfront109Group,
      this.proceduralParcoGroup,
      this.proceduralCeruleanGroup,
      this.proceduralMarkCityGroup,
      this.proceduralCenterGaiArchGroup,
      this.proceduralHachikoStatueGroup,
    ]) {
      if (procGroup) {
        procGroup.visible = showProcedural;
        procGroup.userData.permanentlyHiddenByGlb = isPermanentlyHidden;
        const isNestedSubtree =
          procGroup === this.proceduralCenterGaiArchGroup ||
          procGroup === this.proceduralHachikoStatueGroup;
        if (showProcedural && isNestedSubtree && procGroup.parent) {
          procGroup.parent.userData.appliedLodTier = undefined;
        }
      }
    }
    for (let i = 0; i < this.proceduralShutokoCoreMeshes.length; i++) {
      const coreMesh = this.proceduralShutokoCoreMeshes[i];
      coreMesh.visible = showProcedural;
      coreMesh.userData.permanentlyHiddenByGlb = isPermanentlyHidden;
      if (showProcedural && coreMesh.parent) {
        coreMesh.parent.userData.appliedLodTier = undefined;
      }
    }
    // Why プロシージャル剛体コライダーと GLB Trimesh コライダーを排他連動させるか:
    // - shibuya_stream.glb の Trimesh コライダーが存在する場合は、GLB 表示中は GLB 実体 Trimesh を有効化し
    //   プロシージャル直方体側を無効化することで「見えない壁（形状差）」と「当たり判定消失（すり抜け）」の双方を同時に防ぐ。
    // - もし GLB Trimesh が未生成（テスト環境や GLB ロード失敗時）の場合はプロシージャル側コライダーを常に有効維持する。
    const hasGlbStreamColliders = this.shibuyaStreamGlbColliders.length > 0;
    const enableProceduralColliders = showProcedural || !hasGlbStreamColliders;
    for (let i = 0; i < this.proceduralGlbOverlappingColliders.length; i++) {
      const col = this.proceduralGlbOverlappingColliders[i];
      if (col && typeof col.setEnabled === "function") {
        col.setEnabled(enableProceduralColliders);
      }
    }
    const enableGlbColliders = !showProcedural && hasGlbStreamColliders;
    for (let i = 0; i < this.shibuyaStreamGlbColliders.length; i++) {
      const col = this.shibuyaStreamGlbColliders[i];
      if (col && typeof col.setEnabled === "function") {
        col.setEnabled(enableGlbColliders);
      }
    }
  }

  private isLargeStructureObject(obj: THREE.Object3D): boolean {
    const isGlbLandmark = obj === this.glbStationGroup || obj === this.glbShibuyaStreamGroup;
    if (isGlbLandmark) {
      return false;
    }
    return Boolean(
      obj === this.glbShibuyaPlateauGroup ||
      obj.userData?.isPlateauDistrictGroup ||
      obj.userData?.isLargeStructure ||
      obj.userData?.buildingId ||
      obj === this.proceduralStationGroup ||
      obj === this.proceduralShibuyaStreamGroup,
    );
  }

  private disposeMaterialWithTextures(
    mat: THREE.Material,
    disposedMaterials: Set<THREE.Material>,
    disposedTextures: Set<THREE.Texture>,
  ): void {
    if (disposedMaterials.has(mat)) {
      return;
    }
    disposedMaterials.add(mat);

    const textureSlots = [
      "map",
      "normalMap",
      "roughnessMap",
      "metalnessMap",
      "emissiveMap",
      "aoMap",
      "alphaMap",
      "bumpMap",
      "displacementMap",
      "lightMap",
      "envMap",
      "specularMap",
      "clearcoatMap",
      "clearcoatNormalMap",
      "clearcoatRoughnessMap",
      "sheenColorMap",
      "sheenRoughnessMap",
      "transmissionMap",
      "thicknessMap",
    ] as const;

    const record = mat as unknown as Record<string, unknown>;
    for (let i = 0; i < textureSlots.length; i++) {
      const value = record[textureSlots[i]];
      const isTexture = Boolean(value && (value as THREE.Texture).isTexture);
      if (!isTexture) {
        continue;
      }
      const tex = value as THREE.Texture;
      if (disposedTextures.has(tex) || this.isProtectedSharedTexture(tex)) {
        continue;
      }
      disposedTextures.add(tex);
      tex.dispose();
    }

    mat.dispose();
  }

  private disposeGlbHierarchy(root: THREE.Object3D): void {
    const disposedGeometries = new Set<THREE.BufferGeometry>();
    const disposedMaterials = new Set<THREE.Material>();
    const disposedTextures = new Set<THREE.Texture>();

    const disposeGeom = (geom: unknown): void => {
      if (!geom || !(geom as THREE.BufferGeometry).isBufferGeometry) {
        return;
      }
      const bufferGeom = geom as THREE.BufferGeometry;
      if (disposedGeometries.has(bufferGeom)) {
        return;
      }
      disposedGeometries.add(bufferGeom);
      bufferGeom.dispose();
    };

    const disposeMatSlot = (matOrList: unknown): void => {
      if (!matOrList) {
        return;
      }
      if (Array.isArray(matOrList)) {
        for (let i = 0; i < matOrList.length; i++) {
          const item = matOrList[i] as THREE.Material | null | undefined;
          if (item && item.isMaterial) {
            this.disposeMaterialWithTextures(item, disposedMaterials, disposedTextures);
          }
        }
        return;
      }
      const single = matOrList as THREE.Material;
      if (single.isMaterial) {
        this.disposeMaterialWithTextures(single, disposedMaterials, disposedTextures);
      }
    };

    root.traverse((node) => {
      const isMesh = (node as THREE.Mesh).isMesh;
      if (!isMesh) {
        return;
      }
      const mesh = node as THREE.Mesh;
      disposeGeom(mesh.geometry);
      disposeGeom(mesh.userData.detailedGeometry);
      disposeGeom(mesh.userData.midGeometry);
      disposeGeom(mesh.userData.proxyGeometry);

      disposeMatSlot(mesh.material);
      disposeMatSlot(mesh.userData.detailedMaterial);
      disposeMatSlot(mesh.userData.midMaterial);
      disposeMatSlot(mesh.userData.proxyMaterial);
    });
  }

  /**
   * TokyoStationMap が生成した Three.js リソース（GLB / ジオメトリ / 非共有マテリアル＆テクスチャ）および
   * Rapier 物理コライダーをすべて安全に解放する。
   */
  public dispose(): void {
    if (this.isDisposed) {
      return;
    }
    this.isDisposed = true;

    if (this.glbStationGroup) {
      this.disposeGlbHierarchy(this.glbStationGroup);
      this.group.remove(this.glbStationGroup);
      this.glbStationGroup = null;
    }
    if (this.glbShibuyaStreamGroup) {
      this.disposeGlbHierarchy(this.glbShibuyaStreamGroup);
      this.group.remove(this.glbShibuyaStreamGroup);
      this.glbShibuyaStreamGroup = null;
    }
    if (this.glbShibuyaPlateauGroup) {
      this.disposeGlbHierarchy(this.glbShibuyaPlateauGroup);
      this.group.remove(this.glbShibuyaPlateauGroup);
      this.glbShibuyaPlateauGroup = null;
    }
    for (const runtime of this.plateauDistrictRuntimes.values()) {
      if (runtime.group && runtime.group !== this.glbShibuyaPlateauGroup) {
        this.disposeGlbHierarchy(runtime.group);
        this.group.remove(runtime.group);
      }
      runtime.group = null;
      runtime.tileMeshes = [];
      if (runtime.spec.districtId !== "shibuya") {
        this.disposeGlbColliderBundle(runtime.colliders, runtime.body);
      } else {
        runtime.colliders = [];
      }
      runtime.body = null;
    }
    this.plateauDistrictRuntimes.clear();
    if (this.glbTreeTemplate) {
      this.disposeGlbHierarchy(this.glbTreeTemplate);
      this.glbTreeTemplate = null;
    }
    if (this.enoshimaSceneBuilder) {
      this.enoshimaSceneBuilder.dispose();
      this.group.remove(this.enoshimaSceneBuilder.group);
      this.enoshimaSceneBuilder = null;
    }

    this.disposeGlbHierarchy(this.group);
    this.group.clear();

    this.shibuyaProceduralBuilder.dispose();
    this.lightingSystem.dispose();
    this.barrierSystem.dispose();
    this.utilitySystem.dispose();
    this.utilityPoleSystem.dispose();
    this.roadSurfaceSystem.dispose();
    this.groundFloorSystem.dispose();
    this.streetPropsSystem.dispose();
    this.rooftopPropsSystem.dispose();
    this.furnitureSystem.dispose();

    this.sharedFoliageMaterial.dispose();
    this.sharedBarkMaterial.dispose();
    this.sharedGinkgoCanopyGeometry.dispose();

    for (const mat of this.roadMaterials) {
      mat.dispose();
    }
    for (const mat of this.puddleMaterials) {
      mat.dispose();
    }
    for (const mat of this.waterMaterials) {
      mat.dispose();
    }

    this.disposeGlbColliderBundle(this.shibuyaStreamGlbColliders, this.shibuyaStreamGlbBody);
    this.shibuyaStreamGlbBody = null;
    this.disposeGlbColliderBundle(this.shibuyaPlateauGlbColliders, this.shibuyaPlateauGlbBody);
    this.shibuyaPlateauGlbBody = null;

    if (this.physicsWorld && typeof this.physicsWorld.removeCollider === "function") {
      for (let i = 0; i < this.colliders.length; i++) {
        const col = this.colliders[i];
        if (col) {
          try {
            this.physicsWorld.removeCollider(col, false);
          } catch {
            // 既に解放済みの場合は無視
          }
        }
      }
    }

    this.colliders = [];
    this.obstacleColliderHandles = [];
    this.drivableColliderHandles = [];
    this.roadMaterials = [];
    this.puddleMaterials = [];
    this.foliageMaterials = [];
    this.barkMaterials = [];
    this.waterMaterials = [];
    this.plateauBuildingGroups = [];
    this.plateauTileMeshes = [];
    this.shibuyaStreamEmissiveEntries = [];
    this.treeSlots = [];
    this.builtSignInstances = [];
    this.customSignInstances.clear();
    this.chunkObjectsMap.clear();
    this.unloadedChunkIds.clear();
    this.chunkTransitionAlphas.clear();
    this.glbLoadPromises = [];
  }

  /**
   * チャンクのポップイン抑制トランジション係数 (0..1) を設定し、オブジェクトのスケール補間を更新する。
   */
  public setWorldChunkTransition(chunkId: WorldChunkId, alpha: number): void {
    const clamped = Math.max(0, Math.min(1, alpha));
    this.chunkTransitionAlphas.set(chunkId, clamped);

    const isUnloaded = this.unloadedChunkIds.has(chunkId);
    if (isUnloaded) {
      return;
    }

    const objects = this.chunkObjectsMap.get(chunkId) ?? [];
    const scaleFactor = 0.86 + 0.14 * clamped;
    for (let i = 0; i < objects.length; i++) {
      const obj = objects[i];
      // Why 道路インフラおよび常時遠景表示される大型構造物に scale.y 補間を適用しないか:
      // 1. 道路グループや交差点パッドの scale.y を変動させると、白線 (y=0.02)・横断歩道 (y=0.025)・交差点パッド (y=0.013) の
      //    相対高さが崩れて Z-fighting による路面全体の白いチラつきを引き起こすため。
      // 2. 大型ビルやランドマークはチャンク有効化前から遠景 LOD2 シルエットとして等倍で描画されているため、
      //    チャンク有効化時に 0.86 倍へ縮めてから伸ばすと不自然な縦方向の伸縮（バウンス）が発生するため。
      const isRoadInfra = Boolean(obj.userData?.isRoadInfrastructure);
      const isLargeStructure = this.isLargeStructureObject(obj);
      const disableScaleYTransition = Boolean(obj.userData?.disableTransitionScaleY);
      if (isRoadInfra || isLargeStructure || disableScaleYTransition) {
        continue;
      }
      const baseScaleY = typeof obj.userData.baseScaleY === "number" ? obj.userData.baseScaleY : 1;
      obj.scale.y = baseScaleY * scaleFactor;
    }
  }

  private hasActiveShibuyaChunk(): boolean {
    return (
      !this.unloadedChunkIds.has("shibuya-core") ||
      !this.unloadedChunkIds.has("shibuya-north") ||
      !this.unloadedChunkIds.has("shibuya-south") ||
      !this.unloadedChunkIds.has("shibuya-west") ||
      !this.unloadedChunkIds.has("harajuku-yoyogi") ||
      !this.unloadedChunkIds.has("ebisu-daikanyama") ||
      !this.unloadedChunkIds.has("aoyama-west") ||
      !this.unloadedChunkIds.has("roppongi-nishiazabu") ||
      !this.unloadedChunkIds.has("omotesando-aoyama-north")
    );
  }

  private syncPlateauDistrictRuntimeStates(): void {
    const hasActiveShibuya = this.hasActiveShibuyaChunk();
    for (let i = 0; i < this.shibuyaPlateauGlbColliders.length; i += 1) {
      const col = this.shibuyaPlateauGlbColliders[i];
      if (col && typeof col.setEnabled === "function") {
        col.setEnabled(hasActiveShibuya);
      }
    }
    for (let i = 0; i < PLATEAU_DISTRICT_SPECS.length; i += 1) {
      const spec = PLATEAU_DISTRICT_SPECS[i];
      const runtime = this.plateauDistrictRuntimes.get(spec.districtId);
      const isDistrictActive = Boolean(runtime?.group) && this.hasActivePlateauDistrictChunk(spec);
      if (runtime && spec.districtId !== "shibuya") {
        for (let c = 0; c < runtime.colliders.length; c += 1) {
          const col = runtime.colliders[c];
          if (col && typeof col.setEnabled === "function") {
            col.setEnabled(isDistrictActive);
          }
        }
      }
      if (spec.isTokyoCore) {
        this.setTokyoPlateauOverlappingProceduralVisible(!isDistrictActive, spec.coverageBounds);
      }
      if (spec.isOuterDistrict && this.greaterTokyoExpansion) {
        this.greaterTokyoExpansion.setPlateauCoverageSuppression(
          spec.districtId,
          isDistrictActive ? spec.coverageBounds : null,
        );
        this.rooftopPropsSystem.setDistrictSuppression(
          spec.districtId,
          isDistrictActive ? spec.coverageBounds : null,
        );
      }
    }
  }

  private syncChunkVisibilityState(): void {
    this.syncPlateauDistrictRuntimeStates();

    const hasValidLastFocus = !Number.isNaN(this.lastCulledFocusPos.x);
    if (hasValidLastFocus) {
      const prevFocus = this.lastCulledFocusPos.clone();
      this.updateDistanceCulling(prevFocus, 380, true);
      return;
    }

    const hasActiveShibuya = this.hasActiveShibuyaChunk();
    const isShibuyaGlbActive = this.glbShibuyaStreamGroup !== null && hasActiveShibuya;
    this.setShibuyaGlbOverlappingProceduralVisible(!isShibuyaGlbActive);

    for (const def of WORLD_CHUNK_DEFINITIONS) {
      const isUnloaded = this.unloadedChunkIds.has(def.id);
      const objects = this.chunkObjectsMap.get(def.id) ?? [];
      for (let i = 0; i < objects.length; i++) {
        const obj = objects[i];
        const isHiddenProceduralStation =
          obj === this.proceduralStationGroup && this.glbStationGroup !== null && !isUnloaded;
        const isHiddenProceduralShibuya =
          (obj === this.proceduralShibuyaStreamGroup ||
            obj === this.proceduralScrambleSquareGroup ||
            obj === this.proceduralHikarieGroup ||
            obj === this.proceduralSakuraStageGroup ||
            obj === this.proceduralFukurasGroup ||
            obj === this.proceduralMiyashitaParkGroup ||
            obj === this.proceduralQfront109Group ||
            obj === this.proceduralParcoGroup ||
            obj === this.proceduralCeruleanGroup ||
            obj === this.proceduralMarkCityGroup ||
            obj === this.proceduralCenterGaiArchGroup ||
            obj === this.proceduralHachikoStatueGroup) &&
          isShibuyaGlbActive;
        if (
          isHiddenProceduralStation ||
          isHiddenProceduralShibuya ||
          obj.userData?.permanentlyHiddenByGlb === true
        ) {
          obj.visible = false;
          continue;
        }
        if (obj === this.glbShibuyaStreamGroup || obj === this.glbShibuyaPlateauGroup) {
          obj.visible = hasActiveShibuya;
          continue;
        }
        if (obj.userData?.isPlateauDistrictGroup) {
          const districtId = obj.userData.plateauDistrictId as DriveAreaId | undefined;
          const spec = districtId ? PLATEAU_DISTRICT_SPEC_MAP.get(districtId) : undefined;
          obj.visible = spec ? this.hasActivePlateauDistrictChunk(spec) : false;
          continue;
        }
        const isRoadInfra = Boolean(obj.userData?.isRoadInfrastructure);
        if (isRoadInfra) {
          obj.visible = true;
          continue;
        }
        const isLargeStructure = this.isLargeStructureObject(obj);
        if (isLargeStructure) {
          obj.visible = true;
          if (isUnloaded) {
            this.applySubtreeLodTier(obj, "low");
          }
          continue;
        }
        obj.visible = !isUnloaded;
      }
    }
  }

  /**
   * 直近の `updateDistanceCulling` 実行時における距離ベース多段階 LOD（LOD0 / LOD1 / LOD2 / Culled）統計を取得する。
   */
  public getLodStats(): DistanceLodStats {
    return { ...this.lastLodStats };
  }

  private getOrComputeBounds(obj: THREE.Object3D): THREE.Box3 {
    let bounds = this.cullingBoundsCache.get(obj);
    if (!bounds) {
      bounds = new THREE.Box3().setFromObject(obj);
      this.cullingBoundsCache.set(obj, bounds);
    }
    return bounds;
  }

  private computeDistanceToObject(obj: THREE.Object3D, focusPosition: THREE.Vector3): number {
    const bounds = this.getOrComputeBounds(obj);
    const isEmptyBounds = bounds.isEmpty();
    return isEmptyBounds
      ? obj.position.distanceTo(focusPosition)
      : bounds.distanceToPoint(focusPosition);
  }

  private applySubtreeLodTier(root: THREE.Object3D, tier: "high" | "medium" | "low"): number {
    const isTierUnchanged = root.userData.appliedLodTier === tier;
    let simplifiedCount =
      typeof root.userData.lastSimplifiedSubMeshCount === "number"
        ? root.userData.lastSimplifiedSubMeshCount
        : 0;
    if (isTierUnchanged) {
      return simplifiedCount;
    }

    root.userData.appliedLodTier = tier;
    simplifiedCount = 0;
    const isHighTier = tier === "high";
    const isMediumTier = tier === "medium";

    for (let i = 0; i < root.children.length; i++) {
      const subChild = root.children[i];
      const isHiddenByGlb = subChild.userData.permanentlyHiddenByGlb === true;
      const isHiddenByQuality = subChild.userData.hiddenByGraphicsQuality === true;
      if (isHiddenByGlb || isHiddenByQuality) {
        subChild.visible = false;
        continue;
      }
      const isGuardrailSlot =
        subChild.userData.isGuardrailSlot === true || subChild.name === "JapaneseGuardrailSlot";
      if (isGuardrailSlot) {
        simplifiedCount += RoadProps.applyGuardrailSlotLod(subChild, tier);
        continue;
      }

      const subDetailTier = subChild.userData.lodDetailTier as "high" | "medium" | undefined;
      if (subDetailTier === "high") {
        subChild.visible = isHighTier;
        if (!isHighTier) {
          simplifiedCount += 1;
          continue;
        }
      } else if (subDetailTier === "medium") {
        const shouldShowMedium = isHighTier || isMediumTier;
        subChild.visible = shouldShowMedium;
        if (!shouldShowMedium) {
          simplifiedCount += 1;
          continue;
        }
      }

      const isMesh = (subChild as THREE.Mesh).isMesh === true;
      if (isMesh) {
        if (subChild.userData.initialCastShadow === undefined) {
          subChild.userData.initialCastShadow = subChild.castShadow;
        }
        const canCastShadow = Boolean(subChild.userData.initialCastShadow);
        subChild.castShadow = canCastShadow && isHighTier;
      }

      const hasNestedChildren = subChild.children.length > 0;
      if (hasNestedChildren) {
        simplifiedCount += this.applySubtreeLodTier(subChild, tier);
      }
    }

    root.userData.lastSimplifiedSubMeshCount = simplifiedCount;
    return simplifiedCount;
  }

  private applyRoadSegmentSubPropsLod(
    roadGroup: THREE.Object3D,
    focusPosition: THREE.Vector3,
    segmentDist: number,
  ): {
    segmentTier: "high" | "medium" | "low";
    simplifiedCount: number;
  } {
    const isFarSegment = segmentDist > 165;
    if (isFarSegment) {
      const simplifiedCount = this.applySubtreeLodTier(roadGroup, "low");
      return { segmentTier: "low", simplifiedCount };
    }

    // 道路セグメント自体が近・中距離（<= 165m）の場合、長尺道路（138m〜500m）上の各プロップ・信号機・ガードレールごとに個別距離判定する
    roadGroup.userData.appliedLodTier = "per-child";
    let simplifiedCount = 0;
    const isNearSegment = segmentDist <= 85;
    const segmentTier: "high" | "medium" | "low" = isNearSegment ? "high" : "medium";

    for (let i = 0; i < roadGroup.children.length; i++) {
      const propChild = roadGroup.children[i];
      if (
        propChild.userData.permanentlyHiddenByGlb === true ||
        propChild.userData.hiddenByGraphicsQuality === true
      ) {
        propChild.visible = false;
        continue;
      }
      const isGuardrailSlot =
        propChild.userData.isGuardrailSlot === true || propChild.name === "JapaneseGuardrailSlot";
      if (isGuardrailSlot) {
        const guardTier: "high" | "medium" | "low" =
          segmentDist <= 75 ? "high" : segmentDist <= 150 ? "medium" : "low";
        simplifiedCount += RoadProps.applyGuardrailSlotLod(propChild, guardTier);
        continue;
      }

      const propDetailTier = propChild.userData.lodDetailTier as "high" | "medium" | undefined;
      const isTrafficSignal = propChild.name === "JapaneseTrafficSignalGroup";
      const NeedsPerPropEval = propDetailTier !== undefined || isTrafficSignal;
      if (!NeedsPerPropEval) {
        continue;
      }

      // ローカル座標を道路グループの回転・位置でワールド座標へ変換（高速近似）
      const cosR = Math.cos(roadGroup.rotation.y);
      const sinR = Math.sin(roadGroup.rotation.y);
      const lx = propChild.position.x;
      const lz = propChild.position.z;
      const worldX = roadGroup.position.x + lx * cosR + lz * sinR;
      const worldZ = roadGroup.position.z - lx * sinR + lz * cosR;
      const dx = worldX - focusPosition.x;
      const dz = worldZ - focusPosition.z;
      const propDist = Math.hypot(dx, dz);

      if (propDetailTier === "high") {
        // マンホール・グレーチングは 75m 以内、点字ブロックはセグメント距離 85m 以内のみ表示
        const effectiveDist = lx === 0 && lz === 0 ? segmentDist : propDist;
        const shouldShowHigh = effectiveDist <= 80;
        propChild.visible = shouldShowHigh;
        if (!shouldShowHigh) {
          simplifiedCount += 1;
        }
        continue;
      }

      if (propDetailTier === "medium") {
        // 道路脇の小型規制・警戒標識やデリネーターは 155m 以内のみ表示
        const shouldShowMedium = propDist <= 155;
        propChild.visible = shouldShowMedium;
        if (!shouldShowMedium) {
          simplifiedCount += 1;
        }
        continue;
      }

      if (isTrafficSignal) {
        const signalTier: "high" | "medium" | "low" =
          propDist <= 85 ? "high" : propDist <= 165 ? "medium" : "low";
        simplifiedCount += this.applySubtreeLodTier(propChild, signalTier);
      }
    }

    roadGroup.userData.lastSimplifiedSubMeshCount = simplifiedCount;
    return { segmentTier, simplifiedCount };
  }

  /**
   * 視点または車両座標（focusPosition）からの距離に基づき、遠方の街区・道路セグメント・建築物・街路樹の
   * visible フラグおよび多段階 LOD（LOD0 High / LOD1 Medium / LOD2 Low / Culled）を一括制御する。
   * - Why:
   *   1. 渋谷エリア (x ≈ -750) と東京駅・丸の内エリア (x ≈ 0) は約 750m 離れており、非アクティブエリアをカリングする。
   *   2. 同一エリア内でも遠方（80m〜380m）のモデルについて、高ポリゴン GLB（駅舎・渋谷ストリーム・街路樹・ガードレール）を
   *      軽量なプロシージャル Proxy や幹線メッシュのみに切り替え、PLATEAU ビルのマリオン・スパンドレル・店舗枠や
   *      マンホール・グレーチング・信号機微細部品・遠方シャドウキャストを段階的に省略することで、
   *      近景のミリ単位のディテールを一切損なわずに遠景のドローコールと頂点シェーダー負荷を大幅に削減する。
   */
  public updateDistanceCulling(
    focusPosition: THREE.Vector3,
    maxDrawDistance = 380,
    forceUpdate = false,
  ): number {
    const movedSq = this.lastCulledFocusPos.distanceToSquared(focusPosition);
    const isSameDrawDistance = this.lastCulledMaxDrawDistance === maxDrawDistance;
    const isSmallMovement = !forceUpdate && isSameDrawDistance && movedSq < 25.0;
    if (isSmallMovement) {
      return this.lastLodStats.visibleObjects;
    }
    this.lastCulledFocusPos.copy(focusPosition);
    this.lastCulledMaxDrawDistance = maxDrawDistance;

    let visibleCount = 0;
    let lod0HighCount = 0;
    let lod1MediumCount = 0;
    let lod2LowCount = 0;
    let culledByDistanceCount = 0;
    let simplifiedSubMeshCount = 0;
    let landmarkProxyActiveCount = 0;

    // 1. 大型ランドマーク GLB（東京駅丸の内駅舎・渋谷ストリーム＆渋谷駅複合街区）の距離 LOD 切替（<= 185m: GLB LOD0, > 185m またはチャンク未ロード時: 軽量プロシージャル Proxy）
    const landmarkHighLodDist = Math.min(185, maxDrawDistance * 0.55);
    const largeStructureMaxDist = Math.max(maxDrawDistance * 2.8, 1100);
    const isMarunouchiChunkLoaded = !this.unloadedChunkIds.has("marunouchi-core");
    const isShibuyaChunkLoaded = this.hasActiveShibuyaChunk();

    let stationActiveObject: THREE.Object3D | null = this.proceduralStationGroup;
    let isStationProxyActive = false;
    if (this.proceduralStationGroup !== null) {
      const distStation = this.computeDistanceToObject(this.proceduralStationGroup, focusPosition);
      const useHighGlb =
        this.glbStationGroup !== null &&
        isMarunouchiChunkLoaded &&
        distStation <= landmarkHighLodDist;
      stationActiveObject =
        useHighGlb && this.glbStationGroup ? this.glbStationGroup : this.proceduralStationGroup;
      isStationProxyActive =
        !useHighGlb &&
        distStation <= largeStructureMaxDist &&
        (this.glbStationGroup !== null || !isMarunouchiChunkLoaded);
    }

    let streamActiveObject: THREE.Object3D | null = this.proceduralShibuyaStreamGroup;
    let isStreamProxyActive = false;
    let useHighShibuyaGlb = false;
    if (this.proceduralShibuyaStreamGroup !== null) {
      // Why glbShibuyaStreamGroup がロード済みの場合はその統合バウンディングボックスまでの最短距離を使うか:
      // shibuya_stream.glb には渋谷ストリーム（z=-15）だけでなく首都高3号高架（z=95）・スクランブルスクエア（z=145）・ヒカリエ（z=146）も一体収録されているため、
      // 宮下公園やスクランブル交差点北側（z=240）を走行中に渋谷ストリーム単体からの距離（>185m）だけで判定すると、
      // すぐ目の前（約95m）にあるスクランブルスクエアやヒカリエ・首都高高架まで GLB から Proxy に切り替わってしまうため。
      const distStream =
        this.glbShibuyaStreamGroup !== null
          ? Math.min(
              this.computeDistanceToObject(this.proceduralShibuyaStreamGroup, focusPosition),
              this.computeDistanceToObject(this.glbShibuyaStreamGroup, focusPosition),
            )
          : this.computeDistanceToObject(this.proceduralShibuyaStreamGroup, focusPosition);
      useHighShibuyaGlb =
        this.glbShibuyaStreamGroup !== null &&
        isShibuyaChunkLoaded &&
        distStream <= landmarkHighLodDist;
      streamActiveObject =
        useHighShibuyaGlb && this.glbShibuyaStreamGroup
          ? this.glbShibuyaStreamGroup
          : this.proceduralShibuyaStreamGroup;
      isStreamProxyActive =
        !useHighShibuyaGlb &&
        distStream <= largeStructureMaxDist &&
        (this.glbShibuyaStreamGroup !== null || !isShibuyaChunkLoaded);
    }
    this.setShibuyaGlbOverlappingProceduralVisible(!useHighShibuyaGlb);

    // 2. 街路樹スロット（this.treeSlots）の3段階 LOD 更新（LOD0 <= 85m GLB, LOD1 85..165m 枝付きFallback, LOD2 165..260m 幹+樹冠のみ）
    const processedTreeSlotGroups = new Set<THREE.Object3D>();
    for (let i = 0; i < this.treeSlots.length; i++) {
      const slot = this.treeSlots[i];
      processedTreeSlotGroups.add(slot.slotGroup);
      const isChunkUnloaded = this.unloadedChunkIds.has(slot.chunkId);
      if (isChunkUnloaded) {
        slot.slotGroup.visible = false;
        continue;
      }

      const dist = slot.slotGroup.position.distanceTo(focusPosition);
      const treeMaxDist = Math.min(maxDrawDistance, 260);
      const isTreeCulled = dist > treeMaxDist;
      if (isTreeCulled) {
        slot.slotGroup.visible = false;
        slot.slotGroup.userData.appliedLodTier = "culled";
        culledByDistanceCount += 1;
        continue;
      }

      slot.slotGroup.visible = true;
      visibleCount += 1;
      const treeTier: "high" | "medium" | "low" =
        dist <= 85 ? "high" : dist <= 165 ? "medium" : "low";
      slot.slotGroup.userData.appliedLodTier = treeTier;

      if (treeTier === "high") {
        lod0HighCount += 1;
        if (slot.glbInstance !== null) {
          slot.glbInstance.visible = true;
          slot.fallbackGroup.visible = false;
        } else {
          slot.fallbackGroup.visible = true;
          simplifiedSubMeshCount += this.applySubtreeLodTier(slot.fallbackGroup, "high");
        }
      } else if (treeTier === "medium") {
        lod1MediumCount += 1;
        if (slot.glbInstance !== null) {
          slot.glbInstance.visible = false;
          simplifiedSubMeshCount += 1;
        }
        slot.fallbackGroup.visible = true;
        simplifiedSubMeshCount += this.applySubtreeLodTier(slot.fallbackGroup, "medium");
      } else {
        lod2LowCount += 1;
        if (slot.glbInstance !== null) {
          slot.glbInstance.visible = false;
          simplifiedSubMeshCount += 1;
        }
        slot.fallbackGroup.visible = true;
        simplifiedSubMeshCount += this.applySubtreeLodTier(slot.fallbackGroup, "low");
      }
    }

    // 2b. 全地区 PLATEAU GLB 空間グリッドタイル別 3段階 LOD 制御（渋谷・東京駅・新宿・お台場・スカイツリー・三軒茶屋）
    // 400m×400m 空間セル単位のメッシュに対して距離ベース 3段階 LOD を適用し、
    // 最遠方（> 800m）: Culled（完全非表示）へ自動遷移させて描画負荷やシャドウパス消費を徹底抑制する。
    let handledShibuyaViaRuntime = false;
    for (let i = 0; i < PLATEAU_DISTRICT_SPECS.length; i += 1) {
      const spec = PLATEAU_DISTRICT_SPECS[i];
      const runtime = this.plateauDistrictRuntimes.get(spec.districtId);
      if (!runtime || runtime.group === null || runtime.tileMeshes.length === 0) {
        continue;
      }
      if (spec.districtId === "shibuya") {
        handledShibuyaViaRuntime = true;
      }
      const isDistrictActive = this.hasActivePlateauDistrictChunk(spec);
      runtime.group.visible = isDistrictActive;
      const stats = this.updatePlateauTileMeshesLod(
        runtime.tileMeshes,
        isDistrictActive,
        focusPosition,
        maxDrawDistance,
      );
      visibleCount += stats.visibleCount;
      lod0HighCount += stats.lod0HighCount;
      lod1MediumCount += stats.lod1MediumCount;
      lod2LowCount += stats.lod2LowCount;
      culledByDistanceCount += stats.culledByDistanceCount;
      simplifiedSubMeshCount += stats.simplifiedSubMeshCount;
    }
    if (
      !handledShibuyaViaRuntime &&
      this.glbShibuyaPlateauGroup !== null &&
      this.plateauTileMeshes.length > 0
    ) {
      const stats = this.updatePlateauTileMeshesLod(
        this.plateauTileMeshes,
        isShibuyaChunkLoaded,
        focusPosition,
        maxDrawDistance,
      );
      visibleCount += stats.visibleCount;
      lod0HighCount += stats.lod0HighCount;
      lod1MediumCount += stats.lod1MediumCount;
      lod2LowCount += stats.lod2LowCount;
      culledByDistanceCount += stats.culledByDistanceCount;
      simplifiedSubMeshCount += stats.simplifiedSubMeshCount;
    }

    // 3. シーングラフ直下の全オブジェクトの距離カリング & 階層的サブメッシュ LOD 制御
    const children = this.group.children;
    for (let i = 0; i < children.length; i++) {
      const child = children[i];
      if (processedTreeSlotGroups.has(child)) {
        continue;
      }
      if (
        (child === this.glbShibuyaPlateauGroup && this.plateauTileMeshes.length > 0) ||
        Boolean(child.userData?.isPlateauDistrictGroup)
      ) {
        continue;
      }
      if (
        child.userData?.permanentlyHiddenByGlb === true ||
        child.userData?.hiddenByGraphicsQuality === true
      ) {
        child.visible = false;
        continue;
      }

      const isEnoshimaRoot =
        child.name === "EnoshimaSceneRoot" || child === this.enoshimaSceneBuilder?.group;
      if (isEnoshimaRoot) {
        const isNearEnoshima = focusPosition.x < -10000 && focusPosition.z > 25000;
        child.visible = isNearEnoshima;
        if (isNearEnoshima) {
          visibleCount += 1;
          lod0HighCount += 1;
        }
        continue;
      }

      const isCityGround =
        child.name === "CityWideGroundMesh" || child.name === "ShibuyaTerrainMesh";
      if (isCityGround) {
        child.visible = true;
        visibleCount += 1;
        lod0HighCount += 1;
        continue;
      }

      const isRoadInfra = Boolean(child.userData?.isRoadInfrastructure);
      const isLargeStructure = this.isLargeStructureObject(child);
      const assignedChunkId = this.objectToChunkId.get(child);
      const isAssignedChunkUnloaded = Boolean(
        assignedChunkId && this.unloadedChunkIds.has(assignedChunkId),
      );
      const isChunkUnloaded = Boolean(!isRoadInfra && !isLargeStructure && isAssignedChunkUnloaded);
      if (isChunkUnloaded) {
        child.visible = false;
        continue;
      }

      // 東京駅・渋谷ストリーム（および GLB 内包のスクランブルスクエア・ヒカリエ・サクラステージ・フクラス・MIYASHITA PARK・QFRONT/109）の GLB とプロシージャル Proxy の排他選択
      const isInactiveStationVariant =
        (child === this.proceduralStationGroup || child === this.glbStationGroup) &&
        child !== stationActiveObject;
      const isInactiveStreamVariant =
        (child === this.proceduralShibuyaStreamGroup || child === this.glbShibuyaStreamGroup) &&
        child !== streamActiveObject;
      const isInactiveShibuyaSubLandmark =
        useHighShibuyaGlb &&
        (child === this.proceduralScrambleSquareGroup ||
          child === this.proceduralHikarieGroup ||
          child === this.proceduralSakuraStageGroup ||
          child === this.proceduralFukurasGroup ||
          child === this.proceduralMiyashitaParkGroup ||
          child === this.proceduralQfront109Group ||
          child === this.proceduralParcoGroup ||
          child === this.proceduralCeruleanGroup ||
          child === this.proceduralMarkCityGroup ||
          child === this.proceduralCenterGaiArchGroup ||
          child === this.proceduralHachikoStatueGroup);
      if (isInactiveStationVariant || isInactiveStreamVariant || isInactiveShibuyaSubLandmark) {
        child.visible = false;
        continue;
      }

      // 渋谷〜宮益坂〜青山西エリア走行中（focusPosition.x < -345）は、座標上青山通り・宮益坂上へ侵食する
      // 千代田区大手町西端ビル群（localX <= -340: 読売新聞東京本社ビル 13101-bldg-5105 等）をカリングする
      const isInShibuyaOrAoyamaWest = focusPosition.x < -345;
      const isChiyodaOtemachiOverlap = child.userData?.isChiyodaOtemachiOverlap === true;
      if (isInShibuyaOrAoyamaWest && isChiyodaOtemachiOverlap) {
        child.visible = false;
        child.userData.appliedLodTier = "culled";
        culledByDistanceCount += 1;
        continue;
      }

      const dist = this.computeDistanceToObject(child, focusPosition);
      const extendedDrawDist =
        typeof child.userData?.extendedDrawDistanceM === "number"
          ? child.userData.extendedDrawDistanceM
          : 0;
      const customMaxDist =
        extendedDrawDist > 0
          ? Math.max(maxDrawDistance, extendedDrawDist)
          : typeof child.userData?.maxLodDrawDistance === "number"
            ? Math.min(maxDrawDistance, child.userData.maxLodDrawDistance)
            : isLargeStructure
              ? largeStructureMaxDist
              : isRoadInfra
                ? Math.max(maxDrawDistance + 220, 600)
                : maxDrawDistance;
      const isWithinDrawDistance = dist <= customMaxDist;
      child.visible = isWithinDrawDistance;
      if (!isWithinDrawDistance) {
        child.userData.appliedLodTier = "culled";
        culledByDistanceCount += 1;
        continue;
      }

      visibleCount += 1;

      if (
        (child === this.proceduralStationGroup && isStationProxyActive) ||
        (child === this.proceduralShibuyaStreamGroup && isStreamProxyActive)
      ) {
        landmarkProxyActiveCount += 1;
        simplifiedSubMeshCount += 18; // 高精細 GLB サブメッシュ群の省略分
      }

      if (isRoadInfra) {
        const roadLod = this.applyRoadSegmentSubPropsLod(child, focusPosition, dist);
        simplifiedSubMeshCount += roadLod.simplifiedCount;
        if (roadLod.segmentTier === "high") {
          lod0HighCount += 1;
        } else if (roadLod.segmentTier === "medium") {
          lod1MediumCount += 1;
        } else {
          lod2LowCount += 1;
        }
        continue;
      }

      // PLATEAU 建築物・ランドマーク・街灯・ボラード・カスタム標識の3段階 LOD ティア判定
      // Why 未ロードチャンク内の大型構造物は距離にかかわらず "low" (LOD2) 固定とするか:
      // チャンクがまだアクティブ化されていない（または Evict 済みの）遠方エリアのビル群は、
      // 3ボックスの基本シルエット（castShadow=false）のみを描画してドローコールとシャドウ負荷を最小限に抑えるため。
      const isBuilding = Boolean(child.userData?.buildingId) || isLargeStructure;
      const highThreshold = isBuilding ? 135 : 85;
      const mediumThreshold = isBuilding ? 235 : 160;
      const objTier: "high" | "medium" | "low" = isAssignedChunkUnloaded
        ? "low"
        : dist <= highThreshold
          ? "high"
          : dist <= mediumThreshold
            ? "medium"
            : "low";

      simplifiedSubMeshCount += this.applySubtreeLodTier(child, objTier);
      if (objTier === "high") {
        lod0HighCount += 1;
      } else if (objTier === "medium") {
        lod1MediumCount += 1;
      } else {
        lod2LowCount += 1;
      }
    }

    this.lastLodStats = {
      visibleObjects: visibleCount,
      lod0HighCount,
      lod1MediumCount,
      lod2LowCount,
      culledByDistanceCount,
      simplifiedSubMeshCount,
      landmarkProxyActiveCount,
    };

    return visibleCount;
  }

  /**
   * AssetManagerUI 等から編集された道路定義をランタイムの該当道路メッシュ・シェーダーへ即時反映する
   */
  public applyRoadDefinitionOverride(road: RoadDefinition): { matchedSegments: number } {
    return logger.withTrace("cityMap", "road.override", () => {
      this.roadOverrides.set(road.id, road);

      const norm = (val: string): string => val.toLowerCase().replace(/[^a-z0-9]/g, "");
      const roadIdKey = norm(road.id);
      const roadCoreTokens = road.id
        .toLowerCase()
        .split(/[_-]+/)
        .filter(
          (t) =>
            t.length >= 3 &&
            t !== "dori" &&
            t !== "road" &&
            t !== "ave" &&
            t !== "street" &&
            t !== "route" &&
            t !== "shibuya",
        );

      const matchesRoadName = (candidateName: unknown): boolean => {
        if (typeof candidateName !== "string" || candidateName.length === 0) {
          return false;
        }
        const candNorm = norm(candidateName);
        if (
          candNorm === roadIdKey ||
          roadIdKey.includes(candNorm) ||
          candNorm.includes(roadIdKey)
        ) {
          return true;
        }
        return roadCoreTokens.length > 0 && roadCoreTokens.every((tok) => candNorm.includes(tok));
      };

      let matchedMaterials = 0;
      for (const mat of this.roadMaterials) {
        if (matchesRoadName(mat.userData?.roadName)) {
          mat.uRoadWidth.value = Math.max(4.0, road.width);
          matchedMaterials += 1;
        }
      }

      let matchedSegments = 0;
      for (const child of this.group.children) {
        if (!matchesRoadName(child.userData?.roadName)) {
          continue;
        }
        matchedSegments += 1;
        child.traverse((obj) => {
          if (obj === child) {
            return;
          }
          const name = obj.name;
          if (
            obj.userData?.isSidewalkSurface ||
            name.startsWith("StraightSidewalk_") ||
            name.startsWith("StraightCurb_") ||
            name.startsWith("StraightLGutter_") ||
            name.startsWith("StraightCatchBasins_") ||
            name.startsWith("CurvedSidewalk_") ||
            name.startsWith("CurvedCurb_") ||
            name.startsWith("CurvedLGutter_") ||
            name.startsWith("CurvedCatchBasins_") ||
            name.startsWith("IntersectionCatchBasin")
          ) {
            obj.visible = road.hasSidewalk;
          } else if (obj.userData?.markingType === "Crosswalk" || name.includes("Crosswalk")) {
            obj.visible = road.markings.hasCrosswalks;
          } else if (
            obj.userData?.markingType === "TactilePaving" ||
            name.includes("Tactile") ||
            name.includes("Braille")
          ) {
            obj.visible = road.markings.hasTactilePaving;
          } else if (name.includes("Shoulder")) {
            obj.visible = road.markings.hasShoulderLines;
          } else if (name.includes("Guardrail")) {
            obj.visible = road.props.hasGuardrails;
          } else if (name.includes("Manhole")) {
            obj.visible = road.props.hasManholes;
          } else if (name === "JapaneseTrafficSignalGroup") {
            obj.visible = road.props.hasTrafficLights;
          } else if (name.includes("Median")) {
            obj.visible = road.hasMedian;
          }
        });
      }

      logger.info("roads", "road_definition_override_applied", "道路定義オーバーライドを適用", {
        roadId: road.id,
        roadName: road.name,
        width: road.width,
        hasSidewalk: road.hasSidewalk,
        matchedMaterials,
        matchedSegments,
      });

      return { matchedSegments };
    });
  }

  /**
   * ランタイム適用済みの道路定義オーバーライドを取得する
   */
  public getAppliedRoadOverride(roadId: string): RoadDefinition | undefined {
    return this.roadOverrides.get(roadId);
  }
}
