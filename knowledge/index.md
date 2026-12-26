---
title: Knowledge Index
status: active
tags:
  - architecture
trust_signals:
  verified_date: 2026-12-27
  author: antigravity
---

# Knowledge Index

本リポジトリにおける設計・知見・検証記録（OKF: Open Knowledge Format）のインデックス。
検証は `node scripts/lint-knowledge.mjs` で実行できる。

---

## 現行アーキテクチャ SSOT（Active: 85本）

### 全体刷新・都市・オープンワールド・PLATEAU / 渋谷
- [102-streetscape-j4-street-props-rooftops.md](./102-streetscape-j4-street-props-rooftops.md): 日本の街並み J4 街路プロップ密度と屋上（自販機・ガードパイプ・道路標識・バス停・街路樹個体差・屋上設備）
- [101-streetscape-j3-facade-ground-floor.md](./101-streetscape-j3-facade-ground-floor.md): 日本の街並み J3 ファサードと1階（窓グリッド個体差・時間帯連動ランダム窓明かり・色差/汚れグラデーション・1階エリア別作り分け）
- [095-privacy-opt-in-location-share-url.md](./095-privacy-opt-in-location-share-url.md): 緯度経度プライバシー保護 — 走行中 URL 自動同期廃止と明示的共有 URL 生成・ログからの精密座標除去
- [094-enoshima-all-viewpoints-drivable-network.md](./094-enoshima-all-viewpoints-drivable-network.md): 江ノ島・鎌倉 全11歩行視点＆片瀬江ノ島駅・全島参道 ドライブ完全対応（SSOT 8連絡路・浜降り/駅連絡スロープ・女坂/山頂南弧/西尾根〜稚児ヶ淵〜岩屋・17地点実Rapier走行＆登坂検証）
- [092-startup-large-data-consent-gate.md](./092-startup-large-data-consent-gate.md): 起動前 大容量データ通信確認ダイアログと超軽量エントリ分離（同意前 0 バイト遮断・3言語対応・次回省略保存）
- [091-enoshima-continuous-coastal-drive-overhaul.md](./091-enoshima-continuous-coastal-drive-overhaul.md): 江の島 連続シーサイドドライブ改修 — R134〜江の島大橋〜湘南港ヨットハーバー連続舗装・Rapier 4輪接地/ガードレール物理統合・JDM沿岸交通・運転優先UX
- [090-enoshima-photoreal-modeling-pbr-overhaul.md](./090-enoshima-photoreal-modeling-pbr-overhaul.md): 江の島 フォトリアル刷新 — Blender PBR 造形・アーキテクチャ/植物キット・トライプラナー地形/建物・IGN 雲 & 距離減衰海波（2ラウンド収束）
- [089-enoshima-full-island-plateau-3dtiles11.md](./089-enoshima-full-island-plateau-3dtiles11.md): 江の島全域対応 — 8m DEM1A・3D Tiles 1.1 (.glb)・11ランドマーク・距離場サーフフォーム・11視点/3ドライブワープ（3ラウンド収束）
- [088-enoshima-kamakura-plateau-hdr-gi-bodycam.md](./088-enoshima-kamakura-plateau-hdr-gi-bodycam.md): 江ノ島・鎌倉高校前1号踏切 PLATEAU 25自治体統合・HDR GI/相模湾シェーダー・Bodycam 歩行モード（3ラウンド実写比較収束）
- [084-plateau-all-roads-and-buildings-23-wards-physics.md](./084-plateau-all-roads-and-buildings-23-wards-physics.md): Project PLATEAU 2025 全23区・全道路MVT立体化・建物Rapier物理衝突・層別LRU・40km×40km地盤統合
- [083-plateau-2025-all-23-wards-22-layers-utilization.md](./083-plateau-2025-all-23-wards-22-layers-utilization.md): Project PLATEAU 2025 全23区・全22データセット種別統合活用基盤（10層3D Tiles・MVT都市計画・GeoJSON/CZML防災・テーマ着色）
- [082-open-world-progressive-multilayer-map-streaming.md](./082-open-world-progressive-multilayer-map-streaming.md): オープンワールド型プログレッシブ起動＆3層マルチレイヤーマップストリーミング基盤（非ブロッキング構築・並列先読み・出現補間）
- [081-shibuya-outer-taper-spawn-grounding-fix.md](./081-shibuya-outer-taper-spawn-grounding-fix.md): 渋谷外周コサインテーパー帯の地下スポーン・奈落落下・東京駅強制ワープ修正（sampleWorldGroundY SSOT 化）
- [079-shibuya-boundary-aerial-ground-submersion-fix.md](./079-shibuya-boundary-aerial-ground-submersion-fix.md): 渋谷東端境界の空中写真タイル突き抜け・地面めり込み修正（zoom=16 細分割・丸の内境界クリップ・外周リム補間）
- [075-photorealistic-texture-overhaul-and-hidpi-crispness.md](./075-photorealistic-texture-overhaul-and-hidpi-crispness.md): 全テクスチャ実写刷新・2Kベクター標識化・2xスーパーサンプリング＆HiDPI鮮明化オーバーホール
- [074-tokyo-urban-open-data-realism-and-3dtiles-integration.md](./074-tokyo-urban-open-data-realism-and-3dtiles-integration.md): 大東京マルチソース実測オープンデータ統合・街並みリアル化・PLATEAU 3D Tiles ストリーミング
- [073-all-maps-plateau-2025-multi-district-integration.md](./073-all-maps-plateau-2025-multi-district-integration.md): Project PLATEAU 2025 全6ドライブエリア全面展開（Blender マルチ地区 LOD GLB & 統合ランタイム）
- [069-full-modernization-overhaul.md](./069-full-modernization-overhaul.md): 全面モダン化リファクタリング（Phase 0〜3: 品質・単一GIS座標系・描画/物理/GLB最適化・テスト＆OKF基盤刷新）
- [068-greater-tokyo-tenfold-expansion-86sqkm-open-world.md](./068-greater-tokyo-tenfold-expansion-86sqkm-open-world.md): 大東京10倍大拡張（86.0km²・48空間チャンク・125km超幹線網・2,200棟ビル・7大ランドマーク）アーキテクチャ
- [028-open-world-chunk-streaming-and-memory-management.md](./028-open-world-chunk-streaming-and-memory-management.md): オープンワールド型空間チャンクストリーミングとメモリバジェット管理アーキテクチャ
- [015-tokyo-plateau-and-gsi-open-data.md](./015-tokyo-plateau-and-gsi-open-data.md): 東京都 Project PLATEAU (千代田区 13101) & 国土地理院 (GSI DEM5A / 道路中心線) オープンデータ統合
- [056-shibuya-true-1to1-gis-non-mirrored-sloped-overhaul.md](./056-shibuya-true-1to1-gis-non-mirrored-sloped-overhaul.md): 渋谷エリア非鏡像 1:1 GIS 座標系・DEM5A 谷地形・構造物リアル化オーバーホール
- [065-shibuya-plateau-20-tile-full-density-and-lod-sync.md](./065-shibuya-plateau-20-tile-full-density-and-lod-sync.md): 渋谷PLATEAU公式20リーフタイル全面展開・斜面誤削除解消・歩道外縁セットバック・LOD2スカイライン刷新
- [066-shibuya-plateau-3d-architectural-modeling-and-3tier-lod.md](./066-shibuya-plateau-3d-architectural-modeling-and-3tier-lod.md): 渋谷PLATEAU全4,159棟のBlender 3D建築モデリング・3段階距離LOD・Draco配信最適化
- [067-shibuya-plateau-lod-baked-textures-and-uv-convergence.md](./067-shibuya-plateau-lod-baked-textures-and-uv-convergence.md): 渋谷PLATEAU建築の3D-to-LODテクスチャベイク基盤・整数スパンUV同期・夜間窓専用発光収束
- [019-google-shibuya-office-shibuya-stream.md](./019-google-shibuya-office-shibuya-stream.md): 渋谷ストリーム実写ベース Blender 3Dモデリング・3Dテクスチャ・曲線道路オープンデータ統合・タイトル画面＆30fps最適化
- [041-shibuya-scramble-crossing-and-hachiko-plaza.md](./041-shibuya-scramble-crossing-and-hachiko-plaza.md): 渋谷スクランブル交差点（五差路・対角線X字型横断歩道・ハチ公前広場）の完全カバーと都市オープンデータ・3Dインフラ統合
- [042-shibuya-hikarie-center-gai-and-landmarks.md](./042-shibuya-hikarie-center-gai-and-landmarks.md): 渋谷ヒカリエ・センター街（バスケットボール通り）および周辺主要ランドマーク群の3Dモデリング・実写テクスチャ・道路網完全カバー
- [048-shibuya-clean-building-textures-and-uv-noise-elimination.md](./048-shibuya-clean-building-textures-and-uv-noise-elimination.md): 渋谷ビル群テクスチャの人物・雑多ノイズ除去、PLATEAU UV モアレ解消、およびシェーダー・GLB 全面クリーン化
- [050-shibuya-109-scramble-square-photorealistic-modeling-and-signage.md](./050-shibuya-109-scramble-square-photorealistic-modeling-and-signage.md): SHIBUYA 109・渋谷スクランブルスクエアのフォトリアル3Dモデリング・実写テクスチャ・夜間発光サイネージ刷新

### 道路・車線・歩道・信号・8系統インフラ
- [100-streetscape-j2-road-japan.md](./100-streetscape-j2-road-japan.md): 日本の街並み J2 道路の日本化（路面標示摩耗・止まれ・矩形補修パッチ・4種マンホール・側溝グレーチング・線状/点状点字ブロック・縁石明度差＆接地AO）
- [099-streetscape-j1-utility-poles.md](./099-streetscape-j1-utility-poles.md): 日本の街並み J1 電柱（InstancedMesh）＋カテナリー架空電線ネットワーク（エリア別密度・丸の内地中化・品質LOD連動）
- [072-realtime-driving-rule-system-and-cross-domain-law-engine.md](./072-realtime-driving-rule-system-and-cross-domain-law-engine.md): リアルタイム交通ルール・安全運転評価システムと4系統横断道路法令ルールエンジン拡充
- [071-japanese-road-rule-engine.md](./071-japanese-road-rule-engine.md): 日本の道路交通法・道路構造令・標識令 準拠ルールエンジン設計と全系統再構築
- [070-japanese-road-traffic-law-lane-system.md](./070-japanese-road-traffic-law-lane-system.md): 日本の道路交通法・標識令・道路構造令 準拠車線システム統一設計
- [002-japanese-road-system.md](./002-japanese-road-system.md): 日本の道路生成システムと路面表現（視覚的凸凹と物理的平坦化）
- [045-elimination-of-invisible-colliders-and-road-clearance.md](./045-elimination-of-invisible-colliders-and-road-clearance.md): 道路網における「見えない壁」の完全根絶と道路空間クリアランス設計
- [047-shibuya-road-network-connectivity-and-geometry-polish.md](./047-shibuya-road-network-connectivity-and-geometry-polish.md): 渋谷広域道路網の全線接続保証（GLB三角形スライス監査・高架橋脚/ヒカリエ/宮下パーク退避）および主要ビル1Fファサード刷新
- [049-shibuya-spline-road-pbr-jr-guard-underpass-and-radial-infrastructure.md](./049-shibuya-spline-road-pbr-jr-guard-underpass-and-radial-infrastructure.md): 渋谷スプライン曲線道路網のPBRアスファルトシェーダー刷新、JR渋谷駅高架橋の常時表示リアル造形、および放射状道路インフラの安全配置
- [055-road-and-sidewalk-architecture-overhaul.md](./055-road-and-sidewalk-architecture-overhaul.md): 道路作成システム・歩道断面幾何学・交差点隅切りの統合刷新
- [057-unified-lane-profile-junction-topology-and-batched-markings.md](./057-unified-lane-profile-junction-topology-and-batched-markings.md): 統一車線プロファイル・交差点トポロジー自動クリッピング・バッチ路面標示アーキテクチャ
- [058-unified-traffic-signal-system-and-phase-interlock.md](./058-unified-traffic-signal-system-and-phase-interlock.md): 統一交通信号作成システム・交差点トポロジー連動配置・排他フェーズ制御
- [059-unified-sidewalk-creation-system.md](./059-unified-sidewalk-creation-system.md): 統一歩道作成システム・共有マテリアルキャッシュ・交差点切下げスロープ・集水桝・歩道ネットワーク SSOT
- [060-japanese-road-8-system-infrastructure.md](./060-japanese-road-8-system-infrastructure.md): 日本の道路全8系統インフラ統合アーキテクチャ（照明・防護安全・路面インフラ・沿道ファニチャー・統合監査）
- [064-intersection-sidewalk-continuity-and-arbitrary-angle-connectors.md](./064-intersection-sidewalk-continuity-and-arbitrary-angle-connectors.md): 交差点歩道の完全連続化・L字外周歩道・T字端キャップクリッピング・任意角度歩道コネクタ設計

### 車両・物理・当たり判定・コックピット
- [094-road-fall-through-enoshima-dem-and-trimesh-anti-tunneling-fix.md](./094-road-fall-through-enoshima-dem-and-trimesh-anti-tunneling-fix.md): 道路すり抜け落下の根絶（江ノ島 R134 連続厚肉スラブ化・リージョン全域 Trimesh・道路下彫り込み・VehiclePhysics 片面 Trimesh 貫通ガード＆実路面高リスポーン）
- [093-cockpit-camera-one-frame-lag-seat-clipping-fix.md](./093-cockpit-camera-one-frame-lag-seat-clipping-fix.md): 走行中コックピット視点の 1 フレーム遅延による運転席シート・ヘッドレストめり込み修正（更新順序是正＋CameraController 構造的同期ガード）
- [087-ai-traffic-rule-strict-compliance.md](./087-ai-traffic-rule-strict-compliance.md): AI（自動運転 & NPC 交通車両）交通規則完全遵守修正（赤停止線誤発進根絶・途中3D信号空間連携・事前合図・標識323/330先読み・停車TTC）
- [085-autonomous-driving-ai-v2-stanley-ttc-rule-compliance.md](./085-autonomous-driving-ai-v2-stanley-ttc-rule-compliance.md): 自動運転AI v2（Stanley×Pure Pursuit×曲率FF・予測TTC/AEB・完全法規準拠・勾配/路面適応・走行スタイル）
- [080-npc-vehicle-physical-collision-system.md](./080-npc-vehicle-physical-collision-system.md): NPC 交通車両との Rapier 3D 物理衝突判定システム（キネマティックコライダー・ルーフ乗り上げ防止・ハザード停止・衝撃音連携）
- [078-player-vehicle-autopilot-system.md](./078-player-vehicle-autopilot-system.md): プレイヤー自車オートパイロットシステム（PlayerAutopilotController・Pure Pursuit × IDM × MOBIL・手動即座オーバーライド）
- [077-npc-autonomous-driving-ai-overhaul.md](./077-npc-autonomous-driving-ai-overhaul.md): NPC 交通車両の AI 自動運転高度化（IDM・3次ベジェ右左折・MOBIL車線変更・右直譲り・大東京外縁幹線網統合）
- [076-blender-all-vehicles-npc-and-rail-modeling.md](./076-blender-all-vehicles-npc-and-rail-modeling.md): 全車両 Blender 3Dモデリング（NPC 4車種・都市鉄道 3車種6アーキタイプ）と 360度収束レビュー統合
- [061-blender-toyota-crown-sedan-class-a-sculpted-overhaul.md](./061-blender-toyota-crown-sedan-class-a-sculpted-overhaul.md): Blender MCP トヨタ クラウン セダン (AZSH32) Class-A 曲面オーバーホールと4ラウンド360度収束レビュー
- [062-crown-sedan-realistic-vehicle-mass-and-dynamics.md](./062-crown-sedan-realistic-vehicle-mass-and-dynamics.md): トヨタ クラウン セダン (AZSH32, 1,980 kg FR) 実車質量・重心・慣性モーメント・荷重移動物理オーバーホール
- [063-comprehensive-object-and-glb-trimesh-collisions.md](./063-comprehensive-object-and-glb-trimesh-collisions.md): 都市・道路・GLB建築物全域の当たり判定網羅修正と地上帯 Trimesh コライダー統合
- [031-cockpit-depth-masked-motion-blur-and-road-props.md](./031-cockpit-depth-masked-motion-blur-and-road-props.md): 深度バッファマスクによる車内インテリア除外モーションブラーと日本の道路交通法準拠プロップ改修
- [032-cockpit-mirrors-backface-culling-and-frame-cadence.md](./032-cockpit-mirrors-backface-culling-and-frame-cadence.md): 車内ルームミラー・左右ドアミラーの描画バジェット階層化と BMesh 法線カリング防止設計

### シェーダー・描画・天候・ライティング
- [107-photoreal-pr8-finishing.md](./107-photoreal-pr8-finishing.md): フォトリアル化 PR8 仕上げ（植生2層風揺れ＋影用 customDepthMaterial 同期＋alpha coverage 保存ミップ＆alphaToCoverage・PLATEAU LOD1/LOD2 窓 emissive 色温度補完・動的解像度スケーリング）
- [106-photoreal-pr6-planar-reflection.md](./106-photoreal-pr6-planar-reflection.md): フォトリアル化 PR6 雨天反射（1平面 Planar Reflection・水たまりマスク連動・レイヤー絞り込み・wetRoad 係数実測寄せ・SSR 不採用判断）
- [105-photoreal-pr7-grading-fog.md](./105-photoreal-pr7-grading-fog.md): フォトリアル化 PR7 グレーディング＋大気（時間帯別 32^3 3D LUT クロスフェード・グレイン/ビネット/周辺色収差統合最終パス・height fog 空色連動＆距離デサチュレーション）
- [104-photoreal-pr4-gtao.md](./104-photoreal-pr4-gtao.md): フォトリアル化 PR4 GTAO（Ground-Truth AO・シーン深度再利用・品質プリセット解像度連動・遠景フェード）
- [103-photoreal-pr3-csm-shadows.md](./103-photoreal-pr3-csm-shadows.md): フォトリアル化 PR3 CSM シャドウ（Cascaded Shadow Maps・カスケード別バイアス・カスタムシェーダー分離・品質プリセット連動）
- [098-photoreal-pr5-ground-texture.md](./098-photoreal-pr5-ground-texture.md): フォトリアル化 PR5 地面の質感（異方性フィルタ最大化・タイリング解消・航空写真境界グラデーション帯）
- [097-photoreal-pr2-ibl-pmrem.md](./097-photoreal-pr2-ibl-pmrem.md): フォトリアル化 PR2 IBL（スカイ→PMREM ベイク・時間帯×天候 intensity・主要 PBR マテリアル調整）
- [096-photoreal-pr1-renderer-foundation.md](./096-photoreal-pr1-renderer-foundation.md): フォトリアル化 PR1 レンダラー土台（ACES露出テーブル・colorSpace監査・EffectComposer HalfFloat+MSAA+OutputPass）
- [086-shader-and-render-pipeline-optimization.md](./086-shader-and-render-pipeline-optimization.md): シェーダー＆描画パイプライン包括最適化（動的パスバイパス・Luma-in-Alpha FXAA・雲2D FBM 95%削減・3D帯域半減・ALUハッシュ・プログラム統合）
- [004-puddle-shader.md](./004-puddle-shader.md): 物理ベース水たまりシェーダーと動的雨滴リップル法線表現
- [005-windshield-raindrop-shader.md](./005-windshield-raindrop-shader.md): フロントガラス雨粒シェーダーと動的ワイパー払拭・風圧シミュレーション
- [006-water-surface-shader.md](./006-water-surface-shader.md): 皇居のお堀（和田倉濠・日比谷濠）とトロコイドGerstner波水面シェーダー
- [007-depth-fog.md](./007-depth-fog.md): 物理ベース高度減衰・大気散乱 深度フォグ（Depth Fog）ポストプロセス
- [008-lens-flare.md](./008-lens-flare.md): 物理オクルージョン連動 光学シネマティック・レンズフレア（Lens Flare）ポストプロセス
- [010-sky-shader.md](./010-sky-shader.md): 物理ベース大気散乱・プロシージャル動的雲・星空 空シェーダー (Atmospheric Dynamic Sky Shader)
- [012-shader-compile-and-normal-matrix-fix.md](./012-shader-compile-and-normal-matrix-fix.md): Three.js フラグメントシェーダーにおける normalMatrix と metalnessFactor コンパイル不整合の解決
- [013-tree-and-foliage-shader.md](./013-tree-and-foliage-shader.md): 行幸通りイチョウ街路樹のBlender CLIモデリングと物理ベース葉っぱシェーダー・木シェーダー
- [017-volumetric-cloud-shader.md](./017-volumetric-cloud-shader.md): 3D Perlin-Worley ボリュメトリック・レイマーチング雲シェーダー (Volumetric Raymarching Cloud Shader)
- [021-three-tier-graphics-quality-settings.md](./021-three-tier-graphics-quality-settings.md): 三段階グラフィック品質プリセット（高 high / 中 medium / 低 low）の描画パイプライン制御設計
- [024-boost-shader-prebuild.md](./024-boost-shader-prebuild.md): `/boost` オプションによる 3D シーン・ポストプロセスシェーダー一括事前プリビルド設計

### Core・アセット管理・UI・入力・音響・CI/CD
- [003-yaml-asset-management.md](./003-yaml-asset-management.md): YAMLアセット管理システムとZodバリデーションアーキテクチャ
- [009-github-pages-deploy.md](./009-github-pages-deploy.md): GitHub Pages 自動デプロイとサブパス配信・SHA Pinning CI/CD パイプライン
- [016-jdm-navigation-time-weather-and-zod-logger.md](./016-jdm-navigation-time-weather-and-zod-logger.md): JDM右ハンドル車内カーナビ・時間帯×天候の直交分離・Zod構造化トレースロガー
- [020-mobile-chrome-touch-controls-and-responsive-hud.md](./020-mobile-chrome-touch-controls-and-responsive-hud.md): モバイル Chrome（縦持ち Portrait・横持ち Landscape）マルチタッチ運転コントローラー・レスポンシブ HUD・適応型 FOV 設計
- [022-multi-language-i18n-browser-locale.md](./022-multi-language-i18n-browser-locale.md): 多言語対応（日本語・英語・中国語）とブラウザ言語自動検出アーキテクチャ
- [023-switch-pro-controller-gamepad-support.md](./023-switch-pro-controller-gamepad-support.md): Nintendo Switch Pro コントローラー (ProCon 1 / HAC-013) 対応と Gamepad API ハイブリッド入力アーキテクチャ
- [025-engine-sound-synthesis.md](./025-engine-sound-synthesis.md): プロシージャル Web Audio API エンジン音響合成（2.5L 直列4気筒マルチステージハイブリッド再現）
- [026-web-asset-management-system.md](./026-web-asset-management-system.md): Web アセット管理システム (`AssetManagerUI`) と `/boost` シェーダー事前プリビルド連携アーキテクチャ

---

## アーカイブ履歴（Superseded: 22本 — 過去イテレーション記録）

以下のドキュメントは後続の設計刷新により上書き済み（frontmatter に `status: superseded` と `superseded_by` を明記）。過去の経緯参照用として保持している。

- [001-architecture-overview.md](./001-architecture-overview.md): 初期アーキテクチャ概要（→ `068`, `016` へ更新）
- [011-tsdown-minify-ghp-deploy.md](./011-tsdown-minify-ghp-deploy.md): tsdown 二重 minify 構成（実測で肥大化のため廃止・`009` へ統合）
- [014-3d-textures-rapier-raycast-vehicle-and-high-precision-modeling.md](./014-3d-textures-rapier-raycast-vehicle-and-high-precision-modeling.md): 初期3Dテクスチャ・車両物理（→ `061`, `062` へ更新）
- [018-toyota-crown-sedan-3d-interior-textures-lighting-and-road-surface.md](./018-toyota-crown-sedan-3d-interior-textures-lighting-and-road-surface.md): 初期クラウン3Dモデリング（→ `061` へ更新）
- [027-urban-grid-street-network-and-intersections.md](./027-urban-grid-street-network-and-intersections.md): 渋谷・丸の内格子グリッド道路網（→ `040`, `057` へ更新）
- [029-mm-precision-car-and-non-overlapping-lane-system.md](./029-mm-precision-car-and-non-overlapping-lane-system.md): 初期ミリ単位車両＆車線システム（→ `061`, `057` へ更新）
- [030-distance-lod-model-optimization.md](./030-distance-lod-model-optimization.md): 初期距離ベースLOD（→ `066` へ更新）
- [033-shibuya-shutoko-landmarks-plateau.md](./033-shibuya-shutoko-landmarks-plateau.md): 渋谷PLATEAU初期統合（→ `065`, `066` へ更新）
- [034-360-degree-convergence-review-and-visual-geometry-refinements.md](./034-360-degree-convergence-review-and-visual-geometry-refinements.md): 渋谷初期360度収束レビュー（→ `056` へ更新）
- [035-shibuya-street-view-photorealistic-building-textures.md](./035-shibuya-street-view-photorealistic-building-textures.md): 渋谷実写テクスチャ初期統合（→ `048`, `067` へ更新）
- [036-shibuya-plateau-dogenzaka-miyamasuzaka-photorealistic-modeling.md](./036-shibuya-plateau-dogenzaka-miyamasuzaka-photorealistic-modeling.md): 渋谷道玄坂・宮益坂初期モデリング（→ `065`, `066` へ更新）
- [037-plateau-lod2-textures-and-distance-lod-optimization.md](./037-plateau-lod2-textures-and-distance-lod-optimization.md): PLATEAU LOD2初期最適化（→ `066`, `067` へ更新）
- [038-tenfold-map-expansion-open-world-tokyo.md](./038-tenfold-map-expansion-open-world-tokyo.md): 初期10倍大拡張設計（→ `068` へ更新）
- [039-shibuya-radial-road-network-and-lod2-alignment.md](./039-shibuya-radial-road-network-and-lod2-alignment.md): 渋谷放射状曲線道路初期移行（→ `056` へ更新）
- [040-shibuya-grid-abolition-and-organic-radial-network.md](./040-shibuya-grid-abolition-and-organic-radial-network.md): 渋谷格子グリッド廃止（→ `056` へ更新）
- [043-complete-elimination-of-shibuya-grid-geometry.md](./043-complete-elimination-of-shibuya-grid-geometry.md): 渋谷残存グリッド根絶（→ `056` へ更新）
- [044-curved-road-markings-and-lane-divider-ribbon-system.md](./044-curved-road-markings-and-lane-divider-ribbon-system.md): 曲線道路標示リボン化（→ `057` へ更新）
- [046-shibuya-plateau-lod-medians-and-floating-geometry-fixes.md](./046-shibuya-plateau-lod-medians-and-floating-geometry-fixes.md): 道玄坂・R246浮遊ジオメトリ修正（→ `065` へ更新）
- [051-shibuya-wgs84-coordinate-fix-gps-bar-and-road-continuity.md](./051-shibuya-wgs84-coordinate-fix-gps-bar-and-road-continuity.md): WGS84緯度反転修正（→ `056` へ更新）
- [052-shibuya-streetview-fidelity-terrain-lanes-signs-jr-guard.md](./052-shibuya-streetview-fidelity-terrain-lanes-signs-jr-guard.md): 渋谷実写比較改修（→ `056` へ更新）
- [053-shibuya-ibl-dem-r246-plateau-360-audit.md](./053-shibuya-ibl-dem-r246-plateau-360-audit.md): 渋谷実写乖離監査（→ `056` へ更新）
- [054-shibuya-swarm-photorealistic-convergence-and-ux.md](./054-shibuya-swarm-photorealistic-convergence-and-ux.md): 渋谷並列収束改修（→ `056` へ更新）
