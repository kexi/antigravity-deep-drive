import * as THREE from "three";
import {
  POST_PROCESS_SCREEN_OUTPUT_GLSL,
  resolvePostProcessRenderTargetType,
} from "./postProcessUtils";

export interface LensFlareOptions {
  enabled?: boolean;
  intensity?: number;
  flareColor?: number;
  sunColor?: number;
  streakIntensity?: number;
  ghostIntensity?: number;
  haloIntensity?: number;
  renderer?: THREE.WebGLRenderer;
}

/**
 * 物理オクルージョン連動 光学シネマティック・レンズフレアパス (Optical Cinematic Lens Flare Pass)
 *
 * 【特徴・技術仕様】
 * 1. 太陽の3D空間射影 (Screen Projection & Viewport Clipping):
 *    太陽（指向性光源）のワールド座標をカメラ視点に基づきスクリーンUV座標 (0.0〜1.0) へ射影。
 *    カメラの背面にある場合は完全に減衰し、画面外近傍ではエッジグレアとして自然に漏れ込む。
 * 2. 深度バッファによるGPUリアルタイム・ソフトオクルージョン (Depth-Based Soft Occlusion):
 *    太陽のスクリーンUV周辺をグリッド状にサンプリングし、ビル群や建造物による遮蔽度合いを
 *    GPU上でリアルタイム算出。CPUリードバックの遅延なく、ビル影に入ると滑らかにフェードアウト。
 * 3. アナモルフィック・ストリーク (Anamorphic Streak):
 *    映画用シネマレンズ特有の、横方向に広がる青〜シアンの美しい色収差光条を再現。
 * 4. スターバースト光芒 (Diffraction Starburst Spikes):
 *    カメラ絞り羽根・レンズ表面の回折による6本の鋭い光芒と太陽中心の強烈なグレアコア。
 * 5. 光学軸マルチエレメント・ゴースト (Multi-Element Lens Ghosts):
 *    太陽位置と画面中心を結ぶ光学軸上に、異なるサイズ・色収差（赤・緑・紫）を持つ複数のボケ円とリングを展開。
 * 6. 大口径ハロー (Lens Halo):
 *    レンズ筒内での内面反射によるリング状ハローを生成。
 */
export class LensFlarePass {
  public material: THREE.ShaderMaterial;
  public renderTarget: THREE.WebGLRenderTarget;

  private quadScene: THREE.Scene;
  private quadCamera: THREE.OrthographicCamera;
  private quadMesh: THREE.Mesh;

  private sunScreenPos = new THREE.Vector3();
  private sunWorldPos = new THREE.Vector3(120, 35, -80);
  private readonly scratchSunDir = new THREE.Vector3();
  private readonly scratchProjectedPos = new THREE.Vector3();
  private readonly scratchCameraForward = new THREE.Vector3();

  constructor(width: number, height: number, options: LensFlareOptions = {}) {
    const rtType = resolvePostProcessRenderTargetType(options.renderer);
    this.renderTarget = new THREE.WebGLRenderTarget(width, height, {
      minFilter: THREE.LinearFilter,
      magFilter: THREE.LinearFilter,
      format: THREE.RGBAFormat,
      type: rtType,
    });

    const uniforms = {
      tColor: { value: null as THREE.Texture | null },
      tDepth: { value: null as THREE.Texture | null },
      uSunScreenPos: { value: new THREE.Vector3(0.5, 0.5, 1.0) },
      uSunColor: { value: new THREE.Color(options.sunColor ?? 0xffeedd) },
      uFlareColor: { value: new THREE.Color(options.flareColor ?? 0xffbb66) },
      uIntensity: { value: options.intensity ?? 1.0 },
      uStreakIntensity: { value: options.streakIntensity ?? 1.2 },
      uGhostIntensity: { value: options.ghostIntensity ?? 0.8 },
      uHaloIntensity: { value: options.haloIntensity ?? 0.5 },
      uAspectRatio: { value: width / height },
      uCameraNear: { value: 0.1 },
      uCameraFar: { value: 1000.0 },
      uEnabled: { value: (options.enabled ?? true) ? 1.0 : 0.0 },
      uOutputToScreen: { value: 0.0 },
      uToneMappingExposure: { value: 1.1 },
    };

    const vertexShader = /* glsl */ `
      uniform sampler2D tDepth;
      uniform vec3 uSunScreenPos;
      uniform float uAspectRatio;
      uniform float uCameraNear;
      uniform float uCameraFar;
      uniform float uEnabled;
      uniform float uIntensity;

      varying vec2 vUv;
      varying float vOcclusion;

      float linearizeDepthVertex(float d) {
        float zNdc = d * 2.0 - 1.0;
        return (2.0 * uCameraNear * uCameraFar) / max(0.0001, uCameraFar + uCameraNear - zNdc * (uCameraFar - uCameraNear));
      }

      float isSkySampleVertex(vec2 sampleUv) {
        if (sampleUv.x < 0.001 || sampleUv.x > 0.999 || sampleUv.y < 0.001 || sampleUv.y > 0.999) {
          return 0.0;
        }
        float d = texture2D(tDepth, sampleUv).r;
        float linearDepth = linearizeDepthVertex(d);
        return (d >= 0.99995 && linearDepth >= uCameraFar * 0.95) ? 1.0 : 0.0;
      }

      // Why 頂点シェーダーで太陽オクルージョンを評価するか:
      // 太陽UV周辺の 5x5+中心=26 深度フェッチは画面全ピクセルで同一結果となるため、
      // フラグメントシェーダーで数百万回重複実行せず、フルスクリーンクアッドの 4 頂点のみで評価して vOcclusion で補間渡しする。
      float calculateVertexOcclusion(vec2 sunUv) {
        if (uEnabled < 0.5 || uIntensity <= 0.001) {
          return 0.0;
        }
        if (sunUv.x <= 0.0 || sunUv.x >= 1.0 || sunUv.y <= 0.0 || sunUv.y >= 1.0 || uSunScreenPos.z <= 0.0) {
          return 0.0;
        }

        float centerVisible = isSkySampleVertex(sunUv);
        float visibleSamples = 0.0;
        float totalSamples = 25.0;
        vec2 offsetStep = vec2(0.0025, 0.0025 * uAspectRatio);

        for (int y = -2; y <= 2; y++) {
          for (int x = -2; x <= 2; x++) {
            vec2 sampleUv = sunUv + vec2(float(x), float(y)) * offsetStep;
            visibleSamples += isSkySampleVertex(sampleUv);
          }
        }

        float diskVisibility = visibleSamples / totalSamples;
        float edgeFadeX = smoothstep(0.0, 0.04, sunUv.x) * smoothstep(1.0, 0.96, sunUv.x);
        float edgeFadeY = smoothstep(0.0, 0.04, sunUv.y) * smoothstep(1.0, 0.96, sunUv.y);
        return diskVisibility * mix(0.25, 1.0, centerVisible) * smoothstep(0.15, 0.65, diskVisibility) * edgeFadeX * edgeFadeY;
      }

      void main() {
        vUv = uv;
        vOcclusion = calculateVertexOcclusion(uSunScreenPos.xy);
        gl_Position = vec4(position.xy, 0.0, 1.0);
      }
    `;

    const fragmentShader = /* glsl */ `
      uniform sampler2D tColor;
      uniform sampler2D tDepth;
      uniform vec3 uSunScreenPos; // xy: スクリーンUV (0~1), z: 視野前方フラグ (>0: 前方)
      uniform vec3 uSunColor;
      uniform vec3 uFlareColor;
      uniform float uIntensity;
      uniform float uStreakIntensity;
      uniform float uGhostIntensity;
      uniform float uHaloIntensity;
      uniform float uAspectRatio;
      uniform float uCameraNear;
      uniform float uCameraFar;
      uniform float uEnabled;
      ${POST_PROCESS_SCREEN_OUTPUT_GLSL}

      varying vec2 vUv;
      varying float vOcclusion;

      // 非線形デプスバッファ値 (0~1) を線形アイスペース深度 (m) へ復元
      // Why not: camera.near = 0.1, camera.far = 1000.0 の透視投影では、距離 100m のビルでも
      // 非線形深度値 d が 0.9991 (>= 0.999) になるため、生値の d >= 0.999 判定では
      // 100m 先のビルの背後に隠れた夕日が「遮蔽なし（空）」と誤判定されてフレアが貫通してしまう。
      float linearizeDepth(float d) {
        float zNdc = d * 2.0 - 1.0;
        return (2.0 * uCameraNear * uCameraFar) / max(0.0001, uCameraFar + uCameraNear - zNdc * (uCameraFar - uCameraNear));
      }

      // 単一UVサンプルが空（無限遠背景）まで抜けているか判定
      float isSkySample(vec2 sampleUv) {
        if (sampleUv.x < 0.001 || sampleUv.x > 0.999 || sampleUv.y < 0.001 || sampleUv.y > 0.999) {
          return 0.0;
        }
        float d = texture2D(tDepth, sampleUv).r;
        float linearDepth = linearizeDepth(d);
        // AtmosphericSky は depthWrite: false のため、ビル・樹木・標識・車体に遮られていない空ピクセルは
        // d >= 0.99995 かつ linearDepth >= uCameraFar * 0.95 (950m以上) となる
        return (d >= 0.99995 && linearDepth >= uCameraFar * 0.95) ? 1.0 : 0.0;
      }

      // 太陽周辺の線形深度サンプリングによる遮蔽度判定 (Linear-Depth Soft Occlusion)
      float calculateOcclusion(vec2 sunUv) {
        // 画面外またはカメラ背後の場合は完全に遮蔽
        if (sunUv.x <= 0.0 || sunUv.x >= 1.0 || sunUv.y <= 0.0 || sunUv.y >= 1.0 || uSunScreenPos.z <= 0.0) {
          return 0.0;
        }

        // 太陽中心点がビル等で完全に遮蔽されている場合は、周辺サンプルの漏れ込みを抑止
        float centerVisible = isSkySample(sunUv);

        // 5x5 グリッドによる太陽ディスク周辺のソフトオクルージョン判定
        float visibleSamples = 0.0;
        float totalSamples = 25.0;
        vec2 offsetStep = vec2(0.0025, 0.0025 * uAspectRatio);

        for (int y = -2; y <= 2; y++) {
          for (int x = -2; x <= 2; x++) {
            vec2 sampleUv = sunUv + vec2(float(x), float(y)) * offsetStep;
            visibleSamples += isSkySample(sampleUv);
          }
        }

        float diskVisibility = visibleSamples / totalSamples;
        // 太陽コアがビルの向こうにあるときはフレアが出ず、ビルの輪郭から太陽ディスクが覗いたときだけ滑らかに立ち上がる
        float edgeFadeX = smoothstep(0.0, 0.04, sunUv.x) * smoothstep(1.0, 0.96, sunUv.x);
        float edgeFadeY = smoothstep(0.0, 0.04, sunUv.y) * smoothstep(1.0, 0.96, sunUv.y);
        return diskVisibility * mix(0.25, 1.0, centerVisible) * smoothstep(0.15, 0.65, diskVisibility) * edgeFadeX * edgeFadeY;
      }

      // 画面中心軸上のゴースト生成
      vec3 renderGhost(vec2 uv, vec2 ghostPos, float radius, vec3 color, float isRing) {
        vec2 delta = uv - ghostPos;
        delta.x *= uAspectRatio;
        float dist = length(delta);

        if (isRing > 0.5) {
          // リング形状ゴースト（pow(negative, 2.0) の未定義動作回避と高速化）
          float ringThickness = 0.015;
          float ringDelta = (dist - radius) / ringThickness;
          float ring = exp(-(ringDelta * ringDelta));
          return color * ring;
        } else {
          // ソフト円形ゴースト
          float circle = smoothstep(radius, radius * 0.4, dist);
          return color * circle;
        }
      }

      void main() {
        vec4 sceneColor = texture2D(tColor, vUv);

        if (uEnabled < 0.5 || uIntensity <= 0.001) {
          gl_FragColor = vec4(applyScreenOutput(sceneColor.rgb), sceneColor.a);
          return;
        }

        vec2 sunUv = uSunScreenPos.xy;
        // 頂点シェーダーで事前算出したオクルージョン係数を使用（フラグメント側での 26 深度フェッチを完全排除）
        float occlusion = vOcclusion;

        if (occlusion <= 0.001) {
          gl_FragColor = vec4(applyScreenOutput(sceneColor.rgb), sceneColor.a);
          return;
        }

        // アスペクト補正ベクトル
        vec2 toSun = vUv - sunUv;
        toSun.x *= uAspectRatio;
        float distToSun = length(toSun);

        // 1. 太陽コア & 放射スターバースト (Diffraction Spikes)
        float core = 0.02 / (distToSun + 0.015);
        float angle = atan(toSun.y, toSun.x);
        float spikesBase = sin(angle * 6.0) * sin(angle * 12.0) * 0.5 + 0.5;
        float spikes2 = spikesBase * spikesBase;
        float spikes4 = spikes2 * spikes2;
        float spikes = (spikes4 * spikes4) * (0.02 / (distToSun + 0.02));
        vec3 sunBurst = (uSunColor * core + uFlareColor * spikes * 1.5);

        // 2. アナモルフィック・シネマティックストリーク (Anamorphic Streak)
        vec3 streakColor = vec3(0.0);
        if (uStreakIntensity > 0.001) {
          float dy = abs(vUv.y - sunUv.y);
          float dx = abs(vUv.x - sunUv.x) * 0.25;
          float streakBase = exp(-dy * 160.0) * exp(-dx * 2.5);
          // 色収差（青〜シアンの外側へのシフト）
          streakColor = vec3(
            streakBase * 0.7,
            streakBase * 0.9,
            exp(-dy * 130.0) * exp(-dx * 2.2) * 1.2
          ) * uStreakIntensity;
        }

        // 3. 光学軸マルチエレメント・ゴースト (Lens Ghosts)
        vec3 ghosts = vec3(0.0);
        if (uGhostIntensity > 0.001) {
          vec2 opticalAxis = vec2(0.5) - sunUv;

          // ゴースト1: 中型グリーンサークル
          ghosts += renderGhost(vUv, sunUv + opticalAxis * 0.4, 0.09, vec3(0.2, 0.8, 0.4), 0.0) * 0.6;
          // ゴースト2: シャープなバイオレットリング
          ghosts += renderGhost(vUv, sunUv + opticalAxis * 0.7, 0.05, vec3(0.8, 0.3, 0.9), 1.0) * 0.8;
          // ゴースト3: 大型薄型アンバーサークル
          ghosts += renderGhost(vUv, sunUv + opticalAxis * 1.2, 0.16, vec3(0.9, 0.6, 0.2), 0.0) * 0.35;
          // ゴースト4: 小型シアンリング
          ghosts += renderGhost(vUv, sunUv + opticalAxis * 1.5, 0.03, vec3(0.2, 0.9, 0.9), 1.0) * 0.9;
          // ゴースト5: 画面中心付近の微小スター
          ghosts += renderGhost(vUv, sunUv + opticalAxis * 0.9, 0.02, vec3(1.0, 0.9, 0.6), 0.0) * 1.1;

          ghosts *= uGhostIntensity;
        }

        // 4. レンズハローリング (Halo Ring)
        vec3 haloColor = vec3(0.0);
        if (uHaloIntensity > 0.001) {
          float haloRadius = 0.42;
          float haloThickness = 0.03;
          float haloNorm = abs(distToSun - haloRadius) / haloThickness;
          float halo = exp(-(haloNorm * haloNorm)) * uHaloIntensity;
          haloColor = vec3(halo * 0.8, halo * 0.6, halo * 1.0) * uFlareColor;
        }

        // 全フレアエレメントの合成（過度な白飛びを防ぐため上限クランプ）
        vec3 totalFlare = clamp((sunBurst + streakColor + ghosts + haloColor) * occlusion * uIntensity, vec3(0.0), vec3(1.5));

        // 加算合成（シーン色 + フレア。画面直接出力時は ACESFilmic トーンマップ + sRGB 変換を適用）
        vec3 combinedRgb = clamp(sceneColor.rgb, vec3(0.0), vec3(4.0)) + totalFlare;
        gl_FragColor = vec4(applyScreenOutput(combinedRgb), sceneColor.a);
      }
    `;

    this.material = new THREE.ShaderMaterial({
      uniforms,
      vertexShader,
      fragmentShader,
      depthTest: false,
      depthWrite: false,
    });

    this.quadScene = new THREE.Scene();
    this.quadCamera = new THREE.OrthographicCamera(-1, 1, 1, -1, 0, 1);
    this.quadMesh = new THREE.Mesh(new THREE.PlaneGeometry(2, 2), this.material);
    this.quadScene.add(this.quadMesh);
  }

  public setSize(width: number, height: number): void {
    this.renderTarget.setSize(width, height);
    this.material.uniforms.uAspectRatio.value = width / height;
  }

  public setOutputToScreen(enabled: boolean, exposure?: number): void {
    this.material.uniforms.uOutputToScreen.value = enabled ? 1.0 : 0.0;
    const hasExposure = exposure !== undefined && Number.isFinite(exposure);
    if (hasExposure) {
      this.material.uniforms.uToneMappingExposure.value = exposure!;
    }
  }

  public dispose(): void {
    this.renderTarget.dispose();
    this.material.dispose();
    this.quadMesh.geometry.dispose();
  }

  /**
   * 現在のフレームでレンズフレアが実際に可視寄与を持つかどうかを返す。
   * Why: 頂点シェーダーの calculateVertexOcclusion は無効・強度ゼロ・太陽が画面外/背後のとき常に 0.0 を返し、
   * フラグメントシェーダーも入力テクスチャのコピーにしかならないため、CPU 側でパス自体をスキップして帯域を削減する。
   */
  public isEffectivelyActive(): boolean {
    const isEnabled = (this.material.uniforms.uEnabled.value as number) >= 0.5;
    const hasIntensity = (this.material.uniforms.uIntensity.value as number) > 0.001;
    if (!isEnabled || !hasIntensity) {
      return false;
    }

    const isInFront = this.sunScreenPos.z > 0.0;
    const isInsideViewport =
      this.sunScreenPos.x > 0.0 &&
      this.sunScreenPos.x < 1.0 &&
      this.sunScreenPos.y > 0.0 &&
      this.sunScreenPos.y < 1.0;
    return isInFront && isInsideViewport;
  }

  public setSunWorldPosition(pos: THREE.Vector3): void {
    this.sunWorldPos.copy(pos);
  }

  /**
   * カメラに基づいて太陽のスクリーン座標とNear/Farクリップ面を更新する。
   * - Why not: `this.sunWorldPos` (例: `[60, 42, 180]`) を有限座標のまま直接 `project(camera)` すると、
   *   車両（カメラ）が移動した際に無限遠の太陽方向（`AtmosphericSky` の `normalize(uSunPosition)`）と視差ズレが生じ、
   *   空の太陽ディスク位置とフレアの発生位置が食い違ってしまうため。
   * - How: カメラ位置から太陽方向単位ベクトルへ `camera.far * 0.9` 離れた無限遠相当座標を算出し、
   *   クリップ空間へ射影して正規化デバイス座標 (NDC) を UV 空間 (0~1) に変換する。
   */
  public updateSunPosition(camera: THREE.PerspectiveCamera): void {
    this.material.uniforms.uCameraNear.value = camera.near;
    this.material.uniforms.uCameraFar.value = camera.far;

    const sunDir = this.scratchSunDir.copy(this.sunWorldPos);
    const hasLength = sunDir.lengthSq() > 0.0001;
    if (hasLength) {
      sunDir.normalize();
    } else {
      sunDir.set(0, 1, -1).normalize();
    }

    // カメラ位置を起点に太陽方向ベクトル上の遠方点（スカイドーム半径相当）を算出
    const farDistance = Math.max(100.0, camera.far * 0.9);
    const tempPos = this.scratchProjectedPos
      .copy(camera.position)
      .addScaledVector(sunDir, farDistance);

    // カメラのクリップ空間へ射影
    tempPos.project(camera);

    // カメラの前方ベクトルと太陽方向ベクトルの内積で前方/背後を厳密判定
    const cameraForward = this.scratchCameraForward
      .set(0, 0, -1)
      .applyQuaternion(camera.quaternion);
    const isForward = cameraForward.dot(sunDir) > 0.0 && tempPos.z < 1.0;

    // NDC (-1~1) から スクリーンUV (0~1) へ変換
    const screenX = (tempPos.x + 1.0) * 0.5;
    const screenY = (tempPos.y + 1.0) * 0.5;

    this.sunScreenPos.set(screenX, screenY, isForward ? 1.0 : -1.0);

    this.material.uniforms.uSunScreenPos.value.copy(this.sunScreenPos);
  }

  public setParams(params: LensFlareOptions): void {
    const hasEnabled = params.enabled !== undefined;
    if (hasEnabled) {
      this.material.uniforms.uEnabled.value = params.enabled ? 1.0 : 0.0;
    }

    const hasIntensity = params.intensity !== undefined;
    if (hasIntensity) {
      this.material.uniforms.uIntensity.value = params.intensity!;
    }

    const hasFlareColor = params.flareColor !== undefined;
    if (hasFlareColor) {
      this.material.uniforms.uFlareColor.value.setHex(params.flareColor!);
    }

    const hasSunColor = params.sunColor !== undefined;
    if (hasSunColor) {
      this.material.uniforms.uSunColor.value.setHex(params.sunColor!);
    }

    const hasStreak = params.streakIntensity !== undefined;
    if (hasStreak) {
      this.material.uniforms.uStreakIntensity.value = params.streakIntensity!;
    }

    const hasGhost = params.ghostIntensity !== undefined;
    if (hasGhost) {
      this.material.uniforms.uGhostIntensity.value = params.ghostIntensity!;
    }

    const hasHalo = params.haloIntensity !== undefined;
    if (hasHalo) {
      this.material.uniforms.uHaloIntensity.value = params.haloIntensity!;
    }
  }

  /**
   * レンズフレアパスの描画
   * @param renderer WebGLRenderer
   * @param sceneColorTexture 入力カラーテクスチャ（深度フォグ通過後）
   * @param depthTexture シーン深度テクスチャ
   * @param target 出力レンダーターゲット（nullなら画面）
   */
  public render(
    renderer: THREE.WebGLRenderer,
    sceneColorTexture: THREE.Texture,
    depthTexture: THREE.Texture | null,
    target: THREE.WebGLRenderTarget | null = null,
  ): void {
    this.material.uniforms.tColor.value = sceneColorTexture;
    this.material.uniforms.tDepth.value = depthTexture;

    renderer.setRenderTarget(target);
    renderer.render(this.quadScene, this.quadCamera);
  }
}
