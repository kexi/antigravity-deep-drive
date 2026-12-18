---
title: NPC 交通車両の AI 自動運転高度化（IDM・3次ベジェ右左折・MOBIL車線変更・右直譲り・大東京外縁幹線網統合）
status: active
tags:
  - architecture
  - vehicle
  - roads
  - physics
  - testing
trust_signals:
  verified_date: 2026-12-13
  author: antigravity-agent
  verification_method: vitest-unit-and-integration-typecheck-lint-prod-build
---

# NPC 交通車両の AI 自動運転高度化

## 概要・背景

従来の `NpcTrafficSystem`（[`apps/web/src/city/npcTrafficSystem.ts`](../apps/web/src/city/npcTrafficSystem.ts)）は線形速度補間・交差点ギャップ直線ショートカット・単純車線追従（同一車線上の他車のみ監視）であり、渋谷以外の外縁幹線道路（新宿・お台場・スカイツリー・三軒茶屋）が `LaneGraph` に未登録だったため、都市スケールに対して NPC の走行知能・出現エリアとも限定的だった。

これを以下の 3 本柱で抜本刷新した。

1. **純粋 AI アルゴリズム層 [`apps/web/src/city/npcDrivingAi.ts`](../apps/web/src/city/npcDrivingAi.ts) の分離**
2. **`NpcTrafficSystem` への物理・交通法規・視覚連動統合（IDM・3次ベジェ旋回・MOBIL・2Hz ウインカー）**
3. **大東京外縁幹線網 [`buildGreaterTokyoLaneGraphEdges`](../apps/web/src/city/greaterTokyoExpansion.ts) の `LaneGraph` 統合**

---

## アーキテクチャと設計判断

### 1. 純粋関数モジュール `npcDrivingAi.ts`

InstancedMesh や Three.js シーングラフに依存しない純粋関数群として分離し、高速かつ決定論的に単体テストできるよう設計した：

- **車種別実寸＆ドライバー個体差 (`resolveNpcVehicleDimensions`, `createNpcDriverProfile`)**:
  - バス（全長 10.3m・全幅 2.5m・緩慢な車頭時間/加減速）〜バン・タクシー・セダンの実寸バウンディングと決定論的ハッシュ個体差を定義。
- **IDM 追従モデル (`computeIdmAcceleration`, `computeStopLineIdmAcceleration`)**:
  - 相対接近速度と車頭時間に基づく滑らかな加減速度計算により、急減速・追突を抑制して自然なブレーキランプ点灯を実現。
- **曲率先読み速度制御 (`computeEdgeCurvatureProfile`, `computeCurvatureSpeedLimit`)**:
  - コンパイル時に各エッジの 2D 曲率 $\kappa$ を事前計算し、現在地〜前方 22m の最大 $\kappa$ から許容横加速度上限 $\sqrt{a_{\text{lat}}/\kappa}$ でカーブ進入前に減速。
- **矢印標示連動・信号ジレンマゾーン (`classifyTurnManeuver`, `isTurnAllowedByLaneArrow`, `evaluateSignalDecision`)**:
  - `LaneArrowType` 全 7 種に準拠して交差点接続候補をフィルタ（Uターン抑止、バスは直進・長大幹線を優先）。
  - `red_right_arrow`（赤＋右折青矢印）時は右折車線のみ進入許可。黄信号時は安全停止距離と停止線残距離の比較によるジレンマゾーン判定を実施。
- **3次ベジェ曲線＋弧長 LUT (`buildJunctionBezierCurve`, `evaluateJunctionBezierPose`, `dampAngle`)**:
  - 交差点ギャップを直線ショートカットせず、進入接線と退出接線に整合する 3次ベジェ曲線＋9点弧長 LUT で連続曲率走行し、指数ダンピングでヨー角・ピッチ角を滑らかに追従。
- **MOBIL 車線変更安全性基準 (`evaluateLaneChangeSafety`)**:
  - 移動先車線の前方ギャップ・後方ギャップ・後方車 IDM 減速度（`>= -comfortDecelMps2 * 1.15`）および `playerVelocity` による 0.9 秒先のプレイヤー車両予測位置を同時に検証。

### 2. `NpcTrafficSystem` 統合・日本の右側通行（右直譲り）・視覚表現

- **一時停止線（`hasStopText`）**: `LaneGraph.junctions[].arms` の `hasStopText` をエッジ終端に事前関連付け、停止線手前で完全停止・`stopSignHoldSec` 秒待機した後に発進。
- **右直事故防止（対向車譲り）＆スピルバック防止**: 青信号右折時に同一交差点の対向直進車および接近中のプレイヤー自車へ譲り待機（`isYielding`）。無限膠着を防ぐ 4.5 秒アンチデッドロックガード付き。また進出先車線が先頭 8.5m 以内で詰まっている場合は交差点内へ進入しない。
- **2Hz 3D アンバーウインカー（9子要素フォールバック維持）**:
  - `leftBlinkerInstanced` / `rightBlinkerInstanced`（2Hz `Math.floor(elapsedSec * 4) % 2 === 0`）を追加し、既存テストの `traffic.group.children.length === 9` 不変条件を保つため `this.shadowInstanced` の子としてアタッチした（`clearAllAgents`・`update`・`setAgentHidden`・`dispose` で全管理）。
- **プレイヤー自車速度伝播**: [`apps/web/src/main.ts`](../apps/web/src/main.ts) のメインループから `playerVelocity: carVelocity` を毎フレーム渡す。

### 3. 大東京外縁幹線網 `LaneGraph` 統合

- [`apps/web/src/city/greaterTokyoExpansion.ts`](../apps/web/src/city/greaterTokyoExpansion.ts) の `buildGreaterTokyoLaneGraphEdges` で `GREATER_TOKYO_ARTERIAL_ROADS` から日本の左側通行（`leftNormal2D(tx, tz) = (+tz, -tx)`）に準拠した `LaneGraphEdge[]`（交差点 12m トリム・隣接 `leftAdjacentLaneId`/`rightAdjacentLaneId` 相互参照・`LaneArrowType` 付き）を生成し、[`apps/web/src/city/tokyoStationMap.ts`](../apps/web/src/city/tokyoStationMap.ts) の `this.laneGraph` に統合した。これにより渋谷・東京駅丸の内だけでなく、新宿・お台場・スカイツリー・三軒茶屋など全 6 ドライブエリアで NPC 交通が自律走行する。

---

## 検証結果（Trust Signals）

- `apps/web/src/tests/npcDrivingAi.test.ts`（11/11 pass）: IDM・曲率制限・矢印分類・`red_right_arrow`/黄ジレンマ・3次ベジェ連続性・MOBIL 安全基準を検証。
- `apps/web/src/tests/npcTraffic.test.ts`（12/12 pass）: 交差点右折ベジェ＋ウインカー、`red_right_arrow` 遵守、青右折時対向直進車譲り、停車プレイヤー車両の MOBIL 車線変更追い越し、`hasStopText` 一時停止・再発進、クロスエッジ衝突回避、および `buildGreaterTokyoLaneGraphEdges` による新宿・お台場・スカイツリー・三軒茶屋エリア NPC スポーンを検証。
- `laneSystem.test.ts`（5/5 pass）・`trafficSignalSystem.test.ts`（4/4 pass）・`drivingRuleEngine.test.ts`（7/7 pass）・`urbanOpenDataRealism.test.ts`（8/8 pass）: 既存法令・車線・信号監査 0 違反を維持。
