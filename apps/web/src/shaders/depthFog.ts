import * as THREE from "three";
import {
  POST_PROCESS_SCREEN_OUTPUT_GLSL,
  resolvePostProcessRenderTargetType,
} from "./postProcessUtils";

export interface DepthFogOptions {
  fogColor?: number;
  sunColor?: number;
  density?: number;
  heightFalloff?: number;
  startDistance?: number;
  renderer?: THREE.WebGLRenderer;
}

/**
 * 物理ベース高度減衰・大気散乱 深度フォグパス (Atmospheric Height & Depth Fog Pass)
 *
 * 【特徴・技術仕様】
 * 1. 深度バッファからの線形深度復元 (Linear Depth Reconstruction):
 *    デプステクスチャの非線形Z値をカメラの Near/Far に基づき線形ワールド深度へ復元。
 * 2. 指数高度減衰 (Exponential Height Falloff):
 *    地上（道路・お堀）付近の低高度に霧・水蒸気が滞留し、高層ビル上層に向かって自然に希薄化。
 * 3. 太陽光ミー散乱 (Mie In-Scattering / Henyey-Greenstein Phase):
 *    視線が太陽の方向を向いた際、大気エアロゾルによる光の前方散乱でフォグが温かく輝く。
 * 4. 天候システム・YAMLプリセット連動:
 *    夕暮れの黄金色、雨天の湿潤蒸気、夜間の月光青灰色のフォグを動的切り替え。
 */
export class DepthFogPass {
  public material: THREE.ShaderMaterial;
  public renderTarget: THREE.WebGLRenderTarget;

  private sceneCamera: THREE.PerspectiveCamera;
  private quadScene: THREE.Scene;
  private quadCamera: THREE.OrthographicCamera;
  private quadMesh: THREE.Mesh;

  constructor(
    width: number,
    height: number,
    camera: THREE.PerspectiveCamera,
    options: DepthFogOptions = {},
  ) {
    this.sceneCamera = camera;

    // 深度テクスチャ付きレンダーターゲット（モバイル非対応時は UnsignedByteType へ安全フォールバック）
    const rtType = resolvePostProcessRenderTargetType(options.renderer);
    this.renderTarget = new THREE.WebGLRenderTarget(width, height, {
      minFilter: THREE.LinearFilter,
      magFilter: THREE.LinearFilter,
      format: THREE.RGBAFormat,
      type: rtType,
      depthBuffer: true,
      depthTexture: new THREE.DepthTexture(width, height, THREE.UnsignedIntType),
    });

    const uniforms = {
      tColor: { value: null as THREE.Texture | null },
      tDepth: { value: this.renderTarget.depthTexture },
      cameraNear: { value: camera.near },
      cameraFar: { value: camera.far },
      uCameraPosition: { value: camera.position.clone() },
      cameraWorldMatrix: { value: camera.matrixWorld.clone() },
      cameraProjectionInverse: { value: camera.projectionMatrixInverse.clone() },
      uFogColor: { value: new THREE.Color(options.fogColor ?? 0xfdba74) },
      uSunColor: { value: new THREE.Color(options.sunColor ?? 0xff8844) },
      uSunDirection: { value: new THREE.Vector3(0.5, 0.3, -0.8).normalize() },
      uDensity: { value: options.density ?? 0.006 },
      uHeightFalloff: { value: options.heightFalloff ?? 0.04 },
      uStartDistance: { value: options.startDistance ?? 10.0 },
      uInscatteringIntensity: { value: 1.2 },
      uOutputToScreen: { value: 0.0 },
      uToneMappingExposure: { value: 1.1 },
    };

    const vertexShader = /* glsl */ `
      varying vec2 vUv;
      void main() {
        vUv = uv;
        gl_Position = vec4(position.xy, 0.0, 1.0);
      }
    `;

    const fragmentShader = /* glsl */ `
      uniform sampler2D tColor;
      uniform sampler2D tDepth;
      uniform float cameraNear;
      uniform float cameraFar;
      uniform vec3 uCameraPosition;
      uniform mat4 cameraWorldMatrix;
      uniform mat4 cameraProjectionInverse;

      uniform vec3 uFogColor;
      uniform vec3 uSunColor;
      uniform vec3 uSunDirection;
      uniform float uDensity;
      uniform float uHeightFalloff;
      uniform float uStartDistance;
      uniform float uInscatteringIntensity;
      ${POST_PROCESS_SCREEN_OUTPUT_GLSL}

      varying vec2 vUv;

      // 深度値からビュー空間座標を再構築
      vec3 getViewPos(vec2 uv, float depth) {
        float z = depth * 2.0 - 1.0;
        vec4 clipPos = vec4(uv * 2.0 - 1.0, z, 1.0);
        vec4 viewPos = cameraProjectionInverse * clipPos;
        return viewPos.xyz / viewPos.w;
      }

      // Henyey-Greenstein ミー散乱位相関数
      float henyeyGreenstein(float cosTheta, float g) {
        float g2 = g * g;
        return (1.0 - g2) / (4.0 * 3.14159265 * pow(1.0 + g2 - 2.0 * g * cosTheta, 1.5));
      }

      void main() {
        vec4 sceneColor = texture2D(tColor, vUv);
        float depth = texture2D(tDepth, vUv).r;

        // 背景（空・無限遠）の場合はフォグ計算をスキップまたはソフトブレンド
        if (depth >= 0.9999) {
          gl_FragColor = vec4(applyScreenOutput(sceneColor.rgb), sceneColor.a);
          return;
        }

        // ビュー空間座標およびワールド空間座標の復元
        vec3 viewPos = getViewPos(vUv, depth);
        vec4 worldPos4 = cameraWorldMatrix * vec4(viewPos, 1.0);
        vec3 worldPos = worldPos4.xyz;

        vec3 rayVec = worldPos - uCameraPosition;
        float rayDist = max(0.001, length(rayVec));
        vec3 rayDir = rayVec / rayDist;

        // フォグ開始距離のクリップ
        float effectiveDist = max(0.0, rayDist - uStartDistance);

        // 高度減衰フォグの視線積分 (Analytical Height Falloff Fog Integral)
        // Why camY / deltaY の指数項を clamp するか:
        // 万一 depth 復元値やカメラ高度が異常値になった場合に exp() が Inf / NaN へ発散し
        // 画面全体が白飛び（NaN フラッシュ）するのを防ぐため。
        float camY = clamp(uCameraPosition.y, -50.0, 500.0);
        float targetY = clamp(worldPos.y, -50.0, 800.0);
        float deltaY = targetY - camY;
        float safeFalloff = max(0.0001, uHeightFalloff);

        float opticalDepth = 0.0;
        if (effectiveDist > 0.0001) {
          float expCam = exp(clamp(-uHeightFalloff * camY, -20.0, 20.0));
          if (abs(deltaY) > 0.001) {
            // 指数高度積分の解析解: exp(-uHeightFalloff * camY)
            // Why not (1.0 - expDelta) / (deltaY / effectiveDist):
            // effectiveDist が 0 に近い近距離で 0 除算 (Inf/NaN) が起きるのを防ぐため乗算形にする。
            float expDelta = exp(clamp(-uHeightFalloff * deltaY, -20.0, 20.0));
            opticalDepth = (uDensity / safeFalloff) * expCam * (1.0 - expDelta) * (effectiveDist / deltaY);
          } else {
            opticalDepth = uDensity * expCam * effectiveDist;
          }
        }

        // 透過率 (Beer's Law)
        float fogFactor = clamp(1.0 - exp(-clamp(opticalDepth, 0.0, 20.0)), 0.0, 1.0);

        // 太陽光前方ミー散乱 (Sun In-Scattering)
        float sunDirLen = max(0.0001, length(uSunDirection));
        float cosTheta = clamp(dot(rayDir, uSunDirection / sunDirLen), -1.0, 1.0);
        float phase = henyeyGreenstein(cosTheta, 0.65) * 3.14159265;
        vec3 inscatterColor = mix(uFogColor, uSunColor, clamp(phase * uInscatteringIntensity, 0.0, 1.0));

        // 最終合成カラー（画面直接出力時は ACESFilmic トーンマップ + sRGB 変換を適用）
        vec3 safeSceneRgb = clamp(sceneColor.rgb, vec3(0.0), vec3(4.0));
        vec3 finalColor = mix(safeSceneRgb, inscatterColor, fogFactor);
        vec3 outputColor = uOutputToScreen > 0.5
          ? applyScreenOutput(finalColor)
          : clamp(finalColor, vec3(0.0), vec3(4.0));

        gl_FragColor = vec4(outputColor, sceneColor.a);
      }
    `;

    this.material = new THREE.ShaderMaterial({
      uniforms,
      vertexShader,
      fragmentShader,
      depthTest: false,
      depthWrite: false,
    });

    // フルスクリーンクアッド
    this.quadScene = new THREE.Scene();
    this.quadCamera = new THREE.OrthographicCamera(-1, 1, 1, -1, 0, 1);
    this.quadMesh = new THREE.Mesh(new THREE.PlaneGeometry(2, 2), this.material);
    this.quadScene.add(this.quadMesh);
  }

  public setSize(width: number, height: number): void {
    this.renderTarget.setSize(width, height);
  }

  public setOutputToScreen(enabled: boolean, exposure?: number): void {
    this.material.uniforms.uOutputToScreen.value = enabled ? 1.0 : 0.0;
    const hasExposure = exposure !== undefined && Number.isFinite(exposure);
    if (hasExposure) {
      this.material.uniforms.uToneMappingExposure.value = exposure!;
    }
  }

  public dispose(): void {
    this.renderTarget.depthTexture?.dispose();
    this.renderTarget.dispose();
    this.material.dispose();
    this.quadMesh.geometry.dispose();
  }

  public setFogParams(params: {
    fogColor?: number;
    sunColor?: number;
    sunDirection?: THREE.Vector3;
    density?: number;
    heightFalloff?: number;
    inscatteringIntensity?: number;
  }): void {
    const hasFogColor = params.fogColor !== undefined;
    if (hasFogColor) {
      this.material.uniforms.uFogColor.value.setHex(params.fogColor!);
    }

    const hasSunColor = params.sunColor !== undefined;
    if (hasSunColor) {
      this.material.uniforms.uSunColor.value.setHex(params.sunColor!);
    }

    const hasSunDir = params.sunDirection !== undefined;
    if (hasSunDir) {
      this.material.uniforms.uSunDirection.value.copy(params.sunDirection!);
    }

    const hasDensity = params.density !== undefined;
    if (hasDensity) {
      this.material.uniforms.uDensity.value = params.density!;
    }

    const hasFalloff = params.heightFalloff !== undefined;
    if (hasFalloff) {
      this.material.uniforms.uHeightFalloff.value = params.heightFalloff!;
    }

    const hasInscattering = params.inscatteringIntensity !== undefined;
    if (hasInscattering) {
      this.material.uniforms.uInscatteringIntensity.value = params.inscatteringIntensity!;
    }
  }

  public render(
    renderer: THREE.WebGLRenderer,
    sceneColorTexture: THREE.Texture,
    target: THREE.WebGLRenderTarget | null = null,
  ): void {
    this.material.uniforms.tColor.value = sceneColorTexture;
    this.material.uniforms.cameraNear.value = this.sceneCamera.near;
    this.material.uniforms.cameraFar.value = this.sceneCamera.far;
    this.material.uniforms.uCameraPosition.value.copy(this.sceneCamera.position);
    this.material.uniforms.cameraWorldMatrix.value.copy(this.sceneCamera.matrixWorld);
    this.material.uniforms.cameraProjectionInverse.value.copy(
      this.sceneCamera.projectionMatrixInverse,
    );

    renderer.setRenderTarget(target);
    renderer.render(this.quadScene, this.quadCamera);
  }
}
