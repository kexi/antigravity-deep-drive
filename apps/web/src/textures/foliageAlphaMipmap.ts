import * as THREE from "three";

export const DEFAULT_FOLIAGE_ALPHA_TEST = 0.45;
export const DEFAULT_FOLIAGE_MIP_MAX_SCALE = 4.0;
export const DEFAULT_FOLIAGE_MIP_SEARCH_STEPS = 10;

export interface AlphaMipLevel {
  readonly data: Uint8Array;
  readonly width: number;
  readonly height: number;
}

export interface AlphaCoverageMipOptions {
  readonly alphaTest?: number;
  readonly binarySearchSteps?: number;
  readonly edgeBleed?: boolean;
  readonly edgeBleedIterations?: number;
  readonly maxScale?: number;
}

export interface AlphaCoverageMipResult {
  readonly mipmaps: AlphaMipLevel[];
  readonly targetCoverage: number;
  readonly levelCoverages: number[];
  readonly levelScales: number[];
}

export interface FoliageCutoutMaterialOptions {
  readonly alphaTest?: number;
  readonly msaaSamples?: number;
  readonly preserveMipCoverage?: boolean;
  readonly maxAnisotropy?: number;
}

export interface FoliageCutoutMaterialResult {
  readonly alphaCoverageTexture: THREE.DataTexture | null;
  readonly appliedAlphaTest: number;
  readonly appliedAlphaToCoverage: boolean;
}

/**
 * 指定された RGBA バッファの alpha coverage（`alpha / 255 >= alphaTest` を満たす画素割合）を算出する。
 */
export function computeAlphaCoverage(
  rgba: Uint8Array | Uint8ClampedArray,
  alphaTest = DEFAULT_FOLIAGE_ALPHA_TEST,
): number {
  const pixelCount = Math.floor(rgba.length / 4);
  const isEmpty = pixelCount <= 0;
  if (isEmpty) {
    return 0;
  }
  const thresholdByte = Math.round(THREE.MathUtils.clamp(alphaTest, 0.01, 0.99) * 255);
  let covered = 0;
  for (let i = 3; i < rgba.length; i += 4) {
    if (rgba[i]! >= thresholdByte) {
      covered += 1;
    }
  }
  return covered / pixelCount;
}

/**
 * 透明背景画素（`alpha < alphaThreshold`）の RGB へ隣接不透明画素の平均色を滲ませる（エッジブリーディング）。
 *
 * Why not 元の透明画素 RGB=(0,0,0) のまま残さないか:
 * バイリニア補間やハードウェアミップ縮小で葉の輪郭と透明背景の黒 (0,0,0) が混ざると、
 * 葉カード周囲に不自然な黒い縁取り（dark halo / fringe）が出るため。
 */
export function dilateTransparentRgb(
  rgba: Uint8Array | Uint8ClampedArray,
  width: number,
  height: number,
  alphaThreshold = 16,
  iterations = 3,
): Uint8Array {
  const out = new Uint8Array(rgba.length);
  out.set(rgba);

  const isInvalidSize = width <= 0 || height <= 0 || out.length < width * height * 4;
  if (isInvalidSize) {
    return out;
  }

  const pixelCount = width * height;
  const filled = new Uint8Array(pixelCount);
  for (let p = 0; p < pixelCount; p += 1) {
    filled[p] = out[p * 4 + 3]! >= alphaThreshold ? 1 : 0;
  }

  const safeIterations = Math.max(0, Math.min(8, Math.floor(iterations)));
  for (let iter = 0; iter < safeIterations; iter += 1) {
    const nextFilled = new Uint8Array(filled);
    const prevRgb = new Uint8Array(out);
    let anyUpdated = false;

    for (let y = 0; y < height; y += 1) {
      for (let x = 0; x < width; x += 1) {
        const pIdx = y * width + x;
        if (filled[pIdx] === 1) {
          continue;
        }
        let sumR = 0;
        let sumG = 0;
        let sumB = 0;
        let count = 0;

        for (let dy = -1; dy <= 1; dy += 1) {
          const ny = y + dy;
          if (ny < 0 || ny >= height) {
            continue;
          }
          for (let dx = -1; dx <= 1; dx += 1) {
            if (dx === 0 && dy === 0) {
              continue;
            }
            const nx = x + dx;
            if (nx < 0 || nx >= width) {
              continue;
            }
            const nIdx = ny * width + nx;
            if (filled[nIdx] === 1) {
              const base = nIdx * 4;
              sumR += prevRgb[base]!;
              sumG += prevRgb[base + 1]!;
              sumB += prevRgb[base + 2]!;
              count += 1;
            }
          }
        }

        if (count > 0) {
          const dst = pIdx * 4;
          out[dst] = Math.round(sumR / count);
          out[dst + 1] = Math.round(sumG / count);
          out[dst + 2] = Math.round(sumB / count);
          nextFilled[pIdx] = 1;
          anyUpdated = true;
        }
      }
    }

    filled.set(nextFilled);
    if (!anyUpdated) {
      break;
    }
  }

  return out;
}

/**
 * 1 段下のミップレベルを生成する。
 * - RGB は alpha 重み付きボックス平均で透明背景の混入を防止。
 * - Alpha は通常ボックス平均の浮動小数点配列として返し、後段の coverage 再スケールへ渡す。
 */
function downsampleLevelWithAlphaWeight(
  src: Uint8Array,
  srcW: number,
  srcH: number,
): {
  readonly dstRgba: Uint8Array;
  readonly rawAlphas: Float32Array;
  readonly dstW: number;
  readonly dstH: number;
} {
  const dstW = Math.max(1, srcW >> 1);
  const dstH = Math.max(1, srcH >> 1);
  const dstRgba = new Uint8Array(dstW * dstH * 4);
  const rawAlphas = new Float32Array(dstW * dstH);

  for (let y = 0; y < dstH; y += 1) {
    const sy0 = Math.min(srcH - 1, y * 2);
    const sy1 = Math.min(srcH - 1, sy0 + 1);
    for (let x = 0; x < dstW; x += 1) {
      const sx0 = Math.min(srcW - 1, x * 2);
      const sx1 = Math.min(srcW - 1, sx0 + 1);

      const sampleIndices = [
        (sy0 * srcW + sx0) * 4,
        (sy0 * srcW + sx1) * 4,
        (sy1 * srcW + sx0) * 4,
        (sy1 * srcW + sx1) * 4,
      ];

      let sumA = 0;
      let sumWeight = 0;
      let sumR = 0;
      let sumG = 0;
      let sumB = 0;
      let fallbackR = 0;
      let fallbackG = 0;
      let fallbackB = 0;

      for (let k = 0; k < 4; k += 1) {
        const idx = sampleIndices[k]!;
        const r = src[idx]!;
        const g = src[idx + 1]!;
        const b = src[idx + 2]!;
        const a = src[idx + 3]!;
        sumA += a;
        fallbackR += r;
        fallbackG += g;
        fallbackB += b;
        if (a > 0) {
          sumR += r * a;
          sumG += g * a;
          sumB += b * a;
          sumWeight += a;
        }
      }

      const dstPixel = y * dstW + x;
      const dstIdx = dstPixel * 4;
      if (sumWeight > 0) {
        dstRgba[dstIdx] = Math.round(sumR / sumWeight);
        dstRgba[dstIdx + 1] = Math.round(sumG / sumWeight);
        dstRgba[dstIdx + 2] = Math.round(sumB / sumWeight);
      } else {
        dstRgba[dstIdx] = Math.round(fallbackR * 0.25);
        dstRgba[dstIdx + 1] = Math.round(fallbackG * 0.25);
        dstRgba[dstIdx + 2] = Math.round(fallbackB * 0.25);
      }

      const avgAlphaNorm = sumA / (4 * 255);
      rawAlphas[dstPixel] = avgAlphaNorm;
      dstRgba[dstIdx + 3] = Math.round(avgAlphaNorm * 255);
    }
  }

  return { dstRgba, rawAlphas, dstW, dstH };
}

/**
 * 葉カードテクスチャの全ミップレベル（Level 0 → 1x1）を生成し、
 * 各ミップレベルの alpha coverage（`alpha >= alphaTest` 割合）が Level 0 と一致するよう
 * 二分探索で alpha チャンネルを再スケールする（Castano 2010 "Computing Alpha Mipmaps" 方式）。
 *
 * Why not WebGL 自動ミップ生成 (`gl.generateMipmap`) に任せないか:
 * 単純なボックス平均では遠方ミップで葉（alpha=1）と隙間（alpha=0）が平均化され
 * 多くの画素が `alphaTest`（0.45）未満へ落ち込むため、遠景の樹冠が急激に痩せてハゲてしまうため。
 */
export function buildAlphaCoveragePreservingMipmaps(
  baseRgba: Uint8Array | Uint8ClampedArray,
  width: number,
  height: number,
  options: AlphaCoverageMipOptions = {},
): AlphaCoverageMipResult {
  const alphaTest = THREE.MathUtils.clamp(
    options.alphaTest ?? DEFAULT_FOLIAGE_ALPHA_TEST,
    0.05,
    0.95,
  );
  const searchSteps = Math.max(
    4,
    Math.min(16, Math.floor(options.binarySearchSteps ?? DEFAULT_FOLIAGE_MIP_SEARCH_STEPS)),
  );
  const maxScale = Math.max(1.0, options.maxScale ?? DEFAULT_FOLIAGE_MIP_MAX_SCALE);
  const shouldBleedEdges = options.edgeBleed ?? true;
  const bleedIterations = options.edgeBleedIterations ?? 3;

  const level0Data = shouldBleedEdges
    ? dilateTransparentRgb(baseRgba, width, height, 16, bleedIterations)
    : new Uint8Array(baseRgba);
  const targetCoverage = computeAlphaCoverage(level0Data, alphaTest);

  const mipmaps: AlphaMipLevel[] = [{ data: level0Data, width, height }];
  const levelCoverages: number[] = [targetCoverage];
  const levelScales: number[] = [1.0];

  // 完全不透明または完全透明なら再スケール不要だが、標準ミップチェーン自体は生成する
  const shouldRescaleAlpha = targetCoverage > 0.001 && targetCoverage < 0.999;

  // Why 常に level 0 ではなく直前レベル（未再スケール alpha を保持した作業バッファ）から縮小するか:
  // 前段で増幅済みの alpha をさらに縮小・増幅し続けると低解像度ミップで飽和誤差が累積するため、
  // ダウンサンプリング元は未再スケールの平均 alpha を持つ基準ピラミッドから進める。
  let prevUnscaledRgba = level0Data;
  let curW = width;
  let curH = height;

  while (curW > 1 || curH > 1) {
    const { dstRgba, rawAlphas, dstW, dstH } = downsampleLevelWithAlphaWeight(
      prevUnscaledRgba,
      curW,
      curH,
    );

    const nextUnscaledRgba = new Uint8Array(dstRgba);
    let chosenScale = 1.0;

    if (shouldRescaleAlpha && dstW * dstH >= 4) {
      let lo = 0.25;
      let hi = maxScale;
      const pixelCount = rawAlphas.length;
      for (let step = 0; step < searchSteps; step += 1) {
        const mid = (lo + hi) * 0.5;
        let covered = 0;
        for (let p = 0; p < pixelCount; p += 1) {
          if (rawAlphas[p]! * mid >= alphaTest) {
            covered += 1;
          }
        }
        const coverage = covered / pixelCount;
        if (coverage < targetCoverage) {
          lo = mid;
        } else {
          hi = mid;
        }
      }
      chosenScale = (lo + hi) * 0.5;
      for (let p = 0; p < pixelCount; p += 1) {
        const scaled = Math.min(255, Math.max(0, Math.round(rawAlphas[p]! * chosenScale * 255)));
        dstRgba[p * 4 + 3] = scaled;
      }
    } else if (shouldRescaleAlpha) {
      // 1x1 / 2x1 等の極小ミップは targetCoverage が高ければ消えないよう最低 alpha を底上げ
      for (let p = 0; p < rawAlphas.length; p += 1) {
        const boost =
          targetCoverage >= 0.35 ? Math.max(rawAlphas[p]!, alphaTest + 0.08) : rawAlphas[p]!;
        dstRgba[p * 4 + 3] = Math.min(255, Math.max(0, Math.round(boost * 255)));
      }
    }

    mipmaps.push({ data: dstRgba, width: dstW, height: dstH });
    levelCoverages.push(computeAlphaCoverage(dstRgba, alphaTest));
    levelScales.push(Number(chosenScale.toFixed(4)));

    prevUnscaledRgba = nextUnscaledRgba;
    curW = dstW;
    curH = dstH;
  }

  return {
    mipmaps,
    targetCoverage,
    levelCoverages,
    levelScales,
  };
}

/**
 * Three.js テクスチャ（`DataTexture` / `CanvasTexture` / GLB 読み込み済み `Texture`）から
 * RGBA ピクセル配列と寸法を抽出する。
 */
function extractTextureRgba(source: THREE.Texture): {
  readonly data: Uint8Array | Uint8ClampedArray;
  readonly width: number;
  readonly height: number;
} | null {
  const image = source.image as
    | {
        data?: Uint8Array | Uint8ClampedArray;
        width?: number;
        height?: number;
        naturalWidth?: number;
        naturalHeight?: number;
      }
    | null
    | undefined;
  if (!image) {
    return null;
  }

  const width = image.naturalWidth ?? image.width ?? 0;
  const height = image.naturalHeight ?? image.height ?? 0;
  const isInvalidDim = width <= 0 || height <= 0;
  if (isInvalidDim) {
    return null;
  }

  // DataTexture / ImageData 相当: 直接 RGBA 配列を参照
  const hasRawData = image.data instanceof Uint8Array || image.data instanceof Uint8ClampedArray;
  if (hasRawData && image.data!.length >= width * height * 4) {
    return { data: image.data!, width, height };
  }

  // ブラウザ環境（HTMLImageElement / HTMLCanvasElement / ImageBitmap）: Canvas2D で RGBA 読み出し
  const hasDocument = typeof document !== "undefined";
  if (!hasDocument) {
    return null;
  }
  try {
    const canvas = document.createElement("canvas");
    canvas.width = width;
    canvas.height = height;
    const ctx = canvas.getContext("2d", { willReadFrequently: true });
    if (!ctx) {
      return null;
    }
    ctx.clearRect(0, 0, width, height);
    ctx.drawImage(image as CanvasImageSource, 0, 0, width, height);
    const imgData = ctx.getImageData(0, 0, width, height);
    return { data: imgData.data, width, height };
  } catch {
    return null;
  }
}

/**
 * 既存の葉カード RGBA テクスチャから、alpha coverage 保存ミップチェーンを組み込んだ
 * `THREE.DataTexture` を生成する（遠景で樹冠が痩せる問題の根本対策）。
 *
 * - 既に alpha coverage ミップ化済みの場合は null を返して重複生成を防止する。
 * - ピクセルに透過領域が存在しない（完全不透明テクスチャ）場合も不要なコピーを避けて null を返す。
 */
export function createAlphaCoveragePreservingTexture(
  source: THREE.Texture | null | undefined,
  options: AlphaCoverageMipOptions & { readonly anisotropy?: number } = {},
): THREE.DataTexture | null {
  if (!source) {
    return null;
  }
  const isAlreadyProcessed = source.userData?.hasAlphaCoverageMipmaps === true;
  if (isAlreadyProcessed) {
    return null;
  }

  const extracted = extractTextureRgba(source);
  if (!extracted) {
    return null;
  }

  const alphaTest = options.alphaTest ?? DEFAULT_FOLIAGE_ALPHA_TEST;
  const initialCoverage = computeAlphaCoverage(extracted.data, alphaTest);
  const isOpaqueOrEmpty = initialCoverage <= 0.001 || initialCoverage >= 0.999;
  if (isOpaqueOrEmpty) {
    return null;
  }

  const result = buildAlphaCoveragePreservingMipmaps(
    extracted.data,
    extracted.width,
    extracted.height,
    {
      ...options,
      alphaTest,
    },
  );

  const level0 = result.mipmaps[0]!;
  const tex = new THREE.DataTexture(
    level0.data,
    level0.width,
    level0.height,
    THREE.RGBAFormat,
    THREE.UnsignedByteType,
  );
  tex.name = `${source.name || "FoliageCutout"}_AlphaMip`;
  tex.colorSpace = source.colorSpace || THREE.SRGBColorSpace;
  tex.flipY = source.flipY;
  tex.wrapS = source.wrapS;
  tex.wrapT = source.wrapT;
  tex.repeat.copy(source.repeat);
  tex.offset.copy(source.offset);
  tex.center.copy(source.center);
  tex.rotation = source.rotation;
  tex.minFilter = THREE.LinearMipmapLinearFilter;
  tex.magFilter = THREE.LinearFilter;
  tex.anisotropy = Math.max(1, options.anisotropy ?? source.anisotropy ?? 4);
  tex.generateMipmaps = false;
  tex.mipmaps = result.mipmaps.map((m) => ({
    data: m.data,
    width: m.width,
    height: m.height,
  })) as unknown as THREE.Texture["mipmaps"];
  tex.userData = {
    ...tex.userData,
    hasAlphaCoverageMipmaps: true,
    alphaCoverageTarget: result.targetCoverage,
    alphaCoverageMipCount: result.mipmaps.length,
    alphaCoverageScales: result.levelScales,
  };
  tex.needsUpdate = true;
  return tex;
}

/**
 * 葉カードマテリアルを `transparent: false` + `alphaTest (0.4〜0.5)` + `alphaToCoverage`（MSAA連動）+
 * alpha coverage 保存ミップテクスチャ構成へ一括整備する。
 */
export function configureFoliageCutoutMaterial(
  material: THREE.MeshStandardMaterial,
  options: FoliageCutoutMaterialOptions = {},
): FoliageCutoutMaterialResult {
  const alphaTest = THREE.MathUtils.clamp(
    options.alphaTest ?? DEFAULT_FOLIAGE_ALPHA_TEST,
    0.4,
    0.5,
  );
  const msaaSamples = options.msaaSamples ?? 4;
  const shouldUseAlphaToCoverage = msaaSamples > 0;
  const shouldPreserveMips = options.preserveMipCoverage ?? true;

  material.transparent = false;
  material.alphaTest = alphaTest;
  material.alphaToCoverage = shouldUseAlphaToCoverage;
  material.depthWrite = true;
  material.side = THREE.DoubleSide;
  material.userData = {
    ...material.userData,
    isFoliageCutoutMaterial: true,
    foliageAlphaTest: alphaTest,
  };

  let alphaCoverageTexture: THREE.DataTexture | null = null;
  if (shouldPreserveMips && material.map) {
    alphaCoverageTexture = createAlphaCoveragePreservingTexture(material.map, {
      alphaTest,
      anisotropy: options.maxAnisotropy ?? Math.max(4, material.map.anisotropy),
    });
    if (alphaCoverageTexture) {
      material.map = alphaCoverageTexture;
    }
  }
  material.needsUpdate = true;

  return {
    alphaCoverageTexture,
    appliedAlphaTest: alphaTest,
    appliedAlphaToCoverage: shouldUseAlphaToCoverage,
  };
}

/**
 * MSAA サンプル数変更（品質プリセット High/Medium/Low 切替）に応じて
 * 葉カットアウトマテリアルの `alphaToCoverage` を安全に同期する。
 */
export function syncFoliageCutoutAlphaToCoverage(
  material: THREE.Material,
  msaaSamples: number,
): boolean {
  const isCutout = material.userData?.isFoliageCutoutMaterial === true;
  if (!isCutout) {
    return false;
  }
  const nextAlphaToCoverage = msaaSamples > 0;
  const hasChanged = material.alphaToCoverage !== nextAlphaToCoverage;
  if (hasChanged) {
    material.alphaToCoverage = nextAlphaToCoverage;
    material.needsUpdate = true;
  }
  return hasChanged;
}
