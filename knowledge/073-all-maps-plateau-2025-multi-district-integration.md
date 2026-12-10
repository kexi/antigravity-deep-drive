---
title: Project PLATEAU 2025 全6ドライブエリア全面展開（Blender マルチ地区 LOD GLB & 統合ランタイム）
status: active
tags:
  - architecture
  - plateau-lod
  - open-data
  - blender
  - streaming
  - physics
  - ui
  - testing
trust_signals:
  verified_date: 2026-12-10
  author: antigravity
  verification_method: just format-code + just check-types + just lint-code + vitest + just build-app + Blender 360-degree review
  test_command: just verify-all
  verification_status: verified
---

# Project PLATEAU 2025 全6ドライブエリア全面展開（Blender マルチ地区 LOD GLB & 統合ランタイム）

## 1. 背景と目的

従来の本プロジェクトでは渋谷エリアのみ [`shibuya_plateau_buildings.glb`](../apps/web/public/models/shibuya_plateau_buildings.glb) による Project PLATEAU 2025 実測 3D Tiles 建築群を配信し、残る 5 エリア（東京駅・丸の内、西新宿・都庁、お台場・虹橋、押上・東京スカイツリー、三軒茶屋）はプロシージャル直方体建築のみ、または旧来の限定レコードに留まっていた。
そこで **全 6 ドライブエリアすべて** を国土交通省 Project PLATEAU（2025年度版・仕様第5.0版）実測 3D Tiles ベースの Blender 建築モデリング・Draco GLB・3段階距離 LOD・地上帯 Rapier Trimesh コライダー・実測カタログ UI へ統一した。

## 2. 共有 Blender モデリングコアと全5追加地区 GLB

- **共有コア [`blender/scripts/common/plateau_core.py`](../blender/scripts/common/plateau_core.py)**:
  - PLATEAU GeoCatalog GraphQL API から最新 2025 年 3D Tiles（`13101_chiyoda`, `13102_chuo`, `13103_minato`, `13104_shinjuku`, `13107_sumida`, `13108_koto`, `13112_setagaya`, `13113_shibuya`, `13114_nakano`）を取得。
  - 単一グローバル投影（渋谷アンカー `(-750, 527.6)`、`+X = 東 / -Z = 北`）および丸の内基準投影（東京駅 `(0, 0)`）の双方に対応。
  - BatchTable Binary（`{byteOffset, componentType}`）スカラーデコード（`_resolve_bt_array`）および 3方向セットバック退避＋道路侵入三角形事後監査（`roadIntrusionTriangles == 0`）を実装。
  - 400m×400m（お台場は 450m×450m）空間セル単位で `PlateauTile_*` (LOD0) / `PlateauMidTile_*` (LOD1) / `PlateauProxyTile_*` (LOD2) を生成し Draco 圧縮出力。
- **全5追加地区ジェネレータ [`blender/scripts/generate_plateau_districts.py`](../blender/scripts/generate_plateau_districts.py)**（`just generate-plateau-all`）:

| 地区 | 主管区コード | サイズ | 収録シェル数 | 空間セル数 | LOD0 面数 | 道路侵入 |
| :--- | :--- | :---: | :---: | :---: | :---: | :---: |
| `tokyo` | 13101 / 13102 / 13103 | 3.48 MB | 1,013 | 21 | 124,296 | 0 |
| `shinjuku` | 13104 / 13113 / 13114 | 8.06 MB | 6,519 | 30 | 253,634 | 0 |
| `odaiba` | 13103 / 13108 | 2.72 MB | 878 | 31 | 73,825 | 0 |
| `skytree` | 13107 | 9.06 MB | 9,320 | 27 | 304,561 | 0 |
| `sangenjaya` | 13112 | 10.41 MB | 10,690 | 36 | 299,689 | 0 |

Blender EEVEE 360度・俯瞰・車道アイレベルレビューにて全 5 地区で歩道/車道クリアランスおよび接地（浮遊・めり込み無し）を確認済み。特に `tokyo` は 1st pass の 16.5m クリアランスが丸の内仲通り・行幸通り沿いの大型ビルを過剰クリップしていたため、実車道＋歩道幅員（中央通り `8.1m` / 仲通り `8.6m` / 永代・鍛冶橋 `13.3m` 等）へ精緻化して再生成・収束させた。

## 3. マルチ地区ストリーミング・プロシージャル抑制・Trimesh コライダー統合

- [`apps/web/public/config/assets.yml`](../apps/web/public/config/assets.yml) に `tokyo_plateau_buildings`・`shinjuku_plateau_buildings`・`odaiba_plateau_buildings`・`skytree_plateau_buildings`・`sangenjaya_plateau_buildings` を登録し、[`apps/web/src/city/openWorldStreaming.ts`](../apps/web/src/city/openWorldStreaming.ts) の各チャンク `associatedGlbModelIds` へ紐付け。
- [`apps/web/src/city/tokyoStationMap.ts`](../apps/web/src/city/tokyoStationMap.ts) を `PLATEAU_DISTRICT_SPECS` / `plateauDistrictRuntimes` / `loadGlbPlateauDistrict` / `evictPlateauDistrict` / `updatePlateauTileMeshesLod` の汎用テーブル駆動へ刷新（既存の `glbShibuyaPlateauGroup` / `plateauTileMeshes` 互換性を維持）。
- GLB 展開時のみ同範囲のプロシージャル建築および物理コライダーを排他抑制し、Evict または未ロード時は即座に復元（`syncPlateauDistrictRuntimeStates` を `syncChunkVisibilityState` 先頭で常時同期）することで Z-fighting と二重壁／すり抜けを同時防止:
  - `tokyo`: `setTokyoPlateauOverlappingProceduralVisible`（`plateauBuildingGroups` の `coverageBounds` 内メッシュ・コライダー制御）
  - 外周 4 地区（`shinjuku`, `odaiba`, `skytree`, `sangenjaya`）: [`GreaterTokyoExpansionBundle.setPlateauCoverageSuppression`](../apps/web/src/city/greaterTokyoExpansion.ts)（保存済み `origMatrices` の零スケール退避・復元および外周コライダー有効/無効同期）

## 4. 2025年版実測カタログ・StreetReader・カーナビ・多言語 HUD 連携

- BatchTable 実測抽出データから [`apps/web/src/openData/greaterTokyoPlateauCatalog.ts`](../apps/web/src/openData/greaterTokyoPlateauCatalog.ts)（`GREATER_TOKYO_PLATEAU_BUILDINGS`）を構築。
- [`findNearestPlateauBuilding`](../apps/web/src/openData/gsiPlateauLoader.ts)、[`sampleStreetReaderTelemetry`](../apps/web/src/core/streetReader.ts)、[`NavigationDisplay`](../apps/web/src/vehicle/navigationDisplay.ts) に全 6 エリアの実測建築物を統合し、[`i18n.ts`](../apps/web/src/core/i18n.ts) / [`main.ts`](../apps/web/src/main.ts) の GIS ヘッダー（日・英・中）が走行エリアの自治体コードに応じて自動追従するよう統一した。
