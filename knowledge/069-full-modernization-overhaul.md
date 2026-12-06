---
title: 全面モダン化リファクタリング（Phase 0〜3: 品質・単一GIS座標系・描画/物理/GLB最適化・テスト＆OKF基盤刷新）
status: active
tags:
  - architecture
  - graphics
  - physics
  - open-data
  - roads
  - shibuya
  - plateau-lod
  - vehicle
  - streaming
  - blender
  - audio
  - input
  - ui
  - ci-cd
  - testing
trust_signals:
  verified_date: 2026-12-05
  author: qa-verifier
  verification_method: just verify-all + Headless Chrome WebGL2 E2E スモーク検証 + OKF lint
  test_command: just verify-all
  verification_status: verified
---

# 全面モダン化リファクタリング（Phase 0〜3）

## 1. 概要と背景

旧世代 AI モデルによる長期の逐次機能追加で蓄積した構造的負債（God File 化、座標系分断・南北反転、DOM XSS、GPU/VRAM リーク、シェーダー計算重複、未圧縮 GLB、重量級テスト、OKF ドキュメント肥大化）を、5 名の並列エージェントによる全面監査および Phase 0〜3 の段階的リファクタリングで根本解消した。

## 2. 主要な設計判断と実施内容

### 2.1 セキュリティ・ビルド・CI/CD・Core 構造改革
- **DOM XSS 対策**: `apps/web/src/assets/assetManagerUI.ts` の `innerHTML` テンプレートに `escapeHtml()` を全面適用。
- **ビルド高速化 & チャンク分割**: 逆効果だった `tsdown` 二重 minify（`scripts/minify.ts`）を廃止し、`apps/web/vite.config.ts` に `spaFallbackRoutesPlugin()` と `manualChunks`（`vendor-three`, `vendor-rapier`, `vendor-react`, `vendor-schema`, `assetManagerUI` 遅延チャンク）を導入。
- **Core 解体 & ライフサイクル完備**:
  - `apps/web/src/core/appStore.ts`（Zod 検証付き URL クエリパーサ + 型付きリアクティブストア）、`apps/web/src/core/streetReader.ts`（1パス GIS テレメトリ）、`apps/web/src/core/debugBridge.ts`（DEV / `?debug=1` 限定公開）を抽出。
  - `apps/web/src/main.ts` を **2,812行 → 2,155行（-657行 / -23.4%）** へ削減し、`pagehide`/`beforeunload` で全サブシステムの `dispose()` を実行するクリーンアップ経路を完備。
  - `apps/web/src/core/logger.ts` を `traceStack` による非同期スパン分離＋固定長リングバッファへ刷新し、テスト環境では既定でコンソール出力を抑止。
- **PR CI & サプライチェーン強化**: `.github/workflows/ci.yml`（全アクション SHA pin）、ルート `package.json` の `preinstall: npx only-allow pnpm`、OKF lint（`scripts/lint-knowledge.mjs`）を `justfile` / `lefthook.yml` / CI へ統合。

### 2.2 単一右手法線 GIS 座標系統一 & 都市・道路バッチ化
- **単一座標系 SSOT**: `apps/web/src/openData/geoCoords.ts` を新設し、渋谷ストリームアンカー（`35.65722°N, 139.70319°E` ↔ `(-750.0, 527.6)`）基準の分岐ゼロ線形変換（`+X = 東, -Z = 北`）へ統一。
  - 旧境界 `x = -345` の 5,394.7m ワープを **0.0182m** へ根絶し、お台場・スカイツリー等の東側南北反転を完全修正。全 10 ランドマーク往復誤差 **< 1mm**。
- **`tokyoStationMap.ts` 分割 & `InstancedMesh` バッチ化**:
  - 渋谷プロシージャル建築群を `apps/web/src/city/shibuyaProceduralLandmarks.ts` へ抽出し、`tokyoStationMap.ts` を **12,488行 → 8,817行（-3,671行 / -29.4%）** へ削減。
  - コアエリア 4 系統道路インフラ（照明・防護・路面設備・ファニチャー）を `InstancedMesh` バッチ化し、共有テクスチャ保護付き `dispose()` を完備。

### 2.3 シェーダー・描画パイプライン・車両物理・Blender / GLB 最適化
- **統合 `RenderPipeline`**: `apps/web/src/shaders/renderPipeline.ts` を新設し、`DepthFogPass` 実行中の `scene.fog = null` 退避による二重フォグ根絶、最終出力パスのみの ACESFilmic + sRGB 適用、時間帯×天候 PMREM IBL キャッシュ・解放を統合。
- **シェーダー GPU 最適化**: `lensFlare.ts` の 26 深度フェッチを頂点シェーダー (`calculateVertexOcclusion`) へ移動、`depthFog.ts` ゼロ除算修正、`puddleShader.ts` / `treeShader.ts` の 3D テクスチャフェッチ削減、`skyShader.ts` 月面 FBM ガード、`windshield.ts` 接線空間法線修正、`weatherSystem.ts` シャドウテクセルスナップ。
- **車両物理 & `carModel.ts` 分割**: `physicsWorld.ts` に固定タイムステップ `stepFixed()` 導入、`vehicle.ts` の FPS 非依存ブレーキ/ステア＆純粋 `getState()` 化、`meshColliderBuilder.ts` に 2D 空間グリッド＋頂点 welding 導入。`carModel.ts` から `navigationDisplay.ts` / `instrumentCluster.ts` / `mirrorRenderer.ts` を分離。
- **Blender 共通化 & GLB Draco 一括圧縮**: `blender/scripts/common/` へ共通処理を集約し個人パス直書きを撤廃。`blender/scripts/optimize_glb_assets.py` で未圧縮 5 GLB を **15.76 MB → 4.61 MB（-70.8% / -11.15 MB）** へ削減し、全ローダーを共有 `DRACOLoader` 付き `apps/web/src/assets/gltfLoaderFactory.ts` へ統一。

### 2.4 テスト高速化・カバレッジ拡充・OKF ナレッジ基盤刷新
- `apps/web/src/tests/testHelpers.ts` を導入し、重量級テスト 6 本の `TokyoStationMap` 重複生成（28回 → 7回）を `beforeAll` 共有へ集約、stdout JSON ログ垂れ流し（2,118行 / 815KB）を **0行** へ抑止。
- 新設モジュール・未カバー領域の単体テスト（`graphicsQuality.test.ts`, `geoCoords.test.ts`, `appStore.test.ts`, `renderPipeline.test.ts`）を追加し、`lensFlare.test.ts` を頂点シェーダー検証へ強化。
- `knowledge/` 68 本の frontmatter を `status`（`active` / `superseded`）＋ `trust_signals` へ統一し、`knowledge/tags.yml` を 7 → 15 タグへ拡充、外部依存ゼロの `scripts/lint-knowledge.mjs` を構築。

## 3. Before / After 定量検証結果（Trust Signals）

| 指標 | 刷新前 (Before) | 刷新後 (After) | 改善効果 |
|---|---:|---:|---|
| 本番ビルド時間 (`pnpm -r build`) | 6.40s | **0.84s (836ms)** | **7.65倍高速化** |
| メイン JS バンドル (`index-*.js`) | 6,422.91 kB (gzip 2,250.42 kB) | **1,242.30 kB (gzip 357.35 kB)** | **-80.7% (gzip -84.1%)** |
| `index.html` サイズ | 72.42 kB | **43.53 kB** (+ CSS 29.28 kB 分離) | インライン肥大解消 |
| 対象 5 GLB アセット容量 | 15.76 MB | **4.61 MB** | **-70.8% (-11.15 MB)** |
| 単体テスト件数 | 30 files / 243 tests | **34 files / 256 tests** | +4 files / +13 tests 全 PASS |
| テスト実行時 stdout JSON ログ | 2,118 行 (815 KB) | **0 行 (0 KB)** | ノイズ 100% 削減 |
| `buildingTexture.test.ts` 実行時間 | 32,953 ms | **7,531 ms** | **4.38倍高速化** |
| `openWorldStreaming.test.ts` 実行時間 | 32,584 ms | **7,257 ms** | **4.49倍高速化** |
| `x = -345` 座標境界ジャンプ誤差 | 5,394.7 m | **0.0182 m** | 境界ワープ根絶 |
| `main.ts` / `tokyoStationMap.ts` 行数 | 2,812 L / 12,488 L | **2,155 L / 8,817 L** | -23.4% / -29.4% |
| 実ブラウザ WebGL2 E2E スモーク | 未実施 | **PASS (`pageerror` 0 / `console.error` 0)** | Headless Chrome 実測済 |
| OKF ナレッジ検証 (`just check-knowledge`) | 未整備（リンク切れ・スキーマ分裂） | **69 docs verified / 0 errors** | CI・lefthook 自動ゲート化 |
