---
title: 日本の街並み J2 道路の日本化（路面標示摩耗・止まれ・矩形補修パッチ・4種マンホール・側溝グレーチング・線状/点状点字ブロック・縁石明度差＆接地AO）
status: active
tags:
  - architecture
  - roads
  - graphics
  - shibuya
  - testing
trust_signals:
  verified_date: 2026-12-26
  author: antigravity
  verification: "just format-code && just verify-all (check-actions, check-knowledge, check-types, lint-code, vitest 全スイート incl. japaneseRoadSurface.test.ts & groundTexturePhotoreal.test.ts, build-app)"
---

# 日本の街並み J2「道路の日本化」アーキテクチャ

## 概要
フォトリアル化 PR5（路面異方性・macro/detail・航空写真継ぎ目処理）および街並み J1（電柱＋電線）を土台とし、日本の都市道路特有の記号・経年劣化・歩道ディテールを車両物理・HUD・天候挙動を一切変えずに表示側へ統合した。

## 1. モジュール構成と PR5 との責務分離
- **新設 `apps/web/src/roads/japaneseRoadWeathering.ts`**:
  - Mulberry32 PRNG・FNV-1a 座標ハッシュ（既定シード `DEFAULT_ROAD_JAPAN_SEED = 20261226`）・カテゴリ別摩耗/退色レンジ（Zod 検証済み SSOT）・カスタム頂点属性 `aMarkingWear` ヘルパー。
  - プロシージャル高精細 2D テクスチャ群（`createJapaneseStopTextTexture`・`createJapaneseRepairPatchTexture`・`createJapaneseManholeAtlasTextures`・`createJapaneseRoadGratingTextures`）。すべて PR5 の `configureSharpTexture` / `applyTextureAnisotropy(..., "ground")` を土台として最大異方性・`SRGBColorSpace` / `NoColorSpace` 規約に準拠。
  - 縁石 60cm ブロック明度差＆歩車道境界接地 AO 用 GLSL 関数（`CURB_CONTRAST_AND_CONTACT_AO_GLSL_HELPERS`）。
- **新設 `apps/web/src/roads/japaneseRoadSurfaceSystem.ts`**:
  - `LaneGraph` から道路軸に厳密整列した矩形補修パッチ（掘削復旧跡・黒タール枠・明暗個体差）を 1 バッチメッシュへ統合。
  - `SidewalkNetwork` から JIS T 9251 線状誘導ブロック帯と始端/終端/屈曲点の点状警告ブロックを 2 バッチメッシュへ統合（既存離散 `TactilePaving` パッド周囲を自動回避）。
  - 全道路の車道マンホール（4 種 2×2 アトラス）と側溝グレーチングを `InstancedMesh`（最大 5 ドローコール）へベイク統合し、元メッシュへ `permanentlyHiddenByGlb = true` を設定して距離 LOD 再表示・二重描画を防止。
- **既存路面標示・断面・プロップ改修（PR5 非重複）**:
  - `apps/web/src/roads/roadMarkings.ts` & `apps/web/src/roads/lanes/laneMarkingGeometry.ts`: `aMarkingWear` 頂点属性と共有シェーダー（`road-marking-3d-unified-v5`）により、横断歩道のタイヤ通過摩耗・センターライン/車線境界線のかすれ＆退色・「止まれ」文字のかすれ・JIS T 9251 点状（5×5 ドーム）＆線状（4 本凸リブ）点字ブロックをドローコール 0 増で表現。不透明白線・黄線の重度剥離箇所は砕石粒スケールで `discard` し、下地の本物の `JapaneseRoadMaterial`（PR5 macro/detail・雨天水たまり反射）を露出させて黒筋シルエット化を防止。
  - `apps/web/src/roads/lanes/roadLaneCatalog.ts`: 渋谷の無信号細街路（円山町・神泉仲通り、神南二丁目連絡路）へ `hasStopTextOnApproaches: true` を追加。
  - `apps/web/src/roads/roadCrossSection.ts`: `buildLGutterRibbonGeometry`（`u=0` 車道側 / `u=1` 縁石付け根）および `buildProfiledCurbRibbonGeometry`（`u∈[0, 0.25]` 車道側立ち上がり底→肩）の左右 UV を正規化し、渋谷 3D 斜面でも標高非依存で接地 AO が機能するよう整備。
  - `apps/web/src/roads/roadProps.ts` & `apps/web/src/roads/roadBuilder.ts`: マンホールを従来の 3 メッシュ単色形状から単一円形デカール＋微小段差フランジ（4 種アトラス＋バンプマップ）へ刷新し、グレーチングも細目スリット＋暗渠影＋バンプマップの共有ジオメトリへ統一。
- **PR5 と重なった最小限のフック（1 ファイルのみ）**:
  - `apps/web/src/roads/sidewalks/sidewalkMaterials.ts`: PR5 の `uCurbVariation2D` 2 スケール UV ブレンドを一切変更せず、その直下へ `evaluateCurbJapanContrastAndAo`（60cm ブロック単位のシード明度差・天面/面取り/立ち上がり面コントラスト・L 型側溝入隅＆縁石立ち上がり付け根の歩車道境界接地 AO）を差し込んだ。

## 2. 全都市実測メトリクス（seed = 20261226）
- **道路軸整列の矩形補修パッチ**: **2,594 枚**（1 ドローコール）
- **歩道 線状点字ブロック（誘導）**: **410 区間・総延長 36,038.2m**（1 ドローコール）
- **歩道 屈曲/端点 点状点字ブロック（警告）**: **820 枚**（1 ドローコール）＋ 既存横断歩道前警告ブロック **558 枚**（5×5 ドーム立体化）
- **「止まれ」路面文字**: **14 箇所**（細街路アプローチ、共有マテリアル＋箇所別摩耗）
- **車道マンホール（4 種アトラス）**: **771 基**（最大 4 `InstancedMesh`）
- **側溝グレーチング**: **1,328 基**（1 `InstancedMesh`）
- **ドローコール収支**: 元個別プロップ **2,099** → J2 統合後 **8**（**純増減 `-2,091` ドローコール**）

## 3. 品質プリセット（High / Medium / Low）連動
- `TokyoStationMap.setGraphicsQuality` 経由で `JapaneseRoadSurfaceSystem.setGraphicsQuality` を同期（`main.ts` 非変更）。
- **High**: 全レイヤー表示、`uMarkingWearQuality = 2.0`、`uCurbContrastQuality = 2.0`。
- **Medium**: 全レイヤー表示、`uMarkingWearQuality = 1.0`、`uCurbContrastQuality = 1.0`。
- **Low**: 補修パッチ・線状点字ブロック・車道マンホール/グレーチングバッチを非表示（`hiddenByGraphicsQuality = true`）、必須の横断歩道警告ブロックと法定白線は維持しつつシェーダー摩耗を軽量化（`0.0`）。
