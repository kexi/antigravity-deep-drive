---
title: 走行中コックピット視点の 1 フレーム遅延による運転席シート・ヘッドレストめり込み修正
status: active
tags:
  - vehicle
  - graphics
  - testing
trust_signals:
  verified_date: 2026-12-19
  author: antigravity
---

# 走行中コックピット視点の 1 フレーム遅延による運転席シートめり込み修正

## 事象と根本原因

実車運転中に「車のイスが邪魔になり、運転手視点ではなく後ろへ下がっている」現象が発生した。

- **直接原因**: `apps/web/src/main.ts` の `animate()` ループ内で `cameraController.update(dt, vehicleState, carModel.group)` が `carModel.update(dt, vehicleState, ...)` より 52 行前に呼ばれていた。
- **物理的影響**:
  - `CameraController.updateCockpitCamera()` は `carModel.group.matrixWorld` へ右ハンドル運転席アイポイント `(-0.38, 1.13, +0.06)` を変換して配置していた。
  - しかし `carModel.update()` の呼び出し前だったため、`carModel.group.position` は **1 フレーム前の位置** のままであり、直後の `carModel.update()` で車体だけが現フレーム位置へ前進してから描画されていた。
  - 時速 60〜100 km/h（30〜60 fps）では 1 フレームあたり `0.28m〜0.93m` の車体前進が生じるため、カメラの実効ローカル Z 座標が `+0.06m` から `-0.22m 〜 -0.87m` へ後退し、運転席背もたれ (`z = -0.44m`)・ヘッドレスト (`z = -0.515m, y = 1.115m`) の真後ろへめり込んで視界を遮っていた。
  - 停止中（0 km/h）は 1 フレーム前進量が `0m` のため発生せず、既存単体テストも `carModel.update()` → `cameraController.update()` の正順で呼んでいたため検出をすり抜けていた。

## 対策（二重防御）

1. **呼び出し順序の是正 (`apps/web/src/main.ts`)**:
   - `animate()` 内で `carModel.update(dt, vehicleState, weatherSystem.rainIntensity)` を `cameraController.update(dt, vehicleState, carModel.group)` の直前へ移動した。
2. **構造的同期ガード (`apps/web/src/core/cameraController.ts`)**:
   - `updateCockpitCamera()` の冒頭で `carGroup.position` および `carGroup.quaternion`（または `headingAngle`）を `state` と明示同期してから `carGroup.updateMatrixWorld(true)` を実行するようにした。呼び出し順序に依存せず 1 フレーム遅延を構造的に根絶する。
3. **初回フリーマウス視線飛び防止 (`apps/web/src/core/inputManager.ts`)**:
   - 同意ダイアログ・タイトル画面解除直後の初回 `pointermove` で `hasFreeMouseBaseline === false` かつ `movementX !== 0` の場合に `clientX - 0` が誤採用されて視線が急反転するバグも併せて修正し、初回は `movementX/Y` のみ採用＋確認ダイアログ表示中の視線追従抑止を追加した。
4. **回帰テストによる機械的強制 (`apps/web/src/tests/loggerAndEnvironment.test.ts`)**:
   - `carModel.update()` 未実行のまま 120 km/h 前進状態の `state` を渡してもアイポイントが厳密に `(-0.38, 1.13, +0.06)` に一致すること、および `main.ts` ソース上で `carModel.update(...)` が `cameraController.update(...)` より先に呼ばれていることを検証するテストを追加した。

## 検証結果（Trust Signals）

- 単体テスト (`loggerAndEnvironment.test.ts` を含む全スイート) 通過。
- Playwright MCP 実機 WebGL2 走行テストで時速 50 km/h 超の加速・急制動中および左右確認 (`O` キー等) 中も運転席シート・ヘッドレストが一切視界へ入り込まず、ステアリング・メーター・フロントガラスがブレなく運転席アイポイントに固定されることをスクリーンショット目視確認。
