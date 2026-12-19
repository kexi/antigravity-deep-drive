---
title: Project PLATEAU 2025 全23区・全道路MVT立体化・建物物理衝突・40km×40km地盤統合
status: active
tags:
  - architecture
  - open-data
  - plateau-lod
  - roads
  - physics
  - streaming
  - testing
trust_signals:
  verified_date: 2026-12-19
  author: antigravity
---

# Project PLATEAU 2025 全23区・全道路MVT立体化・建物物理衝突・40km×40km地盤統合

## 概要
[083-plateau-2025-all-23-wards-22-layers-utilization.md](./083-plateau-2025-all-23-wards-22-layers-utilization.md) の 23区・22データセット種別基盤を拡張し、**東京23区全域の「全ての道」と「全ての建物」**を物理衝突・動的重複抑制・層別 LRU 付きでシームレスに走行できるオープンワールド基盤へ引き上げた。

## 主要な設計判断と変更内容

### 1. 全23区 `tran` MVT（LOD1 細街路100% + LOD2 車道/歩道/交差部/島）カタログ拡張
- `scripts/fetch_urban_open_data.py` に `tranLod1MvtUrl` 収集を追加し、`--plateau-only` モードで既存データ（街路樹 1,680本・POI 739件・鉄道 127本・DEM1A・航空写真モザイク）を保持したまま `apps/web/public/data/tokyo_urban_opendata.json`（524.6 KB）を更新。
- 実測カバレッジ: `tranLod1MvtUrl` **23/23区**、`tranLod2MvtUrl` **23/23区**、`bldgLod2TextureUrl` **23/23区**、`bldgLod1Url` **23/23区**。
- `tran` LOD2 MVT は幹線道路の存在しない住宅街タイルで HTTP 404 を返す仕様を確認済み。異常エラーとしてカウントせず、静かに LOD1 `Road` へフォールバックする。

### 2. 40km × 40km（1,600 km²）地盤・物理ワールド拡張と差分抑制最適化
- `apps/web/src/city/tokyoStationMap.ts`:
  - `CityWideGroundMesh` を `24000×24000 (144×144)` から `40000×40000 (192×192)` へ拡大。
  - 渋谷 Trimesh（`x ∈ [-1944, -392], z ∈ [-680, 1360]`）を囲む4象限 Rapier 固定地盤コライダーを `±12000` から `±20000` へ拡大（追加コライダー 0 個）。
  - `setDynamicPlateauTileSuppression(tileId, bounds)` と `getWorldOriginStaticBody()` を公開。
- `apps/web/src/city/greaterTokyoExpansion.ts`:
  - `outerChunkInstancedBuckets` に `suppressedStates: Uint8Array` を導入し、抑止状態が反転したインスタンスだけ `setMatrixAt` と `instanceMatrix.needsUpdate = true` を発行する差分更新へ最適化。

### 3. MVT リング分割と `PlateauRoadNetworkStreamer`
- `apps/web/src/openData/plateauMvtDecoder.ts`: `MvtGroupedPolygon`・`splitMvtPolygonRings`（MVT v2.1 規約: Y下向き座標で符号付き面積 > 0 が外輪、< 0 が内孔。先頭負面積リングは反転救済）・`mvtCoordToWgs84` を追加。
- `apps/web/src/openData/plateauRoadNetworkStreamer.ts`:
  - `buildPlateauRoadTileMeshes` で `THREE.ShapeUtils.triangulateShape` によるポリゴン三角形化、渋谷地形領域内（`SHIBUYA_TERRAIN_BOUNDS`）での 14m 辺細分化、丸の内回転座標系除外（`MARUNOUCHI_ROTATED_FRAME_EXCLUSION`）、全三角形の `+Y` 上向き法線保証、ワールド空間 UV（`x * 0.08, z * 0.08`）を実装。
  - 垂直 Z-fighting 回避階層:
    - GSI 航空写真: `y = -0.005m`（`polygonOffset 2.5`）
    - PLATEAU LOD1 `Road`: `y = groundY + 0.004m`（`polygonOffset 1.6`）
    - PLATEAU LOD2 `車道部` / `車道交差部`: `y = groundY + 0.008m`（`polygonOffset 1.3`）
    - 道路縁線 (`LineSegments`): `y = groundY + 0.012m`
    - PLATEAU LOD2 `歩道部`: `y = groundY + 0.014m`（`polygonOffset 1.0`）
    - PLATEAU LOD2 `島`: `y = groundY + 0.018m`（`polygonOffset 0.9`）
    - 既存プロシージャル幹線道路: `y = +0.020..+0.050m`
  - 進行方向先読み付き `zoom=16` LRU ストリーミング（`high: 16 / medium: 9 / low: 4`）、天候濡れ率同期 `setRainWetness`、`queryRoadAtPoint`（LOD2 優先）、`isPointOnPlateauRoad` を実装。

### 4. `Plateau3DTilesStreamer` 建物物理衝突・層別LRU・LOD1フォールバック
- `GroundedFeatureRecord` に接地後ワールド AABB（`minX/maxX/minY/maxY/minZ/maxZ`）を保持。
- `bldg_lod2` リーフのうち幅 >= 2.0m・奥行 >= 2.0m・高さ >= 2.5m の各建物に固定 Rapier cuboid コライダー（`hx = w*0.48, hy = h*0.5, hz = d*0.48`、摩擦 `0.65`、反発 `0.08`）を生成。表示切替時に `setEnabled` 同期、退避・層OFF・破棄時に `evictLeafEntry` を通じて `world.removeCollider` と `onBuildingTileCoverageChange(tileId, null)` を必ず実行。
- 単一グローバル上限（72枚）を廃止し、`PER_LAYER_LRU_BUDGET`（`bldg_lod2: 56/32/14` ほか層別バジェット）へ移行して補助層による建物追い出しを根絶。予算 0 の層は `update()` 側でフェッチ抑止してスラッシングを回避。
- `bldgLod2TextureUrl` → `bldgLod2NoTextureUrl` → `bldgLod1Url` の多段タイルセットフォールバックを実装。

### 5. UI・テレメトリ統合（`main.ts` / `index.html` / `i18n.ts`）
- `#plateau-mode-buttons` に `ハイブリッド` / `全PLATEAU LOD2` / `OFF` モード切替と `全道路MVT (23区)` トグル（既定 ON）を追加し、`ja`/`en`/`zh` 多言語化。
- `Plateau3DTilesStreamer` の `isBlockedByRoad` を既存幹線道路判定＋`plateauRoadNetwork.isPointOnPlateauRoad` の論理和へ統合。
- `#gis-road-display` に `PLATEAU:<道路名/種別>`、ストリーミング表示に `Road X` を追記。

## 検証（Trust Signals）
- `apps/web/src/tests/plateauAllData.test.ts` にて全23区 `tranLod1MvtUrl`/`tranLod2MvtUrl`/`bldgLod2TextureUrl`/`bldgLod1Url` 完備、`splitMvtPolygonRings`、道路メッシュの `+Y` 法線と垂直Y階層、LOD2 優先クエリ、層別 LRU 保護、Rapier コライダー解放・抑止解除コールバックを自動検証。
- `just format-code` / `just check-actions` / `just check-knowledge` / `just check-types` / `just lint-code` / `ruff check` / `vitest` / `just build-app` / `just build-pages` およびローカル配信ブラウザ確認（裏道スポーン・`全PLATEAU LOD2`＋テーマ着色・コンソールエラー 0）は本ドキュメント直後に実行確認。
