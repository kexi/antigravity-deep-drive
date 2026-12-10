import { logger } from "../../core/logger";
import {
  CROSS_DOMAIN_LAW_RULES,
  validateCrossDomainConsistency,
  type CrossDomainValidationContext,
} from "./roadCrossDomainValidator";
import { computeIntersectionRulePlan, computeRoadRulePlan } from "./roadDimensionCalculator";
import {
  INTERSECTION_LAW_RULES,
  mergeRuleCheckReports,
  ROAD_LAW_RULES,
  validateIntersectionPlan,
  validateRoadPlan,
  type RoadLawRule,
  type RoadValidationContext,
} from "./roadLawValidator";
import {
  IntersectionRuleInputSchema,
  RoadRuleInputSchema,
  type IntersectionEvaluationResult,
  type IntersectionRuleInput,
  type IntersectionRulePlan,
  type RoadEvaluationResult,
  type RoadRuleCheckReport,
  type RoadRuleInput,
} from "./roadRuleSchema";

export interface RoadRuleEngineOptions {
  roadRules?: ReadonlyArray<RoadLawRule<RoadValidationContext>>;
  intersectionRules?: ReadonlyArray<RoadLawRule<IntersectionRulePlan>>;
  crossDomainRules?: ReadonlyArray<RoadLawRule<CrossDomainValidationContext>>;
  /** true のとき法令違反（error）検出時に構造化警告ログを出力する */
  logViolations?: boolean;
}

/**
 * 日本の道路交通法・道路構造令・標識令（道路標識、区画線及び道路標示に関する命令）
 * 準拠ルールエンジン（SSOT）。
 *
 * 責務:
 * 1. 道路の幅員・車線数・交差点設定を Zod スキーマで検証・正規化
 * 2. 白線・黄色線・実線・破線・停止線・横断歩道・導流帯・矢印・ダイヤの寸法・間隔・配置を自動計算
 * 3. 道交法・道路構造令・標識令に基づくルールチェックを実行し、構造化レポートを返却
 */
export class JapaneseRoadRuleEngine {
  private readonly roadRules: ReadonlyArray<RoadLawRule<RoadValidationContext>>;
  private readonly intersectionRules: ReadonlyArray<RoadLawRule<IntersectionRulePlan>>;
  private readonly crossDomainRules: ReadonlyArray<RoadLawRule<CrossDomainValidationContext>>;
  private readonly logViolations: boolean;

  constructor(options: RoadRuleEngineOptions = {}) {
    this.roadRules = options.roadRules ?? ROAD_LAW_RULES;
    this.intersectionRules = options.intersectionRules ?? INTERSECTION_LAW_RULES;
    this.crossDomainRules = options.crossDomainRules ?? CROSS_DOMAIN_LAW_RULES;
    this.logViolations = options.logViolations ?? false;
  }

  public evaluateRoad(rawInput: RoadRuleInput): RoadEvaluationResult {
    const parsedInput = RoadRuleInputSchema.parse(rawInput);
    const plan = computeRoadRulePlan(parsedInput);
    const report = validateRoadPlan({ input: parsedInput, plan }, this.roadRules);

    const shouldLog = this.logViolations && !report.passed;
    if (shouldLog) {
      logger.warn("road-rule-engine", "road.rule_violation", `道路法令違反を検出: ${plan.roadId}`, {
        roadId: plan.roadId,
        errorCount: report.errorCount,
        warningCount: report.warningCount,
        ruleIds: report.violations.map((v) => v.ruleId),
      });
    }

    return { plan, report };
  }

  public evaluateIntersection(rawInput: IntersectionRuleInput): IntersectionEvaluationResult {
    const parsedInput = IntersectionRuleInputSchema.parse(rawInput);
    const plan = computeIntersectionRulePlan(parsedInput);
    const report = validateIntersectionPlan(plan, this.intersectionRules);

    const shouldLog = this.logViolations && !report.passed;
    if (shouldLog) {
      logger.warn(
        "road-rule-engine",
        "intersection.rule_violation",
        `交差点法令違反を検出: ${plan.intersectionId}`,
        {
          intersectionId: plan.intersectionId,
          errorCount: report.errorCount,
          warningCount: report.warningCount,
          ruleIds: report.violations.map((v) => v.ruleId),
        },
      );
    }

    return { plan, report };
  }

  public evaluateNetwork(
    roads: ReadonlyArray<RoadRuleInput>,
    intersections: ReadonlyArray<IntersectionRuleInput> = [],
  ): {
    roads: RoadEvaluationResult[];
    intersections: IntersectionEvaluationResult[];
    report: RoadRuleCheckReport;
  } {
    return logger.withTrace("road-rule-engine", "network.evaluate", () => {
      const roadResults = roads.map((r) => this.evaluateRoad(r));
      const intersectionResults = intersections.map((i) => this.evaluateIntersection(i));
      const report = mergeRuleCheckReports([
        ...roadResults.map((r) => r.report),
        ...intersectionResults.map((i) => i.report),
      ]);
      logger.info("road-rule-engine", "network.evaluated", "道路網ルールエンジン評価完了", {
        roadCount: roadResults.length,
        intersectionCount: intersectionResults.length,
        passed: report.passed,
        errorCount: report.errorCount,
        warningCount: report.warningCount,
      });
      return {
        roads: roadResults,
        intersections: intersectionResults,
        report,
      };
    });
  }

  public evaluateCrossDomain(ctx: CrossDomainValidationContext): RoadRuleCheckReport {
    return logger.withTrace("road-rule-engine", "cross_domain.evaluate", () => {
      const report = validateCrossDomainConsistency(ctx, this.crossDomainRules);
      const shouldLog = this.logViolations && !report.passed;
      if (shouldLog) {
        logger.warn("road-rule-engine", "cross_domain.rule_violation", "4系統横断法令違反を検出", {
          errorCount: report.errorCount,
          warningCount: report.warningCount,
          ruleIds: report.violations.map((v) => v.ruleId),
        });
      }
      return report;
    });
  }
}

export const japaneseRoadRuleEngine = new JapaneseRoadRuleEngine();
