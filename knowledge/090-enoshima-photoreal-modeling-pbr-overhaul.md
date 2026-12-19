---
title: 江の島 フォトリアル刷新 — Blender PBR 造形・アーキテクチャ/植物キット・トライプラナー地形/建物・IGN 雲 & 距離減衰海波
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
  - ui
  - testing
trust_signals:
  verified_date: 2026-12-19
  author: app-integrator
---

# 江の島 フォトリアル刷新 — Blender PBR 造形・アーキテクチャ/植物キット・トライプラナー地形/建物・IGN 雲 & 距離減衰海波

## 概要
[089-enoshima-full-island-plateau-3dtiles11.md](./089-enoshima-full-island-plateau-3dtiles11.md) の江の島全域対応をベースに、実写 Street View 屋外リファレンス追加取得（`10_katase_enoshima_station_ext.jpg`, `18_bronze_torii_exterior.jpg`, `19_zuishinmon_exterior.jpg`）を行い、Blender ランドマーク & 建築/植生キットの PBR 刷新、1024px `aoMap` 付きテクスチャ群、ワールド空間トライプラナー地形・未テクスチャ `bldg_lod2` 建物ファサードシェーダー、球殻レイマーチ + IGN 雲、距離減衰海波へ全面アップグレードした。

## 屋外リファレンス拡充 (`scripts/fetch-streetview-refs.sh`)
- `fetch-enoshima-p3` サブコマンドを追加し、`1280×720` / `status=OK` の屋外パノラマ 3 枚を目視確認の上 `.cache/streetview/enoshima/` へ保存。
  - `10_katase_enoshima_station_ext.jpg`: 片瀬江ノ島駅 竜宮造り正面外観（2018-08）
  - `18_bronze_torii_exterior.jpg`: 実方位 `h=25` へ合わせた青銅の鳥居・`海産物 丸だい` ガラスケース・庇・2F `縦格子`・架空線（2020-02）
  - `19_zuishinmon_exterior.jpg`: 瑞心門の漆喰アーチ・垂木/組物・石積み基壇・御影石舗装（2015-06）

## Blender PBR オーバーホール & 建築/植物キット (`assets.yml` 登録済み)
- **`apps/web/public/models/enoshima_island_landmarks.glb`（2,218,844 bytes / ~2.12 MiB, packed images 31 枚）**:
  - `bronze_patina`, `verdigris_roof`, `kawara_roof`, `shikkui_plaster`, `vermilion_lacquer`, `granite_moss`, `aged_cedar`, `weathered_concrete`, `brushed_steel_white` の 9 種 PBR トリプレット（Base Color / Normal / Roughness）に加え、PIL 生成の扁額（`江島神社` / `辺津宮`）・`片瀬江ノ島駅` 駅名標・花卉 `格天井` をパック。
  - 滑らかなロフト湾曲 `笠木`/`島木`（`BronzeTorii`, `VermilionTorii`）、花卉 `格天井` + 垂木/組物 + `格子戸` + 擬宝珠高欄（`ZuishinmonGate`）、賽銭箱・鈴緒付き拝殿（`EnoshimaShrineHall`）、凹型暗色ガラスコンコース & 金龍飾り（`KataseDragonStation`）、ガセット・螺旋階段・反射マルチペインガラス展望室（`SeaCandleTower`, `SeaCandleBeacon` `y ∈ [51.9, 54.1]`）、リギング/舵輪付き `MooredYacht` など全 11 ルートノードを `y=0` 接地維持のまま高精度化。
- **`apps/web/public/models/enoshima_architecture_kit.glb`（1,299,964 bytes / ~1.24 MiB, packed images 26 枚）**:
  - `NakamiseShop_A` / `B` / `C`（坂道用 `y = -1.8..0m` 基礎スカート・暖簾 `貝細工`/`しらす`/`江の島`・帆布庇・2F `縦格子`・瓦/銅緑屋根）
  - `SamuelCockingPavilion`（円弧コンクリート列柱・ガラス扉・細手すり展望デッキ）
  - 4 種アルファカットアウト海岸植生（`Bot_PineNeedles_Cutout`, `Bot_EvergreenLeaves_Cutout`, `Bot_ShrubLeaves_Cutout`, `Bot_PalmFronds_Cutout`、`alphaMode: "MASK"` / `alphaTest: 0.42, DoubleSide, transparent: false`、`Bot_CoastalBark` 幹サブメッシュと分離）：`CoastalPineTree`, `CoastalEvergreenTree`, `CoastalShrubCluster`, `CoastalPalmTree`
  - `HarborBoatTrailer`（尖首ディンギー・青タープ・トレーラー）& `MarinaTwinLamp`（2 灯式マリーナ照明柱）

## ワールド空間シェーダー刷新
- **未テクスチャ `bldg_lod2` 建物ファサード (`apps/web/src/openData/plateau3dTilesStreamer.ts`)**: `FACADE_PROGRAM_CACHE_ID`（`"plateau-bldg-lod2-facade-v1"`）と `applyUntexturedFacadeShader(mat, nightUniform)` を追加。共有 `facadeNightUniform` を `setNightFactor()` で同期し、`USE_INSTANCING` 対応のワールド空間トライプラナーでスタッコ/雨垂れ・`2.95m × 3.35m` 窓割（`roughness: 0.14` 反射ガラス・ブラインド変化・夜間暖/冷室内灯 約 40% 点灯）・スレート屋根を描画。`#ifndef USE_COLOR` ガードで用途/洪水等のテーマ着色時は自動的にそちらを優先。
- **トライプラナー地形 (`apps/web/src/city/enoshimaIslandBuilder.ts`)**: `EnoshimaIslandDemMesh` に `onBeforeCompile`（`customProgramCacheKey` に `"enoshima-island-triplanar-v1"`）を適用し、1024px `cliffRock` / `beachSand` / `coastalFoliage` / `retainingConcrete` をワールド空間ブレンド（濡れた汀線 `roughness: 0.24`）。Node 等テクスチャ未生成時は頂点カラーへ安全フォールバック。
- **球殻レイマーチ雲 (`apps/web/src/shaders/cloudShader.ts`)**: フラット平面交差を地球曲率 `R_E = 6371000.0` の球殻交差（`cloudSphereShellDist`）へ置換し、基本 3D ボリュームスケールを `0.00054 -> 0.00028` へ低減、回転 2D FBM マクロ分割と広い水平線ヘイズを適用。ジッターは `cloudInterleavedGradientNoise`（振幅 `0.36` センタリング）とし、水平線ワッフル/水玉バンディングを解消しつつ微細ハーフトーンも抑制。
- **距離減衰相模湾水面 (`apps/web/src/shaders/enoshimaOceanShader.ts`, `enoshimaSceneBuilder.ts`)**: 頂点波を 4 本の長いうねり（`62m, 44m, 35m, 28.5m`）＋距離減衰 `swellDistFade = 1.0 - smoothstep(180.0, 1600.0, camDist)` へ絞り、中波 4 成分（`mediumWaveGrad`: `22m, 13.5m, 7.2m, 3.6m`）と回転 3 オクターブ FBM 毛細波（`capillaryHeight`）をフラグメント側で距離ローパス合成。水面メッシュも `220×180`（`x ∈ [-4600, +2400], z ∈ [-140, +5600]`）へ拡張し、遠景の斜めゼブラ縞を解消。

## 1024px PBR テクスチャ・建築ディテール統合
- **`apps/web/src/textures/enoshimaTextures.ts`**: `bridgeTile`, `nakamisePaving`, `shrineSteps`, `chigogafuchiRock`（ドメインワープ多重オクターブ FBM による丸みを帯びた凝灰岩割れ目・濡れ潮だまり低ラフネス）, `brickWall`, `coastalFoliage` を 1024px `map` + `normalMap` + `roughnessMap` + `aoMap` へ刷新し、新規に `harborConcrete`・`plazaGranite` を追加。
- **ランドマーク・植生置換 (`enoshimaIslandBuilder.ts`, `enoshimaSceneBuilder.ts`)**: 仲見世 `NakamiseShop_A/B/C` 連続配置・側溝・電柱架空線、3D 実体御影石石段（`56+38` 段）・両脇石垣擁壁・二重中央手すり、サムエルコッキング苑 `plazaGranite` テラス + 円弧パビリオン + 風成 `CoastalPineTree`、`96×72` 連続 FBM 稚児ヶ淵岩棚・赤欄干岩屋橋、双子海橋の点字ブロック・1.6m ピッチ手すり支柱・伸縮継手・ベンチ、片瀬駅前広場プランター/ヤシ/ボラード、湘南港 L 字岸壁 + `HarborBoatTrailer` ×5 + `MarinaTwinLamp` ×4 + ヤシ並木、えのすぱ駐車場白線・車止め・`npc_vehicles.glb` 9 台配置。江の島尾根と日坂擁壁の緑塊はすべてアルファカットアウト `InstancedMesh` 植生へ置換（`fallbackFoliageGroup` / `fallbackForestGroup` は GLB ロード後に `visible = false`）。
- **視点調整 (`firstPersonWalkController.ts`)**: `yacht_harbor` を `(-1548, 822)`, `112°`, `0°`、`chigogafuchi_iwaya` を `(-2542, 992)`, `230°`, `-6°` へ微調整し SV `16`/`17` 構図へ一致。

## 検証結果と収束履歴（Trust Signals）
- **Round 1（ブラウザ実機 QA, M2 Max Metal ANGLE, `1280×720`）**:
  - 実行時健全性: **`fps 32.9–35.9`**, `dynamicLightCount=0`, `shaderErrors=0`, `pageErrors=0`, `failedRequests=0`, `plateauTilesSeen=93`, **`plateau404s=0`**, `demTriplanar="enoshima-island-triplanar-v1"`, `cutoutMatCount=335`, `facadeShaderCount=14`, 両 GLB `200 OK`。
  - 検出した微調整 5 件: ① `p3_reg_view01_slope_classic` で東側 `CoastalShrubCluster` の葉がコンクリート擁壁面を貫通、② `p3_05_chigogafuchi_iwaya` の `chigogafuchiRock` 法線マップに小さな矩形/L字バンプ痕、③ `p3_02_bronze_torii_nakamise` で最前列 `NakamiseShop` の妻面が平坦、④ `p3_04_seacandle_summit` で左端小道リボンが円形テラス面取り縁にわずかに接触、⑤ `p3_01`/`p3_04`/`p3_12` の雲に微細な IGN ハーフトーン網点（バンディング自体は完全解消済み）。
- **Round 2（修正・収束）**:
  - 日坂植栽を擁壁上端後方（`east: x=7.15..7.80, y+4.3m` 等）へ移動し非表示フォールバックの `icosaGreenCount=2` を確認、`buildChigogafuchiRock()` をドメインワープ多重 FBM へ置換（`normalScale 0.46 -> 0.28`）、最前列仲見世妻面へ軒・縦格子・植栽を追加、コッキング苑アクセス小道を外周 `r=34.1..35m` で分割、`cloudShader.ts` の IGN 振幅を `0.36` センタリングへ調整。`p3_01`, `p3_02`, `p3_04`, `p3_05`, `p3_12`, `p3_reg_view01_slope_classic` 全 6 ショットで視覚収束（`shaderErrors=0`, `pageErrors=0`）。
- **自動検証（正確な実行結果）**:
  - `just verify-all` の静的・ビルド検査はすべて通過：`just check-actions` PASS、`just check-knowledge` PASS（`89 docs, active=67, 0 broken links` — 本書追加前の値）、`just check-types`（`tsc --noEmit` 0 errors）、`oxlint --deny-warnings`（180 files, 0 warnings, 0 errors）、`oxfmt --check`（190 files clean）、`ruff check` / `ruff format --check`（28 files clean）、`pnpm -r build` PASS（`841ms`, `dist/assets/index-XuxjvwHt.js 1,876.19 kB`）。
  - Vitest：`just verify-all` 既定の 12 並列実行では `enoshima.test.ts`（11/11 PASS）含む **38/44 ファイル通過**、6 つの `TokyoStationMap` 構築系スイート（`buildingTexture`, `shibuyaConnectivity`, `vehicle`, `laneSystem`, `sidewalkSystem`, `trafficSignalSystem`）が CPU 競合により `45000ms` タイムアウト。これらを `--maxWorkers=4` / `--maxWorkers=2` で再実行したところ **8/8 スイート（59/59 + 19/19）・アサーション失敗 0 件で全通過**。
