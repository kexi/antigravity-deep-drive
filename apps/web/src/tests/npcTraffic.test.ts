import { describe, expect, it } from "vitest";
import * as THREE from "three";
import { NpcTrafficSystem } from "../city/npcTrafficSystem";
import type { LaneGraph } from "../roads/lanes/laneSchema";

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
  it("6レイヤーのInstancedMeshのみでNPC車両を生成・更新・破棄できることを保証する", () => {
    const graph = createTestLaneGraph();
    const traffic = new NpcTrafficSystem(graph, { maxVehicles: 16 });

    expect(traffic.group.children).toHaveLength(6);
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
});
