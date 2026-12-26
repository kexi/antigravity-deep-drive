import * as THREE from "three";
import type RAPIER from "@dimforge/rapier3d-compat";
import { mergeGeometries } from "three/examples/jsm/utils/BufferGeometryUtils.js";
import { assetManager } from "../assets/assetManager";
import { createGltfLoader } from "../assets/gltfLoaderFactory";
import { applyTextureAnisotropy } from "../textures/textureAnisotropy";
import { logger } from "../core/logger";
import { resolveTrafficCensusProfile } from "../openData/urbanOpenData";
import type { LaneCenterlineSample, LaneGraph, LaneGraphEdge } from "../roads/lanes/laneSchema";
import type {
  SpatialTrafficSignalEntry,
  TrafficSignalController,
} from "../roads/signals/trafficSignalController";
import type { SpatialRoadRuleIndex } from "../rules/spatialRoadRuleIndex";
import type { RoadSurfaceCondition, TimeOfDay } from "../types";
import {
  buildJunctionBezierCurve,
  classifyTurnManeuver,
  computeCurvatureSpeedLimit,
  computeEdgeCurvatureProfile,
  computeIdmAcceleration,
  computePredictiveTtcConflict,
  computeRecommendedTurnSignalForTransition,
  computeSmoothstep01,
  computeStopLineIdmAcceleration,
  createNpcDriverProfile,
  dampAngle,
  evaluateJunctionBezierPose,
  evaluateLaneChangeSafety,
  evaluateSignalDecision,
  isTurnAllowedByLaneArrow,
  resolveNpcColliderShape,
  resolveNpcVehicleDimensions,
  ROAD_SURFACE_AI_SCALES,
  selectBestTransitionWithLookahead,
  type JunctionBezierCurve,
  type NpcDriverProfile,
  type NpcTurnManeuver,
  type NpcTurnSignalMode,
} from "./npcDrivingAi";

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

export interface NpcPhysicsBinding {
  readonly world: RAPIER.World;
  readonly rapier: typeof RAPIER;
}

export interface NpcPlayerCollisionEvent {
  readonly agentIndex: number;
  readonly vehicleKind: NpcVehicleKind;
  readonly impactSpeedKmh: number;
  readonly contactImpulseNs: number;
  readonly agentX: number;
  readonly agentZ: number;
  readonly agentSpeedKmh: number;
}

export interface NpcTrafficSystemOptions {
  maxVehicles?: number;
  /** Node 単体テスト等向けに非同期 GLB ロードを抑止する */
  deferGlbLoads?: boolean;
  /** Rapier 3D 物理ワールドを渡すと全 NPC 車両に動的キネマティック衝突コライダーを生成する */
  physics?: NpcPhysicsBinding;
}

export interface NpcTrafficUpdateParams {
  dt: number;
  playerPos: THREE.Vector3;
  playerForward?: THREE.Vector3;
  playerVelocity?: THREE.Vector3;
  cameraPos?: THREE.Vector3;
  cameraForward?: THREE.Vector3;
  headlightsOn: boolean;
  nightFactor: number;
  timeOfDay?: TimeOfDay;
  trafficSignalController?: TrafficSignalController;
  spatialRuleIndex?: SpatialRoadRuleIndex | null;
  roadSurface?: RoadSurfaceCondition;
}

const EMPTY_SPATIAL_SIGNALS: ReadonlyArray<SpatialTrafficSignalEntry> = [];
const NPC_LANE_CHANGE_PRE_SIGNAL_SEC = 0.85;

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

interface CompiledLaneTransition {
  readonly edgeIndex: number;
  readonly turnKind: NpcTurnManeuver;
  readonly allowedByArrow: boolean;
  readonly bridgeDist: number;
}

interface CompiledLaneEdge {
  edge: LaneGraphEdge;
  totalLength: number;
  centerX: number;
  centerZ: number;
  startX: number;
  startY: number;
  startZ: number;
  startTx: number;
  startTz: number;
  endX: number;
  endY: number;
  endZ: number;
  endTx: number;
  endTz: number;
  curvatures: Float32Array;
  leftAdjacentEdgeIndex: number;
  rightAdjacentEdgeIndex: number;
  hasStopSignAtEnd: boolean;
  /** 交差点の信号軸判定（南北系を axis_a、東西系を axis_b として簡易マッピング） */
  signalAxis: "axis_a" | "axis_b";
  nextEdgeIndices: number[];
  nextTransitions: CompiledLaneTransition[];
}

interface NpcAgent {
  active: boolean;
  vehicleKind: NpcVehicleKind;
  driverProfile: NpcDriverProfile;
  halfLengthM: number;
  halfWidthM: number;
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
  plannedNextEdgeIndex: number;
  plannedTurnKind: NpcTurnManeuver;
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
  bridgeCurve: JunctionBezierCurve | null;
  laneChangeActive: boolean;
  laneChangeFromEdgeIndex: number;
  laneChangeFromArcS: number;
  laneChangeProgress: number;
  laneChangeDurationSec: number;
  laneChangeDir: -1 | 0 | 1;
  laneChangeCooldownSec: number;
  laneChangePreSignalSec: number;
  laneChangePendingTargetEdgeIndex: number;
  laneChangePendingDir: -1 | 0 | 1;
  slowBlockedTimerSec: number;
  stopSignWaitSec: number;
  stopSignClearedEdgeIndex: number;
  clearedStopZoneId: string;
  yieldWaitSec: number;
  turnSignal: NpcTurnSignalMode;
  isYielding: boolean;
  collisionHoldSec: number;
}

interface NpcPhysicsSlot {
  readonly body: RAPIER.RigidBody;
  readonly collider: RAPIER.Collider;
  colliderKind: NpcVehicleKind;
  enabled: boolean;
  prevX: number;
  prevY: number;
  prevZ: number;
  prevYaw: number;
  prevPitch: number;
  hasPrevPose: boolean;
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
  leftBlinkerGeo: THREE.BufferGeometry;
  rightBlinkerGeo: THREE.BufferGeometry;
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

  // 10. 左右ウインカー（前後コーナーのアンバー LED: +Z 前進基準で +X=左・-X=右）
  const leftBlinkerParts: THREE.BufferGeometry[] = [];
  const flBlinker = new THREE.BoxGeometry(0.18, 0.12, 0.24);
  flBlinker.translate(0.84, 0.7, 2.22);
  leftBlinkerParts.push(normalizeForMerge(flBlinker));
  const rlBlinker = new THREE.BoxGeometry(0.18, 0.12, 0.24);
  rlBlinker.translate(0.84, 0.78, -2.22);
  leftBlinkerParts.push(normalizeForMerge(rlBlinker));
  const leftBlinkerGeo = mergeGeometries(leftBlinkerParts, false);
  for (const p of leftBlinkerParts) p.dispose();

  const rightBlinkerParts: THREE.BufferGeometry[] = [];
  const frBlinker = new THREE.BoxGeometry(0.18, 0.12, 0.24);
  frBlinker.translate(-0.84, 0.7, 2.22);
  rightBlinkerParts.push(normalizeForMerge(frBlinker));
  const rrBlinker = new THREE.BoxGeometry(0.18, 0.12, 0.24);
  rrBlinker.translate(-0.84, 0.78, -2.22);
  rightBlinkerParts.push(normalizeForMerge(rrBlinker));
  const rightBlinkerGeo = mergeGeometries(rightBlinkerParts, false);
  for (const p of rightBlinkerParts) p.dispose();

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
    leftBlinkerGeo,
    rightBlinkerGeo,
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
  applyTextureAnisotropy(tex, "ground", { ensureTrilinearMipmaps: true });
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
  private readonly leftBlinkerInstanced: THREE.InstancedMesh;
  private readonly rightBlinkerInstanced: THREE.InstancedMesh;

  private readonly bodyMat: THREE.MeshStandardMaterial;
  private readonly glassMat: THREE.MeshStandardMaterial;
  private readonly trimMat: THREE.MeshStandardMaterial;
  private readonly metalMat: THREE.MeshStandardMaterial;
  private readonly busBodyMat: THREE.MeshStandardMaterial;
  private readonly headlightMat: THREE.MeshStandardMaterial;
  private readonly taillightMat: THREE.MeshStandardMaterial;
  private readonly blinkerMat: THREE.MeshStandardMaterial;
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
  private readonly scratchEuler = new THREE.Euler(0, 0, 0, "YXZ");
  private readonly scratchQuat = new THREE.Quaternion();
  private readonly scratchPrevQuat = new THREE.Quaternion();
  private readonly scratchInterpQuat = new THREE.Quaternion();
  private readonly scratchUpOffset = new THREE.Vector3();
  private readonly physicsWorld: RAPIER.World | null;
  private readonly physicsRapier: typeof RAPIER | null;
  private readonly physicsSlots: NpcPhysicsSlot[] = [];
  private pendingPlayerCollisionEvent: NpcPlayerCollisionEvent | null = null;
  private recentPhysicsCollisionSec = 0;
  private recentPhysicsCollisionImpactKmh = 0;
  private readonly signalStateCache = new Map<
    string,
    {
      axisA: string;
      axisB: string;
      scramblePedestrian: string;
      isScramble: boolean;
      axisAHasArrow: boolean;
      axisBHasArrow: boolean;
    }
  >();
  private readonly candidateEdgeIndices: number[] = [];
  private hasCompletedInitialSeed = false;
  private rngState = 20261210;
  private elapsedSec = 0;
  private isDisposed = false;

  constructor(laneGraph: LaneGraph, options: NpcTrafficSystemOptions = {}) {
    this.group.name = "NpcTrafficSystemGroup";
    this.maxVehicles = Math.max(8, Math.min(96, options.maxVehicles ?? 56));
    this.physicsWorld = options.physics?.world ?? null;
    this.physicsRapier = options.physics?.rapier ?? null;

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
      leftBlinkerGeo,
      rightBlinkerGeo,
    } = buildNpcVehicleGeometries();

    this.bodyMat = new THREE.MeshStandardMaterial({
      color: 0xffffff,
      metalness: 0.72,
      roughness: 0.2,
      envMapIntensity: 1.35,
    });

    this.glassMat = new THREE.MeshStandardMaterial({
      color: 0x0b121c,
      metalness: 0.25,
      roughness: 0.08,
      envMapIntensity: 1.65,
    });

    this.trimMat = new THREE.MeshStandardMaterial({
      color: 0x16191f,
      metalness: 0.16,
      roughness: 0.78,
      envMapIntensity: 0.45,
    });

    this.metalMat = new THREE.MeshStandardMaterial({
      color: 0xd8dee9,
      metalness: 0.88,
      roughness: 0.2,
      envMapIntensity: 1.4,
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

    this.blinkerMat = new THREE.MeshStandardMaterial({
      color: 0xffb300,
      emissive: 0xff9800,
      emissiveIntensity: 3.2,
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
      envMapIntensity: 1.15,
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
    this.leftBlinkerInstanced = new THREE.InstancedMesh(
      leftBlinkerGeo,
      this.blinkerMat,
      this.maxVehicles,
    );
    this.rightBlinkerInstanced = new THREE.InstancedMesh(
      rightBlinkerGeo,
      this.blinkerMat,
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
    for (const blinkerMesh of [this.leftBlinkerInstanced, this.rightBlinkerInstanced]) {
      blinkerMesh.frustumCulled = false;
      blinkerMesh.instanceMatrix.setUsage(THREE.DynamicDrawUsage);
      blinkerMesh.setMatrixAt(0, this.hiddenMatrix);
      this.shadowInstanced.add(blinkerMesh);
    }

    const tempColor = new THREE.Color();
    for (let i = 0; i < this.maxVehicles; i++) {
      const colorIdx = i % TOKYO_VEHICLE_PALETTE.length;
      const defaultBodyHex = TOKYO_VEHICLE_PALETTE[colorIdx];
      const isSuvOrVan = i % 5 === 0;
      const isCompact = i % 4 === 2;
      const defaultDims = resolveNpcVehicleDimensions("sedan");
      this.agents.push({
        active: false,
        vehicleKind: "sedan",
        driverProfile: createNpcDriverProfile(i, "sedan"),
        halfLengthM: defaultDims.halfLengthM,
        halfWidthM: defaultDims.halfWidthM,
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
        plannedNextEdgeIndex: -1,
        plannedTurnKind: "straight",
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
        bridgeCurve: null,
        laneChangeActive: false,
        laneChangeFromEdgeIndex: -1,
        laneChangeFromArcS: 0,
        laneChangeProgress: 0,
        laneChangeDurationSec: 2.5,
        laneChangeDir: 0,
        laneChangeCooldownSec: 0,
        laneChangePreSignalSec: 0,
        laneChangePendingTargetEdgeIndex: -1,
        laneChangePendingDir: 0,
        slowBlockedTimerSec: 0,
        stopSignWaitSec: 0,
        stopSignClearedEdgeIndex: -1,
        clearedStopZoneId: "",
        yieldWaitSec: 0,
        turnSignal: "off",
        isYielding: false,
        collisionHoldSec: 0,
      });

      if (this.physicsWorld && this.physicsRapier) {
        const defaultShape = resolveNpcColliderShape("sedan");
        const bodyDesc = this.physicsRapier.RigidBodyDesc.kinematicPositionBased().setTranslation(
          0,
          -200,
          0,
        );
        const body = this.physicsWorld.createRigidBody(bodyDesc);
        const colliderDesc = this.physicsRapier.ColliderDesc.cuboid(
          defaultShape.halfWidthM,
          defaultShape.halfHeightM,
          defaultShape.halfLengthM,
        )
          .setFriction(0.35)
          .setRestitution(0.16);
        const collider = this.physicsWorld.createCollider(colliderDesc, body);
        collider.setEnabled(false);
        this.physicsSlots.push({
          body,
          collider,
          colliderKind: "sedan",
          enabled: false,
          prevX: 0,
          prevY: -200,
          prevZ: 0,
          prevYaw: 0,
          prevPitch: 0,
          hasPrevPose: false,
        });
      }

      tempColor.setHex(defaultBodyHex);
      this.bodyInstanced.setColorAt(i, tempColor);
      this.busBodyInstanced.setColorAt(i, new THREE.Color(0xf1f5f9));
      this.busStripeInstanced.setColorAt(i, new THREE.Color(0x16a34a));
      this.taillightInstanced.setColorAt(i, TAIL_NORMAL_COLOR);
      for (const mesh of allMeshes) {
        mesh.setMatrixAt(i, this.hiddenMatrix);
      }
      this.leftBlinkerInstanced.setMatrixAt(i, this.hiddenMatrix);
      this.rightBlinkerInstanced.setMatrixAt(i, this.hiddenMatrix);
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
    const blinkLit = Math.floor(this.elapsedSec * 4) % 2 === 0;
    const showLeftBlinker =
      (agent.turnSignal === "left" || agent.turnSignal === "hazard") && blinkLit;
    const showRightBlinker =
      (agent.turnSignal === "right" || agent.turnSignal === "hazard") && blinkLit;

    const writeBlinkerMatrices = (): void => {
      if (!showLeftBlinker && !showRightBlinker) {
        this.leftBlinkerInstanced.setMatrixAt(index, this.hiddenMatrix);
        this.rightBlinkerInstanced.setMatrixAt(index, this.hiddenMatrix);
        return;
      }
      const blinkSX = Math.max(0.95, agent.halfWidthM / 0.88);
      const blinkSZ = Math.max(0.95, agent.halfLengthM / 2.26);
      this.dummy.scale.set(blinkSX, 1.0, blinkSZ);
      this.dummy.updateMatrix();
      this.leftBlinkerInstanced.setMatrixAt(
        index,
        showLeftBlinker ? this.dummy.matrix : this.hiddenMatrix,
      );
      this.rightBlinkerInstanced.setMatrixAt(
        index,
        showRightBlinker ? this.dummy.matrix : this.hiddenMatrix,
      );
    };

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

      writeBlinkerMatrices();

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

      writeBlinkerMatrices();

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
      writeBlinkerMatrices();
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

    const stopSignArmsByJunction = new Map<
      string,
      Array<{ roadId?: string; x: number; z: number }>
    >();
    for (const junction of laneGraph.junctions) {
      const stopArms: Array<{ roadId?: string; x: number; z: number }> = [];
      for (const arm of junction.arms) {
        if (arm.hasStopText) {
          stopArms.push({ roadId: arm.roadId, x: arm.entryPoint.x, z: arm.entryPoint.z });
        }
      }
      if (stopArms.length > 0) {
        stopSignArmsByJunction.set(junction.id, stopArms);
      }
    }

    const laneIdToEdgeIdx = new Map<string, number>();
    for (let idx = 0; idx < validEdges.length; idx++) {
      const edge = validEdges[idx];
      laneIdToEdgeIdx.set(edge.laneId, idx);
      const first = edge.samples[0];
      const last = edge.samples[edge.samples.length - 1];
      const mid = edge.samples[Math.floor(edge.samples.length / 2)];
      const totalLength = Math.max(1.0, last.s - first.s);
      const signalAxis: "axis_a" | "axis_b" =
        Math.abs(last.tz) >= Math.abs(last.tx) ? "axis_a" : "axis_b";

      let hasStopSignAtEnd = false;
      if (edge.endJunctionId) {
        const stopArms = stopSignArmsByJunction.get(edge.endJunctionId);
        if (stopArms) {
          for (const arm of stopArms) {
            const matchesRoad = arm.roadId !== undefined && arm.roadId === edge.roadId;
            const matchesEntry = Math.hypot(arm.x - last.x, arm.z - last.z) < 16.0;
            if (matchesRoad || matchesEntry) {
              hasStopSignAtEnd = true;
              break;
            }
          }
        }
      }

      this.compiledEdges.push({
        edge,
        totalLength,
        centerX: mid.x,
        centerZ: mid.z,
        startX: first.x,
        startY: first.y,
        startZ: first.z,
        startTx: first.tx,
        startTz: first.tz,
        endX: last.x,
        endY: last.y,
        endZ: last.z,
        endTx: last.tx,
        endTz: last.tz,
        curvatures: computeEdgeCurvatureProfile(edge.samples),
        leftAdjacentEdgeIndex: -1,
        rightAdjacentEdgeIndex: -1,
        hasStopSignAtEnd,
        signalAxis,
        nextEdgeIndices: [],
        nextTransitions: [],
      });
    }

    // 隣接車線インデックスを解決（MOBIL 車線変更・追い越し用）
    for (let i = 0; i < this.compiledEdges.length; i++) {
      const ce = this.compiledEdges[i];
      if (ce.edge.leftAdjacentLaneId) {
        ce.leftAdjacentEdgeIndex = laneIdToEdgeIdx.get(ce.edge.leftAdjacentLaneId) ?? -1;
      }
      if (ce.edge.rightAdjacentLaneId) {
        ce.rightAdjacentEdgeIndex = laneIdToEdgeIdx.get(ce.edge.rightAdjacentLaneId) ?? -1;
      }
    }

    // エッジ間の接続候補を構築（終端と始端が近く、逆走にならないエッジを接続・矢印標示分類）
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

        const dirDot = a.endTx * b.startTx + a.endTz * b.startTz;
        if (dirDot > -0.25) {
          const turnKind = classifyTurnManeuver(a.endTx, a.endTz, b.startTx, b.startTz);
          const allowedByArrow = isTurnAllowedByLaneArrow(a.edge.arrow, turnKind);
          a.nextTransitions.push({
            edgeIndex: j,
            turnKind,
            allowedByArrow,
            bridgeDist: dist,
          });
        }
      }

      const arrowFiltered = a.nextTransitions.filter((t) => t.allowedByArrow);
      const activePool = arrowFiltered.length > 0 ? arrowFiltered : a.nextTransitions;
      for (const t of activePool) {
        a.nextEdgeIndices.push(t.edgeIndex);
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
        ce.nextEdgeIndices.length === 0 &&
        ((ce.totalLength >= 45.0 && ce.totalLength - arcS < 40.0) || ce.totalLength - arcS < 16.0);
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
      const dims = resolveNpcVehicleDimensions(nextKind);
      const driverProfile = createNpcDriverProfile(agentIndex, nextKind);
      const planned = this.chooseNextTransition(edgeIdx, nextKind);

      agent.active = true;
      agent.driverProfile = driverProfile;
      agent.halfLengthM = dims.halfLengthM;
      agent.halfWidthM = dims.halfWidthM;
      agent.inBridge = false;
      agent.edgeIndex = edgeIdx;
      agent.arcS = arcS;
      agent.targetCruiseMps = limitMps * driverProfile.cruiseFactor;
      agent.speedMps = agent.targetCruiseMps * 0.65;
      agent.braking = false;
      agent.worldX = pose.x;
      agent.worldY = pose.y;
      agent.worldZ = pose.z;
      agent.yaw = pose.yaw;
      agent.pitch = pose.pitch;
      agent.plannedNextEdgeIndex = planned ? planned.edgeIndex : -1;
      agent.plannedTurnKind = planned ? planned.turnKind : "straight";
      agent.bridgeS = 0;
      agent.bridgeLength = 0;
      agent.bridgeNextEdgeIndex = -1;
      agent.bridgeCurve = null;
      agent.laneChangeActive = false;
      agent.laneChangeFromEdgeIndex = -1;
      agent.laneChangeFromArcS = 0;
      agent.laneChangeProgress = 0;
      agent.laneChangeDurationSec = isBus ? 3.2 : 2.3;
      agent.laneChangeDir = 0;
      agent.laneChangeCooldownSec = 2.0;
      agent.laneChangePreSignalSec = 0;
      agent.laneChangePendingTargetEdgeIndex = -1;
      agent.laneChangePendingDir = 0;
      agent.slowBlockedTimerSec = 0;
      agent.stopSignWaitSec = 0;
      agent.stopSignClearedEdgeIndex = -1;
      agent.clearedStopZoneId = "";
      agent.yieldWaitSec = 0;
      agent.turnSignal = "off";
      agent.isYielding = false;
      agent.collisionHoldSec = 0;
      const slot = this.physicsSlots[agentIndex];
      if (slot) {
        this.syncAgentColliderShape(slot, nextKind);
        slot.hasPrevPose = false;
      }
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
    this.pendingPlayerCollisionEvent = null;
    this.recentPhysicsCollisionSec = 0;
    this.recentPhysicsCollisionImpactKmh = 0;
    for (let i = 0; i < this.agents.length; i++) {
      const agent = this.agents[i];
      agent.active = false;
      agent.inBridge = false;
      agent.bridgeCurve = null;
      agent.laneChangeActive = false;
      agent.laneChangeFromEdgeIndex = -1;
      agent.laneChangeDir = 0;
      agent.plannedNextEdgeIndex = -1;
      agent.plannedTurnKind = "straight";
      agent.turnSignal = "off";
      agent.isYielding = false;
      agent.collisionHoldSec = 0;
      agent.stopSignWaitSec = 0;
      agent.stopSignClearedEdgeIndex = -1;
      agent.yieldWaitSec = 0;
      agent.slowBlockedTimerSec = 0;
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
    this.leftBlinkerInstanced.instanceMatrix.needsUpdate = true;
    this.rightBlinkerInstanced.instanceMatrix.needsUpdate = true;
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
   * アクティブな全 NPC 車両の現在ワールド姿勢・自律走行状態一覧を返す（検証・監査用）。
   */
  public getActiveAgentPoses(): Array<{
    id: number;
    x: number;
    y: number;
    z: number;
    yaw: number;
    inBridge: boolean;
    edgeId: string;
    speedMps: number;
    turnSignal: NpcTurnSignalMode;
    laneChangeActive: boolean;
    isYielding: boolean;
    isCollisionStopped: boolean;
    vehicleKind: NpcVehicleKind;
    plannedTurnKind: NpcTurnManeuver;
    halfLengthM: number;
    halfWidthM: number;
  }> {
    const poses: Array<{
      id: number;
      x: number;
      y: number;
      z: number;
      yaw: number;
      inBridge: boolean;
      edgeId: string;
      speedMps: number;
      turnSignal: NpcTurnSignalMode;
      laneChangeActive: boolean;
      isYielding: boolean;
      isCollisionStopped: boolean;
      vehicleKind: NpcVehicleKind;
      plannedTurnKind: NpcTurnManeuver;
      halfLengthM: number;
      halfWidthM: number;
    }> = [];
    for (let i = 0; i < this.agents.length; i++) {
      const agent = this.agents[i];
      if (!agent.active) {
        continue;
      }
      const edgeId =
        agent.edgeIndex >= 0 && agent.edgeIndex < this.compiledEdges.length
          ? this.compiledEdges[agent.edgeIndex].edge.laneId
          : "";
      poses.push({
        id: i,
        x: agent.worldX,
        y: agent.worldY,
        z: agent.worldZ,
        yaw: agent.yaw,
        inBridge: agent.inBridge,
        edgeId,
        speedMps: agent.speedMps,
        turnSignal: agent.turnSignal,
        laneChangeActive: agent.laneChangeActive,
        isYielding: agent.isYielding,
        isCollisionStopped: agent.collisionHoldSec > 0,
        vehicleKind: agent.vehicleKind,
        plannedTurnKind: agent.plannedTurnKind,
        halfLengthM: agent.halfLengthM,
        halfWidthM: agent.halfWidthM,
      });
    }
    return poses;
  }

  /**
   * 事前確保した全 NPC 車両用 Rapier コライダーハンドル一覧を返す（インスタンス存続中は不変）。
   */
  public getPhysicsColliderHandles(): number[] {
    return this.physicsSlots.map((slot) => slot.collider.handle);
  }

  private syncAgentColliderShape(slot: NpcPhysicsSlot, kind: NpcVehicleKind): void {
    const isSameKind = slot.colliderKind === kind;
    if (isSameKind || !this.physicsRapier) {
      return;
    }
    const shape = resolveNpcColliderShape(kind);
    slot.collider.setHalfExtents(
      new this.physicsRapier.Vector3(shape.halfWidthM, shape.halfHeightM, shape.halfLengthM),
    );
    slot.colliderKind = kind;
  }

  private disablePhysicsSlot(index: number): void {
    const slot = this.physicsSlots[index];
    if (!slot) {
      return;
    }
    slot.collider.setEnabled(false);
    slot.enabled = false;
    slot.hasPrevPose = false;
    slot.body.setTranslation({ x: 0, y: -200, z: 0 }, false);
    slot.body.setNextKinematicTranslation({ x: 0, y: -200, z: 0 });
  }

  /**
   * 固定物理サブステップ進捗 `alpha ∈ [0, 1]` に応じて NPC キネマティック剛体姿勢を補間同期する。
   * スポーン／リスポーン直後の大ジャンプ（> 8m）はテレポートスナップで処理し、偽の衝突インパルスを防ぐ。
   */
  public syncPhysicsSubstep(alpha: number): void {
    if (!this.physicsWorld || this.physicsSlots.length === 0) {
      return;
    }
    const clampedAlpha = Math.max(0, Math.min(1, alpha));
    for (let i = 0; i < this.physicsSlots.length; i++) {
      const slot = this.physicsSlots[i];
      const agent = this.agents[i];
      if (!agent.active) {
        if (slot.enabled) {
          this.disablePhysicsSlot(i);
        }
        continue;
      }

      // 衝突停止中の NPC は同フレーム内の後続サブステップでプレイヤーを押し潰さないよう現在位置で固定する
      const isFrozenByCollision = agent.collisionHoldSec > 0 && slot.enabled && slot.hasPrevPose;
      if (isFrozenByCollision) {
        const curT = slot.body.translation();
        const curR = slot.body.rotation();
        slot.body.setNextKinematicTranslation({ x: curT.x, y: curT.y, z: curT.z });
        slot.body.setNextKinematicRotation({ x: curR.x, y: curR.y, z: curR.z, w: curR.w });
        continue;
      }

      this.syncAgentColliderShape(slot, agent.vehicleKind);
      const shape = resolveNpcColliderShape(agent.vehicleKind);
      const moveDist = Math.hypot(agent.worldX - slot.prevX, agent.worldZ - slot.prevZ);
      const shouldSnap = !slot.enabled || !slot.hasPrevPose || moveDist > 8.0;

      if (shouldSnap) {
        this.scratchEuler.set(agent.pitch, agent.yaw, 0, "YXZ");
        this.scratchQuat.setFromEuler(this.scratchEuler);
        this.scratchUpOffset.set(0, shape.centerYOffsetM, 0).applyQuaternion(this.scratchQuat);
        const pos = {
          x: agent.worldX + this.scratchUpOffset.x,
          y: agent.worldY + this.scratchUpOffset.y,
          z: agent.worldZ + this.scratchUpOffset.z,
        };
        const rot = {
          x: this.scratchQuat.x,
          y: this.scratchQuat.y,
          z: this.scratchQuat.z,
          w: this.scratchQuat.w,
        };
        slot.body.setTranslation(pos, false);
        slot.body.setRotation(rot, false);
        slot.body.setNextKinematicTranslation(pos);
        slot.body.setNextKinematicRotation(rot);
        slot.collider.setEnabled(true);
        slot.enabled = true;
        slot.hasPrevPose = true;
        slot.prevX = agent.worldX;
        slot.prevY = agent.worldY;
        slot.prevZ = agent.worldZ;
        slot.prevYaw = agent.yaw;
        slot.prevPitch = agent.pitch;
        continue;
      }

      this.scratchEuler.set(slot.prevPitch, slot.prevYaw, 0, "YXZ");
      this.scratchPrevQuat.setFromEuler(this.scratchEuler);
      this.scratchEuler.set(agent.pitch, agent.yaw, 0, "YXZ");
      this.scratchQuat.setFromEuler(this.scratchEuler);
      this.scratchInterpQuat.slerpQuaternions(this.scratchPrevQuat, this.scratchQuat, clampedAlpha);
      this.scratchUpOffset.set(0, shape.centerYOffsetM, 0).applyQuaternion(this.scratchInterpQuat);

      const ix = slot.prevX + (agent.worldX - slot.prevX) * clampedAlpha;
      const iy = slot.prevY + (agent.worldY - slot.prevY) * clampedAlpha;
      const iz = slot.prevZ + (agent.worldZ - slot.prevZ) * clampedAlpha;

      slot.body.setNextKinematicTranslation({
        x: ix + this.scratchUpOffset.x,
        y: iy + this.scratchUpOffset.y,
        z: iz + this.scratchUpOffset.z,
      });
      slot.body.setNextKinematicRotation({
        x: this.scratchInterpQuat.x,
        y: this.scratchInterpQuat.y,
        z: this.scratchInterpQuat.z,
        w: this.scratchInterpQuat.w,
      });
    }
  }

  /**
   * 物理ステップ直後にプレイヤー車体と全 NPC コライダーの Rapier 接触を検出し、
   * 衝突した NPC を即座にハザード点灯・急停止させてブルドーザー押し出しを防ぐ。
   */
  public recordPlayerPhysicsContacts(
    playerCollider: RAPIER.Collider,
    preStepPlayerVel: { readonly x: number; readonly y?: number; readonly z: number },
  ): NpcPlayerCollisionEvent | null {
    if (!this.physicsWorld || this.physicsSlots.length === 0) {
      return null;
    }
    const playerPos = playerCollider.translation();
    let strongestThisCall: NpcPlayerCollisionEvent | null = null;

    for (let i = 0; i < this.physicsSlots.length; i++) {
      const slot = this.physicsSlots[i];
      const agent = this.agents[i];
      if (!agent.active || !slot.enabled) {
        continue;
      }
      const distXZ = Math.hypot(agent.worldX - playerPos.x, agent.worldZ - playerPos.z);
      if (distXZ > 16.0) {
        continue;
      }

      this.physicsWorld.contactPair(playerCollider, slot.collider, (manifold) => {
        const numSolverContacts = manifold.numSolverContacts();
        const numContacts = manifold.numContacts();
        let hasActiveContact = numSolverContacts > 0;
        let contactImpulseNs = 0;
        for (let k = 0; k < numContacts; k++) {
          if (manifold.contactDist(k) <= 0.03) {
            hasActiveContact = true;
          }
          contactImpulseNs += Math.abs(manifold.contactImpulse(k));
        }
        if (!hasActiveContact) {
          return;
        }

        const npcVx = Math.sin(agent.yaw) * agent.speedMps;
        const npcVz = Math.cos(agent.yaw) * agent.speedMps;
        const impactSpeedKmh =
          Math.hypot(preStepPlayerVel.x - npcVx, preStepPlayerVel.z - npcVz) * 3.6;
        const agentSpeedKmh = agent.speedMps * 3.6;

        agent.collisionHoldSec = Math.max(agent.collisionHoldSec, 2.8);
        agent.speedMps = 0;
        agent.braking = true;
        agent.turnSignal = "hazard";
        agent.isYielding = true;
        const curT = slot.body.translation();
        const curR = slot.body.rotation();
        slot.body.setNextKinematicTranslation({ x: curT.x, y: curT.y, z: curT.z });
        slot.body.setNextKinematicRotation({ x: curR.x, y: curR.y, z: curR.z, w: curR.w });
        slot.prevX = agent.worldX;
        slot.prevY = agent.worldY;
        slot.prevZ = agent.worldZ;
        slot.prevYaw = agent.yaw;
        slot.prevPitch = agent.pitch;
        slot.hasPrevPose = true;

        this.recentPhysicsCollisionSec = 0.25;
        this.recentPhysicsCollisionImpactKmh = Math.max(
          this.recentPhysicsCollisionImpactKmh,
          impactSpeedKmh,
          agentSpeedKmh,
        );

        const event: NpcPlayerCollisionEvent = {
          agentIndex: i,
          vehicleKind: agent.vehicleKind,
          impactSpeedKmh,
          contactImpulseNs,
          agentX: agent.worldX,
          agentZ: agent.worldZ,
          agentSpeedKmh,
        };
        if (strongestThisCall === null || event.impactSpeedKmh > strongestThisCall.impactSpeedKmh) {
          strongestThisCall = event;
        }
        if (
          this.pendingPlayerCollisionEvent === null ||
          event.impactSpeedKmh > this.pendingPlayerCollisionEvent.impactSpeedKmh
        ) {
          this.pendingPlayerCollisionEvent = event;
        }
      });
    }

    return strongestThisCall;
  }

  public consumePlayerCollisionEvent(): NpcPlayerCollisionEvent | null {
    const evt = this.pendingPlayerCollisionEvent;
    this.pendingPlayerCollisionEvent = null;
    return evt;
  }

  private resolveSignalAspectForEdge(
    ce: CompiledLaneEdge,
  ): { aspect: string; isScramble: boolean; hasArrowUnit: boolean } | null {
    const junctionId = ce.edge.endJunctionId;
    if (!junctionId) return null;
    const state = this.signalStateCache.get(junctionId);
    if (!state) return null;
    if (state.isScramble && state.scramblePedestrian !== "red") {
      return { aspect: "red", isScramble: true, hasArrowUnit: false };
    }
    const isAxisA = ce.signalAxis === "axis_a";
    const aspect = isAxisA ? state.axisA : state.axisB;
    const hasArrowUnit = isAxisA ? state.axisAHasArrow : state.axisBHasArrow;
    return { aspect, isScramble: state.isScramble, hasArrowUnit };
  }

  private chooseNextTransition(
    edgeIdx: number,
    vehicleKind: NpcVehicleKind,
  ): CompiledLaneTransition | null {
    const ce = this.compiledEdges[edgeIdx];
    if (!ce || ce.nextTransitions.length === 0) {
      return null;
    }

    const isBus = vehicleKind === "bus_toei" || vehicleKind === "bus_tokyu";
    return selectBestTransitionWithLookahead({
      transitions: ce.nextTransitions,
      getOutgoingCount: (idx) => this.compiledEdges[idx]?.nextEdgeIndices.length ?? 0,
      getEdgeLength: (idx) => this.compiledEdges[idx]?.totalLength ?? 0,
      preferStraightBias: 0.0,
      isBus,
      rand01: () => this.nextRand(),
    });
  }

  private sampleCurvatureAt(ce: CompiledLaneEdge, arcS: number): number {
    const samples = ce.edge.samples;
    if (samples.length === 0 || ce.curvatures.length === 0) {
      return 0;
    }
    const targetS = samples[0].s + Math.max(0, Math.min(ce.totalLength, arcS));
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
    const idx = Math.max(0, Math.min(ce.curvatures.length - 1, lo));
    return ce.curvatures[idx];
  }

  private sampleCurvatureLookaheadSpeedLimit(
    ce: CompiledLaneEdge,
    arcS: number,
    maxLateralAccelMps2: number,
  ): number {
    let maxCurvature = this.sampleCurvatureAt(ce, arcS);
    const lookaheads = [6.0, 14.0, 22.0];
    for (let k = 0; k < lookaheads.length; k++) {
      const probeS = arcS + lookaheads[k];
      if (probeS <= ce.totalLength) {
        const kappa = this.sampleCurvatureAt(ce, probeS);
        if (kappa > maxCurvature) {
          maxCurvature = kappa;
        }
      }
    }
    return computeCurvatureSpeedLimit(maxCurvature, maxLateralAccelMps2);
  }

  private projectWorldOntoEdgeS(ce: CompiledLaneEdge, worldX: number, worldZ: number): number {
    const samples = ce.edge.samples;
    const firstS = samples[0].s;
    let bestIdx = 0;
    let bestDistSq = Infinity;
    for (let i = 0; i < samples.length; i++) {
      const s = samples[i];
      const dx = worldX - s.x;
      const dz = worldZ - s.z;
      const dSq = dx * dx + dz * dz;
      if (dSq < bestDistSq) {
        bestDistSq = dSq;
        bestIdx = i;
      }
    }
    const nearest = samples[bestIdx];
    const projOffset = (worldX - nearest.x) * nearest.tx + (worldZ - nearest.z) * nearest.tz;
    const s = nearest.s - firstS + projOffset;
    return Math.max(0, Math.min(ce.totalLength, s));
  }

  private findLeaderOnEdge(
    agentIndex: number,
    edgeIndex: number,
    arcS: number,
    egoHalfLengthM: number,
  ): { netGapM: number; speedMps: number } | null {
    let bestGap = Infinity;
    let bestSpeed = 0;
    for (let j = 0; j < this.agents.length; j++) {
      if (j === agentIndex) continue;
      const other = this.agents[j];
      if (!other.active || other.inBridge || other.edgeIndex !== edgeIndex) {
        continue;
      }
      if (other.arcS <= arcS) {
        continue;
      }
      const netGap = other.arcS - other.halfLengthM - (arcS + egoHalfLengthM);
      if (netGap < bestGap) {
        bestGap = netGap;
        bestSpeed = other.speedMps;
      }
    }
    if (!Number.isFinite(bestGap)) {
      return null;
    }
    return { netGapM: Math.max(0.05, bestGap), speedMps: bestSpeed };
  }

  private findPlayerAhead(
    agent: NpcAgent,
    playerPos: THREE.Vector3,
    playerVelocity?: THREE.Vector3,
  ): { netGapM: number; speedMps: number } | null {
    const toPlayerX = playerPos.x - agent.worldX;
    const toPlayerZ = playerPos.z - agent.worldZ;
    const fwdX = Math.sin(agent.yaw);
    const fwdZ = Math.cos(agent.yaw);
    const forwardProj = toPlayerX * fwdX + toPlayerZ * fwdZ;
    const lateralOffset = Math.abs(toPlayerX * fwdZ - toPlayerZ * fwdX);
    const corridorHalfWidth = agent.halfWidthM + 1.45;
    const isPlayerInCorridor =
      forwardProj > 0.0 && forwardProj < 65.0 && lateralOffset < corridorHalfWidth;
    if (!isPlayerInCorridor) {
      return null;
    }
    const netGapM = Math.max(0.05, forwardProj - agent.halfLengthM - 2.36);
    const playerFwdSpeed = playerVelocity ? playerVelocity.x * fwdX + playerVelocity.z * fwdZ : 0.0;
    return {
      netGapM,
      speedMps: Math.max(0.0, playerFwdSpeed),
    };
  }

  private isOncomingConflictForRightTurn(
    agentIndex: number,
    curEdge: CompiledLaneEdge,
    nextEdgeIndex: number,
    playerPos: THREE.Vector3,
    playerVelocity?: THREE.Vector3,
  ): boolean {
    const agent = this.agents[agentIndex];
    const nextEdge =
      nextEdgeIndex >= 0 && nextEdgeIndex < this.compiledEdges.length
        ? this.compiledEdges[nextEdgeIndex]
        : null;
    const junctionX = nextEdge ? (curEdge.endX + nextEdge.startX) * 0.5 : curEdge.endX;
    const junctionZ = nextEdge ? (curEdge.endZ + nextEdge.startZ) * 0.5 : curEdge.endZ;
    const junctionId = curEdge.edge.endJunctionId;

    let closePhysicalThreat = false;
    let approachingThreat = false;

    for (let j = 0; j < this.agents.length; j++) {
      if (j === agentIndex) continue;
      const other = this.agents[j];
      if (!other.active) continue;

      const oFwdX = Math.sin(other.yaw);
      const oFwdZ = Math.cos(other.yaw);
      const headingDot = curEdge.endTx * oFwdX + curEdge.endTz * oFwdZ;

      if (other.inBridge) {
        const distToJunction = Math.hypot(other.worldX - junctionX, other.worldZ - junctionZ);
        if (distToJunction < 18.0 && headingDot < -0.3) {
          closePhysicalThreat = true;
          approachingThreat = true;
        }
        continue;
      }

      if (headingDot >= -0.5) {
        continue;
      }

      const otherEdge = this.compiledEdges[other.edgeIndex];
      const sameJunctionTarget = junctionId !== null && otherEdge.edge.endJunctionId === junctionId;
      const distToEnd = Math.hypot(other.worldX - curEdge.endX, other.worldZ - curEdge.endZ);
      const nearSameJunction = sameJunctionTarget || distToEnd < 44.0;
      if (!nearSameJunction) {
        continue;
      }

      // 交差点中心を通過前の対向車のみを衝突候補にする（通過済みなら譲らない）
      const toEndX = curEdge.endX - other.worldX;
      const toEndZ = curEdge.endZ - other.worldZ;
      const distAlongOncoming = toEndX * oFwdX + toEndZ * oFwdZ;
      if (distAlongOncoming < -2.0 || distAlongOncoming > 40.0) {
        continue;
      }

      const remainingOnEdge = otherEdge.totalLength - other.arcS;
      const etaSec = remainingOnEdge / Math.max(2.0, other.speedMps);
      const isMovingOrEntering = other.speedMps > 1.2 || remainingOnEdge < 10.0;
      if (isMovingOrEntering && etaSec < 3.6) {
        approachingThreat = true;
        if (distAlongOncoming < 24.0 || etaSec < 2.2) {
          closePhysicalThreat = true;
        }
      }
    }

    // 対向から接近中のプレイヤー自車に対する右直回避
    if (playerVelocity) {
      const pSpeed = Math.hypot(playerVelocity.x, playerVelocity.z);
      if (pSpeed > 2.2) {
        const pDirX = playerVelocity.x / pSpeed;
        const pDirZ = playerVelocity.z / pSpeed;
        const headingDot = curEdge.endTx * pDirX + curEdge.endTz * pDirZ;
        const toJuncX = curEdge.endX - playerPos.x;
        const toJuncZ = curEdge.endZ - playerPos.z;
        const forwardDist = toJuncX * pDirX + toJuncZ * pDirZ;
        if (headingDot < -0.5 && forwardDist > 0.0 && forwardDist < 34.0) {
          approachingThreat = true;
          if (forwardDist < 24.0) {
            closePhysicalThreat = true;
          }
        }
      }
    }

    if (!approachingThreat) {
      return false;
    }
    // 対向車が遠方で停止/微速膠着し続けた場合のデッドロック救済（物理至近脅威がなければ 4.5s 後に徐行進入）
    if (agent.yieldWaitSec >= 4.5 && !closePhysicalThreat) {
      return false;
    }
    return true;
  }

  private isExitLaneSpillbackBlocked(nextEdgeIndex: number, egoHalfLengthM: number): boolean {
    if (nextEdgeIndex < 0 || nextEdgeIndex >= this.compiledEdges.length) {
      return false;
    }
    const minEntryClearance = Math.max(8.5, egoHalfLengthM * 2.0 + 4.5);
    for (let j = 0; j < this.agents.length; j++) {
      const other = this.agents[j];
      if (!other.active || other.inBridge || other.edgeIndex !== nextEdgeIndex) {
        continue;
      }
      const occupiedStartS = other.arcS - other.halfLengthM;
      if (occupiedStartS < minEntryClearance && other.speedMps < 1.2) {
        return true;
      }
    }
    return false;
  }

  private computeCrossEdgeConflictAccel(
    agentIndex: number,
    agent: NpcAgent,
    desiredSpeedMps: number,
    playerPos?: THREE.Vector3,
    playerVelocity?: THREE.Vector3,
    playerForward?: THREE.Vector3,
  ): number {
    let minAccel = Infinity;
    const fwdX = Math.sin(agent.yaw);
    const fwdZ = Math.cos(agent.yaw);
    const rightX = fwdZ;
    const rightZ = -fwdX;

    for (let j = 0; j < this.agents.length; j++) {
      if (j === agentIndex) continue;
      const other = this.agents[j];
      if (!other.active) continue;

      const sameEdgeLeader =
        !agent.inBridge && !other.inBridge && other.edgeIndex === agent.edgeIndex;
      if (sameEdgeLeader) {
        continue;
      }

      const dx = other.worldX - agent.worldX;
      const dz = other.worldZ - agent.worldZ;
      const distSq = dx * dx + dz * dz;
      if (distSq > 44.0 * 44.0) {
        continue;
      }

      if (distSq <= 784.0) {
        const forwardProj = dx * fwdX + dz * fwdZ;
        const lateralOffset = Math.abs(dx * rightX + dz * rightZ);
        const combinedHalfW = agent.halfWidthM + other.halfWidthM + 0.75;
        if (forwardProj > 0.2 && forwardProj <= 26.0 && lateralOffset <= combinedHalfW) {
          const oFwdX = Math.sin(other.yaw);
          const oFwdZ = Math.cos(other.yaw);
          const headingDot = fwdX * oFwdX + fwdZ * oFwdZ;
          const relFwdSpeed = other.speedMps * headingDot;
          const netGap = Math.max(0.05, forwardProj - agent.halfLengthM - other.halfLengthM);
          const accel = computeIdmAcceleration(
            agent.speedMps,
            desiredSpeedMps,
            netGap,
            agent.speedMps - Math.max(0, relFwdSpeed),
            agent.driverProfile,
          );
          if (accel < minAccel) {
            minAccel = accel;
          }
        }
      }

      // 予測 TTC チェック（交差点での直交横断・合流 T ボーン衝突回避）
      const ttc = computePredictiveTtcConflict({
        egoX: agent.worldX,
        egoZ: agent.worldZ,
        egoYaw: agent.yaw,
        egoSpeedMps: agent.speedMps,
        egoHalfLengthM: agent.halfLengthM,
        egoHalfWidthM: agent.halfWidthM,
        targetX: other.worldX,
        targetZ: other.worldZ,
        targetYaw: other.yaw,
        targetSpeedMps: other.speedMps,
        targetHalfLengthM: other.halfLengthM,
        targetHalfWidthM: other.halfWidthM,
        maxBrakeMps2: agent.driverProfile.maxBrakeMps2,
      });
      if (ttc.hasConflict && ttc.recommendedBrakeMps2 < minAccel) {
        minAccel = ttc.recommendedBrakeMps2;
      }
    }

    // プレイヤー自車（停車中含む）との交差点直交・割り込み衝突 & 予測 TTC 回避
    if (playerPos) {
      const pSpeed = playerVelocity ? Math.hypot(playerVelocity.x, playerVelocity.z) : 0;
      const pDx = playerPos.x - agent.worldX;
      const pDz = playerPos.z - agent.worldZ;
      const pDistSq = pDx * pDx + pDz * pDz;
      if (pDistSq <= 44.0 * 44.0) {
        if (pDistSq <= 784.0) {
          const forwardProj = pDx * fwdX + pDz * fwdZ;
          const lateralOffset = Math.abs(pDx * rightX + pDz * rightZ);
          if (
            forwardProj > 0.2 &&
            forwardProj <= 26.0 &&
            lateralOffset <= agent.halfWidthM + 1.45
          ) {
            const pTargetYaw =
              pSpeed > 0.5 && playerVelocity
                ? Math.atan2(playerVelocity.x, playerVelocity.z)
                : playerForward
                  ? Math.atan2(playerForward.x, playerForward.z)
                  : agent.yaw;
            const headingDot = fwdX * Math.sin(pTargetYaw) + fwdZ * Math.cos(pTargetYaw);
            const relFwdSpeed = pSpeed * headingDot;
            const netGap = Math.max(0.05, forwardProj - agent.halfLengthM - 2.36);
            const directAccel = computeIdmAcceleration(
              agent.speedMps,
              desiredSpeedMps,
              netGap,
              agent.speedMps - Math.max(0, relFwdSpeed),
              agent.driverProfile,
            );
            if (directAccel < minAccel) {
              minAccel = directAccel;
            }
          }
        }

        const playerYaw =
          pSpeed > 0.5 && playerVelocity
            ? Math.atan2(playerVelocity.x, playerVelocity.z)
            : playerForward
              ? Math.atan2(playerForward.x, playerForward.z)
              : 0;
        const playerTtc = computePredictiveTtcConflict({
          egoX: agent.worldX,
          egoZ: agent.worldZ,
          egoYaw: agent.yaw,
          egoSpeedMps: agent.speedMps,
          egoHalfLengthM: agent.halfLengthM,
          egoHalfWidthM: agent.halfWidthM,
          targetX: playerPos.x,
          targetZ: playerPos.z,
          targetYaw: playerYaw,
          targetSpeedMps: pSpeed,
          targetHalfLengthM: 2.36,
          targetHalfWidthM: 0.92,
          maxBrakeMps2: agent.driverProfile.maxBrakeMps2,
        });
        if (playerTtc.hasConflict && playerTtc.recommendedBrakeMps2 < minAccel) {
          minAccel = playerTtc.recommendedBrakeMps2;
        }
      }
    }

    return minAccel;
  }

  private evaluateLaneChangeTargetSafety(
    agentIndex: number,
    agent: NpcAgent,
    curEdge: CompiledLaneEdge,
    targetIdx: number,
    currentLeaderGap: number,
    currentLeaderSpeed: number,
    playerPos: THREE.Vector3,
    playerVelocity: THREE.Vector3 | undefined,
    requireAdvantage: boolean,
  ): { targetIdx: number; targetS: number; dir: -1 | 1 } | null {
    if (targetIdx < 0 || targetIdx >= this.compiledEdges.length) {
      return null;
    }
    const isBusKind = agent.vehicleKind === "bus_toei" || agent.vehicleKind === "bus_tokyu";
    const laneChangeDurationSec = isBusKind ? 3.2 : 2.3;
    // 交差点手前 30m の進路変更禁止（黄実線）区間への侵入を抑止
    const minSourceRemainingM = 34.0 + agent.speedMps * laneChangeDurationSec + 6.0;
    const minTargetRemainingM = 34.0 + agent.speedMps * laneChangeDurationSec + 4.0;
    const remainingToEnd = curEdge.totalLength - agent.arcS;
    if (remainingToEnd < minSourceRemainingM || agent.arcS < 12.0) {
      return null;
    }

    const curPose = this.sampleEdgePose(curEdge.edge, agent.arcS);
    const targetEdge = this.compiledEdges[targetIdx];
    const targetS = this.projectWorldOntoEdgeS(targetEdge, curPose.x, curPose.z);
    if (targetS < 4.0 || targetEdge.totalLength - targetS < minTargetRemainingM) {
      return null;
    }

    const targetPose = this.sampleEdgePose(targetEdge.edge, targetS);
    const dirDot = curPose.tx * targetPose.tx + curPose.tz * targetPose.tz;
    const latDist = Math.hypot(targetPose.x - curPose.x, targetPose.z - curPose.z);
    if (dirDot < 0.7 || latDist < 1.8 || latDist > 7.2) {
      return null;
    }

    let targetFrontGap = 150.0;
    let targetFrontSpeed = targetEdge.edge.speedLimit / 3.6;
    let targetRearGap = 150.0;
    let targetRearSpeed = 0.0;

    for (let j = 0; j < this.agents.length; j++) {
      if (j === agentIndex) continue;
      const other = this.agents[j];
      if (!other.active || other.inBridge || other.edgeIndex !== targetIdx) {
        continue;
      }
      const rawGap = other.arcS - targetS;
      if (rawGap >= 0) {
        const net = rawGap - other.halfLengthM - agent.halfLengthM;
        if (net < targetFrontGap) {
          targetFrontGap = net;
          targetFrontSpeed = other.speedMps;
        }
      } else {
        const net = -rawGap - other.halfLengthM - agent.halfLengthM;
        if (net < targetRearGap) {
          targetRearGap = net;
          targetRearSpeed = other.speedMps;
        }
      }
    }

    // プレイヤー自車の予測位置（0.9 秒先まで考慮）との隣接車線干渉チェック
    const predPlayerX = playerPos.x + (playerVelocity ? playerVelocity.x * 0.9 : 0);
    const predPlayerZ = playerPos.z + (playerVelocity ? playerVelocity.z * 0.9 : 0);
    for (const samplePos of [
      { px: playerPos.x, pz: playerPos.z },
      { px: predPlayerX, pz: predPlayerZ },
    ]) {
      const dx = samplePos.px - targetPose.x;
      const dz = samplePos.pz - targetPose.z;
      const fwdProj = dx * targetPose.tx + dz * targetPose.tz;
      const latProj = Math.abs(dx * targetPose.tz - dz * targetPose.tx);
      if (latProj < agent.halfWidthM + 1.45) {
        const playerFwdSpeed = Math.max(
          0,
          playerVelocity ? playerVelocity.x * targetPose.tx + playerVelocity.z * targetPose.tz : 0,
        );
        if (fwdProj >= 0) {
          const net = fwdProj - agent.halfLengthM - 2.36;
          if (net < targetFrontGap) {
            targetFrontGap = net;
            targetFrontSpeed = playerFwdSpeed;
          }
        } else {
          const net = -fwdProj - agent.halfLengthM - 2.36;
          if (net < targetRearGap) {
            targetRearGap = net;
            targetRearSpeed = playerFwdSpeed;
          }
        }
      }
    }

    const isSafe = evaluateLaneChangeSafety(
      agent.speedMps,
      targetFrontGap,
      targetFrontSpeed,
      targetRearGap,
      targetRearSpeed,
      agent.driverProfile,
    );
    if (!isSafe) {
      return null;
    }

    if (requireAdvantage) {
      const hasClearAdvantage =
        targetFrontGap > currentLeaderGap + 10.0 ||
        (targetFrontGap > 18.0 && targetFrontSpeed > currentLeaderSpeed + 2.0);
      if (!hasClearAdvantage) {
        return null;
      }
    }

    const leftDot =
      (targetPose.x - curPose.x) * curPose.tz + (targetPose.z - curPose.z) * -curPose.tx;
    const dir: -1 | 1 = leftDot >= 0 ? -1 : 1;
    return { targetIdx, targetS, dir };
  }

  private tryScheduleLaneChange(
    agentIndex: number,
    agent: NpcAgent,
    curEdge: CompiledLaneEdge,
    currentIdmAccel: number,
    currentLeaderGap: number,
    currentLeaderSpeed: number,
    playerPos: THREE.Vector3,
    playerVelocity?: THREE.Vector3,
  ): boolean {
    if (
      agent.inBridge ||
      agent.laneChangeActive ||
      agent.laneChangePendingTargetEdgeIndex >= 0 ||
      agent.laneChangeCooldownSec > 0
    ) {
      return false;
    }
    const isImpeded = currentIdmAccel < -0.35 || agent.slowBlockedTimerSec > 1.1;
    if (!isImpeded) {
      return false;
    }

    const candidates = [curEdge.leftAdjacentEdgeIndex, curEdge.rightAdjacentEdgeIndex];
    for (let c = 0; c < candidates.length; c++) {
      const candidate = this.evaluateLaneChangeTargetSafety(
        agentIndex,
        agent,
        curEdge,
        candidates[c],
        currentLeaderGap,
        currentLeaderSpeed,
        playerPos,
        playerVelocity,
        true,
      );
      if (!candidate) {
        continue;
      }
      // 道交法第53条: 横移動開始前にウインカーを先行点灯する
      agent.laneChangePendingTargetEdgeIndex = candidate.targetIdx;
      agent.laneChangePendingDir = candidate.dir;
      agent.laneChangePreSignalSec = NPC_LANE_CHANGE_PRE_SIGNAL_SEC;
      agent.slowBlockedTimerSec = 0.0;
      agent.turnSignal = candidate.dir === -1 ? "left" : "right";
      return true;
    }

    return false;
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
      const aHalfW = agent.halfWidthM;
      const aHalfL = agent.halfLengthM;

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

    if (!collided && this.recentPhysicsCollisionSec > 0 && nearestDistanceM < 12.0) {
      collided = true;
      collidedAgentSpeedKmh = Math.max(collidedAgentSpeedKmh, this.recentPhysicsCollisionImpactKmh);
    }

    return { collided, nearestDistanceM, collidedAgentSpeedKmh };
  }

  public update(params: NpcTrafficUpdateParams): void {
    if (this.isDisposed || this.compiledEdges.length === 0) {
      return;
    }
    const dt = Math.max(0.0, Math.min(0.1, params.dt));
    this.elapsedSec += dt;
    this.recentPhysicsCollisionSec = Math.max(0, this.recentPhysicsCollisionSec - dt);
    if (this.recentPhysicsCollisionSec === 0) {
      this.recentPhysicsCollisionImpactKmh = 0;
    }
    const {
      playerPos,
      playerForward,
      playerVelocity,
      cameraPos,
      cameraForward,
      headlightsOn,
      nightFactor,
      timeOfDay = "day",
      trafficSignalController,
      spatialRuleIndex = null,
      roadSurface = "dry",
    } = params;
    const surfaceScale = ROAD_SURFACE_AI_SCALES[roadSurface];

    // 信号フェーズの軽量スナップショット更新
    this.signalStateCache.clear();
    if (trafficSignalController) {
      const summaries = trafficSignalController.getIntersectionSummaries();
      for (const s of summaries) {
        const summaryWithArrows = s as typeof s & {
          axisAHasArrow?: boolean;
          axisBHasArrow?: boolean;
        };
        this.signalStateCache.set(s.intersectionId, {
          axisA: s.currentState.axisA.vehicle,
          axisB: s.currentState.axisB.vehicle,
          scramblePedestrian: s.currentState.scramblePedestrian,
          isScramble: s.isScramble,
          axisAHasArrow: summaryWithArrows.axisAHasArrow ?? true,
          axisBHasArrow: summaryWithArrows.axisBHasArrow ?? true,
        });
      }
    }
    const spatialSignals = trafficSignalController?.getSpatialSignals?.() ?? EMPTY_SPATIAL_SIGNALS;

    // 時間帯・天候に応じてヘッドライト＆テールランプ＆ウインカー＆タクシー行灯＆バス行先LEDの発光強度を同期
    this.headlightMat.emissiveIntensity = headlightsOn ? 3.8 + nightFactor * 2.2 : 0.45;
    this.taillightMat.emissiveIntensity = headlightsOn ? 2.6 + nightFactor * 1.6 : 1.1;
    this.blinkerMat.emissiveIntensity = headlightsOn ? 2.4 + nightFactor * 1.2 : 1.8;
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

      const slotBeforeMove = this.physicsSlots[i];
      if (slotBeforeMove && slotBeforeMove.enabled && slotBeforeMove.hasPrevPose) {
        slotBeforeMove.prevX = agent.worldX;
        slotBeforeMove.prevY = agent.worldY;
        slotBeforeMove.prevZ = agent.worldZ;
        slotBeforeMove.prevYaw = agent.yaw;
        slotBeforeMove.prevPitch = agent.pitch;
      }

      if (agent.collisionHoldSec > 0) {
        agent.collisionHoldSec = Math.max(0, agent.collisionHoldSec - dt);
        const distToPlayer = Math.hypot(agent.worldX - playerPos.x, agent.worldZ - playerPos.z);
        const isStillBlockedByPlayer = distToPlayer < agent.halfLengthM + 3.4;
        if (agent.collisionHoldSec <= 0 && isStillBlockedByPlayer) {
          agent.collisionHoldSec = 0.5;
        }
        if (agent.collisionHoldSec > 0) {
          agent.speedMps = 0;
          agent.turnSignal = "hazard";
          agent.isYielding = true;
          if (!agent.braking) {
            agent.braking = true;
            this.syncAgentTaillightColor(i, BRAKE_ON_COLOR);
            tailColorDirty = true;
          }
          this.writeAgentMatrices(i, agent);
          continue;
        }
        if (agent.turnSignal === "hazard") {
          agent.turnSignal = "off";
        }
      }

      agent.laneChangeCooldownSec = Math.max(0.0, agent.laneChangeCooldownSec - dt);

      const activeProfile: NpcDriverProfile =
        roadSurface === "dry"
          ? agent.driverProfile
          : {
              ...agent.driverProfile,
              timeHeadwaySec: agent.driverProfile.timeHeadwaySec * surfaceScale.headwayScale,
              comfortDecelMps2:
                agent.driverProfile.comfortDecelMps2 * surfaceScale.comfortDecelScale,
              maxLateralAccelMps2:
                agent.driverProfile.maxLateralAccelMps2 * surfaceScale.lateralAccelScale,
            };

      if (agent.inBridge) {
        const bridgeFromEdge = this.compiledEdges[agent.edgeIndex];
        const bridgeNextEdge =
          agent.bridgeNextEdgeIndex >= 0 && agent.bridgeNextEdgeIndex < this.compiledEdges.length
            ? this.compiledEdges[agent.bridgeNextEdgeIndex]
            : null;
        const bridgeLimitKmh = Math.min(
          bridgeFromEdge?.edge.speedLimit ?? 60,
          bridgeNextEdge?.edge.speedLimit ?? 60,
        );
        const bridgeLegalMps = Math.max(2.5, bridgeLimitKmh / 3.6);
        const turnSpeedCap =
          agent.plannedTurnKind === "left" ||
          agent.plannedTurnKind === "right" ||
          agent.plannedTurnKind === "uturn"
            ? activeProfile.turnSpeedMps
            : bridgeLegalMps * activeProfile.cruiseFactor;
        const desiredCruise = Math.max(
          2.5,
          Math.min(bridgeLegalMps * activeProfile.cruiseFactor, turnSpeedCap) *
            surfaceScale.speedScale,
        );

        let accelMps2 = computeIdmAcceleration(
          agent.speedMps,
          desiredCruise,
          Infinity,
          0,
          activeProfile,
        );

        const playerAhead = this.findPlayerAhead(agent, playerPos, playerVelocity);
        if (playerAhead) {
          const pAccel = computeIdmAcceleration(
            agent.speedMps,
            desiredCruise,
            playerAhead.netGapM,
            agent.speedMps - playerAhead.speedMps,
            activeProfile,
          );
          if (pAccel < accelMps2) accelMps2 = pAccel;
        }

        const crossAccel = this.computeCrossEdgeConflictAccel(
          i,
          agent,
          desiredCruise,
          playerPos,
          playerVelocity,
          playerForward,
        );
        if (crossAccel < accelMps2) {
          accelMps2 = crossAccel;
        }

        const nextSpeed = Math.max(
          0.0,
          Math.min(bridgeLegalMps, desiredCruise, agent.speedMps + accelMps2 * dt),
        );
        const isBrakingNow =
          accelMps2 < -0.65 || (nextSpeed < 0.4 && desiredCruise > 0.5 && accelMps2 < 0);
        if (agent.braking !== isBrakingNow) {
          agent.braking = isBrakingNow;
          this.syncAgentTaillightColor(
            i,
            isBrakingNow ? BRAKE_ON_COLOR : headlightsOn ? TAIL_NORMAL_COLOR : TAIL_DAY_OFF_COLOR,
          );
          tailColorDirty = true;
        }

        if (bridgeFromEdge && bridgeNextEdge) {
          agent.turnSignal = computeRecommendedTurnSignalForTransition(
            bridgeFromEdge.endTx,
            bridgeFromEdge.endTz,
            bridgeNextEdge.startTx,
            bridgeNextEdge.startTz,
            agent.plannedTurnKind,
          );
        } else {
          agent.turnSignal =
            agent.plannedTurnKind === "left"
              ? "left"
              : agent.plannedTurnKind === "right" || agent.plannedTurnKind === "uturn"
                ? "right"
                : "off";
        }
        agent.isYielding = false;
        agent.speedMps = nextSpeed;
        agent.bridgeS += agent.speedMps * dt;

        const hasFinishedBridge = agent.bridgeS >= agent.bridgeLength;
        if (hasFinishedBridge) {
          const overshootS = Math.max(0, agent.bridgeS - agent.bridgeLength);
          agent.inBridge = false;
          agent.bridgeCurve = null;
          agent.edgeIndex = agent.bridgeNextEdgeIndex;
          agent.arcS = overshootS;
          agent.stopSignWaitSec = 0;
          agent.stopSignClearedEdgeIndex = -1;
          agent.clearedStopZoneId = "";
          agent.yieldWaitSec = 0;
          const nextPlanned = this.chooseNextTransition(agent.edgeIndex, agent.vehicleKind);
          agent.plannedNextEdgeIndex = nextPlanned ? nextPlanned.edgeIndex : -1;
          agent.plannedTurnKind = nextPlanned ? nextPlanned.turnKind : "straight";
          agent.turnSignal = "off";

          const activeEdge = this.compiledEdges[agent.edgeIndex];
          const pose = this.sampleEdgePose(activeEdge.edge, agent.arcS);
          agent.worldX = pose.x;
          agent.worldY = pose.y;
          agent.worldZ = pose.z;
          agent.yaw = dampAngle(agent.yaw, pose.yaw, 14.0, dt);
          agent.pitch = dampAngle(agent.pitch, pose.pitch, 10.0, dt);
        } else if (agent.bridgeCurve) {
          const pose = evaluateJunctionBezierPose(agent.bridgeCurve, agent.bridgeS);
          agent.worldX = pose.x;
          agent.worldY = pose.y;
          agent.worldZ = pose.z;
          agent.yaw = dampAngle(agent.yaw, pose.yaw, 14.0, dt);
          agent.pitch = dampAngle(agent.pitch, pose.pitch, 10.0, dt);
        } else {
          const t = agent.bridgeLength > 1e-4 ? agent.bridgeS / agent.bridgeLength : 1.0;
          agent.worldX = agent.bridgeStartX + (agent.bridgeEndX - agent.bridgeStartX) * t;
          agent.worldY = agent.bridgeStartY + (agent.bridgeEndY - agent.bridgeStartY) * t;
          agent.worldZ = agent.bridgeStartZ + (agent.bridgeEndZ - agent.bridgeStartZ) * t;
          agent.yaw = dampAngle(agent.yaw, agent.bridgeYaw, 14.0, dt);
          agent.pitch = dampAngle(agent.pitch, agent.bridgePitch, 10.0, dt);
        }
      } else {
        const curEdge = this.compiledEdges[agent.edgeIndex];
        const remainingToEnd = curEdge.totalLength - agent.arcS;

        // 進行予定の次エッジが未設定・無効なら決定する
        if (agent.plannedNextEdgeIndex < 0 && curEdge.nextTransitions.length > 0) {
          const planned = this.chooseNextTransition(agent.edgeIndex, agent.vehicleKind);
          if (planned) {
            agent.plannedNextEdgeIndex = planned.edgeIndex;
            agent.plannedTurnKind = planned.turnKind;
          }
        }

        // 1. 動的法定速度（現車線・標識323・次車線先読み）・曲率・右左折減速上限から目標巡航速度を算出
        let effectiveLegalLimitKmh = curEdge.edge.speedLimit;
        let upcomingSpeedCapMps = Infinity;
        if (spatialRuleIndex) {
          const signLimit = spatialRuleIndex.queryUpcomingSpeedLimit(
            agent.worldX,
            agent.worldZ,
            agent.yaw,
            45.0,
          );
          if (signLimit) {
            if (signLimit.distanceM <= 0.5) {
              effectiveLegalLimitKmh = Math.min(effectiveLegalLimitKmh, signLimit.speedLimitKmh);
            } else if (signLimit.speedLimitKmh < effectiveLegalLimitKmh) {
              const vTarget = Math.max(
                2.5,
                (signLimit.speedLimitKmh / 3.6) * surfaceScale.speedScale,
              );
              upcomingSpeedCapMps = Math.min(
                upcomingSpeedCapMps,
                Math.sqrt(vTarget * vTarget + 2.0 * 2.2 * signLimit.distanceM),
              );
            }
          }
        }
        if (
          agent.plannedNextEdgeIndex >= 0 &&
          agent.plannedNextEdgeIndex < this.compiledEdges.length &&
          remainingToEnd < 35.0
        ) {
          const nextLimitKmh = this.compiledEdges[agent.plannedNextEdgeIndex].edge.speedLimit;
          if (nextLimitKmh < effectiveLegalLimitKmh) {
            const vTarget = Math.max(2.5, (nextLimitKmh / 3.6) * surfaceScale.speedScale);
            upcomingSpeedCapMps = Math.min(
              upcomingSpeedCapMps,
              Math.sqrt(vTarget * vTarget + 2.0 * 2.2 * Math.max(0, remainingToEnd)),
            );
          }
        }
        const effectiveLegalLimitMps = Math.max(2.5, effectiveLegalLimitKmh / 3.6);
        const profileCruiseMps =
          effectiveLegalLimitMps * activeProfile.cruiseFactor * surfaceScale.speedScale;
        agent.targetCruiseMps = effectiveLegalLimitMps * agent.driverProfile.cruiseFactor;

        const curvatureCap = this.sampleCurvatureLookaheadSpeedLimit(
          curEdge,
          agent.arcS,
          activeProfile.maxLateralAccelMps2,
        );
        let turnApproachCap = profileCruiseMps;
        const isTurningSoon =
          remainingToEnd < 26.0 &&
          (agent.plannedTurnKind === "left" ||
            agent.plannedTurnKind === "right" ||
            agent.plannedTurnKind === "uturn");
        if (isTurningSoon) {
          const blend = 1.0 - Math.max(0.0, remainingToEnd) / 26.0;
          turnApproachCap =
            profileCruiseMps + (activeProfile.turnSpeedMps - profileCruiseMps) * blend;
        }
        const desiredCruise = Math.max(
          2.5,
          Math.min(profileCruiseMps, upcomingSpeedCapMps, curvatureCap, turnApproachCap),
        );

        // 2. ウインカー指示（車線変更中・事前合図・交差点38m手前のUターン/斜め分岐含む）
        if (agent.laneChangeActive) {
          agent.turnSignal = agent.laneChangeDir === -1 ? "left" : "right";
        } else if (
          agent.laneChangePendingTargetEdgeIndex >= 0 &&
          agent.laneChangePendingDir !== 0
        ) {
          agent.turnSignal = agent.laneChangePendingDir === -1 ? "left" : "right";
        } else if (
          remainingToEnd < 38.0 &&
          agent.plannedNextEdgeIndex >= 0 &&
          agent.plannedNextEdgeIndex < this.compiledEdges.length
        ) {
          const nextEdge = this.compiledEdges[agent.plannedNextEdgeIndex];
          agent.turnSignal = computeRecommendedTurnSignalForTransition(
            curEdge.endTx,
            curEdge.endTz,
            nextEdge.startTx,
            nextEdge.startTz,
            agent.plannedTurnKind,
          );
        } else {
          agent.turnSignal = "off";
        }

        // 3. 自由走行 IDM ベース加速度
        let accelMps2 = computeIdmAcceleration(
          agent.speedMps,
          desiredCruise,
          Infinity,
          0,
          agent.driverProfile,
        );
        let hasStopConstraint = false;
        let maxAllowedArcS = Infinity;

        // 4a. 交差点信号停止・右折矢印（矢印有無＆右折可能車線確認）・黄色ジレンマゾーン制御
        const signalInfo = this.resolveSignalAspectForEdge(curEdge);
        const stopLineOffsetM = 3.2 + agent.halfLengthM;
        const distToStopLineM = remainingToEnd - stopLineOffsetM;
        if (signalInfo && remainingToEnd < 46.0 && remainingToEnd > -1.0) {
          const isRightTurnCapableLane =
            curEdge.edge.laneIndex === 0 || curEdge.edge.arrow.includes("right");
          const decision = evaluateSignalDecision(
            signalInfo.aspect,
            signalInfo.isScramble,
            agent.plannedTurnKind,
            agent.speedMps,
            distToStopLineM,
            signalInfo.hasArrowUnit,
            isRightTurnCapableLane,
          );
          if (decision === "stop") {
            hasStopConstraint = true;
            maxAllowedArcS = Math.min(
              maxAllowedArcS,
              Math.max(agent.arcS, curEdge.totalLength - Math.max(0.5, stopLineOffsetM - 0.2)),
            );
            const sigAccel = computeStopLineIdmAcceleration(
              agent.speedMps,
              desiredCruise,
              Math.max(0.05, distToStopLineM),
              agent.driverProfile,
            );
            if (sigAccel < accelMps2) accelMps2 = sigAccel;
          }
        }

        // 4b. 区間途中 / カーブ道路 / 単独 3D 信号機
        if (spatialSignals.length > 0) {
          const aFwdX = Math.sin(agent.yaw);
          const aFwdZ = Math.cos(agent.yaw);
          for (let sIdx = 0; sIdx < spatialSignals.length; sIdx++) {
            const sp = spatialSignals[sIdx];
            const dirDot = aFwdX * sp.dirX + aFwdZ * sp.dirZ;
            if (dirDot < 0.6) {
              continue;
            }
            const rx = sp.stopLineX - agent.worldX;
            const rz = sp.stopLineZ - agent.worldZ;
            const spDistToStopLineM = rx * sp.dirX + rz * sp.dirZ;
            if (spDistToStopLineM < -0.5 || spDistToStopLineM > 42.0) {
              continue;
            }
            const lateralDist = Math.abs(rx * sp.dirZ - rz * sp.dirX);
            if (lateralDist > sp.maxLateralWidthM) {
              continue;
            }
            const spDecision = evaluateSignalDecision(
              sp.aspect,
              false,
              "straight",
              agent.speedMps,
              spDistToStopLineM,
              sp.hasArrowUnit,
              false,
            );
            if (spDecision === "stop") {
              hasStopConstraint = true;
              const desiredStopArcS = agent.arcS + Math.max(0, spDistToStopLineM);
              maxAllowedArcS = Math.min(maxAllowedArcS, Math.max(agent.arcS, desiredStopArcS));
              const spAccel = computeStopLineIdmAcceleration(
                agent.speedMps,
                desiredCruise,
                Math.max(0.05, spDistToStopLineM),
                agent.driverProfile,
              );
              if (spAccel < accelMps2) accelMps2 = spAccel;
            }
          }
        }

        // 5. 「止まれ」一時停止（標識 330 および非信号交差点アームの完全停止＋保持制御）
        if (spatialRuleIndex) {
          const stopMatch = spatialRuleIndex.queryUpcomingStopZone(
            agent.worldX,
            agent.worldZ,
            agent.yaw,
            34.0,
          );
          if (stopMatch) {
            const zoneId = stopMatch.zone.id;
            const isSignalizedJunctionStop =
              zoneId.startsWith("junction-stop:") &&
              this.signalStateCache.has(zoneId.split(":")[1] ?? "");
            if (!isSignalizedJunctionStop && agent.clearedStopZoneId !== zoneId) {
              const distBeforeLineM = -stopMatch.signedPosFromStopLineM;
              const isStoppedInZone =
                distBeforeLineM <= 11.5 && distBeforeLineM >= -0.4 && agent.speedMps <= 0.45;
              if (isStoppedInZone) {
                agent.stopSignWaitSec += dt;
                if (agent.stopSignWaitSec >= agent.driverProfile.stopSignHoldSec) {
                  agent.clearedStopZoneId = zoneId;
                  agent.stopSignWaitSec = 0;
                } else {
                  hasStopConstraint = true;
                  accelMps2 = Math.min(accelMps2, -agent.driverProfile.comfortDecelMps2);
                }
              } else if (distBeforeLineM > -0.4) {
                hasStopConstraint = true;
                const stopTargetDistM = Math.max(0.05, distBeforeLineM - 1.5);
                maxAllowedArcS = Math.min(
                  maxAllowedArcS,
                  Math.max(agent.arcS, agent.arcS + Math.max(0, distBeforeLineM - 0.5)),
                );
                const signAccel = computeStopLineIdmAcceleration(
                  agent.speedMps,
                  desiredCruise,
                  stopTargetDistM,
                  agent.driverProfile,
                );
                if (signAccel < accelMps2) accelMps2 = signAccel;
              }
            }
          }
        } else {
          const needsStopSignHold =
            !signalInfo &&
            curEdge.hasStopSignAtEnd &&
            agent.stopSignClearedEdgeIndex !== agent.edgeIndex;
          if (needsStopSignHold && remainingToEnd < 26.0) {
            const stopDistM = Math.max(0.05, remainingToEnd - (3.0 + agent.halfLengthM));
            if (remainingToEnd <= 5.5 + agent.halfLengthM && agent.speedMps <= 0.45) {
              agent.stopSignWaitSec += dt;
              if (agent.stopSignWaitSec >= agent.driverProfile.stopSignHoldSec) {
                agent.stopSignClearedEdgeIndex = agent.edgeIndex;
              } else {
                hasStopConstraint = true;
                accelMps2 = Math.min(accelMps2, -agent.driverProfile.comfortDecelMps2);
              }
            } else {
              hasStopConstraint = true;
              maxAllowedArcS = Math.min(
                maxAllowedArcS,
                Math.max(agent.arcS, curEdge.totalLength - Math.max(0.5, 2.5 + agent.halfLengthM)),
              );
              const signAccel = computeStopLineIdmAcceleration(
                agent.speedMps,
                desiredCruise,
                stopDistM,
                agent.driverProfile,
              );
              if (signAccel < accelMps2) accelMps2 = signAccel;
            }
          }
        }

        // 6. 右折時の対向直進車譲り（右直事故防止：赤右折矢印時は対向が赤のため譲り不要）
        const isRedRightArrowPhase = signalInfo?.aspect === "red_right_arrow";
        const checkRightYield =
          agent.plannedTurnKind === "right" &&
          remainingToEnd < 18.0 &&
          remainingToEnd > 0.5 &&
          !hasStopConstraint &&
          !isRedRightArrowPhase;
        if (
          checkRightYield &&
          this.isOncomingConflictForRightTurn(
            i,
            curEdge,
            agent.plannedNextEdgeIndex,
            playerPos,
            playerVelocity,
          )
        ) {
          agent.isYielding = true;
          agent.yieldWaitSec += dt;
          hasStopConstraint = true;
          const yieldDist = Math.max(0.05, remainingToEnd - (1.8 + agent.halfLengthM));
          const yieldAccel = computeStopLineIdmAcceleration(
            agent.speedMps,
            desiredCruise,
            yieldDist,
            agent.driverProfile,
          );
          if (yieldAccel < accelMps2) accelMps2 = yieldAccel;
        } else {
          agent.isYielding = false;
          agent.yieldWaitSec = 0.0;
        }

        // 7. 交差点スピルバック（前方詰まり）進入抑止
        if (
          remainingToEnd < 12.0 &&
          !hasStopConstraint &&
          agent.plannedNextEdgeIndex >= 0 &&
          this.isExitLaneSpillbackBlocked(agent.plannedNextEdgeIndex, agent.halfLengthM)
        ) {
          hasStopConstraint = true;
          const spillDist = Math.max(0.05, remainingToEnd - (2.4 + agent.halfLengthM));
          const spillAccel = computeStopLineIdmAcceleration(
            agent.speedMps,
            desiredCruise,
            spillDist,
            agent.driverProfile,
          );
          if (spillAccel < accelMps2) accelMps2 = spillAccel;
        }

        // 8. 同一車線先行 NPC 車両への IDM 追従制御
        const leader = this.findLeaderOnEdge(i, agent.edgeIndex, agent.arcS, agent.halfLengthM);
        let leaderGapForMobil = 150.0;
        let leaderSpeedForMobil = desiredCruise;
        let leaderIdmAccel = accelMps2;
        if (leader) {
          leaderGapForMobil = leader.netGapM;
          leaderSpeedForMobil = leader.speedMps;
          const lAccel = computeIdmAcceleration(
            agent.speedMps,
            desiredCruise,
            leader.netGapM,
            agent.speedMps - leader.speedMps,
            agent.driverProfile,
          );
          leaderIdmAccel = lAccel;
          if (lAccel < accelMps2) accelMps2 = lAccel;
        }

        // 9. プレイヤー自車への IDM 追従・前方回避
        const playerAhead = this.findPlayerAhead(agent, playerPos, playerVelocity);
        if (playerAhead) {
          if (playerAhead.netGapM < leaderGapForMobil) {
            leaderGapForMobil = playerAhead.netGapM;
            leaderSpeedForMobil = playerAhead.speedMps;
          }
          const pAccel = computeIdmAcceleration(
            agent.speedMps,
            desiredCruise,
            playerAhead.netGapM,
            agent.speedMps - playerAhead.speedMps,
            agent.driverProfile,
          );
          if (pAccel < leaderIdmAccel) leaderIdmAccel = pAccel;
          if (pAccel < accelMps2) accelMps2 = pAccel;
        }

        // 10. 交差・合流・ブリッジ通過中の周辺 NPC およびプレイヤーとの衝突・TTC 回避
        const crossAccel = this.computeCrossEdgeConflictAccel(
          i,
          agent,
          desiredCruise,
          playerPos,
          playerVelocity,
          playerForward,
        );
        if (crossAccel < accelMps2) {
          accelMps2 = crossAccel;
        }

        // 11. 速度統合（法定速度厳格クランプ）＆ブレーキランプ制御
        const nextSpeed = Math.max(
          0.0,
          Math.min(effectiveLegalLimitMps, desiredCruise, agent.speedMps + accelMps2 * dt),
        );
        const isBrakingNow =
          accelMps2 < -0.65 ||
          (hasStopConstraint && nextSpeed < 0.6) ||
          (agent.speedMps > 0.2 && nextSpeed < 0.35);
        if (agent.braking !== isBrakingNow) {
          agent.braking = isBrakingNow;
          this.syncAgentTaillightColor(
            i,
            isBrakingNow ? BRAKE_ON_COLOR : headlightsOn ? TAIL_NORMAL_COLOR : TAIL_DAY_OFF_COLOR,
          );
          tailColorDirty = true;
        }

        agent.speedMps = nextSpeed;

        // 12. 低速走行が続く場合のみ事前合図付き MOBIL 隣接車線変更を試行（赤信号・一時停止待ち時は禁止）
        const isBlockedByVehicle = !hasStopConstraint && (leader !== null || playerAhead !== null);
        if (isBlockedByVehicle && nextSpeed < desiredCruise * 0.62) {
          agent.slowBlockedTimerSec += dt;
        } else {
          agent.slowBlockedTimerSec = 0.0;
        }
        if (isBlockedByVehicle && (leaderIdmAccel < -0.35 || agent.slowBlockedTimerSec > 1.1)) {
          this.tryScheduleLaneChange(
            i,
            agent,
            curEdge,
            leaderIdmAccel,
            leaderGapForMobil,
            leaderSpeedForMobil,
            playerPos,
            playerVelocity,
          );
        }

        // 12a. 事前合図経過後の車線変更安全再検証と実行（停止制約・黄実線接近時は中止）
        if (agent.laneChangePendingTargetEdgeIndex >= 0) {
          const shouldCancelPending = hasStopConstraint || remainingToEnd <= 35.0;
          if (shouldCancelPending) {
            agent.laneChangePendingTargetEdgeIndex = -1;
            agent.laneChangePendingDir = 0;
            agent.laneChangePreSignalSec = 0;
          } else {
            agent.laneChangePreSignalSec -= dt;
            if (agent.laneChangePreSignalSec <= 0) {
              const targetIdx = agent.laneChangePendingTargetEdgeIndex;
              agent.laneChangePendingTargetEdgeIndex = -1;
              agent.laneChangePendingDir = 0;
              agent.laneChangePreSignalSec = 0;
              const recheck = this.evaluateLaneChangeTargetSafety(
                i,
                agent,
                curEdge,
                targetIdx,
                leaderGapForMobil,
                leaderSpeedForMobil,
                playerPos,
                playerVelocity,
                false,
              );
              if (recheck) {
                const isBus = agent.vehicleKind === "bus_toei" || agent.vehicleKind === "bus_tokyu";
                const nextPlanned = this.chooseNextTransition(recheck.targetIdx, agent.vehicleKind);
                agent.laneChangeActive = true;
                agent.laneChangeFromEdgeIndex = agent.edgeIndex;
                agent.laneChangeFromArcS = agent.arcS;
                agent.laneChangeProgress = 0.0;
                agent.laneChangeDurationSec = isBus ? 3.2 : 2.3;
                agent.laneChangeDir = recheck.dir;
                agent.laneChangeCooldownSec = 6.0;
                agent.edgeIndex = recheck.targetIdx;
                agent.arcS = recheck.targetS;
                agent.stopSignWaitSec = 0.0;
                agent.plannedNextEdgeIndex = nextPlanned ? nextPlanned.edgeIndex : -1;
                agent.plannedTurnKind = nextPlanned ? nextPlanned.turnKind : "straight";
                agent.turnSignal = recheck.dir === -1 ? "left" : "right";
              } else {
                agent.laneChangeCooldownSec = 1.5;
              }
            }
          }
        }

        // 12b. 車線変更前半に停止制約または黄実線へ接近した場合は元車線へ安全中止
        if (
          agent.laneChangeActive &&
          agent.laneChangeProgress < 0.35 &&
          (hasStopConstraint || remainingToEnd <= 35.0) &&
          agent.laneChangeFromEdgeIndex >= 0 &&
          agent.laneChangeFromEdgeIndex < this.compiledEdges.length
        ) {
          agent.edgeIndex = agent.laneChangeFromEdgeIndex;
          agent.arcS = agent.laneChangeFromArcS;
          agent.laneChangeActive = false;
          agent.laneChangeDir = 0;
          agent.laneChangeCooldownSec = 3.0;
          const restored = this.chooseNextTransition(agent.edgeIndex, agent.vehicleKind);
          agent.plannedNextEdgeIndex = restored ? restored.edgeIndex : -1;
          agent.plannedTurnKind = restored ? restored.turnKind : "straight";
        }

        // tryScheduleLaneChange 実行時は edgeIndex/arcS が隣接車線へ移っている
        const activeEdgeAfterMobil = this.compiledEdges[agent.edgeIndex];
        const nextArcS = agent.arcS + agent.speedMps * dt;
        agent.arcS = hasStopConstraint ? Math.min(maxAllowedArcS, nextArcS) : nextArcS;
        if (agent.laneChangeActive) {
          agent.laneChangeFromArcS += agent.speedMps * dt;
          agent.laneChangeProgress += dt / Math.max(0.5, agent.laneChangeDurationSec);
        }

        // 13. 車線エッジ終端の次エッジ遷移（停止制約中は絶対に交差点進入させない）
        if (!hasStopConstraint && agent.arcS >= activeEdgeAfterMobil.totalLength) {
          agent.laneChangeActive = false;
          agent.laneChangeDir = 0;
          agent.laneChangePendingTargetEdgeIndex = -1;
          agent.laneChangePreSignalSec = 0;

          let nextIdx = agent.plannedNextEdgeIndex;
          if (
            nextIdx < 0 ||
            nextIdx >= this.compiledEdges.length ||
            !activeEdgeAfterMobil.nextEdgeIndices.includes(nextIdx)
          ) {
            const fallbackTransition = this.chooseNextTransition(
              agent.edgeIndex,
              agent.vehicleKind,
            );
            nextIdx = fallbackTransition ? fallbackTransition.edgeIndex : -1;
            if (fallbackTransition) {
              agent.plannedTurnKind = fallbackTransition.turnKind;
            }
          }

          if (nextIdx >= 0) {
            const nextEdge = this.compiledEdges[nextIdx];
            const gapDx = nextEdge.startX - activeEdgeAfterMobil.endX;
            const gapDz = nextEdge.startZ - activeEdgeAfterMobil.endZ;
            const gapDist = Math.hypot(gapDx, gapDz);
            const overshootS = Math.max(0, agent.arcS - activeEdgeAfterMobil.totalLength);

            const needsJunctionBridge = gapDist > 2.5;
            if (needsJunctionBridge) {
              const turnKind = classifyTurnManeuver(
                activeEdgeAfterMobil.endTx,
                activeEdgeAfterMobil.endTz,
                nextEdge.startTx,
                nextEdge.startTz,
              );
              const curve = buildJunctionBezierCurve({
                startX: activeEdgeAfterMobil.endX,
                startY: activeEdgeAfterMobil.endY,
                startZ: activeEdgeAfterMobil.endZ,
                startTx: activeEdgeAfterMobil.endTx,
                startTz: activeEdgeAfterMobil.endTz,
                endX: nextEdge.startX,
                endY: nextEdge.startY,
                endZ: nextEdge.startZ,
                endTx: nextEdge.startTx,
                endTz: nextEdge.startTz,
                turnKind,
              });
              agent.inBridge = true;
              agent.bridgeCurve = curve;
              agent.bridgeLength = curve.totalLength;
              agent.bridgeS = Math.min(curve.totalLength, overshootS);
              agent.bridgeStartX = activeEdgeAfterMobil.endX;
              agent.bridgeStartY = activeEdgeAfterMobil.endY;
              agent.bridgeStartZ = activeEdgeAfterMobil.endZ;
              agent.bridgeEndX = nextEdge.startX;
              agent.bridgeEndY = nextEdge.startY;
              agent.bridgeEndZ = nextEdge.startZ;
              agent.bridgeNextEdgeIndex = nextIdx;
              agent.bridgeYaw = Math.atan2(gapDx, gapDz);
              agent.bridgePitch = -Math.atan2(
                nextEdge.startY - activeEdgeAfterMobil.endY,
                Math.max(0.01, gapDist),
              );
              agent.plannedTurnKind = turnKind;

              const pose = evaluateJunctionBezierPose(curve, agent.bridgeS);
              agent.worldX = pose.x;
              agent.worldY = pose.y;
              agent.worldZ = pose.z;
              agent.yaw = dampAngle(agent.yaw, pose.yaw, 14.0, dt);
              agent.pitch = dampAngle(agent.pitch, pose.pitch, 10.0, dt);
            } else {
              agent.edgeIndex = nextIdx;
              agent.arcS = overshootS;
              agent.stopSignWaitSec = 0;
              agent.stopSignClearedEdgeIndex = -1;
              agent.clearedStopZoneId = "";
              agent.yieldWaitSec = 0;
              const nextPlanned = this.chooseNextTransition(nextIdx, agent.vehicleKind);
              agent.plannedNextEdgeIndex = nextPlanned ? nextPlanned.edgeIndex : -1;
              agent.plannedTurnKind = nextPlanned ? nextPlanned.turnKind : "straight";
              const pose = this.sampleEdgePose(nextEdge.edge, agent.arcS);
              agent.worldX = pose.x;
              agent.worldY = pose.y;
              agent.worldZ = pose.z;
              agent.yaw = dampAngle(agent.yaw, pose.yaw, 14.0, dt);
              agent.pitch = dampAngle(agent.pitch, pose.pitch, 10.0, dt);
            }
          } else {
            if (!respawnWithBudget(i, agent)) {
              this.setAgentHidden(i);
              continue;
            }
          }
        } else {
          const targetPose = this.sampleEdgePose(activeEdgeAfterMobil.edge, agent.arcS);
          if (
            agent.laneChangeActive &&
            agent.laneChangeProgress < 1.0 &&
            agent.laneChangeFromEdgeIndex >= 0 &&
            agent.laneChangeFromEdgeIndex < this.compiledEdges.length
          ) {
            const fromEdge = this.compiledEdges[agent.laneChangeFromEdgeIndex];
            const fromPose = this.sampleEdgePose(fromEdge.edge, agent.laneChangeFromArcS);
            const alpha = computeSmoothstep01(agent.laneChangeProgress);
            agent.worldX = fromPose.x + (targetPose.x - fromPose.x) * alpha;
            agent.worldY = fromPose.y + (targetPose.y - fromPose.y) * alpha;
            agent.worldZ = fromPose.z + (targetPose.z - fromPose.z) * alpha;
            const lateralDx = targetPose.x - fromPose.x;
            const lateralDz = targetPose.z - fromPose.z;
            const headingBias = Math.sin(Math.PI * alpha) * 0.16;
            const steerTx =
              targetPose.tx +
              (lateralDx / Math.max(2.0, Math.hypot(lateralDx, lateralDz))) * headingBias;
            const steerTz =
              targetPose.tz +
              (lateralDz / Math.max(2.0, Math.hypot(lateralDx, lateralDz))) * headingBias;
            const steerYaw = Math.atan2(steerTx, steerTz);
            agent.yaw = dampAngle(agent.yaw, steerYaw, 12.0, dt);
            agent.pitch = dampAngle(agent.pitch, targetPose.pitch, 10.0, dt);
          } else {
            if (agent.laneChangeActive) {
              agent.laneChangeActive = false;
              agent.laneChangeDir = 0;
            }
            agent.worldX = targetPose.x;
            agent.worldY = targetPose.y;
            agent.worldZ = targetPose.z;
            agent.yaw = dampAngle(agent.yaw, targetPose.yaw, 14.0, dt);
            agent.pitch = dampAngle(agent.pitch, targetPose.pitch, 10.0, dt);
          }
        }
      }

      this.writeAgentMatrices(i, agent);
    }

    this.hasCompletedInitialSeed = true;

    this.leftBlinkerInstanced.instanceMatrix.needsUpdate = true;
    this.rightBlinkerInstanced.instanceMatrix.needsUpdate = true;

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

    this.syncPhysicsSubstep(1.0);
  }

  private setAgentHidden(index: number): void {
    this.disablePhysicsSlot(index);
    this.bodyInstanced.setMatrixAt(index, this.hiddenMatrix);
    this.glassInstanced.setMatrixAt(index, this.hiddenMatrix);
    this.wheelInstanced.setMatrixAt(index, this.hiddenMatrix);
    this.headlightInstanced.setMatrixAt(index, this.hiddenMatrix);
    this.taillightInstanced.setMatrixAt(index, this.hiddenMatrix);
    this.shadowInstanced.setMatrixAt(index, this.hiddenMatrix);
    this.taxiRoofInstanced.setMatrixAt(index, this.hiddenMatrix);
    this.busBodyInstanced.setMatrixAt(index, this.hiddenMatrix);
    this.busStripeInstanced.setMatrixAt(index, this.hiddenMatrix);
    this.leftBlinkerInstanced.setMatrixAt(index, this.hiddenMatrix);
    this.rightBlinkerInstanced.setMatrixAt(index, this.hiddenMatrix);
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

    if (this.physicsWorld) {
      for (let i = 0; i < this.physicsSlots.length; i++) {
        this.physicsWorld.removeRigidBody(this.physicsSlots[i].body);
      }
    }
    this.physicsSlots.length = 0;
    this.pendingPlayerCollisionEvent = null;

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
      this.leftBlinkerInstanced,
      this.rightBlinkerInstanced,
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
    this.blinkerMat.dispose();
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
