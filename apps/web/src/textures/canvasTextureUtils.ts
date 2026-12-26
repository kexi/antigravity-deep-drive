import * as THREE from "three";
import { applyTextureAnisotropy, type TextureAnisotropyTier } from "./textureAnisotropy";

/**
 * 日本の道路標識・都市看板向けの視認性最優先ゴシック体フォントスタック。
 */
export const SHARP_JP_FONT_FAMILY =
  "'Hiragino Kaku Gothic ProN', 'Hiragino Sans', 'Yu Gothic', 'Noto Sans JP', sans-serif";

export interface SharpCanvasContextResult {
  readonly canvas: HTMLCanvasElement;
  readonly ctx: CanvasRenderingContext2D;
  readonly scale: number;
}

/**
 * 論理寸法 `(logicalWidth, logicalHeight)` に対して `scale` 倍（既定 2x = 4 倍面積）の
 * スーパーサンプリング `<canvas>` を生成し、`ctx.scale(scale, scale)` 済みコンテキストを返す。
 *
 * Why 2x スーパーサンプリングを使うか:
 * 道路青看板・規制標識・沿道袖看板の漢字や細い矢印は 1x Canvas だと斜め視角＋ミップマップで
 * 輪郭が潰れやすいため、2x 高解像度で描画して異方性フィルタリング 16x と組み合わせることで
 * 停車中も走行中も文字エッジを鮮明に維持する。
 */
export function createHiResCanvas2D(
  logicalWidth: number,
  logicalHeight: number,
  scale = 2,
): SharpCanvasContextResult | null {
  const isBrowser = typeof document !== "undefined";
  if (!isBrowser) {
    return null;
  }
  const safeScale = Math.max(1, Math.min(4, Math.round(scale)));
  const canvas = document.createElement("canvas");
  canvas.width = Math.max(1, Math.round(logicalWidth * safeScale));
  canvas.height = Math.max(1, Math.round(logicalHeight * safeScale));
  const ctx = canvas.getContext("2d");
  if (!ctx) {
    return null;
  }
  const hasScaleFn = typeof ctx.scale === "function";
  if (hasScaleFn) {
    ctx.scale(safeScale, safeScale);
  }
  ctx.imageSmoothingEnabled = true;
  ctx.imageSmoothingQuality = "high";
  return { canvas, ctx, scale: safeScale };
}

export interface SharpTextureOptions {
  readonly anisotropy?: number;
  readonly tier?: TextureAnisotropyTier;
  readonly srgb?: boolean;
  readonly wrapRepeat?: boolean;
  readonly flipY?: boolean;
}

/**
 * 看板・標識・路面標示・施設テクスチャへ共通の鮮明化フィルタリング（ハードウェア上限クランプ済み異方性＋トライリニアミップ）を適用する。
 */
export function configureSharpTexture<T extends THREE.Texture>(
  texture: T,
  options: SharpTextureOptions = {},
): T {
  const shouldUseSrgb = options.srgb ?? true;
  // Why 明示的に NoColorSpace も代入するか:
  // normal / roughness / metalness / AO 等のデータマップに srgb: false を渡した際、
  // 既存テクスチャの colorSpace が SRGBColorSpace のまま残留する事故を防ぐため。
  texture.colorSpace = shouldUseSrgb ? THREE.SRGBColorSpace : THREE.NoColorSpace;
  if (options.flipY !== undefined) {
    texture.flipY = options.flipY;
  }
  if (options.wrapRepeat) {
    texture.wrapS = THREE.RepeatWrapping;
    texture.wrapT = THREE.RepeatWrapping;
  }
  const tier = options.tier ?? "ground";
  applyTextureAnisotropy(texture, tier, {
    requestedAnisotropy: options.anisotropy,
    ensureTrilinearMipmaps: true,
  });
  return texture;
}
