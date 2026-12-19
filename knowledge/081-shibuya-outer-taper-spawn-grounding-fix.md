---
title: 渋谷外周コサインテーパー帯の地下スポーン・奈落落下・東京駅強制ワープ修正（sampleWorldGroundY SSOT 化）
status: active
tags:
  - physics
  - shibuya
  - open-data
  - roads
  - testing
trust_signals:
  verified_date: 2026-12-19
  author: antigravity-agent
  verification_method: vitest-rapier-trimesh-spawn-typecheck-lint-prod-build-browser-visual-check
---

# 渋谷外周コサインテーパー帯の地下スポーン・奈落落下修正

## 事象

`?area=tokyo&lat=35.66708&lon=139.70458&heading=88`（ローカル座標 `x = -623.25, z = -566.33`、渋谷北側コサインテーパー帯 `z ∈ [-660, -440]`）を開くと、地面・道路が見えず周囲の建物が宙に浮いた空間（地形の裏側）へ出現し、約 3 秒後に `y < -10.0m` の安全リセットが発火して東京駅・行幸通りへ強制テレポートされていた。

---

## 原因

`apps/web/src/main.ts` に残存していた `isShibuyaElevationZone(x, z)` が、実地形メッシュ＆Rapier Trimesh コライダー（`SHIBUYA_TERRAIN_BOUNDS: x ∈ [-1944, -392], z ∈ [-680, 1360]`）ではなく、より狭い原 DEM グリッド境界（`x ∈ [-1680, -380], z ∈ [-240, 920]`）でハードコードされていた。

- `(-623.25, -566.33)` の実地形・コライダーは `y = +2.338m` に存在するが、`isShibuyaElevationZone` が `false` を返したため、車両が **`y = 0.62m`（地下 `1.72m`）** にスポーンして片面 Trimesh の下へ落下していた。
- 同じ誤判定により、`teleportVehicleToLocal`・`urbanStreetscape`・`urbanTransit`・`plateau3dTiles`・`laneDebugOverlayGroup` も北・南・西側のテーパー帯全域で `y = 0` を参照していた。
- さらに `greaterTokyoExpansion.ts` の渋谷テーパー区間道路分割が `40m` 間隔と粗く、コサインテーパーに対して弦偏差が生じていた。

---

## 修正内容

1. **地表標高とスポーン高さの SSOT 化 ([`apps/web/src/openData/gsiPlateauLoader.ts`](../apps/web/src/openData/gsiPlateauLoader.ts))**
   - `sampleWorldGroundY(x, z)` を新設（範囲外は `sampleShibuyaTerrainY` 自体が `0` を返すため呼び出し側の範囲重複を廃止）。
   - `resolveVehicleSpawnY(x, z, suspensionClearanceM = 0.72)` を新設（静的平衡 `0.622m` に対して `+0.10m` の安全マージンを持たせ、急勾配 8m 凹状 Trimesh 弦上での食い込み落下を防止）。
2. **`main.ts` の旧範囲判定撤廃 ([`apps/web/src/main.ts`](../apps/web/src/main.ts))**
   - `isShibuyaElevationZone` を削除し、初期スポーン・テレポート・`urbanStreetscape`・`urbanTransit`・`plateau3dTiles`・`laneDebugOverlayGroup` の全 6 箇所を `sampleWorldGroundY` / `resolveVehicleSpawnY` へ置換。
3. **テーパー区間道路分割の細分化 ([`apps/web/src/city/greaterTokyoExpansion.ts`](../apps/web/src/city/greaterTokyoExpansion.ts))**
   - 渋谷起伏テーパー区間（`x < -395`）の道路分割幅を `40m` から `12m` へ細分化。

---

## 検証

- [`apps/web/src/tests/urbanOpenDataRealism.test.ts`](../apps/web/src/tests/urbanOpenDataRealism.test.ts) に回帰テストを追加:
  - 北・南・西側テーパー帯の `sampleWorldGroundY` が `sampleShibuyaTerrainY` と一致（`(-623.25, -566.33)` で `> 1.5m`）し、範囲外は `0`。
  - `SHIBUYA_TERRAIN_BOUNDS` 全域格子で `resolveVehicleSpawnY(x, z) >= sampleShibuyaTerrainY(x, z) + 0.65`。
  - 8m 間隔 Rapier Trimesh パッチ上で `VehiclePhysics` を 180 ステップ（3 秒）実行し、地下落下・東京駅ワープなしで地表上に安定接地することを確認。
- ローカル（`http://localhost:3000/?area=tokyo&lat=35.66708&lon=139.70458&heading=88`、1280×800）で走行モード遷移後 9 秒以上無操作待機し、以下を目視確認:
  - URL・HUD GPS とも `35.66708°N, 139.70458°E (X: -623.3 · Z: -566.3 · TP +23.4m · 東 88°)` を維持し、地下落下・東京駅強制ワープが発生しないこと。
  - コックピット視点・チェイス視点ともに車両が空中写真地形の上へ確実に接地し、ヘッドライトが地面を照らし、左右の建物群も宙浮きなしで接地していること（なお当該座標は道路メッシュ未整備の道路外エリアのため路面標示は存在しない）。
