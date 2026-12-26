import * as THREE from "three";
import { Procedural3DTextureGenerator } from "../textures/procedural3DTexture";
import type { SidewalkPavingStyle } from "../roads/types";
import type { GraphicsQuality } from "../types";
import {
  PLANAR_ROAD_REFLECTION_GLSL_HELPERS,
  WET_ROAD_PBR_COEFFICIENTS,
  bindSharedPlanarReflectionUniforms,
} from "./planarRoadReflection";

export interface PuddleShaderOptions {
  baseColor?: number;
  baseRoughness?: number;
  baseMetalness?: number;
  puddleThreshold?: number;
  rippleSpeed?: number;
  rippleFrequency?: number;
  sunDirection?: THREE.Vector3;
  sunColor?: number;
  skyHorizonColor?: number;
  skyZenithColor?: number;
  nightFactor?: number;
  sidewalkPavingStyle?: "none" | SidewalkPavingStyle;
}

export interface PuddleEnvironmentSyncParams {
  wetness: number;
  time: number;
  rippleIntensity?: number;
  sunDirection?: THREE.Vector3;
  sunColor?: THREE.Color | number;
  skyHorizonColor?: THREE.Color | number;
  skyZenithColor?: THREE.Color | number;
  nightFactor?: number;
}

/**
 * 物理ベース雨天水たまりシェーダー (Physically Based Puddle & Planar Reflection Shader)
 *
 * 【特徴・視覚表現】
 * 1. 動的雨滴リップル法線 + 微風さざ波 (Multi-Layer Raindrop Ripples & Capillary Wind Waves):
 *    着水した雨滴が広がる3層同心円分散波紋と、雨上がりでも水面を揺らす微風さざ波をGLSL内で合成。
 * 2. 濡れ縁・浸透湿潤帯 (Porous Wet Meniscus Rim):
 *    水たまりの外縁部にアスファルト・石畳へ水が染み込んだ濃い湿潤帯（濡れ縁）と表面張力メニスカスを表現。
 * 3. 解析的平面鏡面反射・フレネル (Analytical Planar Mirror & Schlick Fresnel IOR 1.333):
 *    Why not: scene.environment (HDRI キューブマップ) に依存すると未設定時に水たまりが黒い斑点になるため、
 *    大気空グラデーション・太陽スペキュラ・丸の内ビル群シルエット＆窓明かり・街灯ネオンをシェーダー内で解析的にレイキャスト反射。
 * 4. ワールド座標系シームレス水たまり盆地分布:
 *    マルチオクターブ Perlin FBM と轍（わだち）・石畳凹部マスクにより境界のない自然な水たまり形状を生成。
 */
export class PuddleMaterial extends THREE.MeshStandardMaterial {
  private static sharedPavingDetailLevel = { value: 2.0 };

  public uRainWetness: { value: number };
  public uTime: { value: number };
  public uPuddleThreshold: { value: number };
  public uRippleIntensity: { value: number };
  public uRippleSpeed: { value: number };
  public uSunDirection: { value: THREE.Vector3 };
  public uSunColor: { value: THREE.Color };
  public uSkyHorizonColor: { value: THREE.Color };
  public uSkyZenithColor: { value: THREE.Color };
  public uNightFactor: { value: number };
  public uRoadVolumeTex: { value: THREE.Data3DTexture };
  public uPavingVariation2D: { value: THREE.Texture };
  public uPavingDetailLevel: { value: number };
  public uSidewalkPavingMode: { value: number };

  /**
   * グラフィック品質プリセットに応じて歩道・広場の 2 スケール UV ブレンド密度を一括更新する。
   * - high: 2.0（長周期マクロ + 近距離ディテール 2 枚ブレンド）
   * - medium: 1.0（長周期マクロ + 軽めディテール 2 枚ブレンド）
   * - low: 0.0（長周期マクロ 1 枚のみ）
   */
  public static setGraphicsQuality(quality: GraphicsQuality): void {
    if (quality === "low") {
      this.sharedPavingDetailLevel.value = 0.0;
      return;
    }
    if (quality === "medium") {
      this.sharedPavingDetailLevel.value = 1.0;
      return;
    }
    this.sharedPavingDetailLevel.value = 2.0;
  }

  constructor(options: PuddleShaderOptions = {}) {
    super({
      color: options.baseColor ?? 0x24272c,
      roughness: options.baseRoughness ?? 0.88,
      metalness: options.baseMetalness ?? 0.1,
    });

    const pavingStyle = options.sidewalkPavingStyle ?? "none";
    const pavingModeMap: Record<"none" | SidewalkPavingStyle, number> = {
      none: 0,
      granite_slab: 1,
      interlocking_brick: 2,
      concrete_tile: 3,
    };

    this.uRainWetness = { value: 0.0 };
    this.uTime = { value: 0.0 };
    this.uPuddleThreshold = { value: options.puddleThreshold ?? 0.62 };
    this.uRippleIntensity = { value: 1.0 };
    this.uRippleSpeed = { value: options.rippleSpeed ?? 1.25 };
    this.uSunDirection = {
      value: options.sunDirection
        ? options.sunDirection.clone().normalize()
        : new THREE.Vector3(0.68, 0.25, 0.68).normalize(),
    };
    this.uSunColor = { value: new THREE.Color(options.sunColor ?? 0xfb923c) };
    this.uSkyHorizonColor = { value: new THREE.Color(options.skyHorizonColor ?? 0xfdba74) };
    this.uSkyZenithColor = { value: new THREE.Color(options.skyZenithColor ?? 0x4c1d95) };
    this.uNightFactor = { value: options.nightFactor ?? 0.0 };
    this.uRoadVolumeTex = {
      value: Procedural3DTextureGenerator.getSharedAsphalt3DTexture(),
    };
    this.uPavingVariation2D = {
      value: Procedural3DTextureGenerator.getSharedPavingVariation2DTexture(),
    };
    this.uPavingDetailLevel = PuddleMaterial.sharedPavingDetailLevel;
    this.uSidewalkPavingMode = { value: pavingModeMap[pavingStyle] };
    this.customProgramCacheKey = () => "puddle-planar-mirror-unified-v7";

    const puddleWetCoeffs = WET_ROAD_PBR_COEFFICIENTS.puddleMaterial;

    this.onBeforeCompile = (shader) => {
      shader.uniforms.uRainWetness = this.uRainWetness;
      shader.uniforms.uTime = this.uTime;
      shader.uniforms.uPuddleThreshold = this.uPuddleThreshold;
      shader.uniforms.uRippleIntensity = this.uRippleIntensity;
      shader.uniforms.uRippleSpeed = this.uRippleSpeed;
      shader.uniforms.uSunDirection = this.uSunDirection;
      shader.uniforms.uSunColor = this.uSunColor;
      shader.uniforms.uSkyHorizonColor = this.uSkyHorizonColor;
      shader.uniforms.uSkyZenithColor = this.uSkyZenithColor;
      shader.uniforms.uNightFactor = this.uNightFactor;
      shader.uniforms.uRoadVolumeTex = this.uRoadVolumeTex;
      shader.uniforms.uPavingVariation2D = this.uPavingVariation2D;
      shader.uniforms.uPavingDetailLevel = this.uPavingDetailLevel;
      shader.uniforms.uSidewalkPavingMode = this.uSidewalkPavingMode;
      bindSharedPlanarReflectionUniforms(shader.uniforms);

      // 頂点シェーダー: ワールド座標・舗装メートルUVの伝達
      shader.vertexShader = shader.vertexShader.replace(
        "#include <common>",
        /* glsl */ `
        #include <common>
        varying vec3 vWorldPosition;
        varying vec2 vPavingUv;
        `,
      );

      shader.vertexShader = shader.vertexShader.replace(
        "#include <worldpos_vertex>",
        /* glsl */ `
        #include <worldpos_vertex>
        vWorldPosition = (modelMatrix * vec4(transformed, 1.0)).xyz;
        vPavingUv = uv;
        `,
      );

      // フラグメントシェーダー: リップル関数・水たまりノイズ・解析的環境鏡面反射関数の定義
      shader.fragmentShader = shader.fragmentShader.replace(
        "#include <common>",
        /* glsl */ `
        #include <common>
        uniform float uRainWetness;
        uniform float uTime;
        uniform float uPuddleThreshold;
        uniform float uRippleIntensity;
        uniform float uRippleSpeed;
        uniform vec3 uSunDirection;
        uniform vec3 uSunColor;
        uniform vec3 uSkyHorizonColor;
        uniform vec3 uSkyZenithColor;
        uniform float uNightFactor;
        uniform sampler3D uRoadVolumeTex;
        uniform sampler2D uPavingVariation2D;
        uniform float uPavingDetailLevel;
        uniform int uSidewalkPavingMode;
        varying vec3 vWorldPosition;
        varying vec2 vPavingUv;
        ${PLANAR_ROAD_REFLECTION_GLSL_HELPERS}

        // 非三角関数 ALU ハッシュ（40km 座標系での浮動小数点精度バンディング解消＋sin 撤廃による高速化）
        vec2 puddleHash2D(vec2 p) {
          vec3 p3 = fract(vec3(p.xyx) * vec3(0.1031, 0.1030, 0.0973));
          p3 += dot(p3, p3.yzx + 33.33);
          return fract((p3.xx + p3.yz) * p3.zy);
        }

        // 水たまり分布用2D低周波Perlinノイズ
        float puddlePerlinNoise(vec2 p) {
          vec2 i = floor(p);
          vec2 f = fract(p);
          vec2 u = f * f * (3.0 - 2.0 * f);

          float n00 = dot(puddleHash2D(i + vec2(0.0, 0.0)) - 0.5, f - vec2(0.0, 0.0));
          float n10 = dot(puddleHash2D(i + vec2(1.0, 0.0)) - 0.5, f - vec2(1.0, 0.0));
          float n01 = dot(puddleHash2D(i + vec2(0.0, 1.0)) - 0.5, f - vec2(0.0, 1.0));
          float n11 = dot(puddleHash2D(i + vec2(1.0, 1.0)) - 0.5, f - vec2(1.0, 1.0));

          return 0.5 + 0.5 * mix(mix(n00, n10, u.x), mix(n01, n11, u.x), u.y);
        }

        // マルチオクターブ FBM ノイズ（水たまりの有機的な輪郭生成: 3オクターブ最適化版）
        float puddleFbm(vec2 p) {
          float v = 0.0;
          float a = 0.5;
          mat2 rot = mat2(0.8, -0.6, 0.6, 0.8);
          for (int i = 0; i < 3; i++) {
            v += a * puddlePerlinNoise(p);
            p = rot * p * 2.07 + vec2(1.7, 9.2);
            a *= 0.5;
          }
          return v;
        }

        float puddleFbm2(vec2 p) {
          mat2 rot = mat2(0.8, -0.6, 0.6, 0.8);
          float v = 0.6 * puddlePerlinNoise(p);
          p = rot * p * 2.07 + vec2(1.7, 9.2);
          v += 0.3 * puddlePerlinNoise(p);
          return v;
        }

        // 道路・広場の水たまり盆地ハイトフィールド（低周波FBM + 3D ボリュームテクスチャ盆地マスク + 距離 LOD）
        // Why not: sin(worldXZ.x) * cos(worldXZ.y) のような周期三角関数を混ぜると、歩道や広場に規則的な水玉格子模様が並ぶため、
        // 非共役回転をかけた2層のマルチオクターブFBMと3DボリュームノイズにS字コントラスト伸長をかけて有機的な水たまり輪郭を作る
        float samplePuddleBasin(vec2 worldXZ, float camDist) {
          float rawMacro = puddleFbm(worldXZ * 0.048);
          float macroFbm = smoothstep(0.32, 0.68, rawMacro);
          float mesoFbm = macroFbm;
          float secondaryBasin = macroFbm;
          if (camDist <= 85.0) {
            float rawMeso = puddlePerlinNoise(worldXZ * 0.13 + vec2(4.7, -3.1));
            vec2 rotatedXZ = vec2(worldXZ.x * 0.032 - worldXZ.y * 0.021, worldXZ.x * 0.021 + worldXZ.y * 0.032);
            float rawSecondary = puddleFbm2(rotatedXZ + vec2(11.3, 5.9));
            mesoFbm = smoothstep(0.30, 0.70, rawMeso);
            secondaryBasin = smoothstep(0.34, 0.66, rawSecondary);
          }
          vec4 volSample = texture(uRoadVolumeTex, vec3(worldXZ.x * 0.035, 0.25, worldXZ.y * 0.035));
          return clamp(macroFbm * 0.52 + mesoFbm * 0.22 + secondaryBasin * 0.20 + (volSample.a - 0.5) * 0.14, 0.0, 1.0);
        }

        // 微風による水面さざ波法線（雨が止んだ後の残水でも水面を微細に揺らす）
        vec2 calculateCapillaryWaves(vec2 uv, float time) {
          float w1 = sin(uv.x * 3.8 + uv.y * 2.9 + time * 2.1) + 0.5 * sin(uv.x * 8.2 - uv.y * 5.9 + time * 3.1);
          float w2 = cos(uv.x * 3.1 - uv.y * 4.2 - time * 1.7) + 0.5 * cos(uv.x * 6.5 + uv.y * 7.8 - time * 2.5);
          return vec2(w1, w2) * 0.018;
        }

        // 雨滴リップル法線生成 (3層の時間オフセット同心円波紋 + 分散リング干渉)
        vec3 calculateRainRipples(vec2 uv, float time, float intensity) {
          vec2 p = uv * 2.75;
          vec3 rippleNormal = vec3(0.0, 0.0, 1.0);

          // 雨上がり（intensity == 0）ではごく穏やかな微風ゆらぎのみに抑え、降雨時（intensity > 0）にさざ波と着水波紋を付与
          float breezeScale = 0.25 + 0.75 * clamp(intensity, 0.0, 1.0);
          rippleNormal.xy += calculateCapillaryWaves(uv, time) * breezeScale;

          if (intensity <= 0.01) {
            return normalize(rippleNormal);
          }

          // 3層の時間オフセットグリッドによる着水波紋
          for (int layer = 0; layer < 3; layer++) {
            float layerScale = 1.0 + float(layer) * 0.34;
            float layerTime = time * uRippleSpeed + float(layer) * 1.47;
            vec2 gridPos = p * layerScale + float(layer) * vec2(13.4, 27.1);
            vec2 cellId = floor(gridPos);
            vec2 cellFrac = fract(gridPos);

            // 各セルの着水中心点
            vec2 dropCenter = 0.20 + 0.60 * puddleHash2D(cellId);
            vec2 diff = cellFrac - dropCenter;
            float dist = length(diff);

            // 時間周期で広がる同心円波紋リング（外周減衰 + 滑らかな正弦波）
            float dropAge = fract(layerTime * 1.18 + dot(cellId, vec2(0.37, 0.73)));
            float waveRadius = dropAge * 0.78;
            float waveDist = dist - waveRadius;

            float ringEnvelope = exp(-abs(waveDist) * 14.5) * exp(-dist * 3.2) * (1.0 - dropAge);
            float wave = sin(waveDist * 48.0) * ringEnvelope;
            vec2 grad = normalize(diff + 0.0001) * wave * 0.46;

            rippleNormal.xy += grad * intensity;
          }

          return normalize(rippleNormal);
        }

        // 水たまり表面の解析的平面鏡面反射（空・雲・太陽/月・丸の内/渋谷高層ビル群・街灯ネオン）
        vec3 calculatePuddleEnvReflection(vec3 worldPos, vec3 worldNormal, float puddleDepth) {
          vec3 V = normalize(cameraPosition - worldPos);
          vec3 N = normalize(worldNormal);
          vec3 R = reflect(-V, N);
          R.y = max(R.y, 0.015);

          // 1. 水の物理フレネル反射率 (Schlick近似: 自乗連鎖で pow 回避)
          float NoV = max(dot(N, V), 0.0);
          float omv = 1.0 - NoV;
          float omv2 = omv * omv;
          float fresnel = 0.02 + 0.98 * (omv2 * omv2 * omv);

          // 2. 大気スカイドーム反射（地平線〜天頂のグラデーション + 立体雲レイヤー + 太陽方向のグロー）
          float skyElev = sqrt(clamp(R.y, 0.0, 1.0));
          vec3 skyGrad = mix(uSkyHorizonColor, uSkyZenithColor, skyElev);
          vec3 sunDir = uSunDirection;
          vec3 flatR = vec3(R.x, R.y * 0.35 + 0.001, R.z);
          vec3 flatSun = vec3(sunDir.x, sunDir.y * 0.35 + 0.001, sunDir.z);
          float azDot = max(dot(flatR / max(length(flatR), 0.001), flatSun / max(length(flatSun), 0.001)), 0.0);
          float sunAzimuthGlow = azDot * azDot * azDot;
          skyGrad += uSunColor * sunAzimuthGlow * (0.32 * (1.0 - uNightFactor * 0.45));

          vec2 skyCloudUv = R.xz / (R.y + 0.38) * 0.36 + vec2(uTime * 0.006, -uTime * 0.004);
          float cloudReflNoise = puddleFbm2(skyCloudUv);
          float cloudReflMask = smoothstep(0.44, 0.72, cloudReflNoise) * smoothstep(0.03, 0.35, R.y);
          vec3 cloudHighlightColor = mix(
            mix(vec3(0.96, 0.98, 1.0), uSunColor * 1.15, 0.45),
            vec3(0.24, 0.32, 0.48),
            uNightFactor
          );
          skyGrad = mix(skyGrad, cloudHighlightColor, cloudReflMask * 0.55);

          // 3. 丸の内高層ビル群＆東京駅赤レンガ駅舎のシルエット＆アンチエイリアス窓明かり反射（非ビル領域では atan/sin をスキップ）
          // Why not: worldPos.z の周期サイン波で窓柱を作ると路面上に等間隔の横縞模様が現れるため、
          // 視線反射ベクトル R の方位角と仰角のみに基づく環境反射として評価する
          float lateralAngle = abs(R.x) / (abs(R.z) + 0.45);
          float buildingHeightMask = smoothstep(0.40, 0.10, R.y) * smoothstep(0.22, 0.62, lateralAngle);
          vec3 envColor = skyGrad;
          if (buildingHeightMask > 0.005) {
            vec3 buildingFacadeColor = mix(vec3(0.06, 0.09, 0.15), vec3(0.015, 0.03, 0.06), uNightFactor);
            float floorBands = smoothstep(0.32, 0.78, sin(R.y * 30.0) * 0.5 + 0.5);
            float bayPillars = smoothstep(0.28, 0.75, sin(atan(R.x, R.z) * 20.0) * 0.5 + 0.5);
            float windowGlowMask = floorBands * bayPillars * smoothstep(0.02, 0.28, R.y);
            float windowLightStrength = mix(0.24, 0.80, max(uNightFactor, uRainWetness * 0.60));
            vec3 windowColor = mix(vec3(1.0, 0.80, 0.46), vec3(0.45, 0.82, 1.0), clamp(R.z * 0.5 + 0.5, 0.0, 1.0));
            vec3 cityReflection = buildingFacadeColor + windowColor * windowGlowMask * windowLightStrength;
            envColor = mix(skyGrad, cityReflection, buildingHeightMask * 0.64);
          }

          // 4. 街灯（アンバー）＆都市ネオンの滑らかな水面反射グロー（座標非依存：86km² 全域で機能する方位角ベース反射）
          // Why not exp(-abs(abs(worldPos.x) - 11.5) * 0.10):
          // 丸の内原点 (x = ±11.5m) をハードコードすると、渋谷や大東京広域エリアで街灯反射が完全に消失するため。
          float lampDirGlow = smoothstep(0.12, 0.72, abs(R.x)) * smoothstep(0.45, 0.04, R.y);
          float rippleDistort = (N.x + N.z) * 4.2;
          float streetLampStreak = lampDirGlow * clamp(1.0 + rippleDistort, 0.45, 1.85);
          vec3 lampGlowColor = vec3(1.0, 0.74, 0.34) * streetLampStreak * mix(0.28, 0.85, max(uNightFactor, uRainWetness * 0.65));

          envColor += lampGlowColor;

          // 5. 太陽・月光の補助水面ハイライト（角度ガード + 自乗連鎖で pow 回避）
          float sunDot = dot(R, sunDir);
          vec3 sunSpecular = vec3(0.0);
          if (sunDot > 0.70) {
            float sc2 = sunDot * sunDot;
            float sc4 = sc2 * sc2;
            float sc8 = sc4 * sc4;
            float sc16 = sc8 * sc8;
            float sc32 = sc16 * sc16;
            float sunSpecCore = sc32 * sc32;
            sunSpecular = uSunColor * (sunSpecCore * 0.15) * (1.0 - uNightFactor * 0.35);
          }

          // 6. 波紋リングの繊細なハイライト
          float rippleTilt = length(N.xz);
          vec3 rippleEdgeSparkle = mix(uSkyHorizonColor, vec3(0.90, 0.96, 1.0), 0.55) * smoothstep(0.015, 0.18, rippleTilt) * (0.20 + 0.30 * clamp(uRippleIntensity, 0.0, 1.0));

          // 水深に応じた水色吸収とフレネル合成 (Schlick: mix(waterTint, reflectedRadiance, fresnel))
          vec3 waterTint = vec3(0.025, 0.048, 0.078);
          vec3 reflectedRadiance = envColor + sunSpecular + rippleEdgeSparkle;
          return mix(waterTint, reflectedRadiance, fresnel) * (0.85 + 0.15 * puddleDepth);
        }

        // 歩道舗装パターン評価: x=タイル明暗, y=目地溝マスク, z=横断勾配dH/du, w=縦断勾配dH/dv（brickHue も同時返却）
        vec4 evaluateSidewalkPaving(vec2 uvMeters, float camDist, out float outBrickHue) {
          outBrickHue = 0.5;
          if (uSidewalkPavingMode == 0 || camDist > 58.0) {
            return vec4(1.0, 0.0, 0.0, 0.0);
          }

          float maxDist = (uSidewalkPavingMode == 2) ? 50.0 : 58.0;
          float fadeStart = (uSidewalkPavingMode == 2) ? 30.0 : 36.0;
          float lodFade = 1.0 - smoothstep(fadeStart, maxDist, camDist);

          float tileW = 0.45;
          float tileL = 0.45;
          float staggerScale = 0.5;
          float groutHalf = 0.022;
          float toneRange = 0.14;

          if (uSidewalkPavingMode == 2) {
            // インターロッキングブロック (0.10m x 0.20m ランニングボンド)
            tileW = 0.10;
            tileL = 0.20;
            staggerScale = 0.5;
            groutHalf = 0.055;
            toneRange = 0.24;
          } else if (uSidewalkPavingMode == 3) {
            // コンクリート平板 (0.30m x 0.30m 格子目地)
            tileW = 0.30;
            tileL = 0.30;
            staggerScale = 0.0;
            groutHalf = 0.028;
            toneRange = 0.16;
          }

          float rowIdx = floor(uvMeters.x / tileW);
          float stagger = mod(abs(rowIdx), 2.0) * staggerScale;
          vec2 cellUv = vec2(uvMeters.x / tileW, uvMeters.y / tileL + stagger);
          vec2 cellId = floor(cellUv);
          vec2 cellFrac = fract(cellUv);

          vec2 rand2 = puddleHash2D(cellId);
          outBrickHue = rand2.y;
          float edgeDistX = min(cellFrac.x, 1.0 - cellFrac.x);
          float edgeDistY = min(cellFrac.y, 1.0 - cellFrac.y);
          float edgeDist = min(edgeDistX, edgeDistY);
          float groutMask = (1.0 - smoothstep(groutHalf * 0.45, groutHalf, edgeDist)) * lodFade;

          float gx = (smoothstep(0.0, groutHalf, cellFrac.x) - smoothstep(1.0 - groutHalf, 1.0, cellFrac.x));
          float gy = (smoothstep(0.0, groutHalf, cellFrac.y) - smoothstep(1.0 - groutHalf, 1.0, cellFrac.y));
          float bevelGradX = (cellFrac.x < 0.12 || cellFrac.x > 0.88) ? (0.5 - step(0.5, cellFrac.x)) * (1.0 - gx) : 0.0;
          float bevelGradY = (cellFrac.y < 0.12 || cellFrac.y > 0.88) ? (0.5 - step(0.5, cellFrac.y)) * (1.0 - gy) : 0.0;

          float curbGrime = (uSidewalkPavingMode == 1 || uSidewalkPavingMode == 2)
            ? smoothstep(0.32, 0.01, abs(uvMeters.x)) * 0.10
            : 0.0;
          float tileTone = mix(1.0, (1.0 - toneRange * 0.5 + rand2.x * toneRange) * (1.0 - curbGrime), lodFade);
          return vec4(tileTone, groutMask, bevelGradX * lodFade, bevelGradY * lodFade);
        }
        `,
      );

      // 歩道・広場の 2 スケール UV ブレンド（マクロ ~24-31m + 近距離ディテール ~2.4m）＋3D 微細粒子＋歩道舗装目地
      shader.fragmentShader = shader.fragmentShader.replace(
        "#include <color_fragment>",
        /* glsl */ `
        #include <color_fragment>
        float pavingCamDist = length(cameraPosition - vWorldPosition);
        float sidewalkBrickHue = 0.5;
        vec4 sidewalkPaving = evaluateSidewalkPaving(vPavingUv, pavingCamDist, sidewalkBrickHue);
        if (uSidewalkPavingMode > 0) {
          diffuseColor.rgb *= sidewalkPaving.x;
          if (uSidewalkPavingMode == 2) {
            vec3 brickTint = mix(vec3(0.95, 0.96, 1.0), vec3(1.05, 0.98, 0.92), sidewalkBrickHue);
            diffuseColor.rgb *= mix(vec3(1.0), brickTint, 1.0 - smoothstep(30.0, 50.0, pavingCamDist));
          }
          diffuseColor.rgb = mix(diffuseColor.rgb, diffuseColor.rgb * 0.52, sidewalkPaving.y);
        }
        // UV スケールの異なる 2 枚ブレンド（Triplanar を使わず軽量にタイル繰り返し感を破壊）
        vec2 pavingMacroUv = (uSidewalkPavingMode > 0)
          ? (vPavingUv * vec2(0.042, 0.038) + vWorldPosition.xz * 0.011)
          : (vWorldPosition.xz * 0.032);
        vec4 pavingMacroSample = texture2D(uPavingVariation2D, pavingMacroUv);
        float pavingMacroAlbedoMult = mix(0.86, 1.14, pavingMacroSample.r);
        float pavingRoughBlendDelta = (pavingMacroSample.a - 0.5) * 0.24;
        diffuseColor.rgb *= pavingMacroAlbedoMult;
        if (uPavingDetailLevel >= 0.5 && pavingCamDist < 65.0) {
          float pavingDetailFade = (1.0 - smoothstep(28.0, 65.0, pavingCamDist)) * clamp(uPavingDetailLevel * 0.5, 0.0, 1.0);
          vec2 pavingDetailBaseUv = (uSidewalkPavingMode > 0) ? vPavingUv : vWorldPosition.xz;
          vec2 pavingDetailUv = vec2(
            pavingDetailBaseUv.x * 0.38 - pavingDetailBaseUv.y * 0.21,
            pavingDetailBaseUv.x * 0.21 + pavingDetailBaseUv.y * 0.38
          );
          vec4 pavingDetailSample = texture2D(uPavingVariation2D, pavingDetailUv);
          float detailAlbedoMult = mix(1.0, mix(0.92, 1.08, pavingDetailSample.g), pavingDetailFade);
          float grimeSpotDarken = mix(1.0, 0.86, pavingDetailSample.b * pavingDetailFade * 0.65);
          diffuseColor.rgb *= detailAlbedoMult * grimeSpotDarken;
          pavingRoughBlendDelta += (pavingDetailSample.a - 0.5) * 0.16 * pavingDetailFade;
        }
        if (pavingCamDist < 28.0) {
          vec3 stoneCoordFine = vWorldPosition * 0.36;
          vec4 stoneVolFine = texture(uRoadVolumeTex, stoneCoordFine);
          diffuseColor.rgb *= mix(0.93, 1.07, stoneVolFine.r);
        }
        `,
      );

      // カラー・粗さ・メタルネス・解析的鏡面反射変調部: 水深・濡れ縁・鏡面化（距離 LOD: 175m 以内まで滑らかにフェード）
      // How: Three.js meshphysical フラグメントでは color_fragment → metalnessmap_fragment → normal_fragment_maps の順に実行されるため、
      // ここで samplePuddleBasin と calculateRainRipples を1回だけ評価してキャッシュ変数へ保持し、normal_fragment_maps で再利用する。
      shader.fragmentShader = shader.fragmentShader.replace(
        "#include <metalnessmap_fragment>",
        /* glsl */ `
        #include <metalnessmap_fragment>
        roughnessFactor = clamp(roughnessFactor + pavingRoughBlendDelta, 0.18, 0.96);
        float cachedPuddleCore = 0.0;
        float cachedPuddleDistFade = 0.0;
        vec3 cachedPuddleRippleN = vec3(0.0, 0.0, 1.0);
        if (uSidewalkPavingMode > 0 && uRainWetness > 0.01 && pavingCamDist < 58.0) {
          diffuseColor.rgb *= mix(1.0, 0.72, sidewalkPaving.y * clamp(uRainWetness, 0.0, 1.0));
          roughnessFactor = clamp(roughnessFactor + sidewalkPaving.y * 0.12, 0.1, 0.96);
        }
        if (uRainWetness > 0.01 && pavingCamDist < 175.0) {
          float puddleDistFade = 1.0 - smoothstep(125.0, 175.0, pavingCamDist);
          cachedPuddleDistFade = puddleDistFade;
          float pNoise = samplePuddleBasin(vWorldPosition.xz, pavingCamDist);
          float effectiveThreshold = uPuddleThreshold - uRainWetness * 0.08;

          // 濡れ縁（水たまり周囲のアスファルト・石畳浸透湿潤帯）
          float wetEdge = smoothstep(effectiveThreshold - 0.18, effectiveThreshold, pNoise) * puddleDistFade;
          // 水たまり本体（浅瀬〜深部）
          float puddleCore = smoothstep(effectiveThreshold, effectiveThreshold + 0.055, pNoise) * smoothstep(0.0, 0.25, uRainWetness) * puddleDistFade;
          cachedPuddleCore = puddleCore;
          // 水際メニスカスリング（表面張力による境界の濃い縁取り）
          float meniscusRing = wetEdge * (1.0 - puddleCore);

          // 1. 実測ベースカラー暗化（PR6）: 一般湿潤 38% 暗化（×0.62）、濡れ縁追加 ×0.86（合計 47%）、水たまり追加 ×0.85（合計 50%）
          diffuseColor.rgb *= mix(1.0, ${puddleWetCoeffs.dampAlbedoMultiplier.toFixed(2)}, uRainWetness * puddleDistFade);
          diffuseColor.rgb *= mix(1.0, ${puddleWetCoeffs.wetEdgeAdditionalMultiplier.toFixed(2)}, wetEdge * clamp(uRainWetness, 0.0, 1.0));
          diffuseColor.rgb *= mix(1.0, ${puddleWetCoeffs.puddleAdditionalAlbedoMultiplier.toFixed(2)}, puddleCore);
          diffuseColor.rgb *= (1.0 - meniscusRing * ${puddleWetCoeffs.meniscusDarken.toFixed(2)});

          // 2. 実測ベース粗さ (Roughness): 湿り 0.38（目安 0.30〜0.50）、水たまり 0.08〜0.12（目安 0.05〜0.15）
          float dryRoughness = roughnessFactor;
          float wetAsphaltRoughness = mix(dryRoughness, ${puddleWetCoeffs.dampRoughness.toFixed(2)}, uRainWetness * puddleDistFade);
          float puddleTargetRoughness = ${puddleWetCoeffs.puddleRoughnessBase.toFixed(2)} + ${puddleWetCoeffs.puddleRoughnessRippleBoost.toFixed(2)} * clamp(uRippleIntensity * uRainWetness, 0.0, 1.0);
          roughnessFactor = mix(wetAsphaltRoughness, puddleTargetRoughness, puddleCore);

          // 3. 誘電体水膜として metalness を 0.04 へ正規化（旧 0.84 の非物理鏡面化を撤廃）
          metalnessFactor = mix(metalnessFactor, ${puddleWetCoeffs.puddleMetalness.toFixed(2)}, puddleCore);

          // 4. 水たまり波紋法線のキャッシュ評価（Planar UV 歪みおよび法線平坦化で共有）
          if (puddleCore > 0.01) {
            float rippleLod = 1.0 - smoothstep(55.0, 115.0, pavingCamDist);
            cachedPuddleRippleN = calculateRainRipples(vWorldPosition.xz, uTime, (uRainWetness * uRippleIntensity) * rippleLod);
          }
        }
        `,
      );

      // 法線マップ適用部: 舗装目地段差 + キャッシュ済みリップルによる水面法線の変調（重複フェッチ・FBMを完全排除）
      shader.fragmentShader = shader.fragmentShader.replace(
        "#include <normal_fragment_maps>",
        /* glsl */ `
        #include <normal_fragment_maps>

        if (uSidewalkPavingMode > 0 && pavingCamDist < 36.0) {
          vec3 jointShift = vec3(sidewalkPaving.z * 0.14, 0.0, sidewalkPaving.w * 0.14);
          vec3 jointViewPerturb = mat3(viewMatrix) * jointShift;
          vec3 jointCombined = normal + clamp(jointViewPerturb, vec3(-0.18), vec3(0.18));
          normal = jointCombined / max(length(jointCombined), 0.001);
        }
        if (cachedPuddleCore > 0.01 && pavingCamDist < 165.0) {
          float normalDistFade = 1.0 - smoothstep(115.0, 165.0, pavingCamDist);
          float isPuddleArea = cachedPuddleCore * normalDistFade;
          vec3 perturbedN = vec3(cachedPuddleRippleN.x, cachedPuddleRippleN.z, cachedPuddleRippleN.y);
          normal = normalize(mix(normal, normalize(mat3(viewMatrix) * perturbedN), isPuddleArea * 0.95));
        }
        `,
      );

      // 単一平面 Planar Reflection を歩道・広場の水たまりマスクへ Schlick フレネルで合成（IBL 二重加算防止）
      shader.fragmentShader = shader.fragmentShader.replace(
        "#include <lights_fragment_end>",
        /* glsl */ `
        #include <lights_fragment_end>

        if (uRainWetness > 0.01 && pavingCamDist < 175.0) {
          float puddleNoV = clamp(dot(geometryNormal, geometryViewDir), 0.0, 1.0);
          float pOmv = 1.0 - puddleNoV;
          float pOmv2 = pOmv * pOmv;
          float waterFresnel = 0.02 + 0.98 * (pOmv2 * pOmv2 * pOmv);

          float planarPuddleWeight = 0.0;
          float dampPlanarBlend = 0.0;
          if (uPlanarReflectionStrength > 0.001) {
            if (cachedPuddleCore > 0.01) {
              float distortScale = 0.024 + 0.016 * clamp(uRippleIntensity, 0.0, 1.0);
              float puddleBlurPx = mix(0.0, 0.85, clamp(uRippleIntensity, 0.0, 1.0));
              vec4 planarPuddle = samplePlanarRoadReflection(vWorldPosition, cachedPuddleRippleN.xy, distortScale, puddleBlurPx, pavingCamDist);
              planarPuddleWeight = planarPuddle.a * cachedPuddleDistFade;
              if (planarPuddleWeight > 0.001) {
                float puddleBlend = cachedPuddleCore * planarPuddleWeight;
                float puddleReflGain = mix(0.10, 1.0, waterFresnel) * (0.88 + 0.12 * cachedPuddleCore);
                reflectedLight.indirectSpecular = mix(reflectedLight.indirectSpecular, planarPuddle.rgb * puddleReflGain, puddleBlend);
              }
            }

            float dampMask = uRainWetness * (1.0 - cachedPuddleCore) * cachedPuddleDistFade;
            if (dampMask > 0.02 && pavingCamDist < 100.0) {
              float dampDistFade = 1.0 - smoothstep(60.0, 100.0, pavingCamDist);
              vec4 planarDamp = samplePlanarRoadReflection(vWorldPosition, vec2(0.0), 0.0, 2.8, pavingCamDist);
              dampPlanarBlend = dampMask * dampDistFade * planarDamp.a * 0.20;
              if (dampPlanarBlend > 0.001) {
                float dampRoughAtten = clamp(1.0 - roughnessFactor * 0.65, 0.2, 0.85);
                reflectedLight.indirectSpecular = mix(reflectedLight.indirectSpecular, planarDamp.rgb * waterFresnel * dampRoughAtten, dampPlanarBlend);
              }
            }
          }

          if (cachedPuddleCore > 0.01) {
            float rippleTilt = length(cachedPuddleRippleN.xy);
            vec3 rippleEdgeSparkle = mix(uSkyHorizonColor, vec3(0.90, 0.96, 1.0), 0.55)
              * smoothstep(0.02, 0.20, rippleTilt)
              * (0.05 + 0.14 * clamp(uRippleIntensity, 0.0, 1.0));
            reflectedLight.indirectSpecular += rippleEdgeSparkle * cachedPuddleCore * cachedPuddleDistFade;

            float fallbackMask = cachedPuddleCore * (1.0 - planarPuddleWeight);
            if (fallbackMask > 0.01) {
              vec3 puddleWorldN = normalize(vec3(cachedPuddleRippleN.x * 0.72, cachedPuddleRippleN.z, cachedPuddleRippleN.y * 0.72));
              vec3 puddleEnvReflection = clamp(calculatePuddleEnvReflection(vWorldPosition, puddleWorldN, cachedPuddleCore), vec3(0.0), vec3(1.25));
              reflectedLight.indirectSpecular = mix(
                reflectedLight.indirectSpecular,
                puddleEnvReflection * mix(0.25, 0.95, waterFresnel),
                fallbackMask
              );
            }
          }

          float reflectedFraction = clamp(cachedPuddleCore * waterFresnel * 0.65 + dampPlanarBlend * waterFresnel * 0.35, 0.0, 0.72);
          float diffuseEnergyKeep = 1.0 - reflectedFraction;
          reflectedLight.directDiffuse *= diffuseEnergyKeep;
          reflectedLight.indirectDiffuse *= diffuseEnergyKeep;
        }
        `,
      );
    };
  }

  /**
   * 天候・太陽・空色・波紋強度を水たまりマテリアルへ一括同期する。
   * How: WeatherSystem から取得した環境光をユニフォームへ反映し、水たまりの鏡面反射色をリアルタイム更新する。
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
}
