import * as THREE from "three";
import {
  POST_PROCESS_SCREEN_OUTPUT_GLSL,
  resolvePostProcessRenderTargetType,
  resolvePostProcessSamples,
} from "./postProcessUtils";

export interface DepthFogOptions {
  fogColor?: number;
  skyZenithColor?: number;
  skyZenithBlend?: number;
  sunColor?: number;
  density?: number;
  heightFalloff?: number;
  startDistance?: number;
  aerialDesaturation?: number;
  aerialDesatDistance?: number;
  samples?: number;
  renderer?: THREE.WebGLRenderer;
}

/**
 * 物理ベース高度減衰・空色連動・簡易 Aerial Perspective 深度フォグパス (Atmospheric Height & Depth Fog Pass)
 *
 * 【特徴・技術仕様】
 * 1. 深度バッファからの線形深度復元 (Linear Depth Reconstruction):
 *    デプステクスチャの非線形Z値をカメラの Near/Far に基づき線形ワールド深度へ復元。
 * 2. 指数高度減衰 (Exponential Height Falloff):
 *    地上（道路・お堀）付近の低高度に霧・水蒸気が滞留し、高層ビル上層に向かって自然に希薄化。
 *    時間帯 × 天候テーブルにより、雨天・曇天では density を上げつつ heightFalloff を緩めて視程を自然に低下させる。
 * 3. `skyShader.ts` 空色連動 + 簡易 Aerial Perspective（距離デサチュレーション）:
 *    - フォグ基準色を `AtmosphericSky` のライブ `uHorizonColor` へ直結し、視線仰角に応じて `uZenithColor`
 *      へ `skyShader.ts` と同一のレイリー地平線減衰 (`pow(1 - elevation, 4.2)`) でブレンドすることで
 *      遠景ビルの貼り紙感（地平線境界の段差）を解消する。
 *    - 遠景の低・中輝度サーフェスを距離に応じてデサチュレーションしつつ、高輝度エミッシブ（信号機・ヘッドライト・
 *      ネオン・窓明かり）は鮮やかさを保護する。
 *    - Why not 本格的な Hillaire 方式 3D Aerial Perspective LUT を入れないか:
 *      毎フレームの 3D フラストラム・レイマーチ LUT 生成は WebGPU / Compute Shader 前提であり、
 *      WebGL2 では追加 FBO と帯域コストが 60fps 予算を超過するため、WebGL2 環境では
 *      「空色連動 height fog + 距離デサチュレーション」の近似範囲に留める設計とする。
 * 4. 太陽光ミー散乱 (Mie In-Scattering / Henyey-Greenstein Phase):
 *    視線が太陽の方向を向いた際、大気エアロゾルによる光の前方散乱でフォグが温かく輝く。
 */
export class DepthFogPass {
  public material: THREE.ShaderMaterial;
  public renderTarget: THREE.WebGLRenderTarget;

  private sceneCamera: THREE.PerspectiveCamera;
  private quadScene: THREE.Scene;
  private quadCamera: THREE.OrthographicCamera;
  private quadMesh: THREE.Mesh;
  private readonly invViewProjMatrix = new THREE.Matrix4();

  constructor(
    width: number,
    height: number,
    camera: THREE.PerspectiveCamera,
    options: DepthFogOptions = {},
  ) {
    this.sceneCamera = camera;

    // 深度テクスチャ＋WebGL2 MSAA 対応レンダーターゲット（モバイル非対応時は UnsignedByteType / samples=0 へフォールバック）
    const rtType = resolvePostProcessRenderTargetType(options.renderer);
    const rtSamples = resolvePostProcessSamples(options.samples ?? 0, options.renderer);
    this.renderTarget = new THREE.WebGLRenderTarget(width, height, {
      minFilter: THREE.LinearFilter,
      magFilter: THREE.LinearFilter,
      format: THREE.RGBAFormat,
      type: rtType,
      samples: rtSamples,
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
      uInvViewProjectionMatrix: { value: new THREE.Matrix4() },
      uFogExpCam: { value: 1.0 },
      uFogColor: { value: new THREE.Color(options.fogColor ?? 0xfdba74) },
      uSkyZenithColor: { value: new THREE.Color(options.skyZenithColor ?? 0x0284c7) },
      uSkyZenithBlend: { value: options.skyZenithBlend ?? 0.42 },
      uSunColor: { value: new THREE.Color(options.sunColor ?? 0xff8844) },
      uSunDirection: { value: new THREE.Vector3(0.5, 0.3, -0.8).normalize() },
      uDensity: { value: options.density ?? 0.006 },
      uHeightFalloff: { value: options.heightFalloff ?? 0.04 },
      uStartDistance: { value: options.startDistance ?? 10.0 },
      uInscatteringIntensity: { value: 1.2 },
      uAerialDesaturation: { value: options.aerialDesaturation ?? 0.38 },
      uAerialDesatDistance: { value: options.aerialDesatDistance ?? 380.0 },
      uCoastalMistBoost: { value: 0.0 },
      uSeaLevelY: { value: 0.0 },
      uMistHeightFalloff: { value: 0.14 },
      uMieG: { value: 0.65 },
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
      uniform mat4 uInvViewProjectionMatrix;
      uniform float uFogExpCam;

      uniform vec3 uFogColor;
      uniform vec3 uSkyZenithColor;
      uniform float uSkyZenithBlend;
      uniform vec3 uSunColor;
      uniform vec3 uSunDirection;
      uniform float uDensity;
      uniform float uHeightFalloff;
      uniform float uStartDistance;
      uniform float uInscatteringIntensity;
      uniform float uAerialDesaturation;
      uniform float uAerialDesatDistance;
      uniform float uCoastalMistBoost;
      uniform float uSeaLevelY;
      uniform float uMistHeightFalloff;
      uniform float uMieG;
      ${POST_PROCESS_SCREEN_OUTPUT_GLSL}

      varying vec2 vUv;

      // 深度値からビュー空間座標を再構築
      vec3 getViewPos(vec2 uv, float depth) {
        float z = depth * 2.0 - 1.0;
        vec4 clipPos = vec4(uv * 2.0 - 1.0, z, 1.0);
        vec4 viewPos = cameraProjectionInverse * clipPos;
        return viewPos.xyz / viewPos.w;
      }

      // Henyey-Greenstein ミー散乱位相関数（pow(x, 1.5) を x * sqrt(x) で高速化）
      float henyeyGreenstein(float cosTheta, float g) {
        float g2 = g * g;
        float denomBase = max(0.0001, 1.0 + g2 - 2.0 * g * cosTheta);
        return (1.0 - g2) / (4.0 * 3.14159265 * denomBase * sqrt(denomBase));
      }

      void main() {
        vec4 sceneColor = texture2D(tColor, vUv);
        float depth = texture2D(tDepth, vUv).r;

        // 背景（空・無限遠）の場合はフォグ計算をスキップ
        // Why 0.9999 ではなく 0.999994 か:
        // メインカメラ (near = 0.1, far = 12000) では depth = 0.9999 が約 923m に相当し、
        // 1km〜5km 先の遠景ビル群や江の島 (2.27km) のフォグが欠落して「貼り紙」状の暗シルエットになっていた。
        // スカイドームは depthWrite = false（背景クリア 1.0、頂点 z/w=0.99999 でも depth=0.999995）のため、
        // 0.999994 に引き上げることで ~7km 先の遠景まで途切れなく大気フォグを適用できる。
        if (depth >= 0.999994) {
          gl_FragColor = vec4(applyScreenOutput(sceneColor.rgb), sceneColor.a);
          return;
        }

        // 単一逆ビュー射影行列によるワールド空間座標復元（毎ピクセル 2 回 → 1 回の 4x4 行列積へ半減）
        vec4 clipPos = vec4(vUv * 2.0 - 1.0, depth * 2.0 - 1.0, 1.0);
        vec4 worldPos4 = uInvViewProjectionMatrix * clipPos;
        float invW = 1.0 / (abs(worldPos4.w) > 1e-6 ? worldPos4.w : 1e-6);
        vec3 worldPos = worldPos4.xyz * invW;

        vec3 rayVec = worldPos - uCameraPosition;
        float rayDist = max(0.001, length(rayVec));

        // フォグ開始距離のクリップ（開始距離より手前の車内・近距離路面はフォグ 0 のため早期リターン）
        float effectiveDist = max(0.0, rayDist - uStartDistance);
        if (effectiveDist <= 0.0001) {
          vec3 nearRgb = clamp(sceneColor.rgb, vec3(0.0), vec3(4.0));
          vec3 nearOut = uOutputToScreen > 0.5 ? applyScreenOutput(nearRgb) : nearRgb;
          gl_FragColor = vec4(nearOut, sceneColor.a);
          return;
        }

        // 高度減衰フォグの視線積分 (Analytical Height Falloff Fog Integral)
        // Why camY / deltaY の指数項を clamp するか:
        // 万一 depth 復元値やカメラ高度が異常値になった場合に exp() が Inf / NaN へ発散し
        // 画面全体が白飛び（NaN フラッシュ）するのを防ぐため。
        float camY = clamp(uCameraPosition.y, -50.0, 500.0);
        float targetY = clamp(worldPos.y, -50.0, 800.0);
        float deltaY = targetY - camY;
        float safeFalloff = max(0.0001, uHeightFalloff);

        float opticalDepth = 0.0;
        // 指数高度積分の解析解: exp(-uHeightFalloff * camY)（CPU 側でフレーム1回だけ事前計算した uFogExpCam を再利用）
        float expCam = uFogExpCam;
        if (abs(deltaY) > 0.001) {
          // Why not (1.0 - expDelta) / (deltaY / effectiveDist):
          // effectiveDist が 0 に近い近距離で 0 除算 (Inf/NaN) が起きるのを防ぐため乗算形にする。
          float expDelta = exp(clamp(-uHeightFalloff * deltaY, -20.0, 20.0));
          opticalDepth = (uDensity / safeFalloff) * expCam * (1.0 - expDelta) * (effectiveDist / deltaY);
        } else {
          opticalDepth = uDensity * expCam * effectiveDist;
        }

        // 海岸低層海霧（相模湾の潮風・ゴールデンアワー逆光霞：近景の踏切・日坂は鮮明なまま江の島を黄金霞へ浮かべる）
        if (uCoastalMistBoost > 0.001) {
          float mistEffectiveDist = max(0.0, rayDist - 120.0);
          if (mistEffectiveDist > 0.001) {
            float camAboveSea = clamp(camY - uSeaLevelY, -10.0, 500.0);
            float targetAboveSea = clamp(targetY - uSeaLevelY, -10.0, 800.0);
            float mistDeltaY = targetAboveSea - camAboveSea;
            float safeMistFalloff = max(0.01, uMistHeightFalloff);
            float expMistCam = exp(clamp(-safeMistFalloff * camAboveSea, -20.0, 20.0));
            float mistDensity = 0.00052 * uCoastalMistBoost;
            float mistDepth;
            if (abs(mistDeltaY) > 0.001) {
              float expMistDelta = exp(clamp(-safeMistFalloff * mistDeltaY, -20.0, 20.0));
              mistDepth = (mistDensity / safeMistFalloff) * expMistCam * (1.0 - expMistDelta) * (mistEffectiveDist / mistDeltaY);
            } else {
              mistDepth = mistDensity * expMistCam * mistEffectiveDist;
            }
            opticalDepth += clamp(mistDepth, 0.0, 1.35);
          }
        }

        // 透過率 (Beer's Law) — 海岸モードでは遠方の江の島シルエットが完全に消えないよう上限を緩和
        float maxFogClamp = uCoastalMistBoost > 0.001 ? 0.78 : 1.0;
        float fogFactor = clamp(1.0 - exp(-clamp(opticalDepth, 0.0, 20.0)), 0.0, maxFogClamp);

        // 太陽光前方ミー散乱 (Sun In-Scattering: uSunDirection は CPU で正規化済み)
        vec3 rayDir = rayVec / rayDist;
        vec3 inscatterColor = uFogColor;
        if (uInscatteringIntensity > 0.001 && fogFactor > 0.0001) {
          float cosTheta = clamp(dot(rayDir, uSunDirection), -1.0, 1.0);
          float phase = henyeyGreenstein(cosTheta, uMieG) * 3.14159265;
          inscatterColor = mix(uFogColor, uSunColor, clamp(phase * uInscatteringIntensity, 0.0, 1.0));
        }

        // skyShader.ts のレイリー地平線グラデーション pow(1 - elevation, 4.2) へ連動させ、
        // 高層ビル上層のフォグ色が単色ベタの貼り紙にならず上空へ自然に溶け込むようにする
        if (uSkyZenithBlend > 0.001) {
          float rayElevation = clamp(rayDir.y, 0.0, 1.0);
          float skyHorizonFade = pow(1.0 - rayElevation, 4.2);
          float zenithWeight = (1.0 - skyHorizonFade) * clamp(uSkyZenithBlend, 0.0, 0.85);
          inscatterColor = mix(inscatterColor, uSkyZenithColor, zenithWeight);
        }

        // 簡易 Aerial Perspective（距離デサチュレーション + 高輝度エミッシブ保護）
        // WebGL2 では Hillaire 方式 3D LUT の代わりに距離減衰デサチュレーションで空気遠近コントラスト低下を近似
        vec3 safeSceneRgb = clamp(sceneColor.rgb, vec3(0.0), vec3(4.0));
        if (uAerialDesaturation > 0.001) {
          float desatDistTerm = 1.0 - exp(-effectiveDist / max(1.0, uAerialDesatDistance));
          float targetAltWeight = mix(0.55, 1.0, exp(clamp(-safeFalloff * max(0.0, targetY), -6.0, 0.0)));
          float maxChannel = max(safeSceneRgb.r, max(safeSceneRgb.g, safeSceneRgb.b));
          // 信号機・テールランプ・夜間看板等の高輝度 HDR 発光は遠景でも色味を保持する
          float emissivePreserve = 1.0 - smoothstep(0.85, 2.2, maxChannel);
          float aerialDesat = clamp(desatDistTerm * uAerialDesaturation * targetAltWeight * emissivePreserve, 0.0, 0.65);
          float sceneLuma = dot(safeSceneRgb, vec3(0.2126, 0.7152, 0.0722));
          safeSceneRgb = mix(safeSceneRgb, vec3(sceneLuma), aerialDesat);
        }

        // 最終合成カラー（画面直接出力時は ACESFilmic トーンマップ + sRGB 変換を適用）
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

  public setSamples(requestedSamples: number, renderer?: THREE.WebGLRenderer): number {
    const nextSamples = resolvePostProcessSamples(requestedSamples, renderer);
    const hasSamplesChanged = this.renderTarget.samples !== nextSamples;
    if (hasSamplesChanged) {
      this.renderTarget.samples = nextSamples;
      this.renderTarget.dispose();
    }
    return nextSamples;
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
    fogColor?: number | THREE.Color;
    skyZenithColor?: number | THREE.Color;
    skyZenithBlend?: number;
    sunColor?: number | THREE.Color;
    sunDirection?: THREE.Vector3;
    density?: number;
    heightFalloff?: number;
    startDistance?: number;
    inscatteringIntensity?: number;
    aerialDesaturation?: number;
    aerialDesatDistance?: number;
    coastalMistBoost?: number;
    seaLevelY?: number;
    mistHeightFalloff?: number;
    mieG?: number;
  }): void {
    const hasFogColor = params.fogColor !== undefined;
    if (hasFogColor) {
      const targetColor = this.material.uniforms.uFogColor.value as THREE.Color;
      if (params.fogColor instanceof THREE.Color) {
        targetColor.copy(params.fogColor);
      } else {
        targetColor.setHex(params.fogColor!);
      }
    }

    const hasSkyZenithColor = params.skyZenithColor !== undefined;
    if (hasSkyZenithColor) {
      const targetZenith = this.material.uniforms.uSkyZenithColor.value as THREE.Color;
      if (params.skyZenithColor instanceof THREE.Color) {
        targetZenith.copy(params.skyZenithColor);
      } else {
        targetZenith.setHex(params.skyZenithColor!);
      }
    }

    const hasSkyZenithBlend = params.skyZenithBlend !== undefined;
    if (hasSkyZenithBlend) {
      this.material.uniforms.uSkyZenithBlend.value = THREE.MathUtils.clamp(
        params.skyZenithBlend!,
        0.0,
        0.85,
      );
    }

    const hasSunColor = params.sunColor !== undefined;
    if (hasSunColor) {
      const targetSunColor = this.material.uniforms.uSunColor.value as THREE.Color;
      if (params.sunColor instanceof THREE.Color) {
        targetSunColor.copy(params.sunColor);
      } else {
        targetSunColor.setHex(params.sunColor!);
      }
    }

    const hasSunDir = params.sunDirection !== undefined;
    if (hasSunDir) {
      const targetSunDir = this.material.uniforms.uSunDirection.value as THREE.Vector3;
      targetSunDir.copy(params.sunDirection!);
      const hasLength = targetSunDir.lengthSq() > 1e-8;
      if (hasLength) {
        targetSunDir.normalize();
      }
    }

    const hasDensity = params.density !== undefined;
    if (hasDensity) {
      this.material.uniforms.uDensity.value = Math.max(0.0, params.density!);
    }

    const hasFalloff = params.heightFalloff !== undefined;
    if (hasFalloff) {
      this.material.uniforms.uHeightFalloff.value = Math.max(0.0001, params.heightFalloff!);
    }

    const hasStartDistance = params.startDistance !== undefined;
    if (hasStartDistance) {
      this.material.uniforms.uStartDistance.value = Math.max(0.0, params.startDistance!);
    }

    const hasInscattering = params.inscatteringIntensity !== undefined;
    if (hasInscattering) {
      this.material.uniforms.uInscatteringIntensity.value = Math.max(
        0.0,
        params.inscatteringIntensity!,
      );
    }

    const hasAerialDesaturation = params.aerialDesaturation !== undefined;
    if (hasAerialDesaturation) {
      this.material.uniforms.uAerialDesaturation.value = THREE.MathUtils.clamp(
        params.aerialDesaturation!,
        0.0,
        0.65,
      );
    }

    const hasAerialDesatDistance = params.aerialDesatDistance !== undefined;
    if (hasAerialDesatDistance) {
      this.material.uniforms.uAerialDesatDistance.value = Math.max(
        1.0,
        params.aerialDesatDistance!,
      );
    }

    const hasCoastalMistBoost = params.coastalMistBoost !== undefined;
    if (hasCoastalMistBoost) {
      this.material.uniforms.uCoastalMistBoost.value = Math.max(0.0, params.coastalMistBoost!);
    }

    const hasSeaLevelY = params.seaLevelY !== undefined;
    if (hasSeaLevelY) {
      this.material.uniforms.uSeaLevelY.value = params.seaLevelY!;
    }

    const hasMistFalloff = params.mistHeightFalloff !== undefined;
    if (hasMistFalloff) {
      this.material.uniforms.uMistHeightFalloff.value = Math.max(0.01, params.mistHeightFalloff!);
    }

    const hasMieG = params.mieG !== undefined;
    if (hasMieG) {
      this.material.uniforms.uMieG.value = THREE.MathUtils.clamp(params.mieG!, 0.0, 0.92);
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
    this.invViewProjMatrix.multiplyMatrices(
      this.sceneCamera.matrixWorld,
      this.sceneCamera.projectionMatrixInverse,
    );
    this.material.uniforms.uInvViewProjectionMatrix.value.copy(this.invViewProjMatrix);

    const clampedCamY = THREE.MathUtils.clamp(this.sceneCamera.position.y, -50.0, 500.0);
    const heightFalloff = this.material.uniforms.uHeightFalloff.value as number;
    this.material.uniforms.uFogExpCam.value = Math.exp(
      THREE.MathUtils.clamp(-heightFalloff * clampedCamY, -20.0, 20.0),
    );

    renderer.setRenderTarget(target);
    renderer.render(this.quadScene, this.quadCamera);
  }
}
