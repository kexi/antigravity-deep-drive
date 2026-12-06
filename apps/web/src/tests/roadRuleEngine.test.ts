import { describe, expect, it } from "vitest";
import * as THREE from "three";
import RAPIER from "@dimforge/rapier3d-compat";
import { GREATER_TOKYO_ARTERIAL_ROADS } from "../city/greaterTokyoExpansion";
import {
  JAPANESE_ROAD_LAW_SPEC,
  JapaneseRoadRuleEngine,
  computeCrosswalkStripeOffsets,
  japaneseRoadRuleEngine,
  resolveCompliantLaneWidth,
} from "../roads/lanes";
import { JapaneseRoadBuilder } from "../roads/roadBuilder";
import { RoadMarkings } from "../roads/roadMarkings";
import { useSilentTestLogger } from "./testHelpers";

describe("JapaneseRoadRuleEngine - 道路交通法・道路構造令・標識令ルールエンジン検証", () => {
  useSilentTestLogger();

  it("道路種別・車線数・幅員から白線・黄色線・実線・破線・複線および寸法・間隔を自動計算することを保証する", () => {
    // 1. 市街地片側2車線幹線: 白実線中央線・白破線5m/5m・30m進路変更禁止黄実線・0.45m停止線
    const arterial = japaneseRoadRuleEngine.evaluateRoad({
      roadId: "test-arterial-4lane",
      category: "urban_arterial",
      geometryKind: "straight",
      lengthM: 200,
      lanesPerDirection: 2,
      laneWidthM: 3.25,
      shoulderWidthM: 0.75,
      sidewalkWidthM: 3.0,
      hasCrosswalks: true,
      crosswalkPositionsM: [50],
      autoZebraZone: true,
      hasTrafficLights: true,
    });
    expect(arterial.report.passed).toBe(true);
    expect(arterial.report.errorCount).toBe(0);
    expect(arterial.plan.centerLine.style).toBe("white_solid");
    expect(arterial.plan.centerLine.color).toBe("white");
    expect(arterial.plan.centerLine.pattern).toBe("solid");
    expect(arterial.plan.laneDivider.style).toBe("white_dashed");
    expect(arterial.plan.laneDivider.dashLengthM).toBe(5.0);
    expect(arterial.plan.laneDivider.gapLengthM).toBe(5.0);
    expect(arterial.plan.noLaneChange.targetLengthM).toBe(30.0);
    expect(arterial.plan.noLaneChange.inboundRanges.length).toBeGreaterThan(0);
    expect(arterial.plan.stopLines).toHaveLength(2);
    expect(arterial.plan.stopLines[0].widthM).toBe(0.45);
    expect(arterial.plan.stopLines[0].distanceFromCrosswalkEdgeM).toBe(1.5);
    expect(arterial.plan.zebraZones).toHaveLength(1);
    expect(arterial.plan.zebraZones[0].stripePitchM).toBe(1.5);
    expect(arterial.plan.crosswalkDiamonds).toHaveLength(0); // 信号ありなのでダイヤ非配置

    // 2. 高速道路・自動車専用道: 白複線中央線・境界破線 8m/12m
    const expressway = japaneseRoadRuleEngine.evaluateRoad({
      roadId: "test-expressway",
      category: "expressway",
      geometryKind: "arterial_polyline",
      lengthM: 500,
      lanesPerDirection: 3,
      laneWidthM: 3.5,
      shoulderWidthM: 1.25,
      speedLimitKmh: 80,
      hasCrosswalks: false,
    });
    expect(expressway.report.passed).toBe(true);
    expect(expressway.plan.centerLine.style).toBe("double_white");
    expect(expressway.plan.centerLine.pattern).toBe("double_solid");
    expect(expressway.plan.centerLine.stripeOffsetsM).toHaveLength(2);
    expect(expressway.plan.laneDivider.dashLengthM).toBe(8.0);
    expect(expressway.plan.laneDivider.gapLengthM).toBe(12.0);

    // 3. 片側1車線（無信号横断歩道・追越禁止黄実線）: 黄実線中央線・0.30m停止線・30m/50mダイヤマーク
    const localYellow = japaneseRoadRuleEngine.evaluateRoad({
      roadId: "test-local-yellow",
      category: "local_street",
      geometryKind: "straight",
      lengthM: 180,
      lanesPerDirection: 1,
      laneWidthM: 3.0,
      shoulderWidthM: 0.5,
      hasYellowCenterLine: true,
      hasCrosswalks: true,
      crosswalkPositionsM: [0],
      hasTrafficLights: false,
    });
    expect(localYellow.report.passed).toBe(true);
    expect(localYellow.plan.centerLine.style).toBe("yellow_solid");
    expect(localYellow.plan.centerLine.color).toBe("yellow");
    expect(localYellow.plan.stopLines[0].widthM).toBe(0.3);
    expect(localYellow.plan.crosswalkDiamonds.length).toBeGreaterThanOrEqual(2);
    for (const d of localYellow.plan.crosswalkDiamonds) {
      expect([30.0, 50.0]).toContain(d.distanceBeforeCrosswalkM);
    }

    // 4. 一方通行道路: 中央線なし
    const oneWay = japaneseRoadRuleEngine.evaluateRoad({
      roadId: "test-oneway",
      category: "local_street",
      geometryKind: "straight",
      lengthM: 100,
      lanesPerDirection: 1,
      inboundLaneCount: 2,
      oncomingLaneCount: 0,
      laneWidthM: 3.0,
      shoulderWidthM: 0.5,
    });
    expect(oneWay.report.passed).toBe(true);
    expect(oneWay.plan.centerLine.style).toBe("none");
  });

  it("道路交通法・道路構造令・標識令の違反を正確に検出し、autoNormalize で自動補正できることを保証する", () => {
    // 違反1: 道路構造令 第5条 車線幅員上限超過（4.2m > 3.5m）＋ 標識令 205 片側2車線への単一黄実線指定
    const violating = japaneseRoadRuleEngine.evaluateRoad({
      roadId: "test-violation-road",
      category: "urban_arterial",
      geometryKind: "straight",
      lengthM: 120,
      lanesPerDirection: 2,
      laneWidthM: 4.2,
      shoulderWidthM: 0.3,
      sidewalkWidthM: 1.0,
      hasYellowCenterLine: true,
      autoNormalize: false,
    });
    expect(violating.report.passed).toBe(false);
    const ruleIds = violating.report.violations.map((v) => v.ruleId);
    expect(ruleIds).toContain("RSO_ART5_LANE_WIDTH_MAX");
    expect(ruleIds).toContain("MO_205_MULTILANE_CENTERLINE_STYLE");
    expect(ruleIds).toContain("RSO_ART8_SHOULDER_WIDTH_MIN");
    expect(ruleIds).toContain("RSO_ART11_SIDEWALK_WIDTH_MIN");

    // 違反2: 道路構造令 第5条 車線幅員特例下限未満（2.4m < 2.75m）
    const tooNarrow = japaneseRoadRuleEngine.evaluateRoad({
      roadId: "test-too-narrow",
      category: "local_street",
      geometryKind: "straight",
      lengthM: 80,
      lanesPerDirection: 1,
      laneWidthM: 2.4,
      shoulderWidthM: 0.5,
    });
    expect(tooNarrow.report.passed).toBe(false);
    expect(tooNarrow.report.violations.map((v) => v.ruleId)).toContain("RSO_ART5_LANE_WIDTH_MIN");

    // autoNormalize: true で車線幅員上限と中央線が法令準拠値へ自動正規化されエラー0件となる
    const normalized = japaneseRoadRuleEngine.evaluateRoad({
      roadId: "test-auto-normalized",
      category: "urban_arterial",
      geometryKind: "arterial_polyline",
      lengthM: 120,
      lanesPerDirection: 2,
      laneWidthM: 4.2,
      shoulderWidthM: 0.75,
      sidewalkWidthM: 2.5,
      hasYellowCenterLine: true,
      autoNormalize: true,
    });
    expect(normalized.report.passed).toBe(true);
    expect(normalized.plan.laneWidthM).toBe(JAPANESE_ROAD_LAW_SPEC.laneWidth.maxUrbanArterialM);
    expect(normalized.plan.centerLine.style).toBe("double_white");
  });

  it("交差点ルールエンジンが四方向アームの横断歩道縞・停止線・スクランブル競合・隅切り半径を自動計算・検証することを保証する", () => {
    const offsets = computeCrosswalkStripeOffsets(10.0);
    expect(offsets.length).toBeGreaterThanOrEqual(10);
    expect(offsets[1] - offsets[0]).toBeCloseTo(
      JAPANESE_ROAD_LAW_SPEC.crosswalk.stripeWidthM + JAPANESE_ROAD_LAW_SPEC.crosswalk.stripeGapM,
      4,
    );

    const standardInter = japaneseRoadRuleEngine.evaluateIntersection({
      intersectionId: "test-inter-major",
      name: "テスト幹線交差点",
      widthXM: 26,
      depthZM: 26,
      lanesX: 2,
      lanesZ: 2,
      cornerFilletRadiusM: 5.0,
    });
    expect(standardInter.report.passed).toBe(true);
    expect(standardInter.report.warningCount).toBe(0);
    expect(standardInter.plan.arms.north.stopLineWidthM).toBe(0.45);
    expect(standardInter.plan.arms.east.stopLineDistanceFromCrosswalkEdgeM).toBe(1.5);
    expect(standardInter.plan.hasCenterDiamond).toBe(true);

    // スクランブル交差点に中心ダイヤ有効＋隅切り半径不足 → 警告検出
    const scrambleWarn = japaneseRoadRuleEngine.evaluateIntersection({
      intersectionId: "test-inter-scramble-warn",
      widthXM: 32,
      depthZM: 32,
      lanesX: 2,
      lanesZ: 2,
      isScramble: true,
      hasCenterDiamond: true,
      cornerFilletRadiusM: 1.5,
    });
    const warnIds = scrambleWarn.report.violations.map((v) => v.ruleId);
    expect(warnIds).toContain("MO_SCRAMBLE_NO_CENTER_DIAMOND");
    expect(warnIds).toContain("RSO_CORNER_FILLET_RADIUS");
  });

  it("RoadMarkings・JapaneseRoadBuilder（直線・交差点）がルールエンジン計画から全標示を自動描画しメタデータを保持することを保証する", async () => {
    await RAPIER.init();
    const world = new RAPIER.World({ x: 0, y: -9.81, z: 0 });
    const groundBody = world.createRigidBody(
      RAPIER.RigidBodyDesc.fixed().setTranslation(0, -0.5, 0),
    );
    const builder = new JapaneseRoadBuilder();

    const seg = builder.buildSegment(
      {
        name: "RuleDrivenSegment",
        lanesPerDirection: 2,
        laneWidth: 3.25,
        shoulderWidth: 0.75,
        sidewalkWidth: 2.5,
        curbHeight: 0.15,
        length: 160,
        hasCrosswalks: true,
        hasTrafficLights: true,
      },
      world,
      RAPIER,
      new THREE.Vector3(0, 0, 0),
    );
    expect(seg.group.userData.roadRulePlan).toBeDefined();
    expect(seg.group.userData.roadRuleReport.passed).toBe(true);

    let hasCenterLine = false;
    let hasCrosswalk = false;
    let hasZebra = false;
    let hasStopLine = false;
    seg.group.traverse((obj) => {
      if (obj.userData.markingType === "CenterLine") hasCenterLine = true;
      if (obj.userData.markingType === "CrosswalkStripe") hasCrosswalk = true;
      if (obj.userData.markingType === "ZebraZone") hasZebra = true;
      if (obj.userData.markingType === "StopLine") hasStopLine = true;
    });
    expect(hasCenterLine).toBe(true);
    expect(hasCrosswalk).toBe(true);
    expect(hasZebra).toBe(true);
    expect(hasStopLine).toBe(true);

    const inter = builder.buildIntersection(
      {
        name: "RuleDrivenIntersection",
        x: 0,
        z: 100,
        widthX: 24,
        depthZ: 24,
        lanesX: 2,
        lanesZ: 2,
      },
      world,
      RAPIER,
      groundBody,
    );
    expect(inter.group.userData.intersectionRulePlan).toBeDefined();
    expect(inter.group.userData.intersectionRuleReport.passed).toBe(true);

    // RoadMarkings.renderRoadMarkingPlan 単体でも白線・黄線・導流帯・横断歩道を自動描画できる
    const markings = new RoadMarkings();
    const { plan } = japaneseRoadRuleEngine.evaluateRoad({
      roadId: "direct-render-plan",
      lengthM: 120,
      lanesPerDirection: 2,
      laneWidthM: 3.25,
      hasCrosswalks: true,
      crosswalkPositionsM: [25],
      autoZebraZone: true,
      hasDoubleWhiteCenterLine: true,
    });
    const rendered = markings.renderRoadMarkingPlan(plan);
    expect(rendered.children.length).toBeGreaterThanOrEqual(5);
  });

  it("evaluateNetwork() で大東京拡張幹線道路（GREATER_TOKYO_ARTERIAL_ROADS）全路線をルールチェックしエラー0件であることを保証する", () => {
    const engine = new JapaneseRoadRuleEngine();
    const centerHalfClear =
      JAPANESE_ROAD_LAW_SPEC.centerLine.doubleWhiteGapM * 0.5 +
      JAPANESE_ROAD_LAW_SPEC.centerLine.doubleWhiteLineWidthM;

    const roadInputs = GREATER_TOKYO_ARTERIAL_ROADS.map((road) => ({
      roadId: road.id,
      roadName: road.displayName,
      category: (road.lanesPerDirection >= 2 ? "urban_arterial" : "local_street") as
        | "urban_arterial"
        | "local_street",
      geometryKind: "arterial_polyline" as const,
      lengthM: 300,
      lanesPerDirection: road.lanesPerDirection,
      laneWidthM: resolveCompliantLaneWidth(
        road.widthMeters * 0.5 - 0.65 - centerHalfClear,
        road.lanesPerDirection,
      ),
      shoulderWidthM: 0.65,
      sidewalkWidthM: road.sidewalkWidthMeters,
      hasYellowCenterLine: road.hasYellowCenterLine,
      hasCrosswalks: true,
      hasTrafficLights: true,
    }));

    const networkResult = engine.evaluateNetwork(roadInputs);
    expect(networkResult.roads).toHaveLength(GREATER_TOKYO_ARTERIAL_ROADS.length);
    expect(networkResult.report.passed).toBe(true);
    expect(networkResult.report.errorCount).toBe(0);
  });
});
