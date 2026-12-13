---
title: 全車両 Blender 3Dモデリング（NPC 4車種・都市鉄道 3車種6アーキタイプ）と 360度収束レビュー統合
status: active
tags:
  - blender
  - vehicle
  - graphics
  - architecture
  - testing
trust_signals:
  verified_date: 2026-12-13
  author: antigravity-agent
  verification_method: blender-360-convergence-review-vitest-playwright-webgl2
---

# 全車両 Blender 3Dモデリング（NPC 4車種・都市鉄道 3車種6アーキタイプ）と 360度収束レビュー統合

## 概要・背景

プレイヤー自車（トヨタ クラウン セダン AZSH32: `apps/web/public/models/car.glb`、`knowledge/061` にて 69,626 tris で構築済み）以外の全移動体（一般車・タクシー・1BOX バン・都営/東急路線バス・山手線/銀座線/新幹線/ゆりかもめ等の都市鉄道）が Three.js プリミティブ（`BoxGeometry` / `CylinderGeometry`）の組み合わせのまま残っていたため、`AGENTS.md` 第 1 条の 3D モデリング規約（Blender モデリング＋360度マルチアングル収束レビュー）に従い、全車両アセットを Blender 5.2.2 LTS で全面スカルプト造形し Draco 圧縮 GLB として統合した。

---

## 生成アセットと Blender スクリプト

| 区分 | Blender スクリプト | 出力 GLB (Draco Lv.6) | 容量 | 収録構成・接地保証 |
| --- | --- | --- | --- | --- |
| プレイヤー自車（既存） | `blender/scripts/generate_vehicle_model.py` | `apps/web/public/models/car.glb` | 289 KB | クラウン AZSH32 (4.72×1.84×1.43m, RHD) |
| NPC 道路交通 4 車種（新規） | `blender/scripts/generate_npc_vehicles.py` | `apps/web/public/models/npc_vehicles.glb` | 275 KB | 4 車種 27 メッシュ部品・約 19,312 polys・`min_y = 0.0000m` |
| 東京 都市鉄道 3 系統（新規） | `blender/scripts/generate_rail_vehicles.py` | `apps/web/public/models/urban_trains.glb` | 256 KB | 6 アーキタイプ 33 メッシュ部品・約 14,830 polys・`min_y = 0.0000m` |

### 1. NPC 道路交通車両 (`npc_vehicles.glb`)

1. **`NpcSedan_*`** (4.56m × 1.78m × 1.44m, WB 2.74m): ファストバック曲面ロフト、半円ホイールアーチ＆遮光ライナー、曲面追従グリーンハウス、暗色ベゼル LED ヘッドライト、フルワイド LED テールバー、デュアルマフラー、10本スポークアルミ＋暗色ブレーキディスク。
2. **`NpcTaxi_*`** (4.40m × 1.72m × 1.75m, WB 2.75m): トヨタ JPN TAXI 専用トールワゴン、丸目クロームベゼル LED ヘッドランプ、直立多段クロームグリル、屋根行灯ドーム、助手席側「空車」スーパーサイン、8本スポークホイール。
3. **`NpcVan_*`** (4.68m × 1.74m × 1.98m, WB 2.62m): ハイエース / アルファード系 1BOX、大型多段クロームグリル、ツイン LED ヘッドランプ、スライドドアレール溝、ルーフレール、6本スポークホイール。
4. **`NpcBus_*`** (9.40m × 2.42m × 3.05m, WB 4.85m): いすゞ エルガ / 日野 ブルーリボン ノンステップ路線バス、日本左通行歩道側 (`+X`) 前扉＋中扉、前面・側面オレンジ LED 行先表示器、上下連結ロングアーム突出しミラー、屋上デンソー大型エアコン＆ベンチレーター、8本ラグナット深リム 22.5 インチタイヤ、都営グリーン / 東急レッド切替対応カラー帯。

### 2. 都市鉄道車両 (`urban_trains.glb`)

実寸メートルで精密造形後、各基準寸法 `(W_ref, L_ref, H_ref)` で `X, Y ∈ [-0.5, 0.5]`, `Z ∈ [0.0000, 1.0000]` へ正規化して出力することで、`UrbanTransitSystem` の路線別実寸スケール適用（渋谷 JR ガード 2.95m 桁下クリアランス・銀座線 M 字アーチ駅舎クリアランス・車輪レール接地誤差 `0.0000m`）と自然な正円車輪プロポーションを両立した。

1. **`TrainCommuterLead_*` / `TrainCommuterMid_*`** (基準 2.95×18.50×3.45m): JR 東日本 E235/E233 系ベース（ブラックフェイス額縁、両開き 4 扉、連続下降窓、排障器スカート、AU737 屋上空調、中間車シングルアームパンタグラフ、2 軸ボルスタレス台車）。
2. **`TrainShinkansenLead_*` / `TrainShinkansenMid_*`** (基準 3.35×22.00×3.55m): 東海道新幹線 N700S 系（9.2m デュアルスプリームウィング空力ノーズ、ボディ断面共有の曲面キャノピーガラス、稜線密着 LED ヘッドライト、前端先細り二重コバルトブルー帯、小型丸角客室窓、標準軌 1435mm 台車）。
3. **`TrainMonorailLead_*` / `TrainMonorailMid_*`** (基準 2.48×12.50×3.20m): ゆりかもめ 7500 系（前面パノラマ展望ガラス、ワイド側窓、2 扉、コンパクト屋上空調、AGT ゴムタイヤ案内台車）。

---

## 360度収束レビューで検出・解消した不具合（全 3 ラウンド）

### `npc_vehicles.glb`（3 ラウンド収束）

- **Round 1 → Round 2**:
  - 回転ボックス配置によるサイドガラスのタンブルホーム符号反転（外側へ翼状に反り出し）と、ボンネット/ルーフ頂点のフロント・リアガラス貫通を検出 → ボディ断面と同一数式を共有する曲面追従パッチ (`sample_roof_surface_point` / `add_conformal_end_glass` / `add_conformal_side_greenhouse`) へ全面置換し貫通・浮きを構造的に根絶。
  - バス前面ノーズテーパーとガラス・帯の Z ファイトを解消（`nose_taper_y` 適正化・歩道側ドア間の帯分割・アーチフレア密着化）。
  - アルミホイールの奥行き不足に対し暗色ブレーキディスク遮光盤を追加し、JPN TAXI 丸目ランプを 20 分割円柱クロームベゼル化。
- **Round 2 → Round 3**:
  - セダン前面ヘッドライトのヨー角符号反転によるバンパー埋没・リアテールバーのコーナーはみ出しを修正。
  - JPN TAXI / 1BOX 側窓後端の D ピラー傾斜干渉を解消。
  - 路線バス歩道側ミラーの上部アーム未接続を上下連結ブラケット構造へ修正し、全 9 アングルで指摘ゼロに収束。

### `urban_trains.glb`（3 ラウンド収束）

- **Round 1 → Round 2**:
  - ゆりかもめ前面展望ガラスの上端前傾オーバーハングをフレーム密着へ修正。
  - 新幹線キャノピーガラスの肩部浮き・ノーズ稜線ヘッドライトの埋没を、ボディ上面共有関数 `eval_shinkansen_upper` による曲面追従パッチへ刷新して解消。
  - 通勤電車の乗務員扉への帯被りとパンタグラフ全高超過（`1.0375`）を是正。
- **Round 2 → Round 3**:
  - 新幹線ノーズ先細りブルー帯と車体本体帯の `y = -1.80m` 接続部 10cm 段差を帯中心揃えで `0.000m` 連続化し、全 8 アングルで指摘ゼロに収束。

---

## Three.js InstancedMesh 統合設計

- **`NpcTrafficSystem`** (`apps/web/src/city/npcTrafficSystem.ts`):
  - Node 単体テスト互換と 0ms 初期起動のため同期フォールバック 9 レイヤーを保持しつつ、ブラウザ実行時に `createGltfLoader({ withDraco: true })` で `npc_vehicles.glb` を非同期ロードし、4 車種 27 メッシュ部品の `InstancedMesh` 群へ自動切替する。
  - 車種別カラー（`TOKYO_VEHICLE_PALETTE`・JPN TAXI 深藍/イエロー・都営アイボリー×緑帯・東急シルバー×赤帯）、ブレーキランプ動的変調、夜間ヘッドライト/タクシー行灯/バス行先 LED 発光を全車種で統一同期する。
- **`UrbanTransitSystem`** (`apps/web/src/city/urbanTransitSystem.ts`):
  - 15 路線・全編成の各車両を先頭/最後尾（180° 反転＋ピッチ反転で両端流線形化）および中間アーキタイプへ割り当て、`urban_trains.glb` の 6 アーキタイプ 33 部品を路線色・夜間窓発光付きで描画する。台車底面ギャップ実測値は `0.0000m` を維持。

---

## 検証結果（Trust Signals）

- **Blender 360度マルチアングル視覚検証**: `npc_vehicles.glb`（9 視点×3 ラウンド）、`urban_trains.glb`（8 視点×3 ラウンド）ともにプロポーション破綻・貫通・浮き・Z ファイトゼロを確認。
- **自動テスト**: `npcTraffic.test.ts` および `urbanOpenDataRealism.test.ts` に両 GLB のバイナリ構造・Draco 拡張・全パーツ名・`min_y = 0.000m` 接地検証、ならびに `applyLoadedGlbScene` 切替テストを追加し全テスト通過。
- **総合ビルド＆ライブ WebGL2 検証**: `just format-code`、`just verify-all`、`just build-pages`、および Playwright WebGL2 実機レンダリング検証を通過。
