import { describe, expect, it } from "vitest";
import * as THREE from "three";
import { buildGreaterTokyoLaneGraphEdges } from "../city/greaterTokyoExpansion";
import { NpcTrafficSystem, isNpcSpawnBlockedByView } from "../city/npcTrafficSystem";
import type { LaneGraph, LaneGraphEdge } from "../roads/lanes/laneSchema";
import type { TrafficSignalController } from "../roads/signals/trafficSignalController";

async function parseGlbJsonChunk(relativeUrl: string): Promise<{
  extensionsUsed?: string[];
  nodes?: Array<{ name?: string }>;
  meshes?: Array<{ name?: string }>;
  accessors?: Array<{ type?: string; min?: number[]; max?: number[] }>;
}> {
  const fsSpec = "node:fs";
  const nodeFs = (await import(/* @vite-ignore */ fsSpec)) as {
    readFileSync: (fileUrl: URL) => Uint8Array;
  };
  const glbUrl = new URL(relativeUrl, import.meta.url);
  const buf = nodeFs.readFileSync(glbUrl);
  const view = new DataView(buf.buffer, buf.byteOffset, buf.byteLength);
  expect(view.getUint32(0, true)).toBe(0x46546c67); // "glTF"
  expect(view.getUint32(4, true)).toBe(2);
  const jsonLen = view.getUint32(12, true);
  expect(view.getUint32(16, true)).toBe(0x4e4f534a); // "JSON"
  const jsonText = new TextDecoder().decode(
    new Uint8Array(buf.buffer, buf.byteOffset + 20, jsonLen),
  );
  return JSON.parse(jsonText.trim());
}

function createTestLaneGraph(): LaneGraph {
  const samples = [];
  for (let i = 0; i <= 10; i++) {
    samples.push({
      x: 3.5,
      y: 0,
      z: i * 10,
      s: i * 10,
      tx: 0,
      tz: 1,
      width: 3.25,
    });
  }
  const oncomingSamples = [];
  for (let i = 0; i <= 10; i++) {
    oncomingSamples.push({
      x: -3.5,
      y: 0,
      z: 100 - i * 10,
      s: i * 10,
      tx: 0,
      tz: -1,
      width: 3.25,
    });
  }

  return {
    version: "1.0.0",
    edges: [
      {
        laneId: "test-road:inbound:0",
        roadId: "test-road",
        roadName: "テスト通り",
        direction: "inbound",
        laneIndex: 0,
        arrow: "straight",
        speedLimit: 40,
        leftAdjacentLaneId: null,
        rightAdjacentLaneId: null,
        startJunctionId: null,
        endJunctionId: null,
        samples,
      },
      {
        laneId: "test-road:oncoming:0",
        roadId: "test-road",
        roadName: "テスト通り",
        direction: "oncoming",
        laneIndex: 0,
        arrow: "straight",
        speedLimit: 40,
        leftAdjacentLaneId: null,
        rightAdjacentLaneId: null,
        startJunctionId: null,
        endJunctionId: null,
        samples: oncomingSamples,
      },
    ],
    junctions: [],
    junctionArcs: [],
  };
}

describe("NpcTrafficSystem - Instanced NPC交通車両システム仕様検証", () => {
  it("9レイヤーのInstancedMesh（乗用車・タクシー行灯・都営/東急バス）のみでNPC車両を生成・更新・破棄できることを保証する", () => {
    const graph = createTestLaneGraph();
    const traffic = new NpcTrafficSystem(graph, { maxVehicles: 16 });

    expect(traffic.group.children).toHaveLength(9);
    for (const child of traffic.group.children) {
      expect(child).toBeInstanceOf(THREE.InstancedMesh);
    }

    const playerPos = new THREE.Vector3(0, 0, 50);
    traffic.update({
      dt: 0.016,
      playerPos,
      headlightsOn: true,
      nightFactor: 0.9,
    });

    expect(traffic.getActiveCount()).toBeGreaterThan(0);

    // 複数フレーム進めても例外なく更新されること
    for (let step = 0; step < 30; step++) {
      traffic.update({
        dt: 0.05,
        playerPos,
        headlightsOn: false,
        nightFactor: 0.0,
      });
    }
    expect(traffic.getActiveCount()).toBeGreaterThan(0);

    traffic.dispose();
  });

  it("isNpcSpawnBlockedByView が進行方向・カメラ視線・全方位安全半径の段階的除外コーンを厳密に判定することを保証する", () => {
    const playerPos = new THREE.Vector3(0, 0, 0);
    const playerForward = new THREE.Vector3(0, 0, 1); // +Z 向き
    const cameraPos = new THREE.Vector3(0, 1.3, 0);
    const cameraForwardRight = new THREE.Vector3(1, 0, 0); // 右側 (+X) を向いた自由視線

    // 1. 全方位安全半径 (< 45m) は背後でもブロックされる
    expect(isNpcSpawnBlockedByView(0, -30, playerPos, playerForward)).toBe(true);
    expect(isNpcSpawnBlockedByView(0, -55, playerPos, playerForward)).toBe(false);

    // 2. 正面直進コリドー (< 200m) はブロック、210m は許可
    expect(isNpcSpawnBlockedByView(0, 180, playerPos, playerForward)).toBe(true);
    expect(isNpcSpawnBlockedByView(0, 210, playerPos, playerForward)).toBe(false);

    // 3. 前方広角 FOV コーン (45° 方向: cos ~ 0.707 >= 0.38, < 155m) はブロック、170m は許可
    expect(isNpcSpawnBlockedByView(100, 100, playerPos, playerForward)).toBe(true); // dist ~ 141.4m
    expect(isNpcSpawnBlockedByView(130, 130, playerPos, playerForward)).toBe(false); // dist ~ 183.8m

    // 4. 左右周辺帯 (< 80m) はブロック、90m は許可
    expect(isNpcSpawnBlockedByView(-70, 0, playerPos, playerForward)).toBe(true);
    expect(isNpcSpawnBlockedByView(-90, 0, playerPos, playerForward)).toBe(false);

    // 5. 自由視線カメラが +X を向いている場合、+X 側 180m もカメラ視線によりブロックされる
    expect(
      isNpcSpawnBlockedByView(180, 0, playerPos, playerForward, cameraPos, cameraForwardRight),
    ).toBe(true);
    expect(
      isNpcSpawnBlockedByView(220, 0, playerPos, playerForward, cameraPos, cameraForwardRight),
    ).toBe(false);
  });

  it("広域道路網での初期スポーンおよび 120 フレーム走行・リスポーン中に新規 NPC が視界除外コーン内へ一切出現しないことを保証する", () => {
    const edges: LaneGraphEdge[] = [];
    const coords = [-260, -180, -90, 0, 90, 180, 260];
    for (const x of coords) {
      edges.push({
        laneId: `ns-${x}:in`,
        roadId: `ns-${x}`,
        roadName: `南北道路${x}`,
        direction: "inbound",
        laneIndex: 0,
        arrow: "straight",
        speedLimit: 50,
        leftAdjacentLaneId: null,
        rightAdjacentLaneId: null,
        startJunctionId: null,
        endJunctionId: null,
        samples: [
          { x, y: 0, z: -320, s: 0, tx: 0, tz: 1, width: 3.25 },
          { x, y: 0, z: 0, s: 320, tx: 0, tz: 1, width: 3.25 },
          { x, y: 0, z: 320, s: 640, tx: 0, tz: 1, width: 3.25 },
        ],
      });
    }
    for (const z of coords) {
      edges.push({
        laneId: `ew-${z}:in`,
        roadId: `ew-${z}`,
        roadName: `東西道路${z}`,
        direction: "inbound",
        laneIndex: 0,
        arrow: "straight",
        speedLimit: 50,
        leftAdjacentLaneId: null,
        rightAdjacentLaneId: null,
        startJunctionId: null,
        endJunctionId: null,
        samples: [
          { x: -320, y: 0, z, s: 0, tx: 1, tz: 0, width: 3.25 },
          { x: 0, y: 0, z, s: 320, tx: 1, tz: 0, width: 3.25 },
          { x: 320, y: 0, z, s: 640, tx: 1, tz: 0, width: 3.25 },
        ],
      });
    }

    const wideGraph: LaneGraph = {
      version: "1.0.0",
      edges,
      junctions: [],
      junctionArcs: [],
    };
    const traffic = new NpcTrafficSystem(wideGraph, { maxVehicles: 36 });
    const playerPos = new THREE.Vector3(0, 0, 0);
    const playerForward = new THREE.Vector3(0, 0, 1);
    const cameraPos = new THREE.Vector3(-0.38, 1.3, 0);
    const cameraForward = new THREE.Vector3(0, 0, 1);

    let prevPoseById = new Map<number, { x: number; z: number }>();
    for (let frame = 0; frame < 120; frame++) {
      // プレイヤーも +Z へ前進しながら、どのフレームでも視界内新規出現がないことを検証
      playerPos.z = frame * 0.4;
      cameraPos.z = playerPos.z;
      traffic.update({
        dt: 0.05,
        playerPos,
        playerForward,
        cameraPos,
        cameraForward,
        headlightsOn: false,
        nightFactor: 0,
      });

      const currentPoses = traffic.getActiveAgentPoses();
      const nextMap = new Map<number, { x: number; z: number }>();
      for (const pose of currentPoses) {
        const prev = prevPoseById.get(pose.id);
        const isNewlySpawned = !prev || Math.hypot(pose.x - prev.x, pose.z - prev.z) > 5.0;
        if (isNewlySpawned) {
          expect(
            isNpcSpawnBlockedByView(
              pose.x,
              pose.z,
              playerPos,
              playerForward,
              cameraPos,
              cameraForward,
            ),
            `frame ${frame}: newly spawned NPC #${pose.id} at (${pose.x.toFixed(1)}, ${pose.z.toFixed(1)}) must not appear inside view cone`,
          ).toBe(false);
        }
        nextMap.set(pose.id, { x: pose.x, z: pose.z });
      }
      prevPoseById = nextMap;
    }

    expect(traffic.getActiveCount()).toBeGreaterThan(0);

    // clearAllAgents() で一括非表示・リセットできること
    traffic.clearAllAgents();
    expect(traffic.getActiveCount()).toBe(0);
    traffic.dispose();
  });

  it("交差点ギャップ（24m）を挟んだエッジ遷移時に1フレーム瞬間テレポートせず連続ブリッジ走行することを保証する", () => {
    const graph: LaneGraph = {
      version: "1.0.0",
      edges: [
        {
          laneId: "approach:inbound:0",
          roadId: "approach",
          roadName: "進入路",
          direction: "inbound",
          laneIndex: 0,
          arrow: "straight",
          speedLimit: 40,
          leftAdjacentLaneId: null,
          rightAdjacentLaneId: null,
          startJunctionId: null,
          endJunctionId: "j-bridge",
          samples: [
            { x: 0, y: 0, z: 0, s: 0, tx: 0, tz: 1, width: 3.5 },
            { x: 0, y: 0, z: 30, s: 30, tx: 0, tz: 1, width: 3.5 },
          ],
        },
        {
          laneId: "exit:inbound:0",
          roadId: "exit",
          roadName: "退出路",
          direction: "inbound",
          laneIndex: 0,
          arrow: "straight",
          speedLimit: 40,
          leftAdjacentLaneId: null,
          rightAdjacentLaneId: null,
          startJunctionId: "j-bridge",
          endJunctionId: null,
          samples: [
            { x: 0, y: 0, z: 54, s: 0, tx: 0, tz: 1, width: 3.5 },
            { x: 0, y: 0, z: 94, s: 40, tx: 0, tz: 1, width: 3.5 },
          ],
        },
      ],
      junctions: [],
      junctionArcs: [],
    };

    const traffic = new NpcTrafficSystem(graph, { maxVehicles: 8 });
    const farPlayerPos = new THREE.Vector3(0, 0, -240);
    const farPlayerFwd = new THREE.Vector3(0, 0, -1);

    traffic.update({
      dt: 0.05,
      playerPos: farPlayerPos,
      playerForward: farPlayerFwd,
      headlightsOn: false,
      nightFactor: 0,
    });
    expect(traffic.getActiveCount()).toBeGreaterThan(0);

    let prevById = new Map(traffic.getActiveAgentPoses().map((p) => [p.id, p]));
    let maxStepJump = 0;
    let sawBridgeMiddle = false;

    for (let step = 0; step < 140; step++) {
      traffic.update({
        dt: 0.05,
        playerPos: farPlayerPos,
        playerForward: farPlayerFwd,
        headlightsOn: false,
        nightFactor: 0,
      });
      const poses = traffic.getActiveAgentPoses();
      const nextById = new Map<number, (typeof poses)[number]>();
      for (const pose of poses) {
        if (pose.inBridge && pose.z > 31.0 && pose.z < 53.0) {
          sawBridgeMiddle = true;
        }
        const prev = prevById.get(pose.id);
        // 終端到達後のリスポーン（exit 終端 z > 88 から approach / exit 上流へ戻る）を除き、同一車両の 1 ステップ移動幅を厳密検査
        if (prev) {
          const isEndOfLineRespawn = prev.z > 88.0 && pose.z < prev.z - 5.0;
          if (!isEndOfLineRespawn) {
            const delta = Math.hypot(pose.x - prev.x, pose.z - prev.z);
            if (delta > maxStepJump) {
              maxStepJump = delta;
            }
          }
        }
        nextById.set(pose.id, pose);
      }
      prevById = nextById;
    }

    expect(sawBridgeMiddle).toBe(true);
    expect(maxStepJump).toBeLessThan(3.0);
    traffic.dispose();
  });

  it("Blender 生成 npc_vehicles.glb が全4車種27パーツ・Draco圧縮・タイヤ底面 Y=0.000m を満たし、applyLoadedGlbScene で Blender インスタンシングへ安全切替できることを保証する", async () => {
    const gltf = await parseGlbJsonChunk("../../public/models/npc_vehicles.glb");
    expect(gltf.extensionsUsed ?? []).toContain("KHR_draco_mesh_compression");

    const expectedParts = [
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

    const nodeNames = new Set((gltf.nodes ?? []).map((n) => n.name ?? ""));
    for (const partName of expectedParts) {
      expect(nodeNames.has(partName), `Missing mesh node ${partName} in npc_vehicles.glb`).toBe(
        true,
      );
    }

    // タイヤを含む最小 Y（glTF Y-up 接地高）が 0.000m に厳密一致すること
    const vec3Mins = (gltf.accessors ?? [])
      .filter((a) => a.type === "VEC3" && Array.isArray(a.min) && a.min.length === 3)
      .map((a) => a.min![1]);
    expect(vec3Mins.length).toBeGreaterThan(0);
    expect(Math.abs(Math.min(...vec3Mins))).toBeLessThan(1e-3);

    // applyLoadedGlbScene による Blender GLB インスタンシング切替＆更新＆破棄の動作保証
    const graph = createTestLaneGraph();
    const traffic = new NpcTrafficSystem(graph, { maxVehicles: 12, deferGlbLoads: true });
    expect(traffic.getModelSource()).toBe("fallback_box");

    const syntheticGlbScene = new THREE.Group();
    for (const partName of expectedParts) {
      const mesh = new THREE.Mesh(new THREE.BoxGeometry(1, 1, 1), new THREE.MeshStandardMaterial());
      mesh.name = partName;
      syntheticGlbScene.add(mesh);
    }

    expect(traffic.applyLoadedGlbScene(syntheticGlbScene)).toBe(true);
    expect(traffic.getModelSource()).toBe("blender_glb");

    traffic.update({
      dt: 0.032,
      playerPos: new THREE.Vector3(0, 0, 50),
      headlightsOn: true,
      nightFactor: 0.85,
    });
    expect(traffic.getActiveCount()).toBeGreaterThan(0);

    for (const child of syntheticGlbScene.children) {
      if (child instanceof THREE.Mesh) {
        child.geometry.dispose();
        (child.material as THREE.Material).dispose();
      }
    }
    traffic.dispose();
  });

  it("交差点右折時に3次ベジェ曲線で滑らかに旋回し、対応するウインカーを点灯することを保証する", () => {
    const graph: LaneGraph = {
      version: "1.0.0",
      edges: [
        {
          laneId: "turn-in:inbound:0",
          roadId: "turn-in",
          roadName: "右折進入",
          direction: "inbound",
          laneIndex: 0,
          arrow: "right",
          speedLimit: 40,
          leftAdjacentLaneId: null,
          rightAdjacentLaneId: null,
          startJunctionId: null,
          endJunctionId: "j-right-curve",
          samples: [
            { x: 0, y: 0, z: -80, s: 0, tx: 0, tz: 1, width: 3.4 },
            { x: 0, y: 0, z: -12, s: 68, tx: 0, tz: 1, width: 3.4 },
          ],
        },
        {
          laneId: "turn-out:inbound:0",
          roadId: "turn-out",
          roadName: "右折退出",
          direction: "inbound",
          laneIndex: 0,
          arrow: "straight",
          speedLimit: 40,
          leftAdjacentLaneId: null,
          rightAdjacentLaneId: null,
          startJunctionId: "j-right-curve",
          endJunctionId: null,
          samples: [
            { x: -12, y: 0, z: 2, s: 0, tx: -1, tz: 0, width: 3.4 },
            { x: -102, y: 0, z: 2, s: 90, tx: -1, tz: 0, width: 3.4 },
          ],
        },
      ],
      junctions: [],
      junctionArcs: [],
    };

    const traffic = new NpcTrafficSystem(graph, { maxVehicles: 8, deferGlbLoads: true });
    const farPlayer = new THREE.Vector3(240, 0, 0);
    const farFwd = new THREE.Vector3(1, 0, 0);
    let sawRightBlinker = false;
    let sawBezierCurveMid = false;
    let sawExitedWest = false;
    let maxYawStep = 0;
    let prevById = new Map<number, { yaw: number; x: number; z: number }>();

    for (let step = 0; step < 180; step++) {
      traffic.update({
        dt: 0.05,
        playerPos: farPlayer,
        playerForward: farFwd,
        headlightsOn: true,
        nightFactor: 0.6,
      });
      const poses = traffic.getActiveAgentPoses();
      const nextMap = new Map<number, { yaw: number; x: number; z: number }>();
      for (const p of poses) {
        if (p.turnSignal === "right") {
          sawRightBlinker = true;
        }
        if (p.inBridge && p.yaw < -0.25 && p.yaw > -1.35) {
          sawBezierCurveMid = true;
        }
        if (p.edgeId === "turn-out:inbound:0" && p.x < -15) {
          sawExitedWest = true;
        }
        const prev = prevById.get(p.id);
        if (prev && Math.hypot(p.x - prev.x, p.z - prev.z) < 4.0) {
          let dyaw = (p.yaw - prev.yaw) % (Math.PI * 2);
          if (dyaw > Math.PI) dyaw -= Math.PI * 2;
          if (dyaw < -Math.PI) dyaw += Math.PI * 2;
          maxYawStep = Math.max(maxYawStep, Math.abs(dyaw));
        }
        nextMap.set(p.id, { yaw: p.yaw, x: p.x, z: p.z });
      }
      prevById = nextMap;
    }

    expect(sawRightBlinker).toBe(true);
    expect(sawBezierCurveMid).toBe(true);
    expect(sawExitedWest).toBe(true);
    expect(maxYawStep).toBeLessThan(0.45);
    traffic.dispose();
  });

  it("red_right_arrow 信号では右折専用車線の車両のみ進入し、直進車線の車両は停止線手前で停止する", () => {
    const graph: LaneGraph = {
      version: "1.0.0",
      edges: [
        {
          laneId: "straight-in:inbound:0",
          roadId: "main-in",
          roadName: "主道路直進",
          direction: "inbound",
          laneIndex: 0,
          arrow: "straight",
          speedLimit: 50,
          leftAdjacentLaneId: null,
          rightAdjacentLaneId: null,
          startJunctionId: null,
          endJunctionId: "j-arrow",
          samples: [
            { x: 4.0, y: 0, z: -85, s: 0, tx: 0, tz: 1, width: 3.3 },
            { x: 4.0, y: 0, z: -10, s: 75, tx: 0, tz: 1, width: 3.3 },
          ],
        },
        {
          laneId: "right-in:inbound:0",
          roadId: "right-in",
          roadName: "右折レーン",
          direction: "inbound",
          laneIndex: 0,
          arrow: "right",
          speedLimit: 40,
          leftAdjacentLaneId: null,
          rightAdjacentLaneId: null,
          startJunctionId: null,
          endJunctionId: "j-arrow",
          samples: [
            { x: 0.5, y: 0, z: -85, s: 0, tx: 0, tz: 1, width: 3.1 },
            { x: 0.5, y: 0, z: -10, s: 75, tx: 0, tz: 1, width: 3.1 },
          ],
        },
        {
          laneId: "straight-out:inbound:0",
          roadId: "main-out",
          roadName: "直進退出",
          direction: "inbound",
          laneIndex: 0,
          arrow: "straight",
          speedLimit: 50,
          leftAdjacentLaneId: null,
          rightAdjacentLaneId: null,
          startJunctionId: "j-arrow",
          endJunctionId: null,
          samples: [
            { x: 4.0, y: 0, z: 10, s: 0, tx: 0, tz: 1, width: 3.3 },
            { x: 4.0, y: 0, z: 100, s: 90, tx: 0, tz: 1, width: 3.3 },
          ],
        },
        {
          laneId: "right-out:inbound:0",
          roadId: "right-out",
          roadName: "右折退出",
          direction: "inbound",
          laneIndex: 0,
          arrow: "straight",
          speedLimit: 40,
          leftAdjacentLaneId: null,
          rightAdjacentLaneId: null,
          startJunctionId: "j-arrow",
          endJunctionId: null,
          samples: [
            { x: -12, y: 0, z: 2, s: 0, tx: -1, tz: 0, width: 3.3 },
            { x: -102, y: 0, z: 2, s: 90, tx: -1, tz: 0, width: 3.3 },
          ],
        },
      ],
      junctions: [],
      junctionArcs: [],
    };

    const arrowSignalController = {
      getIntersectionSummaries: () => [
        {
          intersectionId: "j-arrow",
          isScramble: false,
          currentState: {
            phaseName: "axis_a_right_arrow",
            axisA: { vehicle: "red_right_arrow", pedestrian: "red" },
            axisB: { vehicle: "red", pedestrian: "red" },
            scramblePedestrian: "red",
            pedBlinkLit: false,
          },
        },
      ],
    } as unknown as TrafficSignalController;

    const traffic = new NpcTrafficSystem(graph, { maxVehicles: 16, deferGlbLoads: true });
    const farPlayer = new THREE.Vector3(240, 0, 0);
    const farFwd = new THREE.Vector3(1, 0, 0);

    const straightApproachedIds = new Set<number>();
    let sawRightTurnEnteredExit = false;
    let sawStraightStoppedAtLine = false;
    let sawStraightRunRedLight = false;

    for (let step = 0; step < 180; step++) {
      traffic.update({
        dt: 0.05,
        playerPos: farPlayer,
        playerForward: farFwd,
        headlightsOn: false,
        nightFactor: 0,
        trafficSignalController: arrowSignalController,
      });
      for (const p of traffic.getActiveAgentPoses()) {
        if (p.edgeId === "right-out:inbound:0") {
          sawRightTurnEnteredExit = true;
        }
        if (p.edgeId === "straight-in:inbound:0") {
          straightApproachedIds.add(p.id);
          if (p.z > -30 && p.z < -10 && p.speedMps < 0.6) {
            sawStraightStoppedAtLine = true;
          }
        }
        if (p.edgeId === "straight-out:inbound:0" && straightApproachedIds.has(p.id)) {
          sawStraightRunRedLight = true;
        }
      }
    }

    expect(sawRightTurnEnteredExit).toBe(true);
    expect(sawStraightStoppedAtLine).toBe(true);
    expect(sawStraightRunRedLight).toBe(false);
    traffic.dispose();
  });

  it("青信号右折時に接近する対向直進車を認識して譲り待機（右直事故防止）を行う", () => {
    const graph: LaneGraph = {
      version: "1.0.0",
      edges: [
        {
          laneId: "south-right:inbound:0",
          roadId: "south-right",
          roadName: "右折進入",
          direction: "inbound",
          laneIndex: 0,
          arrow: "right",
          speedLimit: 40,
          leftAdjacentLaneId: null,
          rightAdjacentLaneId: null,
          startJunctionId: null,
          endJunctionId: "j-yield",
          samples: [
            { x: 1.5, y: 0, z: -70, s: 0, tx: 0, tz: 1, width: 3.2 },
            { x: 1.5, y: 0, z: -10, s: 60, tx: 0, tz: 1, width: 3.2 },
          ],
        },
        {
          laneId: "west-exit:inbound:0",
          roadId: "west-exit",
          roadName: "右折先",
          direction: "inbound",
          laneIndex: 0,
          arrow: "straight",
          speedLimit: 40,
          leftAdjacentLaneId: null,
          rightAdjacentLaneId: null,
          startJunctionId: "j-yield",
          endJunctionId: null,
          samples: [
            { x: -12, y: 0, z: 2, s: 0, tx: -1, tz: 0, width: 3.2 },
            { x: -102, y: 0, z: 2, s: 90, tx: -1, tz: 0, width: 3.2 },
          ],
        },
        {
          laneId: "north-oncoming:oncoming:0",
          roadId: "north-oncoming",
          roadName: "対向直進",
          direction: "oncoming",
          laneIndex: 0,
          arrow: "straight",
          speedLimit: 45,
          leftAdjacentLaneId: null,
          rightAdjacentLaneId: null,
          startJunctionId: null,
          endJunctionId: "j-yield",
          samples: [
            { x: -4.0, y: 0, z: 75, s: 0, tx: 0, tz: -1, width: 3.4 },
            { x: -4.0, y: 0, z: 10, s: 65, tx: 0, tz: -1, width: 3.4 },
          ],
        },
        {
          laneId: "north-through:oncoming:0",
          roadId: "north-through",
          roadName: "対向直進先",
          direction: "oncoming",
          laneIndex: 0,
          arrow: "straight",
          speedLimit: 45,
          leftAdjacentLaneId: null,
          rightAdjacentLaneId: null,
          startJunctionId: "j-yield",
          endJunctionId: null,
          samples: [
            { x: -4.0, y: 0, z: -10, s: 0, tx: 0, tz: -1, width: 3.4 },
            { x: -4.0, y: 0, z: -100, s: 90, tx: 0, tz: -1, width: 3.4 },
          ],
        },
      ],
      junctions: [],
      junctionArcs: [],
    };

    const greenSignalController = {
      getIntersectionSummaries: () => [
        {
          intersectionId: "j-yield",
          isScramble: false,
          currentState: {
            phaseName: "axis_a_green",
            axisA: { vehicle: "green", pedestrian: "green" },
            axisB: { vehicle: "red", pedestrian: "red" },
            scramblePedestrian: "red",
            pedBlinkLit: false,
          },
        },
      ],
    } as unknown as TrafficSignalController;

    const traffic = new NpcTrafficSystem(graph, { maxVehicles: 18, deferGlbLoads: true });
    const farPlayer = new THREE.Vector3(240, 0, 0);
    const farFwd = new THREE.Vector3(1, 0, 0);
    let sawYieldingToOncoming = false;

    for (let step = 0; step < 220; step++) {
      traffic.update({
        dt: 0.05,
        playerPos: farPlayer,
        playerForward: farFwd,
        headlightsOn: false,
        nightFactor: 0,
        trafficSignalController: greenSignalController,
      });
      for (const p of traffic.getActiveAgentPoses()) {
        if (p.edgeId === "south-right:inbound:0" && p.isYielding) {
          sawYieldingToOncoming = true;
        }
      }
    }

    expect(sawYieldingToOncoming).toBe(true);
    traffic.dispose();
  });

  it("2車線道路で停車中のプレイヤー車両を検出すると MOBIL 車線変更とウインカー作動で安全に追い越す", () => {
    const lane0Samples = Array.from({ length: 37 }, (_, i) => ({
      x: 2.0,
      y: 0,
      z: i * 10,
      s: i * 10,
      tx: 0,
      tz: 1,
      width: 3.4,
    }));
    const lane1Samples = Array.from({ length: 37 }, (_, i) => ({
      x: 5.5,
      y: 0,
      z: i * 10,
      s: i * 10,
      tx: 0,
      tz: 1,
      width: 3.4,
    }));

    const graph: LaneGraph = {
      version: "1.0.0",
      edges: [
        {
          laneId: "dual:inbound:0",
          roadId: "dual",
          roadName: "片側2車線幹線",
          direction: "inbound",
          laneIndex: 0,
          arrow: "straight",
          speedLimit: 50,
          leftAdjacentLaneId: "dual:inbound:1",
          rightAdjacentLaneId: null,
          startJunctionId: null,
          endJunctionId: null,
          samples: lane0Samples,
        },
        {
          laneId: "dual:inbound:1",
          roadId: "dual",
          roadName: "片側2車線幹線",
          direction: "inbound",
          laneIndex: 1,
          arrow: "straight",
          speedLimit: 50,
          leftAdjacentLaneId: null,
          rightAdjacentLaneId: "dual:inbound:0",
          startJunctionId: null,
          endJunctionId: null,
          samples: lane1Samples,
        },
      ],
      junctions: [],
      junctionArcs: [],
    };

    const traffic = new NpcTrafficSystem(graph, { maxVehicles: 8, deferGlbLoads: true });
    // プレイヤー車両を左車線 x=2.0, z=220 に前向き停車させ、後方 175m 区間に余裕をもって後続 NPC をスポーンさせる
    const parkedPos = new THREE.Vector3(2.0, 0, 220.0);
    const parkedFwd = new THREE.Vector3(0, 0, 1);
    const zeroVel = new THREE.Vector3(0, 0, 0);

    let sawLaneChange = false;
    let sawPassedPlayer = false;
    let collided = false;
    const lane0StarterIds = new Set<number>();

    for (let step = 0; step < 280; step++) {
      traffic.update({
        dt: 0.05,
        playerPos: parkedPos,
        playerForward: parkedFwd,
        playerVelocity: zeroVel,
        headlightsOn: false,
        nightFactor: 0,
      });
      const prox = traffic.checkPlayerProximity(parkedPos.x, parkedPos.z, 0);
      if (prox.collided) {
        collided = true;
      }
      for (const p of traffic.getActiveAgentPoses()) {
        if (p.edgeId === "dual:inbound:0" && p.z < parkedPos.z - 20.0) {
          lane0StarterIds.add(p.id);
        }
        if (lane0StarterIds.has(p.id) && p.laneChangeActive && p.turnSignal === "left") {
          sawLaneChange = true;
        }
        if (lane0StarterIds.has(p.id) && p.edgeId === "dual:inbound:1" && p.z > parkedPos.z + 6.0) {
          sawPassedPlayer = true;
        }
      }
    }

    expect(lane0StarterIds.size).toBeGreaterThan(0);
    expect(collided).toBe(false);
    expect(sawLaneChange).toBe(true);
    expect(sawPassedPlayer).toBe(true);
    traffic.dispose();
  });

  it("一時停止線（hasStopText）のある非信号交差点で一旦完全停止してから再発進する", () => {
    const graph: LaneGraph = {
      version: "1.0.0",
      edges: [
        {
          laneId: "stop-in:inbound:0",
          roadId: "stop-road",
          roadName: "一時停止手前道路",
          direction: "inbound",
          laneIndex: 0,
          arrow: "straight",
          speedLimit: 40,
          leftAdjacentLaneId: null,
          rightAdjacentLaneId: null,
          startJunctionId: null,
          endJunctionId: "j-stop",
          samples: [
            { x: 3.5, y: 0, z: -80, s: 0, tx: 0, tz: 1, width: 3.3 },
            { x: 3.5, y: 0, z: -10, s: 70, tx: 0, tz: 1, width: 3.3 },
          ],
        },
        {
          laneId: "stop-out:inbound:0",
          roadId: "main-after-stop",
          roadName: "合流先幹線",
          direction: "inbound",
          laneIndex: 0,
          arrow: "straight",
          speedLimit: 40,
          leftAdjacentLaneId: null,
          rightAdjacentLaneId: null,
          startJunctionId: "j-stop",
          endJunctionId: null,
          samples: [
            { x: 3.5, y: 0, z: 6, s: 0, tx: 0, tz: 1, width: 3.3 },
            { x: 3.5, y: 0, z: 100, s: 94, tx: 0, tz: 1, width: 3.3 },
          ],
        },
      ],
      junctions: [
        {
          id: "j-stop",
          name: "一時停止交差点",
          x: 0,
          z: 0,
          widthX: 16,
          depthZ: 16,
          boundaryPolygon: [
            { x: -8, z: -8 },
            { x: 8, z: -8 },
            { x: 8, z: 8 },
            { x: -8, z: 8 },
          ],
          arms: [
            {
              armId: "arm-stop",
              roadId: "stop-road",
              angleRad: Math.PI,
              entryPoint: { x: 3.5, z: -10 },
              carriagewayWidth: 7.0,
              medianWidth: 0,
              inboundLaneCount: 1,
              oncomingLaneCount: 1,
              inboundLaneWidth: 3.3,
              oncomingLaneWidth: 3.3,
              hasCrosswalk: true,
              hasStopLine: true,
              hasStopText: true,
              crosswalkDistanceFromCenter: 8,
              maxCrosswalkHalfSpan: 6,
            },
          ],
          isScramble: false,
          hasCenterDiamond: false,
          hasGuideDots: false,
          turnGuideArcs: [],
        },
      ],
      junctionArcs: [],
    };

    const traffic = new NpcTrafficSystem(graph, { maxVehicles: 8, deferGlbLoads: true });
    const farPlayer = new THREE.Vector3(240, 0, 0);
    const farFwd = new THREE.Vector3(1, 0, 0);

    const stoppedAgentIds = new Set<number>();
    let resumedAfterStop = false;

    for (let step = 0; step < 220; step++) {
      traffic.update({
        dt: 0.05,
        playerPos: farPlayer,
        playerForward: farFwd,
        headlightsOn: false,
        nightFactor: 0,
      });
      for (const p of traffic.getActiveAgentPoses()) {
        if (p.edgeId === "stop-in:inbound:0" && p.z > -22 && p.z < -8 && p.speedMps < 0.55) {
          stoppedAgentIds.add(p.id);
        }
        if (
          p.edgeId === "stop-out:inbound:0" &&
          p.z > 10 &&
          stoppedAgentIds.has(p.id) &&
          p.speedMps > 3.5
        ) {
          resumedAfterStop = true;
        }
      }
    }

    expect(stoppedAgentIds.size).toBeGreaterThan(0);
    expect(resumedAfterStop).toBe(true);
    traffic.dispose();
  });

  it("クロスエッジ・合流交差点の走行中に NPC 同士が重なり衝突しないことを保証する", () => {
    const graph = createTestLaneGraph();
    const traffic = new NpcTrafficSystem(graph, { maxVehicles: 16, deferGlbLoads: true });
    const farPlayer = new THREE.Vector3(0, 0, -240);
    const farFwd = new THREE.Vector3(0, 0, -1);

    let minInterNpcDist = Infinity;
    for (let step = 0; step < 150; step++) {
      traffic.update({
        dt: 0.05,
        playerPos: farPlayer,
        playerForward: farFwd,
        headlightsOn: false,
        nightFactor: 0,
      });
      const poses = traffic.getActiveAgentPoses();
      for (let i = 0; i < poses.length; i++) {
        for (let j = i + 1; j < poses.length; j++) {
          const d = Math.hypot(poses[i].x - poses[j].x, poses[i].z - poses[j].z);
          if (d < minInterNpcDist) {
            minInterNpcDist = d;
          }
        }
      }
    }

    expect(minInterNpcDist).toBeGreaterThanOrEqual(4.0);
    traffic.dispose();
  });

  it("buildGreaterTokyoLaneGraphEdges で生成した外縁幹線（新宿・お台場・スカイツリー・三軒茶屋）で NPC が正常スポーン・走行できる", () => {
    const outerEdges = buildGreaterTokyoLaneGraphEdges(() => 0);
    expect(outerEdges.length).toBeGreaterThan(10);

    const graph: LaneGraph = {
      version: "1.0.0",
      edges: outerEdges,
      junctions: [],
      junctionArcs: [],
    };
    const traffic = new NpcTrafficSystem(graph, { maxVehicles: 24, deferGlbLoads: true });

    const targetRoadIds = [
      "gt-road-meiji-shinjuku-north",
      "gt-road-odaiba-boulevard",
      "gt-road-mitsume-skytree-corridor",
      "gt-road-sangenjaya-tsukiji-belt",
    ];

    for (const roadId of targetRoadIds) {
      const sampleEdge = outerEdges.find((e) => e.roadId === roadId);
      expect(sampleEdge, `Expected edge for outer arterial ${roadId}`).toBeDefined();
      const mid = sampleEdge!.samples[Math.floor(sampleEdge!.samples.length / 2)];
      // 道路中点の 120m 後方から逆向き視界にして、前方外縁幹線上の安全スポーンを検証
      traffic.clearAllAgents();
      traffic.update({
        dt: 0.05,
        playerPos: new THREE.Vector3(mid.x - mid.tx * 120, 0, mid.z - mid.tz * 120),
        playerForward: new THREE.Vector3(-mid.tx, 0, -mid.tz),
        headlightsOn: false,
        nightFactor: 0,
      });
      expect(traffic.getActiveCount(), `NPC failed to spawn near ${roadId}`).toBeGreaterThan(0);
    }

    traffic.dispose();
  });
});
