import * as THREE from "three";

/**
 * ポストプロセス最終画面出力用の ACESFilmic トーンマッピング & Linear→sRGB 変換 GLSL チャンク。
 * Why: Three.js は renderTarget !== null への描画時にトーンマッピングおよび sRGB 出力変換をスキップするため、
 * 最終画面（target === null）へ出力するポストプロセスパスで明示的に適用できるようにする。
 */
export const POST_PROCESS_SCREEN_OUTPUT_GLSL = /* glsl */ `
  uniform float uOutputToScreen;
  uniform float uToneMappingExposure;

  vec3 acesFilmicToneMapping(vec3 color) {
    const float a = 2.51;
    const float b = 0.03;
    const float c = 2.43;
    const float d = 0.59;
    const float e = 0.14;
    return clamp((color * (a * color + b)) / (color * (c * color + d) + e), 0.0, 1.0);
  }

  vec3 linearToSrgbOutput(vec3 linearColor) {
    vec3 safeLinear = max(linearColor, vec3(0.0));
    vec3 low = safeLinear * 12.92;
    vec3 high = 1.055 * pow(safeLinear, vec3(1.0 / 2.4)) - 0.055;
    return mix(low, high, step(vec3(0.0031308), safeLinear));
  }

  vec3 applyScreenOutput(vec3 linearHdrColor) {
    if (uOutputToScreen < 0.5) {
      return linearHdrColor;
    }
    vec3 exposed = max(linearHdrColor, vec3(0.0)) * uToneMappingExposure;
    vec3 mapped = acesFilmicToneMapping(exposed);
    return linearToSrgbOutput(mapped);
  }
`;

/**
 * WebGL2 / モバイル GPU の拡張サポート状況に応じて HalfFloatType または UnsignedByteType を安全に選択する。
 */
export function resolvePostProcessRenderTargetType(
  renderer?: THREE.WebGLRenderer,
): THREE.TextureDataType {
  const hasCapabilities = Boolean(renderer && renderer.capabilities);
  if (!hasCapabilities) {
    return THREE.HalfFloatType;
  }

  const isWebGL2 = renderer!.capabilities.isWebGL2 === true;
  if (isWebGL2) {
    const hasExtensions = Boolean(renderer!.extensions);
    if (!hasExtensions) {
      return THREE.HalfFloatType;
    }
    const hasColorBufferFloat =
      renderer!.extensions.has("EXT_color_buffer_float") ||
      renderer!.extensions.has("EXT_color_buffer_half_float");
    return hasColorBufferFloat ? THREE.HalfFloatType : THREE.UnsignedByteType;
  }

  const hasWebGL1HalfFloat = renderer!.extensions?.has("OES_texture_half_float") === true;
  return hasWebGL1HalfFloat ? THREE.HalfFloatType : THREE.UnsignedByteType;
}

/**
 * WebGL2 のハードウェア上限 (`capabilities.maxSamples`) に収まる安全な MSAA サンプル数を解決する。
 * WebGL1 環境ではマルチサンプルレンダーターゲット非対応のため 0 を返す。
 */
export function resolvePostProcessSamples(
  requestedSamples: number,
  renderer?: THREE.WebGLRenderer,
): number {
  const safeRequested = Number.isFinite(requestedSamples)
    ? Math.max(0, Math.floor(requestedSamples))
    : 0;
  if (safeRequested === 0) {
    return 0;
  }

  const hasCapabilities = Boolean(renderer && renderer.capabilities);
  if (!hasCapabilities) {
    return safeRequested;
  }

  const isWebGL2 = renderer!.capabilities.isWebGL2 === true;
  if (!isWebGL2) {
    return 0;
  }

  const maxSamples = renderer!.capabilities.maxSamples;
  const hasValidMaxSamples =
    typeof maxSamples === "number" && Number.isFinite(maxSamples) && maxSamples >= 0;
  if (hasValidMaxSamples) {
    return Math.min(safeRequested, Math.floor(maxSamples));
  }

  return safeRequested;
}
