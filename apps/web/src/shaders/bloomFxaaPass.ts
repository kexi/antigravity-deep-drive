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
  fxaaEnabled?: boolean;
  vignetteIntensity?: number;
  renderer?: THREE.WebGLRenderer;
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

const COMPOSITE_TONEMAP_FRAGMENT_SHADER = /* glsl */ `
  uniform sampler2D tColor;
  uniform sampler2D tBloom;
  uniform float uBloomEnabled;
  uniform float uBloomIntensity;
  uniform float uVignetteIntensity;
  ${POST_PROCESS_SCREEN_OUTPUT_GLSL}

  varying vec2 vUv;

  void main() {
    vec4 baseSample = texture2D(tColor, vUv);
    vec3 hdrColor = max(baseSample.rgb, vec3(0.0));

    if (uBloomEnabled > 0.5 && uBloomIntensity > 0.001) {
      vec3 bloom = max(texture2D(tBloom, vUv).rgb, vec3(0.0));
      hdrColor += bloom * uBloomIntensity;
    }

    // 画面端の自然な光学ビネット（過度な黒ずみを避けつつ奥行きを強調）
    vec2 centered = vUv - vec2(0.5);
    float distSq = dot(centered, centered);
    float vignette = 1.0 - smoothstep(0.18, 0.72, distSq) * uVignetteIntensity;
    hdrColor *= clamp(vignette, 0.72, 1.0);

    vec3 outRgb = applyScreenOutput(hdrColor);
    gl_FragColor = vec4(outRgb, clamp(baseSample.a, 0.0, 1.0));
  }
`;

const FXAA_FRAGMENT_SHADER = /* glsl */ `
  uniform sampler2D tInput;
  uniform vec2 uInverseResolution;
  uniform float uFxaaEnabled;

  varying vec2 vUv;

  float sampleLuma(vec3 rgb) {
    return dot(rgb, vec3(0.299, 0.587, 0.114));
  }

  void main() {
    vec4 centerSample = texture2D(tInput, vUv);
    if (uFxaaEnabled < 0.5) {
      gl_FragColor = centerSample;
      return;
    }

    vec2 px = uInverseResolution;
    vec3 rgbNW = texture2D(tInput, vUv + vec2(-px.x, -px.y)).rgb;
    vec3 rgbNE = texture2D(tInput, vUv + vec2(px.x, -px.y)).rgb;
    vec3 rgbSW = texture2D(tInput, vUv + vec2(-px.x, px.y)).rgb;
    vec3 rgbSE = texture2D(tInput, vUv + vec2(px.x, px.y)).rgb;
    vec3 rgbM = centerSample.rgb;

    float lumaNW = sampleLuma(rgbNW);
    float lumaNE = sampleLuma(rgbNE);
    float lumaSW = sampleLuma(rgbSW);
    float lumaSE = sampleLuma(rgbSE);
    float lumaM = sampleLuma(rgbM);

    float lumaMin = min(lumaM, min(min(lumaNW, lumaNE), min(lumaSW, lumaSE)));
    float lumaMax = max(lumaM, max(max(lumaNW, lumaNE), max(lumaSW, lumaSE)));
    float lumaRange = lumaMax - lumaMin;

    // 標識文字や看板の細い高コントラスト線を潰さないよう、閾値と最大スパンを締めてエッジのみ滑らかにする
    if (lumaRange < max(0.0625, lumaMax * 0.125)) {
      gl_FragColor = centerSample;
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
    gl_FragColor = vec4(finalRgb, centerSample.a);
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

  private readonly brightMaterial: THREE.ShaderMaterial;
  private readonly blurMaterial: THREE.ShaderMaterial;

  private readonly quadScene: THREE.Scene;
  private readonly quadCamera: THREE.OrthographicCamera;
  private readonly quadMesh: THREE.Mesh;

  private bloomEnabled: boolean;
  private fxaaEnabled: boolean;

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

    this.bloomEnabled = options.bloomEnabled ?? true;
    this.fxaaEnabled = options.fxaaEnabled ?? true;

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

    this.compositeMaterial = new THREE.ShaderMaterial({
      uniforms: {
        tColor: { value: null as THREE.Texture | null },
        tBloom: { value: this.blurTargetB.texture },
        uBloomEnabled: { value: this.bloomEnabled ? 1.0 : 0.0 },
        uBloomIntensity: { value: options.bloomIntensity ?? 0.32 },
        uVignetteIntensity: { value: options.vignetteIntensity ?? 0.14 },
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

  public setParams(params: {
    bloomEnabled?: boolean;
    bloomThreshold?: number;
    bloomKnee?: number;
    bloomIntensity?: number;
    fxaaEnabled?: boolean;
    vignetteIntensity?: number;
  }): void {
    if (params.bloomEnabled !== undefined) {
      this.bloomEnabled = params.bloomEnabled;
      this.compositeMaterial.uniforms.uBloomEnabled.value = params.bloomEnabled ? 1.0 : 0.0;
    }
    if (params.bloomThreshold !== undefined) {
      this.brightMaterial.uniforms.uThreshold.value = params.bloomThreshold;
    }
    if (params.bloomKnee !== undefined) {
      this.brightMaterial.uniforms.uKnee.value = params.bloomKnee;
    }
    if (params.bloomIntensity !== undefined) {
      this.compositeMaterial.uniforms.uBloomIntensity.value = params.bloomIntensity;
    }
    if (params.fxaaEnabled !== undefined) {
      this.fxaaEnabled = params.fxaaEnabled;
      this.fxaaMaterial.uniforms.uFxaaEnabled.value = params.fxaaEnabled ? 1.0 : 0.0;
    }
    if (params.vignetteIntensity !== undefined) {
      this.compositeMaterial.uniforms.uVignetteIntensity.value = params.vignetteIntensity;
    }
  }

  public setOutputToScreen(enabled: boolean, exposure?: number): void {
    this.compositeMaterial.uniforms.uOutputToScreen.value = enabled ? 1.0 : 0.0;
    const hasExposure = exposure !== undefined && Number.isFinite(exposure);
    if (hasExposure) {
      this.compositeMaterial.uniforms.uToneMappingExposure.value = exposure!;
    }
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

  public render(
    renderer: THREE.WebGLRenderer,
    inputTexture: THREE.Texture,
    outputTarget: THREE.WebGLRenderTarget | null,
  ): void {
    const shouldRunBloom =
      this.bloomEnabled &&
      (this.compositeMaterial.uniforms.uBloomIntensity.value as number) > 0.001;

    if (shouldRunBloom) {
      // 1. 高輝度抽出 (Half-res)
      this.brightMaterial.uniforms.tColor.value = inputTexture;
      this.quadMesh.material = this.brightMaterial;
      renderer.setRenderTarget(this.brightTarget);
      renderer.render(this.quadScene, this.quadCamera);

      // 2. 分離ガウシアンブラー (Quarter-res, 水平→垂直を2パス)
      this.quadMesh.material = this.blurMaterial;
      this.blurMaterial.uniforms.tInput.value = this.brightTarget.texture;
      this.blurMaterial.uniforms.uDirection.value.set(1.0, 0.0);
      renderer.setRenderTarget(this.blurTargetA);
      renderer.render(this.quadScene, this.quadCamera);

      this.blurMaterial.uniforms.tInput.value = this.blurTargetA.texture;
      this.blurMaterial.uniforms.uDirection.value.set(0.0, 1.0);
      renderer.setRenderTarget(this.blurTargetB);
      renderer.render(this.quadScene, this.quadCamera);

      // 2回目の広域ブラーで柔らかい光学グレアを作る
      this.blurMaterial.uniforms.tInput.value = this.blurTargetB.texture;
      this.blurMaterial.uniforms.uDirection.value.set(1.8, 0.0);
      renderer.setRenderTarget(this.blurTargetA);
      renderer.render(this.quadScene, this.quadCamera);

      this.blurMaterial.uniforms.tInput.value = this.blurTargetA.texture;
      this.blurMaterial.uniforms.uDirection.value.set(0.0, 1.8);
      renderer.setRenderTarget(this.blurTargetB);
      renderer.render(this.quadScene, this.quadCamera);
    }

    // 3. HDR ブルーム加算 + ACESFilmic + Linear→sRGB 変換
    this.compositeMaterial.uniforms.tColor.value = inputTexture;
    this.compositeMaterial.uniforms.tBloom.value = this.blurTargetB.texture;
    this.quadMesh.material = this.compositeMaterial;

    if (!this.fxaaEnabled) {
      renderer.setRenderTarget(outputTarget);
      renderer.render(this.quadScene, this.quadCamera);
      return;
    }

    renderer.setRenderTarget(this.compositeTarget);
    renderer.render(this.quadScene, this.quadCamera);

    // 4. sRGB 空間での FXAA アンチエイリアス最終出力
    this.fxaaMaterial.uniforms.tInput.value = this.compositeTarget.texture;
    this.quadMesh.material = this.fxaaMaterial;
    renderer.setRenderTarget(outputTarget);
    renderer.render(this.quadScene, this.quadCamera);
  }

  public dispose(): void {
    this.renderTarget.dispose();
    this.brightTarget.dispose();
    this.blurTargetA.dispose();
    this.blurTargetB.dispose();
    this.compositeTarget.dispose();
    this.brightMaterial.dispose();
    this.blurMaterial.dispose();
    this.compositeMaterial.dispose();
    this.fxaaMaterial.dispose();
    this.quadMesh.geometry.dispose();
  }
}
