---
title: 日本の道路交通法・標識令・道路構造令 準拠車線システム統一設計
status: active
tags:
  - roads
  - architecture
  - testing
trust_signals:
  verified_date: 2026-12-07
  author: qa-verifier
  verification_method: just verify-all + Headless Chrome WebGL2 視覚確認
  test_command: just verify-all
  verification_status: verified
---

# 日本の道路交通法・標識令・道路構造令 準拠車線システム統一設計

## 1. 背景と目的

従来の車線・道路標示実装では、直線道路（`apps/web/src/roads/roadMarkings.ts`）・曲線道路（`apps/web/src/roads/roadBuilder.ts`）・大東京拡張幹線道路（`apps/web/src/city/greaterTokyoExpansion.ts`）の 3 系統で規格値が分散・乖離していた（曲線中央線破線 4m/4m、進路変更禁止黄実線 10〜18m、大東京黄実線 44cm、信号あり交差点へのダイヤマーク誤配置等）。

これらを日本の「道路交通法」「道路標識、区画線及び道路標示に関する命令（標識令）」「道路構造令」の正式規格へ統一するため、単一真実情報源（SSOT）を新設し全 3 系統へ反映した。

## 2. 根拠法令・法定規格 SSOT（`apps/web/src/roads/lanes/japaneseRoadLawSpec.ts`）

| 標示・区画線 | 根拠法令・番号 | 統一規格値 | 備考 |
|---|---|---|---|
| **中央線** | 標識令 205 / 102の2 | 標準幅 `0.15m`（幹線強調 `0.20m`）、破線 `5.0m / 5.0m`、白複線 `double_white`（各 `0.15m`・間隔 `0.15m`） | 片側2車線以上は白実線または白複線、片側1車線は白破線または黄実線 |
| **車両通行帯境界線** | 標識令 109 / 102の2 | 一般道 幅 `0.15m`・破線 `5.0m / 5.0m`（高速 `8.0m / 12.0m`） | 左側通行（道交法第17・20条）厳守 |
| **進路変更禁止（黄実線）** | 規制標示 102の2 / 道交法第26条の2 | 停止線手前 **`30.0m`**（幅 `0.15m`） | 短区間は `resolveNoLaneChangeSolidLength()` で `availableLength * 0.45` へ安全縮退（最小 `4.0m`） |
| **車道外側線** | 区画線 201 | 幅 `0.15m` 白実線 | 全系統共通 |
| **停止線** | 指示標示 203 | 片側2車線以上 **`0.45m`** / 1車線 **`0.30m`**、横断歩道外縁手前 **`1.5m`**（法令範囲 1.0〜2.0m） | `resolveStopLineWidth()`、左側進入車線のみ |
| **横断歩道** | 指示標示 201 | 縞幅 `0.45m`・間隔 `0.45m`、奥行 `3.5m〜4.0m` | 交差点外縁 `9.0m` 以内の曲線側二重生成を抑止 |
| **予告ダイヤマーク（◇）** | 指示標示 210 | **信号機のない横断歩道**の手前 **`30.0m`**・**`50.0m`** | 信号あり道路（`hasTrafficLights: true`）では非生成 |
| **進行方向別通行区分矢印** | 規制標示 110 | 停止線手前 **`10.0m`**・**`22.0m`** の 2 連配置 | 進路変更禁止 30m 黄実線区間内に完全収容 |
| **導流帯（ゼブラゾーン）** | 指示標示 208の2 | 外枠 `0.15m`、45°斜線幅 `0.45m`・ピッチ `1.5m` | — |
| **車線幅員** | 道路構造令 第5条 | 都市幹線 `3.00〜3.50m`（上限 `3.50m`）、細街路特例 `2.75m〜` | `resolveCompliantLaneWidth()` でクランプ |

## 3. 3系統への統一実装

1. **直線道路・交差点（`apps/web/src/roads/roadMarkings.ts`, `apps/web/src/roads/roadBuilder.ts`）**:
   - `double_white` 中央線対応、進路変更禁止黄実線の 30m 拡張および交差点アプローチ自動付与、停止線 1.5m 離隔、矢印 10m/22m 2連配置、無信号横断歩道限定 30m/50m ダイヤマーク、導流帯規格寸法化。
2. **曲線道路（`apps/web/src/roads/roadBuilder.ts`, `apps/web/src/roads/lanes/laneSchema.ts`）**:
   - 中央線破線 `0.15m / 5m-5m` 統一、`double_white` 対応、進路変更禁止 30m 拡張・矢印 10m/22m 連動、停止線 `0.45m / 0.30m`・`1.5m` 離隔統一。
3. **大東京拡張幹線（`apps/web/src/city/greaterTokyoExpansion.ts`）**:
   - 片側2〜3車線幹線の `hasYellowCenterLine: true` 誤設定を全廃し `double_white` へ統一、境界破線 `0.15m / 5m-5m`・幅員 `<= 3.50m` 化、始点・終点アプローチへ横断歩道・停止線・30m 黄実線・2連矢印を追加。

## 4. 検証結果（Trust Signals）

- 新規単体テスト [`apps/web/src/tests/japaneseRoadLaw.test.ts`](../apps/web/src/tests/japaneseRoadLaw.test.ts) で全規格定数・縮退ヘルパー・大東京幹線複数車線ルール・無信号ダイヤマーク条件・`double_white` 生成を検証。
- `just verify-all`: 全 35 テストファイル / 263 テスト PASS、TypeScript / Oxlint / Oxfmt / Ruff / Actionlint / Pinact / OKF lint / Vite ビルド全通過。
- Headless Chrome (WebGL2) 実ブラウザ画面で交差点アプローチの車線標示・停止線・横断歩道の正常描画を視覚確認済み。
