import { describe, expect, it } from "vitest";
import * as THREE from "three";
import {
  GRAPHICS_QUALITY_ORDER,
  GRAPHICS_QUALITY_PRESETS,
  computeScaledRenderDimensions,
  getGraphicsQualityPreset,
  getNextGraphicsQuality,
  isGraphicsQuality,
  parseGraphicsQualityQuery,
} from "../core/graphicsQuality";
import type { GraphicsQuality } from "../types";

describe("GraphicsQuality - 三段階グラフィック品質プリセットと解像度スケーリング", () => {
  it("high / medium / low の各プリセットで負荷パラメータが段階的に軽量化されていることを保証する", () => {
    expect(GRAPHICS_QUALITY_ORDER).toEqual(["high", "medium", "low"]);

    const high = GRAPHICS_QUALITY_PRESETS.high;
    const medium = GRAPHICS_QUALITY_PRESETS.medium;
    const low = GRAPHICS_QUALITY_PRESETS.low;

    // DPR・レンダースケール・シャドウ・雲・雨・ミラー解像度が high > medium > low で単調減少
    expect(high.maxPixelRatio).toBeGreaterThan(medium.maxPixelRatio);
    expect(medium.maxPixelRatio).toBeGreaterThan(low.maxPixelRatio);

    expect(high.renderScale).toBeGreaterThan(medium.renderScale);
    expect(medium.renderScale).toBeGreaterThan(low.renderScale);

    expect(high.shadowMapSize).toBeGreaterThan(medium.shadowMapSize);
    expect(medium.shadowMapSize).toBeGreaterThan(low.shadowMapSize);
    expect(high.shadowsEnabled).toBe(true);
    expect(medium.shadowsEnabled).toBe(true);
    expect(low.shadowsEnabled).toBe(false);
    expect(high.shadowMapType).toBe(THREE.PCFShadowMap);
    expect(medium.shadowMapType).toBe(THREE.PCFShadowMap);
    expect(low.shadowMapType).toBe(THREE.BasicShadowMap);

    // CSM（Cascaded Shadow Maps）カスケード数・maxFar・解像度の段階化
    expect(high.csmEnabled).toBe(true);
    expect(medium.csmEnabled).toBe(true);
    expect(low.csmEnabled).toBe(false);
    expect(high.csmCascades).toBe(4);
    expect(medium.csmCascades).toBe(3);
    expect(low.csmCascades).toBe(0);
    expect(high.csmMaxFar).toBeGreaterThanOrEqual(400);
    expect(high.csmMaxFar).toBeLessThanOrEqual(600);
    expect(high.csmMaxFar).toBeGreaterThan(medium.csmMaxFar);
    expect(medium.csmMaxFar).toBeGreaterThanOrEqual(400);
    expect(low.csmMaxFar).toBe(0);
    expect(high.csmShadowMapSize).toBe(2048);
    expect(medium.csmShadowMapSize).toBe(1024);
    expect(low.csmShadowMapSize).toBe(512);

    expect(high.cloudMarchSteps).toBeGreaterThan(medium.cloudMarchSteps);
    expect(medium.cloudMarchSteps).toBeGreaterThan(low.cloudMarchSteps);
    expect(high.cloudSunSteps).toBeGreaterThan(medium.cloudSunSteps);
    expect(medium.cloudSunSteps).toBeGreaterThan(low.cloudSunSteps);

    // PMREM IBL ベイクコスト制御（雲レイマーチステップ・ぼかし半径）の段階化
    expect(high.iblCloudMarchSteps).toBeGreaterThan(medium.iblCloudMarchSteps);
    expect(medium.iblCloudMarchSteps).toBeGreaterThan(low.iblCloudMarchSteps);
    expect(high.iblCloudSunSteps).toBeGreaterThanOrEqual(medium.iblCloudSunSteps);
    expect(medium.iblCloudSunSteps).toBeGreaterThanOrEqual(low.iblCloudSunSteps);
    expect(high.iblSigma).toBeLessThanOrEqual(medium.iblSigma);
    expect(medium.iblSigma).toBeLessThanOrEqual(low.iblSigma);

    expect(high.rainParticleCount).toBeGreaterThan(medium.rainParticleCount);
    expect(medium.rainParticleCount).toBeGreaterThan(low.rainParticleCount);
    expect(high.rainSplashCount).toBeGreaterThan(medium.rainSplashCount);
    expect(medium.rainSplashCount).toBeGreaterThan(low.rainSplashCount);
    expect(low.rainSplashCount).toBe(0);

    // ミラー描画間引き間隔は high < medium < low（低品質ほど間引き大）
    expect(high.mirrorRenderInterval).toBeLessThan(medium.mirrorRenderInterval);
    expect(medium.mirrorRenderInterval).toBeLessThan(low.mirrorRenderInterval);
    expect(high.mirrorRenderWidth).toBeGreaterThan(medium.mirrorRenderWidth);
    expect(medium.mirrorRenderWidth).toBeGreaterThan(low.mirrorRenderWidth);

    // MSAA サンプル数・FXAA・ポストプロセス制御
    expect(high.msaaSamples).toBe(4);
    expect(medium.msaaSamples).toBe(2);
    expect(low.msaaSamples).toBe(0);
    expect(high.msaaSamples).toBeGreaterThan(medium.msaaSamples);
    expect(medium.msaaSamples).toBeGreaterThan(low.msaaSamples);
    expect(high.postProcessFxaa).toBe(false);
    expect(medium.postProcessFxaa).toBe(true);
    expect(low.postProcessFxaa).toBe(false);

    // GTAO（Ground-Truth AO）プリセット連動（High=フル解像度 / Medium=1/2解像度 / Low=OFF）
    expect(high.postProcessGtao).toBe(true);
    expect(medium.postProcessGtao).toBe(true);
    expect(low.postProcessGtao).toBe(false);
    expect(high.gtaoResolutionScale).toBe(1.0);
    expect(medium.gtaoResolutionScale).toBe(0.5);
    expect(low.gtaoResolutionScale).toBe(0.0);
    expect(high.gtaoSamples).toBeGreaterThan(medium.gtaoSamples);
    expect(medium.gtaoSamples).toBeGreaterThan(low.gtaoSamples);
    expect(high.gtaoPdSamples).toBeGreaterThan(medium.gtaoPdSamples);
    expect(medium.gtaoPdSamples).toBeGreaterThan(low.gtaoPdSamples);

    expect(high.postProcessLensFlare).toBe(true);
    expect(high.postProcessMotionBlur).toBe(true);
    expect(high.postProcessColorGrading).toBe(true);
    expect(high.postProcessFilmFinish).toBe(true);
    expect(high.filmFinishChromaticAberration).toBe(true);
    expect(high.planarReflectionEnabled).toBe(true);
    expect(high.planarReflectionScale).toBe(0.5);
    expect(high.planarReflectionMaxFar).toBeGreaterThan(medium.planarReflectionMaxFar);

    expect(medium.postProcessLensFlare).toBe(true);
    expect(medium.postProcessMotionBlur).toBe(false);
    expect(medium.postProcessColorGrading).toBe(true);
    expect(medium.postProcessFilmFinish).toBe(true);
    expect(medium.filmFinishChromaticAberration).toBe(false);
    expect(medium.planarReflectionEnabled).toBe(true);
    expect(medium.planarReflectionScale).toBe(0.25);
    expect(medium.planarReflectionMaxFar).toBeGreaterThan(0);

    expect(low.postProcessLensFlare).toBe(false);
    expect(low.postProcessMotionBlur).toBe(false);
    expect(low.postProcessColorGrading).toBe(false);
    expect(low.postProcessFilmFinish).toBe(false);
    expect(low.filmFinishChromaticAberration).toBe(false);
    expect(low.planarReflectionEnabled).toBe(false);
    expect(low.planarReflectionScale).toBe(0.0);
    expect(low.planarReflectionMaxFar).toBe(0);
  });

  it("isGraphicsQuality / getGraphicsQualityPreset / getNextGraphicsQuality が正常値・巡回・不正値フォールバックを正しく処理することを保証する", () => {
    expect(isGraphicsQuality("high")).toBe(true);
    expect(isGraphicsQuality("medium")).toBe(true);
    expect(isGraphicsQuality("low")).toBe(true);
    expect(isGraphicsQuality("ultra")).toBe(false);
    expect(isGraphicsQuality("")).toBe(false);
    expect(isGraphicsQuality(null)).toBe(false);
    expect(isGraphicsQuality(123)).toBe(false);

    expect(getGraphicsQualityPreset("medium")).toBe(GRAPHICS_QUALITY_PRESETS.medium);
    expect(getGraphicsQualityPreset("invalid" as GraphicsQuality)).toBe(
      GRAPHICS_QUALITY_PRESETS.high,
    );

    expect(getNextGraphicsQuality("high")).toBe("medium");
    expect(getNextGraphicsQuality("medium")).toBe("low");
    expect(getNextGraphicsQuality("low")).toBe("high");
    expect(getNextGraphicsQuality("unknown" as GraphicsQuality)).toBe("high");
  });

  it("parseGraphicsQualityQuery が graphics / quality パラメータ・エイリアス・日本語表記・不正値フォールバックを正確に解決することを保証する", () => {
    expect(parseGraphicsQualityQuery("?graphics=high")).toBe("high");
    expect(parseGraphicsQualityQuery("?graphics=medium")).toBe("medium");
    expect(parseGraphicsQualityQuery("?graphics=low")).toBe("low");
    expect(parseGraphicsQualityQuery("?quality=LOW")).toBe("low");
    expect(parseGraphicsQualityQuery("?graphics=med")).toBe("medium");
    expect(parseGraphicsQualityQuery("?quality=mid")).toBe("medium");
    expect(parseGraphicsQualityQuery("?graphics=高")).toBe("high");
    expect(parseGraphicsQualityQuery("?graphics=中")).toBe("medium");
    expect(parseGraphicsQualityQuery("?graphics=低")).toBe("low");

    // graphics が quality より優先されること
    expect(parseGraphicsQualityQuery("?graphics=low&quality=high")).toBe("low");

    // 空文字・未指定・不正値時は fallback へ戻る
    expect(parseGraphicsQualityQuery("", "medium")).toBe("medium");
    expect(parseGraphicsQualityQuery("?area=shibuya", "low")).toBe("low");
    expect(parseGraphicsQualityQuery("?graphics=invalid", "medium")).toBe("medium");
  });

  it("computeScaledRenderDimensions がレンダースケールを [0.25, 2.0] にクランプし、異常入力でも 1px 以上の有限値を返すことを保証する", () => {
    expect(computeScaledRenderDimensions(1920, 1080, 0.5)).toEqual({ width: 960, height: 540 });
    expect(computeScaledRenderDimensions(1280, 720, 0.85)).toEqual({ width: 1088, height: 612 });

    // スケール境界クランプ
    expect(computeScaledRenderDimensions(1000, 500, 0.01)).toEqual({ width: 250, height: 125 });
    expect(computeScaledRenderDimensions(1000, 500, 5.0)).toEqual({ width: 2000, height: 1000 });

    // NaN / 0 / 負値の安全フォールバック
    expect(computeScaledRenderDimensions(1000, 500, Number.NaN)).toEqual({
      width: 1000,
      height: 500,
    });
    expect(computeScaledRenderDimensions(0, -100, 0.5)).toEqual({ width: 1, height: 1 });
    expect(computeScaledRenderDimensions(Number.NaN, Number.POSITIVE_INFINITY, 1.0)).toEqual({
      width: 1,
      height: 1,
    });
  });
});
