---
title: 渋谷東端境界の空中写真タイル突き抜け・地面めり込み修正（zoom=16 細分割・丸の内境界クリップ・外周リム補間）
status: active
tags:
  - graphics
  - roads
  - open-data
  - shibuya
  - testing
trust_signals:
  verified_date: 2026-12-19
  author: antigravity-agent
  verification_method: vitest-barycentric-tile-height-audit-typecheck-lint-prod-build-browser-visual-check
---

# 渋谷東端境界の空中写真タイル突き抜け・地面めり込み修正

## 事象

`?area=tokyo&lat=35.66109&lon=139.70700&heading=32`（ローカル座標 `x = -402.57, z = 98.24`、渋谷盆地東端 `x = -392` 付近の国道 246 号・外苑東通り接続部）で、自車のタイヤおよび車体下半身（テールランプ直下付近まで）とガードレールが滑らかな赤褐色の地形・空中写真面に沈み込み、その先に本来のアスファルト交差点との鋭い継ぎ目が発生していた。

---

## 原因分析

1. **主因: `GsiAerialLiveTile` の粗い 12 分割グリッドによる凹状テーパー跨ぎ突き抜け**
   - `GsiAerialGroundSystem.loadLiveTile` は渋谷盆地に重なる `zoom=16` ライブ空中写真タイル（約 `500m × 500m`）を `segs = 12`（`41.74m` 間隔）で生成していた。
   - タイル `16/58200/25811`（`x ∈ [-844.98, -344.07], z ∈ [23.97, 519.14]`）では列 10（`x = -427.56`, `tileY ≈ 2.803m`）と列 11（`x = -385.81`, `tileY ≈ -0.132m`）が凹状コサインテーパー（`x ∈ [-500, -395]`）を直線弦で跨ぐため、`x = -402.57` 上空で `y ≈ +1.05m`（実路面標高 `0.171m` より約 `+0.88m` 上）へ突き抜けて自車下半身とガードレールを覆っていた。
   - さらに同タイルの `polygonOffsetFactor: 3.5` が `ShibuyaTerrainMesh`（`3.0`）より奥になっていたほか、非回転タイルが丸の内回転座標系コア（`y = -0.006m`）の上へ重なる問題もあった。
2. **副因: `GsiAerialMarunouchiBase` の渋谷盆地への侵入**
   - `tokyo_urban_opendata.json` の `aerialMosaics.marunouchi.bounds` は `minX: -600` まで広がっており、`y = -0.006m` の平坦 1×1 プレーンが渋谷盆地東端（`x ∈ [-600, -392]`）へ `208m` 侵入して坂道下端へ突き抜けていた。
3. **境界段差: `ShibuyaTerrainMesh` 外周リムの一律 `-0.14m` 沈下**
   - `tokyoStationMap.ts` が `ShibuyaTerrainMesh` 描画頂点を外周 `y = 0` の平坦リム（`x = -392`）まで一律 `-0.14m` 下げていたため、隣接する `GsiAerialMarunouchiBase`（`-0.006m`）や `CityWideGroundMesh`（`-0.01m`）との間に `13.4cm` の段差が生じていた。

---

## 修正内容

1. **共通境界定数と外周リム補間 (`apps/web/src/openData/gsiPlateauLoader.ts`)**
   - `SHIBUYA_TERRAIN_BOUNDS`（`x ∈ [-1944, -392], z ∈ [-680, 1360]`）と `computeShibuyaVisualTerrainOffset(x, z)` を追加。
   - 傾斜内部は従来の `-0.14m` を維持しつつ、外周 `8m` リム上では `-0.14m` から `-0.015m` へ線形補間して丸の内・広域地面との段差を解消する。
   - `apps/web/src/city/tokyoStationMap.ts` の `ShibuyaTerrainMesh` のみこのオフセットへ切り替え、`physicsTerrainVerts` と `CityWideGroundMesh`（`shibuyaConnectivity.test.ts` の不変条件）は変更しない。
2. **ライブ空中写真タイル 64 分割化 & 丸の内境界クリップ (`apps/web/src/city/gsiAerialGroundSystem.ts`)**
   - `MARUNOUCHI_ROTATED_AERIAL_BOUNDS`（`minX: -392, maxX: 900, minZ: -950, maxZ: 950`）と `isTileEntirelyInMarunouchiRotated(...)` を追加。
   - `GsiAerialMarunouchiBase` を `effMinX = Math.max(mb.minX, -392)` でクリップし UV `u` を線形リマップ。`GsiAerialGreaterTokyoBase` の `isInMarunouchi` 判定も同じ `-392` 境界に統一。
   - `loadLiveTile` はテクスチャ取得前に丸の内回転座標系内包タイルを早期スキップし、渋谷重複タイルは `buildLiveAerialTileGeometry` で `segs = 64`（約 `7.8m` 間隔）のメッシュを生成する。丸の内領域内の頂点は `-0.14m` へ退避、渋谷内頂点は `sampleShibuyaTerrainY + computeShibuyaVisualTerrainOffset + 0.015` に追従させ、`polygonOffsetFactor/Units` を `2.5` に設定する。

3. **追加改修: 渋谷斜面の宙浮き公園クアッド除外 (`apps/web/src/city/urbanStreetscapeSystem.ts`)**
   - `buildParkZones` が中心標高 `sampleGroundY(center) - 0.02` へ水平フラットな `InstancedMesh` クアッドを配置していたため、`OOTEMORI`（`(-430.03, 117.28)`, `82m × 69m`, 高低差 `11.22m`）を含む 19 件の渋谷斜面公園が下り坂道路の上空へ宙浮きし得る状態だった。
   - 純粋関数 `shouldPlaceFlatParkLawn` を追加し、中心と四隅 5 点の高低差が `0.35m` を超える斜面公園を除外した（平坦な丸の内等の 109 件は維持）。
4. **追加改修: 空中写真オーバーレイのマット化 (`apps/web/src/city/gsiAerialGroundSystem.ts`)**
   - `globalMat`、`maruMat`、`loadLiveTile` の各マテリアルを `roughness: 0.98`, `metalness: 0.0`, `envMapIntensity: 0.3` へ調整し、夕暮れの低角光における道路外斜面の不自然な環境反射を抑制した。

---

## 検証

- `apps/web/src/tests/urbanOpenDataRealism.test.ts` に回帰テストを追加:
  - タイル `16/58200/25811` の重心座標補間高さが `x ∈ [-500, -394], z ∈ [60, 140]` の 2m 格子全域および `(-402.57, 98.24)` で `sampleShibuyaTerrainY(x, z) - 0.02` 以下。
  - 同タイル東側（`x ∈ [-390, -346]`）が `-0.10m` 以下。
  - `GsiAerialMarunouchiBase` ワールドバウンディングボックス `min.x >= -392.0 - 1e-3`。
  - `isTileEntirelyInMarunouchiRotated` の包含／非包含判定、`computeShibuyaVisualTerrainOffset` の内部 (`-0.14`) と外周リム (`-0.015`)。
  - `shouldPlaceFlatParkLawn` が急斜面上の `OOTEMORI` (`(-430.03, 117.28)`) を `false`、平坦な丸の内 (`(100, 100)`) を `true` と判定すること。
- `just format-code` / `just check-actions` / `just check-knowledge` / `just check-types` / `just lint-code`（0 warnings / 0 errors）、関連 Vitest 3 スイート（28/28 passed）、`just build-app` / `just build-pages` を通過。
- ローカル（`http://localhost:3000`）の 1280×800 チェイス視点・`zoom=16` ライブ空中写真タイル読み込み待機後（6.5 秒以上）で 2 アングルを目視確認:
  - `heading=32`: 車体後部バンパー・ナンバープレート（`品川 330 さ 16-32`）・リフレクター・路面接地、左側のインターロッキング歩道・白ガードパイプがめり込みゼロで連続描画されることを確認（道路外奥の斜面はガードパイプ外側に収まっており道路・車両へ突き抜けなし。ただし `zoom=16` 空中写真の解像感と夕景光による滑らかなハイライトはわずかに残る）。
  - `heading=235`: 国道 246 号の上り坂路面・停止線・矢印・黄色車線・左右ガードパイプ・歩道・建物基部が破綻なく接続し、`OOTEMORI` の宙浮き緑クアッドが存在しないことを確認。
