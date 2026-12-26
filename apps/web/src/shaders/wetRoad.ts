import * as THREE from "three";
import {
  PLANAR_ROAD_REFLECTION_GLSL_HELPERS,
  WET_ROAD_PBR_COEFFICIENTS,
  bindSharedPlanarReflectionUniforms,
} from "./planarRoadReflection";

/**
 * 雨天濡れ路面・水たまりシェーダー（汎用ベースマテリアル）
 * - 実測ベース係数（PR6）:
 *   - 濡れによる diffuse albedo 暗化: 42% 暗化（×0.58、目安 30〜50%）
 *   - 湿りアスファルト roughness: 0.38（目安 0.30〜0.50）
 *   - 水たまり内部 roughness: 0.09（目安 0.05〜0.15）、誘電体 metalness 0.04、法線平坦化
 * - 単一平面 Planar Reflection (`SHARED_PLANAR_REFLECTION_UNIFORMS`) と水たまりマスクを Schlick フレネルで合成
 */

export interface WetRoadMaterialOptions {
  color?: number;
  roughness?: number;
  metalness?: number;
}

export class WetRoadMaterial extends THREE.MeshStandardMaterial {
  public uRainWetness: { value: number };
  public uTime: { value: number };

  constructor(options: WetRoadMaterialOptions = {}) {
    super({
      color: options.color ?? 0x222428,
      roughness: options.roughness ?? 0.85,
      metalness: options.metalness ?? 0.06,
      roughnessMap: null,
    });

    this.uRainWetness = { value: 0.0 };
    this.uTime = { value: 0.0 };
    this.customProgramCacheKey = () => "wet-road-planar-v2";

    const wetCoeffs = WET_ROAD_PBR_COEFFICIENTS.wetRoad;

    this.onBeforeCompile = (shader) => {
      shader.uniforms.uRainWetness = this.uRainWetness;
      shader.uniforms.uTime = this.uTime;
      bindSharedPlanarReflectionUniforms(shader.uniforms);

      // 頂点シェーダーでワールド座標をフラグメントへ渡す
      shader.vertexShader = shader.vertexShader.replace(
        "#include <common>",
        /* glsl */ `
        #include <common>
        varying vec3 vWorldPos;
        `,
      );

      shader.vertexShader = shader.vertexShader.replace(
        "#include <worldpos_vertex>",
        /* glsl */ `
        #include <worldpos_vertex>
        vWorldPos = (modelMatrix * vec4(transformed, 1.0)).xyz;
        `,
      );

      // フラグメントシェーダーで水たまりマスク・実測 PBR 係数・Planar Reflection を定義
      shader.fragmentShader = shader.fragmentShader.replace(
        "#include <common>",
        /* glsl */ `
        #include <common>
        uniform float uRainWetness;
        uniform float uTime;
        varying vec3 vWorldPos;
        ${PLANAR_ROAD_REFLECTION_GLSL_HELPERS}

        // 非三角関数 ALU ハッシュによる水たまりパターン
        float puddleHash(vec2 p) {
          vec3 p3 = fract(vec3(p.xyx) * vec3(0.1031, 0.1030, 0.0973));
          p3 += dot(p3, p3.yzx + 33.33);
          return fract((p3.x + p3.y) * p3.z);
        }

        float puddleNoise(vec2 p) {
          vec2 i = floor(p);
          vec2 f = fract(p);
          f = f * f * (3.0 - 2.0 * f);
          float a = puddleHash(i);
          float b = puddleHash(i + vec2(1.0, 0.0));
          float c = puddleHash(i + vec2(0.0, 1.0));
          float d = puddleHash(i + vec2(1.0, 1.0));
          return mix(mix(a, b, f.x), mix(c, d, f.x), f.y);
        }
        `,
      );

      shader.fragmentShader = shader.fragmentShader.replace(
        "#include <metalnessmap_fragment>",
        /* glsl */ `
        #include <metalnessmap_fragment>

        float cachedWetPuddleMask = 0.0;
        if (uRainWetness > 0.01) {
          float noise = puddleNoise(vWorldPos.xz * 0.15);
          float isPuddle = smoothstep(0.4, 0.6, noise) * uRainWetness;
          cachedWetPuddleMask = isPuddle;

          // 実測ベース係数: 多孔質アスファルトの濡れ暗化 (42% 暗化)、湿り roughness 0.38、水たまり roughness 0.09、誘電体 metalness 0.04
          diffuseColor.rgb *= mix(1.0, ${wetCoeffs.albedoDarkenMultiplier.toFixed(2)}, uRainWetness);
          roughnessFactor = mix(roughnessFactor, ${wetCoeffs.dampRoughness.toFixed(2)}, uRainWetness * (1.0 - isPuddle));
          roughnessFactor = mix(roughnessFactor, ${wetCoeffs.puddleRoughness.toFixed(2)}, isPuddle);
          metalnessFactor = mix(metalnessFactor, ${wetCoeffs.puddleMetalness.toFixed(2)}, isPuddle);
        }
        `,
      );

      // 水たまり内部の法線を水平面 (0, 1, 0) へ平坦化
      shader.fragmentShader = shader.fragmentShader.replace(
        "#include <normal_fragment_maps>",
        /* glsl */ `
        #include <normal_fragment_maps>

        if (cachedWetPuddleMask > 0.01) {
          vec3 viewFlatWaterNormal = normalize(mat3(viewMatrix) * vec3(0.0, 1.0, 0.0));
          normal = normalize(mix(normal, viewFlatWaterNormal, cachedWetPuddleMask * 0.95));
        }
        `,
      );

      // 物理 Schlick フレネル (F0 = 0.02, IOR = 1.333) で単一平面 Planar Reflection を間接鏡面項へブレンド
      shader.fragmentShader = shader.fragmentShader.replace(
        "#include <lights_fragment_end>",
        /* glsl */ `
        #include <lights_fragment_end>

        if (uRainWetness > 0.01 && uPlanarReflectionStrength > 0.001) {
          float wetCamDist = length(cameraPosition - vWorldPos);
          float wetNoV = clamp(dot(geometryNormal, geometryViewDir), 0.0, 1.0);
          float wetOmv = 1.0 - wetNoV;
          float wetOmv2 = wetOmv * wetOmv;
          float wetFresnel = 0.02 + 0.98 * (wetOmv2 * wetOmv2 * wetOmv);

          float blurPx = mix(2.2, 0.0, cachedWetPuddleMask);
          vec4 planarSample = samplePlanarRoadReflection(vWorldPos, vec2(0.0), 0.0, blurPx, wetCamDist);
          float dampFilmBlend = uRainWetness * (1.0 - cachedWetPuddleMask) * 0.22;
          float surfaceBlend = clamp(cachedWetPuddleMask + dampFilmBlend, 0.0, 1.0) * planarSample.a;
          if (surfaceBlend > 0.001) {
            float roughAtten = 1.0 - roughnessFactor * 0.55;
            vec3 planarSpec = planarSample.rgb * wetFresnel * roughAtten;
            reflectedLight.indirectSpecular = mix(reflectedLight.indirectSpecular, planarSpec, surfaceBlend);
            float energyKeep = 1.0 - clamp(surfaceBlend * wetFresnel * 0.65, 0.0, 0.72);
            reflectedLight.directDiffuse *= energyKeep;
            reflectedLight.indirectDiffuse *= energyKeep;
          }
        }
        `,
      );
    };
  }
}
