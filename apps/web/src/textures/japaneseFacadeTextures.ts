import * as THREE from "three";
import {
  configureSharpTexture,
  createHiResCanvas2D,
  SHARP_JP_FONT_FAMILY,
} from "./canvasTextureUtils";
import { applyTextureAnisotropy, type TextureAnisotropyTier } from "./textureAnisotropy";

/**
 * 日本の街並み J3「ファサードと1階」用プロシージャル高精細 2D テクスチャ群。
 *
 * 外部アセットを追加せず、Canvas2D（ブラウザ）/ 決定論的 DataTexture（Node・テスト環境）の
 * デュアルパスで共有キャッシュ生成する。
 * - 渋谷商業 1F ファサード看板アトラス（4×2 = 8 種横長店舗看板）
 * - 丸の内格式 1F 石調銘板アトラス（2×2 = 4 種控えめブロンズ／御影石サイン）
 * - 日本式巻き上げシャッター（横スラット・座板・微細汚れ）
 * - 丸の内格式 石張りピラスター＆エンタブラチュア（花崗岩・目地）
 * - 1F 店舗オーニング（キャンバス織目・控えめストライプ）
 */

export interface JapaneseFacadeTextureBundle {
  readonly shibuyaSignAtlas: THREE.Texture;
  readonly marunouchiPlaqueAtlas: THREE.Texture;
  readonly shutterAlbedo: THREE.Texture;
  readonly shutterBump: THREE.Texture;
  readonly stonePilasterAlbedo: THREE.Texture;
  readonly awningFabricAlbedo: THREE.Texture;
}

export const SHIBUYA_GROUND_SIGN_DEFS: ReadonlyArray<{
  readonly bgTop: string;
  readonly bgBottom: string;
  readonly accent: string;
  readonly fg: string;
  readonly titleJa: string;
  readonly subtitleEn: string;
}> = [
  {
    bgTop: "#1f2937",
    bgBottom: "#111827",
    accent: "#f59e0b",
    fg: "#fef3c7",
    titleJa: "珈琲焙煎",
    subtitleEn: "SPECIALTY COFFEE 1F",
  },
  {
    bgTop: "#991b1b",
    bgBottom: "#631010",
    accent: "#facc15",
    fg: "#ffffff",
    titleJa: "名代らーめん",
    subtitleEn: "TOKYO RAMEN & GYOZA",
  },
  {
    bgTop: "#1d4ed8",
    bgBottom: "#1e3a8a",
    accent: "#fde047",
    fg: "#ffffff",
    titleJa: "ドラッグ・くすり",
    subtitleEn: "PHARMACY / COSMETICS",
  },
  {
    bgTop: "#18181b",
    bgBottom: "#09090b",
    accent: "#f43f5e",
    fg: "#f8fafc",
    titleJa: "SELECT SHOP",
    subtitleEn: "SHIBUYA APPAREL B1F-2F",
  },
  {
    bgTop: "#7c2d12",
    bgBottom: "#431407",
    accent: "#fb923c",
    fg: "#fff7ed",
    titleJa: "炭火焼 居酒屋",
    subtitleEn: "YAKITORI & DINING",
  },
  {
    bgTop: "#0f766e",
    bgBottom: "#115e59",
    accent: "#5eead4",
    fg: "#f0fdfa",
    titleJa: "渋谷書店・文具",
    subtitleEn: "BOOKS & STATIONERY",
  },
  {
    bgTop: "#92400e",
    bgBottom: "#5c2608",
    accent: "#fde68a",
    fg: "#fffbeb",
    titleJa: "焼きたてパン",
    subtitleEn: "ARTISAN BAKERY & CAFE",
  },
  {
    bgTop: "#312e81",
    bgBottom: "#1e1b4b",
    accent: "#38bdf8",
    fg: "#f8fafc",
    titleJa: "24H カラオケ",
    subtitleEn: "MUSIC & ENTERTAINMENT",
  },
];

export const MARUNOUCHI_PLAQUE_DEFS: ReadonlyArray<{
  readonly titleEn: string;
  readonly titleJa: string;
}> = [
  { titleEn: "MARUNOUCHI BUILDING", titleJa: "丸の内テラス・メインロビー" },
  { titleEn: "OTEMACHI FINANCIAL", titleJa: "大手町フィナンシャルエントランス" },
  { titleEn: "TOKYO GALLERY & LOUNGE", titleJa: "美術ギャラリー・会員制ラウンジ" },
  { titleEn: "TRUST & CAPITAL TOWER", titleJa: "信託・国際業務メインエントランス" },
];

function createFallbackDataTexture(
  width: number,
  height: number,
  name: string,
  colorSpace: THREE.ColorSpace,
  tier: TextureAnisotropyTier,
  fillPixel: (
    x: number,
    y: number,
    w: number,
    h: number,
  ) => readonly [number, number, number, number],
): THREE.DataTexture {
  const data = new Uint8Array(width * height * 4);
  for (let y = 0; y < height; y += 1) {
    for (let x = 0; x < width; x += 1) {
      const [r, g, b, a] = fillPixel(x, y, width, height);
      const idx = (y * width + x) * 4;
      data[idx] = Math.max(0, Math.min(255, Math.round(r)));
      data[idx + 1] = Math.max(0, Math.min(255, Math.round(g)));
      data[idx + 2] = Math.max(0, Math.min(255, Math.round(b)));
      data[idx + 3] = Math.max(0, Math.min(255, Math.round(a)));
    }
  }
  const tex = new THREE.DataTexture(data, width, height, THREE.RGBAFormat);
  tex.name = name;
  tex.colorSpace = colorSpace;
  tex.wrapS = THREE.RepeatWrapping;
  tex.wrapT = THREE.RepeatWrapping;
  applyTextureAnisotropy(tex, tier, { ensureTrilinearMipmaps: true });
  return tex;
}

function createShibuyaSignAtlasTexture(): THREE.Texture {
  const cols = 4;
  const rows = 2;
  const cellW = 256;
  const cellH = 128;
  const hiRes = createHiResCanvas2D(cols * cellW, rows * cellH, 1);
  if (!hiRes) {
    return createFallbackDataTexture(
      64,
      32,
      "J3ShibuyaGroundSignAtlas",
      THREE.SRGBColorSpace,
      "signage",
      (x, y) => {
        const cell = Math.floor(x / 16) + Math.floor(y / 16) * 4;
        const r = 140 + ((cell * 37) % 90);
        const g = 70 + ((cell * 53) % 120);
        const b = 60 + ((cell * 71) % 130);
        return [r, g, b, 255];
      },
    );
  }

  const { canvas, ctx } = hiRes;
  for (let i = 0; i < SHIBUYA_GROUND_SIGN_DEFS.length; i += 1) {
    const def = SHIBUYA_GROUND_SIGN_DEFS[i]!;
    const col = i % cols;
    const row = Math.floor(i / cols);
    const ox = col * cellW;
    const oy = row * cellH;

    // 外枠アルミケース
    ctx.fillStyle = "#18181b";
    ctx.fillRect(ox, oy, cellW, cellH);

    // 内照パネルグラデーション
    const pad = 6;
    const px = ox + pad;
    const py = oy + pad;
    const pw = cellW - pad * 2;
    const ph = cellH - pad * 2;
    const grad = ctx.createLinearGradient(px, py, px, py + ph);
    grad.addColorStop(0, def.bgTop);
    grad.addColorStop(1, def.bgBottom);
    ctx.fillStyle = grad;
    ctx.fillRect(px, py, pw, ph);

    // 上部アクセント帯
    ctx.fillStyle = def.accent;
    ctx.fillRect(px, py, pw, 12);

    // メイン日本語タイトル
    ctx.fillStyle = def.fg;
    ctx.textAlign = "center";
    ctx.textBaseline = "middle";
    ctx.font = `900 32px ${SHARP_JP_FONT_FAMILY}`;
    ctx.fillText(def.titleJa, ox + cellW * 0.5, py + 52, pw - 16);

    // 下部英語サブ表記
    ctx.fillStyle = def.accent;
    ctx.font = `800 16px ${SHARP_JP_FONT_FAMILY}`;
    ctx.fillText(def.subtitleEn, ox + cellW * 0.5, py + 92, pw - 16);

    // 縁取りハイライト
    ctx.strokeStyle = "rgba(255, 255, 255, 0.22)";
    ctx.lineWidth = 2;
    ctx.strokeRect(px + 1, py + 1, pw - 2, ph - 2);
  }

  const tex = configureSharpTexture(new THREE.CanvasTexture(canvas), {
    tier: "signage",
    srgb: true,
  });
  tex.name = "J3ShibuyaGroundSignAtlas";
  tex.wrapS = THREE.ClampToEdgeWrapping;
  tex.wrapT = THREE.ClampToEdgeWrapping;
  return tex;
}

function createMarunouchiPlaqueAtlasTexture(): THREE.Texture {
  const cols = 2;
  const rows = 2;
  const cellW = 256;
  const cellH = 128;
  const hiRes = createHiResCanvas2D(cols * cellW, rows * cellH, 1);
  if (!hiRes) {
    return createFallbackDataTexture(
      32,
      16,
      "J3MarunouchiPlaqueAtlas",
      THREE.SRGBColorSpace,
      "signage",
      (_x, y) => {
        const isBorder = y === 0 || y === 15;
        return isBorder ? [168, 148, 112, 255] : [36, 35, 34, 255];
      },
    );
  }

  const { canvas, ctx } = hiRes;
  for (let i = 0; i < MARUNOUCHI_PLAQUE_DEFS.length; i += 1) {
    const def = MARUNOUCHI_PLAQUE_DEFS[i]!;
    const col = i % cols;
    const row = Math.floor(i / cols);
    const ox = col * cellW;
    const oy = row * cellH;

    // 黒御影石＆ヘアラインブロンズ下地
    const grad = ctx.createLinearGradient(ox, oy, ox, oy + cellH);
    grad.addColorStop(0, "#292623");
    grad.addColorStop(1, "#181614");
    ctx.fillStyle = grad;
    ctx.fillRect(ox, oy, cellW, cellH);

    // 格式ある真鍮ヘアライン枠
    ctx.strokeStyle = "#b59d72";
    ctx.lineWidth = 4;
    ctx.strokeRect(ox + 10, oy + 10, cellW - 20, cellH - 20);

    ctx.fillStyle = "#e6d5b2";
    ctx.textAlign = "center";
    ctx.textBaseline = "middle";
    ctx.font = `700 18px ${SHARP_JP_FONT_FAMILY}`;
    ctx.fillText(def.titleEn, ox + cellW * 0.5, oy + 48, cellW - 36);

    ctx.fillStyle = "#c7bba6";
    ctx.font = `500 14px ${SHARP_JP_FONT_FAMILY}`;
    ctx.fillText(def.titleJa, ox + cellW * 0.5, oy + 82, cellW - 36);
  }

  const tex = configureSharpTexture(new THREE.CanvasTexture(canvas), {
    tier: "signage",
    srgb: true,
  });
  tex.name = "J3MarunouchiPlaqueAtlas";
  tex.wrapS = THREE.ClampToEdgeWrapping;
  tex.wrapT = THREE.ClampToEdgeWrapping;
  return tex;
}

function createShutterTextures(): { albedo: THREE.Texture; bump: THREE.Texture } {
  const size = 256;
  const hiRes = createHiResCanvas2D(size, size, 1);
  if (!hiRes) {
    const albedo = createFallbackDataTexture(
      32,
      32,
      "J3RollerShutterAlbedo",
      THREE.SRGBColorSpace,
      "building",
      (_x, y, _w, h) => {
        const slat = y % 3 === 0 ? 112 : 162;
        const lowerGrime = y > h * 0.72 ? 0.84 : 1.0;
        const v = slat * lowerGrime;
        return [v, v + 2, v + 5, 255];
      },
    );
    const bump = createFallbackDataTexture(
      32,
      32,
      "J3RollerShutterBump",
      THREE.NoColorSpace,
      "building",
      (_x, y) => {
        const v = y % 3 === 0 ? 48 : 210;
        return [v, v, v, 255];
      },
    );
    return { albedo, bump };
  }

  const { canvas, ctx } = hiRes;
  // 塗装鋼板ベース
  ctx.fillStyle = "#9da4ac";
  ctx.fillRect(0, 0, size, size);

  const slatPitch = 10;
  for (let y = 0; y < size; y += slatPitch) {
    const grad = ctx.createLinearGradient(0, y, 0, y + slatPitch);
    grad.addColorStop(0.0, "#6b7280");
    grad.addColorStop(0.22, "#bcc3cb");
    grad.addColorStop(0.78, "#949ca6");
    grad.addColorStop(1.0, "#4b5563");
    ctx.fillStyle = grad;
    ctx.fillRect(0, y, size, slatPitch);
  }

  // 左右ガイドレールと下端水切り座板・鍵穴
  ctx.fillStyle = "#4b5563";
  ctx.fillRect(0, 0, 12, size);
  ctx.fillRect(size - 12, 0, 12, size);
  ctx.fillStyle = "#374151";
  ctx.fillRect(0, size - 16, size, 16);
  ctx.fillStyle = "#1f2937";
  ctx.fillRect(size * 0.5 - 10, size - 68, 20, 12);

  // 下層跳ね水汚れグラデーション
  const grimeGrad = ctx.createLinearGradient(0, size * 0.55, 0, size);
  grimeGrad.addColorStop(0, "rgba(28, 30, 34, 0.0)");
  grimeGrad.addColorStop(1, "rgba(28, 30, 34, 0.28)");
  ctx.fillStyle = grimeGrad;
  ctx.fillRect(0, size * 0.55, size, size * 0.45);

  const albedo = configureSharpTexture(new THREE.CanvasTexture(canvas), {
    tier: "building",
    srgb: true,
  });
  albedo.name = "J3RollerShutterAlbedo";
  albedo.wrapS = THREE.ClampToEdgeWrapping;
  albedo.wrapT = THREE.ClampToEdgeWrapping;

  const bump = createFallbackDataTexture(
    64,
    64,
    "J3RollerShutterBump",
    THREE.NoColorSpace,
    "building",
    (_x, y) => {
      const mod = y % 4;
      const v = mod === 0 ? 40 : mod === 1 ? 220 : 170;
      return [v, v, v, 255];
    },
  );
  return { albedo, bump };
}

function createStonePilasterTexture(): THREE.Texture {
  const size = 256;
  const hiRes = createHiResCanvas2D(size, size, 1);
  if (!hiRes) {
    return createFallbackDataTexture(
      32,
      32,
      "J3MarunouchiStonePilaster",
      THREE.SRGBColorSpace,
      "building",
      (x, y) => {
        const isJoint = y % 8 === 0 || (x === 0 && Math.floor(y / 8) % 2 === 0);
        const speckle = ((x * 73 + y * 139) % 19) - 9;
        const base = isJoint ? 128 : 196 + speckle;
        return [base, base - 4, base - 10, 255];
      },
    );
  }

  const { canvas, ctx } = hiRes;
  ctx.fillStyle = "#cfc8bc";
  ctx.fillRect(0, 0, size, size);

  // 御影石・ライムストーン切石ブロックと横目地
  const courseH = 42;
  for (let row = 0; row < Math.ceil(size / courseH); row += 1) {
    const y = row * courseH;
    const toneShift = ((row * 37) % 14) - 7;
    const r = 204 + toneShift;
    const g = 197 + toneShift;
    const b = 185 + toneShift;
    ctx.fillStyle = `rgb(${r},${g},${b})`;
    ctx.fillRect(0, y, size, courseH - 2);

    ctx.fillStyle = "#8f887d";
    ctx.fillRect(0, y + courseH - 2, size, 2);

    // 縦目地（千鳥）
    const jointX = row % 2 === 0 ? size * 0.5 : size * 0.25;
    ctx.fillRect(jointX, y, 2, courseH);
  }

  // 微細花崗岩結晶粒
  let s = 13579;
  for (let i = 0; i < 1600; i += 1) {
    s = (s * 1664525 + 1013904223) >>> 0;
    const px = s % size;
    s = (s * 1664525 + 1013904223) >>> 0;
    const py = s % size;
    ctx.fillStyle = i % 3 === 0 ? "rgba(55,52,48,0.16)" : "rgba(255,252,245,0.14)";
    ctx.fillRect(px, py, 2, 2);
  }

  const tex = configureSharpTexture(new THREE.CanvasTexture(canvas), {
    tier: "building",
    srgb: true,
    wrapRepeat: true,
  });
  tex.name = "J3MarunouchiStonePilaster";
  return tex;
}

function createAwningFabricTexture(): THREE.Texture {
  const size = 128;
  const hiRes = createHiResCanvas2D(size, size, 1);
  if (!hiRes) {
    return createFallbackDataTexture(
      16,
      16,
      "J3AwningFabricAlbedo",
      THREE.SRGBColorSpace,
      "building",
      (x) => {
        const stripe = x % 4 < 2 ? 235 : 204;
        return [stripe, stripe, stripe, 255];
      },
    );
  }
  const { canvas, ctx } = hiRes;
  // ニュートラル明度キャンバス生地（InstancedMesh の instanceColor を乗算して多彩な庇色を作る）
  const stripeW = 16;
  for (let x = 0; x < size; x += stripeW) {
    const isLight = (x / stripeW) % 2 === 0;
    ctx.fillStyle = isLight ? "#f1f3f5" : "#cfd5dc";
    ctx.fillRect(x, 0, stripeW, size);
  }
  ctx.fillStyle = "rgba(0,0,0,0.08)";
  for (let y = 0; y < size; y += 4) {
    ctx.fillRect(0, y, size, 1);
  }
  const tex = configureSharpTexture(new THREE.CanvasTexture(canvas), {
    tier: "building",
    srgb: true,
    wrapRepeat: true,
  });
  tex.name = "J3AwningFabricAlbedo";
  return tex;
}

let cachedBundle: JapaneseFacadeTextureBundle | null = null;

/**
 * 共有 J3 ファサード／1F プロシージャルテクスチャバンドルを取得する（シングルトンキャッシュ）。
 */
export function getSharedJapaneseFacadeTextures(): JapaneseFacadeTextureBundle {
  if (cachedBundle !== null) {
    return cachedBundle;
  }
  const shutter = createShutterTextures();
  cachedBundle = {
    shibuyaSignAtlas: createShibuyaSignAtlasTexture(),
    marunouchiPlaqueAtlas: createMarunouchiPlaqueAtlasTexture(),
    shutterAlbedo: shutter.albedo,
    shutterBump: shutter.bump,
    stonePilasterAlbedo: createStonePilasterTexture(),
    awningFabricAlbedo: createAwningFabricTexture(),
  };
  return cachedBundle;
}

/**
 * 共有 J3 テクスチャを GPU メモリから安全に解放する。
 */
export function disposeSharedJapaneseFacadeTextures(): void {
  if (cachedBundle === null) {
    return;
  }
  cachedBundle.shibuyaSignAtlas.dispose();
  cachedBundle.marunouchiPlaqueAtlas.dispose();
  cachedBundle.shutterAlbedo.dispose();
  cachedBundle.shutterBump.dispose();
  cachedBundle.stonePilasterAlbedo.dispose();
  cachedBundle.awningFabricAlbedo.dispose();
  cachedBundle = null;
}
