---
title: フォトリアル化 PR7 グレーディング＋大気（時間帯別3D LUT・グレイン/ビネット最終パス・height fog空色連動拡張）
status: active
tags:
  - architecture
  - graphics
  - testing
trust_signals:
  verified_date: 2026-12-27
  author: antigravity
  verification: "Apple M2 Max (ANGLE Metal WebGL2) 実ブラウザ視覚検証（東京駅行幸通り・渋谷、朝/昼/夕/夜/雨）＋EXT_disjoint_timer_query_webgl2 計測 + just format-code / just verify-all"
---

# フォトリアル化 PR7 グレーディング＋大気

## 1. 実装前の現行ポストチェーン・フォグ・最終段エフェクト監査結果
実装前に [`apps/web/src/shaders/renderPipeline.ts`](../apps/web/src/shaders/renderPipeline.ts)、[`apps/web/src/shaders/depthFog.ts`](../apps/web/src/shaders/depthFog.ts)、[`apps/web/src/shaders/bloomFxaaPass.ts`](../apps/web/src/shaders/bloomFxaaPass.ts)、[`apps/web/src/shaders/skyShader.ts`](../apps/web/src/shaders/skyShader.ts)、[`apps/web/src/weather/weatherSystem.ts`](../apps/web/src/weather/weatherSystem.ts) を監査し、以下を確認した。

- **現行ポストチェーン順序（PR1 + PR4 反映済み）**:
  - `SceneDepthMsaaPass`（`HalfFloatType` + WebGL2 MSAA `4/2/0` + `DepthTexture`）→ `GtaoComposerPass`（Linear HDR・PR4）→ `DepthFogComposerPass` → `LensFlareComposerPass`（動的）→ `MotionBlurComposerPass`（動的）→ `BloomLinearComposerPass` → `OutputPass`（ACESFilmic + SRGBColorSpace）→ `PostOutputFxaaComposerPass`（Medium・WebGL1 フォールバック、および江ノ島ボディカム粒子ノイズ時のみ有効）。
- **監査で判明した推定との差分・既存課題**:
  1. **ビネット・グレインの分散配置**: ビネットは既に `BloomFxaaPass.compositeMaterial`（Linear HDR 段、OutputPass 前）に組み込まれており、ボディカム用グレインは `fxaaMaterial`（OutputPass 後）に相乗りしていた。そのまま最終パスを足すと二重ビネット・二重グレインになるため、`EffectComposer` 経路では `BloomFxaaPass` のビネット／ボディカム色収差・グレインを `0` 化し、新設の最終仕上げパス `FilmFinishPassController` へ一元集約した。
  2. **`PostOutputFxaaComposerPass.needsSwap = false`**: 従来は FXAA がチェーン最後尾だったため `needsSwap = false` でも破綻していなかったが、後段に LUT・最終仕上げパスを接続する構成では `Medium` プリセットで FXAA 出力が後続パスへ渡らなくなるため `needsSwap = true` へ是正した。
  3. **`depthFog.ts` の空色未連動・雨天高度減衰逆転・遠景 923m 打ち切りバグ**:
     - フォグ色は `skyShader.ts` のライブ `uHorizonColor` ではなく `weatherSystem.ts` 内の別定数 `base.fogColor` を参照しており（朝・夕・沿岸夕景で色ズレ）、天頂グラデーション連動と距離デサチュレーションが存在しなかった。
     - 雨天・曇天時に `heightFalloff` が `0.075` / `0.055` と晴天（`0.042`）より高く設定されていたため、地上付近だけ濃くビル中上層が不自然にクリアに浮いていた。
     - **実ブラウザ検証で発見・修正した重要バグ**: `depthFog.ts` の空スキップ閾値が旧 `camera.far = 600` 時代の名残で `depth >= 0.9999` のままになっており、現行メインカメラ（`near = 0.1 / far = 12000`）では `depth = 0.9999` がわずか **約 923m** に相当していた。そのため 1km〜5km 先の遠景ビル群（行幸通り奥の高層ビル群など）でフォグが完全に欠落し、雨天でも真っ黒な「貼り紙」シルエットとして浮き出ていた。スカイドームは `depthWrite: false`（背景クリア `1.0`、頂点 `z/w = 0.99999` でも `depth = 0.999995`）であるため閾値を **`depth >= 0.999994`**（`far = 12000` で約 7.2km まで対応）へ引き上げ、遠景貼り紙現象を完全解消した。

## 2. 時間帯別 3D LUT（`colorGradingLutPass.ts`）
- Three.js 公式 `three/addons/postprocessing/LUTPass.js` + `three/addons/loaders/LUTCubeLoader.js` ベースで [`apps/web/src/shaders/colorGradingLutPass.ts`](../apps/web/src/shaders/colorGradingLutPass.ts) を実装し、**`OutputPass` 後（ACESFilmic + sRGB 表示空間）**へ配置した。
- **生成方法**: 外部アセットを使わず、`evaluateTimeOfDayLutRgb()` で表示空間 sRGB の 32³ 格子点から Adobe `.cube` 形式テキスト（`LUT_3D_SIZE 32`, R 最速・G 中間・B 最遅）をプロシージャル生成し、`LUTCubeLoader.parse()` で `RGBA8` `Data3DTexture`（`LinearFilter`, `ClampToEdgeWrapping`, `NoColorSpace`、4種合計 512KB）を構築する。
- **時間帯別パラメータ方針（黒点 `0,0,0`・白点 `1,1,1` を厳密アンカー保持、単調増加 S 字）**:
  - `morning`: 朝の清涼感（`temperature: -0.014`, `tint: -0.006`, 寒色ブルーシャドウ `[-0.016, +0.002, +0.024]` + 淡い陽光ゴールドハイライト `[+0.022, +0.010, -0.014]`, `contrast: +0.08`, `midtoneLift: +0.014`）。
  - `day`: 実写ドキュメンタリー基準ニュートラル（`temperature: +0.004`, `contrast: +0.095`, 影に微弱な天空ブルー `[-0.008, +0.001, +0.012]`, `saturation: 0.97`, `vibrance: +0.03`）。白線・青看板の色忠実性を維持。
  - `sunset`: 一貫したゴールデンアワー暖色（`temperature: +0.042`, `contrast: +0.115`, ミッド〜ハイライトにアンバー暖色、シャドウに補色インディゴ `[-0.010, -0.005, +0.019]` でオレンジ潰れを防止）。
  - `night`: 東京ナイトシネマ青み（`temperature: -0.042`, `contrast: +0.105`, シャドウ〜中間調に深いブルー、ハイライトのみ暖色 `[+0.013, +0.005, -0.011]` でヘッドライト・街灯・窓明かりを際立たせる）。
- **クロスフェードと天候適応**: `WeatherSystem` の時間帯切替時に `LUT_CROSSFADE_DURATION_SEC = 0.85s` の GPU 2-LUT 補間（`lutFrom` → `lut`、`smoothstep(lutMix)`、途中反転時の `1 - progress` 連続遷移）を行う。定常状態 (`lutMix >= 0.999`) は均一分岐で 1px 1 サンプルへ自動収束する。曇天 (`0.88`)・雨天 (`0.82`) は `WEATHER_LUT_INTENSITY_SCALE` で強度を和らげ、雨の夕暮れ等での過剰な色転びを防止する。WebGL1 環境では `sampler3D` 非対応のため自動バイパスする。

## 3. グレイン／ビネット／微弱色収差 統合最終パス（`filmFinishPass.ts`）
- [`apps/web/src/shaders/filmFinishPass.ts`](../apps/web/src/shaders/filmFinishPass.ts) に Three.js `ShaderPass` 1 枚でグレイン・ビネット・周辺限定微弱色収差を統合し、ポストチェーン最後尾（`OutputPass` → `[Fxaa]` → `ColorGradingLut` → **`FilmFinish`**）へ配置した。FXAA より後ろに置くことで粒子ノイズの滲みを防ぎつつ、8bit sRGB 空・フォググラデーションのバンディング隠し効果を発揮する。
- **強度設計**:
  - **フィルムグレイン**: `0.030` (day) / `0.032` (morning) / `0.036` (sunset) / `0.044` (night)。2 タップ非三角関数 ALU ハッシュによる三角分布ゼロ平均ノイズ + 輝度応答マスク（中間調・暗部寄りに効かせ、高輝度白文字・空では減衰）。
  - **ビネット**: `0.09` (day) / `0.10` (morning) / `0.14` (sunset) / `0.18` (night)、広い減衰曲線 `smoothstep(0.24, 0.82, distSq)` でミラー・HUD 端の視認性を保護。
  - **色収差**: `High` のみ `0.00045〜0.0005` を `smoothstep(0.18, 0.72, distSq)` で画面最外周に限定適用（中央 60% は完全 0 で標識・計器を保護）。`Medium` では `0`（均一分岐で 1 サンプル高速経路）。
- **独立 ON/OFF とプリセット連動**: `RenderPipeline.setColorGradingEnabled()` / `setFilmFinishEnabled()` でレンズフレア・モーションブラーと独立制御可能。品質プリセットは `High`（全有効）/ `Medium`（LUT+グレイン+ビネット有効、色収差 OFF）/ `Low`（両方 OFF・直接描画バイパス維持）。

## 4. height fog 空色連動＋簡易 Aerial Perspective（`depthFog.ts` / `weatherSystem.ts`）
- [`apps/web/src/weather/weatherSystem.ts`](../apps/web/src/weather/weatherSystem.ts) に `TIME_WEATHER_HEIGHT_FOG_TABLE` / `COASTAL_TIME_WEATHER_HEIGHT_FOG_TABLE`（4時間帯×3天候）を SSOT 定義した。曇天・雨天では `density` を段階的に引き上げて視程を落とすと同時に `heightFalloff` を `0.020` / `0.014` へ下げ、高層ビル上層まで自然に雨霧へ溶け込む物理プロファイルへ刷新した。
- [`apps/web/src/shaders/depthFog.ts`](../apps/web/src/shaders/depthFog.ts) は `weatherSystem.getSkyHorizonColor()` / `getSkyZenithColor()`（`skyShader.ts` ライブユニフォーム）に直結し、`skyShader.ts` と同一のレイリー減衰 `pow(1.0 - elevation, 4.2)` で仰角方向へ空色をブレンドする。あわせて距離デサチュレーション（高輝度 HDR エミッシブ保護付き）を追加した。
- **WebGL2 における設計判断**: 本格的な Hillaire 方式 3D Aerial Perspective LUT は毎フレームの 3D レイマーチ生成に WebGPU / Compute Shader を前提とするため、WebGL2 の本リポジトリでは導入せず「空色連動 height fog + 距離デサチュレーション」の近似範囲に留める。

## 5. 実測 GPU コスト・検証結果（1920×1080 High プリセット）
- **測定環境**: Apple M2 Max / ANGLE Metal WebGL2 / `1920×1080`（`EXT_disjoint_timer_query_webgl2`・各 30 フレーム中央値）。
  - ベースライン（LUT OFF + FilmFinish OFF）: `composer.render()` GPU 中央値 **20.885 ms**（CPU 28.5 ms）
  - LUT ON のみ: **21.687 ms**（差分 **+0.80 ms**、単独 pass 最小 **0.21 ms**）
  - LUT ON + FilmFinish ON: **21.624 ms**（2パス合計差分 **+0.74 ms**、FilmFinish 単独 pass 最小 **0.32 ms**、CPU 28.4 ms）
  - Medium (`1248×702`): LUT 単独最小 **0.13 ms** / FilmFinish 単独最小 **0.24 ms**
  - rAF 実測フレーム間隔（1080p High）: PR7 OFF `33.4 ms (29.9 fps)` / PR7 ON `33.4 ms (29.9 fps)`（FPS 低下なし）
  - ドローコール差分: `DepthFogPass` **+0**、`ColorGradingLut` **+1** フルスクリーンクアッド、`FilmFinish` **+1** フルスクリーンクアッド（`Low` は合計 **+0**）。
- **視覚検証**: 東京駅行幸通り（朝・昼・夕・夜・昼雨・夕雨・夜雨、チェイス＆コックピット）および渋谷（昼・夕・夜、High・Medium）の実ブラウザスクリーンショットを目視確認し、過剰な色転び・バンディング・遠景貼り紙感・WebGL エラーがゼロであることを確認した。
