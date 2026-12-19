---
title: NPC 交通車両との Rapier 3D 物理衝突判定システム（キネマティックコライダー・ルーフ乗り上げ防止・ハザード停止・衝撃音連携）
status: active
tags:
  - physics
  - vehicle
  - roads
  - audio
  - testing
trust_signals:
  verified_date: 2026-12-19
  author: antigravity-agent
  verification_method: vitest-rapier-vehicle-collision-suite-typecheck-lint-prod-build
---

# NPC 交通車両との Rapier 3D 物理衝突判定システム

## 背景

従来の NPC 車両接触判定は `DrivingTrafficRuleEngine` による 2D OBB（分離軸定理）の違反減点のみであり、プレイヤー車両（Rapier `DynamicRayCastVehicleController`）と NPC 交通車両（`InstancedMesh`）の間に物理コライダーが存在しなかったため、車体をすり抜けて走行できる状態だった。

---

## アーキテクチャと設計判断

### 1. サブステップ前後フック ([`apps/web/src/physics/physicsWorld.ts`](../apps/web/src/physics/physicsWorld.ts))
- `PhysicsWorld.stepFixed` に後方互換の `substepIndex` / `totalSubsteps` および `onAfterSubStep` コールバックを追加し、固定 60Hz サブステップごとに NPC キネマティック剛体の補間同期と直後の接触判定を行えるようにした。

### 2. 静的障害物と分離した動的車輪レイキャスト除外 ([`apps/web/src/physics/vehicle.ts`](../apps/web/src/physics/vehicle.ts))
- `VehiclePhysics` に `dynamicObstacleColliderHandleSet` と `setDynamicObstacleColliderHandles()` を追加した。
- **Why not `obstacleColliderHandleSet` へ統合しないか**: `cityMap.onObstacleCollidersChanged` がチャンク読込・標識追加のたびに静的障害物セットを全置換するため、別セットで管理して NPC コライダーが除外リストから脱落して車輪がルーフ上へ踏み上がる（跳ね上がる）のを防ぐ。

### 3. 車種別コライダー寸法とハザード点滅 ([`apps/web/src/city/npcDrivingAi.ts`](../apps/web/src/city/npcDrivingAi.ts))
- `NpcTurnSignalMode` に `"hazard"` を追加。
- `resolveNpcColliderShape(kind)` を追加し、路面クリアランス `0.25m` を確保しつつプレイヤーシャシー高さ帯（`y ∈ [0.48, 1.24]m`）と確実に重なる車種別直方体コライダー寸法を算出する。

### 4. キネマティック剛体プールとブルドーザー押し出し防止 ([`apps/web/src/city/npcTrafficSystem.ts`](../apps/web/src/city/npcTrafficSystem.ts))
- `NpcTrafficSystemOptions.physics` 渡し時のみ `maxVehicles` 個の `kinematicPositionBased` 剛体＋直方体コライダーを事前確保する（既存の `this.group.children.length === 9` 不変条件および Rapier 非指定テストとの互換性を維持）。
- 車種変更時は `setHalfExtents` でインプレース更新してコライダーハンドルを不変に保ち、`setAgentHidden` / `clearAllAgents` で無効化・退避、`dispose` で `removeRigidBody` による完全解放を行う。
- スポーン／リスポーン直後の大ジャンプ（`> 8m`）はテレポートスナップで処理して偽の衝突インパルスを防ぎ、接触検出時 (`recordPlayerPhysicsContacts`) は該当 NPC を即座に `collisionHoldSec = 2.8s`・`speedMps = 0`・`turnSignal = "hazard"` で固定して同フレーム後続サブステップによるプレイヤー押し出し（ブルドーザー化）を防ぐ。
- プレイヤーが直前で塞いでいる間は停止を維持し、退避・タイムアウト後にハザードを解除して自律走行へ復帰する。
- `checkPlayerProximity` は Rapier の反発分離直後（`0.25s` ラッチ、近傍 `12m` 以内）も `collided: true` を返すよう補強し、`DrivingTrafficRuleEngine` との検知漏れを防ぐ。

### 5. 衝撃音・構造化ログ連携 ([`apps/web/src/main.ts`](../apps/web/src/main.ts))
- 衝突イベント消費時に `0.35s` クールダウン付きで既存の `EngineAudioSystem.triggerCollisionSound(intensity)` を再生し、`logger.warn("physics", "npc_vehicle_collision", ...)` を出力する。
- NPC 非衝突時の道路構造物衝撃違反でも同じクールダウン経路で衝撃音を再生する。

---

## 検証

- [`apps/web/src/tests/npcVehicleCollision.test.ts`](../apps/web/src/tests/npcVehicleCollision.test.ts)（5 ケース）で以下を実 Rapier 物理ステップ上で検証:
  1. 同一車線追突でのすり抜け防止・跳ね上がり防止（`maxPlayerY < 1.5`）・速度低下・ハザード急停止・`checkPlayerProximity` 連動
  2. 隣接車線（`3.5m` 離隔）通過時の非衝突とバス/セダンの実寸コライダー寸法
  3. 停止・ハザード維持（ブルドーザー防止）およびプレイヤー退避後の復帰走行
  4. `clearAllAgents` による全コライダー無効化と `dispose` による剛体完全削除
  5. 実 Rapier 衝突直後の `DrivingTrafficRuleEngine` `collision` 違反発火
