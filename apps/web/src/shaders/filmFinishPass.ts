import * as THREE from "three";
import { ShaderPass } from "three/addons/postprocessing/ShaderPass.js";
import { getGraphicsQualityPreset } from "../core/graphicsQuality";
import type { GraphicsQuality, TimeOfDay } from "../types";

export interface FilmFinishEnvironmentPreset {
  /** 有機的フィルムグレイン強度（目安 0.03〜0.05、暗部・中間調寄りに重み付け） */
  grainIntensity: number;
  /** 画面周辺の光学ビネット減衰強度（HUD・ミラー視認性を損なわない弱め設計） */
  vignetteIntensity: number;
  /** 画面最外周限定の微弱色収差（High のみ有効。中央 60% は 0 で標識・計器を完全保護） */
  chromaticAberration: number;
}

export interface FilmFinishBodycamOverride {
  chromaticAberration?: number;
  filmGrainIntensity?: number;
}

export interface FilmFinishDiagnostics {
  enabled: boolean;
  userEnabled: boolean;
  quality: GraphicsQuality;
  timeOfDay: TimeOfDay;
  grainIntensity: number;
  vignetteIntensity: number;
  chromaticAberration: number;
  bodycamActive: boolean;
  lastRenderMs: number;
}

/**
 * 時間帯別の最終仕上げ（グレイン・ビネット・周辺微弱色収差）パラメータ。
 *
 * 【設計根拠】
 * - フィルムグレイン強度を `0.030〜0.044` の範囲に抑え、三角分布ゼロ平均ノイズ＋輝度応答カーブ
 *   （中間調・暗部寄りに効かせ、高輝度の空や標識白文字では減衰）とすることで、
 *   8bit sRGB 出力の空グラデーション・フォグ帯のバンディングを隠しつつ文字の鮮明さを維持する。
 * - ビネットは `smoothstep(0.24, 0.82, distSq)` の広い減衰曲線に抑え、
 *   昼 0.09 / 朝 0.10 / 夕 0.14 / 夜 0.18 で奥行きとレンズ自然減光だけを添える。
 * - 色収差は `high` プリセットかつ画面外周（`smoothstep(0.18, 0.72, distSq)`）に限定して
 *   `0.00045〜0.0005`（1080p 四隅で約 0.5〜0.9px）だけ適用し、中央視界の標識・信号機・計器を一切滲ませない。
 */
export const TIME_OF_DAY_FILM_FINISH_PRESETS: Readonly<
  Record<TimeOfDay, FilmFinishEnvironmentPreset>
> = {
  morning: {
    grainIntensity: 0.032,
    vignetteIntensity: 0.1,
    chromaticAberration: 0.00045,
  },
  day: {
    grainIntensity: 0.03,
    vignetteIntensity: 0.09,
    chromaticAberration: 0.00045,
  },
  sunset: {
    grainIntensity: 0.036,
    vignetteIntensity: 0.14,
    chromaticAberration: 0.0005,
  },
  night: {
    grainIntensity: 0.044,
    vignetteIntensity: 0.18,
    chromaticAberration: 0.0005,
  },
};

const FILM_FINISH_SHADER = {
  name: "FilmFinishShader",
  uniforms: {
    tDiffuse: { value: null as THREE.Texture | null },
    uGrainIntensity: { value: 0.03 },
    uVignetteIntensity: { value: 0.09 },
    uChromaticAberration: { value: 0.00045 },
    uTime: { value: 0.0 },
  },
  vertexShader: /* glsl */ `
    varying vec2 vUv;
    void main() {
      vUv = uv;
      gl_Position = projectionMatrix * modelViewMatrix * vec4(position, 1.0);
    }
  `,
  fragmentShader: /* glsl */ `
    uniform sampler2D tDiffuse;
    uniform float uGrainIntensity;
    uniform float uVignetteIntensity;
    uniform float uChromaticAberration;
    uniform float uTime;

    varying vec2 vUv;

    // 非三角関数 ALU ハッシュ（GPU の sin() 精度差による縞模様を回避）
    float filmHash(vec2 p) {
      vec3 p3 = fract(vec3(p.xyx) * 0.1031);
      p3 += dot(p3, p3.yzx + 33.33);
      return fract((p3.x + p3.y) * p3.z);
    }

    void main() {
      vec2 centered = vUv - vec2(0.5);
      float distSq = dot(centered, centered);

      vec4 centerSample = texture2D(tDiffuse, vUv);
      vec3 color = centerSample.rgb;

      // 1. 画面最外周限定の微弱色収差（uChromaticAberration == 0 の Medium 等では均一分岐で 1 サンプル高速経路）
      if (uChromaticAberration > 0.00001) {
        float edgeMask = smoothstep(0.18, 0.72, distSq);
        if (edgeMask > 0.001) {
          vec2 caOffset = centered * (edgeMask * uChromaticAberration * 3.0);
          float rVal = texture2D(tDiffuse, clamp(vUv + caOffset, vec2(0.001), vec2(0.999))).r;
          float bVal = texture2D(tDiffuse, clamp(vUv - caOffset, vec2(0.001), vec2(0.999))).b;
          color = vec3(rVal, color.g, bVal);
        }
      }

      // 2. 光学ビネット（広い減衰曲線で四隅の視認性を保ちつつレンズ周辺減光を再現）
      if (uVignetteIntensity > 0.0001) {
        float vignette = 1.0 - smoothstep(0.24, 0.82, distSq) * uVignetteIntensity;
        color *= clamp(vignette, 0.75, 1.0);
      }

      // 3. 35mm フィルム風の微細グレイン（2 タップ三角分布ゼロ平均ノイズ + 輝度応答マスク）
      // Why 最後尾（FXAA / OutputPass / LUT 後）で適用するか:
      // FXAA より前にグレインを乗せるとアンチエイリアスが粒子をエッジ誤認して滲ませ、
      // 8bit 出力の空・フォグのバンディング隠し効果も失われるため。
      if (uGrainIntensity > 0.0001) {
        float luma = dot(color, vec3(0.2126, 0.7152, 0.0722));
        // 中間調・暗部寄りに効かせ、純黒付近の黒浮きと高輝度白文字・空のザラつきを抑制
        float highlightTaper = mix(0.9, 0.34, smoothstep(0.14, 0.9, luma));
        float shadowAnchor = smoothstep(0.0, 0.03, luma + 0.01);
        float response = highlightTaper * shadowAnchor;

        float framePhase = fract(uTime * 19.37);
        vec2 seedA = gl_FragCoord.xy + vec2(framePhase * 913.7, framePhase * 431.3);
        vec2 seedB = gl_FragCoord.xy * 1.37 + vec2(framePhase * 271.9, framePhase * 617.1);
        // 2 つの独立一様乱数から三角分布（[-0.5, +0.5]、分散小・自然なガウス近似）を生成
        float lumaGrain = (filmHash(seedA) + filmHash(seedB) - 1.0) * 0.5;
        float chromaGrain = (filmHash(seedA + vec2(37.1, 17.9)) - 0.5) * 0.14;
        vec3 grainRgb = vec3(
          lumaGrain + chromaGrain,
          lumaGrain,
          lumaGrain - chromaGrain
        );
        color = clamp(color + grainRgb * (uGrainIntensity * response), vec3(0.0), vec3(1.0));
      }

      gl_FragColor = vec4(color, centerSample.a);
    }
  `,
};

/**
 * グレイン・ビネット・（任意）周辺微弱色収差を 1 枚の最終 `ShaderPass` へ統合した仕上げパスコントローラ。
 *
 * 【責務】
 * - 既存のレンズフレア（`LensFlarePass`）・モーションブラー（`MotionBlurPass`）とは完全に独立して ON/OFF できる。
 * - 品質プリセット（`High`: 全有効 / `Medium`: グレイン+ビネット有効・色収差 OFF / `Low`: パス全体 OFF）に連動する。
 * - 江ノ島ボディカム歩行モード時の微弱色収差・センサーノイズも追加パスなしにこの 1 枚へ集約する。
 */
export class FilmFinishPassController {
  public readonly pass: ShaderPass;

  private activeQuality: GraphicsQuality;
  private activeTimeOfDay: TimeOfDay = "day";
  private userEnabled = true;
  private grainEnabled = true;
  private vignetteEnabled = true;
  private chromaticAberrationEnabled = true;
  private bodycamChromaticOverride = 0;
  private bodycamGrainOverride = 0;
  private lastRenderMs = 0;

  constructor(initialQuality: GraphicsQuality = "high", initialTimeOfDay: TimeOfDay = "day") {
    this.activeQuality = initialQuality;
    this.activeTimeOfDay = initialTimeOfDay;
    this.pass = new ShaderPass(FILM_FINISH_SHADER);
    this.pass.material.name = "FilmFinishMaterial";
    this.syncUniforms();
  }

  private hasActiveBodycamOverride(): boolean {
    return this.bodycamChromaticOverride > 0.00001 || this.bodycamGrainOverride > 0.0001;
  }

  private syncUniforms(): void {
    const qualityPreset = getGraphicsQualityPreset(this.activeQuality);
    const envPreset = TIME_OF_DAY_FILM_FINISH_PRESETS[this.activeTimeOfDay];
    const isPresetEnabled = qualityPreset.postProcessFilmFinish;

    const baseGrain = isPresetEnabled && this.grainEnabled ? envPreset.grainIntensity : 0;
    const effectiveGrain = THREE.MathUtils.clamp(baseGrain + this.bodycamGrainOverride, 0.0, 0.12);

    const effectiveVignette =
      isPresetEnabled && this.vignetteEnabled ? envPreset.vignetteIntensity : 0;

    const allowPresetCa =
      isPresetEnabled &&
      qualityPreset.filmFinishChromaticAberration &&
      this.chromaticAberrationEnabled;
    const baseCa = allowPresetCa ? envPreset.chromaticAberration : 0;
    const effectiveCa = THREE.MathUtils.clamp(baseCa + this.bodycamChromaticOverride, 0.0, 0.008);

    this.pass.uniforms.uGrainIntensity.value = effectiveGrain;
    this.pass.uniforms.uVignetteIntensity.value = effectiveVignette;
    this.pass.uniforms.uChromaticAberration.value = effectiveCa;
    this.pass.enabled = this.isEffectivelyEnabled(this.activeQuality);
  }

  public isEffectivelyEnabled(quality: GraphicsQuality = this.activeQuality): boolean {
    const preset = getGraphicsQualityPreset(quality);
    const wantsBodycam = this.hasActiveBodycamOverride();
    if (!this.userEnabled && !wantsBodycam) {
      return false;
    }
    const hasAnySubEffect =
      this.grainEnabled || this.vignetteEnabled || this.chromaticAberrationEnabled;
    if (this.userEnabled && preset.postProcessFilmFinish && hasAnySubEffect) {
      return true;
    }
    return wantsBodycam;
  }

  public setQuality(quality: GraphicsQuality): void {
    this.activeQuality = quality;
    this.syncUniforms();
  }

  public setEnvironment(timeOfDay: TimeOfDay): void {
    this.activeTimeOfDay = timeOfDay;
    this.syncUniforms();
  }

  public setUserEnabled(enabled: boolean): void {
    this.userEnabled = enabled;
    this.syncUniforms();
  }

  public isUserEnabled(): boolean {
    return this.userEnabled;
  }

  public setEffectToggles(toggles: {
    grain?: boolean;
    vignette?: boolean;
    chromaticAberration?: boolean;
  }): void {
    if (toggles.grain !== undefined) {
      this.grainEnabled = toggles.grain;
    }
    if (toggles.vignette !== undefined) {
      this.vignetteEnabled = toggles.vignette;
    }
    if (toggles.chromaticAberration !== undefined) {
      this.chromaticAberrationEnabled = toggles.chromaticAberration;
    }
    this.syncUniforms();
  }

  public setBodycamOverride(override: FilmFinishBodycamOverride): void {
    if (override.chromaticAberration !== undefined) {
      this.bodycamChromaticOverride = THREE.MathUtils.clamp(
        override.chromaticAberration,
        0.0,
        0.008,
      );
    }
    if (override.filmGrainIntensity !== undefined) {
      this.bodycamGrainOverride = THREE.MathUtils.clamp(override.filmGrainIntensity, 0.0, 0.12);
    }
    this.syncUniforms();
  }

  public setTime(elapsedSec: number): void {
    const isValidTime = Number.isFinite(elapsedSec);
    if (isValidTime) {
      this.pass.uniforms.uTime.value = elapsedSec;
    }
  }

  public render(
    renderer: THREE.WebGLRenderer,
    writeBuffer: THREE.WebGLRenderTarget,
    readBuffer: THREE.WebGLRenderTarget,
    deltaTime = 0,
    maskActive = false,
  ): void {
    const startMs = typeof performance !== "undefined" ? performance.now() : 0;
    this.pass.render(renderer, writeBuffer, readBuffer, deltaTime, maskActive);
    const endMs = typeof performance !== "undefined" ? performance.now() : 0;
    this.lastRenderMs = Math.max(0, endMs - startMs);
  }

  public getCompileTargets(): Array<{ name: string; material: THREE.ShaderMaterial }> {
    return [{ name: "FilmFinish", material: this.pass.material }];
  }

  public getDiagnostics(): FilmFinishDiagnostics {
    return {
      enabled: this.isEffectivelyEnabled(this.activeQuality),
      userEnabled: this.userEnabled,
      quality: this.activeQuality,
      timeOfDay: this.activeTimeOfDay,
      grainIntensity: this.pass.uniforms.uGrainIntensity.value as number,
      vignetteIntensity: this.pass.uniforms.uVignetteIntensity.value as number,
      chromaticAberration: this.pass.uniforms.uChromaticAberration.value as number,
      bodycamActive: this.hasActiveBodycamOverride(),
      lastRenderMs: this.lastRenderMs,
    };
  }

  public dispose(): void {
    this.pass.dispose();
  }
}
