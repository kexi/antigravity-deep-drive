import { describe, it, expect } from "vitest";
import * as THREE from "three";
import {
  GinkgoFoliageMaterial,
  TreeBarkMaterial,
  applyVegetationWindAndTranslucency,
  attachTreeShadowDepthMaterials,
  createGinkgoBilobaCanopyGeometry,
  createVegetationWindUniformBundle,
  syncVegetationWindUniformBundle,
} from "../shaders/treeShader";
import {
  buildAlphaCoveragePreservingMipmaps,
  computeAlphaCoverage,
  configureFoliageCutoutMaterial,
  createAlphaCoveragePreservingTexture,
  dilateTransparentRgb,
  syncFoliageCutoutAlphaToCoverage,
} from "../textures/foliageAlphaMipmap";
import { assetManager } from "../assets/assetManager";

describe("GinkgoFoliageMaterial & TreeBarkMaterial - Physically Based Foliage & Bark Shader", () => {
  it("createGinkgoBilobaCanopyGeometry が球体塊ではなく実体3Dイチョウ扇形葉（葉柄・二股切れ込み・正規化UV）のロゼット樹冠メッシュを生成することを保証する", () => {
    const canopyGeo = createGinkgoBilobaCanopyGeometry();
    const posAttr = canopyGeo.getAttribute("position");
    const normAttr = canopyGeo.getAttribute("normal");
    const uvAttr = canopyGeo.getAttribute("uv");
    const indexAttr = canopyGeo.getIndex();

    expect(posAttr).toBeDefined();
    expect(normAttr).toBeDefined();
    expect(uvAttr).toBeDefined();
    expect(indexAttr).not.toBeNull();

    // 1枚18頂点（葉柄2 + 移行部2 + 中間扇7 + 二股外縁7）の整数倍で構成されていること
    expect(posAttr.count % 18).toBe(0);
    expect(posAttr.count).toBeGreaterThanOrEqual(18 * 100);

    // 1枚21三角形 = 63インデックスの整数倍であること
    expect(indexAttr!.count % 63).toBe(0);

    // UVが [0, 1] のイチョウ葉ローカル座標（u=扇幅, v=葉柄0→葉先1）に収まり、二股ノッチ頂点(u=0.5, v=0.68)が存在すること
    let hasPetioleBase = false;
    let hasBilobaNotchVertex = false;
    let hasLobeCrestVertex = false;

    for (let i = 0; i < uvAttr.count; i++) {
      const u = uvAttr.getX(i);
      const v = uvAttr.getY(i);
      expect(u).toBeGreaterThanOrEqual(0.0);
      expect(u).toBeLessThanOrEqual(1.0);
      expect(v).toBeGreaterThanOrEqual(0.0);
      expect(v).toBeLessThanOrEqual(1.0);

      const isPetiole = v < 0.01 && Math.abs(u - 0.47) < 0.02;
      if (isPetiole) {
        hasPetioleBase = true;
      }
      const isBilobaNotch = Math.abs(u - 0.5) < 0.01 && Math.abs(v - 0.68) < 0.02;
      if (isBilobaNotch) {
        hasBilobaNotchVertex = true;
      }
      const isLobeCrest = (Math.abs(u - 0.34) < 0.02 || Math.abs(u - 0.66) < 0.02) && v > 0.98;
      if (isLobeCrest) {
        hasLobeCrestVertex = true;
      }
    }

    expect(hasPetioleBase).toBe(true);
    expect(hasBilobaNotchVertex).toBe(true);
    expect(hasLobeCrestVertex).toBe(true);
  });

  it("GinkgoFoliageMaterial の初期ユニフォーム（風揺れ・逆光SSS・黄金葉グラデーション）が正しく設定されることを保証する", () => {
    const foliageMat = new GinkgoFoliageMaterial({
      baseColor: 0xeab308,
      tipColor: 0xfef08a,
      autumnAccentColor: 0xf97316,
      windSpeed: 1.8,
      windStrength: 0.25,
      sssIntensity: 0.92,
    });

    expect(foliageMat.uTime.value).toBe(0.0);
    expect(foliageMat.uRainWetness.value).toBe(0.0);
    expect(foliageMat.uWindSpeed.value).toBeCloseTo(1.8);
    expect(foliageMat.uWindStrength.value).toBeCloseTo(0.25);
    expect(foliageMat.uSssIntensity.value).toBeCloseTo(0.92);
    expect(foliageMat.side).toBe(THREE.DoubleSide);
  });

  it("GinkgoFoliageMaterial の onBeforeCompile で階層型風揺れ・イチョウ扇形葉脈・逆光SSSのGLSLが注入されることを保証する", () => {
    const foliageMat = new GinkgoFoliageMaterial();
    const mockShader = {
      uniforms: {} as Record<string, { value: unknown }>,
      vertexShader: `
        #include <common>
        void main() {
          #include <begin_vertex>
          #include <worldpos_vertex>
        }
      `,
      fragmentShader: `
        #include <common>
        void main() {
          #include <color_fragment>
          #include <roughnessmap_fragment>
          #include <metalnessmap_fragment>
          #include <normal_fragment_maps>
        }
      `,
    };

    foliageMat.onBeforeCompile(
      mockShader as unknown as THREE.WebGLProgramParametersWithUniforms,
      {} as unknown as THREE.WebGLRenderer,
    );

    expect(mockShader.uniforms.uWindSpeed).toBeDefined();
    expect(mockShader.uniforms.uSssIntensity).toBeDefined();
    expect(mockShader.vertexShader).toContain("bladeTipWeight");
    expect(mockShader.vertexShader).toContain("leafFlutter");
    expect(mockShader.vertexShader).toContain("primarySwayX");
    expect(mockShader.fragmentShader).toContain("sampleGinkgoVenation");
    expect(mockShader.fragmentShader).toContain("bilobaNotch");
    expect(mockShader.fragmentShader).toContain("leafVeinBump");
    expect(mockShader.fragmentShader).toContain("sssContribution");
    expect(mockShader.fragmentShader).toContain("totalEmissiveRadiance +=");
  });

  it("TreeBarkMaterial の onBeforeCompile で縦溝樹皮ノイズ・根元コケ・主幹同期スウェイ・雨天水筋グロスのGLSLが注入されることを保証する", () => {
    const barkMat = new TreeBarkMaterial();
    const mockShader = {
      uniforms: {} as Record<string, { value: unknown }>,
      vertexShader: `
        #include <common>
        void main() {
          #include <begin_vertex>
          #include <worldpos_vertex>
        }
      `,
      fragmentShader: `
        #include <common>
        void main() {
          #include <color_fragment>
          #include <roughnessmap_fragment>
          #include <metalnessmap_fragment>
          #include <normal_fragment_maps>
        }
      `,
    };

    barkMat.onBeforeCompile(
      mockShader as unknown as THREE.WebGLProgramParametersWithUniforms,
      {} as unknown as THREE.WebGLRenderer,
    );

    expect(mockShader.uniforms.uBarkDarkColor).toBeDefined();
    expect(mockShader.uniforms.uMossColor).toBeDefined();
    expect(mockShader.vertexShader).toContain("primarySwayX");
    expect(mockShader.fragmentShader).toContain("sampleBarkFurrows");
    expect(mockShader.fragmentShader).toContain("mossMask");
    expect(mockShader.fragmentShader).toContain("mat3(viewMatrix) * barkWorldBump");
  });

  it("syncEnvironment で天候・風速・太陽ベクトル・夜間係数が葉っぱシェーダーと木シェーダーに正しく同期され、street_tree アセット定義が存在することを保証する", () => {
    const foliageMat = new GinkgoFoliageMaterial();
    const barkMat = new TreeBarkMaterial();
    const sunDir = new THREE.Vector3(0.4, 0.7, 0.5);

    foliageMat.syncEnvironment({
      wetness: 0.95,
      time: 42.0,
      windSpeed: 2.3,
      windStrength: 0.38,
      sunDirection: sunDir,
      sunColor: 0xffaa44,
      nightFactor: 0.75,
    });
    barkMat.syncEnvironment({
      wetness: 0.95,
      time: 42.0,
      windSpeed: 2.3,
      windStrength: 0.38,
      nightFactor: 0.75,
    });

    expect(foliageMat.uRainWetness.value).toBeCloseTo(0.95);
    expect(foliageMat.uTime.value).toBeCloseTo(42.0);
    expect(foliageMat.uWindSpeed.value).toBeCloseTo(2.3);
    expect(foliageMat.uWindStrength.value).toBeCloseTo(0.38);
    expect(foliageMat.uNightFactor.value).toBeCloseTo(0.75);
    expect(barkMat.uRainWetness.value).toBeCloseTo(0.95);
    expect(barkMat.uWindSpeed.value).toBeCloseTo(2.3);

    const treeModelConfig = assetManager.getModelConfig("street_tree");
    expect(treeModelConfig).toBeDefined();
    expect(treeModelConfig?.path).toBe("/models/street_tree.glb");
    expect(treeModelConfig?.subparts?.trunk).toBe("Tree_Trunk");
    expect(treeModelConfig?.subparts?.foliage).toBe("Tree_Foliage");
    foliageMat.dispose();
    barkMat.dispose();
  });

  it("2層風揺れ（幹・枝低周波 + 葉高周波）が影用 customDepthMaterial と同一 uniform 参照で同期し、clone 後も attachTreeShadowDepthMaterials で漏れなく付与されることを保証する", () => {
    const foliageMat = new GinkgoFoliageMaterial();
    const barkMat = new TreeBarkMaterial();

    expect(foliageMat.customDepthMaterial).toBeInstanceOf(THREE.MeshDepthMaterial);
    expect(foliageMat.customDepthMaterial.depthPacking).toBe(THREE.RGBADepthPacking);
    expect(foliageMat.customDepthMaterial.side).toBe(THREE.DoubleSide);
    expect(barkMat.customDepthMaterial).toBeInstanceOf(THREE.MeshDepthMaterial);
    expect(barkMat.customDepthMaterial.depthPacking).toBe(THREE.RGBADepthPacking);

    const compileDepth = (mat: THREE.MeshDepthMaterial) => {
      const mock = {
        uniforms: {} as Record<string, { value: unknown }>,
        vertexShader: `
          #include <common>
          void main() {
            #include <begin_vertex>
            #include <project_vertex>
          }
        `,
        fragmentShader: `#include <common>\nvoid main() {}`,
      };
      mat.onBeforeCompile(
        mock as unknown as THREE.WebGLProgramParametersWithUniforms,
        {} as unknown as THREE.WebGLRenderer,
      );
      return mock;
    };

    const foliageDepthShader = compileDepth(foliageMat.customDepthMaterial);
    const barkDepthShader = compileDepth(barkMat.customDepthMaterial);

    // カラー用マテリアルと影用 DepthMaterial が同一の uniform オブジェクト参照を共有すること
    expect(foliageDepthShader.uniforms.uTime).toBe(foliageMat.uTime);
    expect(foliageDepthShader.uniforms.uWindSpeed).toBe(foliageMat.uWindSpeed);
    expect(foliageDepthShader.uniforms.uWindStrength).toBe(foliageMat.uWindStrength);
    expect(foliageDepthShader.uniforms.uLeafFlutterScale.value).toBe(1.0);
    expect(foliageDepthShader.vertexShader).toContain("computeTwoLayerTreeWindOffset");
    expect(foliageDepthShader.vertexShader).toContain("USE_INSTANCING");

    expect(barkDepthShader.uniforms.uTime).toBe(barkMat.uTime);
    expect(barkDepthShader.uniforms.uWindSpeed).toBe(barkMat.uWindSpeed);
    expect(barkDepthShader.uniforms.uWindStrength).toBe(barkMat.uWindStrength);
    expect(barkDepthShader.uniforms.uLeafFlutterScale.value).toBe(0.0);

    // syncEnvironment 呼び出しで影用 DepthMaterial の uniform 値も即時同期すること
    foliageMat.syncEnvironment({ wetness: 0.4, time: 12.5, windSpeed: 2.1, windStrength: 0.34 });
    expect(foliageDepthShader.uniforms.uTime.value).toBeCloseTo(12.5);
    expect(foliageDepthShader.uniforms.uWindStrength.value).toBeCloseTo(0.34);

    // Object3D.clone(true) は customDepthMaterial を複製しないため attachTreeShadowDepthMaterials が必須補完すること
    const template = new THREE.Group();
    const trunkMesh = new THREE.Mesh(new THREE.BoxGeometry(1, 2, 1), barkMat);
    const leafMesh = new THREE.Mesh(new THREE.BoxGeometry(1, 1, 1), foliageMat);
    trunkMesh.customDepthMaterial = barkMat.customDepthMaterial;
    leafMesh.customDepthMaterial = foliageMat.customDepthMaterial;
    template.add(trunkMesh, leafMesh);

    const cloned = template.clone(true);
    const clonedMeshes: THREE.Mesh[] = [];
    cloned.traverse((obj) => {
      if ((obj as THREE.Mesh).isMesh) {
        clonedMeshes.push(obj as THREE.Mesh);
      }
    });
    expect(clonedMeshes[0]?.customDepthMaterial).toBeUndefined();
    const attached = attachTreeShadowDepthMaterials(cloned, foliageMat, barkMat);
    expect(attached).toBe(2);
    expect(clonedMeshes[0]?.customDepthMaterial).toBe(barkMat.customDepthMaterial);
    expect(clonedMeshes[1]?.customDepthMaterial).toBe(foliageMat.customDepthMaterial);

    // 汎用葉カード・広域樹向け applyVegetationWindAndTranslucency が2層揺れ・黄緑透け感・カットアウト影同期を注入すること
    const sharedWind = createVegetationWindUniformBundle();
    const genericLeafMat = new THREE.MeshStandardMaterial({
      color: 0x3a6b2e,
      alphaTest: 0.45,
      side: THREE.DoubleSide,
    });
    const windRes = applyVegetationWindAndTranslucency(genericLeafMat, {
      isFoliage: true,
      sharedUniforms: sharedWind,
      translucencyColor: 0x9ad138,
      translucencyIntensity: 0.5,
      cacheKeyTag: "test_zelkova",
    });
    expect(windRes.depthMaterial.alphaTest).toBeCloseTo(0.45);
    expect(windRes.depthMaterial.side).toBe(THREE.DoubleSide);

    const mockVegShader = {
      uniforms: {} as Record<string, { value: unknown }>,
      vertexShader: `#include <common>\nvoid main() {\n#include <begin_vertex>\n#include <worldpos_vertex>\n}`,
      fragmentShader: `#include <common>\nvoid main() {\n#include <metalnessmap_fragment>\n}`,
    };
    genericLeafMat.onBeforeCompile(
      mockVegShader as unknown as THREE.WebGLProgramParametersWithUniforms,
      {} as unknown as THREE.WebGLRenderer,
    );
    expect(mockVegShader.vertexShader).toContain("computeTwoLayerTreeWindOffset");
    expect(mockVegShader.fragmentShader).toContain("uVegTranslucencyColor");
    expect(mockVegShader.fragmentShader).toContain("totalEmissiveRadiance +=");

    syncVegetationWindUniformBundle(sharedWind, {
      time: 9.5,
      windSpeed: 2.0,
      windStrength: 0.3,
      sunDirection: new THREE.Vector3(1, 2, 3),
      nightFactor: 0.25,
    });
    expect(mockVegShader.uniforms.uTime.value).toBeCloseTo(9.5);
    expect(sharedWind.uSunDirection.value.length()).toBeCloseTo(1.0, 4);

    genericLeafMat.dispose();
    windRes.depthMaterial.dispose();
    foliageMat.dispose();
    barkMat.dispose();
  });

  it("葉カード用 alpha coverage 保存ミップ生成が遠方ミップの樹冠痩せを防ぎ、alphaTest + alphaToCoverage (MSAA連動) を正しく構成することを保証する", () => {
    // 64x64 の擬似葉カード（細い葉クラスターで coverage 約 35〜45%、透明背景は黒 0,0,0,0）
    const size = 64;
    const rgba = new Uint8Array(size * size * 4);
    for (let y = 0; y < size; y += 1) {
      for (let x = 0; x < size; x += 1) {
        const idx = (y * size + x) * 4;
        // 4x4 格子内に 2x2 の葉片＋1px 縁半透明を配置（単純平均だと 2 段目以降で alpha < 0.45 へ落ちやすい）
        const lx = x % 4;
        const ly = y % 4;
        const isLeafCore = (lx === 1 || lx === 2) && (ly === 1 || ly === 2);
        const isLeafEdge = lx === 0 && ly === 1;
        if (isLeafCore) {
          rgba[idx] = 68;
          rgba[idx + 1] = 128;
          rgba[idx + 2] = 44;
          rgba[idx + 3] = 255;
        } else if (isLeafEdge) {
          rgba[idx] = 56;
          rgba[idx + 1] = 110;
          rgba[idx + 2] = 36;
          rgba[idx + 3] = 120;
        } else {
          rgba[idx] = 0;
          rgba[idx + 1] = 0;
          rgba[idx + 2] = 0;
          rgba[idx + 3] = 0;
        }
      }
    }

    // 1. エッジブリーディングで透明背景の黒 (0,0,0) が近傍葉色で補完されること
    const bled = dilateTransparentRgb(rgba, size, size, 16, 2);
    expect(bled[1]).toBeGreaterThan(50);
    expect(bled[3]).toBe(0);

    // 2. alpha coverage 保存ミップが Level 0〜1x1 の全 7 段を生成し、遠方ミップでも coverage を維持すること
    const alphaTest = 0.45;
    const mipResult = buildAlphaCoveragePreservingMipmaps(rgba, size, size, { alphaTest });
    expect(mipResult.mipmaps).toHaveLength(7); // 64, 32, 16, 8, 4, 2, 1
    expect(mipResult.targetCoverage).toBeCloseTo(computeAlphaCoverage(rgba, alphaTest), 3);
    // 単純平均では 32x32 以降で coverage が 0 に落ち込むパターンでも、再スケールにより基準 coverage を保持
    expect(mipResult.levelCoverages[1]).toBeGreaterThan(mipResult.targetCoverage * 0.7);
    expect(mipResult.levelCoverages[2]).toBeGreaterThan(mipResult.targetCoverage * 0.7);
    expect(mipResult.levelCoverages[3]).toBeGreaterThan(mipResult.targetCoverage * 0.7);
    expect(mipResult.levelScales[1]).toBeGreaterThan(1.0);

    // 3. createAlphaCoveragePreservingTexture が DataTexture + 手動 mipmaps を構築すること
    const srcTex = new THREE.DataTexture(rgba, size, size, THREE.RGBAFormat);
    srcTex.colorSpace = THREE.SRGBColorSpace;
    srcTex.flipY = false;
    const mipTex = createAlphaCoveragePreservingTexture(srcTex, { alphaTest });
    expect(mipTex).not.toBeNull();
    expect(mipTex!.generateMipmaps).toBe(false);
    expect(mipTex!.mipmaps).toHaveLength(7);
    expect(mipTex!.colorSpace).toBe(THREE.SRGBColorSpace);
    expect(mipTex!.flipY).toBe(false);
    expect(mipTex!.userData.hasAlphaCoverageMipmaps).toBe(true);

    // 4. configureFoliageCutoutMaterial が transparent=false / alphaTest=0.45 / alphaToCoverage (MSAA連動) を設定すること
    const leafMat = new THREE.MeshStandardMaterial({ map: srcTex, transparent: true });
    const cfg = configureFoliageCutoutMaterial(leafMat, { alphaTest: 0.45, msaaSamples: 4 });
    expect(leafMat.transparent).toBe(false);
    expect(leafMat.alphaTest).toBeCloseTo(0.45);
    expect(leafMat.alphaToCoverage).toBe(true);
    expect(leafMat.depthWrite).toBe(true);
    expect(leafMat.side).toBe(THREE.DoubleSide);
    expect(cfg.alphaCoverageTexture).not.toBeNull();
    expect(leafMat.map).toBe(cfg.alphaCoverageTexture);

    // Low 品質 (MSAA=0) で alphaToCoverage が自動で false、High (MSAA=4) で true に連動すること
    expect(syncFoliageCutoutAlphaToCoverage(leafMat, 0)).toBe(true);
    expect(leafMat.alphaToCoverage).toBe(false);
    expect(syncFoliageCutoutAlphaToCoverage(leafMat, 4)).toBe(true);
    expect(leafMat.alphaToCoverage).toBe(true);

    srcTex.dispose();
    mipTex!.dispose();
    cfg.alphaCoverageTexture?.dispose();
    leafMat.dispose();
  });
});
