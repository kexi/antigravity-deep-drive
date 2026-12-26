---
title: 日本の街並み J3 ファサードと1階（窓グリッド個体差・時間帯連動ランダム窓明かり・色差/汚れグラデーション・1階エリア別作り分け）
status: active
tags:
  - architecture
  - graphics
  - shibuya
  - plateau-lod
  - testing
trust_signals:
  verified_date: 2026-12-27
  author: antigravity
  verification: "just format-code && just verify-all (check-actions, check-knowledge, check-types, lint-code, vitest 全スイート incl. japaneseFacadeGroundFloor.test.ts & buildingTexture.test.ts & skyEnvironmentIbl.test.ts, build-app)"
---

# 日本の街並み J3「ファサードと1階」アーキテクチャ

## 概要
フォトリアル化 PR1/PR2/PR5 および街並み J1（電柱＋電線）・J2（道路の日本化）を土台とし、外部アセット追加ゼロ・物理/HUD/天候システム非変更の表示側レイヤーとして、東京の建築ファサード個体差・時間帯連動のランダム窓明かり・汚れグラデーション・1階のエリア別作り分けを統合した。

## 1. モジュール構成
- **新設 `apps/web/src/shaders/japaneseFacadeShader.ts`**:
  - Zod 検証済みエリアポリシー（`FACADE_DISTRICT_POLICIES`）、建物個体差プロファイル（`resolveBuildingFacadeProfile`）、時間帯連動窓明かり計算（`getWindowLightFactorForTimeOfDay` / `computeWindowLightingFromFactor`）、汚れグラデーション＆色温度ヘルパー、および全建築シェーダー共通の GLSL ヘルパー群（`JAPANESE_FACADE_GLSL_HELPERS`）を SSOT 定義。
  - 既存のエリア判定（`detectDriveArea` / `resolveChunkIdAtPosition` / `getAreaZoningInfo`）へ接続する `resolveFacadeDistrictStyle()` で `shibuya_commercial`・`marunouchi_prestige`・`urban_mixed`・`enoshima_excluded` を解決。
- **新設 `apps/web/src/textures/japaneseFacadeTextures.ts`**:
  - 渋谷商業 1F 看板アトラス（4×2 = 8 種日本語店舗看板, `SRGBColorSpace`, `signage` tier）、丸の内格式 1F 石調銘板アトラス（2×2 = 4 種）、日本式巻き上げシャッター（アルベド `sRGB` + バンプ `NoColorSpace`）、丸の内石張りピラスター、オーニングキャンバス生地のプロシージャル共有テクスチャを生成（Node 環境では決定論的 `DataTexture` フォールバック）。
- **新設 `apps/web/src/city/japaneseGroundFloorSystem.ts`**:
  - 全都市の建物 1F 道路側・外周壁面へ、庇・巻き上げシャッター・1F ガラス面・丸の内石調ピラスター＆エンタブラチュア・渋谷商業 1F 看板（`InstancedBufferAttribute` `aAtlasRect`）・丸の内格式館銘板を最大 **6 ドローコール** の `InstancedMesh` へ統合配置。
  - `setDistrictSuppression()` により `tokyo_plateau_buildings.glb` ロード時のプロシージャルビル置換と連動して範囲内インスタンスを zero-scale 抑止し、二重表示や宙浮きを防止。
- **既存建築シェーダー 3 系統への統合（ドローコール 0 増・PR2 IBL 土台維持）**:
  - `apps/web/src/city/tokyoStationMap.ts` (`applyArchitecture3DTexture`): キャッシュキー `arch_3d_tex_unified_v4` と PR2 の `envMapIntensity`（ガラス `1.55`/`1.35`/`1.30`、石材・レンガ `0.50..0.55`）を維持したまま、`uWindowLightFactor`・`uFacadeDetailQuality`・`uArchPreservePureMap` を追加。純粋看板/LEDビジョン（QFRONT・109・ビルボード・首都高標識等）は色味・発光を 100% 保護し、一般建築へ窓グリッド個体差・汚れグラデーション・1F エリア差・時間帯連動ランダム窓明かりを注入。
  - `apps/web/src/shaders/buildingInteriorShader.ts`: 視差室内レイキャストを `uWindowLightFactor` と建物固有グリッドへ連動させ、日中の過度発光を抑制しつつ夕景・夜間の電球色〜昼白色室内奥行きを強化。
  - `apps/web/src/openData/plateau3dTilesStreamer.ts` (`applyUntexturedFacadeShader`): キャッシュキー `plateau-bldg-lod2-facade-v1` と `envMapIntensity = 1.35` を維持したまま、固定グリッド `(2.95m, 3.35m)` を建物・フロア単位バリエーション＋色差/汚れグラデーション＋1F 作り分け＋時間帯連動ランダム窓明かりへ刷新。
  - `apps/web/src/city/greaterTokyoExpansion.ts`: 外周 28 チャンク約 2,200 棟の共有マテリアル 3 種へ軽量シェーダーフック（`greater-tokyo-facade-j3-v1`）を注入し、ドローコール 0 増で色差・汚れ・時間帯連動ランダム窓明かりを適用。

## 2. 窓明かりのランダム化と時間帯連動
- **時間帯連動**: 既存の `WeatherSystem.getPuddleEnvironmentParams().nightFactor`（`morning=0.0`, `day=0.0`, `sunset=0.35`, `night=1.0`）を `TokyoStationMap.updateRainWetness` 経由で `sharedArchUniforms.uWindowLightFactor` と `JapaneseGroundFloorSystem.setWindowLightFactor` へ同期（`weatherSystem.ts` / `main.ts` は非変更）。
  - **朝・昼（雨天含む）**: `uWindowLightFactor <= 0.02` で窓明かりを厳密に 0 へ抑制（ヘッドライト ON の「昼×雨天」でも建築窓は点灯しない）。
  - **夕景 (`0.35`)**: 点灯率スケール ≈ `0.56`・強度スケール ≈ `0.54`・暖色シフト `+0.24` で夕景から段階的に点灯開始。
  - **夜間 (`1.0`)**: 点灯率スケール `1.0`（建物基準点灯率 `0.45..0.82`、1F 店舗 `0.68..0.92`、中間設備階は消灯）・強度スケール `1.0`。
- **色温度ランダム化**: 電球色（2700K〜3100K: `vec3(1.0, 0.72, 0.38)`）〜温白色（3800K: `vec3(1.0, 0.90, 0.72)`）〜昼白色（5500K〜6200K: `vec3(0.86, 0.94, 1.0)`）を、エリア傾向（渋谷・1F は電球色寄り、丸の内オフィスは昼白色寄り）＋建物シード＋フロア/部屋シードで連続ブレンド。

## 3. 全都市実測メトリクス（seed = 20261227）
- **1F 3D 対象建築**: **95 棟**（渋谷商業 **43 棟** / 丸の内格式 **38 棟** / 都心混在 **14 棟**）
- **庇（オーニング / 石調キャノピー）**: **1,218 基**（1 ドローコール）
- **巻き上げシャッター**: **320 基**（1 ドローコール）
- **1F ガラス面（ショーウィンドウ / ロビー）**: **1,588 面**（1 ドローコール）
- **渋谷商業・混在 1F 看板スペース（8 種アトラス）**: **955 基**（1 ドローコール）
- **丸の内格式 1F 館銘板（4 種アトラス）**: **57 基**（1 ドローコール）
- **丸の内 石調基壇ピラスター＆エンタブラチュア**: **1,502 基**（1 ドローコール）
- **ドローコール増分**:
  - **High**: `+6` ドローコール（1F 3D バッチ 6 本、シェーダー側 3 系統は `+0`）
  - **Medium**: `+4` ドローコール（シャッター・丸の内細部銘板の 2 バッチを省略、`uFacadeDetailQuality = 1.0`）
  - **Low**: **`+0` ドローコール**（1F 3D バッチ全非表示 `hiddenByGraphicsQuality = true`、`uFacadeDetailQuality = 0.0`）
