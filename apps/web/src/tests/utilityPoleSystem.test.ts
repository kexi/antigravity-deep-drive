import { describe, expect, it } from "vitest";
import * as THREE from "three";
import RAPIER from "@dimforge/rapier3d-compat";
import {
  createSeededRandom,
  evaluateCatenaryPoint,
  resolveUtilityPoleAreaPolicy,
  UtilityPoleNetworkSystem,
} from "../roads/utilities";
import type { SidewalkSegmentRecord } from "../roads/sidewalks/sidewalkSchema";
import { TokyoStationMap } from "../city/tokyoStationMap";
import { sampleShibuyaTerrainY } from "../openData/gsiPlateauLoader";
import { useSilentTestLogger } from "./testHelpers";

function makeSyntheticSidewalkSegment(params: {
  id: string;
  roadId: string;
  roadName: string;
  side: "left" | "right";
  presetId: SidewalkSegmentRecord["presetId"];
  startX: number;
  startZ: number;
  dirX: number;
  dirZ: number;
  lengthMeters: number;
  widthMeters?: number;
}): SidewalkSegmentRecord {
  const widthMeters = params.widthMeters ?? 3.2;
  const steps = Math.max(4, Math.ceil(params.lengthMeters / 12));
  const len = Math.hypot(params.dirX, params.dirZ) || 1;
  const tx = params.dirX / len;
  const tz = params.dirZ / len;
  const sideSign = params.side === "left" ? 1 : -1;
  const outX = sideSign * tz;
  const outZ = -sideSign * tx;
  const halfW = widthMeters * 0.5;

  const walkableSpine = [];
  const innerPts = [];
  const outerPts = [];
  for (let i = 0; i <= steps; i += 1) {
    const d = (params.lengthMeters * i) / steps;
    const x = params.startX + tx * d;
    const z = params.startZ + tz * d;
    walkableSpine.push({ x, y: 0.15, z, tx, tz, widthMeters: widthMeters - 0.2 });
    innerPts.push({ x: x - outX * halfW, z: z - outZ * halfW });
    outerPts.push({ x: x + outX * halfW, z: z + outZ * halfW });
  }
  const polygonXZ = [...innerPts, ...outerPts.reverse()];
  let minX = Infinity;
  let maxX = -Infinity;
  let minZ = Infinity;
  let maxZ = -Infinity;
  for (const p of polygonXZ) {
    if (p.x < minX) minX = p.x;
    if (p.x > maxX) maxX = p.x;
    if (p.z < minZ) minZ = p.z;
    if (p.z > maxZ) maxZ = p.z;
  }

  return {
    id: params.id,
    roadId: params.roadId,
    roadName: params.roadName,
    kind: "straight",
    side: params.side,
    presetId: params.presetId,
    pavingStyle: params.presetId === "shibuya_brick" ? "interlocking_brick" : "granite_slab",
    widthMeters,
    curbHeightMeters: 0.15,
    lengthMeters: params.lengthMeters,
    areaSqMeters: widthMeters * params.lengthMeters,
    rampCount: 0,
    tactilePadCount: 0,
    catchBasinCount: 0,
    hasGuardrail: false,
    polygonXZ,
    walkableSpine,
    bounds: { minX, maxX, minZ, maxZ },
  };
}

describe("Japanese Streetscape J1: 電柱（InstancedMesh）＋カテナリー架空電線システム", () => {
  useSilentTestLogger();

  it("懸垂線カテナリー関数が端点厳密接合・中央たるみ量・坂道高低差の対称性を満たすことを保証する", () => {
    const p0 = { x: 0, y: 10.0, z: 0 };
    const p1 = { x: 0, y: 12.0, z: 26.0 };
    const sag = 0.85;

    const start = evaluateCatenaryPoint(p0, p1, 0, sag);
    const end = evaluateCatenaryPoint(p0, p1, 1, sag);
    const mid = evaluateCatenaryPoint(p0, p1, 0.5, sag);
    const q1 = evaluateCatenaryPoint(p0, p1, 0.25, sag);
    const q3 = evaluateCatenaryPoint(p0, p1, 0.75, sag);

    expect(start).toEqual(p0);
    expect(end).toEqual(p1);
    // 中央は線形補間高さ (11.0m) からちょうど sag (0.85m) たるむこと
    expect(mid.y).toBeCloseTo(11.0 - sag, 6);
    // 1/4 点と 3/4 点は直線からの垂下量が等しく、中央より浅いこと
    const dropQ1 = 10.5 - q1.y;
    const dropQ3 = 11.5 - q3.y;
    expect(dropQ1).toBeCloseTo(dropQ3, 6);
    expect(dropQ1).toBeGreaterThan(0.5 * sag);
    expect(dropQ1).toBeLessThan(sag);
  });

  it("エリア判定ポリシーが渋谷高密度・青山遷移帯・丸の内地中化（電柱なし既定＋上書き切替可能）を区別することを保証する", () => {
    // 渋谷商業街路（道玄坂）: 高密度・両側・複数条
    const shibuyaCommercial = resolveUtilityPoleAreaPolicy(-1250, 420, {
      roadId: "nav-road-shibuya-dogenzaka",
      roadName: "道玄坂",
      sidewalkPresetId: "shibuya_brick",
    });
    expect(shibuyaCommercial.areaId).toBe("shibuya_commercial");
    expect(shibuyaCommercial.policy.enabled).toBe(true);
    expect(shibuyaCommercial.policy.densityTier).toBe("dense");
    expect(shibuyaCommercial.policy.bothSides).toBe(true);

    // 渋谷幹線（明治通り）: 密度高め
    const shibuyaArterial = resolveUtilityPoleAreaPolicy(-720, 480, {
      roadId: "nav-road-meiji-dori",
      roadName: "明治通り",
      sidewalkPresetId: "shibuya_brick",
    });
    expect(shibuyaArterial.areaId).toBe("shibuya_arterial");
    expect(shibuyaArterial.policy.enabled).toBe(true);
    expect(shibuyaArterial.policy.baseSpacingMeters).toBeGreaterThan(
      shibuyaCommercial.policy.baseSpacingMeters,
    );

    // 青山コリドー: 中密度遷移帯
    const aoyama = resolveUtilityPoleAreaPolicy(-520, 200, {
      roadId: "nav-road-route246",
      roadName: "青山通り",
    });
    expect(aoyama.areaId).toBe("aoyama_corridor");
    expect(aoyama.policy.enabled).toBe(true);
    expect(aoyama.policy.baseSpacingMeters).toBeGreaterThan(
      shibuyaArterial.policy.baseSpacingMeters,
    );

    // 丸の内・行幸通り: 既定は無電柱化（地中化区間）
    const marunouchiDefault = resolveUtilityPoleAreaPolicy(0, 85, {
      roadId: "Gyoko-dori",
      roadName: "行幸通り",
      sidewalkPresetId: "marunouchi_granite",
    });
    expect(marunouchiDefault.areaId).toBe("marunouchi_underground");
    expect(marunouchiDefault.policy.enabled).toBe(false);
    expect(marunouchiDefault.policy.densityTier).toBe("none");

    // 丸の内上書き有効化: 切替可能なこと
    const marunouchiOverride = resolveUtilityPoleAreaPolicy(
      0,
      85,
      {
        roadId: "Gyoko-dori",
        roadName: "行幸通り",
        sidewalkPresetId: "marunouchi_granite",
      },
      { marunouchi_underground: { enabled: true, baseSpacingMeters: 36 } },
    );
    expect(marunouchiOverride.policy.enabled).toBe(true);
    expect(marunouchiOverride.policy.densityTier).toBe("sparse");
    expect(marunouchiOverride.policy.baseSpacingMeters).toBe(36);
  });

  it("シード付き乱数による間隔・高さの実在感ある揺らぎ・再現性・品質プリセット別ディテール制御・丸の内切替を保証する", () => {
    const rngA = createSeededRandom(42);
    const rngB = createSeededRandom(42);
    expect([rngA(), rngA(), rngA()]).toEqual([rngB(), rngB(), rngB()]);

    const shibuyaLeft = makeSyntheticSidewalkSegment({
      id: "sw_shibuya_l",
      roadId: "nav-road-shibuya-dogenzaka",
      roadName: "道玄坂",
      side: "left",
      presetId: "shibuya_brick",
      startX: -1100,
      startZ: 300,
      dirX: 0,
      dirZ: 1,
      lengthMeters: 260,
    });
    const shibuyaRight = makeSyntheticSidewalkSegment({
      id: "sw_shibuya_r",
      roadId: "nav-road-shibuya-dogenzaka",
      roadName: "道玄坂",
      side: "right",
      presetId: "shibuya_brick",
      startX: -1080,
      startZ: 300,
      dirX: 0,
      dirZ: 1,
      lengthMeters: 260,
    });
    const marunouchiLeft = makeSyntheticSidewalkSegment({
      id: "sw_marunouchi_l",
      roadId: "Gyoko-dori",
      roadName: "行幸通り",
      side: "left",
      presetId: "marunouchi_granite",
      startX: -10,
      startZ: 20,
      dirX: 0,
      dirZ: 1,
      lengthMeters: 220,
    });

    const sysA = new UtilityPoleNetworkSystem();
    const groupsA = sysA.buildFromSidewalks({
      sidewalkSegments: [shibuyaLeft, shibuyaRight, marunouchiLeft],
      sampleGroundY: () => 0,
      seed: 12345,
      quality: "high",
    });
    const placementsA = sysA.getAllPlacements();
    const spansA = sysA.getAllWireSpans();
    const summaryHigh = sysA.getSummary();

    // 渋谷側は両側高密度に配置され、丸の内側は地中化（0本）であること
    expect(placementsA.length).toBeGreaterThanOrEqual(14);
    expect(placementsA.every((p) => p.areaId === "shibuya_commercial")).toBe(true);
    expect(summaryHigh.areaPoleBreakdown.marunouchi_underground ?? 0).toBe(0);
    expect(summaryHigh.undergroundAreas).toContain("marunouchi_underground");

    // 同一シードで完全再現されること
    const sysB = new UtilityPoleNetworkSystem();
    sysB.buildFromSidewalks({
      sidewalkSegments: [shibuyaLeft, shibuyaRight, marunouchiLeft],
      sampleGroundY: () => 0,
      seed: 12345,
      quality: "high",
    });
    expect(sysB.getAllPlacements()).toEqual(placementsA);
    sysB.dispose();

    // 間隔と高さがロボット的な均一値ではなく実在感のある揺らぎを持つこと
    const uniqueHeights = new Set(placementsA.map((p) => p.heightMeters));
    expect(uniqueHeights.size).toBeGreaterThan(5);
    const spanLengths = spansA.map((s) => s.spanLengthMeters);
    expect(spansA.length).toBeGreaterThanOrEqual(12);
    expect(Math.max(...spanLengths) - Math.min(...spanLengths)).toBeGreaterThan(2.0);
    // 配電線（高圧+低圧）＋通信線の複数条かつ地上高 5.0m 以上であること
    for (const span of spansA) {
      expect(span.hvWireCount).toBe(3);
      expect(span.lvWireCount).toBe(2);
      expect(span.telecomWireCount).toBe(3);
      expect(span.totalWireCount).toBe(8);
      expect(span.minGroundClearanceMeters).toBeGreaterThanOrEqual(5.0);
    }

    // InstancedMesh 集約によりチャンクあたりのドローコールが抑えられていること
    expect(groupsA.length).toBeGreaterThanOrEqual(1);
    expect(summaryHigh.totalDrawCalls).toBeLessThanOrEqual(groupsA.length * 7);

    // 品質プリセット（High -> Medium -> Low）で詳細電線・変圧器・通信箱の描画負荷が段階的に下がること
    sysA.setGraphicsQuality("medium");
    const summaryMed = sysA.getSummary();
    expect(summaryMed.visibleDrawCalls).toBeLessThan(summaryHigh.visibleDrawCalls);

    sysA.setGraphicsQuality("low");
    const summaryLow = sysA.getSummary();
    expect(summaryLow.visibleDrawCalls).toBeLessThan(summaryMed.visibleDrawCalls);
    expect(summaryLow.visibleDrawCalls).toBeGreaterThan(0);

    // 丸の内上書きを有効化すれば丸の内側にも電柱＋電線が張られること
    sysA.buildFromSidewalks({
      sidewalkSegments: [marunouchiLeft],
      sampleGroundY: () => 0,
      seed: 12345,
      areaPolicyOverrides: {
        marunouchi_underground: { enabled: true, baseSpacingMeters: 34 },
      },
      quality: "high",
    });
    expect(sysA.getAllPlacements().length).toBeGreaterThanOrEqual(4);
    expect(sysA.getAllWireSpans().length).toBeGreaterThanOrEqual(3);
    expect(sysA.getSummary().undergroundAreas).not.toContain("marunouchi_underground");
    sysA.dispose();
  });

  it("TokyoStationMap 統合で渋谷高密・丸の内地中化・車道/高架非侵入・チャンクストリーミング＆全8系統監査ゼロ違反を保証する", async () => {
    await RAPIER.init();
    const world = new RAPIER.World({ x: 0, y: -9.81, z: 0 });
    const scene = new THREE.Scene();
    const cityMap = new TokyoStationMap(scene, world, RAPIER, { deferGlbLoads: true });

    const summary = cityMap.getUtilityPoleSummary();
    const placements = cityMap.utilityPoleSystem.getAllPlacements();
    const spans = cityMap.utilityPoleSystem.getAllWireSpans();

    // 渋谷側に十分な密度で電柱・変圧器・多条カテナリー電線が生成され、丸の内・内堀・銀座は地中化で0本であること
    const shibuyaPoleCount =
      (summary.areaPoleBreakdown.shibuya_commercial ?? 0) +
      (summary.areaPoleBreakdown.shibuya_arterial ?? 0);
    expect(shibuyaPoleCount).toBeGreaterThanOrEqual(40);
    expect(summary.areaPoleBreakdown.marunouchi_underground ?? 0).toBe(0);
    const leakedUndergroundPoles = placements.filter((p) => {
      const key = `${p.roadId} ${p.roadName}`.toLowerCase();
      return (
        key.includes("marunouchi") ||
        key.includes("gyoko") ||
        key.includes("hibiya") ||
        key.includes("uchibori") ||
        key.includes("ginza")
      );
    });
    expect(leakedUndergroundPoles).toEqual([]);
    const undergroundChunks = new Set([
      "marunouchi-core",
      "otemachi-west",
      "kokyo-north",
      "kokyo-west-hanzomon",
      "kokyo-north-takebashi",
      "yurakucho-east",
      "ginza-sukiyabashi",
      "shimbashi-shiodome",
      "yaesu-showadori-east",
    ]);
    for (const cid of undergroundChunks) {
      expect(summary.chunkPoleBreakdown[cid] ?? 0).toBe(0);
    }
    expect(summary.totalTransformers).toBeGreaterThan(10);
    expect(summary.totalWireSpans).toBeGreaterThanOrEqual(30);
    expect(summary.totalWireStrands).toBeGreaterThanOrEqual(180);

    // 全電柱が歩道上かつ車道・JRガード下外・有限座標であること
    const sidewalkSystem = cityMap.getSidewalkSystem();
    for (const pole of placements) {
      expect(Number.isFinite(pole.x)).toBe(true);
      expect(Number.isFinite(pole.y)).toBe(true);
      expect(Number.isFinite(pole.z)).toBe(true);
      expect(sidewalkSystem.isPointOnSidewalk(pole.x, pole.z)).toBe(true);
      const isInJrGuard =
        (pole.x >= -912 && pole.x <= -878 && pole.z >= 242 && pole.z <= 278) ||
        (pole.x >= -872 && pole.x <= -838 && pole.z >= 445 && pole.z <= 490);
      expect(isInJrGuard).toBe(false);
    }

    // 全電線スパンが法定最小地上高 5.0m 以上を維持していること
    for (const span of spans) {
      expect(span.minGroundClearanceMeters).toBeGreaterThanOrEqual(5.0);
    }

    // 空間チャンクストリーミング連動: shibuya-core をアクティブ化すると表示され、Evict で非表示化されること
    const shibuyaCorePoleChunk = cityMap.group.getObjectByName("UtilityPoleChunk_shibuya-core");
    expect(shibuyaCorePoleChunk).toBeDefined();
    await cityMap.activateWorldChunk("shibuya-core");
    cityMap.updateDistanceCulling(new THREE.Vector3(-750, 1.5, 480), 380, true);
    expect(shibuyaCorePoleChunk?.visible).toBe(true);

    // ポップイン遷移で scale.y が伸縮せず電線接続を崩さないこと
    cityMap.setWorldChunkTransition("shibuya-core", 0.3);
    expect(shibuyaCorePoleChunk?.scale.y).toBeCloseTo(1.0, 6);

    // 品質プリセット切替が距離 LOD と競合せず反映され、描画ドローコールが段階的に削減されること
    const activeHighSummary = cityMap.getUtilityPoleSummary();
    cityMap.setGraphicsQuality("medium");
    const activeMedSummary = cityMap.getUtilityPoleSummary();
    expect(activeMedSummary.visibleDrawCalls).toBeLessThan(activeHighSummary.visibleDrawCalls);

    cityMap.setGraphicsQuality("low");
    const activeLowSummary = cityMap.getUtilityPoleSummary();
    expect(activeLowSummary.visibleDrawCalls).toBeLessThan(activeMedSummary.visibleDrawCalls);
    expect(activeLowSummary.visibleDrawCalls).toBeGreaterThan(0);
    const lowDetailWire = shibuyaCorePoleChunk?.getObjectByName(
      "OverheadCatenaryWires_detail_shibuya-core",
    );
    if (lowDetailWire) {
      expect(lowDetailWire.visible).toBe(false);
    }
    cityMap.setGraphicsQuality("high");
    if (lowDetailWire) {
      expect(lowDetailWire.visible).toBe(true);
    }

    // チャンク Evict 時は非表示になり遠方描画コストゼロへ退避すること
    cityMap.evictWorldChunk("shibuya-core");
    expect(shibuyaCorePoleChunk?.visible).toBe(false);

    // 既存の道路全8系統統合監査に一切違反を出さないこと
    const audit = cityMap.getRoadInfrastructure().auditAll(scene, {
      elevationSampler: sampleShibuyaTerrainY,
      elevationRegionFilter: (x) => x < -395,
    });
    expect(audit.passed).toBe(true);

    cityMap.dispose();
  }, 45_000);
});
