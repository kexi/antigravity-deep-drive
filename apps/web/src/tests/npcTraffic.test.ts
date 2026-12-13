import { describe, expect, it } from "vitest";
import * as THREE from "three";
import { NpcTrafficSystem, isNpcSpawnBlockedByView } from "../city/npcTrafficSystem";
import type { LaneGraph, LaneGraphEdge } from "../roads/lanes/laneSchema";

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
        // 終端到達後のリスポーン（z > 80 -> z < 30）を除き、同一車両の 1 ステップ移動幅を厳密検査
        if (prev) {
          const isEndOfLineRespawn = prev.z > 80.0 && pose.z < 30.0;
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
});
