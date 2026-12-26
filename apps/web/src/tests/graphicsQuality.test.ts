import { describe, expect, it } from "vitest";
import * as THREE from "three";
import {
  DEFAULT_DYNAMIC_RESOLUTION_CONFIG,
  DYNAMIC_RESOLUTION_MIN_PIXEL_RATIO,
  DynamicResolutionScaler,
  GRAPHICS_QUALITY_ORDER,
  GRAPHICS_QUALITY_PRESETS,
  buildDynamicPixelRatioSteps,
  computeScaledRenderDimensions,
  getGraphicsQualityPreset,
  getNextGraphicsQuality,
  isGraphicsQuality,
  parseGraphicsQualityQuery,
  resolvePipelinePassDimensions,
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

  it("buildDynamicPixelRatioSteps が全プリセットで下限 0.67〜プリセット上限を超えない昇順離散ステップを生成することを保証する", () => {
    expect(DYNAMIC_RESOLUTION_MIN_PIXEL_RATIO).toBe(0.67);

    const highRetinaSteps = buildDynamicPixelRatioSteps(1.5);
    expect(highRetinaSteps[0]).toBe(0.67);
    expect(highRetinaSteps[highRetinaSteps.length - 1]).toBe(1.5);
    expect(highRetinaSteps.length).toBeGreaterThanOrEqual(4);
    for (let i = 1; i < highRetinaSteps.length; i += 1) {
      expect(highRetinaSteps[i]).toBeGreaterThan(highRetinaSteps[i - 1]!);
    }

    const mediumSteps = buildDynamicPixelRatioSteps(1.0);
    expect(mediumSteps[0]).toBe(0.67);
    expect(mediumSteps[mediumSteps.length - 1]).toBe(1.0);
    expect(mediumSteps.length).toBeGreaterThanOrEqual(3);

    const lowSteps = buildDynamicPixelRatioSteps(0.75);
    expect(lowSteps).toEqual([0.67, 0.75]);

    // 上限が 0.67 未満の特殊環境でも上限を超えないこと
    const tinySteps = buildDynamicPixelRatioSteps(0.6);
    expect(tinySteps).toEqual([0.6]);
  });

  it("DynamicResolutionScaler が移動平均＋ヒステリシスでチラつきを防ぎ、プリセット上限超過ゼロ・静止時フル解像度復帰を保証する", () => {
    const scaler = new DynamicResolutionScaler("high", 2.0, {
      warmupFrames: 30,
      windowSize: 20,
      downConfirmFrames: 10,
      upConfirmFrames: 15,
      downCooldownMs: 1000,
      upCooldownMs: 1500,
      stationaryRestoreDelayMs: 1000,
    });

    // 初期状態はプリセット上限 (min(2.0, 1.5) = 1.5)
    expect(scaler.getUpperPixelRatio()).toBe(1.5);
    expect(scaler.getCurrentPixelRatio()).toBe(1.5);

    let nowMs = 0;
    const stepFrames = (count: number, frameMs: number, isStationary: boolean) => {
      const transitions: Array<{ pixelRatio: number; reason: string }> = [];
      for (let i = 0; i < count; i += 1) {
        nowMs += frameMs;
        const res = scaler.update({
          rawFrameMs: frameMs,
          nowMs,
          isActive: true,
          isStationary,
        });
        if (res.changed) {
          transitions.push({ pixelRatio: res.pixelRatio, reason: res.reason });
        }
      }
      return transitions;
    };

    // 1. ウォームアップ中は高負荷でも降格しない
    expect(stepFrames(25, 42, false)).toHaveLength(0);
    expect(scaler.getCurrentPixelRatio()).toBe(1.5);

    // 2. ウォームアップ完了後、走行中に高フレーム時間 (40ms > 28ms) が続くと段階的に下限 0.67 まで降格
    const downTransitions = stepFrames(180, 40, false);
    expect(downTransitions.length).toBeGreaterThanOrEqual(3);
    expect(downTransitions.every((t) => t.reason === "frame_time_high")).toBe(true);
    expect(scaler.getCurrentPixelRatio()).toBe(0.67);
    expect(scaler.getCurrentPixelRatio()).toBeLessThanOrEqual(scaler.getUpperPixelRatio());

    // 3. ヒステリシス・デッドバンド内 (24.5ms ∈ [21ms, 28ms]) では一切遷移せずチラつきゼロ
    const deadbandTransitions = stepFrames(120, 24.5, false);
    expect(deadbandTransitions).toHaveLength(0);
    expect(scaler.getCurrentPixelRatio()).toBe(0.67);

    // 4. 走行中にフレーム時間が回復 (16.6ms < 21ms) すると段階的に上昇し、60Hz VSync で上限へ復帰できること
    const upTransitions = stepFrames(400, 16.6, false);
    expect(upTransitions.length).toBeGreaterThanOrEqual(3);
    expect(upTransitions.every((t) => t.reason === "frame_time_recovered")).toBe(true);
    expect(scaler.getCurrentPixelRatio()).toBe(1.5);

    // 5. 単発の 200ms スパイクだけでは誤降格しないこと（外れ値クランプ＋連続確認）
    const spikeTransitions = [...stepFrames(2, 200, false), ...stepFrames(30, 16.6, false)];
    expect(spikeTransitions).toHaveLength(0);
    expect(scaler.getCurrentPixelRatio()).toBe(1.5);

    // 6. 走行中に一度解像度を落とした後、静止 (isStationary=true) が 1.0s 以上続くと
    //    フレーム時間が重くても (38ms) フル解像度へ自動復帰し、静止中は再降格しないこと
    stepFrames(80, 40, false);
    expect(scaler.getCurrentPixelRatio()).toBeLessThan(1.5);
    const stationaryTransitions = stepFrames(60, 38, true);
    expect(stationaryTransitions).toHaveLength(1);
    expect(stationaryTransitions[0]).toEqual({
      pixelRatio: 1.5,
      reason: "stationary_restore",
    });
    expect(scaler.getCurrentPixelRatio()).toBe(1.5);
    expect(scaler.getDiagnostics().stationaryRestoreCount).toBe(1);

    // 7. プリセット切替（Medium -> Low）で上限を超えず即リセットされること
    expect(scaler.setPreset("medium", 2.0)).toBe(1.0);
    expect(scaler.getUpperPixelRatio()).toBe(1.0);
    expect(scaler.setPreset("low", 2.0)).toBe(0.75);
    expect(scaler.getUpperPixelRatio()).toBe(0.75);
    expect(DEFAULT_DYNAMIC_RESOLUTION_CONFIG.scaleDownThresholdMs).toBeGreaterThan(
      DEFAULT_DYNAMIC_RESOLUTION_CONFIG.scaleUpThresholdMs,
    );
  });

  it("resolvePipelinePassDimensions が動的 pixelRatio とプリセットテーブル（renderScale / GTAO / Planar Reflection）を一貫連動させることを保証する", () => {
    const highFull = resolvePipelinePassDimensions(1920, 1080, 1.5, "high");
    const highScaled = resolvePipelinePassDimensions(1920, 1080, 0.85, "high");
    expect(highFull.mainRenderTarget).toEqual({ width: 2880, height: 1620 });
    expect(highFull.gtaoRenderTarget).toEqual({ width: 2880, height: 1620 });
    expect(highFull.planarReflectionTarget).toEqual({ width: 1440, height: 810 });

    expect(highScaled.mainRenderTarget).toEqual({ width: 1632, height: 918 });
    expect(highScaled.gtaoRenderTarget).toEqual({ width: 1632, height: 918 });
    expect(highScaled.planarReflectionTarget).toEqual({ width: 816, height: 459 });

    const medScaled = resolvePipelinePassDimensions(1920, 1080, 0.78, "medium");
    // backbuffer: 1498 x 842, main (0.65): 974 x 547, gtao (0.5): 487 x 274, planar (0.25): 244 x 137
    expect(medScaled.backbuffer).toEqual({ width: 1498, height: 842 });
    expect(medScaled.mainRenderTarget).toEqual({ width: 974, height: 547 });
    expect(medScaled.gtaoRenderTarget).toEqual({ width: 487, height: 274 });
    expect(medScaled.planarReflectionTarget).toEqual({ width: 244, height: 137 });

    const lowScaled = resolvePipelinePassDimensions(1920, 1080, 0.67, "low");
    expect(lowScaled.gtaoRenderTarget).toEqual({ width: 0, height: 0 });
    expect(lowScaled.planarReflectionTarget).toEqual({ width: 0, height: 0 });
  });
});
