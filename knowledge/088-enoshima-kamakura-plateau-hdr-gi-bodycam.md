---
title: 江ノ島・鎌倉高校前1号踏切 PLATEAU 25自治体統合・HDR GI/相模湾シェーダー・Bodycam 歩行モード
status: active
tags:
  - architecture
  - open-data
  - plateau-lod
  - graphics
  - blender
  - roads
  - physics
  - streaming
  - audio
  - input
  - ui
  - testing
trust_signals:
  verified_date: 2026-12-19
  author: app-integrator
---

# 江ノ島・鎌倉高校前1号踏切 PLATEAU 25自治体統合・HDR GI/相模湾シェーダー・Bodycam 歩行モード

## 概要
大東京23区オープンワールド（48チャンク）を拡張し、神奈川県鎌倉市（`14204`）・藤沢市（`14205`、江の島含む）の Project PLATEAU 2025 全データ、国土地理院 DEM1A/DEM5A、実写 Google Street View 9視点リファレンス、Blender MCP/Python 360度収束アセット3種、HDR IBL/GI、相模湾トロコイド水面シェーダー、および一人称ボディカム歩行モード（`walk`）を統合した。

## 単一座標系 SSOT と浮動小数点ジッター回避
- すべてのヒーロージオメトリは鎌倉高校前1号踏切中心 `(0, 0, 0)` のアンカー相対座標系で構築し、ルート `THREE.Group` (`EnoshimaSceneRoot`) を `ENOSHIMA_CROSSING_LOCAL (-19088.55, 0, 39426.27)` に配置した（`apps/web/src/openData/enoshimaTerrain.ts`, `apps/web/src/city/enoshimaSceneBuilder.ts`）。
- WGS84 `(35.306611, 139.502083)` → ローカル `(-19088.55, 39426.27)`。江の島シーキャンドル `(-21234.47, 40179.70)` は踏切から方位 `250.7°` WSW・直線距離 `2274.3m`・地盤標高 `TP +59.8m`。
- 空間ストリーミングは既存48チャンクに `enoshima-kamakura-core` と `enoshima-island-west` の2チャンクを追加（計50チャンク）。`OUTER_GREATER_TOKYO_CHUNK_IDS` から `zone === "enoshima"` を明示除外し、相模湾上へ東京外周ビルが生成される問題を防止した（`apps/web/src/city/greaterTokyoExpansion.ts`）。

## Project PLATEAU 全25自治体・25データセット種別統合
- `scripts/fetch_urban_open_data.py` に鎌倉市 `14204` と藤沢市 `14205` を追加し、`apps/web/public/data/tokyo_urban_opendata.json` を **25自治体 / 25データセット種別**（既存22種 + `tnm`, `ifld`, `gen`）へ拡張した。
- `scripts/fetch_enoshima_open_data.py` により GSI DEM1A/DEM5A 高精細コア格子（`101×101 @ 4m`）・広域格子（`139×89 @ 40m`）・実測江ノ電軌道ポリライン（30セグメント）を `apps/web/public/data/enoshima_opendata.json` に保存。
- `plateau3dTilesStreamer.ts`: 鎌倉・藤沢の `tnmUrl` / `ifldUrl` を既存 `hazard_flood` 層へ統合。沿岸域では全頂点を `sampleGroundY + 0.08m` へ追従させ、`ENOSHIMA_HERO_EXCLUSION_BOX` および標高 `> 11.5m` の斜面を除外した半透明シアンブルー表示へ切替え、さらに海上の橋梁（`brid_lod2`）保護と本島外洋の建物カリングを導入した。
- 実測境界経度 `KAMAKURA_FUJISAWA_BORDER_LON = 139.48867` と外洋判定 `isEnoshimaBoxOpenSea` を `plateauVectorDataSystem.ts` / `plateauRoadNetworkStreamer.ts` / `plateauMvtDecoder.ts` に適用し、市境・海上タイルの 404 ノイズを抑制した。

## 3D アセット（Blender 360度収束レビュー3ラウンド）
- `apps/web/public/models/enoden_300_train.glb`（164.6 KB）: 江ノ電300形（305F）2両連接、`+Z` 前方、全長 25.4m、狭軌 1.067m、踏面 `y=0.0m`・パンタグラフ先端 `y=5.15m`。
- `apps/web/public/models/enoshima_crossing_props.glb`（579.3 KB）: 踏切警報機（`LampLeft`/`LampRight`, `ArrowLeft`/`ArrowRight`）・遮断機・架線柱・電柱・カーブミラー・ガードレール・標識3種（止まれ/踏切あり/R134）・鎌倉高校前駅シェルター（`EN08`）・街灯の計12種。
- `apps/web/public/models/enoshima_island_landmark.glb`（152.3 KB）: 江の島本島・ヨットハーバー防波堤・シーキャンドル（`SeaCandleBeacon`）・街灯群。
- `apps/web/public/config/assets.yml` へ登録し、`TokyoStationMap` 内の動的 `PointLight` ゼロ規約（`vehicle.test.ts`）を守るため、ヘッドライトとシーキャンドル光源は HDR エミッシブ発光メッシュ／ハローで表現した。

## HDR GI・相模湾水面・Bodycam 歩行・UI/i18n
- **相模湾水面 (`enoshimaOceanShader.ts`)**: 8層 Gerstner 波 + 2層 FBM 毛細波、IOR 1.333 物理 Fresnel、Beer-Lambert 吸収、逆光エメラルド SSS、二層 GGX 太陽グリッター、七里ヶ浜砕波サーフフォーム。
- **時間帯×天候の直交分離 (`weatherSystem.ts`, `renderPipeline.ts`, `depthFog.ts`)**: `setCoastalPreset(true)` で低角西陽（WSW 248°, 仰角 8.5°）、シャドウ視錐台 `±75m`、海面反射バウンス光（`seaBounceLight`）と北天頂青空フィル（`skyFillLight`）、沿岸 PMREM IBL を有効化。江ノ島離脱時は東京の都市照明設定へクリーン復帰する。
- **Auto Exposure & Bodycam (`bloomFxaaPass.ts`, `cameraController.ts`, `firstPersonWalkController.ts`)**: 16×16→4×4→1×1 対数平均＋ハイライトクランプ線形平均ブレンドによる適応露出（`min=0.55, max=1.32, key=0.21`）、`far=12000m`・`walk` FOV `74°`、実寸目線高 `1.62m`・歩行 `1.45m/s`/走行 `3.2m/s`・ヘッドボブ・海岸境界クランプ（`>= 0.25m`）・5視点プリセット（`1`〜`5` キーまたは `#enoshima-viewpoint-bar`）。
- **踏切ステートマシン (`enoshimaCrossingController.ts`)**: 32秒周期（`idle` → `approaching` → `closing` → `passing` → `opening`）、交互1Hz赤色HDRフラッシャー（`emissiveIntensity=4.5`）、Web Audio 警報音（ミュート同期）、`forceCrossingPhase` による決定論的検証 API。
- **UI/i18n (`i18n.ts`, `index.html`, `main.css`, `mobileHudController.ts`)**: `ja`/`en`/`zh` 全3言語でエリア・歩行カメラ・5視点バー・操作ヒント・25自治体表記を対応。`?area=enoshima&camera=walk&time=sunset&weather=clear&viewpoint=slope_classic&autostart=1&debug=1` と `window.__DEEP_DRIVE_ENOSHIMA__` を公開。

## 検証結果と収束履歴（Trust Signals）
- **Round 1（ブラウザ実機 M2 Max Metal WebGL）**:
  - 検出した不具合: ① `deferGlbLoads: true` によりヒーロー GLB 3種が未ロードのままフォールバック描画、② `enoden_opendata.json` の採用セグメントが踏切から `743.8m` ずれ、③ Auto Exposure が上限 `1.85` に張り付き白飛び・強すぎるレンズフレア・紫寄りの夕焼け空、④ 沿岸 `hazard_flood` が日坂〜空を貫く黄色い巨大板、⑤ 歩行モードの GPS 方位角が180°反転（`+Math.PI` 未補正）、⑥ R134 アスファルト二重タイリングモアレ（`180×180`）と歩道中央ポール遮蔽。
- **Round 2（修正・再検証）**:
  - 上記5件の重大不具合と全3ヒーロー GLB 読込・踏切中央配置（`(0, 10.22, 0)`）・HUD 方位角（`南 202°` / `南 162°` / `西 248°` / `北 22°` / `南西 242°`）・視点バー上部ドッキング・黄色い浸水板除去を解消。
  - 追加指摘: 植栽の `colorOverride: 0x2f3e26` 二重乗算による黒潰れ、過剰なヘッドライト光円錐、`gsiAerialGroundSystem.ts` の `-0.25m` 退避範囲が `ENOSHIMA_HERO_EXCLUSION_BOX` 限定のため七里ヶ浜海岸 (`z_rel=+42`) と駅ホーム (`x_rel=-132`) に平坦グレー帯が露出、夜間シャドウ黒潰れ、R134 NPC の箱フォールバック。
- **Round 3（収束）**:
  - 植栽乗算色補正・光円錐縮小・`gsiAerialGroundSystem.ts` 退避範囲の拡張（`x_rel ∈ [-240, 240], z_rel ∈ [-150, 65]` + 外洋 `y <= 0.1m`）・沿岸夜間月光バウンス引き上げ・R134 ループ車の `npc_vehicles.glb` 化を実施。全9アングルで Street View 実写比較が収束（`shaderErrors=0`, `pageErrors=0`, `failedRequests=0`）。
- **既知の非ブロッキング事項**:
  - 鎌倉市（`14204`）外縁の疎な `urf_*` PLATEAU タイルは外部 CDN 側でポリゴン未存在時に HTTP 404 を返す（`failedKeys` でキャッシュ済み）。
  - 鎌倉高校前駅築堤沿いのバラスト延伸は今後の改善候補。
  - 本作業前の既存未コミット変更（`npcDrivingAi.ts`, `spatialRoadRuleIndex.ts`, `npcDrivingAi.test.ts`）はスコープ外のため未編集（`npcDrivingAi.test.ts:150` のみ既存失敗）。
- **自動検証コマンド**:
  - `just check-actions` / `just check-knowledge` / `just check-types` / `oxlint --deny-warnings` / `oxfmt --check` / `ruff` / `just build-app` すべて通過。
  - 単体テスト: `enoshima.test.ts` (7/7), `appStore.test.ts` (3/3), `geoCoords.test.ts` (3/3), `i18n.test.ts` (13/13), `openData.test.ts` (10/10), `plateauAllData.test.ts` (9/9), `openWorldStreaming.test.ts` (24/24), `vehicle.test.ts` (18/18)。
