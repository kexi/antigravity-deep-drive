import * as THREE from "three";
import { GTAOPass } from "three/addons/postprocessing/GTAOPass.js";
import { getGraphicsQualityPreset } from "../core/graphicsQuality";
import type { GraphicsQuality } from "../types";
import { resolvePostProcessRenderTargetType } from "./postProcessUtils";

export type GtaoOutputMode = "default" | "ao" | "denoise" | "diffuse" | "depth" | "off";

export interface GtaoTuningParams {
  /** ワールド空間の AO サンプリング半径 [m] */
  radius: number;
  /** ステップ距離の指数（>1.0 で接地・隅の近傍へサンプルを集中させる） */
  distanceExponent: number;
  /** 深度不連続の棄却厚み [m]（前景の車体・電柱・ピラーが背景にハローを落とすのを防ぐ） */
  thickness: number;
  /** 外縁距離フォールオフ係数（1.0 で半径端の輪郭リングを最も滑らかに減衰） */
  distanceFallOff: number;
  /** AO コントラスト指数（pow(ao, scale)） */
  scale: number;
  /** 画面空間半径ではなくワールド空間メートル半径を使用 */
  screenSpaceRadius: boolean;
  /** 線形 HDR シーン色への乗算合成強度（既存接地影・建築足元AOとの二重暗化を防ぐため抑制） */
  blendIntensity: number;
  /** Poisson Denoise 輝度重み閾値 */
  pdLumaPhi: number;
  /** Poisson Denoise 平面深度差閾値 [m]（縁石・タイヤ・電柱境界でのにじみを防止） */
  pdDepthPhi: number;
  /** Poisson Denoise 法線類似度指数（90度コーナーの締まりを保持） */
  pdNormalPhi: number;
  /** Poisson Denoise ぼかし半径 [AO ターゲット px] */
  pdRadius: number;
  /** Poisson Denoise リング数 */
  pdRings: number;
  /** Poisson Denoise 半径指数 */
  pdRadiusExponent: number;
  /** 遠景 24bit 深度量子化アーティファクト抑止・負荷削減用の距離フェード開始距離 [m] */
  fadeStartDistance: number;
  /** 遠景 24bit 深度量子化アーティファクト抑止・負荷削減用の距離フェード終了（早期 discard）距離 [m] */
  fadeEndDistance: number;
}

export interface GtaoQualityConfig {
  enabled: boolean;
  resolutionScale: number;
  samples: number;
  pdSamples: number;
  tuning: GtaoTuningParams;
}

export interface GtaoDiagnostics {
  supported: boolean;
  enabled: boolean;
  quality: GraphicsQuality;
  resolutionScale: number;
  width: number;
  height: number;
  samples: number;
  pdSamples: number;
  blendIntensity: number;
  radius: number;
  thickness: number;
  distanceExponent: number;
  distanceFallOff: number;
  scale: number;
  pdDepthPhi: number;
  pdNormalPhi: number;
  pdRadius: number;
  fadeStartDistance: number;
  fadeEndDistance: number;
  reusesSceneDepth: boolean;
  outputMode: GtaoOutputMode;
  lastRenderMs: number;
}

/**
 * 都市ドライブシーン（1 Unit = 1.0m、camera.near=0.1 / far=12000、既存接地表現共存）向けの GTAO 既定パラメータ。
 * - Why not Three.js 既定値 (radius=0.25, blendIntensity=1.0, pdDepthPhi=2.0, pdRadius=8) をそのまま使わないか:
 *   1. `radius=0.25m`（小物スタジオ基準）では全高 1.43m 車両・30m 級ビル群・高架橋・階段の接地感が 15〜50m 先で
 *      サブピクセル化し視認できなかった。実測検証で `radius=1.5m` / `distanceExponent=1.35` / `thickness=1.6m` /
 *      `distanceFallOff=0.85` / `scale=1.35` に調整した結果、車内インパネ・車両下回り・縁石・ガードレール支柱・
 *      階段・建物基壇のすべてでハローなしに自然な接地感を得た。
 *   2. 本アプリは既に `VehicleContactShadow` (opacity 0.92)、NPC 接地影 (0.85)、建築足元 `computeBuildingContactAo`
 *      (下限 0.76)、縁石・L 型側溝の接地 AO (0.44〜0.48) を備えるため、`blendIntensity=1.0` では二重暗化で黒潰れする。
 *      合成強度を `0.72` に抑えることで既存接地表現を破綻させずに全 3D ジオメトリの締まりを底上げする。
 *   3. `pdDepthPhi=2.0m` / `pdRadius=8px` は縁石や電柱・車体境界を跨いで AO を滲ませハローを生むため、
 *      `pdDepthPhi=0.75m` / `pdNormalPhi=4.5` / `pdRadius=5px`（medium 1/2 解像度: `4px`）でエッジ保存性を高める。
 *   4. `camera.near=0.1` / `far=12000` の 24bit 深度バッファでは 300m 以遠の水平線ビル群に深度量子化由来の
 *      偽黒化パッチが生じることを実機確認したため、`95m..175m` で滑らかにフェードアウトし `175m` 以遠は早期 `discard` する。
 */
export const GTAO_BASE_TUNING: Readonly<GtaoTuningParams> = {
  radius: 1.5,
  distanceExponent: 1.35,
  thickness: 1.6,
  distanceFallOff: 0.85,
  scale: 1.35,
  screenSpaceRadius: false,
  blendIntensity: 0.72,
  pdLumaPhi: 8.0,
  pdDepthPhi: 0.75,
  pdNormalPhi: 4.5,
  pdRadius: 5.0,
  pdRings: 2.0,
  pdRadiusExponent: 2.0,
  fadeStartDistance: 95.0,
  fadeEndDistance: 175.0,
};

const GTAO_OUTPUT_MODE_TO_CODE: Record<GtaoOutputMode, number> = {
  default: GTAOPass.OUTPUT.Default,
  ao: GTAOPass.OUTPUT.AO,
  denoise: GTAOPass.OUTPUT.Denoise,
  diffuse: GTAOPass.OUTPUT.Diffuse,
  depth: GTAOPass.OUTPUT.Depth,
  off: GTAOPass.OUTPUT.Off,
};

/**
 * レンダラーが Three.js `GTAOPass` を安全に実行できるか判定する。
 * - `GTAOShader` / `PoissonDenoiseShader` は `textureSize` / `texelFetch` / `textureLod` を使用するため WebGL2 が必須。
 * - `GTAOPass._renderPass` はクリアカラー退避・復元に `getClearColor` / `getClearAlpha` / `setClearColor` / `setClearAlpha` を呼ぶため、
 *   これらのメソッドを欠く最小ヘッドレスモックでは例外を出さずに安全バイパスする。
 */
export function isGtaoSupportedOnRenderer(renderer?: THREE.WebGLRenderer): boolean {
  const hasRenderer = Boolean(renderer);
  if (!hasRenderer) {
    return false;
  }

  const isWebGL2 = renderer!.capabilities?.isWebGL2 === true;
  if (!isWebGL2) {
    return false;
  }

  const hasClearColorApi =
    typeof renderer!.getClearColor === "function" &&
    typeof renderer!.getClearAlpha === "function" &&
    typeof renderer!.setClearColor === "function" &&
    typeof renderer!.setClearAlpha === "function";

  return hasClearColorApi;
}

/**
 * 品質プリセットから GTAO の解像度倍率・サンプル数・デノイズ設定を解決する。
 */
export function resolveGtaoQualityConfig(quality: GraphicsQuality): GtaoQualityConfig {
  const preset = getGraphicsQualityPreset(quality);
  const isDisabled = !preset.postProcessGtao || preset.gtaoResolutionScale <= 0;
  if (isDisabled) {
    return {
      enabled: false,
      resolutionScale: 0,
      samples: 0,
      pdSamples: 0,
      tuning: { ...GTAO_BASE_TUNING },
    };
  }

  const isHalfResolution = preset.gtaoResolutionScale < 0.75;
  return {
    enabled: true,
    resolutionScale: THREE.MathUtils.clamp(preset.gtaoResolutionScale, 0.25, 1.0),
    samples: Math.max(3, Math.round(preset.gtaoSamples)),
    pdSamples: Math.max(4, Math.round(preset.gtaoPdSamples)),
    tuning: {
      ...GTAO_BASE_TUNING,
      // 1/2 解像度時は AO ターゲット 1px = 画面 2px になるため、デノイズ半径を 4px に締めてエッジ滲みを抑える
      pdRadius: isHalfResolution ? 4.0 : GTAO_BASE_TUNING.pdRadius,
    },
  };
}

/**
 * コンポーザー基準寸法と GTAO 解像度倍率から AO ターゲットの実ピクセル寸法を算出する。
 */
export function resolveGtaoDimensions(
  baseWidth: number,
  baseHeight: number,
  resolutionScale: number,
): { width: number; height: number } {
  const safeWidth = Number.isFinite(baseWidth) && baseWidth > 0 ? baseWidth : 1;
  const safeHeight = Number.isFinite(baseHeight) && baseHeight > 0 ? baseHeight : 1;
  const safeScale =
    Number.isFinite(resolutionScale) && resolutionScale > 0
      ? THREE.MathUtils.clamp(resolutionScale, 0.25, 1.0)
      : 1.0;

  return {
    width: Math.max(1, Math.round(safeWidth * safeScale)),
    height: Math.max(1, Math.round(safeHeight * safeScale)),
  };
}

/**
 * Three.js 公式 `GTAOPass`（`three/addons/postprocessing/GTAOPass.js`）を統括するコントローラー。
 *
 * 【設計方針】
 * 1. **既存シーン深度テクスチャの再利用 (`setGBuffer(sceneDepthTexture)`)**:
 *    Why not 既定の `_renderGBuffer = true`（`scene.overrideMaterial = MeshNormalMaterial` で全シーン再描画）を使わないか:
 *    - 本シーンのフロントガラス・サイド/リアガラス・ヘッドライト光束・車両接地影・雨粒 InstancedMesh・雲・路面標示は
 *      `transparent: true, depthWrite: false` で描画されているが、`scene.overrideMaterial` はこれら透明マテリアルも
 *      不透明な `MeshNormalMaterial` に差し替えてしまい、コックピット視点ではフロントガラスが壁として車外を完全遮蔽し、
 *      雨粒・光束・接地影プレートが巨大な黒塊 AO を発生させる。
 *    - さらに数千棟の PLATEAU 建築・街路プロップ・樹木を毎フレーム 2 回描画するとドローコールと頂点負荷が倍増し、
 *      `treeShader` の風揺れや `alphaTest` 葉カード抜きも失われる。
 *    - `setGBuffer(sceneDepthTexture)` により `SceneDepthMsaaPass` が描画済みの深度テクスチャ（`depthWrite: false` の
 *      透明ガラス等は自動的に除外、不透明・`alphaTest`・風揺れ頂点は厳密一致）を共有し、
 *      `GTAOShader` / `PoissonDenoiseShader` 内蔵の 2 次エッジ保存法線復元 (`NORMAL_VECTOR_TYPE = 0`) で
 *      追加シーンドローコール **+0** を実現する。
 * 2. **品質プリセット連動（High=フル / Medium=1/2 / Low=OFF）**:
 *    `RenderPipeline` のコンポーザー寸法に対し High は 1.0x、Medium は 0.5x で GTAO と Poisson Denoise を実行し、
 *    Low または WebGL1 環境ではパス自体を完全バイパスする。
 * 3. **リソース完全解放**:
 *    Three.js r187 の `GTAOPass.dispose()` は `gtaoMaterial` / `blendMaterial` の解放漏れがあるため、
 *    本コントローラーの `dispose()` で補完解放する。
 */
export class GtaoPassController {
  public readonly pass: GTAOPass;
  public readonly supported: boolean;

  private readonly emptyScene: THREE.Scene;
  private readonly depthTexture: THREE.DepthTexture;
  private activeQuality: GraphicsQuality;
  private activeConfig: GtaoQualityConfig;
  private baseWidth: number;
  private baseHeight: number;
  private outputMode: GtaoOutputMode = "default";
  private runtimeEnabledOverride: boolean | null = null;
  private appliedSamples = -1;
  private appliedPdSamples = -1;
  private appliedPdRadius = -1;
  private lastRenderMs = 0;

  constructor(
    renderer: THREE.WebGLRenderer,
    camera: THREE.PerspectiveCamera,
    sceneDepthTexture: THREE.DepthTexture,
    baseWidth: number,
    baseHeight: number,
    initialQuality: GraphicsQuality = "high",
  ) {
    this.supported = isGtaoSupportedOnRenderer(renderer);
    this.depthTexture = sceneDepthTexture;
    this.emptyScene = new THREE.Scene();
    this.activeQuality = initialQuality;
    this.activeConfig = resolveGtaoQualityConfig(initialQuality);
    this.baseWidth = Math.max(1, Math.round(baseWidth));
    this.baseHeight = Math.max(1, Math.round(baseHeight));

    const initialDims = resolveGtaoDimensions(
      this.baseWidth,
      this.baseHeight,
      this.activeConfig.enabled ? this.activeConfig.resolutionScale : 0.5,
    );

    // Why parameters に depthTexture を渡して生成するか:
    // 初期化時から `_renderGBuffer = false` とし、不要な `normalRenderTarget` (HalfFloat + DepthStencil) の
    // VRAM 確保および `overrideMaterial` による全シーン二重描画を最初から回避するため。
    this.pass = new GTAOPass(this.emptyScene, camera, initialDims.width, initialDims.height, {
      depthTexture: this.depthTexture,
    });
    this.pass.output = GTAOPass.OUTPUT.Default;
    this.pass.renderToScreen = false;

    const rtType = resolvePostProcessRenderTargetType(renderer);
    const needsFallbackRtType = rtType !== THREE.HalfFloatType;
    if (needsFallbackRtType) {
      this.replaceInternalRenderTargetType(rtType);
    }

    this.patchGtaoDistanceFadeAndGuards();
    this.applyTuningToMaterials(this.activeConfig, true);
    this.pass.setSize(initialDims.width, initialDims.height);
  }

  /**
   * 公式 `GTAOShader` / `PoissonDenoiseShader` に以下 2 点の安全拡張を注入する。
   * 1. **遠景距離フェード & 早期 discard (`uFadeStartDistance..uFadeEndDistance`)**:
   *    `camera.near=0.1, far=12000` の 24bit 深度バッファでは 300m 以遠の水平線ビル群に
   *    深度量子化段差由来の偽黒化が発生する。`175m` 以遠を早期 `discard`（クリア値 1.0 保持）することで
   *    水平線アーティファクトを根絶し、同時に遠景ピクセルの 24 タップ走査・デノイズを省略して負荷を削減する。
   * 2. **`cosHorizons` クランプ**:
   *    Apple Metal / ANGLE 環境での浮動小数丸め誤差による `acos(>1)` / `sqrt(<0)` NaN スパイクを防止する。
   */
  private patchGtaoDistanceFadeAndGuards(): void {
    const gtaoMat = this.pass.gtaoMaterial;
    gtaoMat.uniforms.uFadeStartDistance = { value: GTAO_BASE_TUNING.fadeStartDistance };
    gtaoMat.uniforms.uFadeEndDistance = { value: GTAO_BASE_TUNING.fadeEndDistance };

    let gtaoFrag = gtaoMat.fragmentShader;
    gtaoFrag = gtaoFrag.replace(
      "uniform float scale;",
      "uniform float scale;\n\t\tuniform float uFadeStartDistance;\n\t\tuniform float uFadeEndDistance;",
    );
    gtaoFrag = gtaoFrag.replace(
      "vec3 viewPos = getViewPosition(vUv, depth);",
      [
        "vec3 viewPos = getViewPosition(vUv, depth);",
        "\t\t\tfloat gtaoViewDist = -viewPos.z;",
        "\t\t\tif (gtaoViewDist >= uFadeEndDistance) {",
        "\t\t\t\tdiscard;",
        "\t\t\t\treturn;",
        "\t\t\t}",
      ].join("\n"),
    );
    gtaoFrag = gtaoFrag.replace(
      "vec2 sinHorizons = sqrt(1. - cosHorizons * cosHorizons);",
      [
        "cosHorizons = clamp(cosHorizons, vec2(-1.0), vec2(1.0));",
        "\t\t\t\tvec2 sinHorizons = sqrt(max(vec2(0.0), 1. - cosHorizons * cosHorizons));",
      ].join("\n"),
    );
    gtaoFrag = gtaoFrag.replace(
      "ao = pow(ao, scale);",
      [
        "ao = pow(ao, scale);",
        "\t\t\tfloat gtaoDistFade = 1.0 - smoothstep(uFadeStartDistance, uFadeEndDistance, gtaoViewDist);",
        "\t\t\tao = mix(1.0, ao, gtaoDistFade);",
      ].join("\n"),
    );
    gtaoMat.fragmentShader = gtaoFrag;
    gtaoMat.needsUpdate = true;

    const pdMat = this.pass.pdMaterial;
    pdMat.uniforms.uFadeEndDistance = { value: GTAO_BASE_TUNING.fadeEndDistance };
    let pdFrag = pdMat.fragmentShader;
    pdFrag = pdFrag.replace(
      "uniform float radius;",
      "uniform float radius;\n\t\tuniform float uFadeEndDistance;",
    );
    pdFrag = pdFrag.replace(
      "vec3 viewPos = getViewPosition(vUv, depth);",
      [
        "vec3 viewPos = getViewPosition(vUv, depth);",
        "\t\t\tif (-viewPos.z >= uFadeEndDistance) {",
        "\t\t\t\tdiscard;",
        "\t\t\t\treturn;",
        "\t\t\t}",
      ].join("\n"),
    );
    pdMat.fragmentShader = pdFrag;
    pdMat.needsUpdate = true;
  }

  private replaceInternalRenderTargetType(rtType: THREE.TextureDataType): void {
    const prevGtaoRt = this.pass.gtaoRenderTarget;
    const prevPdRt = this.pass.pdRenderTarget;
    const width = prevGtaoRt.width;
    const height = prevGtaoRt.height;

    this.pass.gtaoRenderTarget = new THREE.WebGLRenderTarget(width, height, {
      minFilter: THREE.LinearFilter,
      magFilter: THREE.LinearFilter,
      format: THREE.RGBAFormat,
      type: rtType,
      depthBuffer: false,
    });
    this.pass.pdRenderTarget = this.pass.gtaoRenderTarget.clone();
    this.pass.pdMaterial.uniforms.tDiffuse.value = this.pass.gtaoRenderTarget.texture;

    prevGtaoRt.dispose();
    prevPdRt.dispose();
  }

  private applyTuningToMaterials(config: GtaoQualityConfig, forceUpdate: boolean): void {
    const { tuning } = config;
    this.pass.blendIntensity = tuning.blendIntensity;

    const gtaoUniforms = this.pass.gtaoMaterial.uniforms;
    gtaoUniforms.radius.value = tuning.radius;
    gtaoUniforms.distanceExponent.value = tuning.distanceExponent;
    gtaoUniforms.thickness.value = tuning.thickness;
    gtaoUniforms.distanceFallOff.value = tuning.distanceFallOff;
    gtaoUniforms.scale.value = tuning.scale;
    if (gtaoUniforms.uFadeStartDistance) {
      gtaoUniforms.uFadeStartDistance.value = tuning.fadeStartDistance;
    }
    if (gtaoUniforms.uFadeEndDistance) {
      gtaoUniforms.uFadeEndDistance.value = tuning.fadeEndDistance;
    }
    if (this.pass.pdMaterial.uniforms.uFadeEndDistance) {
      this.pass.pdMaterial.uniforms.uFadeEndDistance.value = tuning.fadeEndDistance;
    }

    const targetScreenSpaceDefine = tuning.screenSpaceRadius ? 1 : 0;
    const hasScreenSpaceChanged =
      this.pass.gtaoMaterial.defines.SCREEN_SPACE_RADIUS !== targetScreenSpaceDefine;
    const nextSamples = config.enabled ? config.samples : Math.max(this.appliedSamples, 9);
    const hasSamplesChanged = forceUpdate || this.appliedSamples !== nextSamples;
    if (hasSamplesChanged || hasScreenSpaceChanged) {
      this.pass.gtaoMaterial.defines.SAMPLES = nextSamples;
      this.pass.gtaoMaterial.defines.SCREEN_SPACE_RADIUS = targetScreenSpaceDefine;
      this.pass.gtaoMaterial.needsUpdate = true;
      this.appliedSamples = nextSamples;
    }

    const nextPdSamples = config.enabled ? config.pdSamples : Math.max(this.appliedPdSamples, 8);
    const hasPdSamplesChanged = forceUpdate || this.appliedPdSamples !== nextPdSamples;
    const hasPdRadiusChanged = forceUpdate || this.appliedPdRadius !== tuning.pdRadius;
    if (hasPdSamplesChanged || hasPdRadiusChanged) {
      this.pass.updatePdMaterial({
        lumaPhi: tuning.pdLumaPhi,
        depthPhi: tuning.pdDepthPhi,
        normalPhi: tuning.pdNormalPhi,
        radius: tuning.pdRadius,
        rings: tuning.pdRings,
        radiusExponent: tuning.pdRadiusExponent,
        samples: nextPdSamples,
      });
      this.appliedPdSamples = nextPdSamples;
      this.appliedPdRadius = tuning.pdRadius;
    }
  }

  public isEffectivelyEnabled(quality: GraphicsQuality = this.activeQuality): boolean {
    if (!this.supported) {
      return false;
    }
    const isOverriddenOff = this.runtimeEnabledOverride === false;
    if (isOverriddenOff) {
      return false;
    }
    const isOutputOff = this.outputMode === "off";
    if (isOutputOff) {
      return false;
    }
    const presetConfig =
      quality === this.activeQuality ? this.activeConfig : resolveGtaoQualityConfig(quality);
    const isPresetEnabled = presetConfig.enabled;
    const isOverriddenOn = this.runtimeEnabledOverride === true;
    return isPresetEnabled || isOverriddenOn;
  }

  public setQuality(quality: GraphicsQuality, baseWidth?: number, baseHeight?: number): void {
    const nextConfig = resolveGtaoQualityConfig(quality);
    const hasWidthArg = baseWidth !== undefined && Number.isFinite(baseWidth) && baseWidth > 0;
    const hasHeightArg = baseHeight !== undefined && Number.isFinite(baseHeight) && baseHeight > 0;
    const nextBaseWidth = hasWidthArg ? Math.max(1, Math.round(baseWidth!)) : this.baseWidth;
    const nextBaseHeight = hasHeightArg ? Math.max(1, Math.round(baseHeight!)) : this.baseHeight;

    const prevScale = this.activeConfig.resolutionScale;
    const hasDimensionsChanged =
      nextBaseWidth !== this.baseWidth ||
      nextBaseHeight !== this.baseHeight ||
      nextConfig.resolutionScale !== prevScale;

    this.activeQuality = quality;
    this.activeConfig = nextConfig;
    this.baseWidth = nextBaseWidth;
    this.baseHeight = nextBaseHeight;

    if (nextConfig.enabled) {
      this.applyTuningToMaterials(nextConfig, false);
    }

    if (hasDimensionsChanged && nextConfig.enabled) {
      const dims = resolveGtaoDimensions(
        this.baseWidth,
        this.baseHeight,
        nextConfig.resolutionScale,
      );
      this.pass.setSize(dims.width, dims.height);
    }
  }

  public setSize(baseWidth: number, baseHeight: number): void {
    this.baseWidth = Math.max(1, Math.round(baseWidth));
    this.baseHeight = Math.max(1, Math.round(baseHeight));
    const scale = this.activeConfig.enabled ? this.activeConfig.resolutionScale : 0.5;
    const dims = resolveGtaoDimensions(this.baseWidth, this.baseHeight, scale);
    this.pass.setSize(dims.width, dims.height);
  }

  /**
   * 検証・デバッグ用に GTAO の出力モード（Default / AO / Denoise / Diffuse / Depth / Off）を切り替える。
   */
  public setOutputMode(mode: GtaoOutputMode): void {
    this.outputMode = mode;
    this.pass.output = GTAO_OUTPUT_MODE_TO_CODE[mode];
  }

  /**
   * 検証・A/B 比較用に実行時の ON/OFF を一時上書きする（`null` で品質プリセット連動へ復帰）。
   */
  public setRuntimeEnabledOverride(enabled: boolean | null): void {
    this.runtimeEnabledOverride = enabled;
  }

  /**
   * 検証・調整用に合成強度や主要パラメータを動的調整する。
   */
  public setTuningOverride(partial: Partial<GtaoTuningParams>): void {
    const nextTuning: GtaoTuningParams = {
      ...this.activeConfig.tuning,
      ...partial,
    };
    this.activeConfig = {
      ...this.activeConfig,
      tuning: nextTuning,
    };
    this.applyTuningToMaterials(this.activeConfig, false);
  }

  public getCompileTargets(): Array<{ name: string; material: THREE.ShaderMaterial }> {
    if (!this.supported) {
      return [];
    }
    return [
      { name: "Gtao", material: this.pass.gtaoMaterial },
      { name: "GtaoDenoise", material: this.pass.pdMaterial },
      { name: "GtaoCopy", material: this.pass.copyMaterial },
      { name: "GtaoBlend", material: this.pass.blendMaterial },
    ];
  }

  public render(
    renderer: THREE.WebGLRenderer,
    scene: THREE.Scene,
    camera: THREE.PerspectiveCamera,
    sceneColorTarget: THREE.WebGLRenderTarget,
    writeBuffer: THREE.WebGLRenderTarget,
    deltaTime = 0,
    maskActive = false,
  ): void {
    if (!this.supported) {
      return;
    }

    const startMs = typeof performance !== "undefined" ? performance.now() : 0;
    this.pass.scene = scene;
    this.pass.camera = camera;
    this.pass.renderToScreen = false;
    try {
      this.pass.render(renderer, writeBuffer, sceneColorTarget, deltaTime, maskActive);
    } finally {
      this.pass.scene = this.emptyScene;
      const endMs = typeof performance !== "undefined" ? performance.now() : 0;
      this.lastRenderMs = Math.max(0, endMs - startMs);
    }
  }

  public getDiagnostics(): GtaoDiagnostics {
    const effectiveEnabled = this.isEffectivelyEnabled(this.activeQuality);
    return {
      supported: this.supported,
      enabled: effectiveEnabled,
      quality: this.activeQuality,
      resolutionScale: effectiveEnabled ? this.activeConfig.resolutionScale : 0,
      width: this.pass.gtaoRenderTarget.width,
      height: this.pass.gtaoRenderTarget.height,
      samples: effectiveEnabled ? this.activeConfig.samples : 0,
      pdSamples: effectiveEnabled ? this.activeConfig.pdSamples : 0,
      blendIntensity: this.pass.blendIntensity,
      radius: this.activeConfig.tuning.radius,
      thickness: this.activeConfig.tuning.thickness,
      distanceExponent: this.activeConfig.tuning.distanceExponent,
      distanceFallOff: this.activeConfig.tuning.distanceFallOff,
      scale: this.activeConfig.tuning.scale,
      pdDepthPhi: this.activeConfig.tuning.pdDepthPhi,
      pdNormalPhi: this.activeConfig.tuning.pdNormalPhi,
      pdRadius: this.activeConfig.tuning.pdRadius,
      fadeStartDistance: this.activeConfig.tuning.fadeStartDistance,
      fadeEndDistance: this.activeConfig.tuning.fadeEndDistance,
      reusesSceneDepth: this.pass.depthTexture === this.depthTexture,
      outputMode: this.outputMode,
      lastRenderMs: Number(this.lastRenderMs.toFixed(3)),
    };
  }

  public dispose(): void {
    this.pass.dispose();
    // Three.js r187 GTAOPass.dispose() が解放し忘れている 2 マテリアルを確実に解放する
    this.pass.gtaoMaterial.dispose();
    this.pass.blendMaterial.dispose();
  }
}
