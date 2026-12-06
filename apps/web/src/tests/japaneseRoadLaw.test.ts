import { describe, expect, it } from "vitest";
import * as THREE from "three";
import RAPIER from "@dimforge/rapier3d-compat";
import {
  JAPANESE_ROAD_LAW_SPEC,
  resolveCompliantLaneWidth,
  resolveNoLaneChangeSolidLength,
  resolveStopLineWidth,
} from "../roads/lanes";
import { GREATER_TOKYO_ARTERIAL_ROADS } from "../city/greaterTokyoExpansion";
import { JapaneseRoadBuilder } from "../roads/roadBuilder";
import { RoadMarkings } from "../roads/roadMarkings";
import { useSilentTestLogger } from "./testHelpers";

describe("JapaneseRoadLawSpec - 道路交通法・標識令・道路構造令 準拠車線システム検証", () => {
  useSilentTestLogger();

  it("JAPANESE_ROAD_LAW_SPEC が標識令・道路構造令の法定寸法定数を正確に保持していることを保証する", () => {
    // 中央線（標識令 205 / 102の2）
    expect(JAPANESE_ROAD_LAW_SPEC.centerLine.standardWidthM).toBe(0.15);
    expect(JAPANESE_ROAD_LAW_SPEC.centerLine.arterialWidthM).toBe(0.2);
    expect(JAPANESE_ROAD_LAW_SPEC.centerLine.dashLengthM).toBe(5.0);
    expect(JAPANESE_ROAD_LAW_SPEC.centerLine.gapLengthM).toBe(5.0);
    expect(JAPANESE_ROAD_LAW_SPEC.centerLine.doubleWhiteLineWidthM).toBe(0.15);
    expect(JAPANESE_ROAD_LAW_SPEC.centerLine.doubleWhiteGapM).toBe(0.15);

    // 車両通行帯境界線（標識令 109 / 102の2）
    expect(JAPANESE_ROAD_LAW_SPEC.laneDivider.widthM).toBe(0.15);
    expect(JAPANESE_ROAD_LAW_SPEC.laneDivider.urbanDashLengthM).toBe(5.0);
    expect(JAPANESE_ROAD_LAW_SPEC.laneDivider.urbanGapLengthM).toBe(5.0);
    expect(JAPANESE_ROAD_LAW_SPEC.laneDivider.expresswayDashLengthM).toBe(8.0);
    expect(JAPANESE_ROAD_LAW_SPEC.laneDivider.expresswayGapLengthM).toBe(12.0);

    // 進路変更禁止黄色実線（規制標示 102の2 / 道交法第26条の2）
    expect(JAPANESE_ROAD_LAW_SPEC.noLaneChange.standardLengthM).toBe(30.0);
    expect(JAPANESE_ROAD_LAW_SPEC.noLaneChange.widthM).toBe(0.15);

    // 車道外側線（区画線 201）
    expect(JAPANESE_ROAD_LAW_SPEC.shoulderLine.widthM).toBe(0.15);

    // 停止線（指示標示 203）
    expect(JAPANESE_ROAD_LAW_SPEC.stopLine.multiLaneWidthM).toBe(0.45);
    expect(JAPANESE_ROAD_LAW_SPEC.stopLine.singleLaneWidthM).toBe(0.3);
    expect(JAPANESE_ROAD_LAW_SPEC.stopLine.distanceBeforeCrosswalkEdgeM).toBe(1.5);

    // 横断歩道（指示標示 201）
    expect(JAPANESE_ROAD_LAW_SPEC.crosswalk.stripeWidthM).toBe(0.45);
    expect(JAPANESE_ROAD_LAW_SPEC.crosswalk.stripeGapM).toBe(0.45);

    // 予告ダイヤマーク（指示標示 210: ◇）
    expect(JAPANESE_ROAD_LAW_SPEC.crosswalkDiamond.distancesBeforeCrosswalkM).toEqual([30.0, 50.0]);

    // 進行方向別通行区分（規制標示 110）路面矢印
    expect(JAPANESE_ROAD_LAW_SPEC.laneArrow.distancesBeforeStopLineM).toEqual([10.0, 22.0]);
    for (const arrowDist of JAPANESE_ROAD_LAW_SPEC.laneArrow.distancesBeforeStopLineM) {
      expect(arrowDist).toBeLessThan(JAPANESE_ROAD_LAW_SPEC.noLaneChange.standardLengthM);
    }

    // 導流帯（ゼブラゾーン: 指示標示 208の2）
    expect(JAPANESE_ROAD_LAW_SPEC.zebraZone.borderWidthM).toBe(0.15);
    expect(JAPANESE_ROAD_LAW_SPEC.zebraZone.stripeWidthM).toBe(0.45);
    expect(JAPANESE_ROAD_LAW_SPEC.zebraZone.stripePitchM).toBe(1.5);

    // 道路構造令 第5条 車線幅員上限
    expect(JAPANESE_ROAD_LAW_SPEC.laneWidth.maxUrbanArterialM).toBe(3.5);
  });

  it("resolveNoLaneChangeSolidLength / resolveStopLineWidth / resolveCompliantLaneWidth が境界条件・異常値を正しく処理することを保証する", () => {
    // 進路変更禁止 30m 標準と短区間 45% 縮退・最小長 4m・異常値 0
    expect(resolveNoLaneChangeSolidLength(100)).toBe(30.0);
    expect(resolveNoLaneChangeSolidLength(67)).toBe(30.0);
    expect(resolveNoLaneChangeSolidLength(40)).toBeCloseTo(18.0, 5);
    expect(resolveNoLaneChangeSolidLength(8)).toBe(0); // 8 * 0.45 = 3.6 < 4.0
    expect(resolveNoLaneChangeSolidLength(0)).toBe(0);
    expect(resolveNoLaneChangeSolidLength(-10)).toBe(0);
    expect(resolveNoLaneChangeSolidLength(Number.NaN)).toBe(0);

    // 停止線幅: 片側2車線以上=0.45m、1車線=0.30m
    expect(resolveStopLineWidth(3)).toBe(0.45);
    expect(resolveStopLineWidth(2)).toBe(0.45);
    expect(resolveStopLineWidth(1)).toBe(0.3);
    expect(resolveStopLineWidth(0)).toBe(0.3);

    // 車線幅員: [2.75m, 3.50m] クランプ
    expect(resolveCompliantLaneWidth(12.0, 3)).toBe(3.5); // 4.0 -> 3.50 上限クランプ
    expect(resolveCompliantLaneWidth(9.6, 3)).toBeCloseTo(3.2, 5);
    expect(resolveCompliantLaneWidth(2.0, 1)).toBe(2.75); // 下限 2.75m クランプ
  });

  it("GREATER_TOKYO_ARTERIAL_ROADS の片側2車線以上の幹線道路に hasYellowCenterLine: true が残存していないことを保証する", () => {
    const multiLaneRoads = GREATER_TOKYO_ARTERIAL_ROADS.filter((r) => r.lanesPerDirection >= 2);
    expect(multiLaneRoads.length).toBeGreaterThan(0);

    const offending = multiLaneRoads.filter((r) => r.hasYellowCenterLine);
    expect(offending.map((r) => r.id)).toEqual([]);
  });

  it("信号あり道路ではダイヤマーク（◇）を生成せず無信号横断歩道あり道路でのみ 30m/50m に生成し、double_white 中央線が2本の白実線として生成されることを保証する", async () => {
    await RAPIER.init();
    const world = new RAPIER.World({ x: 0, y: -9.81, z: 0 });
    const builder = new JapaneseRoadBuilder();

    const baseConfig = {
      name: "RoadLawDiamondTest",
      lanesPerDirection: 2,
      laneWidth: 3.25,
      shoulderWidth: 0.75,
      sidewalkWidth: 0,
      curbHeight: 0.15,
      length: 200,
      hasWhiteDashedLines: true,
      hasCrosswalks: true,
    };

    // 1. 信号あり道路: ダイヤマーク（◇）は 0 件
    const signalized = builder.buildSegment(
      { ...baseConfig, hasTrafficLights: true },
      world,
      RAPIER,
      new THREE.Vector3(0, 0, 0),
    );
    const signalizedDiamonds: THREE.Object3D[] = [];
    signalized.group.traverse((obj) => {
      if (obj.name === "CrosswalkDiamondGroup") {
        signalizedDiamonds.push(obj);
      }
    });
    expect(signalizedDiamonds).toHaveLength(0);

    // 2. 無信号横断歩道あり道路: 横断歩道手前 30m / 50m にダイヤマーク（◇）が生成されること
    const unsignalized = builder.buildSegment(
      { ...baseConfig, hasTrafficLights: false },
      world,
      RAPIER,
      new THREE.Vector3(50, 0, 0),
    );
    const unsignalizedDiamonds: THREE.Object3D[] = [];
    unsignalized.group.traverse((obj) => {
      if (obj.name === "CrosswalkDiamondGroup") {
        unsignalizedDiamonds.push(obj);
      }
    });
    expect(unsignalizedDiamonds.length).toBeGreaterThanOrEqual(4);

    // 3. double_white 中央線が 2 本の白実線として生成されること
    const markings = new RoadMarkings();
    const doubleWhiteGroup = markings.createCenterLine(60, false, [], 2, { doubleWhite: true });
    expect(doubleWhiteGroup.userData.lineStyle).toBe("double_white");
    const lineMeshes: THREE.Mesh[] = [];
    doubleWhiteGroup.traverse((obj) => {
      if ((obj as THREE.Mesh).isMesh) {
        lineMeshes.push(obj as THREE.Mesh);
      }
    });
    expect(lineMeshes.length).toBe(2);
    const xs = lineMeshes.map((m) => m.position.x).sort((a, b) => a - b);
    expect(xs[1] - xs[0]).toBeCloseTo(
      JAPANESE_ROAD_LAW_SPEC.centerLine.doubleWhiteLineWidthM +
        JAPANESE_ROAD_LAW_SPEC.centerLine.doubleWhiteGapM,
      3,
    );
  });
});
