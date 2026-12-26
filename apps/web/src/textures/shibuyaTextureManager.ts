import * as THREE from "three";
import { KTX2Loader } from "three/examples/jsm/loaders/KTX2Loader.js";
import type { GraphicsQuality } from "../types";

export type ShibuyaTextureId =
  | "qfront"
  | "shibuya109"
  | "scrambleSquare"
  | "stream"
  | "miyashitaPark"
  | "commercialFacade"
  | "billboards"
  | "shutokoSign"
  | "magnet"
  | "markCity"
  | "toeiBic"
  | "dogenzakaCommercial"
  | "plateauLod2Facade"
  | "plateauLod2Storefront"
  | "plateauLod2Roof"
  | "plateauLod0Glass"
  | "plateauLod0GlassEmissive"
  | "plateauLod0Commercial"
  | "plateauLod0CommercialEmissive"
  | "plateauLod0Storefront"
  | "plateauLod0StorefrontEmissive"
  | "plateauLod0Alley"
  | "plateauLod0AlleyEmissive"
  | "plateauLod0Roof"
  | "plateauLod0PitchedRoof"
  | "plateauLod1Glass"
  | "plateauLod1GlassEmissive"
  | "plateauLod1Commercial"
  | "plateauLod1CommercialEmissive"
  | "plateauLod1Alley"
  | "plateauLod1AlleyEmissive"
  | "plateauLod1Roof"
  | "plateauLod2Proxy"
  | "plateauLod2ProxyEmissive";

export interface ShibuyaTextureConfig {
  id: ShibuyaTextureId;
  url: string;
  ktx2Url?: string;
  repeat?: [number, number];
  roughness?: number;
  metalness?: number;
  emissiveIntensityDay?: number;
  emissiveIntensityNight?: number;
}

export const SHIBUYA_TEXTURE_CONFIGS: Record<ShibuyaTextureId, ShibuyaTextureConfig> = {
  qfront: {
    id: "qfront",
    url: "/textures/shibuya/shibuya_qfront.jpg",
    repeat: [1, 1],
    roughness: 0.14,
    metalness: 0.35,
    emissiveIntensityDay: 0.35,
    emissiveIntensityNight: 1.15,
  },
  shibuya109: {
    id: "shibuya109",
    url: "/textures/shibuya/shibuya_109.jpg",
    repeat: [1, 1],
    roughness: 0.22,
    metalness: 0.38,
    emissiveIntensityDay: 0.25,
    emissiveIntensityNight: 1.05,
  },
  scrambleSquare: {
    id: "scrambleSquare",
    url: "/textures/shibuya/shibuya_scramble_square.jpg",
    repeat: [1, 2],
    roughness: 0.12,
    metalness: 0.45,
    emissiveIntensityDay: 0.08,
    emissiveIntensityNight: 0.85,
  },
  stream: {
    id: "stream",
    url: "/textures/shibuya/shibuya_stream.jpg",
    repeat: [1, 2],
    roughness: 0.24,
    metalness: 0.32,
    emissiveIntensityDay: 0.08,
    emissiveIntensityNight: 0.8,
  },
  miyashitaPark: {
    id: "miyashitaPark",
    url: "/textures/shibuya/shibuya_miyashita_park.jpg",
    repeat: [2, 1],
    roughness: 0.32,
    metalness: 0.25,
    emissiveIntensityDay: 0.18,
    emissiveIntensityNight: 0.95,
  },
  commercialFacade: {
    id: "commercialFacade",
    url: "/textures/shibuya/shibuya_commercial_facade.jpg",
    repeat: [1, 1],
    roughness: 0.38,
    metalness: 0.18,
    emissiveIntensityDay: 0.18,
    emissiveIntensityNight: 0.95,
  },
  billboards: {
    id: "billboards",
    url: "/textures/shibuya/shibuya_billboards.jpg",
    repeat: [1, 1],
    roughness: 0.15,
    metalness: 0.22,
    emissiveIntensityDay: 0.4,
    emissiveIntensityNight: 1.15,
  },
  shutokoSign: {
    id: "shutokoSign",
    url: "/textures/shibuya/shibuya_shutoko_sign.jpg",
    repeat: [1, 1],
    roughness: 0.28,
    metalness: 0.12,
    emissiveIntensityDay: 0.06,
    emissiveIntensityNight: 0.85,
  },
  magnet: {
    id: "magnet",
    url: "/textures/shibuya/shibuya_magnet.jpg",
    repeat: [1, 1],
    roughness: 0.15,
    metalness: 0.25,
    emissiveIntensityDay: 0.45,
    emissiveIntensityNight: 1.85,
  },
  markCity: {
    id: "markCity",
    url: "/textures/shibuya/shibuya_mark_city.jpg",
    repeat: [1, 2],
    roughness: 0.32,
    metalness: 0.4,
    emissiveIntensityDay: 0.12,
    emissiveIntensityNight: 1.15,
  },
  toeiBic: {
    id: "toeiBic",
    url: "/textures/shibuya/shibuya_toei_bic.jpg",
    repeat: [1, 1],
    roughness: 0.22,
    metalness: 0.18,
    emissiveIntensityDay: 0.35,
    emissiveIntensityNight: 1.65,
  },
  dogenzakaCommercial: {
    id: "dogenzakaCommercial",
    url: "/textures/shibuya/shibuya_dogenzaka_commercial.jpg",
    repeat: [1, 1],
    roughness: 0.36,
    metalness: 0.18,
    emissiveIntensityDay: 0.28,
    emissiveIntensityNight: 1.55,
  },
  plateauLod2Facade: {
    id: "plateauLod2Facade",
    url: "/textures/shibuya/plateau_lod2_facade.jpg",
    repeat: [1, 1],
    roughness: 0.25,
    metalness: 0.35,
    emissiveIntensityDay: 0.12,
    emissiveIntensityNight: 0.85,
  },
  plateauLod2Storefront: {
    id: "plateauLod2Storefront",
    url: "/textures/shibuya/plateau_lod2_storefront.jpg",
    repeat: [1, 1],
    roughness: 0.32,
    metalness: 0.22,
    emissiveIntensityDay: 0.22,
    emissiveIntensityNight: 1.25,
  },
  plateauLod2Roof: {
    id: "plateauLod2Roof",
    url: "/textures/shibuya/plateau_lod2_roof.jpg",
    repeat: [1, 1],
    roughness: 0.75,
    metalness: 0.12,
    emissiveIntensityDay: 0.02,
    emissiveIntensityNight: 0.15,
  },
  // --- Blender 3D建築リグ連動 LOD0 (1024px) / LOD1 (512px) / LOD2 (256px) ＆夜間窓専用発光マスク ---
  plateauLod0Glass: {
    id: "plateauLod0Glass",
    url: "/textures/shibuya/plateau_lod0_glass.jpg",
    repeat: [1, 1],
    roughness: 0.2,
    metalness: 0.48,
    emissiveIntensityDay: 0.02,
    emissiveIntensityNight: 1.15,
  },
  plateauLod0GlassEmissive: {
    id: "plateauLod0GlassEmissive",
    url: "/textures/shibuya/plateau_lod0_glass_emissive.jpg",
    repeat: [1, 1],
  },
  plateauLod0Commercial: {
    id: "plateauLod0Commercial",
    url: "/textures/shibuya/plateau_lod0_commercial.jpg",
    repeat: [1, 1],
    roughness: 0.44,
    metalness: 0.18,
    emissiveIntensityDay: 0.02,
    emissiveIntensityNight: 1.14,
  },
  plateauLod0CommercialEmissive: {
    id: "plateauLod0CommercialEmissive",
    url: "/textures/shibuya/plateau_lod0_commercial_emissive.jpg",
    repeat: [1, 1],
  },
  plateauLod0Storefront: {
    id: "plateauLod0Storefront",
    url: "/textures/shibuya/plateau_lod0_storefront.jpg",
    repeat: [1, 1],
    roughness: 0.34,
    metalness: 0.2,
    emissiveIntensityDay: 0.04,
    emissiveIntensityNight: 0.95,
  },
  plateauLod0StorefrontEmissive: {
    id: "plateauLod0StorefrontEmissive",
    url: "/textures/shibuya/plateau_lod0_storefront_emissive.jpg",
    repeat: [1, 1],
  },
  plateauLod0Alley: {
    id: "plateauLod0Alley",
    url: "/textures/shibuya/plateau_lod0_alley.jpg",
    repeat: [1, 1],
    roughness: 0.5,
    metalness: 0.12,
    emissiveIntensityDay: 0.02,
    emissiveIntensityNight: 1.14,
  },
  plateauLod0AlleyEmissive: {
    id: "plateauLod0AlleyEmissive",
    url: "/textures/shibuya/plateau_lod0_alley_emissive.jpg",
    repeat: [1, 1],
  },
  plateauLod0Roof: {
    id: "plateauLod0Roof",
    url: "/textures/shibuya/plateau_lod0_roof.jpg",
    repeat: [1, 1],
    roughness: 0.82,
    metalness: 0.08,
    emissiveIntensityDay: 0.0,
    emissiveIntensityNight: 0.0,
  },
  plateauLod0PitchedRoof: {
    id: "plateauLod0PitchedRoof",
    url: "/textures/shibuya/plateau_lod0_pitched_roof.jpg",
    repeat: [1, 1],
    roughness: 0.76,
    metalness: 0.06,
    emissiveIntensityDay: 0.0,
    emissiveIntensityNight: 0.0,
  },
  plateauLod1Glass: {
    id: "plateauLod1Glass",
    url: "/textures/shibuya/plateau_lod1_glass.jpg",
    repeat: [1, 1],
    roughness: 0.28,
    metalness: 0.38,
    emissiveIntensityDay: 0.02,
    emissiveIntensityNight: 1.18,
  },
  plateauLod1GlassEmissive: {
    id: "plateauLod1GlassEmissive",
    url: "/textures/shibuya/plateau_lod1_glass_emissive.jpg",
    repeat: [1, 1],
  },
  plateauLod1Commercial: {
    id: "plateauLod1Commercial",
    url: "/textures/shibuya/plateau_lod1_commercial.jpg",
    repeat: [1, 1],
    roughness: 0.5,
    metalness: 0.16,
    emissiveIntensityDay: 0.02,
    emissiveIntensityNight: 1.16,
  },
  plateauLod1CommercialEmissive: {
    id: "plateauLod1CommercialEmissive",
    url: "/textures/shibuya/plateau_lod1_commercial_emissive.jpg",
    repeat: [1, 1],
  },
  plateauLod1Alley: {
    id: "plateauLod1Alley",
    url: "/textures/shibuya/plateau_lod1_alley.jpg",
    repeat: [1, 1],
    roughness: 0.54,
    metalness: 0.1,
    emissiveIntensityDay: 0.02,
    emissiveIntensityNight: 1.16,
  },
  plateauLod1AlleyEmissive: {
    id: "plateauLod1AlleyEmissive",
    url: "/textures/shibuya/plateau_lod1_alley_emissive.jpg",
    repeat: [1, 1],
  },
  plateauLod1Roof: {
    id: "plateauLod1Roof",
    url: "/textures/shibuya/plateau_lod1_roof.jpg",
    repeat: [1, 1],
    roughness: 0.84,
    metalness: 0.06,
    emissiveIntensityDay: 0.0,
    emissiveIntensityNight: 0.0,
  },
  plateauLod2Proxy: {
    id: "plateauLod2Proxy",
    url: "/textures/shibuya/plateau_lod2_proxy.jpg",
    repeat: [1, 1],
    roughness: 0.68,
    metalness: 0.14,
    emissiveIntensityDay: 0.02,
    emissiveIntensityNight: 1.16,
  },
  plateauLod2ProxyEmissive: {
    id: "plateauLod2ProxyEmissive",
    url: "/textures/shibuya/plateau_lod2_proxy_emissive.jpg",
    repeat: [1, 1],
  },
};

/**
 * 渋谷実写ストリートビューテクスチャマネージャー
 * Google Maps / ストリートビューに基づく実写景観テクスチャ群の遅延ロード、
 * キャッシュ、sRGBカラースペース補正、および /boost 事前プリビルド連携を統括する。
 */
export class ShibuyaTextureManager {
  private static instance: ShibuyaTextureManager | null = null;
  private textures = new Map<ShibuyaTextureId, THREE.Texture>();
  private glbTextures = new Map<ShibuyaTextureId, THREE.Texture>();
  private materials = new Map<string, THREE.MeshStandardMaterial>();
  private loadPromises = new Map<string, Promise<void>>();
  private loader: THREE.TextureLoader | null = null;
  private ktx2Loader: KTX2Loader | null = null;
  private preferKtx2 = false;
  private currentQuality: GraphicsQuality = "high";
  private maxAnisotropy = 16;
  private activeAnisotropy = 16;

  public static getInstance(): ShibuyaTextureManager {
    if (!this.instance) {
      this.instance = new ShibuyaTextureManager();
    }
    return this.instance;
  }

  /**
   * グラフィック品質プリセットとレンダラーの maxAnisotropy に連動して異方性フィルタリングを更新する。
   * - high: min(16, maxAniso)
   * - medium: min(8, maxAniso)
   * - low: 1
   */
  public setGraphicsQuality(quality: GraphicsQuality, maxAnisotropy?: number): number {
    this.currentQuality = quality;
    const hasMaxAniso =
      maxAnisotropy !== undefined && Number.isFinite(maxAnisotropy) && maxAnisotropy >= 1;
    if (hasMaxAniso) {
      this.maxAnisotropy = Math.max(1, Math.floor(maxAnisotropy!));
    }

    const targetAniso =
      quality === "low"
        ? 1
        : quality === "medium"
          ? Math.min(8, this.maxAnisotropy)
          : Math.min(16, this.maxAnisotropy);
    this.activeAnisotropy = Math.max(1, targetAniso);

    const applyToCache = (cache: Map<ShibuyaTextureId, THREE.Texture>): void => {
      for (const tex of cache.values()) {
        if (tex.anisotropy !== this.activeAnisotropy) {
          tex.anisotropy = this.activeAnisotropy;
          tex.needsUpdate = true;
        }
      }
    };
    applyToCache(this.textures);
    applyToCache(this.glbTextures);

    return this.activeAnisotropy;
  }

  public getGraphicsQuality(): GraphicsQuality {
    return this.currentQuality;
  }

  public getActiveAnisotropy(): number {
    return this.activeAnisotropy;
  }

  /**
   * KTX2Loader（BasisU GPU圧縮テクスチャ）を有効化するフック。
   * `.ktx2` アセットが存在する場合は KTX2 経由で VRAM を大幅削減し、未生成時は自動で JPG へフォールバックする。
   */
  public configureKtx2Loader(
    renderer: THREE.WebGLRenderer,
    transcoderPath = "/basis/",
    preferKtx2 = true,
  ): void {
    const resolvedTranscoderPath = this.resolveTextureUrl(transcoderPath);
    if (!this.ktx2Loader) {
      this.ktx2Loader = new KTX2Loader();
    }
    this.ktx2Loader.setTranscoderPath(resolvedTranscoderPath);
    this.ktx2Loader.detectSupport(renderer);
    this.preferKtx2 = preferKtx2;
  }

  public setPreferKtx2(enabled: boolean): void {
    this.preferKtx2 = enabled;
  }

  /**
   * Vite BASE_URL を考慮して渋谷テクスチャURLを解決する
   */
  public resolveTextureUrl(rawUrl: string): string {
    const isRemote = rawUrl.startsWith("http://") || rawUrl.startsWith("https://");
    if (isRemote) {
      return rawUrl;
    }
    const rawBaseUrl =
      (typeof import.meta !== "undefined" &&
        (import.meta as { env?: { BASE_URL?: string } }).env?.BASE_URL) ||
      "/";
    const normalizedBaseUrl = rawBaseUrl.endsWith("/") ? rawBaseUrl : `${rawBaseUrl}/`;
    return rawUrl.startsWith("/")
      ? `${normalizedBaseUrl}${rawUrl.slice(1)}`
      : `${normalizedBaseUrl}${rawUrl}`;
  }

  /**
   * テクスチャを取得する（Three.js プロシージャルメッシュ用: flipY = true）
   */
  public getTexture(id: ShibuyaTextureId): THREE.Texture {
    return this.getOrCreateTexture(id, true, this.textures);
  }

  /**
   * GLB/glTF メッシュ用テクスチャを取得する（glTF UV原点規約に合わせ flipY = false）
   * Why not getTexture(id) と同一テクスチャインスタンスを共有するか:
   * Three.js の BoxGeometry/PlaneGeometry は上端 v=1 (flipY=true) 前提である一方、
   * Blender glTF exporter が出力する GLB は上端 v=0 (flipY=false) のため、
   * 同一画像でも flipY を分けなければ GLB 建物の看板文字や窓が上下反転する。
   */
  public getGlbTexture(id: ShibuyaTextureId): THREE.Texture {
    return this.getOrCreateTexture(id, false, this.glbTextures);
  }

  private getOrCreateTexture(
    id: ShibuyaTextureId,
    flipY: boolean,
    cache: Map<ShibuyaTextureId, THREE.Texture>,
  ): THREE.Texture {
    const cached = cache.get(id);
    if (cached) {
      return cached;
    }

    const cfg = SHIBUYA_TEXTURE_CONFIGS[id];
    const isBrowser = typeof window !== "undefined";
    const promiseKey = `${flipY ? "std" : "glb"}:${id}`;

    let texture: THREE.Texture;
    if (!isBrowser) {
      // ヘッドレス・単体テスト環境: 1x1 ダミー DataTexture を生成して安定動作を保証
      const dummyData = new Uint8Array([200, 200, 200, 255]);
      texture = new THREE.DataTexture(dummyData, 1, 1, THREE.RGBAFormat);
      texture.colorSpace = THREE.SRGBColorSpace;
      texture.flipY = flipY;
      texture.generateMipmaps = true;
      texture.minFilter = THREE.LinearMipmapLinearFilter;
      texture.magFilter = THREE.LinearFilter;
      texture.needsUpdate = true;
      this.loadPromises.set(promiseKey, Promise.resolve());
    } else {
      if (!this.loader) {
        this.loader = new THREE.TextureLoader();
      }
      const resolvedJpgUrl = this.resolveTextureUrl(cfg.url);
      let resolveLoad!: () => void;
      const loadPromise = new Promise<void>((resolve) => {
        resolveLoad = resolve;
      });
      this.loadPromises.set(promiseKey, loadPromise);

      const applyCommonSettings = (tex: THREE.Texture): void => {
        tex.flipY = flipY;
        tex.colorSpace = THREE.SRGBColorSpace;
        tex.wrapS = THREE.RepeatWrapping;
        tex.wrapT = THREE.RepeatWrapping;
        tex.generateMipmaps = true;
        tex.minFilter = THREE.LinearMipmapLinearFilter;
        tex.magFilter = THREE.LinearFilter;
        tex.anisotropy = this.activeAnisotropy;
        if (cfg.repeat) {
          tex.repeat.set(cfg.repeat[0], cfg.repeat[1]);
        }
      };

      const shouldTryKtx2 = this.preferKtx2 && this.ktx2Loader !== null;
      if (shouldTryKtx2) {
        const ktx2RawUrl = cfg.ktx2Url ?? cfg.url.replace(/\.(jpg|jpeg|png)$/i, ".ktx2");
        const resolvedKtx2Url = this.resolveTextureUrl(ktx2RawUrl);
        // 先にプレースホルダー用 Texture を返しつつ、KTX2 ロード失敗時は JPG へフォールバック
        texture = new THREE.Texture();
        applyCommonSettings(texture);
        this.ktx2Loader!.load(
          resolvedKtx2Url,
          (compressedTex) => {
            applyCommonSettings(compressedTex);
            compressedTex.name = flipY ? `ShibuyaTexKtx2_${id}` : `ShibuyaTexGlbKtx2_${id}`;
            cache.set(id, compressedTex);
            texture.image = compressedTex.image;
            texture.mipmaps = compressedTex.mipmaps;
            texture.format = compressedTex.format;
            texture.type = compressedTex.type;
            texture.needsUpdate = true;
            resolveLoad();
          },
          undefined,
          () => {
            this.loader!.load(
              resolvedJpgUrl,
              (fallbackTex) => {
                texture.image = fallbackTex.image;
                texture.needsUpdate = true;
                resolveLoad();
              },
              undefined,
              () => resolveLoad(),
            );
          },
        );
      } else {
        texture = this.loader.load(
          resolvedJpgUrl,
          () => resolveLoad(),
          undefined,
          () => resolveLoad(),
        );
        applyCommonSettings(texture);
      }
    }

    texture.anisotropy = this.activeAnisotropy;
    texture.name = flipY ? `ShibuyaTex_${id}` : `ShibuyaTexGlb_${id}`;
    cache.set(id, texture);
    return texture;
  }

  private getOrCreateCachedMaterial(
    cacheKey: string,
    factory: () => THREE.MeshStandardMaterial,
  ): THREE.MeshStandardMaterial {
    const cached = this.materials.get(cacheKey);
    if (cached) {
      return cached;
    }
    const created = factory();
    this.materials.set(cacheKey, created);
    return created;
  }

  /**
   * PLATEAU LOD2 写真ベースの実写ファサードマテリアル（中高層階カーテンウォール・窓サッシ）を取得する（キャッシュ共有）
   */
  public createPlateauLod2Material(isNight = false): THREE.MeshStandardMaterial {
    return this.getOrCreateCachedMaterial(`plateauLod2Facade_${isNight ? "night" : "day"}`, () => {
      const tex = this.getTexture("plateauLod2Facade");
      const cfg = SHIBUYA_TEXTURE_CONFIGS.plateauLod2Facade;
      const mat = new THREE.MeshStandardMaterial({
        map: tex,
        roughness: cfg.roughness ?? 0.25,
        metalness: cfg.metalness ?? 0.35,
        envMapIntensity: 1.45,
        emissive: new THREE.Color(0xffffff),
        emissiveMap: tex,
        emissiveIntensity: isNight
          ? (cfg.emissiveIntensityNight ?? 0.85)
          : (cfg.emissiveIntensityDay ?? 0.12),
      });
      mat.name = "PlateauLod2PhotorealisticMat";
      return mat;
    });
  }

  /**
   * PLATEAU LOD2 低層階・路面店舗・街路樹＆地面の映り込み実写マテリアルを取得する（キャッシュ共有）
   */
  public createPlateauLod2StorefrontMaterial(isNight = false): THREE.MeshStandardMaterial {
    return this.getOrCreateCachedMaterial(
      `plateauLod2Storefront_${isNight ? "night" : "day"}`,
      () => {
        const tex = this.getTexture("plateauLod2Storefront");
        const cfg = SHIBUYA_TEXTURE_CONFIGS.plateauLod2Storefront;
        const mat = new THREE.MeshStandardMaterial({
          map: tex,
          roughness: cfg.roughness ?? 0.32,
          metalness: cfg.metalness ?? 0.22,
          envMapIntensity: 1.2,
          emissive: new THREE.Color(0xffffff),
          emissiveMap: tex,
          emissiveIntensity: isNight
            ? (cfg.emissiveIntensityNight ?? 1.25)
            : (cfg.emissiveIntensityDay ?? 0.22),
        });
        mat.name = "PlateauLod2StorefrontMat";
        return mat;
      },
    );
  }

  /**
   * PLATEAU LOD2 屋上・パラペット・エレベーター機械室塔屋マテリアルを取得する（キャッシュ共有）
   */
  public createPlateauLod2RoofMaterial(isNight = false): THREE.MeshStandardMaterial {
    return this.getOrCreateCachedMaterial(`plateauLod2Roof_${isNight ? "night" : "day"}`, () => {
      const tex = this.getTexture("plateauLod2Roof");
      const cfg = SHIBUYA_TEXTURE_CONFIGS.plateauLod2Roof;
      const mat = new THREE.MeshStandardMaterial({
        map: tex,
        roughness: cfg.roughness ?? 0.75,
        metalness: cfg.metalness ?? 0.12,
        envMapIntensity: 0.45,
        emissive: new THREE.Color(0xffffff),
        emissiveMap: tex,
        emissiveIntensity: isNight
          ? (cfg.emissiveIntensityNight ?? 0.15)
          : (cfg.emissiveIntensityDay ?? 0.02),
      });
      mat.name = "PlateauLod2RoofMat";
      return mat;
    });
  }

  /**
   * 遠景（LOD2）用の軽量プロキシマテリアルを取得する（キャッシュ共有・単一ドローコール・テクスチャMipmap・低負荷シェーディング）
   */
  public createPlateauLod2ProxyMaterial(isNight = false): THREE.MeshStandardMaterial {
    return this.getOrCreateCachedMaterial(`plateauLod2Proxy_${isNight ? "night" : "day"}`, () => {
      const tex = this.getTexture("plateauLod2Proxy");
      const emissiveTex = this.getTexture("plateauLod2ProxyEmissive");
      const mat = new THREE.MeshStandardMaterial({
        map: tex,
        roughness: 0.65,
        metalness: 0.15,
        envMapIntensity: 0.75,
        emissive: new THREE.Color(0xffe8ba),
        emissiveMap: emissiveTex,
        emissiveIntensity: isNight ? 0.45 : 0.05,
      });
      mat.name = "PlateauLod2ProxyMat";
      return mat;
    });
  }

  /**
   * 街頭商業ビル・路面店舗用の実写マテリアルを取得する（キャッシュ共有）
   */
  public createCommercialStorefrontMaterial(isNight = false): THREE.MeshStandardMaterial {
    return this.getOrCreateCachedMaterial(`commercialFacade_${isNight ? "night" : "day"}`, () => {
      const tex = this.getTexture("commercialFacade");
      const cfg = SHIBUYA_TEXTURE_CONFIGS.commercialFacade;
      const mat = new THREE.MeshStandardMaterial({
        map: tex,
        roughness: cfg.roughness ?? 0.38,
        metalness: cfg.metalness ?? 0.18,
        envMapIntensity: 1.15,
        emissive: new THREE.Color(0xffffff),
        emissiveMap: tex,
        emissiveIntensity: isNight
          ? (cfg.emissiveIntensityNight ?? 0.95)
          : (cfg.emissiveIntensityDay ?? 0.18),
      });
      mat.name = "ShibuyaRoadsideCommercialMat";
      return mat;
    });
  }

  /**
   * スクランブル交差点・屋外大型LEDビジョン用の発光マテリアルを取得する（キャッシュ共有）
   */
  public createBillboardMaterial(
    type: "qfront" | "billboards" | "magnet" = "billboards",
    isNight = false,
  ): THREE.MeshStandardMaterial {
    return this.getOrCreateCachedMaterial(`billboard_${type}_${isNight ? "night" : "day"}`, () => {
      const tex = this.getTexture(type);
      const cfg = SHIBUYA_TEXTURE_CONFIGS[type];
      const mat = new THREE.MeshStandardMaterial({
        map: tex,
        roughness: cfg.roughness ?? 0.15,
        metalness: cfg.metalness ?? 0.22,
        emissive: new THREE.Color(0xffffff),
        emissiveMap: tex,
        emissiveIntensity: isNight
          ? (cfg.emissiveIntensityNight ?? 1.15)
          : (cfg.emissiveIntensityDay ?? 0.35),
      });
      const typeLabel = type === "qfront" ? "Qfront" : type === "magnet" ? "Magnet" : "Billboard";
      mat.name = `Shibuya${typeLabel}Mat`;
      return mat;
    });
  }

  /**
   * 首都高速3号渋谷線 案内標識用マテリアルを取得する（キャッシュ共有）
   */
  public createShutokoHighwaySignMaterial(isNight = false): THREE.MeshStandardMaterial {
    return this.getOrCreateCachedMaterial(`shutokoSign_${isNight ? "night" : "day"}`, () => {
      const tex = this.getTexture("shutokoSign");
      const cfg = SHIBUYA_TEXTURE_CONFIGS.shutokoSign;
      const mat = new THREE.MeshStandardMaterial({
        map: tex,
        roughness: cfg.roughness ?? 0.28,
        metalness: cfg.metalness ?? 0.12,
        emissive: new THREE.Color(0x059669),
        emissiveIntensity: isNight
          ? (cfg.emissiveIntensityNight ?? 0.85)
          : (cfg.emissiveIntensityDay ?? 0.06),
      });
      mat.name = "ShutokoHighwaySignPBRMat";
      return mat;
    });
  }

  /**
   * 全テクスチャの一括プリロード（`/boost` オプション用）。
   * TextureLoader / KTX2Loader の完了コールバックに基づく Promise を待機するため、
   * ImageBitmap や KTX2 圧縮テクスチャでも完了前に早期 resolve されない。
   */
  public async preloadAll(includeGlb = false): Promise<void> {
    const isBrowser = typeof window !== "undefined";
    if (!isBrowser) {
      return;
    }
    const ids = Object.keys(SHIBUYA_TEXTURE_CONFIGS) as ShibuyaTextureId[];
    const promises: Promise<void>[] = [];
    for (const id of ids) {
      this.getTexture(id);
      const stdPromise = this.loadPromises.get(`std:${id}`);
      if (stdPromise) {
        promises.push(stdPromise);
      }
      if (includeGlb) {
        this.getGlbTexture(id);
        const glbPromise = this.loadPromises.get(`glb:${id}`);
        if (glbPromise) {
          promises.push(glbPromise);
        }
      }
    }
    await Promise.all(promises);
  }

  /**
   * キャッシュ済みテクスチャ・マテリアル・KTX2Loader をすべて GPU メモリから安全に解放する。
   */
  public dispose(): void {
    for (const mat of this.materials.values()) {
      mat.dispose();
    }
    this.materials.clear();

    for (const tex of this.textures.values()) {
      tex.dispose();
    }
    this.textures.clear();

    for (const tex of this.glbTextures.values()) {
      tex.dispose();
    }
    this.glbTextures.clear();

    this.loadPromises.clear();
    this.ktx2Loader?.dispose();
    this.ktx2Loader = null;
  }
}

export const shibuyaTextureManager = ShibuyaTextureManager.getInstance();
