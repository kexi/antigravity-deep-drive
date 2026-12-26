---
title: フォトリアル化 PR5 地面の質感（異方性フィルタ最大化・タイリング解消・航空写真境界グラデーション帯）
status: active
tags:
  - architecture
  - graphics
  - roads
  - open-data
  - testing
trust_signals:
  verified_date: 2026-12-26
  author: antigravity
  verification: "just format-code / just verify-all (check-actions, check-knowledge, check-types, lint-code, vitest 全スイート, build-app)"
---

# フォトリアル化 PR5 地面の質感

## 概要
運転視点の画面下半分の大部分を占める路面・歩道・側溝・航空写真地表面の実写感を高めるため、以下 3 領域を実装した（雨天反射 PR6・CSM・GTAO・LUT・KTX2 パイプラインは範囲外として分離）。

## 1. 異方性フィルタ最大化と `colorSpace` 統一監査
- `apps/web/src/textures/textureAnisotropy.ts` を新設し、`renderer.capabilities.getMaxAnisotropy()` をハードウェア上限とする用途階層別ポリシー（`ground` / `signage` / `building`）と `WeakRef` 追跡レジストリを整備した。
  - **`ground`（路面・歩道・航空写真地表面・路面標示・マンホール・接地影・江ノ島舗装/DEM地表）**: High/Medium で常にハードウェア最大値（例: 16x）、Low で `min(4, maxAniso)`。
  - **`signage`（道路青看板・規制標識・車内メーター/ナビ）**: High で最大値、Medium で `min(8, maxAniso)`、Low で `min(4, maxAniso)`。
  - **`building`（建物外壁・一般 GLB モデル・街路樹・プロップ）**: High で `min(8, maxAniso)`、Medium で `min(4, maxAniso)`、Low で `1`。
- `apps/web/src/assets/gltfLoaderFactory.ts`: `createGltfLoader()` へ `GLTFLoader` `afterRoot` プラグインを登録し、全 GLB（`load` / `loadAsync` / `parse`）の埋め込みテクスチャに対し、メッシュ/マテリアル名から用途階層を推定して `colorSpace`（`map`/`emissiveMap`=`SRGBColorSpace`、normal/roughness/metalness/AO/bump/alpha=`NoColorSpace`）とハードウェア上限クランプ済み異方性を自動適用した。
- `apps/web/src/main.ts`: `new THREE.WebGLRenderer()` 直後（都市・道路・航空写真テクスチャ生成前）に `configureTextureAnisotropyContext(renderer.capabilities.getMaxAnisotropy(), initialQuality)` を確定し、品質切替時にも一括追従させた。
- 監査で `anisotropy = 1` のまま残留していた地表面テクスチャ（`apps/web/src/city/enoshimaIslandBuilder.ts` の `demDetailTexture`、`apps/web/src/vehicle/carModel.ts` / `apps/web/src/city/npcTrafficSystem.ts` の接地影、`apps/web/src/openData/plateau3dTilesStreamer.ts` のデータマップ群、`apps/web/src/roads/lighting/lightingSystem.ts` / `apps/web/src/roads/signals/signalMaterials.ts`）および固定値 `16` を直接書いていた箇所をすべて上限クランプ済みヘルパーへ統一した。

## 2. タイリング感の解消（Macro Variation ＋ Detail 層 ＋ Canvas 補修跡／タールライン／マンホール周囲色差）
- `apps/web/src/textures/procedural3DTexture.ts`: シームレス 2D 路面ディテール＆補修テクスチャ（`generateRoadDetail2DTexture`: R=高周波砕石粒立ち、G=タールシーリングライン、B=掘削復旧パッチ、A=粗さ変調）および歩道・側溝・地表用 2D バリエーションテクスチャ（`generatePavingVariation2DTexture`）を追加した（`NoColorSpace`・`RepeatWrapping`・トライリニアミップ・`ground` 最大異方性）。
- `apps/web/src/roads/japaneseRoadMaterial.ts`:
  - 従来 `roadCamDist >= 32m` で均一単色化していた問題を解消するため、全距離で動作するワールド座標低周波 ALU ノイズ `sampleRoadMacroVariation`（長周期 52m / +23° 回転 × 中周期 21m / -37° 回転）を追加し、albedo に ±16%、roughness に ±15% を乗算（色温度の微差も含む）。
  - `uRoadDetail2D` から中域（約 26m 周期・ドメインワープ付き、〜145m）で矩形補修パッチ（albedo ±11% / roughness ±0.08）と黒光りタールライン（低粗さ 0.34）を、近距離（約 1.35m 周期、14m〜34m フェード）で砕石粒立ち（albedo ±9.5% / roughness ±0.07 / 微細法線バンプ）を重畳した。
  - `JapaneseRoadMaterial.setGraphicsQuality()` により High=2.0 / Medium=1.0 / Low=0.0（追加 2D フェッチ完全スキップ）で負荷を制御し、既存の 3D フェッチ上限（`<= 8`）と統合プログラムキャッシュキーを維持した。
- `apps/web/src/shaders/puddleShader.ts` & `apps/web/src/roads/sidewalks/sidewalkMaterials.ts`:
  - 歩道・広場・縁石・L 型側溝は Triplanar を使わず、UV スケールの異なる 2 枚ブレンド（マクロ ~24〜31m ＋ 近距離 ~2.4〜2.6m 回転 UV）で albedo・roughness を変調し、品質プリセットで近距離 2 枚目を省略可能とした。
- `apps/web/src/roads/utilities/utilitySystem.ts` & `apps/web/src/textures/enoshimaTextures.ts`:
  - マンホール・ハンドホールテクスチャ外周へ舗装復旧カラー差＋黒タール目地リングを描き込み、江ノ島沿岸アスファルト Canvas 生成へも複数補修パッチ・タールライン（粗さマップ連動）を追加した。
- `apps/web/src/openData/plateauRoadNetworkStreamer.ts`: 23 区 MVT 道路の共有 5 マテリアルにもワールド空間 macro variation ＋高異方性 2D ディテールを注入した。

## 3. 航空写真地表面との継ぎ目処理
- `apps/web/src/city/gsiAerialGroundSystem.ts`:
  - `buildRoadSeamProximityTexture(laneGraph)` で全プロシージャル道路・交差点からワールド空間距離場マスク（512×512 `RGBAFormat` / `NoColorSpace`、R=0〜14m 広域グラデーション帯、G=0〜5.5m 路肩直近カラー調和帯）をラスタライズし、`main.ts` から `gsiAerialGround.attachRoadCorridors(laneGraph)` で接続した。
  - `applyAerialGroundSeamShader()` を `GsiAerialGreaterTokyoBase`・`GsiAerialMarunouchiBase`・`GsiAerialLiveTile_*`・`ShibuyaTerrainMesh` のすべてへ適用し、公園緑地を保護しつつ道路境界 14m 帯で航空写真の白飛びした舗装色調・粗さ・高異方性ディテールをプロシージャル路面側へ滑らかに調和させた。
  - `GsiAerialMarunouchiBase`（18m 幅・クリップ済み `uMin` 対応、`renderOrder = -2`）および `GsiAerialLiveTile_*`（14m 幅、`renderOrder = -1`）の外周へアルファフェザー帯を設け、タイル境界の直線シームを解消した。
  - Why not 道路外縁に別メッシュのスカートリボンを張らないか: 渋谷の 8m DEM 起伏斜面上で別メッシュを重ねると Z-fighting や宙浮きが発生しやすいため、地表シェーダー側の距離場グラデーション帯で 100% 地形密着させた。
