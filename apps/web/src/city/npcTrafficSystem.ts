import * as THREE from "three";
import { mergeGeometries } from "three/examples/jsm/utils/BufferGeometryUtils.js";
import { logger } from "../core/logger";
import type { LaneCenterlineSample, LaneGraph, LaneGraphEdge } from "../roads/lanes/laneSchema";
import type { TrafficSignalController } from "../roads/signals/trafficSignalController";

export interface NpcTrafficUpdateParams {
  dt: number;
  playerPos: THREE.Vector3;
  playerForward?: THREE.Vector3;
  headlightsOn: boolean;
  nightFactor: number;
  trafficSignalController?: TrafficSignalController;
}

interface CompiledLaneEdge {
  edge: LaneGraphEdge;
  totalLength: number;
  centerX: number;
  centerZ: number;
  startX: number;
  startZ: number;
  endX: number;
  endZ: number;
  endTx: number;
  endTz: number;
  /** 交差点の信号軸判定（南北系を axis_a、東西系を axis_b として簡易マッピング） */
  signalAxis: "axis_a" | "axis_b";
  nextEdgeIndices: number[];
}

interface NpcAgent {
  active: boolean;
  edgeIndex: number;
  arcS: number;
  speedMps: number;
  targetCruiseMps: number;
  braking: boolean;
  scaleX: number;
  scaleY: number;
  scaleZ: number;
  colorIndex: number;
  worldX: number;
  worldY: number;
  worldZ: number;
  yaw: number;
  pitch: number;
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

  return { bodyGeo, glassGeo, wheelGeo, headlightGeo, taillightGeo, shadowGeo };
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

  private readonly headlightMat: THREE.MeshStandardMaterial;
  private readonly taillightMat: THREE.MeshStandardMaterial;
  private readonly shadowTexture: THREE.Texture | null;

  private readonly dummy = new THREE.Object3D();
  private readonly hiddenMatrix = new THREE.Matrix4().makeScale(0, 0, 0);
  private readonly signalStateCache = new Map<
    string,
    { axisA: string; axisB: string; isScramble: boolean }
  >();
  private rngState = 20261210;
  private isDisposed = false;

  constructor(laneGraph: LaneGraph, options: { maxVehicles?: number } = {}) {
    this.group.name = "NpcTrafficSystemGroup";
    this.maxVehicles = Math.max(8, Math.min(96, options.maxVehicles ?? 56));

    this.compileLaneGraph(laneGraph);

    const { bodyGeo, glassGeo, wheelGeo, headlightGeo, taillightGeo, shadowGeo } =
      buildNpcVehicleGeometries();

    const bodyMat = new THREE.MeshStandardMaterial({
      color: 0xffffff,
      metalness: 0.72,
      roughness: 0.2,
      envMapIntensity: 1.45,
    });

    const glassMat = new THREE.MeshStandardMaterial({
      color: 0x0b121c,
      metalness: 0.25,
      roughness: 0.08,
      envMapIntensity: 1.75,
    });

    const wheelMat = new THREE.MeshStandardMaterial({
      color: 0x16191f,
      metalness: 0.2,
      roughness: 0.78,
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
      map: this.shadowTexture ?? undefined,
      transparent: true,
      opacity: this.shadowTexture ? 0.85 : 0.35,
      depthWrite: false,
      polygonOffset: true,
      polygonOffsetFactor: -2,
      polygonOffsetUnits: -2,
    });

    this.bodyInstanced = new THREE.InstancedMesh(bodyGeo, bodyMat, this.maxVehicles);
    this.glassInstanced = new THREE.InstancedMesh(glassGeo, glassMat, this.maxVehicles);
    this.wheelInstanced = new THREE.InstancedMesh(wheelGeo, wheelMat, this.maxVehicles);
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

    const allMeshes = [
      this.bodyInstanced,
      this.glassInstanced,
      this.wheelInstanced,
      this.headlightInstanced,
      this.taillightInstanced,
      this.shadowInstanced,
    ];
    for (const mesh of allMeshes) {
      mesh.frustumCulled = false;
      mesh.instanceMatrix.setUsage(THREE.DynamicDrawUsage);
      mesh.castShadow = mesh === this.bodyInstanced;
      mesh.receiveShadow = mesh === this.bodyInstanced;
      this.group.add(mesh);
    }

    const tempColor = new THREE.Color();
    for (let i = 0; i < this.maxVehicles; i++) {
      const colorIdx = i % TOKYO_VEHICLE_PALETTE.length;
      const isSuvOrVan = i % 5 === 0;
      const isCompact = i % 4 === 2;
      this.agents.push({
        active: false,
        edgeIndex: -1,
        arcS: 0,
        speedMps: 0,
        targetCruiseMps: 9.5 + (i % 5) * 1.1,
        braking: false,
        scaleX: isSuvOrVan ? 1.04 : isCompact ? 0.94 : 1.0,
        scaleY: isSuvOrVan ? 1.16 : isCompact ? 0.96 : 1.0,
        scaleZ: isSuvOrVan ? 1.05 : isCompact ? 0.9 : 1.0,
        colorIndex: colorIdx,
        worldX: 0,
        worldY: -100,
        worldZ: 0,
        yaw: 0,
        pitch: 0,
      });

      tempColor.setHex(TOKYO_VEHICLE_PALETTE[colorIdx]);
      this.bodyInstanced.setColorAt(i, tempColor);
      this.taillightInstanced.setColorAt(i, TAIL_NORMAL_COLOR);
      for (const mesh of allMeshes) {
        mesh.setMatrixAt(i, this.hiddenMatrix);
      }
    }

    if (this.bodyInstanced.instanceColor) {
      this.bodyInstanced.instanceColor.needsUpdate = true;
    }
    if (this.taillightInstanced.instanceColor) {
      this.taillightInstanced.instanceColor.needsUpdate = true;
    }

    logger.info("city", "npc.traffic.init", "Initialized instanced NPC traffic system", {
      maxVehicles: this.maxVehicles,
      usableLaneEdges: this.compiledEdges.length,
    });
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
        startZ: first.z,
        endX: last.x,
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

  private findSpawnEdgeNear(playerPos: THREE.Vector3): number {
    if (this.compiledEdges.length === 0) return -1;
    const candidates: number[] = [];
    for (let i = 0; i < this.compiledEdges.length; i++) {
      const ce = this.compiledEdges[i];
      const dist = Math.hypot(ce.centerX - playerPos.x, ce.centerZ - playerPos.z);
      if (dist <= 320.0) {
        candidates.push(i);
      }
    }
    if (candidates.length === 0) {
      return -1;
    }
    const picked = candidates[Math.floor(this.nextRand() * candidates.length)];
    return picked;
  }

  private tryRespawnAgent(agentIndex: number, playerPos: THREE.Vector3): void {
    const agent = this.agents[agentIndex];
    for (let attempt = 0; attempt < 8; attempt++) {
      const edgeIdx = this.findSpawnEdgeNear(playerPos);
      if (edgeIdx < 0) {
        agent.active = false;
        return;
      }
      const ce = this.compiledEdges[edgeIdx];
      const arcS = this.nextRand() * Math.max(4.0, ce.totalLength - 10.0);
      const pose = this.sampleEdgePose(ce.edge, arcS);

      // プレイヤー直近（16m 以内）には突然湧かせない
      const distToPlayer = Math.hypot(pose.x - playerPos.x, pose.z - playerPos.z);
      if (distToPlayer < 16.0) {
        continue;
      }

      // 他 NPC との重なり回避
      let overlaps = false;
      for (let j = 0; j < this.agents.length; j++) {
        if (j === agentIndex || !this.agents[j].active) continue;
        const other = this.agents[j];
        if (Math.hypot(pose.x - other.worldX, pose.z - other.worldZ) < 11.0) {
          overlaps = true;
          break;
        }
      }
      if (overlaps) continue;

      const limitMps = Math.max(5.5, Math.min(16.0, (ce.edge.speedLimit * 1000) / 3600));
      agent.active = true;
      agent.edgeIndex = edgeIdx;
      agent.arcS = arcS;
      agent.targetCruiseMps = limitMps * (0.78 + this.nextRand() * 0.28);
      agent.speedMps = agent.targetCruiseMps * 0.65;
      agent.braking = false;
      agent.worldX = pose.x;
      agent.worldY = pose.y;
      agent.worldZ = pose.z;
      agent.yaw = pose.yaw;
      agent.pitch = pose.pitch;
      return;
    }
    agent.active = false;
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
      const isTooFarForCollision = centerDist > 12.0;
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
    const { playerPos, headlightsOn, nightFactor, trafficSignalController } = params;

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

    // 時間帯・天候に応じてヘッドライト＆テールランプの HDR 発光強度を同期（Bloom と連動）
    this.headlightMat.emissiveIntensity = headlightsOn ? 3.8 + nightFactor * 2.2 : 0.45;
    this.taillightMat.emissiveIntensity = headlightsOn ? 2.6 + nightFactor * 1.6 : 1.1;

    const maxActiveDist = 360.0;
    let tailColorDirty = false;

    for (let i = 0; i < this.agents.length; i++) {
      const agent = this.agents[i];
      if (!agent.active) {
        this.tryRespawnAgent(i, playerPos);
        if (!agent.active) {
          this.setAgentHidden(i);
          continue;
        }
      }

      const distToPlayer = Math.hypot(agent.worldX - playerPos.x, agent.worldZ - playerPos.z);
      if (distToPlayer > maxActiveDist) {
        this.tryRespawnAgent(i, playerPos);
        if (!agent.active) {
          this.setAgentHidden(i);
          continue;
        }
      }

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
        if (i === j || !this.agents[j].active) continue;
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
        this.taillightInstanced.setColorAt(
          i,
          isBrakingNow ? BRAKE_ON_COLOR : headlightsOn ? TAIL_NORMAL_COLOR : TAIL_DAY_OFF_COLOR,
        );
        tailColorDirty = true;
      }

      agent.speedMps = Math.max(0.0, nextSpeed);
      agent.arcS += agent.speedMps * dt;

      // 5. 車線エッジ終端の次エッジ遷移またはリスポーン
      if (agent.arcS >= curEdge.totalLength) {
        if (curEdge.nextEdgeIndices.length > 0) {
          const nextIdx =
            curEdge.nextEdgeIndices[Math.floor(this.nextRand() * curEdge.nextEdgeIndices.length)];
          agent.edgeIndex = nextIdx;
          agent.arcS = 0.5;
        } else {
          this.tryRespawnAgent(i, playerPos);
          if (!agent.active) {
            this.setAgentHidden(i);
            continue;
          }
        }
      }

      const activeEdge = this.compiledEdges[agent.edgeIndex];
      const pose = this.sampleEdgePose(activeEdge.edge, agent.arcS);
      agent.worldX = pose.x;
      agent.worldY = pose.y;
      agent.worldZ = pose.z;
      agent.yaw = pose.yaw;
      agent.pitch = pose.pitch;

      this.dummy.position.set(agent.worldX, agent.worldY, agent.worldZ);
      this.dummy.rotation.set(agent.pitch, agent.yaw, 0, "YXZ");
      this.dummy.scale.set(agent.scaleX, agent.scaleY, agent.scaleZ);
      this.dummy.updateMatrix();

      this.bodyInstanced.setMatrixAt(i, this.dummy.matrix);
      this.glassInstanced.setMatrixAt(i, this.dummy.matrix);
      this.wheelInstanced.setMatrixAt(i, this.dummy.matrix);
      this.headlightInstanced.setMatrixAt(i, this.dummy.matrix);
      this.taillightInstanced.setMatrixAt(i, this.dummy.matrix);
      this.shadowInstanced.setMatrixAt(i, this.dummy.matrix);
    }

    this.bodyInstanced.instanceMatrix.needsUpdate = true;
    this.glassInstanced.instanceMatrix.needsUpdate = true;
    this.wheelInstanced.instanceMatrix.needsUpdate = true;
    this.headlightInstanced.instanceMatrix.needsUpdate = true;
    this.taillightInstanced.instanceMatrix.needsUpdate = true;
    this.shadowInstanced.instanceMatrix.needsUpdate = true;
    if (tailColorDirty && this.taillightInstanced.instanceColor) {
      this.taillightInstanced.instanceColor.needsUpdate = true;
    }
  }

  private setAgentHidden(index: number): void {
    this.bodyInstanced.setMatrixAt(index, this.hiddenMatrix);
    this.glassInstanced.setMatrixAt(index, this.hiddenMatrix);
    this.wheelInstanced.setMatrixAt(index, this.hiddenMatrix);
    this.headlightInstanced.setMatrixAt(index, this.hiddenMatrix);
    this.taillightInstanced.setMatrixAt(index, this.hiddenMatrix);
    this.shadowInstanced.setMatrixAt(index, this.hiddenMatrix);
  }

  public dispose(): void {
    if (this.isDisposed) return;
    this.isDisposed = true;

    const meshes = [
      this.bodyInstanced,
      this.glassInstanced,
      this.wheelInstanced,
      this.headlightInstanced,
      this.taillightInstanced,
      this.shadowInstanced,
    ];
    for (const mesh of meshes) {
      mesh.geometry.dispose();
      const mat = mesh.material;
      if (Array.isArray(mat)) {
        for (const m of mat) m.dispose();
      } else {
        mat.dispose();
      }
    }
    this.shadowTexture?.dispose();
    this.group.removeFromParent();
  }
}
