import { isPointInPolygon2D } from "../roads/lanes/junctionTopology";
import type { JunctionTopology, LaneGraph, LaneGraphEdge } from "../roads/lanes/laneSchema";
import type { CreatedRoadSignInstance } from "../roads/roadSignSystem";
import type { SignalAxisGroup } from "../roads/signals/signalSchema";

const CELL_SIZE_M = 40.0;

interface IndexedLaneSegment {
  edge: LaneGraphEdge;
  totalLength: number;
  hasAdjacentLane: boolean;
  ax: number;
  az: number;
  bx: number;
  bz: number;
  sStart: number;
  sEnd: number;
  tx: number;
  tz: number;
  width: number;
}

interface IndexedJunction {
  topology: JunctionTopology;
  minX: number;
  maxX: number;
  minZ: number;
  maxZ: number;
}

export interface StopZoneSpec {
  id: string;
  x: number;
  z: number;
  dirX: number;
  dirZ: number;
  minForwardM: number;
  maxForwardM: number;
  maxLateralM: number;
  stopLineForwardM: number;
}

interface SpeedLimitZoneSpec {
  id: string;
  x: number;
  z: number;
  dirX: number;
  dirZ: number;
  speedLimitKmh: number;
  maxForwardM: number;
  maxLateralM: number;
}

export interface ActiveStopZoneMatch {
  zone: StopZoneSpec;
  /** 停止線基準の車両位置（負 = 停止線手前、0以上 = 停止線通過後） */
  signedPosFromStopLineM: number;
  distanceToStopLineM: number;
}

export interface VehicleRoadRuleContext {
  matchedEdge: LaneGraphEdge | null;
  hasAdjacentLane: boolean;
  arcS: number;
  edgeTotalLengthM: number;
  remainingToEdgeEndM: number;
  lateralOffsetM: number;
  headingDotTangent: number;
  effectiveSpeedLimitKmh: number | null;
  insideJunction: JunctionTopology | null;
  approachingSignalAxis: Exclude<SignalAxisGroup, "scramble_all"> | null;
  activeStopZone: ActiveStopZoneMatch | null;
}

function addToSpatialGrid<T>(
  grid: Map<number, Map<number, T[]>>,
  minX: number,
  maxX: number,
  minZ: number,
  maxZ: number,
  item: T,
): void {
  const cx0 = Math.floor(minX / CELL_SIZE_M);
  const cx1 = Math.floor(maxX / CELL_SIZE_M);
  const cz0 = Math.floor(minZ / CELL_SIZE_M);
  const cz1 = Math.floor(maxZ / CELL_SIZE_M);
  for (let cx = cx0; cx <= cx1; cx++) {
    let col = grid.get(cx);
    if (!col) {
      col = new Map<number, T[]>();
      grid.set(cx, col);
    }
    for (let cz = cz0; cz <= cz1; cz++) {
      let bucket = col.get(cz);
      if (!bucket) {
        bucket = [];
        col.set(cz, bucket);
      }
      bucket.push(item);
    }
  }
}

function collectNeighborhood<T>(
  grid: Map<number, Map<number, T[]>>,
  x: number,
  z: number,
  out: Set<T>,
): void {
  out.clear();
  const cx = Math.floor(x / CELL_SIZE_M);
  const cz = Math.floor(z / CELL_SIZE_M);
  for (let dx = -1; dx <= 1; dx++) {
    const col = grid.get(cx + dx);
    if (!col) {
      continue;
    }
    for (let dz = -1; dz <= 1; dz++) {
      const bucket = col.get(cz + dz);
      if (!bucket) {
        continue;
      }
      for (let i = 0; i < bucket.length; i++) {
        out.add(bucket[i]);
      }
    }
  }
}

/**
 * 40m セル空間ハッシュにより、86km² 規模の大東京マップでも毎フレーム O(1) で
 * 走行車線・交差点・停止線・標識制限速度ゾーンを特定する空間ルールインデックス。
 *
 * Why not 毎フレーム全 LaneGraphEdge / 全標識を線形走査しないか:
 * 大東京オープンワールドでは数千本の車線セグメントが存在するため、
 * 固定長空間バケットへ事前インデックス化して周辺 3×3 セルのみを評価する。
 */
export class SpatialRoadRuleIndex {
  private readonly laneGrid = new Map<number, Map<number, IndexedLaneSegment[]>>();
  private readonly junctionGrid = new Map<number, Map<number, IndexedJunction[]>>();
  private readonly junctionStopGrid = new Map<number, Map<number, StopZoneSpec[]>>();
  private readonly signStopGrid = new Map<number, Map<number, StopZoneSpec[]>>();
  private readonly speedSignGrid = new Map<number, Map<number, SpeedLimitZoneSpec[]>>();

  // クエリ毎の一時アロケーションを防ぐ再利用バッファ
  private readonly scratchLaneSet = new Set<IndexedLaneSegment>();
  private readonly scratchJunctionSet = new Set<IndexedJunction>();
  private readonly scratchStopSet = new Set<StopZoneSpec>();
  private readonly scratchSpeedSet = new Set<SpeedLimitZoneSpec>();
  private readonly scratchUpcomingStopSet = new Set<StopZoneSpec>();
  private readonly scratchUpcomingSpeedSet = new Set<SpeedLimitZoneSpec>();

  constructor(laneGraph: LaneGraph, signs: ReadonlyArray<CreatedRoadSignInstance> = []) {
    this.indexLaneGraph(laneGraph);
    this.syncRoadSigns(signs);
  }

  private indexLaneGraph(laneGraph: LaneGraph): void {
    for (const edge of laneGraph.edges) {
      const samples = edge.samples;
      if (samples.length < 2) {
        continue;
      }
      const totalLength = samples[samples.length - 1].s;
      const hasAdjacentLane = edge.leftAdjacentLaneId !== null || edge.rightAdjacentLaneId !== null;
      for (let i = 0; i < samples.length - 1; i++) {
        const a = samples[i];
        const b = samples[i + 1];
        const seg: IndexedLaneSegment = {
          edge,
          totalLength,
          hasAdjacentLane,
          ax: a.x,
          az: a.z,
          bx: b.x,
          bz: b.z,
          sStart: a.s,
          sEnd: b.s,
          tx: a.tx,
          tz: a.tz,
          width: (a.width + b.width) * 0.5,
        };
        const minX = Math.min(a.x, b.x) - 4.0;
        const maxX = Math.max(a.x, b.x) + 4.0;
        const minZ = Math.min(a.z, b.z) - 4.0;
        const maxZ = Math.max(a.z, b.z) + 4.0;
        addToSpatialGrid(this.laneGrid, minX, maxX, minZ, maxZ, seg);
      }
    }

    for (const j of laneGraph.junctions) {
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
      const indexedJ: IndexedJunction = { topology: j, minX, maxX, minZ, maxZ };
      addToSpatialGrid(this.junctionGrid, minX, maxX, minZ, maxZ, indexedJ);

      for (const arm of j.arms) {
        if (!arm.hasStopText) {
          continue;
        }
        const outX = Math.sin(arm.angleRad);
        const outZ = Math.cos(arm.angleRad);
        const dirX = -outX;
        const dirZ = -outZ;
        const stopX = arm.entryPoint.x + outX * 2.5;
        const stopZ = arm.entryPoint.z + outZ * 2.5;
        const halfCarry = arm.carriagewayWidth * 0.5 + 1.2;
        const zone: StopZoneSpec = {
          id: `junction-stop:${j.id}:${arm.armId}`,
          x: stopX,
          z: stopZ,
          dirX,
          dirZ,
          minForwardM: -14.0,
          maxForwardM: 3.5,
          maxLateralM: halfCarry,
          stopLineForwardM: 0,
        };
        addToSpatialGrid(
          this.junctionStopGrid,
          stopX - 16,
          stopX + 16,
          stopZ - 16,
          stopZ + 16,
          zone,
        );
      }
    }
  }

  /**
   * 道路標識リスト（初期配置・カスタム追加/削除後）から最高速度ゾーンおよび一時停止ゾーンを再構築する。
   */
  public syncRoadSigns(signs: ReadonlyArray<CreatedRoadSignInstance>): void {
    this.signStopGrid.clear();
    this.speedSignGrid.clear();

    for (const sign of signs) {
      const [sx, , sz] = sign.spec.position;
      // 標識正面 (+Z 基準を rotationY 回転) は接近ドライバーに正対するため、進行方向は逆向き
      const dirX = -Math.sin(sign.spec.rotationY);
      const dirZ = -Math.cos(sign.spec.rotationY);

      if (sign.spec.type === "stop") {
        const zone: StopZoneSpec = {
          id: `sign-stop:${sign.id}`,
          x: sx,
          z: sz,
          dirX,
          dirZ,
          minForwardM: -14.0,
          maxForwardM: 3.0,
          maxLateralM: 7.5,
          stopLineForwardM: 0,
        };
        addToSpatialGrid(this.signStopGrid, sx - 16, sx + 16, sz - 16, sz + 16, zone);
      } else if (sign.spec.type === "speed_limit" && typeof sign.spec.speedLimit === "number") {
        const speedZone: SpeedLimitZoneSpec = {
          id: `sign-speed:${sign.id}`,
          x: sx,
          z: sz,
          dirX,
          dirZ,
          speedLimitKmh: sign.spec.speedLimit,
          maxForwardM: 90.0,
          maxLateralM: 12.0,
        };
        addToSpatialGrid(
          this.speedSignGrid,
          Math.min(sx, sx + dirX * 90) - 14,
          Math.max(sx, sx + dirX * 90) + 14,
          Math.min(sz, sz + dirZ * 90) - 14,
          Math.max(sz, sz + dirZ * 90) + 14,
          speedZone,
        );
      }
    }
  }

  public queryContext(x: number, z: number, headingRad: number): VehicleRoadRuleContext {
    const fwdX = Math.sin(headingRad);
    const fwdZ = Math.cos(headingRad);

    // 1. 交差点ポリゴン内包チェック
    let insideJunction: JunctionTopology | null = null;
    collectNeighborhood(this.junctionGrid, x, z, this.scratchJunctionSet);
    for (const j of this.scratchJunctionSet) {
      const inBounds = x >= j.minX && x <= j.maxX && z >= j.minZ && z <= j.maxZ;
      if (inBounds && isPointInPolygon2D(x, z, j.topology.boundaryPolygon)) {
        insideJunction = j.topology;
        break;
      }
    }

    // 2. 近傍車線セグメント検索（順方向一致と物理的最接近を同時評価）
    collectNeighborhood(this.laneGrid, x, z, this.scratchLaneSet);
    let bestAlignedSeg: IndexedLaneSegment | null = null;
    let bestAlignedDist = Infinity;
    let bestAlignedArcS = 0;
    let bestAlignedDot = 0;

    let bestAnySeg: IndexedLaneSegment | null = null;
    let bestAnyDist = Infinity;
    let bestAnyArcS = 0;
    let bestAnyDot = 0;

    for (const seg of this.scratchLaneSet) {
      const dx = seg.bx - seg.ax;
      const dz = seg.bz - seg.az;
      const lenSq = dx * dx + dz * dz;
      const t =
        lenSq > 1e-8
          ? Math.max(0, Math.min(1, ((x - seg.ax) * dx + (z - seg.az) * dz) / lenSq))
          : 0;
      const px = seg.ax + dx * t;
      const pz = seg.az + dz * t;
      const dist = Math.hypot(x - px, z - pz);
      const arcS = seg.sStart + (seg.sEnd - seg.sStart) * t;
      const dot = fwdX * seg.tx + fwdZ * seg.tz;

      if (dist < bestAnyDist) {
        bestAnyDist = dist;
        bestAnySeg = seg;
        bestAnyArcS = arcS;
        bestAnyDot = dot;
      }
      if (dot >= 0.35 && dist < bestAlignedDist) {
        bestAlignedDist = dist;
        bestAlignedSeg = seg;
        bestAlignedArcS = arcS;
        bestAlignedDot = dot;
      }
    }

    let chosenSeg: IndexedLaneSegment | null = null;
    let chosenDist = Infinity;
    let chosenArcS = 0;
    let chosenDot = 0;

    const alignedWithinLane =
      bestAlignedSeg !== null && bestAlignedDist <= bestAlignedSeg.width * 0.72;
    const anyWithinLane = bestAnySeg !== null && bestAnyDist <= bestAnySeg.width * 0.72;

    if (alignedWithinLane) {
      chosenSeg = bestAlignedSeg;
      chosenDist = bestAlignedDist;
      chosenArcS = bestAlignedArcS;
      chosenDot = bestAlignedDot;
    } else if (anyWithinLane) {
      chosenSeg = bestAnySeg;
      chosenDist = bestAnyDist;
      chosenArcS = bestAnyArcS;
      chosenDot = bestAnyDot;
    } else if (bestAnySeg !== null && bestAnyDist <= 14.0) {
      chosenSeg = bestAnySeg;
      chosenDist = bestAnyDist;
      chosenArcS = bestAnyArcS;
      chosenDot = bestAnyDot;
    }

    const matchedEdge = chosenSeg ? chosenSeg.edge : null;
    const edgeTotalLengthM = chosenSeg ? chosenSeg.totalLength : 0;
    const remainingToEdgeEndM = chosenSeg
      ? Math.max(0, chosenSeg.totalLength - chosenArcS)
      : Infinity;

    let approachingSignalAxis: Exclude<SignalAxisGroup, "scramble_all"> | null = null;
    if (chosenSeg && matchedEdge?.endJunctionId) {
      approachingSignalAxis =
        Math.abs(chosenSeg.tz) >= Math.abs(chosenSeg.tx) ? "axis_a" : "axis_b";
    }

    // 3. 最高速度標識 (323) オーバーライドゾーン検索
    let effectiveSpeedLimitKmh: number | null = matchedEdge ? matchedEdge.speedLimit : null;
    collectNeighborhood(this.speedSignGrid, x, z, this.scratchSpeedSet);
    let bestSpeedSignScore = Infinity;
    for (const zone of this.scratchSpeedSet) {
      const headingDot = fwdX * zone.dirX + fwdZ * zone.dirZ;
      if (headingDot < 0.5) {
        continue;
      }
      const rx = x - zone.x;
      const rz = z - zone.z;
      const forwardProj = rx * zone.dirX + rz * zone.dirZ;
      const lateralOffset = Math.abs(rx * zone.dirZ - rz * zone.dirX);
      const isWithinZone =
        forwardProj >= -6.0 && forwardProj <= zone.maxForwardM && lateralOffset <= zone.maxLateralM;
      if (isWithinZone && Math.abs(forwardProj) + lateralOffset < bestSpeedSignScore) {
        bestSpeedSignScore = Math.abs(forwardProj) + lateralOffset;
        effectiveSpeedLimitKmh = zone.speedLimitKmh;
      }
    }

    // 4. 一時停止ゾーン検索（標識 330 および交差点アーム「止まれ」）
    let activeStopZone: ActiveStopZoneMatch | null = null;
    let bestStopDist = Infinity;

    const evaluateStopCandidate = (zone: StopZoneSpec): void => {
      const headingDot = fwdX * zone.dirX + fwdZ * zone.dirZ;
      if (headingDot < 0.45) {
        return;
      }
      const rx = x - zone.x;
      const rz = z - zone.z;
      const forwardProj = rx * zone.dirX + rz * zone.dirZ;
      const lateralOffset = Math.abs(rx * zone.dirZ - rz * zone.dirX);
      const isInsideStopZone =
        forwardProj >= zone.minForwardM &&
        forwardProj <= zone.maxForwardM &&
        lateralOffset <= zone.maxLateralM;
      if (!isInsideStopZone) {
        return;
      }
      const signedPosFromStopLineM = forwardProj - zone.stopLineForwardM;
      const distToLine = Math.abs(signedPosFromStopLineM);
      if (distToLine < bestStopDist) {
        bestStopDist = distToLine;
        activeStopZone = {
          zone,
          signedPosFromStopLineM,
          distanceToStopLineM: distToLine,
        };
      }
    };

    collectNeighborhood(this.signStopGrid, x, z, this.scratchStopSet);
    for (const zone of this.scratchStopSet) {
      evaluateStopCandidate(zone);
    }
    collectNeighborhood(this.junctionStopGrid, x, z, this.scratchStopSet);
    for (const zone of this.scratchStopSet) {
      evaluateStopCandidate(zone);
    }

    return {
      matchedEdge,
      hasAdjacentLane: chosenSeg ? chosenSeg.hasAdjacentLane : false,
      arcS: chosenArcS,
      edgeTotalLengthM,
      remainingToEdgeEndM,
      lateralOffsetM: chosenDist,
      headingDotTangent: chosenDot,
      effectiveSpeedLimitKmh,
      insideJunction,
      approachingSignalAxis,
      activeStopZone,
    };
  }

  /**
   * 車両進行方向前方の一時停止ゾーン（標識 330 および交差点「止まれ」）を先読み距離付きで取得する。
   * Why 別メソッドにするか: DrivingTrafficRuleEngine 用の queryContext() は -14m の厳密ゾーン契約を維持し、
   * AI 側のみ 50m 手前から物理制動距離に余裕を持って減速開始できるようにする。
   */
  public queryUpcomingStopZone(
    x: number,
    z: number,
    headingRad: number,
    lookaheadM = 50.0,
  ): ActiveStopZoneMatch | null {
    const fwdX = Math.sin(headingRad);
    const fwdZ = Math.cos(headingRad);
    const probeDist = Math.min(34.0, lookaheadM * 0.65);
    const probeX = x + fwdX * probeDist;
    const probeZ = z + fwdZ * probeDist;

    let bestMatch: ActiveStopZoneMatch | null = null;
    let bestAhead = false;
    let bestDist = Infinity;

    const collectTwoPoints = (
      grid: Map<number, Map<number, StopZoneSpec[]>>,
      out: Set<StopZoneSpec>,
    ): void => {
      out.clear();
      const cx0 = Math.floor(x / CELL_SIZE_M);
      const cz0 = Math.floor(z / CELL_SIZE_M);
      const cx1 = Math.floor(probeX / CELL_SIZE_M);
      const cz1 = Math.floor(probeZ / CELL_SIZE_M);
      for (const [cx, cz] of [
        [cx0, cz0],
        [cx1, cz1],
      ] as const) {
        for (let dx = -1; dx <= 1; dx++) {
          const col = grid.get(cx + dx);
          if (!col) {
            continue;
          }
          for (let dz = -1; dz <= 1; dz++) {
            const bucket = col.get(cz + dz);
            if (!bucket) {
              continue;
            }
            for (let i = 0; i < bucket.length; i++) {
              out.add(bucket[i]);
            }
          }
        }
      }
    };

    const evaluateCandidate = (zone: StopZoneSpec): void => {
      const headingDot = fwdX * zone.dirX + fwdZ * zone.dirZ;
      if (headingDot < 0.45) {
        return;
      }
      const rx = x - zone.x;
      const rz = z - zone.z;
      const forwardProj = rx * zone.dirX + rz * zone.dirZ;
      const lateralOffset = Math.abs(rx * zone.dirZ - rz * zone.dirX);
      const isInLookahead =
        forwardProj >= -lookaheadM &&
        forwardProj <= zone.maxForwardM &&
        lateralOffset <= zone.maxLateralM;
      if (!isInLookahead) {
        return;
      }
      const signedPosFromStopLineM = forwardProj - zone.stopLineForwardM;
      const distToLine = Math.abs(signedPosFromStopLineM);
      const isAhead = signedPosFromStopLineM <= 0.5;
      const isBetter =
        !bestMatch || (isAhead && !bestAhead) || (isAhead === bestAhead && distToLine < bestDist);
      if (isBetter) {
        bestMatch = {
          zone,
          signedPosFromStopLineM,
          distanceToStopLineM: distToLine,
        };
        bestAhead = isAhead;
        bestDist = distToLine;
      }
    };

    collectTwoPoints(this.signStopGrid, this.scratchUpcomingStopSet);
    for (const zone of this.scratchUpcomingStopSet) {
      evaluateCandidate(zone);
    }
    collectTwoPoints(this.junctionStopGrid, this.scratchUpcomingStopSet);
    for (const zone of this.scratchUpcomingStopSet) {
      evaluateCandidate(zone);
    }

    return bestMatch;
  }

  /**
   * 車両進行方向前方の最高速度標識 (323) を先読みし、最も厳しい制限速度と停止距離を返す。
   */
  public queryUpcomingSpeedLimit(
    x: number,
    z: number,
    headingRad: number,
    lookaheadM = 55.0,
  ): { speedLimitKmh: number; distanceM: number } | null {
    const fwdX = Math.sin(headingRad);
    const fwdZ = Math.cos(headingRad);
    const probeDist = Math.min(34.0, lookaheadM * 0.65);
    const probeX = x + fwdX * probeDist;
    const probeZ = z + fwdZ * probeDist;

    this.scratchUpcomingSpeedSet.clear();
    const cx0 = Math.floor(x / CELL_SIZE_M);
    const cz0 = Math.floor(z / CELL_SIZE_M);
    const cx1 = Math.floor(probeX / CELL_SIZE_M);
    const cz1 = Math.floor(probeZ / CELL_SIZE_M);
    for (const [cx, cz] of [
      [cx0, cz0],
      [cx1, cz1],
    ] as const) {
      for (let dx = -1; dx <= 1; dx++) {
        const col = this.speedSignGrid.get(cx + dx);
        if (!col) {
          continue;
        }
        for (let dz = -1; dz <= 1; dz++) {
          const bucket = col.get(cz + dz);
          if (!bucket) {
            continue;
          }
          for (let i = 0; i < bucket.length; i++) {
            this.scratchUpcomingSpeedSet.add(bucket[i]);
          }
        }
      }
    }

    let bestLimitKmh = Infinity;
    let bestDistM = Infinity;
    for (const zone of this.scratchUpcomingSpeedSet) {
      const headingDot = fwdX * zone.dirX + fwdZ * zone.dirZ;
      if (headingDot < 0.5) {
        continue;
      }
      const rx = x - zone.x;
      const rz = z - zone.z;
      const forwardProj = rx * zone.dirX + rz * zone.dirZ;
      const lateralOffset = Math.abs(rx * zone.dirZ - rz * zone.dirX);
      const isInRange =
        forwardProj >= -lookaheadM &&
        forwardProj <= zone.maxForwardM &&
        lateralOffset <= zone.maxLateralM;
      if (!isInRange) {
        continue;
      }
      const distanceM = Math.max(0, -forwardProj);
      const isStricter =
        zone.speedLimitKmh < bestLimitKmh ||
        (zone.speedLimitKmh === bestLimitKmh && distanceM < bestDistM);
      if (isStricter) {
        bestLimitKmh = zone.speedLimitKmh;
        bestDistM = distanceM;
      }
    }

    if (!Number.isFinite(bestLimitKmh)) {
      return null;
    }
    return { speedLimitKmh: bestLimitKmh, distanceM: bestDistM };
  }
}
