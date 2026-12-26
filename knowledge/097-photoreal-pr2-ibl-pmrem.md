---
title: フォトリアル化 PR2 IBL（スカイ→PMREM ベイク・時間帯×天候 intensity・主要 PBR マテリアル調整）
status: active
tags:
  - architecture
  - graphics
  - vehicle
  - testing
trust_signals:
  verified_date: 2026-12-26
  author: antigravity
  verification: "just format-code / just verify-all (check-actions, check-knowledge, check-types, lint-code, vitest 全スイート, build-app)"
---

# フォトリアル化 PR2 IBL（スカイ→PMREM ベイク）

## 概要
外部 HDRI を用いず、既存の [`AtmosphericSky`](../apps/web/src/shaders/skyShader.ts)（レイリー／ミー散乱・太陽・月・星空・[`CLOUD_SHADER_GLSL`](../apps/web/src/shaders/cloudShader.ts) 3D ボリュメトリック雲）をそのまま小さな専用シーンに描いて `PMREMGenerator.fromScene()` でベイクし、`scene.environment` へ接続する IBL 基盤 [`SkyEnvironmentIbl`](../apps/web/src/shaders/skyEnvironmentIbl.ts) を実装した。

## 1. スカイ→PMREM ベイク方式と再ベイク条件
- **専用ベイクシーンの構成**:
  - 原点 `(0, 0, 0)` に配置した半径 `24m` の専用 `AtmosphericSky` へ、メインシーンの `weatherSystem.sky` の全ユニフォームを `syncUniformsFrom()` で同期する。
  - **Why not `AtmosphericSky` 単体でベイクしないか**: `AtmosphericSky` は `rayDir.y < 0` で `elevation = clamp(rayDir.y, 0.0, 1.0) = 0.0` となり下半球全体が明るい地平線色で塗りつぶされる。そのままベイクすると車体下半分や窓ガラス下向き反射が白けて接地感が失われるため、専用シーン内に `SkyIblGroundBounceDome`（上半球 `y >= 0.04` は `discard`、下半球のみ `weatherSystem.getGroundBounceColorHex()`・地平線色・沿岸海面グレアへ滑らかにブレンド）を重ねた。
- **再ベイクのタイミングと VRAM 管理**:
  - 毎フレームの描画ループからは一切呼ばず、`RenderPipeline.syncEnvironment()` 経由で環境・品質・沿岸モード切替時にのみ `computeStateKey()` を評価する。
  - キー（時間帯・天候・沿岸/都市・品質プリセット・空色/太陽方向/雲量・密度・地面色）が変化したときのみ `PMREMGenerator.fromScene(bakeScene, preset.iblSigma, 0.1, 100)` を実行し、`scene.environment = nextTarget.texture` 差し替え直後に**旧 `WebGLRenderTarget` を確実に `dispose()`** する（従来の `iblCache` Map 無制限保持を廃止し VRAM を PMREM 1 枚分に固定）。
  - 曇天・雨天時は 3D ボリュメトリック雲ユニフォームを含めたままベイクするため、車体・窓ガラスの反射も曇天に合わせて自然に拡散する。
- **品質プリセット連動（[`graphicsQuality.ts`](../apps/web/src/core/graphicsQuality.ts)）**:
  - `iblCloudMarchSteps` (`high: 8`, `medium: 5`, `low: 3`)、`iblCloudSunSteps` (`high: 1`, `medium: 0`, `low: 0`)、`iblSigma` (`high: 0.015`, `medium: 0.02`, `low: 0.025`) で切替時のベイクコストを制御する。`cloudShader.ts` 側の光学厚み補正により少ステップでも雲の不透明度を維持できる。
- **構造化ログ**: ベイク実行ごとに `logger.info("environment", "ibl.pmrem.baked", ...)` で所要時間・雲ステップ数・旧ターゲット破棄有無を記録する。

## 2. `scene.environmentIntensity` テーブルの SSOT 化（[`weatherSystem.ts`](../apps/web/src/weather/weatherSystem.ts)）
従来は `weatherSystem.ts` と `renderPipeline.ts` で異なる値が二重管理され上書きし合っていたため、`TIME_WEATHER_ENVIRONMENT_INTENSITY_TABLE` / `COASTAL_TIME_WEATHER_ENVIRONMENT_INTENSITY_TABLE` / `getEnvironmentIntensityForEnvironment()` へ一本化した。

| 時間帯 | 都市部 (`clear` / `cloudy` / `rain`) | 沿岸部 (`clear` / `cloudy` / `rain`) |
| :--- | :---: | :---: |
| `morning` | `0.85` / `0.72` / `0.62` | `0.92` / `0.78` / `0.66` |
| `day` | `1.00` / `0.85` / `0.72` | `1.05` / `0.88` / `0.74` |
| `sunset` | `0.78` / `0.66` / `0.56` | `0.86` / `0.72` / `0.60` |
| `night` | `0.22` / `0.18` / `0.15` | `0.34` / `0.28` / `0.24` |

## 3. 主要 PBR マテリアルの `envMapIntensity` 調整（項目 12 前半）
窓ガラスのマテリアル置換や夜間 emissive 刷新（PR8 スコープ）には触れず、既存 PBR マテリアルの `envMapIntensity` を IBL 前提で整理した。
- **自車（[`carModel.ts`](../apps/web/src/vehicle/carModel.ts)）**: 外装塗装 `1.45`、外装クローム `1.5`、ピアノブラック `1.25`、ホイール `1.3`、タイヤ `0.45`、車内木目 `0.45`、車内サテン `0.55`、車内本革・アルカンターラ `0.35`（GLB・プロシージャル統一）。
- **NPC 車両・鉄道（[`npcTrafficSystem.ts`](../apps/web/src/city/npcTrafficSystem.ts), [`urbanTransitSystem.ts`](../apps/web/src/city/urbanTransitSystem.ts), 沿岸車両）**: 窓ガラス `1.55〜1.65`、車体 `1.15〜1.35`、タイヤ/樹脂/台車 `0.45`。
- **建築・窓ガラス（[`tokyoStationMap.ts`](../apps/web/src/city/tokyoStationMap.ts), [`shibuyaProceduralLandmarks.ts`](../apps/web/src/city/shibuyaProceduralLandmarks.ts), [`shibuyaTextureManager.ts`](../apps/web/src/textures/shibuyaTextureManager.ts), [`plateau3dTilesStreamer.ts`](../apps/web/src/openData/plateau3dTilesStreamer.ts)）**: ガラスカーテンウォール `1.55`、連窓 `1.35`、路面店舗・無テクスチャ PLATEAU 窓ファサード `1.3〜1.35`、PLATEAU LOD2 窓ファサード `1.45` に対し、石材・赤レンガ・屋上・地表面は `0.35〜0.55` に抑えてガラスとの質感対比を明確化した。
