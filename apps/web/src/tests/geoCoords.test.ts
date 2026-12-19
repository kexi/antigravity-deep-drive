import { describe, expect, it } from "vitest";
import {
  DRIVE_AREA_DEFINITIONS,
  DRIVE_AREA_LIST,
  GIS_ANCHOR_LOCAL,
  GIS_ANCHOR_WGS84,
  GREATER_TOKYO_LANDMARK_COORDS,
  detectDriveArea,
  getDriveAreaDefinition,
  localToWgs84,
  wgs84ToLocal,
  type DriveAreaId,
} from "../openData/geoCoords";
import { GREATER_TOKYO_LANDMARKS } from "../city/greaterTokyoExpansion";
import { resolveChunkIdAtPosition } from "../city/openWorldStreaming";

describe("GeoCoords - 単一右手法線 GIS 座標系 (+X=東, -Z=北) および 7エリア SSOT 検証", () => {
  it("アンカー座標（渋谷ストリーム）が誤差 0m で一致し、旧境界 x = -345 を跨いでも連続（境界ワープゼロ）であることを保証する", () => {
    const anchorLocal = wgs84ToLocal(GIS_ANCHOR_WGS84.lat, GIS_ANCHOR_WGS84.lon);
    expect(anchorLocal.x).toBeCloseTo(GIS_ANCHOR_LOCAL.x, 4);
    expect(anchorLocal.z).toBeCloseTo(GIS_ANCHOR_LOCAL.z, 4);

    // 旧分岐境界 x = -345 の両側 (±0.01m) で不連続ジャンプ（旧 5.4km ワープ）が一切起きないこと
    const leftWgs = localToWgs84(-345.01, 200);
    const rightWgs = localToWgs84(-344.99, 200);
    const leftBack = wgs84ToLocal(leftWgs.lat, leftWgs.lon);
    const rightBack = wgs84ToLocal(rightWgs.lat, rightWgs.lon);
    const jumpDistM = Math.hypot(rightBack.x - leftBack.x, rightBack.z - leftBack.z);
    expect(jumpDistM).toBeLessThan(0.05);

    // 右手法線方位検証: 北へ移動 (+lat) → -Z、東へ移動 (+lon) → +X
    const northLocal = wgs84ToLocal(GIS_ANCHOR_WGS84.lat + 0.01, GIS_ANCHOR_WGS84.lon);
    const eastLocal = wgs84ToLocal(GIS_ANCHOR_WGS84.lat, GIS_ANCHOR_WGS84.lon + 0.01);
    expect(northLocal.z).toBeLessThan(anchorLocal.z);
    expect(northLocal.x).toBeCloseTo(anchorLocal.x, 2);
    expect(eastLocal.x).toBeGreaterThan(anchorLocal.x);
    expect(eastLocal.z).toBeCloseTo(anchorLocal.z, 2);
  });

  it("全7ドライブエリアのスポーン座標で detectDriveArea が各エリアIDと 100% 一致することを保証する", () => {
    expect(DRIVE_AREA_LIST).toHaveLength(7);

    const expectedAreas: DriveAreaId[] = [
      "shibuya",
      "tokyo",
      "shinjuku",
      "odaiba",
      "skytree",
      "sangenjaya",
      "enoshima",
    ];
    for (const areaId of expectedAreas) {
      const def = getDriveAreaDefinition(areaId);
      expect(def).toBe(DRIVE_AREA_DEFINITIONS[areaId]);
      expect(detectDriveArea(def.spawnLocal.x, def.spawnLocal.z)).toBe(areaId);
    }
  });

  it("全7大ランドマークおよび主要10ランドマークの WGS84 ⇄ ローカル往復精度が 1mm 未満であり、チャンクIDとも一致することを保証する", () => {
    for (const [key, entry] of Object.entries(GREATER_TOKYO_LANDMARK_COORDS)) {
      const roundTripWgs = localToWgs84(entry.local.x, entry.local.z);
      const roundTripLocal = wgs84ToLocal(roundTripWgs.lat, roundTripWgs.lon);
      const errM = Math.hypot(roundTripLocal.x - entry.local.x, roundTripLocal.z - entry.local.z);
      expect(errM, `${key} round-trip error`).toBeLessThan(0.001);
    }

    expect(GREATER_TOKYO_LANDMARKS).toHaveLength(7);
    for (const lm of GREATER_TOKYO_LANDMARKS) {
      const resolvedChunk = resolveChunkIdAtPosition(lm.x, lm.z);
      expect(resolvedChunk, `${lm.id} chunk match`).toBe(lm.chunkId);
    }
  });
});
