import * as THREE from "three";
import { assetManager } from "../assets/assetManager";
import { createGltfLoader } from "../assets/gltfLoaderFactory";
import { logger } from "../core/logger";
import { sampleShibuyaTerrainY } from "../openData/gsiPlateauLoader";
import { getUrbanOpenData, type UrbanRailwayRecord } from "../openData/urbanOpenData";
import type { GraphicsQuality } from "../types";

export type UrbanTrainModelSource = "fallback_box" | "blender_glb";
type TrainArchetypeKey =
  | "commuterLead"
  | "commuterMid"
  | "shinkansenLead"
  | "shinkansenMid"
  | "monorailLead"
  | "monorailMid";

interface TrainArchetypeInstancedPool {
  readonly body: THREE.InstancedMesh;
  readonly stripe: THREE.InstancedMesh;
  readonly window: THREE.InstancedMesh;
  readonly roof: THREE.InstancedMesh;
  readonly bogie: THREE.InstancedMesh;
  readonly headlight?: THREE.InstancedMesh;
}

interface TrainCarGlbSlot {
  readonly archetype: TrainArchetypeKey;
  readonly instanceIndex: number;
  readonly isLeadingEnd: boolean;
  readonly isTrailingEnd: boolean;
}

export interface UrbanTransitOptions {
  /** 任意座標の地表 Y 座標 (m) を返すコールバック（渋谷盆地起伏や橋脚接地計算用） */
  readonly sampleGroundY?: (x: number, z: number) => number;
  /** 車道・交差点内部に橋脚が立たないようにするための回避コールバック */
  readonly isBlockedByRoad?: (x: number, z: number, clearanceM: number) => boolean;
  /** Node 単体テスト等向けに非同期 GLB ロードを抑止する */
  readonly deferGlbLoads?: boolean;
}

export interface UrbanTransitStats {
  readonly compiledTrackCount: number;
  readonly activeTrainCount: number;
  readonly totalCarInstances: number;
  readonly builtViaductDeckCount: number;
  readonly builtPierCount: number;
  readonly builtPortalCrossbeamCount: number;
  readonly builtBallastCount: number;
  readonly builtRailSegmentCount: number;
  readonly unsupportedFloatingTracks: number;
}

export interface TrackSupportAuditEntry {
  readonly id: string;
  readonly area: UrbanRailwayRecord["area"];
  readonly kind: UrbanRailwayRecord["kind"];
  readonly isElevated: boolean;
  readonly usesExistingViaduct: boolean;
  readonly deckSegments: number;
  readonly pierColumns: number;
  readonly ballastSegments: number;
  readonly railSegments: number;
  readonly isSupported: boolean;
}

export interface TrackSupportAuditReport {
  readonly totalTracks: number;
  readonly existingViaductTracks: number;
  readonly generatedViaductTracks: number;
  readonly groundBallastTracks: number;
  readonly unsupportedFloatingTracks: number;
  readonly maxWheelToRailGapM: number;
  readonly tracks: readonly TrackSupportAuditEntry[];
}

interface TrainLiverySpec {
  readonly bodyColor: number;
  readonly stripeColor: number;
  readonly roofColor: number;
  readonly carCount: number;
  readonly carLengthM: number;
  readonly carWidthM: number;
  readonly carHeightM: number;
  readonly cruiseSpeedMps: number;
  readonly gaugeM: number;
}

type SegmentSupportMode = "existing_viaduct" | "generated_viaduct" | "ground_ballast";

interface TrackSamplePoint {
  readonly x: number;
  readonly y: number; // レール上面 Y（車輪底面が厳密接地する標高）
  readonly z: number;
  readonly groundY: number;
  /** この点から次点への区間が既存構造物（渋谷 JR ガード・銀座線駅舎床等）の上かどうか */
  readonly onExistingStructure: boolean;
}

interface CompiledRailTrack {
  readonly id: string;
  readonly area: UrbanRailwayRecord["area"];
  readonly name: string;
  readonly kind: UrbanRailwayRecord["kind"];
  readonly isElevated: boolean;
  /** 全区間が既存高架構造上にある路線か（渋谷 JR ガード等） */
  readonly usesExistingViaduct: boolean;
  readonly samples: readonly TrackSamplePoint[];
  readonly cumLengths: readonly number[];
  readonly totalLength: number;
  readonly livery: TrainLiverySpec;
}

interface ActiveTrainAgent {
  readonly track: CompiledRailTrack;
  progressM: number;
  direction: 1 | -1;
}

const RAIL_HEIGHT_M = 0.14;
const MAX_SUBSEGMENT_LEN_M = 20.0;
const PIER_STEP_M = 24.0;

const TRAIN_LIVERIES: Readonly<Record<UrbanRailwayRecord["kind"], TrainLiverySpec>> = {
  yamanote: {
    bodyColor: 0xd8dee6,
    stripeColor: 0x80c241, // JR東日本 E235系 ウグイス緑
    roofColor: 0x8f9aa8,
    carCount: 5,
    carLengthM: 18.5,
    carWidthM: 2.95,
    // Why 2.95m: 渋谷 JR ガード架線ビーム下端 (slab + 3.17m) および首都高桁下と垂直干渉しないクリアランスを確保
    carHeightM: 2.95,
    cruiseSpeedMps: 15.5,
    gaugeM: 1.067,
  },
  ginza: {
    bodyColor: 0xf59e0b, // 東京メトロ 1000系 レモンイエロー
    stripeColor: 0xb91c1c,
    roofColor: 0x78350f,
    carCount: 4,
    carLengthM: 15.5,
    carWidthM: 2.55,
    // Why 2.95m: 渋谷駅銀座線 M字アーチ屋根の谷部 (+18.40m) の内側に屋根が綺麗に収まる高さ
    carHeightM: 2.95,
    cruiseSpeedMps: 11.5,
    gaugeM: 1.435,
  },
  shinkansen: {
    bodyColor: 0xf8fafc, // N700S ピュアホワイト＋コバルトブルー帯
    stripeColor: 0x1d4ed8,
    roofColor: 0xe2e8f0,
    carCount: 6,
    carLengthM: 22.0,
    carWidthM: 3.35,
    carHeightM: 3.55,
    cruiseSpeedMps: 21.0,
    gaugeM: 1.435,
  },
  yurikamome: {
    bodyColor: 0xf1f5f9, // 7500系 臨海ホワイト＋シーブルー
    stripeColor: 0x0ea5e9,
    roofColor: 0x94a3b8,
    carCount: 4,
    carLengthM: 12.5,
    carWidthM: 2.48,
    carHeightM: 3.2,
    cruiseSpeedMps: 13.5,
    gaugeM: 1.435,
  },
  tobu_skytree: {
    bodyColor: 0xe2e8f0,
    stripeColor: 0x2563eb,
    roofColor: 0x94a3b8,
    carCount: 5,
    carLengthM: 18.0,
    carWidthM: 2.85,
    carHeightM: 3.45,
    cruiseSpeedMps: 15.0,
    gaugeM: 1.067,
  },
  chuo: {
    bodyColor: 0xdbe2ea,
    stripeColor: 0xea580c, // 中央線 E233系 オレンジバーミリオン
    roofColor: 0x94a3b8,
    carCount: 5,
    carLengthM: 18.5,
    carWidthM: 2.95,
    carHeightM: 3.45,
    cruiseSpeedMps: 16.5,
    gaugeM: 1.067,
  },
  setagaya: {
    bodyColor: 0x22c55e, // 東急世田谷線 300系（地上専用軌道）
    stripeColor: 0xfef08a,
    roofColor: 0x64748b,
    carCount: 2,
    carLengthM: 14.0,
    carWidthM: 2.5,
    carHeightM: 3.25,
    cruiseSpeedMps: 9.0,
    gaugeM: 1.372,
  },
  jr_main: {
    bodyColor: 0xd8dee6,
    stripeColor: 0x0284c7,
    roofColor: 0x94a3b8,
    carCount: 5,
    carLengthM: 18.5,
    carWidthM: 2.95,
    carHeightM: 3.45,
    cruiseSpeedMps: 16.0,
    gaugeM: 1.067,
  },
  jr_other: {
    bodyColor: 0xd8dee6,
    stripeColor: 0x16a34a,
    roofColor: 0x94a3b8,
    carCount: 4,
    carLengthM: 17.5,
    carWidthM: 2.85,
    carHeightM: 3.4,
    cruiseSpeedMps: 14.0,
    gaugeM: 1.067,
  },
};

/**
 * 長大なポリライン区間を `maxSegLenM` 以下へ等分割する。
 * Why: 200m〜560m の粗い頂点間隔のままだと橋脚が極端に疎になり、
 * 高架橋が途中で支えを失ったように見える＆地形追従精度が落ちるため。
 */
function resamplePolyline2D(
  rawPoints: ReadonlyArray<readonly [number, number]>,
  maxSegLenM: number,
): Array<[number, number]> {
  const out: Array<[number, number]> = [];
  for (let i = 0; i < rawPoints.length; i++) {
    const cur = rawPoints[i];
    if (i === 0) {
      out.push([cur[0], cur[1]]);
      continue;
    }
    const prev = rawPoints[i - 1];
    const segLen = Math.hypot(cur[0] - prev[0], cur[1] - prev[1]);
    const isTooShort = segLen < 1.0;
    if (isTooShort) {
      continue;
    }
    const subSteps = Math.max(1, Math.ceil(segLen / maxSegLenM));
    for (let k = 1; k <= subSteps; k++) {
      const t = k / subSteps;
      out.push([prev[0] + (cur[0] - prev[0]) * t, prev[1] + (cur[1] - prev[1]) * t]);
    }
  }
  return out;
}

/**
 * `shibuyaProceduralLandmarks.ts` の `RoadInfra_ShibuyaJrGuardUnderpassGroup` と
 * 100% 同一の CatmullRomCurve3（弧長等分 72 ステップ・中心線地形標高参照）から
 * 渋谷 JR 山手線複線（内回り・外回り）を生成する。
 * スラブ上面 = sampleShibuyaTerrainY(centerX, centerZ) + 5.4 + 3.65 = terrainY + 9.05m。
 */
function buildShibuyaJrGuardTracks(): CompiledRailTrack[] {
  const jrCurve = new THREE.CatmullRomCurve3(
    [
      new THREE.Vector3(-925, 0, -120),
      new THREE.Vector3(-905, 0, 120),
      new THREE.Vector3(-895, 0, 260.2),
      new THREE.Vector3(-870, 0, 391),
      new THREE.Vector3(-855, 0, 466),
      new THREE.Vector3(-835, 0, 565),
      new THREE.Vector3(-815, 0, 680),
    ],
    false,
    "catmullrom",
    0.35,
  );
  const steps = 72;
  const livery = TRAIN_LIVERIES.yamanote;
  const tracks: CompiledRailTrack[] = [];

  for (const lateralOffset of [-2.4, 2.4]) {
    const samples: TrackSamplePoint[] = [];
    const cumLengths: number[] = [0];
    let total = 0;

    for (let i = 0; i <= steps; i++) {
      const u = i / steps;
      const pt = jrCurve.getPointAt(u);
      const tan = jrCurve.getTangentAt(u);
      const hTan = new THREE.Vector3(tan.x, 0, tan.z).normalize();
      const rightX = -hTan.z;
      const rightZ = hTan.x;
      const wx = pt.x + rightX * lateralOffset;
      const wz = pt.z + rightZ * lateralOffset;
      // Why pt.x / pt.z: RoadInfra_JrGuardTrackSlab は曲線中心線の標高で水平スラブを生成するため同一参照点を使う
      const centerlineGroundY = sampleShibuyaTerrainY(pt.x, pt.z);
      const railTopY = centerlineGroundY + 9.05 + RAIL_HEIGHT_M;
      const hasPrev = i > 0;
      if (hasPrev) {
        const prev = samples[i - 1];
        total += Math.hypot(wx - prev.x, wz - prev.z);
        cumLengths.push(total);
      }
      samples.push({
        x: wx,
        y: railTopY,
        z: wz,
        groundY: centerlineGroundY,
        onExistingStructure: true,
      });
    }

    const isInner = lateralOffset < 0;
    tracks.push({
      id: isInner ? "sig-shibuya-jr-inner" : "sig-shibuya-jr-outer",
      area: "shibuya",
      name: isInner ? "JR山手線内回り（渋谷駅ガード高架）" : "JR山手線外回り（渋谷駅ガード高架）",
      kind: "yamanote",
      isElevated: true,
      usesExistingViaduct: true,
      samples,
      cumLengths,
      totalLength: total,
      livery,
    });
  }

  return tracks;
}

/**
 * 渋谷駅・東京メトロ銀座線高架を構築する。
 * - 駅舎内 (`X <= -774`): `shibuya_stream.glb` の `ShibuyaGinzaLineStationVault` 床面
 *   (`sampleShibuyaTerrainY(-835, 315) + 15.20m`) 上へレールのみ敷設（二重桁・ガラス貫通を防止）。
 * - 東口高架延伸 (`X > -774`): 渋谷ヒカリエ北側を安全クリアしつつ宮益坂沿いに自前高架桁＋橋脚を構築。
 */
function buildShibuyaGinzaTrack(): CompiledRailTrack {
  const controlPts: ReadonlyArray<readonly [number, number]> = [
    [-892, 315],
    [-835, 315],
    [-774, 315],
    [-748, 296],
    [-700, 282],
    [-640, 268],
    [-575, 256],
  ];
  const resampled = resamplePolyline2D(controlPts, MAX_SUBSEGMENT_LEN_M);
  const ginzaVaultBaseY = sampleShibuyaTerrainY(-835.0, 315.0);
  const vaultDeckTopY = ginzaVaultBaseY + 15.2;

  const samples: TrackSamplePoint[] = [];
  const cumLengths: number[] = [0];
  let total = 0;

  for (let i = 0; i < resampled.length; i++) {
    const [x, z] = resampled[i];
    const groundY = sampleShibuyaTerrainY(x, z);
    const isInsideStationVault = x <= -773.5;
    const deckTopY = isInsideStationVault ? vaultDeckTopY : Math.max(vaultDeckTopY, groundY + 6.4);
    const railTopY = deckTopY + RAIL_HEIGHT_M;
    const hasPrev = i > 0;
    if (hasPrev) {
      const prev = samples[i - 1];
      total += Math.hypot(x - prev.x, z - prev.z);
      cumLengths.push(total);
    }
    samples.push({
      x,
      y: railTopY,
      z,
      groundY,
      onExistingStructure: isInsideStationVault,
    });
  }

  return {
    id: "sig-shibuya-ginza",
    area: "shibuya",
    name: "東京メトロ銀座線（渋谷駅M字アーチ駅舎〜宮益坂高架）",
    kind: "ginza",
    isElevated: true,
    usesExistingViaduct: false,
    samples,
    cumLengths,
    totalLength: total,
    livery: TRAIN_LIVERIES.ginza,
  };
}

/**
 * 東京駅ホーム裏（赤レンガ駅舎東側）の東海道新幹線高架＆お台場ゆりかもめ高架（自前高架橋付き）。
 */
const EXTRA_SIGNATURE_SPECS: ReadonlyArray<UrbanRailwayRecord> = [
  {
    area: "tokyo",
    name: "東海道新幹線高架（東京駅〜有楽町）",
    kind: "shinkansen",
    elevationM: 8.6,
    isElevated: true,
    points: [
      [-320, -108],
      [-120, -108],
      [80, -108],
      [280, -108],
      [480, -108],
    ],
  },
  {
    area: "odaiba",
    name: "ゆりかもめ高架（お台場海浜公園〜台場）",
    kind: "yurikamome",
    elevationM: 11.4,
    isElevated: true,
    points: [
      [3920, 2810],
      [4480, 2860],
      [5020, 2920],
      [5480, 2980],
    ],
  },
];

function compileOsmOrSpecTrack(
  record: UrbanRailwayRecord,
  id: string,
  sampleGroundY: (x: number, z: number) => number,
): CompiledRailTrack | null {
  const hasEnoughPoints = record.points.length >= 2;
  if (!hasEnoughPoints) {
    return null;
  }

  // 東急世田谷線など地上路面電車は必ず地上軌道へ強制接地させる
  const isGroundTram =
    record.kind === "setagaya" ||
    record.name.includes("世田谷") ||
    record.isElevated === false ||
    record.elevationM < 2.0;

  const resampled = resamplePolyline2D(record.points, MAX_SUBSEGMENT_LEN_M);
  const samples: TrackSamplePoint[] = [];
  const cumLengths: number[] = [0];
  let total = 0;

  for (let i = 0; i < resampled.length; i++) {
    const [x, z] = resampled[i];
    const groundY = sampleGroundY(x, z);
    const deckTopY = isGroundTram ? groundY + 0.16 : groundY + Math.max(6.2, record.elevationM);
    const railTopY = deckTopY + RAIL_HEIGHT_M;
    const hasPrev = i > 0;
    if (hasPrev) {
      const prev = samples[i - 1];
      const segLen = Math.hypot(x - prev.x, z - prev.z);
      const isDegenerate = segLen < 0.5;
      if (isDegenerate) {
        continue;
      }
      total += segLen;
      cumLengths.push(total);
    }
    samples.push({ x, y: railTopY, z, groundY, onExistingStructure: false });
  }

  const isTooShortTrack = samples.length < 2 || total < 160.0;
  if (isTooShortTrack) {
    return null;
  }
  const livery = TRAIN_LIVERIES[record.kind] ?? TRAIN_LIVERIES.jr_other;
  return {
    id,
    area: record.area,
    name: record.name,
    kind: record.kind,
    isElevated: !isGroundTram,
    usesExistingViaduct: false,
    samples,
    cumLengths,
    totalLength: total,
    livery,
  };
}

function sampleTrackAt(
  track: CompiledRailTrack,
  distanceM: number,
): { x: number; y: number; z: number; yaw: number; pitch: number } {
  const clamped = Math.max(0, Math.min(track.totalLength, distanceM));
  const cums = track.cumLengths;
  let segIdx = 0;
  for (let i = 0; i < cums.length - 1; i++) {
    const isInSegment = clamped <= cums[i + 1];
    if (isInSegment) {
      segIdx = i;
      break;
    }
    segIdx = i;
  }
  const segLen = Math.max(1e-4, cums[segIdx + 1] - cums[segIdx]);
  const t = Math.max(0, Math.min(1, (clamped - cums[segIdx]) / segLen));
  const p0 = track.samples[segIdx];
  const p1 = track.samples[segIdx + 1];
  const dx = p1.x - p0.x;
  const dy = p1.y - p0.y;
  const dz = p1.z - p0.z;
  const horiz = Math.max(1e-4, Math.hypot(dx, dz));
  return {
    x: p0.x + dx * t,
    y: p0.y + dy * t,
    z: p0.z + dz * t,
    yaw: Math.atan2(dx, dz),
    pitch: -Math.atan2(dy, horiz),
  };
}

function resolveSegmentSupportMode(
  track: CompiledRailTrack,
  p0: TrackSamplePoint,
  p1: TrackSamplePoint,
): SegmentSupportMode {
  const isOnExisting =
    track.usesExistingViaduct || (p0.onExistingStructure && p1.onExistingStructure);
  if (isOnExisting) {
    return "existing_viaduct";
  }
  return track.isElevated ? "generated_viaduct" : "ground_ballast";
}

function resolveTrainArchetype(
  kind: UrbanRailwayRecord["kind"],
  isEndCar: boolean,
): TrainArchetypeKey {
  if (kind === "shinkansen") {
    return isEndCar ? "shinkansenLead" : "shinkansenMid";
  }
  if (kind === "yurikamome") {
    return isEndCar ? "monorailLead" : "monorailMid";
  }
  return isEndCar ? "commuterLead" : "commuterMid";
}

function extractBakedRailGeometries(root: THREE.Object3D): Map<string, THREE.BufferGeometry> {
  root.updateMatrixWorld(true);
  const byName = new Map<string, THREE.BufferGeometry>();
  root.traverse((obj) => {
    const isMesh = obj instanceof THREE.Mesh && obj.geometry instanceof THREE.BufferGeometry;
    if (!isMesh) {
      return;
    }
    const geo = obj.geometry.clone();
    geo.applyMatrix4(obj.matrixWorld);
    if (!geo.getAttribute("normal")) {
      geo.computeVertexNormals();
    }
    byName.set(obj.name, geo);
  });
  return byName;
}

/**
 * 1:1 密着高架橋（桁・防音壁・スチールレール・地面接地コンクリート橋脚/跨道ラーメン橋脚）＆
 * 地上バラスト軌道を同時構築し、そのレール上面上だけを電車編成が走行する都市鉄道システム。
 *
 * Why 軌道インフラ（高架橋桁＋橋脚＋レール）を電車システム自身で 1:1 構築するか:
 * 既存の橋梁モデルが無い OSM ポリラインや座標ズレした高架上に電車だけ描画すると
 * 「何もない宙を電車が飛ぶ」視覚破綻が発生するため、全走行区間に必ず物理的に支えられた
 * 軌道スラブ・レール・接地橋脚（または地上道床）を同一ポリラインから自動生成し、宙浮きを構造的にゼロにする。
 */
export class UrbanTransitSystem {
  public readonly group = new THREE.Group();

  private readonly sampleGroundY: (x: number, z: number) => number;
  private readonly isBlockedByRoad: (x: number, z: number, clearanceM: number) => boolean;
  private readonly deferGlbLoads: boolean;

  private tracks: CompiledRailTrack[] = [];
  private trains: ActiveTrainAgent[] = [];
  private auditEntries: TrackSupportAuditEntry[] = [];
  private totalCars = 0;
  private builtViaductDeckCount = 0;
  private builtPierCount = 0;
  private builtPortalCrossbeamCount = 0;
  private builtBallastCount = 0;
  private builtRailSegmentCount = 0;
  private measuredWheelToRailGapM = 0.0;

  private bodyInst: THREE.InstancedMesh | null = null;
  private bogieInst: THREE.InstancedMesh | null = null;
  private stripeInst: THREE.InstancedMesh | null = null;
  private windowInst: THREE.InstancedMesh | null = null;
  private roofInst: THREE.InstancedMesh | null = null;
  private headLightInst: THREE.InstancedMesh | null = null;

  private bogieMat: THREE.MeshStandardMaterial | null = null;
  private bodyMat: THREE.MeshStandardMaterial | null = null;
  private stripeMat: THREE.MeshStandardMaterial | null = null;
  private windowMat: THREE.MeshStandardMaterial | null = null;
  private roofMat: THREE.MeshStandardMaterial | null = null;
  private headLightMat: THREE.MeshStandardMaterial | null = null;

  private glbGroup: THREE.Group | null = null;
  private glbPools: Partial<Record<TrainArchetypeKey, TrainArchetypeInstancedPool>> | null = null;
  private carGlbSlots: TrainCarGlbSlot[] = [];
  private modelSource: UrbanTrainModelSource = "fallback_box";
  private readonly glbGeometries: THREE.BufferGeometry[] = [];

  private readonly ownedGeometries: THREE.BufferGeometry[] = [];
  private readonly ownedMaterials: THREE.Material[] = [];

  private nightFactor = 0.0;
  private isDisposed = false;
  private readonly dummy = new THREE.Object3D();
  private readonly hiddenMatrix = new THREE.Matrix4().makeScale(0, 0, 0);

  constructor(options: UrbanTransitOptions = {}) {
    this.group.name = "UrbanTransitSystem";
    this.sampleGroundY = options.sampleGroundY ?? ((x, z) => sampleShibuyaTerrainY(x, z));
    this.isBlockedByRoad = options.isBlockedByRoad ?? (() => false);
    this.deferGlbLoads = options.deferGlbLoads ?? false;
  }

  public getModelSource(): UrbanTrainModelSource {
    return this.modelSource;
  }

  public getStats(): UrbanTransitStats {
    const audit = this.getTrackSupportAudit();
    return {
      compiledTrackCount: this.tracks.length,
      activeTrainCount: this.trains.length,
      totalCarInstances: this.totalCars,
      builtViaductDeckCount: this.builtViaductDeckCount,
      builtPierCount: this.builtPierCount,
      builtPortalCrossbeamCount: this.builtPortalCrossbeamCount,
      builtBallastCount: this.builtBallastCount,
      builtRailSegmentCount: this.builtRailSegmentCount,
      unsupportedFloatingTracks: audit.unsupportedFloatingTracks,
    };
  }

  /**
   * 全コンパイル済み軌道の支持構造（既存高架・自前高架桁＋接地橋脚・地上道床）および
   * 台車底面のレール接地誤差を実測監査する。
   */
  public getTrackSupportAudit(): TrackSupportAuditReport {
    let existingViaductTracks = 0;
    let generatedViaductTracks = 0;
    let groundBallastTracks = 0;
    let unsupportedFloatingTracks = 0;

    for (let i = 0; i < this.auditEntries.length; i++) {
      const entry = this.auditEntries[i];
      if (entry.usesExistingViaduct) {
        existingViaductTracks += 1;
      } else if (entry.isElevated) {
        generatedViaductTracks += 1;
      } else {
        groundBallastTracks += 1;
      }
      if (!entry.isSupported) {
        unsupportedFloatingTracks += 1;
      }
    }

    return {
      totalTracks: this.auditEntries.length,
      existingViaductTracks,
      generatedViaductTracks,
      groundBallastTracks,
      unsupportedFloatingTracks,
      maxWheelToRailGapM: this.measuredWheelToRailGapM,
      tracks: this.auditEntries,
    };
  }

  /**
   * テスト・診断向けにコンパイル済み軌道の先頭/中央/終端サンプル標高を返す。
   */
  public getTrackElevationSamples(): ReadonlyArray<{
    readonly id: string;
    readonly area: UrbanRailwayRecord["area"];
    readonly kind: UrbanRailwayRecord["kind"];
    readonly isElevated: boolean;
    readonly samples: readonly TrackSamplePoint[];
  }> {
    return this.tracks.map((tr) => ({
      id: tr.id,
      area: tr.area,
      kind: tr.kind,
      isElevated: tr.isElevated,
      samples: tr.samples,
    }));
  }

  public setGraphicsQuality(quality: GraphicsQuality): void {
    this.group.visible = quality !== "low";
  }

  public setNightFactor(nightFactor: number): void {
    this.nightFactor = Math.max(0, Math.min(1, nightFactor));
    if (this.windowMat) {
      this.windowMat.emissiveIntensity = THREE.MathUtils.lerp(0.18, 1.55, this.nightFactor);
    }
    if (this.headLightMat) {
      this.headLightMat.emissiveIntensity = THREE.MathUtils.lerp(0.5, 2.4, this.nightFactor);
    }
  }

  /**
   * `tokyo_urban_opendata.json` の実測 OSM 鉄道ポリラインと既存高架厳密同期路線から
   * 軌道インフラ（高架橋・橋脚・レール・地上道床）と走行編成を構築する。
   */
  public buildFromOpenData(): void {
    this.clearMeshes();

    const data = getUrbanOpenData();
    const compiled: CompiledRailTrack[] = [];

    // 1. 渋谷: 既存 JR ガードスラブ上面と 100% 一致する山手線複線＋渋谷駅銀座線高架
    compiled.push(...buildShibuyaJrGuardTracks());
    compiled.push(buildShibuyaGinzaTrack());

    // 2. 東京駅新幹線高架・お台場ゆりかもめ高架（自前高架橋＋橋脚＋レール付き）
    for (let i = 0; i < EXTRA_SIGNATURE_SPECS.length; i++) {
      const tr = compileOsmOrSpecTrack(
        EXTRA_SIGNATURE_SPECS[i],
        `sig-extra-${i}`,
        this.sampleGroundY,
      );
      if (tr) {
        compiled.push(tr);
      }
    }

    // 3. OSM 実測鉄道路線（渋谷は既存 JR ガードとの二重高架防止のため除外し、他5エリアで最長2路線を採用）
    const perAreaCount = new Map<string, number>();
    const sortedOsm = [...data.railways].sort((a, b) => b.points.length - a.points.length);
    for (let i = 0; i < sortedOsm.length; i++) {
      const rec = sortedOsm[i];
      const isShibuya = rec.area === "shibuya";
      if (isShibuya) {
        continue;
      }
      const curCount = perAreaCount.get(rec.area) ?? 0;
      const reachedAreaLimit = curCount >= 2;
      if (reachedAreaLimit) {
        continue;
      }
      const tr = compileOsmOrSpecTrack(rec, `osm-${rec.area}-${i}`, this.sampleGroundY);
      const isValidTrack = tr !== null && tr.totalLength >= 240.0;
      if (!isValidTrack) {
        continue;
      }
      compiled.push(tr);
      perAreaCount.set(rec.area, curCount + 1);
    }

    this.tracks = compiled;

    // 4. 全軌道に 1:1 密着した高架橋桁・防音壁・スチールレール・地面接地コンクリート橋脚・地上道床を構築
    this.buildTrackInfrastructureMeshes(compiled);

    // 5. 各軌道上の電車編成を配置
    this.trains = [];
    let carTotal = 0;
    for (let i = 0; i < compiled.length; i++) {
      const track = compiled[i];
      const isDoubleTrainTrack =
        track.id.startsWith("sig-extra-") || track.id === "sig-shibuya-ginza";
      if (isDoubleTrainTrack) {
        this.trains.push({ track, progressM: track.totalLength * 0.28, direction: 1 });
        this.trains.push({ track, progressM: track.totalLength * 0.72, direction: -1 });
        carTotal += track.livery.carCount * 2;
      } else {
        const direction: 1 | -1 = track.id.endsWith("-outer") ? -1 : i % 2 === 0 ? 1 : -1;
        this.trains.push({
          track,
          progressM: track.totalLength * (0.25 + ((i * 0.19) % 0.5)),
          direction,
        });
        carTotal += track.livery.carCount;
      }
    }

    this.totalCars = carTotal;
    const hasCars = carTotal > 0;
    if (!hasCars) {
      return;
    }

    // 6. 車両ジオメトリ（y = 0.0 が車輪・台車底面 = レール上面へ 1mm 誤差なく接地）
    const bogieGeo = new THREE.BoxGeometry(0.84, 0.16, 0.9);
    bogieGeo.translate(0, 0.08, 0);
    bogieGeo.computeBoundingBox();
    this.measuredWheelToRailGapM = Math.abs(bogieGeo.boundingBox?.min.y ?? 0);

    const bodyGeo = new THREE.BoxGeometry(1.0, 0.74, 0.96);
    bodyGeo.translate(0, 0.53, 0);
    const stripeGeo = new THREE.BoxGeometry(1.03, 0.13, 0.95);
    stripeGeo.translate(0, 0.42, 0);
    const windowGeo = new THREE.BoxGeometry(1.02, 0.27, 0.84);
    windowGeo.translate(0, 0.65, 0);
    const roofGeo = new THREE.BoxGeometry(0.92, 0.12, 0.94);
    roofGeo.translate(0, 0.96, 0);
    const headLightGeo = new THREE.BoxGeometry(0.76, 0.11, 1.01);
    headLightGeo.translate(0, 0.34, 0);

    this.ownedGeometries.push(bogieGeo, bodyGeo, stripeGeo, windowGeo, roofGeo, headLightGeo);

    const bogieMat = new THREE.MeshStandardMaterial({
      color: 0x1e242c,
      roughness: 0.72,
      metalness: 0.55,
      envMapIntensity: 0.45,
    });
    const bodyMat = new THREE.MeshStandardMaterial({
      color: 0xffffff,
      roughness: 0.32,
      metalness: 0.58,
      envMapIntensity: 1.2,
    });
    const stripeMat = new THREE.MeshStandardMaterial({
      color: 0xffffff,
      roughness: 0.34,
      metalness: 0.25,
      envMapIntensity: 0.9,
    });
    const windowMat = new THREE.MeshStandardMaterial({
      color: 0x1e293b,
      emissive: new THREE.Color(0xfff5dc),
      emissiveIntensity: THREE.MathUtils.lerp(0.18, 1.55, this.nightFactor),
      roughness: 0.16,
      metalness: 0.65,
      envMapIntensity: 1.55,
    });
    const roofMat = new THREE.MeshStandardMaterial({
      color: 0x94a3b8,
      roughness: 0.62,
      metalness: 0.35,
    });
    const headLightMat = new THREE.MeshStandardMaterial({
      color: 0xfffbeb,
      emissive: new THREE.Color(0xfff3c4),
      emissiveIntensity: THREE.MathUtils.lerp(0.5, 2.4, this.nightFactor),
      roughness: 0.2,
      metalness: 0.1,
    });
    this.bogieMat = bogieMat;
    this.bodyMat = bodyMat;
    this.stripeMat = stripeMat;
    this.windowMat = windowMat;
    this.roofMat = roofMat;
    this.headLightMat = headLightMat;
    this.ownedMaterials.push(bogieMat, bodyMat, stripeMat, windowMat, roofMat, headLightMat);

    this.bogieInst = new THREE.InstancedMesh(bogieGeo, bogieMat, carTotal);
    this.bodyInst = new THREE.InstancedMesh(bodyGeo, bodyMat, carTotal);
    this.stripeInst = new THREE.InstancedMesh(stripeGeo, stripeMat, carTotal);
    this.windowInst = new THREE.InstancedMesh(windowGeo, windowMat, carTotal);
    this.roofInst = new THREE.InstancedMesh(roofGeo, roofMat, carTotal);
    this.headLightInst = new THREE.InstancedMesh(headLightGeo, headLightMat, this.trains.length);

    this.bogieInst.name = "UrbanTrainsBogies";
    this.bodyInst.name = "UrbanTrainsBody";
    this.stripeInst.name = "UrbanTrainsStripe";
    this.windowInst.name = "UrbanTrainsWindows";
    this.roofInst.name = "UrbanTrainsRoof";
    this.headLightInst.name = "UrbanTrainsHeadlights";

    const allInst = [
      this.bogieInst,
      this.bodyInst,
      this.stripeInst,
      this.windowInst,
      this.roofInst,
      this.headLightInst,
    ];
    for (let i = 0; i < allInst.length; i++) {
      allInst[i].frustumCulled = false;
    }

    const colorTmp = new THREE.Color();
    let cursor = 0;
    for (let tIdx = 0; tIdx < this.trains.length; tIdx++) {
      const liv = this.trains[tIdx].track.livery;
      for (let c = 0; c < liv.carCount; c++) {
        colorTmp.setHex(liv.bodyColor);
        this.bodyInst.setColorAt(cursor, colorTmp);
        colorTmp.setHex(liv.stripeColor);
        this.stripeInst.setColorAt(cursor, colorTmp);
        colorTmp.setHex(liv.roofColor);
        this.roofInst.setColorAt(cursor, colorTmp);
        cursor += 1;
      }
    }
    if (this.bodyInst.instanceColor) this.bodyInst.instanceColor.needsUpdate = true;
    if (this.stripeInst.instanceColor) this.stripeInst.instanceColor.needsUpdate = true;
    if (this.roofInst.instanceColor) this.roofInst.instanceColor.needsUpdate = true;

    this.group.add(
      this.bogieInst,
      this.bodyInst,
      this.stripeInst,
      this.windowInst,
      this.roofInst,
      this.headLightInst,
    );

    this.update(0.016);
    logger.info(
      "transit",
      "urban_transit_built",
      "高架橋・軌道密着型の東京実路線鉄道システムを構築",
      {
        ...this.getStats(),
      },
    );

    const shouldLoadGlb = typeof window !== "undefined" && !this.deferGlbLoads;
    if (shouldLoadGlb) {
      void this.loadBlenderUrbanTrainsGlb();
    }
  }

  /**
   * Blender で 360度収束モデリングした `urban_trains.glb`（E235通勤車・N700S新幹線・ゆりかもめ7500系）を
   * 非同期ロードし、全路線の車両 InstancedMesh 群をスカルプト3Dモデルへ差し替える。
   */
  private async loadBlenderUrbanTrainsGlb(): Promise<void> {
    if (this.isDisposed || this.totalCars === 0) {
      return;
    }
    const url = assetManager.resolveAssetUrl("/models/urban_trains.glb");
    try {
      const loader = createGltfLoader({ withDraco: true });
      const gltf = await loader.loadAsync(url);
      if (this.isDisposed) {
        return;
      }
      this.applyLoadedGlbScene(gltf.scene);
    } catch (err) {
      logger.warn(
        "transit",
        "urban_transit_glb_fallback",
        "Failed to load urban_trains.glb; keeping fallback train meshes",
        {
          url,
          error: err instanceof Error ? err.message : String(err),
        },
      );
    }
  }

  /**
   * ロード済み `urban_trains.glb` シーンから 6 アーキタイプ（先頭/中間 × 通勤・新幹線・ゆりかもめ）を抽出し、
   * 路線別 InstancedMesh 群へ切り替える。
   */
  public applyLoadedGlbScene(scene: THREE.Object3D): boolean {
    const canApply =
      !this.isDisposed &&
      this.totalCars > 0 &&
      this.bogieMat !== null &&
      this.bodyMat !== null &&
      this.stripeMat !== null &&
      this.windowMat !== null &&
      this.roofMat !== null &&
      this.headLightMat !== null;
    if (!canApply) {
      return false;
    }

    const geoMap = extractBakedRailGeometries(scene);
    const prefixByKey: Readonly<
      Record<TrainArchetypeKey, { prefix: string; hasHeadlight: boolean }>
    > = {
      commuterLead: { prefix: "TrainCommuterLead", hasHeadlight: true },
      commuterMid: { prefix: "TrainCommuterMid", hasHeadlight: false },
      shinkansenLead: { prefix: "TrainShinkansenLead", hasHeadlight: true },
      shinkansenMid: { prefix: "TrainShinkansenMid", hasHeadlight: false },
      monorailLead: { prefix: "TrainMonorailLead", hasHeadlight: true },
      monorailMid: { prefix: "TrainMonorailMid", hasHeadlight: false },
    };

    const allArchetypes: readonly TrainArchetypeKey[] = [
      "commuterLead",
      "commuterMid",
      "shinkansenLead",
      "shinkansenMid",
      "monorailLead",
      "monorailMid",
    ];
    for (let i = 0; i < allArchetypes.length; i++) {
      const spec = prefixByKey[allArchetypes[i]];
      const requiredParts = spec.hasHeadlight
        ? ["Body", "Stripe", "Window", "Roof", "Bogie", "Headlight"]
        : ["Body", "Stripe", "Window", "Roof", "Bogie"];
      for (let p = 0; p < requiredParts.length; p++) {
        const meshName = `${spec.prefix}_${requiredParts[p]}`;
        if (!geoMap.has(meshName)) {
          for (const geo of geoMap.values()) {
            geo.dispose();
          }
          return false;
        }
      }
    }

    this.disposeGlbResources();

    // 各編成の各車両を先頭/中間アーキタイプへ割り当て（編成の最後尾車両も先頭車を180°反転して両端流線形化）
    const counts: Record<TrainArchetypeKey, number> = {
      commuterLead: 0,
      commuterMid: 0,
      shinkansenLead: 0,
      shinkansenMid: 0,
      monorailLead: 0,
      monorailMid: 0,
    };
    const slots: TrainCarGlbSlot[] = [];
    for (let tIdx = 0; tIdx < this.trains.length; tIdx++) {
      const tr = this.trains[tIdx].track;
      const carCount = tr.livery.carCount;
      for (let c = 0; c < carCount; c++) {
        const isLeadingEnd = c === 0;
        const isTrailingEnd = c === carCount - 1 && carCount > 1;
        const archetype = resolveTrainArchetype(tr.kind, isLeadingEnd || isTrailingEnd);
        const instanceIndex = counts[archetype];
        counts[archetype] += 1;
        slots.push({ archetype, instanceIndex, isLeadingEnd, isTrailingEnd });
      }
    }

    const glbGroup = new THREE.Group();
    glbGroup.name = "UrbanTrainsBlenderGlbGroup";
    const pools: Partial<Record<TrainArchetypeKey, TrainArchetypeInstancedPool>> = {};
    const usedGeoNames = new Set<string>();
    let maxBogieGap = 0.0;

    for (let i = 0; i < allArchetypes.length; i++) {
      const key = allArchetypes[i];
      const count = counts[key];
      if (count <= 0) {
        continue;
      }
      const spec = prefixByKey[key];
      const takeGeo = (suffix: string): THREE.BufferGeometry => {
        const name = `${spec.prefix}_${suffix}`;
        usedGeoNames.add(name);
        const geo = geoMap.get(name)!;
        this.glbGeometries.push(geo);
        return geo;
      };

      const bogieGeo = takeGeo("Bogie");
      bogieGeo.computeBoundingBox();
      const bogieGap = Math.abs(bogieGeo.boundingBox?.min.y ?? 0);
      if (bogieGap > maxBogieGap) {
        maxBogieGap = bogieGap;
      }

      const body = new THREE.InstancedMesh(takeGeo("Body"), this.bodyMat!, count);
      const stripe = new THREE.InstancedMesh(takeGeo("Stripe"), this.stripeMat!, count);
      const windowMesh = new THREE.InstancedMesh(takeGeo("Window"), this.windowMat!, count);
      const roof = new THREE.InstancedMesh(takeGeo("Roof"), this.roofMat!, count);
      const bogie = new THREE.InstancedMesh(bogieGeo, this.bogieMat!, count);
      body.name = `Glb_${spec.prefix}_Body`;
      stripe.name = `Glb_${spec.prefix}_Stripe`;
      windowMesh.name = `Glb_${spec.prefix}_Window`;
      roof.name = `Glb_${spec.prefix}_Roof`;
      bogie.name = `Glb_${spec.prefix}_Bogie`;

      const poolMeshes: THREE.InstancedMesh[] = [body, stripe, windowMesh, roof, bogie];
      let headlight: THREE.InstancedMesh | undefined;
      if (spec.hasHeadlight) {
        headlight = new THREE.InstancedMesh(takeGeo("Headlight"), this.headLightMat!, count);
        headlight.name = `Glb_${spec.prefix}_Headlight`;
        poolMeshes.push(headlight);
      }

      for (let m = 0; m < poolMeshes.length; m++) {
        poolMeshes[m].frustumCulled = false;
        poolMeshes[m].instanceMatrix.setUsage(THREE.DynamicDrawUsage);
        glbGroup.add(poolMeshes[m]);
      }

      pools[key] = { body, stripe, window: windowMesh, roof, bogie, headlight };
    }

    for (const [name, geo] of geoMap.entries()) {
      if (!usedGeoNames.has(name)) {
        geo.dispose();
      }
    }

    // 路線別の車体・帯・屋根カラーを全スロットへ反映
    const colorTmp = new THREE.Color();
    let slotCursor = 0;
    for (let tIdx = 0; tIdx < this.trains.length; tIdx++) {
      const liv = this.trains[tIdx].track.livery;
      for (let c = 0; c < liv.carCount; c++) {
        const slot = slots[slotCursor];
        const pool = pools[slot.archetype];
        if (pool) {
          colorTmp.setHex(liv.bodyColor);
          pool.body.setColorAt(slot.instanceIndex, colorTmp);
          colorTmp.setHex(liv.stripeColor);
          pool.stripe.setColorAt(slot.instanceIndex, colorTmp);
          colorTmp.setHex(liv.roofColor);
          pool.roof.setColorAt(slot.instanceIndex, colorTmp);
        }
        slotCursor += 1;
      }
    }
    for (let i = 0; i < allArchetypes.length; i++) {
      const pool = pools[allArchetypes[i]];
      if (!pool) continue;
      if (pool.body.instanceColor) pool.body.instanceColor.needsUpdate = true;
      if (pool.stripe.instanceColor) pool.stripe.instanceColor.needsUpdate = true;
      if (pool.roof.instanceColor) pool.roof.instanceColor.needsUpdate = true;
    }

    this.glbGroup = glbGroup;
    this.glbPools = pools;
    this.carGlbSlots = slots;
    this.measuredWheelToRailGapM = maxBogieGap;
    this.modelSource = "blender_glb";
    this.group.add(glbGroup);

    // フォールバックの箱車両を非表示化（グループ構成の互換性は維持）
    if (this.bogieInst) this.bogieInst.visible = false;
    if (this.bodyInst) this.bodyInst.visible = false;
    if (this.stripeInst) this.stripeInst.visible = false;
    if (this.windowInst) this.windowInst.visible = false;
    if (this.roofInst) this.roofInst.visible = false;
    if (this.headLightInst) this.headLightInst.visible = false;

    this.update(0.0);
    logger.info(
      "transit",
      "urban_transit_glb_loaded",
      "Switched urban rail fleet to Blender sculpted GLB",
      {
        archetypes: Object.keys(pools),
        totalCars: this.totalCars,
        measuredWheelToRailGapM: Number(this.measuredWheelToRailGapM.toFixed(5)),
      },
    );
    return true;
  }

  private disposeGlbResources(): void {
    if (this.glbGroup) {
      this.glbGroup.removeFromParent();
      this.glbGroup = null;
    }
    for (let i = 0; i < this.glbGeometries.length; i++) {
      this.glbGeometries[i].dispose();
    }
    this.glbGeometries.length = 0;
    this.glbPools = null;
    this.carGlbSlots = [];
    this.modelSource = "fallback_box";
  }

  /**
   * コンパイル済み全軌道に沿って、高架桁・左右防音パラペット壁・2本スチールレール・
   * 地面接地コンクリート橋脚（車道跨ぎ門型ラーメン橋脚フォールバック付き）・地上バラスト道床を
   * InstancedMesh バッチで構築し、路線ごとの支持監査レコードを生成する。
   */
  private buildTrackInfrastructureMeshes(tracks: readonly CompiledRailTrack[]): void {
    const deckMatrices: THREE.Matrix4[] = [];
    const parapetMatrices: THREE.Matrix4[] = [];
    const railMatrices: THREE.Matrix4[] = [];
    const ballastMatrices: THREE.Matrix4[] = [];
    const pierMatrices: THREE.Matrix4[] = [];
    const crossbeamMatrices: THREE.Matrix4[] = [];
    const auditList: TrackSupportAuditEntry[] = [];

    const tmpObj = new THREE.Object3D();

    const tryPlacePierAt = (
      cx: number,
      cz: number,
      deckTopY: number,
      girderH: number,
      yaw: number,
      rightX: number,
      rightZ: number,
      groundY: number,
    ): number => {
      const pierTopY = deckTopY - girderH + 0.15;
      const isCenterOnRoad = this.isBlockedByRoad(cx, cz, 2.4);
      if (!isCenterOnRoad) {
        const pierBottomY = groundY - 1.5;
        const pierH = pierTopY - pierBottomY;
        const isTallEnough = pierH > 1.2;
        if (!isTallEnough) {
          return 0;
        }
        tmpObj.position.set(cx, pierBottomY + pierH * 0.5, cz);
        tmpObj.rotation.set(0, yaw, 0, "YXZ");
        tmpObj.scale.set(1.35, pierH, 1.35);
        tmpObj.updateMatrix();
        pierMatrices.push(tmpObj.matrix.clone());
        return 1;
      }

      // 車道直上では歩道外側へ跨ぐ門型ラーメン橋脚（横梁＋左右柱2本）を探索して配置する
      const straddleDistances = [5.4, 8.2, 11.4, 15.0];
      for (let dIdx = 0; dIdx < straddleDistances.length; dIdx++) {
        const sideDist = straddleDistances[dIdx];
        const lx = cx - rightX * sideDist;
        const lz = cz - rightZ * sideDist;
        const rx = cx + rightX * sideDist;
        const rz = cz + rightZ * sideDist;
        const areBothSidesClear =
          !this.isBlockedByRoad(lx, lz, 1.8) && !this.isBlockedByRoad(rx, rz, 1.8);
        if (!areBothSidesClear) {
          continue;
        }

        const beamH = 1.15;
        const beamCenterY = deckTopY - girderH - beamH * 0.4;
        const beamSpan = sideDist * 2.0 + 1.6;
        tmpObj.position.set(cx, beamCenterY, cz);
        tmpObj.rotation.set(0, yaw, 0, "YXZ");
        tmpObj.scale.set(beamSpan, beamH, 1.45);
        tmpObj.updateMatrix();
        crossbeamMatrices.push(tmpObj.matrix.clone());

        let placedCols = 0;
        const colTopY = beamCenterY - beamH * 0.35;
        const sideCoords: ReadonlyArray<readonly [number, number]> = [
          [lx, lz],
          [rx, rz],
        ];
        for (let sIdx = 0; sIdx < sideCoords.length; sIdx++) {
          const [px, pz] = sideCoords[sIdx];
          const colGroundY = this.sampleGroundY(px, pz);
          const colBottomY = colGroundY - 1.5;
          const colH = colTopY - colBottomY;
          const isValidCol = colH > 1.0;
          if (!isValidCol) {
            continue;
          }
          tmpObj.position.set(px, colBottomY + colH * 0.5, pz);
          tmpObj.rotation.set(0, yaw, 0, "YXZ");
          tmpObj.scale.set(1.25, colH, 1.25);
          tmpObj.updateMatrix();
          pierMatrices.push(tmpObj.matrix.clone());
          placedCols += 1;
        }
        return placedCols;
      }

      return 0;
    };

    for (let t = 0; t < tracks.length; t++) {
      const tr = tracks[t];
      const deckWidth = tr.livery.carWidthM + 1.9;
      const halfGauge = tr.livery.gaugeM * 0.5;
      let distSincePier = PIER_STEP_M; // 最初の高架区間から直ちに橋脚を設置する
      let trackDecks = 0;
      let trackPiers = 0;
      let trackBallasts = 0;
      let trackRails = 0;
      let hasGeneratedViaductSegs = false;
      let hasGroundBallastSegs = false;
      let lastElevatedPose: {
        x: number;
        z: number;
        deckTopY: number;
        girderH: number;
        yaw: number;
        rightX: number;
        rightZ: number;
        groundY: number;
      } | null = null;

      for (let s = 0; s < tr.samples.length - 1; s++) {
        const p0 = tr.samples[s];
        const p1 = tr.samples[s + 1];
        const dx = p1.x - p0.x;
        const dy = p1.y - p0.y;
        const dz = p1.z - p0.z;
        const horiz = Math.hypot(dx, dz);
        const isTinySeg = horiz < 0.5;
        if (isTinySeg) {
          continue;
        }
        const segLen = Math.hypot(horiz, dy);
        const midX = (p0.x + p1.x) * 0.5;
        const midY = (p0.y + p1.y) * 0.5;
        const midZ = (p0.z + p1.z) * 0.5;
        const yaw = Math.atan2(dx, dz);
        const pitch = -Math.atan2(dy, horiz);
        const rightX = Math.cos(yaw);
        const rightZ = -Math.sin(yaw);

        // 1. 2本スチールレール（全路線・既存高架上も含め必ず敷設）
        for (const side of [-1, 1]) {
          tmpObj.position.set(
            midX + rightX * (side * halfGauge),
            midY - RAIL_HEIGHT_M * 0.5,
            midZ + rightZ * (side * halfGauge),
          );
          tmpObj.rotation.set(pitch, yaw, 0, "YXZ");
          tmpObj.scale.set(0.11, RAIL_HEIGHT_M, segLen + 0.2);
          tmpObj.updateMatrix();
          railMatrices.push(tmpObj.matrix.clone());
          trackRails += 1;
        }

        const supportMode = resolveSegmentSupportMode(tr, p0, p1);
        const isExistingViaductSeg = supportMode === "existing_viaduct";
        if (isExistingViaductSeg) {
          continue;
        }

        const deckTopY = midY - RAIL_HEIGHT_M;
        const isGeneratedViaductSeg = supportMode === "generated_viaduct";
        if (isGeneratedViaductSeg) {
          hasGeneratedViaductSegs = true;
          const girderH = 1.4;
          // 2. コンクリート/鋼製高架桁（上面 = deckTopY、厚み 1.4m）
          tmpObj.position.set(midX, deckTopY - girderH * 0.5, midZ);
          tmpObj.rotation.set(pitch, yaw, 0, "YXZ");
          tmpObj.scale.set(deckWidth, girderH, segLen + 0.45);
          tmpObj.updateMatrix();
          deckMatrices.push(tmpObj.matrix.clone());
          trackDecks += 1;

          // 3. 左右コンクリート防音パラペット壁（高さ 1.05m）
          for (const side of [-1, 1]) {
            tmpObj.position.set(
              midX + rightX * (side * (deckWidth * 0.5 - 0.14)),
              deckTopY + 0.45,
              midZ + rightZ * (side * (deckWidth * 0.5 - 0.14)),
            );
            tmpObj.rotation.set(pitch, yaw, 0, "YXZ");
            tmpObj.scale.set(0.28, 1.05, segLen + 0.35);
            tmpObj.updateMatrix();
            parapetMatrices.push(tmpObj.matrix.clone());
          }

          // 4. 地面接地コンクリート橋脚（24m 間隔・車道跨ぎラーメン橋脚対応・地中 -1.5m 根入れ）
          const gY = (p0.groundY + p1.groundY) * 0.5;
          distSincePier += horiz;
          const isPierDue = distSincePier >= PIER_STEP_M;
          if (isPierDue) {
            const placed = tryPlacePierAt(midX, midZ, deckTopY, girderH, yaw, rightX, rightZ, gY);
            if (placed > 0) {
              trackPiers += placed;
              distSincePier = 0;
            }
          }

          lastElevatedPose = {
            x: p1.x,
            z: p1.z,
            deckTopY: p1.y - RAIL_HEIGHT_M,
            girderH,
            yaw,
            rightX,
            rightZ,
            groundY: p1.groundY,
          };
        } else {
          // 5. 地上軌道（東急世田谷線等）: バラスト砕石道床（地表へ確実接地）
          hasGroundBallastSegs = true;
          const ballastH = 0.28;
          tmpObj.position.set(midX, deckTopY - ballastH * 0.5, midZ);
          tmpObj.rotation.set(pitch, yaw, 0, "YXZ");
          tmpObj.scale.set(tr.livery.carWidthM + 1.1, ballastH, segLen + 0.35);
          tmpObj.updateMatrix();
          ballastMatrices.push(tmpObj.matrix.clone());
          trackBallasts += 1;
        }
      }

      // 露出高架区間の終端部が片持ち梁で浮いて見えないよう、終端橋脚を補完
      const needsEndPier = lastElevatedPose !== null && distSincePier > 10.0;
      if (needsEndPier && lastElevatedPose) {
        const placedEnd = tryPlacePierAt(
          lastElevatedPose.x,
          lastElevatedPose.z,
          lastElevatedPose.deckTopY,
          lastElevatedPose.girderH,
          lastElevatedPose.yaw,
          lastElevatedPose.rightX,
          lastElevatedPose.rightZ,
          lastElevatedPose.groundY,
        );
        trackPiers += placedEnd;
      }

      const isSupported =
        trackRails > 0 &&
        (!hasGeneratedViaductSegs || (trackDecks > 0 && trackPiers > 0)) &&
        (!hasGroundBallastSegs || trackBallasts > 0);

      auditList.push({
        id: tr.id,
        area: tr.area,
        kind: tr.kind,
        isElevated: tr.isElevated,
        usesExistingViaduct: tr.usesExistingViaduct,
        deckSegments: trackDecks,
        pierColumns: trackPiers,
        ballastSegments: trackBallasts,
        railSegments: trackRails,
        isSupported,
      });
    }

    const addInstancedBoxes = (
      name: string,
      matrices: readonly THREE.Matrix4[],
      matParams: THREE.MeshStandardMaterialParameters,
    ): void => {
      const isEmpty = matrices.length === 0;
      if (isEmpty) {
        return;
      }
      const geo = new THREE.BoxGeometry(1, 1, 1);
      const mat = new THREE.MeshStandardMaterial(matParams);
      this.ownedGeometries.push(geo);
      this.ownedMaterials.push(mat);
      const inst = new THREE.InstancedMesh(geo, mat, matrices.length);
      inst.name = name;
      inst.castShadow = false;
      inst.receiveShadow = true;
      inst.frustumCulled = false;
      for (let i = 0; i < matrices.length; i++) {
        inst.setMatrixAt(i, matrices[i]);
      }
      inst.instanceMatrix.needsUpdate = true;
      this.group.add(inst);
    };

    addInstancedBoxes("UrbanRailViaductDeck", deckMatrices, {
      color: 0x6c737c,
      roughness: 0.84,
      metalness: 0.14,
    });
    addInstancedBoxes("UrbanRailParapets", parapetMatrices, {
      color: 0x8a919b,
      roughness: 0.82,
      metalness: 0.08,
    });
    addInstancedBoxes("UrbanRailPiers", pierMatrices, {
      color: 0x767c84,
      roughness: 0.88,
      metalness: 0.05,
    });
    addInstancedBoxes("UrbanRailPortalCrossbeams", crossbeamMatrices, {
      color: 0x6f7680,
      roughness: 0.86,
      metalness: 0.08,
    });
    addInstancedBoxes("UrbanRailBallastBed", ballastMatrices, {
      color: 0x5c5852,
      roughness: 0.95,
      metalness: 0.02,
    });
    addInstancedBoxes("UrbanRailSteelRails", railMatrices, {
      color: 0x9aa4b2,
      roughness: 0.32,
      metalness: 0.85,
    });

    this.auditEntries = auditList;
    this.builtViaductDeckCount = deckMatrices.length;
    this.builtPierCount = pierMatrices.length;
    this.builtPortalCrossbeamCount = crossbeamMatrices.length;
    this.builtBallastCount = ballastMatrices.length;
    this.builtRailSegmentCount = railMatrices.length;
  }

  /**
   * 毎フレーム全編成を軌道ポリラインに沿って進行させ、各車両をレール上面へ厳密接地させて姿勢更新する。
   * 車両が軌道終端からはみ出して宙に浮かないよう、車体半長分の内側マージン内でのみ可視化する。
   */
  public update(dt: number): void {
    const isInitialized =
      this.bogieInst !== null &&
      this.bodyInst !== null &&
      this.stripeInst !== null &&
      this.windowInst !== null &&
      this.roofInst !== null &&
      this.headLightInst !== null;
    if (!isInitialized) {
      return;
    }
    const safeDt = Math.max(0, Math.min(0.1, dt));
    let carCursor = 0;

    for (let tIdx = 0; tIdx < this.trains.length; tIdx++) {
      const train = this.trains[tIdx];
      const liv = train.track.livery;
      const halfCarLen = liv.carLengthM * 0.5;
      const trainSpanM = liv.carCount * (liv.carLengthM + 0.7);
      const wrapSpan = train.track.totalLength + trainSpanM;

      train.progressM += train.direction * liv.cruiseSpeedMps * safeDt;
      const wrappedForward = train.direction > 0 && train.progressM > wrapSpan;
      const wrappedBackward = train.direction < 0 && train.progressM < -trainSpanM;
      if (wrappedForward) {
        train.progressM -= wrapSpan;
      } else if (wrappedBackward) {
        train.progressM += wrapSpan;
      }

      for (let c = 0; c < liv.carCount; c++) {
        const carDist = train.progressM - train.direction * c * (liv.carLengthM + 0.7);
        const isFullySupportedOnTrack =
          carDist >= halfCarLen && carDist <= train.track.totalLength - halfCarLen;
        let headingYaw = 0;
        let headingPitch = 0;
        if (!isFullySupportedOnTrack) {
          this.dummy.position.set(0, -500, 0);
          this.dummy.scale.set(0.001, 0.001, 0.001);
          this.dummy.rotation.set(0, 0, 0);
        } else {
          const pose = sampleTrackAt(train.track, carDist);
          headingYaw = pose.yaw + (train.direction < 0 ? Math.PI : 0);
          headingPitch = train.direction < 0 ? -pose.pitch : pose.pitch;
          this.dummy.position.set(pose.x, pose.y, pose.z);
          this.dummy.rotation.set(headingPitch, headingYaw, 0, "YXZ");
          this.dummy.scale.set(liv.carWidthM, liv.carHeightM, liv.carLengthM);
        }
        this.dummy.updateMatrix();

        if (this.glbPools && carCursor < this.carGlbSlots.length) {
          const slot = this.carGlbSlots[carCursor];
          const pool = this.glbPools[slot.archetype];
          if (pool) {
            // 最後尾の先頭車は 180° 反転して新幹線・通勤電車の両端に流線形先頭顔/ノーズを配置する
            if (isFullySupportedOnTrack && slot.isTrailingEnd) {
              this.dummy.rotation.set(-headingPitch, headingYaw + Math.PI, 0, "YXZ");
              this.dummy.updateMatrix();
            }
            const mat = isFullySupportedOnTrack ? this.dummy.matrix : this.hiddenMatrix;
            pool.bogie.setMatrixAt(slot.instanceIndex, mat);
            pool.body.setMatrixAt(slot.instanceIndex, mat);
            pool.stripe.setMatrixAt(slot.instanceIndex, mat);
            pool.window.setMatrixAt(slot.instanceIndex, mat);
            pool.roof.setMatrixAt(slot.instanceIndex, mat);
            if (pool.headlight) {
              pool.headlight.setMatrixAt(
                slot.instanceIndex,
                isFullySupportedOnTrack && slot.isLeadingEnd ? mat : this.hiddenMatrix,
              );
            }
          }
        } else {
          this.bogieInst!.setMatrixAt(carCursor, this.dummy.matrix);
          this.bodyInst!.setMatrixAt(carCursor, this.dummy.matrix);
          this.stripeInst!.setMatrixAt(carCursor, this.dummy.matrix);
          this.windowInst!.setMatrixAt(carCursor, this.dummy.matrix);
          this.roofInst!.setMatrixAt(carCursor, this.dummy.matrix);
          const isLeadCar = c === 0;
          if (isLeadCar) {
            this.headLightInst!.setMatrixAt(tIdx, this.dummy.matrix);
          }
        }
        carCursor += 1;
      }
    }

    if (this.glbPools) {
      const poolList = Object.values(this.glbPools);
      for (let i = 0; i < poolList.length; i++) {
        const pool = poolList[i];
        if (!pool) continue;
        pool.bogie.instanceMatrix.needsUpdate = true;
        pool.body.instanceMatrix.needsUpdate = true;
        pool.stripe.instanceMatrix.needsUpdate = true;
        pool.window.instanceMatrix.needsUpdate = true;
        pool.roof.instanceMatrix.needsUpdate = true;
        if (pool.headlight) {
          pool.headlight.instanceMatrix.needsUpdate = true;
        }
      }
    } else {
      this.bogieInst!.instanceMatrix.needsUpdate = true;
      this.bodyInst!.instanceMatrix.needsUpdate = true;
      this.stripeInst!.instanceMatrix.needsUpdate = true;
      this.windowInst!.instanceMatrix.needsUpdate = true;
      this.roofInst!.instanceMatrix.needsUpdate = true;
      this.headLightInst!.instanceMatrix.needsUpdate = true;
    }
  }

  private clearMeshes(): void {
    this.disposeGlbResources();
    this.group.clear();
    for (let i = 0; i < this.ownedGeometries.length; i++) {
      this.ownedGeometries[i].dispose();
    }
    for (let i = 0; i < this.ownedMaterials.length; i++) {
      this.ownedMaterials[i].dispose();
    }
    this.ownedGeometries.length = 0;
    this.ownedMaterials.length = 0;
    this.bogieInst = null;
    this.bodyInst = null;
    this.stripeInst = null;
    this.windowInst = null;
    this.roofInst = null;
    this.headLightInst = null;
    this.bogieMat = null;
    this.bodyMat = null;
    this.stripeMat = null;
    this.windowMat = null;
    this.roofMat = null;
    this.headLightMat = null;
    this.auditEntries = [];
    this.builtViaductDeckCount = 0;
    this.builtPierCount = 0;
    this.builtPortalCrossbeamCount = 0;
    this.builtBallastCount = 0;
    this.builtRailSegmentCount = 0;
    this.measuredWheelToRailGapM = 0.0;
  }

  public dispose(): void {
    this.isDisposed = true;
    this.clearMeshes();
    this.tracks = [];
    this.trains = [];
    this.totalCars = 0;
  }
}
