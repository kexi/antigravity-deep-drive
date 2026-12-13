---
title: 全テクスチャ実写刷新・2Kベクター標識化・2xスーパーサンプリング＆HiDPI鮮明化オーバーホール
status: active
tags:
  - graphics
  - shibuya
  - plateau-lod
  - roads
  - testing
trust_signals:
  verified_date: 2026-12-13
  author: antigravity
  verification:
    - "just format-code && just verify-all (Vitest 全292件・oxlint・tsc --noEmit・OKF lint 通過)"
    - "scripts/build_photoreal_textures.py 実行＆全出力テクスチャ・発光マスク・2K看板の目視確認"
    - "Playwright WebGL2 実機レンダリング検証（渋谷昼/夜・東京駅丸の内・道路青看板・ビルボード）"
---

# 全テクスチャ実写刷新・2Kベクター標識化・2xスーパーサンプリング＆HiDPI鮮明化オーバーホール

## 1. 背景・原因分析（なぜ看板や建物がぼやけて見えていたか）

ユーザー指摘（「看板とかにブラーかかっている？」「テクスチャ全部書き直し」）に対する実測調査により、停止中（0 km/h）でも看板・ビル外壁が滲む 4 つの複合原因を特定した。

1. **ポストプロセス解像度の物理ピクセル欠落＆60Hz 環境で二度と復帰しない動的縮小バグ（最大原因）**:
   - `main.ts` で `RenderPipeline` に CSS ピクセル（`window.innerWidth × window.innerHeight`）をそのまま渡し、さらに `high` 品質でも `renderScale: 0.85` としていたため、Retina（DPR=2）環境で実質 2 倍超のダウンサンプリング→拡大補間が発生していた。
   - さらに `main.ts` の動的解像度ガバナーが、起動直後の GLB 読込スパイク（`> 34ms`）で `adaptivePixelRatioScale` を `0.65` まで引き下げた後、復帰条件が `smoothedFrameMs < 16.0ms`（60Hz VSync = `16.67ms` では永久に未到達）だったため、実画面が恒久的に 0.65 倍解像度（1280×720 → 832×468）へ張り付いて看板文字がぼやけていた。回復条件を `< 22.0ms`、降格しきい値を `> 45.0ms`、下限を `0.85`、初期猶予 `240` フレームへ修正した。
2. **FXAA スパン過大＆過大 SpotLight/Bloom による看板白飛び滲み**:
   - `BloomFxaaPass` の FXAA 最大スパンが `±8.0px`・エッジしきい値が `0.0312` と緩く、日本語標識の細い漢字ストロークを斜めジャギーと誤認して横方向に滲ませていた。
   - `RenderPipeline.syncWithWeather` の Bloom しきい値が夜間 `0.68`・夕暮れ `0.92`（knee `0.32〜0.42`）と 1.0 未満だったため、看板の白文字やメーターまで Bloom に乗っていた。全時間帯で `bloomThreshold >= 1.05`（`night: 1.05`, `sunset: 1.12`, `day: 1.20`）・`bloomKnee <= 0.24` へ引き締めた。
   - さらに `roadSigns.ts` の大型青看板上部外照灯 `OverheadSignSpotLight` が距離 0.62m に対し `intensity = 22.0` × 2灯と過大で、青看板の白文字が HDR Bloom しきい値を大幅に超過して白飛び・滲みハローを起こしていた。`intensity = 2.6`（`decay = 1.6`, `emissiveIntensity = 0.14`）および渋谷大型看板類の `nightIntensity <= 1.05` へ適正化し解消した。
3. **ランタイム `CanvasTexture` の 1x 低解像度＆異方性フィルタリング欠落 (`anisotropy = 1`)**:
   - `roadSigns.ts` 全16種の道路青看板・規制標識・交差点名標識、`signalMaterials.ts` の交差点名プレート、`urbanStreetscapeSystem.ts` の POI 袖看板（旧 `128×384px/枚`・`anisotropy = 4`）、`shibuyaProceduralLandmarks.ts` のセンター街アーチ（`shadowBlur = 10`）・JR ガード標識、さらに `Plateau3DTilesStreamer` がストリーム読込する実測 `.b3dm` 建物テクスチャに異方性フィルタリング 16x が設定されていなかった。
4. **静的建物・看板テクスチャの品質劣化と GLB 旧埋め込み優先**:
   - `plateau_lod0_*` / `lod1_*` / `lod2_*` や `shibuya_billboards.jpg`（AI 生成による `"SHIEUYA"`, `"M!IC"`, `"MUKYC"` 等の文字崩れ）、`shibuya_109.jpg` 等が平板・文字崩れ状態だったうえ、`tokyoStationMap.ts` の `if (!stdMat.map)` 分岐により `shibuya_stream.glb` 内部の旧埋め込み画像が外部の刷新テクスチャより優先されていた。

---

## 2. 実装した全面刷新（4 本柱）

### 2.1 HiDPI ポストプロセス鮮明化と FXAA/Bloom 適正化
- [`apps/web/src/core/graphicsQuality.ts`](../apps/web/src/core/graphicsQuality.ts): `high` プリセットを `renderScale: 1.0`・`maxPixelRatio: 1.5` へ引き上げ（`medium` は互換性と描画負荷バランス維持のため `renderScale: 0.65` 維持）。
- [`apps/web/src/main.ts`](../apps/web/src/main.ts): 初期化・品質切替・リサイズの全3箇所で `RenderPipeline` へ `window.innerWidth * effectivePixelRatio` の物理ピクセル寸法を供給。
- [`apps/web/src/shaders/bloomFxaaPass.ts`](../apps/web/src/shaders/bloomFxaaPass.ts): FXAA のエッジしきい値を `max(0.0625, lumaMax * 0.125)` へ引き締め、最大探索スパンを `±4.0px` へ短縮。Bloom しきい値を `1.08`（`knee: 0.3`）へ調整し、白文字看板のハレーション滲みを抑止。

### 2.2 静的建築・屋上・夜間窓発光マスク・2K ベクター看板の全面再生成
- [`scripts/build_photoreal_textures.py`](../scripts/build_photoreal_textures.py)（PEP 723 / `uv run --script` / `pillow` + `numpy`）を新設し、以下の静的テクスチャ群をすべて刷新:
  - **PLATEAU LOD0 (1024px) / LOD1 (512px) / LOD2 (256〜512px)**: 正射影フォトリアル建築ファサード（ガラスカーテンウォール・御影石オフィス・二丁掛タイル雑居ビル・1F 石造コロネード路面店舗）＋屋上防水コンクリート設備面・スレート瓦切妻屋根（1024px 化）。
  - **ピクセル厳密整合・夜間窓専用発光マスク (`*_emissive.jpg`)**: 各ファサードの 4×4 / 4×2 窓開口座標とサッシ暗部ゲートから石材・タイル・マリオンへの光漏れゼロの夜間室内発光マスクを生成。
  - **渋谷ランドマーク外装**: `shibuya_commercial_facade.jpg`・`shibuya_dogenzaka_commercial.jpg`・`shibuya_109.jpg`（下部 `v=[0..0.165]` の 1F ガラスロビー帯と厳密整合）をフォトリアル正射影へ刷新。
  - **2K ベクター日本語看板・LED ビジョン**: `shibuya_shutoko_sign.jpg`（4096×2048 の 2x スーパーサンプリング → 2048×1024、ヒラギノ角ゴシック W8・首都高3号渋谷線／出口303）・`shibuya_billboards.jpg`（2048×2048、全7面の渋谷スクランブル大型 LED ビジョン、文字崩れゼロ＆自動文字幅フィット）。
- [`apps/web/src/textures/shibuyaTextureManager.ts`](../apps/web/src/textures/shibuyaTextureManager.ts): `high` 品質の異方性フィルタリングを `16x`（`medium`: `8x`、`low`: `1x`）へ引き上げ。
- [`apps/web/src/city/tokyoStationMap.ts`](../apps/web/src/city/tokyoStationMap.ts): `assignSharedGlbMap()` を導入し、`shibuya_stream.glb` の旧埋め込みテクスチャを破棄しつつ最新の共有 AF16 テクスチャへ無条件で差し替える構成へ変更。

### 2.3 全ランタイム `CanvasTexture` の 2x スーパーサンプリング＆AF16 統一
- [`apps/web/src/textures/canvasTextureUtils.ts`](../apps/web/src/textures/canvasTextureUtils.ts) を新設（`SHARP_JP_FONT_FAMILY`・`createHiResCanvas2D`・`configureSharpTexture`）。
- 全道路標識（[`roadSigns.ts`](../apps/web/src/roads/roadSigns.ts) 全16種＋3D再帰反射ノイズの過度な法線バンプ低減、`roadSignSystem.ts`）、信号機交差点名プレート＆LED レンズ（[`signalMaterials.ts`](../apps/web/src/roads/signals/signalMaterials.ts)）、POI 縦書き袖看板アトラス（[`urbanStreetscapeSystem.ts`](../apps/web/src/city/urbanStreetscapeSystem.ts): 1920×1536・縦書き長音符回転対応）、渋谷センター街アーチ・バナー・JR ガード標識・バス停（[`shibuyaProceduralLandmarks.ts`](../apps/web/src/city/shibuyaProceduralLandmarks.ts)）、街区ファニチャー・マンホール/変圧器・カーブミラー・路面標示文字・集水桝グレーチング・車載ナビ/メーター、および `Plateau3DTilesStreamer` / `GsiAerialGroundSystem` の全テクスチャへ 2x 高精細描画と `anisotropy = 16` を展開。

---

## 3. 検証結果（Trust Signals）
- `ruff check scripts/build_photoreal_textures.py` 合格（Pillow 非推奨警告ゼロ）。
- `apps/web/src/tests/buildingTexture.test.ts` に AF16・旧 GLB テクスチャ差し替え・`high` プリセット `renderScale: 1.0`・道路青看板 AF16 の自動リグレッション検証を追加。
- 全自動検証（`just verify-all`）および Playwright WebGL2 実機レンダリング（渋谷昼・渋谷夜・東京駅丸の内）で文字の視認性と建物外壁・夜間窓発光の鮮明化を確認済み。
