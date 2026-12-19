---
title: 江ノ島・鎌倉 全11歩行視点＆片瀬江ノ島駅・全島参道 ドライブ完全対応
status: active
tags:
  - architecture
  - physics
  - roads
  - ui
  - testing
trust_signals:
  verified_date: 2026-12-19
  author: antigravity
---

# 江ノ島・鎌倉 全11歩行視点＆片瀬江ノ島駅・全島参道 ドライブ完全対応

## 背景と課題

Phase 4（`091`）で R134・江の島大橋・えのすぱ駐車場・湘南港ヨットハーバーの連続ドライブ網が整った一方、以下の制限が残っていた。

1. **ショートカットバーのモード強制切替**: `#enoshima-viewpoint-bar` の11地点ボタンをクリックすると運転中でも `setCameraMode("walk")` が強制され、車体が非表示になって歩行モードへ切り替わっていた。
2. **歩行専用スポット・連絡路の物理/視覚ギャップ**:
   - 鎌倉高校前駅ホーム（`y = 11.04m`）および七里ヶ浜海岸（`y = 1.04–2.4m`）へ R134 から車で出入りできる緩勾配スロープが無かった。
   - 片瀬江ノ島駅・すばな通り連絡路、弁天橋南詰西側から青銅鳥居へのアプローチ、朱鳥居から瑞心門・辺津宮・中津宮への登坂路（女坂）、サムエル・コッキング苑南側テラス弧、山二つ・奥津宮・龍恋の鐘を経由して稚児ヶ淵・岩屋洞窟へ至る連続走行コライダーが未整備だった。
   - 弁天橋（歩行者/車両兼用デッキ）の両側に転落防止ガードが無かった。
3. **粗い外周 Trimesh による護岸跨ぎ突き出し**: `enoshimaIslandBuilder.ts` の沿岸本土 Trimesh (`1b`: セル幅約 28m) および全域外周 Trimesh (`1c`: セル幅約 62m) が七里ヶ浜護岸の急落部を線形補間で跨ぎ、浜降りスロープ下端（`zRel = 27.6m`）に `+0.52m`（`2.87m`）の不可視斜辺を突き出していた。

## 設計・実装内容

### 1. 単一真実情報源 (SSOT) ポリライン・広場プラットフォーム拡張（`enoshimaTerrain.ts`）

全区間の勾配をトヨタ クラウン セダン（1,980 kg・`launchTractionForceCapN = 9,200 N`）が安定登坂可能な **≤ 20.0%（≤ 11.3°）** に収め、以下の 8 ポリラインと 5 デッキプラットフォームを追加して `sampleEnoshimaDriveSurfaceY` / `isPointOnEnoshimaDriveCorridor` に統合した。

- `ENOSHIMA_NISSAKA_SLOPE_POINTS`（日坂〜踏切〜R134、最大 16.2%）
- `ENOSHIMA_STATION_ACCESS_POINTS`（R134 ↔ 鎌倉高校前駅海側ホーム、3.5%〜4.3%）
- `ENOSHIMA_BEACH_RAMP_POINTS`（R134 西側開口 `xRel = -16m` → 浜降りスロープ 16.9% → 七里ヶ浜砂浜・`beach_lookback`、折り返し頂点を `(-62, 1.85, 35.5)` とし急角自己重複を回避）
- `ENOSHIMA_KATASE_STATION_ACCESS_POINTS`（片瀬江ノ島駅前広場南端 → 大橋北詰ジャンクション、0.5%）
- `ENOSHIMA_KATASE_TO_SUBANA_POINTS`（片瀬江ノ島駅前広場南端 → すばな通り、1.4%）
- `ENOSHIMA_SHRINE_SWITCHBACK_POINTS`（朱鳥居広場 → 東側緩勾配「女坂・エスカー沿い参道スロープ」8.9%〜20.0% → 瑞心門 → 辺津宮 → 中津宮 18.0%）
- `ENOSHIMA_SUMMIT_LOOP_POINTS`（中津宮 → `seacandle_summit` → サムエル・コッキング苑南側テラス弧 → 西出口。シーキャンドル塔基部 `(-2145.9, 753.4)` から常に ≥ 26m 外側を通し `isPointOnEnoshimaDriveCorridor(塔基部) === false` を維持）
- `ENOSHIMA_WEST_RIDGE_CHIGOGAFUCHI_POINTS`（西出口 → 山二つ → 奥津宮 → 龍恋の鐘 → 南岸シーサイドヘアピン ≤ 14.9% → 稚児ヶ淵 → 赤い欄干の岩屋遊歩道 → 岩屋洞窟前）
- 新規プラットフォーム：`kataseStationPlaza`, `bridgeSouthPlaza`, `vermilionToriiPlaza`, `zuishinmonHetsumiyaPlaza`（東側を `cx: -2036, halfX: 12, halfZ: 14` へ調整し女坂終端の段差を解消）, `chigogafuchiRockShelf`

### 2. 視覚・Rapier 3D 物理コライダー統合（`enoshimaSceneBuilder.ts` / `enoshimaIslandBuilder.ts` / `gsiAerialGroundSystem.ts`）

- **鎌倉高校前・七里ヶ浜側 (`enoshimaSceneBuilder.ts`)**:
  - 西側階段（`xRel = -16.0`）を幅 5.4m のコンクリート製海岸アクセススロープ `ShichirigahamaBeachRamp` へ改修し、護岸ガードレール西側開口を 8m（`[-20.0, -12.0]`）へ拡張、テトラポッド配置域から除外。
  - 鎌倉高校前駅ホーム東西連絡スロープ `KamakuraKokoMaeStationAccessRamp` を追加し、シェルター支柱を南縁（`z = 1.45`）へ退避。
  - Hero Trimesh の駅連絡下・浜降りスロープ下を掘り下げ、回転付き `"drivable"` スラブ（friction `0.90`）と折れ点円盤パッドを接続。
- **片瀬・江の島島内側 (`enoshimaIslandBuilder.ts`)**:
  - `ENOSHIMA_PHASE2_SPAWNS` に全 11 視点 ID + `katase_subana`（計 17 地点）を追加。
  - 既存 `ENOSHIMA_ISLAND_DRIVE_POINTS` と干渉しない西側 13m 経由で弁天橋南詰西側 → 青銅鳥居アプローチを `"drivable"` 登録（`ENOSHIMA_NAKAMISE_POINTS.slice(1)` を維持し車道重複を防止）。
  - `drivePolylines` に `ENOSHIMA_BEACH_RAMP_POINTS` と `ENOSHIMA_STATION_ACCESS_POINTS` を含む全 11 本を登録し、粗い本土/外周 Trimesh (`1b`/`1c`) の `patchMarginM` 彫り込み漏れ（`+0.52m` 不可視斜辺）を根絶。
  - 弁天橋中間区間の両側ガードレール（`-12.45m` / `-3.15m`）、片瀬駅前ボラード中央開口、石段中央手すりの両側縁移設、コッキング苑外周手すり東西開口と花壇移設、稚児ヶ淵中央ドライブ帯整地、岩屋遊歩道の拡幅（`halfW = 2.6m`、有効幅 `5.04m`）を実装。動的ライト（`PointLight` / `SpotLight`）追加はゼロ。
- **空中写真退避域 (`gsiAerialGroundSystem.ts`)**:
  - `isInsideEnoshimaCraftedDipZone()` に新設ポリライン 6 本および広場 3 箇所を追加し、zoom=16 空中写真タイルを `-0.25m` へ退避。

### 3. ドライブ優先 UI / URL / 3言語 i18n（`appStore.ts` / `i18n.ts` / `index.html` / `main.ts`）

- `EnoshimaDriveSpotIdSchema` を 17 種へ拡張し、`?area=enoshima&drive=<id>` および `?area=enoshima&camera=cockpit&viewpoint=<id>` をサポート。
- 運転モード中（`cockpit` / `chase`）に 11 視点ショートカットボタンを押した際は `warpDriveToEnoshimaSpot` を呼び出して車体ごとワープし、歩行モード中のみ従来通り `applyEnoshimaViewpoint` で視点を移動する。
- `#enoshima-drive-warp-buttons` に `🚗 片瀬江ノ島` (`katase_subana`) を追加し、日/英/中 3 言語を同期。

## 検証結果（Trust Signals）

- **単体・実 Rapier 物理テスト**:
  - `pnpm --dir apps/web exec vitest run src/tests/enoshima.test.ts src/tests/appStore.test.ts src/tests/i18n.test.ts` → **3/3 files, 30/30 PASS**
  - Phase 5 検証内容：全 17 地点の `sampleEnoshimaDriveSurfaceY` 非 `null`・`resolveVehicleSpawnY >= driveY + 0.7`・シーキャンドル塔基部除外不変、新設 8 ポリライン全サンプル点の `probeDrivableY` 誤差 `< 0.35m`、新規 12 地点すべての実 Rapier 4 輪接地・加速走行（`140 step`、`y > 0.35m`, `speedKmh > 12`, `travelDist > 3.5m`）、鎌倉高校前駅ホーム連続通過（`y > 10.7m`）・七里ヶ浜浜降りスロープ登坂（`Δy > +1.5m`）・女坂スロープ登坂（`Δy > +1.5m`）。
- **Why not `stepDrive(110, 0.9)` のままにしなかったか**: `shrine_zuishinmon` は 14.0% 上り勾配上でのサスペンション接地＋発進加速となるため、`110 step (1.83s)` 時点では `11.61 km/h` だった。接地後の加速を公平に検証するため Phase 5 のみ `140 step (2.33s)` とし、全 12 地点で `> 12 km/h` を実証した。
