import * as THREE from "three";
import {
  POST_PROCESS_SCREEN_OUTPUT_GLSL,
  resolvePostProcessRenderTargetType,
} from "./postProcessUtils";

export interface BloomFxaaOptions {
  bloomEnabled?: boolean;
  bloomThreshold?: number;
  bloomKnee?: number;
  bloomIntensity?: number;
  bloomBlurPasses?: number;
  fxaaEnabled?: boolean;
  vignetteIntensity?: number;
  autoExposureEnabled?: boolean;
  autoExposureMin?: number;
  autoExposureMax?: number;
  autoExposureKey?: number;
  barrelDistortion?: number;
  chromaticAberration?: number;
  filmGrainIntensity?: number;
  renderer?: THREE.WebGLRenderer;
}

export interface BodycamOpticalParams {
  barrelDistortion?: number;
  chromaticAberration?: number;
  filmGrainIntensity?: number;
  time?: number;
}

const FULLSCREEN_VERTEX_SHADER = /* glsl */ `
  varying vec2 vUv;
  void main() {
    vUv = uv;
    gl_Position = vec4(position.xy, 0.0, 1.0);
  }
`;

const BRIGHT_EXTRACT_FRAGMENT_SHADER = /* glsl */ `
  uniform sampler2D tColor;
  uniform float uThreshold;
  uniform float uKnee;

  varying vec2 vUv;

  void main() {
    vec3 color = max(texture2D(tColor, vUv).rgb, vec3(0.0));
    float brightness = max(color.r, max(color.g, color.b));
    // ソフトニー付きの滑らかな高輝度抽出（テールランプ・ヘッドライト・街灯・太陽反射）
    float soft = brightness - uThreshold + uKnee;
    soft = clamp(soft, 0.0, 2.0 * uKnee);
    soft = (soft * soft) / max(4.0 * uKnee, 0.0001);
    float contribution = max(soft, brightness - uThreshold) / max(brightness, 0.0001);
    vec3 extracted = color * clamp(contribution, 0.0, 2.5);
    gl_FragColor = vec4(extracted, 1.0);
  }
`;

const GAUSSIAN_BLUR_FRAGMENT_SHADER = /* glsl */ `
  uniform sampler2D tInput;
  uniform vec2 uTexelSize;
  uniform vec2 uDirection;

  varying vec2 vUv;

  void main() {
    vec2 stepUv = uTexelSize * uDirection;
    vec3 accum = texture2D(tInput, vUv).rgb * 0.2270270270;
    accum += texture2D(tInput, vUv + stepUv * 1.3846153846).rgb * 0.3162162162;
    accum += texture2D(tInput, vUv - stepUv * 1.3846153846).rgb * 0.3162162162;
    accum += texture2D(tInput, vUv + stepUv * 3.2307692308).rgb * 0.0702702703;
    accum += texture2D(tInput, vUv - stepUv * 3.2307692308).rgb * 0.0702702703;
    gl_FragColor = vec4(accum, 1.0);
  }
`;

const LUM_EXTRACT_FRAGMENT_SHADER = /* glsl */ `
  uniform sampler2D tInput;
  varying vec2 vUv;

  void main() {
    // 16x16 の各セル内で 2x2 サンプルし、対数輝度平均(R)とハイライト制限付き線形輝度(G)と重み(B)を 8bit エンコードする
    vec2 cellHalf = vec2(1.0 / 64.0);
    float sumWeightedLog = 0.0;
    float sumWeightedLin = 0.0;
    float sumWeight = 0.0;

    for (int iy = -1; iy <= 1; iy += 2) {
      for (int ix = -1; ix <= 1; ix += 2) {
        vec2 sampleUv = clamp(vUv + vec2(float(ix), float(iy)) * cellHalf, vec2(0.001), vec2(0.999));
        vec3 rgb = max(texture2D(tInput, sampleUv).rgb, vec3(0.0));
        float luma = clamp(dot(rgb, vec3(0.2126, 0.7152, 0.0722)), 0.004, 16.0);
        // GLSL ES 1.00 互換のため log2(x) の代わりに log(x) / log(2) を使用
        float logNorm = clamp((log(luma) * 1.44269504 + 8.0) / 12.0, 0.0, 1.0);
        float linNorm = clamp(luma / 2.5, 0.0, 1.0);
        vec2 c = sampleUv - vec2(0.5);
        float centerWeight = 1.0 - smoothstep(0.22, 0.78, length(c)) * 0.45;
        // 強い夕焼け空も測光に十分反映させ、空や海面反射の白飛びを抑える
        float skyWeight = mix(0.84, 1.0, smoothstep(0.96, 0.55, sampleUv.y));
        float w = centerWeight * skyWeight;
        sumWeightedLog += logNorm * w;
        sumWeightedLin += linNorm * w;
        sumWeight += w;
      }
    }

    gl_FragColor = vec4(sumWeightedLog * 0.25, sumWeightedLin * 0.25, sumWeight * 0.25, 1.0);
  }
`;

const LUM_DOWNSAMPLE_FRAGMENT_SHADER = /* glsl */ `
  uniform sampler2D tInput;
  uniform vec2 uTexelStep;
  varying vec2 vUv;

  void main() {
    vec3 accum = vec3(0.0);
    for (int iy = 0; iy < 4; iy++) {
      for (int ix = 0; ix < 4; ix++) {
        vec2 offset = (vec2(float(ix), float(iy)) - 1.5) * uTexelStep;
        accum += texture2D(tInput, clamp(vUv + offset, vec2(0.001), vec2(0.999))).rgb;
      }
    }
    gl_FragColor = vec4(accum / 16.0, 1.0);
  }
`;

const COMPOSITE_TONEMAP_FRAGMENT_SHADER = /* glsl */ `
  uniform sampler2D tColor;
  uniform sampler2D tBloom;
  uniform float uBloomEnabled;
  uniform float uBloomIntensity;
  uniform float uVignetteIntensity;
  uniform float uPackLumaInAlpha;
  uniform float uBarrelDistortion;
  uniform float uChromaticAberration;
  uniform float uFilmGrainIntensity;
  uniform float uTime;
  ${POST_PROCESS_SCREEN_OUTPUT_GLSL}

  varying vec2 vUv;

  vec2 applyBodycamBarrel(vec2 uv, float k) {
    vec2 centered = (uv - 0.5) * 2.0;
    float r2 = dot(centered, centered);
    // 画面四隅 (r^2 = 2.0) でもサンプリングが [0, 1] 外にはみ出さないよう 2.05 係数で安全にフィットさせ、下端スメアを根絶する
    float zoomFit = 1.0 / (1.0 + max(k, 0.0) * 2.05);
    vec2 warped = centered * (1.0 + k * r2) * zoomFit;
    return clamp(warped * 0.5 + 0.5, vec2(0.001), vec2(0.999));
  }

  float filmGrainHash(vec2 p) {
    vec3 p3 = fract(vec3(p.xyx) * 0.1031);
    p3 += dot(p3, p3.yzx + 33.33);
    return fract((p3.x + p3.y) * p3.z);
  }

  void main() {
    bool hasBarrel = abs(uBarrelDistortion) > 0.0001;
    bool hasChromatic = abs(uChromaticAberration) > 0.00001;
    vec2 sampleUv = hasBarrel ? applyBodycamBarrel(vUv, uBarrelDistortion) : vUv;
    vec2 centered = sampleUv - vec2(0.5);
    float distSq = dot(centered, centered);

    vec4 baseSample;
    vec3 hdrColor;
    if (hasChromatic) {
      vec2 caOffset = centered * (distSq * 4.0) * uChromaticAberration;
      vec4 gSample = texture2D(tColor, sampleUv);
      float rVal = texture2D(tColor, clamp(sampleUv + caOffset, vec2(0.001), vec2(0.999))).r;
      float bVal = texture2D(tColor, clamp(sampleUv - caOffset, vec2(0.001), vec2(0.999))).b;
      baseSample = gSample;
      hdrColor = max(vec3(rVal, gSample.g, bVal), vec3(0.0));
    } else {
      baseSample = texture2D(tColor, sampleUv);
      hdrColor = max(baseSample.rgb, vec3(0.0));
    }

    if (uBloomEnabled > 0.5 && uBloomIntensity > 0.001) {
      vec3 bloom = max(texture2D(tBloom, sampleUv).rgb, vec3(0.0));
      hdrColor += bloom * uBloomIntensity;
    }

    // 画面端の自然な光学ビネット（過度な黒ずみを避けつつ奥行きを強調）
    float vignette = 1.0 - smoothstep(0.18, 0.72, distSq) * uVignetteIntensity;
    hdrColor *= clamp(vignette, 0.72, 1.0);

    vec3 outRgb = applyScreenOutput(hdrColor);

    // 暗部寄りの有機的ボディカム・センサーノイズ（sRGB 知覚空間で加算し明るい空や UI へのノイズ混入を抑制）
    if (uFilmGrainIntensity > 0.0001 && uOutputToScreen > 0.5) {
      float outLuma = dot(outRgb, vec3(0.2126, 0.7152, 0.0722));
      float shadowWeight = mix(1.0, 0.22, smoothstep(0.08, 0.85, outLuma));
      float framePhase = fract(uTime * 17.31);
      float grain = filmGrainHash(gl_FragCoord.xy + vec2(framePhase * 913.7, framePhase * 431.3)) - 0.5;
      float grainB = filmGrainHash(gl_FragCoord.xy * 1.37 + vec2(framePhase * 271.9, framePhase * 617.1)) - 0.5;
      vec3 sensorNoise = vec3(grain * 0.92 + grainB * 0.08, grain, grain * 0.88 - grainB * 0.12);
      outRgb = clamp(outRgb + sensorNoise * (uFilmGrainIntensity * shadowWeight), vec3(0.0), vec3(1.0));
    }

    // Why luma を alpha チャンネルへパックするか:
    // FXAA パスでの 5 回分の輝度ドット積（RGB→Luma）を省略し、.a 読み取りのみで高速エッジ検出するため。
    float outAlpha = uPackLumaInAlpha > 0.5
      ? dot(outRgb, vec3(0.299, 0.587, 0.114))
      : clamp(baseSample.a, 0.0, 1.0);
    gl_FragColor = vec4(outRgb, outAlpha);
  }
`;

const FXAA_FRAGMENT_SHADER = /* glsl */ `
  uniform sampler2D tInput;
  uniform vec2 uInverseResolution;
  uniform float uFxaaEnabled;
  uniform float uUsePackedLumaAlpha;
  uniform float uFilmGrainIntensity;
  uniform float uTime;

  varying vec2 vUv;

  float sampleLuma(vec3 rgb) {
    return dot(rgb, vec3(0.299, 0.587, 0.114));
  }

  float fxaaFilmGrainHash(vec2 p) {
    vec3 p3 = fract(vec3(p.xyx) * 0.1031);
    p3 += dot(p3, p3.yzx + 33.33);
    return fract((p3.x + p3.y) * p3.z);
  }

  // OutputPass 後の sRGB 空間でボディカム用センサーノイズを重畳する（スタンドアロン合成時は二重適用を防ぐためスキップ）
  vec3 applyPostOutputFilmGrain(vec3 srgbColor) {
    if (uFilmGrainIntensity <= 0.0001 || uUsePackedLumaAlpha > 0.5) {
      return srgbColor;
    }
    float outLuma = dot(srgbColor, vec3(0.2126, 0.7152, 0.0722));
    float shadowWeight = mix(1.0, 0.22, smoothstep(0.08, 0.85, outLuma));
    float framePhase = fract(uTime * 17.31);
    float grain = fxaaFilmGrainHash(gl_FragCoord.xy + vec2(framePhase * 913.7, framePhase * 431.3)) - 0.5;
    float grainB = fxaaFilmGrainHash(gl_FragCoord.xy * 1.37 + vec2(framePhase * 271.9, framePhase * 617.1)) - 0.5;
    vec3 sensorNoise = vec3(grain * 0.92 + grainB * 0.08, grain, grain * 0.88 - grainB * 0.12);
    return clamp(srgbColor + sensorNoise * (uFilmGrainIntensity * shadowWeight), vec3(0.0), vec3(1.0));
  }

  void main() {
    vec4 centerSample = texture2D(tInput, vUv);
    if (uFxaaEnabled < 0.5) {
      gl_FragColor = vec4(applyPostOutputFilmGrain(centerSample.rgb), 1.0);
      return;
    }

    vec2 px = uInverseResolution;
    float lumaNW;
    float lumaNE;
    float lumaSW;
    float lumaSE;
    float lumaM;
    if (uUsePackedLumaAlpha > 0.5) {
      // compositeTarget の .a にはトーンマップ済み輝度が格納済みのため RGB 読み込み＋ドット積を回避する
      lumaNW = texture2D(tInput, vUv + vec2(-px.x, -px.y)).a;
      lumaNE = texture2D(tInput, vUv + vec2(px.x, -px.y)).a;
      lumaSW = texture2D(tInput, vUv + vec2(-px.x, px.y)).a;
      lumaSE = texture2D(tInput, vUv + vec2(px.x, px.y)).a;
      lumaM = centerSample.a;
    } else {
      // EffectComposer の OutputPass 出力（sRGB・.a = 1.0）から Rec.601 輝度を算出する
      lumaNW = sampleLuma(texture2D(tInput, vUv + vec2(-px.x, -px.y)).rgb);
      lumaNE = sampleLuma(texture2D(tInput, vUv + vec2(px.x, -px.y)).rgb);
      lumaSW = sampleLuma(texture2D(tInput, vUv + vec2(-px.x, px.y)).rgb);
      lumaSE = sampleLuma(texture2D(tInput, vUv + vec2(px.x, px.y)).rgb);
      lumaM = sampleLuma(centerSample.rgb);
    }

    float lumaMin = min(lumaM, min(min(lumaNW, lumaNE), min(lumaSW, lumaSE)));
    float lumaMax = max(lumaM, max(max(lumaNW, lumaNE), max(lumaSW, lumaSE)));
    float lumaRange = lumaMax - lumaMin;

    // 標識文字や看板の細い高コントラスト線を潰さないよう、閾値と最大スパンを締めてエッジのみ滑らかにする
    if (lumaRange < max(0.0625, lumaMax * 0.125)) {
      gl_FragColor = vec4(applyPostOutputFilmGrain(centerSample.rgb), 1.0);
      return;
    }

    vec2 dir;
    dir.x = -((lumaNW + lumaNE) - (lumaSW + lumaSE));
    dir.y = ((lumaNW + lumaSW) - (lumaNE + lumaSE));

    float dirReduce = max((lumaNW + lumaNE + lumaSW + lumaSE) * 0.25 * 0.03125, 0.0078125);
    float rcpDirMin = 1.0 / (min(abs(dir.x), abs(dir.y)) + dirReduce);
    dir = clamp(dir * rcpDirMin, vec2(-4.0), vec2(4.0)) * px;

    vec3 rgbA = 0.5 * (
      texture2D(tInput, vUv + dir * (1.0 / 3.0 - 0.5)).rgb +
      texture2D(tInput, vUv + dir * (2.0 / 3.0 - 0.5)).rgb
    );
    vec3 rgbB = rgbA * 0.5 + 0.25 * (
      texture2D(tInput, vUv + dir * -0.5).rgb +
      texture2D(tInput, vUv + dir * 0.5).rgb
    );

    float lumaB = sampleLuma(rgbB);
    vec3 finalRgb = (lumaB < lumaMin || lumaB > lumaMax) ? rgbA : rgbB;
    finalRgb = applyPostOutputFilmGrain(finalRgb);
    gl_FragColor = vec4(finalRgb, 1.0);
  }
`;

/**
 * 統合 HDR ブルーム + ACESFilmic トーンマッピング + FXAA アンチエイリアス最終出力パス。
 *
 * Why:
 * 1. オフスクリーン RenderTarget 経由のポストプロセスでは WebGL 標準 MSAA が無効化され、
 *    白線・テールランプ・標識・ビル輪郭にジャギが発生していたため、sRGB 変換直後に FXAA を適用する。
 * 2. 夜間ヘッドライト・テールランプ・信号機・街灯・昼間スペキュラに自然な発光感を与えるため、
 *    1/4 解像度の分離ガウシアンブルームを HDR リニア空間で加算合成する。
 */
export class BloomFxaaPass {
  public readonly renderTarget: THREE.WebGLRenderTarget;
  public readonly compositeMaterial: THREE.ShaderMaterial;
  public readonly fxaaMaterial: THREE.ShaderMaterial;

  private readonly brightTarget: THREE.WebGLRenderTarget;
  private readonly blurTargetA: THREE.WebGLRenderTarget;
  private readonly blurTargetB: THREE.WebGLRenderTarget;
  private readonly compositeTarget: THREE.WebGLRenderTarget;
  private readonly lumTarget16: THREE.WebGLRenderTarget;
  private readonly lumTarget4: THREE.WebGLRenderTarget;
  private readonly lumTarget1: THREE.WebGLRenderTarget;

  private readonly brightMaterial: THREE.ShaderMaterial;
  private readonly blurMaterial: THREE.ShaderMaterial;
  private readonly lumExtractMaterial: THREE.ShaderMaterial;
  private readonly lumDownsampleMaterial: THREE.ShaderMaterial;

  private readonly quadScene: THREE.Scene;
  private readonly quadCamera: THREE.OrthographicCamera;
  private readonly quadMesh: THREE.Mesh;

  private bloomEnabled: boolean;
  private bloomBlurPasses: number;
  private fxaaEnabled: boolean;
  private autoExposureEnabled: boolean;
  private autoExposureMin: number;
  private autoExposureMax: number;
  private autoExposureKey: number;
  private currentAdaptedExposure = 0.96;
  private lastMeasuredLuminance = 0.22;
  private autoExposureFrameCounter = 0;
  private readonly lumPixelBuffer = new Uint8Array(4);

  constructor(width: number, height: number, options: BloomFxaaOptions = {}) {
    const safeWidth = Math.max(1, Math.floor(width));
    const safeHeight = Math.max(1, Math.floor(height));
    const halfWidth = Math.max(1, Math.floor(safeWidth / 2));
    const halfHeight = Math.max(1, Math.floor(safeHeight / 2));
    const quarterWidth = Math.max(1, Math.floor(safeWidth / 4));
    const quarterHeight = Math.max(1, Math.floor(safeHeight / 4));

    const rtType = resolvePostProcessRenderTargetType(options.renderer);

    this.renderTarget = new THREE.WebGLRenderTarget(safeWidth, safeHeight, {
      minFilter: THREE.LinearFilter,
      magFilter: THREE.LinearFilter,
      format: THREE.RGBAFormat,
      type: rtType,
    });

    this.brightTarget = new THREE.WebGLRenderTarget(halfWidth, halfHeight, {
      minFilter: THREE.LinearFilter,
      magFilter: THREE.LinearFilter,
      format: THREE.RGBAFormat,
      type: rtType,
    });

    this.blurTargetA = new THREE.WebGLRenderTarget(quarterWidth, quarterHeight, {
      minFilter: THREE.LinearFilter,
      magFilter: THREE.LinearFilter,
      format: THREE.RGBAFormat,
      type: rtType,
    });

    this.blurTargetB = new THREE.WebGLRenderTarget(quarterWidth, quarterHeight, {
      minFilter: THREE.LinearFilter,
      magFilter: THREE.LinearFilter,
      format: THREE.RGBAFormat,
      type: rtType,
    });

    this.compositeTarget = new THREE.WebGLRenderTarget(safeWidth, safeHeight, {
      minFilter: THREE.LinearFilter,
      magFilter: THREE.LinearFilter,
      format: THREE.RGBAFormat,
      type: THREE.UnsignedByteType,
    });

    // Why 輝度ダウンサンプル RT を UnsignedByteType にするか:
    // 対数輝度 ([-8, +4] EV -> [0, 1]) を 8bit エンコードすることで、
    // HalfFloat readPixels 非対応ブラウザや WebGL1 でもストール・例外なく 1x1 測光値を読めるため。
    const lumRtOpts: THREE.RenderTargetOptions = {
      minFilter: THREE.LinearFilter,
      magFilter: THREE.LinearFilter,
      format: THREE.RGBAFormat,
      type: THREE.UnsignedByteType,
      depthBuffer: false,
    };
    this.lumTarget16 = new THREE.WebGLRenderTarget(16, 16, lumRtOpts);
    this.lumTarget4 = new THREE.WebGLRenderTarget(4, 4, lumRtOpts);
    this.lumTarget1 = new THREE.WebGLRenderTarget(1, 1, lumRtOpts);

    this.bloomEnabled = options.bloomEnabled ?? true;
    this.bloomBlurPasses = Math.max(1, Math.min(2, Math.round(options.bloomBlurPasses ?? 2)));
    this.fxaaEnabled = options.fxaaEnabled ?? true;
    this.autoExposureEnabled = options.autoExposureEnabled ?? false;
    this.autoExposureMin = options.autoExposureMin ?? 0.55;
    this.autoExposureMax = options.autoExposureMax ?? 1.32;
    this.autoExposureKey = options.autoExposureKey ?? 0.21;

    this.brightMaterial = new THREE.ShaderMaterial({
      uniforms: {
        tColor: { value: null as THREE.Texture | null },
        uThreshold: { value: options.bloomThreshold ?? 1.08 },
        uKnee: { value: options.bloomKnee ?? 0.3 },
      },
      vertexShader: FULLSCREEN_VERTEX_SHADER,
      fragmentShader: BRIGHT_EXTRACT_FRAGMENT_SHADER,
      depthTest: false,
      depthWrite: false,
    });

    this.blurMaterial = new THREE.ShaderMaterial({
      uniforms: {
        tInput: { value: null as THREE.Texture | null },
        uTexelSize: { value: new THREE.Vector2(1 / quarterWidth, 1 / quarterHeight) },
        uDirection: { value: new THREE.Vector2(1, 0) },
      },
      vertexShader: FULLSCREEN_VERTEX_SHADER,
      fragmentShader: GAUSSIAN_BLUR_FRAGMENT_SHADER,
      depthTest: false,
      depthWrite: false,
    });

    this.lumExtractMaterial = new THREE.ShaderMaterial({
      uniforms: {
        tInput: { value: null as THREE.Texture | null },
      },
      vertexShader: FULLSCREEN_VERTEX_SHADER,
      fragmentShader: LUM_EXTRACT_FRAGMENT_SHADER,
      depthTest: false,
      depthWrite: false,
    });

    this.lumDownsampleMaterial = new THREE.ShaderMaterial({
      uniforms: {
        tInput: { value: null as THREE.Texture | null },
        uTexelStep: { value: new THREE.Vector2(1 / 16, 1 / 16) },
      },
      vertexShader: FULLSCREEN_VERTEX_SHADER,
      fragmentShader: LUM_DOWNSAMPLE_FRAGMENT_SHADER,
      depthTest: false,
      depthWrite: false,
    });

    this.compositeMaterial = new THREE.ShaderMaterial({
      uniforms: {
        tColor: { value: null as THREE.Texture | null },
        tBloom: { value: this.blurTargetB.texture },
        uBloomEnabled: { value: this.bloomEnabled ? 1.0 : 0.0 },
        uBloomIntensity: { value: options.bloomIntensity ?? 0.32 },
        uVignetteIntensity: { value: options.vignetteIntensity ?? 0.14 },
        uPackLumaInAlpha: { value: 0.0 },
        uBarrelDistortion: { value: options.barrelDistortion ?? 0.0 },
        uChromaticAberration: { value: options.chromaticAberration ?? 0.0 },
        uFilmGrainIntensity: { value: options.filmGrainIntensity ?? 0.0 },
        uTime: { value: 0.0 },
        uOutputToScreen: { value: 1.0 },
        uToneMappingExposure: { value: 1.1 },
      },
      vertexShader: FULLSCREEN_VERTEX_SHADER,
      fragmentShader: COMPOSITE_TONEMAP_FRAGMENT_SHADER,
      depthTest: false,
      depthWrite: false,
    });

    this.fxaaMaterial = new THREE.ShaderMaterial({
      uniforms: {
        tInput: { value: this.compositeTarget.texture },
        uInverseResolution: { value: new THREE.Vector2(1 / safeWidth, 1 / safeHeight) },
        uFxaaEnabled: { value: this.fxaaEnabled ? 1.0 : 0.0 },
        uUsePackedLumaAlpha: { value: 1.0 },
        uFilmGrainIntensity: { value: options.filmGrainIntensity ?? 0.0 },
        uTime: { value: 0.0 },
      },
      vertexShader: FULLSCREEN_VERTEX_SHADER,
      fragmentShader: FXAA_FRAGMENT_SHADER,
      depthTest: false,
      depthWrite: false,
    });

    this.quadScene = new THREE.Scene();
    this.quadCamera = new THREE.OrthographicCamera(-1, 1, 1, -1, 0, 1);
    const quadGeo = new THREE.PlaneGeometry(2, 2);
    this.quadMesh = new THREE.Mesh(quadGeo, this.compositeMaterial);
    this.quadScene.add(this.quadMesh);
  }

  public getPrebuildTargets(): Array<{ name: string; material: THREE.ShaderMaterial }> {
    return [
      { name: "BloomBright", material: this.brightMaterial },
      { name: "BloomBlur", material: this.blurMaterial },
      { name: "BloomComposite", material: this.compositeMaterial },
      { name: "Fxaa", material: this.fxaaMaterial },
    ];
  }

  public getAutoExposurePrebuildTargets(): Array<{ name: string; material: THREE.ShaderMaterial }> {
    return [
      { name: "AutoExposureExtract", material: this.lumExtractMaterial },
      { name: "AutoExposureDownsample", material: this.lumDownsampleMaterial },
    ];
  }

  public setAutoExposureEnabled(
    enabled: boolean,
    options?: { minExposure?: number; maxExposure?: number; targetKey?: number },
  ): void {
    const isEnabling = !this.autoExposureEnabled && enabled;
    this.autoExposureEnabled = enabled;
    if (options?.minExposure !== undefined) {
      this.autoExposureMin = Math.max(0.2, options.minExposure);
    }
    if (options?.maxExposure !== undefined) {
      this.autoExposureMax = Math.max(this.autoExposureMin, options.maxExposure);
    }
    if (options?.targetKey !== undefined) {
      this.autoExposureKey = Math.max(0.05, options.targetKey);
    }
    if (isEnabling) {
      this.autoExposureFrameCounter = 0;
    }
  }

  public isAutoExposureEnabled(): boolean {
    return this.autoExposureEnabled;
  }

  public isFxaaEnabled(): boolean {
    return this.fxaaEnabled;
  }

  public hasFilmGrain(): boolean {
    return (this.fxaaMaterial.uniforms.uFilmGrainIntensity.value as number) > 0.0001;
  }

  public getCurrentExposure(): number {
    return this.compositeMaterial.uniforms.uToneMappingExposure.value as number;
  }

  public getMeasuredLuminance(): number {
    return this.lastMeasuredLuminance;
  }

  public setBodycamParams(params: BodycamOpticalParams): void {
    const hasBarrel = params.barrelDistortion !== undefined;
    if (hasBarrel) {
      this.compositeMaterial.uniforms.uBarrelDistortion.value = THREE.MathUtils.clamp(
        params.barrelDistortion!,
        0.0,
        0.12,
      );
    }
    const hasChromatic = params.chromaticAberration !== undefined;
    if (hasChromatic) {
      this.compositeMaterial.uniforms.uChromaticAberration.value = THREE.MathUtils.clamp(
        params.chromaticAberration!,
        0.0,
        0.008,
      );
    }
    const hasGrain = params.filmGrainIntensity !== undefined;
    if (hasGrain) {
      const clampedGrain = THREE.MathUtils.clamp(params.filmGrainIntensity!, 0.0, 0.12);
      this.compositeMaterial.uniforms.uFilmGrainIntensity.value = clampedGrain;
      this.fxaaMaterial.uniforms.uFilmGrainIntensity.value = clampedGrain;
    }
    const hasTime = params.time !== undefined && Number.isFinite(params.time);
    if (hasTime) {
      this.compositeMaterial.uniforms.uTime.value = params.time!;
      this.fxaaMaterial.uniforms.uTime.value = params.time!;
    }
  }

  public setParams(params: {
    bloomEnabled?: boolean;
    bloomThreshold?: number;
    bloomKnee?: number;
    bloomIntensity?: number;
    bloomBlurPasses?: number;
    fxaaEnabled?: boolean;
    vignetteIntensity?: number;
  }): void {
    const hasBloomEnabled = params.bloomEnabled !== undefined;
    if (hasBloomEnabled) {
      this.bloomEnabled = params.bloomEnabled!;
      this.compositeMaterial.uniforms.uBloomEnabled.value = params.bloomEnabled ? 1.0 : 0.0;
    }
    const hasThreshold = params.bloomThreshold !== undefined;
    if (hasThreshold) {
      this.brightMaterial.uniforms.uThreshold.value = params.bloomThreshold!;
    }
    const hasKnee = params.bloomKnee !== undefined;
    if (hasKnee) {
      this.brightMaterial.uniforms.uKnee.value = params.bloomKnee!;
    }
    const hasIntensity = params.bloomIntensity !== undefined;
    if (hasIntensity) {
      this.compositeMaterial.uniforms.uBloomIntensity.value = params.bloomIntensity!;
    }
    const hasBlurPasses = params.bloomBlurPasses !== undefined;
    if (hasBlurPasses) {
      this.bloomBlurPasses = Math.max(1, Math.min(2, Math.round(params.bloomBlurPasses!)));
    }
    const hasFxaaEnabled = params.fxaaEnabled !== undefined;
    if (hasFxaaEnabled) {
      this.fxaaEnabled = params.fxaaEnabled!;
      this.fxaaMaterial.uniforms.uFxaaEnabled.value = params.fxaaEnabled ? 1.0 : 0.0;
    }
    const hasVignette = params.vignetteIntensity !== undefined;
    if (hasVignette) {
      this.compositeMaterial.uniforms.uVignetteIntensity.value = params.vignetteIntensity!;
    }
  }

  public setOutputToScreen(enabled: boolean, exposure?: number): void {
    this.compositeMaterial.uniforms.uOutputToScreen.value = enabled ? 1.0 : 0.0;
    const hasExposure = exposure !== undefined && Number.isFinite(exposure);
    if (hasExposure) {
      const nextExposure = this.autoExposureEnabled ? this.currentAdaptedExposure : exposure!;
      this.compositeMaterial.uniforms.uToneMappingExposure.value = nextExposure;
      if (!this.autoExposureEnabled) {
        this.currentAdaptedExposure = exposure!;
      }
    }
  }

  /**
   * 16x16 -> 4x4 -> 1x1 の対数平均輝度ダウンサンプルを実行し、
   * 6 フレームおきに 1x1 UnsignedByte 測光値を読んで露出を滑らかに追従させる。
   */
  public updateAutoExposure(
    renderer: THREE.WebGLRenderer,
    inputTexture: THREE.Texture,
    dt = 1 / 60,
  ): void {
    if (!this.autoExposureEnabled) {
      return;
    }

    const canReadPixels = typeof renderer.readRenderTargetPixels === "function";
    if (!canReadPixels) {
      return;
    }

    const shouldMeasureNow = this.autoExposureFrameCounter % 6 === 0;
    this.autoExposureFrameCounter += 1;

    if (shouldMeasureNow) {
      this.lumExtractMaterial.uniforms.tInput.value = inputTexture;
      this.quadMesh.material = this.lumExtractMaterial;
      renderer.setRenderTarget(this.lumTarget16);
      renderer.render(this.quadScene, this.quadCamera);

      this.lumDownsampleMaterial.uniforms.tInput.value = this.lumTarget16.texture;
      this.lumDownsampleMaterial.uniforms.uTexelStep.value.set(1 / 16, 1 / 16);
      this.quadMesh.material = this.lumDownsampleMaterial;
      renderer.setRenderTarget(this.lumTarget4);
      renderer.render(this.quadScene, this.quadCamera);

      this.lumDownsampleMaterial.uniforms.tInput.value = this.lumTarget4.texture;
      this.lumDownsampleMaterial.uniforms.uTexelStep.value.set(1 / 4, 1 / 4);
      renderer.setRenderTarget(this.lumTarget1);
      renderer.render(this.quadScene, this.quadCamera);

      try {
        renderer.readRenderTargetPixels(this.lumTarget1, 0, 0, 1, 1, this.lumPixelBuffer);
        const wNorm = this.lumPixelBuffer[2] / 255;
        const rNorm = this.lumPixelBuffer[0] / 255;
        const gNorm = this.lumPixelBuffer[1] / 255;
        const hasValidWeight = wNorm > 0.01;
        if (hasValidWeight) {
          const avgLogNorm = THREE.MathUtils.clamp(rNorm / wNorm, 0.0, 1.0);
          const avgLinNorm = THREE.MathUtils.clamp(gNorm / wNorm, 0.0, 1.0);
          const logLuma = Math.pow(2.0, avgLogNorm * 12.0 - 8.0);
          const linLuma = avgLinNorm * 2.5;
          // 対数平均とハイライト制限付き線形平均を組み合わせ、夕陽の白飛びと暗部の持ち上げを両立する
          const blendedLuma = logLuma * 0.55 + linLuma * 0.45;
          if (Number.isFinite(blendedLuma) && blendedLuma > 0.001) {
            this.lastMeasuredLuminance = blendedLuma;
          }
        }
      } catch {
        // ヘッドレス環境等で readRenderTargetPixels が非対応の場合は直前の露出を保持して継続
      }
    }

    const safeDt = THREE.MathUtils.clamp(Number.isFinite(dt) ? dt : 1 / 60, 0.0, 0.25);
    const targetExposure = THREE.MathUtils.clamp(
      this.autoExposureKey / Math.max(this.lastMeasuredLuminance, 0.035),
      this.autoExposureMin,
      this.autoExposureMax,
    );
    const adaptSpeed = targetExposure < this.currentAdaptedExposure ? 3.2 : 1.5;
    const adaptAlpha = 1.0 - Math.exp(-safeDt * adaptSpeed);
    this.currentAdaptedExposure = THREE.MathUtils.lerp(
      this.currentAdaptedExposure,
      targetExposure,
      adaptAlpha,
    );
    this.compositeMaterial.uniforms.uToneMappingExposure.value = this.currentAdaptedExposure;
  }

  public setSize(width: number, height: number): void {
    const safeWidth = Math.max(1, Math.floor(width));
    const safeHeight = Math.max(1, Math.floor(height));
    const halfWidth = Math.max(1, Math.floor(safeWidth / 2));
    const halfHeight = Math.max(1, Math.floor(safeHeight / 2));
    const quarterWidth = Math.max(1, Math.floor(safeWidth / 4));
    const quarterHeight = Math.max(1, Math.floor(safeHeight / 4));

    this.renderTarget.setSize(safeWidth, safeHeight);
    this.brightTarget.setSize(halfWidth, halfHeight);
    this.blurTargetA.setSize(quarterWidth, quarterHeight);
    this.blurTargetB.setSize(quarterWidth, quarterHeight);
    this.compositeTarget.setSize(safeWidth, safeHeight);

    this.blurMaterial.uniforms.uTexelSize.value.set(1 / quarterWidth, 1 / quarterHeight);
    this.fxaaMaterial.uniforms.uInverseResolution.value.set(1 / safeWidth, 1 / safeHeight);
  }

  private renderBloomBlurChain(renderer: THREE.WebGLRenderer, inputTexture: THREE.Texture): void {
    const shouldRunBloom =
      this.bloomEnabled &&
      (this.compositeMaterial.uniforms.uBloomIntensity.value as number) > 0.001;
    if (!shouldRunBloom) {
      return;
    }

    // 1. 高輝度抽出 (Half-res)
    this.brightMaterial.uniforms.tColor.value = inputTexture;
    this.quadMesh.material = this.brightMaterial;
    renderer.setRenderTarget(this.brightTarget);
    renderer.render(this.quadScene, this.quadCamera);

    // 2. 分離ガウシアンブラー (Quarter-res, 水平→垂直を最大2パス)
    this.quadMesh.material = this.blurMaterial;
    this.blurMaterial.uniforms.tInput.value = this.brightTarget.texture;
    this.blurMaterial.uniforms.uDirection.value.set(1.0, 0.0);
    renderer.setRenderTarget(this.blurTargetA);
    renderer.render(this.quadScene, this.quadCamera);

    this.blurMaterial.uniforms.tInput.value = this.blurTargetA.texture;
    this.blurMaterial.uniforms.uDirection.value.set(0.0, 1.0);
    renderer.setRenderTarget(this.blurTargetB);
    renderer.render(this.quadScene, this.quadCamera);

    // 2回目の広域ブラーで柔らかい光学グレアを作る（medium 等は 1 反復で帯域削減）
    const shouldRunSecondBlur = this.bloomBlurPasses >= 2;
    if (shouldRunSecondBlur) {
      this.blurMaterial.uniforms.tInput.value = this.blurTargetB.texture;
      this.blurMaterial.uniforms.uDirection.value.set(1.8, 0.0);
      renderer.setRenderTarget(this.blurTargetA);
      renderer.render(this.quadScene, this.quadCamera);

      this.blurMaterial.uniforms.tInput.value = this.blurTargetA.texture;
      this.blurMaterial.uniforms.uDirection.value.set(0.0, 1.8);
      renderer.setRenderTarget(this.blurTargetB);
      renderer.render(this.quadScene, this.quadCamera);
    }
  }

  /**
   * EffectComposer 向けの Linear HDR 合成パス（Bloom 加算 + ビネット + ボディカム光学歪み/色収差）。
   * トーンマッピングおよび Linear→sRGB 変換は後続の `OutputPass` で一度だけ行うため、
   * ここでは常に `uOutputToScreen = 0.0` で Linear HDR のまま出力する。
   */
  public renderLinearComposite(
    renderer: THREE.WebGLRenderer,
    inputTexture: THREE.Texture,
    outputTarget: THREE.WebGLRenderTarget | null,
    dt = 1 / 60,
  ): void {
    const shouldRunAutoExposure = this.autoExposureEnabled;
    if (shouldRunAutoExposure) {
      this.updateAutoExposure(renderer, inputTexture, dt);
    }

    this.renderBloomBlurChain(renderer, inputTexture);

    this.compositeMaterial.uniforms.tColor.value = inputTexture;
    this.compositeMaterial.uniforms.tBloom.value = this.blurTargetB.texture;
    this.compositeMaterial.uniforms.uOutputToScreen.value = 0.0;
    this.compositeMaterial.uniforms.uPackLumaInAlpha.value = 0.0;
    this.quadMesh.material = this.compositeMaterial;
    renderer.setRenderTarget(outputTarget);
    renderer.render(this.quadScene, this.quadCamera);
  }

  /**
   * OutputPass 後の sRGB テクスチャへ FXAA（および有効時はボディカム粒子ノイズ）を適用する。
   */
  public renderFxaa(
    renderer: THREE.WebGLRenderer,
    inputTexture: THREE.Texture,
    outputTarget: THREE.WebGLRenderTarget | null,
    usePackedLumaAlpha = false,
  ): void {
    this.fxaaMaterial.uniforms.tInput.value = inputTexture;
    this.fxaaMaterial.uniforms.uUsePackedLumaAlpha.value = usePackedLumaAlpha ? 1.0 : 0.0;
    this.quadMesh.material = this.fxaaMaterial;
    renderer.setRenderTarget(outputTarget);
    renderer.render(this.quadScene, this.quadCamera);
  }

  public render(
    renderer: THREE.WebGLRenderer,
    inputTexture: THREE.Texture,
    outputTarget: THREE.WebGLRenderTarget | null,
    dt = 1 / 60,
  ): void {
    const shouldRunAutoExposure = this.autoExposureEnabled;
    if (shouldRunAutoExposure) {
      this.updateAutoExposure(renderer, inputTexture, dt);
    }

    this.renderBloomBlurChain(renderer, inputTexture);

    // 3. HDR ブルーム加算 + ACESFilmic + Linear→sRGB 変換
    this.compositeMaterial.uniforms.tColor.value = inputTexture;
    this.compositeMaterial.uniforms.tBloom.value = this.blurTargetB.texture;
    this.compositeMaterial.uniforms.uPackLumaInAlpha.value = this.fxaaEnabled ? 1.0 : 0.0;
    this.quadMesh.material = this.compositeMaterial;

    if (!this.fxaaEnabled) {
      renderer.setRenderTarget(outputTarget);
      renderer.render(this.quadScene, this.quadCamera);
      return;
    }

    renderer.setRenderTarget(this.compositeTarget);
    renderer.render(this.quadScene, this.quadCamera);

    // 4. sRGB 空間での FXAA アンチエイリアス最終出力（Luma-in-Alpha パックを利用）
    this.renderFxaa(renderer, this.compositeTarget.texture, outputTarget, true);
  }

  public dispose(): void {
    this.renderTarget.dispose();
    this.brightTarget.dispose();
    this.blurTargetA.dispose();
    this.blurTargetB.dispose();
    this.compositeTarget.dispose();
    this.lumTarget16.dispose();
    this.lumTarget4.dispose();
    this.lumTarget1.dispose();
    this.brightMaterial.dispose();
    this.blurMaterial.dispose();
    this.lumExtractMaterial.dispose();
    this.lumDownsampleMaterial.dispose();
    this.compositeMaterial.dispose();
    this.fxaaMaterial.dispose();
    this.quadMesh.geometry.dispose();
  }
}
