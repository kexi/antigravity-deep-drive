import * as THREE from "three";
import { logger } from "../core/logger";
import { getUrbanOpenData, type UrbanRailwayRecord } from "../openData/urbanOpenData";
import type { GraphicsQuality } from "../types";

export interface UrbanTransitStats {
  readonly compiledTrackCount: number;
  readonly activeTrainCount: number;
  readonly totalCarInstances: number;
}

interface CompiledRailTrack {
  readonly id: string;
  readonly area: UrbanRailwayRecord["area"];
  readonly name: string;
  readonly kind: UrbanRailwayRecord["kind"];
  readonly elevationM: number;
  readonly points: ReadonlyArray<readonly [number, number]>;
  readonly cumLengths: readonly number[];
  readonly totalLength: number;
  readonly livery: TrainLiverySpec;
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
}

interface ActiveTrainAgent {
  readonly track: CompiledRailTrack;
  progressM: number;
  direction: 1 | -1;
}

const TRAIN_LIVERIES: Readonly<Record<UrbanRailwayRecord["kind"], TrainLiverySpec>> = {
  yamanote: {
    bodyColor: 0xd8dee6,
    stripeColor: 0x80c241, // JR東日本 E235系 ウグイス緑
    roofColor: 0x8f9aa8,
    carCount: 5,
    carLengthM: 18.5,
    carWidthM: 2.95,
    carHeightM: 3.6,
    cruiseSpeedMps: 15.5,
  },
  ginza: {
    bodyColor: 0xf59e0b, // 東京メトロ 1000系 レモンイエロー
    stripeColor: 0xb91c1c,
    roofColor: 0x78350f,
    carCount: 4,
    carLengthM: 15.5,
    carWidthM: 2.55,
    carHeightM: 3.35,
    cruiseSpeedMps: 12.0,
  },
  shinkansen: {
    bodyColor: 0xf8fafc, // N700S ピュアホワイト＋コバルトブルー帯
    stripeColor: 0x1d4ed8,
    roofColor: 0xe2e8f0,
    carCount: 6,
    carLengthM: 22.0,
    carWidthM: 3.35,
    carHeightM: 3.65,
    cruiseSpeedMps: 21.0,
  },
  yurikamome: {
    bodyColor: 0xf1f5f9, // 7500系 臨海ホワイト＋シーブルー
    stripeColor: 0x0ea5e9,
    roofColor: 0x94a3b8,
    carCount: 4,
    carLengthM: 12.5,
    carWidthM: 2.48,
    carHeightM: 3.25,
    cruiseSpeedMps: 13.5,
  },
  tobu_skytree: {
    bodyColor: 0xe2e8f0,
    stripeColor: 0x2563eb,
    roofColor: 0x94a3b8,
    carCount: 5,
    carLengthM: 18.0,
    carWidthM: 2.85,
    carHeightM: 3.55,
    cruiseSpeedMps: 15.0,
  },
  chuo: {
    bodyColor: 0xdbe2ea,
    stripeColor: 0xea580c, // 中央線 E233系 オレンジバーミリオン
    roofColor: 0x94a3b8,
    carCount: 5,
    carLengthM: 18.5,
    carWidthM: 2.95,
    carHeightM: 3.6,
    cruiseSpeedMps: 16.5,
  },
  setagaya: {
    bodyColor: 0x22c55e, // 東急世田谷線 300系
    stripeColor: 0xfef08a,
    roofColor: 0x64748b,
    carCount: 2,
    carLengthM: 14.0,
    carWidthM: 2.5,
    carHeightM: 3.3,
    cruiseSpeedMps: 9.5,
  },
  jr_main: {
    bodyColor: 0xd8dee6,
    stripeColor: 0x0284c7, // 京浜東北・埼京系ブルー/グリーン
    roofColor: 0x94a3b8,
    carCount: 5,
    carLengthM: 18.5,
    carWidthM: 2.95,
    carHeightM: 3.6,
    cruiseSpeedMps: 16.0,
  },
  jr_other: {
    bodyColor: 0xd8dee6,
    stripeColor: 0x16a34a,
    roofColor: 0x94a3b8,
    carCount: 4,
    carLengthM: 17.5,
    carWidthM: 2.85,
    carHeightM: 3.5,
    cruiseSpeedMps: 14.0,
  },
};

/**
 * 既存ランドマーク高架と厳密一致する象徴的フォールバック軌道（渋谷JRガード・銀座線高架・東京駅新幹線・お台場ゆりかもめ）。
 */
const SIGNATURE_RAIL_TRACKS: ReadonlyArray<UrbanRailwayRecord> = [
  {
    area: "shibuya",
    name: "JR山手線（渋谷駅ガード高架）",
    kind: "yamanote",
    elevationM: 7.5,
    isElevated: true,
    points: [
      [-862, -260],
      [-828, 120],
      [-810, 340],
      [-795, 560],
      [-775, 860],
    ],
  },
  {
    area: "shibuya",
    name: "東京メトロ銀座線（渋谷駅上空高架）",
    kind: "ginza",
    elevationM: 12.2,
    isElevated: true,
    points: [
      [-920, 315],
      [-815, 312],
      [-715, 290],
      [-580, 240],
    ],
  },
  {
    area: "tokyo",
    name: "東海道新幹線・JR高架（東京駅〜有楽町）",
    kind: "shinkansen",
    elevationM: 8.6,
    isElevated: true,
    points: [
      [-260, -82],
      [0, -82],
      [260, -82],
      [520, -82],
    ],
  },
  {
    area: "odaiba",
    name: "ゆりかもめ（レインボーブリッジ〜お台場海浜公園）",
    kind: "yurikamome",
    elevationM: 12.0,
    isElevated: true,
    points: [
      [3920, 2810],
      [4480, 2860],
      [5020, 2920],
      [5480, 2980],
    ],
  },
];

function compileTrack(record: UrbanRailwayRecord, id: string): CompiledRailTrack | null {
  if (record.points.length < 2) {
    return null;
  }
  const cumLengths: number[] = [0];
  let total = 0;
  for (let i = 1; i < record.points.length; i++) {
    const dx = record.points[i][0] - record.points[i - 1][0];
    const dz = record.points[i][1] - record.points[i - 1][1];
    total += Math.hypot(dx, dz);
    cumLengths.push(total);
  }
  if (total < 140.0) {
    return null;
  }
  const livery = TRAIN_LIVERIES[record.kind] ?? TRAIN_LIVERIES.jr_other;
  return {
    id,
    area: record.area,
    name: record.name,
    kind: record.kind,
    elevationM: record.elevationM,
    points: record.points,
    cumLengths,
    totalLength: total,
    livery,
  };
}

function sampleTrackAt(
  track: CompiledRailTrack,
  distanceM: number,
): { x: number; y: number; z: number; yaw: number } {
  const clamped = Math.max(0, Math.min(track.totalLength, distanceM));
  const cums = track.cumLengths;
  let segIdx = 0;
  for (let i = 0; i < cums.length - 1; i++) {
    if (clamped <= cums[i + 1]) {
      segIdx = i;
      break;
    }
    segIdx = i;
  }
  const segLen = Math.max(1e-4, cums[segIdx + 1] - cums[segIdx]);
  const t = Math.max(0, Math.min(1, (clamped - cums[segIdx]) / segLen));
  const p0 = track.points[segIdx];
  const p1 = track.points[segIdx + 1];
  const x = p0[0] + (p1[0] - p0[0]) * t;
  const z = p0[1] + (p1[1] - p0[1]) * t;
  const yaw = Math.atan2(p1[0] - p0[0], p1[1] - p0[1]);
  return { x, y: track.elevationM, z, yaw };
}

/**
 * 実測 OSM 鉄道ポリライン・東京象徴高架路線を走行する都市鉄道アニメーションシステム (`UrbanTransitSystem`)。
 *
 * JR 山手線 (E235系)・東京メトロ銀座線 (1000系)・東海道新幹線 (N700S)・ゆりかもめ (7500系)・
 * 東武スカイツリーライン・中央線等の複数両編成を GPU InstancedMesh で描画し、
 * 昼夜の客室窓発光・ヘッドライト・テールライトと連動させる。
 */
export class UrbanTransitSystem {
  public readonly group = new THREE.Group();

  private tracks: CompiledRailTrack[] = [];
  private trains: ActiveTrainAgent[] = [];
  private totalCars = 0;

  private bodyInst: THREE.InstancedMesh | null = null;
  private stripeInst: THREE.InstancedMesh | null = null;
  private windowInst: THREE.InstancedMesh | null = null;
  private roofInst: THREE.InstancedMesh | null = null;
  private headLightInst: THREE.InstancedMesh | null = null;

  private windowMat: THREE.MeshStandardMaterial | null = null;
  private headLightMat: THREE.MeshStandardMaterial | null = null;
  private readonly ownedGeometries: THREE.BufferGeometry[] = [];
  private readonly ownedMaterials: THREE.Material[] = [];

  private nightFactor = 0.0;
  private readonly dummy = new THREE.Object3D();

  constructor() {
    this.group.name = "UrbanTransitSystem";
  }

  public getStats(): UrbanTransitStats {
    return {
      compiledTrackCount: this.tracks.length,
      activeTrainCount: this.trains.length,
      totalCarInstances: this.totalCars,
    };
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
   * `tokyo_urban_opendata.json` の実測 OSM 鉄道ポリラインと象徴路線から走行編成を構築する。
   */
  public buildFromOpenData(): void {
    this.clearMeshes();

    const data = getUrbanOpenData();
    const compiled: CompiledRailTrack[] = [];
    const perAreaCount = new Map<string, number>();

    // 1. 象徴路線（渋谷山手線・銀座線・東京駅新幹線・お台場ゆりかもめ）を優先登録
    for (let i = 0; i < SIGNATURE_RAIL_TRACKS.length; i++) {
      const tr = compileTrack(SIGNATURE_RAIL_TRACKS[i], `sig-${i}`);
      if (tr) {
        compiled.push(tr);
      }
    }

    // 2. OSM 実測鉄道路線から長い主要線を各エリア最大 3 本追加（過密な側線・短い断片を除外）
    const sortedOsm = [...data.railways].sort((a, b) => b.points.length - a.points.length);
    for (let i = 0; i < sortedOsm.length; i++) {
      const rec = sortedOsm[i];
      const curCount = perAreaCount.get(rec.area) ?? 0;
      if (curCount >= 3) {
        continue;
      }
      const tr = compileTrack(rec, `osm-${rec.area}-${i}`);
      if (!tr || tr.totalLength < 220.0) {
        continue;
      }
      compiled.push(tr);
      perAreaCount.set(rec.area, curCount + 1);
    }

    this.tracks = compiled;
    this.trains = [];
    let carTotal = 0;

    for (let i = 0; i < compiled.length; i++) {
      const track = compiled[i];
      const isSignatureTrack = track.id.startsWith("sig-");
      if (isSignatureTrack) {
        // 象徴路線（山手線・銀座線・東海道新幹線・ゆりかもめ）は上下 2 編成で高頻度すれ違いを演出
        this.trains.push({
          track,
          progressM: track.totalLength * 0.25,
          direction: 1,
        });
        this.trains.push({
          track,
          progressM: track.totalLength * 0.78,
          direction: -1,
        });
        carTotal += track.livery.carCount * 2;
      } else {
        const direction: 1 | -1 = i % 2 === 0 ? 1 : -1;
        const startProgress = track.totalLength * ((i * 0.37) % 1.0);
        this.trains.push({
          track,
          progressM: startProgress,
          direction,
        });
        carTotal += track.livery.carCount;
      }
    }

    this.totalCars = carTotal;
    if (carTotal === 0) {
      return;
    }

    // 単位車両ジオメトリ（幅1×高1×長1、各インスタンスで実寸スケール）
    const bodyGeo = new THREE.BoxGeometry(1.0, 0.86, 0.96);
    bodyGeo.translate(0, 0.56, 0);
    const stripeGeo = new THREE.BoxGeometry(1.03, 0.14, 0.95);
    stripeGeo.translate(0, 0.42, 0);
    const windowGeo = new THREE.BoxGeometry(1.02, 0.3, 0.84);
    windowGeo.translate(0, 0.66, 0);
    const roofGeo = new THREE.BoxGeometry(0.92, 0.14, 0.94);
    roofGeo.translate(0, 1.02, 0);
    const headLightGeo = new THREE.BoxGeometry(0.76, 0.12, 1.01);
    headLightGeo.translate(0, 0.38, 0);

    this.ownedGeometries.push(bodyGeo, stripeGeo, windowGeo, roofGeo, headLightGeo);

    const bodyMat = new THREE.MeshStandardMaterial({
      color: 0xffffff,
      roughness: 0.32,
      metalness: 0.58,
    });
    const stripeMat = new THREE.MeshStandardMaterial({
      color: 0xffffff,
      roughness: 0.34,
      metalness: 0.25,
    });
    const windowMat = new THREE.MeshStandardMaterial({
      color: 0x1e293b,
      emissive: new THREE.Color(0xfff5dc),
      emissiveIntensity: THREE.MathUtils.lerp(0.18, 1.55, this.nightFactor),
      roughness: 0.16,
      metalness: 0.65,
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
    this.windowMat = windowMat;
    this.headLightMat = headLightMat;
    this.ownedMaterials.push(bodyMat, stripeMat, windowMat, roofMat, headLightMat);

    this.bodyInst = new THREE.InstancedMesh(bodyGeo, bodyMat, carTotal);
    this.stripeInst = new THREE.InstancedMesh(stripeGeo, stripeMat, carTotal);
    this.windowInst = new THREE.InstancedMesh(windowGeo, windowMat, carTotal);
    this.roofInst = new THREE.InstancedMesh(roofGeo, roofMat, carTotal);
    this.headLightInst = new THREE.InstancedMesh(headLightGeo, headLightMat, this.trains.length);

    this.bodyInst.name = "UrbanTrainsBody";
    this.stripeInst.name = "UrbanTrainsStripe";
    this.windowInst.name = "UrbanTrainsWindows";
    this.roofInst.name = "UrbanTrainsRoof";
    this.headLightInst.name = "UrbanTrainsHeadlights";

    this.bodyInst.frustumCulled = false;
    this.stripeInst.frustumCulled = false;
    this.windowInst.frustumCulled = false;
    this.roofInst.frustumCulled = false;
    this.headLightInst.frustumCulled = false;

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
      this.bodyInst,
      this.stripeInst,
      this.windowInst,
      this.roofInst,
      this.headLightInst,
    );

    this.update(0.016);
    logger.info("transit", "urban_transit_built", "東京実路線鉄道アニメーションシステムを構築", {
      compiledTrackCount: this.tracks.length,
      activeTrainCount: this.trains.length,
      totalCarInstances: this.totalCars,
    });
  }

  /**
   * 毎フレーム全編成を軌道ポリラインに沿って進行させ、各車両の 3D 姿勢を更新する。
   */
  public update(dt: number): void {
    if (
      !this.bodyInst ||
      !this.stripeInst ||
      !this.windowInst ||
      !this.roofInst ||
      !this.headLightInst
    ) {
      return;
    }
    const safeDt = Math.max(0, Math.min(0.1, dt));
    let carCursor = 0;

    for (let tIdx = 0; tIdx < this.trains.length; tIdx++) {
      const train = this.trains[tIdx];
      const liv = train.track.livery;
      const trainSpanM = liv.carCount * (liv.carLengthM + 0.7);
      const wrapSpan = train.track.totalLength + trainSpanM;

      train.progressM += train.direction * liv.cruiseSpeedMps * safeDt;
      if (train.direction > 0 && train.progressM > wrapSpan) {
        train.progressM -= wrapSpan;
      } else if (train.direction < 0 && train.progressM < -trainSpanM) {
        train.progressM += wrapSpan;
      }

      for (let c = 0; c < liv.carCount; c++) {
        const carDist = train.progressM - train.direction * c * (liv.carLengthM + 0.7);
        const isVisibleOnTrack = carDist >= 0 && carDist <= train.track.totalLength;
        if (!isVisibleOnTrack) {
          this.dummy.position.set(0, -500, 0);
          this.dummy.scale.set(0.001, 0.001, 0.001);
          this.dummy.rotation.set(0, 0, 0);
        } else {
          const pose = sampleTrackAt(train.track, carDist);
          this.dummy.position.set(pose.x, pose.y, pose.z);
          this.dummy.rotation.set(0, pose.yaw + (train.direction < 0 ? Math.PI : 0), 0);
          this.dummy.scale.set(liv.carWidthM, liv.carHeightM, liv.carLengthM);
        }
        this.dummy.updateMatrix();
        this.bodyInst.setMatrixAt(carCursor, this.dummy.matrix);
        this.stripeInst.setMatrixAt(carCursor, this.dummy.matrix);
        this.windowInst.setMatrixAt(carCursor, this.dummy.matrix);
        this.roofInst.setMatrixAt(carCursor, this.dummy.matrix);
        if (c === 0) {
          this.headLightInst.setMatrixAt(tIdx, this.dummy.matrix);
        }
        carCursor += 1;
      }
    }

    this.bodyInst.instanceMatrix.needsUpdate = true;
    this.stripeInst.instanceMatrix.needsUpdate = true;
    this.windowInst.instanceMatrix.needsUpdate = true;
    this.roofInst.instanceMatrix.needsUpdate = true;
    this.headLightInst.instanceMatrix.needsUpdate = true;
  }

  private clearMeshes(): void {
    this.group.clear();
    for (let i = 0; i < this.ownedGeometries.length; i++) {
      this.ownedGeometries[i].dispose();
    }
    for (let i = 0; i < this.ownedMaterials.length; i++) {
      this.ownedMaterials[i].dispose();
    }
    this.ownedGeometries.length = 0;
    this.ownedMaterials.length = 0;
    this.bodyInst = null;
    this.stripeInst = null;
    this.windowInst = null;
    this.roofInst = null;
    this.headLightInst = null;
    this.windowMat = null;
    this.headLightMat = null;
  }

  public dispose(): void {
    this.clearMeshes();
    this.tracks = [];
    this.trains = [];
    this.totalCars = 0;
  }
}
