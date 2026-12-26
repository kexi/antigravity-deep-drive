import * as THREE from "three";
import { configureSharpTexture, SHARP_JP_FONT_FAMILY } from "./canvasTextureUtils";
import { applyTextureAnisotropy } from "./textureAnisotropy";

/**
 * 鎌倉高校前1号踏切・日坂・国道134号・七里ヶ浜向けの
 * 決定論的 Canvas2D プロシージャル PBR テクスチャスイート。
 *
 * Why not 外部写真テクスチャ直貼りにしないか:
 * - 著作権・ライセンス・サブパス配信の懸念がなく、
 *   albedo / normal / roughness / metalness / AO が完全に位置同期した PBR マップを得られるため。
 * - Node / Vitest 環境でも安全にフラット PBR パラメータへフォールバックする。
 */

export interface EnoshimaPbrMaterialSpec {
  readonly colorHex: number;
  readonly roughness: number;
  readonly metalness: number;
  readonly bumpScale?: number;
  readonly normalScale?: number;
  readonly aoMapIntensity?: number;
  readonly map: THREE.CanvasTexture | null;
  readonly normalMap: THREE.CanvasTexture | null;
  readonly roughnessMap: THREE.CanvasTexture | null;
  readonly metalnessMap: THREE.CanvasTexture | null;
  readonly aoMap: THREE.CanvasTexture | null;
  readonly alphaMap?: THREE.CanvasTexture | null;
  readonly repeatX?: number;
  readonly repeatY?: number;
}

export interface EnoshimaTextureSuite {
  readonly isProcedural: boolean;
  readonly asphalt: EnoshimaPbrMaterialSpec;
  readonly retainingConcrete: EnoshimaPbrMaterialSpec;
  readonly stoneWall: EnoshimaPbrMaterialSpec;
  readonly brickWall: EnoshimaPbrMaterialSpec;
  readonly ballast: EnoshimaPbrMaterialSpec;
  readonly sleepers: EnoshimaPbrMaterialSpec;
  readonly railHead: EnoshimaPbrMaterialSpec;
  readonly railWeb: EnoshimaPbrMaterialSpec;
  readonly galvanizedMetal: EnoshimaPbrMaterialSpec;
  readonly beachSand: EnoshimaPbrMaterialSpec;
  readonly wetBeachSand: EnoshimaPbrMaterialSpec;
  readonly crossingDeck: EnoshimaPbrMaterialSpec;
  readonly cliffRock: EnoshimaPbrMaterialSpec;
  readonly coastalFoliage: EnoshimaPbrMaterialSpec;
  readonly weatheredWood: EnoshimaPbrMaterialSpec;
  readonly tactilePaving: EnoshimaPbrMaterialSpec;
  readonly decalTomare: EnoshimaPbrMaterialSpec;
  readonly decalStopLine: EnoshimaPbrMaterialSpec;
  readonly decalCrosswalk: EnoshimaPbrMaterialSpec;
  readonly decalOrangeCenter: EnoshimaPbrMaterialSpec;
  readonly decalSlopeArrow: EnoshimaPbrMaterialSpec;
  readonly nakamisePaving: EnoshimaPbrMaterialSpec;
  readonly chigogafuchiRock: EnoshimaPbrMaterialSpec;
  readonly bridgeTile: EnoshimaPbrMaterialSpec;
  readonly shrineSteps: EnoshimaPbrMaterialSpec;
  readonly harborConcrete: EnoshimaPbrMaterialSpec;
  readonly plazaGranite: EnoshimaPbrMaterialSpec;
  readonly dispose: () => void;
}

const DEFAULT_MAP_SIZE = 1024;
const NOISE_GRID_SIZE = 256;

function mulberry32(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = state;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function clampByte(value: number): number {
  if (value <= 0) {
    return 0;
  }
  if (value >= 255) {
    return 255;
  }
  return value | 0;
}

function smoothstep(edge0: number, edge1: number, x: number): number {
  const denom = edge1 - edge0;
  if (Math.abs(denom) < 1e-6) {
    return 0;
  }
  const t = Math.max(0, Math.min(1, (x - edge0) / denom));
  return t * t * (3 - 2 * t);
}

/**
 * 周期的 2D バリューノイズ格子（シームレスリピート保証）。
 */
class PeriodicNoise2D {
  private readonly grid: Float32Array;
  private readonly size: number;

  constructor(seed: number, size = NOISE_GRID_SIZE) {
    this.size = size;
    this.grid = new Float32Array(size * size);
    const rng = mulberry32(seed);
    for (let i = 0; i < this.grid.length; i += 1) {
      this.grid[i] = rng();
    }
  }

  public sample(u: number, v: number, freq: number): number {
    const s = this.size;
    const x = (((u * freq) % freq) + freq) % freq;
    const y = (((v * freq) % freq) + freq) % freq;
    const x0 = Math.floor(x) % s;
    const y0 = Math.floor(y) % s;
    const x1 = (x0 + 1) % s;
    const y1 = (y0 + 1) % s;
    const fx = x - Math.floor(x);
    const fy = y - Math.floor(y);
    const sx = fx * fx * (3 - 2 * fx);
    const sy = fy * fy * (3 - 2 * fy);
    const period = Math.min(s, Math.max(1, Math.round(freq)));
    const ix0 = x0 % period;
    const iy0 = y0 % period;
    const ix1 = (ix0 + 1) % period;
    const iy1 = (iy0 + 1) % period;

    const v00 = this.grid[(iy0 % s) * s + (ix0 % s)] ?? 0;
    const v10 = this.grid[(iy0 % s) * s + (ix1 % s)] ?? 0;
    const v01 = this.grid[(iy1 % s) * s + (ix0 % s)] ?? 0;
    const v11 = this.grid[(iy1 % s) * s + (ix1 % s)] ?? 0;
    const nx0 = v00 + (v10 - v00) * sx;
    const nx1 = v01 + (v11 - v01) * sx;
    void x1;
    void y1;
    return nx0 + (nx1 - nx0) * sy;
  }

  public fbm(u: number, v: number, baseFreq: number, octaves = 4): number {
    let sum = 0;
    let amp = 0.5;
    let norm = 0;
    let freq = baseFreq;
    for (let o = 0; o < octaves; o += 1) {
      sum += this.sample(u, v, freq) * amp;
      norm += amp;
      amp *= 0.5;
      freq *= 2;
    }
    return norm > 0 ? sum / norm : 0;
  }
}

function canUseCanvas(): boolean {
  return typeof document !== "undefined" && typeof document.createElement === "function";
}

function createCanvasPair(size: number): {
  canvas: HTMLCanvasElement;
  ctx: CanvasRenderingContext2D;
} | null {
  if (!canUseCanvas()) {
    return null;
  }
  const canvas = document.createElement("canvas");
  canvas.width = size;
  canvas.height = size;
  const ctx = canvas.getContext("2d");
  if (!ctx) {
    return null;
  }
  return { canvas, ctx };
}

function createCanvasRect(
  width: number,
  height: number,
): { canvas: HTMLCanvasElement; ctx: CanvasRenderingContext2D } | null {
  if (!canUseCanvas()) {
    return null;
  }
  const canvas = document.createElement("canvas");
  canvas.width = width;
  canvas.height = height;
  const ctx = canvas.getContext("2d");
  if (!ctx) {
    return null;
  }
  return { canvas, ctx };
}

function finalizeTexture(
  canvas: HTMLCanvasElement,
  srgb: boolean,
  repeat: boolean,
  owned: THREE.Texture[],
): THREE.CanvasTexture {
  const tex = new THREE.CanvasTexture(canvas);
  configureSharpTexture(tex, {
    srgb,
    wrapRepeat: repeat,
    tier: "ground",
  });
  if (!repeat) {
    tex.wrapS = THREE.ClampToEdgeWrapping;
    tex.wrapT = THREE.ClampToEdgeWrapping;
    tex.needsUpdate = true;
  }
  owned.push(tex);
  return tex;
}

/**
 * 輝度高さフィールド（0..1）からシームレスな Sobel タンジェント空間ノーマルマップを生成する。
 */
function buildNormalCanvasFromHeight(
  heightField: Float32Array,
  size: number,
  strength: number,
): HTMLCanvasElement | null {
  const pair = createCanvasPair(size);
  if (!pair) {
    return null;
  }
  const { canvas, ctx } = pair;
  const image = ctx.createImageData(size, size);
  const data = image.data;

  const sampleH = (x: number, y: number): number => {
    const wx = ((x % size) + size) % size;
    const wy = ((y % size) + size) % size;
    return heightField[wy * size + wx] ?? 0;
  };

  for (let y = 0; y < size; y += 1) {
    for (let x = 0; x < size; x += 1) {
      const tl = sampleH(x - 1, y - 1);
      const t = sampleH(x, y - 1);
      const tr = sampleH(x + 1, y - 1);
      const l = sampleH(x - 1, y);
      const r = sampleH(x + 1, y);
      const bl = sampleH(x - 1, y + 1);
      const b = sampleH(x, y + 1);
      const br = sampleH(x + 1, y + 1);

      const dx = (tr + 2 * r + br - (tl + 2 * l + bl)) * strength;
      const dy = (bl + 2 * b + br - (tl + 2 * t + tr)) * strength;
      const nx = -dx;
      const ny = -dy;
      const nz = 1.0;
      const invLen = 1.0 / Math.hypot(nx, ny, nz);

      const idx = (y * size + x) * 4;
      data[idx] = clampByte((nx * invLen * 0.5 + 0.5) * 255);
      data[idx + 1] = clampByte((ny * invLen * 0.5 + 0.5) * 255);
      data[idx + 2] = clampByte((nz * invLen * 0.5 + 0.5) * 255);
      data[idx + 3] = 255;
    }
  }
  ctx.putImageData(image, 0, 0);
  return canvas;
}

/**
 * 1ch スカラー配列（0..1）からグレースケール Canvas（roughness / metalness / AO 用）を生成する。
 */
function buildGrayscaleCanvas(values: Float32Array, size: number): HTMLCanvasElement | null {
  const pair = createCanvasPair(size);
  if (!pair) {
    return null;
  }
  const { canvas, ctx } = pair;
  const image = ctx.createImageData(size, size);
  const data = image.data;
  for (let i = 0; i < size * size; i += 1) {
    const byteVal = clampByte((values[i] ?? 0) * 255);
    const idx = i * 4;
    data[idx] = byteVal;
    data[idx + 1] = byteVal;
    data[idx + 2] = byteVal;
    data[idx + 3] = 255;
  }
  ctx.putImageData(image, 0, 0);
  return canvas;
}

/**
 * 画像にひび割れ・摩耗・砂の付着などを Canvas2D で描き込む。
 */
function drawSpiderCracks(
  ctx: CanvasRenderingContext2D,
  size: number,
  seed: number,
  crackCount: number,
  strokeStyle: string,
  maxWidth: number,
): void {
  const rng = mulberry32(seed);
  ctx.save();
  ctx.strokeStyle = strokeStyle;
  ctx.lineCap = "round";
  ctx.lineJoin = "round";

  for (let c = 0; c < crackCount; c += 1) {
    let x = rng() * size;
    let y = rng() * size;
    let angle = rng() * Math.PI * 2;
    const segments = 8 + Math.floor(rng() * 14);
    ctx.lineWidth = 0.8 + rng() * maxWidth;
    ctx.beginPath();
    ctx.moveTo(x, y);
    for (let s = 0; s < segments; s += 1) {
      angle += (rng() - 0.5) * 0.95;
      const len = 10 + rng() * 28;
      x += Math.cos(angle) * len;
      y += Math.sin(angle) * len;
      ctx.lineTo(x, y);

      const shouldBranch = rng() < 0.28;
      if (shouldBranch) {
        const branchAngle = angle + (rng() < 0.5 ? -0.65 : 0.65);
        const bx = x + Math.cos(branchAngle) * (10 + rng() * 22);
        const by = y + Math.sin(branchAngle) * (10 + rng() * 22);
        ctx.moveTo(x, y);
        ctx.lineTo(bx, by);
        ctx.moveTo(x, y);
      }
    }
    ctx.stroke();
  }
  ctx.restore();
}

function makeFlatSpec(
  colorHex: number,
  roughness: number,
  metalness: number,
  extras?: Partial<EnoshimaPbrMaterialSpec>,
): EnoshimaPbrMaterialSpec {
  return {
    colorHex,
    roughness,
    metalness,
    map: null,
    normalMap: null,
    roughnessMap: null,
    metalnessMap: null,
    aoMap: null,
    ...extras,
  };
}

/**
 * 1. 潮風・タイヤ轍・ひび割れ・路肩砂混じりの沿岸アスファルト（1024px）。
 */
function buildCoastalAsphalt(owned: THREE.Texture[]): EnoshimaPbrMaterialSpec {
  const size = DEFAULT_MAP_SIZE;
  const albedoPair = createCanvasPair(size);
  if (!albedoPair) {
    return makeFlatSpec(0x4a4d50, 0.82, 0.04, { normalScale: 0.9 });
  }

  const macro = new PeriodicNoise2D(1011);
  const grain = new PeriodicNoise2D(1013);
  const micro = new PeriodicNoise2D(1019);
  const height = new Float32Array(size * size);
  const roughness = new Float32Array(size * size);
  const ao = new Float32Array(size * size);

  const image = albedoPair.ctx.createImageData(size, size);
  const px = image.data;

  for (let y = 0; y < size; y += 1) {
    const v = y / size;
    for (let x = 0; x < size; x += 1) {
      const u = x / size;
      // 路面幅方向の左右タイヤ轍（UV u≈0.27, 0.73）で黒ずんで光沢のある摩耗帯を形成
      const leftRut = Math.exp(-(((u - 0.27) / 0.11) ** 2));
      const rightRut = Math.exp(-(((u - 0.73) / 0.11) ** 2));
      const tireRut = Math.min(1, leftRut + rightRut);

      // 路肩（u≈0..0.11, 0.89..1.0）に海風で飛んできた七里ヶ浜の暗褐色砂を薄く積もらせる
      const curbSand = Math.max(smoothstep(0.16, 0.0, u), smoothstep(0.84, 1.0, u));
      const nMacro = macro.fbm(u, v, 8, 4);
      const nGrain = grain.fbm(u, v, 32, 3);
      const nMicro = micro.sample(u, v, 192);
      const sandMask = curbSand * (0.45 + 0.55 * nMacro);

      const aggregateSparkle = nMicro > 0.9 ? (nMicro - 0.9) * 90 : 0;
      const rutDarken = tireRut * 16;
      const baseTone = 86 + nMacro * 14 + (nGrain - 0.5) * 14 + aggregateSparkle - rutDarken;

      const r = baseTone * (1 - sandMask * 0.28) + 102 * sandMask * 0.28;
      const g = (baseTone + 1) * (1 - sandMask * 0.28) + 99 * sandMask * 0.28;
      const b = (baseTone + 4) * (1 - sandMask * 0.28) + 94 * sandMask * 0.28;

      const i = y * size + x;
      const idx = i * 4;
      px[idx] = clampByte(r);
      px[idx + 1] = clampByte(g);
      px[idx + 2] = clampByte(b);
      px[idx + 3] = 255;

      // 粗骨材凹凸を極細・低コントラストに抑えて斜陽でのコーデュロイ状エイリアシングを根絶
      height[i] = Math.max(
        0,
        Math.min(1, 0.5 + (nGrain - 0.5) * 0.14 + (nMicro - 0.5) * (0.14 - tireRut * 0.06)),
      );
      const baseRough = 0.91 - nGrain * 0.04 + nMicro * 0.04;
      roughness[i] = Math.max(
        0.58,
        Math.min(0.96, baseRough * (1 - tireRut * 0.28) + 0.04 * sandMask),
      );
      ao[i] = Math.max(0.76, Math.min(1.0, 0.88 + nGrain * 0.12 - tireRut * 0.04));
    }
  }
  albedoPair.ctx.putImageData(image, 0, 0);

  // タール補修パッチ（暗め新設パッチ＋やや明るめ経年パッチ）・縦断タールシーリングライン・ひび割れ
  const repairPatches: ReadonlyArray<{
    x: number;
    y: number;
    w: number;
    h: number;
    fill: string;
    roughVal: number;
  }> = [
    { x: 140, y: 310, w: 190, h: 260, fill: "rgba(38, 40, 44, 0.28)", roughVal: 0.72 },
    { x: 640, y: 580, w: 220, h: 170, fill: "rgba(116, 118, 122, 0.16)", roughVal: 0.9 },
    { x: 420, y: 90, w: 140, h: 195, fill: "rgba(32, 34, 38, 0.22)", roughVal: 0.68 },
  ];
  albedoPair.ctx.save();
  for (let p = 0; p < repairPatches.length; p += 1) {
    const patch = repairPatches[p]!;
    albedoPair.ctx.fillStyle = patch.fill;
    albedoPair.ctx.fillRect(patch.x, patch.y, patch.w, patch.h);
    albedoPair.ctx.strokeStyle = "rgba(22, 24, 28, 0.56)";
    albedoPair.ctx.lineWidth = 3.5;
    albedoPair.ctx.strokeRect(patch.x, patch.y, patch.w, patch.h);

    // 補修パッチとタール外周のラフネス差を roughness マップにも同期（タール縁は低粗さで光る）
    for (let py = patch.y; py < Math.min(size, patch.y + patch.h); py += 1) {
      const edgeY = Math.min(py - patch.y, patch.y + patch.h - 1 - py);
      for (let pxPos = patch.x; pxPos < Math.min(size, patch.x + patch.w); pxPos += 1) {
        const edgeX = Math.min(pxPos - patch.x, patch.x + patch.w - 1 - pxPos);
        const minEdge = Math.min(edgeX, edgeY);
        const rIdx = py * size + pxPos;
        if (minEdge < 4) {
          roughness[rIdx] = Math.min(roughness[rIdx]!, 0.36);
        } else {
          roughness[rIdx] = roughness[rIdx]! * 0.65 + patch.roughVal * 0.35;
        }
      }
    }
  }
  // 舗装打ち継ぎ・クラック補修の黒光りタールライン（縦断＋斜め蛇行）
  albedoPair.ctx.strokeStyle = "rgba(20, 22, 26, 0.62)";
  albedoPair.ctx.lineWidth = 3.2;
  albedoPair.ctx.beginPath();
  for (let y = 0; y <= size; y += 16) {
    const xLine = Math.round(512 + Math.sin((y / size) * Math.PI * 4) * 18);
    if (y === 0) {
      albedoPair.ctx.moveTo(xLine, y);
    } else {
      albedoPair.ctx.lineTo(xLine, y);
    }
    const clampedY = Math.min(size - 1, y);
    for (let ox = -2; ox <= 2; ox += 1) {
      const rx = (xLine + ox + size) % size;
      roughness[clampedY * size + rx] = Math.min(roughness[clampedY * size + rx]!, 0.34);
    }
  }
  albedoPair.ctx.stroke();
  albedoPair.ctx.restore();

  drawSpiderCracks(albedoPair.ctx, size, 1021, 9, "rgba(24, 25, 28, 0.42)", 1.3);
  drawSpiderCracks(albedoPair.ctx, size, 1031, 4, "rgba(22, 23, 26, 0.34)", 1.8);

  const normalCanvas = buildNormalCanvasFromHeight(height, size, 0.72);
  const roughCanvas = buildGrayscaleCanvas(roughness, size);
  const aoCanvas = buildGrayscaleCanvas(ao, size);

  return {
    colorHex: 0xffffff,
    roughness: 1.0,
    metalness: 0.03,
    normalScale: 0.22,
    aoMapIntensity: 0.55,
    map: finalizeTexture(albedoPair.canvas, true, true, owned),
    normalMap: normalCanvas ? finalizeTexture(normalCanvas, false, true, owned) : null,
    roughnessMap: roughCanvas ? finalizeTexture(roughCanvas, false, true, owned) : null,
    metalnessMap: null,
    aoMap: aoCanvas ? finalizeTexture(aoCanvas, false, true, owned) : null,
  };
}

/**
 * 2. 型枠目地・Pコン穴・縦雨水筋・白い塩害エフロ・苔が染みた沿岸コンクリート擁壁（1024px）。
 */
function buildRetainingConcrete(owned: THREE.Texture[]): EnoshimaPbrMaterialSpec {
  const size = DEFAULT_MAP_SIZE;
  const albedoPair = createCanvasPair(size);
  if (!albedoPair) {
    return makeFlatSpec(0x9a9891, 0.88, 0.02, { normalScale: 1.1 });
  }

  const macro = new PeriodicNoise2D(2011);
  const streakNoise = new PeriodicNoise2D(2017);
  const micro = new PeriodicNoise2D(2027);
  const height = new Float32Array(size * size);
  const roughness = new Float32Array(size * size);
  const ao = new Float32Array(size * size);
  const image = albedoPair.ctx.createImageData(size, size);
  const px = image.data;

  for (let y = 0; y < size; y += 1) {
    const v = y / size; // 0 = 天端, 1 = 擁壁下部（湿気・苔）
    for (let x = 0; x < size; x += 1) {
      const u = x / size;
      const nMacro = macro.fbm(u, v, 8, 4);
      const nStreak = streakNoise.fbm(u, v * 0.14, 32, 3);
      const nFine = micro.sample(u, v, 192);

      // 縦雨水筋と白い塩害白華（05_crossing_east_shichirigahama.jpg 準拠、クールグレー基調で夕日の過剰橙化を防止）
      const rainStreak = smoothstep(0.6, 0.86, nStreak) * (0.28 + 0.55 * (1 - v * 0.35));
      const saltEfflo =
        smoothstep(0.66, 0.9, macro.fbm(u * 1.4, v * 0.8, 12, 3)) * smoothstep(0.15, 0.6, 1 - v);
      // 下端と水抜き周辺に暗い湿気と控えめな苔
      const mossMask = smoothstep(0.66, 0.98, v) * smoothstep(0.4, 0.78, macro.fbm(u, v, 16, 3));

      let r = 138 + (nMacro - 0.5) * 24 + (nFine - 0.5) * 8;
      let g = 142 + (nMacro - 0.5) * 24 + (nFine - 0.5) * 8;
      let b = 145 + (nMacro - 0.5) * 22 + (nFine - 0.5) * 8;

      // 塩害のチョーキーな白筋
      r = r * (1 - saltEfflo * 0.34) + 206 * saltEfflo * 0.34;
      g = g * (1 - saltEfflo * 0.34) + 208 * saltEfflo * 0.34;
      b = b * (1 - saltEfflo * 0.34) + 210 * saltEfflo * 0.34;

      // 暗い雨水垂れ筋
      const streakDark = rainStreak * 0.32;
      r *= 1 - streakDark;
      g *= 1 - streakDark;
      b *= 1 - streakDark * 0.96;

      // 苔の染み
      r = r * (1 - mossMask * 0.5) + 56 * mossMask * 0.5;
      g = g * (1 - mossMask * 0.5) + 66 * mossMask * 0.5;
      b = b * (1 - mossMask * 0.5) + 48 * mossMask * 0.5;

      const i = y * size + x;
      const idx = i * 4;
      px[idx] = clampByte(r);
      px[idx + 1] = clampByte(g);
      px[idx + 2] = clampByte(b);
      px[idx + 3] = 255;

      height[i] = Math.max(0, Math.min(1, 0.5 + (nMacro - 0.5) * 0.14 + (nFine - 0.5) * 0.08));
      roughness[i] = Math.max(
        0.72,
        Math.min(0.97, 0.9 + saltEfflo * 0.06 - rainStreak * 0.12 - mossMask * 0.1),
      );
      ao[i] = Math.max(0.65, Math.min(1.0, 0.94 - rainStreak * 0.1 - mossMask * 0.18));
    }
  }
  albedoPair.ctx.putImageData(image, 0, 0);

  const ctx = albedoPair.ctx;
  // 型枠パネル目地（縦4分割・横2分割）
  ctx.strokeStyle = "rgba(52, 50, 46, 0.52)";
  ctx.lineWidth = 3;
  for (let gx = 256; gx < size; gx += 256) {
    ctx.beginPath();
    ctx.moveTo(gx, 0);
    ctx.lineTo(gx, size);
    ctx.stroke();
  }
  ctx.beginPath();
  ctx.moveTo(0, 512);
  ctx.lineTo(size, 512);
  ctx.stroke();

  // Pコン穴と雨水垂れ
  const pconeCols = [64, 192, 320, 448, 576, 704, 832, 960];
  const pconeRows = [128, 384, 640, 896];
  for (const py of pconeRows) {
    for (const pxPos of pconeCols) {
      const grad = ctx.createLinearGradient(pxPos, py, pxPos, py + 72);
      grad.addColorStop(0, "rgba(42, 44, 38, 0.42)");
      grad.addColorStop(1, "rgba(42, 44, 38, 0)");
      ctx.fillStyle = grad;
      ctx.fillRect(pxPos - 5, py, 10, 72);
      ctx.fillStyle = "rgba(48, 46, 42, 0.85)";
      ctx.beginPath();
      ctx.arc(pxPos, py, 5, 0, Math.PI * 2);
      ctx.fill();
    }
  }

  // 下部水抜きパイプと苔・錆の滲み
  for (const wx of [128, 384, 640, 896]) {
    const drip = ctx.createLinearGradient(wx, 820, wx, size);
    drip.addColorStop(0, "rgba(38, 52, 28, 0.65)");
    drip.addColorStop(1, "rgba(28, 42, 22, 0.85)");
    ctx.fillStyle = drip;
    ctx.beginPath();
    ctx.moveTo(wx - 10, 820);
    ctx.lineTo(wx + 10, 820);
    ctx.lineTo(wx + 24, size);
    ctx.lineTo(wx - 24, size);
    ctx.closePath();
    ctx.fill();
    ctx.fillStyle = "rgba(20, 22, 20, 0.92)";
    ctx.beginPath();
    ctx.arc(wx, 820, 11, 0, Math.PI * 2);
    ctx.fill();
  }

  drawSpiderCracks(ctx, size, 2039, 5, "rgba(44, 42, 38, 0.45)", 1.5);

  const normalCanvas = buildNormalCanvasFromHeight(height, size, 0.7);
  const roughCanvas = buildGrayscaleCanvas(roughness, size);
  const aoCanvas = buildGrayscaleCanvas(ao, size);

  return {
    colorHex: 0xffffff,
    roughness: 1.0,
    metalness: 0.01,
    normalScale: 0.22,
    aoMapIntensity: 0.55,
    map: finalizeTexture(albedoPair.canvas, true, true, owned),
    normalMap: normalCanvas ? finalizeTexture(normalCanvas, false, true, owned) : null,
    roughnessMap: roughCanvas ? finalizeTexture(roughCanvas, false, true, owned) : null,
    metalnessMap: null,
    aoMap: aoCanvas ? finalizeTexture(aoCanvas, false, true, owned) : null,
  };
}

/**
 * 3. 日坂・鎌倉沿道の伝統的な間知石（けんちいし）積み擁壁テクスチャ（1024px）。
 * Street View 02_nissaka_mid_slope.jpg / 05_crossing_east_shichirigahama.jpg 準拠。
 */
function buildStoneWall(owned: THREE.Texture[]): EnoshimaPbrMaterialSpec {
  const size = DEFAULT_MAP_SIZE;
  const albedoPair = createCanvasPair(size);
  if (!albedoPair) {
    return makeFlatSpec(0x5b5b56, 0.9, 0.02, { normalScale: 1.4 });
  }

  const ctx = albedoPair.ctx;
  const rng = mulberry32(3011);
  const noise = new PeriodicNoise2D(3023);
  const height = new Float32Array(size * size);
  const roughness = new Float32Array(size * size);
  const ao = new Float32Array(size * size);

  // モルタル目地ベース（鎌倉の暗い風化間知石: 02_nissaka_mid_slope.jpg 準拠）
  ctx.fillStyle = "#2b2c2a";
  ctx.fillRect(0, 0, size, size);
  height.fill(0.2);
  roughness.fill(0.96);
  ao.fill(0.48);

  const rows = 14;
  const cols = 10;
  const rowH = size / rows;
  const colW = size / cols;

  for (let r = 0; r < rows; r += 1) {
    const offset = r % 2 === 1 ? colW * 0.5 : 0;
    for (let c = -1; c <= cols; c += 1) {
      const x0 = c * colW + offset + 3 + (rng() - 0.5) * 6;
      const y0 = r * rowH + 3 + (rng() - 0.5) * 4;
      const w = colW - 6 + (rng() - 0.5) * 5;
      const h = rowH - 6 + (rng() - 0.5) * 3;
      const shade = 74 + Math.floor(rng() * 18);
      const warm = Math.floor((rng() - 0.5) * 3);
      const dampMoss = r >= rows - 3 && rng() < 0.42 ? 0.55 : rng() < 0.1 ? 0.3 : 0;
      const red = clampByte(shade + warm - dampMoss * 6);
      const green = clampByte(shade + dampMoss * 2);
      const blue = clampByte(shade + 2 - warm * 0.2 - dampMoss * 4);
      ctx.fillStyle = `rgb(${red}, ${green}, ${blue})`;
      ctx.beginPath();
      const j = () => (rng() - 0.5) * 6;
      ctx.moveTo(x0 + j(), y0 + j());
      ctx.lineTo(x0 + w + j(), y0 + j());
      ctx.lineTo(x0 + w + j(), y0 + h + j());
      ctx.lineTo(x0 + j(), y0 + h + j());
      ctx.closePath();
      ctx.fill();

      // 塩害の薄い白化パッチ
      if (rng() < 0.22) {
        ctx.fillStyle = `rgba(195, 198, 196, ${(0.05 + rng() * 0.08).toFixed(3)})`;
        ctx.fillRect(x0 + 5, y0 + 5, w * 0.5, h * 0.45);
      }

      // 高さ/粗さ/AO 書き込み
      const ix0 = Math.max(0, Math.floor(x0));
      const iy0 = Math.max(0, Math.floor(y0));
      const ix1 = Math.min(size, Math.ceil(x0 + w));
      const iy1 = Math.min(size, Math.ceil(y0 + h));
      for (let py = iy0; py < iy1; py += 1) {
        const ly = (py - y0) / Math.max(1, h);
        const edgeY = Math.min(ly, 1 - ly);
        for (let px = ix0; px < ix1; px += 1) {
          const lx = (px - x0) / Math.max(1, w);
          const edgeX = Math.min(lx, 1 - lx);
          const bevel = smoothstep(0.0, 0.14, Math.min(edgeX, edgeY));
          const n = noise.sample(px / size, py / size, 64);
          const idx = py * size + px;
          height[idx] = Math.min(1, 0.35 + bevel * (0.42 + (n - 0.5) * 0.14));
          roughness[idx] = Math.max(0.88, Math.min(0.98, 0.92 + (n - 0.5) * 0.08));
          ao[idx] = Math.min(1, 0.55 + bevel * 0.45);
        }
      }
    }
  }

  const normalCanvas = buildNormalCanvasFromHeight(height, size, 1.35);
  const roughCanvas = buildGrayscaleCanvas(roughness, size);
  const aoCanvas = buildGrayscaleCanvas(ao, size);

  return {
    colorHex: 0xffffff,
    roughness: 1.0,
    metalness: 0.01,
    normalScale: 0.42,
    aoMapIntensity: 0.72,
    map: finalizeTexture(albedoPair.canvas, true, true, owned),
    normalMap: normalCanvas ? finalizeTexture(normalCanvas, false, true, owned) : null,
    roughnessMap: roughCanvas ? finalizeTexture(roughCanvas, false, true, owned) : null,
    metalnessMap: null,
    aoMap: aoCanvas ? finalizeTexture(aoCanvas, false, true, owned) : null,
  };
}

/**
 * 4. 日坂右手（西側）のレンガ調設備壁（01_nissaka_upper_classic.jpg 準拠、1024px フル PBR + AO）。
 */
function buildBrickWall(owned: THREE.Texture[]): EnoshimaPbrMaterialSpec {
  const size = DEFAULT_MAP_SIZE;
  const albedoPair = createCanvasPair(size);
  if (!albedoPair) {
    return makeFlatSpec(0x9b7251, 0.86, 0.02, { normalScale: 0.42, aoMapIntensity: 0.72 });
  }
  const noise = new PeriodicNoise2D(4007);
  const grain = new PeriodicNoise2D(4013);
  const rng = mulberry32(4001);
  const height = new Float32Array(size * size);
  const roughness = new Float32Array(size * size);
  const ao = new Float32Array(size * size);
  const img = albedoPair.ctx.createImageData(size, size);
  const px = img.data;

  const rows = 24;
  const cols = 10;
  const rh = size / rows;
  const cw = size / cols;
  const mortarPx = 4;

  // 各レンガの決定論的色調・粗度テーブル
  const brickR = new Float32Array(rows * (cols + 2));
  const brickG = new Float32Array(rows * (cols + 2));
  const brickB = new Float32Array(rows * (cols + 2));
  const brickH = new Float32Array(rows * (cols + 2));
  for (let r = 0; r < rows; r += 1) {
    for (let c = 0; c < cols + 2; c += 1) {
      const i = r * (cols + 2) + c;
      const tone = (rng() - 0.5) * 26;
      const kiln = rng() < 0.14 ? -18 : rng() > 0.88 ? 14 : 0;
      brickR[i] = 140 + tone + kiln + (rng() - 0.5) * 8;
      brickG[i] = 124 + tone * 0.86 + kiln * 0.7;
      brickB[i] = 104 + tone * 0.72 + kiln * 0.5;
      brickH[i] = 0.62 + (rng() - 0.5) * 0.14;
    }
  }

  for (let y = 0; y < size; y += 1) {
    const v = y / size;
    const row = Math.min(rows - 1, Math.floor(y / rh));
    const ly = y - row * rh;
    const rowOff = row % 2 === 1 ? cw * 0.5 : 0;
    const streak = smoothstep(0.62, 0.9, noise.sample(0, v * 0.5, 4));
    for (let x = 0; x < size; x += 1) {
      const u = x / size;
      const sx = (x + rowOff) % size;
      const col = Math.min(cols - 1, Math.floor(sx / cw));
      const lx = sx - col * cw;
      const bIdx = row * (cols + 2) + col;

      const edgeX = Math.min(lx, cw - lx);
      const edgeY = Math.min(ly, rh - ly);
      const minEdge = Math.min(edgeX, edgeY);
      const isMortar = minEdge < mortarPx;
      const bevel = smoothstep(mortarPx, mortarPx + 4.5, minEdge);

      const nMacro = noise.fbm(u, v, 8, 3);
      const nFine = grain.fbm(u, v, 48, 3);
      const rainStain =
        smoothstep(0.58, 0.88, noise.sample(u * 2.0, v * 0.25, 16)) * (0.28 + 0.35 * (1 - v));
      const i = y * size + x;
      const idx = i * 4;

      if (isMortar) {
        const mv = 152 + (nFine - 0.5) * 28 - rainStain * 36;
        px[idx] = clampByte(mv + 4);
        px[idx + 1] = clampByte(mv + 1);
        px[idx + 2] = clampByte(mv - 6);
        height[i] = 0.22 + (nFine - 0.5) * 0.08;
        roughness[i] = Math.max(0.84, Math.min(0.98, 0.94 + (nFine - 0.5) * 0.06));
        ao[i] = 0.42 + (nFine - 0.5) * 0.08;
      } else {
        const mineral = (nMacro - 0.5) * 22 + (nFine - 0.5) * 20;
        const r = (brickR[bIdx]! + mineral) * (1 - rainStain * 0.22 - streak * 0.08);
        const g = (brickG[bIdx]! + mineral * 0.9) * (1 - rainStain * 0.2);
        const b = (brickB[bIdx]! + mineral * 0.8) * (1 - rainStain * 0.18);
        px[idx] = clampByte(r);
        px[idx + 1] = clampByte(g);
        px[idx + 2] = clampByte(b);
        height[i] = Math.min(1, 0.34 + bevel * (brickH[bIdx]! - 0.24) + (nFine - 0.5) * 0.09);
        roughness[i] = Math.max(
          0.76,
          Math.min(0.96, 0.88 + (nMacro - 0.5) * 0.1 + (nFine - 0.5) * 0.06),
        );
        ao[i] = 0.58 + bevel * 0.42;
      }
      px[idx + 3] = 255;
    }
  }
  albedoPair.ctx.putImageData(img, 0, 0);
  const normalCanvas = buildNormalCanvasFromHeight(height, size, 1.55);
  const roughCanvas = buildGrayscaleCanvas(roughness, size);
  const aoCanvas = buildGrayscaleCanvas(ao, size);
  return {
    colorHex: 0xffffff,
    roughness: 1.0,
    metalness: 0.01,
    normalScale: 0.42,
    aoMapIntensity: 0.72,
    map: finalizeTexture(albedoPair.canvas, true, true, owned),
    normalMap: normalCanvas ? finalizeTexture(normalCanvas, false, true, owned) : null,
    roughnessMap: roughCanvas ? finalizeTexture(roughCanvas, false, true, owned) : null,
    metalnessMap: null,
    aoMap: aoCanvas ? finalizeTexture(aoCanvas, false, true, owned) : null,
  };
}

/**
 * 5. 多色角礫バラスト（鉄粉錆汚れ＋強法線凹凸、1024px）。
 */
function buildBallast(owned: THREE.Texture[]): EnoshimaPbrMaterialSpec {
  const size = DEFAULT_MAP_SIZE;
  const albedoPair = createCanvasPair(size);
  if (!albedoPair) {
    return makeFlatSpec(0x6e6860, 0.95, 0.02, { normalScale: 1.6 });
  }
  const ctx = albedoPair.ctx;
  const rng = mulberry32(5011);
  const height = new Float32Array(size * size);
  const roughness = new Float32Array(size * size);
  const ao = new Float32Array(size * size);

  ctx.fillStyle = "#3f3a35";
  ctx.fillRect(0, 0, size, size);
  height.fill(0.18);
  roughness.fill(0.96);
  ao.fill(0.35);

  const stoneCount = 4600;
  for (let s = 0; s < stoneCount; s += 1) {
    const cx = rng() * size;
    const cy = rng() * size;
    const rx = 6 + rng() * 14;
    const ry = 5 + rng() * 12;
    const rot = rng() * Math.PI * 2;
    const rustChance = rng();
    let baseR = 98 + rng() * 58;
    let baseG = 96 + rng() * 52;
    let baseB = 92 + rng() * 48;
    if (rustChance < 0.24) {
      // ブレーキ鉄粉の錆汚れ
      baseR += 32;
      baseG += 4;
      baseB -= 18;
    }
    ctx.save();
    ctx.translate(cx, cy);
    ctx.rotate(rot);
    ctx.fillStyle = `rgb(${clampByte(baseR)}, ${clampByte(baseG)}, ${clampByte(baseB)})`;
    ctx.beginPath();
    const sides = 5 + Math.floor(rng() * 3);
    for (let k = 0; k < sides; k += 1) {
      const a = (k / sides) * Math.PI * 2;
      const radMod = 0.72 + rng() * 0.35;
      const px = Math.cos(a) * rx * radMod;
      const py = Math.sin(a) * ry * radMod;
      if (k === 0) {
        ctx.moveTo(px, py);
      } else {
        ctx.lineTo(px, py);
      }
    }
    ctx.closePath();
    ctx.fill();
    ctx.restore();

    const ix0 = Math.max(0, Math.floor(cx - rx));
    const ix1 = Math.min(size, Math.ceil(cx + rx));
    const iy0 = Math.max(0, Math.floor(cy - ry));
    const iy1 = Math.min(size, Math.ceil(cy + ry));
    const peak = 0.55 + rng() * 0.45;
    const stoneRough = 0.8 + rng() * 0.16;
    for (let py = iy0; py < iy1; py += 1) {
      for (let px = ix0; px < ix1; px += 1) {
        const dx = (px - cx) / rx;
        const dy = (py - cy) / ry;
        const d2 = dx * dx + dy * dy;
        if (d2 > 1.0) {
          continue;
        }
        const hVal = peak * (1 - d2 * 0.55);
        const i = py * size + px;
        if (hVal > (height[i] ?? 0)) {
          height[i] = hVal;
          roughness[i] = stoneRough;
          ao[i] = 0.45 + hVal * 0.55;
        }
      }
    }
  }

  const normalCanvas = buildNormalCanvasFromHeight(height, size, 4.2);
  const roughCanvas = buildGrayscaleCanvas(roughness, size);
  const aoCanvas = buildGrayscaleCanvas(ao, size);

  return {
    colorHex: 0xffffff,
    roughness: 1.0,
    metalness: 0.04,
    normalScale: 1.45,
    aoMapIntensity: 1.0,
    map: finalizeTexture(albedoPair.canvas, true, true, owned),
    normalMap: normalCanvas ? finalizeTexture(normalCanvas, false, true, owned) : null,
    roughnessMap: roughCanvas ? finalizeTexture(roughCanvas, false, true, owned) : null,
    metalnessMap: null,
    aoMap: aoCanvas ? finalizeTexture(aoCanvas, false, true, owned) : null,
  };
}

/**
 * 6. 風化した枕木（木製クレオソート＋PCコンクリート混在、512px）。
 */
function buildSleepers(owned: THREE.Texture[]): EnoshimaPbrMaterialSpec {
  const size = 512;
  const pair = createCanvasPair(size);
  if (!pair) {
    return makeFlatSpec(0x524234, 0.9, 0.02);
  }
  const noise = new PeriodicNoise2D(6007);
  const height = new Float32Array(size * size);
  const roughness = new Float32Array(size * size);
  const img = pair.ctx.createImageData(size, size);
  const px = img.data;
  for (let y = 0; y < size; y += 1) {
    for (let x = 0; x < size; x += 1) {
      const grain = noise.fbm(x / size, (y / size) * 4, 16, 4);
      const crack = smoothstep(0.76, 0.95, noise.sample(x / size, (y / size) * 12, 64));
      const base = 78 + grain * 44 - crack * 38;
      const idx = (y * size + x) * 4;
      px[idx] = clampByte(base + 12);
      px[idx + 1] = clampByte(base - 4);
      px[idx + 2] = clampByte(base - 18);
      px[idx + 3] = 255;
      height[y * size + x] = 0.55 + (grain - 0.5) * 0.35 - crack * 0.35;
      roughness[y * size + x] = 0.84 + (1 - grain) * 0.12;
    }
  }
  pair.ctx.putImageData(img, 0, 0);
  const normalCanvas = buildNormalCanvasFromHeight(height, size, 2.2);
  const roughCanvas = buildGrayscaleCanvas(roughness, size);
  return {
    colorHex: 0xffffff,
    roughness: 1.0,
    metalness: 0.02,
    normalScale: 0.85,
    map: finalizeTexture(pair.canvas, true, true, owned),
    normalMap: normalCanvas ? finalizeTexture(normalCanvas, false, true, owned) : null,
    roughnessMap: roughCanvas ? finalizeTexture(roughCanvas, false, true, owned) : null,
    metalnessMap: null,
    aoMap: null,
  };
}

/**
 * 7. 塩害で白く粉を吹いた亜鉛めっき金属＋ボルト錆垂れ（roughness 0.22..0.78）。
 */
function buildGalvanizedMetal(owned: THREE.Texture[]): EnoshimaPbrMaterialSpec {
  const size = 512;
  const pair = createCanvasPair(size);
  if (!pair) {
    return makeFlatSpec(0xb6bcc0, 0.45, 0.72);
  }
  const noise = new PeriodicNoise2D(7013);
  const height = new Float32Array(size * size);
  const roughness = new Float32Array(size * size);
  const metalness = new Float32Array(size * size);
  const img = pair.ctx.createImageData(size, size);
  const px = img.data;

  for (let y = 0; y < size; y += 1) {
    const v = y / size;
    for (let x = 0; x < size; x += 1) {
      const u = x / size;
      const spangle = noise.sample(u, v, 32);
      const patina = noise.fbm(u, v, 10, 4);
      const rustMask = smoothstep(0.68, 0.88, noise.fbm(u * 2, v * 0.5, 16, 3));
      const saltMask = smoothstep(0.55, 0.82, patina) * (1 - rustMask);

      let r = 162 + (spangle - 0.5) * 32;
      let g = 168 + (spangle - 0.5) * 32;
      let b = 172 + (spangle - 0.5) * 30;
      r = r * (1 - saltMask * 0.45) + 220 * saltMask * 0.45;
      g = g * (1 - saltMask * 0.45) + 222 * saltMask * 0.45;
      b = b * (1 - saltMask * 0.45) + 216 * saltMask * 0.45;
      r = r * (1 - rustMask * 0.82) + 124 * rustMask * 0.82;
      g = g * (1 - rustMask * 0.82) + 64 * rustMask * 0.82;
      b = b * (1 - rustMask * 0.82) + 38 * rustMask * 0.82;

      const i = y * size + x;
      const idx = i * 4;
      px[idx] = clampByte(r);
      px[idx + 1] = clampByte(g);
      px[idx + 2] = clampByte(b);
      px[idx + 3] = 255;
      height[i] = 0.5 + rustMask * 0.25 + (spangle - 0.5) * 0.08;
      // 磨き露出金属 0.22 と錆・塩害 0.78 の強コントラスト
      roughness[i] = Math.max(0.22, Math.min(0.78, 0.26 + saltMask * 0.34 + rustMask * 0.52));
      metalness[i] = Math.max(0.25, Math.min(0.92, 0.88 - saltMask * 0.35 - rustMask * 0.58));
    }
  }
  pair.ctx.putImageData(img, 0, 0);
  const normalCanvas = buildNormalCanvasFromHeight(height, size, 1.8);
  const roughCanvas = buildGrayscaleCanvas(roughness, size);
  const metalCanvas = buildGrayscaleCanvas(metalness, size);

  return {
    colorHex: 0xffffff,
    roughness: 1.0,
    metalness: 1.0,
    normalScale: 0.65,
    map: finalizeTexture(pair.canvas, true, true, owned),
    normalMap: normalCanvas ? finalizeTexture(normalCanvas, false, true, owned) : null,
    roughnessMap: roughCanvas ? finalizeTexture(roughCanvas, false, true, owned) : null,
    metalnessMap: metalCanvas ? finalizeTexture(metalCanvas, false, true, owned) : null,
    aoMap: null,
  };
}

/**
 * 8. 七里ヶ浜の鉄分を含む暗褐色火山性砂浜（乾燥／湿潤波打ち際）。
 */
function buildBeachSand(owned: THREE.Texture[], isWet: boolean): EnoshimaPbrMaterialSpec {
  const size = DEFAULT_MAP_SIZE;
  const pair = createCanvasPair(size);
  if (!pair) {
    return isWet
      ? makeFlatSpec(0x2f2b27, 0.1, 0.04, { normalScale: 0.35 })
      : makeFlatSpec(0x5d564c, 0.9, 0.02, { normalScale: 0.65 });
  }
  const macro = new PeriodicNoise2D(isWet ? 8017 : 8011);
  const fine = new PeriodicNoise2D(isWet ? 8039 : 8029);
  const height = new Float32Array(size * size);
  const roughness = new Float32Array(size * size);
  const img = pair.ctx.createImageData(size, size);
  const px = img.data;

  for (let y = 0; y < size; y += 1) {
    const v = y / size;
    for (let x = 0; x < size; x += 1) {
      const u = x / size;
      const nMacro = macro.fbm(u, v, 8, 4);
      const nMid = macro.fbm(u * 2.0, v * 1.5, 20, 3);
      const speck = fine.sample(u, v, 256);
      const shellSpark = !isWet && speck > 0.98 ? 35 : 0;

      // 周期的サイン縞を排除し、七里ヶ浜特有の微細な暗灰褐色火山砂を表現
      const base = isWet ? 42 + nMacro * 12 + nMid * 8 : 74 + nMacro * 16 + nMid * 10;
      const idx = (y * size + x) * 4;
      px[idx] = clampByte(base + 3 + shellSpark);
      px[idx + 1] = clampByte(base + 1 + shellSpark);
      px[idx + 2] = clampByte(base - 2 + shellSpark * 0.9);
      px[idx + 3] = 255;

      const i = y * size + x;
      height[i] = isWet
        ? 0.5 + (nMid - 0.5) * 0.08 + (speck - 0.5) * 0.04
        : 0.5 + (nMid - 0.5) * 0.14 + (speck - 0.5) * 0.08;
      roughness[i] = isWet ? 0.24 + nMacro * 0.14 : 0.9 + (1 - speck) * 0.07;
    }
  }
  pair.ctx.putImageData(img, 0, 0);
  const normalCanvas = buildNormalCanvasFromHeight(height, size, isWet ? 0.35 : 0.65);
  const roughCanvas = buildGrayscaleCanvas(roughness, size);

  return {
    colorHex: 0xffffff,
    roughness: 1.0,
    metalness: isWet ? 0.04 : 0.01,
    normalScale: isWet ? 0.08 : 0.16,
    map: finalizeTexture(pair.canvas, true, true, owned),
    normalMap: normalCanvas ? finalizeTexture(normalCanvas, false, true, owned) : null,
    roughnessMap: roughCanvas ? finalizeTexture(roughCanvas, false, true, owned) : null,
    metalnessMap: null,
    aoMap: null,
  };
}

/**
 * 9. 鎌倉高校前1号踏切の黄色塗装ラバー/コンクリート踏切版（03_crossing_closeup_south.jpg 準拠）。
 */
function buildCrossingDeck(owned: THREE.Texture[]): EnoshimaPbrMaterialSpec {
  const size = 512;
  const pair = createCanvasPair(size);
  if (!pair) {
    return makeFlatSpec(0xcf9b3a, 0.76, 0.05);
  }
  const ctx = pair.ctx;
  const noise = new PeriodicNoise2D(9001);
  const height = new Float32Array(size * size);
  const roughness = new Float32Array(size * size);
  const img = ctx.createImageData(size, size);
  const px = img.data;

  for (let y = 0; y < size; y += 1) {
    const v = y / size;
    for (let x = 0; x < size; x += 1) {
      const u = x / size;
      const n = noise.fbm(u, v, 12, 4);
      const grime = smoothstep(0.42, 0.85, n);
      const groove = (y % 32 < 4 ? 1 : 0) * 0.4;
      const r = 208 * (1 - grime * 0.25) - groove * 45;
      const g = 158 * (1 - grime * 0.28) - groove * 38;
      const b = 62 * (1 - grime * 0.2) - groove * 24;
      const i = y * size + x;
      const idx = i * 4;
      px[idx] = clampByte(r);
      px[idx + 1] = clampByte(g);
      px[idx + 2] = clampByte(b);
      px[idx + 3] = 255;
      height[i] = 0.7 - groove * 0.45 + (n - 0.5) * 0.14;
      roughness[i] = 0.68 + grime * 0.22;
    }
  }
  ctx.putImageData(img, 0, 0);
  // 踏切版ジョイント目地
  ctx.strokeStyle = "rgba(42, 34, 24, 0.78)";
  ctx.lineWidth = 4;
  ctx.strokeRect(2, 2, size - 4, size - 4);
  ctx.beginPath();
  ctx.moveTo(size / 2, 0);
  ctx.lineTo(size / 2, size);
  ctx.stroke();

  const normalCanvas = buildNormalCanvasFromHeight(height, size, 2.0);
  const roughCanvas = buildGrayscaleCanvas(roughness, size);
  return {
    colorHex: 0xffffff,
    roughness: 1.0,
    metalness: 0.04,
    normalScale: 0.8,
    map: finalizeTexture(pair.canvas, true, true, owned),
    normalMap: normalCanvas ? finalizeTexture(normalCanvas, false, true, owned) : null,
    roughnessMap: roughCanvas ? finalizeTexture(roughCanvas, false, true, owned) : null,
    metalnessMap: null,
    aoMap: null,
  };
}

/**
 * 10. 沿岸の海食崖・露岩テクスチャ。
 */
function buildCliffRock(owned: THREE.Texture[]): EnoshimaPbrMaterialSpec {
  const size = 512;
  const pair = createCanvasPair(size);
  if (!pair) {
    return makeFlatSpec(0x5d5a52, 0.92, 0.02);
  }
  const noise = new PeriodicNoise2D(11003);
  const height = new Float32Array(size * size);
  const roughness = new Float32Array(size * size);
  const img = pair.ctx.createImageData(size, size);
  const px = img.data;
  for (let y = 0; y < size; y += 1) {
    const v = y / size;
    for (let x = 0; x < size; x += 1) {
      const u = x / size;
      const strata = Math.sin((v * 9 + noise.fbm(u, v, 8, 3) * 1.8) * Math.PI * 2) * 0.5 + 0.5;
      const n = noise.fbm(u, v, 16, 4);
      const val = 72 + n * 48 + strata * 22;
      const i = y * size + x;
      const idx = i * 4;
      px[idx] = clampByte(val + 6);
      px[idx + 1] = clampByte(val + 2);
      px[idx + 2] = clampByte(val - 6);
      px[idx + 3] = 255;
      height[i] = Math.min(1, n * 0.65 + strata * 0.35);
      roughness[i] = 0.84 + (1 - n) * 0.14;
    }
  }
  pair.ctx.putImageData(img, 0, 0);
  const normalCanvas = buildNormalCanvasFromHeight(height, size, 3.0);
  const roughCanvas = buildGrayscaleCanvas(roughness, size);
  return {
    colorHex: 0xffffff,
    roughness: 1.0,
    metalness: 0.02,
    normalScale: 1.2,
    map: finalizeTexture(pair.canvas, true, true, owned),
    normalMap: normalCanvas ? finalizeTexture(normalCanvas, false, true, owned) : null,
    roughnessMap: roughCanvas ? finalizeTexture(roughCanvas, false, true, owned) : null,
    metalnessMap: null,
    aoMap: null,
  };
}

/**
 * 11. 鎌倉沿岸のクロマツ・常緑低木葉テクスチャ（1024px 多層葉群シルエット・内部遮蔽）。
 */
function buildCoastalFoliage(owned: THREE.Texture[]): EnoshimaPbrMaterialSpec {
  const size = DEFAULT_MAP_SIZE;
  const pair = createCanvasPair(size);
  if (!pair) {
    return makeFlatSpec(0x2a4526, 0.84, 0.0);
  }
  const ctx = pair.ctx;
  const rng = mulberry32(12007);
  const noise = new PeriodicNoise2D(12011);
  const height = new Float32Array(size * size);
  const ao = new Float32Array(size * size);

  // 中明度常緑ベース（乗算カラーと掛け合わせても黒潰れしないトーン）
  ctx.fillStyle = "rgb(56, 82, 42)";
  ctx.fillRect(0, 0, size, size);
  height.fill(0.25);
  ao.fill(0.5);

  const leafCount = 3200;
  for (let i = 0; i < leafCount; i += 1) {
    const cx = rng() * size;
    const cy = rng() * size;
    const layer = i / leafCount;
    const rx = 8 + rng() * 14 * (1 - layer * 0.35);
    const ry = rx * (0.4 + rng() * 0.28);
    const rot = rng() * Math.PI * 2;
    const macro = noise.sample(cx / size, cy / size, 6);

    // 下層は深い常緑、上層は日向のオリーブグリーン
    const r = clampByte(50 + layer * 42 + macro * 28 + (rng() - 0.5) * 18);
    const g = clampByte(78 + layer * 54 + macro * 30 + (rng() - 0.5) * 20);
    const b = clampByte(38 + layer * 24 + macro * 18 + (rng() - 0.5) * 12);

    for (const ox of [0, cx < 24 ? size : cx > size - 24 ? -size : 0]) {
      if (ox === 0 && cx === 0) {
        continue;
      }
      ctx.save();
      ctx.translate(cx + ox, cy);
      ctx.rotate(rot);
      ctx.fillStyle = `rgb(${r}, ${g}, ${b})`;
      ctx.beginPath();
      ctx.ellipse(0, 0, rx, ry, 0, 0, Math.PI * 2);
      ctx.fill();
      // 葉脈センターハイライト
      ctx.strokeStyle = `rgba(${clampByte(r + 22)}, ${clampByte(g + 26)}, ${clampByte(b + 12)}, 0.42)`;
      ctx.lineWidth = 1.2;
      ctx.beginPath();
      ctx.moveTo(-rx * 0.72, 0);
      ctx.lineTo(rx * 0.72, 0);
      ctx.stroke();
      ctx.restore();
      if (ox !== 0) {
        break;
      }
    }

    const hVal = 0.35 + layer * 0.58;
    const aoVal = 0.48 + layer * 0.52;
    const ix0 = Math.max(0, Math.floor(cx - rx * 0.8));
    const ix1 = Math.min(size, Math.ceil(cx + rx * 0.8));
    const iy0 = Math.max(0, Math.floor(cy - ry * 0.8));
    const iy1 = Math.min(size, Math.ceil(cy + ry * 0.8));
    for (let py = iy0; py < iy1; py += 1) {
      for (let px = ix0; px < ix1; px += 1) {
        const idx = py * size + px;
        if (hVal > height[idx]!) {
          height[idx] = hVal;
          ao[idx] = aoVal;
        }
      }
    }
  }

  const normalCanvas = buildNormalCanvasFromHeight(height, size, 1.35);
  const aoCanvas = buildGrayscaleCanvas(ao, size);
  return {
    colorHex: 0xffffff,
    roughness: 0.84,
    metalness: 0.0,
    normalScale: 0.32,
    aoMapIntensity: 0.55,
    map: finalizeTexture(pair.canvas, true, true, owned),
    normalMap: normalCanvas ? finalizeTexture(normalCanvas, false, true, owned) : null,
    roughnessMap: null,
    metalnessMap: null,
    aoMap: aoCanvas ? finalizeTexture(aoCanvas, false, true, owned) : null,
  };
}

/**
 * 12. 潮風で色褪せた海岸木柵・ウッドデッキ材。
 */
function buildWeatheredWood(owned: THREE.Texture[]): EnoshimaPbrMaterialSpec {
  const size = 512;
  const pair = createCanvasPair(size);
  if (!pair) {
    return makeFlatSpec(0x7d6c57, 0.88, 0.0);
  }
  const noise = new PeriodicNoise2D(13001);
  const img = pair.ctx.createImageData(size, size);
  const px = img.data;
  for (let y = 0; y < size; y += 1) {
    for (let x = 0; x < size; x += 1) {
      const grain = noise.fbm(x / size, (y / size) * 8, 12, 4);
      const idx = (y * size + x) * 4;
      px[idx] = clampByte(98 + grain * 56);
      px[idx + 1] = clampByte(88 + grain * 48);
      px[idx + 2] = clampByte(72 + grain * 40);
      px[idx + 3] = 255;
    }
  }
  pair.ctx.putImageData(img, 0, 0);
  return {
    colorHex: 0xffffff,
    roughness: 0.86,
    metalness: 0.0,
    map: finalizeTexture(pair.canvas, true, true, owned),
    normalMap: null,
    roughnessMap: null,
    metalnessMap: null,
    aoMap: null,
  };
}

/**
 * 13. 駅ホーム・歩道縁の黄色点字ブロック（05/08 Street View 準拠）。
 */
function buildTactilePaving(owned: THREE.Texture[]): EnoshimaPbrMaterialSpec {
  const size = 512;
  const pair = createCanvasPair(size);
  if (!pair) {
    return makeFlatSpec(0xdcb428, 0.72, 0.02);
  }
  const ctx = pair.ctx;
  const height = new Float32Array(size * size);
  height.fill(0.45);
  ctx.fillStyle = "#d9ad24";
  ctx.fillRect(0, 0, size, size);

  ctx.strokeStyle = "rgba(110, 86, 18, 0.45)";
  ctx.lineWidth = 4;
  ctx.strokeRect(2, 2, size - 4, size - 4);
  const bumpRadius = 18;
  for (let row = 0; row < 4; row += 1) {
    for (let col = 0; col < 4; col += 1) {
      const cx = (col + 0.5) * (size / 4);
      const cy = (row + 0.5) * (size / 4);
      ctx.fillStyle = "#e8c03c";
      ctx.beginPath();
      ctx.arc(cx, cy, bumpRadius, 0, Math.PI * 2);
      ctx.fill();
      for (let py = Math.floor(cy - bumpRadius); py < Math.ceil(cy + bumpRadius); py += 1) {
        for (let px = Math.floor(cx - bumpRadius); px < Math.ceil(cx + bumpRadius); px += 1) {
          if (px < 0 || py < 0 || px >= size || py >= size) {
            continue;
          }
          const d = Math.hypot(px - cx, py - cy);
          if (d <= bumpRadius) {
            height[py * size + px] = 0.9 - (d / bumpRadius) * 0.25;
          }
        }
      }
    }
  }
  const normalCanvas = buildNormalCanvasFromHeight(height, size, 2.2);
  return {
    colorHex: 0xffffff,
    roughness: 0.74,
    metalness: 0.02,
    normalScale: 0.9,
    map: finalizeTexture(pair.canvas, true, true, owned),
    normalMap: normalCanvas ? finalizeTexture(normalCanvas, false, true, owned) : null,
    roughnessMap: null,
    metalnessMap: null,
    aoMap: null,
  };
}

/**
 * 剥がれ・ひび割れ・摩耗を透明 alpha で表現した路面標示デカールを生成する。
 */
function applyPaintWeathering(
  ctx: CanvasRenderingContext2D,
  width: number,
  height: number,
  seed: number,
  chipCount: number,
): void {
  const rng = mulberry32(seed);
  ctx.save();
  ctx.globalCompositeOperation = "destination-out";
  // タイヤ走行による剥がれ・かすれ
  for (let i = 0; i < chipCount; i += 1) {
    const x = rng() * width;
    const y = rng() * height;
    const rx = 2 + rng() * 14;
    const ry = 1 + rng() * 7;
    ctx.fillStyle = `rgba(0, 0, 0, ${(0.25 + rng() * 0.65).toFixed(2)})`;
    ctx.beginPath();
    ctx.ellipse(x, y, rx, ry, rng() * Math.PI, 0, Math.PI * 2);
    ctx.fill();
  }
  // アスファルトひび割れに沿った欠け
  ctx.strokeStyle = "rgba(0, 0, 0, 0.75)";
  ctx.lineWidth = 2.6;
  for (let c = 0; c < 12; c += 1) {
    let x = rng() * width;
    let y = rng() * height;
    let ang = rng() * Math.PI * 2;
    ctx.beginPath();
    ctx.moveTo(x, y);
    for (let s = 0; s < 10; s += 1) {
      ang += (rng() - 0.5) * 1.1;
      x += Math.cos(ang) * (12 + rng() * 26);
      y += Math.sin(ang) * (12 + rng() * 26);
      ctx.lineTo(x, y);
    }
    ctx.stroke();
  }
  ctx.restore();
}

function buildDecalTomare(owned: THREE.Texture[]): EnoshimaPbrMaterialSpec {
  const pair = createCanvasRect(512, 1024);
  if (!pair) {
    return makeFlatSpec(0xe8e8e4, 0.78, 0.0);
  }
  const { canvas, ctx } = pair;
  ctx.clearRect(0, 0, 512, 1024);
  ctx.fillStyle = "#ecece4";
  ctx.textAlign = "center";
  ctx.textBaseline = "middle";
  const chars = ["止", "ま", "れ"];
  for (let i = 0; i < chars.length; i += 1) {
    ctx.save();
    ctx.translate(256, 195 + i * 320);
    // 走行視点で読めるよう日本の法定標示と同じ縦長プロポーション
    ctx.scale(1.0, 1.48);
    ctx.font = `900 185px ${SHARP_JP_FONT_FAMILY}`;
    ctx.fillText(chars[i] ?? "", 0, 0);
    ctx.restore();
  }
  applyPaintWeathering(ctx, 512, 1024, 14001, 220);
  return {
    colorHex: 0xffffff,
    roughness: 0.78,
    metalness: 0.02,
    map: finalizeTexture(canvas, true, false, owned),
    normalMap: null,
    roughnessMap: null,
    metalnessMap: null,
    aoMap: null,
  };
}

function buildDecalStopLine(owned: THREE.Texture[]): EnoshimaPbrMaterialSpec {
  const pair = createCanvasRect(512, 128);
  if (!pair) {
    return makeFlatSpec(0xe8e8e4, 0.78, 0.0);
  }
  const { canvas, ctx } = pair;
  ctx.fillStyle = "#ebeae2";
  ctx.fillRect(0, 10, 512, 108);
  applyPaintWeathering(ctx, 512, 128, 14011, 130);
  return {
    colorHex: 0xffffff,
    roughness: 0.8,
    metalness: 0.02,
    map: finalizeTexture(canvas, true, false, owned),
    normalMap: null,
    roughnessMap: null,
    metalnessMap: null,
    aoMap: null,
  };
}

function buildDecalCrosswalk(owned: THREE.Texture[]): EnoshimaPbrMaterialSpec {
  const pair = createCanvasRect(256, 1024);
  if (!pair) {
    return makeFlatSpec(0xe8e8e4, 0.82, 0.0);
  }
  const { canvas, ctx } = pair;
  ctx.fillStyle = "#eae9e0";
  ctx.fillRect(10, 0, 236, 1024);
  applyPaintWeathering(ctx, 256, 1024, 14021, 310);
  return {
    colorHex: 0xffffff,
    roughness: 0.82,
    metalness: 0.02,
    map: finalizeTexture(canvas, true, false, owned),
    normalMap: null,
    roughnessMap: null,
    metalnessMap: null,
    aoMap: null,
  };
}

function buildDecalOrangeCenter(owned: THREE.Texture[]): EnoshimaPbrMaterialSpec {
  const pair = createCanvasRect(128, 512);
  if (!pair) {
    return makeFlatSpec(0xd98723, 0.76, 0.02);
  }
  const { canvas, ctx } = pair;
  ctx.fillStyle = "#de8a22";
  ctx.fillRect(14, 0, 100, 512);
  applyPaintWeathering(ctx, 128, 512, 14031, 95);
  return {
    colorHex: 0xffffff,
    roughness: 0.76,
    metalness: 0.02,
    map: finalizeTexture(canvas, true, true, owned),
    normalMap: null,
    roughnessMap: null,
    metalnessMap: null,
    aoMap: null,
  };
}

function buildDecalSlopeArrow(owned: THREE.Texture[]): EnoshimaPbrMaterialSpec {
  const pair = createCanvasRect(256, 1024);
  if (!pair) {
    return makeFlatSpec(0xe8e8e4, 0.8, 0.0);
  }
  const { canvas, ctx } = pair;
  ctx.fillStyle = "#ecebe4";
  ctx.beginPath();
  ctx.moveTo(128, 960);
  ctx.lineTo(34, 650);
  ctx.lineTo(94, 650);
  ctx.lineTo(94, 80);
  ctx.lineTo(162, 80);
  ctx.lineTo(162, 650);
  ctx.lineTo(222, 650);
  ctx.closePath();
  ctx.fill();
  applyPaintWeathering(ctx, 256, 1024, 14041, 140);
  return {
    colorHex: 0xffffff,
    roughness: 0.8,
    metalness: 0.02,
    map: finalizeTexture(canvas, true, false, owned),
    normalMap: null,
    roughnessMap: null,
    metalnessMap: null,
    aoMap: null,
  };
}

/**
 * 14. 江の島・仲見世通りの風化した御影石・敷石プロムナード（13_bronze_torii_nakamise.jpg 準拠、1024px フル PBR + AO）。
 */
function buildNakamisePaving(owned: THREE.Texture[]): EnoshimaPbrMaterialSpec {
  const size = DEFAULT_MAP_SIZE;
  const pair = createCanvasPair(size);
  if (!pair) {
    return makeFlatSpec(0x9a968e, 0.82, 0.02, { normalScale: 0.3, aoMapIntensity: 0.68 });
  }
  const rng = mulberry32(15011);
  const macro = new PeriodicNoise2D(15017);
  const speck = new PeriodicNoise2D(15031);
  const height = new Float32Array(size * size);
  const roughness = new Float32Array(size * size);
  const ao = new Float32Array(size * size);
  const img = pair.ctx.createImageData(size, size);
  const px = img.data;

  const rows = 8;
  const cols = 4;
  const rowH = size / rows;
  const colW = size / cols;
  const jointPx = 3;

  const stoneShade = new Float32Array(rows * (cols + 2));
  const stoneWarm = new Float32Array(rows * (cols + 2));
  for (let i = 0; i < stoneShade.length; i += 1) {
    stoneShade[i] = 128 + (rng() - 0.5) * 18;
    stoneWarm[i] = (rng() - 0.5) * 10;
  }

  for (let y = 0; y < size; y += 1) {
    const v = y / size;
    const r = Math.min(rows - 1, Math.floor(y / rowH));
    const ly = y - r * rowH;
    const off = r % 2 === 1 ? colW * 0.5 : 0;
    for (let x = 0; x < size; x += 1) {
      const u = x / size;
      const sx = (x + off) % size;
      const c = Math.min(cols - 1, Math.floor(sx / colW));
      const lx = sx - c * colW;
      const sIdx = r * (cols + 2) + c;

      const minEdge = Math.min(lx, colW - lx, ly, rowH - ly);
      const isJoint = minEdge < jointPx;
      const bevel = smoothstep(jointPx, jointPx + 5.0, minEdge);
      const nM = macro.fbm(u, v, 10, 4);
      const nG = speck.fbm(u, v, 64, 3);
      const footWear = Math.exp(-(((u - 0.5) / 0.34) ** 2)) * 0.14;
      const damp = smoothstep(0.58, 0.86, macro.sample(u, v, 4)) * 0.25;

      const i = y * size + x;
      const idx = i * 4;
      if (isJoint) {
        const jv = 76 + (nG - 0.5) * 18;
        px[idx] = clampByte(jv + 2);
        px[idx + 1] = clampByte(jv + 2);
        px[idx + 2] = clampByte(jv - 1);
        height[i] = 0.24 + (nG - 0.5) * 0.06;
        roughness[i] = 0.94;
        ao[i] = 0.44 + (nG - 0.5) * 0.06;
      } else {
        const mineral = (nM - 0.5) * 18 + (nG - 0.5) * 20;
        const base = stoneShade[sIdx]! + mineral + footWear * 18 - damp * 14;
        const warm = stoneWarm[sIdx]!;
        px[idx] = clampByte(base + warm * 0.65);
        px[idx + 1] = clampByte(base + warm * 0.35);
        px[idx + 2] = clampByte(base - warm * 0.45);
        height[i] = Math.min(1, 0.36 + bevel * (0.44 + (nG - 0.5) * 0.14));
        roughness[i] = Math.max(
          0.56,
          Math.min(0.94, 0.84 - footWear * 0.9 - damp * 0.16 + (nG - 0.5) * 0.12),
        );
        ao[i] = 0.6 + bevel * 0.4;
      }
      px[idx + 3] = 255;
    }
  }
  pair.ctx.putImageData(img, 0, 0);
  const normalCanvas = buildNormalCanvasFromHeight(height, size, 1.4);
  const roughCanvas = buildGrayscaleCanvas(roughness, size);
  const aoCanvas = buildGrayscaleCanvas(ao, size);
  return {
    colorHex: 0xffffff,
    roughness: 1.0,
    metalness: 0.02,
    normalScale: 0.32,
    aoMapIntensity: 0.68,
    map: finalizeTexture(pair.canvas, true, true, owned),
    normalMap: normalCanvas ? finalizeTexture(normalCanvas, false, true, owned) : null,
    roughnessMap: roughCanvas ? finalizeTexture(roughCanvas, false, true, owned) : null,
    metalnessMap: null,
    aoMap: aoCanvas ? finalizeTexture(aoCanvas, false, true, owned) : null,
  };
}

/**
 * 15. 稚児ヶ淵の濡れた暗色火山性凝灰岩・海食棚（16_chigogafuchi_cliff.jpg 準拠、1024px フル PBR + AO）。
 */
function buildChigogafuchiRock(owned: THREE.Texture[]): EnoshimaPbrMaterialSpec {
  const size = DEFAULT_MAP_SIZE;
  const pair = createCanvasPair(size);
  if (!pair) {
    return makeFlatSpec(0x3a3d40, 0.56, 0.04, { normalScale: 0.44, aoMapIntensity: 0.72 });
  }
  const macro = new PeriodicNoise2D(16001);
  const detail = new PeriodicNoise2D(16007);
  const pores = new PeriodicNoise2D(16033);
  const height = new Float32Array(size * size);
  const roughness = new Float32Array(size * size);
  const ao = new Float32Array(size * size);
  const img = pair.ctx.createImageData(size, size);
  const px = img.data;

  for (let y = 0; y < size; y += 1) {
    const v = y / size;
    for (let x = 0; x < size; x += 1) {
      const u = x / size;
      // 単一格子 sample() の閾値によるL字/矩形スタンプを排し、ドメインワープ多層 FBM で自然な凝灰岩地層を生成
      const warpX = (macro.fbm(u, v, 4, 3) - 0.5) * 0.14;
      const warpY = (detail.fbm(u + 0.37, v + 0.19, 4, 3) - 0.5) * 0.14;
      const nMacro = macro.fbm(u + warpX, v + warpY, 6, 4);
      const strata = Math.sin((v * 8 + nMacro * 2.4 + warpX * 2.0) * Math.PI * 2) * 0.5 + 0.5;
      const nFine = detail.fbm(u - warpY * 0.6, v + warpX * 0.6, 20, 4);
      const nMicro = pores.fbm(u + warpX * 0.5, v - warpY * 0.5, 40, 3);
      const crackWave = Math.abs(macro.fbm(u * 2.0 + warpX, v * 2.0 - warpY, 10, 4) - 0.5) * 2.0;
      const fissure = smoothstep(0.14, 0.02, crackWave) * 0.55;

      // 窪みは潮だまりの湿潤岩（低粗度 0.12..0.24）、尾根は乾いた火山凝灰岩
      const puddleMask = smoothstep(0.42, 0.22, nMacro) * (1 - fissure * 0.4);
      const dryVal =
        60 + nMacro * 30 + strata * 14 + (nFine - 0.5) * 16 + (nMicro - 0.5) * 10 - fissure * 18;
      const wetVal = 28 + nFine * 10;

      const idx = (y * size + x) * 4;
      const r = (dryVal + 4) * (1 - puddleMask) + wetVal * puddleMask;
      const g = (dryVal + 3) * (1 - puddleMask) + (wetVal + 4) * puddleMask;
      const b = (dryVal + 1) * (1 - puddleMask) + (wetVal + 8) * puddleMask;
      px[idx] = clampByte(r);
      px[idx + 1] = clampByte(g);
      px[idx + 2] = clampByte(b);
      px[idx + 3] = 255;

      const i = y * size + x;
      const dryH = Math.max(
        0.12,
        Math.min(
          1,
          0.54 +
            (nMacro - 0.5) * 0.26 +
            strata * 0.12 +
            (nFine - 0.5) * 0.16 +
            (nMicro - 0.5) * 0.08 -
            fissure * 0.18,
        ),
      );
      height[i] = dryH * (1 - puddleMask * 0.65) + 0.24 * puddleMask;
      roughness[i] =
        Math.max(0.74, Math.min(0.96, 0.85 + (1 - nFine) * 0.1 + fissure * 0.06)) *
          (1 - puddleMask) +
        (0.12 + nFine * 0.1) * puddleMask;
      ao[i] = Math.max(0.4, 0.94 - fissure * 0.26 - (1 - nMacro) * 0.16);
    }
  }
  pair.ctx.putImageData(img, 0, 0);
  const normalCanvas = buildNormalCanvasFromHeight(height, size, 1.15);
  const roughCanvas = buildGrayscaleCanvas(roughness, size);
  const aoCanvas = buildGrayscaleCanvas(ao, size);
  return {
    colorHex: 0xffffff,
    roughness: 1.0,
    metalness: 0.04,
    normalScale: 0.28,
    aoMapIntensity: 0.66,
    map: finalizeTexture(pair.canvas, true, true, owned),
    normalMap: normalCanvas ? finalizeTexture(normalCanvas, false, true, owned) : null,
    roughnessMap: roughCanvas ? finalizeTexture(roughCanvas, false, true, owned) : null,
    metalnessMap: null,
    aoMap: aoCanvas ? finalizeTexture(aoCanvas, false, true, owned) : null,
  };
}

/**
 * 16. 江の島弁天橋・歩行者プロムナードの穏やかな潮風風化タイル舗装（12_benten_bridge_approach.jpg 準拠、1024px フル PBR + AO、チェッカー感なし）。
 */
function buildBridgeTile(owned: THREE.Texture[]): EnoshimaPbrMaterialSpec {
  const size = DEFAULT_MAP_SIZE;
  const pair = createCanvasPair(size);
  if (!pair) {
    return makeFlatSpec(0x9ca2a8, 0.8, 0.02, { normalScale: 0.24, aoMapIntensity: 0.58 });
  }
  const rng = mulberry32(17011);
  const macro = new PeriodicNoise2D(17021);
  const grain = new PeriodicNoise2D(17033);
  const height = new Float32Array(size * size);
  const roughness = new Float32Array(size * size);
  const ao = new Float32Array(size * size);
  const img = pair.ctx.createImageData(size, size);
  const px = img.data;

  const rows = 8;
  const cols = 8;
  const rh = size / rows;
  const cw = size / cols;
  const jointPx = 2.5;
  const tileDelta = new Float32Array(rows * cols);
  for (let i = 0; i < tileDelta.length; i += 1) {
    // 風呂タイル感を排し ±7 程度の自然な石材ばらつきへ抑える
    tileDelta[i] = (rng() - 0.5) * 14;
  }

  for (let y = 0; y < size; y += 1) {
    const v = y / size;
    const r = Math.min(rows - 1, Math.floor(y / rh));
    const ly = y - r * rh;
    for (let x = 0; x < size; x += 1) {
      const u = x / size;
      const c = Math.min(cols - 1, Math.floor(x / cw));
      const lx = x - c * cw;
      const minEdge = Math.min(lx, cw - lx, ly, rh - ly);
      const isJoint = minEdge < jointPx;
      const bevel = smoothstep(jointPx, jointPx + 4.0, minEdge);
      const nM = macro.fbm(u, v, 8, 3);
      const nG = grain.fbm(u, v, 64, 3);
      const salt = smoothstep(0.68, 0.9, macro.sample(u, v, 12)) * 10;

      const i = y * size + x;
      const idx = i * 4;
      if (isJoint) {
        const jv = 104 + (nG - 0.5) * 14;
        px[idx] = clampByte(jv);
        px[idx + 1] = clampByte(jv + 1);
        px[idx + 2] = clampByte(jv + 2);
        height[i] = 0.28 + (nG - 0.5) * 0.05;
        roughness[i] = 0.94;
        ao[i] = 0.52;
      } else {
        const shade = 148 + tileDelta[r * cols + c]! + (nM - 0.5) * 14 + (nG - 0.5) * 12 + salt;
        px[idx] = clampByte(shade);
        px[idx + 1] = clampByte(shade + 1);
        px[idx + 2] = clampByte(shade + 3);
        height[i] = Math.min(1, 0.4 + bevel * (0.36 + (nG - 0.5) * 0.1));
        roughness[i] = Math.max(0.64, Math.min(0.92, 0.78 + (nM - 0.5) * 0.14 + (nG - 0.5) * 0.08));
        ao[i] = 0.68 + bevel * 0.32;
      }
      px[idx + 3] = 255;
    }
  }
  pair.ctx.putImageData(img, 0, 0);
  const normalCanvas = buildNormalCanvasFromHeight(height, size, 1.0);
  const roughCanvas = buildGrayscaleCanvas(roughness, size);
  const aoCanvas = buildGrayscaleCanvas(ao, size);
  return {
    colorHex: 0xffffff,
    roughness: 1.0,
    metalness: 0.02,
    normalScale: 0.24,
    aoMapIntensity: 0.58,
    map: finalizeTexture(pair.canvas, true, true, owned),
    normalMap: normalCanvas ? finalizeTexture(normalCanvas, false, true, owned) : null,
    roughnessMap: roughCanvas ? finalizeTexture(roughCanvas, false, true, owned) : null,
    metalnessMap: null,
    aoMap: aoCanvas ? finalizeTexture(aoCanvas, false, true, owned) : null,
  };
}

/**
 * 17. 江島神社の摩耗した花崗岩（御影石）石段（14_zuishinmon_vermilion_torii.jpg 準拠、1024px フル PBR + AO）。
 */
function buildShrineSteps(owned: THREE.Texture[]): EnoshimaPbrMaterialSpec {
  const size = DEFAULT_MAP_SIZE;
  const pair = createCanvasPair(size);
  if (!pair) {
    return makeFlatSpec(0x9a9891, 0.84, 0.02, { normalScale: 0.32, aoMapIntensity: 0.7 });
  }
  const noise = new PeriodicNoise2D(18013);
  const speck = new PeriodicNoise2D(18041);
  const height = new Float32Array(size * size);
  const roughness = new Float32Array(size * size);
  const ao = new Float32Array(size * size);
  const img = pair.ctx.createImageData(size, size);
  const px = img.data;

  const blockH = 128;
  for (let y = 0; y < size; y += 1) {
    const v = y / size;
    const modY = y % blockH;
    const stepEdge = Math.min(modY / blockH, 1 - modY / blockH);
    const riserBand = modY < 9 ? 1 : 0;
    const seamBevel = smoothstep(0, 12, modY);
    for (let x = 0; x < size; x += 1) {
      const u = x / size;
      const n = noise.fbm(u, v, 14, 4);
      const sp = speck.fbm(u, v, 96, 3);
      const blockXSeam = Math.min(x % 256, 256 - (x % 256));
      const xJoint = smoothstep(0, 5, blockXSeam);
      const centerWear = Math.exp(-(((u - 0.5) / 0.3) ** 2));
      const sideMoss = Math.max(smoothstep(0.18, 0.0, u), smoothstep(0.82, 1.0, u)) * 0.4;

      let r = 142 + (n - 0.5) * 24 + (sp - 0.5) * 22 + centerWear * 14;
      let g = 141 + (n - 0.5) * 22 + (sp - 0.5) * 22 + centerWear * 12;
      let b = 134 + (n - 0.5) * 20 + (sp - 0.5) * 20 + centerWear * 8;
      r = r * (1 - sideMoss) + 64 * sideMoss;
      g = g * (1 - sideMoss) + 80 * sideMoss;
      b = b * (1 - sideMoss) + 50 * sideMoss;
      const jointShade = 0.72 + 0.28 * xJoint;
      r *= jointShade;
      g *= jointShade;
      b *= jointShade;
      if (riserBand === 1) {
        r *= 0.6;
        g *= 0.6;
        b *= 0.6;
      }

      const i = y * size + x;
      const idx = i * 4;
      px[idx] = clampByte(r);
      px[idx + 1] = clampByte(g);
      px[idx + 2] = clampByte(b);
      px[idx + 3] = 255;
      height[i] =
        riserBand === 1
          ? 0.2
          : Math.min(
              1,
              (0.48 + stepEdge * 0.16 + (n - 0.5) * 0.12 + (sp - 0.5) * 0.08) *
                (0.78 + 0.22 * xJoint),
            );
      roughness[i] = Math.max(0.64, Math.min(0.95, 0.86 - centerWear * 0.16 + sideMoss * 0.12));
      ao[i] = riserBand === 1 ? 0.42 : (0.64 + seamBevel * 0.36) * (0.72 + 0.28 * xJoint);
    }
  }
  pair.ctx.putImageData(img, 0, 0);
  const normalCanvas = buildNormalCanvasFromHeight(height, size, 1.45);
  const roughCanvas = buildGrayscaleCanvas(roughness, size);
  const aoCanvas = buildGrayscaleCanvas(ao, size);
  return {
    colorHex: 0xffffff,
    roughness: 1.0,
    metalness: 0.02,
    normalScale: 0.34,
    aoMapIntensity: 0.7,
    map: finalizeTexture(pair.canvas, true, true, owned),
    normalMap: normalCanvas ? finalizeTexture(normalCanvas, false, true, owned) : null,
    roughnessMap: roughCanvas ? finalizeTexture(roughCanvas, false, true, owned) : null,
    metalnessMap: null,
    aoMap: aoCanvas ? finalizeTexture(aoCanvas, false, true, owned) : null,
  };
}

/**
 * 18. 湘南港ヨットハーバーの洗い出しコンクリート岸壁（17_yacht_harbor_promenade.jpg 準拠、1024px フル PBR + AO）。
 */
function buildHarborConcrete(owned: THREE.Texture[]): EnoshimaPbrMaterialSpec {
  const size = DEFAULT_MAP_SIZE;
  const pair = createCanvasPair(size);
  if (!pair) {
    return makeFlatSpec(0x9ea2a6, 0.88, 0.02, { normalScale: 0.34, aoMapIntensity: 0.65 });
  }
  const macro = new PeriodicNoise2D(19001);
  const aggregate = new PeriodicNoise2D(19013);
  const height = new Float32Array(size * size);
  const roughness = new Float32Array(size * size);
  const ao = new Float32Array(size * size);
  const img = pair.ctx.createImageData(size, size);
  const px = img.data;

  const slabSize = 256;
  const jointPx = 3;
  for (let y = 0; y < size; y += 1) {
    const v = y / size;
    const ly = y % slabSize;
    for (let x = 0; x < size; x += 1) {
      const u = x / size;
      const lx = x % slabSize;
      const minEdge = Math.min(lx, slabSize - lx, ly, slabSize - ly);
      const isJoint = minEdge < jointPx;
      const bevel = smoothstep(jointPx, jointPx + 5, minEdge);
      const nM = macro.fbm(u, v, 6, 4);
      const nA = aggregate.fbm(u, v, 72, 3);
      const dampPatch = smoothstep(0.6, 0.84, macro.sample(u, v, 4));
      const saltStain = smoothstep(0.68, 0.9, macro.sample(u, v, 10)) * (1 - dampPatch);
      const scuff = smoothstep(0.7, 0.92, aggregate.sample(u * 0.5, v * 2.0, 12)) * 0.14;

      const i = y * size + x;
      const idx = i * 4;
      if (isJoint) {
        const jv = 72 + (nA - 0.5) * 16;
        px[idx] = clampByte(jv);
        px[idx + 1] = clampByte(jv);
        px[idx + 2] = clampByte(jv + 2);
        height[i] = 0.22;
        roughness[i] = 0.95;
        ao[i] = 0.45;
      } else {
        const base =
          136 + (nM - 0.5) * 20 + (nA - 0.5) * 24 - dampPatch * 22 + saltStain * 18 - scuff * 28;
        px[idx] = clampByte(base + saltStain * 2);
        px[idx + 1] = clampByte(base + 1);
        px[idx + 2] = clampByte(base + 3 + dampPatch * 2);
        height[i] = Math.min(1, 0.42 + bevel * 0.25 + (nA - 0.5) * 0.22);
        roughness[i] = Math.max(
          0.54,
          Math.min(0.96, 0.88 - dampPatch * 0.28 + (nA - 0.5) * 0.1 + saltStain * 0.06),
        );
        ao[i] = 0.66 + bevel * 0.34;
      }
      px[idx + 3] = 255;
    }
  }
  pair.ctx.putImageData(img, 0, 0);
  const normalCanvas = buildNormalCanvasFromHeight(height, size, 1.4);
  const roughCanvas = buildGrayscaleCanvas(roughness, size);
  const aoCanvas = buildGrayscaleCanvas(ao, size);
  return {
    colorHex: 0xffffff,
    roughness: 1.0,
    metalness: 0.02,
    normalScale: 0.34,
    aoMapIntensity: 0.65,
    map: finalizeTexture(pair.canvas, true, true, owned),
    normalMap: normalCanvas ? finalizeTexture(normalCanvas, false, true, owned) : null,
    roughnessMap: roughCanvas ? finalizeTexture(roughCanvas, false, true, owned) : null,
    metalnessMap: null,
    aoMap: aoCanvas ? finalizeTexture(aoCanvas, false, true, owned) : null,
  };
}

/**
 * 19. サムエル・コッキング苑／片瀬江ノ島駅前の淡灰花崗岩大判敷石（15_seacandle_garden.jpg 準拠、1024px フル PBR + AO）。
 */
function buildPlazaGranite(owned: THREE.Texture[]): EnoshimaPbrMaterialSpec {
  const size = DEFAULT_MAP_SIZE;
  const pair = createCanvasPair(size);
  if (!pair) {
    return makeFlatSpec(0xc2c0ba, 0.78, 0.02, { normalScale: 0.22, aoMapIntensity: 0.56 });
  }
  const rng = mulberry32(20011);
  const macro = new PeriodicNoise2D(20021);
  const mica = new PeriodicNoise2D(20029);
  const height = new Float32Array(size * size);
  const roughness = new Float32Array(size * size);
  const ao = new Float32Array(size * size);
  const img = pair.ctx.createImageData(size, size);
  const px = img.data;

  const rows = 4;
  const cols = 4;
  const rh = size / rows;
  const cw = size / cols;
  const jointPx = 2;
  const slabDelta = new Float32Array(rows * cols);
  for (let i = 0; i < slabDelta.length; i += 1) {
    slabDelta[i] = (rng() - 0.5) * 10;
  }

  for (let y = 0; y < size; y += 1) {
    const v = y / size;
    const r = Math.min(rows - 1, Math.floor(y / rh));
    const ly = y - r * rh;
    for (let x = 0; x < size; x += 1) {
      const u = x / size;
      const c = Math.min(cols - 1, Math.floor(x / cw));
      const lx = x - c * cw;
      const minEdge = Math.min(lx, cw - lx, ly, rh - ly);
      const isJoint = minEdge < jointPx;
      const bevel = smoothstep(jointPx, jointPx + 3.5, minEdge);
      const nM = macro.fbm(u, v, 8, 3);
      const nS = mica.fbm(u, v, 88, 3);

      const i = y * size + x;
      const idx = i * 4;
      if (isJoint) {
        const jv = 118 + (nS - 0.5) * 12;
        px[idx] = clampByte(jv);
        px[idx + 1] = clampByte(jv - 1);
        px[idx + 2] = clampByte(jv - 3);
        height[i] = 0.3;
        roughness[i] = 0.92;
        ao[i] = 0.54;
      } else {
        const base = 176 + slabDelta[r * cols + c]! + (nM - 0.5) * 14 + (nS - 0.5) * 16;
        px[idx] = clampByte(base + 2);
        px[idx + 1] = clampByte(base);
        px[idx + 2] = clampByte(base - 4);
        height[i] = Math.min(1, 0.44 + bevel * (0.34 + (nS - 0.5) * 0.08));
        roughness[i] = Math.max(0.58, Math.min(0.88, 0.74 + (nM - 0.5) * 0.14 + (nS - 0.5) * 0.08));
        ao[i] = 0.7 + bevel * 0.3;
      }
      px[idx + 3] = 255;
    }
  }
  pair.ctx.putImageData(img, 0, 0);
  const normalCanvas = buildNormalCanvasFromHeight(height, size, 0.9);
  const roughCanvas = buildGrayscaleCanvas(roughness, size);
  const aoCanvas = buildGrayscaleCanvas(ao, size);
  return {
    colorHex: 0xffffff,
    roughness: 1.0,
    metalness: 0.02,
    normalScale: 0.22,
    aoMapIntensity: 0.56,
    map: finalizeTexture(pair.canvas, true, true, owned),
    normalMap: normalCanvas ? finalizeTexture(normalCanvas, false, true, owned) : null,
    roughnessMap: roughCanvas ? finalizeTexture(roughCanvas, false, true, owned) : null,
    metalnessMap: null,
    aoMap: aoCanvas ? finalizeTexture(aoCanvas, false, true, owned) : null,
  };
}

let cachedSuite: EnoshimaTextureSuite | null = null;

/**
 * 江ノ島・鎌倉高校前エリアの共有 PBR テクスチャスイートを取得する（遅延生成＆キャッシュ）。
 */
export function getEnoshimaTextures(): EnoshimaTextureSuite {
  if (cachedSuite !== null) {
    return cachedSuite;
  }
  const owned: THREE.Texture[] = [];
  const isProcedural = canUseCanvas();

  cachedSuite = {
    isProcedural,
    asphalt: buildCoastalAsphalt(owned),
    retainingConcrete: buildRetainingConcrete(owned),
    stoneWall: buildStoneWall(owned),
    brickWall: buildBrickWall(owned),
    ballast: buildBallast(owned),
    sleepers: buildSleepers(owned),
    // 輝いたレール踏面（0.16 / 0.92）と錆びた腹部・ウェブ（0.80 / 0.35）
    railHead: makeFlatSpec(0xcfd4d9, 0.16, 0.92),
    railWeb: makeFlatSpec(0x5c3624, 0.8, 0.35),
    galvanizedMetal: buildGalvanizedMetal(owned),
    beachSand: buildBeachSand(owned, false),
    wetBeachSand: buildBeachSand(owned, true),
    crossingDeck: buildCrossingDeck(owned),
    cliffRock: buildCliffRock(owned),
    coastalFoliage: buildCoastalFoliage(owned),
    weatheredWood: buildWeatheredWood(owned),
    tactilePaving: buildTactilePaving(owned),
    decalTomare: buildDecalTomare(owned),
    decalStopLine: buildDecalStopLine(owned),
    decalCrosswalk: buildDecalCrosswalk(owned),
    decalOrangeCenter: buildDecalOrangeCenter(owned),
    decalSlopeArrow: buildDecalSlopeArrow(owned),
    nakamisePaving: buildNakamisePaving(owned),
    chigogafuchiRock: buildChigogafuchiRock(owned),
    bridgeTile: buildBridgeTile(owned),
    shrineSteps: buildShrineSteps(owned),
    harborConcrete: buildHarborConcrete(owned),
    plazaGranite: buildPlazaGranite(owned),
    dispose: () => {
      for (const tex of owned) {
        tex.dispose();
      }
      owned.length = 0;
      cachedSuite = null;
    },
  };
  return cachedSuite;
}

export function disposeEnoshimaTextures(): void {
  if (cachedSuite === null) {
    return;
  }
  cachedSuite.dispose();
}

/**
 * PBR スペックから repeat 付きの `MeshStandardMaterial` を生成する。
 */
export function createEnoshimaStandardMaterial(
  spec: EnoshimaPbrMaterialSpec,
  options?: {
    readonly repeatX?: number;
    readonly repeatY?: number;
    readonly side?: THREE.Side;
    readonly colorOverride?: number;
    readonly roughnessOverride?: number;
    readonly metalnessOverride?: number;
    readonly normalScaleOverride?: number;
    readonly transparent?: boolean;
    readonly alphaTest?: number;
    readonly polygonOffset?: boolean;
  },
): THREE.MeshStandardMaterial {
  const rx = options?.repeatX ?? spec.repeatX ?? 1;
  const ry = options?.repeatY ?? spec.repeatY ?? 1;

  const configureClone = (tex: THREE.CanvasTexture | null): THREE.Texture | null => {
    if (!tex) {
      return null;
    }
    const needsCustomRepeat = Math.abs(rx - 1) > 1e-4 || Math.abs(ry - 1) > 1e-4;
    if (!needsCustomRepeat) {
      return tex;
    }
    // Why not 共有元 repeat を直接書き換えないか: 他マテリアルで別タイル密度を使うため。
    const cloned = tex.clone();
    cloned.repeat.set(rx, ry);
    applyTextureAnisotropy(cloned, "ground", { ensureTrilinearMipmaps: true });
    return cloned;
  };

  const mat = new THREE.MeshStandardMaterial({
    color: options?.colorOverride ?? spec.colorHex,
    map: configureClone(spec.map),
    normalMap: configureClone(spec.normalMap),
    roughnessMap: configureClone(spec.roughnessMap),
    metalnessMap: configureClone(spec.metalnessMap),
    aoMap: configureClone(spec.aoMap),
    roughness: options?.roughnessOverride ?? spec.roughness,
    metalness: options?.metalnessOverride ?? spec.metalness,
    side: options?.side ?? THREE.FrontSide,
    transparent: options?.transparent ?? false,
    alphaTest: options?.alphaTest ?? 0,
    polygonOffset: options?.polygonOffset ?? false,
    polygonOffsetFactor: options?.polygonOffset ? -2 : 0,
    polygonOffsetUnits: options?.polygonOffset ? -2 : 0,
  });

  const resolvedNormalScale = options?.normalScaleOverride ?? spec.normalScale;
  if (resolvedNormalScale !== undefined) {
    mat.normalScale.set(resolvedNormalScale, resolvedNormalScale);
  }
  if (spec.aoMapIntensity !== undefined) {
    mat.aoMapIntensity = spec.aoMapIntensity;
  }
  return mat;
}

/**
 * 路面標示デカール専用の透過ポリゴンオフセットマテリアルを生成する。
 */
export function createEnoshimaDecalMaterial(
  spec: EnoshimaPbrMaterialSpec,
  repeatY = 1,
): THREE.MeshStandardMaterial {
  return createEnoshimaStandardMaterial(spec, {
    repeatX: 1,
    repeatY,
    transparent: true,
    alphaTest: 0.08,
    polygonOffset: true,
  });
}
