---
title: 道路すり抜け落下の根絶（江ノ島 R134 DEM 落ち込み・島 Trimesh 突出・広域コライダー空白・片面 Trimesh 貫通ガード）
status: active
tags:
  - physics
  - roads
  - vehicle
  - testing
trust_signals:
  verified_date: 2026-12-19
  author: antigravity
---

# 道路すり抜け落下の根絶（江ノ島 R134 / 広域道路網 / 片面 Trimesh 貫通防止）

## 事象と根本原因

実機運転中に「道路をすり抜けてしまう」現象が発生した。全 7 エリアの視覚路面メッシュと Rapier 物理コライダーを網羅レイキャスト監査した結果、以下の 4 つの実欠陥を特定した。

1. **国道134号 鎌倉高校前 (`Route134Carriageway`) の 7.4m 路面落ち込み・7.8m 崖突出（最重大・即時再現）**:
   - 視覚道路 `Route134Carriageway` は `xRel ∈ [-245, +1200]` を標高 `y = 10.2m` の水平スラブで描画していたが、`EnoshimaSceneBuilder.attachPhysics()` の Hero Trimesh は `|xRel| < 65m` のみ `sampleSlopeY(zRel) = 10.2m` を使い、`|xRel| >= 65m` で生 DEM (`sampleEnoshimaTerrainY`) へ切り替えていた。
   - 実測 `enoshima_opendata.json` 読込時、`xRel ∈ [-170, -65]` では海側車線下の DEM が砂浜標高 **`y = 2.61m〜3.94m`** へ急落するため、江ノ島デフォルトスポーン (`xRel = +45m`) から西へ 3 秒直進しただけで視覚アスファルト (`y = 10.2m`) を真っ直ぐすり抜けて地下 7.4m へ落下していた（旧単体テストは `enoshima_opendata.json` 未読込のフォールバック断面だけで実行していたため検出をすり抜けていた）。
   - 逆に東側 `xRel ∈ [+65, +170]` では DEM 崖が **`y = 18.02m`**（視覚道路より +7.8m 上）へ突き出していた。
2. **江ノ島リージョン 89% の地形コライダー空白 (`133/150` グリッドが奈落)**:
   - `ENOSHIMA_TERRAIN_BOUNDS` (`6km × 4km`) のうち物理 Trimesh が存在したのは踏切周辺 (`360m × 191m`) と本島 (`1600m × 1600m`) のみだった。
   - そのため、鎌倉市・腰越・片瀬・すばな通り北側（江ノ島駅付近）・日坂上 (`zRel < -135m`)・七里ヶ浜に描画される PLATEAU MVT 道路へ進入すると、視覚道路の下にコライダーが一切存在せずそのまま奈落へすり抜けていた。
3. **本島 Trimesh の道路突き出し (+4.4m〜+9.8m) と折れ点コーナースキマ**:
   - `EnoshimaIslandBuilder.attachPhysics()` の本島 Trimesh は視覚 DEM のような道路下彫り込みを行っておらず、`Route134WestExtension` (`xRel = -1342..-1505`) 上へ最大 +4.4m、`EnoshimaIslandSeasideDrive` (`xRel = -1870, zRel = +540`) 上へ最大 +9.8m 突き出していた。また 33m 粗格子 (`48×48`) により島内急斜面で最大 11.8m の乖離が生じていた。
4. **`VehiclePhysics.update()` の地下リスポーンと片面 Trimesh 貫通リスク**:
   - `y < -10.0m` のコース外安全リセットが `Math.max(1.2, areaDef.spawnGroundOffsetY + 0.8)` (= `1.52m`) をハードコードしており、標高 `10.2m` の江ノ島で落下すると道路の 8.7m 地下へ再スポーンして無限落下ループに陥っていた。

## 修正内容

1. **国道134号 連続厚肉スラブ化と Hero Trimesh・丘陵クランプ (`apps/web/src/city/enoshimaSceneBuilder.ts`)**:
   - `Route134Carriageway` 全長 (`xRel ∈ [-250, +1210]`) を 1 本の厚肉走行可能スラブ（`topY = 10.2m`, 厚さ `1.0m`）で貫通させ、Hero Trimesh および視覚 `EnoshimaHillsideTerrain` の R134 帯を `ROUTE134_ROAD_Y` 以下へクランプした。
2. **江ノ島リージョン全域 Trimesh・道路下彫り込み・すばな通り/仲見世/折れ点封止 (`apps/web/src/city/enoshimaIslandBuilder.ts`, `apps/web/src/openData/enoshimaTerrain.ts`)**:
   - 本島 Trimesh を `96×96` (16.7m) へ高精細化し、全舗装道路・橋・駐車場・岸壁コリドー下を `-0.45m` 彫り込み、さらに沿岸本土 (`96×32`)・リージョン全域 (`96×64`, `ENOSHIMA_TERRAIN_BOUNDS` 全 24 km²) の走行可能 Trimesh を追加（外海・マリーナ水面は `-2.5m` として海面落下救済を維持）。
   - `ENOSHIMA_SUBANA_DORI_POINTS` / `ENOSHIMA_NAKAMISE_POINTS` を SSOT 化して走行可能リボンコライダーを追加し、`addRoadRibbonColliders` の全折れ点に円盤/角丸ジョイントパッドを配置してコーナー外側の楔形スキマを封止した。
3. **片面 Trimesh 貫通防止ガードと実路面高リスポーン (`apps/web/src/physics/vehicle.ts`, `tokyoStationMap.ts`, `main.ts`)**:
   - 4輪非接地かつ下向き落下時に直上 `3.0m` のみ走行可能路面を再探索する貫通防止ガードを追加し、渋谷・大東京・江ノ島の全エリアで片面 Trimesh 貫通を構造的に根絶した。
   - コース外リセット高さを `resolveVehicleSpawnY(...)` へ統一し、`TokyoStationMap.onDrivableCollidersChanged` 通知も接続した。

## 検証結果（Trust Signals）

- 実測 `enoshima_opendata.json` を読み込んだ実 Rapier 単体テスト（`enoshima.test.ts`）で、`Route134Carriageway` 全長 (`-245..+1200m`)・R134 西延長・島内道路・すばな通り・日坂上・腰越・七里ヶ浜・リージョン全域のレイキャスト穴 0 件および `-45..-190m` 連続実走行 (`y ∈ [9.9, 10.6]`) を検証。
- `vehicle.test.ts` で片面 Trimesh 裏側からの即時復帰、虚空での誤ワープ無し、江ノ島コース外落下時の `y > 10.5m` 正常復帰を検証。
- Playwright MCP 実機 WebGL2 走行テストで江ノ島デフォルト発進からの連続西進・全 5 ワープ地点・PLATEAU MVT 道路レイキャストのすり抜けゼロを確認。
