import * as THREE from "three";
import {
  configureSharpTexture,
  createHiResCanvas2D,
  SHARP_JP_FONT_FAMILY,
} from "./canvasTextureUtils";
import { applyTextureAnisotropy, type TextureAnisotropyTier } from "./textureAnisotropy";

/**
 * 日本の街並み J4「街路プロップ密度と屋上」用プロシージャル高精細 2D アトラステクスチャ群。
 *
 * 外部アセットを追加せず、ブラウザでは 2x スーパーサンプリング Canvas2D、
 * Node / 単体テスト環境では決定論的 DataTexture フォールバックで共有キャッシュ生成する。
 * - 日本の飲料自動販売機 2×2 発光ディスプレイアトラス（4バリエーション）
 * - 日本の道路標識 4×2 透過切り抜き JIS アトラス（8バリエーション）
 * - 日本のバス停 2×2 電照時刻表・路線図アトラス（都営・東急・ハチ公・丸の内シャトル 4種）
 */

export interface JapaneseStreetPropTextureBundle {
  readonly vendingDisplayAtlas: THREE.Texture;
  readonly roadSignAtlas: THREE.Texture;
  readonly busStopPanelAtlas: THREE.Texture;
}

export interface VendingMachineVariantDef {
  readonly id: "vending_red" | "vending_blue" | "vending_white_tea" | "vending_navy_coffee";
  readonly bodyHex: number;
  readonly headerBg: string;
  readonly headerFg: string;
  readonly headerTitle: string;
  readonly headerSub: string;
  readonly rowCanPalette: ReadonlyArray<string>;
  readonly accentBand: string;
}

export const VENDING_MACHINE_VARIANT_DEFS: ReadonlyArray<VendingMachineVariantDef> = [
  {
    id: "vending_red",
    bodyHex: 0xc81e1e,
    headerBg: "#b91c1c",
    headerFg: "#ffffff",
    headerTitle: "DRINK",
    headerSub: "COLD & HOT",
    rowCanPalette: ["#dc2626", "#f59e0b", "#2563eb", "#16a34a", "#f8fafc", "#ea580c"],
    accentBand: "#ef4444",
  },
  {
    id: "vending_blue",
    bodyHex: 0x1d4ed8,
    headerBg: "#1e40af",
    headerFg: "#ffffff",
    headerTitle: "天然水・飲料",
    headerSub: "REFRESH",
    rowCanPalette: ["#0284c7", "#38bdf8", "#f8fafc", "#15803d", "#facc15", "#0ea5e9"],
    accentBand: "#38bdf8",
  },
  {
    id: "vending_white_tea",
    bodyHex: 0xe7ece6,
    headerBg: "#166534",
    headerFg: "#f0fdf4",
    headerTitle: "緑茶・珈琲",
    headerSub: "JAPAN TEA",
    rowCanPalette: ["#15803d", "#65a30d", "#eab308", "#78350f", "#f8fafc", "#0f766e"],
    accentBand: "#22c55e",
  },
  {
    id: "vending_navy_coffee",
    bodyHex: 0x1e293b,
    headerBg: "#0f172a",
    headerFg: "#fde68a",
    headerTitle: "挽きたて珈琲",
    headerSub: "CRAFT COFFEE",
    rowCanPalette: ["#78350f", "#d97706", "#1e293b", "#f8fafc", "#2563eb", "#b45309"],
    accentBand: "#f59e0b",
  },
];

export interface RoadSignAtlasVariantDef {
  readonly id:
    | "speed_40"
    | "speed_50"
    | "no_parking"
    | "no_stopping"
    | "crosswalk_407a"
    | "stop_330"
    | "one_way_326a"
    | "no_uturn_313";
  readonly code: string;
  readonly labelJa: string;
  readonly shape: "circle" | "pentagon" | "inverted-triangle" | "rectangle";
}

export const ROAD_SIGN_ATLAS_DEFS: ReadonlyArray<RoadSignAtlasVariantDef> = [
  { id: "speed_40", code: "323-40", labelJa: "最高速度40", shape: "circle" },
  { id: "speed_50", code: "323-50", labelJa: "最高速度50", shape: "circle" },
  { id: "no_parking", code: "316", labelJa: "駐車禁止", shape: "circle" },
  { id: "no_stopping", code: "315", labelJa: "駐停車禁止", shape: "circle" },
  { id: "crosswalk_407a", code: "407-A", labelJa: "横断歩道", shape: "pentagon" },
  { id: "stop_330", code: "330", labelJa: "一時停止", shape: "inverted-triangle" },
  { id: "one_way_326a", code: "326-A", labelJa: "一方通行", shape: "rectangle" },
  { id: "no_uturn_313", code: "313", labelJa: "転回禁止", shape: "circle" },
];

export interface BusStopPanelVariantDef {
  readonly id: "toei_bus" | "tokyu_bus" | "hachiko_bus" | "marunouchi_shuttle";
  readonly headerBg: string;
  readonly accent: string;
  readonly brandJa: string;
  readonly brandEn: string;
  readonly routeBadge: string;
  readonly destJa: string;
}

export const BUS_STOP_PANEL_DEFS: ReadonlyArray<BusStopPanelVariantDef> = [
  {
    id: "toei_bus",
    headerBg: "#15803d",
    accent: "#4ade80",
    brandJa: "都営バス",
    brandEn: "TOEI BUS",
    routeBadge: "東43・都05",
    destJa: "東京駅丸の内・銀座・晴海方面",
  },
  {
    id: "tokyu_bus",
    headerBg: "#b91c1c",
    accent: "#f87171",
    brandJa: "東急バス",
    brandEn: "TOKYU BUS",
    routeBadge: "渋11・渋24",
    destJa: "渋谷駅・道玄坂・三軒茶屋方面",
  },
  {
    id: "hachiko_bus",
    headerBg: "#ea580c",
    accent: "#fdba74",
    brandJa: "ハチ公バス",
    brandEn: "SHIBUYA COMMUNITY",
    routeBadge: "夕やけこやけ",
    destJa: "渋谷駅ハチ公口・原宿・代々木",
  },
  {
    id: "marunouchi_shuttle",
    headerBg: "#1e3a5f",
    accent: "#93c5fd",
    brandJa: "丸の内シャトル",
    brandEn: "MARUNOUCHI SHUTTLE",
    routeBadge: "無料巡回",
    destJa: "新丸ビル・大手町・有楽町循環",
  },
];

let cachedStreetPropTextures: JapaneseStreetPropTextureBundle | null = null;

function createFallbackDataTexture(
  width: number,
  height: number,
  tier: TextureAnisotropyTier,
  rgbaFiller: (x: number, y: number) => readonly [number, number, number, number],
): THREE.DataTexture {
  const data = new Uint8Array(width * height * 4);
  for (let y = 0; y < height; y += 1) {
    for (let x = 0; x < width; x += 1) {
      const [r, g, b, a] = rgbaFiller(x, y);
      const idx = (y * width + x) * 4;
      data[idx] = r;
      data[idx + 1] = g;
      data[idx + 2] = b;
      data[idx + 3] = a;
    }
  }
  const tex = new THREE.DataTexture(data, width, height, THREE.RGBAFormat);
  tex.colorSpace = THREE.SRGBColorSpace;
  tex.wrapS = THREE.ClampToEdgeWrapping;
  tex.wrapT = THREE.ClampToEdgeWrapping;
  applyTextureAnisotropy(tex, tier, { ensureTrilinearMipmaps: true });
  tex.needsUpdate = true;
  return tex;
}

/**
 * 日本の自動販売機 2×2 発光ディスプレイアトラスを生成する。
 * 上段3列の飲料ボトル・缶サンプル陳列、「つめた〜い(青) / あったか〜い(赤)」温度帯、
 * 押しボタン列、デジタル価格・釣銭口、下部大型取り出し口を描画する。
 */
function createVendingDisplayAtlasTexture(): THREE.Texture {
  const cols = 2;
  const rows = 2;
  const cellW = 384;
  const cellH = 640;
  const hiRes = createHiResCanvas2D(cols * cellW, rows * cellH, 1);
  if (!hiRes) {
    return createFallbackDataTexture(8, 8, "signage", (x, y) => {
      const isRight = x >= 4;
      const isBottom = y >= 4;
      if (!isRight && !isBottom) return [215, 42, 42, 255];
      if (isRight && !isBottom) return [36, 98, 212, 255];
      if (!isRight && isBottom) return [230, 238, 228, 255];
      return [38, 52, 74, 255];
    });
  }

  const { canvas, ctx } = hiRes;
  for (let i = 0; i < VENDING_MACHINE_VARIANT_DEFS.length; i += 1) {
    const def = VENDING_MACHINE_VARIANT_DEFS[i]!;
    const col = i % cols;
    const row = Math.floor(i / cols);
    const ox = col * cellW;
    const oy = row * cellH;

    // 外装ベースパネル
    ctx.fillStyle = def.headerBg;
    ctx.fillRect(ox, oy, cellW, cellH);

    // 上部ブランドヘッダー
    ctx.fillStyle = def.headerBg;
    ctx.fillRect(ox + 10, oy + 10, cellW - 20, 62);
    ctx.fillStyle = def.headerFg;
    ctx.textAlign = "center";
    ctx.textBaseline = "middle";
    ctx.font = `900 32px ${SHARP_JP_FONT_FAMILY}`;
    ctx.fillText(def.headerTitle, ox + cellW * 0.5, oy + 36);
    ctx.font = `700 14px ${SHARP_JP_FONT_FAMILY}`;
    ctx.fillText(def.headerSub, ox + cellW * 0.5, oy + 62);

    // 発光ショーケース枠（3段商品ディスプレイ）
    const winX = ox + 16;
    const winY = oy + 78;
    const winW = cellW - 32;
    const winH = 312;
    const showcaseGrad = ctx.createLinearGradient(winX, winY, winX, winY + winH);
    showcaseGrad.addColorStop(0, "#ffffff");
    showcaseGrad.addColorStop(0.55, "#f1f5f9");
    showcaseGrad.addColorStop(1, "#e2e8f0");
    ctx.fillStyle = showcaseGrad;
    ctx.fillRect(winX, winY, winW, winH);

    const rowH = winH / 3;
    const bottlesPerRow = 7;
    const slotW = (winW - 16) / bottlesPerRow;
    for (let r = 0; r < 3; r += 1) {
      const shelfTop = winY + r * rowH;
      const shelfBottom = shelfTop + rowH;

      // 商品ボトル・缶シルエット
      for (let b = 0; b < bottlesPerRow; b += 1) {
        const bx = winX + 8 + b * slotW + slotW * 0.16;
        const bw = slotW * 0.68;
        const isTallBottle = r === 0 || (r === 1 && b % 2 === 0);
        const bh = isTallBottle ? rowH * 0.56 : rowH * 0.42;
        const by = shelfBottom - 26 - bh;
        const canColor = def.rowCanPalette[(r * 3 + b) % def.rowCanPalette.length]!;

        ctx.fillStyle = canColor;
        ctx.fillRect(bx, by, bw, bh);
        // ボトルキャップまたはプルタブ天面
        ctx.fillStyle = isTallBottle ? "#f8fafc" : "#cbd5e1";
        ctx.fillRect(bx + bw * 0.24, by - 6, bw * 0.52, 6);
        // 商品ラベル帯
        ctx.fillStyle = "rgba(255, 255, 255, 0.78)";
        ctx.fillRect(bx + 2, by + bh * 0.34, bw - 4, bh * 0.28);
      }

      // 温度表示帯（つめた〜い青 / あったか〜い赤）＋選択ボタン
      const isHotRow = r === 2;
      const stripY = shelfBottom - 24;
      ctx.fillStyle = "#cbd5e1";
      ctx.fillRect(winX + 4, stripY - 2, winW - 8, 22);
      for (let b = 0; b < bottlesPerRow; b += 1) {
        const isWarmSlot = isHotRow && b >= 3;
        const sx = winX + 8 + b * slotW + 2;
        const sw = slotW - 4;
        ctx.fillStyle = isWarmSlot ? "#dc2626" : "#0284c7";
        ctx.fillRect(sx, stripY, sw, 9);
        // 発光押しボタン
        ctx.fillStyle = "#fef9c3";
        ctx.fillRect(sx + sw * 0.2, stripY + 11, sw * 0.6, 8);
      }
    }

    // 中段：硬貨・紙幣投入口・デジタル表示・IC カードリーダー
    const midY = winY + winH + 12;
    ctx.fillStyle = "#1e293b";
    ctx.fillRect(ox + 16, midY, cellW - 32, 92);

    // 左側キャンペーンパネル（淡い内照）
    ctx.fillStyle = def.accentBand;
    ctx.fillRect(ox + 26, midY + 10, 174, 72);
    ctx.fillStyle = "#ffffff";
    ctx.font = `800 22px ${SHARP_JP_FONT_FAMILY}`;
    ctx.fillText("IC / CASH", ox + 113, midY + 34);
    ctx.font = `700 16px ${SHARP_JP_FONT_FAMILY}`;
    ctx.fillText("130円〜160円", ox + 113, midY + 62);

    // 右側コイン・紙幣ユニット＋LED価格表示
    ctx.fillStyle = "#0f172a";
    ctx.fillRect(ox + 214, midY + 10, 144, 72);
    ctx.fillStyle = "#ef4444";
    ctx.font = "bold 20px monospace";
    ctx.fillText("150", ox + 264, midY + 28);
    // 紙幣口
    ctx.fillStyle = "#22c55e";
    ctx.fillRect(ox + 226, midY + 48, 56, 8);
    // コイン口
    ctx.fillStyle = "#94a3b8";
    ctx.beginPath();
    ctx.arc(ox + 324, midY + 46, 12, 0, Math.PI * 2);
    ctx.fill();

    // 下段：大型飲料取り出し口（透明フラップ＋内部暗がり）
    const chuteY = midY + 104;
    ctx.fillStyle = "#0f172a";
    ctx.fillRect(ox + 26, chuteY, cellW - 52, 108);
    ctx.strokeStyle = "#64748b";
    ctx.lineWidth = 4;
    ctx.strokeRect(ox + 26, chuteY, cellW - 52, 108);
    ctx.fillStyle = "rgba(148, 163, 184, 0.22)";
    ctx.fillRect(ox + 34, chuteY + 10, cellW - 68, 42);

    // 外枠ベゼル
    ctx.strokeStyle = "rgba(255, 255, 255, 0.25)";
    ctx.lineWidth = 3;
    ctx.strokeRect(ox + 4, oy + 4, cellW - 8, cellH - 8);
  }

  return configureSharpTexture(new THREE.CanvasTexture(canvas), {
    tier: "signage",
    srgb: true,
  });
}

/**
 * 日本の道路標識 4×2 透過切り抜き JIS アトラスを生成する。
 * 背景を alpha=0 にして円形・五角形・逆三角形・横長矩形の正確なシルエットを 1 ドローコールで表現する。
 */
function createRoadSignAtlasTexture(): THREE.Texture {
  const cols = 4;
  const rows = 2;
  const cellSize = 256;
  const hiRes = createHiResCanvas2D(cols * cellSize, rows * cellSize, 2);
  if (!hiRes) {
    return createFallbackDataTexture(16, 8, "signage", () => [240, 240, 240, 255]);
  }

  const { canvas, ctx } = hiRes;
  ctx.clearRect(0, 0, cols * cellSize, rows * cellSize);

  const drawRegulatoryCircle = (cx: number, cy: number, r: number, fill: string): void => {
    ctx.beginPath();
    ctx.arc(cx, cy, r, 0, Math.PI * 2);
    ctx.fillStyle = "#ffffff";
    ctx.fill();
    ctx.beginPath();
    ctx.arc(cx, cy, r - 6, 0, Math.PI * 2);
    ctx.fillStyle = "#dc2626";
    ctx.fill();
    ctx.beginPath();
    ctx.arc(cx, cy, r - 28, 0, Math.PI * 2);
    ctx.fillStyle = fill;
    ctx.fill();
  };

  for (let i = 0; i < ROAD_SIGN_ATLAS_DEFS.length; i += 1) {
    const def = ROAD_SIGN_ATLAS_DEFS[i]!;
    const col = i % cols;
    const row = Math.floor(i / cols);
    const ox = col * cellSize;
    const oy = row * cellSize;
    const cx = ox + cellSize * 0.5;
    const cy = oy + cellSize * 0.5;
    const r = 108;

    if (def.id === "speed_40" || def.id === "speed_50") {
      drawRegulatoryCircle(cx, cy, r, "#ffffff");
      ctx.fillStyle = "#0052ac";
      ctx.font = `900 108px ${SHARP_JP_FONT_FAMILY}`;
      ctx.textAlign = "center";
      ctx.textBaseline = "middle";
      ctx.fillText(def.id === "speed_40" ? "40" : "50", cx, cy + 4);
    } else if (def.id === "no_parking" || def.id === "no_stopping") {
      drawRegulatoryCircle(cx, cy, r, "#0052ac");
      ctx.strokeStyle = "#dc2626";
      ctx.lineWidth = 22;
      ctx.beginPath();
      ctx.moveTo(cx - 58, cy - 58);
      ctx.lineTo(cx + 58, cy + 58);
      ctx.stroke();
      if (def.id === "no_stopping") {
        ctx.beginPath();
        ctx.moveTo(cx + 58, cy - 58);
        ctx.lineTo(cx - 58, cy + 58);
        ctx.stroke();
      }
    } else if (def.id === "crosswalk_407a") {
      // 407-A 青五角形（ホームベース上向き）
      ctx.beginPath();
      ctx.moveTo(cx, oy + 18);
      ctx.lineTo(ox + cellSize - 24, oy + 82);
      ctx.lineTo(ox + cellSize - 24, oy + cellSize - 22);
      ctx.lineTo(ox + 24, oy + cellSize - 22);
      ctx.lineTo(ox + 24, oy + 82);
      ctx.closePath();
      ctx.fillStyle = "#ffffff";
      ctx.fill();
      ctx.lineWidth = 10;
      ctx.strokeStyle = "#0052ac";
      ctx.stroke();

      ctx.beginPath();
      ctx.moveTo(cx, oy + 32);
      ctx.lineTo(ox + cellSize - 36, oy + 90);
      ctx.lineTo(ox + cellSize - 36, oy + cellSize - 34);
      ctx.lineTo(ox + 36, oy + cellSize - 34);
      ctx.lineTo(ox + 36, oy + 90);
      ctx.closePath();
      ctx.fillStyle = "#0052ac";
      ctx.fill();

      // 歩行者シルエット＋横断歩道ストライプ
      ctx.fillStyle = "#ffffff";
      ctx.beginPath();
      ctx.arc(cx - 4, oy + 98, 15, 0, Math.PI * 2);
      ctx.fill();
      ctx.fillRect(cx - 12, oy + 116, 18, 42);
      for (let s = 0; s < 4; s += 1) {
        ctx.fillRect(ox + 54 + s * 40, oy + 178, 24, 18);
      }
    } else if (def.id === "stop_330") {
      // 330 赤逆三角形「止まれ STOP」
      ctx.beginPath();
      ctx.moveTo(ox + 18, oy + 26);
      ctx.lineTo(ox + cellSize - 18, oy + 26);
      ctx.lineTo(cx, oy + cellSize - 18);
      ctx.closePath();
      ctx.fillStyle = "#ffffff";
      ctx.fill();

      ctx.beginPath();
      ctx.moveTo(ox + 30, oy + 34);
      ctx.lineTo(ox + cellSize - 30, oy + 34);
      ctx.lineTo(cx, oy + cellSize - 32);
      ctx.closePath();
      ctx.fillStyle = "#dc2626";
      ctx.fill();

      ctx.fillStyle = "#ffffff";
      ctx.textAlign = "center";
      ctx.textBaseline = "middle";
      ctx.font = `900 44px ${SHARP_JP_FONT_FAMILY}`;
      ctx.fillText("止まれ", cx, oy + 92);
      ctx.font = `800 28px ${SHARP_JP_FONT_FAMILY}`;
      ctx.fillText("STOP", cx, oy + 136);
    } else if (def.id === "one_way_326a") {
      // 326-A 青横長一方通行矢印
      ctx.fillStyle = "#ffffff";
      ctx.fillRect(ox + 14, oy + 62, cellSize - 28, 132);
      ctx.fillStyle = "#0052ac";
      ctx.fillRect(ox + 22, oy + 70, cellSize - 44, 116);
      ctx.fillStyle = "#ffffff";
      ctx.fillRect(ox + 48, oy + 112, 108, 32);
      ctx.beginPath();
      ctx.moveTo(ox + 210, cy);
      ctx.lineTo(ox + 146, oy + 86);
      ctx.lineTo(ox + 146, oy + 170);
      ctx.closePath();
      ctx.fill();
    } else {
      // 313 転回禁止
      drawRegulatoryCircle(cx, cy, r, "#ffffff");
      ctx.strokeStyle = "#0052ac";
      ctx.lineWidth = 18;
      ctx.beginPath();
      ctx.arc(cx, cy - 8, 32, Math.PI, 0, false);
      ctx.stroke();
      ctx.beginPath();
      ctx.moveTo(cx - 32, cy - 8);
      ctx.lineTo(cx - 32, cy + 48);
      ctx.moveTo(cx + 32, cy - 8);
      ctx.lineTo(cx + 32, cy + 32);
      ctx.stroke();
      // 禁止斜線
      ctx.strokeStyle = "#dc2626";
      ctx.lineWidth = 20;
      ctx.beginPath();
      ctx.moveTo(cx - 56, cy - 56);
      ctx.lineTo(cx + 56, cy + 56);
      ctx.stroke();
    }
  }

  return configureSharpTexture(new THREE.CanvasTexture(canvas), {
    tier: "signage",
    srgb: true,
  });
}

/**
 * 日本のバス停 2×2 電照時刻表・路線図アトラスを生成する（都営・東急・ハチ公バス・丸の内シャトル）。
 */
function createBusStopPanelAtlasTexture(): THREE.Texture {
  const cols = 2;
  const rows = 2;
  const cellW = 384;
  const cellH = 512;
  const hiRes = createHiResCanvas2D(cols * cellW, rows * cellH, 1);
  if (!hiRes) {
    return createFallbackDataTexture(8, 8, "signage", (x, y) => {
      const isRight = x >= 4;
      const isBottom = y >= 4;
      if (!isRight && !isBottom) return [21, 128, 61, 255];
      if (isRight && !isBottom) return [185, 28, 28, 255];
      if (!isRight && isBottom) return [234, 88, 12, 255];
      return [30, 58, 95, 255];
    });
  }

  const { canvas, ctx } = hiRes;
  for (let i = 0; i < BUS_STOP_PANEL_DEFS.length; i += 1) {
    const def = BUS_STOP_PANEL_DEFS[i]!;
    const col = i % cols;
    const row = Math.floor(i / cols);
    const ox = col * cellW;
    const oy = row * cellH;

    // 外枠パネル
    ctx.fillStyle = "#f8fafc";
    ctx.fillRect(ox, oy, cellW, cellH);

    // 上部事業者ヘッダー帯
    ctx.fillStyle = def.headerBg;
    ctx.fillRect(ox + 12, oy + 12, cellW - 24, 96);
    ctx.fillStyle = "#ffffff";
    ctx.textAlign = "center";
    ctx.textBaseline = "middle";
    ctx.font = `900 40px ${SHARP_JP_FONT_FAMILY}`;
    ctx.fillText(def.brandJa, ox + cellW * 0.5, oy + 48);
    ctx.font = `700 18px ${SHARP_JP_FONT_FAMILY}`;
    ctx.fillText(def.brandEn, ox + cellW * 0.5, oy + 84);

    // 系統番号バッジ＋行先案内
    ctx.fillStyle = def.accent;
    ctx.fillRect(ox + 18, oy + 122, cellW - 36, 48);
    ctx.fillStyle = "#0f172a";
    ctx.font = `900 24px ${SHARP_JP_FONT_FAMILY}`;
    ctx.fillText(def.routeBadge, ox + cellW * 0.5, oy + 146);

    ctx.fillStyle = "#0f172a";
    ctx.font = `800 20px ${SHARP_JP_FONT_FAMILY}`;
    ctx.fillText(def.destJa, ox + cellW * 0.5, oy + 194, cellW - 36);

    // 路線図ライン（駅ノード付き）
    const routeY = oy + 244;
    ctx.strokeStyle = def.headerBg;
    ctx.lineWidth = 8;
    ctx.beginPath();
    ctx.moveTo(ox + 42, routeY);
    ctx.lineTo(ox + cellW - 42, routeY);
    ctx.stroke();
    for (let st = 0; st < 5; st += 1) {
      const sx = ox + 42 + ((cellW - 84) * st) / 4;
      ctx.fillStyle = st === 2 ? "#ef4444" : "#ffffff";
      ctx.beginPath();
      ctx.arc(sx, routeY, 10, 0, Math.PI * 2);
      ctx.fill();
      ctx.strokeStyle = def.headerBg;
      ctx.lineWidth = 3;
      ctx.stroke();
    }

    // 時刻表グリッド（平日・土曜・休日）
    const tableY = oy + 286;
    const tableH = 196;
    ctx.fillStyle = "#ffffff";
    ctx.fillRect(ox + 18, tableY, cellW - 36, tableH);
    ctx.strokeStyle = "#94a3b8";
    ctx.lineWidth = 2;
    ctx.strokeRect(ox + 18, tableY, cellW - 36, tableH);

    ctx.fillStyle = "#e2e8f0";
    ctx.fillRect(ox + 18, tableY, cellW - 36, 30);
    ctx.fillStyle = "#1e293b";
    ctx.font = `800 16px ${SHARP_JP_FONT_FAMILY}`;
    ctx.fillText("時刻表  TIMETABLE  (平日 / 土日祝)", ox + cellW * 0.5, tableY + 16);

    for (let r = 1; r <= 5; r += 1) {
      const ly = tableY + 30 + r * 32;
      ctx.strokeStyle = "#cbd5e1";
      ctx.beginPath();
      ctx.moveTo(ox + 18, ly);
      ctx.lineTo(ox + cellW - 18, ly);
      ctx.stroke();
      ctx.fillStyle = "#334155";
      ctx.font = "bold 14px monospace";
      const hour = 7 + r * 2;
      ctx.fillText(
        `${String(hour).padStart(2, "0")} | 04 15 27 38 49 56`,
        ox + cellW * 0.5,
        ly - 15,
      );
    }

    ctx.strokeStyle = def.headerBg;
    ctx.lineWidth = 5;
    ctx.strokeRect(ox + 4, oy + 4, cellW - 8, cellH - 8);
  }

  return configureSharpTexture(new THREE.CanvasTexture(canvas), {
    tier: "signage",
    srgb: true,
  });
}

/**
 * 街路プロップ用共有アトラステクスチャ群を遅延生成・キャッシュ取得する。
 */
export function getSharedJapaneseStreetPropTextures(): JapaneseStreetPropTextureBundle {
  if (cachedStreetPropTextures) {
    return cachedStreetPropTextures;
  }
  cachedStreetPropTextures = {
    vendingDisplayAtlas: createVendingDisplayAtlasTexture(),
    roadSignAtlas: createRoadSignAtlasTexture(),
    busStopPanelAtlas: createBusStopPanelAtlasTexture(),
  };
  return cachedStreetPropTextures;
}

/**
 * テスト等でのキャッシュリセット・解放用。
 */
export function disposeSharedJapaneseStreetPropTextures(): void {
  if (!cachedStreetPropTextures) {
    return;
  }
  cachedStreetPropTextures.vendingDisplayAtlas.dispose();
  cachedStreetPropTextures.roadSignAtlas.dispose();
  cachedStreetPropTextures.busStopPanelAtlas.dispose();
  cachedStreetPropTextures = null;
}
