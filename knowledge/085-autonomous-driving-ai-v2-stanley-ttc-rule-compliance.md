---
title: 自動運転AI v2（Stanley×Pure Pursuit×曲率FF・予測TTC/AEB・完全法規準拠・勾配/路面適応・走行スタイル）
status: active
tags:
  - architecture
  - vehicle
  - physics
  - roads
  - ui
  - testing
trust_signals:
  verified_date: 2026-12-19
  author: antigravity
---

# 自動運転AI v2（PlayerAutopilot & NpcTrafficSystem 統合高度化）

## 概要
[077-npc-autonomous-driving-ai-overhaul.md](./077-npc-autonomous-driving-ai-overhaul.md) および [078-player-vehicle-autopilot-system.md](./078-player-vehicle-autopilot-system.md) を拡張し、自車オートパイロット（`PlayerAutopilotController`）と周辺 NPC 交通（`NpcTrafficSystem`）の双方を共有 AI プリミティブ層 `npcDrivingAi.ts` 上で高度化した。

## 主な改善点

### 1. 共有 AI プリミティブ層 (`apps/web/src/city/npcDrivingAi.ts`)
- **`ROAD_SURFACE_AI_SCALES`**: `dry` / `wet` / `puddle` 別に車速・快適減速度・許容横G・車頭時間スケールを定義し、悪天候での停止線オーバーやスリップを抑制。
- **`computeSignedEdgeCurvatureProfile`**: Three.js 右手系（左カーブ = 正、右カーブ = 負）で符号付き 2D 曲率を事前計算。
- **`computePredictiveTtcConflict`**: 等速直線予測による 2D 衝突余裕時間（TTC）と AEB 推奨減速度を算出し、交差点内の直交横断・割り込み T ボーン衝突を回避。
- **`computeHybridPathSteer`**: Pure Pursuit × Stanley 横偏差制御 × 曲率フィードフォワードを車速・横偏差に応じてブレンドし、車線中央維持と急カーブ追従性を両立。
- **`computeSmoothStopApproachAccel`**: 路面摩擦係数を考慮した段差ゼロの連続停止減速包絡線（旧 `Math.max(2.2, ...)` の不連続点を解消）。
- **`computeGradeCompensatedAccel` / `applyLongitudinalJerkLimit`**: 渋谷等の坂道（`pitchAngle > 0` 上り坂補償）および加減速ジャーク制限（通常 `+4.5 / -5.5 m/s³`、緊急 AEB 時 `-22.0 m/s³`）。
- **`selectBestTransitionWithLookahead`**: 2 ホップ先読み（行き止まり回避・路線バス幹線優先・直進バイアス）で交差点遷移を選定。

### 2. `PlayerAutopilotController` v2 (`apps/web/src/vehicle/playerAutopilot.ts`)
- **走行スタイル切替**: `eco` / `normal` / `sport`（`setDrivingStyle` / `getDrivingStyle`、UI `#autopilot-style-buttons`・日英中 i18n 対応）。
- **完全交通法規準拠**:
  - スクランブル交差点の歩行者青（`isScramble && scramblePedestrian !== "red"`）を全車両赤停止扱い。
  - `SpatialRoadRuleIndex` を統合し、標識 323 最高速度制限オーバーライドおよび標識 330 単独一時停止線を完全遵守。
  - 交差点手前 30m 進路変更禁止（黄実線）区間への侵入を排除する余裕距離ガード。
- **曲線前方投影・TTC/AEB・スピルバック・安全中止・スタック脱出**:
  - 将来軌道サンプル列への曲線投影でカーブ先の先行車も検出。
  - 予測 TTC/AEB（`mode = "aeb_brake"`）、進出先詰まり停止（スピルバック抑止）、車線変更前半での危険検知キャンセル、壁・障害物スタック時の後方安全確認付き後退脱出（`R` ギア）を実装。

### 3. `NpcTrafficSystem` 強化 (`apps/web/src/city/npcTrafficSystem.ts`)
- `roadSurface` 伝播による雨天・水たまり時の巡航速度・横G・車頭時間・減速度適応。
- スクランブル歩行者青での赤停止、`selectBestTransitionWithLookahead` による行き止まり回避、30m 黄実線区間での車線変更抑止、および他 NPC・移動中プレイヤー自車に対する `computePredictiveTtcConflict` 交差衝突回避を統合。

## 検証（Trust Signals）
- `apps/web/src/tests/npcDrivingAi.test.ts`: 符号付き曲率・ハイブリッド操舵・直交 TTC・連続停止包絡線・勾配補償・ジャーク制限・2ホップ先読みを検証。
- `apps/web/src/tests/playerAutopilot.test.ts`: 実 Rapier `VehiclePhysics` 上で標識 323（30 km/h）・標識 330 一時停止・スクランブル歩行者青赤信号の全条件において `DrivingTrafficRuleEngine` 違反 0 件 / スコア 100 を確認。直交横断 AEB・`puddle` 停止・壁スタック後退脱出・`eco < normal < sport` 速度順を検証。
- `apps/web/src/tests/npcTraffic.test.ts`: スクランブル歩行者青停止・短距離黄実線車線変更抑止・`puddle` 減速を検証。
- `just format-code` / `just check-actions` / `just check-knowledge` / `just check-types` / `just lint-code` / `vitest` / `just build-app` / `just build-pages` およびローカル配信ブラウザ確認（`?area=shibuya&autopilot=1&autostart=1`）は本ドキュメント直後に実行確認。
