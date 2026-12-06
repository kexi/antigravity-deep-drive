import { JAPANESE_ROAD_LAW_SPEC, resolveStopLineWidth } from "../lanes/japaneseRoadLawSpec";
import type {
  IntersectionRulePlan,
  ParsedRoadRuleInput,
  RoadLawStatute,
  RoadRuleCheckReport,
  RoadRulePlan,
  RoadRuleSeverity,
  RoadRuleViolation,
} from "./roadRuleSchema";

export interface RoadLawRule<TContext> {
  id: string;
  statute: RoadLawStatute;
  article: string;
  severity: RoadRuleSeverity;
  description: string;
  evaluate: (ctx: TContext) => RoadRuleViolation[];
}

export interface RoadValidationContext {
  input: ParsedRoadRuleInput;
  plan: RoadRulePlan;
}

const EPS = 1e-3;

function approxEqual(a: number, b: number, tol = EPS): boolean {
  return Math.abs(a - b) <= tol;
}

/**
 * 日本の道路交通法・道路構造令・標識令に基づく道路ルール定義カタログ
 */
export const ROAD_LAW_RULES: ReadonlyArray<RoadLawRule<RoadValidationContext>> = [
  {
    id: "RSO_ART5_LANE_WIDTH_MIN",
    statute: "road_structure_ordinance",
    article: "道路構造令 第5条",
    severity: "error",
    description: "車線幅員が法定下限（特例最小 2.75m / 市街地幹線標準 3.00m）を満たすこと",
    evaluate: ({ plan }) => {
      const minSpecial = JAPANESE_ROAD_LAW_SPEC.laneWidth.minLocalSpecialM;
      const isBelowAbsoluteMin = plan.laneWidthM < minSpecial - EPS;
      if (isBelowAbsoluteMin) {
        return [
          {
            ruleId: "RSO_ART5_LANE_WIDTH_MIN",
            statute: "road_structure_ordinance",
            article: "道路構造令 第5条",
            severity: "error",
            targetId: plan.roadId,
            message: `車線幅員 ${plan.laneWidthM.toFixed(2)}m が特例下限 ${minSpecial.toFixed(2)}m を下回っています`,
            actualValue: plan.laneWidthM,
            expectedValue: `>= ${minSpecial}m`,
            suggestion: `laneWidthM を ${minSpecial}m 以上へ引き上げるか autoNormalize: true を指定してください`,
          },
        ];
      }
      const isUrbanBelowStandard =
        plan.category === "urban_arterial" &&
        plan.laneWidthM < JAPANESE_ROAD_LAW_SPEC.laneWidth.minUrbanArterialM - EPS;
      if (isUrbanBelowStandard) {
        return [
          {
            ruleId: "RSO_ART5_LANE_WIDTH_MIN",
            statute: "road_structure_ordinance",
            article: "道路構造令 第5条",
            severity: "warning",
            targetId: plan.roadId,
            message: `市街地幹線の車線幅員 ${plan.laneWidthM.toFixed(2)}m が標準下限 ${JAPANESE_ROAD_LAW_SPEC.laneWidth.minUrbanArterialM.toFixed(2)}m 未満です（特例範囲内）`,
            actualValue: plan.laneWidthM,
            expectedValue: `>= ${JAPANESE_ROAD_LAW_SPEC.laneWidth.minUrbanArterialM}m`,
          },
        ];
      }
      return [];
    },
  },
  {
    id: "RSO_ART5_LANE_WIDTH_MAX",
    statute: "road_structure_ordinance",
    article: "道路構造令 第5条",
    severity: "error",
    description: "市街地道路の車線幅員が法定上限（3.50m）を超過していないこと",
    evaluate: ({ plan }) => {
      const maxUrban = JAPANESE_ROAD_LAW_SPEC.laneWidth.maxUrbanArterialM;
      const isExceedingMax = plan.laneWidthM > maxUrban + EPS;
      if (!isExceedingMax) {
        return [];
      }
      return [
        {
          ruleId: "RSO_ART5_LANE_WIDTH_MAX",
          statute: "road_structure_ordinance",
          article: "道路構造令 第5条",
          severity: "error",
          targetId: plan.roadId,
          message: `車線幅員 ${plan.laneWidthM.toFixed(2)}m が法定上限 ${maxUrban.toFixed(2)}m を超過しています`,
          actualValue: plan.laneWidthM,
          expectedValue: `<= ${maxUrban}m`,
          suggestion: `車線幅員を ${maxUrban}m 以下へクランプし、余剰幅員は路肩または中央分離帯へ配分してください`,
        },
      ];
    },
  },
  {
    id: "RSO_ART8_SHOULDER_WIDTH_MIN",
    statute: "road_structure_ordinance",
    article: "道路構造令 第8条",
    severity: "warning",
    description: "路肩・側帯幅員が最小確保基準（0.50m）を満たすこと",
    evaluate: ({ plan }) => {
      const isNarrowShoulder = plan.shoulderWidthM < 0.5 - EPS;
      if (!isNarrowShoulder) {
        return [];
      }
      return [
        {
          ruleId: "RSO_ART8_SHOULDER_WIDTH_MIN",
          statute: "road_structure_ordinance",
          article: "道路構造令 第8条",
          severity: "warning",
          targetId: plan.roadId,
          message: `路肩幅員 ${plan.shoulderWidthM.toFixed(2)}m が最小推奨値 0.50m を下回っています`,
          actualValue: plan.shoulderWidthM,
          expectedValue: ">= 0.50m",
        },
      ];
    },
  },
  {
    id: "RSO_ART11_SIDEWALK_WIDTH_MIN",
    statute: "road_structure_ordinance",
    article: "道路構造令 第11条",
    severity: "warning",
    description: "歩道を設ける場合の幅員が最小基準（1.50m）を満たすこと",
    evaluate: ({ plan }) => {
      const hasNarrowSidewalk = plan.sidewalkWidthM > 0 && plan.sidewalkWidthM < 1.5 - EPS;
      if (!hasNarrowSidewalk) {
        return [];
      }
      return [
        {
          ruleId: "RSO_ART11_SIDEWALK_WIDTH_MIN",
          statute: "road_structure_ordinance",
          article: "道路構造令 第11条",
          severity: "warning",
          targetId: plan.roadId,
          message: `歩道幅員 ${plan.sidewalkWidthM.toFixed(2)}m が最小基準 1.50m を下回っています`,
          actualValue: plan.sidewalkWidthM,
          expectedValue: ">= 1.50m",
        },
      ];
    },
  },
  {
    id: "RTA_ART17_LEFT_HAND_TRAFFIC",
    statute: "road_traffic_act",
    article: "道路交通法 第17条・第20条",
    severity: "error",
    description: "日本の左側通行原則（inbound=+X側、oncoming=-X側）に準拠した車線配置であること",
    evaluate: ({ plan }) => {
      const violations: RoadRuleViolation[] = [];
      for (const lane of plan.lanes) {
        const isInvalidInbound = lane.direction === "inbound" && lane.centerX <= 0;
        const isInvalidOncoming = lane.direction === "oncoming" && lane.centerX >= 0;
        if (isInvalidInbound || isInvalidOncoming) {
          violations.push({
            ruleId: "RTA_ART17_LEFT_HAND_TRAFFIC",
            statute: "road_traffic_act",
            article: "道路交通法 第17条・第20条",
            severity: "error",
            targetId: plan.roadId,
            message: `${lane.direction} 車線[${lane.laneIndex}] の中心X=${lane.centerX.toFixed(2)}m が左側通行原則に違反しています`,
            actualValue: lane.centerX,
            expectedValue: lane.direction === "inbound" ? "> 0" : "< 0",
          });
        }
      }
      return violations;
    },
  },
  {
    id: "RTA_ONEWAY_NO_CENTERLINE",
    statute: "road_traffic_act",
    article: "道路交通法・標識令 205",
    severity: "error",
    description: "一方通行道路（片側0車線）に対面中央線が描画されていないこと",
    evaluate: ({ plan }) => {
      const isOneWay = plan.inboundLaneCount === 0 || plan.oncomingLaneCount === 0;
      const hasCenterMarking = plan.centerLine.style !== "none";
      if (!isOneWay || !hasCenterMarking) {
        return [];
      }
      return [
        {
          ruleId: "RTA_ONEWAY_NO_CENTERLINE",
          statute: "road_traffic_act",
          article: "道路交通法・標識令 205",
          severity: "error",
          targetId: plan.roadId,
          message: `一方通行道路に中央線 (${plan.centerLine.style}) が設定されています`,
          actualValue: plan.centerLine.style,
          expectedValue: "none",
        },
      ];
    },
  },
  {
    id: "MO_205_MULTILANE_CENTERLINE_STYLE",
    statute: "marking_order",
    article: "標識令 205 / 102の2",
    severity: "error",
    description:
      "片側2車線以上の対面道路では単一黄色実線・白破線を中央線とせず、白実線・白複線・黄複線・中央分離帯のいずれかを用いること",
    evaluate: ({ input, plan }) => {
      const maxLanes = Math.max(plan.inboundLaneCount, plan.oncomingLaneCount);
      const isMultiLaneTwoWay =
        maxLanes >= 2 && plan.inboundLaneCount > 0 && plan.oncomingLaneCount > 0;
      if (!isMultiLaneTwoWay) {
        return [];
      }
      const hasDisallowedCenter =
        plan.centerLine.style === "yellow_solid" || plan.centerLine.style === "white_dashed";
      const hasExplicitInvalidYellowFlag =
        !input.autoNormalize &&
        Boolean(input.hasYellowCenterLine) &&
        !input.hasDoubleYellowCenterLine &&
        !input.hasDoubleWhiteCenterLine &&
        !input.centerFeatureOverride &&
        plan.medianWidthM <= 0;

      if (!hasDisallowedCenter && !hasExplicitInvalidYellowFlag) {
        return [];
      }
      return [
        {
          ruleId: "MO_205_MULTILANE_CENTERLINE_STYLE",
          statute: "marking_order",
          article: "標識令 205 / 102の2",
          severity: "error",
          targetId: plan.roadId,
          message: `片側${maxLanes}車線道路に不適切な中央線設定（style=${plan.centerLine.style}, hasYellowCenterLine=${Boolean(input.hasYellowCenterLine)}）が指定されています`,
          actualValue: plan.centerLine.style,
          expectedValue: "white_solid | double_white | double_yellow | raised_median",
          suggestion: "片側2車線以上では double_white または white_solid を使用してください",
        },
      ];
    },
  },
  {
    id: "MO_109_LANE_DIVIDER_PITCH",
    statute: "marking_order",
    article: "標識令 109（車両通行帯境界線）",
    severity: "error",
    description:
      "車両通行帯境界線の線幅（0.15m）と破線ピッチ（一般道 5m/5m・高速 8m/12m）が法定値に一致すること",
    evaluate: ({ plan }) => {
      const hasDivider = plan.laneDivider.style !== "none";
      if (!hasDivider) {
        return [];
      }
      const spec = JAPANESE_ROAD_LAW_SPEC.laneDivider;
      const expectedDash =
        plan.category === "expressway" ? spec.expresswayDashLengthM : spec.urbanDashLengthM;
      const expectedGap =
        plan.category === "expressway" ? spec.expresswayGapLengthM : spec.urbanGapLengthM;
      const isValid =
        approxEqual(plan.laneDivider.lineWidthM, spec.widthM) &&
        approxEqual(plan.laneDivider.dashLengthM, expectedDash) &&
        approxEqual(plan.laneDivider.gapLengthM, expectedGap);
      if (isValid) {
        return [];
      }
      return [
        {
          ruleId: "MO_109_LANE_DIVIDER_PITCH",
          statute: "marking_order",
          article: "標識令 109（車両通行帯境界線）",
          severity: "error",
          targetId: plan.roadId,
          message: `車両通行帯境界線の寸法（幅 ${plan.laneDivider.lineWidthM}m, 破線 ${plan.laneDivider.dashLengthM}m/${plan.laneDivider.gapLengthM}m）が法定値と一致しません`,
          actualValue: `${plan.laneDivider.lineWidthM}m (${plan.laneDivider.dashLengthM}/${plan.laneDivider.gapLengthM})`,
          expectedValue: `${spec.widthM}m (${expectedDash}/${expectedGap})`,
        },
      ];
    },
  },
  {
    id: "RTA_ART26_2_NO_LANE_CHANGE_APPROACH",
    statute: "road_traffic_act",
    article: "道路交通法 第26条の2・第30条 / 規制標示 102の2",
    severity: "error",
    description:
      "片側2車線以上の道路で十分な区間長がある場合、交差点・横断歩道手前に進路変更禁止（黄色実線 102の2, 最大30m）が設定されていること",
    evaluate: ({ plan }) => {
      const maxLanes = Math.max(plan.inboundLaneCount, plan.oncomingLaneCount);
      const requiresNoLaneChange = maxLanes >= 2 && plan.lengthM >= 25.0;
      if (!requiresNoLaneChange) {
        return [];
      }
      const totalRanges =
        plan.noLaneChange.inboundRanges.length + plan.noLaneChange.oncomingRanges.length;
      if (totalRanges === 0) {
        return [
          {
            ruleId: "RTA_ART26_2_NO_LANE_CHANGE_APPROACH",
            statute: "road_traffic_act",
            article: "道路交通法 第26条の2・第30条 / 規制標示 102の2",
            severity: "error",
            targetId: plan.roadId,
            message:
              "片側2車線以上のアプローチに進路変更禁止黄色実線（102の2）が設定されていません",
            expectedValue: "4.0m〜30.0m の進路変更禁止区間",
          },
        ];
      }
      const maxAllowed = JAPANESE_ROAD_LAW_SPEC.noLaneChange.standardLengthM + EPS;
      const allRanges = [...plan.noLaneChange.inboundRanges, ...plan.noLaneChange.oncomingRanges];
      for (const [lo, hi] of allRanges) {
        const len = hi - lo;
        if (len > maxAllowed) {
          return [
            {
              ruleId: "RTA_ART26_2_NO_LANE_CHANGE_APPROACH",
              statute: "road_traffic_act",
              article: "道路交通法 第26条の2・第30条 / 規制標示 102の2",
              severity: "error",
              targetId: plan.roadId,
              message: `進路変更禁止黄色実線長 ${len.toFixed(1)}m が標準上限 30.0m を超過しています`,
              actualValue: len,
              expectedValue: "<= 30.0m",
            },
          ];
        }
      }
      return [];
    },
  },
  {
    id: "MO_201_CROSSWALK_DIMENSIONS",
    statute: "marking_order",
    article: "標識令 201（横断歩道）",
    severity: "error",
    description:
      "横断歩道の縞幅（0.45m）・縞間隔（0.45m）・奥行（3.0〜5.0m）が法定規格に適合すること",
    evaluate: ({ plan }) => {
      const spec = JAPANESE_ROAD_LAW_SPEC.crosswalk;
      const violations: RoadRuleViolation[] = [];
      for (const cw of plan.crosswalks) {
        const isStripeValid =
          approxEqual(cw.stripeWidthM, spec.stripeWidthM) &&
          approxEqual(cw.stripeGapM, spec.stripeGapM);
        const isDepthValid = cw.depthM >= 3.0 - EPS && cw.depthM <= 5.0 + EPS;
        if (!isStripeValid || !isDepthValid) {
          violations.push({
            ruleId: "MO_201_CROSSWALK_DIMENSIONS",
            statute: "marking_order",
            article: "標識令 201（横断歩道）",
            severity: "error",
            targetId: plan.roadId,
            message: `横断歩道（pos=${cw.positionM.toFixed(1)}m）の寸法（縞幅=${cw.stripeWidthM}m, 間隔=${cw.stripeGapM}m, 奥行=${cw.depthM}m）が法定規格外です`,
            expectedValue: "縞幅 0.45m / 間隔 0.45m / 奥行 3.0〜5.0m",
          });
        }
      }
      return violations;
    },
  },
  {
    id: "MO_203_STOP_LINE_SPEC",
    statute: "marking_order",
    article: "標識令 203（停止線）",
    severity: "error",
    description:
      "停止線の線幅（片側2車線以上 0.45m / 1車線 0.30m）と横断歩道外縁からの離隔（1.0〜2.0m）が法定規格に適合すること",
    evaluate: ({ plan }) => {
      const expectedWidth = resolveStopLineWidth(
        Math.max(plan.inboundLaneCount, plan.oncomingLaneCount),
      );
      const minDist = JAPANESE_ROAD_LAW_SPEC.stopLine.minDistanceBeforeCrosswalkEdgeM;
      const maxDist = JAPANESE_ROAD_LAW_SPEC.stopLine.maxDistanceBeforeCrosswalkEdgeM;
      const violations: RoadRuleViolation[] = [];

      for (const st of plan.stopLines) {
        const isWidthValid = approxEqual(st.widthM, expectedWidth);
        const isDistValid =
          st.distanceFromCrosswalkEdgeM >= minDist - EPS &&
          st.distanceFromCrosswalkEdgeM <= maxDist + EPS;
        if (!isWidthValid || !isDistValid) {
          violations.push({
            ruleId: "MO_203_STOP_LINE_SPEC",
            statute: "marking_order",
            article: "標識令 203（停止線）",
            severity: "error",
            targetId: plan.roadId,
            message: `停止線（${st.direction}）の幅=${st.widthM}m または離隔=${st.distanceFromCrosswalkEdgeM}m が法定規格外です`,
            actualValue: `幅 ${st.widthM}m / 離隔 ${st.distanceFromCrosswalkEdgeM}m`,
            expectedValue: `幅 ${expectedWidth}m / 離隔 ${minDist}〜${maxDist}m`,
          });
        }
      }
      return violations;
    },
  },
  {
    id: "MO_210_DIAMOND_SIGNAL_EXCLUSION",
    statute: "marking_order",
    article: "標識令 210（横断歩道又は自転車横断帯あり）",
    severity: "error",
    description:
      "信号機のある横断歩道にダイヤマーク（◇）が配置されていないこと、および無信号横断歩道では30m/50m規定に従うこと",
    evaluate: ({ plan }) => {
      const hasForbiddenDiamonds = plan.hasTrafficLights && plan.crosswalkDiamonds.length > 0;
      if (hasForbiddenDiamonds) {
        return [
          {
            ruleId: "MO_210_DIAMOND_SIGNAL_EXCLUSION",
            statute: "marking_order",
            article: "標識令 210（横断歩道又は自転車横断帯あり）",
            severity: "error",
            targetId: plan.roadId,
            message: `信号機あり道路に横断歩道予告ダイヤマーク（◇）が ${plan.crosswalkDiamonds.length} 件配置されています`,
            actualValue: plan.crosswalkDiamonds.length,
            expectedValue: 0,
          },
        ];
      }
      const allowedDistances = JAPANESE_ROAD_LAW_SPEC.crosswalkDiamond.distancesBeforeCrosswalkM;
      for (const d of plan.crosswalkDiamonds) {
        const isAllowed = allowedDistances.some((ref) =>
          approxEqual(d.distanceBeforeCrosswalkM, ref),
        );
        if (!isAllowed) {
          return [
            {
              ruleId: "MO_210_DIAMOND_SIGNAL_EXCLUSION",
              statute: "marking_order",
              article: "標識令 210（横断歩道又は自転車横断帯あり）",
              severity: "error",
              targetId: plan.roadId,
              message: `ダイヤマーク（◇）の離隔 ${d.distanceBeforeCrosswalkM}m が法定 30m/50m に一致しません`,
              actualValue: d.distanceBeforeCrosswalkM,
              expectedValue: "30.0m or 50.0m",
            },
          ];
        }
      }
      return [];
    },
  },
  {
    id: "MO_110_ARROW_WITHIN_NO_LANE_CHANGE",
    statute: "marking_order",
    article: "標識令 110（進行方向別通行区分）",
    severity: "error",
    description: "進行方向別通行区分矢印が停止線手前30mの進路変更禁止区間内に収容されていること",
    evaluate: ({ plan }) => {
      const limit = JAPANESE_ROAD_LAW_SPEC.noLaneChange.standardLengthM;
      for (const arr of plan.laneArrows) {
        if (arr.distanceBeforeStopLineM >= limit) {
          return [
            {
              ruleId: "MO_110_ARROW_WITHIN_NO_LANE_CHANGE",
              statute: "marking_order",
              article: "標識令 110（進行方向別通行区分）",
              severity: "error",
              targetId: plan.roadId,
              message: `進行方向矢印の配置距離 ${arr.distanceBeforeStopLineM}m が進路変更禁止区間（${limit}m）を超えています`,
              actualValue: arr.distanceBeforeStopLineM,
              expectedValue: `< ${limit}m`,
            },
          ];
        }
      }
      return [];
    },
  },
  {
    id: "MO_208_2_ZEBRA_ZONE_SPEC",
    statute: "marking_order",
    article: "標識令 208の2（導流帯・ゼブラゾーン）",
    severity: "error",
    description:
      "導流帯（ゼブラゾーン）の外枠幅（0.15m）・斜線幅（0.45m）・ピッチ（1.5m）・角度（45°）が法定規格に適合すること",
    evaluate: ({ plan }) => {
      const spec = JAPANESE_ROAD_LAW_SPEC.zebraZone;
      const violations: RoadRuleViolation[] = [];
      for (const z of plan.zebraZones) {
        const isSpecValid =
          approxEqual(z.borderWidthM, spec.borderWidthM) &&
          approxEqual(z.stripeWidthM, spec.stripeWidthM) &&
          approxEqual(z.stripePitchM, spec.stripePitchM) &&
          approxEqual(z.stripeAngleRad, spec.stripeAngleRad);
        if (!isSpecValid) {
          violations.push({
            ruleId: "MO_208_2_ZEBRA_ZONE_SPEC",
            statute: "marking_order",
            article: "標識令 208の2（導流帯・ゼブラゾーン）",
            severity: "error",
            targetId: plan.roadId,
            message: `導流帯（pos=${z.centerPosM.toFixed(1)}m）の規格値が標識令 208の2 に適合していません`,
            expectedValue: "外枠 0.15m / 斜線幅 0.45m / ピッチ 1.5m / 角度 45°",
          });
        }
      }
      return violations;
    },
  },
];

/**
 * 交差点ルール定義カタログ
 */
export const INTERSECTION_LAW_RULES: ReadonlyArray<RoadLawRule<IntersectionRulePlan>> = [
  {
    id: "RSO_INTERSECTION_PAD_SIZE",
    statute: "road_structure_ordinance",
    article: "道路構造令 第27条",
    severity: "warning",
    description: "交差点平面サイズ（widthX / depthZ）が交差車線数の最小所要幅を満たすこと",
    evaluate: (plan) => {
      const minRequiredX = plan.lanesZ * 2 * JAPANESE_ROAD_LAW_SPEC.laneWidth.minLocalSpecialM;
      const minRequiredZ = plan.lanesX * 2 * JAPANESE_ROAD_LAW_SPEC.laneWidth.minLocalSpecialM;
      const isTooSmall = plan.widthXM < minRequiredX - EPS || plan.depthZM < minRequiredZ - EPS;
      if (!isTooSmall) {
        return [];
      }
      return [
        {
          ruleId: "RSO_INTERSECTION_PAD_SIZE",
          statute: "road_structure_ordinance",
          article: "道路構造令 第27条",
          severity: "warning",
          targetId: plan.intersectionId,
          message: `交差点サイズ (${plan.widthXM.toFixed(1)}m × ${plan.depthZM.toFixed(1)}m) が交差車線数の最小所要幅 (${minRequiredX.toFixed(1)}m × ${minRequiredZ.toFixed(1)}m) を下回っています`,
          actualValue: `${plan.widthXM}x${plan.depthZM}`,
          expectedValue: `>= ${minRequiredX.toFixed(1)}x${minRequiredZ.toFixed(1)}`,
        },
      ];
    },
  },
  {
    id: "MO_201_INTERSECTION_CROSSWALK",
    statute: "marking_order",
    article: "標識令 201（交差点横断歩道）",
    severity: "error",
    description:
      "交差点各アームの横断歩道が法定縞幅 0.45m・間隔 0.45m・奥行 3.0〜5.0m を満たすこと",
    evaluate: (plan) => {
      const spec = JAPANESE_ROAD_LAW_SPEC.crosswalk;
      const arms = [plan.arms.north, plan.arms.south, plan.arms.east, plan.arms.west];
      const violations: RoadRuleViolation[] = [];
      for (const arm of arms) {
        if (!arm.enabled) {
          continue;
        }
        const isValid =
          approxEqual(arm.stripeWidthM, spec.stripeWidthM) &&
          approxEqual(arm.stripeGapM, spec.stripeGapM) &&
          arm.depthM >= 3.0 - EPS &&
          arm.depthM <= 5.0 + EPS &&
          arm.stripeOffsetsM.length >= 2;
        if (!isValid) {
          violations.push({
            ruleId: "MO_201_INTERSECTION_CROSSWALK",
            statute: "marking_order",
            article: "標識令 201（交差点横断歩道）",
            severity: "error",
            targetId: `${plan.intersectionId}:${arm.side}`,
            message: `交差点 ${plan.name} (${arm.side}) の横断歩道寸法または縞本数が規格外です`,
            expectedValue: "縞幅 0.45m / 間隔 0.45m / 奥行 3.0〜5.0m / 縞2本以上",
          });
        }
      }
      return violations;
    },
  },
  {
    id: "MO_203_INTERSECTION_STOP_LINE",
    statute: "marking_order",
    article: "標識令 203（交差点停止線）",
    severity: "error",
    description: "交差点各アームの停止線幅・横断歩道離隔（1.0〜2.0m）が法定規格に適合すること",
    evaluate: (plan) => {
      if (!plan.hasStopLines) {
        return [];
      }
      const minDist = JAPANESE_ROAD_LAW_SPEC.stopLine.minDistanceBeforeCrosswalkEdgeM;
      const maxDist = JAPANESE_ROAD_LAW_SPEC.stopLine.maxDistanceBeforeCrosswalkEdgeM;
      const arms = [plan.arms.north, plan.arms.south, plan.arms.east, plan.arms.west];
      const violations: RoadRuleViolation[] = [];
      for (const arm of arms) {
        if (!arm.enabled) {
          continue;
        }
        const expectedW = resolveStopLineWidth(arm.lanesPerDirection);
        const isValid =
          approxEqual(arm.stopLineWidthM, expectedW) &&
          arm.stopLineDistanceFromCrosswalkEdgeM >= minDist - EPS &&
          arm.stopLineDistanceFromCrosswalkEdgeM <= maxDist + EPS;
        if (!isValid) {
          violations.push({
            ruleId: "MO_203_INTERSECTION_STOP_LINE",
            statute: "marking_order",
            article: "標識令 203（交差点停止線）",
            severity: "error",
            targetId: `${plan.intersectionId}:${arm.side}`,
            message: `交差点 ${plan.name} (${arm.side}) の停止線仕様が規格外です`,
            expectedValue: `幅 ${expectedW}m / 離隔 ${minDist}〜${maxDist}m`,
          });
        }
      }
      return violations;
    },
  },
  {
    id: "MO_SCRAMBLE_NO_CENTER_DIAMOND",
    statute: "marking_order",
    article: "標識令（スクランブル交差点運用）",
    severity: "warning",
    description: "スクランブル交差点では斜め横断歩道と競合する中心ダイヤを抑止すること",
    evaluate: (plan) => {
      const hasConflict = plan.isScramble && plan.hasCenterDiamond;
      if (!hasConflict) {
        return [];
      }
      return [
        {
          ruleId: "MO_SCRAMBLE_NO_CENTER_DIAMOND",
          statute: "marking_order",
          article: "標識令（スクランブル交差点運用）",
          severity: "warning",
          targetId: plan.intersectionId,
          message: `スクランブル交差点 ${plan.name} に中心ダイヤが有効化されています`,
          suggestion: "hasCenterDiamond を false にして斜め横断歩道との重複を避けてください",
        },
      ];
    },
  },
  {
    id: "RSO_CORNER_FILLET_RADIUS",
    statute: "road_structure_ordinance",
    article: "道路構造令 第27条（隅切り）",
    severity: "warning",
    description: "複数車線交差点の隅切り半径が 3.0m 以上確保されていること",
    evaluate: (plan) => {
      const isMajor = plan.lanesX >= 2 || plan.lanesZ >= 2;
      const isTooTight = isMajor && plan.cornerFilletRadiusM < 3.0 - EPS;
      if (!isTooTight) {
        return [];
      }
      return [
        {
          ruleId: "RSO_CORNER_FILLET_RADIUS",
          statute: "road_structure_ordinance",
          article: "道路構造令 第27条（隅切り）",
          severity: "warning",
          targetId: plan.intersectionId,
          message: `幹線交差点 ${plan.name} の隅切り半径 ${plan.cornerFilletRadiusM.toFixed(1)}m が推奨最小値 3.0m 未満です`,
          actualValue: plan.cornerFilletRadiusM,
          expectedValue: ">= 3.0m",
        },
      ];
    },
  },
];

function summarizeViolations(
  checkedRulesCount: number,
  violations: RoadRuleViolation[],
): RoadRuleCheckReport {
  let errorCount = 0;
  let warningCount = 0;
  for (const v of violations) {
    if (v.severity === "error") {
      errorCount += 1;
    } else {
      warningCount += 1;
    }
  }
  return {
    passed: errorCount === 0,
    checkedRulesCount,
    errorCount,
    warningCount,
    violations,
  };
}

export function validateRoadPlan(
  ctx: RoadValidationContext,
  rules: ReadonlyArray<RoadLawRule<RoadValidationContext>> = ROAD_LAW_RULES,
): RoadRuleCheckReport {
  const violations: RoadRuleViolation[] = [];
  for (const rule of rules) {
    violations.push(...rule.evaluate(ctx));
  }
  return summarizeViolations(rules.length, violations);
}

export function validateIntersectionPlan(
  plan: IntersectionRulePlan,
  rules: ReadonlyArray<RoadLawRule<IntersectionRulePlan>> = INTERSECTION_LAW_RULES,
): RoadRuleCheckReport {
  const violations: RoadRuleViolation[] = [];
  for (const rule of rules) {
    violations.push(...rule.evaluate(plan));
  }
  return summarizeViolations(rules.length, violations);
}

export function mergeRuleCheckReports(
  reports: ReadonlyArray<RoadRuleCheckReport>,
): RoadRuleCheckReport {
  let checkedRulesCount = 0;
  const violations: RoadRuleViolation[] = [];
  for (const r of reports) {
    checkedRulesCount += r.checkedRulesCount;
    violations.push(...r.violations);
  }
  return summarizeViolations(checkedRulesCount, violations);
}
