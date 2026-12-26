---
title: 日本の街並み J1 電柱（InstancedMesh）＋カテナリー架空電線ネットワーク（エリア別密度・丸の内地中化・品質LOD連動）
status: active
tags:
  - architecture
  - roads
  - graphics
  - shibuya
  - streaming
  - testing
trust_signals:
  verified_date: 2026-12-26
  author: antigravity
  verification: "just format-code && just verify-all (check-actions, check-knowledge, check-types, lint-code, vitest 全スイート incl. utilityPoleSystem.test.ts & roadInfrastructure.test.ts, build-app)"
---

# 日本の街並み J1「電柱＋電線」アーキテクチャ

## 概要
東京の実在の街並みとしての視覚記号を強化する「日本の街並みシリーズ」第1弾（J1）として、外部アセット追加ゼロ・物理挙動非変更の表示専用レイヤーで、通り沿いのコンクリート電柱（`InstancedMesh`）と多条カテナリー架空電線ネットワークを構築した。

## 1. モジュール構成
- `apps/web/src/roads/utilities/utilityPoleSchema.ts`:
  - Zod スキーマ（`UtilityPoleAreaPolicySchema` / `UtilityPolePlacementSchema` / `UtilityPoleWireSpanSchema` / `UtilityPoleNetworkSummarySchema`）。
  - 既存のエリア判定（`detectDriveArea` / `resolveChunkIdAtPosition` / `SidewalkDistrictPresetId` / `getAreaZoningInfo`）へ接続する `resolveUtilityPoleAreaPolicy()`。
  - Mulberry32 シード付き乱数（`createSeededRandom` / `hashStringToSeed`）および双曲線余弦による厳密懸垂線関数 `evaluateCatenaryPoint()`。
- `apps/web/src/roads/utilities/utilityPoleSystem.ts`:
  - プロシージャル生成 `UtilityPoleNetworkSystem`（共有コンクリート＋黄黒反射警戒帯＋街区表示板 `CanvasTexture`、頂点カラー統合腕金・碍子・足場ボルト、柱上変圧器バケツ、通信線クロージャ箱、3階層 3角柱カテナリー電線バッチ）。
- `apps/web/src/city/tokyoStationMap.ts` & `apps/web/src/main.ts`:
  - `buildJapaneseUtilityPoleNetwork()` にて `SidewalkNetwork`（SSOT 歩道スパイン）へ沿わせて構築し、車道・交差点・JR 山手線ガード下・首都高3号渋谷線高架橋直下・PLATEAU 建築物・既存ストリートプロップをすべて回避。
  - チャンク（`WorldChunkId`）単位のグループ `UtilityPoleChunk_<chunkId>` として `TokyoStationMap` の空間チャンクストリーミング＆距離 LOD と統合（`disableTransitionScaleY: true` によりポップイン時の電線分離を防止、`hiddenByGraphicsQuality` ガードにより品質プリセットと距離 LOD の競合を防止）。

## 2. エリア差と実測配置メトリクス（seed = 20261226）
- **渋谷商業・坂道街路 (`shibuya_commercial`)**: 基準間隔 23.0m（±16% 揺らぎ）・両側・柱高 10.5m ±0.85m・高圧3条＋低圧2条＋通信3条＝計8条 → **228 本**
- **渋谷幹線沿道 (`shibuya_arterial`)**: 基準間隔 27.0m（±15% 揺らぎ）・両側・柱高 11.1m ±0.80m・高圧3条＋低圧2条＋通信2条＝計7条 → **281 本**
- **青山・六本木コリドー (`aoyama_corridor`)**: 基準間隔 34.0m（±14% 揺らぎ）・片側優先・高圧3条＋低圧1条＋通信2条＝計6条 → **55 本**
- **神田・秋葉原 (`tokyo_mixed`)**: 基準間隔 30.0m（±16% 揺らぎ）・片側優先・計7条 → **24 本**
- **丸の内・大手町・東京駅・皇居・有楽町・銀座・新橋 (`marunouchi_underground`)**: 既定で無電柱化（地中化区間: **0 本**）。`utilityPoleAreaOverrides`（例: `{ marunouchi_underground: { enabled: true } }`）により地中化 ON/OFF・密度変更も可能。
- **全体実測**: 総電柱 **588 本**（柱高 `9.65m..11.90m`）、柱上変圧器 **292 基**（単基＋ツイン）、通信クロージャ **187 基**、電線スパン **518 スパン**（間隔 `14.37m..51.76m`、延べ **3,781 条**、最小地上高 **5.07m** >= 法定 5.0m）。

## 3. カテナリー電線の描画方式とドローコール・品質プリセット
- **Why Line2 ではなく 3 角柱（3-sided smooth-normal tube）バッチメッシュを採用したか**:
  - 本アプリの `SceneDepthMsaaPass`（WebGL2 HalfFloat + MSAA 4x + DepthTexture）・`DepthFogPass`・`MirrorRenderer` と標準 `MeshStandardMaterial` のまま完全統合でき、ビューポートリサイズ時の `LineMaterial.resolution` 同期漏れや 1px 線幅上限のエイリアシングを回避しつつ、配電線（半径 15〜17mm）と通信線束（半径 20〜27mm）の太さ差を物理実寸で表現できるため。
- **チャンク単位ドローコールと品質プリセット（1 アクティブチャンクあたり）**:
  - **High**: 最大 **7 ドローコール**（主柱・腕金/碍子・柱上変圧器・通信箱・Primary 電線・Secondary 電線・Detail 電線）
  - **Medium**: 最大 **5 ドローコール**（通信箱と Detail 電線を省略）
  - **Low**: 最大 **3 ドローコール**（主柱シャドウ・柱上変圧器・通信箱・Secondary/Detail 電線を省略し、主柱＋腕金＋Primary 3条シルエットのみ維持）
  - 遠方チャンクは `evictWorldChunk` により非表示化（丸の内走行時は 0 ドローコール）。
