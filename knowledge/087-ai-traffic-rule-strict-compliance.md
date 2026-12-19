---
title: AI（自動運転 & NPC 交通車両）交通規則完全遵守修正
status: active
tags:
  - vehicle
  - roads
  - physics
  - architecture
  - testing
trust_signals:
  verified_date: 2026-12-19
  author: ai-agent
  verification: "just format-code / just check-actions / just check-knowledge / just lint-code / vitest 5ファイル / vite build / 実ブラウザ自動運転検証"
---

# AI（自動運転 & NPC 交通車両）交通規則完全遵守修正

## 概要
プレイヤー自動運転（`PlayerAutopilotController`）および NPC 交通車両（`NpcTrafficSystem`）の双方で発生していた交通違反（信号無視・一時不停止・最高速度超過・合図不履行・進路変更禁止・逆走・衝突・区間途中/カーブ 3D 信号無視）の根本原因 7 件を解消した。

## 修正した 7 件の根本原因

1. **赤信号停止線手前での誤発進（`npcDrivingAi.ts`: `evaluateSignalDecision`）**
   - 旧実装は `remainingToStopLineM <= 1.2 ? "commit" : "stop"` により、停止線手前まで減速した NPC がブレーキを解除して赤信号へ飛び出していた。
   - 修正後は符号付き停止線距離に対し、`remainingToStopLineM <= -0.5 && speedMps >= 4.5`（既通過かつ高速）のみ `"commit"` とし、手前・停止・微速では必ず `"stop"` を返す。
   - `red_right_arrow` は矢印灯器有無（`hasArrowUnit`）と右折可能車線（`isRightTurnCapableLane`）の両方を検証し、`yellow` は `speedMps < 4.0` なら停止線直前でも停止する。

2. **自動運転の遷移先行・信号盲点・減速ジャーク遅延（`playerAutopilot.ts`）**
   - 旧実装は `shouldTransitionEdge` を信号・一時停止・譲り・スピルバック判定より先に実行し、さらに `remainingToEnd > 1.8` の下限盲点と通常ジャーク制限 `5.5 m/s³` の遅延で停止線オーバーシュートおよび赤信号進入が発生していた。
   - 修正後は全停止制約を先に評価して `!hasStopConstraint` で遷移をゲートし、信号/一時停止/譲り時は `applyLongitudinalJerkLimit(..., isUrgentStop = true)`（`16.0 m/s³`）で応答性を確保した。ブリッジ進入フレームでも先行車追従・予測 TTC・法定速度キャップを必ず評価する。

3. **区間途中（`midblock_*`）・カーブ（`curved_*`）・単独（`standalone_*`）3D 信号機の空間無視**
   - `TrafficSignalHandle`（[`signalSchema.ts`](../apps/web/src/roads/signals/signalSchema.ts)）にワールド配置メタデータを追加し、[`trafficSignalController.ts`](../apps/web/src/roads/signals/trafficSignalController.ts) に `getSpatialSignals()` および `axisAHasArrow` / `axisBHasArrow` を公開した。
   - [`roadBuilder.ts`](../apps/web/src/roads/roadBuilder.ts) の直線区間途中信号・曲線道路信号および [`tokyoStationMap.ts`](../apps/web/src/city/tokyoStationMap.ts) の単独信号のみ `isMidblockSpatial = true` を設定し（遠方歩道配置の交差点帰属信号は二重停止防止のため対象外）、自動運転・NPC の双方で停止線手前停止を実施する。

4. **標識 330 一時停止・標識 323 最高速度の先読み不足と NPC 未連携（`spatialRoadRuleIndex.ts`）**
   - 既存の `queryContext()`（`-14m` の評価ゾーン契約）を保ったまま、O(1) の `queryUpcomingStopZone(..., lookaheadM)` と `queryUpcomingSpeedLimit(..., lookaheadM)` を追加した。
   - 自動運転・NPC 双方へ接続し（[`main.ts`](../apps/web/src/main.ts) の `npcTraffic.update` に `spatialRuleIndex` を供給）、50 km/h 進入からでも停止線手前で完全停止できるようにした。信号あり交差点の `junction-stop:` は信号優先で誤停止を抑止する。

5. **最高速度超過（`speed_excess`）**
   - `createNpcDriverProfile` の `cruiseFactor` 上限を全車種 `<= 0.96` へ引き下げ（旧最大 `1.08`）。
   - 自動運転・NPC 双方でエッジ遷移後・ブリッジ内・標識 323 先読み・次エッジ制限低下を動的反映し、NPC の違法 `+1.5 m/s` クランプバッファを撤廃、自動運転には超過時の積極ブレーキ（`effectiveRuleLimitKmh - 0.5` 上限）を追加した。

6. **事前合図（道交法 53 条）・30m 黄実線・斜め分岐/Uターン合図**
   - `computeRecommendedTurnSignalForTransition` を追加し、Uターン（右合図）および `34°` 以上の斜め分岐でも合図を点灯する（ルールエンジンの `50°` 閾値より十分手前）。
   - 自動運転・NPC 双方に車線変更前の事前合図フェーズ（`1.0s` / `0.85s`）を導入し、停止制約発生時または交差点手前 `35m` 以内は中止・元車線復帰する。自動運転は車線中央収束（`|lat| < 0.65m`）まで最大 `1.0s`、交差点退出まで `postBridgeTurnSignal` を保持する。

7. **逆走フォールバック・停車時 TTC・右折譲りマージン**
   - `acquireNearestEdge` を順方向優先（`dot >= 0.25` → `dot >= -0.1`）の段階探索へ変更し、`headingDotTangent < -0.45` 時は即再捕捉または `1.5 m/s` 制限を行う。
   - `computePredictiveTtcConflict` が停車中（`egoSpeedMps <= 0.3`）でも前方横断脅威を検出し、`NpcTrafficSystem.computeCrossEdgeConflictAccel` が停車中プレイヤー（`pSpeed === 0`）を回避する。右折対向車譲りの `closeThreat` 閾値を `24m / ETA 2.2s` へ拡大した。
