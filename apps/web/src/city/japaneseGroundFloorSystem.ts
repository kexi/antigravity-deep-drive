import * as THREE from "three";
import {
  computeWindowLightingFromFactor,
  createFacadeSeededRandom,
  DEFAULT_JAPANESE_FACADE_SEED,
  GroundFloorFeatureSummarySchema,
  hashFacadeKeyToSeed,
  resolveFacadeDistrictStyle,
  type FacadeDistrictStyle,
  type GroundFloorFeatureSummary,
} from "../shaders/japaneseFacadeShader";
import {
  getSharedJapaneseFacadeTextures,
  MARUNOUCHI_PLAQUE_DEFS,
  SHIBUYA_GROUND_SIGN_DEFS,
} from "../textures/japaneseFacadeTextures";
import type { GraphicsQuality } from "../types";

/**
 * 日本の街並み J3「1階の作り分け」InstancedMesh 統合バッチシステム (`JapaneseGroundFloorSystem`)。
 *
 * 【配置する 1階建築ディテール（全都市合計 最大 6 ドローコール）】
 * 1. `GroundFloorAwnings` (`InstancedMesh`): 庇（渋谷＝カラフル店舗オーニング、丸の内＝石調・ブロンズ水平キャノピー）
 * 2. `GroundFloorShutters` (`InstancedMesh`): 巻き上げシャッター（横スラット・非発光。渋谷・雑居帯 ~25%、丸の内 ~4%）
 * 3. `GroundFloorGlassFronts` (`InstancedMesh`): 1F ショーウィンドウ／丸の内ハイ天井ロビーガラス（PR2 IBL 活用・夕景/夜間暖光）
 * 4. `GroundFloorStonePilasters` (`InstancedMesh`): 丸の内格式エリア中心の御影石基壇ピラスター柱＆水平石帯
 * 5. `GroundFloorShibuyaSigns` (`InstancedMesh` + `aAtlasRect`): 渋谷商業・混在エリア向け 8 種日本語ファサード看板（夕景/夜間内照）
 * 6. `GroundFloorMarunouchiPlaques` (`InstancedMesh` + `aAtlasRect`): 丸の内格式エリア向け 4 種石調・ブロンズ館銘板
 *
 * 物理コライダーは一切生成しない表示専用レイヤーであり、GLB ロード時の二重表示・宙浮きを防ぐため
 * `setDistrictSuppression(districtId, bounds)` で範囲内インスタンスを差分 zero-scale 抑止できる。
 */

export interface GroundFloorBuildingTarget {
  readonly buildingId: string;
  readonly x: number;
  readonly z: number;
  readonly groundY: number;
  readonly w: number;
  readonly d: number;
  readonly h: number;
  readonly rotY?: number;
  readonly usage?: string;
  /** 既に専用オーニングが付与済みのビル（渋谷センター街等）では庇重複を避ける */
  readonly skipAwnings?: boolean;
}

export interface GroundFloorBuildOptions {
  readonly buildings: ReadonlyArray<GroundFloorBuildingTarget>;
  readonly isBlockedByRoad?: (x: number, z: number, clearanceM: number) => boolean;
  readonly seed?: number;
  readonly quality?: GraphicsQuality;
  readonly initialWindowLightFactor?: number;
}

interface TrackedInstanceBucket {
  readonly mesh: THREE.InstancedMesh;
  readonly positionsXZ: ReadonlyArray<readonly [number, number]>;
  readonly origMatrices: ReadonlyArray<THREE.Matrix4>;
  readonly suppressedStates: Uint8Array;
  readonly qualityTier: "core" | "medium" | "high";
}

const SHIBUYA_AWNING_PALETTE: ReadonlyArray<number> = [
  0x9a3412, // テラコッタ / 煉瓦
  0x1e3a5f, // 濃紺
  0x166534, // 深緑
  0x3f3f46, // チャコール
  0x7f1d1d, // ワインレッド
  0x78716c, // ウォームグレー
  0x92400e, // アンバーブラウン
];

const MARUNOUCHI_CANOPY_PALETTE: ReadonlyArray<number> = [
  0x363432, // ダークブロンズ
  0x46433e, // 燻し銅石調
  0x2c2e33, // ダークスレート
];

const MARUNOUCHI_STONE_PILASTER_PALETTE: ReadonlyArray<number> = [
  0xd5cec2, // 白御影石暖灰
  0xc8c0b2, // ライムストーン
  0xbab2a5, // 重厚石調グレー
];

/** 独自 GLB 造形を持つ大型ランドマークは汎用 1F パーツの重複配置をスキップする */
const EXCLUDED_LANDMARK_BUILDING_IDS: ReadonlySet<string> = new Set([
  "13113-bldg-shibuya-stream",
  "13113-bldg-scramble-square",
  "13113-bldg-shibuya-hikarie",
  "13113-bldg-sakura-stage",
  "13113-bldg-shibuya-fukuras",
  "13113-bldg-miyashita-park",
  "13113-bldg-qfront-109",
  "13113-bldg-shibuya-parco",
  "13113-bldg-cerulean-tower",
  "13113-bldg-shibuya-mark-city",
]);

function attachInstancedAtlasRectShader(mat: THREE.MeshStandardMaterial, cacheKey: string): void {
  mat.userData.hasInstancedAtlasRectShader = true;
  mat.customProgramCacheKey = () => cacheKey;
  mat.onBeforeCompile = (shader) => {
    shader.vertexShader = shader.vertexShader
      .replace(
        "#include <common>",
        `#include <common>
attribute vec4 aAtlasRect;`,
      )
      .replace(
        "#include <uv_vertex>",
        `#include <uv_vertex>
#ifdef USE_MAP
  vMapUv = aAtlasRect.xy + vMapUv * aAtlasRect.zw;
#endif
#ifdef USE_EMISSIVEMAP
  vEmissiveMapUv = aAtlasRect.xy + vEmissiveMapUv * aAtlasRect.zw;
#endif`,
      );
  };
  mat.needsUpdate = true;
}

export class JapaneseGroundFloorSystem {
  public readonly group = new THREE.Group();

  private quality: GraphicsQuality = "high";
  private windowLightFactor = 0.0;
  private buckets: TrackedInstanceBucket[] = [];
  private ownedGeometries: THREE.BufferGeometry[] = [];
  private ownedMaterials: THREE.Material[] = [];

  private glassFrontMat: THREE.MeshStandardMaterial | null = null;
  private shibuyaSignMat: THREE.MeshStandardMaterial | null = null;
  private marunouchiPlaqueMat: THREE.MeshStandardMaterial | null = null;

  private readonly suppressedBounds = new Map<
    string,
    { readonly minX: number; readonly maxX: number; readonly minZ: number; readonly maxZ: number }
  >();
  private readonly zeroScaleMatrix = new THREE.Matrix4().makeScale(0, 0, 0);

  private summary: GroundFloorFeatureSummary = GroundFloorFeatureSummarySchema.parse({
    version: "1.0.0",
    seed: DEFAULT_JAPANESE_FACADE_SEED,
    quality: "high",
    buildingCount: 0,
    awningCount: 0,
    shutterCount: 0,
    glassFrontCount: 0,
    shibuyaSignCount: 0,
    marunouchiPlaqueCount: 0,
    stonePilasterCount: 0,
    districtBreakdown: {},
    totalDrawCalls: 0,
    visibleDrawCalls: 0,
  });

  constructor() {
    this.group.name = "JapaneseGroundFloorSystem";
    this.group.userData.disableTransitionScaleY = true;
    this.group.userData.isLargeStructure = true;
  }

  public getSummary(): GroundFloorFeatureSummary {
    return this.summary;
  }

  public getWindowLightFactor(): number {
    return this.windowLightFactor;
  }

  /**
   * 対象建築群から 1F 建築ディテール（庇・シャッター・ガラス面・看板スペース・丸の内石調ピラスター）を構築する。
   */
  public build(options: GroundFloorBuildOptions): GroundFloorFeatureSummary {
    this.clearMeshes();

    const seed = options.seed ?? DEFAULT_JAPANESE_FACADE_SEED;
    this.quality = options.quality ?? "high";
    this.windowLightFactor = THREE.MathUtils.clamp(options.initialWindowLightFactor ?? 0, 0, 1);
    const isBlockedByRoad = options.isBlockedByRoad ?? (() => false);

    interface InstanceSpec {
      readonly x: number;
      readonly y: number;
      readonly z: number;
      readonly rotX: number;
      readonly rotY: number;
      readonly sx: number;
      readonly sy: number;
      readonly sz: number;
      readonly colorHex: number;
      readonly atlasRect?: readonly [number, number, number, number];
    }

    const awnings: InstanceSpec[] = [];
    const shutters: InstanceSpec[] = [];
    const glassFronts: InstanceSpec[] = [];
    const shibuyaSigns: InstanceSpec[] = [];
    const marunouchiPlaques: InstanceSpec[] = [];
    const stonePilasters: InstanceSpec[] = [];

    const districtBreakdown: Record<string, number> = {
      shibuya_commercial: 0,
      marunouchi_prestige: 0,
      urban_mixed: 0,
    };
    let processedBuildings = 0;

    for (let bIdx = 0; bIdx < options.buildings.length; bIdx += 1) {
      const b = options.buildings[bIdx]!;
      const isExcludedLandmark = EXCLUDED_LANDMARK_BUILDING_IDS.has(b.buildingId);
      const isTooSmall = b.w < 6 || b.d < 6 || b.h < 5;
      if (isExcludedLandmark || isTooSmall) {
        continue;
      }

      const resolved = resolveFacadeDistrictStyle(b.x, b.z, {
        buildingId: b.buildingId,
        usage: b.usage,
      });
      if (resolved.style === "enoshima_excluded") {
        continue;
      }

      const style: FacadeDistrictStyle = resolved.style;
      const policy = resolved.policy;
      const isMarunouchi = style === "marunouchi_prestige";
      const isShibuya = style === "shibuya_commercial";

      districtBreakdown[style] = (districtBreakdown[style] ?? 0) + 1;
      processedBuildings += 1;

      const bSeed = hashFacadeKeyToSeed(
        `${b.buildingId}:${Math.round(b.x)}:${Math.round(b.z)}`,
        seed,
      );
      const rng = createFacadeSeededRandom(bSeed);
      const rotY = b.rotY ?? 0;
      const cosR = Math.cos(rotY);
      const sinR = Math.sin(rotY);

      const faces: ReadonlyArray<{
        readonly lx: number;
        readonly lz: number;
        readonly nx: number;
        readonly nz: number;
        readonly span: number;
        readonly localYaw: number;
      }> = [
        { lx: 0, lz: b.d * 0.5, nx: 0, nz: 1, span: b.w, localYaw: 0 },
        { lx: 0, lz: -b.d * 0.5, nx: 0, nz: -1, span: b.w, localYaw: Math.PI },
        { lx: b.w * 0.5, lz: 0, nx: 1, nz: 0, span: b.d, localYaw: Math.PI * 0.5 },
        { lx: -b.w * 0.5, lz: 0, nx: -1, nz: 0, span: b.d, localYaw: -Math.PI * 0.5 },
      ];

      let buildingPlaquePlaced = 0;

      for (let fIdx = 0; fIdx < faces.length; fIdx += 1) {
        const face = faces[fIdx]!;
        if (face.span < 5.0) {
          continue;
        }

        // 法線・接線ベクトル（ワールド空間）
        const worldNx = face.nx * cosR + face.nz * sinR;
        const worldNz = -face.nx * sinR + face.nz * cosR;
        const worldTx = Math.cos(rotY + face.localYaw);
        const worldTz = -Math.sin(rotY + face.localYaw);
        const faceCenterX = b.x + face.lx * cosR + face.lz * sinR;
        const faceCenterZ = b.z - face.lx * sinR + face.lz * cosR;
        const faceYaw = rotY + face.localYaw;

        // 道路侵入チェック（壁面から 0.65m 外側をプローブ）
        if (isBlockedByRoad(faceCenterX + worldNx * 0.65, faceCenterZ + worldNz * 0.65, 1.15)) {
          continue;
        }

        // ベイ幅とベイ数（丸の内は 5.4m 格式コロネード、渋谷は 4.0m 密商業間口）
        const targetBayW = isMarunouchi ? 5.4 : isShibuya ? 4.0 : 4.6;
        const maxBaysPerFace = isMarunouchi ? 8 : 7;
        const bayCount = Math.max(
          1,
          Math.min(maxBaysPerFace, Math.floor((face.span - 1.2) / targetBayW)),
        );
        const usableSpan = Math.min(face.span - 0.8, bayCount * targetBayW);
        const bayW = usableSpan / bayCount;

        // 丸の内格式エリア: 1F 基壇の石調水平エンタブラチュア（上部石帯）＋縦ピラスター柱
        const hasStonePilasters =
          isMarunouchi || (style === "urban_mixed" && rng() < policy.stonePrestigeWeight * 0.6);
        if (hasStonePilasters) {
          const stoneHex =
            MARUNOUCHI_STONE_PILASTER_PALETTE[
              Math.floor(rng() * MARUNOUCHI_STONE_PILASTER_PALETTE.length)
            ]!;
          // 水平エンタブラチュア石帯（地上 4.25m）
          stonePilasters.push({
            x: faceCenterX + worldNx * 0.14,
            y: b.groundY + 4.35,
            z: faceCenterZ + worldNz * 0.14,
            rotX: 0,
            rotY: faceYaw,
            sx: face.span + 0.12,
            sy: 0.52,
            sz: 0.3,
            colorHex: stoneHex,
          });
          // 各ベイ間の縦ピラスター石柱（地上 0..4.2m）
          const pilasterStep = isMarunouchi ? 1 : 2;
          for (let p = 0; p <= bayCount; p += pilasterStep) {
            const along = -usableSpan * 0.5 + p * bayW;
            const px = faceCenterX + worldTx * along + worldNx * 0.14;
            const pz = faceCenterZ + worldTz * along + worldNz * 0.14;
            stonePilasters.push({
              x: px,
              y: b.groundY + 2.1,
              z: pz,
              rotX: 0,
              rotY: faceYaw,
              sx: isMarunouchi ? 0.62 : 0.44,
              sy: 4.2,
              sz: 0.28,
              colorHex: stoneHex,
            });
          }
        }

        // 各 1F ベイの要素配置（ガラス面 / シャッター / 庇 / 看板スペース）
        for (let k = 0; k < bayCount; k += 1) {
          const along = -usableSpan * 0.5 + (k + 0.5) * bayW;
          const bx = faceCenterX + worldTx * along;
          const bz = faceCenterZ + worldTz * along;
          if (isBlockedByRoad(bx + worldNx * 0.55, bz + worldNz * 0.55, 0.9)) {
            continue;
          }

          const openingW = Math.max(1.8, bayW - (isMarunouchi ? 0.92 : 0.52));
          const rollShutter = rng();
          const isShutter = rollShutter < policy.shutterRatio;

          if (isShutter) {
            // 巻き上げシャッター（閉店店舗・搬入口・雑居ビル 1F）
            const shutterTone = rng() < 0.5 ? 0xd4d8de : 0xb8c0ca;
            shutters.push({
              x: bx + worldNx * 0.08,
              y: b.groundY + 1.52,
              z: bz + worldNz * 0.08,
              rotX: 0,
              rotY: faceYaw,
              sx: openingW * 0.94,
              sy: 2.95,
              sz: 0.14,
              colorHex: shutterTone,
            });
          } else if (rng() < policy.glassFrontRatio) {
            // 1F ショーウィンドウ / ロビーガラス面
            const glassH = isMarunouchi ? 3.55 : 2.85;
            const glassBaseY = isMarunouchi ? 0.42 : 0.28;
            const glassTint = isMarunouchi
              ? rng() < 0.5
                ? 0x2a3542
                : 0x333b44
              : rng() < 0.5
                ? 0x263547
                : 0x38322c;
            glassFronts.push({
              x: bx + worldNx * 0.06,
              y: b.groundY + glassBaseY + glassH * 0.5,
              z: bz + worldNz * 0.06,
              rotX: 0,
              rotY: faceYaw,
              sx: openingW * 0.92,
              sy: glassH,
              sz: 0.08,
              colorHex: glassTint,
            });
          }

          // 庇（オーニング / 石調キャノピー）
          const shouldPlaceAwning = !b.skipAwnings && rng() < policy.awningDensity;
          if (shouldPlaceAwning) {
            if (isMarunouchi) {
              // 丸の内: 水平フラットな重厚キャノピー（石調／ダークブロンズ）
              const canopyHex =
                MARUNOUCHI_CANOPY_PALETTE[Math.floor(rng() * MARUNOUCHI_CANOPY_PALETTE.length)]!;
              awnings.push({
                x: bx + worldNx * 0.42,
                y: b.groundY + 3.92,
                z: bz + worldNz * 0.42,
                rotX: 0.02,
                rotY: faceYaw,
                sx: openingW * 1.02,
                sy: 0.16,
                sz: 0.84,
                colorHex: canopyHex,
              });
            } else {
              // 渋谷・商業混在: 店舗ごとの色彩傾斜オーニング庇
              const awningHex =
                SHIBUYA_AWNING_PALETTE[Math.floor(rng() * SHIBUYA_AWNING_PALETTE.length)]!;
              awnings.push({
                x: bx + worldNx * 0.36,
                y: b.groundY + 3.22,
                z: bz + worldNz * 0.36,
                rotX: 0.28,
                rotY: faceYaw,
                sx: openingW * 0.96,
                sy: 0.14,
                sz: 0.76,
                colorHex: awningHex,
              });
            }
          }

          // 1F 看板スペース（エリア差: 渋谷＝高密度店舗看板、丸の内＝極少数の格式銘板）
          if (isMarunouchi) {
            const shouldPlacePlaque =
              buildingPlaquePlaced < 2 &&
              k === Math.floor(bayCount * 0.5) &&
              rng() < Math.max(0.35, policy.signageDensity * 3.0);
            if (shouldPlacePlaque) {
              const tileIdx = Math.floor(rng() * MARUNOUCHI_PLAQUE_DEFS.length);
              const col = tileIdx % 2;
              const row = Math.floor(tileIdx / 2);
              const u0 = col / 2;
              const v0 = 1.0 - (row + 1) / 2;
              marunouchiPlaques.push({
                x: bx + worldNx * 0.18,
                y: b.groundY + 3.45,
                z: bz + worldNz * 0.18,
                rotX: 0,
                rotY: faceYaw,
                sx: Math.min(2.6, openingW * 0.65),
                sy: 0.62,
                sz: 0.1,
                colorHex: 0xffffff,
                atlasRect: [u0, v0, 0.5, 0.5],
              });
              buildingPlaquePlaced += 1;
            }
          } else if (rng() < policy.signageDensity) {
            // 渋谷・混在: 高密度 1F ファサード横長看板スペース（8 種アトラス）
            const tileIdx = Math.floor(rng() * SHIBUYA_GROUND_SIGN_DEFS.length);
            const col = tileIdx % 4;
            const row = Math.floor(tileIdx / 4);
            const u0 = col / 4;
            const v0 = 1.0 - (row + 1) / 2;
            const signH = isShibuya ? 0.92 + rng() * 0.24 : 0.78 + rng() * 0.18;
            shibuyaSigns.push({
              x: bx + worldNx * 0.14,
              y: b.groundY + 3.88,
              z: bz + worldNz * 0.14,
              rotX: 0,
              rotY: faceYaw,
              sx: Math.max(2.2, openingW * 0.95),
              sy: signH,
              sz: 0.16,
              colorHex: 0xffffff,
              atlasRect: [u0, v0, 0.25, 0.5],
            });
          }
        }
      }
    }

    const textures = getSharedJapaneseFacadeTextures();
    const lightState = computeWindowLightingFromFactor(this.windowLightFactor);

    const buildBucket = (params: {
      readonly name: string;
      readonly items: ReadonlyArray<InstanceSpec>;
      readonly material: THREE.MeshStandardMaterial;
      readonly qualityTier: "core" | "medium" | "high";
      readonly useAtlasRect?: boolean;
      readonly castShadow?: boolean;
    }): void => {
      if (params.items.length === 0) {
        return;
      }
      const geo = new THREE.BoxGeometry(1, 1, 1);
      if (params.useAtlasRect) {
        const rectData = new Float32Array(params.items.length * 4);
        for (let i = 0; i < params.items.length; i += 1) {
          const r = params.items[i]!.atlasRect ?? [0, 0, 1, 1];
          rectData[i * 4 + 0] = r[0];
          rectData[i * 4 + 1] = r[1];
          rectData[i * 4 + 2] = r[2];
          rectData[i * 4 + 3] = r[3];
        }
        geo.setAttribute("aAtlasRect", new THREE.InstancedBufferAttribute(rectData, 4));
      }
      this.ownedGeometries.push(geo);

      const inst = new THREE.InstancedMesh(geo, params.material, params.items.length);
      inst.name = params.name;
      inst.castShadow = params.castShadow ?? false;
      inst.receiveShadow = true;
      inst.frustumCulled = false;

      const dummy = new THREE.Object3D();
      const color = new THREE.Color();
      const positionsXZ: Array<readonly [number, number]> = [];
      const origMatrices: THREE.Matrix4[] = [];

      for (let i = 0; i < params.items.length; i += 1) {
        const it = params.items[i]!;
        dummy.position.set(it.x, it.y, it.z);
        dummy.rotation.set(it.rotX, it.rotY, 0, "YXZ");
        dummy.scale.set(it.sx, it.sy, it.sz);
        dummy.updateMatrix();
        inst.setMatrixAt(i, dummy.matrix);
        origMatrices.push(dummy.matrix.clone());
        positionsXZ.push([it.x, it.z]);
        color.setHex(it.colorHex);
        inst.setColorAt(i, color);
      }
      inst.instanceMatrix.needsUpdate = true;
      if (inst.instanceColor) {
        inst.instanceColor.needsUpdate = true;
      }

      this.group.add(inst);
      this.buckets.push({
        mesh: inst,
        positionsXZ,
        origMatrices,
        suppressedStates: new Uint8Array(params.items.length),
        qualityTier: params.qualityTier,
      });
    };

    // 1. 庇（オーニング / 石調キャノピー）マテリアル
    const awningMat = new THREE.MeshStandardMaterial({
      name: "J3GroundFloorAwningMat",
      color: 0xffffff,
      map: textures.awningFabricAlbedo,
      roughness: 0.72,
      metalness: 0.12,
      envMapIntensity: 0.55,
    });
    this.ownedMaterials.push(awningMat);
    buildBucket({
      name: "GroundFloorAwnings",
      items: awnings,
      material: awningMat,
      qualityTier: "core",
    });

    // 2. 巻き上げシャッターマテリアル（非発光金属スラット）
    const shutterMat = new THREE.MeshStandardMaterial({
      name: "J3GroundFloorShutterMat",
      color: 0xffffff,
      map: textures.shutterAlbedo,
      bumpMap: textures.shutterBump,
      bumpScale: 0.035,
      roughness: 0.52,
      metalness: 0.42,
      envMapIntensity: 0.75,
    });
    this.ownedMaterials.push(shutterMat);
    buildBucket({
      name: "GroundFloorShutters",
      items: shutters,
      material: shutterMat,
      qualityTier: "high",
    });

    // 3. 1F ガラス面マテリアル（PR2 IBL 準拠 envMapIntensity=1.35 + 夕景/夜間暖色発光）
    const glassMat = new THREE.MeshStandardMaterial({
      name: "J3GroundFloorGlassMat",
      color: 0xffffff,
      roughness: 0.12,
      metalness: 0.35,
      envMapIntensity: 1.35,
      emissive: new THREE.Color(0xffe1ae),
      emissiveIntensity: lightState.isLit ? lightState.emissiveIntensityScale * 0.72 : 0.0,
    });
    this.glassFrontMat = glassMat;
    this.ownedMaterials.push(glassMat);
    buildBucket({
      name: "GroundFloorGlassFronts",
      items: glassFronts,
      material: glassMat,
      qualityTier: "medium",
    });

    // 4. 丸の内 石調ピラスター＆エンタブラチュア（格式寄り）
    const stonePilasterMat = new THREE.MeshStandardMaterial({
      name: "J3GroundFloorStonePilasterMat",
      color: 0xffffff,
      map: textures.stonePilasterAlbedo,
      roughness: 0.78,
      metalness: 0.06,
      envMapIntensity: 0.52,
    });
    this.ownedMaterials.push(stonePilasterMat);
    buildBucket({
      name: "GroundFloorStonePilasters",
      items: stonePilasters,
      material: stonePilasterMat,
      qualityTier: "core",
    });

    // 5. 渋谷商業・混在 1F 看板スペース（8 種アトラス + 夕景/夜間内照）
    const shibuyaSignMat = new THREE.MeshStandardMaterial({
      name: "J3GroundFloorShibuyaSignMat",
      color: 0xffffff,
      map: textures.shibuyaSignAtlas,
      emissive: new THREE.Color(0xfff5e0),
      emissiveMap: textures.shibuyaSignAtlas,
      emissiveIntensity: lightState.isLit ? lightState.emissiveIntensityScale * 1.05 : 0.0,
      roughness: 0.28,
      metalness: 0.14,
      envMapIntensity: 0.85,
    });
    attachInstancedAtlasRectShader(shibuyaSignMat, "j3_instanced_sign_atlas_v1");
    this.shibuyaSignMat = shibuyaSignMat;
    this.ownedMaterials.push(shibuyaSignMat);
    buildBucket({
      name: "GroundFloorShibuyaSigns",
      items: shibuyaSigns,
      material: shibuyaSignMat,
      qualityTier: "core",
      useAtlasRect: true,
    });

    // 6. 丸の内格式 1F 館銘板（4 種アトラス + 夜間ごく控えめ間接照明）
    const marunouchiPlaqueMat = new THREE.MeshStandardMaterial({
      name: "J3GroundFloorMarunouchiPlaqueMat",
      color: 0xffffff,
      map: textures.marunouchiPlaqueAtlas,
      emissive: new THREE.Color(0xe6d2ab),
      emissiveMap: textures.marunouchiPlaqueAtlas,
      emissiveIntensity: lightState.isLit ? lightState.emissiveIntensityScale * 0.22 : 0.0,
      roughness: 0.42,
      metalness: 0.35,
      envMapIntensity: 0.65,
    });
    attachInstancedAtlasRectShader(marunouchiPlaqueMat, "j3_instanced_sign_atlas_v1");
    this.marunouchiPlaqueMat = marunouchiPlaqueMat;
    this.ownedMaterials.push(marunouchiPlaqueMat);
    buildBucket({
      name: "GroundFloorMarunouchiPlaques",
      items: marunouchiPlaques,
      material: marunouchiPlaqueMat,
      qualityTier: "high",
      useAtlasRect: true,
    });

    this.applyQualityVisibility();
    this.recomputeSuppressionMatrices();

    this.summary = GroundFloorFeatureSummarySchema.parse({
      version: "1.0.0",
      seed,
      quality: this.quality,
      buildingCount: processedBuildings,
      awningCount: awnings.length,
      shutterCount: shutters.length,
      glassFrontCount: glassFronts.length,
      shibuyaSignCount: shibuyaSigns.length,
      marunouchiPlaqueCount: marunouchiPlaques.length,
      stonePilasterCount: stonePilasters.length,
      districtBreakdown,
      totalDrawCalls: this.buckets.length,
      visibleDrawCalls: this.countVisibleDrawCalls(),
    });
    return this.summary;
  }

  /**
   * 時間帯連動の窓明かり係数 (0.0=朝/昼, 0.35=夕景, 1.0=夜間) に合わせて
   * 1F ガラス面・看板スペース・丸の内銘板の emissiveIntensity を更新する。
   */
  public setWindowLightFactor(windowLightFactor: number): void {
    const clamped = THREE.MathUtils.clamp(
      Number.isFinite(windowLightFactor) ? windowLightFactor : 0,
      0,
      1,
    );
    this.windowLightFactor = clamped;
    const state = computeWindowLightingFromFactor(clamped);

    if (this.glassFrontMat) {
      this.glassFrontMat.emissiveIntensity = state.isLit
        ? Number((state.emissiveIntensityScale * 0.72).toFixed(4))
        : 0.0;
    }
    if (this.shibuyaSignMat) {
      this.shibuyaSignMat.emissiveIntensity = state.isLit
        ? Number((state.emissiveIntensityScale * 1.05).toFixed(4))
        : 0.0;
    }
    if (this.marunouchiPlaqueMat) {
      this.marunouchiPlaqueMat.emissiveIntensity = state.isLit
        ? Number((state.emissiveIntensityScale * 0.22).toFixed(4))
        : 0.0;
    }
  }

  /**
   * 品質プリセット（High / Medium / Low）に応じて 1F 3D バッチの表示を切り替える。
   * - high: 全 6 バッチ表示
   * - medium: 庇・看板・石調ピラスター・1F ガラス面の 4 バッチ表示（シャッター・丸の内銘板を省略）
   * - low: 全 3D バッチを非表示（0 ドローコール、シェーダー側の軽量 1F 表現へフォールバック）
   */
  public setGraphicsQuality(quality: GraphicsQuality): void {
    this.quality = quality;
    this.applyQualityVisibility();
    this.summary = {
      ...this.summary,
      quality,
      visibleDrawCalls: this.countVisibleDrawCalls(),
    };
  }

  /**
   * PLATEAU 地区 GLB がロードされてプロシージャルビル群を隠す際、対応エリア内の 1F インスタンスを抑止して
   * 二重描画や宙浮きを防止する。`bounds = null` で抑止を解除する。
   */
  public setDistrictSuppression(
    districtId: string,
    bounds: {
      readonly minX: number;
      readonly maxX: number;
      readonly minZ: number;
      readonly maxZ: number;
    } | null,
  ): void {
    if (bounds) {
      this.suppressedBounds.set(districtId, bounds);
    } else {
      this.suppressedBounds.delete(districtId);
    }
    this.recomputeSuppressionMatrices();
  }

  public dispose(): void {
    this.clearMeshes();
    this.suppressedBounds.clear();
  }

  private isSuppressedAt(x: number, z: number): boolean {
    for (const b of this.suppressedBounds.values()) {
      if (x >= b.minX && x <= b.maxX && z >= b.minZ && z <= b.maxZ) {
        return true;
      }
    }
    return false;
  }

  private recomputeSuppressionMatrices(): void {
    for (let bIdx = 0; bIdx < this.buckets.length; bIdx += 1) {
      const bucket = this.buckets[bIdx]!;
      let changed = false;
      for (let i = 0; i < bucket.positionsXZ.length; i += 1) {
        const [px, pz] = bucket.positionsXZ[i]!;
        const nextState = this.isSuppressedAt(px, pz) ? 1 : 0;
        if (bucket.suppressedStates[i] === nextState) {
          continue;
        }
        bucket.suppressedStates[i] = nextState;
        bucket.mesh.setMatrixAt(
          i,
          nextState === 1 ? this.zeroScaleMatrix : bucket.origMatrices[i]!,
        );
        changed = true;
      }
      if (changed) {
        bucket.mesh.instanceMatrix.needsUpdate = true;
      }
    }
  }

  private applyQualityVisibility(): void {
    const isLow = this.quality === "low";
    const isMedium = this.quality === "medium";

    this.group.visible = !isLow;
    this.group.userData.hiddenByGraphicsQuality = isLow;

    for (let i = 0; i < this.buckets.length; i += 1) {
      const bucket = this.buckets[i]!;
      const shouldShow =
        !isLow && (!isMedium || bucket.qualityTier === "core" || bucket.qualityTier === "medium");
      bucket.mesh.visible = shouldShow;
      bucket.mesh.userData.hiddenByGraphicsQuality = !shouldShow;
    }
  }

  private countVisibleDrawCalls(): number {
    if (!this.group.visible) {
      return 0;
    }
    let count = 0;
    for (let i = 0; i < this.buckets.length; i += 1) {
      if (this.buckets[i]!.mesh.visible) {
        count += 1;
      }
    }
    return count;
  }

  private clearMeshes(): void {
    for (let i = 0; i < this.buckets.length; i += 1) {
      this.group.remove(this.buckets[i]!.mesh);
    }
    this.buckets = [];

    for (let i = 0; i < this.ownedGeometries.length; i += 1) {
      this.ownedGeometries[i]!.dispose();
    }
    this.ownedGeometries = [];

    for (let i = 0; i < this.ownedMaterials.length; i += 1) {
      this.ownedMaterials[i]!.dispose();
    }
    this.ownedMaterials = [];

    this.glassFrontMat = null;
    this.shibuyaSignMat = null;
    this.marunouchiPlaqueMat = null;
  }
}
