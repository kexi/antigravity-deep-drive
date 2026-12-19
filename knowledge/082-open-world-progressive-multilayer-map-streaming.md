---
title: オープンワールド型プログレッシブ起動＆3層マルチレイヤーマップストリーミング基盤
status: active
tags:
  - architecture
  - streaming
  - graphics
  - open-data
  - testing
trust_signals:
  verified_date: 2026-12-19
  author: antigravity-agent
  verification_method: vitest-typecheck-lint-prod-build-browser-smoke-check
---

# オープンワールド型プログレッシブ起動＆3層マルチレイヤーマップストリーミング基盤

## 背景・課題

大東京 86km² / 48 チャンク・全 6 エリア PLATEAU 2025・GSI ライブ空中写真・12 区 PLATEAU 3D Tiles 統合後、以下の 6 つの構造的ボトルネックにより「オープンワールドゲームらしい滑らかな読み込み」が阻害されていた。

1. **起動時メインスレッド長時間停止**: `new TokyoStationMap()` が 10 構築ステージを同期一括実行し、ロード画面プログレスが更新されないままブラウザが停止していた。
2. **優先チャンクの直列ロードと重複実行リスク**: `loadPriorityAreaAround` が `for ... await` の直列待ちで、`activateChunkWithRetry` にも `inFlightActivations` 重複排除および Evict 後のゴースト完了防止がなかった。
3. **停止時の進行方向ベクトル逆転**: `OpenWorldStreamingSystem` のフォールバック式 `(-sin, -cos)` が Three.js 実車両の `(+sin, +cos)` と逆向きだった（既存単体テスト互換のためフォールバック自体は残し、`forwardX` / `forwardZ` を新設）。
4. **高速走行時の先読み不足と境界チャタリング**: `high` 品質デスクトップの `prefetchRadiusM (660m)` と `unloadRadiusM (680m)` の差が 20m しかなく、速度適応型先読みおよびメモリ超過退避後のクールダウンが不足していた。
5. **3D Tiles / 空中写真の非協調動作**: `Plateau3DTilesStreamer` は等方距離順かつ即時出現、`GsiAerialGroundSystem` は 15 フレーム間隔・750ms クールダウン・前方先読み無しだった。
6. **地区横断時の GLB Trimesh コライダー構築ヒッチ**: GLB 読込直後に同期スライスが走っていた。

---

## 設計・実装

### 1. プログレッシブ都市構築＆フレーム分割コライダー (`apps/web/src/city/tokyoStationMap.ts`)
- `yieldToMainThread()` を export（前景時は `requestAnimationFrame` と `32ms` `setTimeout` を競合させ、バックグラウンドタブ停止を防止）。
- `TOKYO_STATION_MAP_BUILD_STAGES`（10 ステージ）と `deferBuildStages` オプション、`buildProgressive()` / `TokyoStationMap.createProgressive()` を追加。既定は同期実行のため既存テスト互換を維持。
- `loadGlbShibuyaStreamModel` / `loadGlbPlateauDistrict` は視覚メッシュを先にシーン反映してから `deferGlbLoads` 時のみ `await yieldToMainThread()` を挟み、退避済みチェックとアクティブ状態再評価を行ったうえで Trimesh コライダーを構築する。

### 2. 空間チャンクストリーミング強化 (`apps/web/src/city/openWorldStreaming.ts`)
- `high` 品質の `unloadRadiusM` をデスクトップ `780m` / モバイル `580m` へ拡張し、ヒステリシス帯を確保。
- `computeChunkPriorityScore` に `forwardX` / `forwardZ`（未指定時は既存 `-sin/-cos` フォールバック）および速度適応型先読みボーナス（`unloadRadiusM - 20` クランプ）を追加。
- `loadPriorityAreaAround` を `Promise.all` 並列ロード化。
- `activateChunkWithRetry` に `inFlightActivations` 重複排除と `chunkActivationEpoch` ガードを追加し、Evict 後に遅延完了したゴーストロードを即後始末する。
- `updateFrame` に既アクティブチャンクへの `+35` 安定性ボーナスおよび Step B（バジェット退避）後 `1.0` シミュレーション秒のリキュー抑制を追加（Step A の距離超過退避は即時維持）。

### 3. PLATEAU 2025 3D Tiles 前方優先＆滑らか出現 (`apps/web/src/openData/plateau3dTilesStreamer.ts`)
- `computeLeafTilePriorityDistance()` で速度/向き予測位置と前方コーン内積を加味したタイル優先順位を実装し、区 `tileset.json` 遅延取得も予測位置から先行開始。
- `computeEmergeOffsetY()`（`position.y` を `-0.9m → 0m` へ約 0.35 秒 ease-out 補間）と `advanceTransitions(dt)` を追加。ワールド標高ベイク済みメッシュに対して `scale.y` や `transparent = true` を使わないことで高地歪みと深度ソート破綻を回避。
- `prewarmAround(x, z, headingAngleRad?)` と `indexedLeafTiles` / `activeTransitionCount` 統計を追加。

### 4. GSI ライブ空中写真タイル前方先読み (`apps/web/src/city/gsiAerialGroundSystem.ts`)
- `computeAerialPrefetchTileCoords()` を追加し、現在タイルを最優先 (`priority = 0`) としたうえで速度/向きに応じた `220–520m` 前方地点（中間 `0.55x` / 先端 `1.0x`）の zoom=16 タイルを先行投入。
- タイル境界横断時の即時スキャン、350ms クールダウン、同時読込上限 `4`、予算 `high: 20 / medium: 10 / low: 0`、`prewarmAround()`、`getStats()` を追加。

### 5. 統合コーディネーター＆HUD (`apps/web/src/main.ts`)
- `bootstrap()` を `TokyoStationMap.createProgressive` + 街並み/鉄道構築前の `yieldToMainThread()` に移行。
- 初期起動・`setDriveArea`・`teleportVehicleToLocal`・画質変更時に 3 層すべてへ正確な `(Math.sin(yaw), Math.cos(yaw))` と `prewarmAround()` を配線。
- メインループで毎フレーム `plateau3dTiles.advanceTransitions(dt)`、8 フレーム毎に進行方向付きで `gsiAerialGround.update` / `plateau3dTiles.update`、15 フレーム毎に差分検知時のみマルチレイヤー HUD 表示（`3DT X+Y · Aerial X+Y`）を更新。

---

## 検証方法

- 単体・統合テスト: `openWorldStreaming.test.ts`（並列優先ロード、重複排除、epoch guard、`forwardX/Z` 方向、高速先読み、`createProgressive` 10 ステージ一致）、`urbanOpenDataRealism.test.ts`（3D Tiles 優先度・出現補間、GSI 空中写真前方先読み）。
- 静的検査・ビルド: `just format-code`, `just check-actions`, `just check-knowledge`, `just check-types`, `just lint-code`, `just build-app`, `just build-pages`。
- 実ブラウザ確認: `http://localhost:3000/?area=shibuya&autostart=1` でプログレッシブ起動完了、`__DEEP_DRIVE_URBAN_SYSTEMS__()` 応答、エリアワープ、コンソールエラー 0 を確認。
