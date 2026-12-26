---
title: フォトリアル化 PR4 GTAO（Ground-Truth AO・シーン深度再利用・品質プリセット解像度連動・遠景フェード）
status: active
tags:
  - architecture
  - graphics
  - testing
trust_signals:
  verified_date: 2026-12-27
  author: antigravity
  verification: "Apple M2 Max (ANGLE Metal WebGL2) 実ブラウザ視覚検証・EXT_disjoint_timer_query_webgl2 計測 + just format-code / just verify-all"
---

# フォトリアル化 PR4 GTAO（Ground-Truth Ambient Occlusion）

## 1. 導入前の現行ポストチェーン・既存 AO・透明マテリアル監査結果
実装前に [`apps/web/src/shaders/renderPipeline.ts`](../apps/web/src/shaders/renderPipeline.ts) および全シェーダー・都市/車両モジュールを監査し、以下を確認した。

- **PR1 統一済みポストチェーン構造**:
  - `SceneDepthMsaaPass` が `sceneRenderTarget`（`HalfFloatType` + WebGL2 MSAA `4/2/0` + `DepthTexture (UnsignedIntType)`）へ 3D シーンを描画し（`needsSwap = false`）、`EffectComposer` の ping-pong バッファ（`HalfFloatType`, `samples: 0`, `depthBuffer: false`）上で `DepthFog` → `LensFlare`（動的） → `MotionBlur`（動的） → `BloomLinear` → `OutputPass`（ACESFilmic + SRGB） → `Fxaa`（任意）を実行していた。
  - `SceneDepthMsaaPass` 終了時に Three.js r187 `updateMultisampleRenderTarget()` が `gl.blitFramebuffer(..., COLOR_BUFFER_BIT | DEPTH_BUFFER_BIT, NEAREST)` で単一サンプル `depthTexture` を解決済み。
- **既存の AO / 接地表現（二重暗化に注意が必要な箇所）**:
  1. 自車接地影 `VehicleContactShadow`（`apps/web/src/vehicle/carModel.ts`: `transparent: true, depthWrite: false, opacity: 0.92`）および NPC 車両接地影（`apps/web/src/city/npcTrafficSystem.ts`: `opacity: 0.85`）。
  2. 建築足元 Contact AO `computeBuildingContactAo`（`apps/web/src/shaders/buildingInteriorShader.ts`: 標高 `0..2.3m` で下限 `0.76`）。
  3. 路肩・L 型側溝・縁石の接地 AO（`apps/web/src/roads/japaneseRoadMaterial.ts` の `curbGutterAo`、および `apps/web/src/roads/japaneseRoadWeathering.ts` の `gutterCurbContactAoStrength = 0.48` / `curbBaseContactAoStrength = 0.44`）。
  4. 江ノ島 PBR テクスチャの微細 `aoMap`（`apps/web/src/textures/enoshimaTextures.ts`: `aoMapIntensity = 0.55..1.0`）。
- **透明マテリアルの構成**:
  - 車両フロントガラス・サイド/リアガラス（`apps/web/src/shaders/windshield.ts`）、ヘッドライト光束コーン・接地影プレート（`apps/web/src/vehicle/carModel.ts`）、雨粒・水しぶき `InstancedMesh`（`apps/web/src/weather/weatherSystem.ts`）、スカイドーム（`apps/web/src/shaders/skyShader.ts`）、ボリュメトリック雲（`apps/web/src/shaders/cloudShader.ts`）、路面標示/補修パッチデカール（`apps/web/src/roads/roadMarkings.ts`, `apps/web/src/roads/japaneseRoadSurfaceSystem.ts`）はすべて `depthWrite: false` で描画されており、シーン深度テクスチャへ書き込まれない。
  - 建築物の窓ガラス面（`apps/web/src/city/tokyoStationMap.ts`, `apps/web/src/city/japaneseGroundFloorSystem.ts`, `apps/web/src/openData/plateau3dTilesStreamer.ts`）は不透明 PBR + 視差 Interior Mapping で描画される。

## 2. GTAO アーキテクチャとパス順序
Three.js 公式 `three/addons/postprocessing/GTAOPass.js` をラップする [`apps/web/src/shaders/gtaoPass.ts`](../apps/web/src/shaders/gtaoPass.ts)（`GtaoPassController`）を新設し、[`apps/web/src/shaders/renderPipeline.ts`](../apps/web/src/shaders/renderPipeline.ts) へ組み込んだ。

### 2.1 パス順序（Linear HDR・DepthFog 前段）
`SceneDepthMsaaPass` → **`GtaoComposerPass` (Linear HDR)** → `DepthFogComposerPass` → `LensFlareComposerPass`（動的） → `MotionBlurComposerPass`（動的） → `BloomLinearComposerPass` → `OutputPass`（ACESFilmic + SRGB） → `PostOutputFxaaComposerPass`（任意）。

- **Why `DepthFogPass` より前に配置するか**: 大気フォグはカメラと建築物の間の散乱であり、フォグ適用後に AO を乗算すると霧で霞んだ遠景が不自然に黒ずむ。`SceneDepthMsaaPass` 直後・`DepthFogPass` 前に配置することで、遠景の AO が大気フォグによって自然に減衰し、後続の `MotionBlur`（車内深度マスク付き）や `Bloom`（暗部誤抽出なし）とも破綻なく整合する。
- **GTAO 無効時（Low + MotionBlur ON 等）のフォールバック**: `DepthFogComposerPass` は `gtaoComposerPass.enabled` を参照し、GTAO バイパス時は `sceneRenderTarget.texture` を直接読み込む。

### 2.2 シーン深度テクスチャ再利用（`setGBuffer(sceneDepthTexture)`）
- **Why not `GTAOPass` 既定の `_renderGBuffer = true`（`scene.overrideMaterial = MeshNormalMaterial`）を使わないか**:
  1. `scene.overrideMaterial` は `transparent: true, depthWrite: false` のフロントガラス・雨粒 `InstancedMesh`・ヘッドライト光束・接地影プレートまで不透明な `MeshNormalMaterial` に強制置換し、コックピット視点でフロントガラスが壁として車外を遮蔽する致命的破綻を起こす。
  2. 東京・渋谷の数千ドローコール（約 6,575 コール / 4,060 万ポリゴン）を毎フレーム二重描画してしまい、`treeShader` の風揺れ・`alphaTest` 抜きも失われる。
- `setGBuffer(sceneRenderTarget.depthTexture)`（`NORMAL_VECTOR_TYPE = 0`）により、既存 `SceneDepthMsaaPass` の深度テクスチャを再利用して追加シーンドローコール **+0** を達成し、`depthWrite: false` の全透明マテリアルを確実に AO 対象から除外した。

## 3. 品質プリセット連動・パラメータ選定・遠景フェード
[`apps/web/src/core/graphicsQuality.ts`](../apps/web/src/core/graphicsQuality.ts) に `postProcessGtao` / `gtaoResolutionScale` / `gtaoSamples` / `gtaoPdSamples` を追加した。

| プリセット | `postProcessGtao` | 解像度倍率 | 1080p 時 AO 寸法 | `SAMPLES` | `pdSamples` | `pdRadius` | GPU 時間 (1080p 実測中央値) |
| :--- | :---: | :---: | :---: | :---: | :---: | :---: | :---: |
| `high` | `true` | `1.0` (フル) | `1920×1080` | `12` (`3×4`) | `12` | `5.0 px` | **2.85 ms** (GTAO 1.72 / Denoise 1.24 / Blend 0.29) |
| `medium` | `true` | `0.5` (1/2) | `624×351` (`1248×702` の 1/2) | `9` (`3×3`) | `8` | `4.0 px` | **0.64 ms** (High 比 78% 削減) |
| `low` | `false` | `0.0` (OFF) | バイパス | `0` | `0` | — | **0.00 ms** |

- **光学パラメータ実測調整結果**（渋谷・東京駅行幸通り・昼/夕/夜雨・コックピット/チェイス各視点で `OUTPUT.Denoise` と `OUTPUT.Default` を視覚比較して決定）:
  - `radius = 1.5 m`, `distanceExponent = 1.35`, `thickness = 1.6 m`, `distanceFallOff = 0.85`, `scale = 1.35`, `screenSpaceRadius = false`（初期 `0.65m` では 15〜50m 先の建物基壇・階段・縁石がサブピクセル化し効果が希薄だったため都市スケールへ拡大）。
  - `blendIntensity = 0.72`（既存 `VehicleContactShadow`・建築足元 AO・縁石 AO との二重暗化による黒潰れを防止しつつ、ガードレール支柱・階段・車体下回り・建物隅を自然に引き締め）。
  - Poisson Denoise: `pdLumaPhi = 8.0`, `pdDepthPhi = 0.75 m`（既定 `2.0m` の縁石・電柱跨ぎハローを解消）, `pdNormalPhi = 4.5`, `pdRadius = 5.0`（Medium `4.0`）。
- **遠景 24bit 深度量子化アーティファクト対策（実機発見・修正）**:
  - `CameraController` が `near = 0.1 / far = 12000` のため、24bit 深度バッファ上で 300m 以遠の水平線ビル群（行幸通り奥など）に深度段差由来の偽黒化パッチが発生することを実ブラウザ検証で確認した。
  - `gtaoMaterial` / `pdMaterial` に `uFadeStartDistance = 95.0 m` / `uFadeEndDistance = 175.0 m` の距離フェードと `175m` 以遠の早期 `discard`、および `cosHorizons` の `[-1, 1]` クランプを注入し、水平線黒化を完全解消すると同時に遠景ピクセルの 24 タップ走査を削減した。
- **WebGL1・HalfFloat 非対応・リソース解放の安全策**:
  - WebGL1 では `texelFetch` / `textureSize` 非対応のため `isGtaoSupportedOnRenderer()` で自動バイパス。HalfFloat FBO 非対応環境では `gtaoRenderTarget` / `pdRenderTarget` を `UnsignedByteType` へ置換。
  - Three.js r187 `GTAOPass.dispose()` の解放漏れ（`gtaoMaterial` / `blendMaterial`）を `GtaoPassController.dispose()` で補完解放した。
