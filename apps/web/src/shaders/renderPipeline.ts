import * as THREE from "three";
import { EffectComposer } from "three/examples/jsm/postprocessing/EffectComposer.js";
import { OutputPass } from "three/examples/jsm/postprocessing/OutputPass.js";
import { Pass } from "three/examples/jsm/postprocessing/Pass.js";
import { computeScaledRenderDimensions, getGraphicsQualityPreset } from "../core/graphicsQuality";
import type { GraphicsQuality, TimeOfDay, WeatherCondition } from "../types";
import type { WeatherSystem } from "../weather/weatherSystem";
import { BloomFxaaPass, type BodycamOpticalParams } from "./bloomFxaaPass";
import { DepthFogPass } from "./depthFog";
import { LensFlarePass } from "./lensFlare";
import { MotionBlurPass, type MotionBlurCameraMode } from "./motionBlur";
import { resolvePostProcessRenderTargetType, resolvePostProcessSamples } from "./postProcessUtils";

export interface RenderPipelineFrameParams {
  scene: THREE.Scene;
  camera: THREE.PerspectiveCamera;
  quality: GraphicsQuality;
  isTitleScreenDismissed: boolean;
  motionBlurEnabled: boolean;
  speedKmh: number;
  cameraMode: MotionBlurCameraMode | "walk";
  exposure?: number;
  /** 自動露出適応・フィルムグレイン更新用のフレーム間隔 [s] */
  dt?: number;
  /** ボディカム粒子ノイズ等のアニメーション用経過秒 [s] */
  elapsedSec?: number;
}

interface IblEnvironmentPalette {
  zenith: number;
  horizon: number;
  ground: number;
  sunColor: number;
  sunIntensity: number;
  cityGlowColor: number;
  cityGlowIntensity: number;
  baseIntensity: number;
}

const IBL_TIME_PALETTES: Record<TimeOfDay, IblEnvironmentPalette> = {
  morning: {
    zenith: 0x2563eb,
    horizon: 0xfde68a,
    ground: 0x111827,
    sunColor: 0xfff3d6,
    sunIntensity: 10.0,
    cityGlowColor: 0x94a3b8,
    cityGlowIntensity: 0.18,
    baseIntensity: 0.95,
  },
  day: {
    zenith: 0x0284c7,
    horizon: 0xdbeafe,
    ground: 0x1e293b,
    sunColor: 0xffffff,
    sunIntensity: 13.5,
    cityGlowColor: 0x64748b,
    cityGlowIntensity: 0.12,
    baseIntensity: 1.08,
  },
  sunset: {
    zenith: 0x312e81,
    horizon: 0xf97316,
    ground: 0x1c1412,
    sunColor: 0xffb36b,
    sunIntensity: 11.5,
    cityGlowColor: 0xf59e0b,
    cityGlowIntensity: 0.45,
    baseIntensity: 0.88,
  },
  night: {
    zenith: 0x020617,
    horizon: 0x0f172a,
    ground: 0x05070d,
    sunColor: 0x93c5fd,
    sunIntensity: 2.2,
    cityGlowColor: 0xf59e0b,
    cityGlowIntensity: 1.35,
    baseIntensity: 0.48,
  },
};

const COASTAL_SUNSET_IBL_PALETTE: IblEnvironmentPalette = {
  zenith: 0x3b5d8c,
  horizon: 0xdca072,
  ground: 0x1c1917,
  sunColor: 0xffc98b,
  sunIntensity: 8.8,
  cityGlowColor: 0xdca072,
  cityGlowIntensity: 0.14,
  baseIntensity: 0.84,
};

const WEATHER_IBL_MULTIPLIER: Record<WeatherCondition, number> = {
  clear: 1.0,
  cloudy: 0.78,
  rain: 0.65,
};

const PROCEDURAL_IBL_VERTEX_SHADER = /* glsl */ `
  varying vec3 vWorldDir;
  void main() {
    vWorldDir = normalize(position);
    gl_Position = projectionMatrix * modelViewMatrix * vec4(position, 1.0);
  }
`;

const PROCEDURAL_IBL_FRAGMENT_SHADER = /* glsl */ `
  uniform vec3 uZenithColor;
  uniform vec3 uHorizonColor;
  uniform vec3 uGroundColor;
  uniform vec3 uSunColor;
  uniform vec3 uSunDir;
  uniform float uSunIntensity;
  uniform vec3 uCityGlowColor;
  uniform float uCityGlowIntensity;
  uniform float uCloudCover;
  uniform float uIsNight;
  uniform float uCoastalMode;

  varying vec3 vWorldDir;

  float hash11(float p) {
    return fract(sin(p * 127.1) * 43758.5453123);
  }

  void main() {
    vec3 dir = normalize(vWorldDir);
    vec3 sunDirN = normalize(uSunDir);
    float y = dir.y;
    float azimuth = atan(dir.z, dir.x);

    vec3 color;
    if (uCoastalMode > 0.5) {
      // 湘南・相模湾 沿岸プロシージャル HDR IBL（WSW 海面バウンス + 北側鎌倉山稜遮蔽 + 黄金ミー散乱）
      float sunAzCos = max(dot(normalize(vec2(dir.x, dir.z) + vec2(1e-5)), normalize(vec2(sunDirN.x, sunDirN.z) + vec2(1e-5))), 0.0);
      if (y >= 0.0) {
        float skyGrad = pow(clamp(y, 0.0, 1.0), 0.5);
        color = mix(uHorizonColor, uZenithColor, skyGrad);

        // WSW 太陽側の豊かなアンバー・アプリコット Mie 地平線帯
        float horizonMieBand = exp(-y * 5.8) * pow(sunAzCos, 2.2) * (1.0 - uCloudCover * 0.58) * (1.0 - uIsNight * 0.72);
        color += uSunColor * horizonMieBand * 0.95;

        // 柔らかい夕暮れ雲バンドのスペキュラ反射
        float cb = (y - 0.22) / 0.12;
        float cloudBand = exp(-(cb * cb));
        float cloudWave = 0.55 + 0.45 * sin(azimuth * 2.5 + 0.6) * cos(azimuth * 4.5 - 0.3);
        vec3 cloudTint = mix(uHorizonColor * 1.12, uSunColor * 1.0, 0.35);
        color += cloudTint * cloudBand * cloudWave * (0.22 + uCloudCover * 0.18) * (1.0 - uIsNight * 0.8);

        // 北側（-Z 側）は鎌倉の暗い丘陵シルエットで遮蔽し、南西（+Z, -X）は水平線まで海空を開放する
        float northMask = smoothstep(0.15, -0.55, dir.z);
        float hillHeight = (0.065 + 0.055 * (0.5 + 0.5 * sin(azimuth * 3.2 + 1.1))) * northMask;
        if (y < hillHeight) {
          vec3 hillColor = mix(vec3(0.025, 0.045, 0.045), uGroundColor * 0.8, 0.45);
          color = mix(color, hillColor, 0.86);
        }

        // 高輝度 HDR 太陽ディスク（江ノ電塗装・レール・カーブミラーへの鋭いハイライト反射）
        float sunCos = max(dot(dir, sunDirN), 0.0);
        float sunHalo = pow(sunCos, 12.0) * (0.65 * (1.0 - uCloudCover * 0.65));
        float sunCore = pow(sunCos, 260.0) * uSunIntensity * 1.05 * (1.0 - uCloudCover * 0.78);
        color += uSunColor * (sunHalo + sunCore);
      } else {
        // 下半球: 相模湾の黄金照り返し（太陽方位を強く反射）と深い藍青の海影
        float seaGrad = pow(clamp(-y, 0.0, 1.0), 0.48);
        vec3 deepSeaShadow = mix(uGroundColor, vec3(0.02, 0.06, 0.12), 0.65);
        vec3 seaHorizon = mix(deepSeaShadow, uHorizonColor * 0.56, 0.42);
        color = mix(seaHorizon, deepSeaShadow * 0.55, seaGrad);

        float oceanGlare = pow(sunAzCos, 4.5) * exp(-abs(y + 0.14) * 4.2) * (1.0 - uCloudCover * 0.6) * (1.0 - uIsNight * 0.75);
        color += uSunColor * oceanGlare * 1.35;
      }
      gl_FragColor = vec4(max(color, vec3(0.0)), 1.0);
      return;
    }

    if (y >= 0.0) {
      // 上半球: 地平線から天頂への物理的グラデーション
      float skyGrad = pow(clamp(y, 0.0, 1.0), 0.55);
      color = mix(uHorizonColor, uZenithColor, skyGrad);

      // 柔らかい雲の反射帯（車体側面にスタジオ反射のような美しいハイライトラインを作る）
      float cb = (y - 0.24) / 0.14;
      float cloudBand = exp(-(cb * cb));
      float cloudWave = 0.55 + 0.45 * sin(azimuth * 3.0 + 0.8) * cos(azimuth * 5.0 - 0.4);
      vec3 cloudTint = mix(vec3(1.0), uHorizonColor * 1.15, 0.35);
      color += cloudTint * cloudBand * cloudWave * (0.28 + uCloudCover * 0.22) * (1.0 - uIsNight * 0.8);

      // 都市スカイラインの暗いシルエット帯と夜間ウィンドウ・ネオン反射
      float sector = floor((azimuth + 3.14159265) / 0.18);
      float buildingHeight = 0.04 + hash11(sector) * 0.14;
      if (y < buildingHeight) {
        vec3 silhouetteColor = mix(uGroundColor * 0.9, uHorizonColor * 0.28, 0.25);
        color = mix(color, silhouetteColor, 0.88);
        // 夜間・夕暮れの窓明かり＆ネオン点群（車体やガラスに街の光が映り込む）
        float winX = fract((azimuth + 3.14159265) * 28.0);
        float winY = fract(y * 95.0);
        float winCell = hash11(floor((azimuth + 3.14159265) * 28.0) + floor(y * 95.0) * 57.0);
        float isLit = step(0.62, winCell) * step(0.25, winX) * step(winX, 0.75) * step(0.25, winY) * step(winY, 0.72);
        vec3 accentColor = mix(uCityGlowColor, vec3(0.35, 0.78, 1.0), step(0.84, winCell));
        color += accentColor * isLit * uCityGlowIntensity * 2.4;
      }

      // HDR 太陽ディスク + ミー散乱ハロー（クリアコート・クロームに鋭いスペキュラ反射を作る）
      float sunCos = max(dot(dir, normalize(uSunDir)), 0.0);
      float sunHalo = pow(sunCos, 16.0) * (0.65 * (1.0 - uCloudCover * 0.65));
      float sunCore = pow(sunCos, 220.0) * uSunIntensity * (1.0 - uCloudCover * 0.75);
      color += uSunColor * (sunHalo + sunCore);
    } else {
      // 下半球: アスファルト地面の暗いバウンス反射（車体下部を締めてプレスラインを際立たせる）
      float groundGrad = pow(clamp(-y, 0.0, 1.0), 0.45);
      vec3 horizonBounce = mix(uGroundColor * 1.35, uHorizonColor * 0.35, 0.35);
      color = mix(horizonBounce, uGroundColor * 0.45, groundGrad);
      // 夜間は路面上の街灯反射をうっすら反映
      color += uCityGlowColor * (0.08 * uCityGlowIntensity) * (1.0 - groundGrad);
    }

    gl_FragColor = vec4(max(color, vec3(0.0)), 1.0);
  }
`;

/**
 * 3D シーンを WebGL2 MSAA (samples: 4) + HalfFloat + DepthTexture レンダーターゲットへ描画する専用パス。
 * Why not EffectComposer の ping-pong バッファへ直接 DepthTexture を持たせないか:
 * DepthFog / LensFlare / MotionBlur の 3 パスすべてがシーン深度を参照するため、
 * ping-pong ターゲットへ深度テクスチャを乗せると 2 パス目以降で描画先 FBO とサンプル元 tDepth が衝突し
 * WebGL2 フィードバックループ（GL_INVALID_OPERATION）が発生するため。
 */
class SceneDepthMsaaPass extends Pass {
  public scene: THREE.Scene | null = null;
  public camera: THREE.Camera | null = null;
  private readonly sceneTarget: THREE.WebGLRenderTarget;

  constructor(sceneTarget: THREE.WebGLRenderTarget) {
    super();
    this.sceneTarget = sceneTarget;
    this.needsSwap = false;
  }

  public override render(renderer: THREE.WebGLRenderer): void {
    if (!this.scene || !this.camera) {
      return;
    }

    // Why scene.fog を一時退避するか:
    // DepthFogPass と Three.js 標準 scene.fog が二重適用されると遠景コントラストが過剰減衰するため。
    const savedFog = this.scene.fog;
    this.scene.fog = null;
    try {
      renderer.setRenderTarget(this.sceneTarget);
      renderer.render(this.scene, this.camera);
    } finally {
      this.scene.fog = savedFog;
    }
  }
}

class DepthFogComposerPass extends Pass {
  private readonly depthFogPass: DepthFogPass;

  constructor(depthFogPass: DepthFogPass) {
    super();
    this.depthFogPass = depthFogPass;
    this.needsSwap = true;
  }

  public override setSize(width: number, height: number): void {
    this.depthFogPass.setSize(width, height);
  }

  public override render(
    renderer: THREE.WebGLRenderer,
    writeBuffer: THREE.WebGLRenderTarget,
  ): void {
    this.depthFogPass.setOutputToScreen(false);
    const target = this.renderToScreen ? null : writeBuffer;
    this.depthFogPass.render(renderer, this.depthFogPass.renderTarget.texture, target);
  }
}

class LensFlareComposerPass extends Pass {
  private readonly lensFlarePass: LensFlarePass;
  private readonly sceneTarget: THREE.WebGLRenderTarget;

  constructor(lensFlarePass: LensFlarePass, sceneTarget: THREE.WebGLRenderTarget) {
    super();
    this.lensFlarePass = lensFlarePass;
    this.sceneTarget = sceneTarget;
    this.needsSwap = true;
  }

  public override setSize(width: number, height: number): void {
    this.lensFlarePass.setSize(width, height);
  }

  public override render(
    renderer: THREE.WebGLRenderer,
    writeBuffer: THREE.WebGLRenderTarget,
    readBuffer: THREE.WebGLRenderTarget,
  ): void {
    this.lensFlarePass.setOutputToScreen(false);
    const target = this.renderToScreen ? null : writeBuffer;
    this.lensFlarePass.render(renderer, readBuffer.texture, this.sceneTarget.depthTexture, target);
  }
}

class MotionBlurComposerPass extends Pass {
  private readonly motionBlurPass: MotionBlurPass;
  private readonly sceneTarget: THREE.WebGLRenderTarget;

  constructor(motionBlurPass: MotionBlurPass, sceneTarget: THREE.WebGLRenderTarget) {
    super();
    this.motionBlurPass = motionBlurPass;
    this.sceneTarget = sceneTarget;
    this.needsSwap = true;
  }

  public override setSize(width: number, height: number): void {
    this.motionBlurPass.setSize(width, height);
  }

  public override render(
    renderer: THREE.WebGLRenderer,
    writeBuffer: THREE.WebGLRenderTarget,
    readBuffer: THREE.WebGLRenderTarget,
  ): void {
    this.motionBlurPass.setOutputToScreen(false);
    const target = this.renderToScreen ? null : writeBuffer;
    this.motionBlurPass.renderFromTexture(
      renderer,
      readBuffer.texture,
      target,
      this.sceneTarget.depthTexture,
    );
  }
}

class BloomLinearComposerPass extends Pass {
  private readonly bloomFxaaPass: BloomFxaaPass;
  private readonly onExposureUpdated?: () => void;

  constructor(bloomFxaaPass: BloomFxaaPass, onExposureUpdated?: () => void) {
    super();
    this.bloomFxaaPass = bloomFxaaPass;
    this.onExposureUpdated = onExposureUpdated;
    this.needsSwap = true;
  }

  public override setSize(width: number, height: number): void {
    this.bloomFxaaPass.setSize(width, height);
  }

  public override render(
    renderer: THREE.WebGLRenderer,
    writeBuffer: THREE.WebGLRenderTarget,
    readBuffer: THREE.WebGLRenderTarget,
    deltaTime: number,
  ): void {
    const target = this.renderToScreen ? null : writeBuffer;
    this.bloomFxaaPass.renderLinearComposite(renderer, readBuffer.texture, target, deltaTime);
    this.onExposureUpdated?.();
  }
}

class PostOutputFxaaComposerPass extends Pass {
  private readonly bloomFxaaPass: BloomFxaaPass;

  constructor(bloomFxaaPass: BloomFxaaPass) {
    super();
    this.bloomFxaaPass = bloomFxaaPass;
    this.needsSwap = false;
  }

  public override render(
    renderer: THREE.WebGLRenderer,
    writeBuffer: THREE.WebGLRenderTarget,
    readBuffer: THREE.WebGLRenderTarget,
  ): void {
    const target = this.renderToScreen ? null : writeBuffer;
    this.bloomFxaaPass.renderFxaa(renderer, readBuffer.texture, target, false);
  }
}

/**
 * 統合描画・ポストプロセス・IBL パイプライン (`RenderPipeline`)
 *
 * 【責務】
 * 1. `EffectComposer`（HalfFloat レンダーターゲット）上で
 *    `SceneDepthMsaaPass` (WebGL2 MSAA samples:4 + HalfFloat + DepthTexture) →
 *    `DepthFogPass` → `LensFlarePass` (動的) → `MotionBlurPass` (動的) →
 *    `BloomLinearPass` (Linear HDR) → `OutputPass` (ACESFilmic + SRGBColorSpace) →
 *    `FxaaPass` (品質プリセット連動・任意) の単一出力順序を統括する。
 * 2. トーンマッピングおよび Linear→sRGB 変換はチェーン末尾の Three.js 公式 `OutputPass` で
 *    1 度だけ適用し、直接描画（タイトル画面・Low 画質）と同一の ACES カーブへ統一する。
 * 3. `DepthFogPass` 実行中は `scene.fog` を一時無効化して二重フォグを根絶し、バイパス時のみ `scene.fog` を使用する。
 * 4. 時間帯 (`TimeOfDay`) × 天候 (`WeatherCondition`) に応じたプロシージャル HDR 環境マップ (PMREM) を生成・キャッシュする。
 */
export class RenderPipeline {
  public readonly depthFogPass: DepthFogPass;
  public readonly lensFlarePass: LensFlarePass;
  public readonly motionBlurPass: MotionBlurPass;
  public readonly bloomFxaaPass: BloomFxaaPass;
  public readonly outputPass: OutputPass;
  public readonly composer: EffectComposer;
  public readonly sceneRenderTarget: THREE.WebGLRenderTarget;

  private readonly renderer: THREE.WebGLRenderer;
  private readonly scenePass: SceneDepthMsaaPass;
  private readonly depthFogComposerPass: DepthFogComposerPass;
  private readonly lensFlareComposerPass: LensFlareComposerPass;
  private readonly motionBlurComposerPass: MotionBlurComposerPass;
  private readonly bloomComposerPass: BloomLinearComposerPass;
  private readonly fxaaComposerPass: PostOutputFxaaComposerPass;
  private readonly postProcessRtType: THREE.TextureDataType;
  private activeQuality: GraphicsQuality;
  private activeMsaaSamples: number;
  private pmremGenerator: THREE.PMREMGenerator | null = null;
  private iblCache = new Map<string, THREE.WebGLRenderTarget>();
  private currentIblKey: string | null = null;
  private coastalIblMode = false;

  constructor(
    renderer: THREE.WebGLRenderer,
    camera: THREE.PerspectiveCamera,
    viewportWidth: number,
    viewportHeight: number,
    initialQuality: GraphicsQuality = "high",
  ) {
    this.renderer = renderer;
    this.activeQuality = initialQuality;
    const preset = getGraphicsQualityPreset(initialQuality);
    const scaled = computeScaledRenderDimensions(viewportWidth, viewportHeight, preset.renderScale);
    this.postProcessRtType = resolvePostProcessRenderTargetType(renderer);
    this.activeMsaaSamples = resolvePostProcessSamples(preset.msaaSamples, renderer);
    const initialFxaaEnabled = this.resolveEffectiveFxaa(
      preset.msaaSamples,
      preset.postProcessFxaa,
    );

    this.depthFogPass = new DepthFogPass(scaled.width, scaled.height, camera, {
      renderer,
      samples: this.activeMsaaSamples,
    });
    this.sceneRenderTarget = this.depthFogPass.renderTarget;
    this.lensFlarePass = new LensFlarePass(scaled.width, scaled.height, { renderer });
    this.motionBlurPass = new MotionBlurPass(scaled.width, scaled.height, renderer);
    this.bloomFxaaPass = new BloomFxaaPass(scaled.width, scaled.height, {
      renderer,
      fxaaEnabled: initialFxaaEnabled,
    });

    // Why EffectComposer の ping-pong RT を HalfFloat + samples: 0 にするか:
    // 3D ジオメトリのハードウェア MSAA は sceneRenderTarget (samples: 4) で解決済みであり、
    // フルスクリーンクアッド同士の ping-pong に MSAA を付けると視覚効果ゼロのまま VRAM・帯域を 4 倍消費するため。
    const composerRenderTarget = new THREE.WebGLRenderTarget(scaled.width, scaled.height, {
      minFilter: THREE.LinearFilter,
      magFilter: THREE.LinearFilter,
      format: THREE.RGBAFormat,
      type: this.postProcessRtType,
      samples: 0,
      depthBuffer: false,
    });
    composerRenderTarget.texture.name = "RenderPipeline.ComposerRT1";

    this.composer = new EffectComposer(renderer, composerRenderTarget);
    // Why setPixelRatio(1) に固定するか:
    // main.ts から既に DPR 乗算済みの物理ピクセル寸法を受け取っているため二重乗算を防ぐ。
    this.composer.setPixelRatio(1);

    this.scenePass = new SceneDepthMsaaPass(this.sceneRenderTarget);
    this.depthFogComposerPass = new DepthFogComposerPass(this.depthFogPass);
    this.lensFlareComposerPass = new LensFlareComposerPass(
      this.lensFlarePass,
      this.sceneRenderTarget,
    );
    this.motionBlurComposerPass = new MotionBlurComposerPass(
      this.motionBlurPass,
      this.sceneRenderTarget,
    );
    this.bloomComposerPass = new BloomLinearComposerPass(this.bloomFxaaPass, () => {
      const isAutoExp = this.bloomFxaaPass.isAutoExposureEnabled();
      if (isAutoExp) {
        this.renderer.toneMappingExposure = this.bloomFxaaPass.getCurrentExposure();
      }
    });
    this.outputPass = new OutputPass();
    this.preconfigureOutputPassDefines();
    this.fxaaComposerPass = new PostOutputFxaaComposerPass(this.bloomFxaaPass);
    this.fxaaComposerPass.enabled = initialFxaaEnabled;

    this.composer.addPass(this.scenePass);
    this.composer.addPass(this.depthFogComposerPass);
    this.composer.addPass(this.lensFlareComposerPass);
    this.composer.addPass(this.motionBlurComposerPass);
    this.composer.addPass(this.bloomComposerPass);
    this.composer.addPass(this.outputPass);
    this.composer.addPass(this.fxaaComposerPass);
  }

  private preconfigureOutputPassDefines(): void {
    const toneMapping = this.renderer.toneMapping ?? THREE.ACESFilmicToneMapping;
    const outputColorSpace = this.renderer.outputColorSpace ?? THREE.SRGBColorSpace;
    const defines: Record<string, string> = {};
    const isSrgbOutput = THREE.ColorManagement.getTransfer(outputColorSpace) === THREE.SRGBTransfer;
    if (isSrgbOutput) {
      defines.SRGB_TRANSFER = "";
    }
    if (toneMapping === THREE.ACESFilmicToneMapping) {
      defines.ACES_FILMIC_TONE_MAPPING = "";
    } else if (toneMapping === THREE.AgXToneMapping) {
      defines.AGX_TONE_MAPPING = "";
    } else if (toneMapping === THREE.NeutralToneMapping) {
      defines.NEUTRAL_TONE_MAPPING = "";
    } else if (toneMapping === THREE.LinearToneMapping) {
      defines.LINEAR_TONE_MAPPING = "";
    } else if (toneMapping === THREE.ReinhardToneMapping) {
      defines.REINHARD_TONE_MAPPING = "";
    } else if (toneMapping === THREE.CineonToneMapping) {
      defines.CINEON_TONE_MAPPING = "";
    }
    this.outputPass.material.defines = defines;
    this.outputPass.material.needsUpdate = true;
  }

  private resolveEffectiveFxaa(requestedMsaaSamples: number, presetFxaa: boolean): boolean {
    // Why MSAA 要求時に実効 samples === 0 なら FXAA へ自動フォールバックするか:
    // high プリセットは WebGL2 MSAA 4x により FXAA を省いて文字鮮明さを確保する設計だが、
    // WebGL1 等で MSAA 非対応の場合は AA 皆無になってしまうため FXAA で安全に補完する。
    const needsMsaaUnavailableFallback = requestedMsaaSamples > 0 && this.activeMsaaSamples === 0;
    return presetFxaa || needsMsaaUnavailableFallback;
  }

  private applyQualityAntiAliasing(quality: GraphicsQuality): {
    msaaSamples: number;
    fxaaEnabled: boolean;
  } {
    this.activeQuality = quality;
    const preset = getGraphicsQualityPreset(quality);
    this.activeMsaaSamples = this.depthFogPass.setSamples(preset.msaaSamples, this.renderer);
    const fxaaEnabled = this.resolveEffectiveFxaa(preset.msaaSamples, preset.postProcessFxaa);
    this.bloomFxaaPass.setParams({ fxaaEnabled });
    this.fxaaComposerPass.enabled = fxaaEnabled || this.bloomFxaaPass.hasFilmGrain();
    return { msaaSamples: this.activeMsaaSamples, fxaaEnabled };
  }

  public getActiveMsaaSamples(): number {
    return this.activeMsaaSamples;
  }

  public isFxaaEffectivelyEnabled(): boolean {
    return this.bloomFxaaPass.isFxaaEnabled();
  }

  public getPostProcessRenderTargetType(): THREE.TextureDataType {
    return this.postProcessRtType;
  }

  public getPostProcessCompileTargets(): Array<{ name: string; material: THREE.ShaderMaterial }> {
    return [
      { name: "DepthFog", material: this.depthFogPass.material },
      { name: "LensFlare", material: this.lensFlarePass.material },
      { name: "MotionBlur", material: this.motionBlurPass.material },
      ...this.bloomFxaaPass.getPrebuildTargets(),
      { name: "Output", material: this.outputPass.material },
    ];
  }

  public getAutoExposureCompileTargets(): Array<{ name: string; material: THREE.ShaderMaterial }> {
    return this.bloomFxaaPass.getAutoExposurePrebuildTargets();
  }

  public setCoastalIblMode(enabled: boolean): void {
    const isChanged = this.coastalIblMode !== enabled;
    this.coastalIblMode = enabled;
    if (isChanged) {
      this.currentIblKey = null;
    }
  }

  public isCoastalIblMode(): boolean {
    return this.coastalIblMode;
  }

  public setAutoExposureEnabled(
    enabled: boolean,
    options?: { minExposure?: number; maxExposure?: number; targetKey?: number },
  ): void {
    this.bloomFxaaPass.setAutoExposureEnabled(enabled, options);
  }

  public setBodycamParams(params: BodycamOpticalParams): void {
    this.bloomFxaaPass.setBodycamParams(params);
  }

  public setSize(viewportWidth: number, viewportHeight: number, quality: GraphicsQuality): void {
    const preset = getGraphicsQualityPreset(quality);
    const scaled = computeScaledRenderDimensions(viewportWidth, viewportHeight, preset.renderScale);
    this.applyQualityAntiAliasing(quality);
    this.composer.setSize(scaled.width, scaled.height);
  }

  /**
   * 時間帯 × 天候パラメータをポストプロセス群および PMREM IBL へ同期する。
   */
  public syncEnvironment(
    scene: THREE.Scene,
    weatherSystem: WeatherSystem,
    quality: GraphicsQuality,
  ): void {
    const flareCfg = weatherSystem.getLensFlareConfig();
    const sunHex = weatherSystem.getSunColor().getHex();
    const sunDirection = weatherSystem.getSunDirection();
    const isRain = weatherSystem.currentWeatherCondition === "rain";
    const isCloudy = weatherSystem.currentWeatherCondition === "cloudy";
    const isSunset = weatherSystem.currentTimeOfDay === "sunset";
    const isNight = weatherSystem.currentTimeOfDay === "night";
    const isCoastal = this.coastalIblMode || weatherSystem.isCoastalPresetActive();
    const activePreset = getGraphicsQualityPreset(quality);

    this.lensFlarePass.setParams({
      enabled: flareCfg.enabled && activePreset.postProcessLensFlare,
      intensity: flareCfg.intensity,
      flareColor: flareCfg.color,
      sunColor: sunHex,
      // 沿岸では強い横一直線アナモルフィック条や大ゴーストリングが江の島に被るのを抑える
      streakIntensity: isCoastal ? 0.22 : 1.2,
      ghostIntensity: isCoastal ? 0.16 : 0.8,
      haloIntensity: isCoastal ? 0.14 : 0.5,
    });
    this.lensFlarePass.setSunWorldPosition(weatherSystem.getSunWorldPosition());

    const baseInscatter = isNight ? 0.08 : isSunset ? (isCoastal ? 1.15 : 1.05) : 0.55;
    const weatherInscatterMult = isRain ? 0.14 : isCloudy ? 0.35 : 1.0;
    // Why 昼晴天時のフォグ倍率を 0.72 に抑えるか:
    // 従来の 1.5 倍では日中の遠景・丸の内ビル群が白っぽく霞みすぎてコントラストが抜けていたため。
    const fogDensityScale = isCoastal
      ? 1.0
      : isRain
        ? 1.18
        : isCloudy
          ? 0.95
          : isNight
            ? 0.85
            : isSunset
              ? 0.95
              : 0.72;

    const coastalMistBoost = isCoastal
      ? isRain
        ? 0.82
        : isCloudy
          ? 0.65
          : isNight
            ? 0.25
            : isSunset
              ? 0.55
              : 0.32
      : 0.0;

    this.depthFogPass.setFogParams({
      fogColor: weatherSystem.fogColorHex,
      sunColor: sunHex,
      sunDirection,
      density: weatherSystem.fogDensity * fogDensityScale,
      heightFalloff: isCoastal
        ? isRain
          ? 0.042
          : isCloudy
            ? 0.032
            : 0.024
        : isRain
          ? 0.075
          : isCloudy
            ? 0.055
            : isSunset
              ? 0.05
              : 0.042,
      inscatteringIntensity: baseInscatter * weatherInscatterMult,
      coastalMistBoost,
      seaLevelY: 0.0,
      mistHeightFalloff: isSunset ? 0.12 : 0.14,
      mieG: isCoastal && isSunset && !isRain ? 0.76 : 0.65,
    });

    // 時間帯・天候に応じた HDR ブルーム＆ビネット強度
    // Why しきい値を全時間帯 >= 1.05 に保つか:
    // 旧しきい値（夜間 0.68 / 夕暮れ 0.92）では道路標識の白文字・車内メーター・看板まで Bloom 抽出されて
    // 文字輪郭が滲んでいたため、真に高輝度な灯火・HDR 反射のみに Bloom を限定する。
    const bloomThreshold = isNight ? 1.05 : isCoastal && isSunset ? 1.25 : isSunset ? 1.12 : 1.2;
    const bloomIntensity = isNight
      ? 0.42
      : isCoastal && isSunset
        ? 0.18
        : isSunset
          ? 0.22
          : isRain
            ? 0.22
            : 0.14;
    const vignetteIntensity = isNight ? 0.2 : isSunset ? 0.14 : 0.08;
    const { fxaaEnabled } = this.applyQualityAntiAliasing(quality);
    this.bloomFxaaPass.setParams({
      bloomEnabled: quality !== "low",
      bloomThreshold,
      bloomKnee: isNight ? 0.24 : 0.2,
      bloomIntensity,
      bloomBlurPasses: quality === "high" ? 2 : 1,
      fxaaEnabled,
      vignetteIntensity,
    });

    this.updateEnvironmentIbl(
      scene,
      weatherSystem.currentTimeOfDay,
      weatherSystem.currentWeatherCondition,
      sunDirection,
    );
  }

  /**
   * 時間帯 × 天候ごとのプロシージャル HDR PMREM 環境マップを遅延生成・キャッシュ適用する。
   */
  public updateEnvironmentIbl(
    scene: THREE.Scene,
    timeOfDay: TimeOfDay,
    weather: WeatherCondition,
    sunDirection?: THREE.Vector3,
  ): void {
    const modeTag = this.coastalIblMode ? "coastal" : "urban";
    const cacheKey = `${timeOfDay}:${weather}:${modeTag}`;
    const palette =
      this.coastalIblMode && timeOfDay === "sunset"
        ? COASTAL_SUNSET_IBL_PALETTE
        : IBL_TIME_PALETTES[timeOfDay];
    const weatherMult = WEATHER_IBL_MULTIPLIER[weather];
    const coastalNightBoost = this.coastalIblMode && timeOfDay === "night" ? 1.38 : 1.0;
    const targetIntensity = palette.baseIntensity * weatherMult * coastalNightBoost;

    if (this.currentIblKey === cacheKey && this.iblCache.has(cacheKey)) {
      scene.environmentIntensity = targetIntensity;
      return;
    }

    let envRT: THREE.WebGLRenderTarget | null = this.iblCache.get(cacheKey) ?? null;
    if (!envRT) {
      envRT = this.buildProceduralEnvironmentPmrem(palette, timeOfDay, weather, sunDirection);
      if (!envRT) {
        scene.environmentIntensity = targetIntensity;
        return;
      }
      this.iblCache.set(cacheKey, envRT);
    }

    scene.environment = envRT.texture;
    scene.environmentIntensity = targetIntensity;
    this.currentIblKey = cacheKey;
  }

  private buildProceduralEnvironmentPmrem(
    palette: IblEnvironmentPalette,
    timeOfDay: TimeOfDay,
    weather: WeatherCondition,
    sunDirection?: THREE.Vector3,
  ): THREE.WebGLRenderTarget | null {
    // ヘッドレス環境など PMREM が利用できない場合は安全にスキップ
    const hasGlContext = typeof this.renderer.getContext === "function";
    if (!hasGlContext) {
      return null;
    }

    if (!this.pmremGenerator) {
      this.pmremGenerator = new THREE.PMREMGenerator(this.renderer);
      this.pmremGenerator.compileEquirectangularShader();
    }

    const envScene = new THREE.Scene();
    const skyBlend = weather === "rain" ? 0.62 : weather === "cloudy" ? 0.42 : 0.0;
    const overcastColor = new THREE.Color(0x475569);
    const zenithColor = new THREE.Color(palette.zenith).lerp(overcastColor, skyBlend);
    const horizonColor = new THREE.Color(palette.horizon).lerp(overcastColor, skyBlend);
    const groundColor = new THREE.Color(palette.ground);
    const sunColor = new THREE.Color(palette.sunColor);
    const cityGlowColor = new THREE.Color(palette.cityGlowColor);
    const resolvedSunDir = (
      sunDirection ? sunDirection.clone() : new THREE.Vector3(0.55, 0.45, -0.7)
    ).normalize();

    const domeGeo = new THREE.SphereGeometry(24, 40, 24);
    const domeMat = new THREE.ShaderMaterial({
      uniforms: {
        uZenithColor: { value: zenithColor },
        uHorizonColor: { value: horizonColor },
        uGroundColor: { value: groundColor },
        uSunColor: { value: sunColor },
        uSunDir: { value: resolvedSunDir },
        uSunIntensity: { value: palette.sunIntensity },
        uCityGlowColor: { value: cityGlowColor },
        uCityGlowIntensity: { value: palette.cityGlowIntensity },
        uCloudCover: { value: skyBlend },
        uIsNight: { value: timeOfDay === "night" ? 1.0 : 0.0 },
        uCoastalMode: { value: this.coastalIblMode ? 1.0 : 0.0 },
      },
      vertexShader: PROCEDURAL_IBL_VERTEX_SHADER,
      fragmentShader: PROCEDURAL_IBL_FRAGMENT_SHADER,
      side: THREE.BackSide,
      toneMapped: false,
    });
    const domeMesh = new THREE.Mesh(domeGeo, domeMat);
    envScene.add(domeMesh);

    const envRT = this.pmremGenerator.fromScene(envScene, 0.015);
    domeGeo.dispose();
    domeMat.dispose();
    return envRT;
  }

  /**
   * 1 フレーム分の描画を実行する。
   * - ポストプロセスバイパス時: `scene.fog` を有効なまま直接画面 (`null`) へ描画
   * - ポストプロセス実行時: `EffectComposer`（HalfFloat + WebGL2 MSAA）で全中間パスを Linear HDR のまま接続し、
   *   `OutputPass` でのみ ACESFilmic + SRGBColorSpace を 1 度だけ適用する
   */
  public render(params: RenderPipelineFrameParams): void {
    const {
      scene,
      camera,
      quality,
      isTitleScreenDismissed,
      motionBlurEnabled,
      speedKmh,
      cameraMode,
    } = params;
    const exposure = params.exposure ?? this.renderer.toneMappingExposure ?? 1.0;
    const dt = params.dt ?? 1 / 60;
    if (params.elapsedSec !== undefined) {
      this.bloomFxaaPass.setBodycamParams({ time: params.elapsedSec });
    }

    const hasQualityChanged = quality !== this.activeQuality;
    if (hasQualityChanged) {
      this.applyQualityAntiAliasing(quality);
    }

    // レンズフレア深度復元のためカメラの near/far を毎フレーム同期
    this.lensFlarePass.material.uniforms.uCameraNear.value = camera.near;
    this.lensFlarePass.material.uniforms.uCameraFar.value = camera.far;

    const activePreset = getGraphicsQualityPreset(quality);
    const shouldRunLensFlarePass = isTitleScreenDismissed && activePreset.postProcessLensFlare;
    const isWalkMode = cameraMode === "walk";
    const shouldRunMotionBlurPass = isTitleScreenDismissed && motionBlurEnabled && !isWalkMode;
    const canRenderDirectlyToScreen = !shouldRunLensFlarePass && !shouldRunMotionBlurPass;

    const savedRendererExposure = this.renderer.toneMappingExposure;
    this.renderer.toneMappingExposure = exposure;

    if (canRenderDirectlyToScreen) {
      try {
        this.renderer.setRenderTarget(null);
        this.renderer.render(scene, camera);
      } finally {
        const shouldRestoreDirectExposure =
          params.exposure !== undefined && savedRendererExposure !== exposure;
        if (shouldRestoreDirectExposure) {
          this.renderer.toneMappingExposure = savedRendererExposure;
        }
      }
      return;
    }

    // 実際に可視寄与があるパスだけを有効化し、不要なフルスクリーン HDR パスをバイパスする
    if (shouldRunLensFlarePass) {
      this.lensFlarePass.updateSunPosition(camera);
    }
    const isLensFlareActive = shouldRunLensFlarePass && this.lensFlarePass.isEffectivelyActive();

    if (shouldRunMotionBlurPass && !isWalkMode) {
      this.motionBlurPass.update(speedKmh, true, {
        cameraNear: camera.near,
        cameraFar: camera.far,
        cameraMode,
      });
    }
    const isMotionBlurActive = shouldRunMotionBlurPass && this.motionBlurPass.isEffectivelyActive();

    // 中間パスはすべて Linear HDR のまま接続し、OutputPass のみでトーンマッピング + sRGB 変換を行う
    this.depthFogPass.setOutputToScreen(false);
    this.lensFlarePass.setOutputToScreen(false);
    this.motionBlurPass.setOutputToScreen(false);
    this.bloomFxaaPass.setOutputToScreen(false, exposure);

    this.scenePass.scene = scene;
    this.scenePass.camera = camera;
    this.lensFlareComposerPass.enabled = isLensFlareActive;
    this.motionBlurComposerPass.enabled = isMotionBlurActive;
    this.fxaaComposerPass.enabled =
      this.bloomFxaaPass.isFxaaEnabled() || this.bloomFxaaPass.hasFilmGrain();

    try {
      this.composer.render(dt);
    } finally {
      this.scenePass.scene = null;
      this.scenePass.camera = null;
      const shouldRestoreExposure =
        this.bloomFxaaPass.isAutoExposureEnabled() ||
        (params.exposure !== undefined && savedRendererExposure !== exposure);
      if (shouldRestoreExposure) {
        this.renderer.toneMappingExposure = savedRendererExposure;
      }
    }
  }

  public dispose(): void {
    this.depthFogPass.dispose();
    this.lensFlarePass.dispose();
    this.motionBlurPass.dispose();
    this.bloomFxaaPass.dispose();
    this.outputPass.dispose();
    this.composer.dispose();

    for (const envRT of this.iblCache.values()) {
      envRT.dispose();
    }
    this.iblCache.clear();
    this.currentIblKey = null;

    this.pmremGenerator?.dispose();
    this.pmremGenerator = null;
  }
}
