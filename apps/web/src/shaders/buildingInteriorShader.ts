/**
 * 建築ファサード用 3D 視差 Interior Mapping（擬似室内レイキャスト）および
 * 建築足元 Contact AO（接地暗化）の GLSL シェーダーモジュール。
 *
 * Why 既存の `applyArchitecture3DTexture` 単一プログラム内へ注入する構成にするか:
 * Three.js の PBR シェーダープログラム数（ANGLE Metal リンク負荷）を一切増やさず、
 * 全 6 地区の PLATEAU LOD0 建築・丸の内オフィス街・渋谷ランドマークのすべてへ
 * 立体的な室内奥行き感と足元の接地影を統一適用できるため。
 */

export const BUILDING_INTERIOR_GLSL_HELPERS = /* glsl */ `
float interiorHash21(vec2 p) {
  p = fract(p * vec2(234.34, 435.345));
  p += dot(p, p + 34.23);
  return fract(p.x * p.y);
}

/**
 * ワールド空間座標と壁面法線・カメラ視線から、単一部屋の擬似 3D 室内レイキャスト（天井灯・床・奥壁・ブラインド）を算出する。
 */
vec3 evaluateBuildingInteriorParallax(
  vec3 worldPos,
  vec3 worldNormal,
  vec3 camPos,
  float nightFactor,
  float floorHeightM,
  float bayWidthM
) {
  vec3 n = normalize(worldNormal);
  // 壁面の水平接線ベクトル T と上向き B = (0, 1, 0)
  vec3 upAxis = vec3(0.0, 1.0, 0.0);
  vec3 tangentAxis = normalize(cross(upAxis, n));
  if (length(tangentAxis) < 0.01) {
    tangentAxis = vec3(1.0, 0.0, 0.0);
  }

  // カメラから壁面へ向かう視線レイを (roomU, roomV, roomDepth) の局所座標へ射影
  vec3 viewRayW = normalize(worldPos - camPos);
  float rayU = dot(viewRayW, tangentAxis);
  float rayV = dot(viewRayW, upAxis);
  float rayD = -dot(viewRayW, n); // 室内奥へ進む成分（正）

  float wallU = dot(worldPos, tangentAxis);
  float wallV = max(0.0, worldPos.y);

  vec2 roomId = vec2(floor(wallU / bayWidthM), floor(wallV / floorHeightM));
  vec2 cellUv = vec2(fract(wallU / bayWidthM), fract(wallV / floorHeightM));

  // 窓枠の内側マージン（サッシ枠上は室内を出さず、ハッシュ計算より先に早期リターン）
  float insideWindow =
    smoothstep(0.06, 0.14, cellUv.x) * (1.0 - smoothstep(0.86, 0.94, cellUv.x)) *
    smoothstep(0.10, 0.20, cellUv.y) * (1.0 - smoothstep(0.84, 0.94, cellUv.y));
  if (insideWindow <= 0.01) {
    return vec3(0.0);
  }

  float roomSeed = interiorHash21(roomId + vec2(dot(floor(worldPos.xz * 0.05), vec2(7.0, 13.0)), 1.0));

  // 部屋の奥行き（3.6m 相当を正規化 depth = 1.15）へのレイ交差距離 t を解析計算
  float roomDepth = 1.15;
  float safeRayD = max(rayD, 0.18);
  float tBack = roomDepth / safeRayD;
  float tSide = (rayU > 0.001) ? ((1.0 - cellUv.x) / rayU) : (rayU < -0.001 ? (-cellUv.x / rayU) : 99.0);
  float tVert = (rayV > 0.001) ? ((1.0 - cellUv.y) / rayV) : (rayV < -0.001 ? (-cellUv.y / rayV) : 99.0);
  float tHit = min(tBack, min(tSide, tVert));

  vec2 hitUv = clamp(cellUv + vec2(rayU, rayV) * tHit, 0.0, 1.0);
  float hitDepth = clamp((tHit * safeRayD) / roomDepth, 0.0, 1.0);

  // 部屋ごとの点灯状態と色温度（時間帯連動: 日中 <= 0.02 は非点灯、夕景から段階的に電球色/昼白色で点灯）
  float normRise = clamp((nightFactor - 0.02) / 0.98, 0.0, 1.0);
  float litRateScale = 0.28 + 0.72 * pow(normRise, 0.72);
  float litThreshold = mix(0.86, 1.0 - clamp(0.66 * litRateScale, 0.16, 0.78), step(0.02, nightFactor));
  float isRoomLit = smoothstep(litThreshold - 0.06, litThreshold + 0.06, roomSeed) * step(0.02, nightFactor);
  float sunsetWarmShift = exp(-pow((nightFactor - 0.36) / 0.24, 2.0)) * 0.24;
  float tempRoll = clamp(fract(roomSeed * 7.13) - sunsetWarmShift, 0.0, 1.0);
  vec3 warmTone = vec3(1.0, 0.76, 0.44);
  vec3 neutralTone = vec3(1.0, 0.90, 0.72);
  vec3 coolTone = vec3(0.86, 0.94, 1.0);
  vec3 lightTone = (tempRoll < 0.5)
    ? mix(warmTone, neutralTone, tempRoll * 2.0)
    : mix(neutralTone, coolTone, (tempRoll - 0.5) * 2.0);

  // 面の種別シェーディング（天井蛍光灯パネル・床・側壁/奥壁＋ブラインド）
  vec3 roomColor = vec3(0.08, 0.10, 0.13);
  if (tVert <= tBack && tVert <= tSide) {
    if (rayV > 0.0) {
      // 天井: オフィス LED ベースライト格子パネル
      float panelU = smoothstep(0.20, 0.30, hitUv.x) * (1.0 - smoothstep(0.70, 0.80, hitUv.x));
      float panelD = smoothstep(0.22, 0.34, hitDepth) * (1.0 - smoothstep(0.68, 0.80, hitDepth));
      float ceilingLamp = panelU * panelD;
      roomColor = mix(vec3(0.32, 0.35, 0.40), lightTone * 1.45, ceilingLamp * isRoomLit);
    } else {
      // 床: オフィスカーペット＋天井照明の柔らかな映り込み
      roomColor = vec3(0.14, 0.15, 0.18) * (1.0 - hitDepth * 0.42);
    }
  } else if (tSide <= tBack) {
    // 左右仕切り壁: 天井近くほど明るいグラデーション
    roomColor = mix(vec3(0.16, 0.18, 0.21), vec3(0.46, 0.48, 0.52), hitUv.y) * (1.0 - hitDepth * 0.35);
  } else {
    // 奥壁: デスク/棚シルエットと壁面の奥行き減衰
    float deskBand = 1.0 - smoothstep(0.28, 0.36, hitUv.y);
    roomColor = mix(vec3(0.30, 0.32, 0.36), vec3(0.11, 0.12, 0.15), deskBand * 0.72);
  }

  // 上部ブラインド（部屋ごとに降り幅が異なる）
  float blindDrop = fract(roomSeed * 13.7) * 0.42;
  float blindMask = smoothstep(1.0 - blindDrop - 0.04, 1.0 - blindDrop + 0.02, cellUv.y);
  roomColor = mix(roomColor, vec3(0.24, 0.25, 0.27), blindMask * 0.65);

  float dayDepthShade = 0.24;
  float nightLitBoost = mix(0.20, 1.08, isRoomLit) * (0.28 + 0.72 * pow(normRise, 0.85));
  float brightness = mix(dayDepthShade, nightLitBoost, step(0.02, nightFactor));
  return roomColor * mix(vec3(0.92, 0.95, 1.0), lightTone, isRoomLit) * brightness * insideWindow;
}

/**
 * 建築物足元の接地影（Height-based Contact Ambient Occlusion）。
 * 道路・歩道面から高さ 0..2.2m の帯域を自然に引き締め、建物の浮遊感を解消する。
 */
float computeBuildingContactAo(vec3 worldPos, vec3 worldNormal) {
  bool isVerticalWall = abs(worldNormal.y) < 0.68;
  if (!isVerticalWall) {
    return 1.0;
  }
  // 渋谷盆地など標高 > 0m の領域では局所底面を完全には特定できないため、
  // 世界標高 y ∈ [-0.5, 2.4] の平坦都市帯＋壁面の微細下向き陰影で安全に減衰
  float flatGroundAo = mix(0.76, 1.0, smoothstep(0.0, 2.3, worldPos.y));
  return clamp(flatGroundAo, 0.76, 1.0);
}
`;

export const BUILDING_INTERIOR_COLOR_FRAGMENT_SNIPPET = /* glsl */ `
        // 建築足元 Contact AO（接地暗化）
        if (archViewDist < 160.0 && isFacadeWall) {
          float contactAo = computeBuildingContactAo(vArchWorldPos, vArchNormal);
          diffuseColor.rgb *= contactAo;
        }
        // ビル窓 3D 視差 Interior Mapping（ガラス・商業・店舗・リボン窓ファサード対象）
        if (
          archViewDist < 115.0 &&
          isFacadeWall &&
          (uArchSurfaceMode == 4 || uArchSurfaceMode == 7 || uArchSurfaceMode == 8 || uArchSurfaceMode == 9)
        ) {
          float interiorFade = 1.0 - smoothstep(75.0, 115.0, archViewDist);
          float lumaTex = dot(diffuseColor.rgb, vec3(0.299, 0.587, 0.114));
          // 窓ガラス領域（暗色ガラス〜中輝度）のみに視差室内を重ね、白壁・コンクリート柱ではレイキャストをスキップ
          float glassLikelihood = 1.0 - smoothstep(0.32, 0.68, lumaTex);
          if (glassLikelihood > 0.02) {
            float floorH = (uArchSurfaceMode == 9) ? 4.2 : j3GridParams.x;
            float bayW = (uArchSurfaceMode == 4) ? max(2.2, j3GridParams.y * 1.15) : max(2.4, j3GridParams.y * 1.1);
            vec3 interiorCol = evaluateBuildingInteriorParallax(
              vArchWorldPos,
              vArchNormal,
              cameraPosition,
              uWindowLightFactor,
              floorH,
              bayW
            );
            float blendW = interiorFade * glassLikelihood * mix(0.30, 0.62, uWindowLightFactor);
            diffuseColor.rgb = mix(diffuseColor.rgb, diffuseColor.rgb * 0.58 + interiorCol, clamp(blendW, 0.0, 0.72));
          }
        }
`;
