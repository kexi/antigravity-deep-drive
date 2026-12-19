import * as THREE from "three";
import type { TimeOfDay } from "../types";

export interface EnoshimaIslandSurfParams {
  /** 江の島沿岸・稚児ヶ淵・ヨットハーバーの距離場砕波リング有効化（既定: true） */
  islandSurfEnabled?: boolean;
  /** 江の島本島中心 XZ（アンカー相対 [m]、既定: [-2150, +770]） */
  islandCenterXZ?: [number, number];
  /** 江の島本島楕円近似半径 XZ [m]（既定: [405, 255]） */
  islandRadiiXZ?: [number, number];
  /** 江の島本島長軸回転角 [rad]（NE–SW 稜線方向、既定: -0.34） */
  islandRotationRad?: number;
  /** 稚児ヶ淵・岩礁帯中心 XZ（アンカー相対 [m]、既定: [-2552, +989]） */
  chigoCenterXZ?: [number, number];
  /** 稚児ヶ淵砕波半径 [m]（既定: 95） */
  chigoRadius?: number;
  /** 湘南港ヨットハーバー泊地中心 XZ（アンカー相対 [m]、既定: [-1540, +811]） */
  harborCenterXZ?: [number, number];
  /** 湘南港泊地半径 XZ [m]（既定: [195, 155]） */
  harborRadiiXZ?: [number, number];
  /** 防波堤外周の砕波ライン半径 [m]（既定: 220） */
  harborBreakwaterRadius?: number;
  /** 島・岩礁・防波堤の砕波フォーム全体強度（既定: 1.0） */
  islandFoamIntensity?: number;
  /** 片瀬東浜・西浜へ延伸する本土側曲線汀線有効化（既定: true） */
  kataseSurfEnabled?: boolean;
}

export interface EnoshimaOceanOptions extends EnoshimaIslandSurfParams {
  /** 深海（相模湾沖合）のベース吸光カラー */
  deepColor?: number;
  /** 浅瀬（七里ヶ浜沿岸）のティール吸光カラー */
  shallowColor?: number;
  /** 波頭を逆光が透過するエメラルドサブサーフェス散乱カラー */
  scatterColor?: number;
  /** 汀線（岸辺）の Z 座標（既定: アンカー相対 +55.0m） */
  shoreZ?: number;
  /** 波位相・汀線計算で差し引くアンカー XZ 座標（float32 精度劣化防止用。既定: (0, 0)） */
  anchorXZ?: [number, number];
  /** うねりの高さスケール（既定: 1.0） */
  waveHeight?: number;
  /** うねりの進行速度スケール（既定: 1.0） */
  waveSpeed?: number;
}

const OCEAN_TIME_PARAMS: Record<
  TimeOfDay,
  { glitterScale: number; skyReflectScale: number; sssScale: number; ambientTint: number }
> = {
  morning: {
    glitterScale: 0.92,
    skyReflectScale: 0.95,
    sssScale: 0.9,
    ambientTint: 0xffe4c4,
  },
  day: {
    glitterScale: 1.0,
    skyReflectScale: 1.0,
    sssScale: 1.15,
    ambientTint: 0xdbeafe,
  },
  sunset: {
    glitterScale: 0.96,
    skyReflectScale: 0.9,
    sssScale: 0.82,
    ambientTint: 0xdfa87c,
  },
  night: {
    glitterScale: 0.42,
    skyReflectScale: 0.62,
    sssScale: 0.14,
    ambientTint: 0x4768a8,
  },
};

const OCEAN_VERTEX_SHADER = /* glsl */ `
  uniform float uTime;
  uniform float uShoreZ;
  uniform vec2 uAnchorXZ;
  uniform float uWaveHeight;
  uniform float uWaveSpeed;
  uniform float uIslandSurfEnabled;
  uniform float uKataseSurfEnabled;
  uniform vec2 uIslandCenterXZ;
  uniform vec2 uIslandRadiiXZ;
  uniform float uIslandRotationRad;
  uniform vec2 uHarborCenterXZ;
  uniform vec2 uHarborRadiiXZ;

  varying vec3 vWorldPos;
  varying vec2 vLocalXZ;
  varying vec3 vWaveNormal;
  varying float vWaveElevation;
  varying float vCrestFactor;
  varying float vShoreDist;
  varying float vHarborCalm;

  // 七里ヶ浜から腰越・片瀬東浜・片瀬西浜へ連続する本土汀線 Z（アンカー相対）
  float computeMainlandShoreZ(float xRel, float baseShoreZ) {
    if (uKataseSurfEnabled < 0.5) {
      return baseShoreZ;
    }
    float offset = baseShoreZ - 55.0;
    // 東側（七里ヶ浜東端方向）の緩やかな南向きカーブ
    float eastCurve = clamp(xRel / 600.0, 0.0, 1.5) * 65.0;
    // 七里ヶ浜 (x=0, z=+55) → 片瀬東浜 (x=-1150, z=-92)
    float toKatase = (1.0 - smoothstep(-1120.0, 40.0, xRel)) * -147.0;
    // 腰越漁港付近の小突出 (+38m)
    float kd = (xRel + 740.0) / 180.0;
    float koshigoeBump = exp(-(kd * kd)) * 38.0;
    // 弁天橋北詰〜片瀬西浜 (x=-1722 で z≈-24、さらに西でも砂浜ラインを維持)
    float westArc = (1.0 - smoothstep(-1722.0, -1150.0, xRel)) * 68.0;
    float farWestSweep = (1.0 - smoothstep(-2950.0, -1850.0, xRel)) * -42.0;
    return 55.0 + offset + eastCurve + toKatase + koshigoeBump + westArc + farWestSweep;
  }

  float computeIslandApproxDist(vec2 relXZ) {
    vec2 d = relXZ - uIslandCenterXZ;
    float c = cos(uIslandRotationRad);
    float s = sin(uIslandRotationRad);
    vec2 rot = vec2(d.x * c - d.y * s, d.x * s + d.y * c);
    vec2 q = rot / max(uIslandRadiiXZ, vec2(10.0));
    float lenQ = length(q);
    float minR = min(uIslandRadiiXZ.x, uIslandRadiiXZ.y);
    return (lenQ - 1.0) * minR;
  }

  float computeHarborCalmMask(vec2 relXZ) {
    vec2 q = (relXZ - uHarborCenterXZ) / max(uHarborRadiiXZ, vec2(10.0));
    float d = length(q);
    return 1.0 - smoothstep(0.76, 1.06, d);
  }

  vec3 evaluateGerstnerWave(
    vec2 rawDir,
    float steepness,
    float wavelength,
    vec2 pXZ,
    float t,
    float ampScale,
    inout vec3 tangent,
    inout vec3 binormal,
    inout float crestAccum
  ) {
    float k = 6.2831853 / wavelength;
    float c = sqrt(9.81 / k);
    vec2 d = normalize(rawDir);
    float phase = k * (dot(d, pXZ) - c * t);
    float s = sin(phase);
    float cVal = cos(phase);

    float q = steepness * ampScale;
    float amp = q / k;

    tangent += vec3(
      -d.x * d.x * q * s,
      d.x * q * cVal,
      -d.x * d.y * q * s
    );
    binormal += vec3(
      -d.x * d.y * q * s,
      d.y * q * cVal,
      -d.y * d.y * q * s
    );

    crestAccum += max(0.0, s) * steepness;
    return vec3(d.x * amp * cVal, amp * s, d.y * amp * cVal);
  }

  void main() {
    vec4 baseWorld = modelMatrix * vec4(position, 1.0);
    vec2 relXZ = baseWorld.xz - uAnchorXZ;
    float shoreZ = computeMainlandShoreZ(relXZ.x, uShoreZ);
    float shoreDist = relXZ.y - shoreZ;

    // 湘南港ヨットハーバー泊地内は防波堤に守られた静穏水面とする
    float harborCalm = uIslandSurfEnabled > 0.5 ? computeHarborCalmMask(relXZ) : 0.0;
    float islandDist = uIslandSurfEnabled > 0.5 ? computeIslandApproxDist(relXZ) : 500.0;
    float islandShoreDamp = mix(0.22, 1.0, smoothstep(-4.0, 32.0, islandDist));

    // 遠景の三角形で頂点波がゼブラ状にエイリアスしないよう、距離に応じて長周期うねり変位と法線傾きを滑らかに減衰
    float camDist = length(cameraPosition - baseWorld.xyz);
    float swellDistFade = 1.0 - smoothstep(180.0, 1600.0, camDist);

    // 浅瀬では波が押し潰れすぎないよう岸手前で滑らかに減衰させる（汀線貫通防止）
    float shoreAmp = smoothstep(-2.0, 28.0, shoreDist);
    float sd = (shoreDist - 36.0) / 28.0;
    float shoalingBoost = 1.0 + 0.28 * exp(-(sd * sd));
    float ampScale =
      uWaveHeight *
      mix(0.18, 1.0, shoreAmp) *
      shoalingBoost *
      islandShoreDamp *
      mix(1.0, 0.22, harborCalm) *
      swellDistFade;
    float t = uTime * uWaveSpeed;

    vec3 tangent = vec3(1.0, 0.0, 0.0);
    vec3 binormal = vec3(0.0, 0.0, 1.0);
    vec3 offset = vec3(0.0);
    float crestAccum = 0.0;

    // 頂点シェーダーは波長 >= 28m の長周期うねり4層のみに限定（短周期はフラグメント解析法線で表現し遠景縞を根絶）
    offset += evaluateGerstnerWave(vec2(0.18, -0.98), 0.12, 62.0, relXZ, t, ampScale, tangent, binormal, crestAccum);
    offset += evaluateGerstnerWave(vec2(0.42, -0.91), 0.10, 44.0, relXZ, t, ampScale, tangent, binormal, crestAccum);
    offset += evaluateGerstnerWave(vec2(-0.34, -0.94), 0.09, 35.0, relXZ, t, ampScale, tangent, binormal, crestAccum);
    offset += evaluateGerstnerWave(vec2(0.68, -0.73), 0.07, 28.5, relXZ, t, ampScale, tangent, binormal, crestAccum);

    vec4 displacedWorld = vec4(baseWorld.xyz + offset, 1.0);
    vWorldPos = displacedWorld.xyz;
    vLocalXZ = relXZ + offset.xz;
    vec3 rawNormal = normalize(cross(binormal, tangent));
    vWaveNormal = normalize(mix(vec3(0.0, 1.0, 0.0), rawNormal, swellDistFade));
    vWaveElevation = offset.y;
    vCrestFactor = clamp(crestAccum * 2.1, 0.0, 1.0);
    vShoreDist = shoreDist;
    vHarborCalm = harborCalm;

    gl_Position = projectionMatrix * viewMatrix * displacedWorld;
  }
`;

const OCEAN_FRAGMENT_SHADER = /* glsl */ `
  uniform float uTime;
  uniform float uWaveSpeed;
  uniform float uWaveHeight;
  uniform float uShoreZ;
  uniform vec3 uSunDir;
  uniform vec3 uSunColor;
  uniform vec3 uSkyHorizon;
  uniform vec3 uSkyZenith;
  uniform vec3 uDeepColor;
  uniform vec3 uShallowColor;
  uniform vec3 uScatterColor;
  uniform vec3 uAmbientTint;
  uniform float uRainWetness;
  uniform float uCloudCover;
  uniform float uGlitterScale;
  uniform float uSkyReflectScale;
  uniform float uSssScale;
  uniform float uIslandSurfEnabled;
  uniform float uKataseSurfEnabled;
  uniform vec2 uIslandCenterXZ;
  uniform vec2 uIslandRadiiXZ;
  uniform float uIslandRotationRad;
  uniform vec2 uChigoCenterXZ;
  uniform float uChigoRadius;
  uniform vec2 uHarborCenterXZ;
  uniform vec2 uHarborRadiiXZ;
  uniform float uHarborBreakwaterRadius;
  uniform float uIslandFoamIntensity;

  varying vec3 vWorldPos;
  varying vec2 vLocalXZ;
  varying vec3 vWaveNormal;
  varying float vWaveElevation;
  varying float vCrestFactor;
  varying float vShoreDist;
  varying float vHarborCalm;

  float hash21(vec2 p) {
    vec3 p3 = fract(vec3(p.xyx) * 0.1031);
    p3 += dot(p3, p3.yzx + 33.33);
    return fract((p3.x + p3.y) * p3.z);
  }

  float valueNoise(vec2 p) {
    vec2 i = floor(p);
    vec2 f = fract(p);
    vec2 u = f * f * (3.0 - 2.0 * f);
    float a = hash21(i);
    float b = hash21(i + vec2(1.0, 0.0));
    float c = hash21(i + vec2(0.0, 1.0));
    float d = hash21(i + vec2(1.0, 1.0));
    return mix(mix(a, b, u.x), mix(c, d, u.x), u.y);
  }

  float fbm2(vec2 p) {
    float v = 0.0;
    float a = 0.5;
    mat2 rot = mat2(0.80, -0.60, 0.60, 0.80);
    for (int i = 0; i < 3; i++) {
      v += a * valueNoise(p);
      p = rot * p * 2.03 + vec2(13.7, 29.1);
      a *= 0.5;
    }
    return v;
  }

  // 非共線4層の中波（波長 22m, 13.5m, 7.2m, 3.6m）をフラグメントで解析微分し、距離ローパスで斜めゼブラ縞を排除
  vec2 mediumWaveGrad(vec2 p, float t, float dist, float waveHeightScale, inout float extraCrest) {
    float warp = (valueNoise(p * 0.032 + vec2(t * 0.04, -t * 0.03)) - 0.5) * 4.5;
    vec2 grad = vec2(0.0);

    // 22.0m
    float f1 = 1.0 - smoothstep(450.0, 2200.0, dist);
    if (f1 > 0.001) {
      vec2 d1 = normalize(vec2(-0.22, -0.97));
      float k1 = 6.2831853 / 22.0;
      float ph1 = k1 * (dot(d1, p) + warp - sqrt(9.81 / k1) * t);
      float c1 = cos(ph1);
      float a1 = 0.075 * waveHeightScale * f1;
      grad += d1 * (a1 * c1);
      extraCrest += max(0.0, sin(ph1)) * 0.22 * f1;
    }

    // 13.5m
    float f2 = 1.0 - smoothstep(280.0, 1400.0, dist);
    if (f2 > 0.001) {
      vec2 d2 = normalize(vec2(0.48, -0.88));
      float k2 = 6.2831853 / 13.5;
      float ph2 = k2 * (dot(d2, p) - warp * 0.7 - sqrt(9.81 / k2) * t);
      float c2 = cos(ph2);
      float a2 = 0.062 * waveHeightScale * f2;
      grad += d2 * (a2 * c2);
      extraCrest += max(0.0, sin(ph2)) * 0.18 * f2;
    }

    // 7.2m
    float f3 = 1.0 - smoothstep(150.0, 780.0, dist);
    if (f3 > 0.001) {
      vec2 d3 = normalize(vec2(-0.64, -0.77));
      float k3 = 6.2831853 / 7.2;
      float ph3 = k3 * (dot(d3, p) + warp * 0.45 - sqrt(9.81 / k3) * t);
      float c3 = cos(ph3);
      float a3 = 0.052 * waveHeightScale * f3;
      grad += d3 * (a3 * c3);
      extraCrest += max(0.0, sin(ph3)) * 0.14 * f3;
    }

    // 3.6m
    float f4 = 1.0 - smoothstep(70.0, 400.0, dist);
    if (f4 > 0.001) {
      vec2 d4 = normalize(vec2(0.83, -0.56));
      float k4 = 6.2831853 / 3.6;
      float ph4 = k4 * (dot(d4, p) - warp * 0.3 - sqrt(9.81 / k4) * t);
      float a4 = 0.042 * waveHeightScale * f4;
      grad += d4 * (a4 * cos(ph4));
    }

    return grad;
  }

  // 回転3オクターブ FBM 毛細管波紋の高さ場（距離に応じたオクターブ別ローパスでシルキーな煌めきを実現）
  float capillaryHeight(vec2 p, float t, float dist) {
    float o1Fade = 1.0 - smoothstep(120.0, 820.0, dist);
    float o2Fade = 1.0 - smoothstep(55.0, 420.0, dist);
    float o3Fade = 1.0 - smoothstep(20.0, 175.0, dist);
    mat2 rot1 = mat2(0.80, -0.60, 0.60, 0.80);
    mat2 rot2 = mat2(0.45, 0.89, -0.89, 0.45);
    float h = 0.0;
    if (o1Fade > 0.001) {
      h += valueNoise(p * 0.38 + vec2(t * 0.16, -t * 0.30)) * 0.50 * o1Fade;
    }
    if (o2Fade > 0.001) {
      h += valueNoise(rot1 * p * 0.92 + vec2(-t * 0.28, -t * 0.46)) * 0.32 * o2Fade;
    }
    if (o3Fade > 0.001) {
      h += valueNoise(rot2 * p * 2.15 + vec2(t * 0.36, -t * 0.62)) * 0.18 * o3Fade;
    }
    return h;
  }

  vec3 rainRippleOffset(vec2 p, float t, float rain) {
    if (rain <= 0.01) {
      return vec3(0.0);
    }
    vec2 gridP = p * 1.4;
    vec2 cell = floor(gridP);
    vec2 f = fract(gridP) - 0.5;
    float seed = hash21(cell);
    float age = fract(t * 1.3 + seed * 7.13);
    float dist = length(f);
    float ring = sin((dist - age * 0.48) * 38.0) * exp(-dist * 7.5) * (1.0 - age);
    vec2 dir = dist > 0.001 ? f / dist : vec2(0.0);
    return vec3(dir.x * ring, 0.0, dir.y * ring) * (0.28 * rain);
  }

  // GGX マイクロファセット法線分布関数 (NDF)
  float distributionGGX(float NdotH, float alpha) {
    float a2 = alpha * alpha;
    float denom = NdotH * NdotH * (a2 - 1.0) + 1.0;
    return a2 / max(3.14159265 * denom * denom, 0.0001);
  }

  float geometrySchlickGGX(float NdotX, float roughness) {
    float r = roughness + 1.0;
    float k = (r * r) / 8.0;
    return NdotX / max(NdotX * (1.0 - k) + k, 0.0001);
  }

  void main() {
    vec3 toCam = cameraPosition - vWorldPos;
    float dist = max(length(toCam), 0.001);
    vec3 V = toCam / dist;
    vec3 L = normalize(uSunDir);

    // 遠方での高周波法線ちらつきを防止するミップ風減衰
    float detailFade = 1.0 - smoothstep(140.0, 1450.0, dist);
    float farRoughnessBoost = smoothstep(180.0, 2600.0, dist) * 0.14;
    float harborCapScale = mix(1.0, 0.32, vHarborCalm);
    float waveSpeedTime = uTime * uWaveSpeed;

    // 4層非共線中波解析法線 + 回転3オクターブ毛細管 FBM（ヨットハーバー内は静穏鏡面寄り）
    float fragCrest = vCrestFactor;
    vec2 medGradXZ = mediumWaveGrad(vLocalXZ, waveSpeedTime, dist, harborCapScale * uWaveHeight, fragCrest);
    vec3 medGrad = vec3(-medGradXZ.x, 0.0, -medGradXZ.y);

    float eps = mix(0.24, 1.35, smoothstep(30.0, 720.0, dist));
    float hC = capillaryHeight(vLocalXZ, uTime, dist);
    float hX = capillaryHeight(vLocalXZ + vec2(eps, 0.0), uTime, dist);
    float hZ = capillaryHeight(vLocalXZ + vec2(0.0, eps), uTime, dist);
    float capAmp = (0.30 + uRainWetness * 0.16) * (0.18 + 0.82 * detailFade) * harborCapScale;
    vec3 capGrad = vec3((hC - hX) / eps, 0.0, (hC - hZ) / eps) * capAmp;
    vec3 rainPerturb = rainRippleOffset(vLocalXZ, uTime, uRainWetness) * detailFade;

    vec3 N = normalize(vWaveNormal + medGrad + capGrad + rainPerturb);
    if (N.y < 0.05) {
      N.y = 0.05;
      N = normalize(N);
    }

    float NdotV = clamp(dot(N, V), 0.001, 1.0);
    float NdotL = max(dot(N, L), 0.0);

    // 物理フレネル（海水 IOR = 1.333 -> F0 = 0.02037）
    const float F0 = 0.02037;
    float fresnel = F0 + (1.0 - F0) * pow(1.0 - NdotV, 5.0);

    // Beer-Lambert 則による沿岸〜沖合の水深カラー吸光グラデーション
    float depthFactor = clamp(vShoreDist / 160.0, 0.0, 1.0);
    float transmittance = exp(-depthFactor * 2.1);
    vec3 bodyColor = mix(uDeepColor, uShallowColor, transmittance);

    // 波頭を逆光が透過するエメラルドサブサーフェス散乱 (SSS)
    vec3 sssDir = normalize(L - N * 0.42);
    float sssBack = pow(clamp(dot(V, -sssDir), 0.0, 1.0), 3.0);
    float sssHeight = clamp((vWaveElevation + 0.25) * 0.95 + fragCrest * 0.5, 0.0, 1.2);
    vec3 sssColor = uScatterColor * sssBack * sssHeight * (1.0 - NdotV * 0.65) * uSssScale;
    // 太陽光の低い拡散環境光を加え、深海でも完全に真っ黒に潰れないようにする
    float sunLift = clamp(L.y * 2.4 + 0.28, 0.14, 1.0);
    vec3 waterBody = bodyColor * mix(vec3(0.45), uAmbientTint * 0.85, 0.42) * sunLift + sssColor * 0.55;

    // 反射方向ベクトルによる空・地平線・雲・ミー散乱グロー反射
    vec3 R = reflect(-V, N);
    R.y = max(R.y, 0.004);
    float skyGrad = pow(clamp(R.y, 0.0, 1.0), 0.48);
    vec3 reflectedSky = mix(uSkyHorizon, uSkyZenith, skyGrad);

    // 太陽方向の空反射ミー散乱ハロー（夕暮れの黄金帯を海面全体に広げる）
    float sunAlign = max(dot(R, L), 0.0);
    float mieGlow = pow(sunAlign, 8.0) * 0.52 + pow(sunAlign, 48.0) * 1.15;
    float cloudDim = 1.0 - uCloudCover * 0.62;
    reflectedSky += uSunColor * mieGlow * cloudDim * uGlitterScale * 0.65;

    // 反射された柔らかい雲の筋
    float cb = (R.y - 0.14) / 0.11;
    float cloudBand = exp(-(cb * cb));
    float cloudStreak = fbm2(R.xz / (R.y + 0.18) * 1.6 + vec2(uTime * 0.008, 0.0));
    reflectedSky += mix(uSkyHorizon, uSunColor, 0.4) * cloudBand * smoothstep(0.42, 0.82, cloudStreak) * 0.24 * cloudDim;
    reflectedSky *= uSkyReflectScale;

    // 北側（鎌倉山側）を向く反射にはわずかな陰影を与える
    float northOcclusion = smoothstep(0.0, -0.45, R.z) * (1.0 - smoothstep(0.04, 0.22, R.y));
    reflectedSky *= mix(1.0, 0.72, northOcclusion);

    vec3 color = mix(waterBody, reflectedSky, clamp(fresnel * 1.08, 0.0, 0.96));

    // 真の GGX マイクロファセット太陽グリッター（シャープなダイヤきらめき + 広域ゴールデンシーパス）
    vec3 H = normalize(V + L);
    float NdotH = max(dot(N, H), 0.0);
    float VdotH = max(dot(V, H), 0.0);
    float specFresnel = F0 + (1.0 - F0) * pow(max(1.0 - VdotH, 0.0), 5.0);

    float roughTight = clamp(0.055 + uRainWetness * 0.07 + farRoughnessBoost, 0.045, 0.22);
    float roughBroad = clamp(0.22 + uRainWetness * 0.10 + farRoughnessBoost * 0.7, 0.18, 0.42);
    float alphaTight = roughTight * roughTight;
    float alphaBroad = roughBroad * roughBroad;

    float dTight = distributionGGX(NdotH, alphaTight);
    float gTight = geometrySchlickGGX(NdotV, roughTight) * geometrySchlickGGX(NdotL, roughTight);
    float specTight = (dTight * gTight * specFresnel) / max(4.0 * NdotV * NdotL + 0.001, 0.001);

    float dBroad = distributionGGX(NdotH, alphaBroad);
    float gBroad = geometrySchlickGGX(NdotV, roughBroad) * geometrySchlickGGX(NdotL, roughBroad);
    float specBroad = (dBroad * gBroad * specFresnel) / max(4.0 * NdotV * NdotL + 0.001, 0.001);

    // 太陽が地平線直上でも煌めくよう grazing 寄与を残しつつ過白飛びをクランプ
    float horizonVisibility = smoothstep(-0.04, 0.08, L.y);
    vec3 sunGlitter = uSunColor
      * (specTight * 0.65 + specBroad * 0.42)
      * NdotL
      * horizonVisibility
      * cloudDim
      * uGlitterScale;
    color += clamp(sunGlitter, vec3(0.0), vec3(11.0));

    // 七里ヶ浜 砕波サーフフォーム帯（汀線 0〜68m を岸方向 -Z へ寄せる多重白波）
    float shoreFoamMask = 0.0;
    if (vShoreDist < 72.0 && vShoreDist > -4.0) {
      float lateralNoise = fbm2(vec2(vLocalXZ.x * 0.045, uTime * 0.06));
      float laceNoise = fbm2(vLocalXZ * 0.28 + vec2(0.0, uTime * 0.45));
      float fineLace = valueNoise(vLocalXZ * 1.15 - vec2(uTime * 0.22, -uTime * 0.35));

      float surfCoord = vShoreDist + uTime * 4.2 + lateralNoise * 16.0;
      float rwA = (fract(surfCoord / 21.0) - 0.5) * 8.5;
      float rwB = (fract((surfCoord + 10.5) / 29.0) - 0.5) * 9.5;
      float rollerWaveA = exp(-(rwA * rwA));
      float rollerWaveB = exp(-(rwB * rwB));
      float surfZoneEnvelope = (1.0 - smoothstep(26.0, 70.0, vShoreDist)) * smoothstep(-2.0, 2.5, vShoreDist);
      float rollerFoam = (rollerWaveA * 0.78 + rollerWaveB * 0.55) * surfZoneEnvelope;

      // 渚の引き波・寄せ波レースフォーム
      float swashEdge = 1.0 - smoothstep(0.2, 11.0, vShoreDist + sin(vLocalXZ.x * 0.09 + uTime * 0.9) * 2.4);
      shoreFoamMask = clamp(
        (rollerFoam * smoothstep(0.28, 0.72, laceNoise) + swashEdge * smoothstep(0.25, 0.68, fineLace)) * 1.15,
        0.0,
        0.92
      );
    }

    // 沖合の波頭白波（ホワイトキャップ — 静穏なハーバー内は抑制）
    float whitecapNoise = fbm2(vLocalXZ * 0.24 - vec2(0.0, uTime * 0.38));
    float whitecapMask = smoothstep(0.56, 0.92, fragCrest)
      * smoothstep(0.38, 0.78, whitecapNoise)
      * smoothstep(45.0, 140.0, vShoreDist)
      * mix(1.0, 0.08, vHarborCalm)
      * 0.58;

    // Phase 2: 江の島本島周縁・稚児ヶ淵岩礁・湘南港防波堤の距離場砕波リング（外洋ピクセルは早期スキップ）
    float islandSurfMask = 0.0;
    float shallowReefBoost = 0.0;
    if (uIslandSurfEnabled > 0.5 && uIslandFoamIntensity > 0.001) {
      vec2 toIsland = vLocalXZ - uIslandCenterXZ;
      float approxIslandRange = length(toIsland);
      if (approxIslandRange < 980.0) {
        // 1. 江の島本島（回転楕円 SDF + 有機的 FBM 沿岸ノイズ）
        float rotC = cos(uIslandRotationRad);
        float rotS = sin(uIslandRotationRad);
        vec2 rotP = vec2(toIsland.x * rotC - toIsland.y * rotS, toIsland.x * rotS + toIsland.y * rotC);
        vec2 qIsl = rotP / max(uIslandRadiiXZ, vec2(10.0));
        float lenQIsl = length(qIsl);
        float minRIsl = min(uIslandRadiiXZ.x, uIslandRadiiXZ.y);
        float rawIslDist = (lenQIsl - 1.0) * minRIsl;
        if (rawIslDist < 120.0 && rawIslDist > -60.0) {
          float coastWarp = (fbm2(vLocalXZ * 0.016) - 0.5) * 42.0 + (valueNoise(vLocalXZ * 0.055) - 0.5) * 16.0;
          float islDist = rawIslDist + coastWarp;
          float islLace = fbm2(vLocalXZ * 0.22 + vec2(uTime * 0.28, -uTime * 0.22));
          float islRollerCoord = islDist + uTime * 3.6 + (fbm2(vLocalXZ * 0.032) - 0.5) * 18.0;
          float irA = (fract(islRollerCoord / 24.0) - 0.5) * 8.0;
          float islRoller = exp(-(irA * irA)) * (1.0 - smoothstep(22.0, 78.0, islDist)) * smoothstep(-8.0, 4.0, islDist);
          float islEdgeWash = (1.0 - smoothstep(0.0, 18.0, islDist)) * smoothstep(-10.0, 1.5, islDist);
          float harborFadeOut = 1.0 - vHarborCalm * 0.85;
          islandSurfMask = max(
            islandSurfMask,
            (islRoller * smoothstep(0.3, 0.72, islLace) * 0.82 + islEdgeWash * smoothstep(0.24, 0.66, islLace) * 0.95) * harborFadeOut
          );
          shallowReefBoost = max(shallowReefBoost, (1.0 - smoothstep(6.0, 75.0, islDist)) * smoothstep(-6.0, 2.0, islDist));
        }

        // 2. 稚児ヶ淵・岩屋岩礁帯（Street View 16 基準: 太平洋うねりが砕ける強い白波ウォッシュ）
        vec2 toChigo = vLocalXZ - uChigoCenterXZ;
        float chigoDistRaw = length(toChigo);
        if (chigoDistRaw < uChigoRadius + 135.0) {
          float reefWarp = (fbm2(vLocalXZ * 0.038 + vec2(3.1, -1.7)) - 0.5) * 34.0;
          float chigoDist = chigoDistRaw - uChigoRadius + reefWarp;
          float chigoLace = fbm2(vLocalXZ * 0.34 + vec2(-uTime * 0.42, uTime * 0.35));
          float chigoFine = valueNoise(vLocalXZ * 1.25 + vec2(uTime * 0.3, -uTime * 0.45));
          float chigoCoord = chigoDist + uTime * 4.8 + (fbm2(vLocalXZ * 0.05) - 0.5) * 14.0;
          float crA = (fract(chigoCoord / 19.0) - 0.5) * 6.8;
          float crB = (fract((chigoCoord + 9.5) / 27.0) - 0.5) * 7.5;
          float chigoRollers = (exp(-(crA * crA)) * 0.92 + exp(-(crB * crB)) * 0.68) * (1.0 - smoothstep(18.0, 98.0, chigoDist)) * smoothstep(-14.0, 6.0, chigoDist);
          float chigoSurge = (1.0 - smoothstep(-4.0, 32.0, chigoDist)) * smoothstep(-28.0, 2.0, chigoDist);
          float chigoFoam = clamp(
            chigoRollers * smoothstep(0.22, 0.68, chigoLace) + chigoSurge * smoothstep(0.20, 0.62, chigoFine) * 1.05,
            0.0,
            0.96
          );
          islandSurfMask = max(islandSurfMask, chigoFoam);
          shallowReefBoost = max(shallowReefBoost, (1.0 - smoothstep(4.0, 105.0, chigoDist)) * 0.9);
        }

        // 3. 湘南港・ヨットハーバー外周防波堤（外側東〜南の砕波帯のみ発泡、泊地内は静穏）
        vec2 toHarbor = vLocalXZ - uHarborCenterXZ;
        float harborDistRaw = length(toHarbor);
        if (harborDistRaw > uHarborBreakwaterRadius - 35.0 && harborDistRaw < uHarborBreakwaterRadius + 68.0) {
          float seawardMask = smoothstep(-0.35, 0.35, toHarbor.x / max(harborDistRaw, 1.0) + toHarbor.y / max(harborDistRaw, 1.0) * 0.9);
          float bwDist = harborDistRaw - uHarborBreakwaterRadius;
          float bwWarp = (fbm2(vLocalXZ * 0.045) - 0.5) * 12.0;
          float bwCoord = bwDist + bwWarp + uTime * 3.1;
          float bwr = (fract(bwCoord / 18.0) - 0.5) * 9.0;
          float bwImpact = exp(-pow(max(abs(bwDist + bwWarp * 0.5) / 14.0, 0.0001), 1.6)) * 0.85;
          float bwRoller = exp(-(bwr * bwr)) * (1.0 - smoothstep(10.0, 56.0, bwDist)) * smoothstep(-6.0, 4.0, bwDist) * 0.65;
          float bwLace = fbm2(vLocalXZ * 0.30 + vec2(uTime * 0.25, uTime * 0.2));
          float bwFoam = (bwImpact + bwRoller) * smoothstep(0.26, 0.7, bwLace) * seawardMask * (1.0 - vHarborCalm * 0.92);
          islandSurfMask = max(islandSurfMask, bwFoam);
        }
      }
      islandSurfMask = clamp(islandSurfMask * uIslandFoamIntensity, 0.0, 0.96);
    }

    // 岩礁・島沿岸の浅瀬エメラルド透過色シフト
    color = mix(color, uShallowColor * mix(vec3(0.55), uAmbientTint * 0.95, 0.4) + uScatterColor * 0.14, shallowReefBoost * 0.28 * sunLift);

    float foam = clamp(shoreFoamMask + whitecapMask + islandSurfMask, 0.0, 0.96);
    vec3 foamColor = mix(uAmbientTint, uSunColor * 1.05, 0.28 + 0.35 * max(dot(L, -V), 0.0));
    foamColor *= mix(0.22, 1.0, clamp(L.y * 2.6 + 0.34, 0.18, 1.0));
    color = mix(color, foamColor, foam);

    // 砂浜境界の極薄フェード（depthWrite: true のまま深度フォグと整合させる）
    float edgeAlpha = clamp(smoothstep(-1.2, 3.6, vShoreDist), 0.0, 1.0);
    gl_FragColor = vec4(max(color, vec3(0.0)), max(edgeAlpha, foam * 0.85));
  }
`;

/**
 * 相模湾フォトリアル海面シェーダー (`EnoshimaOceanMaterial`)
 *
 * 【特徴】
 * 1. 8層 Gerstner うねり + 解析的法線 + 2層 FBM 毛細管波紋摂動（遠方エイリアシング抑止）。
 * 2. 物理フレネル (IOR 1.333) + Beer-Lambert 水深吸光グラデーション + 逆光エメラルド SSS。
 * 3. 真の GGX マイクロファセット太陽グリッター（夕暮れ黄金シーパス）。
 * 4. 七里ヶ浜〜片瀬東浜/西浜の曲線汀線砕波・江の島周縁/稚児ヶ淵岩礁の距離場白波リング・湘南港防波堤砕波と泊地静穏化。
 *
 * ※ 座標空間: `uShoreZ`, `uIslandCenterXZ`, `uChigoCenterXZ`, `uHarborCenterXZ` はすべて
 *    `uAnchorXZ`（既定 `[0, 0]`、`EnoshimaSceneBuilder` では `[-19088.55, 39426.27]`）基準のアンカー相対メートル座標。
 */
export class EnoshimaOceanMaterial extends THREE.ShaderMaterial {
  constructor(options: EnoshimaOceanOptions = {}) {
    const anchorXZ = options.anchorXZ ?? [0, 0];
    const islandCenterXZ = options.islandCenterXZ ?? [-2150.0, 770.0];
    const islandRadiiXZ = options.islandRadiiXZ ?? [405.0, 255.0];
    const chigoCenterXZ = options.chigoCenterXZ ?? [-2552.0, 989.0];
    const harborCenterXZ = options.harborCenterXZ ?? [-1540.0, 811.0];
    const harborRadiiXZ = options.harborRadiiXZ ?? [195.0, 155.0];
    super({
      uniforms: {
        uTime: { value: 0.0 },
        uShoreZ: { value: options.shoreZ ?? 55.0 },
        uAnchorXZ: { value: new THREE.Vector2(anchorXZ[0], anchorXZ[1]) },
        uWaveHeight: { value: options.waveHeight ?? 1.0 },
        uWaveSpeed: { value: options.waveSpeed ?? 1.0 },
        uSunDir: { value: new THREE.Vector3(-0.917, 0.148, 0.37).normalize() },
        uSunColor: { value: new THREE.Color(0xffc98b) },
        uSkyHorizon: { value: new THREE.Color(0xdca072) },
        uSkyZenith: { value: new THREE.Color(0x3b5d8c) },
        uDeepColor: { value: new THREE.Color(options.deepColor ?? 0x041d2e) },
        uShallowColor: { value: new THREE.Color(options.shallowColor ?? 0x0e5e6e) },
        uScatterColor: { value: new THREE.Color(options.scatterColor ?? 0x1a8f80) },
        uAmbientTint: { value: new THREE.Color(0xdfa87c) },
        uRainWetness: { value: 0.0 },
        uCloudCover: { value: 0.0 },
        uGlitterScale: { value: 0.96 },
        uSkyReflectScale: { value: 0.9 },
        uSssScale: { value: 0.82 },
        uIslandSurfEnabled: { value: (options.islandSurfEnabled ?? true) ? 1.0 : 0.0 },
        uKataseSurfEnabled: { value: (options.kataseSurfEnabled ?? true) ? 1.0 : 0.0 },
        uIslandCenterXZ: { value: new THREE.Vector2(islandCenterXZ[0], islandCenterXZ[1]) },
        uIslandRadiiXZ: { value: new THREE.Vector2(islandRadiiXZ[0], islandRadiiXZ[1]) },
        uIslandRotationRad: { value: options.islandRotationRad ?? -0.34 },
        uChigoCenterXZ: { value: new THREE.Vector2(chigoCenterXZ[0], chigoCenterXZ[1]) },
        uChigoRadius: { value: options.chigoRadius ?? 95.0 },
        uHarborCenterXZ: { value: new THREE.Vector2(harborCenterXZ[0], harborCenterXZ[1]) },
        uHarborRadiiXZ: { value: new THREE.Vector2(harborRadiiXZ[0], harborRadiiXZ[1]) },
        uHarborBreakwaterRadius: { value: options.harborBreakwaterRadius ?? 220.0 },
        uIslandFoamIntensity: { value: options.islandFoamIntensity ?? 1.0 },
      },
      vertexShader: OCEAN_VERTEX_SHADER,
      fragmentShader: OCEAN_FRAGMENT_SHADER,
      transparent: true,
      depthWrite: true,
      side: THREE.FrontSide,
    });
  }

  /**
   * 汀線（岸辺）Z 座標を更新する（`uAnchorXZ` からの相対メートル）。
   */
  public setShoreZ(shoreZ: number): void {
    this.uniforms.uShoreZ.value = shoreZ;
  }

  /**
   * 波位相・汀線計算で差し引くアンカー XZ 座標を更新する（大規模ワールド座標での精度劣化防止）。
   */
  public setAnchorXZ(anchorX: number, anchorZ: number): void {
    (this.uniforms.uAnchorXZ.value as THREE.Vector2).set(anchorX, anchorZ);
  }

  /**
   * 江の島本島・稚児ヶ淵・湘南港防波堤・片瀬海岸線の砕波距離場パラメータを更新する（すべて `uAnchorXZ` 相対 [m]）。
   */
  public setIslandSurfParams(params: EnoshimaIslandSurfParams): void {
    if (params.islandSurfEnabled !== undefined) {
      this.uniforms.uIslandSurfEnabled.value = params.islandSurfEnabled ? 1.0 : 0.0;
    }
    if (params.kataseSurfEnabled !== undefined) {
      this.uniforms.uKataseSurfEnabled.value = params.kataseSurfEnabled ? 1.0 : 0.0;
    }
    if (params.islandCenterXZ !== undefined) {
      (this.uniforms.uIslandCenterXZ.value as THREE.Vector2).set(
        params.islandCenterXZ[0],
        params.islandCenterXZ[1],
      );
    }
    if (params.islandRadiiXZ !== undefined) {
      (this.uniforms.uIslandRadiiXZ.value as THREE.Vector2).set(
        params.islandRadiiXZ[0],
        params.islandRadiiXZ[1],
      );
    }
    if (params.islandRotationRad !== undefined) {
      this.uniforms.uIslandRotationRad.value = params.islandRotationRad;
    }
    if (params.chigoCenterXZ !== undefined) {
      (this.uniforms.uChigoCenterXZ.value as THREE.Vector2).set(
        params.chigoCenterXZ[0],
        params.chigoCenterXZ[1],
      );
    }
    if (params.chigoRadius !== undefined) {
      this.uniforms.uChigoRadius.value = Math.max(10.0, params.chigoRadius);
    }
    if (params.harborCenterXZ !== undefined) {
      (this.uniforms.uHarborCenterXZ.value as THREE.Vector2).set(
        params.harborCenterXZ[0],
        params.harborCenterXZ[1],
      );
    }
    if (params.harborRadiiXZ !== undefined) {
      (this.uniforms.uHarborRadiiXZ.value as THREE.Vector2).set(
        params.harborRadiiXZ[0],
        params.harborRadiiXZ[1],
      );
    }
    if (params.harborBreakwaterRadius !== undefined) {
      this.uniforms.uHarborBreakwaterRadius.value = Math.max(20.0, params.harborBreakwaterRadius);
    }
    if (params.islandFoamIntensity !== undefined) {
      this.uniforms.uIslandFoamIntensity.value = THREE.MathUtils.clamp(
        params.islandFoamIntensity,
        0.0,
        2.0,
      );
    }
  }

  /**
   * 時間・太陽・空・降雨・時間帯の最新パラメータをシェーダーユニフォームへ同期する。
   */
  public update(
    elapsedSec: number,
    sunDir: THREE.Vector3,
    sunColor: THREE.Color,
    skyHorizon: THREE.Color,
    skyZenith: THREE.Color,
    rainWetness: number,
    timeOfDay: TimeOfDay,
    cloudCover = 0.0,
  ): void {
    this.uniforms.uTime.value = elapsedSec;

    const targetSunDir = this.uniforms.uSunDir.value as THREE.Vector3;
    targetSunDir.copy(sunDir);
    const hasSunLen = targetSunDir.lengthSq() > 1e-8;
    if (hasSunLen) {
      targetSunDir.normalize();
    } else {
      targetSunDir.set(-0.917, 0.148, 0.37).normalize();
    }

    (this.uniforms.uSunColor.value as THREE.Color).copy(sunColor);
    (this.uniforms.uSkyHorizon.value as THREE.Color).copy(skyHorizon);
    (this.uniforms.uSkyZenith.value as THREE.Color).copy(skyZenith);
    this.uniforms.uRainWetness.value = THREE.MathUtils.clamp(rainWetness, 0.0, 1.0);
    this.uniforms.uCloudCover.value = THREE.MathUtils.clamp(cloudCover, 0.0, 1.0);

    const timeParams = OCEAN_TIME_PARAMS[timeOfDay];
    this.uniforms.uGlitterScale.value = timeParams.glitterScale;
    this.uniforms.uSkyReflectScale.value = timeParams.skyReflectScale;
    this.uniforms.uSssScale.value = timeParams.sssScale;
    (this.uniforms.uAmbientTint.value as THREE.Color).setHex(timeParams.ambientTint);
  }
}
