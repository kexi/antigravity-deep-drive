import type { CreatedRoadSignInstance } from "../roadSignSystem";
import type { LaneGraph, LaneGraphEdge } from "../lanes/laneSchema";
import type { SidewalkSystem } from "../sidewalks/sidewalkSystem";
import type { TrafficSignalController } from "../signals/trafficSignalController";
import { summarizeViolations, type RoadLawRule } from "./roadLawValidator";
import type { RoadRuleCheckReport, RoadRuleViolation } from "./roadRuleSchema";

export interface CrossDomainValidationContext {
  laneGraph: LaneGraph;
  signs: ReadonlyArray<CreatedRoadSignInstance>;
  signals: TrafficSignalController;
  sidewalks: SidewalkSystem;
}

const EPS = 1e-4;

function minDistanceToEdgeSamples(
  px: number,
  pz: number,
  edge: LaneGraphEdge,
): { dist: number; tx: number; tz: number; width: number } {
  let bestDistSq = Infinity;
  let bestTx = 0;
  let bestTz = 1;
  let bestWidth = 3.25;
  const samples = edge.samples;

  for (let i = 0; i < samples.length - 1; i++) {
    const a = samples[i];
    const b = samples[i + 1];
    const dx = b.x - a.x;
    const dz = b.z - a.z;
    const lenSq = dx * dx + dz * dz;
    const t =
      lenSq > 1e-8 ? Math.max(0, Math.min(1, ((px - a.x) * dx + (pz - a.z) * dz) / lenSq)) : 0;
    const cx = a.x + dx * t;
    const cz = a.z + dz * t;
    const dSq = (px - cx) ** 2 + (pz - cz) ** 2;
    if (dSq < bestDistSq) {
      bestDistSq = dSq;
      bestTx = a.tx * (1 - t) + b.tx * t;
      bestTz = a.tz * (1 - t) + b.tz * t;
      const tLen = Math.hypot(bestTx, bestTz);
      if (tLen > 1e-5) {
        bestTx /= tLen;
        bestTz /= tLen;
      }
      bestWidth = a.width * (1 - t) + b.width * t;
    }
  }

  return {
    dist: Math.sqrt(bestDistSq),
    tx: bestTx,
    tz: bestTz,
    width: bestWidth,
  };
}

/**
 * 標識・信号・歩道・車線グラフの 4 系統を横断検証する宣言的ルールカタログ。
 */
export const CROSS_DOMAIN_LAW_RULES: ReadonlyArray<RoadLawRule<CrossDomainValidationContext>> = [
  {
    id: "XDOM_LANE_ADJACENCY_SYMMETRY",
    statute: "road_traffic_act",
    article: "道路交通法 第20条（車線トポロジー整合）",
    severity: "error",
    description:
      "LaneGraph の隣接車線リンク（leftAdjacentLaneId / rightAdjacentLaneId）が対称であり、弧長 s が単調非減少であること",
    evaluate: ({ laneGraph }) => {
      const violations: RoadRuleViolation[] = [];
      const edgeById = new Map<string, LaneGraphEdge>();
      for (const edge of laneGraph.edges) {
        edgeById.set(edge.laneId, edge);
      }

      for (const edge of laneGraph.edges) {
        if (edge.leftAdjacentLaneId) {
          const leftNeighbor = edgeById.get(edge.leftAdjacentLaneId);
          const isAsymmetric = !leftNeighbor || leftNeighbor.rightAdjacentLaneId !== edge.laneId;
          if (isAsymmetric) {
            violations.push({
              ruleId: "XDOM_LANE_ADJACENCY_SYMMETRY",
              statute: "road_traffic_act",
              article: "道路交通法 第20条（車線トポロジー整合）",
              severity: "error",
              targetId: edge.laneId,
              message: `左隣接車線リンクが非対称です (${edge.laneId} -> ${edge.leftAdjacentLaneId})`,
              actualValue: leftNeighbor?.rightAdjacentLaneId ?? "missing",
              expectedValue: edge.laneId,
            });
          }
        }

        for (let i = 1; i < edge.samples.length; i++) {
          const isDecreasingArc = edge.samples[i].s < edge.samples[i - 1].s - EPS;
          if (isDecreasingArc) {
            violations.push({
              ruleId: "XDOM_LANE_ADJACENCY_SYMMETRY",
              statute: "road_traffic_act",
              article: "道路交通法 第20条（車線トポロジー整合）",
              severity: "error",
              targetId: edge.laneId,
              message: `車線サンプル弧長 s がインデックス ${i} で逆転しています`,
              actualValue: edge.samples[i].s,
              expectedValue: `>= ${edge.samples[i - 1].s}`,
            });
            break;
          }
        }
      }
      return violations;
    },
  },
  {
    id: "XDOM_SIGN_SPEED_LIMIT_MATCH",
    statute: "marking_order",
    article: "標識令 323（最高速度標識と車線制限速度同期）",
    severity: "warning",
    description:
      "最高速度標識 (323) が近傍の順方向走行車線（半径 18m 以内・角度差 55°以内）の制限速度と一致していること",
    evaluate: ({ laneGraph, signs }) => {
      if (laneGraph.edges.length === 0 || signs.length === 0) {
        return [];
      }
      const violations: RoadRuleViolation[] = [];
      const cosAngleThreshold = Math.cos((55 * Math.PI) / 180);

      for (const sign of signs) {
        const isSpeedSignWithValue =
          sign.spec.type === "speed_limit" && typeof sign.spec.speedLimit === "number";
        if (!isSpeedSignWithValue) {
          continue;
        }
        const [sx, , sz] = sign.spec.position;
        // 標識正面 (+Z 基準を rotationY 回転) は接近車両に正対するため、車両進行方向は逆向き
        const travelDirX = -Math.sin(sign.spec.rotationY);
        const travelDirZ = -Math.cos(sign.spec.rotationY);

        let bestEdge: LaneGraphEdge | null = null;
        let bestDist = 18.0;
        for (const edge of laneGraph.edges) {
          const hit = minDistanceToEdgeSamples(sx, sz, edge);
          const dot = hit.tx * travelDirX + hit.tz * travelDirZ;
          const isFacingMatched = dot >= cosAngleThreshold;
          if (isFacingMatched && hit.dist < bestDist) {
            bestDist = hit.dist;
            bestEdge = edge;
          }
        }

        if (bestEdge && bestEdge.speedLimit !== sign.spec.speedLimit) {
          violations.push({
            ruleId: "XDOM_SIGN_SPEED_LIMIT_MATCH",
            statute: "marking_order",
            article: "標識令 323（最高速度標識と車線制限速度同期）",
            severity: "warning",
            targetId: sign.id,
            message: `最高速度標識 (${sign.spec.speedLimit} km/h) と近傍車線 ${bestEdge.laneId} (${bestEdge.speedLimit} km/h) の制限速度が一致しません`,
            actualValue: sign.spec.speedLimit,
            expectedValue: bestEdge.speedLimit,
          });
        }
      }
      return violations;
    },
  },
  {
    id: "XDOM_SIGN_CARRIAGEWAY_CLEARANCE",
    statute: "road_structure_ordinance",
    article: "道路構造令（建築限界・標識支柱クリアランス）",
    severity: "error",
    description: "単柱式道路標識の支柱が走行車線中央帯（車線幅員の 38% 以内）へ侵入していないこと",
    evaluate: ({ laneGraph, signs }) => {
      if (laneGraph.edges.length === 0 || signs.length === 0) {
        return [];
      }
      const violations: RoadRuleViolation[] = [];
      for (const sign of signs) {
        const isPortalOrDelineator =
          sign.spec.type === "overhead_guide" || sign.spec.type === "delineator";
        if (isPortalOrDelineator) {
          continue;
        }
        const [sx, , sz] = sign.spec.position;
        for (const edge of laneGraph.edges) {
          const hit = minDistanceToEdgeSamples(sx, sz, edge);
          const clearanceM = hit.width * 0.38;
          const isIntrudingLane = hit.dist < clearanceM;
          if (isIntrudingLane) {
            violations.push({
              ruleId: "XDOM_SIGN_CARRIAGEWAY_CLEARANCE",
              statute: "road_structure_ordinance",
              article: "道路構造令（建築限界・標識支柱クリアランス）",
              severity: "error",
              targetId: sign.id,
              message: `道路標識 ${sign.id} が車線 ${edge.laneId} の走行空間（離隔 ${hit.dist.toFixed(2)}m < ${clearanceM.toFixed(2)}m）へ侵入しています`,
              actualValue: Number(hit.dist.toFixed(2)),
              expectedValue: `>= ${clearanceM.toFixed(2)}m`,
            });
            break;
          }
        }
      }
      return violations;
    },
  },
  {
    id: "XDOM_SIGNAL_SCRAMBLE_INTERLOCK",
    statute: "signal_control_spec",
    article: "道交法施行令 第2条・スクランブル信号制御仕様",
    severity: "error",
    description: "スクランブル交差点に設定された信号グループで歩行者専用青フェーズが有効であること",
    evaluate: ({ signals }) => {
      const violations: RoadRuleViolation[] = [];
      for (const inter of signals.getIntersectionSummaries()) {
        const isMissingScramblePhase = inter.isScramble && inter.timing.scramblePedGreenSec <= 0;
        if (isMissingScramblePhase) {
          violations.push({
            ruleId: "XDOM_SIGNAL_SCRAMBLE_INTERLOCK",
            statute: "signal_control_spec",
            article: "道交法施行令 第2条・スクランブル信号制御仕様",
            severity: "error",
            targetId: inter.intersectionId,
            message: `スクランブル交差点 ${inter.intersectionId} の scramblePedGreenSec が 0 です`,
            actualValue: inter.timing.scramblePedGreenSec,
            expectedValue: "> 0",
          });
        }
      }
      return violations;
    },
  },
  {
    id: "XDOM_SIDEWALK_CROSSWALK_CONTINUITY",
    statute: "barrier_free_standard",
    article: "移動等円滑化基準（歩道・切下げスロープ連続性）",
    severity: "warning",
    description:
      "都市歩道ネットワークが整備されている場合に横断歩道切下げスロープが確保されていること",
    evaluate: ({ laneGraph, sidewalks }) => {
      const summary = sidewalks.getNetworkSummary();
      const hasRoadAndSidewalk = laneGraph.edges.length > 0 && summary.totalSegments > 0;
      if (!hasRoadAndSidewalk) {
        return [];
      }
      const lacksCurbRamps = summary.totalRampCount <= 0;
      if (!lacksCurbRamps) {
        return [];
      }
      return [
        {
          ruleId: "XDOM_SIDEWALK_CROSSWALK_CONTINUITY",
          statute: "barrier_free_standard",
          article: "移動等円滑化基準（歩道・切下げスロープ連続性）",
          severity: "warning",
          targetId: "SidewalkNetwork",
          message: "歩道セグメントが登録されていますが交差点切下げスロープ（CurbRamp）が 0 件です",
          actualValue: summary.totalRampCount,
          expectedValue: "> 0",
        },
      ];
    },
  },
];

export function validateCrossDomainConsistency(
  ctx: CrossDomainValidationContext,
  rules: ReadonlyArray<RoadLawRule<CrossDomainValidationContext>> = CROSS_DOMAIN_LAW_RULES,
): RoadRuleCheckReport {
  const violations: RoadRuleViolation[] = [];
  for (const rule of rules) {
    violations.push(...rule.evaluate(ctx));
  }
  return summarizeViolations(rules.length, violations);
}
