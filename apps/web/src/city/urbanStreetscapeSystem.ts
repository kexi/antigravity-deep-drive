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
import {
  applyVegetationWindAndTranslucency,
  createVegetationWindUniformBundle,
  syncVegetationWindUniformBundle,
} from "../shaders/treeShader";
import {
  configureSharpTexture,
  createHiResCanvas2D,
  SHARP_JP_FONT_FAMILY,
} from "../textures/canvasTextureUtils";
import type { GraphicsQuality } from "../types";
import { resolveStreetTreeVariation, type StreetTreeSpecies } from "./streetTreeVariation";

/**
 * 水平フラットな OSM 公園芝生クアッドを配置してよいか判定する。
 * Why not 全公園へ一律に水平クアッドを配置しないか:
 * 渋谷東端などの急斜面では中心標高に合わせた水平クアッドが下り坂側の道路（例: OOTEMORI と国道246号）の
 * 数メートル上空へ宙浮きするため、四隅と中心の高低差が 0.35m を超える公園は除外する。
 */
export function shouldPlaceFlatParkLawn(
  park: { x: number; z: number; w: number; d: number },
  sampleGroundY: (x: number, z: number) => number,
  isBlockedByRoad: (x: number, z: number, clearanceM: number) => boolean,
): boolean {
  const isCenterBlocked = isBlockedByRoad(park.x, park.z, 4.0);
  if (isCenterBlocked) {
    return false;
  }
  const halfW = Math.min(park.w * 0.72, 220) * 0.5;
  const halfD = Math.min(park.d * 0.72, 220) * 0.5;
  const ys = [
    sampleGroundY(park.x, park.z),
    sampleGroundY(park.x - halfW, park.z - halfD),
    sampleGroundY(park.x + halfW, park.z - halfD),
    sampleGroundY(park.x - halfW, park.z + halfD),
    sampleGroundY(park.x + halfW, park.z + halfD),
  ];
  const elevationDelta = Math.max(...ys) - Math.min(...ys);
  const isFlatEnough = elevationDelta <= 0.35;
  return isFlatEnough;
}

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
  readonly bgTop: string;
  readonly bgBottom: string;
  readonly accent: string;
  readonly fg: string;
  readonly badge: string;
  readonly verticalTitle: string;
  readonly footer: string;
}> = [
  {
    bgTop: "#ffffff",
    bgBottom: "#e2e8f0",
    accent: "#ea580c",
    fg: "#0f172a",
    badge: "24H",
    verticalTitle: "コンビニ",
    footer: "1F STORE",
  },
  {
    bgTop: "#451a03",
    bgBottom: "#291002",
    accent: "#f59e0b",
    fg: "#fef3c7",
    badge: "CAFE",
    verticalTitle: "珈琲館",
    footer: "COFFEE",
  },
  {
    bgTop: "#991b1b",
    bgBottom: "#631010",
    accent: "#facc15",
    fg: "#ffffff",
    badge: "名代",
    verticalTitle: "らーめん",
    footer: "1F・B1F",
  },
  {
    bgTop: "#1d4ed8",
    bgBottom: "#1e3a8a",
    accent: "#fde047",
    fg: "#ffffff",
    badge: "くすり",
    verticalTitle: "ドラッグ",
    footer: "DRUG 1F",
  },
  {
    bgTop: "#1e293b",
    bgBottom: "#0f172a",
    accent: "#f43f5e",
    fg: "#f8fafc",
    badge: "SHOP",
    verticalTitle: "セレクト",
    footer: "B1F–5F",
  },
  {
    bgTop: "#1e3a8a",
    bgBottom: "#172554",
    accent: "#38bdf8",
    fg: "#ffffff",
    badge: "ATM",
    verticalTitle: "東京銀行",
    footer: "BANK",
  },
  {
    bgTop: "#312e81",
    bgBottom: "#1e1b4b",
    accent: "#c4b5fd",
    fg: "#f8fafc",
    badge: "HOTEL",
    verticalTitle: "ホテル",
    footer: "FRONT",
  },
  {
    bgTop: "#991b1b",
    bgBottom: "#7f1d1d",
    accent: "#fca5a5",
    fg: "#ffffff",
    badge: "警察",
    verticalTitle: "交番",
    footer: "KOBAN",
  },
  {
    bgTop: "#0f766e",
    bgBottom: "#115e59",
    accent: "#2dd4bf",
    fg: "#ffffff",
    badge: "METRO",
    verticalTitle: "駅出口",
    footer: "SUBWAY",
  },
  {
    bgTop: "#0369a1",
    bgBottom: "#0c4a6e",
    accent: "#facc15",
    fg: "#ffffff",
    badge: "P 24h",
    verticalTitle: "駐車場",
    footer: "空車",
  },
];

function createVerticalSignAtlasTexture(): THREE.CanvasTexture | null {
  const cols = 5;
  const rows = 2;
  // 論理 1920x1536（1セル 384x768）を高精細に描画（旧 128x384 の 6倍ピクセル密度）
  const cellW = 384;
  const cellH = 768;
  const hiRes = createHiResCanvas2D(cols * cellW, rows * cellH, 1);
  if (!hiRes) {
    return null;
  }
  const { canvas, ctx } = hiRes;

  for (let i = 0; i < POI_SIGN_ATLAS_DEFS.length; i++) {
    const def = POI_SIGN_ATLAS_DEFS[i];
    const col = i % cols;
    const row = Math.floor(i / cols);
    const ox = col * cellW;
    const oy = row * cellH;

    // 外装アルミキャビネット枠
    ctx.fillStyle = "#1e293b";
    ctx.fillRect(ox, oy, cellW, cellH);

    // 内照アクリル面（上部蛍光管の自然な縦グラデーション）
    const pad = 16;
    const panelX = ox + pad;
    const panelY = oy + pad;
    const panelW = cellW - pad * 2;
    const panelH = cellH - pad * 2;
    const grad = ctx.createLinearGradient(panelX, panelY, panelX, panelY + panelH);
    grad.addColorStop(0, def.bgTop);
    grad.addColorStop(1, def.bgBottom);
    ctx.fillStyle = grad;
    ctx.fillRect(panelX, panelY, panelW, panelH);

    // 上部アクセントヘッダー帯（業種・24Hバッジ）
    const headerH = 110;
    ctx.fillStyle = def.accent;
    ctx.fillRect(panelX, panelY, panelW, headerH);
    ctx.fillStyle = "#0f172a";
    ctx.textAlign = "center";
    ctx.textBaseline = "middle";
    ctx.font = `900 54px ${SHARP_JP_FONT_FAMILY}`;
    ctx.fillText(def.badge, ox + cellW * 0.5, panelY + headerH * 0.52);

    // 下部フッター帯（フロア番号・英語補助表記）
    const footerH = 98;
    ctx.fillStyle = "rgba(15, 23, 42, 0.88)";
    ctx.fillRect(panelX, panelY + panelH - footerH, panelW, footerH);
    ctx.fillStyle = def.accent;
    ctx.fillRect(panelX, panelY + panelH - footerH, panelW, 6);
    ctx.fillStyle = "#f8fafc";
    ctx.font = `800 42px ${SHARP_JP_FONT_FAMILY}`;
    ctx.fillText(def.footer, ox + cellW * 0.5, panelY + panelH - footerH * 0.46);

    // 中央：日本式縦書き袖看板テキスト（1文字ずつ等間隔配置、長音符「ー」は縦棒化）
    const chars = Array.from(def.verticalTitle);
    const bodyTop = panelY + headerH + 24;
    const bodyBottom = panelY + panelH - footerH - 24;
    const bodyHeight = bodyBottom - bodyTop;
    const charStep = bodyHeight / Math.max(chars.length, 1);
    const fontSize = Math.min(116, Math.floor(charStep * 0.82));
    ctx.font = `900 ${fontSize}px ${SHARP_JP_FONT_FAMILY}`;

    for (let c = 0; c < chars.length; c++) {
      const ch = chars[c];
      const cx = ox + cellW * 0.5;
      const cy = bodyTop + charStep * (c + 0.5);
      const isLongVowel = ch === "ー";

      ctx.save();
      ctx.translate(cx, cy);
      if (isLongVowel) {
        ctx.rotate(Math.PI / 2);
      }
      // 薄いドロップシャドウで昼夜ともに輪郭をくっきり維持
      ctx.fillStyle = "rgba(0, 0, 0, 0.24)";
      ctx.fillText(ch, 4, 4);
      ctx.fillStyle = def.fg;
      ctx.fillText(ch, 0, 0);
      ctx.restore();
    }

    // キャビネット内ベゼルハイライト
    ctx.strokeStyle = "rgba(255, 255, 255, 0.28)";
    ctx.lineWidth = 4;
    ctx.strokeRect(panelX + 2, panelY + 2, panelW - 4, panelH - 4);
  }

  return configureSharpTexture(new THREE.CanvasTexture(canvas), { anisotropy: 16 });
}

function deterministicHash(x: number, z: number): number {
  const s = Math.sin(x * 12.9898 + z * 78.233) * 43758.5453;
  return s - Math.floor(s);
}

interface MeshTemplatePart {
  readonly name: string;
  readonly geometry: THREE.BufferGeometry;
  readonly material: THREE.Material;
  readonly localMatrix: THREE.Matrix4;
  readonly isEmissive: boolean;
  readonly isFoliage: boolean;
  readonly isTreeGuard: boolean;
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
    const meshName = mesh.name || "";
    const matName = stdMat?.name || "";
    const isEmissive = Boolean(
      matName.includes("Glow") ||
      matName.includes("Display") ||
      (stdMat?.emissive && stdMat.emissive.getHex() > 0),
    );
    const isFoliage = /foliage|leaf|leaves|petal|blossom|canopy/i.test(`${meshName} ${matName}`);
    const isTreeGuard = /guard|curb|pit/i.test(`${meshName} ${matName}`);
    parts.push({
      name: meshName,
      geometry: mesh.geometry.clone(),
      material: mat.clone(),
      localMatrix,
      isEmissive,
      isFoliage,
      isTreeGuard,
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
  private readonly treeWindUniforms = createVegetationWindUniformBundle();

  private polePlacementCoords: Array<{ x: number; y: number; z: number; yaw: number }> = [];
  private vendingPlacementCoords: Array<{ x: number; y: number; z: number; yaw: number }> = [];
  private acPlacementCoords: Array<{ x: number; y: number; z: number; yaw: number }> = [];
  private zelkovaPlacements: Array<{
    x: number;
    y: number;
    z: number;
    scaleH: number;
    scaleWX: number;
    scaleWZ: number;
    yaw: number;
    leanX: number;
    leanZ: number;
    foliageTintHex: number;
  }> = [];
  private sakuraPlacements: Array<{
    x: number;
    y: number;
    z: number;
    scaleH: number;
    scaleWX: number;
    scaleWZ: number;
    yaw: number;
    leanX: number;
    leanZ: number;
    foliageTintHex: number;
  }> = [];
  private ginkgoPlacements: Array<{
    x: number;
    y: number;
    z: number;
    scaleH: number;
    scaleWX: number;
    scaleWZ: number;
    yaw: number;
    leanX: number;
    leanZ: number;
    foliageTintHex: number;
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
    this.treeWindUniforms.uNightFactor.value = this.nightFactor;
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
   * 広域街路樹（ケヤキ・サクラ・イチョウ）の 2 層風揺れ・逆光透け感ユニフォームを毎フレーム同期する。
   */
  public syncTreeWindEnvironment(params: {
    readonly time: number;
    readonly windSpeed?: number;
    readonly windStrength?: number;
    readonly sunDirection?: THREE.Vector3;
    readonly sunColor?: THREE.Color | number;
    readonly nightFactor?: number;
  }): void {
    syncVegetationWindUniformBundle(this.treeWindUniforms, params);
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
        color: atlasTex ? 0xffffff : new THREE.Color(def.bgTop),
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
    const validParks = parks.filter((p) =>
      shouldPlaceFlatParkLawn(p, this.sampleGroundY, this.isBlockedByRoad),
    );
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
      const speciesKey: StreetTreeSpecies =
        t.species === "sakura" ? "sakura" : t.species === "ginkgo" ? "ginkgo" : "zelkova";
      const variation = resolveStreetTreeVariation({
        x: t.x,
        z: t.z,
        index: i,
        species: speciesKey,
      });

      if (speciesKey === "sakura") {
        const baseH = THREE.MathUtils.clamp(t.heightM / 7.2, 0.65, 1.45);
        const baseW = THREE.MathUtils.clamp(t.crownM / 5.4, 0.7, 1.4);
        this.sakuraPlacements.push({
          x: t.x,
          y: gy,
          z: t.z,
          scaleH: THREE.MathUtils.clamp(baseH * variation.heightScale, 0.58, 1.62),
          scaleWX: THREE.MathUtils.clamp(baseW * variation.crownScaleX, 0.62, 1.62),
          scaleWZ: THREE.MathUtils.clamp(baseW * variation.crownScaleZ, 0.62, 1.62),
          yaw: variation.rotationY,
          leanX: variation.leanXRad,
          leanZ: variation.leanZRad,
          foliageTintHex: variation.foliageTintHex,
        });
      } else if (speciesKey === "ginkgo") {
        const baseH = THREE.MathUtils.clamp(t.heightM / 7.6, 0.65, 1.45);
        const baseW = THREE.MathUtils.clamp(t.crownM / 4.8, 0.7, 1.35);
        this.ginkgoPlacements.push({
          x: t.x,
          y: gy,
          z: t.z,
          scaleH: THREE.MathUtils.clamp(baseH * variation.heightScale, 0.58, 1.62),
          scaleWX: THREE.MathUtils.clamp(baseW * variation.crownScaleX, 0.62, 1.6),
          scaleWZ: THREE.MathUtils.clamp(baseW * variation.crownScaleZ, 0.62, 1.6),
          yaw: variation.rotationY,
          leanX: variation.leanXRad,
          leanZ: variation.leanZRad,
          foliageTintHex: variation.foliageTintHex,
        });
      } else {
        // zelkova および東京の広葉街路樹（ハナミズキ・トウカエデ・プラタナス等）はケヤキ系モデルで自然に表現
        const baseH = THREE.MathUtils.clamp(t.heightM / 8.5, 0.55, 1.45);
        const baseW = THREE.MathUtils.clamp(t.crownM / 5.6, 0.62, 1.4);
        this.zelkovaPlacements.push({
          x: t.x,
          y: gy,
          z: t.z,
          scaleH: THREE.MathUtils.clamp(baseH * variation.heightScale, 0.5, 1.62),
          scaleWX: THREE.MathUtils.clamp(baseW * variation.crownScaleX, 0.55, 1.6),
          scaleWZ: THREE.MathUtils.clamp(baseW * variation.crownScaleZ, 0.55, 1.6),
          yaw: variation.rotationY,
          leanX: variation.leanXRad,
          leanZ: variation.leanZRad,
          foliageTintHex: variation.foliageTintHex,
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
        scaleWX: number;
        scaleWZ: number;
        yaw: number;
        leanX: number;
        leanZ: number;
        foliageTintHex: number;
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
        const tintColor = new THREE.Color();

        for (let p = 0; p < parts.length; p++) {
          const part = parts[p];
          this.ownedGeometries.push(part.geometry);
          this.ownedMaterials.push(part.material);
          let synchronizedDepthMat: THREE.MeshDepthMaterial | null = null;
          const shouldAttachTreeWind =
            !part.isTreeGuard && part.material instanceof THREE.MeshStandardMaterial;
          if (shouldAttachTreeWind) {
            const stdMat = part.material as THREE.MeshStandardMaterial;
            if (part.isFoliage) {
              stdMat.side = THREE.DoubleSide;
            }
            const translucencyColor =
              modelId === "street_tree_sakura"
                ? 0xffd2e2
                : modelId === "street_tree"
                  ? 0xf5e042
                  : 0x9ad138;
            const windRes = applyVegetationWindAndTranslucency(stdMat, {
              isFoliage: part.isFoliage,
              sharedUniforms: this.treeWindUniforms,
              minWindHeightM: 1.4,
              maxWindHeightM: 8.2,
              leafFlutterScale: part.isFoliage ? 1.0 : 0.0,
              translucencyIntensity: part.isFoliage ? 0.52 : 0.0,
              translucencyColor,
              cacheKeyTag: modelId,
            });
            synchronizedDepthMat = windRes.depthMaterial;
            this.ownedMaterials.push(windRes.depthMaterial);
          }
          const inst = new THREE.InstancedMesh(part.geometry, part.material, placements.length);
          inst.castShadow = false;
          inst.receiveShadow = true;
          if (synchronizedDepthMat) {
            inst.customDepthMaterial = synchronizedDepthMat;
          }
          for (let i = 0; i < placements.length; i++) {
            const pl = placements[i];
            dummy.position.set(pl.x, pl.y, pl.z);
            if (part.isTreeGuard) {
              // 植樹桝（御影石枠）は水平・実寸を維持
              dummy.rotation.set(0, pl.yaw, 0);
              dummy.scale.set(1, 1, 1);
            } else {
              dummy.rotation.set(pl.leanX, pl.yaw, pl.leanZ, "YXZ");
              dummy.scale.set(pl.scaleWX, pl.scaleH, pl.scaleWZ);
            }
            dummy.updateMatrix();
            combined.multiplyMatrices(dummy.matrix, part.localMatrix);
            inst.setMatrixAt(i, combined);
            if (part.isFoliage) {
              tintColor.setHex(pl.foliageTintHex);
              inst.setColorAt(i, tintColor);
            }
          }
          inst.instanceMatrix.needsUpdate = true;
          if (inst.instanceColor) {
            inst.instanceColor.needsUpdate = true;
          }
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
