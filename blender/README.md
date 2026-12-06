# Blender モデリング & 3D アセットパイプライン ガイド

本リポジトリ（Antigravity Deep Drive）における Blender 3D モデリング規格、共通スクリプト構成、Draco 圧縮パイプライン、および 360度収束レビュー手順を定義します。

---

## 1. 実行環境とワークフロー

- **Blender MCP サーバー起動**:
  ```bash
  just start-blender-mcp
  ```
- **Blender CLI / `uv run --script` による再現可能なアセット生成（PEP 723 準拠）**:
  ```bash
  uv run --script blender/scripts/generate_vehicle_model.py
  uv run --script blender/scripts/generate_tokyo_station.py
  uv run --script blender/scripts/generate_shibuya_stream.py
  uv run --script blender/scripts/generate_street_tree.py
  uv run --script blender/scripts/generate_guardrail.py
  ```
- **GLB 一括 Draco 圧縮・過剰ポリゴン最適化**:
  ```bash
  /Applications/Blender.app/Contents/MacOS/Blender --background --python blender/scripts/optimize_glb_assets.py
  ```
- **Python Lint / Format 検証**:
  ```bash
  ruff check blender/scripts/
  ruff format --check blender/scripts/
  ```

---

## 2. 共通モジュール構成 (`blender/scripts/common/`)

新規・改修スクリプトでは重複実装を避け、`blender/scripts/common/` のヘルパーを利用してください：

- [`common/scene_utils.py`](scripts/common/scene_utils.py)
  - `resolve_repo_root(script_file)`: リポジトリルートを `__file__` または環境変数 `DEEP_DRIVE_REPO_ROOT` から動的解決（個人絶対パスのハードコード禁止）。
  - `resolve_temp_dir(subdir)`: OS 標準の一時ディレクトリ配下へ作業ディレクトリを解決（`/tmp/` 直書き禁止）。
  - `clean_scene()`: シーン内の全オブジェクト・メッシュ・マテリアル・画像・カメラ・ライトを初期化。
  - `add_box()`: BMesh 共通直方体ビルダー。
- [`common/materials.py`](scripts/common/materials.py)
  - `create_pbr_material()`: glTF 2.0 互換の Principled BSDF マテリアル生成。
- [`common/export_utils.py`](scripts/common/export_utils.py)
  - `export_glb()`: Draco メッシュ圧縮デフォルト有効（level 6, position 14bit, normal 10bit, texcoord 12bit, `+Y Up`, `Apply Modifiers`）の統一 GLB エクスポート。
  - `render_review_angles()`: 360度収束レビュー用のマルチアングル PNG 一括レンダリング。

---

## 3. GLB アセット一覧 (`apps/web/public/models/`)

すべての GLB は **1 Unit = 1.0m（実寸スケール）**・**`+Y Up`**・**Draco 圧縮有効**で出力し、Three.js 側では共通ファクトリ [`createGltfLoader()`](../apps/web/src/assets/gltfLoaderFactory.ts)（`DRACOLoader` 接続済み）経由で読み込みます。

| ファイル | 生成スクリプト | 内容 |
|---|---|---|
| `car.glb` | `generate_vehicle_model.py` | トヨタ クラウン セダン (AZSH32, 右ハンドル JDM) |
| `tokyo_station.glb` | `generate_tokyo_station.py` | 東京駅丸の内駅舎（南北ドーム・ウィング棟） |
| `shibuya_stream.glb` | `generate_shibuya_stream.py` | 渋谷ストリーム・スクランブルスクエア・ヒカリエ・109等ランドマーク群 |
| `shibuya_plateau_buildings.glb` | `generate_shibuya_plateau.py` | Project PLATEAU 渋谷区建築群（3段階 LOD） |
| `street_tree.glb` | `generate_street_tree.py` | 行幸通りイチョウ街路樹（`optimize_glb_assets.py` でポリゴン適正化済） |
| `guardrail.glb` | `generate_guardrail.py` | JIS G 3193 日本標準 W ビームガードレール |

---

## 4. 車両モデル (`car.glb`) の階層構造（Hierarchy）

Three.js 側（[`apps/web/src/vehicle/carModel.ts`](../apps/web/src/vehicle/carModel.ts)）と連動させるため、以下のノード名と親子関係を維持してください：

```text
CarRoot (Empty)
├── Chassis (外装ボディ、バンパー、グリル)
├── Interior (ダッシュボード、センターコンソール、シート)
├── RearviewMirror / RearviewMirrorGlass (ルームミラー)
├── SideMirrorGlass_L / SideMirrorGlass_R (左右ドアミラー鏡面)
├── Windshield / SideWindows / RearWindow (ガラス面: UV 正規化対応)
├── Wheel_FL / Wheel_FR / Wheel_RL / Wheel_RR (4輪: ±0.86m / ±1.39m, R=0.340m)
└── SteeringWheel / WiperDriver / WiperPassenger (アニメ対象は Three.js 側ピボットで制御)
```

---

## 5. 360度収束レビュー規約

1. モデリング・ジオメトリ修正のたびに、正面・背面・左右側面・斜め4方向・俯瞰・アイレベル（車内ドライバー視点含む）のマルチアングル画像をレンダリングする。
2. 全アングルを視覚確認し、プロポーション破綻・パーツの浮きやめり込み・法線反転・視界遮蔽・テクスチャ歪みを洗い出す。
3. 指摘事項がゼロに収束するまで「スクリプト修正 → GLB 再出力（Draco 圧縮）→ 360度レンダリング → レビュー」を繰り返す。
