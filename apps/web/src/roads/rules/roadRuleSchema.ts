import { z } from "zod";
import {
  BoundaryLineStyleSchema,
  CenterFeatureTypeSchema,
  LaneArrowTypeSchema,
} from "../lanes/laneSchema";

/**
 * 日本の道路交通法・道路構造令・標識令（道路標識、区画線及び道路標示に関する命令）
 * 準拠ルールエンジンの Zod スキーマ＆型定義（SSOT）
 */

export const RoadCategorySchema = z.enum([
  "urban_arterial", // 市街地幹線道路（道路構造令 第4種第1・2級）
  "local_street", // 区画道路・細街路（道路構造令 第4種第3・4級）
  "expressway", // 自動車専用道路・高速道路（道路構造令 第1・2種）
]);
export type RoadCategory = z.infer<typeof RoadCategorySchema>;

export const RoadGeometryKindSchema = z.enum(["straight", "curved", "arterial_polyline"]);
export type RoadGeometryKind = z.infer<typeof RoadGeometryKindSchema>;

export const RoadLawStatuteSchema = z.enum([
  "road_traffic_act", // 道路交通法
  "road_structure_ordinance", // 道路構造令
  "marking_order", // 道路標識、区画線及び道路標示に関する命令（標識令）
  "barrier_free_standard", // 移動等円滑化基準 / JIS T 9251（視覚障害者誘導用ブロック）
  "signal_control_spec", // 道路交通法施行令第2条・交通信号制御機仕様書
]);
export type RoadLawStatute = z.infer<typeof RoadLawStatuteSchema>;

export const RoadRuleSeveritySchema = z.enum(["error", "warning"]);
export type RoadRuleSeverity = z.infer<typeof RoadRuleSeveritySchema>;

export const MarkingColorSchema = z.enum(["white", "yellow", "none"]);
export type MarkingColor = z.infer<typeof MarkingColorSchema>;

export const MarkingPatternSchema = z.enum(["solid", "dashed", "double_solid", "none"]);
export type MarkingPattern = z.infer<typeof MarkingPatternSchema>;

export const ZebraZoneInputSchema = z.object({
  centerPosM: z.number().finite(),
  lengthM: z.number().positive(),
  widthM: z.number().positive().default(0.75),
});
export type ZebraZoneInput = z.infer<typeof ZebraZoneInputSchema>;

/**
 * 道路ルールエンジンへの入力仕様（直線・曲線・大東京幹線で共通）
 */
export const RoadRuleInputSchema = z.object({
  roadId: z.string().min(1).default("unnamed-road"),
  roadName: z.string().min(1).optional(),
  category: RoadCategorySchema.default("urban_arterial"),
  geometryKind: RoadGeometryKindSchema.default("straight"),
  /** セグメント長（m） */
  lengthM: z.number().positive(),
  /** 片側車線数（対称道路の基準値） */
  lanesPerDirection: z.number().int().min(1).max(6),
  /** 順方向車線数（非対称・一方通行時の上書き） */
  inboundLaneCount: z.number().int().min(0).max(6).optional(),
  /** 対向方向車線数（非対称・一方通行時の上書き） */
  oncomingLaneCount: z.number().int().min(0).max(6).optional(),
  /** 1車線幅員（m） */
  laneWidthM: z.number().positive(),
  /** 路肩・側帯幅員（m） */
  shoulderWidthM: z.number().min(0).default(0.75),
  /** 中央分離帯幅員（m: 0 はペイント中央線） */
  medianWidthM: z.number().min(0).default(0),
  /** 歩道幅員（m: 0 は歩道なし） */
  sidewalkWidthM: z.number().min(0).default(0),
  /** 制限速度（km/h） */
  speedLimitKmh: z.number().int().min(20).max(120).default(50),
  /** 中央線を描画するか */
  hasCenterLine: z.boolean().default(true),
  /** 黄色中央線（追越のための右側部分はみ出し通行禁止）の指定 */
  hasYellowCenterLine: z.boolean().optional(),
  /** 橙黄色複線中央線の指定 */
  hasDoubleYellowCenterLine: z.boolean().optional(),
  /** 白複線中央線の明示指定 */
  hasDoubleWhiteCenterLine: z.boolean().optional(),
  /** 中央線種別の明示上書き（カタログ等） */
  centerFeatureOverride: CenterFeatureTypeSchema.optional(),
  /** 車線境界線（白破線）を描画するか */
  hasLaneDividers: z.boolean().default(true),
  /** 車道外側線を描画するか */
  hasShoulderLines: z.boolean().default(true),
  /** 横断歩道の有無 */
  hasCrosswalks: z.boolean().default(false),
  /** 停止線の有無 */
  hasStopLines: z.boolean().default(true),
  /** 信号機の有無（無信号横断歩道のみダイヤマーク 210 を配置） */
  hasTrafficLights: z.boolean().default(true),
  /** 路面「止まれ」標示の有無 */
  hasStopText: z.boolean().default(false),
  /**
   * 横断歩道中心位置の配列（straight はセグメント中心基準 Z、curved / arterial_polyline は始端基準弧長 s）
   */
  crosswalkPositionsM: z.array(z.number().finite()).default([]),
  /** 導流帯（ゼブラゾーン）の明示指定（未指定時は条件に応じて自動配置） */
  zebraZones: z.array(ZebraZoneInputSchema).optional(),
  /** 導流帯の自動配置を許可するか（複数車線・横断歩道ありの直線道路等） */
  autoZebraZone: z.boolean().default(false),
  /** セグメント端部の白線除外バッファ（m） */
  segmentEndExclusionBufferM: z.number().min(0).default(1.5),
  /** 横断歩道周辺の縦方向白線除外半幅（m） */
  crosswalkExclusionHalfSpanM: z.number().min(3.5).default(5.2),
  /** 自動正規化（幅員クランプ・複数車線への黄中央線自動補正等）を適用するか */
  autoNormalize: z.boolean().default(false),
  /** 設計速度（km/h: 未指定時は speedLimitKmh を基準とする） */
  designSpeedKmh: z.number().int().min(20).max(120).optional(),
  /** 平面曲線半径（m: 指定時に道路構造令 第15条の最小曲線半径を検証） */
  curveRadiusM: z.number().positive().optional(),
  /** 縦断勾配（%: 指定時に道路構造令 第20条の上限勾配と制動視距補正を検証） */
  longitudinalGradePercent: z.number().min(0).max(25).optional(),
  /** 道路に併設される最高速度標識 (323) の指定値（km/h: 路面標示・制限速度との同期検証用） */
  postedSpeedSignKmh: z.number().int().min(10).max(120).optional(),
  /** 一時停止標識 (330) が設置されているか（常時信号機との競合・停止線有無の検証用） */
  hasStopSign: z.boolean().optional(),
});
export type RoadRuleInput = z.input<typeof RoadRuleInputSchema>;
export type ParsedRoadRuleInput = z.infer<typeof RoadRuleInputSchema>;

/**
 * 交差点ルールエンジンへの入力仕様
 */
export const IntersectionRuleInputSchema = z.object({
  intersectionId: z.string().min(1).default("unnamed-intersection"),
  name: z.string().min(1).optional(),
  widthXM: z.number().positive(),
  depthZM: z.number().positive(),
  lanesX: z.number().int().min(1).max(6).default(2),
  lanesZ: z.number().int().min(1).max(6).default(2),
  hasCrosswalks: z.boolean().default(true),
  crosswalkN: z.boolean().default(true),
  crosswalkS: z.boolean().default(true),
  crosswalkE: z.boolean().default(true),
  crosswalkW: z.boolean().default(true),
  hasStopLines: z.boolean().default(true),
  hasCenterDiamond: z.boolean().optional(),
  hasGuideDots: z.boolean().default(true),
  isScramble: z.boolean().default(false),
  hasTrafficLights: z.boolean().default(true),
  cornerFilletRadiusM: z.number().min(0).default(4.0),
  /** 交差点への標準進入速度（km/h: 黄信号・全赤クリアランス推奨値計算用） */
  approachSpeedKmh: z.number().int().min(20).max(100).default(50),
  /** 横断歩道接続部に JIS T 9251 点字警告ブロックを備えるか */
  hasTactilePaving: z.boolean().default(true),
  /** 信号制御の黄信号時間（秒: 指定時に道交法施行令第2条のクリアランス最小時間を検証） */
  signalYellowSec: z.number().positive().optional(),
  /** 信号制御の全赤クリアランス時間（秒: 指定時に排他全赤時間を検証） */
  signalAllRedSec: z.number().min(0).optional(),
});
export type IntersectionRuleInput = z.input<typeof IntersectionRuleInputSchema>;
export type ParsedIntersectionRuleInput = z.infer<typeof IntersectionRuleInputSchema>;

/**
 * 縦方向区画線（中央線・車線境界線・外側線）の自動計算仕様
 */
export interface ComputedLineSpec {
  style: z.infer<typeof CenterFeatureTypeSchema> | z.infer<typeof BoundaryLineStyleSchema>;
  color: MarkingColor;
  pattern: MarkingPattern;
  lineWidthM: number;
  /** 複線時の2本間の隙間（m）。単線は 0 */
  doubleGapM: number;
  /** 破線時の線長（m）。実線は 0 */
  dashLengthM: number;
  /** 破線時の空白長（m）。実線は 0 */
  gapLengthM: number;
  /** 複線・単線の各ストライプの中心オフセット（線中心からの相対値 m） */
  stripeOffsetsM: number[];
}

export interface ComputedLaneSlot {
  laneIndex: number;
  direction: "inbound" | "oncoming";
  centerX: number;
  widthM: number;
  innerBoundaryX: number;
  outerBoundaryX: number;
  arrowType: z.infer<typeof LaneArrowTypeSchema>;
  rotationY: number;
}

export interface ComputedCrosswalkSpec {
  positionM: number;
  depthM: number;
  spanWidthM: number;
  stripeWidthM: number;
  stripeGapM: number;
  stripePitchM: number;
  stripeOffsetsM: number[];
  /** 横断歩道中心から停止線中心までの距離（m） */
  stopLineOffsetFromCenterM: number;
}

export interface ComputedStopLineSpec {
  positionM: number;
  direction: "inbound" | "oncoming";
  widthM: number;
  distanceFromCrosswalkEdgeM: number;
  innerOffsetX: number;
  outerOffsetX: number;
}

export interface ComputedZebraZoneSpec {
  centerPosM: number;
  lengthM: number;
  widthM: number;
  borderWidthM: number;
  stripeWidthM: number;
  stripePitchM: number;
  stripeAngleRad: number;
  stripeCount: number;
  excludeRange: [number, number];
}

export interface ComputedArrowPlacement {
  laneIndex: number;
  direction: "inbound" | "oncoming";
  centerX: number;
  positionM: number;
  distanceBeforeStopLineM: number;
  arrowType: z.infer<typeof LaneArrowTypeSchema>;
  rotationY: number;
}

export interface ComputedDiamondPlacement {
  laneIndex: number;
  direction: "inbound" | "oncoming";
  centerX: number;
  positionM: number;
  distanceBeforeCrosswalkM: number;
  lengthM: number;
  widthM: number;
  strokeWidthM: number;
}

export interface ComputedSpeedMarkingPlacement {
  laneIndex: number;
  direction: "inbound" | "oncoming";
  centerX: number;
  positionM: number;
  speedLimitKmh: number;
  rotationY: number;
}

export interface ComputedStopTextPlacement {
  laneIndex: number;
  direction: "inbound" | "oncoming";
  centerX: number;
  positionM: number;
  rotationY: number;
}

/**
 * ルールエンジンが生成する単一道路セグメントの完全な描画・配置計画（SSOT）
 */
export interface RoadRulePlan {
  roadId: string;
  roadName: string;
  category: RoadCategory;
  geometryKind: RoadGeometryKind;
  lengthM: number;
  lanesPerDirection: number;
  inboundLaneCount: number;
  oncomingLaneCount: number;
  /** 入力時の車線幅員（検証用） */
  rawLaneWidthM: number;
  /** 計画上の実効車線幅員（autoNormalize=true 時は法令範囲へクランプ済み） */
  laneWidthM: number;
  shoulderWidthM: number;
  medianWidthM: number;
  sidewalkWidthM: number;
  carriagewayWidthM: number;
  halfCarriagewayWidthM: number;
  halfDriveableWidthM: number;
  speedLimitKmh: number;
  hasTrafficLights: boolean;
  /** 中央線（標識令 205 / 102の2） */
  centerLine: ComputedLineSpec;
  /** 車線境界線（標識令 109 / 102の2） */
  laneDivider: ComputedLineSpec;
  /** 進路変更禁止黄色実線（規制標示 102の2 / 道交法第26条の2） */
  noLaneChange: {
    lineWidthM: number;
    targetLengthM: number;
    inboundRanges: Array<[number, number]>;
    oncomingRanges: Array<[number, number]>;
  };
  /** 車道外側線（区画線 201） */
  shoulderLine: ComputedLineSpec & {
    offsetsM: [number, number];
  };
  /** 車線境界線の横方向オフセット一覧（昇順） */
  laneDividerOffsetsM: number[];
  /** 全車線スロット */
  lanes: ComputedLaneSlot[];
  /** 横断歩道・端部による縦方向白線除外区間 */
  crosswalkExcludeRanges: Array<[number, number]>;
  /** 中央線専用の除外区間（横断歩道 + 導流帯） */
  centerLineExcludeRanges: Array<[number, number]>;
  /** 自動計算された横断歩道一覧 */
  crosswalks: ComputedCrosswalkSpec[];
  /** 自動計算された停止線一覧 */
  stopLines: ComputedStopLineSpec[];
  /** 自動計算された導流帯（ゼブラゾーン）一覧 */
  zebraZones: ComputedZebraZoneSpec[];
  /** 自動計算された進行方向別通行区分矢印一覧 */
  laneArrows: ComputedArrowPlacement[];
  /** 自動計算された横断歩道予告ダイヤマーク一覧（無信号横断歩道のみ） */
  crosswalkDiamonds: ComputedDiamondPlacement[];
  /** 自動計算された路面最高速度標示一覧 */
  speedMarkings: ComputedSpeedMarkingPlacement[];
  /** 自動計算された路面「止まれ」標示一覧 */
  stopTexts: ComputedStopTextPlacement[];
  /** 道路構造令 第19条 準拠の制動視距（m） */
  stoppingSightDistanceM: number;
  /** 道路構造令 第15条 準拠の推奨最小曲線半径（m） */
  recommendedMinCurveRadiusM: number;
  /** 道路構造令 第20条 準拠の許容最大縦断勾配（%） */
  maxAllowedGradePercent: number;
  /** 実効の路面「止まれ」標示有無（autoNormalize 反映後） */
  hasStopText: boolean;
}

export interface ComputedIntersectionCrosswalkArm {
  side: "north" | "south" | "east" | "west";
  enabled: boolean;
  lanesPerDirection: number;
  depthM: number;
  spanWidthM: number;
  stripeWidthM: number;
  stripeGapM: number;
  stripeOffsetsM: number[];
  crosswalkCenterOffsetM: number;
  stopLineWidthM: number;
  stopLineDistanceFromCrosswalkEdgeM: number;
  stopLineOffsetM: number;
}

/**
 * ルールエンジンが生成する交差点の標示配置計画（SSOT）
 */
export interface IntersectionRulePlan {
  intersectionId: string;
  name: string;
  widthXM: number;
  depthZM: number;
  lanesX: number;
  lanesZ: number;
  hasCrosswalks: boolean;
  hasStopLines: boolean;
  hasCenterDiamond: boolean;
  hasGuideDots: boolean;
  isScramble: boolean;
  hasTrafficLights: boolean;
  cornerFilletRadiusM: number;
  crosswalkDepthM: number;
  stripeWidthM: number;
  stripeGapM: number;
  stopLineDistanceFromCrosswalkEdgeM: number;
  arms: {
    north: ComputedIntersectionCrosswalkArm;
    south: ComputedIntersectionCrosswalkArm;
    east: ComputedIntersectionCrosswalkArm;
    west: ComputedIntersectionCrosswalkArm;
  };
  /** 横断歩道接続部の点字警告ブロック有無 */
  hasTactilePaving: boolean;
  /** 進入速度から算出した推奨黄信号時間（秒） */
  recommendedYellowSec: number;
  /** 交差点幅員と進入速度から算出した推奨全赤クリアランス時間（秒） */
  recommendedAllRedClearanceSec: number;
  /** 入力指定された黄信号時間（秒） */
  signalYellowSec?: number;
  /** 入力指定された全赤クリアランス時間（秒） */
  signalAllRedSec?: number;
}

/**
 * 法令ルールチェック結果の違反項目
 */
export interface RoadRuleViolation {
  ruleId: string;
  statute: RoadLawStatute;
  article: string;
  severity: RoadRuleSeverity;
  targetId: string;
  message: string;
  actualValue?: string | number;
  expectedValue?: string | number;
  suggestion?: string;
}

/**
 * 法令ルールチェックレポート
 */
export interface RoadRuleCheckReport {
  passed: boolean;
  checkedRulesCount: number;
  errorCount: number;
  warningCount: number;
  violations: RoadRuleViolation[];
}

export interface RoadEvaluationResult {
  plan: RoadRulePlan;
  report: RoadRuleCheckReport;
}

export interface IntersectionEvaluationResult {
  plan: IntersectionRulePlan;
  report: RoadRuleCheckReport;
}
