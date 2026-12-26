import type RAPIER from "@dimforge/rapier3d-compat";
import * as THREE from "three";
import { assetManager } from "../assets/assetManager";
import { createGltfLoader } from "../assets/gltfLoaderFactory";
import { getGraphicsQualityPreset } from "../core/graphicsQuality";
import { logger } from "../core/logger";
import {
  ENOSHIMA_BEACH_RAMP_POINTS,
  ENOSHIMA_CROSSING_LOCAL,
  ENOSHIMA_STATION_ACCESS_POINTS,
  getEnoshimaOpenData,
  sampleEnoshimaTerrainY,
} from "../openData/enoshimaTerrain";
import { EnoshimaOceanMaterial } from "../shaders/enoshimaOceanShader";
import {
  applyVegetationWindAndTranslucency,
  createVegetationWindUniformBundle,
  syncVegetationWindUniformBundle,
} from "../shaders/treeShader";
import {
  createEnoshimaDecalMaterial,
  createEnoshimaStandardMaterial,
  getEnoshimaTextures,
  type EnoshimaTextureSuite,
} from "../textures/enoshimaTextures";
import {
  configureFoliageCutoutMaterial,
  DEFAULT_FOLIAGE_ALPHA_TEST,
  syncFoliageCutoutAlphaToCoverage,
} from "../textures/foliageAlphaMipmap";
import type { GraphicsQuality, TimeOfDay, WeatherCondition } from "../types";
import {
  EnoshimaCrossingController,
  ENOSHIMA_CROSSING_RAIL_TOP_Y,
  ENOSHIMA_TRAIN_LENGTH_M,
} from "./enoshimaCrossingController";
import {
  EnoshimaIslandBuilder,
  ENOSHIMA_PHASE2_SPAWNS,
  type EnoshimaSpawnTransform,
} from "./enoshimaIslandBuilder";

export { EnoshimaIslandBuilder, ENOSHIMA_PHASE2_SPAWNS, type EnoshimaSpawnTransform };

/**
 * 鎌倉高校前1号踏切・日坂・国道134号・七里ヶ浜・江の島 フォトリアル海岸シーンビルダー。
 *
 * 【浮動小数点ジッター対策】
 * 全ヒーローメッシュは踏切中心 `(0, 0, 0)` のアンカー相対座標系で構築し、
 * ルート `THREE.Group` を `ENOSHIMA_CROSSING_LOCAL (-19088.55, 0, 39426.27)` に配置する。
 */

export interface EnoshimaSceneBuilderOptions {
  /** Node 単体テスト等向けに非同期 GLB ロードを抑止する */
  readonly deferGlbLoads?: boolean;
  /** 初期ミュート状態 */
  readonly muted?: boolean;
  /** 踏切コントローラーの初期位相オフセット秒 */
  readonly crossingInitialOffsetSec?: number;
}

export interface EnoshimaEnvironmentState {
  readonly timeOfDay: TimeOfDay;
  readonly weather: WeatherCondition;
  readonly sunDir: THREE.Vector3;
  readonly sunColor: THREE.Color;
  readonly skyHorizon: THREE.Color;
  readonly skyZenith: THREE.Color;
  readonly rainWetness: number;
  readonly cloudCover?: number;
}

interface CrossingVisualRig {
  readonly root: THREE.Group;
  readonly lampLeftMat: THREE.MeshStandardMaterial | null;
  readonly lampRightMat: THREE.MeshStandardMaterial | null;
  readonly arrowLeftMat: THREE.MeshStandardMaterial | null;
  readonly arrowRightMat: THREE.MeshStandardMaterial | null;
}

interface GateArmRig {
  readonly pivot: THREE.Group;
  /** 閉鎖回転方向（左/+X側か右/-X側か） */
  readonly sideSign: 1 | -1;
}

interface TrainVisualRig {
  readonly root: THREE.Group;
  readonly headlightFrontMat: THREE.MeshStandardMaterial | null;
  readonly headlightRearMat: THREE.MeshStandardMaterial | null;
  readonly interiorLightMat: THREE.MeshStandardMaterial | null;
  /** ヘッドライト前方加算ブルームコーン（PointLight 禁止規約準拠） */
  readonly headlightGlowMesh: THREE.Mesh | null;
  readonly headlightGlowMat: THREE.MeshBasicMaterial | null;
  /** GLB 前方向オフセット（ローカル +Z 進行基準） */
  forwardOffsetYaw: number;
}

interface CoastalNpcCarSlot {
  readonly group: THREE.Group;
  xRel: number;
  readonly laneZ: number;
  readonly speedMps: number;
  readonly dirSign: 1 | -1;
}

const RAIL_GAUGE_M = 1.067;
const RAIL_HALF_GAUGE_M = RAIL_GAUGE_M * 0.5;
const PANTOGRAPH_HEIGHT_M = 5.15;
const CONTACT_WIRE_Y = ENOSHIMA_CROSSING_RAIL_TOP_Y + PANTOGRAPH_HEIGHT_M;
const ROUTE134_ROAD_Y = 10.2;
const CROSSING_ROAD_Y = 10.2;
const ENOSHIMA_ISLAND_REL_POS = new THREE.Vector3(-2145.92, 0.0, 753.43);
const KAMAKURA_KOKO_MAE_STA_REL = new THREE.Vector2(-144.35, -12.54);

const MODEL_PATHS = {
  train: "/models/enoden_300_train.glb",
  props: "/models/enoshima_crossing_props.glb",
  island: "/models/enoshima_island_landmark.glb",
  npc: "/models/npc_vehicles.glb",
  archKit: "/models/enoshima_architecture_kit.glb",
} as const;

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

/**
 * SSOT 基準のヒーロー断面高（アンカー相対 Z）を返す。
 * 地形メッシュ・道路リボン・物理コライダーの厳密整合用。
 */
function sampleSlopeY(zRel: number): number {
  if (zRel >= 55.0) {
    return 0.0;
  }
  if (zRel >= 25.0) {
    return 2.4 * (1.0 - (zRel - 25.0) / 30.0);
  }
  if (zRel >= 20.0) {
    return 10.2 + (2.4 - 10.2) * ((zRel - 20.0) / 5.0);
  }
  if (zRel >= 0.0) {
    return 10.2;
  }
  if (zRel >= -21.0) {
    return 10.2 + (12.3 - 10.2) * ((0.0 - zRel) / 21.0);
  }
  if (zRel >= -43.0) {
    return 12.3 + (14.7 - 12.3) * ((-21.0 - zRel) / 22.0);
  }
  if (zRel >= -65.0) {
    return 14.7 + (17.1 - 14.7) * ((-43.0 - zRel) / 22.0);
  }
  if (zRel >= -98.0) {
    return 17.1 + (20.8 - 17.1) * ((-65.0 - zRel) / 33.0);
  }
  if (zRel >= -135.0) {
    return 20.8 + (26.8 - 20.8) * ((-98.0 - zRel) / 37.0);
  }
  return 26.8;
}

/**
 * 2点間を結ぶわずかに垂れ下がったカテナリー（架線・電線）チューブを生成する。
 */
function createSagWireMesh(
  start: THREE.Vector3,
  end: THREE.Vector3,
  sagM: number,
  radiusM: number,
  material: THREE.Material,
  segments = 10,
): THREE.Mesh {
  const pts: THREE.Vector3[] = [];
  for (let i = 0; i <= segments; i += 1) {
    const t = i / segments;
    const p = new THREE.Vector3().lerpVectors(start, end, t);
    p.y -= Math.sin(t * Math.PI) * sagM;
    pts.push(p);
  }
  const curve = new THREE.CatmullRomCurve3(pts);
  const geo = new THREE.TubeGeometry(curve, segments, radiusM, 4, false);
  const mesh = new THREE.Mesh(geo, material);
  mesh.castShadow = false;
  mesh.receiveShadow = false;
  return mesh;
}

/**
 * 消波ブロック（テトラポッド）の簡易4脚ジオメトリ群をマージ生成する。
 */
function createTetrapodGeometry(): THREE.BufferGeometry {
  const legs = [
    new THREE.Vector3(0, 1, 0),
    new THREE.Vector3(0.9428, -0.3333, 0),
    new THREE.Vector3(-0.4714, -0.3333, 0.8165),
    new THREE.Vector3(-0.4714, -0.3333, -0.8165),
  ];
  const positions: number[] = [];
  const normals: number[] = [];
  const uvs: number[] = [];
  const indices: number[] = [];

  const up = new THREE.Vector3(0, 1, 0);
  const tmpQuat = new THREE.Quaternion();
  const tmpMat = new THREE.Matrix4();
  const baseCyl = new THREE.CylinderGeometry(0.24, 0.44, 1.35, 7, 1);

  let vertOffset = 0;
  for (const dir of legs) {
    const clone = baseCyl.clone();
    clone.translate(0, 0.62, 0);
    tmpQuat.setFromUnitVectors(up, dir.clone().normalize());
    tmpMat.makeRotationFromQuaternion(tmpQuat);
    clone.applyMatrix4(tmpMat);

    const pos = clone.attributes.position as THREE.BufferAttribute;
    const norm = clone.attributes.normal as THREE.BufferAttribute;
    const uv = clone.attributes.uv as THREE.BufferAttribute;
    const idx = clone.index;
    for (let i = 0; i < pos.count; i += 1) {
      positions.push(pos.getX(i), pos.getY(i), pos.getZ(i));
      normals.push(norm.getX(i), norm.getY(i), norm.getZ(i));
      uvs.push(uv.getX(i), uv.getY(i));
    }
    if (idx) {
      for (let i = 0; i < idx.count; i += 1) {
        indices.push(idx.getX(i) + vertOffset);
      }
    }
    vertOffset += pos.count;
    clone.dispose();
  }
  baseCyl.dispose();

  const merged = new THREE.BufferGeometry();
  merged.setAttribute("position", new THREE.Float32BufferAttribute(positions, 3));
  merged.setAttribute("normal", new THREE.Float32BufferAttribute(normals, 3));
  merged.setAttribute("uv", new THREE.Float32BufferAttribute(uvs, 2));
  merged.setIndex(indices);
  return merged;
}

/**
 * 距離近傍を高密度にした非線形相模湾オーシャンメッシュ（7km E-W × 5.7km offshore、鎌倉高校前〜江の島/片瀬湾の双方を高解像度化）。
 */
function createSagamiBayGeometry(): THREE.BufferGeometry {
  const segX = 220;
  const segZ = 180;
  const minX = -4600.0;
  const maxX = 2400.0;
  const centerX = (minX + maxX) * 0.5; // -1100.0 (鎌倉高校前 0 と江の島 -2146 の中間)
  const halfSpanX = (maxX - minX) * 0.5; // 3500.0
  const minZ = -140.0;
  const maxZ = 5600.0;

  const sampleX = (i: number): number => {
    const t = (i / segX) * 2.0 - 1.0; // -1..1
    const curved = Math.sign(t) * (0.45 * Math.abs(t) + 0.55 * Math.abs(t) ** 2.4);
    return centerX + curved * halfSpanX;
  };
  const sampleZ = (j: number): number => {
    const v = j / segZ; // 0..1
    return minZ + (maxZ - minZ) * (0.14 * v + 0.86 * v ** 2.45);
  };

  const vertCount = (segX + 1) * (segZ + 1);
  const positions = new Float32Array(vertCount * 3);
  const normals = new Float32Array(vertCount * 3);
  const uvs = new Float32Array(vertCount * 2);
  const indices: number[] = [];

  for (let j = 0; j <= segZ; j += 1) {
    const z = sampleZ(j);
    const v = j / segZ;
    for (let i = 0; i <= segX; i += 1) {
      const x = sampleX(i);
      const u = i / segX;
      const idx = j * (segX + 1) + i;
      positions[idx * 3 + 0] = x;
      positions[idx * 3 + 1] = 0.0;
      positions[idx * 3 + 2] = z;
      normals[idx * 3 + 0] = 0.0;
      normals[idx * 3 + 1] = 1.0;
      normals[idx * 3 + 2] = 0.0;
      uvs[idx * 2 + 0] = u;
      uvs[idx * 2 + 1] = v;
    }
  }

  for (let j = 0; j < segZ; j += 1) {
    for (let i = 0; i < segX; i += 1) {
      const a = j * (segX + 1) + i;
      const b = a + 1;
      const c = a + (segX + 1);
      const d = c + 1;
      indices.push(a, c, b, b, c, d);
    }
  }

  const geo = new THREE.BufferGeometry();
  geo.setAttribute("position", new THREE.BufferAttribute(positions, 3));
  geo.setAttribute("normal", new THREE.BufferAttribute(normals, 3));
  geo.setAttribute("uv", new THREE.BufferAttribute(uvs, 2));
  geo.setIndex(indices);
  return geo;
}

/**
 * 鎌倉高校前・江ノ島フォトリアル沿岸シーン全体を構築・管理するクラス。
 */
export class EnoshimaSceneBuilder {
  public readonly group: THREE.Group;
  public readonly crossingController: EnoshimaCrossingController;
  public readonly oceanMaterial: EnoshimaOceanMaterial;
  public readonly islandBuilder: EnoshimaIslandBuilder;

  private readonly textures: EnoshimaTextureSuite;
  private readonly ownedGeometries: THREE.BufferGeometry[] = [];
  private readonly ownedMaterials: THREE.Material[] = [];
  private readonly ownedClonedTextures: THREE.Texture[] = [];
  private readonly foliageWindUniforms = createVegetationWindUniformBundle({
    windSpeed: 1.75,
    windStrength: 0.24,
  });
  private quality: GraphicsQuality = "high";

  private readonly warningRigs: CrossingVisualRig[] = [];
  private readonly gateArms: GateArmRig[] = [];
  private readonly lampLensMaterials: THREE.MeshStandardMaterial[] = [];
  private readonly npcCars: CoastalNpcCarSlot[] = [];

  private trainRig: TrainVisualRig | null = null;
  private islandGroup: THREE.Group;
  private stationFallbackShelter: THREE.Group | null = null;
  private seaCandleBeaconMat: THREE.MeshStandardMaterial | null = null;
  private seaCandleBeaconHaloMat: THREE.MeshBasicMaterial | null = null;
  private islandTownLightsMat: THREE.MeshStandardMaterial | null = null;
  private propsSlotsGroup: THREE.Group;
  private fallbackPropsGroup: THREE.Group;
  private fallbackFoliageGroup = new THREE.Group();
  private archKitFoliageGroup = new THREE.Group();
  private readonly nissakaPineMatrices: THREE.Matrix4[] = [];
  private readonly nissakaShrubMatrices: THREE.Matrix4[] = [];
  private glbLoadPromise: Promise<void> | null = null;
  private glbPropsLoaded = false;
  private glbTrainLoaded = false;
  private glbArchKitLoaded = false;
  private disposed = false;

  private physicsBody: RAPIER.RigidBody | null = null;
  private physicsColliders: RAPIER.Collider[] = [];
  private drivableColliderHandles: number[] = [];
  private obstacleColliderHandles: number[] = [];
  private physicsWorldRef: RAPIER.World | null = null;

  private envState: EnoshimaEnvironmentState = {
    timeOfDay: "sunset",
    weather: "clear",
    sunDir: new THREE.Vector3(-0.917, 0.148, 0.37).normalize(),
    sunColor: new THREE.Color(0xffa454),
    skyHorizon: new THREE.Color(0xfc9b4d),
    skyZenith: new THREE.Color(0x283675),
    rainWetness: 0.0,
    cloudCover: 0.18,
  };

  private readonly scratchVec = new THREE.Vector3();
  private readonly anchorWorldPos = new THREE.Vector3(
    ENOSHIMA_CROSSING_LOCAL.x,
    0,
    ENOSHIMA_CROSSING_LOCAL.z,
  );
  private viewpointCallback: ((id: string) => void) | null = null;

  constructor(options: EnoshimaSceneBuilderOptions = {}) {
    this.group = new THREE.Group();
    this.group.name = "EnoshimaSceneRoot";
    this.group.position.copy(this.anchorWorldPos);

    this.textures = getEnoshimaTextures();
    this.crossingController = new EnoshimaCrossingController({
      muted: options.muted ?? false,
      initialOffsetSec: options.crossingInitialOffsetSec,
    });

    // 外部オープンデータに江ノ電実軌道があれば同期
    this.syncOpenDataTrack();

    this.oceanMaterial = new EnoshimaOceanMaterial({
      anchorXZ: [ENOSHIMA_CROSSING_LOCAL.x, ENOSHIMA_CROSSING_LOCAL.z],
      shoreZ: 55.0,
      waveHeight: 1.0,
      waveSpeed: 1.0,
      // hdr-gi-camera (#43): 江の島周囲・稚児ヶ淵・湘南港・片瀬海岸の砕波距離場リングを有効化
      islandSurfEnabled: true,
      kataseSurfEnabled: true,
      islandCenterXZ: [-2150.0, 770.0],
      islandRadiiXZ: [405.0, 255.0],
      islandRotationRad: -0.34,
      chigoCenterXZ: [-2552.0, 989.0],
      chigoRadius: 95.0,
      harborCenterXZ: [-1540.0, 811.0],
      harborRadiiXZ: [195.0, 155.0],
      harborBreakwaterRadius: 220.0,
      islandFoamIntensity: 1.0,
    });
    this.ownedMaterials.push(this.oceanMaterial);

    this.islandBuilder = new EnoshimaIslandBuilder({
      deferGlbLoads: options.deferGlbLoads,
    });

    this.propsSlotsGroup = new THREE.Group();
    this.propsSlotsGroup.name = "EnoshimaGlbPropsContainer";
    this.fallbackPropsGroup = new THREE.Group();
    this.fallbackPropsGroup.name = "EnoshimaFallbackProps";
    this.islandGroup = new THREE.Group();
    this.islandGroup.name = "EnoshimaIslandLandmark";
    this.islandGroup.position.copy(ENOSHIMA_ISLAND_REL_POS);
    // Phase 2 では EnoshimaIslandBuilder が 8m 実測 DEM + 双子橋 + 全11ランドマークを描画するため、
    // Phase 1 の簡易遠景島シルエットを非表示にして二重描画・Z-fighting を防ぐ。
    this.islandGroup.visible = false;

    this.buildCoastalTerrain();
    this.buildOcean();
    this.buildSeawallAndStairs();
    this.buildTetrapods();
    this.buildNissakaSlope();
    this.buildRoute134();
    this.buildEnodenTrackAndCrossing();
    this.buildStationFallback();
    this.buildFallbackCrossingProps();
    this.buildFallbackTrain();
    this.buildCoastalNpcCars();

    this.fallbackFoliageGroup.name = "NissakaFallbackFoliage";
    this.archKitFoliageGroup.name = "NissakaArchKitFoliage";
    this.group.add(this.fallbackPropsGroup);
    this.group.add(this.propsSlotsGroup);
    this.group.add(this.fallbackFoliageGroup);
    this.group.add(this.archKitFoliageGroup);
    this.group.add(this.islandGroup);
    this.group.add(this.islandBuilder.group);

    const shouldLoadGlbs = !options.deferGlbLoads && typeof window !== "undefined";
    if (shouldLoadGlbs) {
      void this.ensureGlbAssetsLoaded();
    }

    this.applyEnvironmentVisuals();
    this.updateCrossingRig(0, 12.0);
  }

  public setViewpointCallback(cb: ((id: string) => void) | null): void {
    this.viewpointCallback = cb;
  }

  public triggerViewpoint(id: string): void {
    if (this.viewpointCallback) {
      this.viewpointCallback(id);
    }
  }

  private trackGeo<T extends THREE.BufferGeometry>(geo: T): T {
    this.ownedGeometries.push(geo);
    return geo;
  }

  private trackMat<T extends THREE.Material>(mat: T): T {
    this.ownedMaterials.push(mat);
    if (mat instanceof THREE.MeshStandardMaterial) {
      const candidates = [mat.map, mat.normalMap, mat.roughnessMap, mat.metalnessMap, mat.aoMap];
      const baseSet = new Set<THREE.Texture | null>([
        this.textures.asphalt.map,
        this.textures.asphalt.normalMap,
        this.textures.asphalt.roughnessMap,
        this.textures.asphalt.aoMap,
        this.textures.retainingConcrete.map,
        this.textures.retainingConcrete.normalMap,
        this.textures.retainingConcrete.roughnessMap,
        this.textures.retainingConcrete.aoMap,
        this.textures.stoneWall.map,
        this.textures.stoneWall.normalMap,
        this.textures.stoneWall.roughnessMap,
        this.textures.stoneWall.aoMap,
        this.textures.brickWall.map,
        this.textures.brickWall.normalMap,
        this.textures.brickWall.roughnessMap,
        this.textures.brickWall.aoMap,
        this.textures.ballast.map,
        this.textures.ballast.normalMap,
        this.textures.ballast.roughnessMap,
        this.textures.ballast.aoMap,
        this.textures.sleepers.map,
        this.textures.sleepers.normalMap,
        this.textures.sleepers.roughnessMap,
        this.textures.galvanizedMetal.map,
        this.textures.galvanizedMetal.normalMap,
        this.textures.galvanizedMetal.roughnessMap,
        this.textures.galvanizedMetal.metalnessMap,
        this.textures.beachSand.map,
        this.textures.beachSand.normalMap,
        this.textures.beachSand.roughnessMap,
        this.textures.wetBeachSand.map,
        this.textures.wetBeachSand.normalMap,
        this.textures.wetBeachSand.roughnessMap,
        this.textures.crossingDeck.map,
        this.textures.crossingDeck.normalMap,
        this.textures.crossingDeck.roughnessMap,
        this.textures.cliffRock.map,
        this.textures.cliffRock.normalMap,
        this.textures.cliffRock.roughnessMap,
        this.textures.coastalFoliage.map,
        this.textures.coastalFoliage.normalMap,
        this.textures.coastalFoliage.aoMap,
        this.textures.weatheredWood.map,
        this.textures.tactilePaving.map,
        this.textures.tactilePaving.normalMap,
        this.textures.decalTomare.map,
        this.textures.decalStopLine.map,
        this.textures.decalCrosswalk.map,
        this.textures.decalOrangeCenter.map,
        this.textures.decalSlopeArrow.map,
      ]);
      for (const tex of candidates) {
        if (tex && !baseSet.has(tex)) {
          this.ownedClonedTextures.push(tex);
        }
      }
    }
    return mat;
  }

  private syncOpenDataTrack(): void {
    const bundle = getEnoshimaOpenData();
    if (!bundle) {
      return;
    }
    const corridorTracks = bundle.enodenTracks.filter((t) => t.inEnoshimaCorridor);
    if (corridorTracks.length === 0) {
      return;
    }
    // 踏切中心 (0, 0) を通過する最長の軌道ポリラインのみを採用し、
    // 七里ヶ浜寄り等の断片セグメントによる列車位置ズレ（743m オフセット）を防ぐ。
    let bestPoints: Array<{ x: number; z: number }> | null = null;
    let bestLen = -1;
    for (const candidate of corridorTracks) {
      const rel = candidate.pointsLocal.map(([x, z]) => ({
        x: x - ENOSHIMA_CROSSING_LOCAL.x,
        z: z - ENOSHIMA_CROSSING_LOCAL.z,
      }));
      let minOriginDistSq = Number.POSITIVE_INFINITY;
      let totalLen = 0;
      for (let i = 0; i < rel.length - 1; i += 1) {
        const a = rel[i]!;
        const b = rel[i + 1]!;
        const dx = b.x - a.x;
        const dz = b.z - a.z;
        const segLen = Math.hypot(dx, dz);
        totalLen += segLen;
        if (segLen < 0.01) {
          continue;
        }
        const tx = dx / segLen;
        const tz = dz / segLen;
        const proj = Math.max(0, Math.min(segLen, -(a.x * tx + a.z * tz)));
        const px = a.x + tx * proj;
        const pz = a.z + tz * proj;
        const dSq = px * px + pz * pz;
        if (dSq < minOriginDistSq) {
          minOriginDistSq = dSq;
        }
      }
      // 踏切 (0,0) から 1.0m 以内・総延長 600m 以上を満たす実測軌道のみ差し替える。
      // （PLATEAU 14204/14205 断片セグメントは踏切位置で ±5.4m〜744m ズレているため、
      //   狭軌レール・黄色踏切版・パンタ架線と完全一致させるべく DEFAULT_ENOSHIMA_TRACK_POLYLINE を保持する）
      if (minOriginDistSq <= 1.0 && totalLen >= 600.0 && totalLen > bestLen) {
        bestLen = totalLen;
        bestPoints = rel;
      }
    }
    if (bestPoints && bestPoints.length >= 2) {
      this.crossingController.setTrackPolyline(bestPoints);
    }
  }

  /**
   * 1. 相模湾オーシャンメッシュ（10km × 6.5km）。
   */
  private buildOcean(): void {
    const geo = this.trackGeo(createSagamiBayGeometry());
    const mesh = new THREE.Mesh(geo, this.oceanMaterial);
    mesh.name = "SagamiBayOcean";
    mesh.receiveShadow = false;
    mesh.castShadow = false;
    mesh.frustumCulled = false;
    this.group.add(mesh);
  }

  /**
   * 2. 鎌倉丘陵・七里ヶ浜乾燥砂浜・波打ち際湿潤砂浜のレイヤー地形。
   */
  private buildCoastalTerrain(): void {
    // 丘陵・背景法面（北側 z_rel -165..+20.2, x_rel -245..+700。西側は EnoshimaIslandBuilder へ接続）
    const hillW = 945;
    const hillCenterX = 227.5;
    const hillD = 185.2;
    const hillGeo = this.trackGeo(new THREE.PlaneGeometry(hillW, hillD, 110, 56));
    hillGeo.rotateX(-Math.PI * 0.5);
    const hillPos = hillGeo.attributes.position as THREE.BufferAttribute;
    for (let i = 0; i < hillPos.count; i += 1) {
      const xRel = hillPos.getX(i) + hillCenterX;
      const zRel = hillPos.getZ(i) - 165.0 + hillD * 0.5;
      const worldX = ENOSHIMA_CROSSING_LOCAL.x + xRel;
      const worldZ = ENOSHIMA_CROSSING_LOCAL.z + zRel;
      const inHeroSlope = Math.abs(xRel) < 70 && zRel >= -135 && zRel <= 21;
      let y = inHeroSlope ? sampleSlopeY(zRel) : sampleEnoshimaTerrainY(worldX, worldZ);
      const isPavedNissaka = Math.abs(xRel) < 5.5 && zRel > -136 && zRel < 6.5;
      const isPavedR134 = zRel > 4.2 && zRel < 20.6;
      const isTrackBed = Math.abs(zRel - this.estimateTrackZ(xRel)) < 2.6;
      if (isPavedR134) {
        // Why ROUTE134_ROAD_Y 以下へクランプするか:
        // 東側 (xRel > +70m) では実測 DEM が 14〜18m へせり上がり、単純減算 (-0.24m) だけでは
        // 丘陵メッシュが y=10.2m の Route134Carriageway を突き破って車道を覆ってしまうため。
        y = Math.min(y - 0.24, ROUTE134_ROAD_Y - 0.28);
      } else if (isPavedNissaka || isTrackBed) {
        y -= 0.24;
      }
      hillPos.setXYZ(i, xRel, y, zRel);
    }
    hillGeo.computeVertexNormals();
    const hillMat = this.trackMat(
      createEnoshimaStandardMaterial(this.textures.coastalFoliage, {
        repeatX: 36,
        repeatY: 16,
        colorOverride: 0x9eb084,
        roughnessOverride: 0.94,
      }),
    );
    const hillMesh = new THREE.Mesh(hillGeo, hillMat);
    hillMesh.name = "EnoshimaHillsideTerrain";
    hillMesh.receiveShadow = true;
    this.group.add(hillMesh);

    // 七里ヶ浜 連続砂浜（x_rel -245..+1200、西側の片瀬海岸へ接続）
    const beachGeo = this.trackGeo(new THREE.PlaneGeometry(1445, 38.0, 72, 28));
    beachGeo.rotateX(-Math.PI * 0.5);
    const beachPos = beachGeo.attributes.position as THREE.BufferAttribute;
    const beachColors = new Float32Array(beachPos.count * 3);
    for (let i = 0; i < beachPos.count; i += 1) {
      const x = beachPos.getX(i) + 477.5;
      const z = beachPos.getZ(i) + 43.4; // 24.4..62.4
      const y = z >= 55.0 ? -0.45 * ((z - 55.0) / 7.4) : sampleSlopeY(z);
      beachPos.setXYZ(i, x, y, z);

      // z=45..55 で湿潤暗化（境界段差ゼロ）
      const wetT = Math.max(0, Math.min(1, (z - 45.0) / 10.0));
      const shade = 1.0 - wetT * 0.42;
      beachColors[i * 3 + 0] = shade * 0.94;
      beachColors[i * 3 + 1] = shade * 0.94;
      beachColors[i * 3 + 2] = shade * 0.96;
    }
    beachGeo.setAttribute("color", new THREE.BufferAttribute(beachColors, 3));
    beachGeo.computeVertexNormals();
    const beachMat = this.trackMat(
      createEnoshimaStandardMaterial(this.textures.beachSand, {
        repeatX: 180,
        repeatY: 4,
        colorOverride: 0xffffff,
        roughnessOverride: 0.92,
        normalScaleOverride: 0.14,
      }),
    );
    beachMat.vertexColors = true;
    const beachMesh = new THREE.Mesh(beachGeo, beachMat);
    beachMesh.name = "ShichirigahamaDryBeach";
    beachMesh.receiveShadow = true;
    this.group.add(beachMesh);
  }

  private estimateTrackZ(xRel: number): number {
    if (xRel < 0) {
      return (xRel / -144.35) * -12.54;
    }
    return (xRel / 580.0) * 37.7;
  }

  /**
   * 3. 海岸護岸擁壁・砂浜アクセス階段（西・東2箇所）・手すり。
   */
  private buildSeawallAndStairs(): void {
    const wallMat = this.trackMat(
      createEnoshimaStandardMaterial(this.textures.retainingConcrete, {
        repeatX: 120,
        repeatY: 1,
        colorOverride: 0x90969c,
        roughnessOverride: 0.92,
        normalScaleOverride: 0.18,
      }),
    );
    const galvMat = this.trackMat(
      createEnoshimaStandardMaterial(this.textures.galvanizedMetal, {
        repeatX: 16,
        repeatY: 1,
      }),
    );

    // 長大な傾斜コンクリート護岸 (x_rel -245..+1200, z_rel = +20.0 -> +25.0, y = 10.2 -> 2.1)
    const wallSpanX = 1445;
    const wallCenterX = 477.5;
    const slopeDx = 5.0;
    const slopeDy = 8.1;
    const slantLen = Math.hypot(slopeDx, slopeDy);
    const wallGeo = this.trackGeo(new THREE.BoxGeometry(wallSpanX, slantLen, 1.4));
    const wall = new THREE.Mesh(wallGeo, wallMat);
    wall.name = "CoastalSeawall";
    wall.position.set(wallCenterX, 6.15, 22.5);
    // Why negative X rotation: +Y 軸が北 (+Z とは逆) 側へ傾いて天端が z=20.0、下端が z=25.0 に揃うようにする
    wall.rotation.x = -Math.atan2(slopeDx, slopeDy);
    wall.receiveShadow = true;
    wall.castShadow = true;
    this.group.add(wall);

    // 護岸天端コーピング（コンクリート笠木）
    const copingGeo = this.trackGeo(new THREE.BoxGeometry(wallSpanX, 0.34, 0.72));
    const coping = new THREE.Mesh(copingGeo, wallMat);
    coping.position.set(wallCenterX, 10.25, 20.15);
    coping.receiveShadow = true;
    this.group.add(coping);

    // 砂浜へ降りるアクセス構造（東側: 歩行者コンクリート階段、西側: 車両走行可能な海岸アクセススロープ）
    const stepMat = this.trackMat(
      createEnoshimaStandardMaterial(this.textures.retainingConcrete, { repeatX: 2, repeatY: 1 }),
    );
    const stepGeo = this.trackGeo(new THREE.BoxGeometry(3.8, 0.34, 0.56));
    const railGeo = this.trackGeo(new THREE.CylinderGeometry(0.032, 0.032, slantLen + 0.6, 8));

    const eastStairGroup = new THREE.Group();
    eastStairGroup.name = "BeachAccessStairs_28";
    const stepCount = 24;
    for (let i = 0; i < stepCount; i += 1) {
      const t = i / (stepCount - 1);
      const step = new THREE.Mesh(stepGeo, stepMat);
      step.position.set(28.0, 10.0 - t * 7.6, 20.4 + t * 5.2);
      step.receiveShadow = true;
      step.castShadow = true;
      eastStairGroup.add(step);
    }
    for (const side of [-1.75, 1.75]) {
      const rail = new THREE.Mesh(railGeo, galvMat);
      rail.position.set(28.0 + side, 7.15, 23.0);
      rail.rotation.x = -Math.atan2(5.2, 7.6);
      eastStairGroup.add(rail);
    }
    this.group.add(eastStairGroup);

    // 西側（xRel = -16.0 → -58.0）コンクリート製・海岸アクセススロープ（勾配 <= 16.9%）
    const rampGroup = new THREE.Group();
    rampGroup.name = "ShichirigahamaBeachRamp";
    const rampDeckMat = this.trackMat(
      createEnoshimaStandardMaterial(this.textures.retainingConcrete, {
        repeatX: 1,
        repeatY: 8,
        colorOverride: 0x9aa0a6,
        roughnessOverride: 0.9,
        normalScaleOverride: 0.2,
      }),
    );
    const rampSegCount = 2; // [-16,10.2,18] -> [-16,9.5,22.8] -> [-58,2.35,27.6]
    const rampHalfW = 2.7;
    for (let i = 0; i < rampSegCount; i += 1) {
      const a = ENOSHIMA_BEACH_RAMP_POINTS[i]!;
      const b = ENOSHIMA_BEACH_RAMP_POINTS[i + 1]!;
      const dx = b[0] - a[0];
      const dy = b[1] - a[1];
      const dz = b[2] - a[2];
      const horizLen = Math.hypot(dx, dz);
      const fullLen = Math.hypot(horizLen, dy);
      const yaw = Math.atan2(dx, dz);
      const pitch = Math.atan2(dy, horizLen);
      const mx = (a[0] + b[0]) * 0.5;
      const my = (a[1] + b[1]) * 0.5;
      const mz = (a[2] + b[2]) * 0.5;
      const rx = -dz / horizLen;
      const rz = dx / horizLen;

      // 厚肉デッキと下部擁壁スカート（護岸傾斜とのすき間・宙浮きを視覚的にゼロ化）
      const deckMesh = new THREE.Mesh(
        this.trackGeo(new THREE.BoxGeometry(rampHalfW * 2.0, 0.55, fullLen + 0.8)),
        rampDeckMat,
      );
      deckMesh.position.set(mx, my - 0.275, mz);
      deckMesh.rotation.order = "YXZ";
      deckMesh.rotation.y = yaw;
      deckMesh.rotation.x = -pitch;
      deckMesh.receiveShadow = true;
      deckMesh.castShadow = true;
      rampGroup.add(deckMesh);

      const supportHeight = Math.max(1.2, my + 0.5);
      const supportMesh = new THREE.Mesh(
        this.trackGeo(new THREE.BoxGeometry(rampHalfW * 2.0 - 0.2, supportHeight, horizLen + 0.4)),
        wallMat,
      );
      supportMesh.position.set(mx, my - supportHeight * 0.5 - 0.35, mz);
      supportMesh.rotation.y = yaw;
      supportMesh.receiveShadow = true;
      supportMesh.castShadow = true;
      rampGroup.add(supportMesh);

      // 左右低縁石
      for (const side of [-1, 1]) {
        const curb = new THREE.Mesh(
          this.trackGeo(new THREE.BoxGeometry(0.28, 0.32, fullLen + 0.6)),
          wallMat,
        );
        curb.position.set(
          mx + rx * side * (rampHalfW - 0.12),
          my + 0.14,
          mz + rz * side * (rampHalfW - 0.12),
        );
        curb.rotation.order = "YXZ";
        curb.rotation.y = yaw;
        curb.rotation.x = -pitch;
        curb.castShadow = true;
        rampGroup.add(curb);
      }
    }
    this.group.add(rampGroup);
  }

  /**
   * 4. 護岸下端の消波ブロック（テトラポッド群 InstancedMesh）。
   */
  private buildTetrapods(): void {
    const tetraGeo = this.trackGeo(createTetrapodGeometry());
    const tetraMat = this.trackMat(
      createEnoshimaStandardMaterial(this.textures.retainingConcrete, {
        colorOverride: 0x7c8286,
        roughnessOverride: 0.94,
        normalScaleOverride: 0.16,
      }),
    );
    const rng = mulberry32(8801);
    const placements: THREE.Matrix4[] = [];
    const dummy = new THREE.Object3D();

    for (let x = -220; x <= 220; x += 2.6 + rng() * 1.4) {
      // 階段出口・西側海岸アクセススロープ領域 (-64..-10) を塞がない
      const isOnWestBeachRamp = x >= -64.0 && x <= -10.0;
      const nearEastStairs = x > 23.5 && x < 32.5;
      if (isOnWestBeachRamp || nearEastStairs) {
        continue;
      }
      const rows = rng() < 0.55 ? 2 : 1;
      for (let r = 0; r < rows; r += 1) {
        const jitterX = (rng() - 0.5) * 1.1;
        const z = 25.8 + r * 2.1 + (rng() - 0.5) * 0.8;
        const groundY = sampleSlopeY(z);
        dummy.position.set(x + jitterX, groundY + 0.55, z);
        dummy.rotation.set(rng() * 0.45 - 0.22, rng() * Math.PI * 2, rng() * 0.45 - 0.22);
        const s = 1.05 + rng() * 0.35;
        dummy.scale.setScalar(s);
        dummy.updateMatrix();
        placements.push(dummy.matrix.clone());
      }
    }

    const inst = new THREE.InstancedMesh(tetraGeo, tetraMat, placements.length);
    inst.name = "SeawallTetrapods";
    inst.castShadow = true;
    inst.receiveShadow = true;
    for (let i = 0; i < placements.length; i += 1) {
      inst.setMatrixAt(i, placements[i]!);
    }
    inst.instanceMatrix.needsUpdate = true;
    this.group.add(inst);
  }

  /**
   * 5. 日坂（坂道アスファルト・歩道・U字溝グレーチング・間知石+擁壁・レンガ壁・植栽・電柱+垂下電線）。
   */
  private buildNissakaSlope(): void {
    const zMin = -135.0;
    const zMax = 6.2;
    const segs = 96;
    const roadHalfW = 3.3;

    // 坂道アスファルトリボン
    const roadGeo = this.trackGeo(new THREE.BufferGeometry());
    const rPos: number[] = [];
    const rUv: number[] = [];
    const rIdx: number[] = [];
    for (let i = 0; i <= segs; i += 1) {
      const t = i / segs;
      const z = zMin + (zMax - zMin) * t;
      const y = sampleSlopeY(z);
      const vCoord = (z - zMin) / 9.5;
      rPos.push(-roadHalfW, y, z, roadHalfW, y, z);
      rUv.push(0, vCoord, 1, vCoord);
      if (i < segs) {
        const a = i * 2;
        rIdx.push(a, a + 2, a + 1, a + 1, a + 2, a + 3);
      }
    }
    roadGeo.setAttribute("position", new THREE.Float32BufferAttribute(rPos, 3));
    roadGeo.setAttribute("uv", new THREE.Float32BufferAttribute(rUv, 2));
    roadGeo.setAttribute("uv2", new THREE.Float32BufferAttribute(rUv, 2));
    roadGeo.setIndex(rIdx);
    roadGeo.computeVertexNormals();
    const asphaltMat = this.trackMat(createEnoshimaStandardMaterial(this.textures.asphalt));
    const roadMesh = new THREE.Mesh(roadGeo, asphaltMat);
    roadMesh.name = "NissakaSlopeRoad";
    roadMesh.receiveShadow = true;
    this.group.add(roadMesh);

    // 歩道（西側 1.8m: 01_nissaka_upper_classic.jpg）＋縁石・U字溝グレーチング
    const sidewalkMat = this.trackMat(
      createEnoshimaStandardMaterial(this.textures.retainingConcrete, {
        repeatX: 1,
        repeatY: 16,
        colorOverride: 0xa4aaaf,
        roughnessOverride: 0.9,
        normalScaleOverride: 0.12,
      }),
    );
    const curbGeo = this.trackGeo(new THREE.BufferGeometry());
    const cPos: number[] = [];
    const cUv: number[] = [];
    const cIdx: number[] = [];
    for (let i = 0; i <= segs; i += 1) {
      const z = zMin + (zMax - zMin) * (i / segs);
      const y = sampleSlopeY(z) + 0.12;
      cPos.push(-5.1, y, z, -3.3, y, z);
      cUv.push(0, (z - zMin) / 8, 1, (z - zMin) / 8);
      if (i < segs) {
        const a = i * 2;
        cIdx.push(a, a + 2, a + 1, a + 1, a + 2, a + 3);
      }
    }
    curbGeo.setAttribute("position", new THREE.Float32BufferAttribute(cPos, 3));
    curbGeo.setAttribute("uv", new THREE.Float32BufferAttribute(cUv, 2));
    curbGeo.setIndex(cIdx);
    curbGeo.computeVertexNormals();
    const westSidewalk = new THREE.Mesh(curbGeo, sidewalkMat);
    westSidewalk.receiveShadow = true;
    this.group.add(westSidewalk);

    // 排水グレーチング（道路端 x=±3.12m、暗い風化鋳鉄で夕日ハイライト暴れを防止）
    const grateMat = this.trackMat(
      new THREE.MeshStandardMaterial({
        color: 0x222528,
        roughness: 0.88,
        metalness: 0.22,
      }),
    );
    const grateGeo = this.trackGeo(new THREE.BoxGeometry(0.32, 0.014, 1.8));
    const grateCount = 44;
    const grates = new THREE.InstancedMesh(grateGeo, grateMat, grateCount * 2);
    grates.name = "NissakaDrainGrates";
    const dummy = new THREE.Object3D();
    let gi = 0;
    for (let k = 0; k < grateCount; k += 1) {
      const z = -128 + k * 2.85;
      const y = sampleSlopeY(z) + 0.004;
      const slopeAng = Math.atan2(sampleSlopeY(z + 0.5) - sampleSlopeY(z - 0.5), 1.0);
      for (const side of [-3.12, 3.12]) {
        dummy.position.set(side, y, z);
        dummy.rotation.set(-slopeAng, 0, 0);
        dummy.scale.setScalar(1);
        dummy.updateMatrix();
        grates.setMatrixAt(gi, dummy.matrix);
        gi += 1;
      }
    }
    grates.instanceMatrix.needsUpdate = true;
    this.group.add(grates);

    // 路面デカール（止まれは南向き視点から正立するよう Y 180°回転）
    this.addSlopeDecal(this.textures.decalTomare, -1.35, -7.8, 1.8, 4.4, Math.PI);
    this.addSlopeDecal(this.textures.decalStopLine, -1.45, -4.3, 3.2, 0.48);
    this.addSlopeDecal(this.textures.decalSlopeArrow, -1.45, -24.5, 1.15, 4.6);
    this.addSlopeDecal(this.textures.decalSlopeArrow, -1.45, -43.5, 1.15, 4.6);

    // 日坂下端横断歩道（01_nissaka_upper_classic.jpg / 05_crossing_east_shichirigahama.jpg）
    for (let stripe = -2.6; stripe <= 2.6; stripe += 0.85) {
      this.addSlopeDecal(this.textures.decalCrosswalk, stripe, -11.6, 0.45, 2.9);
    }

    // 点字ブロック（西歩道踏切手前）
    const tactileMat = this.trackMat(
      createEnoshimaStandardMaterial(this.textures.tactilePaving, { repeatX: 1, repeatY: 6 }),
    );
    const tacGeo = this.trackGeo(new THREE.BoxGeometry(0.32, 0.015, 3.6));
    const tac = new THREE.Mesh(tacGeo, tactileMat);
    tac.position.set(-3.65, sampleSlopeY(-5.6) + 0.13, -5.6);
    tac.rotation.x = Math.atan2(sampleSlopeY(-7.4) - sampleSlopeY(-3.8), 3.6);
    this.group.add(tac);

    // 丸型鉄製マンホール
    const manholeMat = this.trackMat(
      createEnoshimaStandardMaterial(this.textures.galvanizedMetal, {
        colorOverride: 0x3b3834,
        roughnessOverride: 0.72,
      }),
    );
    const mhGeo = this.trackGeo(new THREE.CylinderGeometry(0.34, 0.34, 0.02, 16));
    for (const [mx, mz] of [
      [1.2, -14.8],
      [-0.5, -36.5],
      [1.5, -58.0],
    ]) {
      const mh = new THREE.Mesh(mhGeo, manholeMat);
      mh.position.set(mx, sampleSlopeY(mz) + 0.015, mz);
      this.group.add(mh);
    }

    // 両側擁壁（下段：間知石、上段：塩害コンクリート擁壁）
    const stoneMat = this.trackMat(
      createEnoshimaStandardMaterial(this.textures.stoneWall, { repeatX: 10, repeatY: 1 }),
    );
    const upperWallMat = this.trackMat(
      createEnoshimaStandardMaterial(this.textures.retainingConcrete, { repeatX: 12, repeatY: 1 }),
    );
    const brickMat = this.trackMat(
      createEnoshimaStandardMaterial(this.textures.brickWall, { repeatX: 3, repeatY: 1 }),
    );
    const fenceMat = this.trackMat(
      createEnoshimaStandardMaterial(this.textures.galvanizedMetal, {
        repeatX: 4,
        repeatY: 1,
        roughnessOverride: 0.52,
      }),
    );

    const wallSegments = [
      { x: 4.5, zStart: -124, zEnd: -4.2, h: 3.1, side: 1 },
      { x: -6.2, zStart: -124, zEnd: -27.5, h: 2.9, side: -1 },
      { x: -6.2, zStart: -16.8, zEnd: -4.6, h: 2.4, side: -1 },
    ];
    for (const ws of wallSegments) {
      const len = ws.zEnd - ws.zStart;
      const midZ = (ws.zStart + ws.zEnd) * 0.5;
      const midY = sampleSlopeY(midZ);
      const slopeAng = Math.atan2(sampleSlopeY(ws.zStart) - sampleSlopeY(ws.zEnd), len);
      const lowerGeo = this.trackGeo(new THREE.BoxGeometry(1.1, ws.h, len));
      const lowerWall = new THREE.Mesh(lowerGeo, stoneMat);
      lowerWall.position.set(ws.x, midY + ws.h * 0.42, midZ);
      lowerWall.rotation.x = slopeAng;
      lowerWall.rotation.z = ws.side * -0.11;
      lowerWall.castShadow = true;
      lowerWall.receiveShadow = true;
      this.group.add(lowerWall);

      // 上段コンクリート擁壁
      const upH = 1.9;
      const upGeo = this.trackGeo(new THREE.BoxGeometry(0.75, upH, len));
      const upperWall = new THREE.Mesh(upGeo, upperWallMat);
      upperWall.position.set(ws.x + ws.side * 1.15, midY + ws.h + upH * 0.36, midZ);
      upperWall.rotation.x = slopeAng;
      upperWall.castShadow = true;
      upperWall.receiveShadow = true;
      this.group.add(upperWall);

      // 天端パイプフェンス
      const railGeo = this.trackGeo(new THREE.BoxGeometry(0.06, 0.06, len));
      for (const ry of [0.55, 1.0]) {
        const rail = new THREE.Mesh(railGeo, fenceMat);
        rail.position.set(ws.x + ws.side * 0.9, midY + ws.h + upH * 0.85 + ry, midZ);
        rail.rotation.x = slopeAng;
        this.group.add(rail);
      }
    }

    // 日坂西側手前の特徴的レンガ設備壁（01_nissaka_upper_classic.jpg 右手）
    const brickBldgGeo = this.trackGeo(new THREE.BoxGeometry(3.8, 2.75, 8.8));
    const brickBldg = new THREE.Mesh(brickBldgGeo, brickMat);
    brickBldg.name = "NissakaWestBrickBuilding";
    brickBldg.position.set(-7.6, sampleSlopeY(-21.8) + 1.35, -21.8);
    brickBldg.castShadow = true;
    brickBldg.receiveShadow = true;
    this.group.add(brickBldg);
    const roofCapGeo = this.trackGeo(new THREE.BoxGeometry(4.0, 0.22, 9.0));
    const roofCap = new THREE.Mesh(roofCapGeo, upperWallMat);
    roofCap.position.set(-7.6, sampleSlopeY(-21.8) + 2.8, -21.8);
    this.group.add(roofCap);

    // 斜面両脇の住宅シルエット群（02/07 Street View 準拠）
    this.buildHillsideHouses();

    // クロマツ・生垣・ススキ・常緑低木
    this.buildCoastalFoliage();

    // 電柱群＋複数本の垂下電線（01/07 Street View 象徴景観）
    this.buildUtilityPolesAndWires();
  }

  private addSlopeDecal(
    spec: EnoshimaTextureSuite["decalTomare"],
    x: number,
    z: number,
    width: number,
    length: number,
    rotateYRad = 0,
  ): void {
    const geo = this.trackGeo(new THREE.PlaneGeometry(width, length, 1, 4));
    geo.rotateX(-Math.PI * 0.5);
    if (Math.abs(rotateYRad) > 1e-4) {
      geo.rotateY(rotateYRad);
    }
    const pos = geo.attributes.position as THREE.BufferAttribute;
    for (let i = 0; i < pos.count; i += 1) {
      const lx = pos.getX(i);
      const lz = pos.getZ(i);
      const wz = z + lz;
      pos.setXYZ(i, x + lx, sampleSlopeY(wz) + 0.022, wz);
    }
    geo.computeVertexNormals();
    const mat = this.trackMat(createEnoshimaDecalMaterial(spec));
    const mesh = new THREE.Mesh(geo, mat);
    mesh.receiveShadow = true;
    this.group.add(mesh);
  }

  private buildHillsideHouses(): void {
    const wallColors = [0xdcd8cf, 0xcfc4b2, 0xd8c3aa, 0xe2dfd8, 0xb8b2a8];
    const roofMat = this.trackMat(
      new THREE.MeshStandardMaterial({ color: 0x3b424c, roughness: 0.72, metalness: 0.14 }),
    );
    const winMat = this.trackMat(
      new THREE.MeshStandardMaterial({
        color: 0x26323f,
        roughness: 0.14,
        metalness: 0.65,
        emissive: 0xffd08a,
        emissiveIntensity: 0.08,
      }),
    );
    this.lampLensMaterials.push(winMat);
    const rng = mulberry32(4501);
    const houseConfigs = [
      { x: -16.5, z: -26, w: 9.5, h: 6.2, d: 8.5 },
      { x: -17.5, z: -42, w: 10.5, h: 6.8, d: 9.5 },
      { x: -18.0, z: -60, w: 11.0, h: 7.4, d: 10.0 },
      { x: 14.5, z: -20, w: 9.5, h: 6.4, d: 8.0 },
      { x: 15.5, z: -36, w: 11.5, h: 7.0, d: 9.2 },
      { x: 16.5, z: -56, w: 10.2, h: 6.8, d: 9.0 },
      { x: -42.0, z: -28, w: 16.0, h: 9.5, d: 11.0 },
      { x: 46.0, z: -26, w: 14.5, h: 8.6, d: 10.5 },
      { x: 68.0, z: -24, w: 13.0, h: 8.2, d: 10.0 },
      { x: -72.0, z: -32, w: 18.0, h: 10.4, d: 12.0 },
    ];
    for (let i = 0; i < houseConfigs.length; i += 1) {
      const cfg = houseConfigs[i]!;
      const mat = this.trackMat(
        new THREE.MeshStandardMaterial({
          color: wallColors[i % wallColors.length] ?? 0xdcd8cf,
          roughness: 0.84,
          metalness: 0.04,
        }),
      );
      const baseY = sampleSlopeY(cfg.z) + 2.8 + rng() * 1.4;
      const bodyGeo = this.trackGeo(new THREE.BoxGeometry(cfg.w, cfg.h, cfg.d));
      const body = new THREE.Mesh(bodyGeo, mat);
      body.position.set(cfg.x, baseY + cfg.h * 0.5, cfg.z);
      body.castShadow = true;
      body.receiveShadow = true;
      this.group.add(body);

      const roofGeo = this.trackGeo(new THREE.BoxGeometry(cfg.w + 0.6, 0.48, cfg.d + 0.6));
      const roof = new THREE.Mesh(roofGeo, roofMat);
      roof.position.set(cfg.x, baseY + cfg.h + 0.24, cfg.z);
      this.group.add(roof);

      // 南向き窓列（海からの黄金反射・夜間灯り）
      const winGeo = this.trackGeo(new THREE.BoxGeometry(cfg.w * 0.72, 1.35, 0.08));
      for (const fy of [0.35, 0.72]) {
        const win = new THREE.Mesh(winGeo, winMat);
        win.position.set(cfg.x, baseY + cfg.h * fy, cfg.z + cfg.d * 0.5 + 0.04);
        this.group.add(win);
      }
    }
  }

  private buildCoastalFoliage(): void {
    // coastalFoliage テクスチャ自体が中明度のため、乗算カラーは明るめにして黒潰れを根絶
    const foliageMat = this.trackMat(
      createEnoshimaStandardMaterial(this.textures.coastalFoliage, {
        repeatX: 2,
        repeatY: 2,
        colorOverride: 0xc2d4a4,
        roughnessOverride: 0.9,
        metalnessOverride: 0.0,
      }),
    );
    const trunkMat = this.trackMat(
      createEnoshimaStandardMaterial(this.textures.weatheredWood, {
        colorOverride: 0x6b5a4a,
        roughnessOverride: 0.92,
      }),
    );
    // 滑らかな葉群シェーディング（computeVertexNormals を保持し黒い多面体感を排除）
    const hedgeGeo = this.trackGeo(new THREE.IcosahedronGeometry(1.0, 2));
    const hPos = hedgeGeo.attributes.position as THREE.BufferAttribute;
    for (let i = 0; i < hPos.count; i += 1) {
      const vx = hPos.getX(i);
      const vy = hPos.getY(i);
      const vz = hPos.getZ(i);
      const disp =
        0.84 +
        0.14 * Math.sin(vx * 4.2 + vy * 2.8) +
        0.1 * Math.cos(vz * 4.6 - vx * 2.5) +
        0.05 * Math.sin(vy * 6.5);
      hPos.setXYZ(i, vx * disp, vy * disp * 0.86, vz * disp);
    }
    hedgeGeo.computeVertexNormals();
    const trunkGeo = this.trackGeo(new THREE.CylinderGeometry(0.14, 0.24, 3.8, 7));

    const rng = mulberry32(6201);
    const hedgeMatrices: THREE.Matrix4[] = [];
    const pineTrunks: THREE.Matrix4[] = [];
    const pineCanopies: THREE.Matrix4[] = [];
    const dummy = new THREE.Object3D();

    // 擁壁天端の生垣・常緑低木
    for (let z = -118; z <= -5; z += 3.2) {
      for (const side of [-1, 1]) {
        const x = side * (side < 0 ? 6.5 : 5.4) + (rng() - 0.5) * 1.4;
        if (side < 0 && z > -27 && z < -16) {
          continue;
        }
        const y = sampleSlopeY(z) + (side < 0 ? 3.1 : 3.3);
        // フォールバック用低木
        dummy.position.set(x, y, z);
        dummy.rotation.set(rng() * 0.3, rng() * Math.PI * 2, rng() * 0.3);
        dummy.scale.set(1.4 + rng() * 0.9, 1.0 + rng() * 0.8, 1.5 + rng() * 0.9);
        dummy.updateMatrix();
        hedgeMatrices.push(dummy.matrix.clone());

        // GLB CoastalShrubCluster 用アンカー（上段コンクリート擁壁の裏側・天端上へ逃がし葉の突き抜け防止）
        const shrubX = side > 0 ? 7.15 + rng() * 0.65 : -8.75 - rng() * 0.65;
        const shrubY = sampleSlopeY(z) + (side > 0 ? 4.3 : 4.1);
        dummy.position.set(shrubX, shrubY, z);
        dummy.rotation.set(0, rng() * Math.PI * 2, 0);
        dummy.scale.setScalar(0.62 + rng() * 0.28);
        dummy.updateMatrix();
        this.nissakaShrubMatrices.push(dummy.matrix.clone());

        // 風に傾いた沿岸クロマツ
        if (rng() < 0.28) {
          const px = x + side * (1.8 + rng() * 2.2);
          const py = y + 1.4;
          dummy.position.set(px, py - 0.4, z);
          dummy.rotation.set(0, rng() * Math.PI * 2, 0);
          dummy.scale.setScalar(0.78 + rng() * 0.27);
          dummy.updateMatrix();
          this.nissakaPineMatrices.push(dummy.matrix.clone());

          dummy.position.set(px, py + 1.8, z);
          dummy.rotation.set(0.15 + (rng() - 0.5) * 0.2, rng() * Math.PI, -side * 0.14);
          dummy.scale.set(1, 0.9 + rng() * 0.6, 1);
          dummy.updateMatrix();
          pineTrunks.push(dummy.matrix.clone());

          for (let c = 0; c < 3; c += 1) {
            dummy.position.set(
              px - side * (0.3 + c * 0.45),
              py + 3.6 + c * 0.55,
              z + (rng() - 0.5) * 1.4,
            );
            dummy.rotation.set(0, rng() * Math.PI, 0);
            dummy.scale.set(2.2 - c * 0.35, 0.72, 1.9 - c * 0.25);
            dummy.updateMatrix();
            pineCanopies.push(dummy.matrix.clone());
          }
        }
      }
    }

    // 日坂西側レンガ壁より踏切寄りの低木生垣（壁面に突き刺さらない位置に接地: 01_nissaka_upper_classic.jpg）
    for (let z = -16.8; z <= -10.5; z += 1.65) {
      dummy.position.set(-5.75, sampleSlopeY(z) + 0.65, z);
      dummy.rotation.set(0, rng() * Math.PI, 0);
      dummy.scale.set(0.95, 0.72, 1.05);
      dummy.updateMatrix();
      hedgeMatrices.push(dummy.matrix.clone());

      dummy.position.set(-5.75, sampleSlopeY(z), z);
      dummy.rotation.set(0, rng() * Math.PI * 2, 0);
      dummy.scale.setScalar(0.48);
      dummy.updateMatrix();
      this.nissakaShrubMatrices.push(dummy.matrix.clone());
    }

    const hedgeInst = new THREE.InstancedMesh(hedgeGeo, foliageMat, hedgeMatrices.length);
    hedgeInst.name = "CoastalShrubHedges";
    hedgeInst.castShadow = true;
    hedgeInst.receiveShadow = true;
    const tintColor = new THREE.Color();
    for (let i = 0; i < hedgeMatrices.length; i += 1) {
      hedgeInst.setMatrixAt(i, hedgeMatrices[i]!);
      const lum = 0.78 + rng() * 0.36;
      tintColor.setRGB(lum * 0.92, lum, lum * 0.88);
      hedgeInst.setColorAt(i, tintColor);
    }
    hedgeInst.instanceMatrix.needsUpdate = true;
    if (hedgeInst.instanceColor) {
      hedgeInst.instanceColor.needsUpdate = true;
    }
    this.fallbackFoliageGroup.add(hedgeInst);

    const trunkInst = new THREE.InstancedMesh(trunkGeo, trunkMat, pineTrunks.length);
    trunkInst.castShadow = true;
    for (let i = 0; i < pineTrunks.length; i += 1) {
      trunkInst.setMatrixAt(i, pineTrunks[i]!);
    }
    trunkInst.instanceMatrix.needsUpdate = true;
    this.fallbackFoliageGroup.add(trunkInst);

    const canopyInst = new THREE.InstancedMesh(hedgeGeo, foliageMat, pineCanopies.length);
    canopyInst.name = "CoastalBlackPines";
    canopyInst.castShadow = true;
    canopyInst.receiveShadow = true;
    for (let i = 0; i < pineCanopies.length; i += 1) {
      canopyInst.setMatrixAt(i, pineCanopies[i]!);
      const lum = 0.7 + rng() * 0.32;
      tintColor.setRGB(lum * 0.86, lum * 0.96, lum * 0.85);
      canopyInst.setColorAt(i, tintColor);
    }
    canopyInst.instanceMatrix.needsUpdate = true;
    if (canopyInst.instanceColor) {
      canopyInst.instanceColor.needsUpdate = true;
    }
    this.fallbackFoliageGroup.add(canopyInst);
  }

  private buildUtilityPolesAndWires(): void {
    const wireMat = this.trackMat(
      new THREE.MeshStandardMaterial({ color: 0x16181c, roughness: 0.9, metalness: 0.15 }),
    );
    const poleMat = this.trackMat(
      createEnoshimaStandardMaterial(this.textures.retainingConcrete, {
        colorOverride: 0xa4a096,
        roughnessOverride: 0.88,
      }),
    );

    const westPoleZs = [-6.0, -30.0, -58.0, -90.0];
    const eastPoleZs = [-8.5, -36.0, -68.0];
    const wireTopsWest: THREE.Vector3[] = [];
    const wireTopsEast: THREE.Vector3[] = [];

    const addPoleFallback = (x: number, z: number, height: number): THREE.Vector3 => {
      const y = sampleSlopeY(z);
      const pGeo = this.trackGeo(new THREE.CylinderGeometry(0.11, 0.17, height, 8));
      const pole = new THREE.Mesh(pGeo, poleMat);
      pole.position.set(x, y + height * 0.5, z);
      pole.castShadow = true;
      this.fallbackPropsGroup.add(pole);

      const armGeo = this.trackGeo(new THREE.BoxGeometry(1.75, 0.09, 0.09));
      const arm = new THREE.Mesh(armGeo, poleMat);
      arm.position.set(x, y + height - 0.8, z);
      this.fallbackPropsGroup.add(arm);
      return new THREE.Vector3(x, y + height - 0.6, z);
    };

    for (const z of westPoleZs) {
      wireTopsWest.push(addPoleFallback(-5.4, z, 9.8));
    }
    for (const z of eastPoleZs) {
      wireTopsEast.push(addPoleFallback(4.9, z, 9.6));
    }

    // 縦断・横断の複数垂下電線（01/07 Street View 象徴景観、サブピクセル欠落防止のため太め）
    for (let i = 0; i < wireTopsWest.length - 1; i += 1) {
      for (const ox of [-0.55, 0.0, 0.55]) {
        const a = wireTopsWest[i]!.clone().add(new THREE.Vector3(ox, 0, 0));
        const b = wireTopsWest[i + 1]!.clone().add(new THREE.Vector3(ox, 0, 0));
        this.group.add(createSagWireMesh(a, b, 0.58, 0.028, wireMat, 10));
      }
    }
    for (let i = 0; i < wireTopsEast.length - 1; i += 1) {
      for (const ox of [-0.45, 0.45]) {
        const a = wireTopsEast[i]!.clone().add(new THREE.Vector3(ox, 0, 0));
        const b = wireTopsEast[i + 1]!.clone().add(new THREE.Vector3(ox, 0, 0));
        this.group.add(createSagWireMesh(a, b, 0.55, 0.028, wireMat, 10));
      }
    }
    // 坂道を斜め・横に横断する通信線
    const crossPairs: ReadonlyArray<readonly [THREE.Vector3, THREE.Vector3, number]> = [
      [wireTopsWest[0]!, wireTopsEast[0]!, 0.42],
      [
        wireTopsWest[0]!.clone().add(new THREE.Vector3(0, -1.2, 0)),
        wireTopsEast[0]!.clone().add(new THREE.Vector3(0, -1.0, 0)),
        0.36,
      ],
      [wireTopsWest[1]!, wireTopsEast[1]!, 0.48],
      [wireTopsWest[0]!, wireTopsEast[1]!, 0.52],
    ];
    for (const [a, b, sag] of crossPairs) {
      this.group.add(createSagWireMesh(a, b, sag, 0.024, wireMat, 10));
    }
  }

  /**
   * 6. 国道134号（2車線・オレンジ中央線・横断歩道・海側歩道・沿岸バラスレード・信号・街灯）。
   */
  private buildRoute134(): void {
    // 西端 x_rel=-245 で EnoshimaIslandBuilder の湾曲 R134 西延長区間（腰越〜弁天橋北詰）へシームレス接続
    const rSpanX = 1445;
    const rCenterX = 477.5;
    const roadW = 11.4;
    const roadZ = 11.4;

    const r134Geo = this.trackGeo(new THREE.PlaneGeometry(rSpanX, roadW, 48, 1));
    r134Geo.rotateX(-Math.PI * 0.5);
    const r134Mat = this.trackMat(
      createEnoshimaStandardMaterial(this.textures.asphalt, {
        repeatX: 1.0,
        repeatY: 1.0,
        normalScaleOverride: 0.18,
      }),
    );
    // Asphalt UV を道路進行方向 (X) に揃える（repeatY と二重掛けしない）
    const r134Uv = r134Geo.attributes.uv as THREE.BufferAttribute;
    for (let i = 0; i < r134Uv.count; i += 1) {
      const u = r134Uv.getX(i);
      const v = r134Uv.getY(i);
      r134Uv.setXY(i, v * 2.0, u * 110);
    }
    const r134 = new THREE.Mesh(r134Geo, r134Mat);
    r134.name = "Route134Carriageway";
    r134.position.set(rCenterX, ROUTE134_ROAD_Y, roadZ);
    r134.receiveShadow = true;
    this.group.add(r134);

    // オレンジ実線中央分離線（06_r134_enoshima_view.jpg 準拠）
    const orangeMat = this.trackMat(createEnoshimaDecalMaterial(this.textures.decalOrangeCenter));
    const leftLineGeo = this.trackGeo(new THREE.PlaneGeometry(235, 0.24));
    leftLineGeo.rotateX(-Math.PI * 0.5);
    const leftLine = new THREE.Mesh(leftLineGeo, orangeMat);
    leftLine.position.set(-127.5, ROUTE134_ROAD_Y + 0.025, roadZ);
    this.group.add(leftLine);

    const rightLineGeo = this.trackGeo(new THREE.PlaneGeometry(1188, 0.24));
    rightLineGeo.rotateX(-Math.PI * 0.5);
    const rightLine = new THREE.Mesh(rightLineGeo, orangeMat);
    rightLine.position.set(606, ROUTE134_ROAD_Y + 0.025, roadZ);
    this.group.add(rightLine);

    // 国道134号の横断歩道（踏切西脇 x_rel = -7.6m、06_r134_enoshima_view.jpg 準拠）
    const cwMat = this.trackMat(createEnoshimaDecalMaterial(this.textures.decalCrosswalk));
    const cwGeo = this.trackGeo(new THREE.PlaneGeometry(3.2, 0.48));
    cwGeo.rotateX(-Math.PI * 0.5);
    for (let z = 6.5; z <= 16.3; z += 0.92) {
      const stripe = new THREE.Mesh(cwGeo, cwMat);
      stripe.position.set(-7.6, ROUTE134_ROAD_Y + 0.026, z);
      this.group.add(stripe);
    }

    // 海側プロムナード歩道（z_rel 17.1..20.2, x_rel -245..+1200, y = +10.30m）
    const promGeo = this.trackGeo(new THREE.BoxGeometry(rSpanX, 0.28, 3.1));
    const promMat = this.trackMat(
      createEnoshimaStandardMaterial(this.textures.retainingConcrete, {
        repeatX: 96,
        repeatY: 1,
        colorOverride: 0xaab0b5,
        roughnessOverride: 0.9,
        normalScaleOverride: 0.1,
      }),
    );
    const prom = new THREE.Mesh(promGeo, promMat);
    prom.name = "Route134SeasidePromenade";
    prom.position.set(rCenterX, ROUTE134_ROAD_Y + 0.02, 18.65);
    prom.receiveShadow = true;
    this.group.add(prom);

    // 海側沿岸バラスレード（細身のケーブル・パイプ感: 07_r134_lookback_crossing.jpg 準拠）
    const balustradeMat = this.trackMat(
      createEnoshimaStandardMaterial(this.textures.galvanizedMetal, {
        colorOverride: 0xc8c7c0,
        roughnessOverride: 0.72,
        metalnessOverride: 0.18,
      }),
    );
    const railHOffsets = [0.32, 0.62, 0.92];
    const railSpanGeo = this.trackGeo(new THREE.CylinderGeometry(0.02, 0.02, 460, 8));
    railSpanGeo.rotateZ(Math.PI * 0.5);
    for (const ry of railHOffsets) {
      const bar = new THREE.Mesh(railSpanGeo, balustradeMat);
      bar.position.set(0, ROUTE134_ROAD_Y + 0.16 + ry, 19.95);
      bar.castShadow = true;
      this.group.add(bar);
    }
    const postGeo = this.trackGeo(new THREE.CylinderGeometry(0.06, 0.068, 1.06, 8));
    const postCount = 152;
    const posts = new THREE.InstancedMesh(postGeo, balustradeMat, postCount);
    posts.name = "CoastalBalustradePosts";
    posts.castShadow = true;
    const dummy = new THREE.Object3D();
    for (let i = 0; i < postCount; i += 1) {
      const x = -228 + i * 3.0;
      dummy.position.set(x, ROUTE134_ROAD_Y + 0.63, 19.95);
      dummy.rotation.set(0, 0, 0);
      dummy.scale.setScalar(1);
      dummy.updateMatrix();
      posts.setMatrixAt(i, dummy.matrix);
    }
    posts.instanceMatrix.needsUpdate = true;
    this.group.add(posts);

    // 沿岸道路用の焦茶色信号ポール（海側歩道の江の島視界を遮らない北縁側へ退避）
    const brownPoleMat = this.trackMat(
      new THREE.MeshStandardMaterial({ color: 0x3f332b, roughness: 0.62, metalness: 0.38 }),
    );
    for (const [px, pz, armDir] of [
      [-14.5, 5.2, -1],
      [7.2, 5.2, 1],
    ] as const) {
      const sPole = new THREE.Mesh(
        this.trackGeo(new THREE.CylinderGeometry(0.1, 0.13, 6.2, 10)),
        brownPoleMat,
      );
      sPole.position.set(px, ROUTE134_ROAD_Y + 3.1, pz);
      sPole.castShadow = true;
      this.group.add(sPole);
      const sArm = new THREE.Mesh(
        this.trackGeo(new THREE.BoxGeometry(3.8, 0.14, 0.14)),
        brownPoleMat,
      );
      sArm.position.set(px - armDir * 1.6, ROUTE134_ROAD_Y + 5.6, pz);
      this.group.add(sArm);
    }

    // 海岸街灯（踏切・江の島視界 |x|<18m を開けて配置）
    const lensMat = this.trackMat(
      new THREE.MeshStandardMaterial({
        color: 0xffebc2,
        emissive: 0xffb35c,
        emissiveIntensity: 0.9,
        roughness: 0.2,
      }),
    );
    this.lampLensMaterials.push(lensMat);
    for (let x = -220; x <= 220; x += 36) {
      if (Math.abs(x) < 18.0) {
        continue;
      }
      const lPole = new THREE.Mesh(
        this.trackGeo(new THREE.CylinderGeometry(0.08, 0.12, 7.6, 8)),
        brownPoleMat,
      );
      lPole.position.set(x, ROUTE134_ROAD_Y + 3.8, 19.3);
      lPole.castShadow = true;
      this.fallbackPropsGroup.add(lPole);
      const arm = new THREE.Mesh(
        this.trackGeo(new THREE.BoxGeometry(0.12, 0.12, 1.5)),
        brownPoleMat,
      );
      arm.position.set(x, ROUTE134_ROAD_Y + 7.55, 18.6);
      this.fallbackPropsGroup.add(arm);
      const head = new THREE.Mesh(this.trackGeo(new THREE.BoxGeometry(0.45, 0.1, 0.72)), lensMat);
      head.position.set(x, ROUTE134_ROAD_Y + 7.48, 18.0);
      this.fallbackPropsGroup.add(head);
    }
  }

  /**
   * 7. 江ノ電単線（バラスト・枕木・1.067m狭軌レール・黄色踏切版・架線柱＆パンタ厳密5.15m接触架線）。
   */
  private buildEnodenTrackAndCrossing(): void {
    const ballastMat = this.trackMat(
      createEnoshimaStandardMaterial(this.textures.ballast, { repeatX: 2, repeatY: 160 }),
    );
    const sleeperMat = this.trackMat(createEnoshimaStandardMaterial(this.textures.sleepers));
    const railHeadMat = this.trackMat(createEnoshimaStandardMaterial(this.textures.railHead));
    const railWebMat = this.trackMat(createEnoshimaStandardMaterial(this.textures.railWeb));
    const wireMat = this.trackMat(
      new THREE.MeshStandardMaterial({ color: 0x181a1e, roughness: 0.88, metalness: 0.18 }),
    );
    const mastMat = this.trackMat(
      createEnoshimaStandardMaterial(this.textures.galvanizedMetal, {
        colorOverride: 0x8f9499,
        roughnessOverride: 0.55,
      }),
    );

    const stepM = 4.0;
    const minS = -460.0;
    const maxS = 460.0;

    // 枕木 InstancedMesh
    const sleeperGeo = this.trackGeo(new THREE.BoxGeometry(1.78, 0.13, 0.22));
    const sleeperOffsets: number[] = [];
    for (let s = minS; s <= maxS; s += 0.72) {
      if (Math.abs(s) < 4.5) {
        continue;
      }
      sleeperOffsets.push(s);
    }
    const sleeperInst = new THREE.InstancedMesh(sleeperGeo, sleeperMat, sleeperOffsets.length);
    sleeperInst.name = "EnodenSleepers";
    sleeperInst.receiveShadow = true;
    const dummy = new THREE.Object3D();
    for (let i = 0; i < sleeperOffsets.length; i += 1) {
      const pose = this.crossingController.sampleTrackPose(sleeperOffsets[i]!);
      dummy.position.set(pose.x, ENOSHIMA_CROSSING_RAIL_TOP_Y - 0.16, pose.z);
      dummy.rotation.set(0, pose.yawRad + Math.PI * 0.5, 0);
      dummy.scale.setScalar(1);
      dummy.updateMatrix();
      sleeperInst.setMatrixAt(i, dummy.matrix);
    }
    sleeperInst.instanceMatrix.needsUpdate = true;
    this.group.add(sleeperInst);

    // バラスト・狭軌レール2本（踏面高光沢 + 腹部錆）
    const ballastGeo = this.trackGeo(new THREE.BoxGeometry(3.4, 0.24, stepM + 0.1));
    const webGeo = this.trackGeo(new THREE.BoxGeometry(0.055, 0.1, stepM + 0.08));
    const headGeo = this.trackGeo(new THREE.BoxGeometry(0.072, 0.04, stepM + 0.08));

    const ballastSegs: number[] = [];
    const railSegs: number[] = [];
    for (let s = minS; s < maxS; s += stepM) {
      const mid = s + stepM * 0.5;
      railSegs.push(mid);
      if (Math.abs(mid) >= 4.4) {
        ballastSegs.push(mid);
      }
    }

    const ballastInst = new THREE.InstancedMesh(ballastGeo, ballastMat, ballastSegs.length);
    ballastInst.name = "EnodenBallastBed";
    ballastInst.receiveShadow = true;
    for (let i = 0; i < ballastSegs.length; i += 1) {
      const pose = this.crossingController.sampleTrackPose(ballastSegs[i]!);
      dummy.position.set(pose.x, ENOSHIMA_CROSSING_RAIL_TOP_Y - 0.27, pose.z);
      dummy.rotation.set(0, pose.yawRad, 0);
      dummy.scale.setScalar(1);
      dummy.updateMatrix();
      ballastInst.setMatrixAt(i, dummy.matrix);
    }
    ballastInst.instanceMatrix.needsUpdate = true;
    this.group.add(ballastInst);

    const webInst = new THREE.InstancedMesh(webGeo, railWebMat, railSegs.length * 2);
    const headInst = new THREE.InstancedMesh(headGeo, railHeadMat, railSegs.length * 2);
    webInst.name = "EnodenRailWebs";
    headInst.name = "EnodenRailHeads";
    let ri = 0;
    for (const s of railSegs) {
      const pose = this.crossingController.sampleTrackPose(s);
      const rightX = -pose.tangentZ;
      const rightZ = pose.tangentX;
      for (const side of [-1, 1]) {
        const rx = pose.x + rightX * (side * RAIL_HALF_GAUGE_M);
        const rz = pose.z + rightZ * (side * RAIL_HALF_GAUGE_M);
        dummy.position.set(rx, ENOSHIMA_CROSSING_RAIL_TOP_Y - 0.09, rz);
        dummy.rotation.set(0, pose.yawRad, 0);
        dummy.scale.setScalar(1);
        dummy.updateMatrix();
        webInst.setMatrixAt(ri, dummy.matrix);

        dummy.position.set(rx, ENOSHIMA_CROSSING_RAIL_TOP_Y - 0.02, rz);
        dummy.updateMatrix();
        headInst.setMatrixAt(ri, dummy.matrix);
        ri += 1;
      }
    }
    webInst.instanceMatrix.needsUpdate = true;
    headInst.instanceMatrix.needsUpdate = true;
    this.group.add(webInst);
    this.group.add(headInst);

    // 鎌倉高校前1号踏切の黄色塗装ラバー踏切版（03_crossing_closeup_south.jpg 準拠）
    const deckMat = this.trackMat(
      createEnoshimaStandardMaterial(this.textures.crossingDeck, { repeatX: 4, repeatY: 2 }),
    );
    const deckGeo = this.trackGeo(new THREE.BoxGeometry(8.8, 0.14, 3.6));
    const deck = new THREE.Mesh(deckGeo, deckMat);
    deck.name = "CrossingYellowDeck";
    deck.position.set(0, CROSSING_ROAD_Y - 0.055, 0);
    deck.receiveShadow = true;
    this.group.add(deck);

    // 踏切侵入防止トゲマット（線路脇に収め、国道134号へはみ出さない控えめな黄土色）
    const spikeMat = this.trackMat(
      new THREE.MeshStandardMaterial({ color: 0x9c7d34, roughness: 0.84, metalness: 0.04 }),
    );
    const spikeGeo = this.trackGeo(new THREE.BoxGeometry(1.7, 0.045, 1.45));
    for (const sx of [-5.25, 5.25]) {
      const spike = new THREE.Mesh(spikeGeo, spikeMat);
      spike.position.set(sx, CROSSING_ROAD_Y - 0.02, 0);
      this.group.add(spike);
    }

    // 架線柱＋パンタグラフ先端厳密一致（y_rail + 5.15m）のトロリー線＋吊架線＋ドロッパー
    const mastOffsets: number[] = [];
    for (let s = -288; s <= 288; s += 36) {
      if (Math.abs(s) < 12) {
        continue;
      }
      mastOffsets.push(s);
    }
    for (const s of mastOffsets) {
      const pose = this.crossingController.sampleTrackPose(s);
      const northX = pose.tangentZ;
      const northZ = -pose.tangentX;
      const mx = pose.x + northX * 2.4;
      const mz = pose.z + northZ * 2.4;

      const mast = new THREE.Mesh(
        this.trackGeo(new THREE.CylinderGeometry(0.11, 0.14, 7.2, 8)),
        mastMat,
      );
      mast.position.set(mx, ENOSHIMA_CROSSING_RAIL_TOP_Y + 3.6, mz);
      mast.castShadow = true;
      this.fallbackPropsGroup.add(mast);

      const bracket = new THREE.Mesh(
        this.trackGeo(new THREE.BoxGeometry(3.2, 0.08, 0.08)),
        mastMat,
      );
      bracket.position.set(pose.x + northX * 1.1, CONTACT_WIRE_Y + 0.35, pose.z + northZ * 1.1);
      bracket.rotation.y = pose.yawRad + Math.PI * 0.5;
      this.fallbackPropsGroup.add(bracket);
    }

    // トロリー線（接触架線）& メッセンジャー線（吊架線）& ドロッパー線（サブピクセル欠落防止太さ）
    for (let i = 0; i < mastOffsets.length - 1; i += 1) {
      const p0 = this.crossingController.sampleTrackPose(mastOffsets[i]!);
      const p1 = this.crossingController.sampleTrackPose(mastOffsets[i + 1]!);
      const c0 = new THREE.Vector3(p0.x, CONTACT_WIRE_Y, p0.z);
      const c1 = new THREE.Vector3(p1.x, CONTACT_WIRE_Y, p1.z);
      const m0 = new THREE.Vector3(p0.x, CONTACT_WIRE_Y + 0.88, p0.z);
      const m1 = new THREE.Vector3(p1.x, CONTACT_WIRE_Y + 0.88, p1.z);
      this.group.add(createSagWireMesh(c0, c1, 0.02, 0.028, wireMat, 6));
      this.group.add(createSagWireMesh(m0, m1, 0.44, 0.032, wireMat, 8));
    }
  }

  /**
   * 8. 鎌倉高校前駅 海側単式ホーム（GLB読込前の即時フォールバック＋床面）。
   */
  private buildStationFallback(): void {
    const platMat = this.trackMat(
      createEnoshimaStandardMaterial(this.textures.retainingConcrete, { repeatX: 16, repeatY: 1 }),
    );
    const tactileMat = this.trackMat(
      createEnoshimaStandardMaterial(this.textures.tactilePaving, { repeatX: 28, repeatY: 1 }),
    );
    const shelterRoofMat = this.trackMat(
      new THREE.MeshStandardMaterial({ color: 0x3a4046, roughness: 0.65, metalness: 0.35 }),
    );

    const sx = KAMAKURA_KOKO_MAE_STA_REL.x;
    const sz = KAMAKURA_KOKO_MAE_STA_REL.y;
    const platGroup = new THREE.Group();
    platGroup.name = "KamakuraKokoMaeStation";
    platGroup.position.set(sx, ENOSHIMA_CROSSING_RAIL_TOP_Y, sz + 2.8);
    // Why negative angle: rotY(theta)*(1,0,0) = (cos, 0, -sin) を (+144.35, 0, +12.54) に厳密平行にする
    platGroup.rotation.y = -Math.atan2(12.54, 144.35);

    const deck = new THREE.Mesh(this.trackGeo(new THREE.BoxGeometry(52.0, 0.82, 3.2)), platMat);
    deck.position.set(0, 0.41, 0);
    deck.receiveShadow = true;
    deck.castShadow = true;
    platGroup.add(deck);

    const edgeStrip = new THREE.Mesh(
      this.trackGeo(new THREE.BoxGeometry(51.6, 0.03, 0.35)),
      tactileMat,
    );
    edgeStrip.position.set(0, 0.835, -1.25);
    platGroup.add(edgeStrip);

    const shelterGroup = new THREE.Group();
    const canopy = new THREE.Mesh(
      this.trackGeo(new THREE.BoxGeometry(16.0, 0.16, 2.9)),
      shelterRoofMat,
    );
    canopy.position.set(0, 3.55, 0.1);
    canopy.castShadow = true;
    shelterGroup.add(canopy);

    for (const px of [-6.5, 0, 6.5]) {
      const col = new THREE.Mesh(
        this.trackGeo(new THREE.CylinderGeometry(0.08, 0.08, 2.8, 8)),
        shelterRoofMat,
      );
      col.position.set(px, 2.2, 1.45);
      shelterGroup.add(col);
    }
    this.stationFallbackShelter = shelterGroup;
    platGroup.add(shelterGroup);
    this.group.add(platGroup);

    // 東西の R134 ↔ 鎌倉高校前駅ホーム 連絡スロープ（勾配 3.5%〜4.3%）
    const accessRampGroup = new THREE.Group();
    accessRampGroup.name = "KamakuraKokoMaeStationAccessRamp";
    const rampAsphaltMat = this.trackMat(
      createEnoshimaStandardMaterial(this.textures.asphalt, { normalScaleOverride: 0.16 }),
    );
    const rampSegments: ReadonlyArray<readonly [number, number]> = [
      [0, 1],
      [3, 4],
    ];
    for (const [startIdx, endIdx] of rampSegments) {
      const a = ENOSHIMA_STATION_ACCESS_POINTS[startIdx]!;
      const b = ENOSHIMA_STATION_ACCESS_POINTS[endIdx]!;
      const dx = b[0] - a[0];
      const dy = b[1] - a[1];
      const dz = b[2] - a[2];
      const horizLen = Math.hypot(dx, dz);
      const fullLen = Math.hypot(horizLen, dy);
      const yaw = Math.atan2(dx, dz);
      const pitch = Math.atan2(dy, horizLen);
      const rampMesh = new THREE.Mesh(
        this.trackGeo(new THREE.BoxGeometry(5.2, 0.5, fullLen + 0.8)),
        rampAsphaltMat,
      );
      rampMesh.position.set((a[0] + b[0]) * 0.5, (a[1] + b[1]) * 0.5 - 0.25, (a[2] + b[2]) * 0.5);
      rampMesh.rotation.order = "YXZ";
      rampMesh.rotation.y = yaw;
      rampMesh.rotation.x = -pitch;
      rampMesh.receiveShadow = true;
      rampMesh.castShadow = true;
      accessRampGroup.add(rampMesh);
    }
    this.group.add(accessRampGroup);
  }

  /**
   * 9. 警報機・遮断機・カーブミラー・標識の即時フォールバック生成。
   */
  private buildFallbackCrossingProps(): void {
    const yellowMat = this.trackMat(
      new THREE.MeshStandardMaterial({ color: 0xe6a817, roughness: 0.45, metalness: 0.2 }),
    );
    const blackMat = this.trackMat(
      new THREE.MeshStandardMaterial({ color: 0x1e2022, roughness: 0.65, metalness: 0.25 }),
    );

    const createWarningPost = (x: number, z: number, yaw: number): CrossingVisualRig => {
      const root = new THREE.Group();
      root.position.set(x, CROSSING_ROAD_Y, z);
      root.rotation.y = yaw;

      const pole = new THREE.Mesh(
        this.trackGeo(new THREE.CylinderGeometry(0.065, 0.08, 4.1, 10)),
        yellowMat,
      );
      pole.position.set(0, 2.05, 0);
      pole.castShadow = true;
      root.add(pole);

      // X型踏切警標
      for (const ang of [Math.PI / 4, -Math.PI / 4]) {
        const bar = new THREE.Mesh(
          this.trackGeo(new THREE.BoxGeometry(0.96, 0.13, 0.04)),
          yellowMat,
        );
        bar.position.set(0, 3.65, 0.08);
        bar.rotation.z = ang;
        root.add(bar);
      }

      // 交互点滅HDR赤色灯
      const lampLeftMat = this.trackMat(
        new THREE.MeshStandardMaterial({
          color: 0x450a0a,
          emissive: 0xff1e1e,
          emissiveIntensity: 0,
          roughness: 0.18,
        }),
      );
      const lampRightMat = this.trackMat(
        new THREE.MeshStandardMaterial({
          color: 0x450a0a,
          emissive: 0xff1e1e,
          emissiveIntensity: 0,
          roughness: 0.18,
        }),
      );
      const lampGeo = this.trackGeo(new THREE.SphereGeometry(0.11, 12, 10));
      const lampL = new THREE.Mesh(lampGeo, lampLeftMat);
      lampL.position.set(-0.26, 2.72, 0.11);
      root.add(lampL);
      const lampR = new THREE.Mesh(lampGeo, lampRightMat);
      lampR.position.set(0.26, 2.72, 0.11);
      root.add(lampR);

      // 列車進行方向指示器
      const arrowLeftMat = this.trackMat(
        new THREE.MeshStandardMaterial({
          color: 0x201510,
          emissive: 0xff3b1f,
          emissiveIntensity: 0,
          roughness: 0.3,
        }),
      );
      const arrowRightMat = this.trackMat(
        new THREE.MeshStandardMaterial({
          color: 0x201510,
          emissive: 0xff3b1f,
          emissiveIntensity: 0,
          roughness: 0.3,
        }),
      );
      const arrowBox = new THREE.Mesh(
        this.trackGeo(new THREE.BoxGeometry(0.68, 0.22, 0.12)),
        blackMat,
      );
      arrowBox.position.set(0, 2.15, 0.08);
      root.add(arrowBox);
      const arrowL = new THREE.Mesh(
        this.trackGeo(new THREE.ConeGeometry(0.08, 0.18, 3)),
        arrowLeftMat,
      );
      arrowL.rotation.z = Math.PI * 0.5;
      arrowL.position.set(-0.18, 2.15, 0.15);
      root.add(arrowL);
      const arrowR = new THREE.Mesh(
        this.trackGeo(new THREE.ConeGeometry(0.08, 0.18, 3)),
        arrowRightMat,
      );
      arrowR.rotation.z = -Math.PI * 0.5;
      arrowR.position.set(0.18, 2.15, 0.15);
      root.add(arrowR);

      this.fallbackPropsGroup.add(root);
      return { root, lampLeftMat, lampRightMat, arrowLeftMat, arrowRightMat };
    };

    const createGateArm = (x: number, z: number, yaw: number, sideSign: 1 | -1): GateArmRig => {
      const base = new THREE.Mesh(
        this.trackGeo(new THREE.BoxGeometry(0.36, 1.05, 0.36)),
        yellowMat,
      );
      base.position.set(x, CROSSING_ROAD_Y + 0.525, z);
      base.rotation.y = yaw;
      base.castShadow = true;
      this.fallbackPropsGroup.add(base);

      const pivot = new THREE.Group();
      pivot.position.set(x, CROSSING_ROAD_Y + 0.92, z);
      pivot.rotation.y = yaw;

      const armLen = 4.0;
      const armGeo = this.trackGeo(new THREE.CylinderGeometry(0.032, 0.048, armLen, 8));
      armGeo.rotateZ(-Math.PI * 0.5 * sideSign);
      armGeo.translate(armLen * 0.5 * sideSign, 0, 0);
      const armMesh = new THREE.Mesh(armGeo, yellowMat);
      armMesh.castShadow = true;
      pivot.add(armMesh);

      this.fallbackPropsGroup.add(pivot);
      return { pivot, sideSign };
    };

    // 北側（日坂側）& 南側（国道134号側）の警報機・遮断機
    this.warningRigs.push(createWarningPost(3.8, -3.1, Math.PI));
    this.warningRigs.push(createWarningPost(-3.9, 3.1, 0));
    this.gateArms.push(createGateArm(3.75, -2.55, 0, -1));
    this.gateArms.push(createGateArm(-3.75, 2.55, 0, 1));

    // カーブミラー（西歩道、01_nissaka_upper_classic.jpg）
    const orangeMat = this.trackMat(
      new THREE.MeshStandardMaterial({ color: 0xe6611c, roughness: 0.45, metalness: 0.1 }),
    );
    const mirrorGlassMat = this.trackMat(
      new THREE.MeshStandardMaterial({ color: 0xe2e8f0, roughness: 0.04, metalness: 0.95 }),
    );
    const cmPole = new THREE.Mesh(
      this.trackGeo(new THREE.CylinderGeometry(0.045, 0.05, 3.2, 8)),
      orangeMat,
    );
    cmPole.position.set(-4.3, sampleSlopeY(-21.2) + 1.6, -21.2);
    cmPole.castShadow = true;
    this.fallbackPropsGroup.add(cmPole);
    const cmHood = new THREE.Mesh(
      this.trackGeo(new THREE.CylinderGeometry(0.42, 0.42, 0.14, 18)),
      orangeMat,
    );
    cmHood.position.set(-4.2, sampleSlopeY(-21.2) + 3.1, -21.2);
    cmHood.rotation.x = Math.PI * 0.46;
    cmHood.rotation.z = -0.35;
    this.fallbackPropsGroup.add(cmHood);
    const cmFace = new THREE.Mesh(
      this.trackGeo(new THREE.CircleGeometry(0.36, 18)),
      mirrorGlassMat,
    );
    cmFace.position.set(-4.15, sampleSlopeY(-21.2) + 3.1, -21.11);
    cmFace.rotation.y = 0.35;
    this.fallbackPropsGroup.add(cmFace);

    // 標識フォールバック（止まれ・踏切あり・国道134号おにぎり）
    const signPoleMat = this.trackMat(
      new THREE.MeshStandardMaterial({ color: 0xc2c6ca, roughness: 0.48, metalness: 0.65 }),
    );
    const addSignPole = (x: number, y: number, z: number, h: number): void => {
      const p = new THREE.Mesh(
        this.trackGeo(new THREE.CylinderGeometry(0.032, 0.036, h, 8)),
        signPoleMat,
      );
      p.position.set(x, y + h * 0.5, z);
      this.fallbackPropsGroup.add(p);
    };
    const tomareY = sampleSlopeY(-4.8);
    addSignPole(-3.7, tomareY, -4.8, 2.5);
    const tomareFace = new THREE.Mesh(
      this.trackGeo(new THREE.CylinderGeometry(0.38, 0.38, 0.03, 3)),
      this.trackMat(new THREE.MeshStandardMaterial({ color: 0xc92a2a, roughness: 0.45 })),
    );
    tomareFace.rotation.x = Math.PI * 0.5;
    tomareFace.rotation.z = Math.PI;
    tomareFace.position.set(-3.7, tomareY + 2.55, -4.8);
    this.fallbackPropsGroup.add(tomareFace);

    const fumikiriY = sampleSlopeY(-14.5);
    addSignPole(-3.7, fumikiriY, -14.5, 2.6);
    const fumikiriFace = new THREE.Mesh(
      this.trackGeo(new THREE.BoxGeometry(0.54, 0.54, 0.03)),
      this.trackMat(new THREE.MeshStandardMaterial({ color: 0xeab308, roughness: 0.45 })),
    );
    fumikiriFace.rotation.z = Math.PI * 0.25;
    fumikiriFace.position.set(-3.7, fumikiriY + 2.65, -14.5);
    this.fallbackPropsGroup.add(fumikiriFace);

    addSignPole(8.2, ROUTE134_ROAD_Y, 17.8, 2.7);
    const r134Face = new THREE.Mesh(
      this.trackGeo(new THREE.CylinderGeometry(0.36, 0.36, 0.03, 3)),
      this.trackMat(new THREE.MeshStandardMaterial({ color: 0x1d4ed8, roughness: 0.42 })),
    );
    r134Face.rotation.x = Math.PI * 0.5;
    r134Face.rotation.z = Math.PI;
    r134Face.position.set(8.2, ROUTE134_ROAD_Y + 2.75, 17.8);
    this.fallbackPropsGroup.add(r134Face);
  }

  /**
   * 10. 江ノ電 305F 2両連接フォールバック車両（GLB読込時に自動差し替え）。
   */
  private buildFallbackTrain(): void {
    const root = new THREE.Group();
    root.name = "Enoden305F";
    const greenMat = this.trackMat(
      new THREE.MeshStandardMaterial({ color: 0x1b4d33, roughness: 0.26, metalness: 0.18 }),
    );
    const creamMat = this.trackMat(
      new THREE.MeshStandardMaterial({ color: 0xefe3c2, roughness: 0.28, metalness: 0.1 }),
    );
    const roofMat = this.trackMat(
      new THREE.MeshStandardMaterial({ color: 0x7b8085, roughness: 0.65, metalness: 0.2 }),
    );
    const headlightFrontMat = this.trackMat(
      new THREE.MeshStandardMaterial({
        color: 0xfff7dc,
        emissive: 0xffd27a,
        emissiveIntensity: 3.6,
        roughness: 0.12,
      }),
    );
    const headlightRearMat = this.trackMat(
      new THREE.MeshStandardMaterial({
        color: 0xfff7dc,
        emissive: 0xffd27a,
        emissiveIntensity: 0.0,
        roughness: 0.12,
      }),
    );
    const interiorLightMat = this.trackMat(
      new THREE.MeshStandardMaterial({
        color: 0x26323a,
        emissive: 0xffcf88,
        emissiveIntensity: 1.4,
        roughness: 0.15,
        metalness: 0.35,
      }),
    );

    const halfCarLen = 12.1;
    for (const cz of [-6.45, 6.45]) {
      const lower = new THREE.Mesh(
        this.trackGeo(new THREE.BoxGeometry(2.4, 1.35, halfCarLen)),
        greenMat,
      );
      lower.position.set(0, 1.45, cz);
      lower.castShadow = true;
      lower.receiveShadow = true;
      root.add(lower);

      const band = new THREE.Mesh(
        this.trackGeo(new THREE.BoxGeometry(2.42, 1.05, halfCarLen)),
        creamMat,
      );
      band.position.set(0, 2.55, cz);
      band.castShadow = true;
      root.add(band);

      const windows = new THREE.Mesh(
        this.trackGeo(new THREE.BoxGeometry(2.44, 0.72, halfCarLen - 0.8)),
        interiorLightMat,
      );
      windows.position.set(0, 2.55, cz);
      root.add(windows);

      const upper = new THREE.Mesh(
        this.trackGeo(new THREE.BoxGeometry(2.38, 0.65, halfCarLen)),
        greenMat,
      );
      upper.position.set(0, 3.35, cz);
      root.add(upper);

      const roof = new THREE.Mesh(
        this.trackGeo(new THREE.BoxGeometry(2.15, 0.25, halfCarLen - 0.4)),
        roofMat,
      );
      roof.position.set(0, 3.74, cz);
      root.add(roof);
    }

    // 連接部幌（中央ベローズ）
    const bellows = new THREE.Mesh(this.trackGeo(new THREE.BoxGeometry(1.9, 2.6, 0.9)), roofMat);
    bellows.position.set(0, 2.15, 0);
    root.add(bellows);

    // パンタグラフ（接触点 y = 5.15m 厳密一致）
    const pantoMat = this.trackMat(
      new THREE.MeshStandardMaterial({ color: 0x3a3e42, roughness: 0.42, metalness: 0.78 }),
    );
    const pantoShoe = new THREE.Mesh(
      this.trackGeo(new THREE.BoxGeometry(1.3, 0.06, 0.22)),
      pantoMat,
    );
    pantoShoe.position.set(0, PANTOGRAPH_HEIGHT_M, 5.2);
    root.add(pantoShoe);
    const pantoStem = new THREE.Mesh(
      this.trackGeo(new THREE.CylinderGeometry(0.04, 0.05, 1.35, 6)),
      pantoMat,
    );
    pantoStem.position.set(0, 4.46, 5.2);
    root.add(pantoStem);

    // 前後丸型ヘッドライト
    const hlGeo = this.trackGeo(new THREE.SphereGeometry(0.16, 12, 10));
    const hlF = new THREE.Mesh(hlGeo, headlightFrontMat);
    hlF.position.set(0, 3.22, ENOSHIMA_TRAIN_LENGTH_M * 0.5 - 0.12);
    root.add(hlF);
    const hlR = new THREE.Mesh(hlGeo, headlightRearMat);
    hlR.position.set(0, 3.22, -ENOSHIMA_TRAIN_LENGTH_M * 0.5 + 0.12);
    root.add(hlR);

    const headlightGlowMat = this.trackMat(
      new THREE.MeshBasicMaterial({
        color: 0xffd896,
        transparent: true,
        opacity: 0.025,
        blending: THREE.AdditiveBlending,
        depthWrite: false,
      }),
    );
    const headlightGlowGeo = this.trackGeo(new THREE.ConeGeometry(0.95, 5.2, 16, 1, true));
    headlightGlowGeo.rotateX(-Math.PI * 0.5);
    const headlightGlowMesh = new THREE.Mesh(headlightGlowGeo, headlightGlowMat);
    headlightGlowMesh.position.set(0, 2.75, ENOSHIMA_TRAIN_LENGTH_M * 0.5 + 2.6);
    root.add(headlightGlowMesh);

    this.group.add(root);
    this.trainRig = {
      root,
      headlightFrontMat,
      headlightRearMat,
      interiorLightMat,
      headlightGlowMesh,
      headlightGlowMat,
      forwardOffsetYaw: 0,
    };
  }

  /**
   * 12. 国道134号を周回する軽量沿岸 NPC 車両群（左側通行、03_crossing_closeup_south.jpg 準拠）。
   */
  private buildCoastalNpcCars(): void {
    const colors = [0xf2f4f7, 0x263140, 0xb8c0c8, 0x7c2d23, 0x1e4e6e, 0xd9cdb8];
    const bodyGeo = this.trackGeo(new THREE.BoxGeometry(4.35, 0.72, 1.78));
    const cabinGeo = this.trackGeo(new THREE.BoxGeometry(2.25, 0.62, 1.62));
    const glassMat = this.trackMat(
      new THREE.MeshStandardMaterial({
        color: 0x1e293b,
        roughness: 0.14,
        metalness: 0.75,
        envMapIntensity: 1.55,
      }),
    );
    const wheelGeo = this.trackGeo(new THREE.CylinderGeometry(0.32, 0.32, 0.24, 12));
    wheelGeo.rotateX(Math.PI * 0.5);
    const tireMat = this.trackMat(
      new THREE.MeshStandardMaterial({ color: 0x18181b, roughness: 0.88, envMapIntensity: 0.45 }),
    );

    // 日本の左側通行: z=14.0（南・海側車線）は西行き (-X, 江の島方面)、z=8.8（北・江ノ電側車線）は東行き (+X, 鎌倉方面)
    // デフォルト自車スポーン (x=+45, z=14.0) との初期接触を避けて配置
    const specs: ReadonlyArray<{ x: number; z: number; speed: number; dir: 1 | -1 }> = [
      { x: -95, z: 14.0, speed: 12.5, dir: -1 },
      { x: -25, z: 14.0, speed: 11.2, dir: -1 },
      { x: 115, z: 14.0, speed: 13.0, dir: -1 },
      { x: -55, z: 8.8, speed: 12.0, dir: 1 },
      { x: 15, z: 8.8, speed: 10.8, dir: 1 },
      { x: 90, z: 8.8, speed: 13.2, dir: 1 },
    ];

    for (let i = 0; i < specs.length; i += 1) {
      const s = specs[i]!;
      const grp = new THREE.Group();
      const bodyMat = this.trackMat(
        new THREE.MeshStandardMaterial({
          color: colors[i % colors.length] ?? 0xf2f4f7,
          roughness: 0.28,
          metalness: 0.42,
          envMapIntensity: 1.25,
        }),
      );
      const body = new THREE.Mesh(bodyGeo, bodyMat);
      body.position.set(0, 0.68, 0);
      body.castShadow = true;
      grp.add(body);
      const cabin = new THREE.Mesh(cabinGeo, glassMat);
      cabin.position.set(-0.2, 1.32, 0);
      grp.add(cabin);
      for (const [wx, wz] of [
        [-1.35, -0.82],
        [1.35, -0.82],
        [-1.35, 0.82],
        [1.35, 0.82],
      ]) {
        const w = new THREE.Mesh(wheelGeo, tireMat);
        w.position.set(wx, 0.32, wz);
        grp.add(w);
      }
      grp.position.set(s.x, ROUTE134_ROAD_Y, s.z);
      grp.rotation.y = s.dir === 1 ? 0 : Math.PI;
      this.group.add(grp);
      this.npcCars.push({
        group: grp,
        xRel: s.x,
        laneZ: s.z,
        speedMps: s.speed,
        dirSign: s.dir,
      });
    }
  }

  /**
   * 遅延読込モードでも江ノ島エリア侵入時に確実に3種の Blender GLB を読込・反映する（冪等）。
   */
  public ensureGlbAssetsLoaded(): Promise<void> {
    const canLoad = typeof window !== "undefined" && !this.disposed;
    if (!canLoad) {
      return Promise.resolve();
    }
    this.syncOpenDataTrack();
    if (this.glbLoadPromise !== null) {
      return this.glbLoadPromise;
    }
    this.glbLoadPromise = this.loadAllGlbAssets();
    return this.glbLoadPromise;
  }

  /**
   * Blender 出力 GLB 3種（江ノ電 305F・踏切/沿岸プロップキット・江の島ランドマーク）を非同期読込・差し替える。
   */
  private async loadAllGlbAssets(): Promise<void> {
    this.islandBuilder.rebuildDemTerrain();
    const loader = createGltfLoader({ withDraco: true });
    await Promise.allSettled([
      this.loadTrainGlb(loader),
      this.loadCrossingPropsGlb(loader),
      this.loadNpcVehiclesGlb(loader),
      this.loadArchitectureKitGlb(loader),
      this.islandBuilder.ensureGlbAssetsLoaded(),
    ]);
  }

  private async loadArchitectureKitGlb(loader: ReturnType<typeof createGltfLoader>): Promise<void> {
    try {
      const url = assetManager.resolveAssetUrl(MODEL_PATHS.archKit);
      const gltf = await loader.loadAsync(url);
      if (this.disposed || this.glbArchKitLoaded) {
        return;
      }
      const templateByName = new Map<string, THREE.Object3D>();
      gltf.scene.traverse((obj) => {
        if (obj.name && obj.parent === gltf.scene) {
          templateByName.set(obj.name, obj);
        }
      });
      const pineProto = templateByName.get("CoastalPineTree");
      const shrubProto = templateByName.get("CoastalShrubCluster");
      if (!pineProto && !shrubProto) {
        return;
      }
      this.glbArchKitLoaded = true;
      this.fallbackFoliageGroup.visible = false;

      const addInstanced = (
        proto: THREE.Object3D,
        matrices: ReadonlyArray<THREE.Matrix4>,
        name: string,
        castShadow: boolean,
      ): void => {
        if (matrices.length === 0) {
          return;
        }
        proto.updateMatrixWorld(true);
        const invRoot = proto.matrixWorld.clone().invert();
        const localMat = new THREE.Matrix4();
        const combined = new THREE.Matrix4();
        let idx = 0;
        proto.traverse((child) => {
          if (!(child instanceof THREE.Mesh)) {
            return;
          }
          let mat: THREE.Material = child.material;
          let syncedDepthMat: THREE.MeshDepthMaterial | null = null;
          if (mat instanceof THREE.MeshStandardMaterial) {
            const lower = `${child.name} ${mat.name}`.toLowerCase();
            const isTrunkOrBark = lower.includes("trunk") || lower.includes("bark");
            const isCutout =
              !isTrunkOrBark &&
              (Boolean(mat.alphaMap) ||
                mat.transparent ||
                lower.includes("cutout") ||
                lower.includes("leaf") ||
                lower.includes("needle") ||
                lower.includes("frond") ||
                lower.includes("foliage") ||
                lower.includes("shrub"));
            const cloned = mat.clone();
            if (isCutout) {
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
              isFoliage: isCutout,
              sharedUniforms: this.foliageWindUniforms,
              minWindHeightM: 0.35,
              maxWindHeightM: 6.5,
              leafFlutterScale: isCutout ? 1.0 : 0.0,
              translucencyIntensity: isCutout ? 0.46 : 0.0,
              translucencyColor: 0x8cc63f,
              cacheKeyTag: isCutout ? "enoshima_coastal_leaf" : "enoshima_coastal_trunk",
            });
            syncedDepthMat = windRes.depthMaterial;
            this.ownedMaterials.push(cloned, windRes.depthMaterial);
            mat = cloned;
          }
          const inst = new THREE.InstancedMesh(child.geometry, mat, matrices.length);
          inst.name = `${name}_${idx}`;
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
          this.archKitFoliageGroup.add(inst);
          idx += 1;
        });
      };

      if (pineProto) {
        addInstanced(pineProto, this.nissakaPineMatrices, "NissakaPineTrees", true);
      }
      if (shrubProto) {
        addInstanced(shrubProto, this.nissakaShrubMatrices, "NissakaShrubClusters", false);
      }
      logger.info(
        "enoshimaScene",
        "glb.arch_kit_loaded",
        "Replaced Nissaka foliage with GLB botanicals",
      );
    } catch (err) {
      logger.debug("enoshimaScene", "glb.arch_kit_fallback", "Using fallback Nissaka foliage", {
        error: err instanceof Error ? err.message : String(err),
      });
    }
  }

  private async loadNpcVehiclesGlb(loader: ReturnType<typeof createGltfLoader>): Promise<void> {
    try {
      const url = assetManager.resolveAssetUrl(MODEL_PATHS.npc);
      const gltf = await loader.loadAsync(url);
      if (this.disposed || this.npcCars.length === 0) {
        return;
      }
      const partGroups = new Map<string, THREE.Object3D[]>();
      gltf.scene.traverse((obj) => {
        if (!(obj instanceof THREE.Mesh)) {
          return;
        }
        const prefix = obj.name.startsWith("NpcVan_")
          ? "van"
          : obj.name.startsWith("NpcSedan_")
            ? "sedan"
            : null;
        if (!prefix) {
          return;
        }
        const list = partGroups.get(prefix) ?? [];
        list.push(obj);
        partGroups.set(prefix, list);
      });
      const sedanParts = partGroups.get("sedan") ?? [];
      const vanParts = partGroups.get("van") ?? [];
      if (sedanParts.length === 0) {
        return;
      }
      const paints = [0xe8edf2, 0x263547, 0xa8b1ba, 0x7c2d23, 0x1e4e6e, 0xd4c8b2];
      for (let i = 0; i < this.npcCars.length; i += 1) {
        const slot = this.npcCars[i]!;
        const useVan = i % 3 === 1 && vanParts.length > 0;
        const parts = useVan ? vanParts : sedanParts;
        slot.group.clear();
        const modelWrap = new THREE.Group();
        // npc_vehicles.glb は +Z が前方なので、+X 走行軸に揃えるため +PI/2 回転する
        modelWrap.rotation.y = Math.PI * 0.5;
        const bodyPaintColor = paints[i % paints.length] ?? 0xe8edf2;
        for (const src of parts) {
          const clone = src.clone();
          clone.position.copy(src.position);
          clone.quaternion.copy(src.quaternion);
          clone.scale.copy(src.scale);
          clone.castShadow = true;
          clone.receiveShadow = true;
          if (
            clone instanceof THREE.Mesh &&
            clone.name.includes("_Body") &&
            clone.material instanceof THREE.MeshStandardMaterial
          ) {
            const m = clone.material.clone();
            m.color.setHex(bodyPaintColor);
            clone.material = m;
            this.ownedMaterials.push(m);
          } else if (
            clone instanceof THREE.Mesh &&
            clone.name.includes("_Headlight") &&
            clone.material instanceof THREE.MeshStandardMaterial
          ) {
            const hl = clone.material.clone();
            hl.emissive = new THREE.Color(0xffe6b0);
            clone.material = hl;
            this.ownedMaterials.push(hl);
            this.lampLensMaterials.push(hl);
          }
          modelWrap.add(clone);
        }
        slot.group.add(modelWrap);
      }
      this.applyEnvironmentVisuals();
      logger.info("enoshimaScene", "glb.npc_loaded", "Loaded npc_vehicles.glb for Route 134");
    } catch (err) {
      logger.debug("enoshimaScene", "glb.npc_fallback", "Using fallback Route 134 cars", {
        error: err instanceof Error ? err.message : String(err),
      });
    }
  }

  private async loadTrainGlb(loader: ReturnType<typeof createGltfLoader>): Promise<void> {
    try {
      const url = assetManager.resolveAssetUrl(MODEL_PATHS.train);
      const gltf = await loader.loadAsync(url);
      if (this.disposed || this.glbTrainLoaded) {
        return;
      }
      this.glbTrainLoaded = true;
      const model = gltf.scene;
      let headlightFrontMat: THREE.MeshStandardMaterial | null = null;
      let headlightRearMat: THREE.MeshStandardMaterial | null = null;
      let interiorLightMat: THREE.MeshStandardMaterial | null = null;

      model.traverse((obj) => {
        if (!(obj instanceof THREE.Mesh)) {
          return;
        }
        obj.castShadow = true;
        obj.receiveShadow = true;
        const stdMat = obj.material instanceof THREE.MeshStandardMaterial ? obj.material : null;
        if (obj.name.includes("HeadlightFront") && stdMat) {
          headlightFrontMat = stdMat.clone();
          obj.material = headlightFrontMat;
        } else if (obj.name.includes("HeadlightRear") && stdMat) {
          headlightRearMat = stdMat.clone();
          obj.material = headlightRearMat;
        } else if (obj.name.includes("InteriorLight") && stdMat) {
          interiorLightMat = stdMat.clone();
          obj.material = interiorLightMat;
        }
      });

      const box = new THREE.Box3().setFromObject(model);
      const size = box.getSize(new THREE.Vector3());
      // blender-assets (#14): enoden_300_train.glb は +Z が前方 (305 鎌倉)、車輪踏面 y=0.000m、パンタ先端 y=5.150m
      const forwardOffsetYaw = 0;

      if (this.trainRig) {
        this.group.remove(this.trainRig.root);
      }
      const root = new THREE.Group();
      root.name = "Enoden305F_GLB";
      root.add(model);

      const headlightGlowMat = this.trackMat(
        new THREE.MeshBasicMaterial({
          color: 0xffd896,
          transparent: true,
          opacity: 0.025,
          blending: THREE.AdditiveBlending,
          depthWrite: false,
        }),
      );
      const headlightGlowGeo = this.trackGeo(new THREE.ConeGeometry(0.95, 5.2, 16, 1, true));
      headlightGlowGeo.rotateX(-Math.PI * 0.5);
      const headlightGlowMesh = new THREE.Mesh(headlightGlowGeo, headlightGlowMat);
      headlightGlowMesh.position.set(0, 2.75, ENOSHIMA_TRAIN_LENGTH_M * 0.5 + 2.6);
      root.add(headlightGlowMesh);

      this.group.add(root);
      this.trainRig = {
        root,
        headlightFrontMat,
        headlightRearMat,
        interiorLightMat,
        headlightGlowMesh,
        headlightGlowMat,
        forwardOffsetYaw,
      };
      logger.info("enoshimaScene", "glb.train_loaded", "Loaded enoden_300_train.glb", {
        sizeX: Number(size.x.toFixed(2)),
        sizeY: Number(size.y.toFixed(2)),
        sizeZ: Number(size.z.toFixed(2)),
        forwardOffsetYaw,
      });
    } catch (err) {
      logger.debug("enoshimaScene", "glb.train_fallback", "Using fallback Enoden mesh", {
        error: err instanceof Error ? err.message : String(err),
      });
    }
  }

  private async loadCrossingPropsGlb(loader: ReturnType<typeof createGltfLoader>): Promise<void> {
    try {
      const url = assetManager.resolveAssetUrl(MODEL_PATHS.props);
      const gltf = await loader.loadAsync(url);
      if (this.disposed || this.glbPropsLoaded) {
        return;
      }
      const templateByName = new Map<string, THREE.Object3D>();
      gltf.scene.traverse((obj) => {
        if (obj.name) {
          templateByName.set(obj.name, obj);
        }
      });
      const warnPostProto = templateByName.get("FumikiriWarningPost");
      const gateUnitProto = templateByName.get("FumikiriGateUnit");
      const gateArmProto = templateByName.get("FumikiriGateArm");
      const hasCoreProps = Boolean(warnPostProto && gateUnitProto && gateArmProto);
      if (!hasCoreProps) {
        logger.debug("enoshimaScene", "glb.props_missing_nodes", "Core crossing GLB nodes missing");
        return;
      }

      this.glbPropsLoaded = true;
      this.fallbackPropsGroup.visible = false;
      this.warningRigs.length = 0;
      this.gateArms.length = 0;

      const clonePost = (x: number, z: number, yaw: number): void => {
        const clone = warnPostProto!.clone(true);
        clone.position.set(x, CROSSING_ROAD_Y, z);
        clone.rotation.y = yaw;
        let lampLeftMat: THREE.MeshStandardMaterial | null = null;
        let lampRightMat: THREE.MeshStandardMaterial | null = null;
        let arrowLeftMat: THREE.MeshStandardMaterial | null = null;
        let arrowRightMat: THREE.MeshStandardMaterial | null = null;
        clone.traverse((child) => {
          if (!(child instanceof THREE.Mesh)) {
            return;
          }
          child.castShadow = true;
          const std = child.material instanceof THREE.MeshStandardMaterial ? child.material : null;
          if (!std) {
            return;
          }
          if (child.name.includes("LampLeft")) {
            lampLeftMat = std.clone();
            lampLeftMat.emissive = new THREE.Color(0xff1e1e);
            child.material = lampLeftMat;
          } else if (child.name.includes("LampRight")) {
            lampRightMat = std.clone();
            lampRightMat.emissive = new THREE.Color(0xff1e1e);
            child.material = lampRightMat;
          } else if (child.name.includes("ArrowLeft")) {
            arrowLeftMat = std.clone();
            arrowLeftMat.emissive = new THREE.Color(0xff3b1f);
            child.material = arrowLeftMat;
          } else if (child.name.includes("ArrowRight")) {
            arrowRightMat = std.clone();
            arrowRightMat.emissive = new THREE.Color(0xff3b1f);
            child.material = arrowRightMat;
          }
        });
        this.propsSlotsGroup.add(clone);
        this.warningRigs.push({
          root: clone as THREE.Group,
          lampLeftMat,
          lampRightMat,
          arrowLeftMat,
          arrowRightMat,
        });
      };

      const cloneGate = (x: number, z: number, yaw: number, sideSign: 1 | -1): void => {
        const unit = gateUnitProto!.clone(true);
        unit.position.set(x, CROSSING_ROAD_Y, z);
        unit.rotation.y = yaw;
        unit.traverse((c) => {
          if (c instanceof THREE.Mesh) {
            c.castShadow = true;
          }
        });
        this.propsSlotsGroup.add(unit);

        const pivot = new THREE.Group();
        // blender-assets (#14): FumikiriGateUnit のヒンジ軸はローカル (0, 0.96, +0.34)
        const cosY = Math.cos(yaw);
        const sinY = Math.sin(yaw);
        pivot.position.set(x + sinY * 0.34, CROSSING_ROAD_Y + 0.96, z + cosY * 0.34);
        pivot.rotation.y = yaw;
        const arm = gateArmProto!.clone(true);
        arm.position.set(0, 0, 0);
        arm.traverse((c) => {
          if (c instanceof THREE.Mesh) {
            c.castShadow = true;
          }
        });
        pivot.add(arm);
        this.propsSlotsGroup.add(pivot);
        this.gateArms.push({ pivot, sideSign });
      };

      clonePost(3.8, -3.1, Math.PI);
      clonePost(-3.9, 3.1, 0);
      // Why both sideSign = 1: pivot.rotation.y=Math.PI で NE 側の +X 軸自体が道路方向（西）を向くため、
      // ローカル Z 回転は両方とも +1 で上向き全開・水平全閉になる。
      cloneGate(3.75, -2.55, Math.PI, 1);
      cloneGate(-3.75, 2.55, 0, 1);

      const placeProto = (
        name: string,
        x: number,
        y: number,
        z: number,
        yaw = 0,
        scale = 1,
      ): void => {
        const proto = templateByName.get(name);
        if (!proto) {
          return;
        }
        const clone = proto.clone(true);
        clone.position.set(x, y, z);
        clone.rotation.y = yaw;
        clone.scale.setScalar(scale);
        clone.traverse((c) => {
          if (c instanceof THREE.Mesh) {
            c.castShadow = true;
          }
        });
        this.propsSlotsGroup.add(clone);
      };

      placeProto("CurveMirror", -4.3, sampleSlopeY(-21.2), -21.2, Math.PI - 0.35);
      placeProto("SignTomare", -3.7, sampleSlopeY(-4.8), -4.8, Math.PI);
      placeProto("SignFumikiri", -3.7, sampleSlopeY(-14.5), -14.5, Math.PI);
      placeProto("SignR134", -18.5, ROUTE134_ROAD_Y, 17.6, Math.PI * 0.5);
      placeProto("SignR134", 14.5, ROUTE134_ROAD_Y, 17.6, -Math.PI * 0.5);

      for (const z of [-6.0, -30.0, -58.0, -90.0]) {
        placeProto("UtilityPole", -5.4, sampleSlopeY(z), z, 0);
      }
      for (const z of [-8.5, -36.0, -68.0]) {
        placeProto("UtilityPole", 4.9, sampleSlopeY(z), z, Math.PI);
      }
      const lampProto = templateByName.get("CoastalStreetLamp");
      for (let x = -220; x <= 220; x += 36) {
        if (!lampProto || Math.abs(x) < 18.0) {
          continue;
        }
        const clone = lampProto.clone(true);
        clone.position.set(x, ROUTE134_ROAD_Y, 19.3);
        clone.rotation.y = Math.PI;
        clone.traverse((c) => {
          if (!(c instanceof THREE.Mesh)) {
            return;
          }
          c.castShadow = true;
          const std = c.material instanceof THREE.MeshStandardMaterial ? c.material : null;
          if (std && (std.emissiveIntensity > 0.1 || c.name.toLowerCase().includes("lens"))) {
            const matClone = std.clone();
            c.material = matClone;
            this.lampLensMaterials.push(matClone);
          }
        });
        this.propsSlotsGroup.add(clone);
      }
      for (let s = -288; s <= 288; s += 36) {
        if (Math.abs(s) < 12) {
          continue;
        }
        const pose = this.crossingController.sampleTrackPose(s);
        // blender-assets (#14): CatenaryMast の架線クランプはローカル (+2.35, 5.15, 0)。
        // 北側に支柱を置き yaw+PI でローカル +X を軌道中心（南側）へ向けることで厳密一致する。
        placeProto(
          "CatenaryMast",
          pose.x + pose.tangentZ * 2.35,
          ENOSHIMA_CROSSING_RAIL_TOP_Y,
          pose.z - pose.tangentX * 2.35,
          pose.yawRad + Math.PI,
        );
      }
      for (let z = -66; z <= -28; z += 4) {
        placeProto("CoastalGuardrail", 4.05, sampleSlopeY(z), z, -Math.PI * 0.5);
      }
      if (templateByName.has("StationShelter") && this.stationFallbackShelter) {
        this.stationFallbackShelter.visible = false;
      }
      placeProto(
        "StationShelter",
        KAMAKURA_KOKO_MAE_STA_REL.x,
        ENOSHIMA_CROSSING_RAIL_TOP_Y + 0.82,
        KAMAKURA_KOKO_MAE_STA_REL.y + 2.8,
        Math.PI - Math.atan2(12.54, 144.35),
      );
      this.applyEnvironmentVisuals();

      logger.info("enoshimaScene", "glb.props_loaded", "Loaded enoshima_crossing_props.glb", {
        nodeCount: templateByName.size,
      });
    } catch (err) {
      logger.debug("enoshimaScene", "glb.props_fallback", "Using fallback crossing props", {
        error: err instanceof Error ? err.message : String(err),
      });
    }
  }

  /**
   * 歩行・車両双方のための Rapier Trimesh 地盤＆護岸ガードレール物理コライダーを接続する。
   */
  public attachPhysics(world: RAPIER.World, rapier: typeof RAPIER): void {
    this.physicsWorldRef = world;
    this.detachPhysics();

    const segX = 44;
    const segZ = 44;
    const minX = -180.0;
    const maxX = 180.0;
    const minZ = -135.0;
    const maxZ = 56.0;
    const verts = new Float32Array((segX + 1) * (segZ + 1) * 3);
    const indices: number[] = [];

    for (let j = 0; j <= segZ; j += 1) {
      const zRel = minZ + (maxZ - minZ) * (j / segZ);
      for (let i = 0; i <= segX; i += 1) {
        const xRel = minX + (maxX - minX) * (i / segX);
        const isInsideHeroCrossSection = Math.abs(xRel) < 65 && zRel >= -135 && zRel <= 56;
        let y = isInsideHeroCrossSection
          ? sampleSlopeY(zRel)
          : sampleEnoshimaTerrainY(
              ENOSHIMA_CROSSING_LOCAL.x + xRel,
              ENOSHIMA_CROSSING_LOCAL.z + zRel,
            );
        // Why 国道134号帯の Hero Trimesh を ROUTE134_ROAD_Y よりわずかに下へ抑えるか:
        // 直下で構築する連続車道スラブ (xRel ∈ [-250, +1210], topY = 10.2m) を唯一の平坦走行面とし、
        // xRel ∈ [-180, -65] での DEM 砂浜落ち込み (2.6m) や xRel ∈ [+65, +180] での崖張り出し (18m) が
        // Route134Carriageway の走行面を壊すのを構造的に根絶するため。
        const isUnderR134Slab = zRel >= 2.0 && zRel <= 21.0;
        const isEastOrWestCliffRoadEdge = Math.abs(xRel) >= 58 && zRel >= -5.0 && zRel <= 25.0;
        if (isUnderR134Slab || isEastOrWestCliffRoadEdge) {
          y = Math.min(y, ROUTE134_ROAD_Y - 0.35);
        }
        // 鎌倉高校前駅ホーム・連絡スロープ下および西側浜降りスロープ下の突き出し防止
        const isUnderStationAccess =
          xRel >= -188.0 && xRel <= -102.0 && zRel >= -15.0 && zRel <= 6.0;
        if (isUnderStationAccess) {
          y = Math.min(y, 9.8);
        }
        const isUnderBeachRamp = xRel >= -70.0 && xRel <= -8.0 && zRel >= 18.0 && zRel <= 34.0;
        if (isUnderBeachRamp) {
          y = Math.min(y, 1.5);
        }
        const idx = j * (segX + 1) + i;
        verts[idx * 3 + 0] = xRel;
        verts[idx * 3 + 1] = y;
        verts[idx * 3 + 2] = zRel;
      }
    }
    for (let j = 0; j < segZ; j += 1) {
      for (let i = 0; i < segX; i += 1) {
        const a = j * (segX + 1) + i;
        const b = a + 1;
        const c = a + (segX + 1);
        const d = c + 1;
        indices.push(a, c, b, b, c, d);
      }
    }

    const body = world.createRigidBody(
      rapier.RigidBodyDesc.fixed().setTranslation(
        ENOSHIMA_CROSSING_LOCAL.x,
        0,
        ENOSHIMA_CROSSING_LOCAL.z,
      ),
    );
    const groundCol = world.createCollider(
      rapier.ColliderDesc.trimesh(verts, new Uint32Array(indices)).setFriction(0.85),
      body,
    );
    this.physicsBody = body;
    this.physicsColliders = [groundCol];
    this.drivableColliderHandles = typeof groundCol?.handle === "number" ? [groundCol.handle] : [];
    this.obstacleColliderHandles = [];

    const registerLocalCol = (col: RAPIER.Collider, kind: "drivable" | "obstacle"): void => {
      this.physicsColliders.push(col);
      if (typeof col?.handle !== "number") {
        return;
      }
      if (kind === "drivable") {
        this.drivableColliderHandles.push(col.handle);
      } else {
        this.obstacleColliderHandles.push(col.handle);
      }
    };

    // 護岸手すり落下防止コライダー（西側浜降りスロープ 8m 開口・東側階段開口は開放）
    const guardSpans: ReadonlyArray<readonly [number, number]> = [
      [-180, -20.0],
      [-12.0, 25.5],
      [30.5, 180],
    ];
    for (const [x0, x1] of guardSpans) {
      const halfLen = (x1 - x0) * 0.5;
      const cx = (x0 + x1) * 0.5;
      const c = world.createCollider(
        rapier.ColliderDesc.cuboid(halfLen, 0.7, 0.25).setTranslation(
          cx,
          ROUTE134_ROAD_Y + 0.7,
          20.0,
        ),
        body,
      );
      registerLocalCol(c, "obstacle");
    }

    // 国道134号 鎌倉高校前〜七里ヶ浜連続車道スラブ（xRel ∈ [-250, +1210], topY = 10.2m）
    // Why -250m から +1210m まで 1 本の厚肉スラブで貫通させるか:
    // Route134Carriageway 視覚メッシュは xRel ∈ [-245, +1200] に水平配置されるが、
    // 旧実装では Hero Trimesh が |xRel| >= 65m で生 DEM に切り替わっていたため、
    // xRel ∈ [-170, -65] で路面が 2.6m へ急落してアスファルトをすり抜ける致命バグが生じていたため。
    const r134SlabStartX = -250.0;
    const r134SlabEndX = 1210.0;
    const r134SlabHalfLen = (r134SlabEndX - r134SlabStartX) * 0.5;
    const r134SlabCenterX = (r134SlabStartX + r134SlabEndX) * 0.5;
    registerLocalCol(
      world.createCollider(
        rapier.ColliderDesc.cuboid(r134SlabHalfLen, 0.5, 7.6)
          .setTranslation(r134SlabCenterX, ROUTE134_ROAD_Y - 0.5, 11.4)
          .setFriction(0.85),
        body,
      ),
      "drivable",
    );

    // 国道134号 東延長（xRel ∈ [+170, +1210]）両側ガードレール（鎌倉高校前踏切区間は日坂への左折進入を開放）
    const eastGuardStartX = 170.0;
    const eastGuardEndX = 1210.0;
    const eastGuardHalfLen = (eastGuardEndX - eastGuardStartX) * 0.5;
    const eastGuardCenterX = (eastGuardStartX + eastGuardEndX) * 0.5;
    registerLocalCol(
      world.createCollider(
        rapier.ColliderDesc.cuboid(eastGuardHalfLen, 0.8, 0.3)
          .setTranslation(eastGuardCenterX, ROUTE134_ROAD_Y + 0.8, 19.6)
          .setFriction(0.4),
        body,
      ),
      "obstacle",
    );
    registerLocalCol(
      world.createCollider(
        rapier.ColliderDesc.cuboid(eastGuardHalfLen, 0.8, 0.3)
          .setTranslation(eastGuardCenterX, ROUTE134_ROAD_Y + 0.8, 4.4)
          .setFriction(0.4),
        body,
      ),
      "obstacle",
    );

    // 鎌倉高校前駅ホーム連絡スロープ & 七里ヶ浜浜降りスロープ連続コライダー（friction 0.90）
    const rampQuat = new THREE.Quaternion();
    const rampEuler = new THREE.Euler();
    const hasCylinderDesc = typeof rapier.ColliderDesc.cylinder === "function";
    const addLocalDrivableRibbon = (
      pts: ReadonlyArray<readonly [number, number, number]>,
      halfWidthM: number,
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
        rampEuler.set(-pitch, yaw, 0, "YXZ");
        rampQuat.setFromEuler(rampEuler);
        const desc = rapier.ColliderDesc.cuboid(halfWidthM, slabHalfHeight, len * 0.52)
          .setTranslation(
            (a[0] + b[0]) * 0.5,
            (a[1] + b[1]) * 0.5 - slabHalfHeight,
            (a[2] + b[2]) * 0.5,
          )
          .setFriction(0.9);
        if (typeof desc.setRotation === "function") {
          desc.setRotation({ x: rampQuat.x, y: rampQuat.y, z: rampQuat.z, w: rampQuat.w });
        }
        registerLocalCol(world.createCollider(desc, body), "drivable");
      }
      for (let i = 1; i < pts.length - 1; i += 1) {
        const v = pts[i]!;
        const jointDesc = hasCylinderDesc
          ? rapier.ColliderDesc.cylinder(slabHalfHeight, halfWidthM)
          : rapier.ColliderDesc.cuboid(halfWidthM, slabHalfHeight, halfWidthM);
        jointDesc.setTranslation(v[0], v[1] - slabHalfHeight, v[2]).setFriction(0.9);
        registerLocalCol(world.createCollider(jointDesc, body), "drivable");
      }
    };
    addLocalDrivableRibbon(ENOSHIMA_STATION_ACCESS_POINTS, 2.8);
    addLocalDrivableRibbon(ENOSHIMA_BEACH_RAMP_POINTS, 3.2);

    this.islandBuilder.attachPhysics(world, rapier);
    logger.info("enoshimaScene", "physics.attached", "Attached Enoshima coastal Rapier colliders", {
      colliderCount: this.physicsColliders.length,
      drivableCount: this.getDrivableColliderHandles().length,
      obstacleCount: this.getObstacleColliderHandles().length,
      triangleCount: indices.length / 3,
    });
  }

  public getDrivableColliderHandles(): ReadonlyArray<number> {
    return [...this.drivableColliderHandles, ...this.islandBuilder.getDrivableColliderHandles()];
  }

  public getObstacleColliderHandles(): ReadonlyArray<number> {
    return [...this.obstacleColliderHandles, ...this.islandBuilder.getObstacleColliderHandles()];
  }

  public detachPhysics(): void {
    this.islandBuilder.detachPhysics();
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

  /**
   * 時間帯×天候（直交分離）および太陽・空情報を更新する。
   */
  public setEnvironment(
    timeOfDay: TimeOfDay,
    weather: WeatherCondition,
    sunDir?: THREE.Vector3,
    sunColor?: THREE.Color,
    skyHorizon?: THREE.Color,
    skyZenith?: THREE.Color,
    rainWetness?: number,
    cloudCover?: number,
  ): void {
    this.envState = {
      timeOfDay,
      weather,
      sunDir: sunDir ? sunDir.clone().normalize() : this.envState.sunDir,
      sunColor: sunColor ? sunColor.clone() : this.envState.sunColor,
      skyHorizon: skyHorizon ? skyHorizon.clone() : this.envState.skyHorizon,
      skyZenith: skyZenith ? skyZenith.clone() : this.envState.skyZenith,
      rainWetness: rainWetness ?? (weather === "rain" ? 1.0 : 0.0),
      cloudCover: cloudCover ?? (weather === "rain" ? 0.92 : weather === "cloudy" ? 0.75 : 0.18),
    };
    this.applyEnvironmentVisuals();
  }

  private applyEnvironmentVisuals(): void {
    const isNight = this.envState.timeOfDay === "night";
    const isSunset = this.envState.timeOfDay === "sunset";
    const isLowLight = isNight || isSunset || this.envState.weather !== "clear";
    const lampIntensity = isNight ? 3.8 : isSunset ? 1.6 : isLowLight ? 0.85 : 0.05;

    for (const mat of this.lampLensMaterials) {
      mat.emissiveIntensity = lampIntensity;
    }
    if (this.seaCandleBeaconMat) {
      this.seaCandleBeaconMat.emissiveIntensity = isNight ? 4.8 : isSunset ? 3.2 : 0.8;
    }
    if (this.seaCandleBeaconHaloMat) {
      this.seaCandleBeaconHaloMat.opacity = isNight ? 0.34 : isSunset ? 0.2 : 0.0;
    }
    if (this.islandTownLightsMat) {
      this.islandTownLightsMat.emissiveIntensity = isNight ? 2.4 : isSunset ? 1.4 : 0.08;
    }
    this.islandBuilder.setEnvironment(
      this.envState.timeOfDay,
      this.envState.weather,
      this.envState.sunDir,
      this.envState.sunColor,
    );
    const isRain = this.envState.weather === "rain";
    const nightFactor = isNight ? 1.0 : isSunset ? 0.35 : 0.0;
    syncVegetationWindUniformBundle(this.foliageWindUniforms, {
      time: this.foliageWindUniforms.uTime.value,
      windSpeed: isRain ? 2.4 : 1.75,
      windStrength: isRain ? 0.36 : 0.24,
      sunDirection: this.envState.sunDir,
      sunColor: this.envState.sunColor,
      nightFactor,
    });
  }

  public setGraphicsQuality(quality: GraphicsQuality): void {
    this.quality = quality;
    const msaaSamples = getGraphicsQualityPreset(quality).msaaSamples;
    for (let i = 0; i < this.ownedMaterials.length; i += 1) {
      syncFoliageCutoutAlphaToCoverage(this.ownedMaterials[i]!, msaaSamples);
    }
    this.islandBuilder.setGraphicsQuality(quality);
  }

  public setMuted(muted: boolean): void {
    this.crossingController.setMuted(muted);
  }

  public update(dt: number, elapsedSec: number, cameraWorldPos: THREE.Vector3): void {
    if (this.disposed) {
      return;
    }
    // 海面シェーダー更新
    this.oceanMaterial.update(
      elapsedSec,
      this.envState.sunDir,
      this.envState.sunColor,
      this.envState.skyHorizon,
      this.envState.skyZenith,
      this.envState.rainWetness,
      this.envState.timeOfDay,
      this.envState.cloudCover ?? 0.18,
    );
    this.foliageWindUniforms.uTime.value = elapsedSec;

    // 踏切中心とカメラの距離でベル音減衰
    this.scratchVec.set(ENOSHIMA_CROSSING_LOCAL.x, CROSSING_ROAD_Y, ENOSHIMA_CROSSING_LOCAL.z);
    const distToCrossing = cameraWorldPos.distanceTo(this.scratchVec);
    this.updateCrossingRig(elapsedSec, distToCrossing);

    // シーキャンドル灯台のゆるやかな明滅パルス
    if (this.seaCandleBeaconMat && this.envState.timeOfDay !== "day") {
      const base = this.envState.timeOfDay === "night" ? 4.8 : 3.2;
      this.seaCandleBeaconMat.emissiveIntensity = base * (0.85 + 0.15 * Math.sin(elapsedSec * 1.4));
    }

    // 江の島全域ランドマーク（ヨット係留揺れ・灯台明滅）
    this.islandBuilder.update(elapsedSec);

    // 国道134号 NPC 車両の循環走行
    const safeDt = Math.max(0, Math.min(0.1, dt));
    for (const car of this.npcCars) {
      car.xRel += car.dirSign * car.speedMps * safeDt;
      if (car.dirSign === 1 && car.xRel > 280) {
        car.xRel = -230;
      } else if (car.dirSign === -1 && car.xRel < -230) {
        car.xRel = 280;
      }
      car.group.position.set(car.xRel, ROUTE134_ROAD_Y, car.laneZ);
    }
  }

  private updateCrossingRig(elapsedSec: number, distToCrossing: number): void {
    const snap = this.crossingController.update(elapsedSec, distToCrossing);

    for (const rig of this.warningRigs) {
      if (rig.lampLeftMat) {
        rig.lampLeftMat.emissiveIntensity = snap.flashLeftEmissive;
      }
      if (rig.lampRightMat) {
        rig.lampRightMat.emissiveIntensity = snap.flashRightEmissive;
      }
      if (rig.arrowLeftMat) {
        rig.arrowLeftMat.emissiveIntensity = snap.arrowWestActive ? 3.2 : 0.0;
      }
      if (rig.arrowRightMat) {
        rig.arrowRightMat.emissiveIntensity = snap.arrowEastActive ? 3.2 : 0.0;
      }
    }

    for (const gate of this.gateArms) {
      // 0 = 全開鉛直、π/2 = 水平閉鎖
      const openAngle = Math.PI * 0.5 - snap.gateAngleRad;
      gate.pivot.rotation.z = openAngle * gate.sideSign;
    }

    if (this.trainRig) {
      const rig = this.trainRig;
      rig.root.visible = snap.trainVisible;
      const pose = this.crossingController.sampleTrackPose(snap.trainOffsetM);
      rig.root.position.set(pose.x, pose.y, pose.z);
      rig.root.rotation.y = pose.yawRad + rig.forwardOffsetYaw;

      const isDark =
        this.envState.timeOfDay === "night" ||
        this.envState.timeOfDay === "sunset" ||
        this.envState.weather !== "clear";
      const headlightBoost = isDark ? 1.25 : 0.7;
      if (rig.headlightFrontMat) {
        rig.headlightFrontMat.emissiveIntensity =
          snap.direction === "eastbound" ? snap.trainHeadlightIntensity * headlightBoost : 0.0;
      }
      if (rig.headlightRearMat) {
        rig.headlightRearMat.emissiveIntensity =
          snap.direction === "westbound" ? snap.trainHeadlightIntensity * headlightBoost : 0.0;
      }
      if (rig.interiorLightMat) {
        rig.interiorLightMat.emissive.setHex(0xffcc7a);
        const interiorMult =
          this.envState.timeOfDay === "night"
            ? 2.4
            : this.envState.timeOfDay === "sunset"
              ? 1.5
              : 0.45;
        rig.interiorLightMat.emissiveIntensity = snap.trainInteriorLightIntensity * interiorMult;
      }
      if (rig.headlightGlowMesh && rig.headlightGlowMat) {
        const dirSign = snap.direction === "eastbound" ? 1 : -1;
        rig.headlightGlowMesh.position.z = dirSign * (ENOSHIMA_TRAIN_LENGTH_M * 0.5 + 2.6);
        rig.headlightGlowMesh.rotation.y = dirSign === 1 ? 0 : Math.PI;
        rig.headlightGlowMesh.visible = snap.trainVisible;
        rig.headlightGlowMat.opacity = this.envState.timeOfDay === "night" ? 0.075 : 0.02;
      }
    }
  }

  public dispose(): void {
    this.disposed = true;
    this.detachPhysics();
    this.islandBuilder.dispose();
    this.crossingController.dispose();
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
