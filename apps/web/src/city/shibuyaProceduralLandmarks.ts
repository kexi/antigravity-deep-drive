import * as THREE from "three";
import type RAPIER from "@dimforge/rapier3d-compat";
import { PuddleMaterial } from "../shaders/puddleShader";
import { WaterSurfaceMaterial } from "../shaders/waterShader";
import { shibuyaTextureManager } from "../textures/shibuyaTextureManager";
import {
  getOpenDataCurvedRoadCorridors,
  getShibuyaPlateauBuildingsForMap,
  sampleShibuyaTerrainY,
} from "../openData/gsiPlateauLoader";

export type Architecture3DMode =
  | "brick"
  | "red_brick"
  | "granite"
  | "white_granite"
  | "moat"
  | "copper_patina"
  | "curtain_glass"
  | "anodized_metal"
  | "cast_iron"
  | "stone_punched"
  | "ribbon_window"
  | "retail_storefront";

export interface ShibuyaProceduralHost {
  readonly group: THREE.Group;
  readonly worldOriginStaticBody: RAPIER.RigidBody;
  readonly deferGlbLoads: boolean;
  readonly glbLoadPromises: Promise<void>[];
  readonly puddleMaterials: PuddleMaterial[];
  readonly waterMaterials: WaterSurfaceMaterial[];
  readonly plateauBuildingGroups: THREE.Group[];
  readonly shibuyaStreamEmissiveEntries: Array<{
    material: THREE.MeshStandardMaterial;
    dayIntensity: number;
    nightIntensity: number;
  }>;
  readonly proceduralGlbOverlappingColliders: RAPIER.Collider[];
  readonly proceduralShutokoCoreMeshes: THREE.Mesh[];
  proceduralShibuyaStreamGroup: THREE.Group | null;
  proceduralScrambleSquareGroup: THREE.Group | null;
  proceduralHikarieGroup: THREE.Group | null;
  proceduralSakuraStageGroup: THREE.Group | null;
  proceduralFukurasGroup: THREE.Group | null;
  proceduralMiyashitaParkGroup: THREE.Group | null;
  proceduralQfront109Group: THREE.Group | null;
  proceduralParcoGroup: THREE.Group | null;
  proceduralCeruleanGroup: THREE.Group | null;
  proceduralMarkCityGroup: THREE.Group | null;
  proceduralCenterGaiArchGroup: THREE.Group | null;
  proceduralHachikoStatueGroup: THREE.Group | null;
  getIsNightActive(): boolean;
  applyArchitecture3DTexture(mat: THREE.MeshStandardMaterial, mode: Architecture3DMode): void;
  createCylinderDesc(
    rapier: typeof RAPIER,
    halfHeight: number,
    radius: number,
  ): RAPIER.ColliderDesc;
  registerCollider(col: RAPIER.Collider, isObstacle?: boolean, isDrivable?: boolean): void;
  createGinkgoTree(
    x: number,
    z: number,
    seed: number,
    world: RAPIER.World,
    rapier: typeof RAPIER,
    body: RAPIER.RigidBody,
  ): void;
  loadGlbShibuyaStreamModel(): Promise<void>;
  loadGlbShibuyaPlateauModel(): Promise<void>;
  disposeHierarchy(root: THREE.Object3D): void;
}

/**
 * 渋谷ストリーム・渋谷駅周辺12ランドマーク・首都高3号高架・ハチ公広場・センター街・沿道商業ファサードの
 * プロシージャル建築ビルダー（tokyoStationMap.ts から責務分離）。
 *
 * shibuya_stream.glb ロード後に重複プロシージャルメッシュの GPU リソースを安全に解放する機能と、
 * 内部 CanvasTexture / Material キャッシュの dispose() を備える。
 */
export class ShibuyaProceduralLandmarksBuilder {
  private readonly host: ShibuyaProceduralHost;
  private isOverlappingDisposed = false;

  constructor(host: ShibuyaProceduralHost) {
    this.host = host;
  }

  public isOverlappingProceduralDisposed(): boolean {
    return this.isOverlappingDisposed;
  }

  /**
   * shibuya_stream.glb ロード完了後に重複する12プロシージャル建築グループの GPU リソース（geometry/非共有material/texture）を解放する。
   * Why: 単なる visible = false では数千頂点と数十マテリアルが GPU に常駐し続けるため。
   */
  public disposeOverlappingProceduralMeshes(): void {
    if (this.isOverlappingDisposed) {
      return;
    }
    const overlappingGroups = [
      this.host.proceduralScrambleSquareGroup,
      this.host.proceduralHikarieGroup,
      this.host.proceduralSakuraStageGroup,
      this.host.proceduralFukurasGroup,
      this.host.proceduralMiyashitaParkGroup,
      this.host.proceduralQfront109Group,
      this.host.proceduralParcoGroup,
      this.host.proceduralCeruleanGroup,
      this.host.proceduralMarkCityGroup,
      this.host.proceduralCenterGaiArchGroup,
      this.host.proceduralHachikoStatueGroup,
    ];
    for (const grp of overlappingGroups) {
      if (grp) {
        this.host.disposeHierarchy(grp);
        grp.clear();
        grp.visible = false;
      }
    }
    for (let i = 0; i < this.host.proceduralShutokoCoreMeshes.length; i++) {
      const coreMesh = this.host.proceduralShutokoCoreMeshes[i];
      this.host.disposeHierarchy(coreMesh);
      coreMesh.visible = false;
    }
    this.isOverlappingDisposed = true;
  }

  public dispose(): void {
    for (const tex of this.centerGaiTextureCache.values()) {
      tex.dispose();
    }
    this.centerGaiTextureCache.clear();

    for (const tex of this.jrGuardTextureCache.values()) {
      tex.dispose();
    }
    this.jrGuardTextureCache.clear();

    if (this.sodeKanbanMatCache) {
      for (const mat of this.sodeKanbanMatCache) {
        if (mat.map) {
          mat.map.dispose();
        }
        mat.dispose();
      }
      this.sodeKanbanMatCache = null;
    }

    if (this.storeAwningMatCache) {
      for (const mat of this.storeAwningMatCache) {
        mat.dispose();
      }
      this.storeAwningMatCache = null;
    }
  }

  public buildShibuyaStreamDistrict(world: RAPIER.World, rapier: typeof RAPIER): void {
    const streamCenterX = -750.0;
    const streamCenterZ = 527.6;
    const streamGroundY = sampleShibuyaTerrainY(streamCenterX, streamCenterZ);

    // 1. プロシージャル初期フォールバック（GLB非同期ロード前やヘッドレス単体テスト用）
    const fallbackStreamGroup = new THREE.Group();
    fallbackStreamGroup.name = "ShibuyaStreamProceduralFallback";
    fallbackStreamGroup.position.set(streamCenterX, streamGroundY, streamCenterZ);
    fallbackStreamGroup.rotation.y = Math.PI * 0.25;
    fallbackStreamGroup.userData.isLargeStructure = true;
    this.host.proceduralShibuyaStreamGroup = fallbackStreamGroup;

    const whitePanelMat = new THREE.MeshStandardMaterial({
      color: 0xf1f5f9,
      roughness: 0.32,
      metalness: 0.45,
    });
    this.host.applyArchitecture3DTexture(whitePanelMat, "anodized_metal");

    const darkFrameMat = new THREE.MeshStandardMaterial({
      color: 0x334155,
      roughness: 0.48,
      metalness: 0.78,
    });
    this.host.applyArchitecture3DTexture(darkFrameMat, "cast_iron");

    const fallbackStreamTex = shibuyaTextureManager.getTexture("stream");
    const streamGlassMat = new THREE.MeshPhysicalMaterial({
      color: 0xcbd5e1,
      map: fallbackStreamTex,
      emissive: new THREE.Color(0xe2e8f0),
      emissiveMap: fallbackStreamTex,
      emissiveIntensity: this.host.getIsNightActive() ? 0.85 : 0.1,
      roughness: 0.16,
      metalness: 0.68,
      reflectivity: 0.92,
      clearcoat: 0.82,
    });
    this.host.shibuyaStreamEmissiveEntries.push({
      material: streamGlassMat,
      dayIntensity: 0.1,
      nightIntensity: 0.85,
    });
    this.host.applyArchitecture3DTexture(streamGlassMat, "curtain_glass");

    // 低層ポディウム（1F〜3F 商業・大階段・広場フレーム。rotation.y = -Math.PI/2 によりローカル +Z がワールド -X 明治通り正面を向く）
    const fallbackPodiumTex = shibuyaTextureManager.getTexture("commercialFacade");
    const fallbackPodiumMat = new THREE.MeshStandardMaterial({
      color: 0xe2e8f0,
      map: fallbackPodiumTex,
      emissive: new THREE.Color(0xfff4db),
      emissiveMap: fallbackPodiumTex,
      emissiveIntensity: this.host.getIsNightActive() ? 0.95 : 0.15,
      roughness: 0.42,
      metalness: 0.25,
    });
    this.host.shibuyaStreamEmissiveEntries.push({
      material: fallbackPodiumMat,
      dayIntensity: 0.15,
      nightIntensity: 0.95,
    });
    this.host.applyArchitecture3DTexture(fallbackPodiumMat, "retail_storefront");
    const podiumMesh = new THREE.Mesh(new THREE.BoxGeometry(58, 18, 42), fallbackPodiumMat);
    podiumMesh.position.set(0, 9, 6);
    podiumMesh.castShadow = true;
    podiumMesh.receiveShadow = true;
    fallbackStreamGroup.add(podiumMesh);

    // 中層4Fボイド（エントランスロビー・コート階層）
    const midVoidMesh = new THREE.Mesh(new THREE.BoxGeometry(54, 14, 38), streamGlassMat);
    midVoidMesh.position.set(0, 25, 4);
    fallbackStreamGroup.add(midVoidMesh);

    // 高層タワー（14F〜35F オフィスタワー本体 + 白水平・千鳥フィン）
    const highRiseHeight = 148;
    const highRiseMesh = new THREE.Mesh(
      new THREE.BoxGeometry(50, highRiseHeight, 36),
      streamGlassMat,
    );
    highRiseMesh.position.set(0, 32 + highRiseHeight / 2, 0);
    highRiseMesh.castShadow = true;
    highRiseMesh.receiveShadow = true;
    fallbackStreamGroup.add(highRiseMesh);

    for (let floor = 0; floor < 22; floor++) {
      const finY = 34 + floor * 6.5;
      const finMesh = new THREE.Mesh(new THREE.BoxGeometry(51.4, 1.35, 37.4), whitePanelMat);
      finMesh.position.set(0, finY, 0);
      finMesh.userData.lodDetailTier = "medium";
      fallbackStreamGroup.add(finMesh);
    }

    // プロシージャルフォールバック用の渋谷ストリーム建築サインパネル（ローカル +Z = ワールド -X 明治通り側正面）
    const streamAccentColors = [0xd6e614, 0xf8fafc, 0xd6e614, 0xf8fafc];
    const badgeBackMat = new THREE.MeshStandardMaterial({
      color: 0xffffff,
      emissive: 0xffffff,
      emissiveIntensity: this.host.getIsNightActive() ? 0.95 : 0.55,
      roughness: 0.2,
    });
    this.host.shibuyaStreamEmissiveEntries.push({
      material: badgeBackMat,
      dayIntensity: 0.55,
      nightIntensity: 0.95,
    });
    const badgeBack = new THREE.Mesh(new THREE.BoxGeometry(20, 4.2, 0.8), badgeBackMat);
    badgeBack.name = "FallbackStreamBadgeBack";
    badgeBack.position.set(0, 26.5, 20.2);
    badgeBack.userData.lodDetailTier = "medium";
    fallbackStreamGroup.add(badgeBack);

    for (let i = 0; i < streamAccentColors.length; i++) {
      const barMat = new THREE.MeshStandardMaterial({
        color: streamAccentColors[i],
        emissive: streamAccentColors[i],
        emissiveIntensity: this.host.getIsNightActive() ? 1.35 : 0.75,
        roughness: 0.18,
      });
      this.host.shibuyaStreamEmissiveEntries.push({
        material: barMat,
        dayIntensity: 0.75,
        nightIntensity: 1.35,
      });
      const barBox = new THREE.Mesh(new THREE.BoxGeometry(3.6, 2.2, 1.0), barMat);
      barBox.position.set(-6.0 + i * 4.0, 26.5, 20.5);
      barBox.userData.lodDetailTier = "medium";
      fallbackStreamGroup.add(barBox);
    }

    this.host.group.add(fallbackStreamGroup);

    // 渋谷ストリーム本体・大階段・広場案内モニュメントの Rapier 物理コライダー（3D地形接地）
    const streamBody = world.createRigidBody(
      rapier.RigidBodyDesc.fixed().setTranslation(streamCenterX, streamGroundY + 90, streamCenterZ),
    );
    const streamCol = rapier.ColliderDesc.cuboid(21, 90, 27.5).setFriction(0.5).setRestitution(0.1);
    const streamColInstance = world.createCollider(streamCol, streamBody);
    this.host.registerCollider(streamColInstance, true);
    this.host.proceduralGlbOverlappingColliders.push(streamColInstance);

    const streamFoundationSkirt = new THREE.Mesh(
      new THREE.BoxGeometry(59.0, 4.0, 43.0),
      darkFrameMat,
    );
    streamFoundationSkirt.position.set(0, -2.0, 6);
    fallbackStreamGroup.add(streamFoundationSkirt);

    // 稲荷橋広場の大階段（渋谷川側東プロムナード接点）
    const grandStairsCol = rapier.ColliderDesc.cuboid(6.9, 7.25, 5.3)
      .setTranslation(20.0, -82.75, -18.0)
      .setFriction(0.6)
      .setRestitution(0.05);
    const grandStairsColInstance = world.createCollider(grandStairsCol, streamBody);
    this.host.registerCollider(grandStairsColInstance, true);
    this.host.proceduralGlbOverlappingColliders.push(grandStairsColInstance);

    // 稲荷橋広場の案内モニュメントサイン
    const monolithSignCol = rapier.ColliderDesc.cuboid(0.8, 2.1, 4.4)
      .setTranslation(24.0, -87.9, -4.0)
      .setFriction(0.5)
      .setRestitution(0.1);
    const monolithSignColInstance = world.createCollider(monolithSignCol, streamBody);
    this.host.registerCollider(monolithSignColInstance, true);
    this.host.proceduralGlbOverlappingColliders.push(monolithSignColInstance);

    // 2. 稲荷橋広場（Inaribashi Plaza）石畳＆大階段前プロムナード（渋谷ストリームと明治通りの間）
    const inaribashiPlazaMat = new PuddleMaterial({
      baseColor: 0x8f8d87,
      baseRoughness: 0.68,
      baseMetalness: 0.1,
      puddleThreshold: 0.44,
    });
    this.host.puddleMaterials.push(inaribashiPlazaMat);
    const inaribashiCenterX = -727.5;
    const inaribashiCenterZ = 510.0;
    const inaribashiGeo = new THREE.PlaneGeometry(18, 52, 4, 8);
    inaribashiGeo.rotateX(-Math.PI / 2);
    inaribashiGeo.rotateY(0.82);
    const inaribashiPosAttr = inaribashiGeo.getAttribute("position");
    for (let i = 0; i < inaribashiPosAttr.count; i++) {
      const lx = inaribashiPosAttr.getX(i);
      const lz = inaribashiPosAttr.getZ(i);
      const gy = sampleShibuyaTerrainY(inaribashiCenterX + lx, inaribashiCenterZ + lz);
      inaribashiPosAttr.setY(i, inaribashiPosAttr.getY(i) + (gy - streamGroundY));
    }
    inaribashiPosAttr.needsUpdate = true;
    inaribashiGeo.computeVertexNormals();
    const inaribashiMesh = new THREE.Mesh(inaribashiGeo, inaribashiPlazaMat);
    inaribashiMesh.name = "ShibuyaInaribashiPlaza";
    inaribashiMesh.position.set(inaribashiCenterX, streamGroundY + 0.015, inaribashiCenterZ);
    inaribashiMesh.userData.isLargeStructure = true;
    inaribashiMesh.receiveShadow = true;
    this.host.group.add(inaribashiMesh);

    // 3. 渋谷川（Shibuya River）曲線清流復活水路＆親水護岸（渋谷ストリーム東側 -> 並木橋・渋谷橋南東方向）
    const riverChannelWidth = 7.6;
    const riverSpline = new THREE.CatmullRomCurve3(
      [
        new THREE.Vector3(-720.0, 0, 522.0),
        new THREE.Vector3(-675.0, 0, 566.0),
        new THREE.Vector3(-598.0, 0, 644.0),
        new THREE.Vector3(-522.0, 0, 738.0),
        new THREE.Vector3(-476.0, 0, 868.0),
      ],
      false,
      "centripetal",
      0.5,
    );
    const riverRefPt = riverSpline.getPointAt(0);
    const riverRefY = 0;

    const buildRiverChannelGeometry = (
      halfW: number,
      yOffset: number,
      segs: number,
    ): THREE.BufferGeometry => {
      const positions = new Float32Array((segs + 1) * 2 * 3);
      const uvs = new Float32Array((segs + 1) * 2 * 2);
      const indices: number[] = [];
      let arcLen = 0;
      let prevPt = riverSpline.getPointAt(0);
      for (let i = 0; i <= segs; i++) {
        const u = i / segs;
        const p = riverSpline.getPointAt(u);
        if (i > 0) {
          arcLen += p.distanceTo(prevPt);
          prevPt = p;
        }
        const t = riverSpline.getTangentAt(u).normalize();
        const nX = t.z;
        const nZ = -t.x;
        const lx = p.x - nX * halfW;
        const lz = p.z - nZ * halfW;
        const rx = p.x + nX * halfW;
        const rz = p.z + nZ * halfW;
        const ly = sampleShibuyaTerrainY(lx, lz) - riverRefY + yOffset;
        const ry = sampleShibuyaTerrainY(rx, rz) - riverRefY + yOffset;
        const vIdx = i * 6;
        positions[vIdx] = lx - riverRefPt.x;
        positions[vIdx + 1] = ly;
        positions[vIdx + 2] = lz - riverRefPt.z;
        positions[vIdx + 3] = rx - riverRefPt.x;
        positions[vIdx + 4] = ry;
        positions[vIdx + 5] = rz - riverRefPt.z;
        const uvIdx = i * 4;
        uvs[uvIdx] = 0;
        uvs[uvIdx + 1] = arcLen * 0.1;
        uvs[uvIdx + 2] = 1;
        uvs[uvIdx + 3] = arcLen * 0.1;
        if (i < segs) {
          const a = i * 2;
          const b = a + 1;
          const c = a + 2;
          const d = a + 3;
          indices.push(a, c, b, b, c, d);
        }
      }
      const geom = new THREE.BufferGeometry();
      geom.setAttribute("position", new THREE.BufferAttribute(positions, 3));
      geom.setAttribute("uv", new THREE.BufferAttribute(uvs, 2));
      geom.setIndex(indices);
      geom.computeVertexNormals();
      return geom;
    };

    const riverBedGeo = buildRiverChannelGeometry(riverChannelWidth * 0.5 + 0.2, -0.02, 48);
    const riverBedMat = new THREE.MeshStandardMaterial({
      color: 0x0f172a,
      roughness: 0.88,
      metalness: 0.08,
    });
    this.host.applyArchitecture3DTexture(riverBedMat, "moat");
    const riverBedMesh = new THREE.Mesh(riverBedGeo, riverBedMat);
    riverBedMesh.name = "ShibuyaRiverBed";
    riverBedMesh.position.set(riverRefPt.x, 0.04, riverRefPt.z);
    riverBedMesh.userData.isLargeStructure = true;
    riverBedMesh.receiveShadow = true;
    this.host.group.add(riverBedMesh);

    const riverWaterGeo = buildRiverChannelGeometry(riverChannelWidth * 0.5, -0.02, 64);
    const riverWaterMat = new WaterSurfaceMaterial({
      shallowColor: 0x0ea5e9,
      deepColor: 0x082f49,
      waveSpeed: 1.35,
      waveHeight: 0.12,
    });
    this.host.waterMaterials.push(riverWaterMat);
    const riverWaterMesh = new THREE.Mesh(riverWaterGeo, riverWaterMat);
    riverWaterMesh.name = "13113-wtr-shibuya-river";
    riverWaterMesh.position.set(riverRefPt.x, 0.18, riverRefPt.z);
    riverWaterMesh.userData.isLargeStructure = true;
    this.host.group.add(riverWaterMesh);

    // 渋谷川の両岸コンクリート護岸パラペット（ニュートラルコンクリート・地形追従セグメント）
    const riverWallMat = new THREE.MeshStandardMaterial({
      color: 0x989690,
      roughness: 0.78,
      metalness: 0.08,
    });
    this.host.applyArchitecture3DTexture(riverWallMat, "white_granite");
    const riverWallCount = 16;
    const riverTotalLen = riverSpline.getLength();
    const wallChordLen = riverTotalLen / riverWallCount;
    for (let wi = 0; wi < riverWallCount; wi++) {
      const uMid = (wi + 0.5) / riverWallCount;
      const midPt = riverSpline.getPointAt(uMid);
      const tan = riverSpline.getTangentAt(uMid).normalize();
      const yaw = Math.atan2(tan.x, tan.z);
      const wallGeo = new THREE.BoxGeometry(0.65, 1.4, wallChordLen + 0.6);
      for (const sideSign of [-1, 1]) {
        const latOff = sideSign * (riverChannelWidth * 0.5 + 0.32);
        const wx = midPt.x + tan.z * latOff;
        const wz = midPt.z - tan.x * latOff;
        const wy = sampleShibuyaTerrainY(wx, wz);
        const wallMesh = new THREE.Mesh(wallGeo, riverWallMat);
        wallMesh.position.set(wx, wy + 0.3, wz);
        wallMesh.rotation.y = yaw;
        wallMesh.userData.isLargeStructure = true;
        wallMesh.castShadow = true;
        wallMesh.receiveShadow = true;
        this.host.group.add(wallMesh);

        const wallBody = world.createRigidBody(
          rapier.RigidBodyDesc.fixed()
            .setTranslation(wx, wy + 0.3, wz)
            .setRotation({ x: 0, y: Math.sin(yaw * 0.5), z: 0, w: Math.cos(yaw * 0.5) }),
        );
        const wallCol = rapier.ColliderDesc.cuboid(0.35, 0.7, wallChordLen * 0.5).setFriction(0.5);
        this.host.registerCollider(world.createCollider(wallCol, wallBody), true);
      }
    }

    // 4. 渋谷エリア周辺 PLATEAU 高層ビル群（スクランブルスクエア・ヒカリエ・サクラステージ・フクラス・渋谷三丁目ビル）
    const shibuyaBuildings = getShibuyaPlateauBuildingsForMap();
    const shibuyaMullionMat = new THREE.MeshStandardMaterial({
      color: 0x64748b,
      metalness: 0.82,
      roughness: 0.25,
    });
    this.host.applyArchitecture3DTexture(shibuyaMullionMat, "anodized_metal");
    const beaconRedMat = new THREE.MeshBasicMaterial({ color: 0xef4444 });

    for (const b of shibuyaBuildings) {
      // 渋谷ストリーム本体は専用 GLB で構築済みのため plateauBuildingGroups メタデータのみ登録し重複メッシュをスキップ
      const isShibuyaStreamMain = b.buildingId === "13113-bldg-shibuya-stream";
      if (isShibuyaStreamMain) {
        fallbackStreamGroup.userData = {
          buildingId: b.buildingId,
          gmlId: b.gmlId,
          name: b.name,
          nameEn: b.nameEn,
          usage: b.usage,
          measuredHeight: b.h,
          storeysAboveGround: b.storeysAboveGround,
          groundElevationM: b.groundElevationM,
          isLargeStructure: true,
        };
        this.host.plateauBuildingGroups.push(fallbackStreamGroup);
        continue;
      }

      const bGroup = new THREE.Group();
      const bTerrainY = sampleShibuyaTerrainY(b.x, b.z);
      bGroup.name = b.buildingId;
      bGroup.userData = {
        buildingId: b.buildingId,
        gmlId: b.gmlId,
        name: b.name,
        nameEn: b.nameEn,
        usage: b.usage,
        measuredHeight: b.h,
        storeysAboveGround: b.storeysAboveGround,
        groundElevationM: b.groundElevationM,
        isLargeStructure: true,
        isChiyodaOtemachiOverlap: b.buildingId.startsWith("13101-") && b.x < -280,
      };
      bGroup.position.set(b.x, bTerrainY + b.h / 2, b.z);

      const podiumHeight = Math.min(b.podiumHeight, b.h * 0.45);
      const crownHeight = Math.min(10, Math.max(5, b.h * 0.07));
      const towerHeight = Math.max(12, b.h - podiumHeight - crownHeight);

      // 1. 低層ポディウム（基壇部 + 傾斜地密着スカート -3.5m）
      const storefrontHeight = Math.min(7.5, podiumHeight * 0.48);

      const baseGeo = new THREE.BoxGeometry(b.w, podiumHeight, b.d);
      const shibuyaBaseTex = shibuyaTextureManager.getTexture("plateauLod2Storefront").clone();
      shibuyaBaseTex.needsUpdate = true;
      shibuyaBaseTex.repeat.set(
        Math.max(1, Math.round(b.w / 14)),
        Math.max(1, Math.round(podiumHeight / 14)),
      );
      const baseMat = new THREE.MeshStandardMaterial({
        color: b.podiumColor,
        map: shibuyaBaseTex,
        emissive: new THREE.Color(0xfff4db),
        emissiveMap: shibuyaBaseTex,
        emissiveIntensity: this.host.getIsNightActive() ? 0.65 : 0.08,
        roughness: 0.48,
        metalness: 0.22,
      });
      this.host.shibuyaStreamEmissiveEntries.push({
        material: baseMat,
        dayIntensity: 0.08,
        nightIntensity: 0.65,
      });
      this.host.applyArchitecture3DTexture(baseMat, "white_granite");
      const baseMesh = new THREE.Mesh(baseGeo, baseMat);
      baseMesh.position.y = -b.h / 2 + podiumHeight / 2;
      baseMesh.castShadow = true;
      baseMesh.receiveShadow = true;
      bGroup.add(baseMesh);

      const skirtMesh = new THREE.Mesh(new THREE.BoxGeometry(b.w, 3.5, b.d), baseMat);
      skirtMesh.position.y = -b.h / 2 - 1.75;
      skirtMesh.receiveShadow = true;
      bGroup.add(skirtMesh);

      // 1b. 低層1F〜2F 渋谷商業街区の路面ショーウィンドウ・店舗ファサード（ストリートビュー実写テクスチャ）
      const storefrontGeo = new THREE.BoxGeometry(b.w * 1.008, storefrontHeight, b.d * 1.008);
      const storefrontTex = shibuyaTextureManager.getTexture("commercialFacade");
      const lobbyGlassMat = new THREE.MeshStandardMaterial({
        map: storefrontTex,
        color: 0xffffff,
        emissive: new THREE.Color(0xffffff),
        emissiveMap: storefrontTex,
        emissiveIntensity: this.host.getIsNightActive() ? 0.95 : 0.18,
        roughness: 0.22,
        metalness: 0.15,
      });
      this.host.shibuyaStreamEmissiveEntries.push({
        material: lobbyGlassMat,
        dayIntensity: 0.18,
        nightIntensity: 0.95,
      });
      this.host.applyArchitecture3DTexture(lobbyGlassMat, "retail_storefront");
      const storefrontMesh = new THREE.Mesh(storefrontGeo, lobbyGlassMat);
      storefrontMesh.position.y = -b.h / 2 + storefrontHeight / 2;
      storefrontMesh.userData.lodDetailTier = "high";
      bGroup.add(storefrontMesh);

      // 2. 高層タワー本体（ビルの個性に応じたファサードスタイル）
      const isCerulean = b.buildingId === "13113-bldg-cerulean-tower";
      const isAoyamaOval = b.buildingId === "13113-bldg-aoyama-oval";
      let towerTextureMode: "curtain_glass" | "stone_punched" | "ribbon_window" = "curtain_glass";
      if (isCerulean) {
        // セルリアンタワー（ホテル＆オフィスのグリッド＆水平リボン連窓）
        towerTextureMode = "ribbon_window";
      } else if (isAoyamaOval) {
        // 青山オーバルビル（端正な水平連窓モダニズムオフィス）
        towerTextureMode = "ribbon_window";
      } else if (b.h < 85 && (b.storeysAboveGround ?? 0) <= 20) {
        // 中層ビルは水平連窓と石造パンチング窓を配して多様性を演出
        const isEvenStoreys = (b.storeysAboveGround ?? 0) % 2 === 0;
        towerTextureMode = isEvenStoreys ? "ribbon_window" : "stone_punched";
      }

      const towerW = b.w * 0.88;
      const towerD = b.d * 0.88;
      const towerCenterY = -b.h / 2 + podiumHeight + towerHeight / 2;
      const towerGeo = new THREE.BoxGeometry(towerW, towerHeight, towerD);
      const isCustomTexLandmark = b.buildingId === "13113-bldg-scramble-square";
      const shibuyaTowerTexBase = isCustomTexLandmark
        ? null
        : shibuyaTextureManager.getTexture(
            towerTextureMode === "stone_punched" ? "plateauLod2Storefront" : "plateauLod2Facade",
          );
      const shibuyaTowerTex = shibuyaTowerTexBase ? shibuyaTowerTexBase.clone() : null;
      if (shibuyaTowerTex) {
        shibuyaTowerTex.needsUpdate = true;
        shibuyaTowerTex.repeat.set(
          Math.max(1, Math.round(towerW / 14)),
          Math.max(1, Math.round(towerHeight / 14)),
        );
      }
      const towerMat = new THREE.MeshPhysicalMaterial({
        color: b.color,
        map: shibuyaTowerTex ?? undefined,
        emissive: shibuyaTowerTex ? new THREE.Color(0xe2e8f0) : new THREE.Color(0x000000),
        emissiveMap: shibuyaTowerTex ?? undefined,
        emissiveIntensity: shibuyaTowerTex ? (this.host.getIsNightActive() ? 0.8 : 0.08) : 0,
        metalness: 0.72,
        roughness: 0.18,
        reflectivity: 0.9,
        clearcoat: 0.75,
      });
      if (shibuyaTowerTex) {
        this.host.shibuyaStreamEmissiveEntries.push({
          material: towerMat,
          dayIntensity: 0.08,
          nightIntensity: 0.8,
        });
      }
      this.host.applyArchitecture3DTexture(towerMat, towerTextureMode);
      const towerMesh = new THREE.Mesh(towerGeo, towerMat);
      towerMesh.position.y = towerCenterY;
      towerMesh.castShadow = true;
      towerMesh.receiveShadow = true;
      bGroup.add(towerMesh);

      const stripeCount = Math.max(4, Math.min(18, Math.floor(towerHeight / 9)));
      const stripeMat = new THREE.MeshStandardMaterial({
        color: b.glass,
        emissive: b.glass,
        emissiveIntensity: 0.34,
        roughness: 0.2,
      });
      this.host.applyArchitecture3DTexture(stripeMat, "curtain_glass");
      const isScrambleSquare = b.buildingId === "13113-bldg-scramble-square";
      const isHikarie = b.buildingId === "13113-bldg-shibuya-hikarie";
      const isSakuraStage = b.buildingId === "13113-bldg-sakura-stage";
      const isFukuras = b.buildingId === "13113-bldg-shibuya-fukuras";
      const isMiyashitaPark = b.buildingId === "13113-bldg-miyashita-park";
      const isQfront109 = b.buildingId === "13113-bldg-qfront-109";
      const isParco = b.buildingId === "13113-bldg-shibuya-parco";
      const isMarkCity = b.buildingId === "13113-bldg-shibuya-mark-city";

      for (let i = 0; i < stripeCount; i++) {
        const stripeY =
          -b.h / 2 + podiumHeight + 3 + i * (Math.max(5, towerHeight - 6) / stripeCount);
        const stripeMesh = new THREE.Mesh(
          new THREE.BoxGeometry(towerW + 0.3, 1.0, towerD + 0.3),
          stripeMat,
        );
        stripeMesh.position.y = stripeY;
        stripeMesh.userData.lodDetailTier = "medium";
        bGroup.add(stripeMesh);
      }

      // ランドマーク固有のプロシージャル造形（LOD1/LOD2 フォールバックおよび専用ディテール）
      if (isScrambleSquare) {
        // 渋谷スクランブルスクエア 東棟: 屋上展望施設「SHIBUYA SKY」スカイエッジ発光ガラス回廊＆ヘリポート＋実写タワーテクスチャ
        const scrambleTex = shibuyaTextureManager.getTexture("scrambleSquare");
        towerMat.map = scrambleTex;
        towerMat.emissive = new THREE.Color(0xffffff);
        towerMat.emissiveMap = scrambleTex;
        towerMat.emissiveIntensity = this.host.getIsNightActive() ? 1.25 : 0.1;
        this.host.shibuyaStreamEmissiveEntries.push({
          material: towerMat,
          dayIntensity: 0.1,
          nightIntensity: 1.25,
        });

        const skyEdgeMat = new THREE.MeshStandardMaterial({
          color: 0x7dd3fc,
          emissive: 0x38bdf8,
          emissiveIntensity: this.host.getIsNightActive() ? 1.35 : 0.12,
          roughness: 0.12,
          metalness: 0.3,
        });
        this.host.shibuyaStreamEmissiveEntries.push({
          material: skyEdgeMat,
          dayIntensity: 0.12,
          nightIntensity: 1.35,
        });
        this.host.applyArchitecture3DTexture(skyEdgeMat, "curtain_glass");

        const skyGalleryMesh = new THREE.Mesh(
          new THREE.BoxGeometry(towerW + 1.2, 8.8, towerD + 1.2),
          skyEdgeMat,
        );
        skyGalleryMesh.name = "ShibuyaSkyObservationDeck";
        skyGalleryMesh.position.y = b.h / 2 - crownHeight - 1.5;
        bGroup.add(skyGalleryMesh);

        // ヘリポート着陸帯パッド
        const helipadMat = new THREE.MeshStandardMaterial({
          color: 0x059669,
          emissive: 0x047857,
          emissiveIntensity: 0.35,
          roughness: 0.4,
        });
        const helipadMesh = new THREE.Mesh(new THREE.BoxGeometry(18, 0.6, 18), helipadMat);
        helipadMesh.name = "ShibuyaSkyHelipad";
        helipadMesh.position.y = b.h / 2 + 0.3;
        helipadMesh.userData.lodDetailTier = "medium";
        bGroup.add(helipadMesh);

        // 斜めホワイトアルミルーバーバンド（6段の階段状ダイアゴナルフィン）
        for (let dIdx = 0; dIdx < 6; dIdx++) {
          const ratio = (dIdx + 0.5) / 6 - 0.5;
          const diagFin = new THREE.Mesh(
            new THREE.BoxGeometry(towerW + 0.9, 6.5, 6.2),
            whitePanelMat,
          );
          diagFin.position.set(
            0,
            towerCenterY + ratio * (towerHeight * 0.78),
            ratio * (towerD * 0.72),
          );
          diagFin.userData.lodDetailTier = "medium";
          bGroup.add(diagFin);
        }
      } else if (isHikarie) {
        // 渋谷ヒカリエ: 中層11F〜16Fに浮かぶ球体・円筒劇場「東急シアターオーブ (Tokyu Theatre Orb)」＆スカイロビー＋2Fアーバンコア
        const orbMat = new THREE.MeshStandardMaterial({
          color: 0xf59e0b,
          emissive: 0xd97706,
          emissiveIntensity: this.host.getIsNightActive() ? 1.35 : 0.0,
          roughness: 0.22,
          metalness: 0.48,
        });
        this.host.shibuyaStreamEmissiveEntries.push({
          material: orbMat,
          dayIntensity: 0.0,
          nightIntensity: 1.35,
        });
        this.host.applyArchitecture3DTexture(orbMat, "anodized_metal");

        const theatreOrbMesh = new THREE.Mesh(
          new THREE.CylinderGeometry(20.5, 20.5, 24.0, 24),
          orbMat,
        );
        theatreOrbMesh.name = "HikarieTokyuTheatreOrb";
        theatreOrbMesh.position.set(-4.5, -b.h / 2 + podiumHeight + 18.0, -3.5);
        bGroup.add(theatreOrbMesh);

        const skyLobbyDeckMat = new THREE.MeshStandardMaterial({
          color: 0x93c5fd,
          emissive: 0x38bdf8,
          emissiveIntensity: this.host.getIsNightActive() ? 1.25 : 0.15,
          roughness: 0.18,
          metalness: 0.35,
        });
        this.host.shibuyaStreamEmissiveEntries.push({
          material: skyLobbyDeckMat,
          dayIntensity: 0.15,
          nightIntensity: 1.25,
        });
        const skyLobbyDeck = new THREE.Mesh(
          new THREE.BoxGeometry(b.w + 3.0, 3.2, b.d + 3.0),
          skyLobbyDeckMat,
        );
        skyLobbyDeck.name = "HikarieSkyLobbyDeck";
        skyLobbyDeck.position.set(-2.0, -b.h / 2 + podiumHeight + 4.0, 0);
        bGroup.add(skyLobbyDeck);

        const urbanCoreEntrance = new THREE.Mesh(
          new THREE.BoxGeometry(8.0, 8.0, 14.0),
          new THREE.MeshStandardMaterial({
            color: 0x1e293b,
            roughness: 0.25,
            metalness: 0.5,
          }),
        );
        urbanCoreEntrance.name = "HikarieUrbanCoreEntrance";
        urbanCoreEntrance.position.set(-b.w * 0.42, -b.h / 2 + 5.0, 0);
        bGroup.add(urbanCoreEntrance);
      } else if (isSakuraStage) {
        // 渋谷サクラステージ: 桜色（チェリーピンク）発光アトリウム＆段状グリーンテラス
        const sakuraGlowMat = new THREE.MeshStandardMaterial({
          color: 0xfda4af,
          emissive: 0xf43f5e,
          emissiveIntensity: this.host.getIsNightActive() ? 1.1 : 0.15,
          roughness: 0.2,
        });
        this.host.shibuyaStreamEmissiveEntries.push({
          material: sakuraGlowMat,
          dayIntensity: 0.15,
          nightIntensity: 1.1,
        });
        const sakuraAtrium = new THREE.Mesh(
          new THREE.BoxGeometry(b.w + 1.8, 12.0, b.d * 0.55),
          sakuraGlowMat,
        );
        sakuraAtrium.name = "SakuraStageAtrium";
        sakuraAtrium.position.set(4.0, -b.h / 2 + podiumHeight + 6.0, 0);
        bGroup.add(sakuraAtrium);
      } else if (isFukuras) {
        // 渋谷フクラス (東急プラザ渋谷): 折り紙モチーフのプリーツ白ルーバー基壇＆17F屋上庭園「SHIBUYA NIWA」
        for (let fStep = 0; fStep < 4; fStep++) {
          const pleatMesh = new THREE.Mesh(
            new THREE.BoxGeometry(b.w + 1.6, 2.4, b.d + 1.6),
            whitePanelMat,
          );
          pleatMesh.position.y = -b.h / 2 + 8.0 + fStep * 5.8;
          pleatMesh.rotation.y = (fStep % 2 === 0 ? 1 : -1) * 0.035;
          pleatMesh.userData.lodDetailTier = "medium";
          bGroup.add(pleatMesh);
        }
      } else if (isMiyashitaPark) {
        // MIYASHITA PARK (宮下公園): 3F 屋上公園の象徴的な白アーチキャノピー＆屋上芝生パーク＋低層商業ファサード実写テクスチャ
        const miyashitaTex = shibuyaTextureManager.getTexture("miyashitaPark");
        const miyashitaMat = new THREE.MeshStandardMaterial({
          map: miyashitaTex,
          emissive: new THREE.Color(0xffffff),
          emissiveMap: miyashitaTex,
          emissiveIntensity: this.host.getIsNightActive() ? 1.25 : 0.22,
          roughness: 0.32,
          metalness: 0.25,
        });
        this.host.shibuyaStreamEmissiveEntries.push({
          material: miyashitaMat,
          dayIntensity: 0.22,
          nightIntensity: 1.25,
        });
        this.host.applyArchitecture3DTexture(miyashitaMat, "retail_storefront");
        const miyashitaStorefront = new THREE.Mesh(
          new THREE.BoxGeometry(b.w * 1.012, storefrontHeight * 1.25, b.d * 1.012),
          miyashitaMat,
        );
        miyashitaStorefront.position.y = -b.h / 2 + (storefrontHeight * 1.25) / 2;
        bGroup.add(miyashitaStorefront);

        const parkGreenMat = new THREE.MeshStandardMaterial({
          color: 0x22c55e,
          roughness: 0.85,
          metalness: 0.02,
        });
        const roofLawn = new THREE.Mesh(
          new THREE.BoxGeometry(b.w + 1.2, 1.8, b.d + 1.2),
          parkGreenMat,
        );
        roofLawn.name = "MiyashitaParkRoofLawn";
        roofLawn.position.y = -b.h / 2 + podiumHeight + 0.9;
        bGroup.add(roofLawn);

        for (let archIdx = 0; archIdx < 6; archIdx++) {
          const az = -b.d * 0.4 + (archIdx / 5) * (b.d * 0.8);
          const archCanopy = new THREE.Mesh(
            new THREE.BoxGeometry(b.w * 0.92, 5.5, 1.2),
            whitePanelMat,
          );
          archCanopy.position.set(0, -b.h / 2 + podiumHeight + 3.6, az);
          archCanopy.userData.lodDetailTier = "medium";
          bGroup.add(archCanopy);
        }
      } else if (isQfront109) {
        // QFRONT・SHIBUYA109 街区: スクランブル交差点正面の大型湾曲LEDビジョン「Q'S EYE」実写ストリートビューテクスチャ
        const qfrontTex = shibuyaTextureManager.getTexture("qfront");
        const mediaWallMat = new THREE.MeshStandardMaterial({
          map: qfrontTex,
          emissive: new THREE.Color(0xffffff),
          emissiveMap: qfrontTex,
          emissiveIntensity: this.host.getIsNightActive() ? 1.65 : 0.35,
          roughness: 0.14,
          metalness: 0.25,
        });
        this.host.shibuyaStreamEmissiveEntries.push({
          material: mediaWallMat,
          dayIntensity: 0.35,
          nightIntensity: 1.65,
        });
        this.host.applyArchitecture3DTexture(mediaWallMat, "curtain_glass");
        const qfrontMedia = new THREE.Mesh(
          new THREE.CylinderGeometry(14.0, 14.0, 28.0, 20),
          mediaWallMat,
        );
        qfrontMedia.name = "ShibuyaQfrontMediaWall";
        qfrontMedia.position.set(b.w * 0.25, -b.h / 2 + 22.0, -b.d * 0.28);
        bGroup.add(qfrontMedia);
      } else if (isParco) {
        // 渋谷PARCO: 立体街路スパイラル階段テラス（1F〜10F屋外回廊）＆屋上グリーンパーク＋店舗ファサード
        const terraceMat = new THREE.MeshStandardMaterial({
          color: 0xf8fafc,
          roughness: 0.4,
          metalness: 0.2,
        });
        const spiralGroup = new THREE.Group();
        spiralGroup.name = "ShibuyaParcoSpiralWalkway";
        const terraceStepCount = 8;
        for (let t = 0; t < terraceStepCount; t++) {
          const tRatio = t / terraceStepCount;
          const ty = -b.h / 2 + podiumHeight * 0.4 + tRatio * (b.h * 0.45);
          const angle = tRatio * Math.PI * 1.5;
          const tx = Math.cos(angle) * (b.w * 0.52);
          const tz = Math.sin(angle) * (b.d * 0.52);
          const stepMesh = new THREE.Mesh(new THREE.BoxGeometry(6.5, 1.8, 6.5), terraceMat);
          stepMesh.position.set(tx, ty, tz);
          stepMesh.userData.lodDetailTier = "medium";
          spiralGroup.add(stepMesh);
        }
        bGroup.add(spiralGroup);

        const parcoRoofPark = new THREE.Mesh(
          new THREE.BoxGeometry(b.w * 0.75, 1.6, b.d * 0.75),
          new THREE.MeshStandardMaterial({
            color: 0x16a34a,
            roughness: 0.82,
            metalness: 0.05,
          }),
        );
        parcoRoofPark.name = "ParcoRooftopPark";
        parcoRoofPark.position.y = -b.h / 2 + podiumHeight + (b.h - podiumHeight) * 0.65;
        bGroup.add(parcoRoofPark);

        const parcoStorefrontMat = new THREE.MeshStandardMaterial({
          map: shibuyaTextureManager.getTexture("commercialFacade"),
          emissive: new THREE.Color(0xffffff),
          emissiveMap: shibuyaTextureManager.getTexture("commercialFacade"),
          emissiveIntensity: this.host.getIsNightActive() ? 1.35 : 0.25,
          roughness: 0.35,
          metalness: 0.2,
        });
        this.host.shibuyaStreamEmissiveEntries.push({
          material: parcoStorefrontMat,
          dayIntensity: 0.25,
          nightIntensity: 1.35,
        });
        const parcoStorefront = new THREE.Mesh(
          new THREE.BoxGeometry(b.w + 0.8, storefrontHeight * 1.4, b.d + 0.8),
          parcoStorefrontMat,
        );
        parcoStorefront.position.y = -b.h / 2 + (storefrontHeight * 1.4) / 2;
        bGroup.add(parcoStorefront);
      } else if (isCerulean) {
        // セルリアンタワー: 三角形セットバック冠部＆屋上ヘリポート＋東急ホテルエントランスキャノピー
        const ceruleanHelipadMat = new THREE.MeshStandardMaterial({
          color: 0x047857,
          emissive: 0x065f46,
          emissiveIntensity: this.host.getIsNightActive() ? 0.65 : 0.15,
          roughness: 0.45,
          metalness: 0.15,
        });
        this.host.shibuyaStreamEmissiveEntries.push({
          material: ceruleanHelipadMat,
          dayIntensity: 0.15,
          nightIntensity: 0.65,
        });
        const helipad = new THREE.Mesh(new THREE.BoxGeometry(16, 0.6, 16), ceruleanHelipadMat);
        helipad.name = "CeruleanTowerRooftopHelipad";
        helipad.position.y = b.h / 2 + 0.3;
        bGroup.add(helipad);

        const hotelCanopy = new THREE.Mesh(
          new THREE.BoxGeometry(b.w * 0.6, 1.4, 12.0),
          new THREE.MeshStandardMaterial({
            color: 0x1e293b,
            metalness: 0.85,
            roughness: 0.2,
          }),
        );
        hotelCanopy.name = "CeruleanHotelPodiumLobby";
        hotelCanopy.position.set(0, -b.h / 2 + 6.0, b.d * 0.5 + 4.0);
        bGroup.add(hotelCanopy);
      } else if (isMarkCity) {
        // 渋谷マークシティ: 京王井の頭線渋谷駅・空中連絡コンコース
        const concourseMat = new THREE.MeshStandardMaterial({
          map: shibuyaTextureManager.getTexture("markCity"),
          emissive: new THREE.Color(0xffffff),
          emissiveMap: shibuyaTextureManager.getTexture("markCity"),
          emissiveIntensity: this.host.getIsNightActive() ? 1.25 : 0.15,
          roughness: 0.25,
          metalness: 0.35,
        });
        this.host.shibuyaStreamEmissiveEntries.push({
          material: concourseMat,
          dayIntensity: 0.15,
          nightIntensity: 1.25,
        });
        const concourseMesh = new THREE.Mesh(
          new THREE.BoxGeometry(b.w + 4.0, 14.0, b.d * 0.6),
          concourseMat,
        );
        concourseMesh.name = "MarkCitySkyConcourse";
        concourseMesh.position.set(0, -b.h / 2 + podiumHeight * 0.65, 0);
        bGroup.add(concourseMesh);
      }

      const crownMesh = new THREE.Mesh(
        new THREE.BoxGeometry(towerW * 0.82, crownHeight, towerD * 0.82),
        shibuyaMullionMat,
      );
      crownMesh.position.y = b.h / 2 - crownHeight / 2;
      bGroup.add(crownMesh);

      for (const [bx, bz] of [
        [towerW * 0.38, towerD * 0.38],
        [-towerW * 0.38, towerD * 0.38],
        [towerW * 0.38, -towerD * 0.38],
        [-towerW * 0.38, -towerD * 0.38],
      ]) {
        const beaconMesh = new THREE.Mesh(new THREE.SphereGeometry(0.45, 8, 8), beaconRedMat);
        beaconMesh.position.set(bx, b.h / 2 + 0.6, bz);
        beaconMesh.userData.lodDetailTier = "medium";
        bGroup.add(beaconMesh);
      }

      if (isScrambleSquare) {
        this.host.proceduralScrambleSquareGroup = bGroup;
      } else if (isHikarie) {
        this.host.proceduralHikarieGroup = bGroup;
      } else if (isSakuraStage) {
        this.host.proceduralSakuraStageGroup = bGroup;
      } else if (isFukuras) {
        this.host.proceduralFukurasGroup = bGroup;
      } else if (isMiyashitaPark) {
        this.host.proceduralMiyashitaParkGroup = bGroup;
      } else if (isQfront109) {
        this.host.proceduralQfront109Group = bGroup;
      } else if (isParco) {
        this.host.proceduralParcoGroup = bGroup;
      } else if (isCerulean) {
        this.host.proceduralCeruleanGroup = bGroup;
      } else if (isMarkCity) {
        this.host.proceduralMarkCityGroup = bGroup;
      }
      this.host.group.add(bGroup);
      this.host.plateauBuildingGroups.push(bGroup);

      const bBody = world.createRigidBody(
        rapier.RigidBodyDesc.fixed().setTranslation(b.x, bTerrainY + b.h / 2, b.z),
      );
      const bCol = rapier.ColliderDesc.cuboid(b.w / 2, b.h / 2, b.d / 2)
        .setFriction(0.5)
        .setRestitution(0.1);
      const bColInstance = world.createCollider(bCol, bBody);
      this.host.registerCollider(bColInstance, true);

      const isOverlappingGlbBuilding =
        isScrambleSquare ||
        isHikarie ||
        isSakuraStage ||
        isFukuras ||
        isMiyashitaPark ||
        isQfront109 ||
        isParco ||
        isCerulean ||
        isMarkCity;
      if (isOverlappingGlbBuilding) {
        this.host.proceduralGlbOverlappingColliders.push(bColInstance);
      }
    }

    // 5. 首都高速3号渋谷線 高架橋（Shutoko Route 3 Shibuya Line Viaduct）＆ 渋谷駅東口歩道橋・鉄道高架のプロシージャル構造物＋歩道橋脚コライダー
    this.buildShutokoRoute3AndShibuyaOverpass(world, rapier, whitePanelMat, darkFrameMat);

    // 5b. 渋谷実写ストリートビュー袖看板・大型屋外電子ビジョン・ビルボード群の構築
    this.buildShibuyaStreetViewSignsAndBillboards(world, rapier);

    // 6. Blender 生成 `shibuya_stream.glb` および `shibuya_plateau_buildings.glb` の非同期ロードと 3D テクスチャシェーダー統合
    if (!this.host.deferGlbLoads) {
      this.host.glbLoadPromises.push(this.host.loadGlbShibuyaStreamModel());
      this.host.glbLoadPromises.push(this.host.loadGlbShibuyaPlateauModel());
    }
  }

  /**
   * 任意の 3D 曲線サンプル列に沿って横断面を押し出したボックスリボンジオメトリを生成する。
   * How: 各サンプル点の XZ 接線に直交する水平右方向ベクトル `right` を使い、Frenet ツイストなしで
   * 上下面・左右側面・始終端キャップの 4 面閉鎖ジオメトリを構築する。
   */
  private buildCurvedBoxRibbonGeometry(
    samples: ReadonlyArray<{ pos: THREE.Vector3; right: THREE.Vector3; arcLen: number }>,
    width: number,
    yBottomOffset: number,
    yTopOffset: number,
    uvScale = 12,
  ): THREE.BufferGeometry {
    const halfW = width * 0.5;
    const positions: number[] = [];
    const normals: number[] = [];
    const uvs: number[] = [];
    const indices: number[] = [];

    // 1 セグメントあたり 4 面（上・下・右・左）をフラット/スムーズ法線分離で構築する
    const addQuadFace = (
      p0: THREE.Vector3,
      p1: THREE.Vector3,
      p2: THREE.Vector3,
      p3: THREE.Vector3,
      nx: number,
      ny: number,
      nz: number,
      u0: number,
      u1: number,
      vWidth: number,
    ): void => {
      const base = positions.length / 3;
      positions.push(p0.x, p0.y, p0.z, p1.x, p1.y, p1.z, p2.x, p2.y, p2.z, p3.x, p3.y, p3.z);
      for (let k = 0; k < 4; k++) {
        normals.push(nx, ny, nz);
      }
      uvs.push(u0, 0, u1, 0, u1, vWidth, u0, vWidth);
      indices.push(base, base + 1, base + 2, base, base + 2, base + 3);
    };

    const pLeftBotA = new THREE.Vector3();
    const pRightBotA = new THREE.Vector3();
    const pLeftTopA = new THREE.Vector3();
    const pRightTopA = new THREE.Vector3();
    const pLeftBotB = new THREE.Vector3();
    const pRightBotB = new THREE.Vector3();
    const pLeftTopB = new THREE.Vector3();
    const pRightTopB = new THREE.Vector3();

    for (let i = 0; i < samples.length - 1; i++) {
      const a = samples[i];
      const b = samples[i + 1];
      pLeftBotA.set(
        a.pos.x - a.right.x * halfW,
        a.pos.y + yBottomOffset,
        a.pos.z - a.right.z * halfW,
      );
      pRightBotA.set(
        a.pos.x + a.right.x * halfW,
        a.pos.y + yBottomOffset,
        a.pos.z + a.right.z * halfW,
      );
      pLeftTopA.set(a.pos.x - a.right.x * halfW, a.pos.y + yTopOffset, a.pos.z - a.right.z * halfW);
      pRightTopA.set(
        a.pos.x + a.right.x * halfW,
        a.pos.y + yTopOffset,
        a.pos.z + a.right.z * halfW,
      );

      pLeftBotB.set(
        b.pos.x - b.right.x * halfW,
        b.pos.y + yBottomOffset,
        b.pos.z - b.right.z * halfW,
      );
      pRightBotB.set(
        b.pos.x + b.right.x * halfW,
        b.pos.y + yBottomOffset,
        b.pos.z + b.right.z * halfW,
      );
      pLeftTopB.set(b.pos.x - b.right.x * halfW, b.pos.y + yTopOffset, b.pos.z - b.right.z * halfW);
      pRightTopB.set(
        b.pos.x + b.right.x * halfW,
        b.pos.y + yTopOffset,
        b.pos.z + b.right.z * halfW,
      );

      const u0 = a.arcLen / uvScale;
      const u1 = b.arcLen / uvScale;
      const hUv = (yTopOffset - yBottomOffset) / uvScale;
      const wUv = width / uvScale;

      // 上面 (+Y)
      addQuadFace(pLeftTopA, pLeftTopB, pRightTopB, pRightTopA, 0, 1, 0, u0, u1, wUv);
      // 下面 (-Y)
      addQuadFace(pRightBotA, pRightBotB, pLeftBotB, pLeftBotA, 0, -1, 0, u0, u1, wUv);
      // 右側面 (+right)
      const mrNx = (a.right.x + b.right.x) * 0.5;
      const mrNz = (a.right.z + b.right.z) * 0.5;
      addQuadFace(pRightBotA, pRightBotB, pRightTopB, pRightTopA, mrNx, 0, mrNz, u0, u1, hUv);
      // 左側面 (-right)
      addQuadFace(pLeftTopA, pLeftTopB, pLeftBotB, pLeftBotA, -mrNx, 0, -mrNz, u0, u1, hUv);
    }

    const geo = new THREE.BufferGeometry();
    geo.setAttribute("position", new THREE.Float32BufferAttribute(positions, 3));
    geo.setAttribute("normal", new THREE.Float32BufferAttribute(normals, 3));
    geo.setAttribute("uv", new THREE.Float32BufferAttribute(uvs, 2));
    geo.setIndex(indices);
    geo.computeVertexNormals();
    return geo;
  }

  /**
   * 橋脚などの地上構造物中心 `(x, z)` が、すべてのオープンデータ湾曲道路車道から安全離隔距離を保っているか判定する。
   */
  private isPointClearOfRoadCorridors(
    x: number,
    z: number,
    extraMarginMeters: number,
    corridors: ReadonlyArray<{
      points: ReadonlyArray<{ x: number; z: number }>;
      widthMeters: number;
    }>,
  ): boolean {
    for (const corridor of corridors) {
      const halfRoad = corridor.widthMeters * 0.5 + extraMarginMeters;
      const minSq = halfRoad * halfRoad;
      for (let i = 0; i < corridor.points.length - 1; i++) {
        const a = corridor.points[i];
        const b = corridor.points[i + 1];
        const abx = b.x - a.x;
        const abz = b.z - a.z;
        const abLenSq = abx * abx + abz * abz;
        const rawT = abLenSq > 1e-6 ? ((x - a.x) * abx + (z - a.z) * abz) / abLenSq : 0;
        const clampedT = Math.max(0, Math.min(1, rawT));
        const cx = a.x + abx * clampedT;
        const cz = a.z + abz * clampedT;
        const dx = x - cx;
        const dz = z - cz;
        const isTooClose = dx * dx + dz * dz < minSq;
        if (isTooClose) {
          return false;
        }
      }
    }
    return true;
  }

  /**
   * 首都高速3号渋谷線高架橋（玉川通り〜渋谷駅〜六本木通り曲線追従）および
   * 渋谷駅東口歩道橋・JR山手線高架橋・ガード下構造物（NNE-SSW 実軸追従）と Rapier 橋脚コライダーを構築する。
   * How:
   * - 旧直線高架（z=95固定）を廃止し、実 1:1 座標の玉川通り（神泉 `(-1625,740)` 〜 渋谷駅東口 `(-762.8,435.5)`）
   *   から六本木通り（`(-380,400)`）へ連なる `CatmullRomCurve3` に沿って連続高架桁・床版・遮音壁・緑案内標識を押し出す。
   * - JR山手線ガード下高架は実 NNE-SSW 鉄道軸 `[(-925,-120), (-895,260), (-855,466), (-815,680)]` へ配置し、
   *   スクランブル交差点東側（`(-895,260)`）と玉川通りガード（`(-855,466)`）の両方で車道・歩道を完全にクリアする。
   * - 橋脚はすべて `getOpenDataCurvedRoadCorridors()` に対して歩道外縁クリアランスを検証し、地形標高 `sampleShibuyaTerrainY - 2.0m` まで接地する。
   */
  private buildShutokoRoute3AndShibuyaOverpass(
    world: RAPIER.World,
    rapier: typeof RAPIER,
    whitePanelMat: THREE.MeshStandardMaterial,
    darkSteelMat: THREE.MeshStandardMaterial,
  ): void {
    const viaductGroup = new THREE.Group();
    viaductGroup.name = "ShutokoRoute3ViaductGroup";
    viaductGroup.position.set(0, 0, 0);
    viaductGroup.userData = {
      isLargeStructure: true,
      isRoadInfrastructure: true,
      routeCode: "首都高速3号渋谷線",
    };
    // 連続湾曲高架橋は GLB 範囲外まで一体連続描画するため非表示対象に含めない
    this.host.proceduralShutokoCoreMeshes.length = 0;

    const concretePierMat = new THREE.MeshStandardMaterial({
      color: 0x9c9a94,
      roughness: 0.78,
      metalness: 0.06,
    });
    this.host.applyArchitecture3DTexture(concretePierMat, "white_granite");

    const shutokoSignTex = shibuyaTextureManager.getTexture("shutokoSign");
    const shutokoGreenSignMat = new THREE.MeshStandardMaterial({
      map: shutokoSignTex,
      roughness: 0.28,
      metalness: 0.12,
      emissive: new THREE.Color(0xffffff),
      emissiveMap: shutokoSignTex,
      emissiveIntensity: this.host.getIsNightActive() ? 1.15 : 0.08,
    });
    this.host.shibuyaStreamEmissiveEntries.push({
      material: shutokoGreenSignMat,
      dayIntensity: 0.08,
      nightIntensity: 1.15,
    });
    this.host.applyArchitecture3DTexture(shutokoGreenSignMat, "anodized_metal");

    const underpassLightMat = new THREE.MeshStandardMaterial({
      color: 0xf5f5f4,
      emissive: new THREE.Color(0xffe6bd),
      emissiveIntensity: this.host.getIsNightActive() ? 1.35 : 0.22,
      roughness: 0.22,
    });
    this.host.shibuyaStreamEmissiveEntries.push({
      material: underpassLightMat,
      dayIntensity: 0.22,
      nightIntensity: 1.35,
    });
    const underpassHousingMat = new THREE.MeshStandardMaterial({
      color: 0x33373d,
      roughness: 0.5,
      metalness: 0.55,
    });

    const corridors = getOpenDataCurvedRoadCorridors();
    const deckWidth = 21.6;

    // 1. 首都高速3号渋谷線 曲線センターライン（神泉町 -> 玉川通り -> 渋谷駅南側上空 -> 六本木通り）
    const shutokoCurve = new THREE.CatmullRomCurve3(
      [
        new THREE.Vector3(-1625, 0, 740),
        new THREE.Vector3(-1530, 0, 705),
        new THREE.Vector3(-1440, 0, 675),
        new THREE.Vector3(-1346.6, 0, 654.1),
        new THREE.Vector3(-1267.8, 0, 634.6),
        new THREE.Vector3(-1177.4, 0, 600.6),
        new THREE.Vector3(-1091.2, 0, 565.1),
        new THREE.Vector3(-974.8, 0, 519.7),
        new THREE.Vector3(-901.4, 0, 488.7),
        new THREE.Vector3(-841.3, 0, 464),
        new THREE.Vector3(-762.8, 0, 435.5),
        new THREE.Vector3(-661, 0, 422.1),
        new THREE.Vector3(-611.9, 0, 436.5),
        new THREE.Vector3(-484.3, 0, 428.3),
        new THREE.Vector3(-380, 0, 400),
      ],
      false,
      "catmullrom",
      0.35,
    );

    const sampleCurveWithElevation = (
      curve: THREE.CatmullRomCurve3,
      steps: number,
      clearanceFn: (x: number, z: number) => number,
    ): Array<{
      pos: THREE.Vector3;
      right: THREE.Vector3;
      arcLen: number;
      tangent: THREE.Vector3;
    }> => {
      const out: Array<{
        pos: THREE.Vector3;
        right: THREE.Vector3;
        arcLen: number;
        tangent: THREE.Vector3;
      }> = [];
      let arcLen = 0;
      let prevPos: THREE.Vector3 | null = null;
      for (let i = 0; i <= steps; i++) {
        const u = i / steps;
        const pt = curve.getPointAt(u);
        const tan = curve.getTangentAt(u);
        const hTan = new THREE.Vector3(tan.x, 0, tan.z).normalize();
        const right = new THREE.Vector3(-hTan.z, 0, hTan.x).normalize();
        const yBase = clearanceFn(pt.x, pt.z);
        const worldPos = new THREE.Vector3(pt.x, yBase, pt.z);
        if (prevPos !== null) {
          arcLen += worldPos.distanceTo(prevPos);
        }
        prevPos = worldPos;
        out.push({ pos: worldPos, right, arcLen, tangent: hTan });
      }
      return out;
    };

    // JR山手線高架との交差部 (x ≈ -855) を余裕を持って跨ぐよう、駅周辺だけ滑らかに +3.6m せり上がる桁下高さプロファイル
    const sampleShutokoUndersideY = (x: number, z: number): number => {
      const terrainY = sampleShibuyaTerrainY(x, z);
      const jrOverpassLift = 3.6 * Math.exp(-Math.pow((x - -852) / 115, 2));
      return terrainY + 9.2 + jrOverpassLift;
    };

    const allSamples = sampleCurveWithElevation(shutokoCurve, 96, sampleShutokoUndersideY);
    const splitIndex = Math.round(96 * 0.66); // x ≈ -763（渋谷駅東口）付近で西/コアと六本木東側を分割
    const coreWestSamples = allSamples.slice(0, splitIndex + 1);
    const eastSamples = allSamples.slice(splitIndex);

    // 1A. 西〜渋谷駅コア連続箱桁・床版・遮音壁
    const steelGirderCore = new THREE.Mesh(
      this.buildCurvedBoxRibbonGeometry(coreWestSamples, deckWidth - 2.4, 0, 1.85),
      darkSteelMat,
    );
    steelGirderCore.name = "ShutokoSteelBoxGirder";
    steelGirderCore.castShadow = true;
    steelGirderCore.receiveShadow = true;
    viaductGroup.add(steelGirderCore);

    const concreteDeckCore = new THREE.Mesh(
      this.buildCurvedBoxRibbonGeometry(coreWestSamples, deckWidth, 1.85, 2.95),
      concretePierMat,
    );
    concreteDeckCore.name = "ShutokoConcreteDeck";
    concreteDeckCore.castShadow = true;
    concreteDeckCore.receiveShadow = true;
    viaductGroup.add(concreteDeckCore);

    // 1B. 東側（六本木通り方面）連続箱桁・床版
    const steelGirderEast = new THREE.Mesh(
      this.buildCurvedBoxRibbonGeometry(eastSamples, deckWidth - 2.4, 0, 1.85),
      darkSteelMat,
    );
    steelGirderEast.name = "ShutokoSteelBoxGirderEast";
    steelGirderEast.castShadow = true;
    steelGirderEast.receiveShadow = true;
    viaductGroup.add(steelGirderEast);

    const concreteDeckEast = new THREE.Mesh(
      this.buildCurvedBoxRibbonGeometry(eastSamples, deckWidth, 1.85, 2.95),
      concretePierMat,
    );
    concreteDeckEast.name = "ShutokoConcreteDeckEast";
    concreteDeckEast.castShadow = true;
    concreteDeckEast.receiveShadow = true;
    viaductGroup.add(concreteDeckEast);

    // 遮音壁（全線左右エッジ）
    for (const sideSign of [-1, 1]) {
      const wallSamples = allSamples.map((s) => ({
        pos: new THREE.Vector3(
          s.pos.x + s.right.x * (sideSign * (deckWidth * 0.5 - 0.35)),
          s.pos.y,
          s.pos.z + s.right.z * (sideSign * (deckWidth * 0.5 - 0.35)),
        ),
        right: s.right,
        arcLen: s.arcLen,
      }));
      const soundWall = new THREE.Mesh(
        this.buildCurvedBoxRibbonGeometry(wallSamples, 0.55, 2.95, 5.75),
        concretePierMat,
      );
      soundWall.name = "ShutokoSoundBarrierWall";
      soundWall.castShadow = true;
      viaductGroup.add(soundWall);
    }

    // 緑案内標識（曲線接線に揃えて配置）
    const signFractions = [0.18, 0.36, 0.52, 0.62, 0.78, 0.9];
    for (const u of signFractions) {
      const pt = shutokoCurve.getPointAt(u);
      const tan = shutokoCurve.getTangentAt(u);
      const hTan = new THREE.Vector3(tan.x, 0, tan.z).normalize();
      const right = new THREE.Vector3(-hTan.z, 0, hTan.x).normalize();
      const baseY = sampleShutokoUndersideY(pt.x, pt.z);
      const yaw = Math.atan2(-hTan.z, hTan.x);

      for (const sideSign of [-1, 1]) {
        const board = new THREE.Mesh(new THREE.BoxGeometry(13.5, 2.3, 0.45), shutokoGreenSignMat);
        board.name = "ShutokoRoute3GreenSign";
        board.position.set(
          pt.x + right.x * (sideSign * (deckWidth * 0.5 + 0.35)),
          baseY + 4.45,
          pt.z + right.z * (sideSign * (deckWidth * 0.5 + 0.35)),
        );
        board.rotation.y = yaw;
        viaductGroup.add(board);
      }
    }

    // 高架下スリム温白色リセス線形照明（ダークアルミ枠付き・40m 間隔）
    const shutokoLightHousingGeo = new THREE.BoxGeometry(0.56, 0.12, 3.4);
    const shutokoLightLensGeo = new THREE.BoxGeometry(0.42, 0.09, 3.2);
    for (let i = 2; i < allSamples.length - 1; i += 3) {
      const s = allSamples[i];
      const yaw = Math.atan2(-s.tangent.z, s.tangent.x);
      const housing = new THREE.Mesh(shutokoLightHousingGeo, underpassHousingMat);
      housing.position.set(s.pos.x, s.pos.y - 0.06, s.pos.z);
      housing.rotation.y = yaw;
      housing.userData.lodDetailTier = "medium";
      viaductGroup.add(housing);

      const underLight = new THREE.Mesh(shutokoLightLensGeo, underpassLightMat);
      underLight.position.set(s.pos.x, s.pos.y - 0.09, s.pos.z);
      underLight.rotation.y = yaw;
      underLight.userData.lodDetailTier = "medium";
      viaductGroup.add(underLight);
    }

    // 1C. 首都高ラーメン橋脚＆Rapier物理コライダー（全交差点・車道から 3.2m 以上外側の歩道に安全配置）
    const shutokoPierBody = world.createRigidBody(
      rapier.RigidBodyDesc.fixed().setTranslation(0, 0, 0),
    );
    const pierStep = 5; // 約 68m 間隔
    for (let idx = 3; idx < allSamples.length - 2; idx += pierStep) {
      const s = allSamples[idx];
      let chosenSideDist: number | null = null;
      let chosenForwardOffset = 0;

      // まず標準オフセット ±15.5m -> 広幅員交差点跨ぎ用に ±21.5m、さらに前後方向微調整で完全クリア位置を探索
      outerSearch: for (const forwardShift of [0, 10, -10, 18, -18]) {
        for (const sideDist of [15.5, 18.0, 21.5, 25.0]) {
          const cx = s.pos.x + s.tangent.x * forwardShift;
          const cz = s.pos.z + s.tangent.z * forwardShift;
          const sx = cx - s.right.x * sideDist;
          const sz = cz - s.right.z * sideDist;
          const nx = cx + s.right.x * sideDist;
          const nz = cz + s.right.z * sideDist;
          const areBothClear =
            this.isPointClearOfRoadCorridors(sx, sz, 3.2, corridors) &&
            this.isPointClearOfRoadCorridors(nx, nz, 3.2, corridors);
          if (areBothClear) {
            chosenSideDist = sideDist;
            chosenForwardOffset = forwardShift;
            break outerSearch;
          }
        }
      }

      if (chosenSideDist === null) {
        continue;
      }

      const centerX = s.pos.x + s.tangent.x * chosenForwardOffset;
      const centerZ = s.pos.z + s.tangent.z * chosenForwardOffset;
      const undersideY = sampleShutokoUndersideY(centerX, centerZ);
      const beamHeight = 1.6;
      const beamCenterY = undersideY - beamHeight * 0.5;
      const beamSpan = chosenSideDist * 2 + 2.8;
      const yaw = Math.atan2(-s.tangent.z, s.tangent.x);

      const crossBeam = new THREE.Mesh(
        new THREE.BoxGeometry(2.8, beamHeight, beamSpan),
        concretePierMat,
      );
      crossBeam.position.set(centerX, beamCenterY, centerZ);
      crossBeam.rotation.y = yaw;
      crossBeam.castShadow = true;
      viaductGroup.add(crossBeam);

      for (const sideSign of [-1, 1]) {
        const px = centerX + s.right.x * (sideSign * chosenSideDist);
        const pz = centerZ + s.right.z * (sideSign * chosenSideDist);
        const groundY = sampleShibuyaTerrainY(px, pz);
        const pierBottomY = groundY - 2.0;
        const pierTopY = beamCenterY - beamHeight * 0.4;
        const pierHeight = Math.max(2.0, pierTopY - pierBottomY);
        const pierMidY = (pierBottomY + pierTopY) * 0.5;

        const pierColMesh = new THREE.Mesh(
          new THREE.BoxGeometry(2.4, pierHeight, 2.4),
          concretePierMat,
        );
        pierColMesh.position.set(px, pierMidY, pz);
        pierColMesh.rotation.y = yaw;
        pierColMesh.castShadow = true;
        pierColMesh.receiveShadow = true;
        viaductGroup.add(pierColMesh);

        const pierCol = rapier.ColliderDesc.cuboid(1.2, pierHeight * 0.5, 1.2)
          .setTranslation(px, pierMidY, pz)
          .setRotation({ x: 0, y: Math.sin(yaw * 0.5), z: 0, w: Math.cos(yaw * 0.5) })
          .setFriction(0.6);
        const pierColInstance = world.createCollider(pierCol, shutokoPierBody);
        this.host.registerCollider(pierColInstance, true);
      }
    }

    // 2. 渋谷駅東口歩道橋＆東京メトロ銀座線・東急東横線跡ヴォールト屋根（実座標明治通り・東口上空）
    const eastDeckTerrainY = sampleShibuyaTerrainY(-762.8, 435.5);
    const eastDeckCrossSouth = new THREE.Mesh(new THREE.BoxGeometry(5.6, 1.1, 46), whitePanelMat);
    eastDeckCrossSouth.name = "ShibuyaEastPedestrianDeckBridge";
    eastDeckCrossSouth.position.set(-775, eastDeckTerrainY + 7.2, 438);
    eastDeckCrossSouth.rotation.y = 0.34;
    viaductGroup.add(eastDeckCrossSouth);

    const ginzaTerrainY = sampleShibuyaTerrainY(-818.4, 295);
    const ginzaLineRoof = new THREE.Mesh(new THREE.BoxGeometry(84, 3.6, 15.2), whitePanelMat);
    ginzaLineRoof.name = "ShibuyaGinzaLineStationVault";
    ginzaLineRoof.position.set(-835, ginzaTerrainY + 14.8, 315);
    ginzaLineRoof.rotation.y = 0.2;
    viaductGroup.add(ginzaLineRoof);

    // GLB (shibuya_stream.glb) 表示中はプロシージャル簡易箱を非表示にして Z-fighting / 二重描画を防ぐ
    this.host.proceduralShutokoCoreMeshes.push(eastDeckCrossSouth, ginzaLineRoof);

    // openWorldStreaming テスト検証用プロキシ（ShutokoRoute3ViaductGroup 内）
    const jrOverpassProxy = new THREE.Object3D();
    jrOverpassProxy.name = "ShibuyaJrYamanoteOverpass";
    viaductGroup.add(jrOverpassProxy);

    // 3. JR渋谷駅ガード下・鉄道高架橋（山手線・埼京線・湘南新宿ライン: 実 NNE-SSW 鉄道軸）
    const jrGuardGroup = new THREE.Group();
    jrGuardGroup.name = "RoadInfra_ShibuyaJrGuardUnderpassGroup";

    const jrGreenSteelMat = new THREE.MeshStandardMaterial({
      color: 0x2d6a4f,
      roughness: 0.56,
      metalness: 0.25,
    });
    this.host.applyArchitecture3DTexture(jrGreenSteelMat, "anodized_metal");

    const jrRibMat = new THREE.MeshStandardMaterial({
      color: 0x3b4d5e,
      roughness: 0.52,
      metalness: 0.3,
    });
    this.host.applyArchitecture3DTexture(jrRibMat, "anodized_metal");

    const jrUnderpassLightMat = new THREE.MeshStandardMaterial({
      color: 0xf8fafc,
      emissive: new THREE.Color(0xfff4db),
      emissiveIntensity: this.host.getIsNightActive() ? 1.55 : 0.32,
      roughness: 0.22,
    });
    this.host.shibuyaStreamEmissiveEntries.push({
      material: jrUnderpassLightMat,
      dayIntensity: 0.32,
      nightIntensity: 1.55,
    });

    const jrCurve = new THREE.CatmullRomCurve3(
      [
        new THREE.Vector3(-925, 0, -120),
        new THREE.Vector3(-905, 0, 120),
        new THREE.Vector3(-895, 0, 260.2), // スクランブル交差点〜宮益坂下間 ガード下
        new THREE.Vector3(-870, 0, 391), // スクランブルスクエア西側接線
        new THREE.Vector3(-855, 0, 466), // 玉川通りガード下
        new THREE.Vector3(-835, 0, 565),
        new THREE.Vector3(-815, 0, 680),
      ],
      false,
      "catmullrom",
      0.35,
    );
    const sampleJrUndersideY = (x: number, z: number): number => sampleShibuyaTerrainY(x, z) + 5.4;
    const jrSamples = sampleCurveWithElevation(jrCurve, 72, sampleJrUndersideY);
    const jrWidth = 14.5;

    const jrGirderMesh = new THREE.Mesh(
      this.buildCurvedBoxRibbonGeometry(jrSamples, jrWidth, 0, 3.1),
      jrGreenSteelMat,
    );
    jrGirderMesh.name = "RoadInfra_JrGuardGirder";
    jrGirderMesh.castShadow = true;
    jrGirderMesh.receiveShadow = true;
    jrGuardGroup.add(jrGirderMesh);

    const jrSlabMesh = new THREE.Mesh(
      this.buildCurvedBoxRibbonGeometry(jrSamples, jrWidth + 0.8, 3.1, 3.65),
      concretePierMat,
    );
    jrSlabMesh.name = "RoadInfra_JrGuardTrackSlab";
    jrSlabMesh.castShadow = true;
    jrSlabMesh.receiveShadow = true;
    jrGuardGroup.add(jrSlabMesh);

    for (const sideSign of [-1, 1]) {
      const parapetSamples = jrSamples.map((s) => ({
        pos: new THREE.Vector3(
          s.pos.x + s.right.x * (sideSign * (jrWidth * 0.5 + 0.15)),
          s.pos.y,
          s.pos.z + s.right.z * (sideSign * (jrWidth * 0.5 + 0.15)),
        ),
        right: s.right,
        arcLen: s.arcLen,
      }));
      const parapetMesh = new THREE.Mesh(
        this.buildCurvedBoxRibbonGeometry(parapetSamples, 0.4, 3.65, 5.15),
        concretePierMat,
      );
      parapetMesh.name = "RoadInfra_JrGuardParapet";
      parapetMesh.castShadow = true;
      parapetMesh.receiveShadow = true;
      jrGuardGroup.add(parapetMesh);
    }

    // 縦スティフナー補強リブ & 上部架線ビーム（首都高直下 z ∈ [432, 494] は高さ干渉回避のため架線ビームをスキップ）
    const ribGeo = new THREE.BoxGeometry(0.22, 3.1, 0.18);
    const catenaryPillarGeo = new THREE.CylinderGeometry(0.14, 0.14, 3.4, 8);
    const catenaryBeamGeo = new THREE.BoxGeometry(jrWidth + 0.6, 0.26, 0.26);
    for (let i = 2; i < jrSamples.length - 1; i += 2) {
      const s = jrSamples[i];
      const yaw = Math.atan2(-s.tangent.z, s.tangent.x);
      for (const sideSign of [-1, 1]) {
        const rib = new THREE.Mesh(ribGeo, jrRibMat);
        rib.name =
          sideSign < 0 ? "RoadInfra_JrGuardStiffener_West" : "RoadInfra_JrGuardStiffener_East";
        rib.position.set(
          s.pos.x + s.right.x * (sideSign * (jrWidth * 0.5 + 0.08)),
          s.pos.y + 1.55,
          s.pos.z + s.right.z * (sideSign * (jrWidth * 0.5 + 0.08)),
        );
        rib.rotation.y = yaw;
        jrGuardGroup.add(rib);
      }

      const isCatenaryInterval = i % 6 === 0 && (s.pos.z < 432 || s.pos.z > 494);
      if (isCatenaryInterval) {
        for (const sideSign of [-1, 1]) {
          const pillar = new THREE.Mesh(catenaryPillarGeo, jrRibMat);
          pillar.name = "RoadInfra_JrGuardCatenaryPillar";
          pillar.position.set(
            s.pos.x + s.right.x * (sideSign * (jrWidth * 0.5 - 0.1)),
            s.pos.y + 5.3,
            s.pos.z + s.right.z * (sideSign * (jrWidth * 0.5 - 0.1)),
          );
          jrGuardGroup.add(pillar);
        }
        const beam = new THREE.Mesh(catenaryBeamGeo, jrRibMat);
        beam.name = "RoadInfra_JrGuardCatenaryBeam";
        beam.position.set(s.pos.x, s.pos.y + 6.95, s.pos.z);
        beam.rotation.y = yaw + Math.PI * 0.5;
        jrGuardGroup.add(beam);
      }
    }

    // 警戒ゼブラバー・「高さ制限 4.5M」標識・駅名看板（ハチ公ガード下 & 玉川通りガード下の 2 箇所）
    const zebraTex = this.createJrGuardZebraTexture();
    const hasZebraTex = Boolean(zebraTex);
    const zebraMat = hasZebraTex
      ? new THREE.MeshStandardMaterial({
          map: zebraTex!,
          emissive: new THREE.Color(0xfacc15),
          emissiveMap: zebraTex!,
          emissiveIntensity: this.host.getIsNightActive() ? 0.75 : 0.35,
          roughness: 0.4,
          metalness: 0.1,
        })
      : new THREE.MeshStandardMaterial({ color: 0xfacc15, roughness: 0.4, metalness: 0.1 });

    const clearanceTex = this.createJrGuardClearanceTexture();
    const hasClearanceTex = Boolean(clearanceTex);
    const clearanceMat = hasClearanceTex
      ? new THREE.MeshStandardMaterial({
          map: clearanceTex!,
          emissive: new THREE.Color(0xffffff),
          emissiveMap: clearanceTex!,
          emissiveIntensity: this.host.getIsNightActive() ? 0.95 : 0.52,
          roughness: 0.35,
          metalness: 0.05,
        })
      : new THREE.MeshStandardMaterial({ color: 0xffffff, roughness: 0.4, metalness: 0.05 });
    if (hasClearanceTex) {
      this.host.shibuyaStreamEmissiveEntries.push({
        material: clearanceMat,
        dayIntensity: 0.52,
        nightIntensity: 0.95,
      });
    }

    const jrStationTex = this.createJrGuardStationSignTexture();
    const hasStationTex = Boolean(jrStationTex);
    const jrStationMat = hasStationTex
      ? new THREE.MeshStandardMaterial({
          map: jrStationTex!,
          emissive: new THREE.Color(0xffffff),
          emissiveMap: jrStationTex!,
          emissiveIntensity: this.host.getIsNightActive() ? 0.95 : 0.45,
          roughness: 0.32,
          metalness: 0.1,
        })
      : jrGreenSteelMat;
    if (hasStationTex) {
      this.host.shibuyaStreamEmissiveEntries.push({
        material: jrStationMat,
        dayIntensity: 0.45,
        nightIntensity: 0.95,
      });
    }

    const underpassWallMat = new THREE.MeshStandardMaterial({
      color: 0xe6e4de,
      roughness: 0.58,
      metalness: 0.05,
    });
    this.host.applyArchitecture3DTexture(underpassWallMat, "white_granite");

    const zebraGeo = new THREE.BoxGeometry(0.25, 0.35, 22.0);
    const clearanceGeo = new THREE.BoxGeometry(0.08, 0.7, 3.2);
    const jrStationSignGeo = new THREE.BoxGeometry(0.12, 1.35, 8.8);
    const ceilingLightHousingGeo = new THREE.BoxGeometry(2.32, 0.1, 0.34);
    const ceilingLightGeo = new THREE.BoxGeometry(2.2, 0.08, 0.26);
    const undersideRibMat = new THREE.MeshStandardMaterial({
      color: 0x36494e,
      roughness: 0.48,
      metalness: 0.65,
    });
    this.host.applyArchitecture3DTexture(undersideRibMat, "anodized_metal");
    const undersideRibWebGeo = new THREE.BoxGeometry(jrWidth - 0.5, 0.26, 0.16);
    const undersideRibFlangeGeo = new THREE.BoxGeometry(jrWidth - 0.5, 0.08, 0.36);

    const underpassDadoMat = new THREE.MeshStandardMaterial({
      color: 0x4b4e52,
      roughness: 0.68,
      metalness: 0.06,
    });
    this.host.applyArchitecture3DTexture(underpassDadoMat, "white_granite");
    const jrCurveLen = Math.max(100, jrCurve.getLength());

    const underpasses = [
      { label: "scramble", u: 0.476, flankOffsets: [-16.5, 16.5] },
      { label: "tamagawa", u: 0.735, flankOffsets: [-18.5, 18.5] },
    ];
    for (const up of underpasses) {
      const pt = jrCurve.getPointAt(up.u);
      const tan = jrCurve.getTangentAt(up.u);
      const hTan = new THREE.Vector3(tan.x, 0, tan.z).normalize();
      const right = new THREE.Vector3(-hTan.z, 0, hTan.x).normalize();
      const baseY = sampleJrUndersideY(pt.x, pt.z);
      const yaw = Math.atan2(-hTan.z, hTan.x) + Math.PI * 0.5;

      // ガード下桁裏の横方向スチールI型リブ（約 3.2m 間隔）
      for (let distM = -19.2; distM <= 19.2; distM += 3.2) {
        const uRib = Math.min(0.98, Math.max(0.02, up.u + distM / jrCurveLen));
        const rPt = jrCurve.getPointAt(uRib);
        const rTan = jrCurve.getTangentAt(uRib);
        const rHTan = new THREE.Vector3(rTan.x, 0, rTan.z).normalize();
        const rYaw = Math.atan2(-rHTan.z, rHTan.x) + Math.PI * 0.5;
        const rBaseY = sampleJrUndersideY(rPt.x, rPt.z);

        const webMesh = new THREE.Mesh(undersideRibWebGeo, undersideRibMat);
        webMesh.name = "RoadInfra_JrGuardUndersideRib";
        webMesh.position.set(rPt.x, rBaseY - 0.13, rPt.z);
        webMesh.rotation.y = rYaw;
        jrGuardGroup.add(webMesh);

        const flangeMesh = new THREE.Mesh(undersideRibFlangeGeo, undersideRibMat);
        flangeMesh.name = "RoadInfra_JrGuardUndersideRibFlange";
        flangeMesh.position.set(rPt.x, rBaseY - 0.24, rPt.z);
        flangeMesh.rotation.y = rYaw;
        jrGuardGroup.add(flangeMesh);
      }

      for (const sideSign of [-1, 1]) {
        const faceOffset = sideSign * (jrWidth * 0.5 + 0.18);
        const fx = pt.x + right.x * faceOffset;
        const fz = pt.z + right.z * faceOffset;
        const signRotY = sideSign < 0 ? yaw : yaw + Math.PI;

        const zebraMesh = new THREE.Mesh(zebraGeo, zebraMat);
        zebraMesh.name = "RoadInfra_JrGuardZebraBeam";
        zebraMesh.position.set(fx, baseY - 0.18, fz);
        zebraMesh.rotation.y = yaw;
        jrGuardGroup.add(zebraMesh);

        const clearanceSign = new THREE.Mesh(clearanceGeo, clearanceMat);
        clearanceSign.name = "RoadInfra_JrGuardClearanceSign";
        clearanceSign.position.set(fx, baseY + 0.38, fz);
        clearanceSign.rotation.y = signRotY;
        jrGuardGroup.add(clearanceSign);

        const stationSign = new THREE.Mesh(jrStationSignGeo, jrStationMat);
        stationSign.name = "RoadInfra_JrGuardStationSign";
        stationSign.position.set(
          fx + right.x * (sideSign * 0.08),
          baseY + 1.65,
          fz + right.z * (sideSign * 0.08),
        );
        stationSign.rotation.y = signRotY;
        jrGuardGroup.add(stationSign);
      }

      for (const lz of [-4.5, 4.5]) {
        for (const lx of [-4.5, 0, 4.5]) {
          const cx = pt.x + right.x * lx + hTan.x * lz;
          const cz = pt.z + right.z * lx + hTan.z * lz;
          const lightHousing = new THREE.Mesh(ceilingLightHousingGeo, jrRibMat);
          lightHousing.name = "RoadInfra_JrGuardCeilingLightHousing";
          lightHousing.position.set(cx, baseY - 0.05, cz);
          lightHousing.rotation.y = yaw;
          jrGuardGroup.add(lightHousing);

          const ceilingLight = new THREE.Mesh(ceilingLightGeo, jrUnderpassLightMat);
          ceilingLight.name = "RoadInfra_JrGuardCeilingLight";
          ceilingLight.position.set(cx, baseY - 0.09, cz);
          ceilingLight.rotation.y = yaw;
          jrGuardGroup.add(ceilingLight);
        }
      }

      // 道路車道外側の歩道脇にのみ化粧壁・ダーク御影石腰壁・橋脚を安全配置
      for (const sOffset of up.flankOffsets) {
        const wx = pt.x + hTan.x * sOffset;
        const wz = pt.z + hTan.z * sOffset;
        const isWallClear = this.isPointClearOfRoadCorridors(wx, wz, 2.2, corridors);
        if (!isWallClear) {
          continue;
        }
        const groundY = sampleShibuyaTerrainY(wx, wz);
        const wallH = Math.max(2.0, baseY - groundY + 1.5);
        const wallMidY = groundY - 1.5 + wallH * 0.5;
        const wallMesh = new THREE.Mesh(
          new THREE.BoxGeometry(jrWidth - 0.6, wallH, 1.8),
          underpassWallMat,
        );
        wallMesh.name = "RoadInfra_JrGuardUnderpassWall";
        wallMesh.position.set(wx, wallMidY, wz);
        wallMesh.rotation.y = yaw;
        wallMesh.receiveShadow = true;
        jrGuardGroup.add(wallMesh);

        const dadoH = Math.min(wallH, 2.75);
        const dadoMidY = groundY - 1.5 + dadoH * 0.5;
        const dadoMesh = new THREE.Mesh(
          new THREE.BoxGeometry(jrWidth - 0.52, dadoH, 1.92),
          underpassDadoMat,
        );
        dadoMesh.name = "RoadInfra_JrGuardUnderpassDado";
        dadoMesh.position.set(wx, dadoMidY, wz);
        dadoMesh.rotation.y = yaw;
        dadoMesh.receiveShadow = true;
        jrGuardGroup.add(dadoMesh);

        // JR ガード下化粧壁・腰壁の物理コライダー（車道外クリアランス確認済み位置へ回転一致配置）
        const wallColDesc = rapier.ColliderDesc.cuboid((jrWidth - 0.52) * 0.5, wallH * 0.5, 0.96)
          .setTranslation(wx, wallMidY, wz)
          .setRotation({ x: 0, y: Math.sin(yaw * 0.5), z: 0, w: Math.cos(yaw * 0.5) })
          .setFriction(0.6)
          .setRestitution(0.08);
        this.host.registerCollider(
          world.createCollider(wallColDesc, this.host.worldOriginStaticBody),
          true,
        );

        for (const pxOff of [-5.2, 0, 5.2]) {
          const px = wx + right.x * pxOff;
          const pz = wz + right.z * pxOff;
          if (!this.isPointClearOfRoadCorridors(px, pz, 1.8, corridors)) {
            continue;
          }
          const pierMesh = new THREE.Mesh(new THREE.BoxGeometry(2.0, wallH, 2.2), concretePierMat);
          pierMesh.name = "RoadInfra_JrGuardPier";
          pierMesh.position.set(px, wallMidY, pz);
          pierMesh.rotation.y = yaw;
          pierMesh.castShadow = true;
          pierMesh.receiveShadow = true;
          jrGuardGroup.add(pierMesh);

          const jrPierColDesc = rapier.ColliderDesc.cuboid(1.0, wallH * 0.5, 1.1)
            .setTranslation(px, wallMidY, pz)
            .setRotation({ x: 0, y: Math.sin(yaw * 0.5), z: 0, w: Math.cos(yaw * 0.5) })
            .setFriction(0.6)
            .setRestitution(0.08);
          this.host.registerCollider(
            world.createCollider(jrPierColDesc, this.host.worldOriginStaticBody),
            true,
          );
        }
      }
    }

    this.host.group.add(jrGuardGroup);
    this.host.group.add(viaductGroup);
  }

  /**
   * 渋谷実写ストリートビュー袖看板・大型屋外電子ビジョン・ビルボード群の構築
   * How:
   * - Google マップ / ストリートビューで明治通り・スクランブル交差点・国道246号沿道に見られる
   *   突き出し袖看板（カラオケ館、マツモトキヨシ、コンビニ、カフェ等）および屋外大型LEDビジョン群を
   *   実写テクスチャマテリアルで配置し、夜間発光アニメーションと連動させる。
   */
  private buildShibuyaStreetViewSignsAndBillboards(
    _world: RAPIER.World,
    _rapier: typeof RAPIER,
  ): void {
    // 明治通り・スクランブル交差点上空の単独浮遊板（meijiBladeSigns / crossingBillboards）を廃止し、
    // 建物外壁一体型サイン（shibuya_stream.glb）と歩道接地型の道路標識のみを残す。
    const signsGroup = new THREE.Group();
    signsGroup.name = "ShibuyaStreetViewSignsGroup";
    signsGroup.userData.isRoadInfra = true;
    this.host.group.add(signsGroup);
  }

  /**
   * 渋谷ハチ公前広場インフラ（忠犬ハチ公像・石畳舗装・植栽・ベンチ・照明灯・JR駅前キャノピー）を構築する
   * How: スクランブル交差点南東の真位置（`(-984.4, terrainY + 0.023, 324.6)`）へ広場とハチ公像を配置し、
   * 交差点北西（QFRONT・センター街側）へ向けて正対（`rotation.y = -2.35`）させる。
   * Why not `plazaColDesc`: 渋谷エリア全体が連続 `ShibuyaTerrainMesh` trimesh で接地されているため、
   * 旧平地矩形コライダーを残すと傾斜地で車両跳ね上がりの原因となる。
   */
  public buildHachikoPlazaInfrastructure(
    world: RAPIER.World,
    rapier: typeof RAPIER,
    groundBody: RAPIER.RigidBody,
  ): void {
    const hachikoX = -984.4;
    const hachikoZ = 324.6;
    const hachikoBaseY = sampleShibuyaTerrainY(hachikoX, hachikoZ) + 0.023;
    const localTerrainDelta = (lx: number, lz: number): number =>
      sampleShibuyaTerrainY(hachikoX + lx, hachikoZ + lz) + 0.023 - hachikoBaseY;

    const plazaGroup = new THREE.Group();
    plazaGroup.name = "ShibuyaHachikoPlazaInfrastructure";
    plazaGroup.userData.isRoadInfrastructure = true;
    plazaGroup.position.set(hachikoX, hachikoBaseY, hachikoZ);

    // 1. ハチ公前広場 石畳・タイル舗装（PuddleMaterial、青みなしの中立ウォーム御影石）
    const plazaWidth = 36;
    const plazaDepth = 34;
    const plazaCenterOffsetZ = 8; // z ∈ [315.6, 349.6]: スクランブル車道南端とJR高架西端の間の駅北西広場
    const plazaGeo = new THREE.PlaneGeometry(plazaWidth, plazaDepth, 12, 12);
    plazaGeo.rotateX(-Math.PI / 2);
    const plazaPosAttr = plazaGeo.getAttribute("position");
    if (plazaPosAttr) {
      for (let i = 0; i < plazaPosAttr.count; i++) {
        const vx = plazaPosAttr.getX(i);
        const vz = plazaPosAttr.getZ(i) + plazaCenterOffsetZ;
        plazaPosAttr.setY(i, localTerrainDelta(vx, vz));
      }
      plazaPosAttr.needsUpdate = true;
      plazaGeo.computeVertexNormals();
    }

    const plazaMat = new PuddleMaterial({
      baseColor: 0x8f8d87,
      baseRoughness: 0.72,
      baseMetalness: 0.05,
      puddleThreshold: 0.42,
    });
    this.host.puddleMaterials.push(plazaMat);
    const plazaMesh = new THREE.Mesh(plazaGeo, plazaMat);
    plazaMesh.name = "HachikoPlazaPavement";
    plazaMesh.userData.isRoadInfrastructure = true;
    plazaMesh.position.set(0, 0, plazaCenterOffsetZ);
    plazaMesh.receiveShadow = true;
    plazaGroup.add(plazaMesh);

    // 2. 忠犬ハチ公像（Hachiko Bronze Statue & Monument Pedestal: 広場中心 (0, 0, 0) に配置しスクランブル北西を向く）
    const monumentGroup = new THREE.Group();
    monumentGroup.name = "ShibuyaHachikoStatueMonument";
    monumentGroup.userData.isRoadInfrastructure = true;
    monumentGroup.position.set(0, 0, 0);
    monumentGroup.rotation.y = -2.35;
    this.host.proceduralHachikoStatueGroup = monumentGroup;

    // 御影石の台座（明色白御影石ベース＋傾斜接地用 -1.5m スカート＋銘板）
    const pedestalMat = new THREE.MeshStandardMaterial({
      color: 0xe7e5e4,
      emissive: new THREE.Color(0xd6d3d1),
      emissiveIntensity: this.host.getIsNightActive() ? 0.36 : 0.24,
      roughness: 0.48,
      metalness: 0.04,
    });
    this.host.shibuyaStreamEmissiveEntries.push({
      material: pedestalMat,
      dayIntensity: 0.24,
      nightIntensity: 0.36,
    });
    this.host.applyArchitecture3DTexture(pedestalMat, "white_granite");

    const skirtGeo = new THREE.BoxGeometry(1.54, 1.5, 1.74);
    const skirtMesh = new THREE.Mesh(skirtGeo, pedestalMat);
    skirtMesh.name = "HachikoStatuePlinthSkirt";
    skirtMesh.position.set(0, -0.75, 0);
    skirtMesh.receiveShadow = true;
    monumentGroup.add(skirtMesh);

    const plinthGeo = new THREE.BoxGeometry(1.5, 0.22, 1.7);
    const plinthMesh = new THREE.Mesh(plinthGeo, pedestalMat);
    plinthMesh.name = "HachikoStatuePlinth";
    plinthMesh.position.set(0, 0.11, 0);
    plinthMesh.castShadow = true;
    plinthMesh.receiveShadow = true;
    monumentGroup.add(plinthMesh);

    const pedestalGeo = new THREE.BoxGeometry(1.2, 1.0, 1.4);
    const pedestalMesh = new THREE.Mesh(pedestalGeo, pedestalMat);
    pedestalMesh.name = "HachikoStatuePedestal";
    pedestalMesh.position.set(0, 0.65, 0);
    pedestalMesh.castShadow = true;
    pedestalMesh.receiveShadow = true;
    monumentGroup.add(pedestalMesh);

    // 台座銘板（Bronze Memorial Plaque）
    const plaqueMat = new THREE.MeshStandardMaterial({
      color: 0xd4a359,
      emissive: new THREE.Color(0x5c3d16),
      emissiveIntensity: this.host.getIsNightActive() ? 0.42 : 0.26,
      roughness: 0.3,
      metalness: 0.55,
    });
    this.host.shibuyaStreamEmissiveEntries.push({
      material: plaqueMat,
      dayIntensity: 0.26,
      nightIntensity: 0.42,
    });
    const plaqueGeo = new THREE.PlaneGeometry(0.55, 0.35);
    const plaqueMesh = new THREE.Mesh(plaqueGeo, plaqueMat);
    plaqueMesh.name = "HachikoMemorialPlaque";
    plaqueMesh.position.set(0, 0.68, 0.71);
    monumentGroup.add(plaqueMesh);

    // ブロンズハチ公像（温かみのある日中反射パティーナブロンズ）
    const bronzeMat = new THREE.MeshStandardMaterial({
      color: 0xb08455,
      emissive: new THREE.Color(0x5c4023),
      emissiveIntensity: this.host.getIsNightActive() ? 0.45 : 0.28,
      roughness: 0.3,
      metalness: 0.45,
    });
    this.host.shibuyaStreamEmissiveEntries.push({
      material: bronzeMat,
      dayIntensity: 0.28,
      nightIntensity: 0.45,
    });
    const bodyGeo = new THREE.BoxGeometry(0.48, 0.44, 0.76);
    const bodyMesh = new THREE.Mesh(bodyGeo, bronzeMat);
    bodyMesh.name = "HachikoBronzeBody";
    bodyMesh.position.set(0, 1.32, -0.05);
    bodyMesh.rotation.x = -0.12;
    bodyMesh.castShadow = true;
    monumentGroup.add(bodyMesh);

    const headGeo = new THREE.BoxGeometry(0.32, 0.32, 0.36);
    const headMesh = new THREE.Mesh(headGeo, bronzeMat);
    headMesh.name = "HachikoBronzeHead";
    headMesh.position.set(0, 1.62, 0.32);
    headMesh.castShadow = true;
    monumentGroup.add(headMesh);

    const earGeo = new THREE.ConeGeometry(0.08, 0.18, 4);
    const rightEar = new THREE.Mesh(earGeo, bronzeMat);
    rightEar.position.set(0.12, 1.82, 0.28);
    rightEar.rotation.z = -0.25;
    monumentGroup.add(rightEar);
    const leftEar = new THREE.Mesh(earGeo, bronzeMat);
    leftEar.position.set(-0.12, 1.8, 0.28);
    leftEar.rotation.z = 0.55;
    monumentGroup.add(leftEar);

    const tailGeo = new THREE.CylinderGeometry(0.06, 0.05, 0.4, 6);
    const tailMesh = new THREE.Mesh(tailGeo, bronzeMat);
    tailMesh.position.set(0, 1.5, -0.42);
    tailMesh.rotation.x = -0.65;
    monumentGroup.add(tailMesh);

    const legGeo = new THREE.CylinderGeometry(0.08, 0.09, 0.45, 6);
    for (const [lx, lz] of [
      [0.16, 0.25],
      [-0.16, 0.25],
      [0.18, -0.28],
      [-0.18, -0.28],
    ]) {
      const legMesh = new THREE.Mesh(legGeo, bronzeMat);
      legMesh.position.set(lx, 1.25, lz);
      monumentGroup.add(legMesh);
    }
    plazaGroup.add(monumentGroup);

    // 忠犬ハチ公像＆御影石台座の物理コライダー（GLBロード時は shibuya_stream.glb の実体 Trimesh へシームレス切替）
    const hachikoYaw = -2.35;
    const hachikoColDesc = rapier.ColliderDesc.cuboid(0.76, 1.0, 0.86)
      .setTranslation(hachikoX, hachikoBaseY + 1.0, hachikoZ)
      .setRotation({ x: 0, y: Math.sin(hachikoYaw * 0.5), z: 0, w: Math.cos(hachikoYaw * 0.5) })
      .setFriction(0.6)
      .setRestitution(0.08);
    const hachikoCol = world.createCollider(hachikoColDesc, this.host.worldOriginStaticBody);
    this.host.registerCollider(hachikoCol, true);
    this.host.proceduralGlbOverlappingColliders.push(hachikoCol);

    // 3. シンボル広場植栽（Raised Planters & Blender street_tree.glb イチョウ樹木へ統一）
    const planterMat = new THREE.MeshStandardMaterial({
      color: 0x57534e,
      roughness: 0.8,
      metalness: 0.08,
    });
    const planterPositions = [
      { x: 6.5, z: 10.0 },
      { x: -10.5, z: 14.0 },
      { x: 9.5, z: 18.0 },
    ];
    for (let i = 0; i < planterPositions.length; i++) {
      const p = planterPositions[i];
      const baseDeltaY = localTerrainDelta(p.x, p.z);
      const planterBox = new THREE.Mesh(new THREE.BoxGeometry(4.2, 0.8, 4.2), planterMat);
      planterBox.name = `HachikoPlanter_${i}`;
      planterBox.position.set(p.x, baseDeltaY + 0.1, p.z);
      planterBox.receiveShadow = true;
      plazaGroup.add(planterBox);

      const planterColDesc = rapier.ColliderDesc.cuboid(2.1, 0.4, 2.1)
        .setTranslation(hachikoX + p.x, hachikoBaseY + baseDeltaY + 0.1, hachikoZ + p.z)
        .setFriction(0.65)
        .setRestitution(0.06);
      this.host.registerCollider(
        world.createCollider(planterColDesc, this.host.worldOriginStaticBody),
        true,
      );

      // Why use createGinkgoTree instead of DodecahedronGeometry sphere:
      // ロリポップ状の簡易球体木を廃止し、渋谷全域と同一の Blender GLB 街路樹へ統一するため。
      this.host.createGinkgoTree(
        hachikoX + p.x,
        hachikoZ + p.z,
        900 + i,
        world,
        rapier,
        groundBody,
      );
    }

    // 4. 広場ベンチ（Plaza Park Benches）
    const benchWoodMat = new THREE.MeshStandardMaterial({ color: 0x78350f, roughness: 0.65 });
    const benchLegMat = new THREE.MeshStandardMaterial({
      color: 0x27272a,
      roughness: 0.4,
      metalness: 0.8,
    });
    const benchPositions = [
      { x: -4.5, z: 7.0, rotY: 0.2 },
      { x: 4.5, z: 14.5, rotY: Math.PI / 2 },
      { x: -6.0, z: 12.0, rotY: 0.5 },
    ];
    for (let i = 0; i < benchPositions.length; i++) {
      const b = benchPositions[i];
      const benchDeltaY = localTerrainDelta(b.x, b.z);
      const benchGroup = new THREE.Group();
      benchGroup.name = `HachikoBench_${i}`;
      benchGroup.position.set(b.x, benchDeltaY, b.z);
      benchGroup.rotation.y = b.rotY;

      const seat = new THREE.Mesh(new THREE.BoxGeometry(2.0, 0.08, 0.5), benchWoodMat);
      seat.position.set(0, 0.45, 0);
      seat.castShadow = true;
      benchGroup.add(seat);

      for (const lx of [-0.85, 0.85]) {
        const leg = new THREE.Mesh(new THREE.BoxGeometry(0.08, 0.45, 0.46), benchLegMat);
        leg.position.set(lx, 0.225, 0);
        benchGroup.add(leg);
      }
      plazaGroup.add(benchGroup);

      const benchColDesc = rapier.ColliderDesc.cuboid(1.0, 0.25, 0.25)
        .setTranslation(hachikoX + b.x, hachikoBaseY + benchDeltaY + 0.25, hachikoZ + b.z)
        .setRotation({ x: 0, y: Math.sin(b.rotY * 0.5), z: 0, w: Math.cos(b.rotY * 0.5) })
        .setFriction(0.55)
        .setRestitution(0.1);
      this.host.registerCollider(
        world.createCollider(benchColDesc, this.host.worldOriginStaticBody),
        true,
      );
    }

    // 5. 広場LED照明灯（Plaza Warm LED Lampposts）
    const lampPoleMat = new THREE.MeshStandardMaterial({
      color: 0x383a3e,
      roughness: 0.35,
      metalness: 0.85,
    });
    const lampLightMat = new THREE.MeshStandardMaterial({
      color: 0xffedd5,
      emissive: new THREE.Color(0xffedd5),
      emissiveIntensity: this.host.getIsNightActive() ? 2.2 : 0.2,
      roughness: 0.2,
    });
    this.host.shibuyaStreamEmissiveEntries.push({
      material: lampLightMat,
      dayIntensity: 0.2,
      nightIntensity: 2.2,
    });
    for (const [lx, lz] of [
      [-12.0, 4.0],
      [12.0, 12.0],
      [-12.0, 20.0],
    ]) {
      const baseDeltaY = localTerrainDelta(lx, lz);
      const pole = new THREE.Mesh(new THREE.CylinderGeometry(0.1, 0.14, 5.0, 8), lampPoleMat);
      pole.position.set(lx, baseDeltaY + 2.5, lz);
      pole.castShadow = true;
      plazaGroup.add(pole);

      const lampHead = new THREE.Mesh(new THREE.SphereGeometry(0.35, 12, 12), lampLightMat);
      lampHead.name = "HachikoPlazaLamp";
      lampHead.position.set(lx, baseDeltaY + 5.0, lz);
      plazaGroup.add(lampHead);

      const lampColDesc = this.host
        .createCylinderDesc(rapier, 2.5, 0.16)
        .setTranslation(hachikoX + lx, hachikoBaseY + baseDeltaY + 2.5, hachikoZ + lz)
        .setFriction(0.45)
        .setRestitution(0.12);
      this.host.registerCollider(
        world.createCollider(lampColDesc, this.host.worldOriginStaticBody),
        true,
      );
    }

    // 6. JR渋谷駅 ハチ公改札口キャノピー（Station Entrance Canopy: 広場東端のJR側へ接地）
    const canopyMat = new THREE.MeshStandardMaterial({
      color: 0x36383c,
      roughness: 0.32,
      metalness: 0.6,
    });
    const canopyDeltaY = localTerrainDelta(13.0, 12.0);
    const canopyMesh = new THREE.Mesh(new THREE.BoxGeometry(10.0, 0.4, 5.0), canopyMat);
    canopyMesh.name = "ShibuyaStationHachikoEntranceCanopy";
    canopyMesh.position.set(13.0, canopyDeltaY + 4.2, 12.0);
    canopyMesh.castShadow = true;
    plazaGroup.add(canopyMesh);

    for (const [cx, cz] of [
      [8.5, 10.0],
      [8.5, 14.0],
      [17.5, 10.0],
      [17.5, 14.0],
    ]) {
      const colDeltaY = localTerrainDelta(cx, cz);
      const pillar = new THREE.Mesh(new THREE.CylinderGeometry(0.18, 0.18, 4.6, 8), lampPoleMat);
      pillar.position.set(cx, colDeltaY + 2.1, cz);
      pillar.castShadow = true;
      plazaGroup.add(pillar);

      const canopyPillarColDesc = this.host
        .createCylinderDesc(rapier, 2.3, 0.2)
        .setTranslation(hachikoX + cx, hachikoBaseY + colDeltaY + 2.1, hachikoZ + cz)
        .setFriction(0.5)
        .setRestitution(0.1);
      this.host.registerCollider(
        world.createCollider(canopyPillarColDesc, this.host.worldOriginStaticBody),
        true,
      );
    }

    // 7. 渋谷駅前バスターミナル バス停シェルター（ハチ公口側 & 東口側）
    const busShelterHachiko = this.createShibuyaBusShelter(
      -972.5,
      318.0,
      0.28,
      "ShibuyaBusTerminalShelter_Hachiko",
      "渋谷駅ハチ公口 / Shibuya Sta. Hachiko",
      "渋05  渋11  渋21  渋34  都01",
      world,
      rapier,
      groundBody,
    );
    this.host.group.add(busShelterHachiko);

    const busShelterEastExit = this.createShibuyaBusShelter(
      -750.0,
      398.0,
      -2.55,
      "ShibuyaBusTerminalShelter_EastExit",
      "渋谷駅東口 / Shibuya Sta. East",
      "都01  都06  田87  学03",
      world,
      rapier,
      groundBody,
    );
    this.host.group.add(busShelterEastExit);

    this.host.group.add(plazaGroup);
  }

  /**
   * 渋谷駅前バスターミナル向けの近代的ガラス庇バス停シェルター＋路線案内ライトボックス＋ベンチ＋丸型標柱を生成する。
   */
  private createShibuyaBusShelter(
    x: number,
    z: number,
    rotY: number,
    name: string,
    stationLabel: string,
    routesText: string,
    world: RAPIER.World,
    rapier: typeof RAPIER,
    _groundBody: RAPIER.RigidBody,
  ): THREE.Group {
    const shelterGroup = new THREE.Group();
    shelterGroup.name = name;
    shelterGroup.userData.isRoadInfrastructure = true;
    const baseY = sampleShibuyaTerrainY(x, z);
    shelterGroup.position.set(x, baseY, z);
    shelterGroup.rotation.y = rotY;

    const frameMat = new THREE.MeshStandardMaterial({
      color: 0x2d3238,
      roughness: 0.36,
      metalness: 0.72,
    });
    const glassMat = new THREE.MeshStandardMaterial({
      color: 0xc8dff0,
      roughness: 0.14,
      metalness: 0.15,
      transparent: true,
      opacity: 0.45,
      side: THREE.DoubleSide,
    });
    const benchWoodMat = new THREE.MeshStandardMaterial({
      color: 0x7c4a26,
      roughness: 0.64,
      metalness: 0.04,
    });

    // 支持柱（背面2本 + 接地スカート -0.6m）
    const postGeo = new THREE.BoxGeometry(0.11, 3.15, 0.11);
    for (const px of [-1.75, 1.15]) {
      const post = new THREE.Mesh(postGeo, frameMat);
      post.position.set(px, 0.975, -0.62);
      post.castShadow = true;
      shelterGroup.add(post);
    }

    // 片持ちガラス屋根庇＆スチール外枠
    const roofFrame = new THREE.Mesh(new THREE.BoxGeometry(4.2, 0.1, 1.85), frameMat);
    roofFrame.position.set(0, 2.58, 0.08);
    roofFrame.castShadow = true;
    shelterGroup.add(roofFrame);

    const roofGlass = new THREE.Mesh(new THREE.BoxGeometry(3.96, 0.06, 1.62), glassMat);
    roofGlass.position.set(0, 2.6, 0.08);
    shelterGroup.add(roofGlass);

    // 背面防風ガラスパネル
    const backGlass = new THREE.Mesh(new THREE.BoxGeometry(2.86, 1.95, 0.05), glassMat);
    backGlass.position.set(-0.3, 1.32, -0.62);
    shelterGroup.add(backGlass);

    // 路線時刻表ライトボックス（右袖）
    const boardHousing = new THREE.Mesh(new THREE.BoxGeometry(1.05, 2.15, 0.18), frameMat);
    boardHousing.position.set(1.5, 1.42, -0.58);
    boardHousing.castShadow = true;
    shelterGroup.add(boardHousing);

    const boardTex = this.createBusShelterBoardTexture(stationLabel, routesText);
    const boardFaceMat = new THREE.MeshStandardMaterial({
      color: boardTex ? 0xffffff : 0xe2e8f0,
      map: boardTex ?? undefined,
      emissive: new THREE.Color(boardTex ? 0xffffff : 0xf1f5f9),
      emissiveMap: boardTex ?? undefined,
      emissiveIntensity: this.host.getIsNightActive() ? 0.95 : 0.25,
      roughness: 0.25,
      metalness: 0.08,
    });
    this.host.shibuyaStreamEmissiveEntries.push({
      material: boardFaceMat,
      dayIntensity: 0.25,
      nightIntensity: 0.95,
    });
    const boardFace = new THREE.Mesh(new THREE.PlaneGeometry(0.92, 1.85), boardFaceMat);
    boardFace.position.set(1.5, 1.42, -0.485);
    shelterGroup.add(boardFace);

    // 待合木製スラットベンチ
    const benchSeat = new THREE.Mesh(new THREE.BoxGeometry(1.9, 0.07, 0.44), benchWoodMat);
    benchSeat.position.set(-0.35, 0.46, -0.25);
    benchSeat.castShadow = true;
    shelterGroup.add(benchSeat);
    for (const bx of [-1.05, 0.35]) {
      const leg = new THREE.Mesh(new THREE.BoxGeometry(0.08, 0.46, 0.4), frameMat);
      leg.position.set(bx, 0.23, -0.25);
      shelterGroup.add(leg);
    }

    // 丸型バス停ポール（東端前面）
    const poleMesh = new THREE.Mesh(new THREE.CylinderGeometry(0.045, 0.055, 2.55, 8), frameMat);
    poleMesh.position.set(2.22, 1.25, 0.22);
    poleMesh.castShadow = true;
    shelterGroup.add(poleMesh);

    const discMat = new THREE.MeshStandardMaterial({
      color: 0x16a34a,
      emissive: new THREE.Color(0x064e3b),
      emissiveIntensity: this.host.getIsNightActive() ? 0.5 : 0.12,
      roughness: 0.3,
    });
    const signDisc = new THREE.Mesh(new THREE.CylinderGeometry(0.24, 0.24, 0.06, 16), discMat);
    signDisc.rotation.x = Math.PI / 2;
    signDisc.position.set(2.22, 2.25, 0.22);
    shelterGroup.add(signDisc);

    // 物理コライダー（車道外歩道上のシェルター占有域のみ、isObstacle=true で車輪レイキャスト誤接地を防止）
    const shelterColDesc = rapier.ColliderDesc.cuboid(2.05, 1.32, 0.8)
      .setTranslation(x, baseY + 1.32, z)
      .setRotation({ x: 0, y: Math.sin(rotY / 2), z: 0, w: Math.cos(rotY / 2) })
      .setFriction(0.6)
      .setRestitution(0.05);
    this.host.registerCollider(
      world.createCollider(shelterColDesc, this.host.worldOriginStaticBody),
      true,
    );

    return shelterGroup;
  }

  private createBusShelterBoardTexture(
    stationLabel: string,
    routesText: string,
  ): THREE.CanvasTexture | null {
    if (typeof document === "undefined") {
      return null;
    }
    const canvas = document.createElement("canvas");
    canvas.width = 256;
    canvas.height = 512;
    const ctx = canvas.getContext("2d");
    if (!ctx) {
      return null;
    }
    ctx.fillStyle = "#f8fafc";
    ctx.fillRect(0, 0, canvas.width, canvas.height);
    ctx.fillStyle = "#15803d";
    ctx.fillRect(0, 0, canvas.width, 82);
    ctx.fillStyle = "#ffffff";
    ctx.font = "bold 20px sans-serif";
    ctx.textAlign = "center";
    ctx.fillText("TOEI / TOKYU BUS", canvas.width / 2, 34);
    ctx.font = "bold 16px sans-serif";
    ctx.fillText(stationLabel, canvas.width / 2, 64, canvas.width - 20);

    ctx.fillStyle = "#0f172a";
    ctx.font = "bold 22px sans-serif";
    ctx.fillText(routesText, canvas.width / 2, 130, canvas.width - 24);
    ctx.fillStyle = "#334155";
    ctx.fillRect(18, 152, canvas.width - 36, 4);
    ctx.font = "15px sans-serif";
    ctx.textAlign = "left";
    for (let row = 0; row < 10; row++) {
      const y = 186 + row * 28;
      ctx.fillStyle = row % 2 === 0 ? "#e2e8f0" : "#f1f5f9";
      ctx.fillRect(18, y - 18, canvas.width - 36, 24);
      ctx.fillStyle = "#1e293b";
      ctx.fillText(`${7 + row} | 04  18  32  46  58`, 26, y);
    }
    const tex = new THREE.CanvasTexture(canvas);
    tex.colorSpace = THREE.SRGBColorSpace;
    tex.anisotropy = 4;
    return tex;
  }

  /**
   * 渋谷センター街（バスケットボール通り）インフラ
   * How: スクランブル交差点北西（`(-1024, 249)` 〜 宇田川町交番 `(-1155, 128)` 〜 東急本店前 `(-1325, 151.3)`）に、
   * 象徴的な入口アーチ看板「SHIBUYA CENTER-GAI バスケットボール通り」、地形追従インターロッキング舗装、
   * ストリートフラッグ、沿道商業テナントビル群（地形接地 + `-3.0m` スカート）を配置する。
   */
  public buildShibuyaCenterGaiInfrastructure(
    world: RAPIER.World,
    rapier: typeof RAPIER,
    _groundBody: RAPIER.RigidBody,
  ): void {
    const centerGaiGroup = new THREE.Group();
    centerGaiGroup.name = "ShibuyaCenterGaiInfrastructure";
    centerGaiGroup.userData.isRoadInfrastructure = true;

    const corridors = getOpenDataCurvedRoadCorridors();
    const centerGaiCorridor = corridors.find(
      (corridor) => corridor.id === "nav-road-shibuya-center-gai",
    );
    const centerGaiPoints: ReadonlyArray<{ x: number; z: number }> = centerGaiCorridor?.points ?? [
      { x: -1024, z: 249 },
      { x: -1065, z: 212 },
      { x: -1110, z: 168 },
      { x: -1155, z: 128 },
      { x: -1240, z: 138 },
      { x: -1325, z: 151.3 },
    ];
    const centerGaiSpline = new THREE.CatmullRomCurve3(
      centerGaiPoints.map((pt) => new THREE.Vector3(pt.x, 0, pt.z)),
      false,
      "centripetal",
      0.5,
    );
    const streetLength = centerGaiSpline.getLength();
    const archU = 0.08;
    const archCenter = centerGaiSpline.getPointAt(archU);
    const archTangent = centerGaiSpline.getTangentAt(archU).normalize();
    const streetAngle = Math.atan2(archTangent.x, archTangent.z);
    const archBaseY = sampleShibuyaTerrainY(archCenter.x, archCenter.z);
    const pavementHalfWidth = 3.25;

    const totalSamples = Math.max(48, Math.ceil(streetLength / 2.5));
    const sampledFrames: Array<{
      pos: THREE.Vector3;
      normal: THREE.Vector3;
      arcLen: number;
    }> = [];
    let accArc = 0;
    for (let si = 0; si <= totalSamples; si++) {
      const u = si / totalSamples;
      const pos = centerGaiSpline.getPointAt(u);
      const tan = centerGaiSpline.getTangentAt(u).normalize();
      const normal = new THREE.Vector3(tan.z, 0, -tan.x).normalize();
      if (si > 0) {
        accArc += pos.distanceTo(sampledFrames[si - 1].pos);
      }
      sampledFrames.push({ pos, normal, arcLen: accArc });
    }

    const sampledTotalLen = sampledFrames[sampledFrames.length - 1]?.arcLen ?? streetLength;
    const kobanJunction = { x: -1155, z: 128, radius: 13.0 };
    const ribbonRuns: Array<typeof sampledFrames> = [];
    let currentRun: typeof sampledFrames = [];
    for (const frame of sampledFrames) {
      const distToKoban = Math.hypot(frame.pos.x - kobanJunction.x, frame.pos.z - kobanJunction.z);
      const isTrimmedEndpoint = frame.arcLen > sampledTotalLen - 14.0;
      const isInsideJunction = isTrimmedEndpoint || distToKoban < kobanJunction.radius;
      if (isInsideJunction) {
        if (currentRun.length >= 2) {
          ribbonRuns.push(currentRun);
        }
        currentRun = [];
        continue;
      }
      currentRun.push(frame);
    }
    if (currentRun.length >= 2) {
      ribbonRuns.push(currentRun);
    }

    const totalVertices = ribbonRuns.reduce((sum, run) => sum + run.length * 2, 0);
    const ribbonPositions = new Float32Array(totalVertices * 3);
    const ribbonNormals = new Float32Array(totalVertices * 3);
    const ribbonUvs = new Float32Array(totalVertices * 2);
    const ribbonIndices: number[] = [];

    let vertexCursor = 0;
    for (const run of ribbonRuns) {
      const runBaseVertex = vertexCursor;
      for (let ri = 0; ri < run.length; ri++) {
        const frame = run[ri];
        const leftX = frame.pos.x - frame.normal.x * pavementHalfWidth;
        const leftZ = frame.pos.z - frame.normal.z * pavementHalfWidth;
        const rightX = frame.pos.x + frame.normal.x * pavementHalfWidth;
        const rightZ = frame.pos.z + frame.normal.z * pavementHalfWidth;
        const leftY = sampleShibuyaTerrainY(leftX, leftZ);
        const rightY = sampleShibuyaTerrainY(rightX, rightZ);

        const pBase = vertexCursor * 3;
        ribbonPositions[pBase] = leftX;
        ribbonPositions[pBase + 1] = leftY;
        ribbonPositions[pBase + 2] = leftZ;
        ribbonPositions[pBase + 3] = rightX;
        ribbonPositions[pBase + 4] = rightY;
        ribbonPositions[pBase + 5] = rightZ;

        ribbonNormals[pBase] = 0;
        ribbonNormals[pBase + 1] = 1;
        ribbonNormals[pBase + 2] = 0;
        ribbonNormals[pBase + 3] = 0;
        ribbonNormals[pBase + 4] = 1;
        ribbonNormals[pBase + 5] = 0;

        const uvBase = vertexCursor * 2;
        const vCoord = frame.arcLen / 4.5;
        ribbonUvs[uvBase] = 0;
        ribbonUvs[uvBase + 1] = vCoord;
        ribbonUvs[uvBase + 2] = 2;
        ribbonUvs[uvBase + 3] = vCoord;

        if (ri < run.length - 1) {
          const a = runBaseVertex + ri * 2;
          const b = a + 1;
          const c = a + 2;
          const d = a + 3;
          ribbonIndices.push(a, c, b, c, d, b);
        }
        vertexCursor += 2;
      }
    }

    const pavementGeo = new THREE.BufferGeometry();
    pavementGeo.setAttribute("position", new THREE.BufferAttribute(ribbonPositions, 3));
    pavementGeo.setAttribute("normal", new THREE.BufferAttribute(ribbonNormals, 3));
    pavementGeo.setAttribute("uv", new THREE.BufferAttribute(ribbonUvs, 2));
    pavementGeo.setIndex(ribbonIndices);
    pavementGeo.computeVertexNormals();
    const pavementMat = new PuddleMaterial({
      baseColor: 0x78350f,
      baseRoughness: 0.68,
      baseMetalness: 0.06,
      puddleThreshold: 0.38,
    });
    this.host.puddleMaterials.push(pavementMat);

    const pavementMesh = new THREE.Mesh(pavementGeo, pavementMat);
    pavementMesh.name = "CenterGaiPedestrianPavement";
    pavementMesh.userData.isRoadInfrastructure = true;
    pavementMesh.position.set(0, 0.025, 0);
    pavementMesh.receiveShadow = true;
    centerGaiGroup.add(pavementMesh);

    // 2. 渋谷センター街 入口アーチ看板（Center Gai Main Entrance Arch）
    const archGroup = new THREE.Group();
    archGroup.name = "CenterGaiEntranceArchSign";
    archGroup.userData.isRoadInfrastructure = true;
    archGroup.position.set(archCenter.x, archBaseY, archCenter.z);
    archGroup.rotation.y = streetAngle;
    this.host.proceduralCenterGaiArchGroup = archGroup;

    const archSteelMat = new THREE.MeshStandardMaterial({
      color: 0x8c8a84,
      roughness: 0.38,
      metalness: 0.45,
    });

    const halfSpan = 5.4;
    for (const side of [-1, 1]) {
      const colX = side * halfSpan;
      const cosA = Math.cos(streetAngle);
      const sinA = Math.sin(streetAngle);
      const worldColX = archCenter.x + colX * cosA;
      const worldColZ = archCenter.z - colX * sinA;
      const colDeltaY = sampleShibuyaTerrainY(worldColX, worldColZ) - archBaseY;

      const colMesh = new THREE.Mesh(new THREE.CylinderGeometry(0.24, 0.28, 7.8, 12), archSteelMat);
      colMesh.position.set(colX, colDeltaY + 3.9, 0);
      colMesh.castShadow = true;
      archGroup.add(colMesh);

      const baseMesh = new THREE.Mesh(new THREE.BoxGeometry(0.85, 0.8, 0.85), archSteelMat);
      baseMesh.position.set(colX, colDeltaY + 0.2, 0);
      baseMesh.castShadow = true;
      archGroup.add(baseMesh);

      const isColliderSafe = this.isPointClearOfRoadCorridors(
        worldColX,
        worldColZ,
        0.35,
        corridors,
      );
      if (isColliderSafe) {
        const pillarCol = world.createCollider(
          this.host
            .createCylinderDesc(rapier, 3.9, 0.3)
            .setTranslation(worldColX, archBaseY + colDeltaY + 3.9, worldColZ),
          this.host.worldOriginStaticBody,
        );
        this.host.registerCollider(pillarCol, true);
        this.host.proceduralGlbOverlappingColliders.push(pillarCol);
      }
    }

    const crossBeam = new THREE.Mesh(
      new THREE.BoxGeometry(halfSpan * 2 + 0.6, 0.55, 0.55),
      archSteelMat,
    );
    crossBeam.position.set(0, 7.4, 0);
    crossBeam.castShadow = true;
    archGroup.add(crossBeam);

    const procArchTex = this.createCenterGaiArchCanvasTexture(true);
    const hasProcArchTex = procArchTex !== null;
    const signBoardMat = new THREE.MeshStandardMaterial({
      color: hasProcArchTex ? 0xffffff : 0x1e3a8a,
      map: procArchTex ?? undefined,
      emissive: new THREE.Color(hasProcArchTex ? 0xffffff : 0x38bdf8),
      emissiveMap: procArchTex ?? undefined,
      emissiveIntensity: this.host.getIsNightActive() ? 0.85 : 0.25,
      roughness: 0.24,
      metalness: 0.1,
    });
    this.host.shibuyaStreamEmissiveEntries.push({
      material: signBoardMat,
      dayIntensity: 0.25,
      nightIntensity: 0.85,
    });
    const signBoardMesh = new THREE.Mesh(new THREE.BoxGeometry(6.8, 1.35, 0.38), signBoardMat);
    signBoardMesh.name = "CenterGaiMainSignPanel";
    signBoardMesh.position.set(0, 6.7, 0);
    signBoardMesh.castShadow = true;
    archGroup.add(signBoardMesh);

    const signCrownMat = new THREE.MeshStandardMaterial({
      color: 0x3b82f6,
      emissive: new THREE.Color(0x2563eb),
      emissiveIntensity: this.host.getIsNightActive() ? 1.05 : 0.25,
      roughness: 0.22,
    });
    this.host.shibuyaStreamEmissiveEntries.push({
      material: signCrownMat,
      dayIntensity: 0.25,
      nightIntensity: 1.05,
    });
    const signCrownMesh = new THREE.Mesh(new THREE.BoxGeometry(7.4, 0.25, 0.48), signCrownMat);
    signCrownMesh.position.set(0, 7.45, 0);
    archGroup.add(signCrownMesh);

    centerGaiGroup.add(archGroup);

    // 3. センター街ストリートフラッグ・バナー（Center Gai Street Banners）
    const procBannerTex = this.createCenterGaiBannerCanvasTexture(true);
    const hasProcBannerTex = procBannerTex !== null;
    const bannerMat = new THREE.MeshStandardMaterial({
      color: hasProcBannerTex ? 0xffffff : 0x2563eb,
      map: procBannerTex ?? undefined,
      emissive: new THREE.Color(hasProcBannerTex ? 0xffffff : 0x1d4ed8),
      emissiveMap: procBannerTex ?? undefined,
      emissiveIntensity: this.host.getIsNightActive() ? 0.65 : 0.18,
      roughness: 0.55,
      side: THREE.DoubleSide,
    });
    this.host.shibuyaStreamEmissiveEntries.push({
      material: bannerMat,
      dayIntensity: 0.18,
      nightIntensity: 0.65,
    });
    const bannerDistances = [20.0, 48.0, 76.0, 108.0, 145.0];
    const bannerLateralOffset = 5.4;
    for (let bi = 0; bi < bannerDistances.length; bi++) {
      const u = Math.min(0.98, bannerDistances[bi] / streetLength);
      const pt = centerGaiSpline.getPointAt(u);
      const tan = centerGaiSpline.getTangentAt(u).normalize();
      const segAngle = Math.atan2(tan.x, tan.z);
      const cosA = Math.cos(segAngle);
      const sinA = Math.sin(segAngle);

      for (const side of [-1, 1]) {
        const poleX = pt.x + side * bannerLateralOffset * cosA;
        const poleZ = pt.z - side * bannerLateralOffset * sinA;
        const poleGroundY = sampleShibuyaTerrainY(poleX, poleZ);

        const pole = new THREE.Mesh(new THREE.CylinderGeometry(0.08, 0.1, 4.8, 8), archSteelMat);
        pole.position.set(poleX, poleGroundY + 2.4, poleZ);
        centerGaiGroup.add(pole);

        const bannerMesh = new THREE.Mesh(new THREE.PlaneGeometry(0.75, 1.8), bannerMat);
        bannerMesh.name = `CenterGaiStreetBanner_${bi}_${side}`;
        bannerMesh.position.set(poleX, poleGroundY + 3.6, poleZ);
        bannerMesh.rotation.y = segAngle + (side > 0 ? 0 : Math.PI);
        centerGaiGroup.add(bannerMesh);

        if (this.isPointClearOfRoadCorridors(poleX, poleZ, 0.25, corridors)) {
          const bannerPoleCol = this.host
            .createCylinderDesc(rapier, 2.4, 0.12)
            .setTranslation(poleX, poleGroundY + 2.4, poleZ)
            .setFriction(0.45)
            .setRestitution(0.12);
          this.host.registerCollider(
            world.createCollider(bannerPoleCol, this.host.worldOriginStaticBody),
            true,
          );
        }
      }
    }

    // 4. センター街 沿道商業テナントビル群（全道路車道から >= 9m 離隔、地形標高 + -3m スカート接地）
    const commTex = shibuyaTextureManager.getTexture("commercialFacade");
    const storefrontFacadeTex = shibuyaTextureManager.getTexture("plateauLod2Storefront");

    const buildingMat1 = new THREE.MeshStandardMaterial({
      map: commTex,
      emissiveMap: commTex,
      emissive: new THREE.Color(0xffffff),
      emissiveIntensity: this.host.getIsNightActive() ? 1.45 : 0.25,
      roughness: 0.35,
      metalness: 0.2,
    });
    const buildingMat2 = new THREE.MeshStandardMaterial({
      map: storefrontFacadeTex,
      emissiveMap: storefrontFacadeTex,
      emissive: new THREE.Color(0xfff4db),
      emissiveIntensity: this.host.getIsNightActive() ? 1.35 : 0.22,
      roughness: 0.36,
      metalness: 0.18,
    });
    this.host.shibuyaStreamEmissiveEntries.push(
      { material: buildingMat1, dayIntensity: 0.25, nightIntensity: 1.45 },
      { material: buildingMat2, dayIntensity: 0.22, nightIntensity: 1.35 },
    );
    this.host.applyArchitecture3DTexture(buildingMat1, "retail_storefront");
    this.host.applyArchitecture3DTexture(buildingMat2, "retail_storefront");

    const roofMat = shibuyaTextureManager.createPlateauLod2RoofMaterial(
      this.host.getIsNightActive(),
    );
    this.host.shibuyaStreamEmissiveEntries.push({
      material: roofMat,
      dayIntensity: 0.02,
      nightIntensity: 0.08,
    });

    const buildingConfigs: Array<{
      w: number;
      d: number;
      h: number;
      mat: THREE.MeshStandardMaterial;
      name: string;
      center: { x: number; z: number; rotY: number };
    }> = [
      {
        w: 9.0,
        d: 10.5,
        h: 28.0,
        mat: buildingMat1,
        name: "CenterGaiCommercialBuilding_North_1",
        center: { x: -1050.8, z: 205.6, rotY: -2.32 },
      },
      {
        w: 10.0,
        d: 11.0,
        h: 36.0,
        mat: buildingMat2,
        name: "CenterGaiCommercialBuilding_North_2",
        center: { x: -1083.1, z: 173.9, rotY: -2.35 },
      },
      {
        w: 11.0,
        d: 11.5,
        h: 32.0,
        mat: buildingMat1,
        name: "CenterGaiCommercialBuilding_North_3",
        center: { x: -1196.2, z: 113.8, rotY: -1.39 },
      },
      {
        w: 10.0,
        d: 11.0,
        h: 26.0,
        mat: buildingMat2,
        name: "CenterGaiCommercialBuilding_South_1",
        center: { x: -1070.5, z: 226.7, rotY: -2.32 },
      },
      {
        w: 10.5,
        d: 11.0,
        h: 34.0,
        mat: buildingMat1,
        name: "CenterGaiCommercialBuilding_South_2",
        center: { x: -1103.7, z: 194.7, rotY: -2.35 },
      },
      {
        w: 11.5,
        d: 11.5,
        h: 30.0,
        mat: buildingMat2,
        name: "CenterGaiCommercialBuilding_South_3",
        center: { x: -1246.4, z: 154.3, rotY: -1.43 },
      },
    ];

    const skirtDepth = 3.0;
    for (const bConf of buildingConfigs) {
      const bCenterX = bConf.center.x;
      const bCenterZ = bConf.center.z;
      const bRotY = bConf.center.rotY;
      const bTerrainY = sampleShibuyaTerrainY(bCenterX, bCenterZ);
      const totalH = bConf.h + skirtDepth;
      const bMidY = bTerrainY - skirtDepth + totalH * 0.5;

      const boxGeo = new THREE.BoxGeometry(bConf.w, totalH, bConf.d);
      const uvAttr = boxGeo.getAttribute("uv");
      if (uvAttr) {
        const verticalRepeats = Math.max(1, Math.round(totalH / 14.0));
        for (let vi = 0; vi < uvAttr.count; vi++) {
          if (vi < 8 || vi >= 16) {
            uvAttr.setY(vi, uvAttr.getY(vi) * verticalRepeats);
          }
        }
        uvAttr.needsUpdate = true;
      }

      const bMesh = new THREE.Mesh(boxGeo, [
        bConf.mat,
        bConf.mat,
        roofMat,
        roofMat,
        bConf.mat,
        bConf.mat,
      ]);
      bMesh.name = bConf.name;
      bMesh.position.set(bCenterX, bMidY, bCenterZ);
      bMesh.rotation.y = bRotY;
      bMesh.castShadow = true;
      bMesh.receiveShadow = true;
      centerGaiGroup.add(bMesh);

      const bColDesc = rapier.ColliderDesc.cuboid(bConf.w / 2, totalH / 2, bConf.d / 2)
        .setTranslation(bCenterX, bMidY, bCenterZ)
        .setRotation({ x: 0, y: Math.sin(bRotY / 2), z: 0, w: Math.cos(bRotY / 2) })
        .setFriction(0.65)
        .setRestitution(0.01);
      this.host.registerCollider(
        world.createCollider(bColDesc, this.host.worldOriginStaticBody),
        true,
      );

      this.attachStreetFacingAwningAndSign({
        parent: centerGaiGroup,
        offsetX: bCenterX,
        offsetZ: bCenterZ,
        worldX: bCenterX,
        worldZ: bCenterZ,
        terrainY: bTerrainY,
        w: bConf.w,
        d: bConf.d,
        h: bConf.h,
        rotY: bRotY,
        streetPts: centerGaiSpline.getPoints(80),
        index: buildingConfigs.indexOf(bConf),
        awningNamePrefix: "CenterGaiStoreAwning",
        sodeNamePrefix: "CenterGaiSodeKanban",
      });
    }

    this.host.group.add(centerGaiGroup);
  }

  /**
   * 公園通り（北北西）・道玄坂（南西）・宮益坂（東北東）沿道の商業街区舗装と沿道ビル群を構築する。
   * How: 1:1 非反転 WGS84 実座標（公園通り `z = 11..181`、道玄坂 `x = -1220..-1404`、
   * 宮益坂 `x = -764..-476`）に沿って全道路車道から安全離隔を保って配置し、地形追従舗装と `-3.0m` スカートで傾斜接地する。
   */
  public buildShibuyaStreetscapeFillInfrastructure(
    world: RAPIER.World,
    rapier: typeof RAPIER,
    _groundBody: RAPIER.RigidBody,
  ): void {
    const commTex = shibuyaTextureManager.getTexture("commercialFacade");
    const storefrontTex = shibuyaTextureManager.getTexture("plateauLod2Storefront");
    const facadeTex = shibuyaTextureManager.getTexture("plateauLod2Facade");
    const roofMat = shibuyaTextureManager.createPlateauLod2RoofMaterial(
      this.host.getIsNightActive(),
    );
    const plazaMat = new THREE.MeshStandardMaterial({
      color: 0x9c9a92,
      roughness: 0.76,
      metalness: 0.04,
    });
    this.host.applyArchitecture3DTexture(plazaMat, "white_granite");
    this.host.shibuyaStreamEmissiveEntries.push({
      material: roofMat,
      dayIntensity: 0.02,
      nightIntensity: 0.08,
    });

    const createTiledWallMat = (
      baseTex: THREE.Texture,
      w: number,
      h: number,
      emissiveHex: number,
    ): THREE.MeshStandardMaterial => {
      const cloned = baseTex.clone();
      cloned.needsUpdate = true;
      cloned.repeat.set(Math.max(1, Math.round(w / 14)), Math.max(1, Math.round(h / 14)));
      const mat = new THREE.MeshStandardMaterial({
        map: cloned,
        emissiveMap: cloned,
        emissive: new THREE.Color(emissiveHex),
        emissiveIntensity: this.host.getIsNightActive() ? 1.2 : 0.16,
        roughness: 0.36,
        metalness: 0.18,
      });
      this.host.shibuyaStreamEmissiveEntries.push({
        material: mat,
        dayIntensity: 0.16,
        nightIntensity: 1.2,
      });
      this.host.applyArchitecture3DTexture(mat, "retail_storefront");
      return mat;
    };

    const districtSpecs: Array<{
      groupName: string;
      anchor: { x: number; z: number };
      aprons: Array<{ x: number; z: number; w: number; d: number; rotY: number }>;
      buildings: Array<{
        name: string;
        x: number;
        z: number;
        w: number;
        d: number;
        h: number;
        rotY: number;
        style: "commercial" | "storefront" | "facade";
      }>;
    }> = [
      {
        groupName: "ShibuyaKoenDoriStreetscapeGroup",
        anchor: { x: -990, z: 105 },
        aprons: [
          { x: -963.5, z: 162.0, w: 18.0, d: 48.0, rotY: 2.94 },
          { x: -1012.0, z: 54.0, w: 18.0, d: 92.0, rotY: 2.6 },
          { x: -1003.0, z: 181.0, w: 18.0, d: 24.0, rotY: 3.01 },
          { x: -1028.0, z: 104.0, w: 18.0, d: 20.0, rotY: 2.67 },
        ],
        buildings: [
          {
            name: "KoenEast_MaruiSouth",
            x: -962.0,
            z: 176.0,
            w: 13.0,
            d: 18.0,
            h: 34.0,
            rotY: 3.01,
            style: "commercial",
          },
          {
            name: "KoenEast_MaruiNorth",
            x: -965.0,
            z: 148.0,
            w: 13.0,
            d: 16.0,
            h: 38.0,
            rotY: 2.85,
            style: "facade",
          },
          {
            name: "KoenEast_ModiSouth",
            x: -991.0,
            z: 88.0,
            w: 13.0,
            d: 18.0,
            h: 34.0,
            rotY: 2.67,
            style: "storefront",
          },
          {
            name: "KoenEast_ModiNorth",
            x: -1039.0,
            z: 11.0,
            w: 13.0,
            d: 20.0,
            h: 42.0,
            rotY: 2.53,
            style: "commercial",
          },
          {
            name: "KoenWest_SeibuB",
            x: -1003.0,
            z: 181.0,
            w: 14.0,
            d: 18.0,
            h: 34.0,
            rotY: 3.01,
            style: "facade",
          },
          {
            name: "KoenWest_SeibuA",
            x: -1028.0,
            z: 104.0,
            w: 14.0,
            d: 14.0,
            h: 30.0,
            rotY: 2.67,
            style: "storefront",
          },
        ],
      },
      {
        groupName: "ShibuyaDogenzakaStreetscapeGroup",
        anchor: { x: -1300, z: 410 },
        aprons: [
          { x: -1234.0, z: 356.0, w: 20.0, d: 44.0, rotY: 0.9 },
          { x: -1318.0, z: 460.0, w: 20.0, d: 86.0, rotY: 0.62 },
          { x: -1274.0, z: 339.0, w: 18.0, d: 72.0, rotY: 0.87 },
          { x: -1382.0, z: 474.0, w: 20.0, d: 88.0, rotY: 0.5 },
        ],
        buildings: [
          {
            name: "DogenzakaSouth_CornerBlock",
            x: -1220.0,
            z: 344.0,
            w: 15.0,
            d: 12.0,
            h: 26.0,
            rotY: 0.96,
            style: "storefront",
          },
          {
            name: "DogenzakaSouth_EastCommercial",
            x: -1248.0,
            z: 368.0,
            w: 16.0,
            d: 12.0,
            h: 26.0,
            rotY: 0.86,
            style: "commercial",
          },
          {
            name: "DogenzakaSouth_UniqloBlock",
            x: -1278.0,
            z: 395.0,
            w: 15.0,
            d: 12.0,
            h: 30.0,
            rotY: 0.78,
            style: "storefront",
          },
          {
            name: "DogenzakaSouth_UpperCommercial",
            x: -1366.0,
            z: 534.0,
            w: 15.0,
            d: 12.0,
            h: 28.0,
            rotY: 0.46,
            style: "commercial",
          },
          {
            name: "DogenzakaNorth_109West1",
            x: -1242.0,
            z: 312.0,
            w: 14.0,
            d: 10.0,
            h: 24.0,
            rotY: 0.96,
            style: "storefront",
          },
          {
            name: "DogenzakaNorth_109West2",
            x: -1307.0,
            z: 366.0,
            w: 15.0,
            d: 11.0,
            h: 28.0,
            rotY: 0.78,
            style: "commercial",
          },
          {
            name: "DogenzakaSouth_MidTower",
            x: -1360.0,
            z: 434.0,
            w: 15.0,
            d: 11.0,
            h: 34.0,
            rotY: 0.54,
            style: "facade",
          },
          {
            name: "DogenzakaNorth_UpperWest",
            x: -1404.0,
            z: 514.0,
            w: 16.0,
            d: 11.0,
            h: 26.0,
            rotY: 0.46,
            style: "facade",
          },
        ],
      },
      {
        groupName: "ShibuyaMiyamasuzakaStreetscapeGroup",
        anchor: { x: -640, z: 220 },
        aprons: [
          { x: -760.0, z: 260.0, w: 26.0, d: 16.0, rotY: -1.73 },
          { x: -600.0, z: 234.0, w: 120.0, d: 16.0, rotY: -1.74 },
          { x: -645.0, z: 194.0, w: 130.0, d: 16.0, rotY: -1.73 },
        ],
        buildings: [
          {
            name: "MiyamasuSouth_WestBlock",
            x: -760.0,
            z: 260.0,
            w: 22.0,
            d: 13.0,
            h: 36.0,
            rotY: -1.73,
            style: "facade",
          },
          {
            name: "MiyamasuSouth_PostOfficeBlock",
            x: -655.0,
            z: 242.0,
            w: 24.0,
            d: 13.0,
            h: 34.0,
            rotY: -1.74,
            style: "storefront",
          },
          {
            name: "MiyamasuSouth_MidTower",
            x: -598.0,
            z: 232.0,
            w: 24.0,
            d: 13.0,
            h: 38.0,
            rotY: -1.74,
            style: "commercial",
          },
          {
            name: "MiyamasuSouth_EastTower",
            x: -554.0,
            z: 225.0,
            w: 16.0,
            d: 13.0,
            h: 42.0,
            rotY: -1.71,
            style: "facade",
          },
          {
            name: "MiyamasuNorth_WestBlock",
            x: -764.0,
            z: 212.0,
            w: 22.0,
            d: 13.0,
            h: 34.0,
            rotY: -1.73,
            style: "storefront",
          },
          {
            name: "MiyamasuNorth_MidBlock",
            x: -660.0,
            z: 198.0,
            w: 20.0,
            d: 12.0,
            h: 38.0,
            rotY: -1.74,
            style: "facade",
          },
          {
            name: "MiyamasuNorth_UpperBlock",
            x: -554.0,
            z: 178.0,
            w: 22.0,
            d: 13.0,
            h: 36.0,
            rotY: -1.71,
            style: "commercial",
          },
          {
            name: "MiyamasuNorth_AoyamaGate",
            x: -476.0,
            z: 136.0,
            w: 22.0,
            d: 13.0,
            h: 44.0,
            rotY: -2.24,
            style: "facade",
          },
        ],
      },
      {
        groupName: "ShibuyaKonnozakaStreetscapeGroup",
        anchor: { x: -585, z: 310 },
        aprons: [
          { x: -610.0, z: 314.0, w: 18.0, d: 92.0, rotY: 2.52 },
          { x: -555.0, z: 318.0, w: 18.0, d: 92.0, rotY: 2.52 },
        ],
        buildings: [
          {
            name: "KonnozakaNorth_1",
            x: -651.0,
            z: 358.0,
            w: 13.0,
            d: 20.0,
            h: 34.0,
            rotY: 2.34,
            style: "storefront",
          },
          {
            name: "KonnozakaNorth_2",
            x: -610.1,
            z: 312.6,
            w: 13.0,
            d: 20.0,
            h: 38.0,
            rotY: 2.53,
            style: "commercial",
          },
          {
            name: "KonnozakaNorth_3",
            x: -572.0,
            z: 256.1,
            w: 13.0,
            d: 20.0,
            h: 36.0,
            rotY: 2.55,
            style: "facade",
          },
          {
            name: "KonnozakaSouth_1",
            x: -577.0,
            z: 352.0,
            w: 13.0,
            d: 20.0,
            h: 32.0,
            rotY: 2.5,
            style: "storefront",
          },
          {
            name: "KonnozakaSouth_2",
            x: -530.7,
            z: 284.0,
            w: 13.0,
            d: 20.0,
            h: 40.0,
            rotY: 2.55,
            style: "commercial",
          },
        ],
      },
      {
        groupName: "ShibuyaBunkamuraStreetscapeGroup",
        anchor: { x: -1300, z: 165 },
        aprons: [
          { x: -1260.0, z: 206.0, w: 18.0, d: 96.0, rotY: -2.06 },
          { x: -1360.0, z: 112.0, w: 18.0, d: 96.0, rotY: -2.18 },
        ],
        buildings: [
          {
            name: "BunkamuraSouth_1",
            x: -1220.4,
            z: 223.6,
            w: 13.0,
            d: 18.0,
            h: 28.0,
            rotY: -2.03,
            style: "commercial",
          },
          {
            name: "BunkamuraSouth_2",
            x: -1297.9,
            z: 187.7,
            w: 13.0,
            d: 18.0,
            h: 32.0,
            rotY: -2.07,
            style: "storefront",
          },
          {
            name: "BunkamuraSouth_3",
            x: -1370.9,
            z: 140.1,
            w: 13.0,
            d: 18.0,
            h: 30.0,
            rotY: -2.21,
            style: "facade",
          },
          {
            name: "BunkamuraNorth_1",
            x: -1188.1,
            z: 201.9,
            w: 13.0,
            d: 18.0,
            h: 28.0,
            rotY: -2.33,
            style: "storefront",
          },
          {
            name: "BunkamuraNorth_2",
            x: -1343.5,
            z: 115.4,
            w: 13.0,
            d: 18.0,
            h: 34.0,
            rotY: -2.22,
            style: "commercial",
          },
          {
            name: "BunkamuraNorth_3",
            x: -1399.2,
            z: 80.2,
            w: 13.0,
            d: 18.0,
            h: 26.0,
            rotY: -2.09,
            style: "storefront",
          },
        ],
      },
    ];

    const corridorIdByGroupName: Record<string, string> = {
      ShibuyaKoenDoriStreetscapeGroup: "nav-road-shibuya-koen-dori",
      ShibuyaDogenzakaStreetscapeGroup: "nav-road-shibuya-dogenzaka",
      ShibuyaMiyamasuzakaStreetscapeGroup: "nav-road-shibuya-miyamasuzaka",
      ShibuyaKonnozakaStreetscapeGroup: "nav-road-route246",
      ShibuyaBunkamuraStreetscapeGroup: "nav-road-shibuya-bunkamura-dori",
    };
    const allCorridors = getOpenDataCurvedRoadCorridors();
    const streetPtsByGroupName = new Map<string, Array<{ x: number; z: number }>>();
    for (const [groupName, cid] of Object.entries(corridorIdByGroupName)) {
      const cor = allCorridors.find((c) => c.id === cid);
      if (cor) {
        const curve = new THREE.CatmullRomCurve3(
          cor.points.map((pt) => new THREE.Vector3(pt.x, 0, pt.z)),
          false,
          "catmullrom",
          0.35,
        );
        streetPtsByGroupName.set(
          groupName,
          curve.getPoints(80).map((v) => ({ x: v.x, z: v.z })),
        );
      }
    }

    const skirtDepth = 3.0;
    let retailAttachIdx = 0;
    for (const district of districtSpecs) {
      const distGroup = new THREE.Group();
      distGroup.name = district.groupName;
      distGroup.position.set(district.anchor.x, 0, district.anchor.z);
      distGroup.userData.isLargeStructure = true;
      distGroup.userData.maxLodDrawDistance = 750;

      for (const ap of district.aprons) {
        const apGeo = new THREE.PlaneGeometry(ap.w, ap.d, 6, 4);
        apGeo.rotateX(-Math.PI / 2);
        const cosR = Math.cos(ap.rotY);
        const sinR = Math.sin(ap.rotY);
        const apPos = apGeo.getAttribute("position");
        if (apPos) {
          for (let vi = 0; vi < apPos.count; vi++) {
            const lx = apPos.getX(vi);
            const lz = apPos.getZ(vi);
            const wx = ap.x + lx * cosR + lz * sinR;
            const wz = ap.z - lx * sinR + lz * cosR;
            apPos.setY(vi, sampleShibuyaTerrainY(wx, wz) + 0.015);
          }
          apPos.needsUpdate = true;
          apGeo.computeVertexNormals();
        }
        const apMesh = new THREE.Mesh(apGeo, plazaMat);
        apMesh.position.set(ap.x - district.anchor.x, 0, ap.z - district.anchor.z);
        apMesh.rotation.y = ap.rotY;
        apMesh.receiveShadow = true;
        distGroup.add(apMesh);
      }

      const streetPts = streetPtsByGroupName.get(district.groupName) ?? [];
      for (const b of district.buildings) {
        const terrainY = sampleShibuyaTerrainY(b.x, b.z);
        const totalH = b.h + skirtDepth;
        const midY = terrainY - skirtDepth + totalH * 0.5;
        const texChoice =
          b.style === "commercial" ? commTex : b.style === "storefront" ? storefrontTex : facadeTex;
        const wallMatX = createTiledWallMat(texChoice, b.d, totalH, 0xfff8e7);
        const wallMatZ = createTiledWallMat(texChoice, b.w, totalH, 0xfff8e7);
        const boxGeo = new THREE.BoxGeometry(b.w, totalH, b.d);
        const bMesh = new THREE.Mesh(boxGeo, [
          wallMatX,
          wallMatX,
          roofMat,
          roofMat,
          wallMatZ,
          wallMatZ,
        ]);
        bMesh.name = b.name;
        bMesh.position.set(b.x - district.anchor.x, midY, b.z - district.anchor.z);
        bMesh.rotation.y = b.rotY;
        bMesh.castShadow = true;
        bMesh.receiveShadow = true;
        distGroup.add(bMesh);

        const bColDesc = rapier.ColliderDesc.cuboid(b.w / 2, totalH / 2, b.d / 2)
          .setTranslation(b.x, midY, b.z)
          .setRotation({ x: 0, y: Math.sin(b.rotY / 2), z: 0, w: Math.cos(b.rotY / 2) })
          .setFriction(0.65)
          .setRestitution(0.01);
        this.host.registerCollider(
          world.createCollider(bColDesc, this.host.worldOriginStaticBody),
          true,
        );

        const isRetailBuilding = b.style === "commercial" || b.style === "storefront";
        if (isRetailBuilding && streetPts.length > 0) {
          this.attachStreetFacingAwningAndSign({
            parent: distGroup,
            offsetX: b.x - district.anchor.x,
            offsetZ: b.z - district.anchor.z,
            worldX: b.x,
            worldZ: b.z,
            terrainY,
            w: b.w,
            d: b.d,
            h: b.h,
            rotY: b.rotY,
            streetPts,
            index: retailAttachIdx++,
            awningNamePrefix: "ShibuyaStorefrontAwning",
            sodeNamePrefix: "ShibuyaSodeKanban",
          });
        }
      }

      this.host.group.add(distGroup);
    }
  }

  private sodeKanbanMatCache: THREE.MeshStandardMaterial[] | null = null;
  private storeAwningMatCache: THREE.MeshStandardMaterial[] | null = null;

  /**
   * 商業・店舗ビルの道路側前面壁を自動判定し、1F 庇（地上 3.45m）と縦型袖看板（地上 7.6〜11.3m）を付与する。
   */
  private attachStreetFacingAwningAndSign(params: {
    parent: THREE.Group;
    offsetX: number;
    offsetZ: number;
    worldX: number;
    worldZ: number;
    terrainY: number;
    w: number;
    d: number;
    h: number;
    rotY: number;
    streetPts: Array<{ x: number; z: number }>;
    index: number;
    awningNamePrefix: string;
    sodeNamePrefix: string;
  }): void {
    const {
      parent,
      offsetX,
      offsetZ,
      worldX,
      worldZ,
      terrainY,
      w,
      d,
      h,
      rotY,
      streetPts,
      index,
      awningNamePrefix,
      sodeNamePrefix,
    } = params;
    if (streetPts.length === 0) {
      return;
    }

    const cosR = Math.cos(rotY);
    const sinR = Math.sin(rotY);
    const candidateFaces: Array<{ lx: number; lz: number; span: number; localRotY: number }> = [
      { lx: 0, lz: d * 0.5, span: w, localRotY: 0 },
      { lx: 0, lz: -d * 0.5, span: w, localRotY: Math.PI },
      { lx: w * 0.5, lz: 0, span: d, localRotY: Math.PI * 0.5 },
      { lx: -w * 0.5, lz: 0, span: d, localRotY: -Math.PI * 0.5 },
    ];

    let bestFace = candidateFaces[0];
    let bestFaceOffsetX = 0;
    let bestFaceOffsetZ = 0;
    let minStreetDistSq = Infinity;
    for (const face of candidateFaces) {
      const rx = face.lx * cosR + face.lz * sinR;
      const rz = -face.lx * sinR + face.lz * cosR;
      const fx = worldX + rx;
      const fz = worldZ + rz;
      for (const pt of streetPts) {
        const dSq = (fx - pt.x) ** 2 + (fz - pt.z) ** 2;
        if (dSq < minStreetDistSq) {
          minStreetDistSq = dSq;
          bestFace = face;
          bestFaceOffsetX = rx;
          bestFaceOffsetZ = rz;
        }
      }
    }

    if (!this.storeAwningMatCache) {
      this.storeAwningMatCache = [0x9a3412, 0x1e3a5f, 0x3f3f46, 0x166534, 0x78716c].map(
        (hex) =>
          new THREE.MeshStandardMaterial({
            color: hex,
            roughness: 0.72,
            metalness: 0.08,
          }),
      );
    }
    if (!this.sodeKanbanMatCache) {
      const presets: Array<[string, string, string]> = [
        ["珈琲 CAFE", "ROASTERY", "#1f2937"],
        ["居酒屋", "DINING", "#991b1b"],
        ["薬局", "DRUG", "#0f766e"],
        ["書店", "BOOKS", "#1e3a8a"],
        ["洋品", "FASHION", "#4c1d95"],
        ["パン", "BAKERY", "#9a3412"],
      ];
      this.sodeKanbanMatCache = presets.map(([ja, en, bg]) => {
        const tex = this.createShibuyaSodeKanbanTexture(ja, en, bg);
        const dayInt = 0.2;
        const nightInt = 1.05;
        const mat = new THREE.MeshStandardMaterial({
          color: tex ? 0xffffff : bg,
          map: tex ?? undefined,
          emissive: new THREE.Color(tex ? 0xffffff : bg),
          emissiveMap: tex ?? undefined,
          emissiveIntensity: this.host.getIsNightActive() ? nightInt : dayInt,
          roughness: 0.34,
          metalness: 0.14,
        });
        this.host.shibuyaStreamEmissiveEntries.push({
          material: mat,
          dayIntensity: dayInt,
          nightIntensity: nightInt,
        });
        return mat;
      });
    }

    const bracketMat = new THREE.MeshStandardMaterial({
      color: 0x27272a,
      roughness: 0.45,
      metalness: 0.7,
    });
    const awningMat = this.storeAwningMatCache[index % this.storeAwningMatCache.length];
    const sodeSignMat = this.sodeKanbanMatCache[index % this.sodeKanbanMatCache.length];
    const faceWorldRotY = rotY + bestFace.localRotY;

    const awningW = Math.max(3.6, Math.min(11.0, bestFace.span * 0.72));
    const attachGroup = new THREE.Group();
    attachGroup.name = `${awningNamePrefix}_Group_${index}`;
    attachGroup.position.set(offsetX + bestFaceOffsetX, terrainY, offsetZ + bestFaceOffsetZ);
    attachGroup.rotation.y = faceWorldRotY;

    const awningSlant = new THREE.Mesh(new THREE.BoxGeometry(awningW, 0.14, 0.76), awningMat);
    awningSlant.name = `${awningNamePrefix}_${index}`;
    awningSlant.position.set(0, 3.45, 0.38);
    awningSlant.rotation.x = 0.24;
    awningSlant.castShadow = true;
    attachGroup.add(awningSlant);

    const awningValance = new THREE.Mesh(new THREE.BoxGeometry(awningW, 0.22, 0.05), awningMat);
    awningValance.name = `${awningNamePrefix}_Valance_${index}`;
    awningValance.position.set(0, 3.28, 0.74);
    attachGroup.add(awningValance);

    const sodeSideSign = index % 2 === 0 ? 1 : -1;
    const sodeX = sodeSideSign * Math.min(bestFace.span * 0.34, awningW * 0.48);
    const sodeY = Math.min(h - 2.4, 7.6 + (index % 3) * 1.85);
    for (const dy of [-1.25, 1.25]) {
      const arm = new THREE.Mesh(new THREE.BoxGeometry(0.1, 0.1, 0.3), bracketMat);
      arm.position.set(sodeX, sodeY + dy, 0.15);
      attachGroup.add(arm);
    }

    const sodeBlade = new THREE.Mesh(new THREE.BoxGeometry(0.18, 3.5, 0.78), [
      sodeSignMat,
      sodeSignMat,
      bracketMat,
      bracketMat,
      bracketMat,
      bracketMat,
    ]);
    sodeBlade.name = `${sodeNamePrefix}_${index}`;
    sodeBlade.position.set(sodeX, sodeY, 0.56);
    sodeBlade.castShadow = true;
    attachGroup.add(sodeBlade);

    parent.add(attachGroup);
  }

  private createShibuyaSodeKanbanTexture(
    labelJa: string,
    labelEn: string,
    accentHex: string,
  ): THREE.CanvasTexture | null {
    if (typeof document === "undefined") {
      return null;
    }
    const canvas = document.createElement("canvas");
    canvas.width = 128;
    canvas.height = 512;
    const ctx = canvas.getContext("2d");
    if (!ctx) {
      return null;
    }
    ctx.fillStyle = accentHex;
    ctx.fillRect(0, 0, canvas.width, canvas.height);
    ctx.strokeStyle = "#f8fafc";
    ctx.lineWidth = 6;
    ctx.strokeRect(8, 8, canvas.width - 16, canvas.height - 16);

    ctx.fillStyle = "#ffffff";
    ctx.textAlign = "center";
    ctx.font = "bold 46px sans-serif";
    const chars = Array.from(labelJa);
    const startY = 82;
    const stepY = Math.min(62, Math.floor(290 / Math.max(1, chars.length)));
    for (let i = 0; i < chars.length; i++) {
      ctx.fillText(chars[i], canvas.width / 2, startY + i * stepY);
    }

    ctx.fillStyle = "#fde68a";
    ctx.font = "bold 20px sans-serif";
    ctx.fillText(labelEn, canvas.width / 2, canvas.height - 42, canvas.width - 20);

    const tex = new THREE.CanvasTexture(canvas);
    tex.colorSpace = THREE.SRGBColorSpace;
    tex.anisotropy = 4;
    return tex;
  }

  private jrGuardTextureCache = new Map<string, THREE.CanvasTexture>();

  private createJrGuardZebraTexture(): THREE.CanvasTexture | null {
    const isDocUndefined = typeof document === "undefined";
    if (isDocUndefined) {
      return null;
    }
    const cached = this.jrGuardTextureCache.get("zebra");
    const hasCached = Boolean(cached);
    if (hasCached) {
      return cached!;
    }
    const canvas = document.createElement("canvas");
    canvas.width = 512;
    canvas.height = 64;
    const ctx = canvas.getContext("2d");
    const hasCtx = Boolean(ctx);
    if (!hasCtx) {
      return null;
    }
    // 黄色と黒の斜め45度警戒縞
    ctx!.fillStyle = "#facc15";
    ctx!.fillRect(0, 0, canvas.width, canvas.height);
    ctx!.fillStyle = "#18181b";
    const stripeWidth = 32;
    for (let x = -canvas.height; x < canvas.width + canvas.height; x += stripeWidth * 2) {
      ctx!.beginPath();
      ctx!.moveTo(x, 0);
      ctx!.lineTo(x + stripeWidth, 0);
      ctx!.lineTo(x + stripeWidth - canvas.height, canvas.height);
      ctx!.lineTo(x - canvas.height, canvas.height);
      ctx!.closePath();
      ctx!.fill();
    }
    const tex = new THREE.CanvasTexture(canvas);
    tex.colorSpace = THREE.SRGBColorSpace;
    tex.wrapS = THREE.RepeatWrapping;
    tex.wrapT = THREE.ClampToEdgeWrapping;
    tex.repeat.set(4, 1);
    this.jrGuardTextureCache.set("zebra", tex);
    return tex;
  }

  private createJrGuardStationSignTexture(): THREE.CanvasTexture | null {
    const isDocUndefined = typeof document === "undefined";
    if (isDocUndefined) {
      return null;
    }
    const cached = this.jrGuardTextureCache.get("stationSign");
    if (cached) {
      return cached;
    }
    const canvas = document.createElement("canvas");
    canvas.width = 768;
    canvas.height = 160;
    const ctx = canvas.getContext("2d");
    if (!ctx) {
      return null;
    }
    // JR東日本カラー基調（山手線ウグイス＋白帯＋紺文字）
    ctx.fillStyle = "#166534";
    ctx.fillRect(0, 0, canvas.width, canvas.height);
    ctx.fillStyle = "#84cc16";
    ctx.fillRect(0, 128, canvas.width, 32);
    ctx.strokeStyle = "#ffffff";
    ctx.lineWidth = 6;
    ctx.strokeRect(10, 10, canvas.width - 20, canvas.height - 20);
    ctx.fillStyle = "#ffffff";
    ctx.textAlign = "center";
    ctx.textBaseline = "middle";
    ctx.font = 'bold 48px "Hiragino Sans", "Yu Gothic", sans-serif';
    ctx.fillText("JR 渋谷駅  SHIBUYA STA.", canvas.width / 2, 56, canvas.width - 72);
    ctx.fillStyle = "#fef08a";
    ctx.font = 'bold 24px "Hiragino Sans", "Yu Gothic", sans-serif';
    ctx.fillText(
      "山手線・埼京線・湘南新宿ライン   SHIBUYA",
      canvas.width / 2,
      106,
      canvas.width - 72,
    );

    const tex = new THREE.CanvasTexture(canvas);
    tex.colorSpace = THREE.SRGBColorSpace;
    this.jrGuardTextureCache.set("stationSign", tex);
    return tex;
  }

  private createJrGuardClearanceTexture(): THREE.CanvasTexture | null {
    const isDocUndefined = typeof document === "undefined";
    if (isDocUndefined) {
      return null;
    }
    const cached = this.jrGuardTextureCache.get("clearance");
    const hasCached = Boolean(cached);
    if (hasCached) {
      return cached!;
    }
    const canvas = document.createElement("canvas");
    canvas.width = 512;
    canvas.height = 128;
    const ctx = canvas.getContext("2d");
    const hasCtx = Boolean(ctx);
    if (!hasCtx) {
      return null;
    }
    // 白背景 + 赤と黄色の縁取り + 制限高 4.5M / CLEARANCE 4.5m
    ctx!.fillStyle = "#ffffff";
    ctx!.fillRect(0, 0, canvas.width, canvas.height);
    ctx!.strokeStyle = "#dc2626";
    ctx!.lineWidth = 8;
    ctx!.strokeRect(4, 4, canvas.width - 8, canvas.height - 8);
    ctx!.strokeStyle = "#facc15";
    ctx!.lineWidth = 4;
    ctx!.strokeRect(12, 12, canvas.width - 24, canvas.height - 24);

    ctx!.fillStyle = "#18181b";
    ctx!.textAlign = "center";
    ctx!.textBaseline = "middle";
    ctx!.font = 'bold 44px "Hiragino Sans", "Yu Gothic", sans-serif';
    ctx!.fillText("高さ制限 4.5M", canvas.width / 2, 46);
    ctx!.font = 'bold 26px "Hiragino Sans", "Yu Gothic", sans-serif';
    ctx!.fillStyle = "#4b5563";
    ctx!.fillText("CLEARANCE 4.5m", canvas.width / 2, 94);

    const tex = new THREE.CanvasTexture(canvas);
    tex.colorSpace = THREE.SRGBColorSpace;
    this.jrGuardTextureCache.set("clearance", tex);
    return tex;
  }

  private centerGaiTextureCache = new Map<string, THREE.CanvasTexture>();

  public createCenterGaiArchCanvasTexture(flipY: boolean): THREE.CanvasTexture | null {
    if (typeof document === "undefined") {
      return null;
    }
    const cacheKey = `arch:${flipY ? "flip" : "glb"}`;
    const cached = this.centerGaiTextureCache.get(cacheKey);
    if (cached) {
      return cached;
    }

    const canvas = document.createElement("canvas");
    canvas.width = 1024;
    canvas.height = 256;
    const ctx = canvas.getContext("2d");
    if (!ctx) {
      return null;
    }

    // 渋谷センター街アーチ看板: コバルトブルー基調の明るいバックライト照明看板＋くっきりした和英表記
    const bgGrad = ctx.createLinearGradient(0, 0, canvas.width, canvas.height);
    bgGrad.addColorStop(0, "#1d4ed8");
    bgGrad.addColorStop(0.5, "#2563eb");
    bgGrad.addColorStop(1, "#1e40af");
    ctx.fillStyle = bgGrad;
    ctx.fillRect(0, 0, canvas.width, canvas.height);

    ctx.strokeStyle = "#38bdf8";
    ctx.lineWidth = 8;
    ctx.strokeRect(10, 10, canvas.width - 20, canvas.height - 20);

    ctx.strokeStyle = "#f59e0b";
    ctx.lineWidth = 4;
    ctx.strokeRect(22, 22, canvas.width - 44, canvas.height - 44);

    // バスケットボールエンブレム（右側）
    ctx.fillStyle = "#ea580c";
    ctx.beginPath();
    ctx.arc(908, 128, 58, 0, Math.PI * 2);
    ctx.fill();
    ctx.strokeStyle = "#fef3c7";
    ctx.lineWidth = 4;
    ctx.stroke();

    ctx.fillStyle = "#ffffff";
    ctx.textAlign = "center";
    ctx.textBaseline = "middle";
    ctx.font = 'bold 28px "Hiragino Sans", "Yu Gothic", "Noto Sans JP", sans-serif';
    ctx.fillText("CENTER", 908, 114);
    ctx.fillText("GAI", 908, 144);

    // メイン看板テキスト（左〜中央）
    ctx.textAlign = "center";
    ctx.fillStyle = "#ffffff";
    ctx.shadowColor = "rgba(56, 189, 248, 0.7)";
    ctx.shadowBlur = 10;
    ctx.font = 'bold 78px "Hiragino Sans", "Yu Gothic", "Noto Sans JP", sans-serif';
    ctx.fillText("渋谷センター街", 448, 98);

    ctx.shadowBlur = 0;
    ctx.fillStyle = "#fde047";
    ctx.font = 'bold 34px "Hiragino Sans", "Yu Gothic", "Noto Sans JP", sans-serif';
    ctx.fillText("SHIBUYA CENTER-GAI  ・  バスケットボール通り", 448, 184);

    const tex = new THREE.CanvasTexture(canvas);
    tex.flipY = flipY;
    tex.colorSpace = THREE.SRGBColorSpace;
    tex.anisotropy = 8;
    tex.needsUpdate = true;
    this.centerGaiTextureCache.set(cacheKey, tex);
    return tex;
  }

  public createCenterGaiBannerCanvasTexture(flipY: boolean): THREE.CanvasTexture | null {
    if (typeof document === "undefined") {
      return null;
    }
    const cacheKey = `banner:${flipY ? "flip" : "glb"}`;
    const cached = this.centerGaiTextureCache.get(cacheKey);
    if (cached) {
      return cached;
    }

    const canvas = document.createElement("canvas");
    canvas.width = 256;
    canvas.height = 512;
    const ctx = canvas.getContext("2d");
    if (!ctx) {
      return null;
    }

    const grad = ctx.createLinearGradient(0, 0, 0, canvas.height);
    grad.addColorStop(0, "#1d4ed8");
    grad.addColorStop(1, "#0f172a");
    ctx.fillStyle = grad;
    ctx.fillRect(0, 0, canvas.width, canvas.height);

    ctx.fillStyle = "#e11d48";
    ctx.fillRect(0, 0, canvas.width, 64);
    ctx.strokeStyle = "#facc15";
    ctx.lineWidth = 6;
    ctx.strokeRect(8, 8, canvas.width - 16, canvas.height - 16);

    ctx.fillStyle = "#ffffff";
    ctx.textAlign = "center";
    ctx.textBaseline = "middle";
    ctx.font = 'bold 26px "Hiragino Sans", sans-serif';
    ctx.fillText("WELCOME", 128, 34);

    const chars = ["渋", "谷", "セ", "ン", "タ", "ー", "街"];
    ctx.fillStyle = "#fef08a";
    ctx.font = 'bold 50px "Hiragino Sans", "Yu Gothic", "Noto Sans JP", sans-serif';
    for (let i = 0; i < chars.length; i++) {
      ctx.fillText(chars[i], 128, 108 + i * 56);
    }

    const tex = new THREE.CanvasTexture(canvas);
    tex.flipY = flipY;
    tex.colorSpace = THREE.SRGBColorSpace;
    tex.anisotropy = 4;
    tex.needsUpdate = true;
    this.centerGaiTextureCache.set(cacheKey, tex);
    return tex;
  }
}
