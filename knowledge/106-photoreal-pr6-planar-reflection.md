---
title: フォトリアル化 PR6 雨天反射（1平面 Planar Reflection・水たまりマスク連動・wetRoad 係数実測寄せ）
status: active
tags:
  - architecture
  - graphics
  - roads
  - testing
trust_signals:
  verified_date: 2026-12-27
  author: antigravity
  verification: "Apple M2 Max (ANGLE Metal WebGL2) 実ブラウザ視覚検証（東京駅行幸通り・渋谷、昼雨/夜雨/夕雨上がり/晴天乾燥、チェイス/コックピット、High/Medium/Low）＋EXT_disjoint_timer_query_webgl2 計測 + just format-code / just verify-all"
---

# フォトリアル化 PR6 雨天反射（Planar Reflection ＋ wetRoad 実測係数）

## 1. 実装前の現行 wetRoad・puddle・水面反射の監査結果
実装前に [`apps/web/src/shaders/wetRoad.ts`](../apps/web/src/shaders/wetRoad.ts)、[`apps/web/src/roads/japaneseRoadMaterial.ts`](../apps/web/src/roads/japaneseRoadMaterial.ts)、[`apps/web/src/shaders/puddleShader.ts`](../apps/web/src/shaders/puddleShader.ts)、[`apps/web/src/openData/plateauRoadNetworkStreamer.ts`](../apps/web/src/openData/plateauRoadNetworkStreamer.ts)、[`apps/web/src/shaders/waterShader.ts`](../apps/web/src/shaders/waterShader.ts)、[`apps/web/src/shaders/enoshimaOceanShader.ts`](../apps/web/src/shaders/enoshimaOceanShader.ts) を監査し、事前推定との以下の差分を確認した。

- **本番路面マテリアルは単なる roughness 低下＋envMap ではなく、独自の解析的偽反射を持っていた**:
  - `wetRoad.ts` (`WetRoadMaterial`) はアプリ本体から未使用のレガシー実装で、albedo 28% 暗化 (`×0.72`)、湿り roughness `0.35`、水たまり roughness `0.08`、非物理 metalness `0.4×0.7`、水たまり内 normal 平坦化なし。
  - 本番車道 (`JapaneseRoadMaterial`) と歩道・広場 (`PuddleMaterial`) は、既に `totalEmissiveRadiance` へプロシージャルな仮ビル窓・固定街灯帯・`sin()` 信号色の解析的反射を加算していたが、実景（実際のビル・青看板・信号・街灯・車両・ネオン）は映っていなかった。
  - さらに現行係数は物理実測から誇張されており、`JapaneseRoadMaterial` は湿り albedo 62% 暗化 (`×0.38`)＋水たまり追加 `×0.18`（合計 93% 暗化）、roughness 水たまり `0.015` / 湿り `0.26`、水たまり metalness `0.86×0.94` となっていた（`PuddleMaterial` も同様に濡れ縁 `0.36`・水たまり `0.18`、roughness `0.02` / `0.24`、metalness `0.84×0.94`）。
- **水面シェーダー（お堀・相模湾）に流用可能な鏡面描画（FBO Planar Reflection）は存在しなかった**:
  - `WaterSurfaceMaterial`（皇居のお堀・渋谷川）は Gerstner 波＋3D コースティクス＋IBL 依存のみ、`EnoshimaOceanMaterial`（相模湾）は解析的空反射＋GGX 太陽グリッターのみで、いずれもオフスクリーン鏡面描画機構を持たない。
  - 一方、`MirrorRenderer`（`apps/web/src/vehicle/mirrorRenderer.ts`）に「重量オブジェクトの一時非表示・`shadowMap.autoUpdate = false`・`try/finally` 復元」の二次レンダリング流儀が存在したため、これを踏襲しつつ `three/examples/jsm/objects/Reflector.js` 準拠の単一平面 Planar Reflection コントローラーを新設した。

## 2. Planar Reflection アーキテクチャ（`planarRoadReflection.ts`）
[`apps/web/src/shaders/planarRoadReflection.ts`](../apps/web/src/shaders/planarRoadReflection.ts) に `PlanarRoadReflectionController` を新設し、[`apps/web/src/shaders/renderPipeline.ts`](../apps/web/src/shaders/renderPipeline.ts) へ接続した。

- **1 平面＋既存水たまりマスク（複数高さの個別 Reflector を禁止）**:
  - 車両/歩行者直下の路面標高 `planeY = sampleWorldGroundY(focusPos.x, focusPos.z)`（丸の内 `0.0m`、渋谷 DEM 標高）に水平 1 平面のみを配置し、`Reflector.js` と同じ鏡映カメラ（`det = +1` の右手系維持で背面カリング破綻なし）＋`textureMatrix`＋Lengyel Oblique Near-Plane Clipping で Linear HDR (`HalfFloatType`, `samples: 0`) の単一 RenderTarget へ 1 回だけ描画する。
  - 追加メッシュを重ねず、共有ユニフォーム `SHARED_PLANAR_REFLECTION_UNIFORMS` 経由で `JapaneseRoadMaterial` / `PuddleMaterial` / `WetRoadMaterial` の既存水たまりマスク・雨滴リップル法線歪み・湿潤アスファルト 4 タップソフト反射へ `#include <lights_fragment_end>` でブレンドする。
  - **IBL 二重加算・偽反射二重描画の根絶**: `reflectedLight.indirectSpecular` を物理 Schlick フレネル（水 IOR `1.333`, `F0 = 0.020`）で置換・エネルギー保存（拡散減衰）し、従来の解析的偽反射は Planar 無効帯（Low / 画面端 / 渋谷急坂の `heightFade` 遠方）のみ `(1 - planarWeight)` でフォールバックする。
- **反射対象レイヤー (`PLANAR_REFLECTION_LAYER = 2`) と枝刈り・重複行列更新排除**:
  - 採用: 空 (`AtmosphericSkyDome`、反射中のみ雲レイマーチ 4 ステップ・太陽ステップ 0 へ軽量化)、建築物・PLATEAU・1階ファサード、街灯、信号機の発光グロー (`VehicleLampGlow_*` / `ArrowSignalGlow`)、街路樹、NPC 車両、都市鉄道、自車外装（チェイス時のみ。コックピット・歩行時は除外）。
  - 除外: 路面・歩道・地形・航空写真地表・水面（自己サンプルによる WebGL2 フィードバックループを構造的に防止）、雨粒・水しぶき、路面標示、ガードレール、屋上設備、歩道微細プロップ、広域 `UrbanStreetscapeSystem`（3,245 万ポリゴン削減）、信号機支柱・消灯レンズ群、自車室内インテリア。
  - 反射パスとメインパスでシーン姿勢は不変のため、`RenderPipeline.render()` 内で `scene.updateMatrixWorld()` を 1 回に統合（重複約 14ms を削減）し、対象外巨大サブツリーを一時 `visible = false` 枝刈りして `projectObject()` 走査を高速化した。
- **品質プリセット連動・晴天時ゼロコスト**:
  - `high`: ON・半解像度 (`0.5x`)・`maxFar = 260m`
  - `medium`: ON・1/4 解像度 (`0.25x`)・`maxFar = 180m`
  - `low`: OFF（描画 0）
  - `wetness <= 0.02`（晴天・乾燥）時は RT を遅延未確保のまま即時バイパスし、ドローコール 0・CPU 0.00ms・GPU 0.00ms を保証する。雨上がり (`wet`: `0.72`) および水たまり (`puddle`: `1.0`) の濡れが残る条件で自動発動する。

## 3. SSR（`SSRPass`）を導入しない判断と根拠
- 運転視点は低アイレベル・広角前向きで路面が大半をグレージング角で占めるため、路面に映るべき「空・高層ビル上層・頭上の青看板・高所の信号機・街灯」の大半が画面外（スクリーン上端より上）に位置する。SSR はスクリーン内の深度・色しか参照できず、走行中・カーブ中・ピッチ変化時に反射が激しく欠損・明滅して破綻が目立つ。
- さらにフルスクリーン光線マーチング＋G-Buffer 再描画の GPU コストが重く、High プリセット限定実験としても費用対効果が合わないため、本プロジェクトでは SSR を不採用とし「1 平面 Planar Reflection ＋水たまりマスク＋実測 PBR 係数」を唯一の正攻法として確定した。

## 4. wetRoad 係数の実測ベース変更一覧

| 対象マテリアル | 項目 | 変更前 | 変更後（実測寄せ） | 物理根拠 |
| :--- | :--- | :--- | :--- | :--- |
| `WetRoadMaterial` | Albedo 暗化 / Roughness (湿り・水たまり) / Metalness / Normal | `×0.72` (28% 暗化) / `0.35`・`0.08` / `0.40×0.7` / 平坦化なし | **`×0.58` (42% 暗化)** / **`0.38`**・**`0.09`** / **`0.04`** / **水たまり内平坦化追加** | 多孔質舗装の湿潤暗化 30〜50%、誘電体水膜 ($n=1.333$) |
| `JapaneseRoadMaterial` | Albedo (湿り・水たまり追加・縁) / Roughness (湿り・水たまり) / Metalness | `×0.38`・`×0.18`・`-28%` / `0.26`・`0.015` / `0.86×0.94` | **`×0.56` (44% 暗化)**・`×0.84`・`-14%` / **`0.36`**・**`0.07〜0.11`** / **`0.04`** | 過度な黒潰れ・プラスチック光沢・非物理金属鏡面を解消 |
| `PuddleMaterial` | Albedo (一般湿り・濡れ縁・水たまり) / Roughness (湿り・水たまり) / Metalness | 未適用・`×0.36`・`×0.18` / `0.24`・`0.02` / `0.84×0.94` | **`×0.62` (38% 暗化)**・`×0.86`・`×0.85` / **`0.38`**・**`0.08〜0.12`** / **`0.04`** | 歩道石材・舗装タイルの実測湿潤挙動へ統一 |
| `PlateauRoadNetworkStreamer` | Albedo 暗化 / Roughness (車道・LOD1・歩道) / Metalness | 未適用 / `0.26`・`0.34`・`0.42` / `0.25`・`0.20` | **`×0.60` (40% 暗化)** / **`0.36`**・**`0.40`**・**`0.44`** / **乾燥時誘電体値維持 (`0.04〜0.05`)** | 遠景 MVT 道路と近景車道の濡れ質感連続性を確保 |

## 5. 実測描画コスト・視覚検証結果（Apple M2 Max / ANGLE Metal WebGL2）
東京駅・丸の内（行幸通り・チェイス視点、1920×1080 ビューポート、各 26 フレーム中央値）で計測：

- **晴天・乾燥（High）**: 反射ドローコール **0**、反射 CPU **0.00 ms**、反射 GPU **0.00 ms**、RT **未確保 (0 B)**（完全ゼロコスト）。
- **夜・雨天（High, `864×486` 半解像度、メイン 9,715 calls）**:
  - 反射パス単独: **826 calls**（メイン比 **8.5%**）、**424.6 万 tris**、GPU **1.51 ms**、CPU **5.1 ms**（初期未最適化 2,809 calls / 3,690 万 tris / CPU 19.3 ms からレイヤー絞り込み＋`updateMatrixWorld` 統合で大幅削減）。
  - フレーム rAF 中央値: Planar OFF `50.25 ms (19.9 fps)` → Planar ON `57.95 ms (17.3 fps)`（差分 `+7.70 ms`、コックピット時は自車除外で **703 calls / CPU 4.9 ms**）。
- **夜・雨天（Medium, `265×149` 1/4 解像度）**:
  - 反射パス単独: **805 calls**、GPU **1.71 ms**、CPU **4.8 ms**、rAF 差分 `+4.15 ms`（`20.4 → 18.8 fps`）。
- **夜・雨天（Low）**: 反射ドローコール **0**、CPU **0.00 ms**、GPU **0.00 ms**（`26.4 fps` 維持）。
- **視覚検証**: 東京駅行幸通り（昼雨・夜雨 ON/OFF・コックピット夜雨・夕雨上がり・Medium 夜雨）および渋谷明治通り/渋谷ストリーム前（昼雨・夜雨・晴天乾燥、DEM 標高 `-0.35m` 追従）で実景のビル窓・青看板・街灯・高架橋・サイネージ・テールランプ反射を確認し、二重描画・継ぎ目・過剰鏡面化・WebGL エラー (`gl.getError() === 0`) がゼロであることを確認した。
