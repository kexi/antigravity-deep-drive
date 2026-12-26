import * as THREE from "three";
import { PuddleMaterial } from "../../shaders/puddleShader";
import { configureSharpTexture, createHiResCanvas2D } from "../../textures/canvasTextureUtils";
import { Procedural3DTextureGenerator } from "../../textures/procedural3DTexture";
import type { GraphicsQuality } from "../../types";
import {
  CURB_CONTRAST_AND_CONTACT_AO_GLSL_HELPERS,
  SHARED_ROAD_WEATHERING_UNIFORMS,
} from "../japaneseRoadWeathering";
import { applyRoadProp3DTexture } from "../roadProps";
import type { SidewalkPavingStyle } from "../types";
import type { SidewalkGuardrailStyle } from "./sidewalkSchema";

export type CurbSurfaceKind = "curb" | "l_gutter" | "back_curb";

const sharedCurbDetailLevel = { value: 2.0 };

/**
 * グラフィック品質プリセットに応じて、縁石・L 型側溝の 2 スケール UV ブレンド密度を一括更新する。
 */
export function setCurbDetailGraphicsQuality(quality: GraphicsQuality): void {
  if (quality === "low") {
    sharedCurbDetailLevel.value = 0.0;
    return;
  }
  if (quality === "medium") {
    sharedCurbDetailLevel.value = 1.0;
    return;
  }
  sharedCurbDetailLevel.value = 2.0;
}

/**
 * 縁石・L型側溝・中央分離帯コンクリートブロックへ 3D ボリュームテクスチャ（sampler3D）を注入する。
 * How: 共有 3D テクスチャ（getSharedRoadMarkingProp3DTexture）を 3D ワールド座標でサンプリングし、
 * コンクリート骨材粒子、60cm ピッチの目地溝、縦方向の雨だれウェザリング、ラフネス変調、法線マイクロバンプを表現する。
 * Why not 2D UV テクスチャを使うか:
 * 長尺リボン縁石に 2D テクスチャを貼ると上面と側面で伸縮率の違いによる UV 引き伸ばしや継ぎ目が発生するため、
 * 3D ワールド空間座標で連続サンプリングするソリッドテクスチャ方式を採用する。
 */
export function applyCurb3DTexture(
  material: THREE.MeshStandardMaterial,
  surfaceKind: CurbSurfaceKind = "curb",
): void {
  const isAlreadyApplied = Boolean(material.userData?.hasCurb3DTexture);
  if (isAlreadyApplied) {
    return;
  }

  const volumeTex = Procedural3DTextureGenerator.getSharedRoadMarkingProp3DTexture(32);
  const variationTex2D = Procedural3DTextureGenerator.getSharedPavingVariation2DTexture();
  const surfaceKindCode = surfaceKind === "l_gutter" ? 1 : surfaceKind === "back_curb" ? 2 : 0;
  material.userData.hasCurb3DTexture = true;
  material.userData.curbSurfaceKind = surfaceKind;
  material.userData.uRoadPropVolumeTex = volumeTex;
  material.userData.uCurbVariation2D = variationTex2D;
  material.customProgramCacheKey = () => "japanese-road-curb-3d-v4";

  material.onBeforeCompile = (shader) => {
    shader.uniforms.uRoadPropVolumeTex = { value: volumeTex };
    shader.uniforms.uCurbVariation2D = { value: variationTex2D };
    shader.uniforms.uCurbDetailLevel = sharedCurbDetailLevel;
    shader.uniforms.uCurbSurfaceKind = { value: surfaceKindCode };
    shader.uniforms.uCurbContrastQuality = SHARED_ROAD_WEATHERING_UNIFORMS.uCurbContrastQuality;

    shader.vertexShader = shader.vertexShader.replace(
      "#include <common>",
      `#include <common>
varying vec3 vCurbWorldPos;
varying vec3 vCurbLocalPos;
varying vec3 vCurbWorldNormal;
varying vec2 vCurbUv;`,
    );

    shader.vertexShader = shader.vertexShader.replace(
      "#include <begin_vertex>",
      `#include <begin_vertex>
vCurbLocalPos = position;
vCurbWorldPos = (modelMatrix * vec4(position, 1.0)).xyz;
vCurbWorldNormal = normalize(mat3(modelMatrix) * objectNormal);
vCurbUv = uv;`,
    );

    shader.fragmentShader = shader.fragmentShader.replace(
      "#include <common>",
      `#include <common>
precision highp sampler3D;
uniform sampler3D uRoadPropVolumeTex;
uniform sampler2D uCurbVariation2D;
uniform float uCurbDetailLevel;
uniform int uCurbSurfaceKind;
uniform float uCurbContrastQuality;
varying vec3 vCurbWorldPos;
varying vec3 vCurbLocalPos;
varying vec3 vCurbWorldNormal;
varying vec2 vCurbUv;
${CURB_CONTRAST_AND_CONTACT_AO_GLSL_HELPERS}`,
    );

    shader.fragmentShader = shader.fragmentShader.replace(
      "#include <color_fragment>",
      `#include <color_fragment>
float curbCamDist = length(cameraPosition - vCurbWorldPos);
float curbAggregate = 0.5;
float jointGroove = 0.0;
float bottomGrime = 0.0;
vec4 curbVoxFine = vec4(0.5);
// 側溝・縁石の 2 スケール UV ブレンド（長周期 ~26m マクロ + 近距離 ~2.6m ディテール: PR5 土台）
vec2 curbMacroUv = vec2(
  vCurbUv.x * 0.14 + vCurbWorldPos.x * 0.018,
  vCurbUv.y * 0.038 + vCurbWorldPos.z * 0.018
);
vec4 curbMacroSample = texture2D(uCurbVariation2D, curbMacroUv);
float curbUvAlbedoMult = mix(0.88, 1.12, curbMacroSample.r);
float curbUvRoughDelta = (curbMacroSample.a - 0.5) * 0.22;
if (uCurbDetailLevel >= 0.5 && curbCamDist < 55.0) {
  float curbDetailFade = (1.0 - smoothstep(26.0, 55.0, curbCamDist)) * clamp(uCurbDetailLevel * 0.5, 0.0, 1.0);
  vec2 curbDetailUv = vec2(
    vCurbUv.x * 0.92 - vCurbUv.y * 0.32,
    vCurbUv.x * 0.32 + vCurbUv.y * 0.38
  );
  vec4 curbDetailSample = texture2D(uCurbVariation2D, curbDetailUv);
  curbUvAlbedoMult *= mix(1.0, mix(0.93, 1.07, curbDetailSample.g), curbDetailFade);
  curbUvAlbedoMult *= mix(1.0, 0.88, curbDetailSample.b * curbDetailFade * 0.55);
  curbUvRoughDelta += (curbDetailSample.a - 0.5) * 0.14 * curbDetailFade;
}
diffuseColor.rgb *= curbUvAlbedoMult;

// J2: 60cm ブロック単位の縁石明度差・面別コントラスト・歩車道境界の接地 AO
CurbJapanSurfaceMod curbJapanMod = evaluateCurbJapanContrastAndAo(
  vCurbWorldPos,
  normalize(vCurbWorldNormal),
  vCurbUv,
  uCurbSurfaceKind,
  uCurbContrastQuality,
  curbCamDist
);
diffuseColor.rgb *= curbJapanMod.albedoMult;
curbUvRoughDelta += curbJapanMod.roughDelta;

if (curbCamDist < 60.0) {
  vec4 curbVoxCoarse = texture(uRoadPropVolumeTex, vCurbWorldPos * vec3(1.8, 2.4, 0.9));
  curbVoxFine = texture(uRoadPropVolumeTex, vCurbWorldPos * 8.5 + vec3(0.19, 0.47, 0.83));
  curbAggregate = mix(curbVoxCoarse.a, curbVoxFine.r, 0.45);
  // 60cm 間隔のコンクリート縁石ブロック目地溝（道路方向 UV vCurbUv.y に直交）
  float curbLongCoord = vCurbUv.y;
  float jointPhase = abs(fract(curbLongCoord / 0.6 + 0.5) - 0.5);
  float jointDistFade = 1.0 - smoothstep(32.0, 48.0, curbCamDist);
  jointGroove = (1.0 - smoothstep(0.0, 0.022, jointPhase)) * jointDistFade;
  // 縁石下部・側面の縦方向雨だれ＆泥跳ねウェザリング
  float verticalStreak = texture(uRoadPropVolumeTex, vec3(vCurbWorldPos.x * 3.2, vCurbWorldPos.y * 0.65, vCurbWorldPos.z * 2.6)).a;
  bottomGrime = smoothstep(0.14, -0.06, vCurbLocalPos.y) * (0.55 + 0.45 * verticalStreak);
  float curbShade = 0.86 + (curbAggregate - 0.5) * 0.26 - jointGroove * 0.34 - bottomGrime * 0.18;
  diffuseColor.rgb *= clamp(curbShade, 0.48, 1.15);
}`,
    );

    shader.fragmentShader = shader.fragmentShader.replace(
      "#include <metalnessmap_fragment>",
      `#include <metalnessmap_fragment>
roughnessFactor = clamp(roughnessFactor + curbUvRoughDelta, 0.45, 0.98);
if (curbCamDist < 60.0) {
  roughnessFactor = clamp(roughnessFactor + (0.5 - curbAggregate) * 0.16 + jointGroove * 0.14 + bottomGrime * 0.12, 0.45, 0.98);
  metalnessFactor = clamp(metalnessFactor * (1.0 - jointGroove * 0.5), 0.02, 0.25);
}`,
    );

    shader.fragmentShader = shader.fragmentShader.replace(
      "#include <normal_fragment_maps>",
      `#include <normal_fragment_maps>
if (curbCamDist < 36.0) {
  // Why not dFdx(vCurbWorldPos) * dFdx(curbHeightSignal) を使うか:
  // 浅い視線角度（グレージング角）やポリゴンエッジで dFdx(worldPos) が数十mになり、
  // ビュースペースの normal と逆向きに相殺して normalize(0) -> NaN の白フラッシュを発生させるため、
  // 3D ボリュームの有界な差分を viewMatrix でビュースペースへ変換して安全に摂動を加える。
  vec3 curbMicroShift = vec3(
    (curbVoxFine.r - 0.5) * 0.09,
    0.0,
    (curbVoxFine.g - 0.5) * 0.09 - jointGroove * 0.08
  );
  vec3 curbViewPerturb = mat3(viewMatrix) * curbMicroShift;
  vec3 curbCombinedN = normal + clamp(curbViewPerturb, vec3(-0.14), vec3(0.14));
  normal = curbCombinedN / max(length(curbCombinedN), 0.001);
}`,
    );
  };
  material.needsUpdate = true;
}

function createCatchBasinGrateTexture(): THREE.CanvasTexture | null {
  const hiRes = createHiResCanvas2D(128, 256, 2);
  if (!hiRes) {
    return null;
  }
  const { canvas, ctx } = hiRes;

  // 外枠の溶融亜鉛メッキ／鋳鉄フレーム
  ctx.fillStyle = "#525860";
  ctx.fillRect(0, 0, 128, 256);

  // 内側スリット排水口（暗い空洞）
  ctx.fillStyle = "#111519";
  ctx.fillRect(10, 12, 108, 232);

  // 横方向の耐荷重フラットバー（10本）
  for (let y = 20; y <= 236; y += 22) {
    ctx.fillStyle = "#6b727c";
    ctx.fillRect(10, y, 108, 9);
    ctx.fillStyle = "#8a929d";
    ctx.fillRect(10, y, 108, 2);
  }

  // 縦方向の中央補強リブ（2本）
  for (const x of [42, 80]) {
    ctx.fillStyle = "#5e656f";
    ctx.fillRect(x, 12, 6, 232);
  }

  // 外枠ベベルハイライト
  ctx.strokeStyle = "#7e8690";
  ctx.lineWidth = 4;
  ctx.strokeRect(4, 4, 120, 248);

  return configureSharpTexture(new THREE.CanvasTexture(canvas), { tier: "ground" });
}

export interface SidewalkMaterialStats {
  pavingMaterialCount: number;
  totalCachedMaterials: number;
}

/**
 * 都市全体の歩道・縁石・L型側溝・民地境界ブロック・雨水集水桝グレーチング・防護柵の
 * マテリアルを一元キャッシュするライブラリ。
 *
 * Why: 旧実装では直線道路・曲線道路・交差点ごとに新規 PuddleMaterial / curbMat / gutterMat を
 * 400 個以上複製し、毎フレームの天候 uniform 同期とシェーダープログラム切替を圧迫していたため、
 * 舗装スタイル別（3種）＋付帯構造物（最大7種）の共有キャッシュへ集約する。
 */
export class SidewalkMaterialLibrary {
  private readonly pavingCache = new Map<SidewalkPavingStyle, PuddleMaterial>();
  private readonly guardrailBeamCache = new Map<
    SidewalkGuardrailStyle,
    THREE.MeshStandardMaterial
  >();
  private curbMat: THREE.MeshStandardMaterial | null = null;
  private gutterMat: THREE.MeshStandardMaterial | null = null;
  private backCurbMat: THREE.MeshStandardMaterial | null = null;
  private catchBasinMat: THREE.MeshStandardMaterial | null = null;
  private guardrailRetroMat: THREE.MeshStandardMaterial | null = null;

  public getSidewalkPavingMaterial(style: SidewalkPavingStyle): PuddleMaterial {
    const existing = this.pavingCache.get(style);
    if (existing) {
      return existing;
    }

    const baseColorByStyle: Record<SidewalkPavingStyle, number> = {
      granite_slab: 0xaaa8a2,
      // 実写（渋谷・道玄坂 Street View）の灰茶レンガ調インターロッキングに合わせ、冷灰色 0xa6a39c から暖灰褐色へ変更
      interlocking_brick: 0x8c7f75,
      concrete_tile: 0xa0a09c,
    };

    const mat = new PuddleMaterial({
      baseColor: baseColorByStyle[style],
      baseRoughness: style === "granite_slab" ? 0.74 : 0.78,
      baseMetalness: 0.08,
      puddleThreshold: 0.46,
      sidewalkPavingStyle: style,
    });
    mat.userData.sidewalkMaterialKind = `paving_${style}`;
    this.pavingCache.set(style, mat);
    return mat;
  }

  public getCurbMaterial(): THREE.MeshStandardMaterial {
    if (this.curbMat) {
      return this.curbMat;
    }
    const mat = new THREE.MeshStandardMaterial({
      color: 0xa4a29b,
      roughness: 0.78,
      metalness: 0.1,
    });
    mat.userData.sidewalkMaterialKind = "curb";
    applyCurb3DTexture(mat, "curb");
    this.curbMat = mat;
    return mat;
  }

  public getLGutterMaterial(): THREE.MeshStandardMaterial {
    if (this.gutterMat) {
      return this.gutterMat;
    }
    const mat = new THREE.MeshStandardMaterial({
      color: 0x7e7d78,
      roughness: 0.84,
      metalness: 0.08,
    });
    mat.userData.sidewalkMaterialKind = "l_gutter";
    applyCurb3DTexture(mat, "l_gutter");
    this.gutterMat = mat;
    return mat;
  }

  public getBackCurbMaterial(): THREE.MeshStandardMaterial {
    if (this.backCurbMat) {
      return this.backCurbMat;
    }
    const mat = new THREE.MeshStandardMaterial({
      color: 0x76746e,
      roughness: 0.78,
      metalness: 0.12,
    });
    mat.userData.sidewalkMaterialKind = "back_curb";
    applyCurb3DTexture(mat, "back_curb");
    this.backCurbMat = mat;
    return mat;
  }

  public getCatchBasinGrateMaterial(): THREE.MeshStandardMaterial {
    if (this.catchBasinMat) {
      return this.catchBasinMat;
    }
    const grateTex = createCatchBasinGrateTexture();
    const mat = new THREE.MeshStandardMaterial({
      color: grateTex ? 0xd8dde4 : 0x4b525c,
      ...(grateTex ? { map: grateTex } : {}),
      roughness: 0.44,
      metalness: 0.62,
      polygonOffset: true,
      polygonOffsetFactor: -1,
      polygonOffsetUnits: -1,
    });
    mat.userData.sidewalkMaterialKind = "catch_basin_grate";
    this.catchBasinMat = mat;
    return mat;
  }

  public getGuardrailBeamMaterial(
    style: SidewalkGuardrailStyle = "tokyo_white_pipe",
  ): THREE.MeshStandardMaterial {
    const resolvedStyle: SidewalkGuardrailStyle = style === "none" ? "tokyo_white_pipe" : style;
    const existing = this.guardrailBeamCache.get(resolvedStyle);
    if (existing) {
      return existing;
    }
    const isDarkBronze = resolvedStyle === "marunouchi_dark_bronze";
    const mat = new THREE.MeshStandardMaterial({
      color: isDarkBronze ? 0x4a453f : 0xf4f7fb,
      roughness: isDarkBronze ? 0.34 : 0.28,
      metalness: isDarkBronze ? 0.42 : 0.25,
    });
    mat.userData.sidewalkMaterialKind = `guardrail_beam_${resolvedStyle}`;
    applyRoadProp3DTexture(mat, "guardrail");
    this.guardrailBeamCache.set(resolvedStyle, mat);
    return mat;
  }

  public getGuardrailRetroMaterial(): THREE.MeshStandardMaterial {
    if (this.guardrailRetroMat) {
      return this.guardrailRetroMat;
    }
    const mat = new THREE.MeshStandardMaterial({
      color: 0xfacc15,
      emissive: 0xf59e0b,
      emissiveIntensity: 0.75,
      roughness: 0.14,
      metalness: 0.35,
    });
    mat.userData.sidewalkMaterialKind = "guardrail_retro";
    applyRoadProp3DTexture(mat, "retroreflector");
    this.guardrailRetroMat = mat;
    return mat;
  }

  public getPuddleMaterials(): PuddleMaterial[] {
    return Array.from(this.pavingCache.values());
  }

  public getCachedMaterialStats(): SidewalkMaterialStats {
    let extraCount = this.guardrailBeamCache.size;
    if (this.curbMat) extraCount += 1;
    if (this.gutterMat) extraCount += 1;
    if (this.backCurbMat) extraCount += 1;
    if (this.catchBasinMat) extraCount += 1;
    if (this.guardrailRetroMat) extraCount += 1;
    return {
      pavingMaterialCount: this.pavingCache.size,
      totalCachedMaterials: this.pavingCache.size + extraCount,
    };
  }
}
