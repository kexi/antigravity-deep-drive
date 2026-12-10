import * as THREE from "three";
import { assetManager } from "../assets/assetManager";
import { createGltfLoader } from "../assets/gltfLoaderFactory";
import { logger } from "../core/logger";
import { sampleShibuyaTerrainY } from "../openData/gsiPlateauLoader";
import {
  getUrbanOpenData,
  type UrbanPoiRecord,
  type UrbanStreetTreeRecord,
} from "../openData/urbanOpenData";
import type { GraphicsQuality } from "../types";

export interface UrbanStreetscapeOptions {
  /** 車道・交差点内部にプロップが侵入しないか判定するコールバック（true なら配置スキップ） */
  readonly isBlockedByRoad?: (x: number, z: number, clearanceM: number) => boolean;
  /** 任意座標の地表 Y 座標（m）を返すコールバック */
  readonly sampleGroundY?: (x: number, z: number) => number;
  /** テスト環境など GLB 非同期読込を抑止したい場合 true */
  readonly deferGlbLoads?: boolean;
  readonly quality?: GraphicsQuality;
}

export interface UrbanStreetscapeStats {
  readonly poiSignCount: number;
  readonly streetTreeCount: number;
  readonly utilityPoleCount: number;
  readonly overheadWireSegments: number;
  readonly vendingMachineCount: number;
  readonly acUnitCount: number;
  readonly parkZoneCount: number;
}

interface EmissiveMatEntry {
  readonly material: THREE.MeshStandardMaterial;
  readonly dayIntensity: number;
  readonly nightIntensity: number;
}

const POI_CATEGORY_TO_TILE_INDEX: Readonly<Record<UrbanPoiRecord["category"], number>> = {
  convenience: 0,
  cafe: 1,
  dining: 2,
  drugstore: 3,
  retail: 4,
  bank: 5,
  hotel: 6,
  koban: 7,
  subway: 8,
  parking: 9,
};

const POI_SIGN_ATLAS_DEFS: ReadonlyArray<{
  readonly bg: string;
  readonly accent: string;
  readonly fg: string;
  readonly lines: readonly [string, string, string];
}> = [
  { bg: "#f8fafc", accent: "#f97316", fg: "#0f172a", lines: ["24H", "コンビニ", "STORE"] },
  { bg: "#451a03", accent: "#d97706", fg: "#fef3c7", lines: ["CAFE", "珈琲", "COFFEE"] },
  { bg: "#991b1b", accent: "#facc15", fg: "#ffffff", lines: ["名代", "らーめん", "酒処"] },
  { bg: "#1d4ed8", accent: "#fde047", fg: "#ffffff", lines: ["くすり", "ドラッグ", "DRUG"] },
  { bg: "#1e293b", accent: "#f43f5e", fg: "#f8fafc", lines: ["SHOP", "ファッション", "B1-5F"] },
  { bg: "#1e3a8a", accent: "#38bdf8", fg: "#ffffff", lines: ["ATM", "銀行", "BANK"] },
  { bg: "#312e81", accent: "#c4b5fd", fg: "#f8fafc", lines: ["HOTEL", "ホテル", "フロント"] },
  { bg: "#7f1d1d", accent: "#ef4444", fg: "#ffffff", lines: ["交番", "POLICE", "KOBAN"] },
  { bg: "#0f766e", accent: "#2dd4bf", fg: "#ffffff", lines: ["地下鉄", "駅出口", "METRO"] },
  { bg: "#0369a1", accent: "#facc15", fg: "#ffffff", lines: ["P 24h", "空車", "時間貸"] },
];

function createVerticalSignAtlasTexture(): THREE.CanvasTexture | null {
  const isBrowser = typeof document !== "undefined";
  if (!isBrowser) {
    return null;
  }
  const cols = 5;
  const rows = 2;
  const cellW = 128;
  const cellH = 384;
  const canvas = document.createElement("canvas");
  canvas.width = cols * cellW;
  canvas.height = rows * cellH;
  const ctx = canvas.getContext("2d");
  if (!ctx) {
    return null;
  }

  for (let i = 0; i < POI_SIGN_ATLAS_DEFS.length; i++) {
    const def = POI_SIGN_ATLAS_DEFS[i];
    const col = i % cols;
    const row = Math.floor(i / cols);
    const ox = col * cellW;
    const oy = row * cellH;

    // ベース発光面
    ctx.fillStyle = def.bg;
    ctx.fillRect(ox, oy, cellW, cellH);

    // 上下アクセント帯＆外枠
    ctx.fillStyle = def.accent;
    ctx.fillRect(ox, oy, cellW, 44);
    ctx.fillRect(ox, oy + cellH - 36, cellW, 36);
    ctx.strokeStyle = "#0f172a";
    ctx.lineWidth = 6;
    ctx.strokeRect(ox + 3, oy + 3, cellW - 6, cellH - 6);

    // 縦書き風レイアウト（3段テキスト）
    ctx.fillStyle = def.fg;
    ctx.textAlign = "center";
    ctx.textBaseline = "middle";

    ctx.font = "bold 28px 'Hiragino Sans', 'Noto Sans JP', sans-serif";
    ctx.fillText(def.lines[0], ox + cellW * 0.5, oy + 96);

    ctx.font = "bold 30px 'Hiragino Sans', 'Noto Sans JP', sans-serif";
    ctx.fillText(def.lines[1], ox + cellW * 0.5, oy + 196);

    ctx.font = "bold 22px 'Hiragino Sans', 'Noto Sans JP', sans-serif";
    ctx.fillStyle = def.accent;
    ctx.fillText(def.lines[2], ox + cellW * 0.5, oy + 292);
  }

  const tex = new THREE.CanvasTexture(canvas);
  tex.colorSpace = THREE.SRGBColorSpace;
  tex.anisotropy = 4;
  tex.needsUpdate = true;
  return tex;
}

function deterministicHash(x: number, z: number): number {
  const s = Math.sin(x * 12.9898 + z * 78.233) * 43758.5453;
  return s - Math.floor(s);
}

interface MeshTemplatePart {
  readonly geometry: THREE.BufferGeometry;
  readonly material: THREE.Material;
  readonly localMatrix: THREE.Matrix4;
  readonly isEmissive: boolean;
}

function extractTemplateParts(root: THREE.Object3D): MeshTemplatePart[] {
  root.updateMatrixWorld(true);
  const rootInv = new THREE.Matrix4().copy(root.matrixWorld).invert();
  const parts: MeshTemplatePart[] = [];
  root.traverse((child) => {
    const mesh = child as THREE.Mesh;
    if (!mesh.isMesh) {
      return;
    }
    const localMatrix = new THREE.Matrix4().multiplyMatrices(rootInv, mesh.matrixWorld);
    const mat = Array.isArray(mesh.material) ? mesh.material[0] : mesh.material;
    const stdMat = mat as THREE.MeshStandardMaterial;
    const isEmissive = Boolean(
      stdMat?.name?.includes("Glow") ||
      stdMat?.name?.includes("Display") ||
      (stdMat?.emissive && stdMat.emissive.getHex() > 0),
    );
    parts.push({
      geometry: mesh.geometry.clone(),
      material: mat.clone(),
      localMatrix,
      isEmissive,
    });
  });
  return parts;
}

/**
 * 大東京オープンデータ駆動・日本の街並みディテール自動生成システム (`UrbanStreetscapeSystem`)。
 *
 * 1. 実在 OSM 店舗 POI 連動の縦型突き出し電飾袖看板（業種別日本語 CanvasTexture アトラス＋夜間発光）
 * 2. 東京都建設局「都道の街路樹」実測 CSV (1,680本) 連動の多樹種街路樹（ケヤキ・サクラ・イチョウ）
 * 3. 無電柱化 vs 非無電柱化エリア（三軒茶屋・押上/墨田・裏通り）に応じた電柱＋カテナリー架空電線
 * 4. 沿道の日本の自動販売機（夜間ディスプレイ発光）・エアコン室外機
 * 5. 実在 OSM 公園・緑地ポリゴン（代々木公園・新宿中央公園・隅田公園・お台場海浜公園等）
 */
export class UrbanStreetscapeSystem {
  public readonly group = new THREE.Group();

  private readonly isBlockedByRoad: (x: number, z: number, clearanceM: number) => boolean;
  private readonly sampleGroundY: (x: number, z: number) => number;
  private readonly deferGlbLoads: boolean;
  private quality: GraphicsQuality;

  private readonly ownedGeometries: THREE.BufferGeometry[] = [];
  private readonly ownedMaterials: THREE.Material[] = [];
  private readonly ownedTextures: THREE.Texture[] = [];
  private readonly emissiveEntries: EmissiveMatEntry[] = [];
  private readonly glbSubGroups: THREE.Group[] = [];

  private polePlacementCoords: Array<{ x: number; y: number; z: number; yaw: number }> = [];
  private vendingPlacementCoords: Array<{ x: number; y: number; z: number; yaw: number }> = [];
  private acPlacementCoords: Array<{ x: number; y: number; z: number; yaw: number }> = [];
  private zelkovaPlacements: Array<{
    x: number;
    y: number;
    z: number;
    scaleH: number;
    scaleW: number;
    yaw: number;
  }> = [];
  private sakuraPlacements: Array<{
    x: number;
    y: number;
    z: number;
    scaleH: number;
    scaleW: number;
    yaw: number;
  }> = [];
  private ginkgoPlacements: Array<{
    x: number;
    y: number;
    z: number;
    scaleH: number;
    scaleW: number;
    yaw: number;
  }> = [];

  private stats: UrbanStreetscapeStats = {
    poiSignCount: 0,
    streetTreeCount: 0,
    utilityPoleCount: 0,
    overheadWireSegments: 0,
    vendingMachineCount: 0,
    acUnitCount: 0,
    parkZoneCount: 0,
  };
  private nightFactor = 0.0;
  private builtFromBundle = false;
  private disposed = false;

  constructor(options: UrbanStreetscapeOptions = {}) {
    this.group.name = "UrbanStreetscapeSystem";
    this.isBlockedByRoad = options.isBlockedByRoad ?? (() => false);
    this.sampleGroundY = options.sampleGroundY ?? ((x, z) => sampleShibuyaTerrainY(x, z));
    this.deferGlbLoads = options.deferGlbLoads ?? false;
    this.quality = options.quality ?? "high";
  }

  public getStats(): UrbanStreetscapeStats {
    return this.stats;
  }

  public setGraphicsQuality(quality: GraphicsQuality): void {
    this.quality = quality;
    this.group.visible = true;
    for (let i = 0; i < this.glbSubGroups.length; i++) {
      const sub = this.glbSubGroups[i];
      if (sub.userData.isOptionalDetail) {
        sub.visible = quality !== "low";
      }
    }
  }

  public setNightFactor(nightFactor: number): void {
    this.nightFactor = Math.max(0, Math.min(1, nightFactor));
    for (let i = 0; i < this.emissiveEntries.length; i++) {
      const entry = this.emissiveEntries[i];
      entry.material.emissiveIntensity = THREE.MathUtils.lerp(
        entry.dayIntensity,
        entry.nightIntensity,
        this.nightFactor,
      );
    }
  }

  /**
   * ロード済み `tokyo_urban_opendata.json` をもとに全街並みレイヤーを構築する。
   * 既に構築済みの場合は既存ジオメトリをクリーンに破棄して再構築する。
   */
  public buildFromOpenData(): void {
    if (this.disposed) {
      return;
    }
    if (this.builtFromBundle) {
      this.clearBuiltObjects();
    }
    this.builtFromBundle = true;

    const data = getUrbanOpenData();
    const poiCount = this.buildPoiVerticalSigns(data.pois);
    const parkCount = this.buildParkZones(data.parks);
    const treeCount = this.prepareStreetTreePlacements(data.streetTrees);
    const { poleCount, wireCount, vmCount, acCount } = this.prepareUtilityAndStreetProps();

    this.stats = {
      poiSignCount: poiCount,
      streetTreeCount: treeCount,
      utilityPoleCount: poleCount,
      overheadWireSegments: wireCount,
      vendingMachineCount: vmCount,
      acUnitCount: acCount,
      parkZoneCount: parkCount,
    };

    if (!this.deferGlbLoads) {
      void this.loadBlenderStreetscapeGlbs();
    }

    logger.info(
      "streetscape",
      "urban_streetscape_built",
      "実測オープンデータ駆動の街並みディテールを構築",
      {
        ...this.stats,
      },
    );
  }

  /**
   * 実在 OSM POI から業種別・縦型突き出し電飾袖看板をカテゴリ別 InstancedMesh で生成する。
   */
  private buildPoiVerticalSigns(pois: ReadonlyArray<UrbanPoiRecord>): number {
    if (pois.length === 0) {
      return 0;
    }

    const atlasTex = createVerticalSignAtlasTexture();
    if (atlasTex) {
      this.ownedTextures.push(atlasTex);
    }

    const bracketMat = new THREE.MeshStandardMaterial({
      color: 0x262c36,
      roughness: 0.45,
      metalness: 0.72,
    });
    this.ownedMaterials.push(bracketMat);

    // 10 カテゴリ別に UV オフセットした 10 種の看板ジオメトリを作り、各カテゴリ InstancedMesh 1 ドローコールに集約
    const byCategory = new Map<
      number,
      Array<{ x: number; y: number; z: number; yaw: number; scaleY: number }>
    >();
    const allBrackets: Array<{ x: number; y: number; z: number; yaw: number }> = [];

    for (let i = 0; i < pois.length; i++) {
      const poi = pois[i];
      if (this.isBlockedByRoad(poi.x, poi.z, 2.2)) {
        continue;
      }
      const tileIdx = POI_CATEGORY_TO_TILE_INDEX[poi.category] ?? 4;
      const hRand = deterministicHash(poi.x, poi.z);
      const groundY = this.sampleGroundY(poi.x, poi.z);
      const mountY = groundY + 4.4 + hRand * 3.8;
      const yaw = Math.floor(hRand * 4) * (Math.PI * 0.5);
      const scaleY = 0.88 + hRand * 0.42;

      let list = byCategory.get(tileIdx);
      if (!list) {
        list = [];
        byCategory.set(tileIdx, list);
      }
      list.push({ x: poi.x, y: mountY, z: poi.z, yaw, scaleY });
      allBrackets.push({ x: poi.x, y: mountY, z: poi.z, yaw });
    }

    if (allBrackets.length === 0) {
      return 0;
    }

    const dummy = new THREE.Object3D();
    const cols = 5;
    const rows = 2;

    for (const [tileIdx, items] of byCategory.entries()) {
      const boxGeo = new THREE.BoxGeometry(0.22, 3.1, 0.82);
      const uvAttr = boxGeo.attributes.uv;
      const col = tileIdx % cols;
      const row = Math.floor(tileIdx / cols);
      const u0 = col / cols;
      const u1 = (col + 1) / cols;
      // Canvas 上端 row=0 は Three.js UV の v ∈ [0.5, 1.0]
      const v1 = 1.0 - row / rows;
      const v0 = 1.0 - (row + 1) / rows;
      for (let k = 0; k < uvAttr.count; k++) {
        const u = uvAttr.getX(k);
        const v = uvAttr.getY(k);
        uvAttr.setXY(k, u0 + u * (u1 - u0), v0 + v * (v1 - v0));
      }
      uvAttr.needsUpdate = true;
      this.ownedGeometries.push(boxGeo);

      const def = POI_SIGN_ATLAS_DEFS[tileIdx] ?? POI_SIGN_ATLAS_DEFS[4];
      const signMat = new THREE.MeshStandardMaterial({
        color: atlasTex ? 0xffffff : new THREE.Color(def.bg),
        ...(atlasTex ? { map: atlasTex, emissiveMap: atlasTex } : {}),
        emissive: atlasTex ? new THREE.Color(0xfff5e4) : new THREE.Color(def.accent),
        emissiveIntensity: THREE.MathUtils.lerp(0.14, 1.38, this.nightFactor),
        roughness: 0.24,
        metalness: 0.14,
      });
      this.ownedMaterials.push(signMat);
      this.emissiveEntries.push({
        material: signMat,
        dayIntensity: 0.14,
        nightIntensity: 1.38,
      });

      const inst = new THREE.InstancedMesh(boxGeo, signMat, items.length);
      inst.name = `UrbanPoiVerticalSigns_Cat${tileIdx}`;
      inst.castShadow = false;
      inst.receiveShadow = false;
      for (let idx = 0; idx < items.length; idx++) {
        const it = items[idx];
        dummy.position.set(it.x, it.y, it.z);
        dummy.rotation.set(0, it.yaw, 0);
        dummy.scale.set(1, it.scaleY, 1);
        dummy.updateMatrix();
        inst.setMatrixAt(idx, dummy.matrix);
      }
      inst.instanceMatrix.needsUpdate = true;
      this.group.add(inst);
    }

    // 看板支持鋼製ブラケット（上下 2 本まとめて 1 ジオメトリ）
    const bracketGeo = new THREE.BoxGeometry(0.12, 0.12, 1.08);
    this.ownedGeometries.push(bracketGeo);
    const bracketInst = new THREE.InstancedMesh(bracketGeo, bracketMat, allBrackets.length);
    bracketInst.name = "UrbanPoiSignBrackets";
    for (let i = 0; i < allBrackets.length; i++) {
      const b = allBrackets[i];
      dummy.position.set(b.x, b.y + 1.15, b.z);
      dummy.rotation.set(0, b.yaw, 0);
      dummy.scale.set(1, 1, 1);
      dummy.updateMatrix();
      bracketInst.setMatrixAt(i, dummy.matrix);
    }
    bracketInst.instanceMatrix.needsUpdate = true;
    this.group.add(bracketInst);

    return allBrackets.length;
  }

  /**
   * 実在 OSM 公園・緑地ポリゴンへ芝生パッチを安全配置する（道路上は回避）。
   */
  private buildParkZones(
    parks: ReadonlyArray<{
      area: string;
      name: string;
      kind: "park" | "forest";
      x: number;
      z: number;
      w: number;
      d: number;
    }>,
  ): number {
    if (parks.length === 0) {
      return 0;
    }
    const validParks = parks.filter((p) => !this.isBlockedByRoad(p.x, p.z, 4.0));
    if (validParks.length === 0) {
      return 0;
    }

    const parkGeo = new THREE.PlaneGeometry(1, 1);
    parkGeo.rotateX(-Math.PI / 2);
    this.ownedGeometries.push(parkGeo);

    const parkMat = new THREE.MeshStandardMaterial({
      color: 0x3b5f32,
      roughness: 0.94,
      metalness: 0.02,
      polygonOffset: true,
      polygonOffsetFactor: 2.5,
      polygonOffsetUnits: 2.5,
    });
    this.ownedMaterials.push(parkMat);

    const inst = new THREE.InstancedMesh(parkGeo, parkMat, validParks.length);
    inst.name = "UrbanOsmParkLawns";
    inst.receiveShadow = true;

    const dummy = new THREE.Object3D();
    const parkColor = new THREE.Color();
    for (let i = 0; i < validParks.length; i++) {
      const p = validParks[i];
      const gy = this.sampleGroundY(p.x, p.z);
      dummy.position.set(p.x, gy - 0.02, p.z);
      dummy.rotation.set(0, 0, 0);
      dummy.scale.set(Math.min(p.w * 0.72, 220), 1, Math.min(p.d * 0.72, 220));
      dummy.updateMatrix();
      inst.setMatrixAt(i, dummy.matrix);
      parkColor.setHex(p.kind === "forest" ? 0x264b24 : 0x456e38);
      inst.setColorAt(i, parkColor);
    }
    inst.instanceMatrix.needsUpdate = true;
    if (inst.instanceColor) {
      inst.instanceColor.needsUpdate = true;
    }
    this.group.add(inst);
    return validParks.length;
  }

  /**
   * 東京都建設局「都道の街路樹」実測データから樹種別配置リストを準備する（道路侵入ゼロ検証付き）。
   */
  private prepareStreetTreePlacements(trees: ReadonlyArray<UrbanStreetTreeRecord>): number {
    this.zelkovaPlacements = [];
    this.sakuraPlacements = [];
    this.ginkgoPlacements = [];

    for (let i = 0; i < trees.length; i++) {
      const t = trees[i];
      // 車道・歩道走行空間へ絶対に食い込まない 2.6m クリアランス監査
      if (this.isBlockedByRoad(t.x, t.z, 2.6)) {
        continue;
      }
      const gy = this.sampleGroundY(t.x, t.z);
      const yaw = deterministicHash(t.x, t.z) * Math.PI * 2.0;

      if (t.species === "sakura") {
        this.sakuraPlacements.push({
          x: t.x,
          y: gy,
          z: t.z,
          scaleH: THREE.MathUtils.clamp(t.heightM / 7.2, 0.65, 1.45),
          scaleW: THREE.MathUtils.clamp(t.crownM / 5.4, 0.7, 1.4),
          yaw,
        });
      } else if (t.species === "ginkgo") {
        this.ginkgoPlacements.push({
          x: t.x,
          y: gy,
          z: t.z,
          scaleH: THREE.MathUtils.clamp(t.heightM / 7.6, 0.65, 1.45),
          scaleW: THREE.MathUtils.clamp(t.crownM / 4.8, 0.7, 1.35),
          yaw,
        });
      } else {
        // zelkova および東京の広葉街路樹（ハナミズキ・トウカエデ・プラタナス等）はケヤキ系モデルで自然に表現
        this.zelkovaPlacements.push({
          x: t.x,
          y: gy,
          z: t.z,
          scaleH: THREE.MathUtils.clamp(t.heightM / 8.5, 0.55, 1.45),
          scaleW: THREE.MathUtils.clamp(t.crownM / 5.6, 0.62, 1.4),
          yaw,
        });
      }
    }

    return (
      this.zelkovaPlacements.length + this.sakuraPlacements.length + this.ginkgoPlacements.length
    );
  }

  /**
   * 非無電柱化エリア（三軒茶屋・押上/墨田および裏通り）の電柱＋カテナリー架空電線と、
   * 沿道自動販売機・エアコン室外機の配置座標を計算する。
   */
  private prepareUtilityAndStreetProps(): {
    poleCount: number;
    wireCount: number;
    vmCount: number;
    acCount: number;
  } {
    const data = getUrbanOpenData();
    this.polePlacementCoords = [];
    this.vendingPlacementCoords = [];
    this.acPlacementCoords = [];

    const nonUndergroundAreas = new Set(
      data.areas.filter((a) => !a.undergroundUtilities).map((a) => a.id),
    );

    // 1. 実測 OSM 電柱（非無電柱化エリア優先）
    const seenPoleCell = new Set<string>();
    const pushPole = (x: number, z: number, yaw: number): void => {
      const key = `${Math.round(x / 24)}:${Math.round(z / 24)}`;
      if (seenPoleCell.has(key) || this.isBlockedByRoad(x, z, 2.4)) {
        return;
      }
      seenPoleCell.add(key);
      this.polePlacementCoords.push({ x, y: this.sampleGroundY(x, z), z, yaw });
    };

    for (let i = 0; i < data.utilityPoles.length; i++) {
      const p = data.utilityPoles[i];
      if (!nonUndergroundAreas.has(p.area)) {
        continue;
      }
      pushPole(p.x, p.z, deterministicHash(p.x, p.z) * Math.PI);
    }

    // OSM に電柱タグが少ない下町・住宅混在エリア（三軒茶屋・押上/墨田）では、
    // 走行視界に入る歩道外縁（車道幅員+歩道クリアランス外）へ等間隔の電柱列（30m スパン）を展開
    const fallbackPoleCorridors: ReadonlyArray<{
      area: "sangenjaya" | "skytree";
      x0: number;
      z0: number;
      dx: number;
      dz: number;
      count: number;
      yaw: number;
    }> = [
      // 三軒茶屋 国道246号沿い歩道外縁（両側 z=2025 / z=2063）および茶沢通り北側
      { area: "sangenjaya", x0: -3800, z0: 2025, dx: 32, dz: 0, count: 16, yaw: Math.PI * 0.5 },
      { area: "sangenjaya", x0: -3800, z0: 2063, dx: 32, dz: 0, count: 16, yaw: Math.PI * 0.5 },
      { area: "sangenjaya", x0: -3420, z0: 1965, dx: 0, dz: -32, count: 12, yaw: 0 },
      // 押上・墨田 浅草通り沿い歩道外縁および業平下町通り
      { area: "skytree", x0: 8560, z0: -5164, dx: 32, dz: 0, count: 16, yaw: Math.PI * 0.5 },
      { area: "skytree", x0: 8560, z0: -5124, dx: 32, dz: 0, count: 16, yaw: Math.PI * 0.5 },
      { area: "skytree", x0: 8960, z0: -5040, dx: 0, dz: 34, count: 10, yaw: 0 },
    ];
    for (let c = 0; c < fallbackPoleCorridors.length; c++) {
      const cor = fallbackPoleCorridors[c];
      for (let k = 0; k < cor.count; k++) {
        pushPole(cor.x0 + cor.dx * k, cor.z0 + cor.dz * k, cor.yaw);
      }
    }

    // 2. カテナリー曲線架空電線（隣接電柱 20m..46m 間に 3 本の送電・通信線を張る）
    const wireVertices: number[] = [];
    let wireSegments = 0;
    const wireHeights = [10.52, 9.02, 8.25];
    for (let i = 0; i < this.polePlacementCoords.length; i++) {
      const a = this.polePlacementCoords[i];
      for (let j = i + 1; j < this.polePlacementCoords.length; j++) {
        const b = this.polePlacementCoords[j];
        const dist = Math.hypot(b.x - a.x, b.z - a.z);
        if (dist < 18.0 || dist > 48.0) {
          continue;
        }
        const subSteps = 6;
        for (let hIdx = 0; hIdx < wireHeights.length; hIdx++) {
          const baseH = wireHeights[hIdx];
          const sag = 0.55 + hIdx * 0.14;
          for (let s = 0; s < subSteps; s++) {
            const t0 = s / subSteps;
            const t1 = (s + 1) / subSteps;
            const x0 = a.x + (b.x - a.x) * t0;
            const z0 = a.z + (b.z - a.z) * t0;
            const y0 = a.y + (b.y - a.y) * t0 + baseH - sag * 4.0 * t0 * (1.0 - t0);
            const x1 = a.x + (b.x - a.x) * t1;
            const z1 = a.z + (b.z - a.z) * t1;
            const y1 = a.y + (b.y - a.y) * t1 + baseH - sag * 4.0 * t1 * (1.0 - t1);
            wireVertices.push(x0, y0, z0, x1, y1, z1);
            wireSegments += 1;
          }
        }
      }
    }

    if (wireVertices.length > 0) {
      const wireGeo = new THREE.BufferGeometry();
      wireGeo.setAttribute("position", new THREE.Float32BufferAttribute(wireVertices, 3));
      this.ownedGeometries.push(wireGeo);
      const wireMat = new THREE.LineBasicMaterial({
        color: 0x161a20,
        transparent: true,
        opacity: 0.78,
      });
      this.ownedMaterials.push(wireMat);
      const wireLines = new THREE.LineSegments(wireGeo, wireMat);
      wireLines.name = "UrbanOverheadPowerWires";
      this.group.add(wireLines);
    }

    // 3. 自動販売機＆エアコン室外機（実在店舗 POI 近傍の建物際へ配置）
    for (let i = 0; i < data.pois.length; i++) {
      const poi = data.pois[i];
      const h = deterministicHash(poi.x + 7.1, poi.z - 3.3);
      const yaw = Math.floor(h * 4) * (Math.PI * 0.5);
      const offX = Math.cos(yaw) * 2.4;
      const offZ = Math.sin(yaw) * 2.4;
      const px = poi.x + offX;
      const pz = poi.z + offZ;
      if (this.isBlockedByRoad(px, pz, 2.2)) {
        continue;
      }
      const gy = this.sampleGroundY(px, pz);
      const isVendingSlot =
        (poi.category === "convenience" ||
          poi.category === "parking" ||
          poi.category === "dining" ||
          poi.category === "retail") &&
        h < 0.42 &&
        this.vendingPlacementCoords.length < 180;
      if (isVendingSlot) {
        this.vendingPlacementCoords.push({ x: px, y: gy, z: pz, yaw });
      } else if (h >= 0.42 && h < 0.78 && this.acPlacementCoords.length < 220) {
        this.acPlacementCoords.push({ x: px, y: gy, z: pz, yaw });
      }
    }

    return {
      poleCount: this.polePlacementCoords.length,
      wireCount: wireSegments,
      vmCount: this.vendingPlacementCoords.length,
      acCount: this.acPlacementCoords.length,
    };
  }

  /**
   * Blender で 360度収束モデリングした Draco GLB（ケヤキ・サクラ・イチョウ・都市プロップ）をロードし、
   * それぞれ InstancedMesh 群へ展開する。
   */
  private async loadBlenderStreetscapeGlbs(): Promise<void> {
    const isBrowser = typeof window !== "undefined";
    if (!isBrowser || this.disposed) {
      return;
    }
    const loader = createGltfLoader({ withDraco: true });

    const loadInstancedTree = async (
      modelId: "street_tree_zelkova" | "street_tree_sakura" | "street_tree",
      placements: ReadonlyArray<{
        x: number;
        y: number;
        z: number;
        scaleH: number;
        scaleW: number;
        yaw: number;
      }>,
    ): Promise<void> => {
      if (placements.length === 0 || this.disposed) {
        return;
      }
      const url = assetManager.resolveAssetUrl(`/models/${modelId}.glb`);
      try {
        const gltf = await loader.loadAsync(url);
        if (this.disposed) {
          return;
        }
        const parts = extractTemplateParts(gltf.scene);
        const subGroup = new THREE.Group();
        subGroup.name = `UrbanTrees_${modelId}`;
        const dummy = new THREE.Object3D();
        const combined = new THREE.Matrix4();

        for (let p = 0; p < parts.length; p++) {
          const part = parts[p];
          this.ownedGeometries.push(part.geometry);
          this.ownedMaterials.push(part.material);
          const inst = new THREE.InstancedMesh(part.geometry, part.material, placements.length);
          inst.castShadow = false;
          inst.receiveShadow = true;
          for (let i = 0; i < placements.length; i++) {
            const pl = placements[i];
            dummy.position.set(pl.x, pl.y, pl.z);
            dummy.rotation.set(0, pl.yaw, 0);
            dummy.scale.set(pl.scaleW, pl.scaleH, pl.scaleW);
            dummy.updateMatrix();
            combined.multiplyMatrices(dummy.matrix, part.localMatrix);
            inst.setMatrixAt(i, combined);
          }
          inst.instanceMatrix.needsUpdate = true;
          subGroup.add(inst);
        }
        this.group.add(subGroup);
        this.glbSubGroups.push(subGroup);
      } catch {
        // オフライン・アセット未存在時は静かにスキップ
      }
    };

    const loadUrbanProps = async (): Promise<void> => {
      const hasAnyProp =
        this.polePlacementCoords.length > 0 ||
        this.vendingPlacementCoords.length > 0 ||
        this.acPlacementCoords.length > 0;
      if (!hasAnyProp || this.disposed) {
        return;
      }
      const url = assetManager.resolveAssetUrl("/models/urban_street_props.glb");
      try {
        const gltf = await loader.loadAsync(url);
        if (this.disposed) {
          return;
        }
        const propSpecs: ReadonlyArray<{
          nodeName: string;
          placements: ReadonlyArray<{ x: number; y: number; z: number; yaw: number }>;
          optional: boolean;
        }> = [
          { nodeName: "Utility_Pole_Unit", placements: this.polePlacementCoords, optional: false },
          {
            nodeName: "Vending_Machine_Unit",
            placements: this.vendingPlacementCoords,
            optional: true,
          },
          { nodeName: "Ac_Outdoor_Unit", placements: this.acPlacementCoords, optional: true },
        ];

        const dummy = new THREE.Object3D();
        const combined = new THREE.Matrix4();

        for (const spec of propSpecs) {
          if (spec.placements.length === 0) {
            continue;
          }
          const node = gltf.scene.getObjectByName(spec.nodeName);
          if (!node) {
            continue;
          }
          const parts = extractTemplateParts(node);
          const subGroup = new THREE.Group();
          subGroup.name = `UrbanPropInst_${spec.nodeName}`;
          subGroup.userData.isOptionalDetail = spec.optional;
          if (spec.optional && this.quality === "low") {
            subGroup.visible = false;
          }

          for (let p = 0; p < parts.length; p++) {
            const part = parts[p];
            this.ownedGeometries.push(part.geometry);
            this.ownedMaterials.push(part.material);
            if (part.isEmissive) {
              const std = part.material as THREE.MeshStandardMaterial;
              std.emissiveIntensity = THREE.MathUtils.lerp(0.25, 1.85, this.nightFactor);
              this.emissiveEntries.push({
                material: std,
                dayIntensity: 0.25,
                nightIntensity: 1.85,
              });
            }
            const inst = new THREE.InstancedMesh(
              part.geometry,
              part.material,
              spec.placements.length,
            );
            inst.castShadow = false;
            inst.receiveShadow = true;
            for (let i = 0; i < spec.placements.length; i++) {
              const pl = spec.placements[i];
              dummy.position.set(pl.x, pl.y, pl.z);
              dummy.rotation.set(0, pl.yaw, 0);
              dummy.scale.set(1, 1, 1);
              dummy.updateMatrix();
              combined.multiplyMatrices(dummy.matrix, part.localMatrix);
              inst.setMatrixAt(i, combined);
            }
            inst.instanceMatrix.needsUpdate = true;
            subGroup.add(inst);
          }
          this.group.add(subGroup);
          this.glbSubGroups.push(subGroup);
        }
      } catch {
        // オフライン時は静かにスキップ
      }
    };

    await Promise.all([
      loadInstancedTree("street_tree_zelkova", this.zelkovaPlacements),
      loadInstancedTree("street_tree_sakura", this.sakuraPlacements),
      loadInstancedTree("street_tree", this.ginkgoPlacements),
      loadUrbanProps(),
    ]);
  }

  private clearBuiltObjects(): void {
    this.group.clear();
    for (let i = 0; i < this.ownedGeometries.length; i++) {
      this.ownedGeometries[i].dispose();
    }
    for (let i = 0; i < this.ownedMaterials.length; i++) {
      this.ownedMaterials[i].dispose();
    }
    for (let i = 0; i < this.ownedTextures.length; i++) {
      this.ownedTextures[i].dispose();
    }
    this.ownedGeometries.length = 0;
    this.ownedMaterials.length = 0;
    this.ownedTextures.length = 0;
    this.emissiveEntries.length = 0;
    this.glbSubGroups.length = 0;
  }

  public dispose(): void {
    this.disposed = true;
    this.clearBuiltObjects();
  }
}
