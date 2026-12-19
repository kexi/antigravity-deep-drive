---
title: Project PLATEAU 2025 全23区・全22データセット種別統合活用基盤
status: active
tags:
  - architecture
  - open-data
  - plateau-lod
  - streaming
  - graphics
  - ui
  - testing
trust_signals:
  verified_date: 2026-12-19
  author: antigravity-agent
  verification_method: live-graphql-23-ward-fetch-vitest-typecheck-lint-prod-build-browser-check
---

# Project PLATEAU 2025 全23区・全22データセット種別統合活用基盤

## 背景・目的

従来は東京 12 区の建築物 (`bldg`)・一部橋梁 (`brid`) のみ利用していたが、国土交通省 Project PLATEAU Data Catalog GraphQL API（2025年度版）で公開されている **東京特別区全 23 区（`13101`〜`13123`）・全 22 データセット種別（599 データセット）** を全面活用できるよう拡張した。

対象 22 データセット種別:
`area`, `bldg`, `border`, `brid`, `emergency_route`, `fld`, `frn`, `htd`, `landmark`, `lsld`, `luse`, `park`, `railway`, `shelter`, `station`, `tran`, `trk`, `ubld`, `urf`, `usecase`, `veg`, `wtr`

---

## アーキテクチャ概要

### 1. 23 区全種カタログ取得パイプライン (`scripts/fetch_urban_open_data.py`, `apps/web/src/openData/urbanOpenData.ts`)
- `PLATEAU_WARD_CODES` を全 23 区 (`13101`〜`13123`) に拡張し、GraphQL クエリで `PlateauDataset` だけでなく `RelatedDataset` / `GenericDataset` も取得。
- `--plateau-only` フラグを追加し、街路樹 1,680 本・OSM POI 739 件・鉄道 127 本・GSI DEM1A・空中写真モザイクを温存したまま `tokyo_urban_opendata.json` の PLATEAU カタログ部分のみを最新化（`schemaVersion: "2.0.0"`, `520.8 KB`）。
- 全 23 区で `bldgLod2TextureUrl` と `wtrLod1Url` を完備し、`bridLod3Url` / `vegCoverLod3Url` / `trkLod3Url` / `ubldLod1Url` / `ubldLod4Url` / `fldL2Urls` / `htdUrl` / `lsldMvtUrl` / `urf*` / `usecase3dTilesUrls` 等を Zod スキーマ検証付きで収録。

### 2. ゼロ依存 MVT (PBF) デコーダ＆都市計画クライアント (`apps/web/src/openData/plateauMvtDecoder.ts`)
- 外部パッケージなしで Mapbox Vector Tile v2 PBF（ポリゴンリング・ZigZag・プロパティ辞書）を復号し、Ray-casting 偶奇判定で現在地の公式属性を解決する `decodeMvtTile` / `pointInMvtPolygon` / `queryMvtPointFeatures` を実装。
- `PlateauMvtUrbanClient` が軽量な `urf`（用途地域 `z=16` / 防火地域 `z=16` / 高度地区 `z=15`）・`lsld`（土砂災害警戒 `z=14`）・`area`（`z=14`）を LRU キャッシュ（最大 24 タイル）で自動取得。容量の大きい `luse` MVT（575KB〜6.2MB）は既定オフとし、`bldg` BatchTable の `landUseType` を優先活用する。

### 3. 全 10 層 3D Tiles ストリーミング＆BatchTable 全属性・テーマ着色 (`apps/web/src/openData/plateau3dTilesStreamer.ts`)
- `WARD_APPROX_CENTERS` を全 23 区へ拡張し、`PlateauVectorDataSystem` と単一情報源（SSOT）で共有。
- `parseB3dmPacket()` が `attributes[i]` 内の `uro:BuildingDetailAttribute`・`uro:RiverFloodingRiskAttribute`・`uro:KeyValuePairAttribute`・および `btBin` バイナリ `DOUBLE` 参照を抽出。
- **全 10 空間レイヤー**: `bldg_lod2`, `brid_lod2`（LOD3 優先）, `veg_tree_lod3`, `veg_cover_lod3`, `frn_lod3`, `wtr_lod1`, `tran_lod3`（`trk` 含む）, `ubld`（地下街 X-Ray）, `hazard_flood`（洪水 L2 + 高潮）, `usecase`。
- 既定有効レイヤーは視界・FPS バランスを考慮し、`high`: `bldg_lod2 / wtr_lod1 / veg_cover_lod3 / frn_lod3`、`medium`: `bldg_lod2 / wtr_lod1`、`low`: `bldg_lod2`。重い `veg_tree_lod3` 等は UI / URL クエリで即時 ON/OFF 可能。
- **6 テーマ着色モード**: `realistic` / `usage`（用途）/ `zoning`（国交省用途地域法定色）/ `flood_risk`（浸水ランク）/ `height`（高さ）/ `fireproof`（防火構造）。頂点カラー切替後も `origMap` / `origEmissiveMap` を退避・復元し、破棄時は両方確実に `.dispose()` する。
- **近傍建築セマンティック検索**: `queryNearestStreamedBuilding(x, z, maxDistM)` でロード済み実建物の用途・階数・住所・浸水ランクを返却。

### 4. GeoJSON / CZML 7 種ベクター＆防災・交通システム (`apps/web/src/openData/plateauVectorDataSystem.ts`)
- `shelter`, `emergency_route`, `park`, `border`, `railway` (GeoJSON) および `station`, `landmark` (CZML — 巨大な base64 アイコン画像は即破棄してメモリ節約) を区単位でオンデマンド取得・パース。
- 4 系統の切替可能な 3D オーバーレイ（`emergency_routes`, `shelters`, `pois`, `borders_railways`）を既定 OFF で用意。
- `queryUrbanContext(x, z)` で MVT 都市計画スナップショット＋最寄り避難所・駅・ランドマーク・公園・緊急輸送道路を統合返却。

### 5. UI・i18n・URL クエリ統合 (`index.html`, `main.css`, `appStore.ts`, `i18n.ts`, `main.ts`)
- GIS テレメトリに「都市計画 / 防災」「周辺施設 (PLATEAU)」の 2 行を追加し、設定ドロワーにテーマ着色・3D 10 層・ベクター 4 層の切替パネルを配置（`ja` / `en` / `zh` 対応）。
- URL クエリ `?plateauTheme=...` および `?plateauLayers=all|...` に対応。

---

## 検証結果

- `uv run --script scripts/fetch_urban_open_data.py --plateau-only`: 全 23 区・全 22 種収録、`tokyo_urban_opendata.json` 更新（520.8 KB）。
- `plateauAllData.test.ts` + 関連スイート・静的検査・ビルド・実ブラウザ動作確認で全項目を検証。
