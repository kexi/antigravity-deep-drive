---
title: 江の島 連続シーサイドドライブ改修（R134〜江の島大橋〜湘南港ヨットハーバー 物理統合＆運転優先UX）
status: active
tags:
  - roads
  - physics
  - vehicle
  - ui
  - testing
trust_signals:
  verified_date: 2026-12-19
  author: antigravity
---

# 江の島 連続シーサイドドライブ改修（R134〜江の島大橋〜湘南港ヨットハーバー）

## 背景と発見された 6 つの物理・UX 課題

江の島・鎌倉高校前エリアで自由にドライブできるよう全面監査した結果、以下の 6 つの実欠陥を特定・修正した。

1. **標高 `y > 0.2m` コライダーの 4 輪レイキャスト除外（最重大）**:
   - `VehiclePhysics.wheelRaycastFilter` は `drivableColliderHandles` 未登録かつ `colPos.y > 0.2m` のコライダーを垂直構造物とみなして除外する設計（ビル・ガードレール乗り上げ防止）。
   - `EnoshimaSceneBuilder` / `EnoshimaIslandBuilder` の R134 延長スラブ・江の島大橋・えのすぱ駐車場はすべて `y = 2.1..10.2m` にありながら `TokyoStationMap.drivableColliderHandles` に未登録だったため、4 輪サスペンションが路面を検出できず加速・操舵不能になる問題があった。
   - **対策**: `EnoshimaIslandBuilder` / `EnoshimaSceneBuilder` に `getDrivableColliderHandles()` / `getObstacleColliderHandles()` を新設し、`TokyoStationMap.mountEnoshimaCoastalScene()` で走行可能面とガードレール障害物を明示分離登録した。
2. **R134 の 60m 物理空白地帯 (`xRel ∈ [-240, -180]`) と東側途切れ (`xRel > +180`)**:
   - 鎌倉高校前 Trimesh (`[-180, +180]`) と R134 西延長 (`-240` 開始) の間に 60m の無コライダー区間が存在し、東側も視覚メッシュ `+1200m` に対して物理が `+180m` で途切れていた。
   - **対策**: `ENOSHIMA_R134_WEST_POINTS`（SSOT）を実測海岸線（小動岬南側海沿い `[-820, 5.2, 102]` → 腰越漁港 `[-950, 4.6, 26]` → 片瀬東浜 `[-1415, 3.8, -165]` → 片瀬大橋北詰）へ補正し、先頭を `-170m` にして 10m 重複接続（視覚メッシュは `-245m` 開始で Z-fighting ゼロ）、東延長スラブ＋両側ガード (`[+170, +1185]`) も追加した。さらに `isPointOnEnoshimaDriveCorridor` を `plateau3dTilesStreamer.ts` へ接続し、道路・駐車場・岸壁上に飛び出す PLATEAU 建物の自動カリングを追加した。
3. **人工スラブ上の地下・空中スポーン問題**:
   - `resolveVehicleSpawnY` が DEM 標高のみを参照していたため、DEM より高い R134 腰越・えのすぱ駐車場・湘南港岸壁へのワープ時に路面裏へ埋没、または粗 DEM の崖滲み出し地点で空中スポーンする恐れがあった。
   - **対策**: `enoshimaTerrain.ts` に `sampleEnoshimaDriveSurfaceY(x, z)`（SSOT）を新設し、舗装道路・橋梁・駐車場・岸壁上では `resolveVehicleSpawnY` が厳密に `sampleEnoshimaDriveSurfaceY + 0.72m` を返すよう統一した。
4. **江の島大橋の転落防止ガード未設置と島内道路の未接続**:
   - 橋梁物理デッキを 24 分割へ細分化し、江の島大橋車道両側 (`+0.85m`, `+12.15m`) に Rapier 転落防止ガードレールコライダーを配置（弁天橋歩行者通路は開放）。
   - 片瀬・江の島大橋北詰ジャンクション広場 (`44×44m`) と、江の島大橋南詰 → えのすぱ駐車場（照明ポールを外縁へ移設し中央 28m 車路を開放）→ 湘南港ヨットハーバー北/西岸壁を結ぶ連続シーサイド道路 (`ENOSHIMA_ISLAND_DRIVE_POINTS`)、および岸壁転落防止ガードを構築した。
   - ライブ空中写真タイル (`gsiAerialGroundSystem.ts`) および島 DEM メッシュ・樹木配置も道路下を退避・除外し、突き抜けを防止した。
5. **沿岸 NPC 車両の逆走（右側通行）と R134 西延長・江の島大橋の交通空白**:
   - 鎌倉高校前 R134 の沿岸 NPC を日本の左側通行（海側 `z = 14.0` 西行き、山側 `z = 8.8` 東行き）へ是正し、`EnoshimaIslandBuilder` に R134 西延長 6 台・江の島大橋 4 台の `npc_vehicles.glb` 沿岸交通（左側通行・ヘッドライト/テールライト HDR emissive・ゼロ動的ライト）を追加した。
6. **江の島エリアの強制歩行モードと運転優先 UX**:
   - 江の島エリアのデフォルトスポーンを国道134号・鎌倉高校前西行き海側左車線 (`xRel = +45, zRel = +14, yaw = -π/2`) へ変更し、エリア切替時および `?area=enoshima` 起動時の既定モードを `cockpit` ドライブとした（`?camera=walk` / `?viewpoint=` 指定時は歩行モードを維持）。
   - 5 つのドライブワープボタン（`r134_kamakura`, `r134_koshigoe`, `enoshima_ohashi`, `enoshima_parking`, `enoshima_harbor`）および `?drive=` URL クエリ（Zod 検証付き）、相模湾落下時の自動救済リカバリ（`y < -0.6m`）を追加した。

## 検証結果（Trust Signals）

- **単体テスト（実 Rapier 物理検証含む）**: `apps/web/src/tests/enoshima.test.ts`（Phase 4）にて全 5 ワープ地点での 4 輪接地・加速走行と `-180..-240m` 境界の無落下通過、`apps/web/src/tests/appStore.test.ts` にて `?drive=` パースを検証。
- **ゼロ動的ライト厳守**: `EnoshimaSceneBuilder` / `EnoshimaIslandBuilder` 全体で `THREE.PointLight` / `SpotLight` 0 個を維持。
- **実機 WebGL2 走行テスト**: Playwright MCP にて `?area=enoshima&autostart=1` の発進・旧空白地帯通過・江の島大橋渡橋・湘南港ヨットハーバー着地をコンソールエラー 0 件で目視確認。
