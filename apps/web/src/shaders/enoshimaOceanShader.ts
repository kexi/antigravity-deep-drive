import * as THREE from "three";
import type { TimeOfDay } from "../types";

export interface EnoshimaOceanOptions {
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

  varying vec3 vWorldPos;
  varying vec2 vLocalXZ;
  varying vec3 vWaveNormal;
  varying float vWaveElevation;
  varying float vCrestFactor;
  varying float vShoreDist;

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
    float shoreDist = relXZ.y - uShoreZ;

    // 浅瀬では波が押し潰れすぎないよう岸手前で滑らかに減衰させる（汀線貫通防止）
    float shoreAmp = smoothstep(-2.0, 28.0, shoreDist);
    float sd = (shoreDist - 36.0) / 28.0;
    float shoalingBoost = 1.0 + 0.28 * exp(-(sd * sd));
    float ampScale = uWaveHeight * mix(0.18, 1.0, shoreAmp) * shoalingBoost;
    float t = uTime * uWaveSpeed;

    vec3 tangent = vec3(1.0, 0.0, 0.0);
    vec3 binormal = vec3(0.0, 0.0, 1.0);
    vec3 offset = vec3(0.0);
    float crestAccum = 0.0;

    // 8層 Gerstner うねり（主方向は南西〜南から七里ヶ浜 -Z 方向へ進入する太平洋うねり）
    offset += evaluateGerstnerWave(vec2(0.18, -0.98), 0.14, 46.0, relXZ, t, ampScale, tangent, binormal, crestAccum);
    offset += evaluateGerstnerWave(vec2(0.36, -0.93), 0.13, 29.0, relXZ, t, ampScale, tangent, binormal, crestAccum);
    offset += evaluateGerstnerWave(vec2(-0.14, -0.99), 0.12, 19.5, relXZ, t, ampScale, tangent, binormal, crestAccum);
    offset += evaluateGerstnerWave(vec2(0.55, -0.83), 0.10, 12.5, relXZ, t, ampScale, tangent, binormal, crestAccum);
    offset += evaluateGerstnerWave(vec2(-0.42, -0.91), 0.09, 8.2, relXZ, t, ampScale, tangent, binormal, crestAccum);
    offset += evaluateGerstnerWave(vec2(0.76, -0.65), 0.08, 5.1, relXZ, t, ampScale, tangent, binormal, crestAccum);
    offset += evaluateGerstnerWave(vec2(-0.68, -0.73), 0.07, 3.1, relXZ, t, ampScale, tangent, binormal, crestAccum);
    offset += evaluateGerstnerWave(vec2(0.24, -0.97), 0.06, 1.8, relXZ, t, ampScale, tangent, binormal, crestAccum);

    vec4 displacedWorld = vec4(baseWorld.xyz + offset, 1.0);
    vWorldPos = displacedWorld.xyz;
    vLocalXZ = relXZ + offset.xz;
    vWaveNormal = normalize(cross(binormal, tangent));
    vWaveElevation = offset.y;
    vCrestFactor = clamp(crestAccum * 1.45, 0.0, 1.0);
    vShoreDist = shoreDist;

    gl_Position = projectionMatrix * viewMatrix * displacedWorld;
  }
`;

const OCEAN_FRAGMENT_SHADER = /* glsl */ `
  uniform float uTime;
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

  varying vec3 vWorldPos;
  varying vec2 vLocalXZ;
  varying vec3 vWaveNormal;
  varying float vWaveElevation;
  varying float vCrestFactor;
  varying float vShoreDist;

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

  // 2層 FBM 毛細管波紋の高さ場（遠方エイリアシングを抑えつつ近景・中景で繊細なダイヤ反射を作る）
  float capillaryHeight(vec2 p, float t) {
    float layerA = fbm2(p * 0.42 + vec2(t * 0.18, -t * 0.34));
    float layerB = fbm2(p * 1.15 + vec2(-t * 0.31, -t * 0.56));
    return layerA * 0.62 + layerB * 0.38;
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
    float farRoughnessBoost = smoothstep(180.0, 2600.0, dist) * 0.11;

    // 2層毛細管波紋による解析的勾配法線摂動
    float eps = mix(0.28, 1.4, smoothstep(40.0, 900.0, dist));
    float hC = capillaryHeight(vLocalXZ, uTime);
    float hX = capillaryHeight(vLocalXZ + vec2(eps, 0.0), uTime);
    float hZ = capillaryHeight(vLocalXZ + vec2(0.0, eps), uTime);
    float capAmp = (0.34 + uRainWetness * 0.16) * (0.35 + 0.65 * detailFade);
    vec3 capGrad = vec3((hC - hX) / eps, 0.0, (hC - hZ) / eps) * capAmp;
    vec3 rainPerturb = rainRippleOffset(vLocalXZ, uTime, uRainWetness) * detailFade;

    vec3 N = normalize(vWaveNormal + capGrad + rainPerturb);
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
    float sssHeight = clamp((vWaveElevation + 0.25) * 0.95 + vCrestFactor * 0.5, 0.0, 1.2);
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
      float surfZoneEnvelope = smoothstep(70.0, 26.0, vShoreDist) * smoothstep(-2.0, 2.5, vShoreDist);
      float rollerFoam = (rollerWaveA * 0.78 + rollerWaveB * 0.55) * surfZoneEnvelope;

      // 渚の引き波・寄せ波レースフォーム
      float swashEdge = smoothstep(11.0, 0.2, vShoreDist + sin(vLocalXZ.x * 0.09 + uTime * 0.9) * 2.4);
      shoreFoamMask = clamp(
        (rollerFoam * smoothstep(0.28, 0.72, laceNoise) + swashEdge * smoothstep(0.25, 0.68, fineLace)) * 1.15,
        0.0,
        0.92
      );
    }

    // 沖合の波頭白波（ホワイトキャップ）
    float whitecapNoise = fbm2(vLocalXZ * 0.24 - vec2(0.0, uTime * 0.38));
    float whitecapMask = smoothstep(0.56, 0.92, vCrestFactor)
      * smoothstep(0.38, 0.78, whitecapNoise)
      * smoothstep(45.0, 140.0, vShoreDist)
      * 0.58;

    float foam = clamp(shoreFoamMask + whitecapMask, 0.0, 0.95);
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
 * 4. 七里ヶ浜沿岸を岸方向 (-Z) へ寄せる多重砕波白波・渚レースフォーム & 沖合ホワイトキャップ。
 */
export class EnoshimaOceanMaterial extends THREE.ShaderMaterial {
  constructor(options: EnoshimaOceanOptions = {}) {
    const anchorXZ = options.anchorXZ ?? [0, 0];
    super({
      uniforms: {
        uTime: { value: 0.0 },
        uShoreZ: { value: options.shoreZ ?? 55.0 },
        uAnchorXZ: { value: new THREE.Vector2(anchorXZ[0], anchorXZ[1]) },
        uWaveHeight: { value: options.waveHeight ?? 1.0 },
        uWaveSpeed: { value: options.waveSpeed ?? 1.0 },
        uSunDir: { value: new THREE.Vector3(-0.917, 0.148, 0.37).normalize() },
        uSunColor: { value: new THREE.Color(0xffa454) },
        uSkyHorizon: { value: new THREE.Color(0xfc9b4d) },
        uSkyZenith: { value: new THREE.Color(0x283675) },
        uDeepColor: { value: new THREE.Color(options.deepColor ?? 0x041d2e) },
        uShallowColor: { value: new THREE.Color(options.shallowColor ?? 0x0e5e6e) },
        uScatterColor: { value: new THREE.Color(options.scatterColor ?? 0x1a8f80) },
        uAmbientTint: { value: new THREE.Color(0xffa65c) },
        uRainWetness: { value: 0.0 },
        uCloudCover: { value: 0.0 },
        uGlitterScale: { value: 1.45 },
        uSkyReflectScale: { value: 1.08 },
        uSssScale: { value: 1.35 },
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
