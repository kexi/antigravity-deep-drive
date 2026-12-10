---
title: リアルタイム交通ルール・安全運転評価システムと4系統横断道路法令ルールエンジン拡充
status: active
tags:
  - roads
  - architecture
  - ui
  - testing
trust_signals:
  verified_date: 2026-12-10
  author: antigravity
  verification_method: just format-code + just verify-all
  test_command: just verify-all
  verification_status: verified
---

# リアルタイム交通ルール・安全運転評価システムと4系統横断道路法令ルールエンジン拡充

## 1. 背景と目的

従来の `apps/web/src/roads/rules/` は道路セグメント単体および交差点単体の法令・寸法チェックに特化しており、以下の2領域が未整備だった。

1. **既存法令ルールシステムの課題**: 車線グラフ・道路標識・交通信号・歩道ネットワークを横断する整合チェック（最高速度標識と車線制限速度の同期、車線内への標識支柱侵入検知、スクランブル信号と歩行者フェーズ整合、制動視距・最小曲線半径・縦断勾配上限・点字ブロック整合）が不足していた。
2. **走行時リアルタイム交通ルールシステムの欠如**: プレイヤーの運転操作に対する信号無視・速度超過・逆走・一時不停止・進路変更禁止・合図不履行・歩道通行・衝突のリアルタイム判定および安全運転スコア HUD フィードバックが存在しなかった。

これらを統合的に解消するため、既存ルールエンジンの拡充と新規リアルタイム交通ルールシステム（`apps/web/src/rules/`）を実装した。

## 2. 既存道路法令ルールシステムの改善（`apps/web/src/roads/rules/`）

- **`apps/web/src/roads/rules/roadRuleSchema.ts` & `apps/web/src/roads/rules/roadDimensionCalculator.ts`**:
  - 道路構造令第15条（最小曲線半径 `computeMinimumCurveRadiusM`）・第19条（勾配補正付き制動視距 `computeStoppingSightDistanceM`）・第20条（縦断勾配特例上限 `computeMaxLongitudinalGradePercent`）・道交法施行令信号クリアランス（`computeRecommendedSignalClearance`）を追加。
  - `autoNormalize: true` の補正対象を拡大し、狭小路肩（`< 0.5m` → `0.5m`）・狭小歩道（`< 1.5m` → `1.5m`）・信号×路面「止まれ」標示競合を自動正規化するよう強化。
- **`apps/web/src/roads/rules/roadLawValidator.ts`**:
  - 道路ルールに `RSO_ART15_MIN_CURVE_RADIUS` / `RSO_ART20_MAX_LONGITUDINAL_GRADE` / `MO_323_SPEED_SIGN_MARKING_SYNC` / `RTA_ART43_STOP_SIGN_SIGNAL_CONFLICT` / `MO_MARKING_NON_OVERLAP` の 5 ルールを追加。
  - 交差点ルールに `SCS_SIGNAL_CLEARANCE_TIMING` / `BFS_CROSSWALK_TACTILE_SYNC` の 2 ルールを追加。
- **`apps/web/src/roads/rules/roadCrossDomainValidator.ts` & `apps/web/src/roads/infrastructure/roadInfrastructure.ts`**:
  - 標識・信号・歩道・車線グラフの 4 系統を横断検証する `CROSS_DOMAIN_LAW_RULES`（5 ルール）を新設し、`JapaneseRoadRuleEngine.evaluateCrossDomain()` および `JapaneseRoadInfrastructure.evaluateRuleConsistency()` / `auditAll()` に統合。

## 3. リアルタイム交通ルール・運転評価システム（`apps/web/src/rules/`）

- **`apps/web/src/rules/spatialRoadRuleIndex.ts`**:
  - 40m セル空間ハッシュにより、86km² オープンワールドでも毎フレーム O(1) で走行車線・交差点ポリゴン・信号軸・一時停止ゾーン・最高速度標識 (323) ゾーンを解決する。カスタム標識の追加/削除も `syncRoadSigns()` で即時反映される。
- **`apps/web/src/rules/drivingRuleSchema.ts` & `apps/web/src/rules/drivingRuleEngine.ts`**:
  - 道路交通法準拠の全 8 種違反（`red_light`, `speed_excess`, `wrong_way`, `stop_line_failure`, `no_lane_change`, `turn_signal_omission`, `sidewalk_intrusion`, `collision`）をヒステリシス・クールダウン・ワープ/リセット後 2 秒グレース期間付きで評価し、減点・無違反 500m ごとのスコア回復・グレード（`S`〜`D`）・構造化ログ（`logger.warn`）を出力する。
- **`apps/web/src/city/npcTrafficSystem.ts`**:
  - 2D OBB（分離軸定理 SAT）によるゼロアロケーションの `checkPlayerProximity()` を追加し、NPC 交通車両との接触を衝突判定へ連携。
- **`apps/web/src/ui/DrivingRuleHud.tsx` & `apps/web/src/main.ts`**:
  - React 19 + `useSyncExternalStore` による右上安全運転スコアカード（JDM 最高速度標識 323・グレードバッジ・アプローチ警告ピル・折りたたみ式履歴）と上部中央リアルタイム違反トーストを実装。
  - `apps/web/src/core/appStore.ts`（`?rules=0|1`）、`apps/web/src/core/inputManager.ts`（`[1]` キー切替）、`apps/web/src/core/i18n.ts`（`ja`/`en`/`zh`）、`apps/web/src/core/debugBridge.ts`（`__DEEP_DRIVE_RULES__`）を統合。

## 4. 検証結果（Trust Signals）

- `apps/web/src/tests/roadRuleEngine.test.ts`: 拡張ルール・幾何計算・`autoNormalize`・4系統横断検証のテストを追加し全件合格。
- `apps/web/src/tests/drivingRuleEngine.test.ts`: 空間インデックス・全 8 種違反・誤検知防止・NPC 近接判定・ライフサイクル・React SSR を検証し全件合格。
- `just format-code` および `just verify-all` にて全チェック・全テスト・本番ビルド・OKF lint の通過を確認。
