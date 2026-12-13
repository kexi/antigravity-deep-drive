import * as THREE from "three";
import { mergeGeometries } from "three/examples/jsm/utils/BufferGeometryUtils.js";
import { assetManager } from "../assets/assetManager";
import { createGltfLoader } from "../assets/gltfLoaderFactory";
import { logger } from "../core/logger";
import { resolveTrafficCensusProfile } from "../openData/urbanOpenData";
import type { LaneCenterlineSample, LaneGraph, LaneGraphEdge } from "../roads/lanes/laneSchema";
import type { TrafficSignalController } from "../roads/signals/trafficSignalController";
import type { TimeOfDay } from "../types";

export type NpcVehicleKind = "sedan" | "taxi" | "van" | "bus_toei" | "bus_tokyu";
export type NpcVehicleModelSource = "fallback_box" | "blender_glb";
type NpcArchetypeKey = "sedan" | "taxi" | "van" | "bus";

interface NpcArchetypeInstancedSet {
  readonly body: THREE.InstancedMesh;
  readonly glass: THREE.InstancedMesh;
  readonly trim: THREE.InstancedMesh;
  readonly metal: THREE.InstancedMesh;
  readonly headlight: THREE.InstancedMesh;
  readonly taillight: THREE.InstancedMesh;
  readonly taxiRoof?: THREE.InstancedMesh;
  readonly busStripe?: THREE.InstancedMesh;
  readonly busLed?: THREE.InstancedMesh;
  readonly allMeshes: THREE.InstancedMesh[];
}

export interface NpcTrafficSystemOptions {
  maxVehicles?: number;
  /** Node 単体テスト等向けに非同期 GLB ロードを抑止する */
  deferGlbLoads?: boolean;
}

export interface NpcTrafficUpdateParams {
  dt: number;
  playerPos: THREE.Vector3;
  playerForward?: THREE.Vector3;
  cameraPos?: THREE.Vector3;
  cameraForward?: THREE.Vector3;
  headlightsOn: boolean;
  nightFactor: number;
  timeOfDay?: TimeOfDay;
  trafficSignalController?: TrafficSignalController;
}

export const NPC_SPAWN_EXCLUSION_SPEC = {
  /** 視線・進行方向ベクトル未指定時のフォールバック最小離隔（m） */
  fallbackNoForwardMinDistM: 28.0,
  /** 進行方向・視線が与えられた場合の全方位最小安全半径（m: ミラー・直近出現を防止） */
  omnidirectionalSafeRadiusM: 45.0,
  /** 正面直進コリドー判定のコサイン閾値（約 ±30.7°） */
  frontCorridorCosThreshold: 0.86,
  /** 正面直進コリドーのスポーン禁止距離（m） */
  frontCorridorExcludeDistM: 200.0,
  /** 前方広角 FOV コーン判定のコサイン閾値（約 ±67.7°） */
  forwardFovCosThreshold: 0.38,
  /** 前方広角 FOV コーンのスポーン禁止距離（m） */
  forwardFovExcludeDistM: 155.0,
  /** 左右周辺・サイドウィンドウ帯判定のコサイン閾値（約 ±98.6°） */
  sidePeripheralCosThreshold: -0.15,
  /** 左右周辺帯のスポーン禁止距離（m） */
  sidePeripheralExcludeDistM: 80.0,
  /** スポーン許可最大距離（m） */
  maxActiveRadiusM: 350.0,
  /** エッジ候補収集半径（m） */
  candidateEdgeRadiusM: 360.0,
  /** アクティブ車両を維持する最大距離（m） */
  maxActiveDistM: 380.0,
  /** NPC 同士の最小スポーン離隔（m） */
  minInterAgentGapM: 14.0,
  /** 初期シード後の 1 フレームあたり最大リスポーン台数 */
  maxRespawnsPerFrameAfterSeed: 3,
} as const;

function isBlockedByViewRay(
  spawnX: number,
  spawnZ: number,
  originX: number,
  originZ: number,
  fwdX: number,
  fwdZ: number,
): boolean {
  const fwdLen = Math.hypot(fwdX, fwdZ);
  const hasValidRay = Number.isFinite(fwdLen) && fwdLen > 1e-4;
  if (!hasValidRay) {
    return false;
  }
  const dx = spawnX - originX;
  const dz = spawnZ - originZ;
  const dist = Math.hypot(dx, dz);
  const isInsideSafeRadius = dist < NPC_SPAWN_EXCLUSION_SPEC.omnidirectionalSafeRadiusM;
  if (isInsideSafeRadius) {
    return true;
  }

  const dirX = fwdX / fwdLen;
  const dirZ = fwdZ / fwdLen;
  const cosAngle = (dx * dirX + dz * dirZ) / dist;

  const isInFrontCorridor =
    cosAngle >= NPC_SPAWN_EXCLUSION_SPEC.frontCorridorCosThreshold &&
    dist < NPC_SPAWN_EXCLUSION_SPEC.frontCorridorExcludeDistM;
  if (isInFrontCorridor) {
    return true;
  }

  const isInForwardFov =
    cosAngle >= NPC_SPAWN_EXCLUSION_SPEC.forwardFovCosThreshold &&
    dist < NPC_SPAWN_EXCLUSION_SPEC.forwardFovExcludeDistM;
  if (isInForwardFov) {
    return true;
  }

  const isInSidePeripheral =
    cosAngle >= NPC_SPAWN_EXCLUSION_SPEC.sidePeripheralCosThreshold &&
    dist < NPC_SPAWN_EXCLUSION_SPEC.sidePeripheralExcludeDistM;
  if (isInSidePeripheral) {
    return true;
  }

  return false;
}

/**
 * 候補スポーン座標 `(spawnX, spawnZ)` がプレイヤー自車の前方視界コーン・カメラ視線・近傍安全半径に入るかを判定する。
 *
 * Why not 単一半径 16m チェックだけで済ませないか:
 * 車速や広角カメラ視界下では 20m〜180m 前方の車線でも「目の前に突然車が湧いた」と視認されるため、
 * 進行方向・実際のカメラ向きの両方の視線コーンに対して 80m〜200m の段階的除外を適用する。
 */
export function isNpcSpawnBlockedByView(
  spawnX: number,
  spawnZ: number,
  playerPos: THREE.Vector3,
  playerForward?: THREE.Vector3,
  cameraPos?: THREE.Vector3,
  cameraForward?: THREE.Vector3,
): boolean {
  const distToPlayer = Math.hypot(spawnX - playerPos.x, spawnZ - playerPos.z);
  const hasPlayerFwd = Boolean(
    playerForward && Math.hypot(playerForward.x, playerForward.z) > 1e-4,
  );
  const hasCameraFwd = Boolean(
    cameraForward && Math.hypot(cameraForward.x, cameraForward.z) > 1e-4,
  );

  if (!hasPlayerFwd && !hasCameraFwd) {
    return distToPlayer < NPC_SPAWN_EXCLUSION_SPEC.fallbackNoForwardMinDistM;
  }

  const isTooCloseToPlayer = distToPlayer < NPC_SPAWN_EXCLUSION_SPEC.omnidirectionalSafeRadiusM;
  if (isTooCloseToPlayer) {
    return true;
  }

  const blockedByPlayerForward =
    hasPlayerFwd &&
    isBlockedByViewRay(
      spawnX,
      spawnZ,
      playerPos.x,
      playerPos.z,
      playerForward!.x,
      playerForward!.z,
    );
  if (blockedByPlayerForward) {
    return true;
  }

  if (hasCameraFwd) {
    const camOrigin = cameraPos ?? playerPos;
    const blockedByCamera = isBlockedByViewRay(
      spawnX,
      spawnZ,
      camOrigin.x,
      camOrigin.z,
      cameraForward!.x,
      cameraForward!.z,
    );
    if (blockedByCamera) {
      return true;
    }
  }

  return false;
}

interface CompiledLaneEdge {
  edge: LaneGraphEdge;
  totalLength: number;
  centerX: number;
  centerZ: number;
  startX: number;
  startY: number;
  startZ: number;
  endX: number;
  endY: number;
  endZ: number;
  endTx: number;
  endTz: number;
  /** 交差点の信号軸判定（南北系を axis_a、東西系を axis_b として簡易マッピング） */
  signalAxis: "axis_a" | "axis_b";
  nextEdgeIndices: number[];
}

interface NpcAgent {
  active: boolean;
  vehicleKind: NpcVehicleKind;
  edgeIndex: number;
  arcS: number;
  speedMps: number;
  targetCruiseMps: number;
  braking: boolean;
  scaleX: number;
  scaleY: number;
  scaleZ: number;
  colorIndex: number;
  bodyColorHex: number;
  stripeColorHex: number;
  worldX: number;
  worldY: number;
  worldZ: number;
  yaw: number;
  pitch: number;
  inBridge: boolean;
  bridgeS: number;
  bridgeLength: number;
  bridgeStartX: number;
  bridgeStartY: number;
  bridgeStartZ: number;
  bridgeEndX: number;
  bridgeEndY: number;
  bridgeEndZ: number;
  bridgeNextEdgeIndex: number;
  bridgeYaw: number;
  bridgePitch: number;
}

/** 東京の街並み（渋谷・丸の内）でよく見られる実車カラーパレット（セダン・プリウス・JPN TAXI・商用車等） */
const TOKYO_VEHICLE_PALETTE: ReadonlyArray<number> = [
  0xe5e9f0, // パールホワイト
  0x181c24, // ジェットブラック
  0x9aa4b2, // メタリックシルバー
  0x3b4252, // ガンメタリック
  0x1c2d4a, // JPN TAXI 深藍
  0x2b3a4a, // ダークネイビー
  0xd8dee9, // プラチナホワイト
  0x5e6775, // スレートグレー
  0x7c2d2d, // ワインレッド
  0xd99b1e, // 東京タクシー イエロー
];

const BRAKE_ON_COLOR = new THREE.Color(1.0, 0.08, 0.08);
const TAIL_NORMAL_COLOR = new THREE.Color(0.45, 0.03, 0.04);
const TAIL_DAY_OFF_COLOR = new THREE.Color(0.22, 0.02, 0.03);

function normalizeForMerge(rawGeo: THREE.BufferGeometry): THREE.BufferGeometry {
  const geo = rawGeo.index ? rawGeo.toNonIndexed() : rawGeo.clone();
  if (!geo.getAttribute("normal")) {
    geo.computeVertexNormals();
  }
  // mergeGeometries の属性一致のため uv が無い場合はダミーを付与、不要属性を整理
  const posAttr = geo.getAttribute("position");
  if (!geo.getAttribute("uv")) {
    geo.setAttribute("uv", new THREE.BufferAttribute(new Float32Array(posAttr.count * 2), 2));
  }
  for (const attrName of Object.keys(geo.attributes)) {
    if (attrName !== "position" && attrName !== "normal" && attrName !== "uv") {
      geo.deleteAttribute(attrName);
    }
  }
  return geo;
}

function buildNpcVehicleGeometries(): {
  bodyGeo: THREE.BufferGeometry;
  glassGeo: THREE.BufferGeometry;
  wheelGeo: THREE.BufferGeometry;
  headlightGeo: THREE.BufferGeometry;
  taillightGeo: THREE.BufferGeometry;
  shadowGeo: THREE.BufferGeometry;
  taxiRoofGeo: THREE.BufferGeometry;
  busBodyGeo: THREE.BufferGeometry;
  busStripeGeo: THREE.BufferGeometry;
} {
  // 1. ボディ（ロアシャシー + ボンネット + キャビンルーフ + リアトランク + バンパー）
  const bodyParts: THREE.BufferGeometry[] = [];

  const lowerChassis = new THREE.BoxGeometry(1.78, 0.56, 4.46);
  lowerChassis.translate(0, 0.54, 0);
  bodyParts.push(normalizeForMerge(lowerChassis));

  const frontHood = new THREE.BoxGeometry(1.72, 0.24, 1.32);
  frontHood.translate(0, 0.86, 1.46);
  bodyParts.push(normalizeForMerge(frontHood));

  const rearDeck = new THREE.BoxGeometry(1.72, 0.28, 0.96);
  rearDeck.translate(0, 0.88, -1.66);
  bodyParts.push(normalizeForMerge(rearDeck));

  // キャビン上部ルーフ（少し絞り込んでセダンシルエットを強調）
  const cabinRoof = new THREE.BoxGeometry(1.44, 0.14, 1.72);
  cabinRoof.translate(0, 1.38, -0.14);
  bodyParts.push(normalizeForMerge(cabinRoof));

  // 前後ピラー・ドアベルトラインの芯材
  const cabinCore = new THREE.BoxGeometry(1.48, 0.44, 1.94);
  cabinCore.translate(0, 1.12, -0.14);
  bodyParts.push(normalizeForMerge(cabinCore));

  // サイドミラー左右
  const mirrorL = new THREE.BoxGeometry(0.18, 0.11, 0.14);
  mirrorL.translate(-0.96, 1.0, 0.62);
  bodyParts.push(normalizeForMerge(mirrorL));

  const mirrorR = new THREE.BoxGeometry(0.18, 0.11, 0.14);
  mirrorR.translate(0.96, 1.0, 0.62);
  bodyParts.push(normalizeForMerge(mirrorR));

  const bodyGeo = mergeGeometries(bodyParts, false);
  for (const p of bodyParts) p.dispose();

  // 2. ガラス帯（フロント・サイド・リアウィンドウ）
  const glassParts: THREE.BufferGeometry[] = [];
  const sideGlass = new THREE.BoxGeometry(1.54, 0.36, 1.88);
  sideGlass.translate(0, 1.14, -0.14);
  glassParts.push(normalizeForMerge(sideGlass));

  const frontGlass = new THREE.BoxGeometry(1.46, 0.08, 0.72);
  frontGlass.rotateX(0.54);
  frontGlass.translate(0, 1.15, 0.94);
  glassParts.push(normalizeForMerge(frontGlass));

  const rearGlass = new THREE.BoxGeometry(1.46, 0.08, 0.76);
  rearGlass.rotateX(-0.46);
  rearGlass.translate(0, 1.15, -1.24);
  glassParts.push(normalizeForMerge(rearGlass));

  const glassGeo = mergeGeometries(glassParts, false);
  for (const p of glassParts) p.dispose();

  // 3. 四輪タイヤ＆ホイール
  const wheelParts: THREE.BufferGeometry[] = [];
  const wheelPositions: ReadonlyArray<[number, number, number]> = [
    [-0.84, 0.32, 1.38],
    [0.84, 0.32, 1.38],
    [-0.84, 0.32, -1.36],
    [0.84, 0.32, -1.36],
  ];
  for (const [wx, wy, wz] of wheelPositions) {
    const tire = new THREE.CylinderGeometry(0.32, 0.32, 0.24, 12);
    tire.rotateZ(Math.PI / 2);
    tire.translate(wx, wy, wz);
    wheelParts.push(normalizeForMerge(tire));
  }
  const wheelGeo = mergeGeometries(wheelParts, false);
  for (const p of wheelParts) p.dispose();

  // 4. 左右ヘッドライト LED（+Z が進行方向）
  const headParts: THREE.BufferGeometry[] = [];
  const headL = new THREE.BoxGeometry(0.38, 0.14, 0.08);
  headL.translate(-0.6, 0.68, 2.24);
  headParts.push(normalizeForMerge(headL));

  const headR = new THREE.BoxGeometry(0.38, 0.14, 0.08);
  headR.translate(0.6, 0.68, 2.24);
  headParts.push(normalizeForMerge(headR));

  const headlightGeo = mergeGeometries(headParts, false);
  for (const p of headParts) p.dispose();

  // 5. テールランプ / ブレーキランプ LED（-Z が後方）
  const tailParts: THREE.BufferGeometry[] = [];
  const tailBar = new THREE.BoxGeometry(1.56, 0.11, 0.08);
  tailBar.translate(0, 0.78, -2.24);
  tailParts.push(normalizeForMerge(tailBar));
  const taillightGeo = mergeGeometries(tailParts, false);
  for (const p of tailParts) p.dispose();

  // 6. 接地影（Contact Shadow プレーン）
  const shadowGeo = new THREE.PlaneGeometry(2.25, 4.95);
  shadowGeo.rotateX(-Math.PI / 2);
  shadowGeo.translate(0, 0.04, 0);

  // 7. 東京タクシー屋根行灯（JPN TAXI / 東京イエロータクシー用）
  const taxiRoofGeo = new THREE.BoxGeometry(0.42, 0.14, 0.22);
  taxiRoofGeo.translate(0, 1.52, 0.08);

  // 8. 都営バス / 東急バス専用ボックス車体（基準サイズ: 2.38m × 2.85m × 9.2m → スケール1でそのまま実寸路線バス）
  const busParts: THREE.BufferGeometry[] = [];
  const busMain = new THREE.BoxGeometry(2.38, 2.52, 9.2);
  busMain.translate(0, 1.66, 0);
  busParts.push(normalizeForMerge(busMain));
  const busAcPod = new THREE.BoxGeometry(1.55, 0.24, 3.2);
  busAcPod.translate(0, 3.04, 0.2);
  busParts.push(normalizeForMerge(busAcPod));
  const busBodyGeo = mergeGeometries(busParts, false);
  for (const p of busParts) p.dispose();

  // 9. 路線バス側面カラー帯＋前面オレンジ行先LED帯
  const busStripeParts: THREE.BufferGeometry[] = [];
  const sideBand = new THREE.BoxGeometry(2.43, 0.34, 9.05);
  sideBand.translate(0, 1.16, 0);
  busStripeParts.push(normalizeForMerge(sideBand));
  const destLed = new THREE.BoxGeometry(1.52, 0.28, 0.08);
  destLed.translate(0, 2.66, 4.62);
  busStripeParts.push(normalizeForMerge(destLed));
  const busStripeGeo = mergeGeometries(busStripeParts, false);
  for (const p of busStripeParts) p.dispose();

  return {
    bodyGeo,
    glassGeo,
    wheelGeo,
    headlightGeo,
    taillightGeo,
    shadowGeo,
    taxiRoofGeo,
    busBodyGeo,
    busStripeGeo,
  };
}

function extractBakedMeshGeometries(root: THREE.Object3D): Map<string, THREE.BufferGeometry> {
  root.updateMatrixWorld(true);
  const byName = new Map<string, THREE.BufferGeometry>();
  root.traverse((obj) => {
    const isMesh = obj instanceof THREE.Mesh && obj.geometry instanceof THREE.BufferGeometry;
    if (!isMesh) {
      return;
    }
    const geo = obj.geometry.clone();
    geo.applyMatrix4(obj.matrixWorld);
    if (!geo.getAttribute("normal")) {
      geo.computeVertexNormals();
    }
    byName.set(obj.name, geo);
  });
  return byName;
}

function resolveArchetypeKey(kind: NpcVehicleKind): NpcArchetypeKey {
  if (kind === "bus_toei" || kind === "bus_tokyu") {
    return "bus";
  }
  return kind;
}

function createSoftShadowTexture(): THREE.Texture | null {
  if (typeof document === "undefined") {
    return null;
  }
  const canvas = document.createElement("canvas");
  canvas.width = 128;
  canvas.height = 256;
  const ctx = canvas.getContext("2d");
  if (!ctx) {
    return null;
  }
  ctx.clearRect(0, 0, 128, 256);
  ctx.save();
  ctx.translate(64, 128);
  ctx.scale(1.0, 2.0);
  const grad = ctx.createRadialGradient(0, 0, 10, 0, 0, 58);
  grad.addColorStop(0.0, "rgba(4, 6, 12, 0.78)");
  grad.addColorStop(0.62, "rgba(4, 6, 12, 0.42)");
  grad.addColorStop(1.0, "rgba(4, 6, 12, 0.0)");
  ctx.fillStyle = grad;
  ctx.beginPath();
  ctx.arc(0, 0, 58, 0, Math.PI * 2);
  ctx.fill();
  ctx.restore();

  const tex = new THREE.CanvasTexture(canvas);
  tex.colorSpace = THREE.SRGBColorSpace;
  tex.needsUpdate = true;
  return tex;
}

/**
 * 既存の `LaneGraph` および `TrafficSignalController` に完全連動する
 * GPU インスタンシング NPC 交通車両システム (`NpcTrafficSystem`)。
 *
 * Why InstancedMesh 6 レイヤー構成にするか:
 * 60 台以上の交通車両を個別の Group/Mesh で生成するとドローコールが数百〜数千回増加してフレームレートを圧迫するため、
 * ボディ・ガラス・タイヤ・ヘッドライト・テールランプ・接地影の 6 つの InstancedMesh（合計 6 ドローコール）で
 * 渋谷・東京駅丸の内のリアルな交通流とブレーキランプ連動・信号停止を軽量に実現する。
 */
export class NpcTrafficSystem {
  public readonly group = new THREE.Group();
  public readonly maxVehicles: number;

  private readonly compiledEdges: CompiledLaneEdge[] = [];
  private readonly agents: NpcAgent[] = [];

  private readonly bodyInstanced: THREE.InstancedMesh;
  private readonly glassInstanced: THREE.InstancedMesh;
  private readonly wheelInstanced: THREE.InstancedMesh;
  private readonly headlightInstanced: THREE.InstancedMesh;
  private readonly taillightInstanced: THREE.InstancedMesh;
  private readonly shadowInstanced: THREE.InstancedMesh;
  private readonly taxiRoofInstanced: THREE.InstancedMesh;
  private readonly busBodyInstanced: THREE.InstancedMesh;
  private readonly busStripeInstanced: THREE.InstancedMesh;

  private readonly bodyMat: THREE.MeshStandardMaterial;
  private readonly glassMat: THREE.MeshStandardMaterial;
  private readonly trimMat: THREE.MeshStandardMaterial;
  private readonly metalMat: THREE.MeshStandardMaterial;
  private readonly busBodyMat: THREE.MeshStandardMaterial;
  private readonly headlightMat: THREE.MeshStandardMaterial;
  private readonly taillightMat: THREE.MeshStandardMaterial;
  private readonly taxiRoofMat: THREE.MeshStandardMaterial;
  private readonly busStripeMat: THREE.MeshStandardMaterial;
  private readonly busLedMat: THREE.MeshStandardMaterial;
  private readonly shadowTexture: THREE.Texture | null;

  private glbArchetypes: Record<NpcArchetypeKey, NpcArchetypeInstancedSet> | null = null;
  private glbGroup: THREE.Group | null = null;
  private readonly glbGeometries: THREE.BufferGeometry[] = [];
  private modelSource: NpcVehicleModelSource = "fallback_box";

  private readonly dummy = new THREE.Object3D();
  private readonly colorScratch = new THREE.Color();
  private readonly hiddenMatrix = new THREE.Matrix4().makeScale(0, 0, 0);
  private readonly signalStateCache = new Map<
    string,
    { axisA: string; axisB: string; isScramble: boolean }
  >();
  private readonly candidateEdgeIndices: number[] = [];
  private hasCompletedInitialSeed = false;
  private rngState = 20261210;
  private isDisposed = false;

  constructor(laneGraph: LaneGraph, options: NpcTrafficSystemOptions = {}) {
    this.group.name = "NpcTrafficSystemGroup";
    this.maxVehicles = Math.max(8, Math.min(96, options.maxVehicles ?? 56));

    this.compileLaneGraph(laneGraph);

    const {
      bodyGeo,
      glassGeo,
      wheelGeo,
      headlightGeo,
      taillightGeo,
      shadowGeo,
      taxiRoofGeo,
      busBodyGeo,
      busStripeGeo,
    } = buildNpcVehicleGeometries();

    this.bodyMat = new THREE.MeshStandardMaterial({
      color: 0xffffff,
      metalness: 0.72,
      roughness: 0.2,
      envMapIntensity: 1.45,
    });

    this.glassMat = new THREE.MeshStandardMaterial({
      color: 0x0b121c,
      metalness: 0.25,
      roughness: 0.08,
      envMapIntensity: 1.75,
    });

    this.trimMat = new THREE.MeshStandardMaterial({
      color: 0x16191f,
      metalness: 0.16,
      roughness: 0.78,
    });

    this.metalMat = new THREE.MeshStandardMaterial({
      color: 0xd8dee9,
      metalness: 0.88,
      roughness: 0.2,
      envMapIntensity: 1.5,
    });

    this.headlightMat = new THREE.MeshStandardMaterial({
      color: 0xf8fafc,
      emissive: 0xfff8e7,
      emissiveIntensity: 1.2,
      roughness: 0.15,
      metalness: 0.1,
    });

    this.taillightMat = new THREE.MeshStandardMaterial({
      color: 0xffffff,
      emissive: 0xff1a24,
      emissiveIntensity: 1.4,
      roughness: 0.2,
      metalness: 0.1,
    });

    this.shadowTexture = createSoftShadowTexture();
    const shadowMat = new THREE.MeshBasicMaterial({
      color: 0x05070c,
      ...(this.shadowTexture ? { map: this.shadowTexture } : {}),
      transparent: true,
      opacity: this.shadowTexture ? 0.85 : 0.35,
      depthWrite: false,
      polygonOffset: true,
      polygonOffsetFactor: -2,
      polygonOffsetUnits: -2,
    });

    this.taxiRoofMat = new THREE.MeshStandardMaterial({
      color: 0xfef3c7,
      emissive: new THREE.Color(0xffb830),
      emissiveIntensity: 0.45,
      roughness: 0.22,
      metalness: 0.1,
    });

    this.busBodyMat = new THREE.MeshStandardMaterial({
      color: 0xffffff,
      roughness: 0.32,
      metalness: 0.3,
      envMapIntensity: 1.25,
    });

    this.busStripeMat = new THREE.MeshStandardMaterial({
      color: 0xffffff,
      emissive: new THREE.Color(0x000000),
      emissiveIntensity: 0.0,
      roughness: 0.34,
      metalness: 0.18,
    });

    this.busLedMat = new THREE.MeshStandardMaterial({
      color: 0xffaa2b,
      emissive: new THREE.Color(0xff9a1f),
      emissiveIntensity: 0.95,
      roughness: 0.2,
      metalness: 0.1,
    });

    this.bodyInstanced = new THREE.InstancedMesh(bodyGeo, this.bodyMat, this.maxVehicles);
    this.glassInstanced = new THREE.InstancedMesh(glassGeo, this.glassMat, this.maxVehicles);
    this.wheelInstanced = new THREE.InstancedMesh(wheelGeo, this.trimMat, this.maxVehicles);
    this.headlightInstanced = new THREE.InstancedMesh(
      headlightGeo,
      this.headlightMat,
      this.maxVehicles,
    );
    this.taillightInstanced = new THREE.InstancedMesh(
      taillightGeo,
      this.taillightMat,
      this.maxVehicles,
    );
    this.shadowInstanced = new THREE.InstancedMesh(shadowGeo, shadowMat, this.maxVehicles);
    this.taxiRoofInstanced = new THREE.InstancedMesh(
      taxiRoofGeo,
      this.taxiRoofMat,
      this.maxVehicles,
    );
    this.busBodyInstanced = new THREE.InstancedMesh(busBodyGeo, this.busBodyMat, this.maxVehicles);
    this.busStripeInstanced = new THREE.InstancedMesh(
      busStripeGeo,
      this.busStripeMat,
      this.maxVehicles,
    );

    const allMeshes = [
      this.bodyInstanced,
      this.glassInstanced,
      this.wheelInstanced,
      this.headlightInstanced,
      this.taillightInstanced,
      this.shadowInstanced,
      this.taxiRoofInstanced,
      this.busBodyInstanced,
      this.busStripeInstanced,
    ];
    for (const mesh of allMeshes) {
      mesh.frustumCulled = false;
      mesh.instanceMatrix.setUsage(THREE.DynamicDrawUsage);
      mesh.castShadow = mesh === this.bodyInstanced || mesh === this.busBodyInstanced;
      mesh.receiveShadow = mesh === this.bodyInstanced || mesh === this.busBodyInstanced;
      this.group.add(mesh);
    }

    const tempColor = new THREE.Color();
    for (let i = 0; i < this.maxVehicles; i++) {
      const colorIdx = i % TOKYO_VEHICLE_PALETTE.length;
      const defaultBodyHex = TOKYO_VEHICLE_PALETTE[colorIdx];
      const isSuvOrVan = i % 5 === 0;
      const isCompact = i % 4 === 2;
      this.agents.push({
        active: false,
        vehicleKind: "sedan",
        edgeIndex: -1,
        arcS: 0,
        speedMps: 0,
        targetCruiseMps: 9.5 + (i % 5) * 1.1,
        braking: false,
        scaleX: isSuvOrVan ? 1.04 : isCompact ? 0.94 : 1.0,
        scaleY: isSuvOrVan ? 1.16 : isCompact ? 0.96 : 1.0,
        scaleZ: isSuvOrVan ? 1.05 : isCompact ? 0.9 : 1.0,
        colorIndex: colorIdx,
        bodyColorHex: defaultBodyHex,
        stripeColorHex: 0x15803d,
        worldX: 0,
        worldY: -100,
        worldZ: 0,
        yaw: 0,
        pitch: 0,
        inBridge: false,
        bridgeS: 0,
        bridgeLength: 0,
        bridgeStartX: 0,
        bridgeStartY: 0,
        bridgeStartZ: 0,
        bridgeEndX: 0,
        bridgeEndY: 0,
        bridgeEndZ: 0,
        bridgeNextEdgeIndex: -1,
        bridgeYaw: 0,
        bridgePitch: 0,
      });

      tempColor.setHex(defaultBodyHex);
      this.bodyInstanced.setColorAt(i, tempColor);
      this.busBodyInstanced.setColorAt(i, new THREE.Color(0xf1f5f9));
      this.busStripeInstanced.setColorAt(i, new THREE.Color(0x16a34a));
      this.taillightInstanced.setColorAt(i, TAIL_NORMAL_COLOR);
      for (const mesh of allMeshes) {
        mesh.setMatrixAt(i, this.hiddenMatrix);
      }
    }

    if (this.bodyInstanced.instanceColor) {
      this.bodyInstanced.instanceColor.needsUpdate = true;
    }
    if (this.busBodyInstanced.instanceColor) {
      this.busBodyInstanced.instanceColor.needsUpdate = true;
    }
    if (this.busStripeInstanced.instanceColor) {
      this.busStripeInstanced.instanceColor.needsUpdate = true;
    }
    if (this.taillightInstanced.instanceColor) {
      this.taillightInstanced.instanceColor.needsUpdate = true;
    }

    logger.info("city", "npc.traffic.init", "Initialized instanced NPC traffic system", {
      maxVehicles: this.maxVehicles,
      usableLaneEdges: this.compiledEdges.length,
    });

    const shouldLoadGlb = typeof window !== "undefined" && options.deferGlbLoads !== true;
    if (shouldLoadGlb) {
      void this.loadBlenderNpcVehiclesGlb();
    }
  }

  public getModelSource(): NpcVehicleModelSource {
    return this.modelSource;
  }

  /**
   * Blender で 360度収束モデリングした `npc_vehicles.glb` を非同期ロードし、
   * セダン・JPN TAXI・1BOX バン・都営/東急路線バスの全 4 車種を専用 InstancedMesh 群へ差し替える。
   */
  private async loadBlenderNpcVehiclesGlb(): Promise<void> {
    if (this.isDisposed) {
      return;
    }
    const url = assetManager.resolveAssetUrl("/models/npc_vehicles.glb");
    try {
      const loader = createGltfLoader({ withDraco: true });
      const gltf = await loader.loadAsync(url);
      if (this.isDisposed) {
        return;
      }
      this.applyLoadedGlbScene(gltf.scene);
    } catch (err) {
      logger.warn(
        "city",
        "npc.traffic.glb_fallback",
        "Failed to load npc_vehicles.glb; using fallback meshes",
        {
          url,
          error: err instanceof Error ? err.message : String(err),
        },
      );
    }
  }

  /**
   * ロード済み `npc_vehicles.glb` シーンから 4 車種（計 27 メッシュ部品）を抽出し、
   * GPU インスタンシング描画を Blender 精密モデルへ切り替える。
   */
  public applyLoadedGlbScene(scene: THREE.Object3D): boolean {
    if (this.isDisposed) {
      return false;
    }
    const geoMap = extractBakedMeshGeometries(scene);
    const requiredKeys = [
      "NpcSedan_Body",
      "NpcSedan_Glass",
      "NpcSedan_Trim",
      "NpcSedan_Metal",
      "NpcSedan_Headlight",
      "NpcSedan_Taillight",
      "NpcTaxi_Body",
      "NpcTaxi_Glass",
      "NpcTaxi_Trim",
      "NpcTaxi_Metal",
      "NpcTaxi_Headlight",
      "NpcTaxi_Taillight",
      "NpcTaxi_RoofSign",
      "NpcVan_Body",
      "NpcVan_Glass",
      "NpcVan_Trim",
      "NpcVan_Metal",
      "NpcVan_Headlight",
      "NpcVan_Taillight",
      "NpcBus_Body",
      "NpcBus_Glass",
      "NpcBus_Trim",
      "NpcBus_Metal",
      "NpcBus_Stripe",
      "NpcBus_LedDisplay",
      "NpcBus_Headlight",
      "NpcBus_Taillight",
    ] as const;

    const hasAllParts = requiredKeys.every((name) => geoMap.has(name));
    if (!hasAllParts) {
      for (const geo of geoMap.values()) {
        geo.dispose();
      }
      return false;
    }

    // 既存 GLB レイヤーがあれば先に破棄
    this.disposeGlbResources();

    const glbGroup = new THREE.Group();
    glbGroup.name = "NpcTrafficBlenderGlbGroup";

    const createInst = (
      geoName: (typeof requiredKeys)[number],
      mat: THREE.Material,
      castShadow = false,
    ): THREE.InstancedMesh => {
      const geo = geoMap.get(geoName)!;
      this.glbGeometries.push(geo);
      const inst = new THREE.InstancedMesh(geo, mat, this.maxVehicles);
      inst.name = `Instanced_${geoName}`;
      inst.frustumCulled = false;
      inst.instanceMatrix.setUsage(THREE.DynamicDrawUsage);
      inst.castShadow = castShadow;
      inst.receiveShadow = castShadow;
      for (let i = 0; i < this.maxVehicles; i++) {
        inst.setMatrixAt(i, this.hiddenMatrix);
      }
      inst.instanceMatrix.needsUpdate = true;
      glbGroup.add(inst);
      return inst;
    };

    const buildSet = (
      prefix: "NpcSedan" | "NpcTaxi" | "NpcVan" | "NpcBus",
      bodyMaterial: THREE.Material,
    ): NpcArchetypeInstancedSet => {
      const body = createInst(
        `${prefix}_Body` as (typeof requiredKeys)[number],
        bodyMaterial,
        true,
      );
      const glass = createInst(`${prefix}_Glass` as (typeof requiredKeys)[number], this.glassMat);
      const trim = createInst(`${prefix}_Trim` as (typeof requiredKeys)[number], this.trimMat);
      const metal = createInst(`${prefix}_Metal` as (typeof requiredKeys)[number], this.metalMat);
      const headlight = createInst(
        `${prefix}_Headlight` as (typeof requiredKeys)[number],
        this.headlightMat,
      );
      const taillight = createInst(
        `${prefix}_Taillight` as (typeof requiredKeys)[number],
        this.taillightMat,
      );
      const allMeshes: THREE.InstancedMesh[] = [body, glass, trim, metal, headlight, taillight];
      let taxiRoof: THREE.InstancedMesh | undefined;
      let busStripe: THREE.InstancedMesh | undefined;
      let busLed: THREE.InstancedMesh | undefined;
      if (prefix === "NpcTaxi") {
        taxiRoof = createInst("NpcTaxi_RoofSign", this.taxiRoofMat);
        allMeshes.push(taxiRoof);
      }
      if (prefix === "NpcBus") {
        busStripe = createInst("NpcBus_Stripe", this.busStripeMat);
        busLed = createInst("NpcBus_LedDisplay", this.busLedMat);
        allMeshes.push(busStripe, busLed);
      }
      return {
        body,
        glass,
        trim,
        metal,
        headlight,
        taillight,
        taxiRoof,
        busStripe,
        busLed,
        allMeshes,
      };
    };

    // 使用しなかった余剰ジオメトリがあれば解放
    const usedSet = new Set<string>(requiredKeys);
    for (const [k, geo] of geoMap.entries()) {
      if (!usedSet.has(k)) {
        geo.dispose();
      }
    }

    this.glbArchetypes = {
      sedan: buildSet("NpcSedan", this.bodyMat),
      taxi: buildSet("NpcTaxi", this.bodyMat),
      van: buildSet("NpcVan", this.bodyMat),
      bus: buildSet("NpcBus", this.busBodyMat),
    };
    this.glbGroup = glbGroup;
    this.group.add(glbGroup);
    this.modelSource = "blender_glb";

    // フォールバックの箱メッシュは影プレーンだけ残して完全非表示化
    this.bodyInstanced.visible = false;
    this.glassInstanced.visible = false;
    this.wheelInstanced.visible = false;
    this.headlightInstanced.visible = false;
    this.taillightInstanced.visible = false;
    this.taxiRoofInstanced.visible = false;
    this.busBodyInstanced.visible = false;
    this.busStripeInstanced.visible = false;

    // すでに稼働中の全車両カラー・ブレーキ灯・姿勢を即時引き継ぐ
    for (let i = 0; i < this.agents.length; i++) {
      const agent = this.agents[i];
      this.syncAgentColorsToInstances(i, agent);
      if (agent.active) {
        this.writeAgentMatrices(i, agent);
      } else {
        this.setAgentHidden(i);
      }
    }
    this.markAllGlbInstanceBuffersDirty(true);

    logger.info(
      "city",
      "npc.traffic.glb_loaded",
      "Switched NPC traffic to Blender sculpted GLB fleet",
      {
        archetypes: ["NpcSedan", "NpcTaxi", "NpcVan", "NpcBus"],
        meshCount: requiredKeys.length,
      },
    );
    return true;
  }

  private syncAgentColorsToInstances(index: number, agent: NpcAgent): void {
    this.colorScratch.setHex(agent.bodyColorHex);
    const isBus = agent.vehicleKind === "bus_toei" || agent.vehicleKind === "bus_tokyu";
    if (isBus) {
      this.busBodyInstanced.setColorAt(index, this.colorScratch);
      this.colorScratch.setHex(agent.stripeColorHex);
      this.busStripeInstanced.setColorAt(index, this.colorScratch);
      if (this.busBodyInstanced.instanceColor)
        this.busBodyInstanced.instanceColor.needsUpdate = true;
      if (this.busStripeInstanced.instanceColor)
        this.busStripeInstanced.instanceColor.needsUpdate = true;
    } else {
      this.bodyInstanced.setColorAt(index, this.colorScratch);
      if (this.bodyInstanced.instanceColor) this.bodyInstanced.instanceColor.needsUpdate = true;
    }

    if (this.glbArchetypes) {
      const key = resolveArchetypeKey(agent.vehicleKind);
      const set = this.glbArchetypes[key];
      this.colorScratch.setHex(agent.bodyColorHex);
      set.body.setColorAt(index, this.colorScratch);
      if (set.body.instanceColor) set.body.instanceColor.needsUpdate = true;
      if (set.busStripe) {
        this.colorScratch.setHex(agent.stripeColorHex);
        set.busStripe.setColorAt(index, this.colorScratch);
        if (set.busStripe.instanceColor) set.busStripe.instanceColor.needsUpdate = true;
      }
      const tailColor = agent.braking ? BRAKE_ON_COLOR : TAIL_NORMAL_COLOR;
      set.taillight.setColorAt(index, tailColor);
      if (set.taillight.instanceColor) set.taillight.instanceColor.needsUpdate = true;
    }
  }

  private syncAgentTaillightColor(index: number, color: THREE.Color): void {
    this.taillightInstanced.setColorAt(index, color);
    if (this.glbArchetypes) {
      this.glbArchetypes.sedan.taillight.setColorAt(index, color);
      this.glbArchetypes.taxi.taillight.setColorAt(index, color);
      this.glbArchetypes.van.taillight.setColorAt(index, color);
      this.glbArchetypes.bus.taillight.setColorAt(index, color);
    }
  }

  private writeAgentMatrices(index: number, agent: NpcAgent): void {
    const isBus = agent.vehicleKind === "bus_toei" || agent.vehicleKind === "bus_tokyu";
    const isTaxi = agent.vehicleKind === "taxi";

    this.dummy.position.set(agent.worldX, agent.worldY, agent.worldZ);
    this.dummy.rotation.set(agent.pitch, agent.yaw, 0, "YXZ");

    if (this.glbArchetypes) {
      const activeKey = resolveArchetypeKey(agent.vehicleKind);
      // Blender GLB は全 4 車種とも実寸 1:1 モデリング済みのため、バス/タクシー/バンは等倍、セダンのみ自然な微差
      if (activeKey === "sedan") {
        const isCompact = index % 4 === 2;
        this.dummy.scale.set(
          isCompact ? 0.95 : 1.0,
          isCompact ? 0.97 : 1.0,
          isCompact ? 0.94 : 1.0,
        );
      } else {
        this.dummy.scale.set(1, 1, 1);
      }
      this.dummy.updateMatrix();

      const keys: readonly NpcArchetypeKey[] = ["sedan", "taxi", "van", "bus"];
      for (let k = 0; k < keys.length; k++) {
        const key = keys[k];
        const set = this.glbArchetypes[key];
        const mat = key === activeKey ? this.dummy.matrix : this.hiddenMatrix;
        for (let m = 0; m < set.allMeshes.length; m++) {
          set.allMeshes[m].setMatrixAt(index, mat);
        }
      }

      // 接地コンタクトシャドウ（車種ごとの足跡サイズに合わせる）
      if (activeKey === "bus") {
        this.dummy.scale.set(1.16, 1.0, 1.96);
      } else if (activeKey === "van") {
        this.dummy.scale.set(0.98, 1.0, 1.02);
      } else if (activeKey === "taxi") {
        this.dummy.scale.set(0.96, 1.0, 0.95);
      } else {
        this.dummy.scale.set(0.98, 1.0, 0.98);
      }
      this.dummy.updateMatrix();
      this.shadowInstanced.setMatrixAt(index, this.dummy.matrix);
      return;
    }

    if (isBus) {
      this.dummy.scale.set(1, 1, 1);
      this.dummy.updateMatrix();
      this.busBodyInstanced.setMatrixAt(index, this.dummy.matrix);
      this.busStripeInstanced.setMatrixAt(index, this.dummy.matrix);
      this.bodyInstanced.setMatrixAt(index, this.hiddenMatrix);
      this.glassInstanced.setMatrixAt(index, this.hiddenMatrix);
      this.taxiRoofInstanced.setMatrixAt(index, this.hiddenMatrix);

      this.dummy.scale.set(agent.scaleX, 1.15, agent.scaleZ);
      this.dummy.updateMatrix();
      this.wheelInstanced.setMatrixAt(index, this.dummy.matrix);
      this.headlightInstanced.setMatrixAt(index, this.dummy.matrix);
      this.taillightInstanced.setMatrixAt(index, this.dummy.matrix);
      this.shadowInstanced.setMatrixAt(index, this.dummy.matrix);
    } else {
      this.dummy.scale.set(agent.scaleX, agent.scaleY, agent.scaleZ);
      this.dummy.updateMatrix();
      this.bodyInstanced.setMatrixAt(index, this.dummy.matrix);
      this.glassInstanced.setMatrixAt(index, this.dummy.matrix);
      this.wheelInstanced.setMatrixAt(index, this.dummy.matrix);
      this.headlightInstanced.setMatrixAt(index, this.dummy.matrix);
      this.taillightInstanced.setMatrixAt(index, this.dummy.matrix);
      this.shadowInstanced.setMatrixAt(index, this.dummy.matrix);
      this.taxiRoofInstanced.setMatrixAt(index, isTaxi ? this.dummy.matrix : this.hiddenMatrix);
      this.busBodyInstanced.setMatrixAt(index, this.hiddenMatrix);
      this.busStripeInstanced.setMatrixAt(index, this.hiddenMatrix);
    }
  }

  private markAllGlbInstanceBuffersDirty(includeColors: boolean): void {
    if (!this.glbArchetypes) {
      return;
    }
    const sets = [
      this.glbArchetypes.sedan,
      this.glbArchetypes.taxi,
      this.glbArchetypes.van,
      this.glbArchetypes.bus,
    ];
    for (let s = 0; s < sets.length; s++) {
      const set = sets[s];
      for (let m = 0; m < set.allMeshes.length; m++) {
        set.allMeshes[m].instanceMatrix.needsUpdate = true;
      }
      if (includeColors) {
        if (set.body.instanceColor) set.body.instanceColor.needsUpdate = true;
        if (set.busStripe?.instanceColor) set.busStripe.instanceColor.needsUpdate = true;
        if (set.taillight.instanceColor) set.taillight.instanceColor.needsUpdate = true;
      }
    }
  }

  private disposeGlbResources(): void {
    if (this.glbGroup) {
      this.glbGroup.removeFromParent();
      this.glbGroup = null;
    }
    for (let i = 0; i < this.glbGeometries.length; i++) {
      this.glbGeometries[i].dispose();
    }
    this.glbGeometries.length = 0;
    this.glbArchetypes = null;
  }

  private nextRand(): number {
    // 決定論的 LCG 乱数（テスト再現性確保）
    this.rngState = (this.rngState * 1664525 + 1013904223) >>> 0;
    return this.rngState / 0x100000000;
  }

  private compileLaneGraph(laneGraph: LaneGraph): void {
    const validEdges = laneGraph.edges.filter((edge) => {
      if (edge.samples.length < 2) return false;
      const first = edge.samples[0];
      const last = edge.samples[edge.samples.length - 1];
      return last.s - first.s >= 22.0;
    });

    for (const edge of validEdges) {
      const first = edge.samples[0];
      const last = edge.samples[edge.samples.length - 1];
      const mid = edge.samples[Math.floor(edge.samples.length / 2)];
      const totalLength = Math.max(1.0, last.s - first.s);
      const signalAxis: "axis_a" | "axis_b" =
        Math.abs(last.tz) >= Math.abs(last.tx) ? "axis_a" : "axis_b";
      this.compiledEdges.push({
        edge,
        totalLength,
        centerX: mid.x,
        centerZ: mid.z,
        startX: first.x,
        startY: first.y,
        startZ: first.z,
        endX: last.x,
        endY: last.y,
        endZ: last.z,
        endTx: last.tx,
        endTz: last.tz,
        signalAxis,
        nextEdgeIndices: [],
      });
    }

    // エッジ間の接続候補を構築（終端と始端が近く、逆走にならないエッジを接続）
    for (let i = 0; i < this.compiledEdges.length; i++) {
      const a = this.compiledEdges[i];
      for (let j = 0; j < this.compiledEdges.length; j++) {
        if (i === j) continue;
        const b = this.compiledEdges[j];
        const sameJunction =
          a.edge.endJunctionId !== null && a.edge.endJunctionId === b.edge.startJunctionId;
        const dist = Math.hypot(a.endX - b.startX, a.endZ - b.startZ);
        const isReachable = (sameJunction && dist < 48.0) || dist < 18.0;
        if (!isReachable) continue;

        const bStart = b.edge.samples[0];
        const dirDot = a.endTx * bStart.tx + a.endTz * bStart.tz;
        if (dirDot > -0.25) {
          a.nextEdgeIndices.push(j);
        }
      }
    }
  }

  private sampleEdgePose(
    edge: LaneGraphEdge,
    arcS: number,
  ): { x: number; y: number; z: number; yaw: number; pitch: number; tx: number; tz: number } {
    const samples: ReadonlyArray<LaneCenterlineSample> = edge.samples;
    const first = samples[0];
    const last = samples[samples.length - 1];
    const targetS = Math.max(first.s, Math.min(last.s, first.s + arcS));

    let lo = 0;
    let hi = samples.length - 1;
    while (lo <= hi) {
      const mid = (lo + hi) >> 1;
      if (samples[mid].s < targetS) {
        lo = mid + 1;
      } else {
        hi = mid - 1;
      }
    }
    const i0 = Math.max(0, lo - 1);
    const i1 = Math.min(samples.length - 1, lo);
    const s0 = samples[i0];
    const s1 = samples[i1];
    const span = s1.s - s0.s;
    const r = span > 1e-4 ? (targetS - s0.s) / span : 0;

    const x = s0.x + (s1.x - s0.x) * r;
    const y = s0.y + (s1.y - s0.y) * r;
    const z = s0.z + (s1.z - s0.z) * r;
    const tx = s0.tx + (s1.tx - s0.tx) * r;
    const tz = s0.tz + (s1.tz - s0.tz) * r;
    const yaw = Math.atan2(tx, tz);
    const horizDist = Math.max(0.01, Math.hypot(s1.x - s0.x, s1.z - s0.z));
    const pitch = i0 === i1 ? 0 : -Math.atan2(s1.y - s0.y, horizDist);

    return { x, y, z, yaw, pitch, tx, tz };
  }

  private collectSpawnCandidates(playerPos: THREE.Vector3): void {
    this.candidateEdgeIndices.length = 0;
    const radius = NPC_SPAWN_EXCLUSION_SPEC.candidateEdgeRadiusM;
    for (let i = 0; i < this.compiledEdges.length; i++) {
      const ce = this.compiledEdges[i];
      const dStart = Math.hypot(ce.startX - playerPos.x, ce.startZ - playerPos.z);
      const dCenter = Math.hypot(ce.centerX - playerPos.x, ce.centerZ - playerPos.z);
      const dEnd = Math.hypot(ce.endX - playerPos.x, ce.endZ - playerPos.z);
      const minDist = Math.min(dStart, dCenter, dEnd);
      if (minDist <= radius) {
        this.candidateEdgeIndices.push(i);
      }
    }
  }

  private tryRespawnAgent(
    agentIndex: number,
    playerPos: THREE.Vector3,
    playerForward?: THREE.Vector3,
    cameraPos?: THREE.Vector3,
    cameraForward?: THREE.Vector3,
    timeOfDay: TimeOfDay = "day",
  ): void {
    const agent = this.agents[agentIndex];
    if (this.candidateEdgeIndices.length === 0) {
      agent.active = false;
      agent.inBridge = false;
      return;
    }

    for (let attempt = 0; attempt < 24; attempt++) {
      const edgeIdx =
        this.candidateEdgeIndices[Math.floor(this.nextRand() * this.candidateEdgeIndices.length)];
      const ce = this.compiledEdges[edgeIdx];
      const arcS = this.nextRand() * Math.max(4.0, ce.totalLength - 10.0);

      // 行き止まりエッジの終端手前では即消滅を避けるためリスポーンしない
      const isDeadEndTooClose =
        ce.nextEdgeIndices.length === 0 && ce.totalLength >= 45.0 && ce.totalLength - arcS < 40.0;
      if (isDeadEndTooClose) {
        continue;
      }

      const pose = this.sampleEdgePose(ce.edge, arcS);
      const distToPlayer = Math.hypot(pose.x - playerPos.x, pose.z - playerPos.z);
      const isOutsideActiveRadius = distToPlayer > NPC_SPAWN_EXCLUSION_SPEC.maxActiveRadiusM;
      if (isOutsideActiveRadius) {
        continue;
      }

      // プレイヤーの目の前（視界コーン・進行方向・近傍安全半径）への突然出現を禁止する
      const isBlockedInView = isNpcSpawnBlockedByView(
        pose.x,
        pose.z,
        playerPos,
        playerForward,
        cameraPos,
        cameraForward,
      );
      if (isBlockedInView) {
        continue;
      }

      // 他 NPC との重なり回避
      let overlaps = false;
      for (let j = 0; j < this.agents.length; j++) {
        if (j === agentIndex || !this.agents[j].active) continue;
        const other = this.agents[j];
        if (
          Math.hypot(pose.x - other.worldX, pose.z - other.worldZ) <
          NPC_SPAWN_EXCLUSION_SPEC.minInterAgentGapM
        ) {
          overlaps = true;
          break;
        }
      }
      if (overlaps) continue;

      const limitMps = Math.max(5.5, Math.min(16.0, (ce.edge.speedLimit * 1000) / 3600));
      // 道路交通センサスに基づく路線別車種比率の適用（都営バス / 東急バス / JPN TAXI / 商用バン / 一般乗用車）
      const census = resolveTrafficCensusProfile(ce.edge.roadId, timeOfDay);
      const kindRoll = this.nextRand();
      const isWestSideTokyuArea = pose.x < -380;
      let nextKind: NpcVehicleKind = "sedan";
      if (kindRoll < census.busRatio && ce.totalLength >= 42.0) {
        nextKind = isWestSideTokyuArea && this.nextRand() < 0.65 ? "bus_tokyu" : "bus_toei";
      } else if (kindRoll < census.busRatio + census.taxiRatio) {
        nextKind = "taxi";
      } else if (kindRoll < census.busRatio + census.taxiRatio + census.heavyRatio) {
        nextKind = "van";
      }

      agent.vehicleKind = nextKind;
      if (nextKind === "bus_toei") {
        agent.scaleX = 1.32;
        agent.scaleY = 1.0;
        agent.scaleZ = 2.04;
        agent.bodyColorHex = 0xf3f5f0; // 都営バス アイボリー
        agent.stripeColorHex = 0x15803d; // 都営グリーン
      } else if (nextKind === "bus_tokyu") {
        agent.scaleX = 1.32;
        agent.scaleY = 1.0;
        agent.scaleZ = 2.04;
        agent.bodyColorHex = 0xd4dae2; // 東急バス メタリックシルバー
        agent.stripeColorHex = 0xdc2626; // 東急レッド帯
      } else if (nextKind === "taxi") {
        agent.scaleX = 0.99;
        agent.scaleY = 1.12;
        agent.scaleZ = 0.98;
        const isYellowTaxi = this.nextRand() < 0.28;
        agent.bodyColorHex = isYellowTaxi ? 0xd99b1e : 0x182742; // JPN TAXI 深藍 or 東京イエロー
      } else if (nextKind === "van") {
        agent.scaleX = 1.03;
        agent.scaleY = 1.28;
        agent.scaleZ = 1.06;
        agent.bodyColorHex = this.nextRand() < 0.7 ? 0xeef2f6 : 0xb4beca;
      } else {
        const isCompact = agentIndex % 4 === 2;
        agent.scaleX = isCompact ? 0.94 : 1.0;
        agent.scaleY = isCompact ? 0.96 : 1.02;
        agent.scaleZ = isCompact ? 0.9 : 1.0;
        agent.bodyColorHex = TOKYO_VEHICLE_PALETTE[agent.colorIndex];
      }
      this.syncAgentColorsToInstances(agentIndex, agent);

      const isBus = nextKind === "bus_toei" || nextKind === "bus_tokyu";
      agent.active = true;
      agent.inBridge = false;
      agent.edgeIndex = edgeIdx;
      agent.arcS = arcS;
      agent.targetCruiseMps = limitMps * (isBus ? 0.72 : 0.78 + this.nextRand() * 0.28);
      agent.speedMps = agent.targetCruiseMps * 0.65;
      agent.braking = false;
      agent.worldX = pose.x;
      agent.worldY = pose.y;
      agent.worldZ = pose.z;
      agent.yaw = pose.yaw;
      agent.pitch = pose.pitch;
      return;
    }
    // 視界外に安全な候補が見つからない場合でも絶対に目の前には出現させず非表示維持する
    agent.active = false;
    agent.inBridge = false;
  }

  /**
   * エリア切替やテレポート時に全 NPC 車両を一旦クリアし、次回更新で新しいエリア周辺から再シードする。
   */
  public clearAllAgents(): void {
    this.hasCompletedInitialSeed = false;
    for (let i = 0; i < this.agents.length; i++) {
      const agent = this.agents[i];
      agent.active = false;
      agent.inBridge = false;
      agent.edgeIndex = -1;
      agent.worldY = -100;
      this.setAgentHidden(i);
    }
    this.bodyInstanced.instanceMatrix.needsUpdate = true;
    this.glassInstanced.instanceMatrix.needsUpdate = true;
    this.wheelInstanced.instanceMatrix.needsUpdate = true;
    this.headlightInstanced.instanceMatrix.needsUpdate = true;
    this.taillightInstanced.instanceMatrix.needsUpdate = true;
    this.shadowInstanced.instanceMatrix.needsUpdate = true;
    this.taxiRoofInstanced.instanceMatrix.needsUpdate = true;
    this.busBodyInstanced.instanceMatrix.needsUpdate = true;
    this.busStripeInstanced.instanceMatrix.needsUpdate = true;
    this.markAllGlbInstanceBuffersDirty(false);
  }

  /**
   * 稼働中の車種別内訳（セダン・JPN TAXI・商用バン・都営バス・東急バス）を返す。
   */
  public getFleetBreakdown(): Record<NpcVehicleKind, number> {
    const counts: Record<NpcVehicleKind, number> = {
      sedan: 0,
      taxi: 0,
      van: 0,
      bus_toei: 0,
      bus_tokyu: 0,
    };
    for (let i = 0; i < this.agents.length; i++) {
      const a = this.agents[i];
      if (a.active) {
        counts[a.vehicleKind] += 1;
      }
    }
    return counts;
  }

  /**
   * アクティブな全 NPC 車両の現在ワールド姿勢一覧を返す（検証・監査用）。
   */
  public getActiveAgentPoses(): Array<{
    id: number;
    x: number;
    y: number;
    z: number;
    yaw: number;
    inBridge: boolean;
  }> {
    const poses: Array<{
      id: number;
      x: number;
      y: number;
      z: number;
      yaw: number;
      inBridge: boolean;
    }> = [];
    for (let i = 0; i < this.agents.length; i++) {
      const agent = this.agents[i];
      if (!agent.active) {
        continue;
      }
      poses.push({
        id: i,
        x: agent.worldX,
        y: agent.worldY,
        z: agent.worldZ,
        yaw: agent.yaw,
        inBridge: agent.inBridge,
      });
    }
    return poses;
  }

  private isRedSignalForEdge(ce: CompiledLaneEdge): boolean {
    const junctionId = ce.edge.endJunctionId;
    if (!junctionId) return false;
    const state = this.signalStateCache.get(junctionId);
    if (!state) return false;
    if (state.isScramble && state.axisA === "red" && state.axisB === "red") {
      return true;
    }
    const aspect = ce.signalAxis === "axis_a" ? state.axisA : state.axisB;
    return aspect === "red" || aspect === "yellow";
  }

  public getActiveCount(): number {
    let count = 0;
    for (const a of this.agents) {
      if (a.active) count++;
    }
    return count;
  }

  /**
   * プレイヤー自車とアクティブな NPC 車両との 2D OBB（分離軸定理）接触・近接距離をゼロアロケーションで判定する。
   */
  public checkPlayerProximity(
    playerX: number,
    playerZ: number,
    playerYawRad: number,
    playerHalfWidthM = 0.92,
    playerHalfLengthM = 2.36,
  ): { collided: boolean; nearestDistanceM: number; collidedAgentSpeedKmh: number } {
    if (this.isDisposed) {
      return { collided: false, nearestDistanceM: Infinity, collidedAgentSpeedKmh: 0 };
    }

    const pFwdX = Math.sin(playerYawRad);
    const pFwdZ = Math.cos(playerYawRad);
    const pRightX = pFwdZ;
    const pRightZ = -pFwdX;

    let nearestDistanceM = Infinity;
    let collided = false;
    let collidedAgentSpeedKmh = 0;

    for (let i = 0; i < this.agents.length; i++) {
      const agent = this.agents[i];
      if (!agent.active) {
        continue;
      }

      const dx = agent.worldX - playerX;
      const dz = agent.worldZ - playerZ;
      const centerDist = Math.hypot(dx, dz);
      if (centerDist < nearestDistanceM) {
        nearestDistanceM = centerDist;
      }
      const isTooFarForCollision = centerDist > 15.0;
      if (isTooFarForCollision) {
        continue;
      }

      const aFwdX = Math.sin(agent.yaw);
      const aFwdZ = Math.cos(agent.yaw);
      const aRightX = aFwdZ;
      const aRightZ = -aFwdX;
      const aHalfW = 0.89 * agent.scaleX;
      const aHalfL = 2.23 * agent.scaleZ;

      const overlapsOnAxis = (ax: number, az: number): boolean => {
        const distProj = Math.abs(dx * ax + dz * az);
        const pRadius =
          Math.abs(pFwdX * ax + pFwdZ * az) * playerHalfLengthM +
          Math.abs(pRightX * ax + pRightZ * az) * playerHalfWidthM;
        const aRadius =
          Math.abs(aFwdX * ax + aFwdZ * az) * aHalfL +
          Math.abs(aRightX * ax + aRightZ * az) * aHalfW;
        return distProj <= pRadius + aRadius;
      };

      const isObbColliding =
        overlapsOnAxis(pFwdX, pFwdZ) &&
        overlapsOnAxis(pRightX, pRightZ) &&
        overlapsOnAxis(aFwdX, aFwdZ) &&
        overlapsOnAxis(aRightX, aRightZ);

      if (isObbColliding) {
        collided = true;
        const speedKmh = agent.speedMps * 3.6;
        if (speedKmh > collidedAgentSpeedKmh) {
          collidedAgentSpeedKmh = speedKmh;
        }
      }
    }

    return { collided, nearestDistanceM, collidedAgentSpeedKmh };
  }

  public update(params: NpcTrafficUpdateParams): void {
    if (this.isDisposed || this.compiledEdges.length === 0) {
      return;
    }
    const dt = Math.max(0.0, Math.min(0.1, params.dt));
    const {
      playerPos,
      playerForward,
      cameraPos,
      cameraForward,
      headlightsOn,
      nightFactor,
      timeOfDay = "day",
      trafficSignalController,
    } = params;

    // 信号フェーズの軽量スナップショット更新
    this.signalStateCache.clear();
    if (trafficSignalController) {
      const summaries = trafficSignalController.getIntersectionSummaries();
      for (const s of summaries) {
        this.signalStateCache.set(s.intersectionId, {
          axisA: s.currentState.axisA.vehicle,
          axisB: s.currentState.axisB.vehicle,
          isScramble: s.isScramble,
        });
      }
    }

    // 時間帯・天候に応じてヘッドライト＆テールランプ＆タクシー行灯＆バス行先LEDの HDR 発光強度を同期（Bloom と連動）
    this.headlightMat.emissiveIntensity = headlightsOn ? 3.8 + nightFactor * 2.2 : 0.45;
    this.taillightMat.emissiveIntensity = headlightsOn ? 2.6 + nightFactor * 1.6 : 1.1;
    this.taxiRoofMat.emissiveIntensity = headlightsOn ? 1.85 + nightFactor * 1.2 : 0.38;
    this.busLedMat.emissiveIntensity = headlightsOn ? 1.85 + nightFactor * 1.1 : 0.85;

    this.collectSpawnCandidates(playerPos);
    const maxActiveDist = NPC_SPAWN_EXCLUSION_SPEC.maxActiveDistM;
    const spawnBudgetThisFrame = this.hasCompletedInitialSeed
      ? NPC_SPAWN_EXCLUSION_SPEC.maxRespawnsPerFrameAfterSeed
      : this.agents.length;
    let respawnsThisFrame = 0;
    let tailColorDirty = false;

    const respawnWithBudget = (agentIndex: number, agent: NpcAgent): boolean => {
      const canSpawn = respawnsThisFrame < spawnBudgetThisFrame;
      if (!canSpawn) {
        agent.active = false;
        agent.inBridge = false;
        return false;
      }
      this.tryRespawnAgent(
        agentIndex,
        playerPos,
        playerForward,
        cameraPos,
        cameraForward,
        timeOfDay,
      );
      if (agent.active) {
        respawnsThisFrame += 1;
        return true;
      }
      return false;
    };

    for (let i = 0; i < this.agents.length; i++) {
      const agent = this.agents[i];
      if (!agent.active) {
        if (!respawnWithBudget(i, agent)) {
          this.setAgentHidden(i);
          continue;
        }
      } else {
        const distToPlayer = Math.hypot(agent.worldX - playerPos.x, agent.worldZ - playerPos.z);
        if (distToPlayer > maxActiveDist) {
          if (!respawnWithBudget(i, agent)) {
            this.setAgentHidden(i);
            continue;
          }
        }
      }

      if (agent.inBridge) {
        let desiredSpeed = agent.targetCruiseMps;
        const toPlayerX = playerPos.x - agent.worldX;
        const toPlayerZ = playerPos.z - agent.worldZ;
        const fwdX = Math.sin(agent.yaw);
        const fwdZ = Math.cos(agent.yaw);
        const forwardProj = toPlayerX * fwdX + toPlayerZ * fwdZ;
        const lateralOffset = Math.abs(toPlayerX * fwdZ - toPlayerZ * fwdX);
        if (forwardProj > 0.0 && forwardProj < 16.0 && lateralOffset < 2.3) {
          const safeSpeed = forwardProj <= 7.8 ? 0.0 : ((forwardProj - 7.8) / 8.2) * desiredSpeed;
          desiredSpeed = Math.min(desiredSpeed, safeSpeed);
        }

        const accelRate = desiredSpeed < agent.speedMps ? 7.5 : 3.2;
        const nextSpeed =
          agent.speedMps +
          Math.sign(desiredSpeed - agent.speedMps) *
            Math.min(Math.abs(desiredSpeed - agent.speedMps), accelRate * dt);
        const isBrakingNow = desiredSpeed < agent.speedMps - 0.35 || nextSpeed < 0.8;
        if (agent.braking !== isBrakingNow) {
          agent.braking = isBrakingNow;
          this.syncAgentTaillightColor(
            i,
            isBrakingNow ? BRAKE_ON_COLOR : headlightsOn ? TAIL_NORMAL_COLOR : TAIL_DAY_OFF_COLOR,
          );
          tailColorDirty = true;
        }

        agent.speedMps = Math.max(0.0, nextSpeed);
        agent.bridgeS += agent.speedMps * dt;

        const hasFinishedBridge = agent.bridgeS >= agent.bridgeLength;
        if (hasFinishedBridge) {
          const overshootS = Math.max(0, agent.bridgeS - agent.bridgeLength);
          agent.inBridge = false;
          agent.edgeIndex = agent.bridgeNextEdgeIndex;
          agent.arcS = overshootS;
          const activeEdge = this.compiledEdges[agent.edgeIndex];
          const pose = this.sampleEdgePose(activeEdge.edge, agent.arcS);
          agent.worldX = pose.x;
          agent.worldY = pose.y;
          agent.worldZ = pose.z;
          agent.yaw = pose.yaw;
          agent.pitch = pose.pitch;
        } else {
          const t = agent.bridgeLength > 1e-4 ? agent.bridgeS / agent.bridgeLength : 1.0;
          agent.worldX = agent.bridgeStartX + (agent.bridgeEndX - agent.bridgeStartX) * t;
          agent.worldY = agent.bridgeStartY + (agent.bridgeEndY - agent.bridgeStartY) * t;
          agent.worldZ = agent.bridgeStartZ + (agent.bridgeEndZ - agent.bridgeStartZ) * t;
          agent.yaw = agent.bridgeYaw;
          agent.pitch = agent.bridgePitch;
        }
      } else {
        const curEdge = this.compiledEdges[agent.edgeIndex];
        const remainingToEnd = curEdge.totalLength - agent.arcS;

        // 1. 信号停止判定（停止線手前 3m〜18m の区間で赤・黄なら減速停止）
        let desiredSpeed = agent.targetCruiseMps;
        if (remainingToEnd < 18.0 && remainingToEnd > 1.5 && this.isRedSignalForEdge(curEdge)) {
          const stopDist = Math.max(0.0, remainingToEnd - 4.0);
          desiredSpeed = Math.min(desiredSpeed, stopDist * 0.9);
        }

        // 2. 同一車線の先行 NPC との車間距離制御
        for (let j = 0; j < this.agents.length; j++) {
          if (i === j || !this.agents[j].active || this.agents[j].inBridge) continue;
          const other = this.agents[j];
          if (other.edgeIndex !== agent.edgeIndex) continue;
          const gap = other.arcS - agent.arcS;
          if (gap > 0.0 && gap < 16.0) {
            const safeSpeed = gap <= 7.5 ? 0.0 : ((gap - 7.5) / 8.5) * other.speedMps;
            desiredSpeed = Math.min(desiredSpeed, safeSpeed);
          }
        }

        // 3. プレイヤー自車との前方衝突回避（自車の直前・進行方向上にいる場合のみ減速）
        const toPlayerX = playerPos.x - agent.worldX;
        const toPlayerZ = playerPos.z - agent.worldZ;
        const fwdX = Math.sin(agent.yaw);
        const fwdZ = Math.cos(agent.yaw);
        const forwardProj = toPlayerX * fwdX + toPlayerZ * fwdZ;
        const lateralOffset = Math.abs(toPlayerX * fwdZ - toPlayerZ * fwdX);
        if (forwardProj > 0.0 && forwardProj < 16.0 && lateralOffset < 2.3) {
          const safeSpeed = forwardProj <= 7.8 ? 0.0 : ((forwardProj - 7.8) / 8.2) * desiredSpeed;
          desiredSpeed = Math.min(desiredSpeed, safeSpeed);
        }

        // 4. 加減速シミュレーション
        const accelRate = desiredSpeed < agent.speedMps ? 7.5 : 3.2;
        const nextSpeed =
          agent.speedMps +
          Math.sign(desiredSpeed - agent.speedMps) *
            Math.min(Math.abs(desiredSpeed - agent.speedMps), accelRate * dt);
        const isBrakingNow = desiredSpeed < agent.speedMps - 0.35 || nextSpeed < 0.8;
        if (agent.braking !== isBrakingNow) {
          agent.braking = isBrakingNow;
          this.syncAgentTaillightColor(
            i,
            isBrakingNow ? BRAKE_ON_COLOR : headlightsOn ? TAIL_NORMAL_COLOR : TAIL_DAY_OFF_COLOR,
          );
          tailColorDirty = true;
        }

        agent.speedMps = Math.max(0.0, nextSpeed);
        agent.arcS += agent.speedMps * dt;

        // 5. 車線エッジ終端の次エッジ遷移（ギャップ > 2.5m の交差点は連続ブリッジ補間、行き止まりは視界外リスポーン）
        if (agent.arcS >= curEdge.totalLength) {
          if (curEdge.nextEdgeIndices.length > 0) {
            const nextIdx =
              curEdge.nextEdgeIndices[Math.floor(this.nextRand() * curEdge.nextEdgeIndices.length)];
            const nextEdge = this.compiledEdges[nextIdx];
            const gapDx = nextEdge.startX - curEdge.endX;
            const gapDy = nextEdge.startY - curEdge.endY;
            const gapDz = nextEdge.startZ - curEdge.endZ;
            const gapDist = Math.hypot(gapDx, gapDz);
            const overshootS = Math.max(0, agent.arcS - curEdge.totalLength);

            const needsJunctionBridge = gapDist > 2.5;
            if (needsJunctionBridge) {
              agent.inBridge = true;
              agent.bridgeLength = gapDist;
              agent.bridgeS = Math.min(gapDist, overshootS);
              agent.bridgeStartX = curEdge.endX;
              agent.bridgeStartY = curEdge.endY;
              agent.bridgeStartZ = curEdge.endZ;
              agent.bridgeEndX = nextEdge.startX;
              agent.bridgeEndY = nextEdge.startY;
              agent.bridgeEndZ = nextEdge.startZ;
              agent.bridgeNextEdgeIndex = nextIdx;
              agent.bridgeYaw = Math.atan2(gapDx, gapDz);
              agent.bridgePitch = -Math.atan2(gapDy, Math.max(0.01, gapDist));

              const t = agent.bridgeS / Math.max(1e-4, gapDist);
              agent.worldX = agent.bridgeStartX + gapDx * t;
              agent.worldY = agent.bridgeStartY + gapDy * t;
              agent.worldZ = agent.bridgeStartZ + gapDz * t;
              agent.yaw = agent.bridgeYaw;
              agent.pitch = agent.bridgePitch;
            } else {
              agent.edgeIndex = nextIdx;
              agent.arcS = overshootS;
              const pose = this.sampleEdgePose(nextEdge.edge, agent.arcS);
              agent.worldX = pose.x;
              agent.worldY = pose.y;
              agent.worldZ = pose.z;
              agent.yaw = pose.yaw;
              agent.pitch = pose.pitch;
            }
          } else {
            if (!respawnWithBudget(i, agent)) {
              this.setAgentHidden(i);
              continue;
            }
          }
        } else {
          const activeEdge = this.compiledEdges[agent.edgeIndex];
          const pose = this.sampleEdgePose(activeEdge.edge, agent.arcS);
          agent.worldX = pose.x;
          agent.worldY = pose.y;
          agent.worldZ = pose.z;
          agent.yaw = pose.yaw;
          agent.pitch = pose.pitch;
        }
      }

      this.writeAgentMatrices(i, agent);
    }

    this.hasCompletedInitialSeed = true;

    if (this.glbArchetypes) {
      this.shadowInstanced.instanceMatrix.needsUpdate = true;
      this.markAllGlbInstanceBuffersDirty(tailColorDirty);
    } else {
      this.bodyInstanced.instanceMatrix.needsUpdate = true;
      this.glassInstanced.instanceMatrix.needsUpdate = true;
      this.wheelInstanced.instanceMatrix.needsUpdate = true;
      this.headlightInstanced.instanceMatrix.needsUpdate = true;
      this.taillightInstanced.instanceMatrix.needsUpdate = true;
      this.shadowInstanced.instanceMatrix.needsUpdate = true;
      this.taxiRoofInstanced.instanceMatrix.needsUpdate = true;
      this.busBodyInstanced.instanceMatrix.needsUpdate = true;
      this.busStripeInstanced.instanceMatrix.needsUpdate = true;
      if (tailColorDirty && this.taillightInstanced.instanceColor) {
        this.taillightInstanced.instanceColor.needsUpdate = true;
      }
    }
  }

  private setAgentHidden(index: number): void {
    this.bodyInstanced.setMatrixAt(index, this.hiddenMatrix);
    this.glassInstanced.setMatrixAt(index, this.hiddenMatrix);
    this.wheelInstanced.setMatrixAt(index, this.hiddenMatrix);
    this.headlightInstanced.setMatrixAt(index, this.hiddenMatrix);
    this.taillightInstanced.setMatrixAt(index, this.hiddenMatrix);
    this.shadowInstanced.setMatrixAt(index, this.hiddenMatrix);
    this.taxiRoofInstanced.setMatrixAt(index, this.hiddenMatrix);
    this.busBodyInstanced.setMatrixAt(index, this.hiddenMatrix);
    this.busStripeInstanced.setMatrixAt(index, this.hiddenMatrix);
    if (this.glbArchetypes) {
      const sets = [
        this.glbArchetypes.sedan,
        this.glbArchetypes.taxi,
        this.glbArchetypes.van,
        this.glbArchetypes.bus,
      ];
      for (let s = 0; s < sets.length; s++) {
        const meshes = sets[s].allMeshes;
        for (let m = 0; m < meshes.length; m++) {
          meshes[m].setMatrixAt(index, this.hiddenMatrix);
        }
      }
    }
  }

  public dispose(): void {
    if (this.isDisposed) return;
    this.isDisposed = true;

    this.disposeGlbResources();

    const meshes = [
      this.bodyInstanced,
      this.glassInstanced,
      this.wheelInstanced,
      this.headlightInstanced,
      this.taillightInstanced,
      this.shadowInstanced,
      this.taxiRoofInstanced,
      this.busBodyInstanced,
      this.busStripeInstanced,
    ];
    for (const mesh of meshes) {
      mesh.geometry.dispose();
    }
    this.bodyMat.dispose();
    this.glassMat.dispose();
    this.trimMat.dispose();
    this.metalMat.dispose();
    this.busBodyMat.dispose();
    this.headlightMat.dispose();
    this.taillightMat.dispose();
    this.taxiRoofMat.dispose();
    this.busStripeMat.dispose();
    this.busLedMat.dispose();
    const shadowMat = this.shadowInstanced.material;
    if (Array.isArray(shadowMat)) {
      for (const m of shadowMat) m.dispose();
    } else {
      shadowMat.dispose();
    }
    this.shadowTexture?.dispose();
    this.group.removeFromParent();
  }
}
