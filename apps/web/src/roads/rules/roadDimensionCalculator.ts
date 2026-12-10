import {
  JAPANESE_ROAD_LAW_SPEC,
  resolveCompliantLaneWidth,
  resolveNoLaneChangeSolidLength,
  resolveStopLineWidth,
} from "../lanes/japaneseRoadLawSpec";
import type { CenterFeatureType, LaneArrowType } from "../lanes/laneSchema";
import type {
  ComputedArrowPlacement,
  ComputedCrosswalkSpec,
  ComputedDiamondPlacement,
  ComputedIntersectionCrosswalkArm,
  ComputedLaneSlot,
  ComputedLineSpec,
  ComputedSpeedMarkingPlacement,
  ComputedStopLineSpec,
  ComputedStopTextPlacement,
  ComputedZebraZoneSpec,
  IntersectionRulePlan,
  ParsedIntersectionRuleInput,
  ParsedRoadRuleInput,
  RoadCategory,
  RoadGeometryKind,
  RoadRulePlan,
} from "./roadRuleSchema";

/**
 * 道路構造令 第19条 制動視距テーブル [設計速度 km/h, 基準制動視距 m]
 */
const STOPPING_SIGHT_DISTANCE_TABLE: ReadonlyArray<readonly [number, number]> = [
  [20, 20],
  [30, 30],
  [40, 40],
  [50, 55],
  [60, 75],
  [80, 110],
  [100, 160],
  [120, 210],
];

/**
 * 道路構造令 第15条 特例最小曲線半径テーブル [設計速度 km/h, 特例最小半径 m]
 */
const MIN_CURVE_RADIUS_TABLE: ReadonlyArray<readonly [number, number]> = [
  [20, 15],
  [30, 30],
  [40, 50],
  [50, 80],
  [60, 120],
  [80, 230],
  [100, 380],
  [120, 570],
];

function interpolateDesignTable(
  table: ReadonlyArray<readonly [number, number]>,
  speedKmh: number,
): number {
  const safeSpeed = Number.isFinite(speedKmh) ? speedKmh : table[0][0];
  const first = table[0];
  if (safeSpeed <= first[0]) {
    return first[1];
  }
  const last = table[table.length - 1];
  if (safeSpeed >= last[0]) {
    return last[1];
  }
  for (let i = 0; i < table.length - 1; i++) {
    const [s0, v0] = table[i];
    const [s1, v1] = table[i + 1];
    const isInSegment = safeSpeed >= s0 && safeSpeed <= s1;
    if (isInSegment) {
      const t = (safeSpeed - s0) / Math.max(1e-6, s1 - s0);
      return v0 + (v1 - v0) * t;
    }
  }
  return last[1];
}

/**
 * 道路構造令 第19条に基づく制動視距（m）を算出し、下り縦断勾配に応じた制動距離延長を加味する。
 */
export function computeStoppingSightDistanceM(
  speedKmh: number,
  longitudinalGradePercent = 0,
): number {
  const baseSightM = interpolateDesignTable(STOPPING_SIGHT_DISTANCE_TABLE, speedKmh);
  const safeGrade = Number.isFinite(longitudinalGradePercent)
    ? Math.abs(longitudinalGradePercent)
    : 0;
  // 下り勾配による摩擦係数低下分（g = grade/100）を安全側で補正する
  const gradeFactor = 1.0 + Math.min(0.25, safeGrade * 0.015);
  return Math.round(baseSightM * gradeFactor * 10) / 10;
}

/**
 * 道路構造令 第15条に基づく設計速度別の特例最小曲線半径（m）を算出する。
 */
export function computeMinimumCurveRadiusM(designSpeedKmh: number): number {
  return Math.round(interpolateDesignTable(MIN_CURVE_RADIUS_TABLE, designSpeedKmh) * 10) / 10;
}

/**
 * 道路構造令 第20条に基づく道路種別・設計速度別の縦断勾配特例上限（%）を返す。
 */
export function computeMaxLongitudinalGradePercent(
  designSpeedKmh: number,
  category: RoadCategory,
): number {
  const isLocalStreet = category === "local_street";
  if (isLocalStreet) {
    return 12;
  }
  const safeSpeed = Number.isFinite(designSpeedKmh) ? designSpeedKmh : 50;
  if (safeSpeed <= 50) {
    return 9;
  }
  if (safeSpeed <= 60) {
    return 8;
  }
  if (safeSpeed <= 80) {
    return 7;
  }
  return 6;
}

/**
 * 交差点幅員と進入速度から、道路交通法施行令・交通信号制御仕様に準拠した
 * 推奨黄信号時間および全赤クリアランス時間（秒）を算出する。
 */
export function computeRecommendedSignalClearance(
  intersectionSpanM: number,
  approachSpeedKmh: number,
): { yellowSec: number; allRedSec: number } {
  const safeSpeed = Math.max(
    20,
    Math.min(100, Number.isFinite(approachSpeedKmh) ? approachSpeedKmh : 50),
  );
  const rawYellow = safeSpeed <= 40 ? 3.0 : safeSpeed <= 50 ? 3.5 : safeSpeed <= 60 ? 4.0 : 4.5;
  const yellowSec = Math.max(2.5, Math.min(5.0, Math.round(rawYellow * 10) / 10));

  const safeSpan = Math.max(8.0, Number.isFinite(intersectionSpanM) ? intersectionSpanM : 20.0);
  const clearanceSpeedMps = Math.max(6.0, (safeSpeed / 3.6) * 0.72);
  const rawAllRed = safeSpan / clearanceSpeedMps;
  const allRedSec = Math.max(1.5, Math.min(4.0, Math.round(rawAllRed * 10) / 10));

  return { yellowSec, allRedSec };
}

/**
 * 日本の左側通行における標準的な進行方向別通行区分矢印（内側から外側へ index 0..n-1）を解決する。
 */
export function resolveDefaultLaneArrow(laneIndex: number, totalLanes: number): LaneArrowType {
  const isSingleLane = totalLanes <= 1;
  if (isSingleLane) {
    return "straight-left";
  }
  const isTwoLane = totalLanes === 2;
  if (isTwoLane) {
    return laneIndex === 0 ? "straight-right" : "straight-left";
  }
  const isInnermost = laneIndex === 0;
  if (isInnermost) {
    return "right";
  }
  const isOutermost = laneIndex === totalLanes - 1;
  if (isOutermost) {
    return "straight-left";
  }
  return "straight";
}

/**
 * 横断歩道の縞（ストライプ）中心オフセット配列を法定縞幅・間隔から自動計算する。
 */
export function computeCrosswalkStripeOffsets(
  usableSpanWidthM: number,
  stripeWidthM = JAPANESE_ROAD_LAW_SPEC.crosswalk.stripeWidthM,
  stripeGapM = JAPANESE_ROAD_LAW_SPEC.crosswalk.stripeGapM,
): number[] {
  const isTooNarrow = !Number.isFinite(usableSpanWidthM) || usableSpanWidthM < stripeWidthM;
  if (isTooNarrow) {
    return [];
  }
  const pitch = stripeWidthM + stripeGapM;
  const count = Math.max(1, Math.floor((usableSpanWidthM + stripeGapM) / pitch));
  const totalOccupied = count * stripeWidthM + (count - 1) * stripeGapM;
  const startOffset = -totalOccupied * 0.5 + stripeWidthM * 0.5;
  const offsets: number[] = [];
  for (let i = 0; i < count; i++) {
    offsets.push(startOffset + i * pitch);
  }
  return offsets;
}

/**
 * 道路種別・車線数・中央分離帯・フラグから、標識令（205 / 102の2）準拠の中央線仕様を自動解決する。
 */
export function computeCenterLineSpec(input: {
  category: RoadCategory;
  geometryKind: RoadGeometryKind;
  inboundLaneCount: number;
  oncomingLaneCount: number;
  medianWidthM: number;
  hasCenterLine: boolean;
  hasYellowCenterLine?: boolean;
  hasDoubleYellowCenterLine?: boolean;
  hasDoubleWhiteCenterLine?: boolean;
  centerFeatureOverride?: CenterFeatureType;
  autoNormalize?: boolean;
}): ComputedLineSpec {
  const isOneWay = input.inboundLaneCount === 0 || input.oncomingLaneCount === 0;
  const hasNoCenter = !input.hasCenterLine || isOneWay;
  if (hasNoCenter) {
    return {
      style: "none",
      color: "none",
      pattern: "none",
      lineWidthM: 0,
      doubleGapM: 0,
      dashLengthM: 0,
      gapLengthM: 0,
      stripeOffsetsM: [],
    };
  }

  const hasRaisedMedian = input.medianWidthM > 0;
  if (hasRaisedMedian) {
    return {
      style: "raised_median",
      color: "none",
      pattern: "none",
      lineWidthM: 0,
      doubleGapM: 0,
      dashLengthM: 0,
      gapLengthM: 0,
      stripeOffsetsM: [],
    };
  }

  const maxLanes = Math.max(input.inboundLaneCount, input.oncomingLaneCount);
  const isMultiLane = maxLanes >= 2;
  const spec = JAPANESE_ROAD_LAW_SPEC.centerLine;

  let resolvedStyle: CenterFeatureType;
  if (input.centerFeatureOverride) {
    resolvedStyle = input.centerFeatureOverride;
  } else if (input.hasDoubleWhiteCenterLine) {
    resolvedStyle = "double_white";
  } else if (input.hasDoubleYellowCenterLine) {
    resolvedStyle = "double_yellow";
  } else if (isMultiLane) {
    // 標識令 205: 片側2車線以上の幹線道路は白実線または白複線（double_white）とする。
    // 大東京幹線（arterial_polyline）は白複線、一般幹線は白実線を既定とする。
    const shouldUseDoubleWhite =
      input.geometryKind === "arterial_polyline" || input.category === "expressway";
    resolvedStyle = shouldUseDoubleWhite ? "double_white" : "white_solid";
  } else if (input.hasYellowCenterLine) {
    resolvedStyle = "yellow_solid";
  } else {
    resolvedStyle = "white_dashed";
  }

  // autoNormalize 有効時は複数車線への単一黄実線指定を白複線へ安全補正する
  const isInvalidMultiLaneYellow =
    input.autoNormalize && isMultiLane && resolvedStyle === "yellow_solid";
  if (isInvalidMultiLaneYellow) {
    resolvedStyle = "double_white";
  }

  const isDoubleWhite = resolvedStyle === "double_white";
  if (isDoubleWhite) {
    const lw = spec.doubleWhiteLineWidthM;
    const gap = spec.doubleWhiteGapM;
    const halfOffset = (gap + lw) * 0.5;
    return {
      style: "double_white",
      color: "white",
      pattern: "double_solid",
      lineWidthM: lw,
      doubleGapM: gap,
      dashLengthM: 0,
      gapLengthM: 0,
      stripeOffsetsM: [-halfOffset, halfOffset],
    };
  }

  const isDoubleYellow = resolvedStyle === "double_yellow";
  if (isDoubleYellow) {
    const lw = spec.doubleYellowLineWidthM;
    const gap = spec.doubleYellowGapM;
    const halfOffset = (gap + lw) * 0.5;
    return {
      style: "double_yellow",
      color: "yellow",
      pattern: "double_solid",
      lineWidthM: lw,
      doubleGapM: gap,
      dashLengthM: 0,
      gapLengthM: 0,
      stripeOffsetsM: [-halfOffset, halfOffset],
    };
  }

  const isWhiteDashed = resolvedStyle === "white_dashed";
  if (isWhiteDashed) {
    const isExpressway = input.category === "expressway";
    const dashLengthM = isExpressway
      ? JAPANESE_ROAD_LAW_SPEC.laneDivider.expresswayDashLengthM
      : spec.dashLengthM;
    const gapLengthM = isExpressway
      ? JAPANESE_ROAD_LAW_SPEC.laneDivider.expresswayGapLengthM
      : spec.gapLengthM;
    return {
      style: "white_dashed",
      color: "white",
      pattern: "dashed",
      lineWidthM: spec.standardWidthM,
      doubleGapM: 0,
      dashLengthM,
      gapLengthM,
      stripeOffsetsM: [0],
    };
  }

  const isYellowSolid = resolvedStyle === "yellow_solid";
  if (isYellowSolid) {
    const lineWidthM =
      input.geometryKind === "straight" ? spec.arterialWidthM : spec.standardWidthM;
    return {
      style: "yellow_solid",
      color: "yellow",
      pattern: "solid",
      lineWidthM,
      doubleGapM: 0,
      dashLengthM: 0,
      gapLengthM: 0,
      stripeOffsetsM: [0],
    };
  }

  const isWhiteSolid = resolvedStyle === "white_solid";
  if (isWhiteSolid) {
    const lineWidthM =
      input.geometryKind === "straight" ? spec.arterialWidthM : spec.standardWidthM;
    return {
      style: "white_solid",
      color: "white",
      pattern: "solid",
      lineWidthM,
      doubleGapM: 0,
      dashLengthM: 0,
      gapLengthM: 0,
      stripeOffsetsM: [0],
    };
  }

  return {
    style: resolvedStyle,
    color: "none",
    pattern: "none",
    lineWidthM: 0,
    doubleGapM: 0,
    dashLengthM: 0,
    gapLengthM: 0,
    stripeOffsetsM: [],
  };
}

/**
 * 道路種別に応じた車両通行帯境界線（標識令 109）仕様を自動計算する。
 */
export function computeLaneDividerSpec(
  category: RoadCategory,
  hasLaneDividers: boolean,
  maxLanesPerDirection: number,
): ComputedLineSpec {
  const isDisabled = !hasLaneDividers || maxLanesPerDirection < 2;
  if (isDisabled) {
    return {
      style: "none",
      color: "none",
      pattern: "none",
      lineWidthM: 0,
      doubleGapM: 0,
      dashLengthM: 0,
      gapLengthM: 0,
      stripeOffsetsM: [],
    };
  }
  const spec = JAPANESE_ROAD_LAW_SPEC.laneDivider;
  const isExpressway = category === "expressway";
  return {
    style: "white_dashed",
    color: "white",
    pattern: "dashed",
    lineWidthM: spec.widthM,
    doubleGapM: 0,
    dashLengthM: isExpressway ? spec.expresswayDashLengthM : spec.urbanDashLengthM,
    gapLengthM: isExpressway ? spec.expresswayGapLengthM : spec.urbanGapLengthM,
    stripeOffsetsM: [0],
  };
}

/**
 * 車道外側線（区画線 201）仕様を自動計算する。
 */
export function computeShoulderLineSpec(
  hasShoulderLines: boolean,
  leftOffsetM: number,
  rightOffsetM: number,
): ComputedLineSpec & { offsetsM: [number, number] } {
  if (!hasShoulderLines) {
    return {
      style: "none",
      color: "none",
      pattern: "none",
      lineWidthM: 0,
      doubleGapM: 0,
      dashLengthM: 0,
      gapLengthM: 0,
      stripeOffsetsM: [],
      offsetsM: [leftOffsetM, rightOffsetM],
    };
  }
  return {
    style: "white_solid",
    color: "white",
    pattern: "solid",
    lineWidthM: JAPANESE_ROAD_LAW_SPEC.shoulderLine.widthM,
    doubleGapM: 0,
    dashLengthM: 0,
    gapLengthM: 0,
    stripeOffsetsM: [0],
    offsetsM: [leftOffsetM, rightOffsetM],
  };
}

/**
 * ジオメトリ種別に応じた横断歩道の標準奥行（m）を返す。
 */
export function resolveCrosswalkDepthForGeometry(geometryKind: RoadGeometryKind): number {
  const isStraight = geometryKind === "straight";
  if (isStraight) {
    return JAPANESE_ROAD_LAW_SPEC.crosswalk.segmentDepthM;
  }
  return JAPANESE_ROAD_LAW_SPEC.crosswalk.curvedDepthM;
}

/**
 * 道路ルール入力から、幅員・車線・区画線・横断歩道・停止線・導流帯・矢印・ダイヤ・速度標示の
 * 完全な配置・寸法計画（RoadRulePlan）を自動計算する。
 */
export function computeRoadRulePlan(input: ParsedRoadRuleInput): RoadRulePlan {
  const inboundLaneCount = input.inboundLaneCount ?? input.lanesPerDirection;
  const oncomingLaneCount = input.oncomingLaneCount ?? input.lanesPerDirection;
  const maxLanes = Math.max(1, input.lanesPerDirection, inboundLaneCount, oncomingLaneCount);

  const rawLaneWidthM = input.laneWidthM;
  const laneWidthM = input.autoNormalize
    ? resolveCompliantLaneWidth(rawLaneWidthM * maxLanes, maxLanes)
    : rawLaneWidthM;
  const effectiveShoulderWidthM = input.autoNormalize
    ? Math.max(0.5, input.shoulderWidthM)
    : input.shoulderWidthM;
  const effectiveSidewalkWidthM =
    input.autoNormalize && input.sidewalkWidthM > 0 && input.sidewalkWidthM < 1.5
      ? 1.5
      : input.sidewalkWidthM;
  const effectiveHasStopText =
    input.autoNormalize && input.hasTrafficLights ? false : input.hasStopText;
  const effectiveDesignSpeed = input.designSpeedKmh ?? input.speedLimitKmh;
  const stoppingSightDistanceM = computeStoppingSightDistanceM(
    effectiveDesignSpeed,
    input.longitudinalGradePercent ?? 0,
  );
  const recommendedMinCurveRadiusM = computeMinimumCurveRadiusM(effectiveDesignSpeed);
  const maxAllowedGradePercent = computeMaxLongitudinalGradePercent(
    effectiveDesignSpeed,
    input.category,
  );

  const halfMedian = input.medianWidthM * 0.5;
  const maxDirWidth = maxLanes * laneWidthM;
  const carriagewayWidthM =
    (inboundLaneCount + oncomingLaneCount) * laneWidthM + input.medianWidthM;
  const halfCarriagewayWidthM = maxDirWidth + halfMedian;
  const halfDriveableWidthM = halfCarriagewayWidthM + effectiveShoulderWidthM;

  const centerLine = computeCenterLineSpec({
    category: input.category,
    geometryKind: input.geometryKind,
    inboundLaneCount,
    oncomingLaneCount,
    medianWidthM: input.medianWidthM,
    hasCenterLine: input.hasCenterLine,
    hasYellowCenterLine: input.hasYellowCenterLine,
    hasDoubleYellowCenterLine: input.hasDoubleYellowCenterLine,
    hasDoubleWhiteCenterLine: input.hasDoubleWhiteCenterLine,
    centerFeatureOverride: input.centerFeatureOverride,
    autoNormalize: input.autoNormalize,
  });

  const laneDivider = computeLaneDividerSpec(input.category, input.hasLaneDividers, maxLanes);

  // 車線境界線の横方向オフセット（対称または方向別）
  const laneDividerOffsetsM: number[] = [];
  for (let i = 1; i < inboundLaneCount; i++) {
    laneDividerOffsetsM.push(halfMedian + i * laneWidthM);
  }
  for (let i = 1; i < oncomingLaneCount; i++) {
    laneDividerOffsetsM.push(-(halfMedian + i * laneWidthM));
  }
  laneDividerOffsetsM.sort((a, b) => a - b);

  const shoulderLine = computeShoulderLineSpec(
    input.hasShoulderLines,
    -halfCarriagewayWidthM,
    halfCarriagewayWidthM,
  );

  // 全車線スロット（日本の左側通行: inbound = +X 側、oncoming = -X 側）
  const lanes: ComputedLaneSlot[] = [];
  for (let i = 0; i < inboundLaneCount; i++) {
    const innerBoundaryX = halfMedian + i * laneWidthM;
    const outerBoundaryX = halfMedian + (i + 1) * laneWidthM;
    lanes.push({
      laneIndex: i,
      direction: "inbound",
      centerX: (innerBoundaryX + outerBoundaryX) * 0.5,
      widthM: laneWidthM,
      innerBoundaryX,
      outerBoundaryX,
      arrowType: resolveDefaultLaneArrow(i, inboundLaneCount),
      rotationY: Math.PI,
    });
  }
  for (let i = 0; i < oncomingLaneCount; i++) {
    const innerBoundaryX = -(halfMedian + i * laneWidthM);
    const outerBoundaryX = -(halfMedian + (i + 1) * laneWidthM);
    lanes.push({
      laneIndex: i,
      direction: "oncoming",
      centerX: (innerBoundaryX + outerBoundaryX) * 0.5,
      widthM: laneWidthM,
      innerBoundaryX,
      outerBoundaryX,
      arrowType: resolveDefaultLaneArrow(i, oncomingLaneCount),
      rotationY: 0,
    });
  }

  // 座標レンジ（straight は [-L/2, +L/2]、curved / arterial_polyline は [0, L]）
  const isCenteredCoords = input.geometryKind === "straight";
  const minPos = isCenteredCoords ? -input.lengthM * 0.5 : 0;
  const maxPos = isCenteredCoords ? input.lengthM * 0.5 : input.lengthM;

  // 横断歩道位置の確定
  const activeCrosswalkPositions = input.hasCrosswalks ? [...input.crosswalkPositionsM] : [];
  const hasExplicitCrosswalks = activeCrosswalkPositions.length > 0;
  const cwDepthM = resolveCrosswalkDepthForGeometry(input.geometryKind);
  const stopLineWidthM = resolveStopLineWidth(maxLanes);
  const stopDistFromCwEdgeM = JAPANESE_ROAD_LAW_SPEC.stopLine.distanceBeforeCrosswalkEdgeM;
  const stopOffsetFromCwCenterM = cwDepthM * 0.5 + stopDistFromCwEdgeM + stopLineWidthM * 0.5;

  // 導流帯（ゼブラゾーン）の自動計算
  const zebraSpec = JAPANESE_ROAD_LAW_SPEC.zebraZone;
  const zebraZones: ComputedZebraZoneSpec[] = [];
  const rawZebras = input.zebraZones ?? [];
  if (rawZebras.length > 0) {
    for (const z of rawZebras) {
      const halfL = z.lengthM * 0.5;
      const stripeCount = Math.max(1, Math.floor((z.lengthM - 0.6) / zebraSpec.stripePitchM) + 1);
      zebraZones.push({
        centerPosM: z.centerPosM,
        lengthM: z.lengthM,
        widthM: z.widthM,
        borderWidthM: zebraSpec.borderWidthM,
        stripeWidthM: zebraSpec.stripeWidthM,
        stripePitchM: zebraSpec.stripePitchM,
        stripeAngleRad: zebraSpec.stripeAngleRad,
        stripeCount,
        excludeRange: [z.centerPosM - halfL - 0.6, z.centerPosM + halfL + 0.6],
      });
    }
  } else {
    const shouldAutoPlaceZebra =
      input.autoZebraZone &&
      isCenteredCoords &&
      maxLanes >= 2 &&
      input.lengthM >= 75 &&
      hasExplicitCrosswalks;
    if (shouldAutoPlaceZebra) {
      const primaryCwZ = activeCrosswalkPositions[0];
      const zebraLen = 8.0;
      const zebraCenterZ = primaryCwZ - 10.5;
      const stripeCount = Math.max(1, Math.floor((zebraLen - 0.6) / zebraSpec.stripePitchM) + 1);
      zebraZones.push({
        centerPosM: zebraCenterZ,
        lengthM: zebraLen,
        widthM: 0.75,
        borderWidthM: zebraSpec.borderWidthM,
        stripeWidthM: zebraSpec.stripeWidthM,
        stripePitchM: zebraSpec.stripePitchM,
        stripeAngleRad: zebraSpec.stripeAngleRad,
        stripeCount,
        excludeRange: [
          zebraCenterZ - zebraLen * 0.5 - 0.6,
          primaryCwZ + input.crosswalkExclusionHalfSpanM,
        ],
      });
    }
  }

  // 縦方向白線の除外区間（セグメント端部・横断歩道・導流帯）
  const endBuf = input.segmentEndExclusionBufferM;
  const cwHalfSpan = input.crosswalkExclusionHalfSpanM;
  const crosswalkExcludeRanges: Array<[number, number]> = [];
  const hasEndBuffer = endBuf > 0 && input.lengthM > endBuf * 4;
  if (hasEndBuffer) {
    crosswalkExcludeRanges.push([minPos, minPos + endBuf]);
    crosswalkExcludeRanges.push([maxPos - endBuf, maxPos]);
  }
  for (const cwPos of activeCrosswalkPositions) {
    crosswalkExcludeRanges.push([cwPos - cwHalfSpan, cwPos + cwHalfSpan]);
  }

  const centerLineExcludeRanges: Array<[number, number]> = [...crosswalkExcludeRanges];
  for (const z of zebraZones) {
    centerLineExcludeRanges.push([
      Math.min(z.excludeRange[0], z.excludeRange[1]),
      Math.max(z.excludeRange[0], z.excludeRange[1]),
    ]);
  }

  // 進路変更禁止（規制標示 102の2: 黄色実線 30.0m / 短区間 45% 安全縮退）
  const isMultiLane = maxLanes >= 2;
  const targetNoLaneChangeLen = isMultiLane ? resolveNoLaneChangeSolidLength(input.lengthM) : 0;
  const inboundNoLaneChangeRanges: Array<[number, number]> = [];
  const oncomingNoLaneChangeRanges: Array<[number, number]> = [];

  if (isMultiLane && targetNoLaneChangeLen > 0) {
    const minValid = minPos + endBuf;
    const maxValid = maxPos - endBuf;
    const minRender = JAPANESE_ROAD_LAW_SPEC.noLaneChange.minRenderLengthM;

    for (const cwPos of activeCrosswalkPositions) {
      const inEnd = Math.min(maxValid, cwPos - cwHalfSpan);
      const inStart = Math.max(minValid, inEnd - targetNoLaneChangeLen);
      if (inEnd - inStart >= minRender) {
        inboundNoLaneChangeRanges.push([inStart, inEnd]);
      }

      const onStart = Math.max(minValid, cwPos + cwHalfSpan);
      const onEnd = Math.min(maxValid, onStart + targetNoLaneChangeLen);
      if (onEnd - onStart >= minRender) {
        oncomingNoLaneChangeRanges.push([onStart, onEnd]);
      }
    }

    if (!hasExplicitCrosswalks) {
      const endApproachStart = Math.max(minValid, maxValid - targetNoLaneChangeLen);
      if (maxValid - endApproachStart >= minRender) {
        inboundNoLaneChangeRanges.push([endApproachStart, maxValid]);
      }
      const startApproachEnd = Math.min(maxValid, minValid + targetNoLaneChangeLen);
      if (startApproachEnd - minValid >= minRender) {
        oncomingNoLaneChangeRanges.push([minValid, startApproachEnd]);
      }
    }
  }

  // 横断歩道と停止線の詳細仕様を自動計算
  const cwStripeW = JAPANESE_ROAD_LAW_SPEC.crosswalk.stripeWidthM;
  const cwStripeGap = JAPANESE_ROAD_LAW_SPEC.crosswalk.stripeGapM;
  const cwUsableWidth = Math.max(1.5, carriagewayWidthM - 0.9);
  const cwStripeOffsets = computeCrosswalkStripeOffsets(cwUsableWidth, cwStripeW, cwStripeGap);

  const crosswalks: ComputedCrosswalkSpec[] = [];
  const stopLines: ComputedStopLineSpec[] = [];
  for (const cwPos of activeCrosswalkPositions) {
    crosswalks.push({
      positionM: cwPos,
      depthM: cwDepthM,
      spanWidthM: carriagewayWidthM,
      stripeWidthM: cwStripeW,
      stripeGapM: cwStripeGap,
      stripePitchM: cwStripeW + cwStripeGap,
      stripeOffsetsM: cwStripeOffsets,
      stopLineOffsetFromCenterM: stopOffsetFromCwCenterM,
    });

    if (input.hasStopLines) {
      const innerClear = Math.max(halfMedian + 0.15, 0.25);
      if (inboundLaneCount > 0) {
        stopLines.push({
          positionM: cwPos - stopOffsetFromCwCenterM,
          direction: "inbound",
          widthM: stopLineWidthM,
          distanceFromCrosswalkEdgeM: stopDistFromCwEdgeM,
          innerOffsetX: innerClear,
          outerOffsetX: halfCarriagewayWidthM - 0.15,
        });
      }
      if (oncomingLaneCount > 0) {
        stopLines.push({
          positionM: cwPos + stopOffsetFromCwCenterM,
          direction: "oncoming",
          widthM: stopLineWidthM,
          distanceFromCrosswalkEdgeM: stopDistFromCwEdgeM,
          innerOffsetX: -innerClear,
          outerOffsetX: -(halfCarriagewayWidthM - 0.15),
        });
      }
    }
  }

  // 同一車線上の路面標示（止まれ・矢印・ダイヤ◇・速度標示）の非重複配置計算
  const laneArrows: ComputedArrowPlacement[] = [];
  const crosswalkDiamonds: ComputedDiamondPlacement[] = [];
  const speedMarkings: ComputedSpeedMarkingPlacement[] = [];
  const stopTexts: ComputedStopTextPlacement[] = [];

  const usableMin = minPos + 5.0;
  const usableMax = maxPos - 5.0;
  const occupiedByLane = new Map<string, Array<[number, number]>>();
  const laneKey = (x: number): string => x.toFixed(2);

  const registerSpan = (x: number, centerPos: number, halfSpan: number): boolean => {
    const isWithinSegment = centerPos - halfSpan >= usableMin && centerPos + halfSpan <= usableMax;
    if (!isWithinSegment) {
      return false;
    }
    const isInsideCwExclusion = crosswalkExcludeRanges.some(
      ([lo, hi]) => centerPos + halfSpan > lo - 1.2 && centerPos - halfSpan < hi + 1.2,
    );
    if (isInsideCwExclusion) {
      return false;
    }
    const isNearCenterZebra = Math.abs(x) < 2.0;
    const isInsideZebra =
      isNearCenterZebra &&
      zebraZones.some(
        (z) =>
          centerPos + halfSpan > z.excludeRange[0] - 0.5 &&
          centerPos - halfSpan < z.excludeRange[1] + 0.5,
      );
    if (isInsideZebra) {
      return false;
    }
    const key = laneKey(x);
    const list = occupiedByLane.get(key) ?? [];
    const hasCollision = list.some(
      ([lo, hi]) => centerPos + halfSpan > lo && centerPos - halfSpan < hi,
    );
    if (hasCollision) {
      return false;
    }
    list.push([centerPos - halfSpan, centerPos + halfSpan]);
    occupiedByLane.set(key, list);
    return true;
  };

  // 路面「止まれ」標示・進行方向別通行区分矢印（110: 停止線手前 10m / 22m）
  for (const lane of lanes) {
    const isInbound = lane.direction === "inbound";
    for (let cwIdx = 0; cwIdx < activeCrosswalkPositions.length; cwIdx++) {
      const cwPos = activeCrosswalkPositions[cwIdx];
      const isPrimaryCw = cwIdx === 0;

      if (effectiveHasStopText && isPrimaryCw) {
        const stopTextPos = isInbound ? cwPos - 7.8 : cwPos + 7.8;
        if (registerSpan(lane.centerX, stopTextPos, 1.8)) {
          stopTexts.push({
            laneIndex: lane.laneIndex,
            direction: lane.direction,
            centerX: lane.centerX,
            positionM: stopTextPos,
            rotationY: lane.rotationY,
          });
        }
      }

      const arrowType = isPrimaryCw
        ? lane.arrowType
        : lane.laneIndex === maxLanes - 1 && maxLanes >= 2
          ? "straight-left"
          : "straight";

      for (const distBeforeStop of JAPANESE_ROAD_LAW_SPEC.laneArrow.distancesBeforeStopLineM) {
        const totalDist = stopOffsetFromCwCenterM + distBeforeStop;
        const targetPos = isInbound ? cwPos - totalDist : cwPos + totalDist;
        if (registerSpan(lane.centerX, targetPos, 3.6)) {
          laneArrows.push({
            laneIndex: lane.laneIndex,
            direction: lane.direction,
            centerX: lane.centerX,
            positionM: targetPos,
            distanceBeforeStopLineM: distBeforeStop,
            arrowType,
            rotationY: lane.rotationY,
          });
        }
      }
    }
  }

  // 横断歩道予告ダイヤマーク（210: ◇）— 信号機のない横断歩道の手前 30m / 50m のみ
  const shouldPlaceDiamonds = hasExplicitCrosswalks && !input.hasTrafficLights;
  if (shouldPlaceDiamonds) {
    const dSpec = JAPANESE_ROAD_LAW_SPEC.crosswalkDiamond;
    for (const lane of lanes) {
      const isInbound = lane.direction === "inbound";
      for (let cwIdx = 0; cwIdx < activeCrosswalkPositions.length; cwIdx++) {
        const cwPos = activeCrosswalkPositions[cwIdx];
        const isSecondaryOncoming = cwIdx > 0 && !isInbound;
        if (isSecondaryOncoming) {
          continue;
        }
        for (const distFromCw of dSpec.distancesBeforeCrosswalkM) {
          const targetPos = isInbound ? cwPos - distFromCw : cwPos + distFromCw;
          if (registerSpan(lane.centerX, targetPos, 3.4)) {
            crosswalkDiamonds.push({
              laneIndex: lane.laneIndex,
              direction: lane.direction,
              centerX: lane.centerX,
              positionM: targetPos,
              distanceBeforeCrosswalkM: distFromCw,
              lengthM: dSpec.lengthM,
              widthM: dSpec.widthM,
              strokeWidthM: dSpec.strokeWidthM,
            });
          }
        }
      }
    }
  }

  // 路面最高速度標示（40 / 50 等）
  if (isCenteredCoords) {
    const primaryCwZ = activeCrosswalkPositions[0] ?? input.lengthM * 0.25;
    const inboundCandidates = [
      primaryCwZ - 26.5,
      primaryCwZ - 42.5,
      -input.lengthM * 0.28,
      -input.lengthM * 0.36,
      0,
    ];
    const oncomingCandidates = [
      primaryCwZ + 26.5,
      primaryCwZ - 26.5,
      -input.lengthM * 0.08,
      -input.lengthM * 0.24,
    ];
    for (const lane of lanes) {
      const candidates = lane.direction === "inbound" ? inboundCandidates : oncomingCandidates;
      for (const candPos of candidates) {
        if (registerSpan(lane.centerX, candPos, 4.2)) {
          speedMarkings.push({
            laneIndex: lane.laneIndex,
            direction: lane.direction,
            centerX: lane.centerX,
            positionM: candPos,
            speedLimitKmh: input.speedLimitKmh,
            rotationY: lane.rotationY,
          });
          break;
        }
      }
    }
  }

  return {
    roadId: input.roadId,
    roadName: input.roadName ?? input.roadId,
    category: input.category,
    geometryKind: input.geometryKind,
    lengthM: input.lengthM,
    lanesPerDirection: input.lanesPerDirection,
    inboundLaneCount,
    oncomingLaneCount,
    rawLaneWidthM,
    laneWidthM,
    shoulderWidthM: effectiveShoulderWidthM,
    medianWidthM: input.medianWidthM,
    sidewalkWidthM: effectiveSidewalkWidthM,
    carriagewayWidthM,
    halfCarriagewayWidthM,
    halfDriveableWidthM,
    speedLimitKmh: input.speedLimitKmh,
    hasTrafficLights: input.hasTrafficLights,
    centerLine,
    laneDivider,
    noLaneChange: {
      lineWidthM: JAPANESE_ROAD_LAW_SPEC.noLaneChange.widthM,
      targetLengthM: targetNoLaneChangeLen,
      inboundRanges: inboundNoLaneChangeRanges,
      oncomingRanges: oncomingNoLaneChangeRanges,
    },
    shoulderLine,
    laneDividerOffsetsM,
    lanes,
    crosswalkExcludeRanges,
    centerLineExcludeRanges,
    crosswalks,
    stopLines,
    zebraZones,
    laneArrows,
    crosswalkDiamonds,
    speedMarkings,
    stopTexts,
    stoppingSightDistanceM,
    recommendedMinCurveRadiusM,
    maxAllowedGradePercent,
    hasStopText: effectiveHasStopText,
  };
}

/**
 * 交差点ルール入力から、四方向アームの横断歩道・停止線・中心ダイヤ・右折誘導線の
 * 寸法・間隔・オフセット計画（IntersectionRulePlan）を自動計算する。
 */
export function computeIntersectionRulePlan(
  input: ParsedIntersectionRuleInput,
): IntersectionRulePlan {
  const cwDepthM = JAPANESE_ROAD_LAW_SPEC.crosswalk.intersectionDepthM;
  const stripeWidthM = JAPANESE_ROAD_LAW_SPEC.crosswalk.stripeWidthM;
  const stripeGapM = JAPANESE_ROAD_LAW_SPEC.crosswalk.stripeGapM;
  const stopGapM = JAPANESE_ROAD_LAW_SPEC.stopLine.distanceBeforeCrosswalkEdgeM;

  const halfW = input.widthXM * 0.5;
  const halfD = input.depthZM * 0.5;
  const cwInset = 2.0;

  const buildArm = (
    side: "north" | "south" | "east" | "west",
    enabled: boolean,
    lanesPerDir: number,
    crossSpanM: number,
    halfAxisM: number,
  ): ComputedIntersectionCrosswalkArm => {
    const stopLineWidthM = resolveStopLineWidth(lanesPerDir);
    const usableSpan = Math.max(1.5, crossSpanM - 3.6);
    const cwCenterOff = Math.max(cwDepthM * 0.5 + 0.5, halfAxisM - cwInset);
    const stopLineOff = cwCenterOff + cwDepthM * 0.5 + stopGapM + stopLineWidthM * 0.5;
    return {
      side,
      enabled: input.hasCrosswalks && enabled,
      lanesPerDirection: lanesPerDir,
      depthM: cwDepthM,
      spanWidthM: usableSpan,
      stripeWidthM,
      stripeGapM,
      stripeOffsetsM: computeCrosswalkStripeOffsets(usableSpan, stripeWidthM, stripeGapM),
      crosswalkCenterOffsetM: cwCenterOff,
      stopLineWidthM,
      stopLineDistanceFromCrosswalkEdgeM: stopGapM,
      stopLineOffsetM: stopLineOff,
    };
  };

  const hasCenterDiamond =
    input.hasCenterDiamond ?? (input.lanesX >= 2 && input.lanesZ >= 2 && !input.isScramble);
  const clearance = computeRecommendedSignalClearance(
    Math.max(input.widthXM, input.depthZM),
    input.approachSpeedKmh,
  );

  return {
    intersectionId: input.intersectionId,
    name: input.name ?? input.intersectionId,
    widthXM: input.widthXM,
    depthZM: input.depthZM,
    lanesX: input.lanesX,
    lanesZ: input.lanesZ,
    hasCrosswalks: input.hasCrosswalks,
    hasStopLines: input.hasStopLines,
    hasCenterDiamond,
    hasGuideDots: input.hasGuideDots,
    isScramble: input.isScramble,
    hasTrafficLights: input.hasTrafficLights,
    cornerFilletRadiusM: input.cornerFilletRadiusM,
    crosswalkDepthM: cwDepthM,
    stripeWidthM,
    stripeGapM,
    stopLineDistanceFromCrosswalkEdgeM: stopGapM,
    arms: {
      north: buildArm("north", input.crosswalkN, input.lanesZ, input.widthXM, halfD),
      south: buildArm("south", input.crosswalkS, input.lanesZ, input.widthXM, halfD),
      east: buildArm("east", input.crosswalkE, input.lanesX, input.depthZM, halfW),
      west: buildArm("west", input.crosswalkW, input.lanesX, input.depthZM, halfW),
    },
    hasTactilePaving: input.hasTactilePaving,
    recommendedYellowSec: clearance.yellowSec,
    recommendedAllRedClearanceSec: clearance.allRedSec,
    signalYellowSec: input.signalYellowSec,
    signalAllRedSec: input.signalAllRedSec,
  };
}
