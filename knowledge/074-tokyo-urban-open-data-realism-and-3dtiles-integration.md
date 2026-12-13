---
title: 大東京マルチソース実測オープンデータ統合・街並みリアル化・PLATEAU 3D Tiles ストリーミング
status: active
tags:
  - architecture
  - open-data
  - graphics
  - plateau-lod
  - streaming
  - blender
  - roads
  - testing
trust_signals:
  verified_date: 2026-12-11
  author: antigravity
  verification_method: Blender 360-degree 2-pass visual convergence review + just format-code + just verify-all (39 files / 290 tests) + just build-pages + live WebGL2 multi-area browser visual audit
  test_command: just verify-all
  verification_status: verified
---

# 大東京マルチソース実測オープンデータ統合・街並みリアル化・PLATEAU 3D Tiles ストリーミング

## 1. 背景と課題

従来の大東京 6 ドライブエリアは、PLATEAU 2025 建築モデル（`bldg` LOD1 ベース＋3種汎用ベイクテクスチャ）、GSI DEM5A（渋谷一部のみ）、単一樹種のイチョウ街路樹（`street_tree.glb`）、およびセダン単一形状の NPC 交通流で構成されていたため、以下のリアリティ課題が残っていた。

1. **地表面・遠景の単色グレー感**: 道路や建物の外周・公園・線路敷・遠景の地面が単色ベースで、実在の航空写真的な情報密度が不足していた。
2. **PLATEAU 未活用レイヤー（LOD2 実写・橋梁・都市設備・植生）と外周28チャンクの箱建築**: 全6地区 GLB の外側エリアや高架橋・実写ファサードを動的に補完する 3D Tiles ストリーミング基盤がなかった。
3. **日本の街らしさ（業種別店舗看板・多樹種街路樹・電柱/架空線・自販機・室外機・公園）の不足**: 実在 POI・東京都街路樹・用途地域/無電柱化区分に基づく沿道ディテールがなかった。
4. **交通の多様性と鉄道の不在**: 山手線・銀座線・東海道新幹線・ゆりかもめ等の実測鉄道走行および都営/東急バス・JPN TAXI・商用バン等の路線別交通センサス混成比が未導入だった。
5. **建築窓の平面感と接地感**: ビル窓が平面テクスチャのみで、建物足元の接地影（Contact AO）や道路の車線中央オイル帯・縁石 Gutter AO が不足していた。

---

## 2. 統合オープンデータパイプライン（`scripts/fetch_urban_open_data.py` / `just fetch-urban-data`）

単一の PEP 723 Python スクリプトで以下 5 系統の実測公的・オープンデータを取得し、[`apps/web/public/data/tokyo_urban_opendata.json`](../apps/web/public/data/tokyo_urban_opendata.json)（Zod 検証 [`apps/web/src/openData/urbanOpenData.ts`](../apps/web/src/openData/urbanOpenData.ts)）および空中写真モザイクへ正規化した。

| データソース | ライセンス / 取得元 | 収録実績 |
| :--- | :--- | :--- |
| **国土交通省 Project PLATEAU 2025** | CC BY 4.0（Data Catalog GraphQL API） | 東京12区（千代田/中央/港/新宿/台東/墨田/江東/品川/目黒/世田谷/渋谷/中野）の `bldg` LOD2（テクスチャ付き）・`brid` 橋梁 LOD2・`veg` 単独木 LOD3・`frn` 都市設備 LOD3・`urf` 用途地域 URL カタログ |
| **東京都建設局「都道の街路樹」CSV** | CC BY 4.0（`tokyo_gairoju.csv`） | 全6エリア計 **1,680本** の実測街路樹（樹種・樹高・枝張・路線名・WGS84座標） |
| **OpenStreetMap (Overpass API)** | ODbL（マルチミラー自動フォールバック） | 全6エリアの実在店舗 POI **739件**・鉄道線路 **127本**・公園緑地 **128箇所**・バス停 **186箇所**・電柱座標 |
| **国土地理院 地理院タイル (`dem1a_png` / `seamlessphoto`)** | 国土地理院コンテンツ利用規約 | 大東京 `33×25` グリッド（**718/825点 DEM1A 1mメッシュ実測ヒット**）＋広域空中写真モザイク [`tokyo_aerial_base.jpg`](../apps/web/public/textures/tokyo_aerial_base.jpg)（2048px）＆丸の内専用 [`marunouchi_aerial_base.jpg`](../apps/web/public/textures/marunouchi_aerial_base.jpg)（1024px） |
| **国土交通省 道路交通センサス** | 政府標準利用規約 | 国道246号・明治通り・環七・山手通り・日比谷通り・昭和通り・丸の内仲通り・晴海通りの 8 主要幹線プロファイル（交通量密度・大型/バス/タクシー比率） |

---

## 3. Blender 3D 街並みアセット制作と 360 度 2 パス収束レビュー

[`blender/scripts/generate_urban_assets.py`](../blender/scripts/generate_urban_assets.py)（`just generate-urban-assets`）を新設し、以下 3 本の Draco 圧縮 GLB を生成して [`apps/web/public/config/assets.yml`](../apps/web/public/config/assets.yml) へ登録した。

- [`apps/web/public/models/street_tree_zelkova.glb`](../apps/web/public/models/street_tree_zelkova.glb): ケヤキ街路樹（箒状 V 字主枝＋立体楕円葉クラスター＋御影石保護桝）
- [`apps/web/public/models/street_tree_sakura.glb`](../apps/web/public/models/street_tree_sakura.glb): ソメイヨシノ街路樹（横張りうねり枝ぶり＋淡桜色花房クラスター＋御影石保護桝）
- [`apps/web/public/models/urban_street_props.glb`](../apps/web/public/models/urban_street_props.glb): 日本のコンクリート電柱（V字ブレース・碍子6連・柱上変圧器＆放熱フィン＆高圧リード線・黄黒反射帯・街区板）・自動販売機（3段発光ショーケース・ボトルキャップ付き24本・青/赤ボタン帯・電子マネーリーダー）・エアコン室外機（ファンガードグリル・背面熱交換器フィン）

**360度収束レビュー結果**:
- Pass 1（全23アングル）で検出した「葉カードのひし形感・密度不足」「電柱のV字ブレース/リード線不足」「自販機のボタン帯/キャップ不足」「室外機背面の平坦さ」を Pass 2 で全面修正し、正面・背面・側面・斜め・俯瞰・接写すべてで破綻ゼロへ収束させた。

---

## 4. 新設ランタイムシステムとフォトリアルシェーダー強化

1. **PLATEAU 3D Tiles 1.0 ストリーミング（[`apps/web/src/openData/plateau3dTilesStreamer.ts`](../apps/web/src/openData/plateau3dTilesStreamer.ts)）**:
   - `.b3dm` ヘッダ／FeatureTable／BatchTable 解析と `CESIUM_RTC` 拡張の安全除去により、Three.js 標準 `GLTFLoader` + `DRACOLoader` でネイティブ高速デコード。
   - `computeB3dmLocalTransformMatrix` で ECEF → ENU → 単一右手法線 GIS 座標系 (`+X=東, +Y=上, -Z=北`) へ 1m 未満精度で変換。
   - **建物宙浮き防止アーキテクチャ（2026-12-11 修正）**:
     - 初版では `.b3dm` の東京湾平均海面基準標高 `T.P.`（渋谷外周・青山・六本木・新宿・第一京浜外周 `X:439, Z:-1508` 付近で `+20m〜+45m`）をそのままローカル `Y` 座標へ出力していたため、実ブラウザで配信された PLATEAU 建物・橋梁タイルが走行地面（`y = 0`）の上空 15m〜40m に宙浮きする不具合があった。
     - `groundB3dmSceneToWorldTerrain()` を新設し、タイル内の全プリミティブ（無テクスチャ下層 `Primitive 0` ＋実写テクスチャ上層 `Primitive 1`）をワールド空間へベイクした上で、**タイル横断の `_batchid`（未付与時は 1cm 量子化頂点ウェルディング＋Union-Find 連結成分）単位で建物 1 棟の統合 AABB・底面 `minY` を実測し、全プリミティブへ単一の `deltaY = sampleGroundY(cx, cz) - 0.65m - minY` を適用して厳密接地**させる 3 パス方式へ刷新した。これにより傾斜地タイルやマルチプリミティブ高層ビルでも全棟の宙浮き・上下ズレを構造的にゼロにしている。
     - さらに建物単位の統合除外判定（既存 6 地区 GLB 重複・丸の内回転座標系 `MARUNOUCHI_ROTATED_FRAME_EXCLUSION`・中心＋四隅での `isBlockedByRoad` 車道侵入回避）、無テクスチャ壁へのコンクリート調色味付与、および `hybrid` モードでの孤立橋梁スラブ (`brid_lod2`) 無効化・`full_lod2` での橋脚なし空中スラブ除外を導入した。
   - 既定 `hybrid` モード（既存 6 地区 GLB 外側の `bldg` LOD2 実写）と `full_lod2` / `off`（URL クエリ `?plateau3dtiles=full|hybrid|off` 対応）、品質別 LRU キャッシュ、オフライン無害フォールバックを完備。
2. **GSI 空中写真グラウンド（[`apps/web/src/city/gsiAerialGroundSystem.ts`](../apps/web/src/city/gsiAerialGroundSystem.ts)）**:
   - オフライン保証の広域・丸の内モザイク適用＋渋谷 DEM5A 地形メッシュへの正規化 UV 投影＋オンライン時カメラ周辺 3×3 枚の zoom=16 `seamlessphoto` タイル動的ストリーミング。
3. **日本の街並みディテール（[`apps/web/src/city/urbanStreetscapeSystem.ts`](../apps/web/src/city/urbanStreetscapeSystem.ts)）**:
   - 実在 OSM POI 連動の 10 業種日本語 CanvasTexture 縦型突き出し電飾袖看板、東京都街路樹 1,680 本の樹種別 InstancedMesh 配置、非無電柱化エリア（三軒茶屋・押上/墨田）の電柱＆カテナリー架空電線、沿道自販機・室外機、OSM 公園芝生を展開。`TokyoStationMap.isPointOnDrivableRoad()` により全配置物の車道侵入ゼロを保証。
4. **実路線鉄道＆センサス連動モビリティ（[`apps/web/src/city/urbanTransitSystem.ts`](../apps/web/src/city/urbanTransitSystem.ts), [`apps/web/src/city/npcTrafficSystem.ts`](../apps/web/src/city/npcTrafficSystem.ts)）**:
   - JR 山手線（E235系）・東京メトロ銀座線（1000系）・東海道新幹線（N700S）・ゆりかもめ（7500系）・東武スカイツリーライン・東急世田谷線（300系）の複数両編成が実測軌道上を走行。
   - **電車宙浮き防止アーキテクチャ（2026-12-11 修正）**:
     - 初版実装では以下の 4 要因により「電車が宙を走る」視覚破綻が発生していた:
       1. `UrbanTransitSystem` が車両メッシュのみを `y = 7.2〜12.2m` に描画し、高架橋桁・橋脚・レールを一切生成していなかった。
       2. 渋谷の象徴 JR 軌道が既存 `RoadInfra_ShibuyaJrGuardUnderpassGroup`（`CatmullRomCurve3` / スラブ上面 `terrainY + 9.05m`）から東側へ約 50m・標高もズレており、銀座線も `ShibuyaGinzaLineStationVault`（`+15.20m`）から外れていた。
       3. OSM で東急世田谷線（地上路面電車）に `railway=light_rail` が付いていたため `classify_rail_line` が `yurikamome`（高架 `11.5m`）へ誤分類していた。
       4. 車体に台車（bogie）がなく底面が約 `0.47m` 浮いていたほか、軌道終端で車体半長分がはみ出す余地があった。
     - 対策として、(a) 渋谷 JR 山手線複線を `RoadInfra_ShibuyaJrGuardUnderpassGroup` と 100% 同一の 72 分割弧長曲線・中心線標高 (`+9.05m + 0.14m`) へ厳密同期、(b) 渋谷銀座線を駅舎内 (`X <= -773.5`) は既存床面 (`+15.20m`) 上のレールのみ、東口延伸部はヒカリエ北側回避の自前高架橋へ切替、(c) 全高架路線を `20m` 以下へ細分割して高架桁 (`UrbanRailViaductDeck`)・防音パラペット (`UrbanRailParapets`)・スチールレール (`UrbanRailSteelRails`)・24m 間隔の地面接地コンクリート橋脚 (`UrbanRailPiers`)・車道跨ぎ門型ラーメン横梁 (`UrbanRailPortalCrossbeams`) を 1:1 自動構築、(d) 世田谷線を `setagaya` (`isElevated: false`) に分類修正し地上バラスト道床 (`UrbanRailBallastBed`) へ接地、(e) 台車 (`UrbanTrainsBogies`, `min.y = 0`) 追加＋車体半長マージン可視化＋`getTrackSupportAudit()` による構造監査を導入した。
   - `NpcTrafficSystem` を 6 → 9 InstancedMesh レイヤーへ拡張し、道路交通センサスと時間帯に応じた都営バス・東急バス・JPN TAXI（発光行灯）・商用バン・一般乗用車のリアルな混成交通を実現。
5. **フォトリアルシェーダー強化（[`apps/web/src/shaders/buildingInteriorShader.ts`](../apps/web/src/shaders/buildingInteriorShader.ts), [`apps/web/src/roads/japaneseRoadMaterial.ts`](../apps/web/src/roads/japaneseRoadMaterial.ts)）**:
   - 統一建築シェーダー (`arch_3d_tex_unified_v4`) へ **3D 視差 Interior Mapping**（天井ベースライト・床・奥壁・ブラインドの擬似 3D レイキャスト）と **建築足元 Contact AO** を注入。
   - 路面シェーダー (`japanese-road-mat-3d-*-v6`) へ **車線中央オイル染み帯** と **縁石際 Gutter AO** を追加。

---

## 5. 検証結果（Trust Signals）

- **単体テスト**: [`apps/web/src/tests/urbanOpenDataRealism.test.ts`](../apps/web/src/tests/urbanOpenDataRealism.test.ts) にて全軌道支持監査 (`unsupportedFloatingTracks === 0`, `maxWheelToRailGapM < 1e-5`, 渋谷 JR ガード・銀座線駅舎床面標高同期、世田谷線地上分類、門型ラーメン橋脚生成) および PLATEAU 3D Tiles 1 棟単位接地監査 (`floatingBuildings === 0`, `_batchid`・Union-Find 頂点ウェルディング・車道/除外領域/空中橋梁スラブ除外) を含む全 **39 テストファイル / 291 テスト** PASS。
- **品質ゲート**: `just format-code` / `just verify-all`（`actionlint`, `pinact`, `okf-lint`, `tsc`, `oxlint`, `oxfmt`, `ruff`, `vitest`, `vite build`）および `just build-pages` 全通過。
- **実機 WebGL2 ブラウザ検証**: ローカルプレビューにて渋谷（昼・夕暮れ）・お台場（昼）・東京駅丸の内（昼）・三軒茶屋（昼・夜間）および第一京浜外周（`X:439.1..650.0, Z:-1508.2..-1900.0`）で描画確認。WebGL シェーダーエラー・コンソールエラー 0 件、渋谷銀座線の M 字アーチ駅舎〜高架桁密着走行、お台場ゆりかもめ高架橋＋24m間隔接地橋脚、第一京浜外周での実測 PLATEAU 2025 ライブ配信 889〜1,949 棟・渋谷外周 648 棟のすべてで `floatingBuildingCount: 0` / `maxFloatAboveGroundM: 0` を確認。
