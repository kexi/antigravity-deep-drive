import { z } from "zod";
import type { SupportedLocale } from "../core/i18n";
import type { PedestrianSignalAspect, VehicleSignalAspect } from "../roads/signals/signalSchema";

/**
 * リアルタイム交通ルール・安全運転評価システムの Zod スキーマ＆メタデータカタログ（SSOT）
 */
export const DRIVING_RULE_IDS = [
  "red_light",
  "speed_excess",
  "wrong_way",
  "stop_line_failure",
  "no_lane_change",
  "turn_signal_omission",
  "sidewalk_intrusion",
  "collision",
] as const;

export const DrivingRuleIdSchema = z.enum(DRIVING_RULE_IDS);
export type DrivingRuleId = z.infer<typeof DrivingRuleIdSchema>;

export const DrivingRuleSeveritySchema = z.enum(["minor", "major", "critical"]);
export type DrivingRuleSeverity = z.infer<typeof DrivingRuleSeveritySchema>;

export const DrivingScoreGradeSchema = z.enum(["S", "A", "B", "C", "D"]);
export type DrivingScoreGrade = z.infer<typeof DrivingScoreGradeSchema>;

export interface DrivingRuleLocalizedText {
  ja: string;
  en: string;
  zh: string;
}

export interface DrivingRuleDefinition {
  id: DrivingRuleId;
  statuteArticle: string;
  severity: DrivingRuleSeverity;
  penaltyPoints: number;
  cooldownSec: number;
  title: DrivingRuleLocalizedText;
  description: DrivingRuleLocalizedText;
}

export const DRIVING_RULE_CATALOG: Readonly<Record<DrivingRuleId, DrivingRuleDefinition>> = {
  red_light: {
    id: "red_light",
    statuteArticle: "道路交通法 第7条",
    severity: "critical",
    penaltyPoints: 20,
    cooldownSec: 12,
    title: {
      ja: "信号無視",
      en: "Red Light Violation",
      zh: "闯红灯",
    },
    description: {
      ja: "赤信号または進行方向外の青矢印状態で交差点へ進入しました",
      en: "Entered an intersection against a red signal or non-matching arrow phase",
      zh: "在红灯或非对应箭头信号状态下驶入交叉路口",
    },
  },
  speed_excess: {
    id: "speed_excess",
    statuteArticle: "道路交通法 第22条",
    severity: "major",
    penaltyPoints: 8,
    cooldownSec: 10,
    title: {
      ja: "最高速度超過",
      en: "Speeding",
      zh: "超速行驶",
    },
    description: {
      ja: "道路および速度標識の指定する法定最高速度を超過しました",
      en: "Exceeded the posted or statutory road speed limit",
      zh: "超过了道路及限速标志规定的最高行驶速度",
    },
  },
  wrong_way: {
    id: "wrong_way",
    statuteArticle: "道路交通法 第17条第4項",
    severity: "major",
    penaltyPoints: 15,
    cooldownSec: 10,
    title: {
      ja: "逆走・右側通行",
      en: "Wrong-Way Driving",
      zh: "逆向行驶",
    },
    description: {
      ja: "日本の左側通行原則に反して対向車線を逆走しています",
      en: "Driving against traffic flow on the oncoming lane",
      zh: "违反日本靠左行驶原则在对向车道逆向行驶",
    },
  },
  stop_line_failure: {
    id: "stop_line_failure",
    statuteArticle: "道路交通法 第43条",
    severity: "major",
    penaltyPoints: 12,
    cooldownSec: 14,
    title: {
      ja: "指定場所一時不停止",
      en: "Failure to Stop",
      zh: "未停车让行",
    },
    description: {
      ja: "一時停止標識・停止線の手前で完全に停止せずに通過しました",
      en: "Failed to come to a complete stop before the stop line",
      zh: "在停车让行标志或停止线前未完全停车即通过",
    },
  },
  no_lane_change: {
    id: "no_lane_change",
    statuteArticle: "道路交通法 第26条の2第3項",
    severity: "minor",
    penaltyPoints: 10,
    cooldownSec: 8,
    title: {
      ja: "進路変更禁止違反",
      en: "Illegal Lane Change (Solid Yellow)",
      zh: "实线变道违规",
    },
    description: {
      ja: "交差点手前の進路変更禁止（黄色実線 102の2）区間で車線変更しました",
      en: "Changed lanes across a solid yellow no-lane-change zone before an intersection",
      zh: "在路口前的黄色实线禁止变更车道区域内强行变道",
    },
  },
  turn_signal_omission: {
    id: "turn_signal_omission",
    statuteArticle: "道路交通法 第53条",
    severity: "minor",
    penaltyPoints: 5,
    cooldownSec: 8,
    title: {
      ja: "合図不履行",
      en: "Turn Signal Omission",
      zh: "未打转向灯",
    },
    description: {
      ja: "進路変更または右左折時に必要な方向指示器の合図がありませんでした",
      en: "Changed lanes or turned without signaling",
      zh: "在变更车道或左右转弯时未按规定开启转向灯",
    },
  },
  sidewalk_intrusion: {
    id: "sidewalk_intrusion",
    statuteArticle: "道路交通法 第17条第1項",
    severity: "major",
    penaltyPoints: 15,
    cooldownSec: 8,
    title: {
      ja: "歩道通行違反",
      en: "Sidewalk Intrusion",
      zh: "驶入人行道",
    },
    description: {
      ja: "車道を外れて歩行者用の歩道区域へ進入して走行しました",
      en: "Drove onto a pedestrian sidewalk area outside the carriageway",
      zh: "偏离机动车道驶入行人专用人行道区域",
    },
  },
  collision: {
    id: "collision",
    statuteArticle: "道路交通法 第70条",
    severity: "critical",
    penaltyPoints: 25,
    cooldownSec: 6,
    title: {
      ja: "安全運転義務違反（衝突）",
      en: "Collision",
      zh: "碰撞事故",
    },
    description: {
      ja: "他車両または道路構造物・障害物との衝突を検出しました",
      en: "Detected a collision with traffic or roadside obstacles",
      zh: "检测到与其他车辆或道路设施发生碰撞",
    },
  },
};

export const DrivingRuleViolationEventSchema = z.object({
  id: z.string().min(1),
  ruleId: DrivingRuleIdSchema,
  severity: DrivingRuleSeveritySchema,
  statuteArticle: z.string().min(1),
  penaltyPoints: z.number().int().min(0),
  timestampMs: z.number().finite(),
  roadName: z.string(),
  speedKmh: z.number().finite(),
  speedLimitKmh: z.number().finite().nullable(),
  detail: z.string(),
  titleJa: z.string(),
  titleEn: z.string(),
  titleZh: z.string(),
});
export type DrivingRuleViolationEvent = z.infer<typeof DrivingRuleViolationEventSchema>;

export interface DrivingRuleHudSnapshot {
  enabled: boolean;
  score: number;
  grade: DrivingScoreGrade;
  totalViolations: number;
  cleanStreakMeters: number;
  totalDrivenMeters: number;
  currentRoadName: string | null;
  currentSpeedLimitKmh: number | null;
  isOverSpeedLimit: boolean;
  isWrongWayWarning: boolean;
  isOnSidewalkWarning: boolean;
  approachingSignalAspect: VehicleSignalAspect | null;
  approachingSignalPedAspect: PedestrianSignalAspect | null;
  approachingSignalDistanceM: number | null;
  approachingStopRequired: boolean;
  approachingStopDistanceM: number | null;
  inNoLaneChangeZone: boolean;
  activeToast: DrivingRuleViolationEvent | null;
  recentViolations: ReadonlyArray<DrivingRuleViolationEvent>;
}

export function computeDrivingScoreGrade(score: number): DrivingScoreGrade {
  const safeScore = Number.isFinite(score) ? score : 0;
  if (safeScore >= 95) {
    return "S";
  }
  if (safeScore >= 85) {
    return "A";
  }
  if (safeScore >= 70) {
    return "B";
  }
  if (safeScore >= 50) {
    return "C";
  }
  return "D";
}

export function getLocalizedViolationTitle(
  violation: Pick<DrivingRuleViolationEvent, "titleJa" | "titleEn" | "titleZh">,
  locale: SupportedLocale,
): string {
  if (locale === "en") {
    return violation.titleEn;
  }
  if (locale === "zh") {
    return violation.titleZh;
  }
  return violation.titleJa;
}
