import * as THREE from "three";
import { assetManager } from "../assets/assetManager";
import { localToWgs84, wgs84ToLocal } from "../openData/geoCoords";
import {
  computeShibuyaVisualTerrainOffset,
  sampleShibuyaTerrainY,
  SHIBUYA_TERRAIN_BOUNDS,
} from "../openData/gsiPlateauLoader";

/**
 * 東京駅丸の内（回転座標系）専用空中写真オーバーレイの有効境界 (m)。
 * Why minX を -392 に制限するか: `marunouchi` モザイク原画像は x = -600 まで広がるが、
 * 渋谷盆地 (`x <= -392`) の起伏地形へ平坦面を侵入させると道路・坂道下端へ突き抜けるため。
 */
export const MARUNOUCHI_ROTATED_AERIAL_BOUNDS = {
  minX: -392,
  maxX: 900,
  minZ: -950,
  maxZ: 950,
} as const;

export function isTileEntirelyInMarunouchiRotated(
  minX: number,
  maxX: number,
  minZ: number,
  maxZ: number,
): boolean {
  return (
    minX >= MARUNOUCHI_ROTATED_AERIAL_BOUNDS.minX &&
    maxX <= MARUNOUCHI_ROTATED_AERIAL_BOUNDS.maxX &&
    minZ >= MARUNOUCHI_ROTATED_AERIAL_BOUNDS.minZ &&
    maxZ <= MARUNOUCHI_ROTATED_AERIAL_BOUNDS.maxZ
  );
}

/**
 * ライブ GSI 空中写真タイル (`zoom=16`) の地形追従ジオメトリを生成する。
 * How: 渋谷盆地と重なるタイルは `ShibuyaTerrainMesh` (8m 間隔) と同等の 64 分割メッシュ
 * (`~7.8m` 間隔) とし、丸の内回転座標系内は `-0.14m` へ退避させて侵入を防ぐ。
 * Why not 12 分割 (41.7m 間隔) にしないか: 渋谷東端の凹状コサインテーパー (`x ∈ [-500, -395]`) を
 * 粗い弦で跨ぐと、国道 246 号等の路面・車両より約 0.9m 上へ空中写真メッシュが突き抜けるため。
 */
export function buildLiveAerialTileGeometry(bounds: {
  minX: number;
  maxX: number;
  minZ: number;
  maxZ: number;
}): { geometry: THREE.PlaneGeometry; overlapsShibuya: boolean; cx: number; cz: number } {
  const w = Math.max(10, bounds.maxX - bounds.minX);
  const d = Math.max(10, bounds.maxZ - bounds.minZ);
  const cx = (bounds.minX + bounds.maxX) * 0.5;
  const cz = (bounds.minZ + bounds.maxZ) * 0.5;

  const overlapsShibuya =
    bounds.maxX >= SHIBUYA_TERRAIN_BOUNDS.xMin &&
    bounds.minX <= SHIBUYA_TERRAIN_BOUNDS.xMax &&
    bounds.maxZ >= SHIBUYA_TERRAIN_BOUNDS.zMin &&
    bounds.minZ <= SHIBUYA_TERRAIN_BOUNDS.zMax;
  const segs = overlapsShibuya ? 64 : 1;
  const geometry = new THREE.PlaneGeometry(w, d, segs, segs);
  geometry.rotateX(-Math.PI / 2);

  if (overlapsShibuya) {
    const pos = geometry.attributes.position;
    for (let i = 0; i < pos.count; i++) {
      const wx = pos.getX(i) + cx;
      const wz = pos.getZ(i) + cz;
      const isInsideMarunouchi =
        wx >= MARUNOUCHI_ROTATED_AERIAL_BOUNDS.minX &&
        wx <= MARUNOUCHI_ROTATED_AERIAL_BOUNDS.maxX &&
        wz >= MARUNOUCHI_ROTATED_AERIAL_BOUNDS.minZ &&
        wz <= MARUNOUCHI_ROTATED_AERIAL_BOUNDS.maxZ;
      const isInsideShibuya =
        wx >= SHIBUYA_TERRAIN_BOUNDS.xMin &&
        wx <= SHIBUYA_TERRAIN_BOUNDS.xMax &&
        wz >= SHIBUYA_TERRAIN_BOUNDS.zMin &&
        wz <= SHIBUYA_TERRAIN_BOUNDS.zMax;
      if (isInsideMarunouchi) {
        pos.setY(i, -0.14);
      } else if (isInsideShibuya) {
        const y = sampleShibuyaTerrainY(wx, wz) + computeShibuyaVisualTerrainOffset(wx, wz) + 0.015;
        pos.setY(i, y);
      } else {
        pos.setY(i, -0.005);
      }
    }
    geometry.computeVertexNormals();
  }

  return { geometry, overlapsShibuya, cx, cz };
}
import { getUrbanOpenData } from "../openData/urbanOpenData";
import type { GraphicsQuality } from "../types";

export interface GsiAerialGroundOptions {
  readonly quality?: GraphicsQuality;
  readonly enableLiveTiles?: boolean;
}

interface LiveAerialTileEntry {
  readonly key: string;
  readonly mesh: THREE.Mesh;
  readonly texture: THREE.Texture;
  lastUsedMs: number;
}

function wgs84ToTileIndex(lat: number, lon: number, zoom: number): { tx: number; ty: number } {
  const n = 2 ** zoom;
  const tx = Math.floor(((lon + 180.0) / 360.0) * n);
  const latRad = (lat * Math.PI) / 180.0;
  const ty = Math.floor(((1.0 - Math.asinh(Math.tan(latRad)) / Math.PI) / 2.0) * n);
  return { tx, ty };
}

function tileIndexToWgs84Bounds(
  tx: number,
  ty: number,
  zoom: number,
): { north: number; south: number; west: number; east: number } {
  const n = 2 ** zoom;
  const west = (tx / n) * 360.0 - 180.0;
  const east = ((tx + 1) / n) * 360.0 - 180.0;
  const northRad = Math.atan(Math.sinh(Math.PI * (1.0 - (2.0 * ty) / n)));
  const southRad = Math.atan(Math.sinh(Math.PI * (1.0 - (2.0 * (ty + 1)) / n)));
  return {
    north: (northRad * 180.0) / Math.PI,
    south: (southRad * 180.0) / Math.PI,
    west,
    east,
  };
}

/**
 * 国土地理院 (GSI) 全国最新空中写真 (`seamlessphoto`) を都市地面へ重畳する二段ハイブリッドシステム。
 *
 * - Layer 1 (オフライン保証): 事前合成済みの `tokyo_aerial_base.jpg`（大東京全域）および
 *   `marunouchi_aerial_base.jpg`（東京駅丸の内回転座標系）を即時適用。
 * - Layer 2 (オンライン高精細): カメラ近傍 3×3 枚の GSI `seamlessphoto` zoom=16 タイルを
 *   非同期ストリーミングし、公園・線路敷・建物間・遠景の地表をフォトリアルに補完する。
 *
 * Why polygonOffset (factor=4, units=4) を設定するか:
 * 道路アスファルト・歩道・横断歩道・水面メッシュより常に背面へ描画させ、走行面の Z-fighting を防ぐため。
 */
export class GsiAerialGroundSystem {
  public readonly group = new THREE.Group();

  private quality: GraphicsQuality;
  private readonly enableLiveTiles: boolean;
  private readonly baseTextures: THREE.Texture[] = [];
  private readonly baseMaterials: THREE.MeshStandardMaterial[] = [];
  private readonly baseGeometries: THREE.BufferGeometry[] = [];
  private readonly liveTiles = new Map<string, LiveAerialTileEntry>();
  private readonly loadingKeys = new Set<string>();
  private readonly failedKeys = new Set<string>();
  private readonly textureLoader = new THREE.TextureLoader();
  private lastScanMs = 0;
  private disposed = false;

  constructor(options: GsiAerialGroundOptions = {}) {
    this.group.name = "GsiAerialGroundSystem";
    this.quality = options.quality ?? "high";
    const isBrowser =
      typeof window !== "undefined" &&
      typeof Image !== "undefined" &&
      !(typeof navigator !== "undefined" && navigator.onLine === false);
    this.enableLiveTiles = options.enableLiveTiles ?? isBrowser;
    this.textureLoader.setCrossOrigin("anonymous");
    this.buildBaseOverlays();
  }

  private buildBaseOverlays(): void {
    const isBrowser = typeof window !== "undefined" && typeof Image !== "undefined";
    const mosaics = getUrbanOpenData().aerialMosaics;

    // 1. 大東京全域 空中写真オーバーレイ（渋谷盆地と丸の内コアの外周・遠景をシームレス被覆）
    const gb = mosaics.global.bounds;
    const gWidth = gb.maxX - gb.minX;
    const gDepth = gb.maxZ - gb.minZ;
    const globalGeo = new THREE.PlaneGeometry(gWidth, gDepth, 96, 64);
    globalGeo.rotateX(-Math.PI / 2);
    const gPos = globalGeo.attributes.position;
    const gCx = (gb.minX + gb.maxX) * 0.5;
    const gCz = (gb.minZ + gb.maxZ) * 0.5;
    for (let i = 0; i < gPos.count; i++) {
      const wx = gPos.getX(i) + gCx;
      const wz = gPos.getZ(i) + gCz;
      const isInShibuyaBasin =
        wx >= SHIBUYA_TERRAIN_BOUNDS.xMin &&
        wx <= SHIBUYA_TERRAIN_BOUNDS.xMax &&
        wz >= SHIBUYA_TERRAIN_BOUNDS.zMin &&
        wz <= SHIBUYA_TERRAIN_BOUNDS.zMax;
      const isInMarunouchi =
        wx >= MARUNOUCHI_ROTATED_AERIAL_BOUNDS.minX &&
        wx <= MARUNOUCHI_ROTATED_AERIAL_BOUNDS.maxX &&
        wz >= MARUNOUCHI_ROTATED_AERIAL_BOUNDS.minZ &&
        wz <= MARUNOUCHI_ROTATED_AERIAL_BOUNDS.maxZ;
      // 渋谷盆地と丸の内コアは専用メッシュへ譲るためわずかに沈める
      const y = isInShibuyaBasin ? -0.62 : isInMarunouchi ? -0.09 : -0.008;
      gPos.setY(i, y);
    }
    globalGeo.computeVertexNormals();

    const globalMat = new THREE.MeshStandardMaterial({
      color: 0xbcc2ca,
      roughness: 0.98,
      metalness: 0.0,
      envMapIntensity: 0.3,
      polygonOffset: true,
      polygonOffsetFactor: 4,
      polygonOffsetUnits: 4,
    });
    if (isBrowser) {
      const tex = this.textureLoader.load(assetManager.resolveAssetUrl(mosaics.global.texturePath));
      tex.colorSpace = THREE.SRGBColorSpace;
      tex.anisotropy = 16;
      globalMat.map = tex;
      this.baseTextures.push(tex);
    }
    const globalMesh = new THREE.Mesh(globalGeo, globalMat);
    globalMesh.name = "GsiAerialGreaterTokyoBase";
    globalMesh.position.set(gCx, 0, gCz);
    globalMesh.receiveShadow = true;
    globalMesh.userData.isRoadInfrastructure = true;
    this.group.add(globalMesh);
    this.baseGeometries.push(globalGeo);
    this.baseMaterials.push(globalMat);

    // 2. 東京駅丸の内（回転座標系）専用 空中写真オーバーレイ（渋谷盆地 x <= -392 をクリップ）
    const mb = mosaics.marunouchi.bounds;
    const effMinX = Math.max(mb.minX, MARUNOUCHI_ROTATED_AERIAL_BOUNDS.minX);
    const fullWidth = mb.maxX - mb.minX;
    const mWidth = Math.max(1, mb.maxX - effMinX);
    const mDepth = mb.maxZ - mb.minZ;
    const maruGeo = new THREE.PlaneGeometry(mWidth, mDepth, 1, 1);
    maruGeo.rotateX(-Math.PI / 2);
    const uMin = (effMinX - mb.minX) / fullWidth;
    const maruUv = maruGeo.getAttribute("uv");
    for (let i = 0; i < maruUv.count; i++) {
      maruUv.setX(i, uMin + maruUv.getX(i) * (1 - uMin));
    }
    const maruMat = new THREE.MeshStandardMaterial({
      color: 0xbec4cc,
      roughness: 0.98,
      metalness: 0.0,
      envMapIntensity: 0.3,
      polygonOffset: true,
      polygonOffsetFactor: 4,
      polygonOffsetUnits: 4,
    });
    if (isBrowser) {
      const mTex = this.textureLoader.load(
        assetManager.resolveAssetUrl(mosaics.marunouchi.texturePath),
      );
      mTex.colorSpace = THREE.SRGBColorSpace;
      mTex.anisotropy = 16;
      maruMat.map = mTex;
      this.baseTextures.push(mTex);
    }
    const maruMesh = new THREE.Mesh(maruGeo, maruMat);
    maruMesh.name = "GsiAerialMarunouchiBase";
    maruMesh.position.set((effMinX + mb.maxX) * 0.5, -0.006, (mb.minZ + mb.maxZ) * 0.5);
    maruMesh.receiveShadow = true;
    maruMesh.userData.isRoadInfrastructure = true;
    this.group.add(maruMesh);
    this.baseGeometries.push(maruGeo);
    this.baseMaterials.push(maruMat);
  }

  /**
   * 既存の `ShibuyaTerrainMesh` に大東京モザイク空中写真の厳密な UV を割り当ててテクスチャ適用する。
   * Why not 別メッシュを重ねないか: 渋谷盆地は 8m 解像度 DEM5A 起伏斜面のため、既存地形メッシュ自体へ
   * UV 投影する方が斜面密着度が 100% 一致し、Z-fighting も完全に防止できるため。
   */
  public applyAerialTextureToShibuyaTerrain(shibuyaTerrainMesh: THREE.Mesh): void {
    const geo = shibuyaTerrainMesh.geometry;
    const pos = geo.getAttribute("position");
    if (!pos) {
      return;
    }
    const gb = getUrbanOpenData().aerialMosaics.global.bounds;
    const spanX = gb.maxX - gb.minX;
    const spanZ = gb.maxZ - gb.minZ;
    const uvs = new Float32Array(pos.count * 2);
    for (let i = 0; i < pos.count; i++) {
      const wx = pos.getX(i);
      const wz = pos.getZ(i);
      uvs[i * 2] = Math.max(0, Math.min(1, (wx - gb.minX) / spanX));
      // PlaneGeometry(-PI/2) の v=1 が zMin、v=0 が zMax に対応
      uvs[i * 2 + 1] = Math.max(0, Math.min(1, 1.0 - (wz - gb.minZ) / spanZ));
    }
    geo.setAttribute("uv", new THREE.BufferAttribute(uvs, 2));

    const mat = shibuyaTerrainMesh.material as THREE.MeshStandardMaterial;
    const hasBaseTex = this.baseTextures.length > 0;
    if (mat && hasBaseTex) {
      mat.map = this.baseTextures[0];
      mat.color = new THREE.Color(0xc2c5c8);
      mat.needsUpdate = true;
    }
  }

  public setGraphicsQuality(quality: GraphicsQuality): void {
    this.quality = quality;
    this.enforceTileBudget();
  }

  /**
   * カメラ近傍の GSI `seamlessphoto` zoom=16 高精細タイルを動的に重畳する（グローバル座標系エリア対象）。
   */
  public update(playerX: number, playerZ: number): void {
    if (this.disposed || !this.enableLiveTiles || this.quality === "low") {
      return;
    }
    // 東京駅丸の内回転座標系コアは専用モザイク (`marunouchi_aerial_base.jpg`, zoom=15) がカバーするため除外
    const isInMarunouchiRotated =
      playerX >= -390 && playerX <= 860 && playerZ >= -920 && playerZ <= 920;
    if (isInMarunouchiRotated) {
      return;
    }

    const nowMs = typeof performance !== "undefined" ? performance.now() : Date.now();
    if (nowMs - this.lastScanMs < 750) {
      return;
    }
    this.lastScanMs = nowMs;

    const zoom = 16;
    const wgs = localToWgs84(playerX, playerZ);
    const center = wgs84ToTileIndex(wgs.lat, wgs.lon, zoom);
    const radius = this.quality === "high" ? 1 : 0;

    for (let dy = -radius; dy <= radius; dy++) {
      for (let dx = -radius; dx <= radius; dx++) {
        const tx = center.tx + dx;
        const ty = center.ty + dy;
        const key = `${zoom}/${tx}/${ty}`;
        const existing = this.liveTiles.get(key);
        if (existing) {
          existing.lastUsedMs = nowMs;
          existing.mesh.visible = true;
          continue;
        }
        if (this.loadingKeys.has(key) || this.failedKeys.has(key)) {
          continue;
        }
        this.loadLiveTile(zoom, tx, ty, key, nowMs);
      }
    }
    this.enforceTileBudget();
  }

  private loadLiveTile(zoom: number, tx: number, ty: number, key: string, nowMs: number): void {
    const bounds = tileIndexToWgs84Bounds(tx, ty, zoom);
    const nw = wgs84ToLocal(bounds.north, bounds.west);
    const se = wgs84ToLocal(bounds.south, bounds.east);
    const tileBounds = {
      minX: Math.min(nw.x, se.x),
      maxX: Math.max(nw.x, se.x),
      minZ: Math.min(nw.z, se.z),
      maxZ: Math.max(nw.z, se.z),
    };
    const isCoveredByMarunouchi = isTileEntirelyInMarunouchiRotated(
      tileBounds.minX,
      tileBounds.maxX,
      tileBounds.minZ,
      tileBounds.maxZ,
    );
    if (isCoveredByMarunouchi) {
      return;
    }

    this.loadingKeys.add(key);
    const url = `https://cyberjapandata.gsi.go.jp/xyz/seamlessphoto/${zoom}/${tx}/${ty}.jpg`;
    this.textureLoader.load(
      url,
      (texture) => {
        this.loadingKeys.delete(key);
        if (this.disposed) {
          texture.dispose();
          return;
        }
        texture.colorSpace = THREE.SRGBColorSpace;
        texture.anisotropy = 16;
        texture.wrapS = THREE.ClampToEdgeWrapping;
        texture.wrapT = THREE.ClampToEdgeWrapping;

        const { geometry: geo, overlapsShibuya, cx, cz } = buildLiveAerialTileGeometry(tileBounds);

        const mat = new THREE.MeshStandardMaterial({
          map: texture,
          color: 0xc2c7ce,
          roughness: 0.98,
          metalness: 0.0,
          envMapIntensity: 0.3,
          polygonOffset: true,
          polygonOffsetFactor: 2.5,
          polygonOffsetUnits: 2.5,
        });
        const mesh = new THREE.Mesh(geo, mat);
        mesh.name = `GsiAerialLiveTile_${zoom}_${tx}_${ty}`;
        mesh.position.set(cx, overlapsShibuya ? 0 : -0.005, cz);
        mesh.receiveShadow = true;
        mesh.userData.isRoadInfrastructure = true;
        this.group.add(mesh);

        this.liveTiles.set(key, { key, mesh, texture, lastUsedMs: nowMs });
        this.enforceTileBudget();
      },
      undefined,
      () => {
        this.loadingKeys.delete(key);
        this.failedKeys.add(key);
      },
    );
  }

  private enforceTileBudget(): void {
    const maxLive = this.quality === "high" ? 16 : this.quality === "medium" ? 9 : 0;
    if (this.liveTiles.size <= maxLive) {
      return;
    }
    const sorted = Array.from(this.liveTiles.values()).sort((a, b) => a.lastUsedMs - b.lastUsedMs);
    const excess = sorted.length - maxLive;
    for (let i = 0; i < excess; i++) {
      const victim = sorted[i];
      this.group.remove(victim.mesh);
      victim.mesh.geometry.dispose();
      (victim.mesh.material as THREE.Material).dispose();
      victim.texture.dispose();
      this.liveTiles.delete(victim.key);
    }
  }

  public getLoadedLiveTileCount(): number {
    return this.liveTiles.size;
  }

  public dispose(): void {
    this.disposed = true;
    for (const entry of this.liveTiles.values()) {
      this.group.remove(entry.mesh);
      entry.mesh.geometry.dispose();
      (entry.mesh.material as THREE.Material).dispose();
      entry.texture.dispose();
    }
    this.liveTiles.clear();
    for (let i = 0; i < this.baseGeometries.length; i++) {
      this.baseGeometries[i].dispose();
    }
    for (let i = 0; i < this.baseMaterials.length; i++) {
      this.baseMaterials[i].dispose();
    }
    for (let i = 0; i < this.baseTextures.length; i++) {
      this.baseTextures[i].dispose();
    }
    this.baseGeometries.length = 0;
    this.baseMaterials.length = 0;
    this.baseTextures.length = 0;
  }
}
