---
title: フォトリアル化 PR1 レンダラー土台（ACES露出テーブル・colorSpace監査・EffectComposer HalfFloat+MSAA+OutputPass）
status: active
tags:
  - architecture
  - graphics
  - testing
trust_signals:
  verified_date: 2026-12-26
  author: antigravity
  verification: "just format-code / just verify-all (check-actions, check-knowledge, check-types, lint-code, vitest 全スイート, build-app)"
---

# フォトリアル化 PR1 レンダラー土台

## 概要
後続の IBL・CSM・GTAO・路面質感・カラーグレーディングの受け皿となる物理ベース描画土台として、以下の 3 領域を整備した。

## 1. ACESFilmic トーンマッピング確定＋時間帯×天候 露出テーブルと補間
- `apps/web/src/main.ts` で `renderer.outputColorSpace = THREE.SRGBColorSpace` および `renderer.toneMapping = THREE.ACESFilmicToneMapping` を明示確定した（従来は `toneMapping` のみ ACES で `outputColorSpace` は既定値依存、露出は `1.1` 固定だった）。
- `apps/web/src/weather/weatherSystem.ts` に都市部 `TIME_WEATHER_EXPOSURE_TABLE` および沿岸部 `COASTAL_TIME_WEATHER_EXPOSURE_TABLE`（4時間帯 × 3天候）と `getExposureForEnvironment()` を追加した。
  - **都市部**: `morning (1.04 / 1.10 / 1.16)`, `day (0.95 / 1.04 / 1.12)`, `sunset (1.02 / 1.08 / 1.14)`, `night (1.18 / 1.22 / 1.26)`
  - **沿岸部**: `morning (0.98 / 1.04 / 1.10)`, `day (0.90 / 0.98 / 1.06)`, `sunset (0.96 / 1.02 / 1.08)`, `night (1.08 / 1.12 / 1.16)`
- 環境切替時は `targetExposure` のみを更新し、`WeatherSystem.update(dt, ...)` 内でフレームレート非依存の指数補間（`EXPOSURE_TRANSITION_SPEED = 3.0` [1/s]、約 0.75 秒で 90% 到達）により急変を防止する。初期起動および URL クエリ適用直後のみ `snapExposureToTarget()` で即時同期する。

## 2. テクスチャ `colorSpace` 監査と修正
リポジトリ全テクスチャ生成・読込箇所を監査し、以下 4 件の不整合・潜在バグを修正した。
1. `apps/web/src/city/enoshimaIslandBuilder.ts`: `EnoshimaIslandDemMesh` のトライプラナー地形シェーダーが `SRGBColorSpace` テクスチャ（WebGL2 `GL_SRGB8_ALPHA8` でハードウェア線形展開済み）に対して追加で `pow(..., vec3(2.2))` を掛けていた二重ガンマ展開バグを除去した。
2. `apps/web/src/textures/canvasTextureUtils.ts`: `configureSharpTexture()` が `options.srgb === false` 時に `THREE.NoColorSpace` を明示代入するよう修正し、normal/roughness/metalness/AO データマップの線形性を保証した。
3. `apps/web/src/textures/shibuyaTextureManager.ts`: 非ブラウザ（Node/テスト）フォールバックの `DataTexture` にも `THREE.SRGBColorSpace` を付与しブラウザ経路と一致させた。
4. `apps/web/src/textures/procedural3DTexture.ts` / `apps/web/src/textures/procedural3DTextureWorker.ts` / `apps/web/src/assets/assetManager.ts` / `apps/web/src/openData/plateau3dTilesStreamer.ts`: 全 `Data3DTexture` へ `THREE.NoColorSpace` を明示設定し、外部 PLATEAU 3D Tiles マテリアルでも `map`/`emissiveMap`=`SRGBColorSpace`、データマップ群=`NoColorSpace` を強制正規化した。

## 3. EffectComposer（HalfFloat＋WebGL2 MSAA＋OutputPass）と品質プリセット連動 AA
- `apps/web/src/shaders/renderPipeline.ts` を `EffectComposer` + Three.js 公式 `OutputPass` ベースへ移行した。
  - 3D シーン描画は `SceneDepthMsaaPass` が `HalfFloatType` + WebGL2 MSAA + `DepthTexture` の `sceneRenderTarget`（`depthFogPass.renderTarget`）へ行い、`EffectComposer` の ping-pong バッファ（`HalfFloatType`, `samples: 0`, `depthBuffer: false`）へ `DepthFog` → `LensFlare`（動的） → `MotionBlur`（動的） → `BloomLinear`（Linear HDR） → `OutputPass`（ACESFilmic + SRGBColorSpace） → `Fxaa`（任意・sRGB）の順序で接続する。
  - **Why not `EffectComposer` の ping-pong ターゲットへ直接 `DepthTexture` と `samples: 4` を乗せないか**: `DepthFog` / `LensFlare` / `MotionBlur` の 3 パスすべてがシーン深度テクスチャをサンプリングするため、ping-pong ターゲット側に `depthTexture` を持たせると 2 パス目以降で描画先 FBO とサンプル元 `tDepth` が衝突して WebGL2 フィードバックループが発生する。また、3D ジオメトリの MSAA 解決後にフルスクリーンクアッドへ MSAA を掛けても視覚効果ゼロで帯域・VRAM を 4 倍消費するため、Three.js 本体の設計と同様にシーンターゲットと ping-pong ターゲットを分離した。
  - 従来の `BloomFxaaPass` 内カスタム Narkowicz ACES ではなく Three.js 公式 `OutputPass`（Stephen Hill ACES 行列変換＋`sRGBTransferOETF`）へ統一したことで、タイトル画面・Low 直接描画とポストプロセス有効時のトーンカーブ不一致も解消された。
- `apps/web/src/core/graphicsQuality.ts` に `msaaSamples` / `postProcessFxaa` を追加した。
  - `high`: `msaaSamples: 4`, `postProcessFxaa: false`（4x MSAA で幾何エッジを滑らかに保ちつつ、道路青看板文字の FXAA 滲みと 1 フルスクリーンパスを削減。WebGL1 等で実効 `samples === 0` の場合のみ自動 FXAA フォールバック）。
  - `medium`: `msaaSamples: 2`, `postProcessFxaa: true`（低 `renderScale: 0.65` のスペキュラ・テクスチャジャギーを補完）。
  - `low`: `msaaSamples: 0`, `postProcessFxaa: false`（最軽量）。
- `apps/web/src/shaders/bloomFxaaPass.ts` に `renderLinearComposite()` / `renderFxaa()` を追加し、`OutputPass` 後の `.a = 1.0` テクスチャでも正確にエッジ検出できるよう `uUsePackedLumaAlpha` 切替と sRGB 空間ボディカムフィルムグレイン維持を両立した。
