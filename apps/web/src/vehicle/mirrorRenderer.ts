import * as THREE from "three";
import { getGraphicsQualityPreset, type GraphicsQualityPreset } from "../core/graphicsQuality";
import type { GraphicsQuality } from "../types";

const HEAVY_MIRROR_SKIP_NAMES = new Set<string>([
  "RainParticles",
  "RainSplashParticles",
  "VolumetricCloudDome",
]);

/**
 * 車内ルームミラーおよび左右ドアミラー向けのリアルタイム後方鏡面反射レンダラー。
 * Why rearCamera.far を初期化時から 90m に固定するか:
 * 小さなミラー面（最大 512×256）に 90m 以遠を描画しても視認性が向上しない一方、
 * 毎フレーム far を切り替えて updateProjectionMatrix() を2回呼ぶ CPU コストをゼロにできるため。
 */
export class MirrorRenderer {
  public readonly rearCamera: THREE.PerspectiveCamera;
  public readonly rearRenderTarget: THREE.WebGLRenderTarget;
  public readonly rearviewMirrorMaterial: THREE.ShaderMaterial;
  public readonly sideMirrorRightMaterial: THREE.ShaderMaterial;
  public readonly sideMirrorLeftMaterial: THREE.ShaderMaterial;
  public graphicsQuality: GraphicsQuality = "high";
  public mirrorRenderInterval = 1;

  private mirrorFrameCounter = 0;
  private readonly rearCameraWorldPos = new THREE.Vector3();
  private readonly rearCameraLookAtPos = new THREE.Vector3();
  private cachedSceneRef: THREE.Scene | null = null;
  private cachedSceneChildCount = -1;
  private readonly cachedHeavyObjects: THREE.Object3D[] = [];
  private readonly hiddenHeavyObjects: THREE.Object3D[] = [];
  private isDisposed = false;

  constructor() {
    this.rearCamera = new THREE.PerspectiveCamera(78, 2.0, 0.25, 90);
    this.rearRenderTarget = new THREE.WebGLRenderTarget(512, 256, {
      minFilter: THREE.LinearFilter,
      magFilter: THREE.LinearFilter,
    });
    this.rearviewMirrorMaterial = this.createMirrorShaderMaterial(
      this.rearRenderTarget.texture,
      new THREE.Vector2(0.84, 0.68),
      new THREE.Vector2(0.08, 0.18),
      new THREE.Color(0xebf8ff),
    );
    this.sideMirrorRightMaterial = this.createMirrorShaderMaterial(
      this.rearRenderTarget.texture,
      new THREE.Vector2(0.52, 0.78),
      new THREE.Vector2(0.02, 0.11),
      new THREE.Color(0xe0f2fe),
    );
    this.sideMirrorLeftMaterial = this.createMirrorShaderMaterial(
      this.rearRenderTarget.texture,
      new THREE.Vector2(0.52, 0.78),
      new THREE.Vector2(0.46, 0.11),
      new THREE.Color(0xe0f2fe),
    );
  }

  private createMirrorShaderMaterial(
    mirrorTexture: THREE.Texture,
    uvScale: THREE.Vector2,
    uvOffset: THREE.Vector2,
    tintColor: THREE.Color,
  ): THREE.ShaderMaterial {
    // Why side: THREE.DoubleSide を指定するか:
    // 鏡面メッシュの法線や頂点インデックスの巻き順の差異に関わらず、
    // 運転席から見たときに裏面カリング (Backface Culling) で反射面が不可視になる事故を確実に防止するため。
    return new THREE.ShaderMaterial({
      side: THREE.DoubleSide,
      uniforms: {
        tMirror: { value: mirrorTexture },
        uUvScale: { value: uvScale },
        uUvOffset: { value: uvOffset },
        uTint: { value: tintColor },
      },
      vertexShader: /* glsl */ `
        varying vec2 vUv;
        void main() {
          vUv = uv;
          gl_Position = projectionMatrix * modelViewMatrix * vec4(position, 1.0);
        }
      `,
      fragmentShader: /* glsl */ `
        uniform sampler2D tMirror;
        uniform vec2 uUvScale;
        uniform vec2 uUvOffset;
        uniform vec3 uTint;
        varying vec2 vUv;

        void main() {
          // 鏡像反転（左右反転）+ 各ミラー固有の後方視界クロップ領域へマッピング
          vec2 sampleUv = vec2(
            uUvOffset.x + (1.0 - vUv.x) * uUvScale.x,
            uUvOffset.y + vUv.y * uUvScale.y
          );
          vec4 texColor = texture2D(tMirror, clamp(sampleUv, 0.01, 0.99));

          // レンダーターゲット未描画フレーム（単体テスト等）向けのフォールバック後方風景グラデーション
          float luma = dot(texColor.rgb, vec3(0.299, 0.587, 0.114));
          vec3 skyHorizon = mix(vec3(0.18, 0.24, 0.34), vec3(0.48, 0.68, 0.88), smoothstep(0.32, 0.95, vUv.y));
          vec3 roadSurface = mix(vec3(0.12, 0.14, 0.18), vec3(0.22, 0.25, 0.30), smoothstep(0.0, 0.38, vUv.y));
          vec3 fallbackScene = mix(roadSurface, skyHorizon, smoothstep(0.34, 0.44, vUv.y));
          vec3 baseReflection = luma > 0.001 ? texColor.rgb : fallbackScene;

          // 防眩ガラスコーティングのティントとガンマ補正
          vec3 coated = pow(max(baseReflection, vec3(0.0)), vec3(0.88)) * uTint * 1.12;

          // フレームレス鏡面エッジのベベルハイライト＆ビネット
          vec2 edgeDist = abs(vUv - vec2(0.5)) * 2.0;
          float edgeFactor = max(edgeDist.x, edgeDist.y);
          float bevelHighlight = smoothstep(0.86, 0.98, edgeFactor) * 0.16;
          float edgeVignette = 1.0 - smoothstep(0.92, 1.0, edgeFactor) * 0.35;

          vec3 finalColor = (coated + vec3(bevelHighlight)) * edgeVignette;
          gl_FragColor = vec4(finalColor, 1.0);
        }
      `,
    });
  }

  public setGraphicsQuality(quality: GraphicsQuality): GraphicsQualityPreset {
    this.graphicsQuality = quality;
    const preset = getGraphicsQualityPreset(quality);
    this.mirrorRenderInterval = Math.max(1, Math.round(preset.mirrorRenderInterval));
    this.mirrorFrameCounter = 0;

    const hasTargetSizeChanged =
      this.rearRenderTarget.width !== preset.mirrorRenderWidth ||
      this.rearRenderTarget.height !== preset.mirrorRenderHeight;
    if (hasTargetSizeChanged) {
      this.rearRenderTarget.setSize(preset.mirrorRenderWidth, preset.mirrorRenderHeight);
    }

    return preset;
  }

  private refreshHeavyObjectCacheIfNeeded(scene: THREE.Scene): void {
    const isCacheValid =
      this.cachedSceneRef === scene && this.cachedSceneChildCount === scene.children.length;
    if (isCacheValid) {
      return;
    }
    this.cachedSceneRef = scene;
    this.cachedSceneChildCount = scene.children.length;
    this.cachedHeavyObjects.length = 0;

    for (let i = 0; i < scene.children.length; i += 1) {
      const child = scene.children[i];
      const shouldTrackAsHeavy =
        HEAVY_MIRROR_SKIP_NAMES.has(child.name) || child.userData?.skipInMirror === true;
      if (shouldTrackAsHeavy) {
        this.cachedHeavyObjects.push(child);
      }
    }
  }

  public update(
    renderer: THREE.WebGLRenderer,
    scene: THREE.Scene,
    carGroup: THREE.Group,
    force = false,
  ): boolean {
    if (this.isDisposed) {
      return false;
    }

    const shouldSkipFrame =
      !force && this.mirrorFrameCounter % Math.max(1, this.mirrorRenderInterval) !== 0;
    this.mirrorFrameCounter += 1;
    if (shouldSkipFrame) {
      return false;
    }

    carGroup.updateMatrixWorld(true);

    // 車両後端ルーフ・トランク上付近 (ローカル x=0, y=1.18, z=-2.26) から後方遠景 (z=-35.0) を撮影
    this.rearCameraWorldPos.set(0, 1.18, -2.26).applyMatrix4(carGroup.matrixWorld);
    this.rearCameraLookAtPos.set(0, 1.08, -35.0).applyMatrix4(carGroup.matrixWorld);

    this.rearCamera.position.copy(this.rearCameraWorldPos);
    this.rearCamera.lookAt(this.rearCameraLookAtPos);
    this.rearCamera.updateMatrixWorld();

    const prevRenderTarget = renderer.getRenderTarget();
    const wasCarVisible = carGroup.visible;
    const hasShadowMap = renderer.shadowMap !== undefined;
    const prevShadowAutoUpdate = hasShadowMap ? renderer.shadowMap.autoUpdate : false;

    this.refreshHeavyObjectCacheIfNeeded(scene);
    this.hiddenHeavyObjects.length = 0;
    for (let i = 0; i < this.cachedHeavyObjects.length; i += 1) {
      const obj = this.cachedHeavyObjects[i];
      if (obj.visible) {
        obj.visible = false;
        this.hiddenHeavyObjects.push(obj);
      }
    }

    if (hasShadowMap) {
      renderer.shadowMap.autoUpdate = false;
    }

    carGroup.visible = false;
    try {
      renderer.setRenderTarget(this.rearRenderTarget);
      renderer.clear();
      renderer.render(scene, this.rearCamera);
    } finally {
      carGroup.visible = wasCarVisible;
      for (let i = 0; i < this.hiddenHeavyObjects.length; i += 1) {
        this.hiddenHeavyObjects[i].visible = true;
      }
      this.hiddenHeavyObjects.length = 0;
      if (hasShadowMap) {
        renderer.shadowMap.autoUpdate = prevShadowAutoUpdate;
      }
      renderer.setRenderTarget(prevRenderTarget);
    }
    return true;
  }

  public dispose(): void {
    if (this.isDisposed) {
      return;
    }
    this.isDisposed = true;
    this.rearviewMirrorMaterial.dispose();
    this.sideMirrorRightMaterial.dispose();
    this.sideMirrorLeftMaterial.dispose();
    this.rearRenderTarget.dispose();
    this.cachedHeavyObjects.length = 0;
    this.hiddenHeavyObjects.length = 0;
    this.cachedSceneRef = null;
  }
}
