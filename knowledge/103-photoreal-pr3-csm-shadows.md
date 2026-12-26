---
title: フォトリアル化 PR3 CSM シャドウ（Cascaded Shadow Maps・カスケード別バイアス・カスタムシェーダー分離）
status: active
tags:
  - architecture
  - graphics
  - testing
trust_signals:
  verified_date: 2026-12-27
  author: antigravity
  verification: "just format-code / just verify-all (check-actions, check-knowledge, check-types, lint-code, vitest 全スイート, build-app)"
---

# フォトリアル化 PR3 CSM シャドウ（Cascaded Shadow Maps）

## 1. 導入前の現行シャドウ設定監査結果
実装前に現行の太陽光・シャドウ構成（`apps/web/src/weather/weatherSystem.ts`, `apps/web/src/core/graphicsQuality.ts`, `apps/web/src/main.ts`）を監査し、事前推定との差分を含めて以下を確認した。

- **単一 `DirectionalLight` 構成**: `WeatherSystem.dirLight` 1 灯のみで太陽・月光シャドウを描画（沿岸補助光 `seaBounceLight` / `skyFillLight` および自車ヘッドライト `SpotLight` 2 灯はすべて `castShadow = false`）。
- **シャドウカメラ範囲**: 車両位置追従＋テクセル量子化スナップ付きの `OrthographicCamera` で `±80m`（160m 四方、沿岸プリセットのみ `±75m` = 150m 四方）、`near = 10`、`far = 600`。80m 以遠は建物の影が完全に消滅していた。
- **解像度・種別（品質プリセット連動）**:
  - `high`: `shadowsEnabled: true`, `THREE.PCFShadowMap`, `2048×2048`（1 texel ≈ 7.8cm / 160m）
  - `medium`: `shadowsEnabled: true`, `THREE.PCFShadowMap`, `1024×1024`（1 texel ≈ 15.6cm / 160m）
  - `low`: `shadowsEnabled: false`, `THREE.BasicShadowMap`, `512×512`
  - **推定との差異**: Three.js r187 では `PCFSoftShadowMap` が削除済み（指定時は警告の上 `PCFShadowMap` へ自動フォールバック）であり、現行 `graphicsQuality.ts` も既に `THREE.PCFShadowMap` に移行済みだった。
- **バイアスと更新頻度**: 都市部 `bias = -0.00035` / `normalBias = 0.035` / `radius = 2.4`、沿岸部 `bias = -0.00025` / `normalBias = 0.028` / `radius = 2.0`。`renderer.shadowMap.autoUpdate = false` とし、通常ループでは 8 フレームに 1 回（負荷逼迫時はスキップ）のみ `needsUpdate = true` としていた。

## 2. CSM アーキテクチャとパラメータ設計
`three/addons/csm/CSM.js` をラップする [`CsmSunController`](../apps/web/src/shaders/csmSun.ts) を新設し、[`RenderPipeline`](../apps/web/src/shaders/renderPipeline.ts)・[`WeatherSystem`](../apps/web/src/weather/weatherSystem.ts)・[`graphicsQuality.ts`](../apps/web/src/core/graphicsQuality.ts)・[`main.ts`](../apps/web/src/main.ts) へ統合した。

### 2.1 品質プリセット別の CSM 構成
| プリセット | `csmEnabled` | `cascades` | `mode` | `maxFar` | `shadowMapSize` | 備考 |
| :--- | :---: | :---: | :---: | :---: | :---: | :--- |
| `high` | `true` | `4` | `practical` | `480m` | `2048×2048` | Cascade 0 (`0.1–60.4m`) ≈ `5.3cm/texel`、遠景 480m まで影維持 |
| `medium` | `true` | `3` | `practical` | `400m` | `1024×1024` | ピクセル総数 High 比 81% 減・シャドウパス 25% 減 |
| `low` | `false` | `0` | — | — | `512` (未使用) | `shadowsEnabled = false` の単一 `dirLight` へフォールバック |

- **シャドウカメラ深度**: `lightNear = 1`, `lightFar = 1400`, `lightMargin = 240`（高さ 230m 級の渋谷・丸の内高層ビルと仰角 8.5° の沿岸夕暮れでも影キャスターをクリップしない余裕を確保しつつ、公式既定 `2000` よりタイトにして 24bit 深度分解能を向上）。
- **Why not `fade: true` を使わないか**: Three.js r187 の `CSMShader.js` は `CSM_FADE` 有効時、先頭カスケード前半 (`linearDepth < cascadeCenter`) で `closestEdge = cascade.x = 0.0` → `margin = 0.0` となり `dist / margin` のゼロ除算が生じる上、境界帯で `getShadow` と `RE_Direct` を二重実行するため `fade: false` を採用した。

### 2.2 カスケード別 bias / normalBias / radius
1 テクセルのワールド寸法に比例してカスケードごとに段階的に増加させることで、近景のタイヤ接地・縁石・標識ポールの影浮き（ピーターパン現象）と遠景ビルのシャドウアクネを両立防止した。沿岸プリセット有効時は急斜面・踏切バーの浮き防止のため `bias` / `normalBias` を `0.82` 倍、`radius` を `0.85` 倍へ引き締める。

| プリセット | Cascade 0 | Cascade 1 | Cascade 2 | Cascade 3 |
| :--- | :--- | :--- | :--- | :--- |
| `high` (都市) | `bias -0.00004` / `nBias 0.024` / `r 1.6` | `-0.00012` / `0.06` / `2.0` | `-0.00028` / `0.13` / `2.2` | `-0.00055` / `0.28` / `2.5` |
| `medium` (都市) | `bias -0.00008` / `nBias 0.045` / `r 1.6` | `-0.00024` / `0.12` / `2.0` | `-0.00055` / `0.30` / `2.4` | — |

## 3. カスタムシェーダー分離・非破壊チェイン・定番事故の防止
- **PCFSoftShadowMap / VSMShadowMap 併用防止**: `resolveCsmSafeShadowMapType()` により CSM 有効時は `PCFSoftShadowMap` / `VSMShadowMap` を確実に `THREE.PCFShadowMap` へ正規化する。
- **対象／対象外マテリアルの厳密分離**:
  - **対象**: Three.js `lights_fragment_begin` を通る組み込みライティングマテリアル（`MeshStandardMaterial`, `MeshPhysicalMaterial`, `MeshLambertMaterial`, `MeshPhongMaterial`, `MeshToonMaterial` および `JapaneseRoadMaterial`, `PuddleMaterial`, `WaterSurfaceMaterial`, `GinkgoFoliageMaterial` 等の全サブクラス）。`receiveShadow === false` の PBR マテリアルも 3〜4 本の CSM 太陽光の重複加算（白飛び）を防ぐため `USE_CSM` を付与する（`receiveShadow = false` により影サンプリング自体はスキップされ太陽光は 1 倍で受光される）。
  - **対象外**: カスタム `ShaderMaterial` / `RawShaderMaterial`（空 `AtmosphericSky`・雲 `VolumetricCloudDome`・相模湾海面 `EnoshimaOceanMaterial`・雨粒/スプラッシュ・車窓/フロントガラス・ミラー・ヘッドライトビームコーン・ポストプロセス各パス）および非ライティングマテリアル（`MeshBasicMaterial`, `LineBasicMaterial` 等）。
- **既存 `onBeforeCompile` / `customProgramCacheKey` の非破壊チェインと世代管理**:
  - `CSM.setupMaterial()` は既存 `onBeforeCompile` を上書き破壊し、`CSM.dispose()` は `delete material.onBeforeCompile` と `shadow.map` リークを引き起こすため、`CsmSunController` が元のコールバックとキャッシュキーを退避してチェイン実行・完全復元する。
  - Three.js `WebGLRenderer.initMaterial()` は `materialProperties.programs` のキャッシュヒット時に `onBeforeCompile` をスキップする仕様のため、全マテリアル共通の uniform コンテナ共有＋再構成ごとの世代キー（`|csm:<cascades>:e<epoch>`）で `High ↔ Medium ↔ Low ↔ High` 往復時の uniform 欠損を構造的に根絶した。
- **単一 `dirLight` の排他退避とフレーム同期**:
  - CSM 有効中は `WeatherSystem.setExternalSunShadowActive(true)` で単一 `dirLight` をシーンから外し、二重照射および `shaderPrebuilder.ts` 第 2 パスでの不要混入を防止する。
  - メインループではミラー描画後に `csm.update()` と `renderer.shadowMap.needsUpdate = true` を必ず同一フレームでペア実行し（負荷逼迫時は 2 フレームに 1 回へペア間引き）、カスケード行列とシャドウマップ深度の食い違いによる影の泳ぎを防止した。
  - `RenderPipeline.render()` 冒頭の `syncVisibleMaterials(scene)` により、非同期 GLB ロード・チャンクストリーミング・PLATEAU 3D Tiles で後から追加された対象マテリアルも 1 フレームの遅延なく CSM 対応化する。
