---
title: プレイヤー自車オートパイロットシステム（PlayerAutopilotController・Pure Pursuit × IDM × MOBIL・手動即座オーバーライド）
status: active
tags:
  - architecture
  - vehicle
  - physics
  - roads
  - input
  - ui
  - testing
trust_signals:
  verified_date: 2026-12-18
  author: antigravity-agent
  verification_method: vitest-rapier-physics-autopilot-suite-typecheck-lint-prod-build
---

# プレイヤー自車オートパイロットシステム

## 概要・背景

`knowledge/077` で整備した周辺 NPC 交通の自律運転アルゴリズムおよび大東京全 6 エリアの `LaneGraph` を基盤として、プレイヤー自身のトヨタ クラウン セダン（AZSH32, 1,980 kg FR, Rapier `DynamicRayCastVehicleController`）を安全・合法に自動運転させる **プレイヤー自車オートパイロット (`PlayerAutopilotController`)** を実装した。

---

## アーキテクチャと設計判断

### 1. 実物理フィードバック制御 (`apps/web/src/vehicle/playerAutopilot.ts`)

NPC 側（`ArcS` の運動学的更新）と異なり、プレイヤー車両は 1,980 kg FR セダンの慣性・サスペンション・速度感応ステアリング・オートホールド＆リバース機構を持つ実 Rapier 物理モデルで動くため、以下の 2 つの物理的落とし穴を純粋関数で解決した：

1. **Pure Pursuit 速度感応操舵 (`computePurePursuitSteer`)**:
   - `VehiclePhysics.update()` は車速に応じて最大前輪切れ角を `1 - min(speedKmh / 140, 1) * 0.58` 倍に絞り、`input.steer < 0` で左旋回（Three.js `+Y` 回転）する。
   - `computePurePursuitSteer` は前方注視点までのヨー角偏差から実車ホイールベース (`2.78m`) に基づく目標前輪舵角を求め、速度感応最大切れ角で割り戻すことで低速右左折から高速巡航まで振動なく追従する。
2. **停止保持時のリバース誤作動防止 (`mapAutopilotAccelToPedals`)**:
   - `VehiclePhysics` は `forwardSpeed <= 0.6 m/s` で `brake > 0 && !handbrake` を受けると自動的にリバースギア (`R`) へ入る仕様を持つ。
   - そのため停止保持（赤信号・一時停止・停止車追従）や低速制動時は `handbrake: true` を併用し、青信号発進時まで `R` ギア誤入を防ぐ。

### 2. 法令遵守・判断ロジック（`npcDrivingAi.ts` 再利用）

- **信号・右折矢印・一時停止**: `TrafficSignalController` と `LaneGraph.junctions[].arms[].hasStopText` を参照し、赤信号・黄色ジレンマゾーン・`red_right_arrow`（右折のみ進行可）・一時停止 `1.6s` 完全保持・スクランブル全赤に準拠する。
- **速度・路面対応**: 制限速度の 94% を上限とし、路面状態 (`dry` / `wet` / `puddle`) に応じた許容横加速度スケーリング付きで前方 34m の曲率減速を行う。
- **交差点 3次ベジェ＋ウインカー連動**: 交差点手前 32m から進行方向に応じて自動で左右ウインカーを点灯し、交差点ギャップ上を 3 次ベジェ軌道で滑らかに旋回する（オートパイロット作動中はステアリング戻しによる手動ウインカー自動キャンセルを抑止）。
- **対向車譲り・IDM 追従・MOBIL 車線変更**: [`NpcTrafficSystem.getActiveAgentPoses()`](apps/web/src/city/npcTrafficSystem.ts) で各 NPC の位置・速度・車両寸法 (`halfLengthM`, `halfWidthM`) を取得し、IDM 追従・青右折時の右直譲り・隣接車線空き確認による MOBIL 追い越しを行う。

### 3. UI / 入力 / 手動即座介入 (Override)

- **ON/OFF 手段**: キーボード `[2]`、クイックアクションバー `#quick-autopilot-btn`、環境設定ドロワー `#autopilot-buttons`、URL クエリ `?autopilot=1`（および `TelemetryBadge` の `AUTO` バッジ表示、日英中 3 言語 i18n 対応）。
- **安全手動オーバーライド**: 自動運転中にプレイヤーが一定以上の操舵（`|steer| > 0.25`）・ブレーキ（`> 0.25`）・アクセル（`> 0.45`）・サイドブレーキ入力を行うと即座に手動運転へ復帰する。

---

## 検証結果（Trust Signals）

- [`apps/web/src/tests/playerAutopilot.test.ts`](../apps/web/src/tests/playerAutopilot.test.ts): 実 Rapier `VehiclePhysics` ワールド上で、Pure Pursuit 操舵符号、ペダル変換（R ギア誤入防止）、直線車線維持＆速度順守、赤信号停止→青信号再発進、`red_right_arrow` 3次ベジェ右折、一時停止線停止→発進、MOBIL 車線変更追い越し、大東京外縁幹線（新宿・お台場・スカイツリー・三軒茶屋）補足を一通りパス。
- [`apps/web/src/tests/appStore.test.ts`](../apps/web/src/tests/appStore.test.ts): `?autopilot=1` / `?auto=off` クエリおよび `AppStore` リアクティブ状態を検証。
