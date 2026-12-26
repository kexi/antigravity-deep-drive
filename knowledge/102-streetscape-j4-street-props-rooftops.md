---
title: 日本の街並み J4 街路プロップ密度と屋上（自販機・ガードパイプ・道路標識・バス停・街路樹個体差・屋上設備）
status: active
tags:
  - architecture
  - roads
  - graphics
  - shibuya
  - testing
trust_signals:
  verified_date: 2026-12-27
  author: antigravity
  verification: "just format-code && just verify-all (check-actions, check-knowledge, check-types, lint-code, vitest 全スイート incl. japaneseStreetPropsRooftops.test.ts & treeShader.test.ts & roadInfrastructure.test.ts, build-app)"
---

# 日本の街並み J4「街路プロップ密度と屋上」アーキテクチャ

## 概要
日本の街並みリアル化シリーズ最終第 4 弾（J4）として、J1（電柱＋電線）・J2（道路の日本化）・J3（ファサードと1階）のファイルへ一切手を加えず、外部アセット追加ゼロ・車両物理/HUD/天候挙動非変更の表示専用レイヤーで、日本固有の街路プロップ密度・バリエーション強化、街路樹のシード付き個体差、および建物屋上プロップ群を `InstancedMesh` ベースで統合した。

## 1. モジュール構成
- **新設 `apps/web/src/textures/japaneseStreetPropTextures.ts`**:
  - 自販機 2×2 発光ディスプレイアトラス（4 種: 赤・青・白緑お茶・濃紺珈琲、`SRGBColorSpace`、`signage` 異方性階層）。
  - 道路標識 4×2 透過切り抜き JIS アトラス（8 種: 最高速度40/50・駐車禁止・駐停車禁止・横断歩道・止まれ・一方通行・転回禁止）。
  - バス停 2×2 電照時刻表・路線図アトラス（4 種: 都営バス・東急バス・ハチ公バス・丸の内シャトル）。
  - ブラウザでは 2x スーパーサンプリング Canvas2D、Node/テスト環境では決定論的 `DataTexture` フォールバックを共有キャッシュ生成。
- **新設 `apps/web/src/roads/japaneseStreetPropsSystem.ts`**:
  - `SidewalkNetwork`（SSOT 歩道スパイン）・`LaneGraph`（車線・速度制限・交差点ポリゴン）・エリア判定（`detectDriveArea` / `resolveChunkIdAtPosition` / `SidewalkDistrictPresetId`）を参照し、車道・交差点・横断歩道・JR ガード下・既存 8 系統プロップ＆J1 電柱・建物を回避して配置。
  - 自販機は歩行空間を塞がない歩道外縁（建物寄り）、ガードパイプ・道路標識・コンパクトバス停ポールは縁石寄り施設帯、幅広歩道のバス停シェルターは有効歩行幅確保の上で外縁寄りへ配置。
  - 全プロップを最大 **10 ドローコール** の `InstancedMesh`（ペアパーツ単位で品質プリセット同期し浮遊を防止）へ統合し、時間帯係数連動（`setWindowLightFactor`）で自販機ディスプレイ・バス停電照・標識再帰反射を滑らかに調光。
- **新設 `apps/web/src/city/streetTreeVariation.ts` ＋ `apps/web/src/shaders/treeShader.ts` ＋ `apps/web/src/city/urbanStreetscapeSystem.ts`**:
  - Mulberry32 シード付き乱数で `heightScale`・`crownScaleX` / `crownScaleZ`（自然な楕円非対称性）・`rotationY`・微細傾き・樹種別葉色揺らぎを決定論的に生成。
  - `TokyoStationMap` のコア街路樹（375 本）では `applyStreetTreeVariationToObject` で樹冠・幹を非一様スケールしつつ `Tree_Guard`（御影石植樹桝）を逆スケール＆逆傾き補正して歩道上の水平・実寸を保持。葉色揺らぎは `GinkgoFoliageMaterial` の頂点シェーダーでツリーワールド原点 `(modelMatrix[3].xyz)` ハッシュを算出し、既存の 3 段階風揺れシェーダーおよび `TreeBarkMaterial` との主幹同期スウェイを一切壊さずドローコール増 **+0** で実現。
  - `UrbanStreetscapeSystem` の広域実測街路樹（1,562 本: ケヤキ・サクラ・イチョウ）にも同プロファイルと `InstancedMesh.setColorAt()` を適用（ドローコール増 **+0**）。
- **新設 `apps/web/src/city/japaneseRooftopPropsSystem.ts` ＋ `apps/web/src/city/greaterTokyoExpansion.ts`**:
  - 空調室外機・FRP パネル式高架受水槽・円筒型冷却塔・携帯基地局セクターアンテナ＆パラボラ・塔屋ペントハウスの 5 種をすべて底面原点 `y = 0.000m` の単一マージジオメトリとして構築し、全都市 **5 ドローコール** の `InstancedMesh` へ統合。
  - `isEligibleRooftopBuilding()` でランドマーク・非フラット屋根（勾配/ドーム/尖塔）・江ノ島・低層（`< 9m`）・狭小（`< 6.5m`）を除外し、各建物の実測フラット面 `roofTopY`・回転済みフットプリント内（パラペット内側セットバック・航空障害灯回避）へ厳密密着配置。
  - `setDistrictSuppression()` を東京コア・大東京外周の PLATEAU GLB 置換抑止と完全同期し、さらにロード済み PLATEAU GLB の `PlateauRooftop` 水平三角形（`normal.y > 0.96`）インセンターへ直接装着する `attachPlateauGlbRooftopProps()` により凹多角形屋根でもはみ出し・宙浮きゼロを数学的に保証。

## 2. 全都市実測メトリクス（seed = 20261227）
- **日本固有街路プロップ（計 3,292 個）**:
  - 自動販売機（発光面あり）: **638 台**（赤 165 / 青 150 / 白緑お茶 151 / 濃紺珈琲 172）＋ 空き缶リサイクルボックス **369 基**（皇居お堀沿いは 0 台）
  - 歩行者用ガードパイプ: **1,524 モジュール**（渋谷シルバー 799 / 丸の内・銀座・皇居ブロンズ 704 / 都心標準白 21）
  - 道路標識（8 種 JIS 透過アトラス）: **623 基**（最高速度40: 38 / 50: 75 / 駐車禁止: 135 / 駐停車禁止: 154 / 横断歩道: 118 / 止まれ: 17 / 一方通行: 19 / 転回禁止: 67）
  - バス停: **138 箇所**（上屋シェルター **42 基** ＋ コンパクトポール **96 基**；都営 68 / 東急 45 / 丸の内シャトル 13 / ハチ公 12）
- **街路樹個体差**:
  - コア並木（イチョウ）: **375 本**（`heightScale: 0.863..1.212`, `crownScaleX: 0.827..1.261`, `crownScaleZ: 0.798..1.302`, `hueShift: -0.998..+0.985`）
  - 広域実測オープンデータ街路樹（ケヤキ・サクラ・イチョウ）: **1,562 本**
- **屋上プロップ（適格 2,463 棟 / 候補 2,473 棟・ランドマーク除外 10 棟、計 11,431 基）**:
  - 空調室外機: **6,121 基** / 塔屋ペントハウス: **1,872 基** / 通信アンテナ: **1,653 基** / FRP 高架受水槽: **1,209 基** / 円筒冷却塔: **576 基**
- **ドローコール増分（品質プリセット連動）**:
  - **High**: `+15` ドローコール（街路プロップ 10 + 屋上プロップ 5 + 街路樹 0）
  - **Medium**: `+10` ドローコール（街路プロップ 7 + 屋上プロップ 3 + 街路樹 0）
  - **Low**: **`+3` ドローコール**（街路プロップ最小骨格 3 + 屋上プロップ 0 + 街路樹 0）
