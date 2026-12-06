---
title: 日本の道路交通法・道路構造令・標識令 準拠ルールエンジン設計と全系統再構築
status: active
tags:
  - roads
  - architecture
  - testing
trust_signals:
  verified_date: 2026-12-07
  author: antigravity
  verification_method: just format-code + just verify-all
  test_command: just verify-all
  verification_status: verified
---

# 日本の道路交通法・道路構造令・標識令 準拠ルールエンジン設計と全系統再構築

## 1. 背景と目的

従来の実装では、`JAPANESE_ROAD_LAW_SPEC` に法定寸法定数が集約されていたものの、道路の幅員・車線数・交差点設定に応じた「線種の判定」「白線・黄線・実線・破線の描画」「停止線・横断歩道・導流帯の配置」「寸法・間隔の計算」「法令チェック」が直線道路・曲線道路・交差点・大東京拡張幹線の各ビルダーへ手続き的に分散していた。

これを **宣言的ルールエンジン（`apps/web/src/roads/rules/`）** として独立・構造化し、既存の道路・標示生成の全系統をルールエンジン出力計画（`RoadRulePlan` / `IntersectionRulePlan`）駆動へ再構築した。

## 2. アーキテクチャ構成（`apps/web/src/roads/rules/`）

1. **`roadRuleSchema.ts`**:
   - Zod スキーマ `RoadRuleInputSchema` / `IntersectionRuleInputSchema` により、道路種別（`urban_arterial` / `local_street` / `expressway`）、ジオメトリ種別（`straight` / `curved` / `arterial_polyline`）、幅員・車線数・交差点条件を検証。
   - 出力計画型 `RoadRulePlan` / `IntersectionRulePlan` および法令検証レポート型 `RoadRuleCheckReport` を定義。
2. **`roadDimensionCalculator.ts`**:
   - 中央線（白実線・白複線・白破線・黄実線・黄複線・立体中央分離帯）、車両通行帯境界線（一般道 5m/5m・高速 8m/12m）、進路変更禁止黄色実線（標準 30m・短区間 45% 安全縮退）、車道外側線（0.15m）、横断歩道縞オフセット配列（0.45m/0.45m）、停止線（0.45m/0.30m・1.5m 離隔）、導流帯（外枠 0.15m・斜線 0.45m・ピッチ 1.5m・45°）、進行方向矢印（10m/22m）、無信号横断歩道限定ダイヤマーク（30m/50m）を純粋関数で自動計算。
3. **`roadLawValidator.ts`**:
   - 道路向け 14 ルール（`ROAD_LAW_RULES`）・交差点向け 5 ルール（`INTERSECTION_LAW_RULES`）の宣言的ルールカタログ。
   - **道路構造令**（第5条 車線幅員 2.75〜3.50m、第8条 路肩幅員、第11条 歩道幅員、第27条 交差点幅員・隅切り）、**道路交通法**（第17・20条 左側通行、第26条の2・第30条 進路変更禁止、一方通行中央線禁止）、**標識令**（205/102の2/109/201/203/210/110/208の2）に基づく違反検出と改善提案を出力。
4. **`roadRuleEngine.ts`**:
   - `JapaneseRoadRuleEngine`（`evaluateRoad` / `evaluateIntersection` / `evaluateNetwork`）および既定インスタンス `japaneseRoadRuleEngine` を提供。`logger.withTrace` による構造化トレースログ対応。

## 3. 全系統のルールエンジン駆動への再構築

- **`apps/web/src/roads/roadMarkings.ts`**: `computeRoadLaneLayout()` を `japaneseRoadRuleEngine.evaluateRoad()` へ委譲し、`RoadMarkings.renderRoadMarkingPlan()` / `renderIntersectionMarkingPlan()` を新設。
- **`apps/web/src/roads/roadBuilder.ts`**: 直線道路（`buildMarkings`）・交差点（`buildIntersection`）・曲線道路（`buildCurvedRoad`）をすべてルールエンジン計画駆動へ統一し、各 `THREE.Group.userData` に `roadRulePlan` / `roadRuleReport`（交差点は `intersectionRulePlan` / `intersectionRuleReport`）を格納。
- **`apps/web/src/roads/lanes/laneProfile.ts`**: 中央線解決を `computeCenterLineSpec()` へ統一（循環依存なしの単方向 DAG 構成）。
- **`apps/web/src/city/greaterTokyoExpansion.ts`**: 大東京拡張幹線道路の車線幅・外側線・中央線・車線境界線・アプローチ標示を `japaneseRoadRuleEngine.evaluateRoad()` 計画駆動へ統一。

## 4. 検証結果（Trust Signals）

- 新規単体テスト [`apps/web/src/tests/roadRuleEngine.test.ts`](../apps/web/src/tests/roadRuleEngine.test.ts) で全 5 テストケース（自動計算・違反検出/自動正規化・交差点計画・3D 描画統合・大東京幹線全路線ネットワーク検証）を検証。
- `just format-code` および `just verify-all` にて整形・型検査・Lint・全単体テスト・本番ビルド・OKF lint の通過を確認。
