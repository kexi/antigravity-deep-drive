import * as THREE from "three";
import { z } from "zod";
import type { GraphicsQuality } from "../types";
import {
  createJapaneseRepairPatchTexture,
  createRoadWeatheringRng,
  DEFAULT_ROAD_JAPAN_SEED,
  hashRoadCoordinateSeed,
  packMarkingWearTuple,
  sampleMarkingWearAt,
  setRoadWeatheringGraphicsQuality,
  setRoadWeatheringRainWetness,
} from "./japaneseRoadWeathering";
import { isPointInPolygon2D } from "./lanes/junctionTopology";
import type { LaneCenterlineSample, LaneGraph, Point2D } from "./lanes/laneSchema";
import type { SidewalkNetwork } from "./sidewalks/sidewalkSchema";

export const JapaneseRoadSurfaceSummarySchema = z.object({
  version: z.literal("1.0.0"),
  seed: z.number().int().nonnegative(),
  repairPatchCount: z.number().int().nonnegative(),
  tactileGuidanceSegmentCount: z.number().int().nonnegative(),
  tactileGuidanceTotalLengthM: z.number().nonnegative(),
  tactileJunctionPadCount: z.number().int().nonnegative(),
  batchedManholeCount: z.number().int().nonnegative(),
  batchedGratingCount: z.number().int().nonnegative(),
  originalSurfacePropDrawCalls: z.number().int().nonnegative(),
  surfaceSystemDrawCalls: z.number().int().nonnegative(),
  netDrawCallDelta: z.number().int(),
});

export type JapaneseRoadSurfaceSummary = z.infer<typeof JapaneseRoadSurfaceSummarySchema>;

export interface BuildJapaneseRoadSurfaceParams {
  laneGraph: LaneGraph;
  sidewalkNetwork: SidewalkNetwork;
  cityRoot: THREE.Object3D;
  brailleGuidanceMaterial: THREE.Material;
  brailleWarningMaterial: THREE.Material;
  elevationSampler?: (x: number, z: number) => number;
  elevationRegionFilter?: (x: number, z: number) => boolean;
  seed?: number;
  quality?: GraphicsQuality;
}

function interpolateLaneSample(
  samples: ReadonlyArray<LaneCenterlineSample>,
  targetS: number,
): LaneCenterlineSample {
  const first = samples[0];
  const last = samples[samples.length - 1];
  const clamped = Math.max(first.s, Math.min(last.s, targetS));
  let lo = 0;
  let hi = samples.length - 1;
  while (lo <= hi) {
    const mid = (lo + hi) >> 1;
    if (samples[mid].s < clamped) {
      lo = mid + 1;
    } else {
      hi = mid - 1;
    }
  }
  const i0 = Math.max(0, lo - 1);
  const i1 = Math.min(samples.length - 1, lo);
  if (i0 === i1) {
    return samples[i0];
  }
  const a = samples[i0];
  const b = samples[i1];
  const span = b.s - a.s;
  const r = span > 1e-4 ? (clamped - a.s) / span : 0;
  const tx = a.tx + (b.tx - a.tx) * r;
  const tz = a.tz + (b.tz - a.tz) * r;
  const tLen = Math.hypot(tx, tz) || 1;
  return {
    x: a.x + (b.x - a.x) * r,
    y: a.y + (b.y - a.y) * r,
    z: a.z + (b.z - a.z) * r,
    s: clamped,
    tx: tx / tLen,
    tz: tz / tLen,
    width: a.width + (b.width - a.width) * r,
  };
}

function isPointNearPolygon(
  x: number,
  z: number,
  poly: ReadonlyArray<Point2D>,
  margin: number,
): boolean {
  if (isPointInPolygon2D(x, z, poly)) {
    return true;
  }
  if (margin <= 0 || poly.length < 2) {
    return false;
  }
  const marginSq = margin * margin;
  for (let i = 0; i < poly.length; i += 1) {
    const a = poly[i];
    const b = poly[(i + 1) % poly.length];
    const dx = b.x - a.x;
    const dz = b.z - a.z;
    const lenSq = dx * dx + dz * dz;
    const t =
      lenSq > 1e-6 ? Math.max(0, Math.min(1, ((x - a.x) * dx + (z - a.z) * dz) / lenSq)) : 0;
    const px = a.x + dx * t;
    const pz = a.z + dz * t;
    if ((x - px) * (x - px) + (z - pz) * (z - pz) <= marginSq) {
      return true;
    }
  }
  return false;
}

/**
 * 日本の道路リアル化（J2）統合サーフェス＆バッチシステム。
 *
 * How:
 * 1. LaneGraph から全車線方位に整列した矩形補修パッチ（掘削復旧跡・黒タール枠・明暗個体差）を 1 バッチメッシュへ統合。
 * 2. SidewalkNetwork から JIS T 9251 線状誘導点字ブロック帯と屈曲/終端の点状警告ブロックを計 2 バッチメッシュへ統合。
 * 3. 全道路に散在する車道マンホール（4 種アトラス）および側溝グレーチングを InstancedMesh へベイク統合し、
 *    都市全体で数百単位のドローコールを削減する。
 * 4. 車両物理コライダーへ一切干渉しない表示専用レイヤーとして動作し、High/Medium/Low 品質プリセットと雨天同期へ対応する。
 */
export class JapaneseRoadSurfaceSystem {
  public readonly group: THREE.Group;

  private repairPatchMaterial: THREE.MeshStandardMaterial | null = null;
  private repairPatchTexture: THREE.Texture | null = null;
  private repairPatchMesh: THREE.Mesh | null = null;
  private tactileGuidanceMesh: THREE.Mesh | null = null;
  private tactileJunctionDotsMesh: THREE.Mesh | null = null;
  private instancedPropsGroup: THREE.Group | null = null;
  private bakedManholeInstancedMeshes: THREE.InstancedMesh[] = [];
  private bakedGratingInstancedMeshes: THREE.InstancedMesh[] = [];
  private currentQuality: GraphicsQuality = "high";
  private currentRainWetness = 0;
  private summary: JapaneseRoadSurfaceSummary = JapaneseRoadSurfaceSummarySchema.parse({
    version: "1.0.0",
    seed: DEFAULT_ROAD_JAPAN_SEED,
    repairPatchCount: 0,
    tactileGuidanceSegmentCount: 0,
    tactileGuidanceTotalLengthM: 0,
    tactileJunctionPadCount: 0,
    batchedManholeCount: 0,
    batchedGratingCount: 0,
    originalSurfacePropDrawCalls: 0,
    surfaceSystemDrawCalls: 0,
    netDrawCallDelta: 0,
  });

  constructor() {
    this.group = new THREE.Group();
    this.group.name = "JapaneseRoadSurfaceSystemGroup";
    this.group.userData.isRoadInfrastructure = true;
  }

  public build(params: BuildJapaneseRoadSurfaceParams): JapaneseRoadSurfaceSummary {
    this.disposeGeometryOnly();

    const seed = params.seed ?? DEFAULT_ROAD_JAPAN_SEED;
    this.currentQuality = params.quality ?? "high";

    const useElevationAt = (x: number, z: number): boolean => {
      const hasSampler = typeof params.elevationSampler === "function";
      if (!hasSampler) {
        return false;
      }
      const hasFilter = typeof params.elevationRegionFilter === "function";
      return hasFilter ? params.elevationRegionFilter!(x, z) : true;
    };

    const sampleRoadPatchY = (x: number, z: number, laneSampleY: number): number => {
      if (useElevationAt(x, z)) {
        // 曲線道路（elevationSampler あり）の路面は groundY + 0.012、路面標示は groundY + 0.030..0.034
        return params.elevationSampler!(x, z) + 0.0185;
      }
      // 直線道路の laneSampleY は roadSurfaceY + 0.015（路面標示は +0.019..0.025）
      return laneSampleY - 0.008;
    };

    // 1. 道路軸整列の矩形補修パッチ（掘削復旧跡）統合バッチメッシュ（1 ドローコール）
    const patchRes = this.buildRepairPatchesBatch(params.laneGraph, sampleRoadPatchY, seed);

    // 2. 既存点字警告ブロック座標を収集し、歩道線状誘導ブロックの干渉回避に使う
    const existingTactilePoints = this.collectExistingTactilePadCenters(params.cityRoot);

    // 3. 歩道 JIS T 9251 線状（誘導）点字ブロック ＆ 屈曲点・端点点状（警告）ブロック統合バッチ（2 ドローコール）
    const tactileRes = this.buildSidewalkTactileGuidanceBatch(
      params.sidewalkNetwork,
      existingTactilePoints,
      params.brailleGuidanceMaterial,
      params.brailleWarningMaterial,
      params.elevationSampler,
      useElevationAt,
      seed,
    );

    // 4. 全道路のマンホール＆側溝グレーチングを InstancedMesh へ統合ベイク（ドローコール大幅削減）
    const propBatchRes = this.bakeRoadSurfaceProps(params.cityRoot, seed);

    const addedDrawCalls =
      (this.repairPatchMesh ? 1 : 0) +
      (this.tactileGuidanceMesh ? 1 : 0) +
      (this.tactileJunctionDotsMesh ? 1 : 0) +
      propBatchRes.instancedDrawCalls;

    this.summary = JapaneseRoadSurfaceSummarySchema.parse({
      version: "1.0.0",
      seed,
      repairPatchCount: patchRes.patchCount,
      tactileGuidanceSegmentCount: tactileRes.guidanceSegmentCount,
      tactileGuidanceTotalLengthM: Number(tactileRes.totalLengthM.toFixed(1)),
      tactileJunctionPadCount: tactileRes.junctionPadCount,
      batchedManholeCount: propBatchRes.manholeCount,
      batchedGratingCount: propBatchRes.gratingCount,
      originalSurfacePropDrawCalls: propBatchRes.originalDrawCalls,
      surfaceSystemDrawCalls: addedDrawCalls,
      netDrawCallDelta: addedDrawCalls - propBatchRes.originalDrawCalls,
    });

    this.setGraphicsQuality(this.currentQuality);
    this.syncRainWetness(this.currentRainWetness);
    return this.summary;
  }

  private buildRepairPatchesBatch(
    laneGraph: LaneGraph,
    samplePatchY: (x: number, z: number, laneSampleY: number) => number,
    seed: number,
  ): { patchCount: number } {
    if (!this.repairPatchTexture) {
      this.repairPatchTexture = createJapaneseRepairPatchTexture();
    }
    if (!this.repairPatchMaterial) {
      this.repairPatchMaterial = new THREE.MeshStandardMaterial({
        name: "JapaneseRoad_RepairPatchesBatched",
        color: 0xffffff,
        map: this.repairPatchTexture,
        vertexColors: true,
        transparent: true,
        depthWrite: false,
        roughness: 0.86,
        metalness: 0.08,
        polygonOffset: true,
        polygonOffsetFactor: -1.4,
        polygonOffsetUnits: -1.4,
      });
    }

    const junctionBounds = laneGraph.junctions.map((j) => {
      let minX = Infinity;
      let maxX = -Infinity;
      let minZ = Infinity;
      let maxZ = -Infinity;
      for (const p of j.boundaryPolygon) {
        if (p.x < minX) minX = p.x;
        if (p.x > maxX) maxX = p.x;
        if (p.z < minZ) minZ = p.z;
        if (p.z > maxZ) maxZ = p.z;
      }
      return {
        minX: minX - 2.5,
        maxX: maxX + 2.5,
        minZ: minZ - 2.5,
        maxZ: maxZ + 2.5,
        polygon: j.boundaryPolygon,
      };
    });

    const isInsideAnyJunction = (x: number, z: number): boolean => {
      for (let i = 0; i < junctionBounds.length; i += 1) {
        const jb = junctionBounds[i];
        if (x < jb.minX || x > jb.maxX || z < jb.minZ || z > jb.maxZ) {
          continue;
        }
        if (isPointNearPolygon(x, z, jb.polygon, 2.0)) {
          return true;
        }
      }
      return false;
    };

    const positions: number[] = [];
    const uvs: number[] = [];
    const colors: number[] = [];
    const indices: number[] = [];
    let patchCount = 0;

    for (let eIdx = 0; eIdx < laneGraph.edges.length; eIdx += 1) {
      const edge = laneGraph.edges[eIdx];
      if (edge.samples.length < 2) {
        continue;
      }
      const totalLen = edge.samples[edge.samples.length - 1].s;
      if (totalLen < 22.0) {
        continue;
      }

      const edgeSeed = hashRoadCoordinateSeed(
        edge.samples[0].x,
        edge.samples[0].z,
        eIdx * 31 + 17,
        seed,
      );
      const rng = createRoadWeatheringRng(edgeSeed);

      // 丸の内・渋谷コア（|x| < 1800, |z| < 1600）は実写密度で配置し、遠方広域幹線は間隔を広げて頂点バジェットを抑制
      const isCoreArea = Math.abs(edge.samples[0].x) < 1800 && Math.abs(edge.samples[0].z) < 1600;
      const baseStepMin = isCoreArea ? 44.0 : 120.0;
      const baseStepRange = isCoreArea ? 56.0 : 140.0;
      const spawnProbability = isCoreArea ? 0.62 : 0.35;

      let cursorS = 14.0 + rng() * 22.0;
      while (cursorS < totalLen - 14.0) {
        const stepM = baseStepMin + rng() * baseStepRange;
        const centerSample = interpolateLaneSample(edge.samples, cursorS);
        cursorS += stepM;

        if (rng() > spawnProbability) {
          continue;
        }
        if (isInsideAnyJunction(centerSample.x, centerSample.z)) {
          continue;
        }

        // 3 種類の実在掘削復旧パッチ（小型修繕 / 中型車線打換え / 細長管路トレンチ）
        const kindRoll = rng();
        let patchW: number;
        let patchL: number;
        if (kindRoll < 0.42) {
          patchW = 1.05 + rng() * 0.85;
          patchL = 1.8 + rng() * 2.1;
        } else if (kindRoll < 0.78) {
          patchW = 1.85 + rng() * 0.95;
          patchL = 3.8 + rng() * 3.8;
        } else {
          patchW = 0.72 + rng() * 0.48;
          patchL = 5.2 + rng() * 4.8;
        }
        patchW = Math.min(patchW, Math.max(0.7, centerSample.width - 0.45));

        const maxLatShift = Math.max(0, (centerSample.width - patchW) * 0.42);
        const latShift = (rng() - 0.5) * 2.0 * maxLatShift;
        const leftNx = centerSample.tz;
        const leftNz = -centerSample.tx;
        const cx = centerSample.x + leftNx * latShift;
        const cz = centerSample.z + leftNz * latShift;

        const halfL = patchL * 0.5;
        const halfW = patchW * 0.5;
        const startX = cx - centerSample.tx * halfL;
        const startZ = cz - centerSample.tz * halfL;
        const endX = cx + centerSample.tx * halfL;
        const endZ = cz + centerSample.tz * halfL;
        if (isInsideAnyJunction(startX, startZ) || isInsideAnyJunction(endX, endZ)) {
          continue;
        }

        // パッチ明度＆色温度の個体差（新設の黒っぽい密粒度パッチ vs 古く退色した灰茶パッチ）
        const toneRoll = rng();
        let rCol: number;
        let gCol: number;
        let bCol: number;
        if (toneRoll < 0.46) {
          // 新設の濃いアスファルトパッチ（暗青灰）
          const base = 0.16 + rng() * 0.08;
          rCol = base * 0.96;
          gCol = base * 0.99;
          bCol = base * 1.06;
        } else if (toneRoll < 0.8) {
          // 経年中暗グレーパッチ
          const base = 0.27 + rng() * 0.09;
          rCol = base;
          gCol = base * 1.01;
          bCol = base * 1.03;
        } else {
          // 古く白茶けた補修パッチ（やや暖灰）
          const base = 0.4 + rng() * 0.1;
          rCol = base * 1.03;
          gCol = base * 1.0;
          bCol = base * 0.95;
        }

        const subSteps = patchL > 4.5 ? 3 : 2;
        for (let s = 0; s < subSteps; s += 1) {
          const f0 = -halfL + (patchL * s) / subSteps;
          const f1 = -halfL + (patchL * (s + 1)) / subSteps;
          const v0 = s / subSteps;
          const v1 = (s + 1) / subSteps;

          const x00 = cx + centerSample.tx * f0 - leftNx * halfW;
          const z00 = cz + centerSample.tz * f0 - leftNz * halfW;
          const x10 = cx + centerSample.tx * f0 + leftNx * halfW;
          const z10 = cz + centerSample.tz * f0 + leftNz * halfW;
          const x01 = cx + centerSample.tx * f1 - leftNx * halfW;
          const z01 = cz + centerSample.tz * f1 - leftNz * halfW;
          const x11 = cx + centerSample.tx * f1 + leftNx * halfW;
          const z11 = cz + centerSample.tz * f1 + leftNz * halfW;

          const y00 = samplePatchY(x00, z00, centerSample.y);
          const y10 = samplePatchY(x10, z10, centerSample.y);
          const y01 = samplePatchY(x01, z01, centerSample.y);
          const y11 = samplePatchY(x11, z11, centerSample.y);

          const baseIdx = positions.length / 3;
          positions.push(x00, y00, z00, x10, y10, z10, x01, y01, z01, x11, y11, z11);
          uvs.push(0, v0, 1, v0, 0, v1, 1, v1);
          colors.push(rCol, gCol, bCol, rCol, gCol, bCol, rCol, gCol, bCol, rCol, gCol, bCol);
          // +Y 上向き法線
          indices.push(baseIdx, baseIdx + 2, baseIdx + 1, baseIdx + 1, baseIdx + 2, baseIdx + 3);
        }

        patchCount += 1;
      }
    }

    if (indices.length > 0) {
      const geo = new THREE.BufferGeometry();
      geo.setAttribute("position", new THREE.Float32BufferAttribute(positions, 3));
      geo.setAttribute("uv", new THREE.Float32BufferAttribute(uvs, 2));
      geo.setAttribute("color", new THREE.Float32BufferAttribute(colors, 3));
      geo.setIndex(indices);
      geo.computeVertexNormals();
      geo.computeBoundingSphere();

      const mesh = new THREE.Mesh(geo, this.repairPatchMaterial);
      mesh.name = "JapaneseRoadRepairPatchesBatch";
      mesh.userData.isRoadInfrastructure = true;
      mesh.userData.roadSurfaceLayer = "repair_patches";
      mesh.receiveShadow = true;
      mesh.frustumCulled = false;
      this.repairPatchMesh = mesh;
      this.group.add(mesh);
    }

    return { patchCount };
  }

  private collectExistingTactilePadCenters(
    cityRoot: THREE.Object3D,
  ): Array<{ x: number; z: number }> {
    const centers: Array<{ x: number; z: number }> = [];
    const box = new THREE.Box3();
    const center = new THREE.Vector3();
    cityRoot.updateMatrixWorld(true);
    cityRoot.traverse((obj) => {
      const isExistingTactile =
        obj instanceof THREE.Mesh && obj.userData?.markingType === "TactilePaving";
      if (!isExistingTactile) {
        return;
      }
      box.setFromObject(obj);
      if (!box.isEmpty()) {
        box.getCenter(center);
        if (Number.isFinite(center.x) && Number.isFinite(center.z)) {
          centers.push({ x: center.x, z: center.z });
        }
      }
    });
    return centers;
  }

  private buildSidewalkTactileGuidanceBatch(
    sidewalkNetwork: SidewalkNetwork,
    existingTactilePoints: ReadonlyArray<{ x: number; z: number }>,
    guidanceMaterial: THREE.Material,
    warningMaterial: THREE.Material,
    elevationSampler: ((x: number, z: number) => number) | undefined,
    useElevationAt: (x: number, z: number) => boolean,
    seed: number,
  ): { guidanceSegmentCount: number; totalLengthM: number; junctionPadCount: number } {
    const gPos: number[] = [];
    const gUv: number[] = [];
    const gWear: number[] = [];
    const gIdx: number[] = [];

    const wPos: number[] = [];
    const wUv: number[] = [];
    const wWear: number[] = [];
    const wIdx: number[] = [];

    const tileWidth = 0.3;
    const halfTileW = tileWidth * 0.5;
    const avoidDistSq = 2.8 * 2.8;

    let guidanceSegmentCount = 0;
    let totalLengthM = 0;
    let junctionPadCount = 0;

    const isNearExistingTactile = (x: number, z: number): boolean => {
      for (let i = 0; i < existingTactilePoints.length; i += 1) {
        const pt = existingTactilePoints[i];
        const dx = x - pt.x;
        const dz = z - pt.z;
        if (dx * dx + dz * dz < avoidDistSq) {
          return true;
        }
      }
      return false;
    };

    const appendDotPad = (
      cx: number,
      cz: number,
      tx: number,
      tz: number,
      surfaceY: number,
      wearTuple: readonly [number, number, number, number],
    ): void => {
      const nx = tz;
      const nz = -tx;
      const h = halfTileW;
      const x00 = cx - tx * h - nx * h;
      const z00 = cz - tz * h - nz * h;
      const x10 = cx - tx * h + nx * h;
      const z10 = cz - tz * h + nz * h;
      const x01 = cx + tx * h - nx * h;
      const z01 = cz + tz * h - nz * h;
      const x11 = cx + tx * h + nx * h;
      const z11 = cz + tz * h + nz * h;

      const base = wPos.length / 3;
      wPos.push(x00, surfaceY, z00, x10, surfaceY, z10, x01, surfaceY, z01, x11, surfaceY, z11);
      wUv.push(0, 0, 1, 0, 0, 1, 1, 1);
      for (let k = 0; k < 4; k += 1) {
        wWear.push(wearTuple[0], wearTuple[1], wearTuple[2], wearTuple[3]);
      }
      wIdx.push(base, base + 2, base + 1, base + 1, base + 2, base + 3);
      junctionPadCount += 1;
    };

    for (let sIdx = 0; sIdx < sidewalkNetwork.segments.length; sIdx += 1) {
      const seg = sidewalkNetwork.segments[sIdx];
      const isLinearSidewalk = seg.kind === "straight" || seg.kind === "curved";
      if (!isLinearSidewalk || seg.widthMeters < 2.2 || seg.walkableSpine.length < 2) {
        continue;
      }

      // スパイン点列の累積弧長を計算
      const spine = seg.walkableSpine;
      const cumArcs: number[] = [0];
      for (let i = 1; i < spine.length; i += 1) {
        const prev = spine[i - 1];
        const curr = spine[i];
        cumArcs.push(cumArcs[i - 1] + Math.hypot(curr.x - prev.x, curr.z - prev.z));
      }
      const segTotalLen = cumArcs[cumArcs.length - 1];
      if (segTotalLen < 8.0) {
        continue;
      }

      // 両端の交差点切下げスロープ部を 2.4m トリムし、既存横断歩道警告ブロック付近も切り欠く
      const startTrim = 2.4;
      const endTrim = segTotalLen - 2.4;
      const sampleStep = seg.kind === "curved" ? 2.4 : 4.8;

      interface SampledSpinePt {
        x: number;
        y: number;
        z: number;
        tx: number;
        tz: number;
        arc: number;
      }

      const sampleAtArc = (arc: number): SampledSpinePt => {
        let i0 = 0;
        while (i0 < cumArcs.length - 2 && cumArcs[i0 + 1] < arc) {
          i0 += 1;
        }
        const a = spine[i0];
        const b = spine[i0 + 1];
        const span = Math.max(1e-4, cumArcs[i0 + 1] - cumArcs[i0]);
        const r = Math.max(0, Math.min(1, (arc - cumArcs[i0]) / span));
        const x = a.x + (b.x - a.x) * r;
        const z = a.z + (b.z - a.z) * r;
        const widthM = a.widthMeters + (b.widthMeters - a.widthMeters) * r;
        const txRaw = a.tx + (b.tx - a.tx) * r;
        const tzRaw = a.tz + (b.tz - a.tz) * r;
        const tLen = Math.hypot(txRaw, tzRaw) || 1;

        // 1.5% 横断排水勾配を加味した歩道中央天面 + 6.5mm で浮き・めり込みをゼロにする
        const crossSlopeLift = Math.max(0, widthM) * 0.5 * 0.015;
        let topY: number;
        if (useElevationAt(x, z)) {
          topY = elevationSampler!(x, z) + 0.011 + seg.curbHeightMeters + crossSlopeLift + 0.0065;
        } else {
          topY = a.y + (b.y - a.y) * r + crossSlopeLift + 0.0065;
        }
        return { x, y: topY, z, tx: txRaw / tLen, tz: tzRaw / tLen, arc };
      };

      const runs: SampledSpinePt[][] = [];
      let currentRun: SampledSpinePt[] = [];
      for (let arc = startTrim; arc <= endTrim; arc += sampleStep) {
        const pt = sampleAtArc(arc);
        const blocked = isNearExistingTactile(pt.x, pt.z);
        if (blocked) {
          if (currentRun.length >= 2) {
            runs.push(currentRun);
          }
          currentRun = [];
        } else {
          currentRun.push(pt);
        }
      }
      if (currentRun.length >= 2) {
        runs.push(currentRun);
      }

      for (let rIdx = 0; rIdx < runs.length; rIdx += 1) {
        const run = runs[rIdx];
        const runLen = run[run.length - 1].arc - run[0].arc;
        if (runLen < 3.6) {
          continue;
        }

        const midPt = run[Math.floor(run.length * 0.5)];
        const guidanceWear = packMarkingWearTuple(
          sampleMarkingWearAt("tactileGuidance", midPt.x, midPt.z, sIdx * 17 + rIdx + (seed & 255)),
        );
        const warningWear = packMarkingWearTuple(
          sampleMarkingWearAt("tactileWarning", midPt.x, midPt.z, sIdx * 29 + rIdx + (seed & 255)),
        );

        let localArc = 0;
        for (let i = 0; i < run.length - 1; i += 1) {
          const p0 = run[i];
          const p1 = run[i + 1];
          const segDist = Math.hypot(p1.x - p0.x, p1.z - p0.z);
          if (segDist < 0.05) {
            continue;
          }
          const n0x = p0.tz;
          const n0z = -p0.tx;
          const n1x = p1.tz;
          const n1z = -p1.tx;

          const v0 = localArc / tileWidth;
          localArc += segDist;
          const v1 = localArc / tileWidth;

          const base = gPos.length / 3;
          gPos.push(
            p0.x - n0x * halfTileW,
            p0.y,
            p0.z - n0z * halfTileW,
            p0.x + n0x * halfTileW,
            p0.y,
            p0.z + n0z * halfTileW,
            p1.x - n1x * halfTileW,
            p1.y,
            p1.z - n1z * halfTileW,
            p1.x + n1x * halfTileW,
            p1.y,
            p1.z + n1z * halfTileW,
          );
          gUv.push(0, v0, 1, v0, 0, v1, 1, v1);
          for (let k = 0; k < 4; k += 1) {
            gWear.push(guidanceWear[0], guidanceWear[1], guidanceWear[2], guidanceWear[3]);
          }
          gIdx.push(base, base + 2, base + 1, base + 1, base + 2, base + 3);

          // 屈曲点（進行方向変化 > 16°）に JIS T 9251 点状警告ブロックを配置
          if (i > 0) {
            const dot = p0.tx * p1.tx + p0.tz * p1.tz;
            const isBendCorner = dot < 0.96;
            if (isBendCorner) {
              appendDotPad(p0.x, p0.z, p0.tx, p0.tz, p0.y + 0.0008, warningWear);
            }
          }
        }

        // 各誘導ブロック帯の始端・終端へ JIS T 9251 警告点状ブロック（30cm 角）を配置
        const startPt = run[0];
        const endPt = run[run.length - 1];
        appendDotPad(
          startPt.x - startPt.tx * halfTileW,
          startPt.z - startPt.tz * halfTileW,
          startPt.tx,
          startPt.tz,
          startPt.y + 0.0005,
          warningWear,
        );
        appendDotPad(
          endPt.x + endPt.tx * halfTileW,
          endPt.z + endPt.tz * halfTileW,
          endPt.tx,
          endPt.tz,
          endPt.y + 0.0005,
          warningWear,
        );

        guidanceSegmentCount += 1;
        totalLengthM += localArc;
      }
    }

    if (gIdx.length > 0) {
      const geo = new THREE.BufferGeometry();
      geo.setAttribute("position", new THREE.Float32BufferAttribute(gPos, 3));
      geo.setAttribute("uv", new THREE.Float32BufferAttribute(gUv, 2));
      geo.setAttribute("aMarkingWear", new THREE.Float32BufferAttribute(gWear, 4));
      geo.setIndex(gIdx);
      geo.computeVertexNormals();
      geo.computeBoundingSphere();

      const mesh = new THREE.Mesh(geo, guidanceMaterial);
      mesh.name = "SidewalkTactileGuidanceBatch";
      mesh.userData.isRoadInfrastructure = true;
      mesh.userData.markingType = "TactileGuidance";
      mesh.userData.roadSurfaceLayer = "tactile_guidance";
      mesh.receiveShadow = true;
      mesh.frustumCulled = false;
      this.tactileGuidanceMesh = mesh;
      this.group.add(mesh);
    }

    if (wIdx.length > 0) {
      const geo = new THREE.BufferGeometry();
      geo.setAttribute("position", new THREE.Float32BufferAttribute(wPos, 3));
      geo.setAttribute("uv", new THREE.Float32BufferAttribute(wUv, 2));
      geo.setAttribute("aMarkingWear", new THREE.Float32BufferAttribute(wWear, 4));
      geo.setIndex(wIdx);
      geo.computeVertexNormals();
      geo.computeBoundingSphere();

      const mesh = new THREE.Mesh(geo, warningMaterial);
      mesh.name = "SidewalkTactileJunctionDotsBatch";
      mesh.userData.isRoadInfrastructure = true;
      mesh.userData.markingType = "TactileGuidance";
      mesh.userData.roadSurfaceLayer = "tactile_junction_dots";
      mesh.receiveShadow = true;
      mesh.frustumCulled = false;
      this.tactileJunctionDotsMesh = mesh;
      this.group.add(mesh);
    }

    return { guidanceSegmentCount, totalLengthM, junctionPadCount };
  }

  /**
   * 都市全体の個別車道マンホールおよび側溝グレーチングを InstancedMesh へ統合ベイクし、
   * ドローコールを数百単位で削減すると同時に、シード付きの錆・汚れ・明度個体差を instanceColor へ付与する。
   */
  private bakeRoadSurfaceProps(
    cityRoot: THREE.Object3D,
    seed: number,
  ): {
    manholeCount: number;
    gratingCount: number;
    originalDrawCalls: number;
    instancedDrawCalls: number;
  } {
    const batchGroup = new THREE.Group();
    batchGroup.name = "RoadSurfacePropsInstancedBatch";
    batchGroup.userData.isRoadInfrastructure = true;

    const buckets = new Map<
      string,
      {
        kind: "manhole" | "grating";
        geo: THREE.BufferGeometry;
        mat: THREE.Material;
        matrices: THREE.Matrix4[];
        colors: THREE.Color[];
      }
    >();

    let manholeCount = 0;
    let gratingCount = 0;
    let originalDrawCalls = 0;

    cityRoot.updateMatrixWorld(true);
    cityRoot.traverse((node) => {
      if (!(node instanceof THREE.Mesh) || Array.isArray(node.material)) {
        return;
      }
      const kind = node.userData?.roadSurfacePropKind as "manhole" | "grating" | undefined;
      if (kind !== "manhole" && kind !== "grating") {
        return;
      }
      if (!node.visible) {
        return;
      }

      originalDrawCalls += 1;
      if (kind === "manhole") {
        manholeCount += 1;
      } else {
        gratingCount += 1;
      }

      const key = `${kind}:${node.geometry.uuid}:${node.material.uuid}`;
      let bucket = buckets.get(key);
      if (!bucket) {
        bucket = {
          kind,
          geo: node.geometry,
          mat: node.material,
          matrices: [],
          colors: [],
        };
        buckets.set(key, bucket);
      }

      const propSeed =
        typeof node.userData?.roadSurfacePropSeed === "number"
          ? node.userData.roadSurfacePropSeed
          : hashRoadCoordinateSeed(
              node.matrixWorld.elements[12],
              node.matrixWorld.elements[14],
              91,
              seed,
            );
      const rng = createRoadWeatheringRng(propSeed);
      const luma = 0.84 + rng() * 0.24;
      const rustShift = rng() * 0.08;
      const instanceCol = new THREE.Color(
        Math.min(1.12, luma + rustShift),
        Math.min(1.08, luma + rustShift * 0.35),
        Math.max(0.72, luma - rustShift * 0.45),
      );

      bucket.matrices.push(node.matrixWorld.clone());
      bucket.colors.push(instanceCol);
      node.visible = false;
      node.userData.batchedIntoRoadSurfaceSystem = true;
      node.userData.permanentlyHiddenByGlb = true;
      if (node.parent && node.parent.name === "RoadManholeGroup") {
        node.parent.visible = false;
        node.parent.userData.batchedIntoRoadSurfaceSystem = true;
        node.parent.userData.permanentlyHiddenByGlb = true;
      }
    });

    let instancedDrawCalls = 0;
    let bucketSerial = 0;
    for (const bucket of buckets.values()) {
      bucketSerial += 1;
      const inst = new THREE.InstancedMesh(bucket.geo, bucket.mat, bucket.matrices.length);
      inst.name =
        bucket.kind === "manhole"
          ? `RoadManholesInstanced_${bucketSerial}`
          : `RoadGratingsInstanced_${bucketSerial}`;
      inst.userData.isRoadInfrastructure = true;
      inst.userData.roadSurfaceLayer = bucket.kind;
      inst.receiveShadow = true;
      inst.castShadow = false;
      inst.frustumCulled = false;

      for (let i = 0; i < bucket.matrices.length; i += 1) {
        inst.setMatrixAt(i, bucket.matrices[i]);
        inst.setColorAt(i, bucket.colors[i]);
      }
      inst.instanceMatrix.needsUpdate = true;
      if (inst.instanceColor) {
        inst.instanceColor.needsUpdate = true;
      }

      batchGroup.add(inst);
      if (bucket.kind === "manhole") {
        this.bakedManholeInstancedMeshes.push(inst);
      } else {
        this.bakedGratingInstancedMeshes.push(inst);
      }
      instancedDrawCalls += 1;
    }

    if (instancedDrawCalls > 0) {
      this.instancedPropsGroup = batchGroup;
      this.group.add(batchGroup);
    }

    return {
      manholeCount,
      gratingCount,
      originalDrawCalls,
      instancedDrawCalls,
    };
  }

  /**
   * グラフィック品質プリセット（High / Medium / Low）に応じて J2 要素の描画負荷を制御する。
   * - High / Medium: 補修パッチ・線状点字ブロック・マンホール・グレーチングをすべて表示し、シェーダー摩耗品質を 2.0 / 1.0 で切替。
   * - Low: 補修パッチ・線状点字ブロック・車道マンホール/グレーチングバッチを非表示にし（必須の横断歩道警告ブロックと法定白線は維持）、
   *   シェーダー摩耗品質を 0.0（最小 ALU 退色のみ）へ落とす。
   */
  public setGraphicsQuality(quality: GraphicsQuality): void {
    this.currentQuality = quality;
    setRoadWeatheringGraphicsQuality(quality);

    const showOptionalSurfaceDetails = quality !== "low";
    if (this.repairPatchMesh) {
      this.repairPatchMesh.visible = showOptionalSurfaceDetails;
      this.repairPatchMesh.userData.hiddenByGraphicsQuality = !showOptionalSurfaceDetails;
    }
    if (this.tactileGuidanceMesh) {
      this.tactileGuidanceMesh.visible = showOptionalSurfaceDetails;
      this.tactileGuidanceMesh.userData.hiddenByGraphicsQuality = !showOptionalSurfaceDetails;
    }
    if (this.tactileJunctionDotsMesh) {
      this.tactileJunctionDotsMesh.visible = showOptionalSurfaceDetails;
      this.tactileJunctionDotsMesh.userData.hiddenByGraphicsQuality = !showOptionalSurfaceDetails;
    }
    if (this.instancedPropsGroup) {
      this.instancedPropsGroup.visible = showOptionalSurfaceDetails;
      this.instancedPropsGroup.userData.hiddenByGraphicsQuality = !showOptionalSurfaceDetails;
    }
  }

  /**
   * 雨天濡れ度を路面標示・補修パッチへ同期する。
   */
  public syncRainWetness(wetness: number): void {
    const safeWet = Number.isFinite(wetness) ? THREE.MathUtils.clamp(wetness, 0, 1) : 0;
    this.currentRainWetness = safeWet;
    setRoadWeatheringRainWetness(safeWet);

    if (this.repairPatchMaterial) {
      this.repairPatchMaterial.roughness = THREE.MathUtils.lerp(0.86, 0.34, safeWet);
      const dampScale = THREE.MathUtils.lerp(1.0, 0.58, safeWet);
      this.repairPatchMaterial.color.setRGB(dampScale, dampScale, dampScale);
    }
  }

  public getSummary(): JapaneseRoadSurfaceSummary {
    return this.summary;
  }

  public getCurrentQuality(): GraphicsQuality {
    return this.currentQuality;
  }

  private disposeGeometryOnly(): void {
    if (this.repairPatchMesh) {
      this.repairPatchMesh.geometry.dispose();
      this.group.remove(this.repairPatchMesh);
      this.repairPatchMesh = null;
    }
    if (this.tactileGuidanceMesh) {
      this.tactileGuidanceMesh.geometry.dispose();
      this.group.remove(this.tactileGuidanceMesh);
      this.tactileGuidanceMesh = null;
    }
    if (this.tactileJunctionDotsMesh) {
      this.tactileJunctionDotsMesh.geometry.dispose();
      this.group.remove(this.tactileJunctionDotsMesh);
      this.tactileJunctionDotsMesh = null;
    }
    if (this.instancedPropsGroup) {
      for (const inst of [
        ...this.bakedManholeInstancedMeshes,
        ...this.bakedGratingInstancedMeshes,
      ]) {
        inst.dispose();
      }
      this.instancedPropsGroup.clear();
      this.group.remove(this.instancedPropsGroup);
      this.instancedPropsGroup = null;
    }
    this.bakedManholeInstancedMeshes = [];
    this.bakedGratingInstancedMeshes = [];
  }

  public dispose(): void {
    this.disposeGeometryOnly();
    this.repairPatchMaterial?.dispose();
    this.repairPatchMaterial = null;
    this.repairPatchTexture?.dispose();
    this.repairPatchTexture = null;
  }
}
