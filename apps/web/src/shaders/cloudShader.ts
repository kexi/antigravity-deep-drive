import * as THREE from "three";
import { Procedural3DTextureGenerator } from "../textures/procedural3DTexture";

export interface CloudShaderOptions {
  zenithColor?: number;
  horizonColor?: number;
  sunColor?: number;
  cloudColor?: number;
  cloudShadowColor?: number;
  sunPosition?: THREE.Vector3;
  cloudCoverage?: number;
  cloudDensity?: number;
  cloudType?: number;
  cloudBottomAltitude?: number;
  cloudTopAltitude?: number;
  cloudSpeed?: number;
  windDirection?: THREE.Vector2;
  silverLiningIntensity?: number;
  powderStrength?: number;
  cirrusIntensity?: number;
  cloudMarchSteps?: number;
  cloudSunSteps?: number;
}

export interface CloudUniformUpdateParams {
  zenithColor?: number;
  horizonColor?: number;
  sunColor?: number;
  cloudColor?: number;
  cloudShadowColor?: number;
  cloudCoverage?: number;
  cloudDensity?: number;
  cloudType?: number;
  cloudBottomAltitude?: number;
  cloudTopAltitude?: number;
  cloudSpeed?: number;
  windDirection?: THREE.Vector2;
  silverLiningIntensity?: number;
  powderStrength?: number;
  cirrusIntensity?: number;
  cloudMarchSteps?: number;
  cloudSunSteps?: number;
}

/**
 * 物理ベース 3D ボリュメトリック・レイマーチング雲シェーダー GLSL チャンク
 *
 * 【コア技術仕様】
 * 1. 3D Perlin-Worley ハイブリッド密度場 (`sampler3D uCloudVolumeTex`):
 *    SIGGRAPH Nubis (Guerrilla Games) 方式に基づき、3次元トーラス周期の Perlin-Worley 基本密度(R)を
 *    3オクターブの 3D Worley FBM (G, B, A) で境界侵食（Erosion）し、カリフラワー状の立体積雲を生成。
 * 2. 雲形プロファイル関数 (`sampleCloudHeightGradient`):
 *    高度比 h ∈ [0, 1] と `uCloudType` に応じて、積雲 (Cumulus: 0.0)、層積雲 (Stratocumulus: 0.5)、
 *    乱層雲・積乱雲 (Nimbostratus: 1.0) の垂直断面プロファイルを連続補間。
 * 3. 二重ローブ Henyey-Greenstein 位相関数 (`cloudDualLobePhase`):
 *    強い太陽前方ミー散乱 (g = 0.72: シルバーライニング) と後方散乱 (g = -0.32: 順光時の白い輝き) を統合。
 * 4. Beer-Lambert 減衰 + Powder Sugar 効果 + 多重散乱近似 (`cloudBeerPowder`):
 *    光学的厚み τ に対する指数減衰 exp(-τ) と Powder 項 (1 - exp(-2τ))、および 2 オクターブ多重散乱近似により
 *    雲塊のふっくらした明部と重厚な雲底シャドウを同時に表現。
 * 5. 高層巻雲・すじ雲レイヤー (`sampleCirrusCloudLayer`):
 *    積雲層の上空 (高度 5500m) に異方性ドメインワーピングによる繊細な巻雲（すじ雲）を重ね、多層的な奥行きを付与。
 */
export const CLOUD_SHADER_GLSL = /* glsl */ `
  uniform vec3 uCloudColor;
  uniform vec3 uCloudShadowColor;
  uniform float uCloudCoverage;
  uniform float uCloudDensity;
  uniform float uCloudType;
  uniform float uCloudBottomAltitude;
  uniform float uCloudTopAltitude;
  uniform float uCloudSpeed;
  uniform vec2 uWindDirection;
  uniform float uSilverLiningIntensity;
  uniform float uPowderStrength;
  uniform float uCirrusIntensity;
  uniform int uCloudMarchSteps;
  uniform int uCloudSunSteps;
  uniform sampler3D uCloudVolumeTex;

  // 線形リマップ関数
  float cloudRemap(float value, float oldMin, float oldMax, float newMin, float newMax) {
    return newMin + (clamp(value, oldMin, oldMax) - oldMin) / max(0.0001, (oldMax - oldMin)) * (newMax - newMin);
  }

  // 2D ハッシュ（レイマーチング・ジッタリング及びマクロ雲量変調用）
  float cloudHash2D(vec2 p) {
    p = fract(p * vec2(123.34, 456.21));
    p += dot(p, p + 45.32);
    return fract(p.x * p.y);
  }

  // スクリーン空間 Interleaved Gradient Noise (IGN: [0, 1] 一様ブルーノイズ風ディザで水平ワッフル縞を根絶)
  float cloudInterleavedGradientNoise(vec2 screenPos) {
    vec3 magic = vec3(0.06711056, 0.00583715, 52.9829189);
    return fract(magic.z * fract(dot(screenPos, magic.xy)));
  }

  // 地球曲率球殻 (R_E = 6371km) との有理化レイ交差距離算出（float32 桁落ちゼロ・地平線で有限距離収束）
  float cloudSphereShellDist(float rayY, float altitudeM) {
    const float EARTH_RADIUS_M = 6371000.0;
    float b = EARTH_RADIUS_M * max(rayY, 0.0);
    float c = 2.0 * EARTH_RADIUS_M * altitudeM + altitudeM * altitudeM;
    return c / max(b + sqrt(b * b + c), 1.0);
  }

  // 2D バリューノイズ
  float cloudNoise2D(vec2 p) {
    vec2 i = floor(p);
    vec2 f = fract(p);
    f = f * f * (3.0 - 2.0 * f);
    float a = cloudHash2D(i);
    float b = cloudHash2D(i + vec2(1.0, 0.0));
    float c = cloudHash2D(i + vec2(0.0, 1.0));
    float d = cloudHash2D(i + vec2(1.0, 1.0));
    return mix(mix(a, b, f.x), mix(c, d, f.x), f.y);
  }

  // 3オクターブ 2D FBM（広域ウェザーマップ・巻雲用）
  float cloudFbm2D(vec2 p) {
    float v = 0.0;
    float a = 0.5;
    mat2 rot = mat2(0.8, 0.6, -0.6, 0.8);
    for (int i = 0; i < 3; i++) {
      v += a * cloudNoise2D(p);
      p = rot * p * 2.03;
      a *= 0.5;
    }
    return v;
  }

  // 1. 雲形（Cumulus / Stratocumulus / Nimbostratus）の垂直高度プロファイル関数
  float sampleCloudHeightGradient(float heightFraction, float cloudType) {
    float h = clamp(heightFraction, 0.0, 1.0);
    // 積雲 (Cumulus): 平らな雲底と丸みを帯びた中〜上層ドーム
    float cumulus = smoothstep(0.0, 0.11, h) * smoothstep(0.98, 0.42, h);
    // 層積雲 (Stratocumulus): 中層に広がる厚みのある雲層
    float stratocumulus = smoothstep(0.0, 0.09, h) * smoothstep(0.82, 0.32, h);
    // 乱層雲・積乱雲 (Nimbostratus / Cumulonimbus): 低空から上空のかなとこ雲まで厚く発達
    float nimbostratus = smoothstep(0.0, 0.06, h) * smoothstep(1.0, 0.82, h);

    float lowMix = mix(cumulus, stratocumulus, clamp(cloudType * 2.0, 0.0, 1.0));
    return mix(lowMix, nimbostratus, clamp((cloudType - 0.5) * 2.0, 0.0, 1.0));
  }

  // 2. Henyey-Greenstein 位相関数 & 二重ローブ散乱（pow(x, 1.5) を x * sqrt(x) で高速化）
  float cloudPhaseHenyeyGreenstein(float cosTheta, float g) {
    float g2 = g * g;
    float base = max(0.001, 1.0 + g2 - 2.0 * g * cosTheta);
    float denom = base * sqrt(base);
    return (1.0 - g2) / (4.0 * 3.14159265 * denom);
  }

  float cloudDualLobePhase(float cosTheta) {
    float forwardLobe = cloudPhaseHenyeyGreenstein(cosTheta, 0.72);
    float backwardLobe = cloudPhaseHenyeyGreenstein(cosTheta, -0.35);
    return mix(backwardLobe, forwardLobe, 0.65);
  }

  // 3. Beer-Lambert 法則 + Powder Sugar 効果 + 2オクターブ多重散乱近似
  float cloudBeerPowder(float opticalDepth, float cosTheta, float powderStrength) {
    float primaryAttenuation = exp(-opticalDepth);
    float secondaryScattering = exp(-opticalDepth * 0.32) * 0.48;
    float beerTerm = max(primaryAttenuation, secondaryScattering);

    // Powder Sugar Effect: 視線が太陽方向に近いほど雲縁の凝縮感と内部散乱の立体感を強調
    float powder = 1.0 - exp(-opticalDepth * 2.4);
    float sunViewAlign = clamp(cosTheta * 0.5 + 0.5, 0.0, 1.0);
    return mix(beerTerm, beerTerm * (0.45 + 1.75 * powder), powderStrength * (0.45 + 0.55 * sunViewAlign));
  }

  // 4. 3D Perlin-Worley ボリュームテクスチャからのボリュメトリック雲密度サンプリング
  float sampleVolumetricCloudDensity(vec3 worldPos, float heightFraction) {
    vec2 windDir = normalize(length(uWindDirection) > 0.001 ? uWindDirection : vec2(0.85, 0.52));
    // 高度に応じたウィンドシア（上空ほど風が速く雲頂が流れる）
    vec3 windOffset = vec3(
      windDir.x * uTime * uCloudSpeed * 120.0 + heightFraction * windDir.x * 140.0,
      uTime * uCloudSpeed * 10.0,
      windDir.y * uTime * uCloudSpeed * 120.0 + heightFraction * windDir.y * 140.0
    );

    vec3 samplePos = worldPos + windOffset;

    // 3D ボリュームテクスチャ (uCloudVolumeTex) サンプリング（低周波数スケールで地平線タイリング縞を排除）
    vec3 uvwBase = samplePos * 0.00028;
    vec4 volSample = texture(uCloudVolumeTex, uvwBase);

    // 広域ウェザーマップ（回転 2D FBM マクロ分割）による自然な雲塊と青空の粗密分布
    mat2 macroRot = mat2(0.82, -0.57, 0.57, 0.82);
    vec2 macroCoord = samplePos.xz * 0.00021 + windDir * uTime * uCloudSpeed * 0.15;
    float weatherMacro = mix(
      cloudFbm2D(macroCoord),
      cloudFbm2D(macroRot * macroCoord * 0.63 + vec2(17.3, -9.1)),
      0.42
    );
    float macroContrast = smoothstep(0.22, 0.78, weatherMacro);
    float localCoverage = clamp(uCloudCoverage * mix(0.62, 1.38, macroContrast), 0.0, 0.98);

    // 高度プロファイル乗算
    float heightGrad = sampleCloudHeightGradient(heightFraction, uCloudType);
    float baseCloud = volSample.r * heightGrad;

    // 雲量閾値によるリマップ（塊と青空の境界をくっきり分離）
    float coverageThreshold = (1.0 - localCoverage) * 0.62;
    float baseWithCoverage = cloudRemap(baseCloud, coverageThreshold, 0.88, 0.0, 1.0);

    if (baseWithCoverage <= 0.001) {
      return 0.0;
    }

    // 低画質モード (uCloudSunSteps <= 0) では2回目の高周波3Dテクスチャフェッチを省略し、ベースサンプルのGBAチャンネルを再利用
    vec3 detailChannels = volSample.gba;
    if (uCloudSunSteps > 0) {
      // 3オクターブ 3D Worley FBM によるカリフラワー状の雲縁ビルー侵食 (Detail Erosion)
      vec3 uvwDetail = (samplePos + vec3(uTime * uCloudSpeed * 45.0, 0.0, 0.0)) * 0.00108;
      detailChannels = texture(uCloudVolumeTex, uvwDetail).gba;
    }
    float detailWorleyFbm = dot(detailChannels, vec3(0.625, 0.25, 0.125));

    // 下層は凝縮、上層（雲頂）ほどモコモコしたカリフラワー形状に侵食させる
    float detailModifier = mix(detailWorleyFbm, 1.0 - detailWorleyFbm, clamp(heightFraction * 3.5, 0.0, 1.0));
    float erosionWeight = 0.28 * pow(1.0 - clamp(uCloudCoverage * 0.65, 0.0, 0.82), 0.65);

    float finalDensity = cloudRemap(baseWithCoverage, detailModifier * erosionWeight, 1.0, 0.0, 1.0);
    return clamp(finalDensity * (0.75 + uCloudDensity * 1.45), 0.0, 1.0);
  }

  // 4b. ループ不変量ホイスト済み高速ボリュメトリック雲密度サンプリング（2D FBM 再評価・normalize・pow を排除）
  float sampleVolumetricCloudDensityFast(
    vec3 worldPos,
    float heightFraction,
    vec2 windDir,
    vec3 windTimeOffset,
    float detailTimeShift,
    float localCoverage,
    float erosionWeight,
    float densityScale
  ) {
    vec3 samplePos = worldPos + windTimeOffset + vec3(heightFraction * windDir.x * 140.0, 0.0, heightFraction * windDir.y * 140.0);
    vec4 volSample = texture(uCloudVolumeTex, samplePos * 0.00028);

    float heightGrad = sampleCloudHeightGradient(heightFraction, uCloudType);
    float baseCloud = volSample.r * heightGrad;

    float coverageThreshold = (1.0 - localCoverage) * 0.62;
    float baseWithCoverage = cloudRemap(baseCloud, coverageThreshold, 0.88, 0.0, 1.0);
    if (baseWithCoverage <= 0.001) {
      return 0.0;
    }

    vec3 detailChannels = volSample.gba;
    if (uCloudSunSteps > 0) {
      vec3 uvwDetail = (samplePos + vec3(detailTimeShift, 0.0, 0.0)) * 0.00108;
      detailChannels = texture(uCloudVolumeTex, uvwDetail).gba;
    }
    float detailWorleyFbm = dot(detailChannels, vec3(0.625, 0.25, 0.125));
    float detailModifier = mix(detailWorleyFbm, 1.0 - detailWorleyFbm, clamp(heightFraction * 3.5, 0.0, 1.0));
    float finalDensity = cloudRemap(baseWithCoverage, detailModifier * erosionWeight, 1.0, 0.0, 1.0);
    return clamp(finalDensity * densityScale, 0.0, 1.0);
  }

  // 4c. 太陽ライトマーチ専用軽量密度サンプリング（ベース 3D フェッチ 1 回のみ）
  float sampleVolumetricCloudDensityCoarse(
    vec3 worldPos,
    float heightFraction,
    vec2 windDir,
    vec3 windTimeOffset,
    float localCoverage,
    float densityScale
  ) {
    vec3 samplePos = worldPos + windTimeOffset + vec3(heightFraction * windDir.x * 140.0, 0.0, heightFraction * windDir.y * 140.0);
    float baseVol = texture(uCloudVolumeTex, samplePos * 0.00028).r;
    float heightGrad = sampleCloudHeightGradient(heightFraction, uCloudType);
    float coverageThreshold = (1.0 - localCoverage) * 0.62;
    float baseWithCoverage = cloudRemap(baseVol * heightGrad, coverageThreshold, 0.88, 0.0, 1.0);
    return clamp(baseWithCoverage * densityScale, 0.0, 1.0);
  }

  // 5. 高層巻雲・すじ雲（Cirrus Clouds: 高度 5500m）の異方性散乱評価
  vec4 sampleCirrusCloudLayerWithWind(vec3 rayDir, vec3 sunDir, float cosTheta, vec2 windDir) {
    if (uCirrusIntensity <= 0.01 || rayDir.y <= 0.02) {
      return vec4(0.0);
    }
    float planeDist = min(cloudSphereShellDist(rayDir.y, 5500.0), 68000.0);
    vec2 cirrusPos = rayDir.xz * planeDist * 0.00018 + windDir * uTime * uCloudSpeed * 0.35;

    // ドメインワーピングによる繊維状のすじ雲パターン
    float warp = cloudFbm2D(cirrusPos * 1.6);
    vec2 stretchedUv = vec2(cirrusPos.x * 2.4 + warp * 0.85, cirrusPos.y * 0.65 - warp * 0.45);
    float streak = cloudFbm2D(stretchedUv * 2.1);
    float fineStreak = cloudNoise2D(stretchedUv * 5.2 + vec2(warp * 2.0));

    float cirrusMask = smoothstep(0.48, 0.82, streak * 0.72 + fineStreak * 0.28) * uCirrusIntensity;
    float horizonFade = smoothstep(0.025, 0.18, rayDir.y);
    float alpha = clamp(cirrusMask * horizonFade * 0.62, 0.0, 0.78);

    // 氷晶による強い太陽前方散乱（pow(x, 4.5) を x^4 * sqrt(x) で高速化）
    float iceForward = 0.0;
    if (cosTheta > 0.0) {
      float c2 = cosTheta * cosTheta;
      iceForward = c2 * c2 * sqrt(cosTheta) * 0.9;
    }
    vec3 cirrusColor = mix(uCloudColor, uSunColor, clamp(0.28 + iceForward, 0.0, 1.0));
    return vec4(cirrusColor, alpha);
  }

  vec4 sampleCirrusCloudLayer(vec3 rayDir, vec3 sunDir, float cosTheta) {
    vec2 windDir = normalize(length(uWindDirection) > 0.001 ? uWindDirection : vec2(0.85, 0.52));
    return sampleCirrusCloudLayerWithWind(rayDir, sunDir, cosTheta, windDir);
  }

  // 6. メイン・ボリュメトリック雲レイマーチング評価関数
  // 戻り値: rgb = 大気遠近法適用済みの雲放射輝度, a = 雲層の不透明度 (1.0 - transmittance)
  vec4 evaluateVolumetricClouds(vec3 rayDir, vec3 sunDir) {
    float cosTheta = dot(rayDir, sunDir);
    vec2 windDir = normalize(length(uWindDirection) > 0.001 ? uWindDirection : vec2(0.85, 0.52));

    if (rayDir.y <= 0.012 || (uCloudCoverage <= 0.01 && uCloudDensity <= 0.01)) {
      return sampleCirrusCloudLayerWithWind(rayDir, sunDir, cosTheta, windDir);
    }

    // 地球曲率球殻 (R_E = 6371km) レイ交差距離の算出（地平線で無限遠に発散させず周期縞を根絶）
    const float EARTH_RADIUS_M = 6371000.0;
    float bottomAlt = max(200.0, uCloudBottomAltitude);
    float topAlt = max(bottomAlt + 400.0, uCloudTopAltitude);
    float invThickness = 1.0 / max(1.0, topAlt - bottomAlt);
    float tStart = min(cloudSphereShellDist(rayDir.y, bottomAlt), 22000.0);
    float tEndRaw = cloudSphereShellDist(rayDir.y, topAlt);
    float tEnd = min(max(tEndRaw, tStart + 600.0), min(tStart + 14000.0, 32000.0));

    const int MARCH_STEPS = 14;
    int activeMarchSteps = clamp(uCloudMarchSteps, 2, MARCH_STEPS);
    float stepSize = (tEnd - tStart) / float(activeMarchSteps);
    float stepScale = float(MARCH_STEPS) / float(activeMarchSteps);

    // ループ不変量の事前計算（毎ステップ最大 42 回の再計算を排除）
    float windSpeedTime = uTime * uCloudSpeed;
    vec3 windTimeOffset = vec3(
      windDir.x * windSpeedTime * 120.0,
      windSpeedTime * 10.0,
      windDir.y * windSpeedTime * 120.0
    );
    float detailTimeShift = windSpeedTime * 45.0;
    float erosionWeight = 0.28 * pow(1.0 - clamp(uCloudCoverage * 0.65, 0.0, 0.82), 0.65);
    float densityScale = 0.75 + uCloudDensity * 1.45;
    float sunOpticalScale = 1.35 + uCloudDensity * 1.65;
    float stepExtinctionScale = (0.68 + uCloudDensity * 1.05) * stepScale;

    // 広域 2D ウェザーマップ（回転マクロ分割）をレイ始点・終点の 2 回のみ評価して補間
    mat2 macroRot = mat2(0.82, -0.57, 0.57, 0.82);
    vec2 weatherShift = windDir * (windSpeedTime * 0.15);
    vec2 startPosXZ = (rayDir.xz * tStart + windTimeOffset.xz) * 0.00021 + weatherShift;
    vec2 endPosXZ = (rayDir.xz * tEnd + windTimeOffset.xz + windDir * 140.0) * 0.00021 + weatherShift;
    float macroStartRaw = mix(
      cloudFbm2D(startPosXZ),
      cloudFbm2D(macroRot * startPosXZ * 0.63 + vec2(17.3, -9.1)),
      0.42
    );
    float macroEndRaw = mix(
      cloudFbm2D(endPosXZ),
      cloudFbm2D(macroRot * endPosXZ * 0.63 + vec2(17.3, -9.1)),
      0.42
    );
    float macroContrastStart = smoothstep(0.22, 0.78, macroStartRaw);
    float macroContrastEnd = smoothstep(0.22, 0.78, macroEndRaw);
    float localCoverageStart = clamp(uCloudCoverage * mix(0.62, 1.38, macroContrastStart), 0.0, 0.98);
    float localCoverageEnd = clamp(uCloudCoverage * mix(0.62, 1.38, macroContrastEnd), 0.0, 0.98);

    // 中央寄せ・減衰した Interleaved Gradient Noise (振幅 0.36) でワッフル縞と網点スティプルを同時に解消
    float jitter = (cloudInterleavedGradientNoise(gl_FragCoord.xy) - 0.5) * 0.36;
    float tCurrent = tStart + stepSize * (0.5 + jitter);

    float transmittance = 1.0;
    vec3 accumulatedLight = vec3(0.0);

    float phaseVal = cloudDualLobePhase(cosTheta);
    float cPos = max(0.0, cosTheta);
    float c2 = cPos * cPos;
    float silverBoost = (c2 * c2 * cPos) * uSilverLiningIntensity;
    float phaseScatter = min(phaseVal * 1.45, 0.85);
    vec3 directSunScatterBase = uSunColor * (phaseScatter + silverBoost * 0.55);

    for (int i = 0; i < MARCH_STEPS; i++) {
      if (i >= activeMarchSteps) {
        break;
      }
      if (transmittance < 0.015) {
        break;
      }

      vec3 samplePos = rayDir * tCurrent;
      float curvedAlt = samplePos.y + dot(samplePos.xz, samplePos.xz) / (2.0 * EARTH_RADIUS_M);
      float heightFraction = clamp((curvedAlt - bottomAlt) * invThickness, 0.0, 1.0);
      float localCoverage = mix(localCoverageStart, localCoverageEnd, heightFraction);
      float density = sampleVolumetricCloudDensityFast(
        samplePos,
        heightFraction,
        windDir,
        windTimeOffset,
        detailTimeShift,
        localCoverage,
        erosionWeight,
        densityScale
      );

      if (density > 0.002) {
        // 太陽方向へのライトマーチング（軽量 1 フェッチ粗密度で帯域を削減）
        float sunShadowSample = density * (1.0 - heightFraction) * 0.55;
        if (uCloudSunSteps >= 1) {
          vec3 sunSamplePos1 = samplePos + sunDir * 125.0;
          float sunH1 = clamp((sunSamplePos1.y - bottomAlt) * invThickness, 0.0, 1.0);
          float sunCov1 = mix(localCoverageStart, localCoverageEnd, sunH1);
          float sunDensity1 = sampleVolumetricCloudDensityCoarse(
            sunSamplePos1,
            sunH1,
            windDir,
            windTimeOffset,
            sunCov1,
            densityScale
          );
          if (uCloudSunSteps >= 2) {
            vec3 sunSamplePos2 = samplePos + sunDir * 310.0;
            float sunH2 = clamp((sunSamplePos2.y - bottomAlt) * invThickness, 0.0, 1.0);
            float sunCov2 = mix(localCoverageStart, localCoverageEnd, sunH2);
            float sunDensity2 = sampleVolumetricCloudDensityCoarse(
              sunSamplePos2,
              sunH2,
              windDir,
              windTimeOffset,
              sunCov2,
              densityScale
            );
            sunShadowSample = sunDensity1 * 0.55 + sunDensity2 * 0.45;
          } else {
            sunShadowSample = sunDensity1 * 0.92;
          }
        }

        // 自己遮蔽に雲下部での光学厚みを加え、立体的な雲底シェーディングを形成
        float baseSelfShadow = (1.0 - heightFraction) * density * 0.45;
        float lightOpticalDepth = (sunShadowSample + baseSelfShadow) * sunOpticalScale;
        float lightTransmittance = cloudBeerPowder(lightOpticalDepth, cosTheta, uPowderStrength);

        // 垂直方向の環境光バウンス + 太陽光透過によるふっくらした明暗グラデーション
        float verticalBounce = smoothstep(0.04, 0.72, heightFraction);
        float cloudLitFactor = clamp(verticalBounce * 0.62 + lightTransmittance * 0.58, 0.0, 1.0);
        vec3 ambientCloud = mix(uCloudShadowColor, uCloudColor, cloudLitFactor);

        // 太陽直接散乱光（Henyey-Greenstein 位相 + シルバーライニング）
        vec3 directSunScatter = directSunScatterBase * lightTransmittance;

        // ステップ内の散乱輝度積分
        vec3 stepScattering = ambientCloud * (0.82 + 0.28 * lightTransmittance) + directSunScatter;

        float stepExtinction = density * stepExtinctionScale;
        float stepTransmittance = exp(-stepExtinction);

        // エネルギー保存積分: S * (1 - exp(-sigma * dt))
        vec3 integratedScattering = stepScattering * (1.0 - stepTransmittance);
        accumulatedLight += transmittance * integratedScattering;
        transmittance *= stepTransmittance;
      }

      tCurrent += stepSize;
    }

    float cumulusAlpha = clamp(1.0 - transmittance, 0.0, 1.0);
    // 雲縁のソフトな立ち上がりと中心部の高い不透明度を両立
    cumulusAlpha = smoothstep(0.02, 0.88, cumulusAlpha);
    vec3 cumulusColor = cumulusAlpha > 0.0001 ? accumulatedLight / max(0.0001, (1.0 - transmittance)) : uCloudColor;

    // 積雲が完全に不透明なピクセル（雨天・曇天）では上空の巻雲 2D FBM を完全スキップ
    vec4 cirrus = vec4(0.0);
    if (cumulusAlpha < 0.985) {
      cirrus = sampleCirrusCloudLayerWithWind(rayDir, sunDir, cosTheta, windDir);
    }

    // 上空の巻雲と下層の積雲を前後関係に従って合成
    vec3 combinedColor = mix(cirrus.rgb, cumulusColor, cumulusAlpha);
    float combinedAlpha = clamp(cirrus.a * (1.0 - cumulusAlpha) + cumulusAlpha, 0.0, 1.0);

    // 低空地平線（仰角 0.015〜0.16）は大気ヘイズに滑らかに溶け込ませ、タイリング反復や水玉縞の視認を完全に防ぐ
    float aerialPerspective = smoothstep(0.015, 0.16, rayDir.y);
    vec3 finalCloudColor = mix(uHorizonColor, combinedColor, aerialPerspective);
    float finalCloudAlpha = combinedAlpha * smoothstep(0.015, 0.11, rayDir.y);

    return vec4(finalCloudColor, finalCloudAlpha);
  }
`;

/**
 * 単体利用およびテスト検証用の 3D ボリュメトリック雲ドームクラス (`VolumetricCloudDome`)
 */
export class VolumetricCloudDome {
  public mesh: THREE.Mesh;
  public material: THREE.ShaderMaterial;

  constructor(options: CloudShaderOptions = {}) {
    const uniforms = {
      uZenithColor: { value: new THREE.Color(options.zenithColor ?? 0x0284c7) },
      uHorizonColor: { value: new THREE.Color(options.horizonColor ?? 0xbae6fd) },
      uSunColor: { value: new THREE.Color(options.sunColor ?? 0xfffaed) },
      uCloudColor: { value: new THREE.Color(options.cloudColor ?? 0xffffff) },
      uCloudShadowColor: { value: new THREE.Color(options.cloudShadowColor ?? 0x64748b) },
      uSunPosition: {
        value: options.sunPosition
          ? options.sunPosition.clone().normalize()
          : new THREE.Vector3(0.5, 0.6, -0.6).normalize(),
      },
      uCloudCoverage: { value: options.cloudCoverage ?? 0.48 },
      uCloudDensity: { value: options.cloudDensity ?? 0.42 },
      uCloudType: { value: options.cloudType ?? 0.2 },
      uCloudBottomAltitude: { value: options.cloudBottomAltitude ?? 650.0 },
      uCloudTopAltitude: { value: options.cloudTopAltitude ?? 1850.0 },
      uCloudSpeed: { value: options.cloudSpeed ?? 0.02 },
      uWindDirection: {
        value: options.windDirection
          ? options.windDirection.clone()
          : new THREE.Vector2(0.85, 0.52),
      },
      uSilverLiningIntensity: { value: options.silverLiningIntensity ?? 1.25 },
      uPowderStrength: { value: options.powderStrength ?? 0.85 },
      uCirrusIntensity: { value: options.cirrusIntensity ?? 0.45 },
      uCloudMarchSteps: { value: options.cloudMarchSteps ?? 14 },
      uCloudSunSteps: { value: options.cloudSunSteps ?? 2 },
      uCloudVolumeTex: {
        value: Procedural3DTextureGenerator.getSharedCloud3DTexture(),
      },
      uTime: { value: 0.0 },
    };

    const vertexShader = /* glsl */ `
      varying vec3 vLocalPosition;
      varying vec3 vWorldPosition;
      void main() {
        vLocalPosition = position;
        vec4 worldPosition = modelMatrix * vec4(position, 1.0);
        vWorldPosition = worldPosition.xyz;
        vec4 clipPos = projectionMatrix * viewMatrix * worldPosition;
        gl_Position = vec4(clipPos.xy, clipPos.w * 0.99999, clipPos.w);
      }
    `;

    const fragmentShader = /* glsl */ `
      uniform vec3 uZenithColor;
      uniform vec3 uHorizonColor;
      uniform vec3 uSunColor;
      uniform vec3 uSunPosition;
      uniform float uTime;

      varying vec3 vLocalPosition;
      varying vec3 vWorldPosition;

      ${CLOUD_SHADER_GLSL}

      void main() {
        vec3 rayDir = normalize(vLocalPosition);
        vec3 sunDir = normalize(uSunPosition);
        vec4 cloudLayer = evaluateVolumetricClouds(rayDir, sunDir);
        gl_FragColor = cloudLayer;
      }
    `;

    this.material = new THREE.ShaderMaterial({
      uniforms,
      vertexShader,
      fragmentShader,
      side: THREE.BackSide,
      transparent: true,
      depthWrite: false,
      depthTest: true,
      depthFunc: THREE.LessEqualDepth,
    });

    const geometry = new THREE.SphereGeometry(880, 32, 16);
    this.mesh = new THREE.Mesh(geometry, this.material);
    this.mesh.name = "VolumetricCloudDome";
    this.mesh.frustumCulled = false;
    this.mesh.renderOrder = -999;
  }

  public update(time: number, cameraPos: THREE.Vector3): void {
    this.material.uniforms.uTime.value = time;
    this.mesh.position.copy(cameraPos);
  }

  public setSunPosition(pos: THREE.Vector3): void {
    this.material.uniforms.uSunPosition.value.copy(pos).normalize();
  }

  public setCloudQuality(marchSteps: number, sunSteps: number): void {
    const u = this.material.uniforms;
    u.uCloudMarchSteps.value = Math.max(2, Math.min(14, Math.round(marchSteps)));
    u.uCloudSunSteps.value = Math.max(0, Math.min(2, Math.round(sunSteps)));
  }

  public setParams(params: CloudUniformUpdateParams): void {
    const u = this.material.uniforms;
    const hasZenith = params.zenithColor !== undefined;
    if (hasZenith) {
      u.uZenithColor.value.setHex(params.zenithColor!);
    }
    const hasHorizon = params.horizonColor !== undefined;
    if (hasHorizon) {
      u.uHorizonColor.value.setHex(params.horizonColor!);
    }
    const hasSunColor = params.sunColor !== undefined;
    if (hasSunColor) {
      u.uSunColor.value.setHex(params.sunColor!);
    }
    const hasCloudColor = params.cloudColor !== undefined;
    if (hasCloudColor) {
      u.uCloudColor.value.setHex(params.cloudColor!);
    }
    const hasShadowColor = params.cloudShadowColor !== undefined;
    if (hasShadowColor) {
      u.uCloudShadowColor.value.setHex(params.cloudShadowColor!);
    }
    const hasCoverage = params.cloudCoverage !== undefined;
    if (hasCoverage) {
      u.uCloudCoverage.value = params.cloudCoverage!;
    }
    const hasDensity = params.cloudDensity !== undefined;
    if (hasDensity) {
      u.uCloudDensity.value = params.cloudDensity!;
    }
    const hasType = params.cloudType !== undefined;
    if (hasType) {
      u.uCloudType.value = params.cloudType!;
    }
    const hasBottomAlt = params.cloudBottomAltitude !== undefined;
    if (hasBottomAlt) {
      u.uCloudBottomAltitude.value = params.cloudBottomAltitude!;
    }
    const hasTopAlt = params.cloudTopAltitude !== undefined;
    if (hasTopAlt) {
      u.uCloudTopAltitude.value = params.cloudTopAltitude!;
    }
    const hasSpeed = params.cloudSpeed !== undefined;
    if (hasSpeed) {
      u.uCloudSpeed.value = params.cloudSpeed!;
    }
    const hasWindDir = params.windDirection !== undefined;
    if (hasWindDir) {
      u.uWindDirection.value.copy(params.windDirection!);
    }
    const hasSilver = params.silverLiningIntensity !== undefined;
    if (hasSilver) {
      u.uSilverLiningIntensity.value = params.silverLiningIntensity!;
    }
    const hasPowder = params.powderStrength !== undefined;
    if (hasPowder) {
      u.uPowderStrength.value = params.powderStrength!;
    }
    const hasCirrus = params.cirrusIntensity !== undefined;
    if (hasCirrus) {
      u.uCirrusIntensity.value = params.cirrusIntensity!;
    }
    const hasMarchSteps = params.cloudMarchSteps !== undefined;
    if (hasMarchSteps) {
      u.uCloudMarchSteps.value = Math.max(2, Math.min(14, Math.round(params.cloudMarchSteps!)));
    }
    const hasSunSteps = params.cloudSunSteps !== undefined;
    if (hasSunSteps) {
      u.uCloudSunSteps.value = Math.max(0, Math.min(2, Math.round(params.cloudSunSteps!)));
    }
  }

  public dispose(): void {
    this.mesh.geometry.dispose();
    this.material.dispose();
  }
}
