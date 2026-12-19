---
title: シェーダー＆描画パイプライン包括最適化（ALU・3D帯域・パスバイパス・プログラム統合）
status: active
tags:
  - graphics
  - roads
  - architecture
  - testing
trust_signals:
  verified_date: 2026-12-19
  author: ai-agent
  verification: "just format-code / just check-actions / just check-knowledge / just check-types / just lint-code / vitest 14ファイル / just build-app / just build-pages / 実ブラウザ WebGL 検証"
---

# シェーダー＆描画パイプライン包括最適化

## 概要
視覚品質・物理表現を維持したまま、以下 5 軸で GLSL シェーダーとフルスクリーンポストプロセスパイプラインを包括最適化した。

1. **不要フルスクリーン HDR パスの動的バイパス＆全パスプリビルド**
   - [`lensFlare.ts`](../apps/web/src/shaders/lensFlare.ts): `isEffectivelyActive()` を追加し、無効・強度 0・太陽が背面/画面外時は頂点オクルージョンが常に 0 となるためパス自体をスキップする。`pow(negative, 2.0)` UB を自乗へ置換し、`streak` / `ghosts` / `halo` を強度条件でガードした。
   - [`motionBlur.ts`](../apps/web/src/shaders/motionBlur.ts): `isEffectivelyActive()` を追加し、`speedKmh <= 40`（`uStrength == 0`）時はパス自体をスキップする。フラグメント内でも `dot(stepVec, stepVec) < 1e-9` の前方注視領域で 18 テクスチャフェッチを回避し、車内マスク内の `tDiffuse` フェッチも省略した。
   - [`depthFog.ts`](../apps/web/src/shaders/depthFog.ts): `uInvViewProjectionMatrix` を CPU 側で 1 回事前乗算し、毎ピクセルの 4×4 行列積を 2 回 → 1 回へ半減した。高度積分項 `uFogExpCam` も CPU 事前計算し、`effectiveDist <= 0.0001` 早期リターン、`pow(x, 1.5)` → `x * sqrt(x)`、正規化済み `uSunDirection` の再利用を適用した。
   - [`bloomFxaaPass.ts`](../apps/web/src/shaders/bloomFxaaPass.ts): Composite パスでトーンマップ済み輝度を `.a` へパックする Luma-in-Alpha（`uPackLumaInAlpha`）を導入し、FXAA の 5 回分の `dot()` を削減した（画面出力アルファは `1.0` 固定）。画質に応じた `bloomBlurPasses`（`high`=2, `medium`=1）および `getPrebuildTargets()` を追加した。
   - [`renderPipeline.ts`](../apps/web/src/shaders/renderPipeline.ts) / [`main.ts`](../apps/web/src/main.ts): `DepthFogPass` の出力先を実際に有効な最初のパスへ直接ルーティングし、`/boost` プリビルド対象に `BloomFxaaPass` の 4 シェーダーを含めた（計 7 パス）。

2. **3D ボリュメトリック雲＆大気空のレイマーチング最適化**
   - [`cloudShader.ts`](../apps/web/src/shaders/cloudShader.ts): ループ不変量（風向・オフセット・侵食係数・密度係数・散乱係数）をホイストし、広域 2D ウェザーマップ `cloudFbm2D` を毎ステップ最大 42 回 → レイ始点/終点の 2 回補間（95% 削減）へ変更。太陽ライトマーチングにはベース 3D フェッチ 1 回のみの `sampleVolumetricCloudDensityCoarse` を導入した。さらに積雲を先に評価し、`cumulusAlpha >= 0.985`（雨天・曇天）で巻雲 2D FBM を完全スキップする。
   - [`skyShader.ts`](../apps/web/src/shaders/skyShader.ts): 太陽・月の高指数 `pow`（12 / 64 / 96 / 420）を角度ガード＋自乗連鎖へ置換し、全天の大半のピクセルで指数関数演算を回避した。

3. **路面・水たまり・水面の 3D 帯域削減・非三角関数ハッシュ・プログラム統合**
   - [`japaneseRoadMaterial.ts`](../apps/web/src/roads/japaneseRoadMaterial.ts): 2 プログラムを `japanese-road-mat-3d-unified-v7` へ統合。`roadHash2D` を Dave Hoskins 型 ALU ハッシュへ置換して 40km 座標系での `sin()` 精度バンディングを解消した。18 箇所の `pow(..., 2.0)` UB を `roadSq()` へ置換、直線道路での交差点専用 `exp` 計算スキップ、`roadPuddleFbm` 3/2 オクターブ化と 85m 距離 LOD、さらに `normal_fragment_maps` の `coarseRight`/`coarseForward` 削減で 3D テクスチャフェッチを 10 → 8 回へ削減し、深水部（`puddleCoreMask >= 0.96`）のマイクロバンプをスキップした。
   - [`puddleShader.ts`](../apps/web/src/shaders/puddleShader.ts): `puddle-planar-mirror-unified-v6` へ統合。ALU ハッシュ化、3/2 オクターブ化と 85m LOD、`evaluateSidewalkPaving` からの `outBrickHue` 返却による重複ハッシュ排除、自乗連鎖＋角度ガードを適用した。
   - [`waterShader.ts`](../apps/web/src/shaders/waterShader.ts): `metalnessmap_fragment` が `normal_fragment_maps` より先に実行される Three.js PBR 順序を利用し、`waterVol1.g`/`waterVol2.g` を再利用して `uWaterVolumeTex` 3D フェッチを 4 → 2 回へ半減。Gerstner 波の `sin(f)`/`cos(f)` も波ごとに 1 回へキャッシュした。

4. **ガラス・建築・標示・街路樹・雨粒シェーダー最適化**
   - [`windshield.ts`](../apps/web/src/shaders/windshield.ts): 定数ライト方向を正規化定数化し、晴天・払拭済みピクセル（`dropMask <= 0.001 && totalRidge <= 0.01`）で水滴屈折・コースティクス・ボケ・スペキュラ計算を早期バイパスした。
   - [`buildingInteriorShader.ts`](../apps/web/src/shaders/buildingInteriorShader.ts) / [`tokyoStationMap.ts`](../apps/web/src/city/tokyoStationMap.ts): 窓枠早期リターンをハッシュ前に移動、`glassLikelihood > 0.02` ガードを追加、`USE_MAP` 時の未使用 `propVolSample` 省略、`archVolMacro`/`archVolMicro` 距離制限、`archGlassMask` 再利用（roughness → metalness）、`interiorHash21` 再利用を適用（`arch_3d_tex_unified_v4` と `USE_MAP` 規約を維持）。
   - [`roadMarkings.ts`](../apps/web/src/roads/roadMarkings.ts): `road-marking-3d-unified-v4` へ統合し、重複 `length(viewDelta)` を除去。
   - [`treeShader.ts`](../apps/web/src/shaders/treeShader.ts): `canopyRadius`・`barkAngle` 再利用、`pow(..., 2.0)` UB 解消、`uSunDirection` 正規化省略、SSS/街灯/雨天ストリークの条件ガードを追加。
   - [`weatherSystem.ts`](../apps/web/src/weather/weatherSystem.ts): 雨粒・水しぶき頂点シェーダーで非表示・範囲外・車内侵入粒子をクリップ空間外（`vec4(2.0, 2.0, 2.0, 1.0)`）へ退避しオーバードローをゼロ化、ALU ハッシュ化と `pow(..., 2.0)` UB 解消を実施。

## Why not（採らなかった設計）
- **`lensFlare.ts` のデッドコード（`calculateOcclusion` 等）の完全削除**: 既存契約テスト [`lensFlare.test.ts`](../apps/web/src/tests/lensFlare.test.ts) が線形深度判定仕様の静的文字列を検査しているため、テスト契約を壊さずに CPU 動的スキップ＋頂点シェーダー評価で実行負荷を完全にゼロ化した。
- **`tokyoStationMap.ts` の `arch_3d_tex_unified_v4` / `roadProps.ts` のキャッシュキー変更**: 既存テストの完全一致契約を維持しつつ内部のフェッチ削減・再利用に絞った。
- **FXAA の `compositeTarget` 出力アルファの流用**: `.a` に輝度（Luma）をパックしたまま画面へ出力すると半透明化するため、FXAA 最終出力は常に `1.0` に固定した。
