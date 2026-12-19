---
title: 江の島全域対応 — 8m DEM1A・3D Tiles 1.1 (.glb)・11ランドマーク・距離場サーフフォーム・3ラウンド収束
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
  - input
  - ui
  - testing
trust_signals:
  verified_date: 2026-12-19
  author: app-integrator
---

# 江の島全域対応 — 8m DEM1A・3D Tiles 1.1 (.glb)・11ランドマーク・距離場サーフフォーム・3ラウンド収束

## 概要
[088-enoshima-kamakura-plateau-hdr-gi-bodycam.md](./088-enoshima-kamakura-plateau-hdr-gi-bodycam.md) の鎌倉高校前1号踏切統合を江の島本島全域および片瀬江ノ島ゲートウェイまで拡張した。実測 8m DEM1A 格子、3D Tiles 1.1 生 `.glb` パケット対応（`14205_tran_lod3` の WebP テクスチャ保持）、Blender 11種ランドマーク GLB、距離場サーフフォーム、11歩行視点＋3ドライブワープ、51空間チャンク構成を実装し、3ラウンドのブラウザ実写比較 QA で収束させた。

## 地形・橋梁・除外境界 SSOT (`apps/web/src/openData/enoshimaTerrain.ts`)
- **`islandDemGrid`**: `apps/web/public/data/enoshima_opendata.json` に江の島本島〜片瀬を覆う 8m 間隔 `201×201` グリッド（`landSamples: 13331`, `TP -0.3m .. +64.1m`）を追加。`sampleDemOrFallbackY` は `islandDemGrid` → `coreDemGrid` → `wideDemGrid` の優先順でバイリニア補間する。
- **双子海橋アーチ `sampleEnoshimaBridgeY(x, z)`**: 片瀬北詰 `(-20810.5, 39327.6)` 〜 江ノ島南詰 `(-20956.3, 39915.7)`（幅 `±16.0m`、両端 `+3.5m`・中央最高点 `+6.2m`）をサインアーチで補間。`sampleEnoshimaTerrainY` が `Math.max` で統合しているため、`gsiAerialGroundSystem.ts` 側は必ず先に `sampleEnoshimaBridgeY(wx, wz) !== null` を判定してから標高を参照する。
- **海岸フロア `ENOSHIMA_COASTAL_FLOORS`**: 稚児ヶ淵（`(-21640, 40415)`, `r=45m`, `floorY=1.8m`）・岩屋（`(-21576, 40470)`, `r=35m`, `floorY=2.2m`）の最低標高を保証し、崖落ち込み側にある龍恋の鐘は支持擁壁スカートで接地させた。
- **最小限除外ボックス `ENOSHIMA_ISLAND_HERO_EXCLUSIONS`（計5矩形）**: 一般 `14205_bldg_lod2` を島内へ自由にストリーミングしつつ、シーキャンドル基部（`±16m`）・青銅の鳥居（`±12m`）・瑞心門/辺津宮（`±18m`）・片瀬江ノ島駅 竜宮造り駅舎（`±18m`）・えのすぱ駐車場（`±28m × ±20m`）の5か所のみ除外する。

## 3D Tiles 1.1 生 `.glb` 対応と空間ストリーミング
- **`parseGlbTilePacket` / `parse3dTilePacket` (`apps/web/src/openData/plateau3dTilesStreamer.ts`)**: `14205_tran_lod3` が 3D Tiles 1.1 生 `.glb`（Draco + WebP + ECEF `nodes[0].translation`）で配信される問題に対応。JSON チャンクから `nodes[0].translation` を `rtcCenter` として抽出し JSON 側を `[0,0,0]` にゼロ化した上で、`GLTFLoader` へ渡すことで WebP 道路テクスチャをそのまま維持する。
- **自動レイヤー有効化 & 歩行追従 (`apps/web/src/main.ts`)**: `enoshima` エリア入場時に `brid_lod2` と `tran_lod3` を自動有効化し、離脱時は自動有効化した分だけ元へ戻す。歩行モード中は車体位置ではなく `walkController.position` と `walkController.yawRad + Math.PI` を `plateau3dTiles` / `plateauRoadNetwork` / `plateauVectorData` / `gsiAerialGround` へ渡し、`applyEnoshimaViewpoint` 時にも先読みを実行する。
- **51空間チャンク (`apps/web/src/city/openWorldStreaming.ts`)**: 既存48チャンクに `enoshima-katase-gateway`・`enoshima-kamakura-core`・`enoshima-island-west` の3チャンク（`zone: "enoshima"`）を追加し、`OUTER_GREATER_TOKYO_CHUNK_IDS` から全3チャンクを明示除外。
- **航空写真 `-0.25m` 退避 (`apps/web/src/city/gsiAerialGroundSystem.ts`)**: `isInsideEnoshimaCraftedDipZone` を抽出し、`zoom=16` ライブ航空写真タイルの 7.8m 頂点補間が造形物と Z-fight しないよう、鎌倉高校前廊下・双子海橋スパン（延長 `t ∈ [-0.03, 1.03]`, 幅 `24m`）・湘南港マリーナ/防波堤/浮き桟橋・えのすぱ駐車場・片瀬江ノ島駅前広場（`zRel ∈ [-328, -236]`）・仲見世〜中津宮参道（距離 `<= 18m`）・サムエルコッキング苑（`r <= 38m`）・稚児ヶ淵/岩屋（`radiusM + 8m`）・5除外矩形・相模湾海上（`y <= 0.1m`）を `-0.25m` へ沈めた。

## 3D アセット・波打ち際シェーダー・UI
- **`apps/web/public/models/enoshima_island_landmarks.glb`（321,424 bytes）**: `KataseDragonStation`, `BronzeTorii`, `VermilionTorii`, `ZuishinmonGate`, `EnoshimaShrineHall`（辺津宮/中津宮/奥津宮で共用）, `RyurenBellPavilion`, `SeaCandleTower`（内部 `SeaCandleBeacon` `y ∈ [51.90, 54.10]`）, `YachtHarborLighthouse`, `BentenBridgeLamp`, `ShrineStoneLantern`, `MooredYacht`（×20）の11種ルートノードを接地出力し、`apps/web/public/config/assets.yml` へ登録。Phase 1 の遠景島グループは非表示化し二重シーキャンドルを防止。
- **`EnoshimaIslandBuilder` (`apps/web/src/city/enoshimaIslandBuilder.ts`)**: 動的 `PointLight`/`SpotLight` ゼロ規約を維持（シーキャンドル光源・竜宮造り窓は HDR エミッシブで表現）、物理コライダー `> 10` 個をアタッチ、PBR テクスチャ4種（`nakamisePaving`, `chigogafuchiRock`, `bridgeTile`, `shrineSteps`）および `160×160`（10m）DEM メッシュのディテールマップ＋広場/マリーナ掘削を適用。
- **距離場サーフフォーム (`enoshimaOceanShader.ts`)**: `setIslandSurfParams` により江の島全周・稚児ヶ淵岩礁・湘南港防波堤沿いの有機的な砕波フォームリングを描画しつつ、マリーナ水域を静穏に保持。
- **11視点プリセット＋3ドライブワープ (`appStore.ts`, `inputManager.ts`, `i18n.ts`, `index.html`, `main.css`, `main.ts`)**:
  - Phase 1 (`1`–`5`): `slope_classic`, `crossing_closeup`, `r134_enoshima`, `beach_lookback`, `station_platform`
  - Phase 2 (`6`–`9`, `0`, `-`): `katase_bridge`, `bronze_torii_nakamise`, `shrine_zuishinmon`, `seacandle_summit`, `chigogafuchi_iwaya`, `yacht_harbor`
  - 歩行モード中は `1`–`9`/`0`/`-`（他モード時は `Alt+key`）で既存 `0` 前方注視 / `1` ルール / `2` 自動運転と衝突せず切替可能。
  - ドライブワープ3種（`r134_koshigoe`, `enoshima_ohashi`, `enoshima_parking`）を `#enoshima-drive-warp-buttons` と `window.__DEEP_DRIVE_ENOSHIMA__.warpDrive()` に公開。全ラベルを `ja`/`en`/`zh` 対応。

## 検証結果と収束履歴（Trust Signals）
- **Round 1（ブラウザ実機 QA）**:
  - 健全性指標: `dynamicLightCount=0`, `shaderErrors=0`, `pageErrors=0`, `failedRequests=0`, `plateauTilesSeen=96`, **`plateau404s=0`**（`14204`/`14205` `bldg`/`brid`/`tran`）。
  - 検出した不具合: ① `buildRibbonGeometry` のインデックス巻き順 `(a, a+2, a+1, a+1, a+2, a+3)` が法線 **`-Y` 下向き**（背面カリングで双子海橋・仲見世・石段・R134延長・岩屋遊歩道が上から完全消失）、② `eastBeach`/`westBeach` の Euler 回転順破綻、③ `katase_bridge` 視点が両橋の 3.7m 空隙に配置、④ `bronze_torii_nakamise` が盛土ランプ下の `TP +5.0m` に潜り込み、⑤ `EnoshimaIslandDemMesh` が瑞心門・コッキング苑・片瀬広場へ貫通、⑥ `yacht_harbor` が空のコンクリート板上でヨット20隻と逆方向を向いていた、⑦ シーキャンドルハロー肥大化、⑧ `EnoshimaSpaParking` 中央に `14205_bldg_lod2` 白箱が出現。
- **Round 2（修正・再検証）**:
  - 巻き順反転（`(a, a+1, a+2, a+1, a+3, a+2)`）・桁/橋脚/路面標示・ビーチ `geo.rotateX` + `rotation.y`・DEM 掘削＆ディテールマップ・L字 paver 岸壁＆マリーナ開水面・Chigogafuchi 岩棚造形・6視点座標再調整（`BentenBridge` は東側 `-1725.2, -53.1`、`yacht_harbor` は `115°`）・`EnoshimaSpaParking` 5つ目の除外矩形・`isInsideEnoshimaCraftedDipZone` を適用。320m 俯瞰で島全周サーフフォームリングと双子海橋を確認、`plateau404s=0`。
  - 追加指摘: ① `p2_04` シーキャンドル右前を樹冠1本が遮蔽、② `p2_02` 仲見世前面商店の壁面が黒褐色に沈み込み、③ `enoshima_parking` の `yawRad`（`280°` W）が崖側を向いていた、④ 拡張された片瀬駅前広場南端（`zRel=-244.4`）に対する航空写真退避 `maxZ: -270` の不足。
- **Round 3（収束）**:
  - シーキャンドル周辺樹林クリアランス拡大（`36m -> 60m`）、仲見世の杉板/漆喰/瓦庇オーバーハング、`enoshima_parking` 方位角を北北東の相模湾・双子海橋向き（`BRIDGE_YAW_RAD + Math.PI`）へ修正、片瀬広場航空写真退避を `maxZ: -236` へ拡張。`p2_02`, `p2_04`, `p2_09`, `p2_10`, `p2_11b` 全アングルで視覚収束（`shaderErrors=0`, `pageErrors=0`, `failedRequests=0`, `plateau404s=0`, `dynamicLightCount=0`）。
- **既知の非ブロッキング事項**:
  - Street View `10_katase_enoshima_station.jpg` は屋内ブラインドへスナップしたため、駅舎造形は Blender 360度レンダと `p2_10` 実機画像で直接検証。
  - 稚児ヶ淵最左端の遠景岩縁に軽微なポリゴンファセット残存。
- **自動検証**:
  - `just verify-all` 通過（exit `0`）：`just check-knowledge` / `just check-actions` / `just check-types` / `oxlint --deny-warnings` (180 files, 0 warnings, 0 errors) / `oxfmt` (190 files clean) / `ruff` (27 files clean) / `pnpm -r build` (1.25s)。
  - Vitest 全スイート: **44/44 ファイル・362/362 テスト PASS**（`enoshima.test.ts` 10/10 含む）。
