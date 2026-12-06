/**
 * 日本の道路交通法・標識令（道路標識、区画線及び道路標示に関する命令）・道路構造令の
 * 正式車線・区画線・道路標示規格 SSOT（Single Source of Truth）。
 *
 * 直線道路（roadMarkings.ts）・曲線道路（roadBuilder.ts / lanes/*）・大東京幹線（greaterTokyoExpansion.ts）の
 * 全3系統がこの定数・ヘルパーを参照することで、法規寸法の不統一と逸脱を構造的に根絶する。
 */
export const JAPANESE_ROAD_LAW_SPEC = {
  /** 中央線（標識令 205 / 102の2） */
  centerLine: {
    /** 標準線幅: 15cm（0.15m） */
    standardWidthM: 0.15,
    /** 幹線強調線幅: 20cm（0.20m） */
    arterialWidthM: 0.2,
    /** 破線（片側1車線・追越可）: 線 5.0m / 空白 5.0m */
    dashLengthM: 5.0,
    gapLengthM: 5.0,
    /** 白複線（double_white: 片側2車線以上）各線幅 15cm・間隔 15cm */
    doubleWhiteLineWidthM: 0.15,
    doubleWhiteGapM: 0.15,
    /** 黄複線（double_yellow）各線幅 15cm・間隔 14cm */
    doubleYellowLineWidthM: 0.15,
    doubleYellowGapM: 0.14,
  },

  /** 車両通行帯境界線（標識令 109 / 102の2） */
  laneDivider: {
    widthM: 0.15,
    /** 一般道破線: 線 5.0m / 空白 5.0m */
    urbanDashLengthM: 5.0,
    urbanGapLengthM: 5.0,
    /** 自動車専用道・高速道破線: 線 8.0m / 空白 12.0m */
    expresswayDashLengthM: 8.0,
    expresswayGapLengthM: 12.0,
  },

  /** 進路変更禁止黄色実線（規制標示 102の2 / 道路交通法第26条の2） */
  noLaneChange: {
    /** 標準区間長: 交差点停止線手前 30.0m */
    standardLengthM: 30.0,
    /** 短区間での最大占有比率（利用可能区間長の 45% まで安全縮退） */
    shortSpanMaxRatio: 0.45,
    /** 描画を行う最小長 */
    minRenderLengthM: 4.0,
    /** 線幅: 15cm */
    widthM: 0.15,
  },

  /** 車道外側線（区画線 201） */
  shoulderLine: {
    widthM: 0.15,
  },

  /** 停止線（指示標示 203） */
  stopLine: {
    /** 片側2車線以上: 45cm */
    multiLaneWidthM: 0.45,
    /** 片側1車線・細街路: 30cm */
    singleLaneWidthM: 0.3,
    /** 横断歩道外縁からの標準離隔: 1.5m（法令範囲 1.0〜2.0m） */
    distanceBeforeCrosswalkEdgeM: 1.5,
    minDistanceBeforeCrosswalkEdgeM: 1.0,
    maxDistanceBeforeCrosswalkEdgeM: 2.0,
  },

  /** 横断歩道（指示標示 201） */
  crosswalk: {
    stripeWidthM: 0.45,
    stripeGapM: 0.45,
    /** 交差点横断歩道の標準奥行: 3.5m */
    intersectionDepthM: 3.5,
    /** 単路部・曲線横断歩道の標準奥行: 3.6m〜4.0m */
    segmentDepthM: 4.0,
    curvedDepthM: 3.6,
  },

  /** 横断歩道又は自転車横断帯あり（指示標示 210: ダイヤマーク ◇） */
  crosswalkDiamond: {
    /** 信号機のない横断歩道手前 30m・50m の2箇所 */
    distancesBeforeCrosswalkM: [30.0, 50.0] as const,
    lengthM: 3.6,
    widthM: 1.4,
    strokeWidthM: 0.22,
  },

  /** 進行方向別通行区分（規制標示 110）路面矢印 */
  laneArrow: {
    /** 停止線手前 10m・22m の2連配置（進路変更禁止 30m 黄実線区間内に完全収容） */
    distancesBeforeStopLineM: [10.0, 22.0] as const,
  },

  /** 導流帯（ゼブラゾーン: 指示標示 208の2） */
  zebraZone: {
    borderWidthM: 0.15,
    stripeWidthM: 0.45,
    stripePitchM: 1.5,
    stripeAngleRad: Math.PI / 4,
  },

  /** 道路構造令 第5条 車線幅員規格 */
  laneWidth: {
    maxUrbanArterialM: 3.5,
    minUrbanArterialM: 3.0,
    minLocalSpecialM: 2.75,
  },
} as const;

/**
 * 交差点・横断歩道手前の進路変更禁止（黄色実線 102の2）区間長を算出する。
 * 標準 30.0m とし、利用可能長が短い街区セグメントでは `availableLengthM * 0.45` へ安全縮退する。
 */
export function resolveNoLaneChangeSolidLength(availableLengthM: number): number {
  if (!Number.isFinite(availableLengthM) || availableLengthM <= 0) {
    return 0;
  }
  const scaled = availableLengthM * JAPANESE_ROAD_LAW_SPEC.noLaneChange.shortSpanMaxRatio;
  const target = Math.min(JAPANESE_ROAD_LAW_SPEC.noLaneChange.standardLengthM, scaled);
  return target >= JAPANESE_ROAD_LAW_SPEC.noLaneChange.minRenderLengthM ? target : 0;
}

/**
 * 片側車線数に応じた法定停止線幅（45cm / 30cm）を返す。
 */
export function resolveStopLineWidth(lanesPerDirection: number): number {
  return lanesPerDirection >= 2
    ? JAPANESE_ROAD_LAW_SPEC.stopLine.multiLaneWidthM
    : JAPANESE_ROAD_LAW_SPEC.stopLine.singleLaneWidthM;
}

/**
 * 道路構造令 第5条準拠の車線幅員（上限 3.50m）を算出する。
 */
export function resolveCompliantLaneWidth(
  availableHalfCarriagewayM: number,
  lanesPerDirection: number,
): number {
  const safeLanes = Math.max(1, Math.floor(lanesPerDirection));
  const raw = availableHalfCarriagewayM / safeLanes;
  return Math.max(
    JAPANESE_ROAD_LAW_SPEC.laneWidth.minLocalSpecialM,
    Math.min(JAPANESE_ROAD_LAW_SPEC.laneWidth.maxUrbanArterialM, raw),
  );
}
