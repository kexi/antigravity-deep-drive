import * as THREE from "three";
import type RAPIER from "@dimforge/rapier3d-compat";
import { JapaneseRoadMaterial } from "./japaneseRoadMaterial";
import { PuddleMaterial } from "../shaders/puddleShader";
import { RoadMarkings, computeRoadLaneLayout, type RoadLaneLayout } from "./roadMarkings";
import { RoadProps } from "./roadProps";
import { resolveAdaptiveArmLength, type TrafficSignalController } from "./signals";
import { SidewalkSystem, applyCurb3DTexture } from "./sidewalks";
import {
  buildStationsWithRamps,
  buildStraightRoadFrames,
  computeRoadCrossSection,
  getSideCrossSection,
  type CrosswalkRampZone,
  type RoadCrossSectionSpec,
  type RoadFrame,
} from "./roadCrossSection";
import {
  JAPANESE_ROAD_LAW_SPEC,
  MARKING_Y_LAYERS,
  MarkingGeometryBatcher,
  addChevronZebraZone,
  addDashedRibbon,
  addSolidRibbon,
  buildArbitraryAngleJunctionMarkings,
  buildJunctionTurnGuideArcsMesh,
  buildRoadLaneProfile,
  computeClippedMarkingIntervals,
  evaluateLaneCrossSectionAt,
  extractJunctionConnectionArcs,
  extractRoadLaneGraphEdges,
  interpolateRoadFrame,
  isPointInPolygon2D,
  lookupRoadLaneCatalogEntry,
  resolveDriverLeftToRightArrows,
  resolveJunctionTopology,
  resolveNoLaneChangeSolidLength,
  resolveStopLineWidth,
  type JunctionConnectionArc,
  type JunctionTopology,
  type LaneGraphEdge,
  type RoadLaneProfile,
} from "./lanes";
import type { JapaneseIntersectionConfig, JapaneseRoadSegmentConfig } from "./types";

/**
 * 日本の道路ジェネレーター＆ビルダー
 * 【コア仕様】
 * - ビジュアル：
 *   - アスファルト骨材、クラック（ひび割れ）、補修パッチワーク、マンホール段差によるリアルな「凸凹」
 *   - 車道（JapaneseRoadMaterial）と歩道（PuddleMaterial）の双方に物理ベース水たまり・波紋・平面鏡面反射を適用
 * - 物理コライダー：
 *   - 車道面は完全に「平ら（Flat）」な Rapier コライダーで構成し、
 *     高速走行時のスナッギング（引っかかり）や異常振動を完全に防止
 */
export class JapaneseRoadBuilder {
  private roadMaterials: JapaneseRoadMaterial[] = [];
  private puddleMaterials: PuddleMaterial[] = [];
  private markings: RoadMarkings;
  public readonly props: RoadProps;
  public readonly sidewalks: SidewalkSystem;
  private intersectionAsphaltMaterial: JapaneseRoadMaterial;

  constructor() {
    this.markings = new RoadMarkings();
    this.props = new RoadProps();
    this.sidewalks = new SidewalkSystem();
    this.intersectionAsphaltMaterial = new JapaneseRoadMaterial({
      isIntersection: true,
      isIntersectionPad: true,
    });
    this.roadMaterials.push(this.intersectionAsphaltMaterial);
  }

  private registerPuddleMaterials(materials: ReadonlyArray<PuddleMaterial>): void {
    for (const mat of materials) {
      if (!this.puddleMaterials.includes(mat)) {
        this.puddleMaterials.push(mat);
      }
    }
  }

  public getSidewalkSystem(): SidewalkSystem {
    return this.sidewalks;
  }

  public getIntersectionAsphaltMaterial(): JapaneseRoadMaterial {
    return this.intersectionAsphaltMaterial;
  }

  /**
   * 交差点パッド（アスファルト路面＋4方向横断歩道・交差点内誘導ドット破線・中央右折ガイド標示）を構築する
   */
  public buildIntersectionMarkingGroup(
    widthX: number,
    depthZ: number,
    options: {
      lanesX?: number;
      lanesZ?: number;
      hasCrosswalks?: boolean;
      hasCenterDiamond?: boolean;
      crosswalkN?: boolean;
      crosswalkS?: boolean;
      crosswalkE?: boolean;
      crosswalkW?: boolean;
      hasGuideDots?: boolean;
    } = {},
  ): THREE.Group {
    return this.markings.createIntersectionMarkings(widthX, depthZ, options);
  }

  private drapeObjectOverElevation(
    root: THREE.Object3D,
    originX: number,
    originZ: number,
    sampleY: (x: number, z: number) => number,
    refGroundY: number,
  ): void {
    root.updateMatrixWorld(true);
    const vWorld = new THREE.Vector3();
    const invMat = new THREE.Matrix4();
    root.traverse((obj) => {
      const mesh = obj as THREE.Mesh;
      const isMeshWithGeom = Boolean(mesh.isMesh && mesh.geometry);
      if (!isMeshWithGeom) {
        return;
      }
      mesh.geometry = mesh.geometry.clone();
      const posAttr = mesh.geometry.getAttribute("position");
      if (!posAttr) {
        return;
      }
      mesh.updateMatrixWorld(true);
      invMat.copy(mesh.matrixWorld).invert();
      for (let i = 0; i < posAttr.count; i++) {
        vWorld.fromBufferAttribute(posAttr, i).applyMatrix4(mesh.matrixWorld);
        const targetGroundY = sampleY(originX + vWorld.x, originZ + vWorld.z);
        vWorld.y += targetGroundY - refGroundY;
        vWorld.applyMatrix4(invMat);
        posAttr.setXYZ(i, vWorld.x, vWorld.y, vWorld.z);
      }
      posAttr.needsUpdate = true;
      mesh.geometry.computeVertexNormals();
    });
  }

  /**
   * 渋谷スクランブル交差点の対角線X字型スクランブル横断歩道（斜め横断歩道）を構築する
   */
  public buildScrambleDiagonalCrosswalks(
    padSize = 44,
    elevationSampler?: (x: number, z: number) => number,
    centerX = 0,
    centerZ = 0,
    baseGroundY = 0,
  ): THREE.Group {
    const group = this.markings.createScrambleDiagonalCrosswalks(padSize);
    if (elevationSampler) {
      group.userData.usesTerrainElevation = true;
      this.drapeObjectOverElevation(group, centerX, centerZ, elevationSampler, baseGroundY);
    }
    return group;
  }

  public getMarkings(): RoadMarkings {
    return this.markings;
  }

  public getSignalController(): TrafficSignalController {
    return this.props.signalController;
  }

  /**
   * 統一交差点（アスファルト路面＋路面標示＋四隅隅切り R カーブ歩道・面取り縁石・L型側溝・点字ブロック＋安全物理コライダー）を構築する
   */
  public buildIntersection(
    config: JapaneseIntersectionConfig,
    physicsWorld: RAPIER.World,
    rapier: typeof RAPIER,
    groundBody: RAPIER.RigidBody,
    sharedPadMaterial?: JapaneseRoadMaterial,
  ): {
    group: THREE.Group;
    puddleMaterials: PuddleMaterial[];
    colliders: RAPIER.Collider[];
    obstacleColliderHandles: number[];
    junctionTopology: JunctionTopology;
    junctionArcs: JunctionConnectionArc[];
  } {
    const baseY = config.baseY ?? 0.0115;
    const sampleY = config.elevationSampler;
    const centerTerrainY = sampleY ? sampleY(config.x, config.z) : 0;
    const interGroup = new THREE.Group();
    interGroup.name = config.name ?? `Intersection_${config.x}_${config.z}`;
    interGroup.userData.isRoadInfrastructure = true;
    interGroup.userData.usesTerrainElevation = Boolean(sampleY);
    interGroup.position.set(config.x, centerTerrainY + baseY, config.z);

    const padMat = sharedPadMaterial ?? this.intersectionAsphaltMaterial;
    const padSubdivs = sampleY ? 12 : 8;
    const padGeo = new THREE.PlaneGeometry(config.widthX, config.depthZ, padSubdivs, padSubdivs);
    padGeo.rotateX(-Math.PI / 2);
    if (sampleY) {
      const posAttr = padGeo.getAttribute("position");
      for (let i = 0; i < posAttr.count; i++) {
        const vx = posAttr.getX(i);
        const vz = posAttr.getZ(i);
        const deltaY = sampleY(config.x + vx, config.z + vz) - centerTerrainY;
        posAttr.setY(i, posAttr.getY(i) + deltaY);
      }
      posAttr.needsUpdate = true;
      padGeo.computeVertexNormals();
    }
    const padMesh = new THREE.Mesh(padGeo, padMat);
    padMesh.userData.isRoadInfrastructure = true;
    padMesh.receiveShadow = true;
    interGroup.add(padMesh);

    const hasArms = Boolean(config.arms);
    const resolvedCrosswalkN = config.crosswalkN ?? (hasArms ? Boolean(config.arms?.north) : true);
    const resolvedCrosswalkS = config.crosswalkS ?? (hasArms ? Boolean(config.arms?.south) : true);
    const resolvedCrosswalkE = config.crosswalkE ?? (hasArms ? Boolean(config.arms?.east) : true);
    const resolvedCrosswalkW = config.crosswalkW ?? (hasArms ? Boolean(config.arms?.west) : true);

    const lanesX = config.lanesX ?? 2;
    const lanesZ = config.lanesZ ?? 2;
    const hasCrosswalks = config.hasCrosswalks ?? true;
    const hasCenterDiamond = config.hasCenterDiamond ?? (lanesX >= 2 && lanesZ >= 2);
    const hasGuideDots = config.hasGuideDots ?? true;

    const junctionTopology: JunctionTopology =
      config.junctionTopology ??
      resolveJunctionTopology({
        id: interGroup.name,
        name: interGroup.name,
        x: config.x,
        z: config.z,
        widthX: config.widthX,
        depthZ: config.depthZ,
        lanesX,
        lanesZ,
        isScramble: config.isScramble,
        hasCrosswalks,
        hasCenterDiamond,
        hasGuideDots,
        crosswalkN: resolvedCrosswalkN,
        crosswalkS: resolvedCrosswalkS,
        crosswalkE: resolvedCrosswalkE,
        crosswalkW: resolvedCrosswalkW,
      });
    interGroup.userData.junctionTopology = junctionTopology;

    const hasObliqueArms =
      Boolean(config.junctionTopology) &&
      junctionTopology.arms.some((arm) => {
        const mod = Math.abs(arm.angleRad) % (Math.PI * 0.5);
        const distToCardinal = Math.min(mod, Math.PI * 0.5 - mod);
        return distToCardinal > 0.22;
      });

    let interMarkings: THREE.Group;
    if (hasObliqueArms && hasCrosswalks) {
      interMarkings = buildArbitraryAngleJunctionMarkings(
        junctionTopology,
        this.markings.getWhitePaintMaterial(),
        {
          elevationSampler: sampleY,
          centerTerrainY,
        },
      );
    } else {
      interMarkings = this.buildIntersectionMarkingGroup(config.widthX, config.depthZ, {
        lanesX,
        lanesZ,
        hasCrosswalks,
        hasCenterDiamond,
        hasGuideDots,
        crosswalkN: resolvedCrosswalkN,
        crosswalkS: resolvedCrosswalkS,
        crosswalkE: resolvedCrosswalkE,
        crosswalkW: resolvedCrosswalkW,
      });
      if (sampleY) {
        this.drapeObjectOverElevation(interMarkings, config.x, config.z, sampleY, centerTerrainY);
      }

      // 主要複数車線交差点には 2 次ベジェ曲線による右折誘導破線アーク（標識令準拠）を重畳する
      const isMajorIntersection =
        !junctionTopology.isScramble && hasGuideDots && hasCrosswalks && lanesX >= 2 && lanesZ >= 2;
      if (isMajorIntersection) {
        const turnArcsMesh = buildJunctionTurnGuideArcsMesh(
          junctionTopology,
          this.markings.getWhitePaintMaterial(),
          {
            elevationSampler: sampleY,
            centerTerrainY,
          },
        );
        if (turnArcsMesh) {
          interMarkings.add(turnArcsMesh);
        }
      }
    }
    interMarkings.userData.isRoadInfrastructure = true;
    interGroup.add(interMarkings);

    const junctionArcs = extractJunctionConnectionArcs(
      junctionTopology,
      sampleY,
      baseY + MARKING_Y_LAYERS.intersectionMarks,
    );
    interGroup.userData.junctionArcs = junctionArcs;

    const colliders: RAPIER.Collider[] = [];
    const obstacleColliderHandles: number[] = [];
    const puddleMaterials: PuddleMaterial[] = [];

    const groundBodyY =
      typeof groundBody?.translation === "function" ? groundBody.translation().y : -0.5;

    // 交差点フラット路面コライダー（連続Terrain Trimesh側で担う場合は抑止）
    if (!config.skipRoadCollider) {
      const padColDesc = rapier.ColliderDesc.cuboid(config.widthX / 2, 0.25, config.depthZ / 2)
        .setTranslation(config.x, centerTerrainY + 0.012 - 0.25 - groundBodyY, config.z)
        .setFriction(0.85)
        .setRestitution(0.02);
      colliders.push(physicsWorld.createCollider(padColDesc, groundBody));
    }

    const interSidewalkRes = this.sidewalks.buildIntersectionSidewalks({
      interGroup,
      config,
      baseY,
      centerTerrainY,
      groundBodyY,
      sampleY,
      physicsWorld,
      rapier,
      groundBody,
      colliders,
      brailleMaterial: this.markings.getBrailleTileMaterial(),
    });
    this.registerPuddleMaterials(interSidewalkRes.puddleMaterials);
    puddleMaterials.push(...interSidewalkRes.puddleMaterials);

    return {
      group: interGroup,
      puddleMaterials,
      colliders,
      obstacleColliderHandles,
      junctionTopology,
      junctionArcs,
    };
  }

  public buildSegment(
    config: JapaneseRoadSegmentConfig,
    world: RAPIER.World,
    rapier: typeof RAPIER,
    position: THREE.Vector3,
    rotationY = 0,
  ): {
    group: THREE.Group;
    materials: JapaneseRoadMaterial[];
    puddleMaterials: PuddleMaterial[];
    colliders: RAPIER.Collider[];
    obstacleColliderHandles: number[];
    laneProfile: RoadLaneProfile;
    laneGraphEdges: LaneGraphEdge[];
  } {
    const group = new THREE.Group();
    group.userData.isRoadInfrastructure = true;
    group.position.copy(position);
    group.rotation.y = rotationY;
    const segmentColliders: RAPIER.Collider[] = [];
    const obstacleColliderHandles: number[] = [];

    // 統一断面計算 (medianWidth・車線・路肩・L型側溝・面取り縁石・歩道)
    const cross = computeRoadCrossSection(config);
    const totalRoadWidth = cross.driveableWidth;
    const halfRoadWidth = cross.halfDriveable;

    const hasCrosswalks = Boolean(config.hasCrosswalks || config.hasCrosswalk);
    const crossZ = config.length * 0.25;
    const southCrossZ = -config.length * 0.14;
    const hasSouthCrosswalk =
      hasCrosswalks && config.lanesPerDirection >= 2 && config.length >= 120;
    const crosswalkZPositions: number[] = [];
    if (hasCrosswalks) {
      crosswalkZPositions.push(crossZ);
      if (hasSouthCrosswalk) {
        crosswalkZPositions.push(southCrossZ);
      }
    }
    const rampZones: CrosswalkRampZone[] = crosswalkZPositions.map((cz) => ({
      center: cz,
      halfWidth: 2.2,
      transitionLength: 1.2,
    }));

    // 1. ビジュアル車道アスファルト（凸凹＆水たまり鏡面シェーダー適用）
    const roadMat = new JapaneseRoadMaterial({
      baseRoughness: 0.85,
      baseMetalness: 0.12,
      roadWidth: totalRoadWidth,
    });
    this.roadMaterials.push(roadMat);

    const roadGeo = new THREE.PlaneGeometry(totalRoadWidth, config.length, 16, 32);
    roadGeo.rotateX(-Math.PI / 2);
    const roadMesh = new THREE.Mesh(roadGeo, roadMat);
    roadMesh.receiveShadow = true;
    group.add(roadMesh);

    // 2. 物理コライダー（★完全な平坦コライダー★）
    const roadBodyDesc = rapier.RigidBodyDesc.fixed()
      .setTranslation(position.x, position.y, position.z)
      .setRotation(new rapier.Quaternion(0, Math.sin(rotationY / 2), 0, Math.cos(rotationY / 2)));
    const roadBody = world.createRigidBody(roadBodyDesc);

    const roadCollider = rapier.ColliderDesc.cuboid(totalRoadWidth / 2, 0.25, config.length / 2)
      .setTranslation(0, -0.25, 0)
      .setFriction(0.85)
      .setRestitution(0.02);
    const createdRoadCol = world.createCollider(roadCollider, roadBody);
    segmentColliders.push(createdRoadCol);

    // 3〜4. 統一歩道システム（L型側溝・面取り切下げ縁石・1.5%排水勾配歩道・バッチ雨水集水桝・斜面密着点字警告ブロック・物理コライダー）
    const straightSidewalkRes = this.sidewalks.buildStraightRoadSidewalks({
      group,
      config,
      cross,
      rampZones,
      crosswalkZPositions,
      worldPosition: position,
      rotationY,
      world,
      rapier,
      roadBody,
      segmentColliders,
      brailleMaterial: this.markings.getBrailleTileMaterial(),
    });
    this.registerPuddleMaterials(straightSidewalkRes.puddleMaterials);

    // 統一車線プロファイル（SSOT）を構築し、路面標示・進行方向別通行区分標識・車線グラフで共有する
    const catalogEntry =
      config.laneProfileOverride ?? lookupRoadLaneCatalogEntry(config.roadId ?? config.name);
    const laneProfile = buildRoadLaneProfile(config, config.length, {
      roadId: config.roadId ?? config.name ?? `straight_${position.x}_${position.z}`,
      crosswalkArcs: crosswalkZPositions.map((cz) => cz + config.length * 0.5),
      catalogEntry,
    });
    group.userData.laneProfile = laneProfile;

    // 5. 道路標示（中央線、白破線、路肩線、横断歩道、細街路「止まれ」標示）
    const laneLayout = this.buildMarkings(group, config, cross, crosswalkZPositions, laneProfile);

    // 6. 中央分離帯アイランド（medianWidth > 0 の場合）
    const hasRaisedMedian = cross.medianWidth > 0;
    if (hasRaisedMedian) {
      this.buildRaisedMedian(
        group,
        config,
        cross,
        laneLayout.centerLineExcludeZRanges,
        world,
        rapier,
        roadBody,
        segmentColliders,
        obstacleColliderHandles,
      );
    }

    // 7. プロップ（マンホール、グレーチング、ガードレール、信号機、標識）および物理衝突コライダー
    this.buildProps(
      group,
      config,
      halfRoadWidth,
      world,
      rapier,
      roadBody,
      segmentColliders,
      obstacleColliderHandles,
      laneProfile,
    );

    const straightFrames = buildStraightRoadFrames(
      buildStationsWithRamps(-config.length * 0.5, config.length * 0.5, 8.0),
    );
    const laneGraphEdges = extractRoadLaneGraphEdges(laneProfile, straightFrames, {
      baseY: 0.015,
      worldTransform: { position, rotationY },
    });
    group.userData.laneGraphEdges = laneGraphEdges;

    return {
      group,
      materials: this.roadMaterials,
      puddleMaterials: this.puddleMaterials,
      colliders: segmentColliders,
      obstacleColliderHandles,
      laneProfile,
      laneGraphEdges,
    };
  }

  private buildRaisedMedian(
    group: THREE.Group,
    config: JapaneseRoadSegmentConfig,
    cross: RoadCrossSectionSpec,
    excludeZRanges: ReadonlyArray<readonly [number, number]>,
    world: RAPIER.World,
    rapier: typeof RAPIER,
    roadBody: RAPIER.RigidBody,
    segmentColliders: RAPIER.Collider[],
    obstacleColliderHandles: number[],
  ): void {
    const medianHeight = Math.max(0.16, cross.curbHeight + 0.02);
    const halfMed = cross.halfMedian;
    const curbBorder = Math.min(0.18, halfMed * 0.35);

    const curbMat = this.sidewalks.materials.getCurbMaterial();

    const medianTopMat = new THREE.MeshStandardMaterial({
      color: 0xa4a29c,
      roughness: 0.72,
      metalness: 0.06,
    });
    applyCurb3DTexture(medianTopMat);

    const whiteEdgeMat = this.markings.getWhitePaintMaterial();
    const spans = this.markings.computeIncludedZSpans(config.length, excludeZRanges);

    for (let idx = 0; idx < spans.length; idx++) {
      const [zStart, zEnd] = spans[idx];
      const spanLen = zEnd - zStart;
      const isTooShort = spanLen < 4.0;
      if (isTooShort) {
        continue;
      }

      const midZ = (zStart + zEnd) * 0.5;
      const curbGeo = new THREE.BoxGeometry(cross.medianWidth, medianHeight, spanLen);
      const curbMesh = new THREE.Mesh(curbGeo, curbMat);
      curbMesh.name = `StraightCentralMedian_Curb_${idx}`;
      curbMesh.position.set(0, medianHeight * 0.5, midZ);
      curbMesh.castShadow = true;
      curbMesh.receiveShadow = true;
      group.add(curbMesh);

      const deckWidth = cross.medianWidth - curbBorder * 2;
      if (deckWidth > 0.2) {
        const deckGeo = new THREE.BoxGeometry(deckWidth, 0.022, spanLen - 0.3);
        const deckMesh = new THREE.Mesh(deckGeo, medianTopMat);
        deckMesh.name = `StraightCentralMedian_Deck_${idx}`;
        deckMesh.position.set(0, medianHeight + 0.001, midZ);
        deckMesh.receiveShadow = true;
        group.add(deckMesh);
      }

      for (const sideSign of [-1, 1] as const) {
        const edgeGeo = new THREE.PlaneGeometry(0.15, spanLen);
        edgeGeo.rotateX(-Math.PI / 2);
        const edgeMesh = new THREE.Mesh(edgeGeo, whiteEdgeMat);
        edgeMesh.name = `StraightMarking_MedianEdge_${sideSign > 0 ? "L" : "R"}_${idx}`;
        edgeMesh.userData.paintColor = "white";
        edgeMesh.position.set(sideSign * (halfMed + 0.22), 0.02, midZ);
        group.add(edgeMesh);
      }

      const medColDesc = rapier.ColliderDesc.cuboid(
        Math.max(0.25, halfMed - 0.06),
        medianHeight * 0.5,
        spanLen * 0.5,
      )
        .setTranslation(0, medianHeight * 0.5, midZ)
        .setFriction(0.6)
        .setRestitution(0.15);
      const medCol = world.createCollider(medColDesc, roadBody);
      segmentColliders.push(medCol);
      if (typeof medCol?.handle === "number") {
        obstacleColliderHandles.push(medCol.handle);
      }
    }
  }

  private buildMarkings(
    group: THREE.Group,
    config: JapaneseRoadSegmentConfig,
    cross: RoadCrossSectionSpec,
    crosswalkZPositions: ReadonlyArray<number>,
    laneProfile?: RoadLaneProfile,
  ): RoadLaneLayout {
    const halfRoadWidth = cross.halfDriveable;
    const hasCrosswalks = crosswalkZPositions.length > 0;
    const crossZ = config.length * 0.25;
    const southCrossZ = -config.length * 0.14;
    const hasSouthCrosswalk =
      hasCrosswalks && config.lanesPerDirection >= 2 && config.length >= 120;

    const isMultiLaneRoad = config.lanesPerDirection >= 2;
    const hasZebraZone = isMultiLaneRoad && config.length >= 75 && hasCrosswalks;
    const zebraLen = 8.0;
    const zebraCenterZ = crossZ - 10.5;
    const zebraZoneZRanges: Array<[number, number]> = [];
    if (hasZebraZone) {
      zebraZoneZRanges.push([zebraCenterZ - zebraLen * 0.5 - 0.6, crossZ + 5.2]);
    }

    // 車線レイアウト計算（中央分離帯幅・各車線の中心X座標・境界X・横断歩道/交差点端部の非重複除外Z区間を一元算出）
    const laneLayout = computeRoadLaneLayout({
      lanesPerDirection: config.lanesPerDirection,
      laneWidth: config.laneWidth,
      length: config.length,
      medianWidth: cross.medianWidth,
      crosswalkZPositions,
      zebraZoneZRanges,
      segmentEndExclusionBuffer: 1.5,
      crosswalkExclusionHalfSpan: 5.2,
    });
    group.userData.laneLayout = laneLayout;

    // 1. 中央線（立体中央分離帯がある場合は buildRaisedMedian 側で描画するため抑止）
    const hasNoMedianIsland = cross.medianWidth <= 0;
    if (hasNoMedianIsland) {
      const isYellowNoPassing = config.hasYellowCenterLine ?? true;
      const centerLine = this.markings.createCenterLine(
        config.length,
        isYellowNoPassing,
        laneLayout.centerLineExcludeZRanges,
        config.lanesPerDirection,
      );
      group.add(centerLine);
    }

    // 2. 車線境界線（複数車線の場合：横断歩道・停止線手前30mは道路交通法第26条の2・第30条の「進路変更禁止（規制標示 102の2）」黄色実線、それ以外は車両通行帯境界線（区画線 102）白破線）
    const shouldDrawLaneDividers =
      config.hasWhiteDashedLines !== false && laneLayout.laneDividerOffsets.length > 0;
    if (shouldDrawLaneDividers) {
      const lanes = this.markings.createLaneDividers(
        config.length,
        laneLayout.laneDividerOffsets,
        laneLayout.crosswalkExcludeZRanges,
        {
          inboundYellowZRanges: laneLayout.inboundNoLaneChangeZRanges,
          oncomingYellowZRanges: laneLayout.oncomingNoLaneChangeZRanges,
        },
      );
      group.add(lanes);
    }

    // 3. 路肩白実線（横断歩道・停止線・セグメント端部は除外）
    const shoulderLines = this.markings.createShoulderLines(
      config.length,
      -halfRoadWidth + config.shoulderWidth,
      halfRoadWidth - config.shoulderWidth,
      laneLayout.crosswalkExcludeZRanges,
    );
    group.add(shoulderLines);

    // 同一車線上で路面標示同士（矢印・ダイヤ◇・速度ペイント・横断歩道・停止線）が絶対に重ならないよう占有 Z 座標を管理
    const halfSegLen = config.length * 0.5 - 5.0;
    const occupiedByLane = new Map<string, Array<[number, number]>>();
    const laneKey = (x: number): string => x.toFixed(2);
    const registerLaneSpan = (x: number, zCenter: number, halfSpanZ: number): boolean => {
      const isWithinSegment =
        zCenter - halfSpanZ >= -halfSegLen && zCenter + halfSpanZ <= halfSegLen;
      if (!isWithinSegment) {
        return false;
      }
      const isInsideCrosswalkOrEndExclusion = laneLayout.crosswalkExcludeZRanges.some(
        ([minZ, maxZ]) => zCenter + halfSpanZ > minZ - 1.2 && zCenter - halfSpanZ < maxZ + 1.2,
      );
      if (isInsideCrosswalkOrEndExclusion) {
        return false;
      }
      // 中央導流帯（幅0.75m: |x|<=0.375m）隣接の内側車線では、右折矢印先端（最大±1.48m）等が
      // 導流帯と2D XZで重ならないよう導流帯Z区間も除外する
      const isNearCenterZebra = Math.abs(x) < 2.0;
      const isInsideZebraExclusion =
        isNearCenterZebra &&
        zebraZoneZRanges.some(
          ([minZ, maxZ]) => zCenter + halfSpanZ > minZ - 0.5 && zCenter - halfSpanZ < maxZ + 0.5,
        );
      if (isInsideZebraExclusion) {
        return false;
      }
      const key = laneKey(x);
      const list = occupiedByLane.get(key) ?? [];
      const hasCollision = list.some(
        ([minZ, maxZ]) => zCenter + halfSpanZ > minZ && zCenter - halfSpanZ < maxZ,
      );
      if (hasCollision) {
        return false;
      }
      list.push([zCenter - halfSpanZ, zCenter + halfSpanZ]);
      occupiedByLane.set(key, list);
      return true;
    };

    // 4. 横断歩道（白ゼブラ + 停止線：中央線・路肩線・車線境界線とは重ならないクリアランス付き）
    if (hasCrosswalks) {
      const crosswalk = this.markings.createCrosswalk(
        laneLayout.carriagewayWidth,
        crossZ,
        config.lanesPerDirection,
      );
      group.add(crosswalk);

      if (hasSouthCrosswalk) {
        const southCrosswalk = this.markings.createCrosswalk(
          laneLayout.carriagewayWidth,
          southCrossZ,
          config.lanesPerDirection,
        );
        group.add(southCrosswalk);
      }
    }

    // 5. 中央導流帯（ゼブラゾーン：複数車線道路の右折レーン手前）
    if (hasZebraZone) {
      const zebra = this.markings.createZebraZoneMarking(0.75, zebraLen, zebraCenterZ);
      group.add(zebra);
    }

    // 6. 全車線（1〜3+車線すべて）への進行方向矢印（停止線手前 10m / 22m の2連配置、短区間は1連縮退）・細街路「止まれ」標示
    // Why not rotationY = 0 for inbound (+Z) lanes:
    // RoadMarkings の Plane は rotateX(-Math.PI / 2) で地面に寝かせるため、rotationY = 0 だと上端が -Z（対向側）を向く。
    // +Z 方向へ走る自車車線（x > 0）から正立して見え、かつ「直進＋左折」が左（+X）へ分岐するよう rotationY = Math.PI とする。
    const stopOffsetFromCrossCenter =
      JAPANESE_ROAD_LAW_SPEC.crosswalk.segmentDepthM * 0.5 +
      JAPANESE_ROAD_LAW_SPEC.stopLine.distanceBeforeCrosswalkEdgeM +
      resolveStopLineWidth(config.lanesPerDirection) * 0.5;
    const hasStopTextApproaches = Boolean(
      config.hasStopText ||
      laneProfile?.sections.some(
        (sec) =>
          sec.inboundLanes.some((l) => l.hasStopText) ||
          sec.oncomingLanes.some((l) => l.hasStopText),
      ),
    );

    for (const lane of laneLayout.lanes) {
      const isInbound = lane.direction === "inbound";
      if (hasStopTextApproaches && hasCrosswalks) {
        const stopTextZ = isInbound ? crossZ - 7.8 : crossZ + 7.8;
        if (registerLaneSpan(lane.centerX, stopTextZ, 1.8)) {
          group.add(
            this.markings.createStopTextRoadMarking(lane.centerX, stopTextZ, lane.rotationY),
          );
        }
      }
      for (const distBeforeStop of JAPANESE_ROAD_LAW_SPEC.laneArrow.distancesBeforeStopLineM) {
        const totalDist = stopOffsetFromCrossCenter + distBeforeStop;
        const arrowTargetZ = isInbound ? crossZ - totalDist : crossZ + totalDist;
        if (registerLaneSpan(lane.centerX, arrowTargetZ, 3.6)) {
          group.add(
            this.markings.createLaneArrowMarking(
              lane.centerX,
              arrowTargetZ,
              lane.arrowType,
              lane.rotationY,
            ),
          );
        }
      }

      if (hasSouthCrosswalk) {
        const secondaryArrowType =
          lane.laneIndex === config.lanesPerDirection - 1 && config.lanesPerDirection >= 2
            ? "straight-left"
            : "straight";
        for (const distBeforeStop of JAPANESE_ROAD_LAW_SPEC.laneArrow.distancesBeforeStopLineM) {
          const totalDist = stopOffsetFromCrossCenter + distBeforeStop;
          const secondaryArrowZ = isInbound ? southCrossZ - totalDist : southCrossZ + totalDist;
          if (registerLaneSpan(lane.centerX, secondaryArrowZ, 3.6)) {
            group.add(
              this.markings.createLaneArrowMarking(
                lane.centerX,
                secondaryArrowZ,
                secondaryArrowType,
                lane.rotationY,
              ),
            );
          }
        }
      }
    }

    // 7. 横断歩道予告ダイヤマーク（210: ◇）：標識令に基づき「信号機のない横断歩道」の手前 30m・50m のみに配置
    const shouldAddCrosswalkDiamonds = hasCrosswalks && !config.hasTrafficLights;
    if (shouldAddCrosswalkDiamonds) {
      for (const lane of laneLayout.lanes) {
        const isInbound = lane.direction === "inbound";
        for (const distFromCrosswalk of JAPANESE_ROAD_LAW_SPEC.crosswalkDiamond
          .distancesBeforeCrosswalkM) {
          const targetZ = isInbound ? crossZ - distFromCrosswalk : crossZ + distFromCrosswalk;
          if (registerLaneSpan(lane.centerX, targetZ, 3.4)) {
            group.add(this.markings.createCrosswalkDiamondMarking(lane.centerX, targetZ));
          }
        }

        if (hasSouthCrosswalk && isInbound) {
          for (const southDist of JAPANESE_ROAD_LAW_SPEC.crosswalkDiamond
            .distancesBeforeCrosswalkM) {
            const targetSouthZ = southCrossZ - southDist;
            if (registerLaneSpan(lane.centerX, targetSouthZ, 3.4)) {
              group.add(this.markings.createCrosswalkDiamondMarking(lane.centerX, targetSouthZ));
            }
          }
        }
      }
    }

    // 8. 路面最高速度標示（40 / 50）：既存の矢印・ダイヤ（◇）・横断歩道と最低 4.2m 以上の間隔が空く候補位置を選択
    const speedVal = config.speedLimitSign ?? 50;
    const inboundSpeedCandidates = [
      crossZ - 26.5,
      crossZ - 42.5,
      -config.length * 0.28,
      -config.length * 0.36,
      0,
    ];
    const oncomingSpeedCandidates = [
      crossZ + 26.5,
      crossZ - 26.5,
      -config.length * 0.08,
      -config.length * 0.24,
    ];

    for (const lane of laneLayout.lanes) {
      const isInbound = lane.direction === "inbound";
      const candidates = isInbound ? inboundSpeedCandidates : oncomingSpeedCandidates;
      for (const candZ of candidates) {
        if (registerLaneSpan(lane.centerX, candZ, 4.2)) {
          group.add(
            this.markings.createSpeedLimitRoadMarking(
              lane.centerX,
              candZ,
              speedVal,
              lane.rotationY,
            ),
          );
          break;
        }
      }
    }

    return laneLayout;
  }

  /**
   * 道路セグメント名（config.name）から道路標識令準拠の通称名標識（119-A）および地点名標識（114-A）の和英表記を解決する
   * How: 渋谷エリア（明治通り・国道246号・稲荷橋通り・並木橋通り等）や丸の内エリア（行幸通り・日比谷通り・内堀通り・永代通り等）の
   * 実在路線名・交差点名へマッピングし、全信号機が「東京駅丸の内中央口」固定になる不整合を防ぐ。
   */
  private resolveRoadSignLocalizedLabels(roadName?: string): {
    streetJa: string;
    streetEn: string;
    northIntersectionJa: string;
    northIntersectionEn: string;
    southIntersectionJa: string;
    southIntersectionEn: string;
  } {
    const rawName = roadName ?? "";
    const isMeijiShibuya = rawName.includes("Meiji-dori");
    if (isMeijiShibuya) {
      return {
        streetJa: "明治通り",
        streetEn: "Meiji-dori Ave.",
        northIntersectionJa: "渋谷駅東口",
        northIntersectionEn: "Shibuya Sta. East",
        southIntersectionJa: "渋谷ストリーム前",
        southIntersectionEn: "Shibuya Stream",
      };
    }

    const isRoute246 = rawName.includes("Route-246") || rawName.includes("246");
    if (isRoute246) {
      return {
        streetJa: "青山通り (国道246号)",
        streetEn: "Aoyama-dori (Route 246)",
        northIntersectionJa: "宮益坂下",
        northIntersectionEn: "Miyamasuzaka-shita",
        southIntersectionJa: "金王坂上",
        southIntersectionEn: "Konnozaka-ue",
      };
    }

    const isInaribashi = rawName.includes("Inaribashi");
    if (isInaribashi) {
      return {
        streetJa: "稲荷橋通り",
        streetEn: "Inaribashi-dori St.",
        northIntersectionJa: "渋谷ストリーム前",
        northIntersectionEn: "Shibuya Stream",
        southIntersectionJa: "稲荷橋",
        southIntersectionEn: "Inaribashi",
      };
    }

    const isNamikibashi = rawName.includes("Namikibashi");
    if (isNamikibashi) {
      return {
        streetJa: "並木橋通り",
        streetEn: "Namikibashi-dori St.",
        northIntersectionJa: "並木橋",
        northIntersectionEn: "Namikibashi",
        southIntersectionJa: "渋谷三丁目",
        southIntersectionEn: "Shibuya 3-chome",
      };
    }

    const isMiyashita = rawName.includes("Miyashita");
    if (isMiyashita) {
      return {
        streetJa: "宮下公園通り",
        streetEn: "Miyashita Park St.",
        northIntersectionJa: "宮下公園前",
        northIntersectionEn: "Miyashita Park",
        southIntersectionJa: "美竹通り",
        southIntersectionEn: "Mitake-dori",
      };
    }

    const isSakuragaoka = rawName.includes("Sakuragaoka");
    if (isSakuragaoka) {
      return {
        streetJa: "さくら坂・桜丘通り",
        streetEn: "Sakuragaoka St.",
        northIntersectionJa: "渋谷駅西口",
        northIntersectionEn: "Shibuya Sta. West",
        southIntersectionJa: "桜丘町",
        southIntersectionEn: "Sakuragaokacho",
      };
    }

    const isKonnozaka = rawName.includes("Konnozaka");
    if (isKonnozaka) {
      return {
        streetJa: "金王坂通り",
        streetEn: "Konnozaka St.",
        northIntersectionJa: "金王坂下",
        northIntersectionEn: "Konnozaka-shita",
        southIntersectionJa: "渋谷三丁目東",
        southIntersectionEn: "Shibuya 3 East",
      };
    }

    const isHibiya = rawName.includes("Hibiya");
    if (isHibiya) {
      return {
        streetJa: "日比谷通り",
        streetEn: "Hibiya-dori Ave.",
        northIntersectionJa: "和田倉門",
        northIntersectionEn: "Wadakuramon",
        southIntersectionJa: "馬場先門",
        southIntersectionEn: "Babasakimon",
      };
    }

    const isUchibori = rawName.includes("Uchibori") || rawName.includes("Kokyo");
    if (isUchibori) {
      return {
        streetJa: "内堀通り",
        streetEn: "Uchibori-dori Ave.",
        northIntersectionJa: "二重橋前",
        northIntersectionEn: "Nijubashimae",
        southIntersectionJa: "皇居外苑",
        southIntersectionEn: "Kokyo Gaien",
      };
    }

    const isEitai = rawName.includes("Eitai");
    if (isEitai) {
      return {
        streetJa: "永代通り",
        streetEn: "Eitai-dori Ave.",
        northIntersectionJa: "大手町",
        northIntersectionEn: "Otemachi",
        southIntersectionJa: "東京駅日本橋口",
        southIntersectionEn: "Nihombashi Exit",
      };
    }

    const isKajibashi = rawName.includes("Kajibashi") || rawName.includes("Babasakimon");
    if (isKajibashi) {
      return {
        streetJa: "鍛冶橋通り",
        streetEn: "Kajibashi-dori Ave.",
        northIntersectionJa: "馬場先門",
        northIntersectionEn: "Babasakimon",
        southIntersectionJa: "鍛冶橋",
        southIntersectionEn: "Kajibashi",
      };
    }

    const isNakaDori = rawName.includes("Naka-dori");
    if (isNakaDori) {
      return {
        streetJa: "丸の内仲通り",
        streetEn: "Marunouchi Naka-dori",
        northIntersectionJa: "丸の内仲通り",
        northIntersectionEn: "Marunouchi Naka-dori",
        southIntersectionJa: "丸ビル前",
        southIntersectionEn: "Marunouchi Bldg.",
      };
    }

    const isCentralAve = rawName.includes("Central-Ave");
    if (isCentralAve) {
      return {
        streetJa: "丸の内中央通り",
        streetEn: "Marunouchi Chuo-dori",
        northIntersectionJa: "東京駅丸の内中央口",
        northIntersectionEn: "Tokyo Sta. Central",
        southIntersectionJa: "丸の内北口",
        southIntersectionEn: "Marunouchi North",
      };
    }

    return {
      streetJa: "行幸通り",
      streetEn: "Gyoko-dori Ave.",
      northIntersectionJa: "東京駅丸の内中央口",
      northIntersectionEn: "Tokyo Sta. Central",
      southIntersectionJa: "行幸通り前",
      southIntersectionEn: "Gyoko-dori",
    };
  }

  private buildProps(
    group: THREE.Group,
    config: JapaneseRoadSegmentConfig,
    halfRoadWidth: number,
    world: RAPIER.World,
    rapier: typeof RAPIER,
    roadBody: RAPIER.RigidBody,
    segmentColliders: RAPIER.Collider[],
    obstacleColliderHandles: number[],
    laneProfile?: RoadLaneProfile,
  ): void {
    const signLabels = this.resolveRoadSignLocalizedLabels(config.name);
    const createPoleCylinderDesc = (halfH: number, radius: number) => {
      const hasCylinder = typeof rapier.ColliderDesc.cylinder === "function";
      return hasCylinder
        ? rapier.ColliderDesc.cylinder(halfH, radius)
        : rapier.ColliderDesc.cuboid(radius, halfH, radius);
    };

    const registerObstacleCollider = (desc: RAPIER.ColliderDesc): void => {
      const col = world.createCollider(desc, roadBody);
      segmentColliders.push(col);
      const hasValidHandle = typeof col?.handle === "number";
      if (hasValidHandle) {
        obstacleColliderHandles.push(col.handle);
      }
    };

    const hasGuardrails = config.hasGuardrails;
    if (hasGuardrails) {
      // 縁石の内側（歩道側）にガードレールを配置する。
      // Why not 全長 config.length の単一ガードレールをそのまま置くか:
      // 横断歩道（crossZ = length * 0.25 および southCrossZ = -length * 0.14）の前に連続ガードレールがあると
      // 歩行者が歩道から横断歩道へ出入りできないため、横断歩道前後（±4.2m）およびセグメント両端を切り欠いて分割配置する。
      // また、ガードレールは +X 側が車道面（Wビーム表面・丸頭ボルト）、-X 側が歩道面（支柱・Ωブラケット・袖ビーム巻き込み）として造形されているため、
      // 右側歩道（+X 側、車道は -X 方向）では rotation.y = Math.PI に反転させて両側ともWビーム表面が車道側を向くようにする。
      const endTrim = 2.0;
      const crosswalkClearanceHalfSpan = 4.2;
      const minGuardSpanLength = 4.0;
      const crosswalkOpeningsZ: number[] = [];
      if (config.hasCrosswalk) {
        const hasSouthCrosswalk = config.lanesPerDirection >= 2 && config.length >= 120;
        if (hasSouthCrosswalk) {
          crosswalkOpeningsZ.push(-config.length * 0.14);
        }
        crosswalkOpeningsZ.push(config.length * 0.25);
      }

      const guardSpans: Array<[number, number]> = [];
      let spanCursorZ = -config.length / 2 + endTrim;
      const maxSpanEndZ = config.length / 2 - endTrim;

      for (const cwZ of crosswalkOpeningsZ) {
        const gapStartZ = cwZ - crosswalkClearanceHalfSpan;
        const gapEndZ = cwZ + crosswalkClearanceHalfSpan;
        const hasValidBeforeSpan = gapStartZ - spanCursorZ >= minGuardSpanLength;
        if (hasValidBeforeSpan) {
          guardSpans.push([spanCursorZ, gapStartZ]);
        }
        spanCursorZ = Math.max(spanCursorZ, gapEndZ);
      }

      const hasValidTailSpan = maxSpanEndZ - spanCursorZ >= minGuardSpanLength;
      if (hasValidTailSpan) {
        guardSpans.push([spanCursorZ, maxSpanEndZ]);
      }

      const guardHalfHeight = 0.425;
      const guardCenterY = config.curbHeight + guardHalfHeight;

      for (const [startZ, endZ] of guardSpans) {
        const spanLength = endZ - startZ;
        const midZ = (startZ + endZ) * 0.5;

        const leftGuard = this.props.createGuardrail(spanLength);
        leftGuard.position.set(-halfRoadWidth - 0.2, config.curbHeight, midZ);
        group.add(leftGuard);

        const rightGuard = this.props.createGuardrail(spanLength);
        rightGuard.position.set(halfRoadWidth + 0.2, config.curbHeight, midZ);
        rightGuard.rotation.y = Math.PI;
        group.add(rightGuard);

        // ガードレール物理コライダー（横断歩道開口部を除いた各分割区間ごとに生成）
        const leftGuardColDesc = rapier.ColliderDesc.cuboid(0.14, guardHalfHeight, spanLength / 2)
          .setTranslation(-halfRoadWidth - 0.15, guardCenterY, midZ)
          .setFriction(0.35)
          .setRestitution(0.18);
        registerObstacleCollider(leftGuardColDesc);

        const rightGuardColDesc = rapier.ColliderDesc.cuboid(0.14, guardHalfHeight, spanLength / 2)
          .setTranslation(halfRoadWidth + 0.15, guardCenterY, midZ)
          .setFriction(0.35)
          .setRestitution(0.18);
        registerObstacleCollider(rightGuardColDesc);
      }
    }

    const hasManholes = config.hasManholes;
    if (hasManholes) {
      // 車道中央寄り・路肩寄りにマンホールを散在配置
      for (let z = -config.length / 3; z < config.length / 2; z += 45) {
        const mh = this.props.createManhole(config.laneWidth * 0.6, z);
        mh.userData.lodDetailTier = "high";
        group.add(mh);

        const mhLeft = this.props.createManhole(-config.laneWidth * 0.7, z + 20);
        mhLeft.userData.lodDetailTier = "high";
        group.add(mhLeft);
      }
    }

    // 側溝グレーチング（路肩）
    for (let z = -config.length / 2 + 15; z < config.length / 2; z += 30) {
      const gratingLeft = this.props.createGrating(-halfRoadWidth + 0.35, z);
      gratingLeft.userData.lodDetailTier = "high";
      group.add(gratingLeft);

      const gratingRight = this.props.createGrating(halfRoadWidth - 0.35, z);
      gratingRight.userData.lodDetailTier = "high";
      group.add(gratingRight);
    }

    const hasTrafficLights = config.hasTrafficLights;
    const hasCrosswalkForSignals = Boolean(config.hasCrosswalk || config.hasCrosswalks);
    if (hasTrafficLights && hasCrosswalkForSignals) {
      const segArmLen = resolveAdaptiveArmLength(halfRoadWidth * 2);
      const segSignalGroupId = `midblock_${config.roadId ?? config.name ?? "road"}_${Math.round(group.position.x)}_${Math.round(group.position.z)}`;
      const segPhaseOffset =
        Math.abs(Math.round(group.position.x * 0.11 + group.position.z * 0.09)) % 24;

      // 北側横断歩道前に日本の信号機を配置（左歩道側＋対向車線側）
      const northSignalX = halfRoadWidth + 0.45;
      const northSignalZ = config.length * 0.25 + 4.5;
      const northLimit = config.length * 0.5 - 0.8;
      if (Math.abs(northSignalZ) <= northLimit) {
        const northManaged = this.props.createManagedTrafficLight(
          northSignalX,
          northSignalZ,
          Math.PI,
          {
            activeSignal: "green",
            intersectionNameJa: signLabels.northIntersectionJa,
            intersectionNameEn: signLabels.northIntersectionEn,
            showArrowSignal: config.lanesPerDirection >= 2,
            armLengthMeters: segArmLen,
            includePointLight: false,
          },
          {
            id: `${segSignalGroupId}_north_in`,
            intersectionId: `${segSignalGroupId}_north`,
            axisGroup: "axis_a",
          },
        );
        this.props.signalController.registerSignal(northManaged.handle, {
          timing: { phaseOffsetSec: segPhaseOffset },
        });
        group.add(northManaged.group);
        registerObstacleCollider(
          createPoleCylinderDesc(2.5, 0.16)
            .setTranslation(northSignalX, 2.5, northSignalZ)
            .setFriction(0.4)
            .setRestitution(0.12),
        );
      }

      const northOppSignalX = -halfRoadWidth - 0.45;
      const northOppSignalZ = config.length * 0.25 - 4.5;
      if (Math.abs(northOppSignalZ) <= northLimit) {
        const northOppManaged = this.props.createManagedTrafficLight(
          northOppSignalX,
          northOppSignalZ,
          0,
          {
            activeSignal: "green",
            intersectionNameJa: signLabels.northIntersectionJa,
            intersectionNameEn: signLabels.northIntersectionEn,
            showArrowSignal: false,
            armLengthMeters: segArmLen,
            includePointLight: false,
          },
          {
            id: `${segSignalGroupId}_north_opp`,
            intersectionId: `${segSignalGroupId}_north`,
            axisGroup: "axis_a",
          },
        );
        this.props.signalController.registerSignal(northOppManaged.handle, {
          timing: { phaseOffsetSec: segPhaseOffset },
        });
        group.add(northOppManaged.group);
        registerObstacleCollider(
          createPoleCylinderDesc(2.5, 0.16)
            .setTranslation(northOppSignalX, 2.5, northOppSignalZ)
            .setFriction(0.4)
            .setRestitution(0.12),
        );
      }

      // 長尺多車線区間（length >= 95m）のみ南側信号機を配置する
      // Why guard by config.length >= 95: 短区間（45m/58m/86m等）には南側横断歩道が存在しないにもかかわらず
      // 旧実装では横断歩道のない道路中央に架空の信号機を2基立ててしまっていたため。
      const isMajorMultiLaneSignal = config.lanesPerDirection >= 2 && config.length >= 95;
      if (isMajorMultiLaneSignal) {
        const southSignalX = halfRoadWidth + 0.45;
        const southSignalZ = -config.length * 0.14 + 4.5;
        const southManaged = this.props.createManagedTrafficLight(
          southSignalX,
          southSignalZ,
          Math.PI,
          {
            activeSignal: "green",
            intersectionNameJa: signLabels.southIntersectionJa,
            intersectionNameEn: signLabels.southIntersectionEn,
            showArrowSignal: true,
            armLengthMeters: segArmLen,
            includePointLight: false,
          },
          {
            id: `${segSignalGroupId}_south_in`,
            intersectionId: `${segSignalGroupId}_south`,
            axisGroup: "axis_a",
          },
        );
        this.props.signalController.registerSignal(southManaged.handle, {
          timing: { phaseOffsetSec: (segPhaseOffset + 8) % 24 },
        });
        group.add(southManaged.group);
        registerObstacleCollider(
          createPoleCylinderDesc(2.5, 0.16)
            .setTranslation(southSignalX, 2.5, southSignalZ)
            .setFriction(0.4)
            .setRestitution(0.12),
        );

        const southOppSignalX = -halfRoadWidth - 0.45;
        const southOppSignalZ = -config.length * 0.14 - 4.5;
        const southOppManaged = this.props.createManagedTrafficLight(
          southOppSignalX,
          southOppSignalZ,
          0,
          {
            activeSignal: "green",
            intersectionNameJa: signLabels.southIntersectionJa,
            intersectionNameEn: signLabels.southIntersectionEn,
            showArrowSignal: false,
            armLengthMeters: segArmLen,
            includePointLight: false,
          },
          {
            id: `${segSignalGroupId}_south_opp`,
            intersectionId: `${segSignalGroupId}_south`,
            axisGroup: "axis_a",
          },
        );
        this.props.signalController.registerSignal(southOppManaged.handle, {
          timing: { phaseOffsetSec: (segPhaseOffset + 8) % 24 },
        });
        group.add(southOppManaged.group);
        registerObstacleCollider(
          createPoleCylinderDesc(2.5, 0.16)
            .setTranslation(southOppSignalX, 2.5, southOppSignalZ)
            .setFriction(0.4)
            .setRestitution(0.12),
        );
      }

      // 信号機手前50mに「信号機あり」警戒標識（201-2）を設置
      // Why guard by segment length: 45m/58m の短区間では 0.25*length - 45 が区間南端(-length/2)をはみ出し交差点車道上に立ってしまうため、区間内に収まる場合のみ設置する
      const warningSignX = halfRoadWidth + 1.2;
      const warningSignZ = config.length * 0.25 - 45.0;
      const minSafePropZ = -config.length * 0.5 + 3.0;
      const isWarningInsideSegment = warningSignZ >= minSafePropZ;
      if (isWarningInsideSegment) {
        const warningSign = this.props.signs.createWarningSignalSign(warningSignX, warningSignZ);
        warningSign.rotation.y = Math.PI;
        warningSign.userData.lodDetailTier = "medium";
        group.add(warningSign);
        registerObstacleCollider(
          createPoleCylinderDesc(1.6, 0.09)
            .setTranslation(warningSignX, 1.6, warningSignZ)
            .setFriction(0.4),
        );
      }
    }

    // 横断歩道指示標識（407: 青五角形屋根型）
    const hasCrosswalk = config.hasCrosswalk || config.hasCrosswalks;
    if (hasCrosswalk) {
      const crossSignX = halfRoadWidth + 1.2;
      const crossSignZ = config.length * 0.25;
      const crossSign = this.props.signs.createCrosswalkSign(crossSignX, crossSignZ);
      crossSign.rotation.y = Math.PI;
      crossSign.userData.lodDetailTier = "medium";
      group.add(crossSign);
      registerObstacleCollider(
        createPoleCylinderDesc(1.6, 0.09)
          .setTranslation(crossSignX, 1.6, crossSignZ)
          .setFriction(0.4),
      );
    }

    // 速度制限標識（323: 規制標識）
    // Why not -config.length * 0.35:
    // 行幸通り（center.z = 130, length = 280）で -0.35 * 280 = -98（worldZ = 32.0）にすると
    // YAML 定義の street_name_gyoko（worldZ = 32.0）と同一座標で衝突し、支柱が看板面を貫通して見えるため -0.42 に離隔する。
    const limit = config.speedLimitSign ?? 50;
    const speedSignX = halfRoadWidth + 1.2;
    const speedSignZ = -config.length * 0.42;
    const speedSign = this.props.createSpeedLimitSign(speedSignX, speedSignZ, limit);
    speedSign.rotation.y = Math.PI;
    speedSign.userData.lodDetailTier = "medium";
    group.add(speedSign);
    registerObstacleCollider(
      createPoleCylinderDesc(1.6, 0.09)
        .setTranslation(speedSignX, 1.6, speedSignZ)
        .setFriction(0.4),
    );

    // 通りの名称標識（119-A: 通称名標識）
    const hasRoadName = Boolean(config.name);
    if (hasRoadName) {
      const streetSignX = halfRoadWidth + 1.2;
      const streetSignZ = -config.length * 0.48;
      const streetSign = this.props.signs.createStreetNameSign(
        streetSignX,
        streetSignZ,
        signLabels.streetJa,
        signLabels.streetEn,
      );
      streetSign.rotation.y = Math.PI;
      streetSign.userData.lodDetailTier = "medium";
      group.add(streetSign);
      registerObstacleCollider(
        createPoleCylinderDesc(1.6, 0.09)
          .setTranslation(streetSignX, 1.6, streetSignZ)
          .setFriction(0.4),
      );
    }

    // 駐車禁止標識（316）＋ 補助標識「終日」を左歩道および対向歩道奥に離隔配置
    const noParkingLeftX = -halfRoadWidth - 1.15;
    const noParkingLeftZ = config.length * 0.36;
    const noParkingLeft = this.props.signs.createNoParkingSign(
      noParkingLeftX,
      noParkingLeftZ,
      false,
      "終日",
    );
    noParkingLeft.userData.lodDetailTier = "medium";
    group.add(noParkingLeft);
    registerObstacleCollider(
      createPoleCylinderDesc(1.6, 0.09)
        .setTranslation(noParkingLeftX, 1.6, noParkingLeftZ)
        .setFriction(0.4),
    );

    const noParkingRightX = halfRoadWidth + 1.15;
    const noParkingRightZ = config.length * 0.02;
    const noParkingRight = this.props.signs.createNoParkingSign(
      noParkingRightX,
      noParkingRightZ,
      true,
      "ここまで",
    );
    noParkingRight.rotation.y = Math.PI;
    noParkingRight.userData.lodDetailTier = "medium";
    group.add(noParkingRight);
    registerObstacleCollider(
      createPoleCylinderDesc(1.6, 0.09)
        .setTranslation(noParkingRightX, 1.6, noParkingRightZ)
        .setFriction(0.4),
    );

    // 交差点手前の「進行方向別通行区分」標識（327の7）とデリネーター（視線誘導標）
    // 左側通行（+Z 進行 = x > 0）のドライバーへ正対するよう左歩道（+halfRoadWidth + 1.35）に rotation.y = Math.PI で設置し、
    // RoadLaneProfile（SSOT）から導出した左→右車線の矢印配列をそのまま渡して路面矢印と 100% 同期する。
    const isMajorMultiLane = config.lanesPerDirection >= 2;
    if (isMajorMultiLane) {
      const laneDirSignX = halfRoadWidth + 1.35;
      const laneDirSignZ = config.length * 0.25 - 24.0;
      const approachSec = laneProfile?.sections[laneProfile.sections.length - 1];
      const signArrowsOrLanes =
        approachSec && approachSec.inboundLanes.length >= 2
          ? resolveDriverLeftToRightArrows(approachSec.inboundLanes)
          : config.lanesPerDirection;
      const laneDirSign = this.props.signs.createLaneDirectionSign(
        laneDirSignX,
        laneDirSignZ,
        signArrowsOrLanes,
      );
      laneDirSign.rotation.y = Math.PI;
      laneDirSign.userData.lodDetailTier = "medium";
      group.add(laneDirSign);
      registerObstacleCollider(
        createPoleCylinderDesc(1.6, 0.09)
          .setTranslation(laneDirSignX, 1.6, laneDirSignZ)
          .setFriction(0.4),
      );

      const hasPhysicalMedian = (config.medianWidth ?? 0) > 0;
      if (hasPhysicalMedian) {
        const delinNorthZ = config.length * 0.25 - 6.5;
        const delinNorth = this.props.signs.createMedianGuidePost(0, delinNorthZ);
        delinNorth.rotation.y = Math.PI;
        delinNorth.userData.lodDetailTier = "medium";
        group.add(delinNorth);
        registerObstacleCollider(
          createPoleCylinderDesc(0.45, 0.08).setTranslation(0, 0.45, delinNorthZ).setFriction(0.35),
        );
      }
    }
  }

  /**
   * 国土地理院 (GSI) 道路中心線オープンデータ・ポリライン座標列に基づき、
   * 曲線・折れ線道路セグメント（Catmull-Rom スプライン補間リボンメッシュ、
   * 路面標示、両側縁石・歩道、ガードレール、フラット物理コライダー）を構築する
   */
  public buildPolylineSegment(
    config: JapaneseRoadSegmentConfig,
    points: ReadonlyArray<{ x: number; z: number }>,
    physicsWorld: RAPIER.World,
    rapier: typeof RAPIER,
    baseY = 0.011,
  ): {
    group: THREE.Group;
    materials: JapaneseRoadMaterial[];
    puddleMaterials: PuddleMaterial[];
    colliders: RAPIER.Collider[];
    obstacleColliderHandles: number[];
    laneProfile: RoadLaneProfile;
    laneGraphEdges: LaneGraphEdge[];
  } {
    const hasInsufficientPoints = points.length < 2;
    if (hasInsufficientPoints) {
      return this.buildSegment(config, physicsWorld, rapier, new THREE.Vector3(0, baseY, 0), 0);
    }

    const group = new THREE.Group();
    group.name = `CurvedRoadSegment_${config.name || "OpenDataPolyline"}`;
    group.userData.isRoadInfrastructure = true;
    group.userData.usesTerrainElevation = Boolean(config.elevationSampler);
    const segmentMaterials: JapaneseRoadMaterial[] = [];
    const segmentPuddleMaterials: PuddleMaterial[] = [];
    const segmentColliders: RAPIER.Collider[] = [];
    const obstacleColliderHandles: number[] = [];

    const cross = computeRoadCrossSection(config);
    const medianW = cross.medianWidth;
    const driveableWidth = cross.driveableWidth;
    const halfDriveable = cross.halfDriveable;
    const sampleY = config.elevationSampler;
    const evalY = (x: number, z: number, offsetY: number): number =>
      (sampleY ? sampleY(x, z) : 0) + offsetY;

    // 1. Catmull-Rom スプラインで道路中心線を滑らかに補間サンプリング
    const curveControlPoints = points.map((p) => new THREE.Vector3(p.x, 0, p.z));
    const spline = new THREE.CatmullRomCurve3(curveControlPoints, false, "centripetal", 0.5);
    const totalSplineLength = spline.getLength();
    const subdivisions = Math.max(16, Math.min(360, Math.ceil(totalSplineLength / 4.5)));

    const frames: RoadFrame[] = [];
    let cumulativeLen = 0;
    for (let i = 0; i <= subdivisions; i++) {
      const t = i / subdivisions;
      const pos = spline.getPointAt(t);
      const tangent = spline.getTangentAt(t).normalize();
      const normal = new THREE.Vector3(tangent.z, 0, -tangent.x).normalize();
      const isAfterFirst = i > 0;
      if (isAfterFirst) {
        cumulativeLen += pos.distanceTo(frames[i - 1].pos);
      }
      frames.push({ pos, tangent, normal, arcLen: cumulativeLen });
    }

    const buildRibbonGeometry = (
      offsetLeft: number,
      offsetRight: number,
      yHeight: number,
      uScale = 1,
      vRepeatPerMeter = 0.1,
      startTrim = 0,
      endTrim = 0,
      encodeMetricUv = false,
    ): THREE.BufferGeometry => {
      const trimmedFrames = frames.filter(
        (f) => f.arcLen >= startTrim && f.arcLen <= totalSplineLength - endTrim,
      );
      const activeFrames = trimmedFrames.length >= 2 ? trimmedFrames : frames;
      const n = activeFrames.length;
      const transverseSteps = sampleY && Math.abs(offsetRight - offsetLeft) > 2.5 ? 4 : 1;
      const cols = transverseSteps + 1;
      const positions = new Float32Array(n * cols * 3);
      const normals = new Float32Array(n * cols * 3);
      const uvs = new Float32Array(n * cols * 2);
      const indices: number[] = [];

      for (let i = 0; i < n; i++) {
        const f = activeFrames[i];
        const vCoord = f.arcLen * 0.2;
        const vArcCoord = f.arcLen * vRepeatPerMeter;

        for (let j = 0; j <= transverseSteps; j++) {
          const uFrac = j / transverseSteps;
          const latOff = offsetLeft + (offsetRight - offsetLeft) * uFrac;
          const vx = f.pos.x + f.normal.x * latOff;
          const vz = f.pos.z + f.normal.z * latOff;
          const vy = evalY(vx, vz, yHeight);

          const vIdx = (i * cols + j) * 3;
          positions[vIdx] = vx;
          positions[vIdx + 1] = vy;
          positions[vIdx + 2] = vz;

          normals[vIdx] = 0;
          normals[vIdx + 1] = 1;
          normals[vIdx + 2] = 0;

          const uvIdx = (i * cols + j) * 2;
          if (encodeMetricUv) {
            uvs[uvIdx] = 50.0 + latOff;
            uvs[uvIdx + 1] = vCoord;
          } else {
            uvs[uvIdx] = uFrac * uScale;
            uvs[uvIdx + 1] = vArcCoord;
          }
        }

        const hasNextRow = i < n - 1;
        if (hasNextRow) {
          for (let j = 0; j < transverseSteps; j++) {
            const a = i * cols + j;
            const b = a + 1;
            const c = (i + 1) * cols + j;
            const d = c + 1;
            // 反時計回り（CCW: 上向き法線）
            indices.push(a, c, b, b, c, d);
          }
        }
      }

      const geom = new THREE.BufferGeometry();
      geom.setAttribute("position", new THREE.BufferAttribute(positions, 3));
      geom.setAttribute("normal", new THREE.BufferAttribute(normals, 3));
      geom.setAttribute("uv", new THREE.BufferAttribute(uvs, 2));
      geom.setIndex(indices);
      if (sampleY) {
        geom.computeVertexNormals();
      }
      geom.computeBoundingSphere();
      return geom;
    };

    // 2. 曲線アスファルト車道メッシュ（正確なメートルUVエンコーディング）
    const roadGeom = buildRibbonGeometry(
      -halfDriveable,
      halfDriveable,
      baseY + 0.001,
      1,
      0.05,
      0,
      0,
      true,
    );
    const roadMat = new JapaneseRoadMaterial({
      baseRoughness: 0.85,
      baseMetalness: 0.12,
      roadWidth: driveableWidth,
    });
    this.roadMaterials.push(roadMat);
    segmentMaterials.push(roadMat);
    const roadMesh = new THREE.Mesh(roadGeom, roadMat);
    roadMesh.name = "CurvedRoadway_Asphalt";
    roadMesh.receiveShadow = true;
    group.add(roadMesh);

    // 3. 統一車線プロファイル（SSOT）＆自動クリッピングによる曲線道路標示（中央線・車線境界線・右折ポケット導流帯・外側線）
    const defaultTrim = Math.min(18.0, totalSplineLength * 0.25);
    const startMarkingTrim = config.startTrimMeters ?? defaultTrim;
    const endMarkingTrim = config.endTrimMeters ?? defaultTrim;

    const catalogEntry =
      config.laneProfileOverride ?? lookupRoadLaneCatalogEntry(config.roadId ?? config.name);
    const laneProfile = buildRoadLaneProfile(config, totalSplineLength, {
      roadId: config.roadId ?? config.name ?? "curved-road",
      catalogEntry,
      startClearanceM: startMarkingTrim + 8.0,
      endClearanceM: endMarkingTrim + 8.0,
    });
    group.userData.laneProfile = laneProfile;

    // 共通フレーム補間（lanes/laneMarkingGeometry.ts と共有）
    const getInterpolatedFrame = (targetArc: number): RoadFrame =>
      interpolateRoadFrame(frames, targetArc);

    const buildDashedRibbonGeometry = (
      centerOffset: number,
      lineWidth: number,
      yHeight: number,
      dashLength = 5.0,
      gapLength = 5.0,
      arcStart = 0,
      arcEnd = totalSplineLength,
      excludeArcRanges: ReadonlyArray<readonly [number, number]> = [],
    ): THREE.BufferGeometry => {
      const batcher = new MarkingGeometryBatcher();
      addDashedRibbon(
        batcher,
        frames,
        Math.max(0, arcStart),
        Math.min(totalSplineLength, arcEnd),
        centerOffset,
        lineWidth,
        yHeight,
        evalY,
        {
          dashLength,
          gapLength,
          excludeArcRanges,
        },
      );
      return batcher.toBufferGeometry(Boolean(sampleY));
    };

    // 共有 3D ガラスビーズペイントマテリアル（RoadMarkings から単一インスタンスを共有しシェーダー複製を排除）
    const whiteLineMat = this.markings.getWhitePaintMaterial();
    const yellowPaintMat = this.markings.getYellowPaintMaterial();

    // 中央分離帯・縁石共通コンクリートマテリアル（SidewalkMaterialLibrary から共有）
    const curbMat = this.sidewalks.materials.getCurbMaterial();

    const buildArcRibbonGeometry = (
      offsetLeft: number,
      offsetRight: number,
      yHeight: number,
      arcStart: number,
      arcEnd: number,
      _uScale = 1,
      _vRepeatPerMeter = 0.2,
    ): THREE.BufferGeometry => {
      const batcher = new MarkingGeometryBatcher();
      addSolidRibbon(
        batcher,
        frames,
        arcStart,
        arcEnd,
        offsetLeft,
        offsetRight,
        yHeight,
        evalY,
        4.0,
      );
      return batcher.toBufferGeometry(Boolean(sampleY));
    };

    const buildCurvedSolidBoxRibbonGeometry = (
      offsetLeft: number,
      offsetRight: number,
      bottomY: number,
      topY: number,
      arcStart: number,
      arcEnd: number,
      vRepeatPerMeter = 1.0,
    ): THREE.BufferGeometry => {
      const spanArc = arcEnd - arcStart;
      const steps = Math.max(2, Math.min(240, Math.ceil(spanArc / 4.0)));
      const positions: number[] = [];
      const uvs: number[] = [];
      const indices: number[] = [];

      const pushQuad = (
        p0: [number, number, number],
        p1: [number, number, number],
        p2: [number, number, number],
        p3: [number, number, number],
        v0: number,
        v1: number,
      ): void => {
        const baseIdx = positions.length / 3;
        positions.push(...p0, ...p1, ...p2, ...p3);
        uvs.push(0, v0, 1, v0, 0, v1, 1, v1);
        indices.push(baseIdx, baseIdx + 2, baseIdx + 1, baseIdx + 1, baseIdx + 2, baseIdx + 3);
      };

      const sectionFrames: RoadFrame[] = [];
      for (let i = 0; i <= steps; i++) {
        sectionFrames.push(getInterpolatedFrame(arcStart + (spanArc * i) / steps));
      }

      const corner = (f: RoadFrame, off: number, y: number): [number, number, number] => {
        const px = f.pos.x + f.normal.x * off;
        const pz = f.pos.z + f.normal.z * off;
        return [px, evalY(px, pz, y), pz];
      };

      for (let i = 0; i < steps; i++) {
        const f0 = sectionFrames[i];
        const f1 = sectionFrames[i + 1];
        const v0 = f0.arcLen * vRepeatPerMeter;
        const v1 = f1.arcLen * vRepeatPerMeter;
        const tl0 = corner(f0, offsetLeft, topY);
        const tr0 = corner(f0, offsetRight, topY);
        const bl0 = corner(f0, offsetLeft, bottomY);
        const br0 = corner(f0, offsetRight, bottomY);
        const tl1 = corner(f1, offsetLeft, topY);
        const tr1 = corner(f1, offsetRight, topY);
        const bl1 = corner(f1, offsetLeft, bottomY);
        const br1 = corner(f1, offsetRight, bottomY);

        // 天面 (+Y)
        pushQuad(tl0, tr0, tl1, tr1, v0, v1);
        // 左側面 (-normal)
        pushQuad(tl0, tl1, bl0, bl1, v0, v1);
        // 右側面 (+normal)
        pushQuad(tr1, tr0, br1, br0, v1, v0);
      }

      // 始端・終端の木口蓋
      const fs = sectionFrames[0];
      pushQuad(
        corner(fs, offsetRight, topY),
        corner(fs, offsetLeft, topY),
        corner(fs, offsetRight, bottomY),
        corner(fs, offsetLeft, bottomY),
        0,
        1,
      );
      const fe = sectionFrames[steps];
      pushQuad(
        corner(fe, offsetLeft, topY),
        corner(fe, offsetRight, topY),
        corner(fe, offsetLeft, bottomY),
        corner(fe, offsetRight, bottomY),
        0,
        1,
      );

      const geom = new THREE.BufferGeometry();
      geom.setAttribute("position", new THREE.BufferAttribute(new Float32Array(positions), 3));
      geom.setAttribute("uv", new THREE.BufferAttribute(new Float32Array(uvs), 2));
      geom.setIndex(indices);
      geom.computeVertexNormals();
      geom.computeBoundingSphere();
      return geom;
    };

    type ExclusionZoneSpec = { x: number; z: number; radius: number };
    const medianExclusions: ReadonlyArray<ExclusionZoneSpec> = config.medianExclusionZones ?? [];
    const markingExclusions: ReadonlyArray<ExclusionZoneSpec> =
      config.markingExclusionZones ?? config.medianExclusionZones ?? [];
    const junctionPolygons = config.junctionPolygons ?? [];
    const crossingCorridors = config.crossingCorridors ?? [];
    const isPointNearPolygonEdgeOrInside = (
      px: number,
      pz: number,
      poly: ReadonlyArray<{ x: number; z: number }>,
      margin: number,
    ): boolean => {
      if (isPointInPolygon2D(px, pz, poly)) {
        return true;
      }
      if (margin <= 0 || poly.length < 2) {
        return false;
      }
      const marginSq = margin * margin;
      for (let i = 0; i < poly.length; i++) {
        const a = poly[i];
        const b = poly[(i + 1) % poly.length];
        const dx = b.x - a.x;
        const dz = b.z - a.z;
        const lenSq = dx * dx + dz * dz;
        const t =
          lenSq > 1e-8 ? Math.max(0, Math.min(1, ((px - a.x) * dx + (pz - a.z) * dz) / lenSq)) : 0;
        const projX = a.x + dx * t;
        const projZ = a.z + dz * t;
        const dSq = (px - projX) * (px - projX) + (pz - projZ) * (pz - projZ);
        if (dSq <= marginSq) {
          return true;
        }
      }
      return false;
    };

    const isPointInExclusion = (
      px: number,
      pz: number,
      zones: ReadonlyArray<ExclusionZoneSpec>,
      padding = 0,
    ): boolean =>
      zones.some((ex) => Math.hypot(px - ex.x, pz - ex.z) < ex.radius + padding) ||
      junctionPolygons.some((poly) => isPointNearPolygonEdgeOrInside(px, pz, poly, padding));

    const computeActiveArcIntervals = (
      trimStart: number,
      trimEnd: number,
      minSpanLength: number,
      zones: ReadonlyArray<ExclusionZoneSpec>,
      includeCorridorClip = false,
    ): Array<{ start: number; end: number }> => {
      // Why 3点プローブ ([-halfDriveable * 0.85, 0, +halfDriveable * 0.85]) を使うか:
      // 中心線 (0) だけで交差点ポリゴン判定すると、斜交進入する曲線道路の左右外側線・車線境界線・中央分離帯が
      // 交差点パッドの角に数メートル突き刺さり、交差点標示と衝突・乱立するため。
      const edgeProbe = Math.max(1.0, halfDriveable * 0.85);
      return computeClippedMarkingIntervals({
        frames,
        startArc: trimStart,
        endArc: totalSplineLength - trimEnd,
        minSpanLength,
        lateralProbeOffsets: [-edgeProbe, 0, edgeProbe],
        junctionPolygons,
        crossingCorridors: includeCorridorClip ? crossingCorridors : [],
        exclusionZones: zones,
        junctionPaddingM: 0.35,
      });
    };

    const subtractArcRanges = (
      baseIntervals: ReadonlyArray<{ start: number; end: number }>,
      cutRanges: ReadonlyArray<readonly [number, number]>,
      minLen = 6.0,
    ): Array<{ start: number; end: number }> => {
      const sortedCuts = [...cutRanges]
        .map(([a, b]) => [Math.min(a, b), Math.max(a, b)] as const)
        .sort((a, b) => a[0] - b[0]);
      const result: Array<{ start: number; end: number }> = [];
      for (const iv of baseIntervals) {
        let cursor = iv.start;
        for (const [cutStart, cutEnd] of sortedCuts) {
          if (cutEnd <= cursor || cutStart >= iv.end) {
            continue;
          }
          const clippedEnd = Math.min(iv.end, cutStart);
          if (clippedEnd - cursor >= minLen) {
            result.push({ start: cursor, end: clippedEnd });
          }
          cursor = Math.max(cursor, cutEnd);
        }
        if (iv.end - cursor >= minLen) {
          result.push({ start: cursor, end: iv.end });
        }
      }
      return result;
    };

    const activeRoadIntervals = computeActiveArcIntervals(
      startMarkingTrim,
      endMarkingTrim,
      4.0,
      markingExclusions,
    );
    const shouldAddCrosswalks = Boolean(config.hasCrosswalk || config.hasCrosswalks);
    const shouldAddStopLinesForSpan = config.hasStopLines ?? true;
    const lanesPerDir = config.lanesPerDirection;
    const curvedStopWidth = resolveStopLineWidth(lanesPerDir);
    const curvedStopOffsetFromCross =
      JAPANESE_ROAD_LAW_SPEC.crosswalk.curvedDepthM * 0.5 +
      JAPANESE_ROAD_LAW_SPEC.stopLine.distanceBeforeCrosswalkEdgeM +
      curvedStopWidth * 0.5;
    const curvedStopArcOffset = 3.5 + curvedStopOffsetFromCross;
    const curvedLongitudinalTrimOffset = curvedStopArcOffset + curvedStopWidth * 0.5 + 0.55;

    const getLongitudinalMarkingSpan = (
      iv: { start: number; end: number },
      ivIdx: number,
    ): { start: number; end: number } => {
      const ivLen = iv.end - iv.start;
      const isLongEnough = ivLen >= 28.0;
      if (!isLongEnough || (!shouldAddCrosswalks && !shouldAddStopLinesForSpan)) {
        return iv;
      }
      const shouldSkipStart = ivIdx === 0 && Boolean(config.skipStartCrosswalk);
      const shouldSkipEnd =
        ivIdx === activeRoadIntervals.length - 1 && Boolean(config.skipEndCrosswalk);
      const fStartCross = getInterpolatedFrame(iv.start + 3.5);
      const fStartStop = getInterpolatedFrame(iv.start + curvedStopArcOffset);
      const hasStartMarking =
        !shouldSkipStart &&
        ((shouldAddCrosswalks &&
          !isPointInExclusion(fStartCross.pos.x, fStartCross.pos.z, markingExclusions, 2.0)) ||
          (shouldAddStopLinesForSpan &&
            !isPointInExclusion(fStartStop.pos.x, fStartStop.pos.z, markingExclusions, 2.0)));
      const fEndCross = getInterpolatedFrame(iv.end - 3.5);
      const fEndStop = getInterpolatedFrame(iv.end - curvedStopArcOffset);
      const hasEndMarking =
        !shouldSkipEnd &&
        ((shouldAddCrosswalks &&
          !isPointInExclusion(fEndCross.pos.x, fEndCross.pos.z, markingExclusions, 2.0)) ||
          (shouldAddStopLinesForSpan &&
            !isPointInExclusion(fEndStop.pos.x, fEndStop.pos.z, markingExclusions, 2.0)));
      const trimmedStart = hasStartMarking ? iv.start + curvedLongitudinalTrimOffset : iv.start;
      const trimmedEnd = hasEndMarking ? iv.end - curvedLongitudinalTrimOffset : iv.end;
      return trimmedEnd - trimmedStart >= 4.0 ? { start: trimmedStart, end: trimmedEnd } : iv;
    };

    // 横断歩道・停止線・進路変更禁止黄色実線の配置対象を先に収集し、中央分離帯・白破線重複・歩道切下げスロープ・点字ブロック・ガードレール開口と 100% 同期させる
    const shouldAddStopLines = config.hasStopLines ?? true;
    interface CurvedApproachSpec {
      ivIdx: number;
      ivLen: number;
      name: string;
      sCross: number;
      sStop: number;
      isStart: boolean;
      hasCrosswalk: boolean;
      hasStopLine: boolean;
      ivStart: number;
      ivEnd: number;
    }
    const validCurvedApproaches: CurvedApproachSpec[] = [];
    const curvedCrosswalkArcs: number[] = [];
    const yellowNoLaneChangeByLane = new Map<string, Array<[number, number]>>();

    for (let ivIdx = 0; ivIdx < activeRoadIntervals.length; ivIdx++) {
      const iv = activeRoadIntervals[ivIdx];
      const ivLen = iv.end - iv.start;
      const isLongEnough = ivLen >= 28.0;
      if (!isLongEnough) {
        continue;
      }

      const rawApproaches = [
        {
          name: "Start",
          sCross: iv.start + 3.5,
          sStop: iv.start + curvedStopArcOffset,
          isStart: true,
        },
        {
          name: "End",
          sCross: iv.end - 3.5,
          sStop: iv.end - curvedStopArcOffset,
          isStart: false,
        },
      ];
      for (const app of rawApproaches) {
        const shouldSkipStart = app.isStart && ivIdx === 0 && Boolean(config.skipStartCrosswalk);
        const shouldSkipEnd =
          !app.isStart &&
          ivIdx === activeRoadIntervals.length - 1 &&
          Boolean(config.skipEndCrosswalk);
        if (shouldSkipStart || shouldSkipEnd) {
          continue;
        }

        const fCross = getInterpolatedFrame(app.sCross);
        const fStop = getInterpolatedFrame(app.sStop);
        // Why junctionPolygons 境界から 9.0m 以内の CurvedCrosswalk を抑止するか:
        // pendingIntersections 側（buildIntersection）が既に交差点外縁に横断歩道を描画しており、
        // 曲線道路側も iv.start+3.5 / iv.end-3.5 に横断歩道を描くと、斜交交差点の直近に
        // 軸平行と斜めの二重横断歩道（ハの字衝突）が発生するため。
        const isAdjacentToJunctionCrosswalk = junctionPolygons.some((poly) =>
          isPointNearPolygonEdgeOrInside(fCross.pos.x, fCross.pos.z, poly, 9.0),
        );
        const hasCrosswalk =
          shouldAddCrosswalks &&
          !isAdjacentToJunctionCrosswalk &&
          !isPointInExclusion(fCross.pos.x, fCross.pos.z, markingExclusions, 2.0);
        const hasStopLine =
          shouldAddStopLines &&
          !isPointInExclusion(fStop.pos.x, fStop.pos.z, markingExclusions, 2.0);

        if (hasCrosswalk) {
          curvedCrosswalkArcs.push(app.sCross);
        }

        const noLaneChangeLen = resolveNoLaneChangeSolidLength(ivLen);
        if (hasStopLine && lanesPerDir >= 2 && noLaneChangeLen > 0) {
          const sYellowStart = app.isStart
            ? app.sStop
            : Math.max(iv.start, app.sStop - noLaneChangeLen);
          const sYellowEnd = app.isStart
            ? Math.min(iv.end, app.sStop + noLaneChangeLen)
            : app.sStop;
          const yellowDirSign = app.isStart ? -1 : 1;
          for (let lane = 1; lane < lanesPerDir; lane++) {
            const key = `${yellowDirSign}_${lane}`;
            const list = yellowNoLaneChangeByLane.get(key) ?? [];
            list.push([sYellowStart - 0.6, sYellowEnd + 0.6]);
            yellowNoLaneChangeByLane.set(key, list);
          }
        }

        validCurvedApproaches.push({
          ivIdx,
          ivLen,
          name: app.name,
          sCross: app.sCross,
          sStop: app.sStop,
          isStart: app.isStart,
          hasCrosswalk,
          hasStopLine,
          ivStart: iv.start,
          ivEnd: iv.end,
        });
      }
    }

    const approachCutRanges: Array<[number, number]> = [];
    const curvedMedianCutOffset = curvedLongitudinalTrimOffset + 0.2;
    for (const app of validCurvedApproaches) {
      if (!app.hasCrosswalk && !app.hasStopLine) {
        continue;
      }
      if (app.isStart) {
        approachCutRanges.push([app.ivStart - 0.5, app.ivStart + curvedMedianCutOffset]);
      } else {
        approachCutRanges.push([app.ivEnd - curvedMedianCutOffset, app.ivEnd + 0.5]);
      }
    }

    // 右折ポケット（導流帯ゼブラ＋右折専用レーン拡幅）区間をプロファイル（SSOT）から抽出し、
    // 中央分離帯・通常中央線・通常車線境界線と重ならないよう除外範囲を同期算出する
    const chevronArcRanges: Array<[number, number]> = [];
    const pocketArcRanges: Array<[number, number]> = [];
    const chevronSections = laneProfile.sections.filter(
      (sec) => sec.centerFeature === "zebra_chevron",
    );
    const pocketSections = laneProfile.sections.filter((sec) =>
      Boolean(sec.hasRightTurnPocketInbound || sec.hasRightTurnPocketOncoming),
    );
    for (const cs of chevronSections) {
      chevronArcRanges.push([cs.sStart - 0.5, cs.sEnd + 0.5]);
    }
    for (const ps of pocketSections) {
      pocketArcRanges.push([ps.sStart - 0.5, ps.sEnd + 0.5]);
    }

    // 中央分離帯区間（medianWidth > 0 のときは交差点開口部・排他半径・横断歩道/停止線・右折ポケット/導流帯を除いた立体中央分離帯アイランドを構築）
    const hasRaisedMedian = medianW > 0;
    const medianHeight = Math.max(0.16, config.curbHeight + 0.02);
    const rawMedianIntervals = hasRaisedMedian
      ? computeActiveArcIntervals(startMarkingTrim, endMarkingTrim, 8.0, medianExclusions, false)
      : [];
    const medianIntervals = hasRaisedMedian
      ? subtractArcRanges(
          rawMedianIntervals,
          [...approachCutRanges, ...chevronArcRanges, ...pocketArcRanges],
          6.0,
        )
      : [];

    // 右折ポケット手前の中央ゼブラ導流帯（指示標示 208の2）をスプライン曲線追従バッチメッシュで描画
    if (chevronSections.length > 0) {
      let chevronIdx = 0;
      for (const cs of chevronSections) {
        for (let ivIdx = 0; ivIdx < activeRoadIntervals.length; ivIdx++) {
          const span = getLongitudinalMarkingSpan(activeRoadIntervals[ivIdx], ivIdx);
          const s0 = Math.max(span.start, cs.sStart);
          const s1 = Math.min(span.end, cs.sEnd);
          if (s1 - s0 < 4.5) {
            continue;
          }
          const targetHalfW = Math.max(0.75, Math.min(1.6, cs.medianWidth * 0.5 + 0.35));
          const chevBatcher = new MarkingGeometryBatcher();
          addChevronZebraZone(
            chevBatcher,
            frames,
            s0,
            s1,
            (arc) => {
              const t = Math.max(0, Math.min(1, (arc - s0) / Math.max(0.5, s1 - s0)));
              return 0.45 + (targetHalfW - 0.45) * Math.sin(t * Math.PI * 0.5);
            },
            baseY + MARKING_Y_LAYERS.zebraChevron,
            evalY,
          );
          if (chevBatcher.vertexCount > 0) {
            const chevMesh = new THREE.Mesh(
              chevBatcher.toBufferGeometry(Boolean(sampleY)),
              whiteLineMat,
            );
            chevMesh.name = `CurvedChevron_GuideZone_${chevronIdx++}`;
            chevMesh.userData.markingType = "ZebraZone";
            chevMesh.userData.paintColor = "white";
            chevMesh.receiveShadow = true;
            group.add(chevMesh);
          }
        }
      }
    }

    // 右折専用ポケット区間の進路変更禁止黄色実線＆右折専用矢印（既存 halfDriveableWidth 不変のまま内側に収める）
    if (pocketSections.length > 0) {
      let pocketIdx = 0;
      for (const ps of pocketSections) {
        for (let ivIdx = 0; ivIdx < activeRoadIntervals.length; ivIdx++) {
          const span = getLongitudinalMarkingSpan(activeRoadIntervals[ivIdx], ivIdx);
          const s0 = Math.max(span.start, ps.sStart);
          const s1 = Math.min(span.end, ps.sEnd);
          if (s1 - s0 < 6.0) {
            continue;
          }
          const midS = (s0 + s1) * 0.5;
          const evalCross = evaluateLaneCrossSectionAt(laneProfile, midS);
          const pocketDirs: Array<"inbound" | "oncoming"> = [];
          if (ps.hasRightTurnPocketInbound) {
            pocketDirs.push("inbound");
          }
          if (ps.hasRightTurnPocketOncoming) {
            pocketDirs.push("oncoming");
          }

          for (const dir of pocketDirs) {
            const lanes = dir === "inbound" ? evalCross.inboundLanes : evalCross.oncomingLanes;
            const rtSlot = lanes[0];
            if (!rtSlot) {
              continue;
            }
            // 右折ポケットと直進車線を仕切る黄色実線（進路変更禁止 102の2）
            const yellowGeom = buildArcRibbonGeometry(
              rtSlot.outerOffset - 0.08,
              rtSlot.outerOffset + 0.08,
              baseY + MARKING_Y_LAYERS.longitudinal + 0.002,
              s0,
              s1,
            );
            const yellowMesh = new THREE.Mesh(yellowGeom, yellowPaintMat);
            yellowMesh.name = `CurvedMarking_RightTurnPocketYellow_${dir}_${pocketIdx++}`;
            yellowMesh.userData.markingType = "LaneDivider";
            yellowMesh.userData.isNoLaneChangeYellow = true;
            yellowMesh.receiveShadow = true;
            group.add(yellowMesh);

            // 右折専用車線の路面「→」矢印
            const fArrow = getInterpolatedFrame(midS);
            const arrowYaw =
              dir === "oncoming"
                ? Math.atan2(fArrow.tangent.x, fArrow.tangent.z)
                : Math.atan2(-fArrow.tangent.x, -fArrow.tangent.z);
            const ax = fArrow.pos.x + fArrow.normal.x * rtSlot.centerOffset;
            const az = fArrow.pos.z + fArrow.normal.z * rtSlot.centerOffset;
            const rtArrow = this.markings.createLaneArrowMarking(ax, az, "right", arrowYaw);
            const arrowGroundY = sampleY ? sampleY(ax, az) : 0;
            rtArrow.position.y = arrowGroundY + baseY + MARKING_Y_LAYERS.transverseAndSymbols;
            if (sampleY) {
              this.drapeObjectOverElevation(rtArrow, 0, 0, sampleY, arrowGroundY);
            }
            group.add(rtArrow);
          }
        }
      }
    }

    if (hasRaisedMedian) {
      const halfMed = medianW * 0.5;
      const curbBorder = Math.min(0.18, halfMed * 0.35);
      // Why brighter concrete grey (0xb8c2cf): 0x475569 blended into asphalt and made raised medians look like dark voids.
      const medianTopMat = new THREE.MeshStandardMaterial({
        color: 0xa4a29c,
        roughness: 0.72,
        metalness: 0.06,
      });
      applyCurb3DTexture(medianTopMat);

      for (let ivIdx = 0; ivIdx < medianIntervals.length; ivIdx++) {
        const iv = medianIntervals[ivIdx];
        const curbIslandGeom = buildCurvedSolidBoxRibbonGeometry(
          -halfMed,
          halfMed,
          baseY,
          baseY + medianHeight,
          iv.start,
          iv.end,
        );
        const curbIslandMesh = new THREE.Mesh(curbIslandGeom, curbMat);
        curbIslandMesh.name = `CurvedCentralMedian_Curb_${ivIdx}`;
        curbIslandMesh.castShadow = true;
        curbIslandMesh.receiveShadow = true;
        group.add(curbIslandMesh);

        const capWidth = halfMed - curbBorder;
        if (capWidth > 0.1) {
          const capGeom = buildCurvedSolidBoxRibbonGeometry(
            -capWidth,
            capWidth,
            baseY + medianHeight - 0.01,
            baseY + medianHeight + 0.012,
            iv.start + 0.15,
            iv.end - 0.15,
          );
          const capMesh = new THREE.Mesh(capGeom, medianTopMat);
          capMesh.name = `CurvedCentralMedian_Deck_${ivIdx}`;
          capMesh.receiveShadow = true;
          group.add(capMesh);
        }

        // 中央分離帯の両側白実線
        for (const sideSign of [-1, 1]) {
          const lineCenter = sideSign * (halfMed + 0.22);
          const lineGeom = buildArcRibbonGeometry(
            lineCenter - 0.075,
            lineCenter + 0.075,
            baseY + 0.02,
            iv.start,
            iv.end,
            1,
            0.2,
          );
          const lineMesh = new THREE.Mesh(lineGeom, whiteLineMat);
          lineMesh.name = `CurvedMarking_MedianEdge_${sideSign > 0 ? "R" : "L"}_${ivIdx}`;
          lineMesh.userData.paintColor = "white";
          lineMesh.receiveShadow = true;
          group.add(lineMesh);
        }

        // 視線誘導ガイドポスト（全周反射＋両面円形ヘッドを中央分離帯天端へ確実に接地設置）
        for (let postArc = iv.start + 2.5; postArc <= iv.end - 2.5; postArc += 28.0) {
          const postFrame = getInterpolatedFrame(postArc);
          const delin = this.props.signs.createMedianGuidePost(postFrame.pos.x, postFrame.pos.z);
          delin.position.y = evalY(postFrame.pos.x, postFrame.pos.z, baseY + medianHeight);
          delin.rotation.y = Math.atan2(postFrame.tangent.x, postFrame.tangent.z);
          delin.userData.lodDetailTier = "medium";
          group.add(delin);
        }
      }
    } else {
      // 中央線（立体分離帯なしの道路: RoadLaneProfile.centerFeature を単一真実源として描画）
      const baseCenterFeature = laneProfile.sections[0]?.centerFeature ?? "none";
      const hasCenterLine = (config.hasCenterLine ?? true) && baseCenterFeature !== "none";
      const isDoubleYellow = baseCenterFeature === "double_yellow";
      const isDoubleWhite = baseCenterFeature === "double_white";
      const isMultiLaneCurved = baseCenterFeature === "white_solid";
      const isSingleLaneYellow = baseCenterFeature === "yellow_solid";
      const isSingleLaneDashed = baseCenterFeature === "white_dashed";
      const centerLineCutRanges = [...chevronArcRanges];
      if (hasCenterLine && isSingleLaneDashed) {
        for (let ivIdx = 0; ivIdx < activeRoadIntervals.length; ivIdx++) {
          const iv = getLongitudinalMarkingSpan(activeRoadIntervals[ivIdx], ivIdx);
          const centerDashGeom = buildDashedRibbonGeometry(
            0,
            JAPANESE_ROAD_LAW_SPEC.centerLine.standardWidthM,
            baseY + MARKING_Y_LAYERS.longitudinal,
            JAPANESE_ROAD_LAW_SPEC.centerLine.dashLengthM,
            JAPANESE_ROAD_LAW_SPEC.centerLine.gapLengthM,
            iv.start,
            iv.end,
            centerLineCutRanges,
          );
          if (centerDashGeom.attributes.position && centerDashGeom.attributes.position.count > 0) {
            const centerDashMesh = new THREE.Mesh(centerDashGeom, whiteLineMat);
            centerDashMesh.name = `CurvedMarking_WhiteDashedCenter_${ivIdx}`;
            centerDashMesh.userData.markingType = "CenterLine";
            centerDashMesh.userData.paintColor = "white";
            centerDashMesh.receiveShadow = true;
            group.add(centerDashMesh);
          }
        }
      }
      if (hasCenterLine && isDoubleWhite) {
        const lw = JAPANESE_ROAD_LAW_SPEC.centerLine.doubleWhiteLineWidthM;
        const halfGap = JAPANESE_ROAD_LAW_SPEC.centerLine.doubleWhiteGapM * 0.5;
        for (let ivIdx = 0; ivIdx < activeRoadIntervals.length; ivIdx++) {
          const baseSpan = getLongitudinalMarkingSpan(activeRoadIntervals[ivIdx], ivIdx);
          const subSpans = subtractArcRanges([baseSpan], centerLineCutRanges, 3.0);
          for (const iv of subSpans) {
            for (const [tag, offL, offR] of [
              ["L", -(halfGap + lw), -halfGap],
              ["R", halfGap, halfGap + lw],
            ] as const) {
              const dwGeom = buildArcRibbonGeometry(
                offL,
                offR,
                baseY + MARKING_Y_LAYERS.longitudinal,
                iv.start,
                iv.end,
                1,
                0.2,
              );
              const dwMesh = new THREE.Mesh(dwGeom, whiteLineMat);
              dwMesh.name = `CurvedMarking_DoubleWhiteCenter_${tag}_${ivIdx}`;
              dwMesh.userData.markingType = "CenterLine";
              dwMesh.userData.paintColor = "white";
              dwMesh.receiveShadow = true;
              group.add(dwMesh);
            }
          }
        }
      } else if (hasCenterLine && isDoubleYellow) {
        for (let ivIdx = 0; ivIdx < activeRoadIntervals.length; ivIdx++) {
          const baseSpan = getLongitudinalMarkingSpan(activeRoadIntervals[ivIdx], ivIdx);
          const subSpans = subtractArcRanges([baseSpan], centerLineCutRanges, 3.0);
          for (const iv of subSpans) {
            for (const [tag, offL, offR] of [
              ["L", -0.22, -0.07],
              ["R", 0.07, 0.22],
            ] as const) {
              const yellowGeom = buildArcRibbonGeometry(
                offL,
                offR,
                baseY + MARKING_Y_LAYERS.longitudinal,
                iv.start,
                iv.end,
                1,
                0.2,
              );
              const yellowMesh = new THREE.Mesh(yellowGeom, yellowPaintMat);
              yellowMesh.name = `CurvedMarking_DoubleYellowCenter_${tag}_${ivIdx}`;
              yellowMesh.userData.markingType = "CenterLine";
              yellowMesh.userData.paintColor = "yellow";
              yellowMesh.receiveShadow = true;
              group.add(yellowMesh);
            }
          }
        }
      } else {
        const shouldDrawCenterLine = hasCenterLine && (isMultiLaneCurved || isSingleLaneYellow);
        if (shouldDrawCenterLine) {
          const centerMat = isMultiLaneCurved ? whiteLineMat : yellowPaintMat;

          for (let ivIdx = 0; ivIdx < activeRoadIntervals.length; ivIdx++) {
            const baseSpan = getLongitudinalMarkingSpan(activeRoadIntervals[ivIdx], ivIdx);
            const subSpans = subtractArcRanges([baseSpan], centerLineCutRanges, 3.0);
            for (const iv of subSpans) {
              const centerGeom = buildArcRibbonGeometry(
                -0.09,
                0.09,
                baseY + MARKING_Y_LAYERS.longitudinal,
                iv.start,
                iv.end,
                1,
                0.2,
              );
              const centerLineMesh = new THREE.Mesh(centerGeom, centerMat);
              centerLineMesh.name = isMultiLaneCurved
                ? `CurvedMarking_WhiteCenter_${ivIdx}`
                : `CurvedMarking_YellowCenter_${ivIdx}`;
              centerLineMesh.userData.markingType = "CenterLine";
              centerLineMesh.userData.paintColor = isMultiLaneCurved ? "white" : "yellow";
              centerLineMesh.receiveShadow = true;
              group.add(centerLineMesh);
            }
          }
        }
      }
    }

    // 路肩外側線（実線: 交差点開口区間で分割）
    const hasShoulderLines = config.hasShoulderLines ?? true;
    if (hasShoulderLines) {
      const shoulderOffset = halfDriveable - config.shoulderWidth;
      for (const sideSign of [-1, 1]) {
        const centerOff = sideSign * shoulderOffset;
        for (let ivIdx = 0; ivIdx < activeRoadIntervals.length; ivIdx++) {
          const iv = getLongitudinalMarkingSpan(activeRoadIntervals[ivIdx], ivIdx);
          const edgeGeom = buildArcRibbonGeometry(
            centerOff - 0.075,
            centerOff + 0.075,
            baseY + 0.019,
            iv.start,
            iv.end,
            1,
            0.2,
          );
          const edgeMesh = new THREE.Mesh(edgeGeom, whiteLineMat);
          edgeMesh.name = `CurvedMarking_Shoulder_${sideSign > 0 ? "L" : "R"}_${ivIdx}`;
          edgeMesh.userData.markingType = "ShoulderLine";
          edgeMesh.receiveShadow = true;
          group.add(edgeMesh);
        }
      }
    }

    // 複数車線時の破線レーン境界線（スプライン追従リボンメッシュ：進路変更禁止黄色実線＆右折ポケット区間を除外）
    const hasMultiLaneDashed = config.hasWhiteDashedLines && config.lanesPerDirection > 1;
    if (hasMultiLaneDashed) {
      for (const dirSign of [-1, 1]) {
        for (let lane = 1; lane < config.lanesPerDirection; lane++) {
          const laneOffset = dirSign * (medianW / 2 + lane * config.laneWidth);
          const yellowExclusions: Array<readonly [number, number]> = [
            ...(yellowNoLaneChangeByLane.get(`${dirSign}_${lane}`) ?? []),
            ...pocketArcRanges,
          ];
          for (let ivIdx = 0; ivIdx < activeRoadIntervals.length; ivIdx++) {
            const iv = getLongitudinalMarkingSpan(activeRoadIntervals[ivIdx], ivIdx);
            const dashedGeom = buildDashedRibbonGeometry(
              laneOffset,
              0.15,
              baseY + MARKING_Y_LAYERS.longitudinal,
              5.0,
              5.0,
              iv.start,
              iv.end,
              yellowExclusions,
            );
            if (dashedGeom.attributes.position && dashedGeom.attributes.position.count > 0) {
              const dashMesh = new THREE.Mesh(dashedGeom, whiteLineMat);
              dashMesh.name = `CurvedMarking_LaneDivider_${dirSign > 0 ? "R" : "L"}_${lane}_${ivIdx}`;
              dashMesh.userData.markingType = "LaneDivider";
              dashMesh.receiveShadow = true;
              group.add(dashMesh);
            }
          }
        }
      }
    }

    // 4〜5. 統一歩道システム（片側独立クリッピング・地形追従歩道・切下げ縁石・L型側溝・バッチ雨水集水桝・斜面密着点字ブロック・横断歩道開口バッチ防護柵）
    const hasGuardrails = Boolean(config.hasGuardrails);
    const curvedSidewalkRes = this.sidewalks.buildCurvedRoadSidewalks({
      group,
      config,
      cross,
      frames,
      totalSplineLength,
      getInterpolatedFrame,
      activeRoadIntervals,
      curvedCrosswalkArcs,
      startMarkingTrim,
      endMarkingTrim,
      baseY,
      sampleY,
      evalY,
      brailleMaterial: this.markings.getBrailleTileMaterial(),
    });
    this.registerPuddleMaterials(curvedSidewalkRes.puddleMaterials);
    segmentPuddleMaterials.push(...curvedSidewalkRes.puddleMaterials);
    const {
      leftSidewalkIntervals,
      rightSidewalkIntervals,
      leftGuardrailIntervals,
      rightGuardrailIntervals,
    } = curvedSidewalkRes;

    // 6. 交差点アプローチ標示・横断歩道（バッチ統合）・停止線・細街路「止まれ」・進行方向矢印（SSOT）・制限速度ペイント・マンホール・信号機
    const hasStopTextApproaches = Boolean(
      config.hasStopText ||
      laneProfile.sections.some(
        (sec) =>
          sec.inboundLanes.some((l) => l.hasStopText) ||
          sec.oncomingLanes.some((l) => l.hasStopText),
      ),
    );

    for (const app of validCurvedApproaches) {
      const fCross = getInterpolatedFrame(app.sCross);
      if (app.hasCrosswalk) {
        const zebraStartOff = -halfDriveable + 1.0;
        const zebraEndOff = halfDriveable - 1.0;
        const stripeOffsets: number[] = [];
        for (let off = zebraStartOff; off <= zebraEndOff; off += 0.9) {
          stripeOffsets.push(off);
        }
        // 斜め幹線道路（明治通り 46° 等）で横断歩道全体の AABB が過剰に膨らむのを防ぐため、
        // 3 本単位のコンパクトバッチで結合してフラスタムカリング＆Box3 精度とドローコール削減を両立する。
        const clusterSize = 3;
        for (
          let cStart = 0, clusterIdx = 0;
          cStart < stripeOffsets.length;
          cStart += clusterSize, clusterIdx++
        ) {
          const cwBatcher = new MarkingGeometryBatcher();
          const slice = stripeOffsets.slice(cStart, cStart + clusterSize);
          for (const off of slice) {
            const zx = fCross.pos.x + fCross.normal.x * off;
            const zz = fCross.pos.z + fCross.normal.z * off;
            cwBatcher.addOrientedRect(
              zx,
              zz,
              fCross.tangent.x,
              fCross.tangent.z,
              0.45,
              3.6,
              baseY + MARKING_Y_LAYERS.transverseAndSymbols,
              evalY,
              sampleY ? 3 : 1,
            );
          }
          if (cwBatcher.vertexCount > 0) {
            const zebraMesh = new THREE.Mesh(
              cwBatcher.toBufferGeometry(Boolean(sampleY)),
              whiteLineMat,
            );
            zebraMesh.name = `CurvedCrosswalk_${app.name}_${app.ivIdx}_${clusterIdx}`;
            zebraMesh.userData.markingType = "CrosswalkStripe";
            zebraMesh.receiveShadow = true;
            group.add(zebraMesh);
          }
        }
      }

      if (app.hasStopLine) {
        const isStartApproach = app.isStart;
        const stopOffLeft = isStartApproach ? -halfDriveable + 0.5 : Math.max(0.1, medianW * 0.5);
        const stopOffRight = isStartApproach ? -Math.max(0.1, medianW * 0.5) : halfDriveable - 0.5;
        const curvedStopHalfW = resolveStopLineWidth(lanesPerDir) * 0.5;

        const stopGeom = buildArcRibbonGeometry(
          stopOffLeft,
          stopOffRight,
          baseY + MARKING_Y_LAYERS.transverseAndSymbols,
          app.sStop - curvedStopHalfW,
          app.sStop + curvedStopHalfW,
          1,
          0.2,
        );
        const stopMesh = new THREE.Mesh(stopGeom, whiteLineMat);
        stopMesh.name = `CurvedStopLine_${app.name}_${app.ivIdx}`;
        stopMesh.userData.markingType = "StopLine";
        stopMesh.receiveShadow = true;
        group.add(stopMesh);

        // 細街路の一時停止線手前「止まれ」法定路面文字標示
        if (hasStopTextApproaches) {
          const sStopText = isStartApproach ? app.sStop + 3.2 : app.sStop - 3.2;
          const isStopTextInSpan = sStopText >= app.ivStart + 1.5 && sStopText <= app.ivEnd - 1.5;
          if (isStopTextInSpan) {
            const fStopText = getInterpolatedFrame(sStopText);
            const stopTextYaw = isStartApproach
              ? Math.atan2(fStopText.tangent.x, fStopText.tangent.z)
              : Math.atan2(-fStopText.tangent.x, -fStopText.tangent.z);
            const laneOff = isStartApproach
              ? -(medianW * 0.5 + 0.5 * config.laneWidth)
              : +(medianW * 0.5 + 0.5 * config.laneWidth);
            const stx = fStopText.pos.x + fStopText.normal.x * laneOff;
            const stz = fStopText.pos.z + fStopText.normal.z * laneOff;
            const stopTextMesh = this.markings.createStopTextRoadMarking(stx, stz, stopTextYaw);
            const stGroundY = sampleY ? sampleY(stx, stz) : 0;
            stopTextMesh.position.y = stGroundY + baseY + MARKING_Y_LAYERS.transverseAndSymbols;
            if (sampleY) {
              this.drapeObjectOverElevation(stopTextMesh, 0, 0, sampleY, stGroundY);
            }
            group.add(stopTextMesh);
          }
        }

        const canAddArrows = lanesPerDir >= 2 && app.ivLen >= 42.0;
        if (canAddArrows) {
          const arrowOffsets = JAPANESE_ROAD_LAW_SPEC.laneArrow.distancesBeforeStopLineM;
          for (const arrDist of arrowOffsets) {
            const sArrow = isStartApproach ? app.sStop + arrDist : app.sStop - arrDist;
            const isArrowInSpan = sArrow >= app.ivStart && sArrow <= app.ivEnd;
            if (!isArrowInSpan) {
              continue;
            }
            // 右折ポケット専用区間内は専用矢印ビルダーに任せて二重配置を防ぐ
            const isInsidePocket = pocketArcRanges.some(([p0, p1]) => sArrow >= p0 && sArrow <= p1);
            if (isInsidePocket) {
              continue;
            }
            const fArrow = getInterpolatedFrame(sArrow);
            const isArrowBlocked = isPointInExclusion(
              fArrow.pos.x,
              fArrow.pos.z,
              markingExclusions,
              2.0,
            );
            if (isArrowBlocked) {
              continue;
            }
            const arrowYaw = isStartApproach
              ? Math.atan2(fArrow.tangent.x, fArrow.tangent.z)
              : Math.atan2(-fArrow.tangent.x, -fArrow.tangent.z);

            const arrowCross = evaluateLaneCrossSectionAt(laneProfile, sArrow);
            const targetLanes = isStartApproach
              ? arrowCross.oncomingLanes
              : arrowCross.inboundLanes;

            for (const slot of targetLanes) {
              const ax = fArrow.pos.x + fArrow.normal.x * slot.centerOffset;
              const az = fArrow.pos.z + fArrow.normal.z * slot.centerOffset;
              const arrowMesh = this.markings.createLaneArrowMarking(ax, az, slot.arrow, arrowYaw);
              const arrowGroundY = sampleY ? sampleY(ax, az) : 0;
              arrowMesh.position.y = arrowGroundY + baseY + MARKING_Y_LAYERS.transverseAndSymbols;
              if (sampleY) {
                this.drapeObjectOverElevation(arrowMesh, 0, 0, sampleY, arrowGroundY);
              }
              group.add(arrowMesh);
            }
          }
        }

        const yellowSolidLen = resolveNoLaneChangeSolidLength(app.ivLen);
        const canAddYellowSolid = lanesPerDir >= 2 && yellowSolidLen > 0;
        if (canAddYellowSolid) {
          const sYellowStart = isStartApproach
            ? app.sStop
            : Math.max(app.ivStart, app.sStop - yellowSolidLen);
          const sYellowEnd = isStartApproach
            ? Math.min(app.ivEnd, app.sStop + yellowSolidLen)
            : app.sStop;
          const yellowSubSpans = subtractArcRanges(
            [{ start: sYellowStart, end: sYellowEnd }],
            pocketArcRanges,
            3.0,
          );
          for (const ys of yellowSubSpans) {
            for (let lane = 1; lane < lanesPerDir; lane++) {
              const laneDivOff = isStartApproach
                ? -(medianW * 0.5 + lane * config.laneWidth)
                : +(medianW * 0.5 + lane * config.laneWidth);
              const yellowDivGeom = buildArcRibbonGeometry(
                laneDivOff - 0.075,
                laneDivOff + 0.075,
                baseY + MARKING_Y_LAYERS.transverseAndSymbols,
                ys.start,
                ys.end,
                1,
                0.2,
              );
              const yellowDivMesh = new THREE.Mesh(yellowDivGeom, yellowPaintMat);
              yellowDivMesh.name = `CurvedMarking_YellowNoLaneChange_${app.name}_${lane}_${app.ivIdx}`;
              yellowDivMesh.userData.markingType = "LaneDivider";
              yellowDivMesh.userData.isNoLaneChangeYellow = true;
              yellowDivMesh.receiveShadow = true;
              group.add(yellowDivMesh);
            }
          }
        }
      }
    }

    for (let ivIdx = 0; ivIdx < activeRoadIntervals.length; ivIdx++) {
      const iv = activeRoadIntervals[ivIdx];
      const ivLen = iv.end - iv.start;
      const isLongEnough = ivLen >= 28.0;
      if (!isLongEnough) {
        continue;
      }

      // 制限速度ペイント (区間中央付近)
      const canAddSpeedLimit = ivLen >= 55.0;
      if (canAddSpeedLimit) {
        const sMid = (iv.start + iv.end) * 0.5;
        const fMid = getInterpolatedFrame(sMid);
        const speedVal = config.speedLimitSign ?? (lanesPerDir >= 3 ? 50 : 40);

        for (const dirSign of [-1, 1]) {
          const isReverse = dirSign < 0;
          const speedYaw = isReverse
            ? Math.atan2(fMid.tangent.x, fMid.tangent.z)
            : Math.atan2(-fMid.tangent.x, -fMid.tangent.z);
          const speedLaneOff = dirSign * (medianW * 0.5 + 0.5 * config.laneWidth);
          const sx = fMid.pos.x + fMid.normal.x * speedLaneOff;
          const sz = fMid.pos.z + fMid.normal.z * speedLaneOff;
          const speedMarking = this.markings.createSpeedLimitRoadMarking(
            sx,
            sz,
            speedVal,
            speedYaw,
          );
          const speedGroundY = sampleY ? sampleY(sx, sz) : 0;
          speedMarking.position.y = speedGroundY + baseY + 0.025;
          if (sampleY) {
            this.drapeObjectOverElevation(speedMarking, 0, 0, sampleY, speedGroundY);
          }
          group.add(speedMarking);
        }
      }

      // マンホール＆雨水ますグレーチング
      const hasManholes = Boolean(config.hasManholes);
      if (hasManholes) {
        for (let s = iv.start + 14.0; s <= iv.end - 14.0; s += 28.0) {
          const fProp = getInterpolatedFrame(s);
          const mhStep = Math.floor(s / 28.0);
          const isEvenStep = mhStep % 2 === 0;
          const mhOff = (isEvenStep ? 1 : -1) * (halfDriveable * 0.5);
          const mhX = fProp.pos.x + fProp.normal.x * mhOff;
          const mhZ = fProp.pos.z + fProp.normal.z * mhOff;
          const mh = this.props.createManhole(mhX, mhZ);
          mh.position.y = evalY(mhX, mhZ, baseY + 0.005);
          group.add(mh);

          for (const side of [-1, 1]) {
            const gutterOff = side * (halfDriveable - 0.35);
            const gX = fProp.pos.x + fProp.normal.x * gutterOff;
            const gZ = fProp.pos.z + fProp.normal.z * gutterOff;
            const grating = this.props.createGrating(gX, gZ);
            grating.position.y = evalY(gX, gZ, baseY + 0.005);
            grating.rotation.y = Math.atan2(fProp.tangent.x, fProp.tangent.z);
            group.add(grating);
          }
        }
      }

      // 信号機 (始端・終端の外側歩道上)
      const hasTrafficLights = Boolean(config.hasTrafficLights) && ivLen >= 35.0;
      if (hasTrafficLights) {
        const lightApps = [
          { s: iv.start + 4.5, sideSign: -1 },
          { s: iv.end - 4.5, sideSign: 1 },
        ];
        for (const la of lightApps) {
          const fLight = getInterpolatedFrame(la.s);
          const lightOff = la.sideSign * (halfDriveable + 1.25);
          const lightPosX = fLight.pos.x + fLight.normal.x * lightOff;
          const lightPosZ = fLight.pos.z + fLight.normal.z * lightOff;
          const isLightBlocked = isPointInExclusion(lightPosX, lightPosZ, markingExclusions, 3.0);
          if (isLightBlocked) {
            continue;
          }

          // Why +tangent for sideSign < 0 / -tangent for sideSign > 0:
          // fLight.normal = (tz, -tx) = leftNormal2D(tangent) のため、+normal 歩道柱では
          // world(local +X) = -normal（車道側張り出し）かつ正面 -tangent となる atan2(-tx, -tz)、
          // -normal 歩道柱では world(local +X) = +normal かつ正面 +tangent となる atan2(+tx, +tz) が正対角になる。
          const lightYaw =
            la.sideSign < 0
              ? Math.atan2(fLight.tangent.x, fLight.tangent.z)
              : Math.atan2(-fLight.tangent.x, -fLight.tangent.z);

          const managedTl = this.props.createManagedTrafficLight(
            lightPosX,
            lightPosZ,
            lightYaw,
            {
              activeSignal: "green",
              showArrowSignal: lanesPerDir >= 2,
              intersectionNameJa: config.name,
              armLengthMeters: resolveAdaptiveArmLength(driveableWidth),
              includePointLight: false,
            },
            {
              id: `curved_${config.roadId ?? config.name ?? "road"}_${ivIdx}_${la.sideSign}`,
              intersectionId: `curved_${config.roadId ?? config.name ?? "road"}_${ivIdx}`,
              axisGroup: "axis_a",
            },
          );
          this.props.signalController.registerSignal(managedTl.handle);
          const signalGroundY = evalY(lightPosX, lightPosZ, baseY);
          managedTl.group.position.y = signalGroundY;
          group.add(managedTl.group);

          // 曲線道路の信号支柱にも物理コライダーを付与してすり抜けを防止する
          const hasCyl = typeof rapier.ColliderDesc.cylinder === "function";
          const signalPoleBody = physicsWorld.createRigidBody(
            rapier.RigidBodyDesc.fixed().setTranslation(lightPosX, signalGroundY + 2.5, lightPosZ),
          );
          const signalPoleDesc = (
            hasCyl
              ? rapier.ColliderDesc.cylinder(2.5, 0.16)
              : rapier.ColliderDesc.cuboid(0.16, 2.5, 0.16)
          )
            .setFriction(0.4)
            .setRestitution(0.12);
          const signalPoleCol = physicsWorld.createCollider(signalPoleDesc, signalPoleBody);
          segmentColliders.push(signalPoleCol);
          if (typeof signalPoleCol?.handle === "number") {
            obstacleColliderHandles.push(signalPoleCol.handle);
          }
        }
      }
    }

    // 7. 物理エンジンの路面コライダー（連続Terrain Trimesh時は抑止）＆片側歩道・ガードレール開口同期済み立体コライダー
    const createFixedChordBody = (p0: THREE.Vector3, p1: THREE.Vector3) => {
      const segDx = p1.x - p0.x;
      const segDz = p1.z - p0.z;
      const segLen = Math.hypot(segDx, segDz);
      const isTooShort = segLen < 0.5;
      if (isTooShort) {
        return null;
      }
      const p0y = evalY(p0.x, p0.z, baseY);
      const p1y = evalY(p1.x, p1.z, baseY);
      const midX = (p0.x + p1.x) * 0.5;
      const midY = (p0y + p1y) * 0.5;
      const midZ = (p0.z + p1.z) * 0.5;
      const yaw = Math.atan2(segDx, segDz);
      const slopePitch = sampleY ? -Math.atan2(p1y - p0y, segLen) : 0;
      const chordQuat = new THREE.Quaternion().setFromEuler(
        new THREE.Euler(slopePitch, yaw, 0, "YXZ"),
      );
      const bodyDesc = rapier.RigidBodyDesc.fixed()
        .setTranslation(midX, midY, midZ)
        .setRotation(new rapier.Quaternion(chordQuat.x, chordQuat.y, chordQuat.z, chordQuat.w));
      return { body: physicsWorld.createRigidBody(bodyDesc), segLen };
    };

    if (!config.skipRoadCollider) {
      const roadChordCount = Math.max(6, Math.min(120, Math.ceil(totalSplineLength / 12.0)));
      for (let i = 0; i < roadChordCount; i++) {
        const p0 = spline.getPointAt(i / roadChordCount);
        const p1 = spline.getPointAt((i + 1) / roadChordCount);
        const chord = createFixedChordBody(p0, p1);
        if (!chord) {
          continue;
        }
        const roadColliderDesc = rapier.ColliderDesc.cuboid(
          driveableWidth / 2,
          0.25,
          chord.segLen / 2 + 1.2,
        )
          .setTranslation(0, -0.25, 0)
          .setFriction(0.85)
          .setRestitution(0.02);
        segmentColliders.push(physicsWorld.createCollider(roadColliderDesc, chord.body));
      }
    }

    const addObstacleIntervalChords = (
      intervals: ReadonlyArray<{ start: number; end: number }>,
      attachColliders: (body: RAPIER.RigidBody, segLen: number) => void,
    ): void => {
      for (const iv of intervals) {
        const span = iv.end - iv.start;
        const subCount = Math.max(1, Math.ceil(span / 8.0));
        for (let i = 0; i < subCount; i++) {
          const p0 = getInterpolatedFrame(iv.start + (span * i) / subCount).pos;
          const p1 = getInterpolatedFrame(iv.start + (span * (i + 1)) / subCount).pos;
          const chord = createFixedChordBody(p0, p1);
          if (!chord) {
            continue;
          }
          attachColliders(chord.body, chord.segLen);
        }
      }
    };

    // 左右それぞれの歩道区間と視覚幅に 1:1 一致する歩道物理コライダー
    for (const sc of [
      { sideSign: -1 as const, intervals: rightSidewalkIntervals },
      { sideSign: 1 as const, intervals: leftSidewalkIntervals },
    ]) {
      const sideSpec = getSideCrossSection(cross, sc.sideSign);
      if (sideSpec.totalWidth <= 0.05 || sc.intervals.length === 0) {
        continue;
      }
      const swCenterX = sc.sideSign * (halfDriveable + sideSpec.totalWidth * 0.5);
      addObstacleIntervalChords(sc.intervals, (body, segLen) => {
        const swColDesc = rapier.ColliderDesc.cuboid(
          sideSpec.totalWidth * 0.5,
          cross.curbHeight * 0.5,
          segLen * 0.5,
        )
          .setTranslation(swCenterX, cross.curbHeight * 0.5, 0)
          .setFriction(0.8);
        const swCol = physicsWorld.createCollider(swColDesc, body);
        segmentColliders.push(swCol);
        obstacleColliderHandles.push(swCol.handle);
      });
    }

    // 横断歩道開口部と 100% 同期したガードレール物理コライダー
    if (hasGuardrails) {
      const railHeight = 0.85;
      const railThickness = 0.24;
      const railCenterY = cross.curbHeight + railHeight * 0.5;
      for (const rs of [
        { sideSign: -1 as const, intervals: rightGuardrailIntervals },
        { sideSign: 1 as const, intervals: leftGuardrailIntervals },
      ]) {
        const railX = rs.sideSign * (halfDriveable + 0.36);
        addObstacleIntervalChords(rs.intervals, (body, segLen) => {
          const railColDesc = rapier.ColliderDesc.cuboid(
            railThickness * 0.5,
            railHeight * 0.5,
            segLen * 0.5,
          )
            .setTranslation(railX, railCenterY, 0)
            .setFriction(0.4)
            .setRestitution(0.25);
          const railCol = physicsWorld.createCollider(railColDesc, body);
          segmentColliders.push(railCol);
          obstacleColliderHandles.push(railCol.handle);
        });
      }
    }

    if (hasRaisedMedian) {
      addObstacleIntervalChords(medianIntervals, (body, segLen) => {
        const medColDesc = rapier.ColliderDesc.cuboid(
          Math.max(0.25, medianW / 2 - 0.06),
          medianHeight / 2,
          segLen / 2,
        )
          .setTranslation(0, medianHeight / 2, 0)
          .setFriction(0.6)
          .setRestitution(0.15);
        const medCol = physicsWorld.createCollider(medColDesc, body);
        segmentColliders.push(medCol);
        obstacleColliderHandles.push(medCol.handle);
      });
    }

    const laneGraphEdges = extractRoadLaneGraphEdges(laneProfile, frames, {
      elevationSampler: sampleY,
      baseY,
    });
    group.userData.laneGraphEdges = laneGraphEdges;

    return {
      group,
      materials: segmentMaterials,
      puddleMaterials: segmentPuddleMaterials,
      colliders: segmentColliders,
      obstacleColliderHandles,
      laneProfile,
      laneGraphEdges,
    };
  }

  public updateRainWetness(wetness: number, time: number): void {
    for (let i = 0; i < this.roadMaterials.length; i++) {
      this.roadMaterials[i].uRainWetness.value = wetness;
      this.roadMaterials[i].uTime.value = time;
    }
    for (let i = 0; i < this.puddleMaterials.length; i++) {
      this.puddleMaterials[i].uRainWetness.value = wetness;
      this.puddleMaterials[i].uTime.value = time;
    }
  }
}
