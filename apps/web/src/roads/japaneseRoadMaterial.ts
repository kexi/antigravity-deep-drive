import * as THREE from "three";
import { Procedural3DTextureGenerator } from "../textures/procedural3DTexture";
import type { PuddleEnvironmentSyncParams } from "../shaders/puddleShader";
import {
  PLANAR_ROAD_REFLECTION_GLSL_HELPERS,
  WET_ROAD_PBR_COEFFICIENTS,
  bindSharedPlanarReflectionUniforms,
} from "../shaders/planarRoadReflection";
import type { GraphicsQuality } from "../types";

/**
 * 日本の道路用カスタムPBRマテリアル
 * 【設計方針】
 * - 視覚的には「リアルな凸凹＋轍（わだち）水たまり鏡面反射」：
 *   - 3Dプロシージャルテクスチャ（Data3DTexture / sampler3D）による完全シームレスな立体サンプリング
 *   - R: アスファルト骨材のざらつき法線バンプ
 *   - G: 経年劣化のひび割れ（クラック）
 *   - B: 補修跡（パッチワーク舗装：四角いつぎはぎ）
 *   - A: 雨天・雨上がり時に凹部や車線の轍（Wheel Ruts）に水が溜まる水たまり深度（Puddle Depth）
 *   - 水たまり内部では大気空・太陽スペキュラ・丸の内ビル群シルエット＆窓明かり・街灯ネオンを解析的に平面鏡面反射
 * - 物理的には「完全に平ら」：
 *   - ジオメトリ表面を物理コライダーで平滑に保ち、タイヤの引っかかり・不要な跳ねを根絶
 */

export interface JapaneseRoadMaterialOptions {
  baseRoughness?: number;
  baseMetalness?: number;
  noise3DTexture?: THREE.Data3DTexture;
  isIntersection?: boolean;
  isIntersectionPad?: boolean;
  roadWidth?: number;
}

export class JapaneseRoadMaterial extends THREE.MeshStandardMaterial {
  private static shared3DTexture: THREE.Data3DTexture | null = null;
  private static sharedMacroVariationStrength = { value: 1.0 };
  private static sharedRoadDetailLevel = { value: 2.0 };

  public uRainWetness: { value: number };
  public uTime: { value: number };
  public uRippleIntensity: { value: number };
  public uRoadNoise3D: { value: THREE.Data3DTexture };
  public uRoadDetail2D: { value: THREE.Texture };
  public uMacroVariationStrength: { value: number };
  public uRoadDetailLevel: { value: number };
  public uSunDirection: { value: THREE.Vector3 };
  public uSunColor: { value: THREE.Color };
  public uSkyHorizonColor: { value: THREE.Color };
  public uSkyZenithColor: { value: THREE.Color };
  public uNightFactor: { value: number };
  public uIsIntersection: { value: number };
  public uIsIntersectionPad: { value: number };
  public uRoadWidth: { value: number };
  public readonly isIntersection: boolean;
  public readonly isIntersectionPad: boolean;

  /**
   * グラフィック品質プリセットに応じて、全車道マテリアルの macro variation 強度と
   * 2D ディテール・タール補修層サンプリング段数を O(1) で一括更新する。
   * - high: macro 1.0 / detail 2.0（長周期 macro + 補修パッチ/タール + 近距離粒立ち）
   * - medium: macro 0.85 / detail 1.0（長周期 macro + 補修パッチ/タール + 軽め近距離粒立ち）
   * - low: macro 0.65 / detail 0.0（ALU macro のみ。追加 2D テクスチャフェッチを完全省略）
   */
  public static setGraphicsQuality(quality: GraphicsQuality): void {
    const isLow = quality === "low";
    if (isLow) {
      this.sharedMacroVariationStrength.value = 0.65;
      this.sharedRoadDetailLevel.value = 0.0;
      return;
    }
    const isMedium = quality === "medium";
    if (isMedium) {
      this.sharedMacroVariationStrength.value = 0.85;
      this.sharedRoadDetailLevel.value = 1.0;
      return;
    }
    this.sharedMacroVariationStrength.value = 1.0;
    this.sharedRoadDetailLevel.value = 2.0;
  }

  public static getDetailQualityUniformValues(): {
    macroVariationStrength: number;
    roadDetailLevel: number;
  } {
    return {
      macroVariationStrength: this.sharedMacroVariationStrength.value,
      roadDetailLevel: this.sharedRoadDetailLevel.value,
    };
  }

  constructor(options: JapaneseRoadMaterialOptions = {}) {
    const isIntersectionPad = Boolean(options.isIntersectionPad ?? options.isIntersection);
    const isIntersection = Boolean(options.isIntersection || isIntersectionPad);
    super({
      color: 0x1e2229,
      roughness: options.baseRoughness ?? 0.85,
      metalness: options.baseMetalness ?? 0.12,
      // Why 交差点パッドのみ polygonOffset をわずかに手前バイアスするか:
      // 道路セグメント端部との接続境界で深度バッファ誤差による Z-fighting を防ぎつつ、
      // 白線・横断歩道（polygonOffsetFactor: -2, y=+0.02..0.025）より確実に下に描画させるため。
      polygonOffset: isIntersection,
      polygonOffsetFactor: isIntersection ? -0.5 : 0,
      polygonOffsetUnits: isIntersection ? -0.5 : 0,
    });
    this.isIntersection = isIntersection;
    this.isIntersectionPad = isIntersectionPad;

    const hasSharedTex = Boolean(JapaneseRoadMaterial.shared3DTexture);
    if (!hasSharedTex) {
      JapaneseRoadMaterial.shared3DTexture =
        Procedural3DTextureGenerator.getSharedAsphalt3DTexture(64);
    }

    const tex3D = options.noise3DTexture ?? JapaneseRoadMaterial.shared3DTexture!;

    this.uRainWetness = { value: 0.0 };
    this.uTime = { value: 0.0 };
    this.uRippleIntensity = { value: 1.0 };
    this.uRoadNoise3D = { value: tex3D };
    this.uRoadDetail2D = { value: Procedural3DTextureGenerator.getSharedRoadDetail2DTexture() };
    this.uMacroVariationStrength = JapaneseRoadMaterial.sharedMacroVariationStrength;
    this.uRoadDetailLevel = JapaneseRoadMaterial.sharedRoadDetailLevel;
    this.uSunDirection = { value: new THREE.Vector3(0.68, 0.25, 0.68).normalize() };
    this.uSunColor = { value: new THREE.Color(0xfffbeb) };
    this.uSkyHorizonColor = { value: new THREE.Color(0xbae6fd) };
    this.uSkyZenithColor = { value: new THREE.Color(0x1e3a8a) };
    this.uNightFactor = { value: 0.0 };
    this.uIsIntersection = { value: isIntersection ? 1.0 : 0.0 };
    this.uIsIntersectionPad = { value: isIntersectionPad ? 1.0 : 0.0 };
    this.uRoadWidth = { value: options.roadWidth ?? 15.0 };
    this.customProgramCacheKey = () => "japanese-road-mat-3d-unified-v8";

    const roadWetCoeffs = WET_ROAD_PBR_COEFFICIENTS.japaneseRoad;

    this.onBeforeCompile = (shader) => {
      shader.uniforms.uRainWetness = this.uRainWetness;
      shader.uniforms.uTime = this.uTime;
      shader.uniforms.uRippleIntensity = this.uRippleIntensity;
      shader.uniforms.uRoadNoise3D = this.uRoadNoise3D;
      shader.uniforms.uRoadDetail2D = this.uRoadDetail2D;
      shader.uniforms.uMacroVariationStrength = this.uMacroVariationStrength;
      shader.uniforms.uRoadDetailLevel = this.uRoadDetailLevel;
      shader.uniforms.uSunDirection = this.uSunDirection;
      shader.uniforms.uSunColor = this.uSunColor;
      shader.uniforms.uSkyHorizonColor = this.uSkyHorizonColor;
      shader.uniforms.uSkyZenithColor = this.uSkyZenithColor;
      shader.uniforms.uNightFactor = this.uNightFactor;
      shader.uniforms.uIsIntersection = this.uIsIntersection;
      shader.uniforms.uIsIntersectionPad = this.uIsIntersectionPad;
      shader.uniforms.uRoadWidth = this.uRoadWidth;
      bindSharedPlanarReflectionUniforms(shader.uniforms);

      shader.vertexShader = shader.vertexShader.replace(
        "#include <common>",
        /* glsl */ `
        #include <common>
        varying vec3 vWorldPos;
        varying vec3 vLocalRoadPos;
        varying vec2 vRoadUv;
        `,
      );

      shader.vertexShader = shader.vertexShader.replace(
        "#include <worldpos_vertex>",
        /* glsl */ `
        #include <worldpos_vertex>
        vWorldPos = (modelMatrix * vec4(transformed, 1.0)).xyz;
        vLocalRoadPos = transformed;
        vRoadUv = uv;
        `,
      );

      shader.fragmentShader = shader.fragmentShader.replace(
        "#include <common>",
        /* glsl */ `
        #include <common>
        precision highp sampler3D;
        uniform float uRainWetness;
        uniform float uTime;
        uniform float uRippleIntensity;
        uniform sampler3D uRoadNoise3D;
        uniform sampler2D uRoadDetail2D;
        uniform float uMacroVariationStrength;
        uniform float uRoadDetailLevel;
        uniform vec3 uSunDirection;
        uniform vec3 uSunColor;
        uniform vec3 uSkyHorizonColor;
        uniform vec3 uSkyZenithColor;
        uniform float uNightFactor;
        uniform float uIsIntersection;
        uniform float uIsIntersectionPad;
        uniform float uRoadWidth;
        varying vec3 vWorldPos;
        varying vec3 vLocalRoadPos;
        varying vec2 vRoadUv;
        ${PLANAR_ROAD_REFLECTION_GLSL_HELPERS}

        // 非三角関数 ALU ハッシュ（40km 座標系での浮動小数点精度バンディング解消＋sin 撤廃による高速化）
        vec2 roadHash2D(vec2 p) {
          vec3 p3 = fract(vec3(p.xyx) * vec3(0.1031, 0.1030, 0.0973));
          p3 += dot(p3, p3.yzx + 33.33);
          return fract((p3.xx + p3.yz) * p3.zy);
        }

        float roadSq(float x) {
          return x * x;
        }

        float roadPerlin2D(vec2 p) {
          vec2 i = floor(p);
          vec2 f = fract(p);
          vec2 u = f * f * (3.0 - 2.0 * f);
          float n00 = dot(roadHash2D(i + vec2(0.0, 0.0)) - 0.5, f - vec2(0.0, 0.0));
          float n10 = dot(roadHash2D(i + vec2(1.0, 0.0)) - 0.5, f - vec2(1.0, 0.0));
          float n01 = dot(roadHash2D(i + vec2(0.0, 1.0)) - 0.5, f - vec2(0.0, 1.0));
          float n11 = dot(roadHash2D(i + vec2(1.0, 1.0)) - 0.5, f - vec2(1.0, 1.0));
          return 0.5 + 0.5 * mix(mix(n00, n10, u.x), mix(n01, n11, u.x), u.y);
        }

        float roadPuddleFbm(vec2 p) {
          float v = 0.0;
          float a = 0.5;
          mat2 rot = mat2(0.8, -0.6, 0.6, 0.8);
          for (int i = 0; i < 3; i++) {
            v += a * roadPerlin2D(p);
            p = rot * p * 2.03 + vec2(3.1, 7.4);
            a *= 0.5;
          }
          return v;
        }

        float roadPuddleFbm2(vec2 p) {
          mat2 rot = mat2(0.8, -0.6, 0.6, 0.8);
          float v = 0.6 * roadPerlin2D(p);
          p = rot * p * 2.03 + vec2(3.1, 7.4);
          v += 0.3 * roadPerlin2D(p);
          return v;
        }

        // ワールド座標低周波ノイズによる道路 Macro Variation（長周期 52m + 中周期 21m の非共役回転合成）
        // x: 合成マクロ場 (0..1), y: 中周期成分 (色温度・ドメインワープ用)
        vec2 sampleRoadMacroVariation(vec2 worldXZ) {
          vec2 rotLong = vec2(
            worldXZ.x * 0.9205 - worldXZ.y * 0.3907,
            worldXZ.x * 0.3907 + worldXZ.y * 0.9205
          );
          vec2 rotMid = vec2(
            worldXZ.x * 0.7986 + worldXZ.y * 0.6018,
            -worldXZ.x * 0.6018 + worldXZ.y * 0.7986
          );
          float macroLong = roadPerlin2D(rotLong * 0.01923 + vec2(4.1, -2.7));
          float macroMid = roadPerlin2D(rotMid * 0.04762 + vec2(-8.3, 6.9));
          float combined = clamp(macroLong * 0.62 + macroMid * 0.38, 0.0, 1.0);
          return vec2(combined, macroMid);
        }

        // 車道水たまりの盆地深度（低周波FBM + 車線の轍 Wheel Ruts + 路肩側溝 + 3D微細凹部）
        // Why: スプライン曲線道路（vRoadUv.x > 2.0）および直線道路・交差点パッドにおいて、
        // 正確な道路横断オフセット roadLatX (m) と縦断距離 roadLongZ (m) を用いて轍・路肩水たまり・クラウン排水勾配を評価する。
        float sampleRoadPuddleBasin(vec3 worldPos, vec3 localRoadPos, float roadLatX, float roadLongZ, float voxelAlpha, float crackVal, float camDist) {
          float rawMacro = roadPuddleFbm(vec2(worldPos.x * 0.12 + 2.3, worldPos.z * 0.048));
          float rawSub = roadPuddleFbm2(vec2(worldPos.x * 0.28 - 5.1, worldPos.z * 0.11 + 1.7));

          float macroBasin = smoothstep(0.32, 0.68, rawMacro);
          float subBasin = smoothstep(0.34, 0.66, rawSub);
          float crossBasin = macroBasin;
          if (camDist <= 85.0) {
            vec2 crossRot = vec2(
              worldPos.x * 0.068 - worldPos.z * 0.042,
              worldPos.x * 0.042 + worldPos.z * 0.068
            );
            float rawCross = roadPuddleFbm2(crossRot + vec2(9.4, -4.2));
            crossBasin = smoothstep(0.35, 0.65, rawCross);
          }

          float absX = abs(roadLatX);
          float isIntersectionFlag = max(uIsIntersection, uIsIntersectionPad);

          // 片側2〜3車線の各車線ホイールトラック（左右タイヤ通過ライン & 車線内窪み）および路肩側溝の集水プロファイル
          float lane1RutX =
            exp(-roadSq((absX - 1.25) * 1.15)) * 0.88 +
            exp(-roadSq((absX - 2.35) * 1.10)) * 0.92;
          float lane2RutX =
            exp(-roadSq((absX - 4.45) * 1.05)) * 0.90 +
            exp(-roadSq((absX - 5.65) * 1.05)) * 0.95;
          float lane3RutX = exp(-roadSq((absX - 8.20) * 0.85)) * 0.82;
          float halfRoad = max(3.5, uRoadWidth * 0.5);
          float gutterPoolX = smoothstep(halfRoad - 1.6, halfRoad - 0.15, absX) * 0.88;
          float rutProfileX = clamp(max(max(lane1RutX, lane2RutX), max(lane3RutX, gutterPoolX)), 0.0, 1.0);

          float rutProfile = rutProfileX;
          float crownDrain = 0.82 + 0.18 * smoothstep(0.0, 0.85, absX);
          if (isIntersectionFlag > 0.5) {
            float absZ = abs(roadLongZ);
            float lane1RutZ =
              exp(-roadSq((absZ - 1.25) * 1.15)) * 0.88 +
              exp(-roadSq((absZ - 2.35) * 1.10)) * 0.92;
            float lane2RutZ =
              exp(-roadSq((absZ - 4.45) * 1.05)) * 0.90 +
              exp(-roadSq((absZ - 5.65) * 1.05)) * 0.95;
            float rutProfileZ = clamp(max(lane1RutZ, lane2RutZ), 0.0, 1.0);
            float localRadial = length(localRoadPos.xz);
            float intersectionBasin = exp(-roadSq((localRadial - 4.2) * 0.22)) * 0.55;
            rutProfile = clamp(max(rutProfileX * 0.65, rutProfileZ * 0.65) + intersectionBasin * 0.35, 0.0, 1.0);
            crownDrain = 0.86 + 0.14 * smoothstep(0.0, 1.8, localRadial);
          }

          // 轍の縦断方向に長楕円のリアルな水たまり群を形成しつつ、車線中央や交差点にも有機的な水たまりパッチを残す
          float rutPocket = rutProfile * macroBasin * (0.35 + 0.65 * subBasin);
          float openPatch = macroBasin * crossBasin * 0.65;

          float combinedBasin =
            macroBasin * 0.44 +
            subBasin * 0.20 +
            openPatch * 0.18 +
            rutPocket * 0.44 +
            (voxelAlpha - 0.5) * 0.12 +
            crackVal * 0.08;
          return clamp(combinedBasin * crownDrain, 0.0, 1.0);
        }

        vec3 calculatePuddleRipples(vec2 uv, float time, float intensity) {
          vec2 p = uv * 2.75;
          vec3 rippleN = vec3(0.0, 0.0, 1.0);
          // 雨上がり（intensity == 0）ではごく穏やかな微風ゆらぎのみに抑え、降雨時（intensity > 0）のみ水面さざ波を強める
          float breezeScale = 0.25 + 0.75 * clamp(intensity, 0.0, 1.0);
          float cap1X = sin(uv.x * 3.8 + uv.y * 2.7 + time * 2.1) * 0.016 * breezeScale;
          float cap1Y = cos(uv.x * 2.9 - uv.y * 4.2 - time * 1.7) * 0.016 * breezeScale;
          float cap2X = sin(uv.x * 8.4 - uv.y * 6.1 + time * 3.2) * 0.008 * breezeScale;
          float cap2Y = cos(uv.x * 6.7 + uv.y * 7.9 - time * 2.6) * 0.008 * breezeScale;
          rippleN.x += cap1X + cap2X;
          rippleN.y += cap1Y + cap2Y;

          if (intensity <= 0.01) {
            return normalize(rippleN);
          }

          for (int i = 0; i < 3; i++) {
            float scale = 1.0 + float(i) * 0.34;
            float t = time * 1.42 + float(i) * 1.57;
            vec2 gridPos = p * scale + float(i) * vec2(17.1, 31.4);
            vec2 cellId = floor(gridPos);
            vec2 cellFrac = fract(gridPos);

            vec2 dropCenter = 0.20 + 0.60 * roadHash2D(cellId);
            vec2 diff = cellFrac - dropCenter;
            float dist = length(diff);

            float dropAge = fract(t * 1.18 + dot(cellId, vec2(0.4, 0.6)));
            float waveRadius = dropAge * 0.78;
            float waveDist = dist - waveRadius;

            float wave = sin(waveDist * 48.0) * exp(-abs(waveDist) * 14.5) * exp(-dist * 3.2) * (1.0 - dropAge);
            vec2 grad = normalize(diff + 0.0001) * wave * 0.48;
            rippleN.xy += grad * intensity;
          }
          return normalize(rippleN);
        }

        // 車道水たまりの解析的平面鏡面反射（空・雲・太陽/月・丸の内/渋谷ビル群シルエット＆窓明かり・信号機・街灯ネオン）
        vec3 calculateRoadPuddleReflection(vec3 worldPos, vec3 localRoadPos, float roadLatX, float roadLongZ, vec3 worldNormal, float puddleStrength) {
          vec3 V = normalize(cameraPosition - worldPos);
          vec3 N = normalize(worldNormal);
          vec3 R = reflect(-V, N);
          R.y = max(R.y, 0.015);

          // 水のフレネル反射率 (IOR = 1.333, F0 = 0.02 + 浅いドライバー視線角度での水面鏡面強調)
          float NoV = max(dot(N, V), 0.0);
          float fresnel = 0.14 + 0.86 * pow(1.0 - NoV, 3.2);

          // 1. 大気空グラデーション・巻雲/積雲の映り込み・太陽/月の方位グロー
          float skyElev = sqrt(clamp(R.y, 0.0, 1.0));
          vec3 skyGrad = mix(uSkyHorizonColor, uSkyZenithColor, skyElev);
          vec3 sunDir = uSunDirection;
          vec3 flatR = vec3(R.x, R.y * 0.32 + 0.001, R.z);
          vec3 flatSun = vec3(sunDir.x, sunDir.y * 0.32 + 0.001, sunDir.z);
          float azDot = max(dot(flatR / max(length(flatR), 0.001), flatSun / max(length(flatSun), 0.001)), 0.0);
          float sunHorizonGlow = azDot * azDot * azDot;
          skyGrad += uSunColor * sunHorizonGlow * (0.58 * (1.0 - uNightFactor * 0.45));

          // 水面に映り込む立体雲レイヤー（反射ベクトル R の天球投影 UV で 2オクターブ FBM 雲をサンプリング）
          vec2 skyCloudUv = R.xz / (R.y + 0.38) * 0.36 + vec2(uTime * 0.006, -uTime * 0.004);
          float cloudReflNoise = roadPuddleFbm2(skyCloudUv);
          float cloudReflMask = smoothstep(0.44, 0.72, cloudReflNoise) * smoothstep(0.03, 0.35, R.y);
          vec3 cloudHighlightColor = mix(
            mix(vec3(0.96, 0.98, 1.0), uSunColor * 1.15, 0.45),
            vec3(0.24, 0.32, 0.48),
            uNightFactor
          );
          skyGrad = mix(skyGrad, cloudHighlightColor, cloudReflMask * 0.55);

          // 2. 丸の内・渋谷ビル群のシルエット＆滑らかなカーテンウォール窓明かり反射（非ビル領域では atan/sin をスキップ）
          float lateralAngle = abs(R.x) / (abs(R.z) + 0.42);
          float buildingMask = smoothstep(0.42, 0.10, R.y) * smoothstep(0.22, 0.60, lateralAngle);
          vec3 nightSkyFloor = vec3(0.02, 0.04, 0.09);
          vec3 effectiveSkyGrad = mix(skyGrad, skyGrad * 0.18 + nightSkyFloor, uNightFactor);
          vec3 envColor = effectiveSkyGrad;
          if (buildingMask > 0.005) {
            vec3 buildingBase = mix(vec3(0.06, 0.09, 0.15), vec3(0.015, 0.03, 0.06), uNightFactor);
            float floorBands = smoothstep(0.32, 0.78, sin(R.y * 30.0) * 0.5 + 0.5);
            float bayPillars = smoothstep(0.28, 0.75, sin(atan(R.x, R.z) * 20.0) * 0.5 + 0.5);
            float winMask = floorBands * bayPillars * smoothstep(0.02, 0.30, R.y);
            vec3 winGlow = mix(vec3(1.0, 0.80, 0.46), vec3(0.42, 0.82, 1.0), clamp(R.z * 0.5 + 0.5, 0.0, 1.0));
            float winIntensity = mix(0.12, 0.38, clamp(uNightFactor * 1.15, 0.0, 1.0));
            vec3 buildingRefl = buildingBase + winGlow * winMask * winIntensity;
            envColor = mix(effectiveSkyGrad, buildingRefl, buildingMask * 0.64);
          }

          // 3. 街灯（アンバー）＆信号機（エメラルド/アンバー/ルビー）の路面水たまり反射ストリーク
          // 交差点パッドでは四角いオレンジの発光を防ぐため、padNoise は交差点パッド時のみ評価する
          float lampLongBase = 0.5 + 0.5 * cos(roadLongZ * 0.22);
          float lampLongMask = lampLongBase * lampLongBase * lampLongBase;
          float lampEdge = max(3.2, uRoadWidth * 0.5 - 2.0);
          float lampLateral = exp(-abs(abs(roadLatX) - lampEdge) * 0.35) * (0.15 + 0.85 * lampLongMask);
          float neonMask = exp(-abs(abs(roadLatX) - 3.6) * 0.16) * smoothstep(0.02, 0.25, R.y);
          float lampIntensity = mix(0.12, 0.34, clamp(uNightFactor * 1.15, 0.0, 1.0));
          if (uIsIntersectionPad > 0.5) {
            float padNoise = roadPuddleFbm2(worldPos.xz * 0.06);
            lampLateral = 0.35 * (0.75 + 0.5 * padNoise);
            neonMask = 0.35 * smoothstep(0.02, 0.25, R.y) * (0.7 + 0.5 * padNoise);
            lampIntensity = mix(0.08, 0.22, clamp(uNightFactor * 1.15, 0.0, 1.0));
          }

          float lampReflectDir = smoothstep(0.10, 0.72, max(abs(R.x), abs(R.z) * 0.65));
          float rippleShift = (N.x + N.z) * 4.2;
          float lampStreak = lampLateral * lampReflectDir * clamp(1.0 + rippleShift, 0.45, 1.85);
          vec3 streetLightRefl = vec3(1.0, 0.74, 0.34) * lampStreak * lampIntensity;

          // 交差点・横断歩道付近の信号機・テールランプ・ネオン反射彩度
          float signalPhase = sin(worldPos.z * 0.045 + worldPos.x * 0.035);
          vec3 neonTint = mix(vec3(0.12, 0.92, 0.68), vec3(1.0, 0.26, 0.32), smoothstep(-0.4, 0.4, signalPhase));
          vec3 neonRefl = neonTint * neonMask * clamp(0.8 + rippleShift * 0.6, 0.3, 1.6) * mix(0.14, 0.46, max(uNightFactor, uRainWetness * 0.5));

          // 4. 太陽・月光のデュアルローブ水面スペキュラ道（Glitter Path: 角度ガード + 自乗連鎖）
          float sunDot = dot(R, sunDir);
          vec3 sunSpecular = vec3(0.0);
          if (sunDot > 0.40) {
            float s2 = sunDot * sunDot;
            float s4 = s2 * s2;
            float s8 = s4 * s4;
            float s16 = s8 * s8;
            float s32 = s16 * s16;
            float s64 = s32 * s32;
            float sunSpecTight = s64 * s8;
            float sunSpecWide = s8 * s4;
            sunSpecular = uSunColor * (sunSpecTight * 2.2 + sunSpecWide * 0.58) * (1.0 - uNightFactor * 0.35);
          }

          // 5. 波紋リングの煌めき（雨滴波紋と微風さざ波の傾斜ハイライト）
          float rippleSlope = length(N.xz);
          vec3 rippleSparkle = mix(uSkyHorizonColor, vec3(0.92, 0.97, 1.0), 0.55) * smoothstep(0.015, 0.18, rippleSlope) * (0.32 + 0.45 * clamp(uRippleIntensity, 0.0, 1.0));

          vec3 baseWater = vec3(0.02, 0.045, 0.075);
          vec3 totalRefl = (envColor + streetLightRefl + neonRefl + sunSpecular + rippleSparkle) * mix(0.62, 1.08, fresnel);
          return mix(baseWater, totalRefl, clamp(fresnel + 0.42, 0.0, 1.0)) * (0.78 + 0.22 * puddleStrength);
        }
        `,
      );

      // 3Dボリュームテクスチャからの直接法線バンプサンプリング＆水たまり鏡面法線平坦化
      // How: Three.js の meshphysical_frag では #include <metalnessmap_fragment> が #include <normal_fragment_maps> より先に実行されるため、
      // <metalnessmap_fragment> で計算済みの coordMicro..coordMacro / voxelMicro..voxelMacro / puddleCoreMask / puddleRippleVec を再利用し、
      // 近傍路面は6近傍の3Dマイクロ法線バンプを評価し、水たまり内部は遠方（175m）まで水面法線の平坦化＋波紋摂動を適用する
      shader.fragmentShader = shader.fragmentShader.replace(
        "#include <normal_fragment_maps>",
        /* glsl */ `
        #include <normal_fragment_maps>

        vec3 calcNormal = normal;
        if (roadCamDist < 18.0 && puddleCoreMask < 0.96) {
          // Rチャンネル（転圧砕石プラトーハイト）＆ Gチャンネル（骨材間歴青モルタル目地）から3Dマイクロ法線バンプを算出
          // Why not: 水平路面（ワールド法線 +Y = (0, 1, 0)）に対して vec3(dX, dZ, 1.0) を作ると
          // ワールド +Z 向き（地面と平行）の誤った法線になり陰影が破綻するため、
          // 正しくワールド +Y を主軸とする vec3(dX, 1.0, dZ) で構成し、Z方向微分は stepOffset.yyx で取得する
          vec3 stepMicro = vec3(0.024, 0.0, 0.0);
          vec3 stepFine = vec3(0.028, 0.0, 0.0);
          float voidCenter = voxelMicro.g * 0.46 + voxelFine.g * 0.36 + voxelCoarse.g * 0.18;
          float coarseTerm = voxelCoarse.r * 0.16 + voxelMacro.r * 0.06 - voxelCoarse.g * 0.18 * 0.28;
          float hCenter = voxelMicro.r * 0.44 + voxelFine.r * 0.34 + voxelMacro.r * 0.06 + voxelCoarse.r * 0.16 - voidCenter * 0.28;

          // coarse は低周波のため中心サンプルを再利用し、3D テクスチャフェッチを 10 回 → 8 回へ削減する
          vec4 microRight = texture(uRoadNoise3D, coordMicro + stepMicro.xyy);
          vec4 fineRight  = texture(uRoadNoise3D, coordFine + stepFine.xyy);
          float hRight = microRight.r * 0.44 + fineRight.r * 0.34 - (microRight.g * 0.46 + fineRight.g * 0.36) * 0.28 + coarseTerm;

          vec4 microForward = texture(uRoadNoise3D, coordMicro + stepMicro.yyx);
          vec4 fineForward  = texture(uRoadNoise3D, coordFine + stepFine.yyx);
          float hForward = microForward.r * 0.44 + fineForward.r * 0.34 - (microForward.g * 0.46 + fineForward.g * 0.36) * 0.28 + coarseTerm;

          float dX = (hCenter - hRight) * 1.05;
          float dZ = (hCenter - hForward) * 1.05;

          // Gチャンネル: 微細クラックおよび骨材間空隙による法線変調
          float crackVal = voxelFine.g * voxelMacro.a;
          float bumpDistFade = 1.0 - smoothstep(10.0, 18.0, roadCamDist);
          vec3 worldBumpNormal = normalize(vec3(dX + crackVal * 0.08, 1.0, dZ + crackVal * 0.08));
          vec3 detailMicroNormal = normalize(vec3(
            worldBumpNormal.x + roadDetailBumpGrad.x,
            worldBumpNormal.y,
            worldBumpNormal.z + roadDetailBumpGrad.y
          ));
          calcNormal = normalize(mix(normal, normalize(mat3(viewMatrix) * detailMicroNormal), bumpDistFade));
        }

        // Why not: 水たまり法線平坦化を roadCamDist < 12.0 の内部に閉じ込めると、チェイスカメラ（自車後方6.5m）から見て
        // 自車前方5.5m以遠のすべての水たまりで水面法線＋リップルが失われるため、175mまで独立して水面法線を適用する
        if (puddleCoreMask > 0.01 && roadCamDist < 175.0) {
          vec3 perturbedN = normalize(vec3(puddleRippleVec.x, puddleRippleVec.z, puddleRippleVec.y));
          calcNormal = normalize(mix(calcNormal, normalize(mat3(viewMatrix) * perturbedN), puddleCoreMask * 0.96));
        }

        normal = calcNormal;
        `,
      );

      // カラー・ラフネス・メタルネス・水たまり鏡面反射の3Dテクスチャ変調（距離 LOD 付き）
      shader.fragmentShader = shader.fragmentShader.replace(
        "#include <metalnessmap_fragment>",
        /* glsl */ `
        #include <metalnessmap_fragment>

        float roadCamDist = length(cameraPosition - vWorldPos);
        vec3 coordMicro = vec3(
          vWorldPos.x * 2.55 + vWorldPos.z * 0.74,
          vWorldPos.y * 2.65 + 0.19,
          -vWorldPos.x * 0.74 + vWorldPos.z * 2.55
        );
        vec3 coordFine = vec3(
          vWorldPos.x * 0.84 - vWorldPos.z * 0.21,
          vWorldPos.y * 0.88 + 0.31,
          vWorldPos.x * 0.21 + vWorldPos.z * 0.84
        );
        vec3 coordCoarse = vec3(
          vWorldPos.x * 0.26 + vWorldPos.z * 0.11,
          vWorldPos.y * 0.28 + 0.51,
          -vWorldPos.x * 0.11 + vWorldPos.z * 0.26
        );
        vec3 coordMacro = vec3(
          vWorldPos.x * 0.075 - vWorldPos.z * 0.048,
          vWorldPos.y * 0.085 + 0.37,
          vWorldPos.x * 0.048 + vWorldPos.z * 0.075
        );
        vec3 sampleMicro = coordMicro;
        vec3 sampleFine = coordFine;
        vec3 sampleCoarse = coordCoarse;
        vec3 sampleMacro = coordMacro;
        vec4 voxelMicro = vec4(0.5);
        vec4 voxelFine = vec4(0.5);
        vec4 voxelCoarse = vec4(0.5);
        vec4 voxelMacro = vec4(0.5);
        if (roadCamDist < 32.0) {
          voxelFine = texture(uRoadNoise3D, sampleFine);
          voxelMacro = texture(uRoadNoise3D, sampleMacro);
          if (roadCamDist < 18.0) {
            voxelMicro = texture(uRoadNoise3D, sampleMicro);
            voxelCoarse = texture(uRoadNoise3D, sampleCoarse);
          } else {
            voxelMicro = voxelFine;
            voxelCoarse = voxelMacro;
          }
        }

        // Rチャンネル: 転圧砕石プラトーの立体粒子感と石英・長石チップの微細明暗スペックル
        float aggregateGrain = voxelMicro.r * 0.46 + voxelFine.r * 0.34 + voxelCoarse.r * 0.14 + voxelMacro.r * 0.06;
        float aggregateContrast = smoothstep(0.24, 0.72, aggregateGrain);
        float silicaChip = smoothstep(0.50, 0.80, voxelMicro.r) * smoothstep(0.42, 0.74, voxelFine.r);
        float mineralGrain = smoothstep(0.38, 0.76, voxelMicro.b * 0.62 + voxelFine.b * 0.38);
        float coarseStonePatch = smoothstep(0.28, 0.68, voxelCoarse.r * 0.65 + voxelFine.r * 0.35);
        float poreCrevice = smoothstep(0.38, 0.78, voxelMicro.g * 0.54 + voxelFine.g * 0.30 + voxelCoarse.g * 0.16);

        // Bチャンネル: 転圧ローラー方向のアスファルトバインダー（歴青）色調ムラ
        float binderTone = mix(voxelCoarse.b, voxelMacro.b, 0.55);

        // 道路横断(m)・縦断距離(m)の正確な復元
        // 曲線道路では vRoadUv.x > 2.0 に offset+50.0 がエンコードされている
        bool hasMetricUv = vRoadUv.x > 2.0;
        float roadLatX = hasMetricUv ? (vRoadUv.x - 50.0) : vLocalRoadPos.x;
        float roadLongZ = hasMetricUv ? (vRoadUv.y * 5.0) : vLocalRoadPos.z;
        float absRoadX = abs(roadLatX);
        float absRoadZ = abs(roadLongZ);

        // 車線のタイヤ通過ライン（Wheel Track: 道路ローカル横断 |x| ≈ 1.35m, 2.85m, 4.65m, 6.15m）の摩耗・骨材露出
        float isIntersectionFlag = max(uIsIntersection, uIsIntersectionPad);
        float tireTrackWearX =
          exp(-roadSq((absRoadX - 1.35) * 1.15)) +
          exp(-roadSq((absRoadX - 2.85) * 1.15)) +
          exp(-roadSq((absRoadX - 4.65) * 1.15)) +
          exp(-roadSq((absRoadX - 6.15) * 1.15));
        float combinedTireWear = tireTrackWearX;
        if (isIntersectionFlag > 0.5) {
          float tireTrackWearZ =
            exp(-roadSq((absRoadZ - 1.35) * 1.15)) +
            exp(-roadSq((absRoadZ - 2.85) * 1.15)) +
            exp(-roadSq((absRoadZ - 4.65) * 1.15)) +
            exp(-roadSq((absRoadZ - 6.15) * 1.15));
          float intersectionTurnWear = exp(-roadSq(length(vLocalRoadPos.xz) * 0.08)) * 0.35;
          combinedTireWear = clamp(max(tireTrackWearX * 0.35, tireTrackWearZ * 0.35) + intersectionTurnWear, 0.0, 1.0);
        }
        float tireTrackWear = clamp(combinedTireWear, 0.0, 1.0) * (0.68 + 0.32 * voxelMacro.b);

        // 日本の都市部密粒度アスファルト舗装のフォトリアルな質感チューニング
        // 中距離での過剰な白黒砂利ノイズを抑え、緻密で滑らかな密粒度テクスチャにする
        float aggregateSmooth = mix(0.82, 1.16, smoothstep(0.28, 0.72, aggregateGrain));
        vec3 bitumenDark = vec3(0.045, 0.048, 0.056);
        vec3 crushedStoneGrey = vec3(0.138, 0.148, 0.162);
        vec3 weatheredAndesite = vec3(0.168, 0.178, 0.194);
        vec3 stoneColor = mix(crushedStoneGrey, weatheredAndesite, mineralGrain * 0.52);
        vec3 baseAsphaltAlbedo = mix(bitumenDark, stoneColor, aggregateContrast * 0.58 + coarseStonePatch * 0.22) * aggregateSmooth;
        baseAsphaltAlbedo += vec3(0.09, 0.095, 0.105) * silicaChip;
        baseAsphaltAlbedo *= mix(1.0, 0.65, poreCrevice * 0.55);
        // タイヤ走行帯の微細なポリッシュ感（わずかな色調変化と滑らかさ）
        baseAsphaltAlbedo = mix(baseAsphaltAlbedo, baseAsphaltAlbedo * 1.15 + vec3(0.015, 0.018, 0.022), tireTrackWear * 0.38);
        // 車線中央のオイル染み・排気ウェザリング帯（左右タイヤ間 |x| ≈ 2.10m, 5.40m に微細な暗化）
        if (isIntersectionFlag < 0.5) {
          float laneCenterOil =
            exp(-roadSq((absRoadX - 2.10) * 2.2)) +
            exp(-roadSq((absRoadX - 5.40) * 2.2));
          float oilNoise = smoothstep(0.30, 0.78, voxelMacro.g * 0.65 + voxelCoarse.b * 0.35);
          float oilMask = clamp(laneCenterOil, 0.0, 1.0) * oilNoise;
          baseAsphaltAlbedo *= mix(1.0, 0.78, oilMask * 0.42);
          // 路肩・歩道縁石際の Gutter AO（砂塵・雨水排水溝・縁石直下の接地暗化）
          float halfRoadW = max(3.5, uRoadWidth * 0.5);
          float curbGutterAo = smoothstep(halfRoadW - 1.10, halfRoadW - 0.06, absRoadX);
          baseAsphaltAlbedo *= mix(1.0, 0.66, curbGutterAo * 0.75);
        }
        baseAsphaltAlbedo *= mix(0.88, 1.12, binderTone);

        // ワールド座標 Macro Variation 層（52m / 21m 周期: 全距離で繰り返し周期性を破壊し albedo ±16% / roughness ±15% 変調）
        vec2 roadMacroField = sampleRoadMacroVariation(vWorldPos.xz);
        float roadMacroSigned = (roadMacroField.x - 0.5) * 2.0;
        float roadMacroAlbedoMult = 1.0 + roadMacroSigned * 0.16 * uMacroVariationStrength;
        vec3 roadMacroTint = mix(
          vec3(0.975, 0.988, 1.018),
          vec3(1.028, 1.008, 0.978),
          roadMacroField.y
        );
        baseAsphaltAlbedo *= roadMacroAlbedoMult * mix(vec3(1.0), roadMacroTint, uMacroVariationStrength);

        // 2D 異方性ディテール＋タール補修ライン＋掘削パッチ層（品質プリセット連動: Low ではフェッチ完全スキップ）
        float roadPatchRoughDelta = 0.0;
        float roadTarSeamMask = 0.0;
        float roadCloseDetailRoughDelta = 0.0;
        vec2 roadDetailBumpGrad = vec2(0.0);
        if (uRoadDetailLevel >= 0.5) {
          if (roadCamDist < 145.0) {
            float patchDistFade = 1.0 - smoothstep(95.0, 145.0, roadCamDist);
            vec2 patchUv = vec2(
              vWorldPos.x * 0.036 + vWorldPos.z * 0.014,
              -vWorldPos.x * 0.014 + vWorldPos.z * 0.036
            ) + vec2(roadMacroField.y * 0.09, roadMacroField.x * 0.09);
            vec4 patchDetailSample = texture2D(uRoadDetail2D, patchUv);
            float patchSigned = (patchDetailSample.b - 0.5) * 2.0;
            baseAsphaltAlbedo *= 1.0 + patchSigned * 0.11 * patchDistFade;
            roadPatchRoughDelta = -patchSigned * 0.08 * patchDistFade;
            roadTarSeamMask = smoothstep(0.32, 0.76, patchDetailSample.g) * patchDistFade;
          }
          if (roadCamDist < 34.0) {
            float detailStrength = clamp(uRoadDetailLevel * 0.5, 0.0, 1.0);
            float detailDistFade = (1.0 - smoothstep(14.0, 34.0, roadCamDist)) * detailStrength;
            vec2 closeDetailUv = vec2(
              vWorldPos.x * 0.70 - vWorldPos.z * 0.24,
              vWorldPos.x * 0.24 + vWorldPos.z * 0.70
            );
            vec4 closeDetailSample = texture2D(uRoadDetail2D, closeDetailUv);
            float detailGrainSigned = (closeDetailSample.r - 0.5) * 2.0;
            baseAsphaltAlbedo *= 1.0 + detailGrainSigned * 0.095 * detailDistFade;
            roadCloseDetailRoughDelta = (closeDetailSample.a - 0.5) * 0.14 * detailDistFade;
            roadDetailBumpGrad = vec2(
              detailGrainSigned * 0.09,
              (closeDetailSample.a - 0.5) * 0.09
            ) * detailDistFade;
          }
        }

        // Gチャンネル: 微細クラック（経年変化）とアスファルトフィニッシャー車線境界の縦断施工目地（|x| = 0m, 3.5m, 7.0m）
        float crackDarkness = voxelFine.g * smoothstep(0.32, 0.74, voxelMacro.a);
        float laneJoint = 0.0;
        if (isIntersectionFlag < 0.5) {
          float jointDistX = abs(fract(absRoadX / 3.5 + 0.5) - 0.5) * 3.5;
          laneJoint = exp(-roadSq(jointDistX * 14.0)) * 0.28;
        }
        diffuseColor.rgb = mix(
          baseAsphaltAlbedo,
          vec3(0.022, 0.025, 0.032),
          clamp(crackDarkness * 0.46 + laneJoint + roadTarSeamMask * 0.58, 0.0, 0.72)
        );

        // 交差点パッド外縁部で周囲道路と完全にシームレスにブレンド
        if (uIsIntersectionPad > 0.5) {
          float padEdgeDist = min(min(vRoadUv.x, 1.0 - vRoadUv.x), min(vRoadUv.y, 1.0 - vRoadUv.y));
          float padEdgeBlend = smoothstep(0.0, 0.12, padEdgeDist);
          diffuseColor.rgb = mix(baseAsphaltAlbedo, diffuseColor.rgb, padEdgeBlend);
        }

        // 砕石頂部はローラー転圧＆タイヤ研磨でやや滑らか、骨材間の空隙ボイドは粗いマイクロラフネス分布
        // Macro Variation (±15%) + 補修パッチ・近距離粒立ち + タールラインの低粗さ光沢を統合
        float roadMacroRoughMult = 1.0 - roadMacroSigned * 0.15 * uMacroVariationStrength;
        roughnessFactor = clamp(
          (roughnessFactor + (0.50 - aggregateGrain) * 0.18 + poreCrevice * 0.12 - silicaChip * 0.12 - tireTrackWear * 0.15 + roadPatchRoughDelta + roadCloseDetailRoughDelta) * roadMacroRoughMult,
          0.12,
          0.95
        );
        roughnessFactor = mix(roughnessFactor, 0.34, roadTarSeamMask * 0.65);
        metalnessFactor = clamp(metalnessFactor + silicaChip * 0.12 + mineralGrain * 0.05, 0.05, 0.85);

        // 3D骨材マイクロファセットによる大気空・太陽光の微細スペキュラ反射
        vec3 viewDeltaW = cameraPosition - vWorldPos;
        vec3 viewDirW = viewDeltaW / max(length(viewDeltaW), 0.001);
        vec3 microGradN = normalize(vec3(
          (voxelMicro.r - voxelFine.r) * 0.56 + (voxelCoarse.r - 0.5) * 0.30,
          1.0,
          (voxelFine.r - voxelCoarse.r) * 0.56 + (voxelMicro.g - 0.5) * 0.30
        ));
        vec3 microReflDir = reflect(-viewDirW, microGradN);
        float microFresnel = 0.18 + 0.82 * pow(1.0 - max(dot(microGradN, viewDirW), 0.0), 2.6);
        vec3 skySheenColor = mix(uSkyHorizonColor, uSkyZenithColor, clamp(microReflDir.y * 0.7 + 0.25, 0.0, 1.0));
        vec3 safeSunDir = uSunDirection;
        float mgDot = dot(microReflDir, safeSunDir);
        float microSunGlint = 0.0;
        if (mgDot > 0.45 && uNightFactor < 0.99) {
          float mg2 = mgDot * mgDot;
          float mg4 = mg2 * mg2;
          float mg8 = mg4 * mg4;
          microSunGlint = (mg8 * mg4 * mg2) * (1.0 - uNightFactor * 0.7);
        }
        // aggregateSparkle（骨材の煌めき）の強度を 0.45 倍に抑え過剰な白い点々を防止
        float grainSparkleMask = (0.22 + 0.38 * aggregateContrast + silicaChip * 0.45) * (1.0 - poreCrevice * 0.62) * 0.45;
        vec3 dryAggregateSheen = clamp((skySheenColor * 0.18 + uSunColor * microSunGlint * 0.22) * microFresnel * grainSparkleMask, vec3(0.0), vec3(0.22));

        // Aチャンネル + 轍（Wheel Ruts）: 3D水たまり深度（凹部に水が溜まり、周囲に濡れ縁、内部は実景平面反射へ）
        float puddleCoreMask = 0.0;
        float cachedRoadDistanceFade = 0.0;
        vec3 puddleRippleVec = vec3(0.0, 0.0, 1.0);
        if (uRainWetness > 0.01 && roadCamDist < 185.0) {
          float distanceFade = 1.0 - smoothstep(130.0, 185.0, roadCamDist);
          cachedRoadDistanceFade = distanceFade;
          float basinDepth = sampleRoadPuddleBasin(vWorldPos, vLocalRoadPos, roadLatX, roadLongZ, voxelMacro.a, crackDarkness, roadCamDist);
          float threshold = 0.58 - uRainWetness * 0.10;

          // 水たまり外周の浸透湿潤帯（濡れ縁 Wet Meniscus Rim）と表面張力メニスカスリング
          float wetRim = smoothstep(threshold - 0.18, threshold, basinDepth) * distanceFade;
          // 水たまりコア領域（浅瀬〜深水部）
          float puddle = smoothstep(threshold, threshold + 0.055, basinDepth) * smoothstep(0.0, 0.25, uRainWetness) * distanceFade;
          float meniscusRing = wetRim * (1.0 - puddle);
          puddleCoreMask = puddle;

          // 実測ベース係数（PR6）:
          // - 湿りアスファルト albedo: 44% 暗化（×0.56、目安 30〜50%）、水たまり追加 ×0.84（合計 ~53% 暗化）、メニスカス縁 -14%
          // - 湿りアスファルト roughness: 0.36（目安 0.30〜0.50）、水たまり roughness: 0.07〜0.11（目安 0.05〜0.15）
          // - 水は誘電体（IOR 1.333）のため metalness を 0.04 へ正規化（旧 0.86 の非物理鏡面化を撤廃）
          diffuseColor.rgb *= mix(1.0, ${roadWetCoeffs.dampAlbedoMultiplier.toFixed(2)}, uRainWetness * distanceFade);
          diffuseColor.rgb *= (1.0 - meniscusRing * ${roadWetCoeffs.meniscusDarken.toFixed(2)});
          diffuseColor.rgb *= mix(1.0, ${roadWetCoeffs.puddleAdditionalAlbedoMultiplier.toFixed(2)}, puddle);

          float puddleTargetRough = ${roadWetCoeffs.puddleRoughnessBase.toFixed(2)} + ${roadWetCoeffs.puddleRoughnessRippleBoost.toFixed(2)} * clamp(uRippleIntensity * uRainWetness, 0.0, 1.0);
          roughnessFactor = mix(roughnessFactor, ${roadWetCoeffs.dampRoughness.toFixed(2)}, uRainWetness * (1.0 - puddle) * distanceFade);
          roughnessFactor = mix(roughnessFactor, puddleTargetRough, puddle);
          metalnessFactor = mix(metalnessFactor, ${roadWetCoeffs.puddleMetalness.toFixed(2)}, puddle);

          // 湿潤アスファルト被膜（非水たまり部）の微細な骨材光沢
          float dampFilmFactor = uRainWetness * (1.0 - puddle);
          totalEmissiveRadiance += clamp(dryAggregateSheen * (1.0 + dampFilmFactor * 0.65) * (1.0 - puddle * 0.95), vec3(0.0), vec3(0.30));

          // 降雨時のみ同心円着水波紋を評価し、雨上がり晴天時は穏やかな微風さざ波にする
          if (puddle > 0.01) {
            float rippleLod = 1.0 - smoothstep(55.0, 115.0, roadCamDist);
            puddleRippleVec = calculatePuddleRipples(vWorldPos.xz, uTime, (uRainWetness * uRippleIntensity) * rippleLod);
          }
        } else {
          totalEmissiveRadiance += dryAggregateSheen;
        }
        `,
      );

      // 間接鏡面項 (`reflectedLight.indirectSpecular`) へ単一平面 Planar Reflection を水たまりマスク連動でブレンド
      // Why lights_fragment_end で indirectSpecular を置換するか:
      // PR2 の PMREM IBL 反射と Planar Reflection が二重加算されて白飛びするのを防ぎつつ、
      // 太陽光・ヘッドライト・街灯の directSpecular と物理エネルギー保存を両立させるため。
      shader.fragmentShader = shader.fragmentShader.replace(
        "#include <lights_fragment_end>",
        /* glsl */ `
        #include <lights_fragment_end>

        if (uRainWetness > 0.01 && roadCamDist < 185.0) {
          float roadNoV = clamp(dot(geometryNormal, geometryViewDir), 0.0, 1.0);
          float rOmv = 1.0 - roadNoV;
          float rOmv2 = rOmv * rOmv;
          // 水の物理 Schlick フレネル (IOR = 1.333, F0 = 0.020)
          float waterFresnel = 0.02 + 0.98 * (rOmv2 * rOmv2 * rOmv);

          float planarPuddleWeight = 0.0;
          float dampPlanarBlend = 0.0;
          if (uPlanarReflectionStrength > 0.001) {
            if (puddleCoreMask > 0.01) {
              float distortScale = 0.024 + 0.016 * clamp(uRippleIntensity, 0.0, 1.0);
              float puddleBlurPx = mix(0.0, 0.85, clamp(uRippleIntensity, 0.0, 1.0));
              vec4 planarPuddle = samplePlanarRoadReflection(vWorldPos, puddleRippleVec.xy, distortScale, puddleBlurPx, roadCamDist);
              planarPuddleWeight = planarPuddle.a * cachedRoadDistanceFade;
              if (planarPuddleWeight > 0.001) {
                float puddleBlend = puddleCoreMask * planarPuddleWeight;
                // 水たまり内部の鏡面反射（垂直近傍でも浅い反射感を残しつつグレージング角で鮮明化）
                float puddleReflGain = mix(0.10, 1.0, waterFresnel) * (0.88 + 0.12 * puddleCoreMask);
                vec3 planarSpec = planarPuddle.rgb * puddleReflGain;
                reflectedLight.indirectSpecular = mix(reflectedLight.indirectSpecular, planarSpec, puddleBlend);
              }
            }

            // 湿潤アスファルト膜（非水たまり部）へのソフトブラー実景映り込み（過剰鏡面化を抑えた控えめな光沢）
            float dampMask = uRainWetness * (1.0 - puddleCoreMask) * cachedRoadDistanceFade;
            if (dampMask > 0.02 && roadCamDist < 110.0) {
              float dampDistFade = 1.0 - smoothstep(65.0, 110.0, roadCamDist);
              vec4 planarDamp = samplePlanarRoadReflection(vWorldPos, vec2(0.0), 0.0, 2.8, roadCamDist);
              dampPlanarBlend = dampMask * dampDistFade * planarDamp.a * 0.24;
              if (dampPlanarBlend > 0.001) {
                float dampRoughAtten = clamp(1.0 - roughnessFactor * 0.65, 0.2, 0.85);
                vec3 dampSpec = planarDamp.rgb * waterFresnel * dampRoughAtten;
                reflectedLight.indirectSpecular = mix(reflectedLight.indirectSpecular, dampSpec, dampPlanarBlend);
              }
            }
          }

          // 波紋傾斜の微細ハイライト（降雨リップル視認性維持）
          if (puddleCoreMask > 0.01) {
            float rippleSlope = length(puddleRippleVec.xy);
            vec3 rippleSparkle = mix(uSkyHorizonColor, vec3(0.92, 0.97, 1.0), 0.55)
              * smoothstep(0.02, 0.20, rippleSlope)
              * (0.05 + 0.14 * clamp(uRippleIntensity, 0.0, 1.0));
            reflectedLight.indirectSpecular += rippleSparkle * puddleCoreMask * cachedRoadDistanceFade;

            // フォールバック（Low プリセット / UV 画面端 / 渋谷急坂遠方の平面高さズレ帯のみ）
            float fallbackMask = puddleCoreMask * (1.0 - planarPuddleWeight);
            if (fallbackMask > 0.01) {
              vec3 puddleWorldN = normalize(vec3(puddleRippleVec.x * 0.72, puddleRippleVec.z, puddleRippleVec.y * 0.72));
              vec3 fallbackRefl = clamp(
                calculateRoadPuddleReflection(vWorldPos, vLocalRoadPos, roadLatX, roadLongZ, puddleWorldN, puddleCoreMask),
                vec3(0.0),
                vec3(1.25)
              );
              reflectedLight.indirectSpecular = mix(
                reflectedLight.indirectSpecular,
                fallbackRefl * mix(0.25, 0.95, waterFresnel),
                fallbackMask
              );
            }
          }

          // エネルギー保存: 鏡面反射が奪う分だけ拡散反射を自然減衰
          float reflectedFraction = clamp(puddleCoreMask * waterFresnel * 0.65 + dampPlanarBlend * waterFresnel * 0.35, 0.0, 0.72);
          float diffuseEnergyKeep = 1.0 - reflectedFraction;
          reflectedLight.directDiffuse *= diffuseEnergyKeep;
          reflectedLight.indirectDiffuse *= diffuseEnergyKeep;
        }
        `,
      );
    };
  }

  /**
   * 天候・太陽・空色・波紋強度を車道マテリアルへ一括同期する。
   * How: WeatherSystem から取得した環境光をユニフォームへ反映し、車道水たまりの鏡面反射色を更新する。
   */
  public syncEnvironment(params: PuddleEnvironmentSyncParams): void {
    this.uRainWetness.value = params.wetness;
    this.uTime.value = params.time;

    const hasRippleIntensity = params.rippleIntensity !== undefined;
    if (hasRippleIntensity) {
      this.uRippleIntensity.value = params.rippleIntensity!;
    }

    const hasSunDirection = params.sunDirection !== undefined;
    if (hasSunDirection) {
      this.uSunDirection.value.copy(params.sunDirection!).normalize();
    }

    const hasSunColor = params.sunColor !== undefined;
    if (hasSunColor) {
      const isColorObj = params.sunColor instanceof THREE.Color;
      if (isColorObj) {
        this.uSunColor.value.copy(params.sunColor as THREE.Color);
      } else {
        this.uSunColor.value.setHex(params.sunColor as number);
      }
    }

    const hasHorizon = params.skyHorizonColor !== undefined;
    if (hasHorizon) {
      const isColorObj = params.skyHorizonColor instanceof THREE.Color;
      if (isColorObj) {
        this.uSkyHorizonColor.value.copy(params.skyHorizonColor as THREE.Color);
      } else {
        this.uSkyHorizonColor.value.setHex(params.skyHorizonColor as number);
      }
    }

    const hasZenith = params.skyZenithColor !== undefined;
    if (hasZenith) {
      const isColorObj = params.skyZenithColor instanceof THREE.Color;
      if (isColorObj) {
        this.uSkyZenithColor.value.copy(params.skyZenithColor as THREE.Color);
      } else {
        this.uSkyZenithColor.value.setHex(params.skyZenithColor as number);
      }
    }

    const hasNightFactor = params.nightFactor !== undefined;
    if (hasNightFactor) {
      this.uNightFactor.value = params.nightFactor!;
    }
  }

  public setRoadWidth(width: number): void {
    this.uRoadWidth.value = width;
  }

  public setIsIntersectionPad(isPad: boolean): void {
    this.uIsIntersectionPad.value = isPad ? 1.0 : 0.0;
  }
}
