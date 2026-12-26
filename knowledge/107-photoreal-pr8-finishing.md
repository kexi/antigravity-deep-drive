---
title: フォトリアル化 PR8 仕上げ（植生2層風揺れ＋影同期＋alpha coverage ミップ・窓 emissive LOD整合・動的解像度スケーリング）
status: active
tags:
  - architecture
  - graphics
  - testing
trust_signals:
  verified_date: 2026-12-27
  author: antigravity
  verification: "Apple M2 Max (Chrome WebGL2, 1280x720 High) 実ブラウザ視覚検証・動的解像度ベンチマーク＋gl.getError()===0 確認 + just format-code && just verify-all"
---

# フォトリアル化 PR8「仕上げ」アーキテクチャ

## 1. 実装前の現行コード監査結果

| 項目 | 監査前の推定 | 現行コードの実態 | PR8 の判定 |
| :--- | :--- | :--- | :--- |
| **項目13: 植生（風揺れ・影・alpha・透け感）** | 単層揺れ、影未同期、葉カード alpha 遠方痩せ未対策 | コア街路樹 `GinkgoFoliageMaterial` は階層揺れ＋逆光 SSS を保持済みだが、(a) **影用 `customDepthMaterial` が全樹木で未実装**（CSM 影が静止）、(b) **広域街路樹 1,562 本（ケヤキ・サクラ・イチョウ）および江ノ島海岸植生が完全静止・透け感なし**、(c) **江ノ島アルファ抜き葉カードに `alphaToCoverage`（MSAA 連動）と alpha coverage 保存ミップ生成が未実装**（遠方で樹冠が痩せる）。 | **実施**（共通 2 層風揺れ SSOT・`customDepthMaterial` 同期・alpha coverage ミップ生成・`alphaToCoverage`・汎用黄緑 translucency を実装） |
| **項目12 後半: 窓 emissive 色温度ばらつき** | J3 で導入済みか要確認 | J3 によりコア建築 (`arch_3d_tex_unified_v4`)・PLATEAU 3D Tiles (`applyUntexturedFacadeShader`)・大東京外周 (`greater-tokyo-facade-j3-v1`)・1F バッチへランダム点灯＆色温度ばらつき導入済み。ただし **(a) PLATEAU GLB 中距離 LOD1 (`PlateauMid*`) / 遠景 LOD2 (`PlateauLod2Proxy`) は単色均一 `emissive` で日中も 0.02 微発光が残留**、(b) **丸の内（オフィス街・フロア塊強め・控えめ点灯率）と渋谷（商業・高点灯率・部屋別ランダム）の地区別点灯率差が未反映**。 | **不足分のみ補完**（J3 と重複させず LOD1/LOD2 軽量変調フックと地区別点灯率差を補完） |
| **項目14: 動的解像度スケーリング** | `core/graphicsQuality.ts` に未実装 | `main.ts` にアドホックな `adaptivePixelRatioScale` が直書きされていたが、(a) `graphicsQuality.ts` 非集約・テストなし、(b) **下限 0.85 止まり**、(c) **静止時フル解像度復帰ロジック欠如**（高負荷環境で降格後張り付くリスク）、(d) 外れ値クランプ付き移動平均・非対称ヒステリシス・離散ステップ欠如。パス解像度テーブル (`renderScale` / `gtaoResolutionScale` / `planarReflectionScale`) は `GRAPHICS_QUALITY_PRESETS` から一貫参照済み。 | **実施**（`DynamicResolutionScaler` を `core/graphicsQuality.ts` へ集約・下限 `0.67`〜プリセット上限・30f 移動平均＋ヒステリシス＋静止復帰を実装） |

## 2. 植生: 2層風揺れ・`customDepthMaterial` 同期・alpha coverage ミップ・透け感

### 2層風揺れと影の完全同期（`apps/web/src/shaders/treeShader.ts`）
- **共通 SSOT 関数 `computeTwoLayerTreeWindOffset`**（`TREE_WIND_TWO_LAYER_GLSL_HELPER`）:
  - **Layer 1（大振幅・低周波: 幹・枝スウェイ）**: 木のワールド原点 `treeOriginWorld`（`#ifdef USE_INSTANCING` 対応）から木単位の統一位相を算出し、低周波ガスト包絡線 `gustEnvelope` と高さマスクの二乗（根元固定・上部しなり）で幹・主枝・葉・影の位相を完全一致させた。
  - **Layer 2（小振幅・高周波: 葉の震え）**: 葉マテリアル（`leafFlutterScale > 0`）のみ加算。`bladeTipWeight`（UV / 頂点カラー / 局所座標）と樹冠外周係数で 3 軸高周波フラッターを合成。
- **影用 `customDepthMaterial` 同期**:
  - `GinkgoFoliageMaterial.customDepthMaterial` / `TreeBarkMaterial.customDepthMaterial` および汎用ファクトリ `applyVegetationWindAndTranslucency()` の `depthMaterial` は、カラーマテリアルと**同一の `uTime` / `uWindSpeed` / `uWindStrength` uniform オブジェクト参照**と同一 GLSL 変位関数を共有する `THREE.MeshDepthMaterial({ depthPacking: THREE.RGBADepthPacking })` を使用する。
  - Three.js の `Object3D.clone(true)` は `customDepthMaterial` を複製しないため、`attachTreeShadowDepthMaterials()` により初期ロードおよびチャンク再ロード時のクローンへ確実に再付与する。
  - Three.js `WebGLShadowMap` が CSM 4 カスケード描画時に `mesh.customDepthMaterial` を自動参照するため、`csmSun.ts`（PR3 専用ファイル）を一切変更せず全カスケードの影を風揺れへ完全同期させた。
- **広域街路樹（1,562 本）＆江ノ島海岸植生への展開**:
  - `UrbanStreetscapeSystem`（ケヤキ・サクラ・イチョウ）および `EnoshimaSceneBuilder` / `EnoshimaIslandBuilder`（クロマツ・常緑樹・低木・ヤシ）へ 2 層風揺れ＋太陽逆光の簡易 translucency（緑葉系 `0x9ad138` / `0x8cc63f`、サクラ `0xffd2e2`、夜間自動減衰）＋同期 `customDepthMaterial` をドローコール増 **+0** で統合。

### alpha coverage 保存ミップ＆`alphaToCoverage`（`apps/web/src/textures/foliageAlphaMipmap.ts`）
- **エッジブリーディング (`dilateTransparentRgb`)**: 透明画素（`alpha < 16`）の黒 RGB `(0,0,0)` を近傍不透明葉色で補完し、バイリニア補間時の黒縁（dark fringe）を防止。
- **alpha coverage 保存ミップ生成 (`buildAlphaCoveragePreservingMipmaps` / `createAlphaCoveragePreservingTexture`)**:
  - Castano (2010) 方式に基づき、Level 0 の基準 coverage（`alpha >= 0.45` 画素率）を算出し、Level 1 → `1×1` の各ミップレベルで alpha 重み付き RGB 縮小＋二分探索（10 反復、倍率 `[0.25, 4.0]`）により coverage が Level 0 と一致するスケール係数を決定して alpha を再スケールする。
  - 生成した全ミップチェーンを `THREE.DataTexture`（`generateMipmaps = false`, `SRGBColorSpace`, `LinearMipmapLinearFilter`）へ格納し、WebGL2 `texStorage2D` + `texSubImage2D` 経由でそのままアップロードする。
- **`alphaTest (0.45)` + `alphaToCoverage`（MSAA 連動）**:
  - `configureFoliageCutoutMaterial()` で `transparent = false`, `alphaTest = 0.45`, `depthWrite = true`, `side = DoubleSide`, `alphaToCoverage = (msaaSamples > 0)` を設定し、品質プリセット切替（High/Medium=ON, Low=OFF）に `syncFoliageCutoutAlphaToCoverage()` で連動。

## 3. 窓 emissive の補完（`apps/web/src/shaders/japaneseFacadeShader.ts`, `tokyoStationMap.ts`）
- `attachLodWindowEmissiveVariation()` を新設し、PLATEAU GLB の中距離 LOD1（`PlateauMidGlass` / `PlateauMidCommercial` / `PlateauMidAlley`）および遠景 LOD2（`PlateauLod2Proxy`）へ 3D テクスチャフェッチ無しの軽量 ALU 変調を適用（ドローコール増 **+0**）。
- 日中（`uWindowLightFactor <= 0.02`）の残留微発光を厳密 0 へ統一し、丸の内（オフィス街・フロア単位塊重み `0.50`・昼白色寄り・基準点灯率 `-0.06`）と渋谷（商業・部屋別ランダム重み `0.28`・電球色寄り・基準点灯率 `+0.07`）の地区別パラメータ差を遠景まで一貫させた。

## 4. 動的解像度スケーリング（`apps/web/src/core/graphicsQuality.ts`, `main.ts`）
- `DynamicResolutionScaler` と `buildDynamicPixelRatioSteps` / `resolvePipelinePassDimensions` を `core/graphicsQuality.ts` へ実装。
- **パラメータと根拠**:
  - **範囲**: 下限 `0.67` 〜 プリセット上限 `min(devicePixelRatio, preset.maxPixelRatio)`（High 最大 `1.5` / Medium `1.0` / Low `0.75`、プリセット上限超過ゼロ）。
  - **離散ステップ**: Retina High `1.5` → `[0.67, 0.853, 1.052, 1.268, 1.5]`、1080p High / Medium `1.0` → `[0.67, 0.779, 0.891, 1.0]`、Low `0.75` → `[0.67, 0.75]`。RT 再確保ストールとチラつきを防止。
  - **移動平均**: 30 フレーム O(1) リングバッファ＋各サンプル `[4.0ms, 100.0ms]` 外れ値クランプ＋起動ウォームアップ `90` フレーム。
  - **ヒステリシス**: 降格 `> 28.0ms`（連続 `24` フレーム・クールダウン `1500ms`）、昇格 `< 21.0ms`（連続 `45` フレーム・クールダウン `2500ms`）。7.0ms の広いデッドバンドにより 60Hz VSync (16.67ms) で確実に復帰しつつハンチングを排除。
  - **静止時フル解像度復帰**: 車両速度 `<= 0.8 km/h` かつカメラ移動 `<= 0.12 m/s`・回転 `<= 0.04 rad/s` が `1200ms` 継続したらフレーム時間に関わらずプリセット上限へ復帰し、静止中は降格しない。
  - **パス解像度連動**: `renderer.setPixelRatio(pr)` + `renderPipeline.setSize(round(w*pr), round(h*pr), quality)` により、既存の `GRAPHICS_QUALITY_PRESETS` テーブル（`renderScale` / `gtaoResolutionScale` / `planarReflectionScale`）を壊さず全パスが一括追随する。

## 5. 実測検証結果（Apple M2 Max / Chrome WebGL2 / 1280×720 High）
- **樹木影同期**: シーン内全葉メッシュ **543/543**・全樹皮メッシュ **2,791/2,791** に同期 `customDepthMaterial` 適用を確認。行幸通り静止視点の 0.9s 間隔フレーム比較で樹冠・地上影ともに追随変位を確認（`gl.getError() === 0`）。
- **江ノ島アルファ抜き葉カード**: `Bot_PineNeedles_Cutout` / `Bot_EvergreenLeaves_Cutout` / `Bot_ShrubLeaves_Cutout` / `Bot_PalmFronds_Cutout` で `alphaTest = 0.45`, `alphaToCoverage = true`, `hasAlphaCoverageMipmaps = true`, `mipCount = 10`（遠方ミップで最大 `1.65x〜1.96x` 自動再スケール）を確認。
- **動的解像度ベンチマーク（東京駅・High プリセット・オートパイロット走行）**:
  - 発動前（`1.0`, `1280×720`）: 中央値 `52.50 ms` (`19.0 fps`) / 平均 `66.33 ms` (`15.1 fps`)
  - 発動後（`1.0 → 0.891 → 0.779 → 0.67`, `858×482`、チラつき `scaleUpCount = 0`）: 中央値 **`46.00 ms` (`21.7 fps`, `+14.2%`)** / 平均 **`55.54 ms` (`18.0 fps`, `+19.2%`)**
  - 停車・静止 2.5s 後: `stationary_restore` により **`1.0` (`1280×720`) へ自動復帰**（`stationaryRestoreCount = 1`）。
- **ドローコール増分**: **+0**（新規メッシュ・パス追加なし）。
