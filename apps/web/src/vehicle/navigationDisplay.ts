import * as THREE from "three";
import { applyTextureAnisotropy } from "../textures/textureAnisotropy";
import type { GraphicsQuality, VehicleState } from "../types";
import {
  findNearestGsiRoad,
  findNearestPlateauBuilding,
  getGreaterTokyoPlateauBuildingsForMap,
  getNavigationIntersections,
  getNavigationRoadCorridors,
  getPlateauBuildingsForMap,
  getShibuyaPlateauBuildingsForMap,
  getTokyoOpenData,
  localToWgs84,
} from "../openData/gsiPlateauLoader";
import {
  GREATER_TOKYO_ARTERIAL_ROADS,
  GREATER_TOKYO_LANDMARKS,
} from "../city/greaterTokyoExpansion";
import {
  formatLabelPair,
  getNavigationMapLabels,
  getUiTranslations,
  i18n,
  localizeBuildingName,
  localizeRoadDisplayName,
  localizeTimeOfDaySummaryLabel,
  localizeWeatherSummaryLabel,
  type SupportedLocale,
} from "../core/i18n";

export type NavVehicleSnapshot = Pick<
  VehicleState,
  "position" | "speedKmh" | "headingAngle" | "gear"
>;

/**
 * センターコンソール 11インチ JDM フローティングカーナビ画面の Canvas2D レンダリング・
 * 適応的スロットリング・品質プリセット連動解像度コントローラー。
 */
export class NavigationDisplay {
  public canvas: HTMLCanvasElement | null = null;
  public context: CanvasRenderingContext2D | null = null;
  public texture: THREE.CanvasTexture | null = null;

  private updateElapsed = 1.0;
  private minRefreshIntervalSec = 0.1;
  private clockText = "17:30";
  private timeLabel = localizeTimeOfDaySummaryLabel("sunset", i18n.getLocale());
  private weatherLabel = localizeWeatherSummaryLabel("clear", i18n.getLocale());
  private currentLocale: SupportedLocale = i18n.getLocale();
  private cachedWaterBodies: Array<{
    localX: number;
    localZ: number;
    width: number;
    depth: number;
  }> | null = null;
  private cachedMapBuildings: Array<{
    buildingId: string;
    x: number;
    z: number;
    w: number;
    d: number;
    h: number;
  }> | null = null;
  private readonly labelWidthCache = new Map<string, number>();
  private lastVehicleState: NavVehicleSnapshot = {
    position: { x: 3.5, y: 0.8, z: 26 },
    speedKmh: 0,
    headingAngle: 0,
    gear: "D",
  };

  public createScreenMaterial(): THREE.MeshBasicMaterial {
    const isBrowserCanvasAvailable =
      typeof document !== "undefined" && typeof HTMLCanvasElement !== "undefined";
    if (!isBrowserCanvasAvailable) {
      return new THREE.MeshBasicMaterial({ color: 0x0284c7, toneMapped: false });
    }

    const canvas = document.createElement("canvas");
    canvas.width = 960;
    canvas.height = 540;
    const ctx = canvas.getContext("2d");
    if (!ctx) {
      return new THREE.MeshBasicMaterial({ color: 0x0284c7, toneMapped: false });
    }

    this.canvas = canvas;
    this.context = ctx;
    const tex = new THREE.CanvasTexture(canvas);
    tex.colorSpace = THREE.SRGBColorSpace;
    tex.generateMipmaps = false;
    tex.minFilter = THREE.LinearFilter;
    tex.magFilter = THREE.LinearFilter;
    applyTextureAnisotropy(tex, "signage");
    this.texture = tex;
    this.render(this.lastVehicleState);
    return new THREE.MeshBasicMaterial({ map: tex, toneMapped: false });
  }

  public getLocale(): SupportedLocale {
    return this.currentLocale;
  }

  public setLocale(locale: SupportedLocale): void {
    const hasLocaleChanged = this.currentLocale !== locale;
    if (!hasLocaleChanged) {
      return;
    }
    this.currentLocale = locale;
    this.labelWidthCache.clear();
    this.updateElapsed = 1.0;
    this.render(this.lastVehicleState);
  }

  public getClockText(): string {
    return this.clockText;
  }

  public setEnvironmentDisplay(clockText: string, timeLabel: string, weatherLabel: string): void {
    const isUnchanged =
      this.clockText === clockText &&
      this.timeLabel === timeLabel &&
      this.weatherLabel === weatherLabel;
    if (isUnchanged) {
      return;
    }
    this.clockText = clockText;
    this.timeLabel = timeLabel;
    this.weatherLabel = weatherLabel;
    this.updateElapsed = 1.0;
    this.render(this.lastVehicleState);
  }

  public setGraphicsQuality(quality: GraphicsQuality): void {
    const targetNavWidth = quality === "high" ? 960 : quality === "medium" ? 640 : 480;
    const targetNavHeight = quality === "high" ? 540 : quality === "medium" ? 360 : 270;
    this.minRefreshIntervalSec = quality === "high" ? 0.1 : quality === "medium" ? 0.15 : 0.25;

    const hasNavCanvas = this.canvas !== null;
    if (hasNavCanvas && this.canvas !== null) {
      const hasNavSizeChanged =
        this.canvas.width !== targetNavWidth || this.canvas.height !== targetNavHeight;
      if (hasNavSizeChanged) {
        this.canvas.width = targetNavWidth;
        this.canvas.height = targetNavHeight;
        this.updateElapsed = 1.0;
      }
    }
  }

  public update(dt: number, state: NavVehicleSnapshot): void {
    const hasPositiveDeltaTime = dt > 0;
    if (!hasPositiveDeltaTime) {
      return;
    }
    this.updateElapsed += dt;
    const movedDistSq =
      (state.position.x - this.lastVehicleState.position.x) ** 2 +
      (state.position.z - this.lastVehicleState.position.z) ** 2;
    const headingDelta = Math.abs(state.headingAngle - this.lastVehicleState.headingAngle);
    const hasGearChanged = state.gear !== this.lastVehicleState.gear;
    const isVehicleMoving = Math.abs(state.speedKmh) > 0.5;
    const isImmediateRefresh = this.updateElapsed >= 1.0 || hasGearChanged;
    const hasActiveMotion = isVehicleMoving || movedDistSq >= 0.01 || headingDelta >= 0.004;
    const isThrottledMotionRefresh =
      this.updateElapsed >= this.minRefreshIntervalSec && hasActiveMotion;
    const isIdleClockRefresh = this.updateElapsed >= 0.5;
    const shouldRefreshNav = isImmediateRefresh || isThrottledMotionRefresh || isIdleClockRefresh;
    if (shouldRefreshNav) {
      this.updateElapsed = 0;
      this.render(state);
    }
  }

  /**
   * 車内カーナビ画面を東京都PLATEAU & 国土地理院オープンデータと自車位置・方位でリアルタイム描画する
   */
  public render(state: NavVehicleSnapshot): void {
    this.lastVehicleState = state;
    const ctx = this.context;
    const canvas = this.canvas;
    const tex = this.texture;
    const isReady = Boolean(ctx && canvas && tex);
    if (!isReady || !ctx || !canvas || !tex) {
      return;
    }

    // 論理レイアウト座標系は 640x360 とし、実キャンバス解像度へスケーリング描画する
    const w = 640;
    const h = 360;
    const hasSetTransform = typeof ctx.setTransform === "function";
    if (hasSetTransform) {
      ctx.setTransform(canvas.width / w, 0, 0, canvas.height / h, 0, 0);
    }

    const carX = state.position.x;
    const carZ = state.position.z;
    const heading = state.headingAngle;

    const nearestRoad = findNearestGsiRoad(carX, carZ);
    const nearestBldg = findNearestPlateauBuilding(carX, carZ);
    const wgs = localToWgs84(carX, carZ);
    const openData = getTokyoOpenData();
    const locale = this.currentLocale;
    const dict = getUiTranslations(locale);

    // 1. 全体ベース背景（JDM プレミアムダークネイビー UI）
    ctx.fillStyle = "#070e1c";
    ctx.fillRect(0, 0, w, h);

    // 2. 上部ステータスバー（GPS / VICS / ETC2.0 / 現在道路名 / 時刻）
    ctx.fillStyle = "#0f172a";
    ctx.fillRect(0, 0, w, 38);
    ctx.strokeStyle = "#1e3a8a";
    ctx.lineWidth = 1.5;
    ctx.beginPath();
    ctx.moveTo(0, 38);
    ctx.lineTo(w, 38);
    ctx.stroke();

    ctx.fillStyle = "#10b981";
    ctx.fillRect(12, 8, 52, 22);
    ctx.fillStyle = "#042f2e";
    ctx.font = "bold 12px sans-serif";
    ctx.fillText("ETC2.0", 17, 23);

    ctx.fillStyle = "#0284c7";
    ctx.fillRect(70, 8, 48, 22);
    ctx.fillStyle = "#f8fafc";
    ctx.font = "bold 12px sans-serif";
    ctx.fillText("VICS", 79, 23);

    const localizedRoadName = localizeRoadDisplayName(nearestRoad.displayName, locale);
    ctx.fillStyle = "#38bdf8";
    ctx.font = "bold 14px sans-serif";
    ctx.fillText(localizedRoadName, 126, 24, 255);

    ctx.fillStyle = "#e2e8f0";
    ctx.font = "bold 13px monospace";
    ctx.textAlign = "right";
    const envStatusText = formatLabelPair(this.timeLabel, this.weatherLabel, locale);
    ctx.fillText(`${envStatusText}  ${this.clockText}`, w - 10, 24, 245);
    ctx.textAlign = "left";

    // 3. 左側ターンバイターン・ルート案内パネル (x: 0..225, y: 38..324)
    const leftW = 225;
    ctx.fillStyle = "#0b1528";
    ctx.fillRect(0, 38, leftW, h - 72);

    const isShibuyaZone = carX < -345;
    const isOnMiyamasuOrAoyama = isShibuyaZone && carX > -825 && Math.abs(carZ - 220) < 60;
    const targetIntersectionZ = isShibuyaZone ? (isOnMiyamasuOrAoyama ? 245.8 : 435.5) : 250;
    const distToIntersection = Math.max(0, Math.round(Math.abs(targetIntersectionZ - carZ)));
    ctx.fillStyle = "#1d4ed8";
    ctx.fillRect(10, 48, leftW - 20, 128);
    ctx.strokeStyle = "#60a5fa";
    ctx.lineWidth = 2;
    ctx.strokeRect(10, 48, leftW - 20, 128);

    ctx.strokeStyle = "#ffffff";
    ctx.fillStyle = "#ffffff";
    ctx.lineWidth = 7;
    ctx.beginPath();
    ctx.moveTo(46, 138);
    ctx.lineTo(46, 74);
    ctx.stroke();
    ctx.beginPath();
    ctx.moveTo(46, 60);
    ctx.lineTo(31, 82);
    ctx.lineTo(61, 82);
    ctx.closePath();
    ctx.fill();

    ctx.fillStyle = "#fde047";
    ctx.font = "bold 34px monospace";
    ctx.fillText(`${distToIntersection}`, 82, 102);
    ctx.fillStyle = "#ffffff";
    ctx.font = "bold 18px sans-serif";
    ctx.fillText(dict.navDistanceAheadSuffix, 156, 102);

    ctx.fillStyle = "#e0f2fe";
    ctx.font = "bold 15px sans-serif";
    ctx.fillText(isShibuyaZone ? dict.navTargetShibuya : dict.navTargetMarunouchi, 80, 130, 132);
    ctx.fillStyle = "#93c5fd";
    ctx.font = "12px sans-serif";
    ctx.fillText(
      isShibuyaZone ? dict.navRouteSubShibuya : dict.navRouteSubMarunouchi,
      80,
      152,
      132,
    );

    ctx.beginPath();
    ctx.arc(42, 214, 24, 0, Math.PI * 2);
    ctx.fillStyle = "#ffffff";
    ctx.fill();
    ctx.lineWidth = 6;
    ctx.strokeStyle = "#ef4444";
    ctx.stroke();
    ctx.fillStyle = "#0f172a";
    ctx.font = "bold 20px sans-serif";
    ctx.fillText("50", 30, 221);

    ctx.fillStyle = "#94a3b8";
    ctx.font = "bold 12px sans-serif";
    ctx.fillText(dict.navSpeedGearHeader, 80, 198, 132);
    ctx.fillStyle = "#38bdf8";
    ctx.font = "bold 26px monospace";
    ctx.fillText(`${Math.round(state.speedKmh)}`, 80, 226);
    ctx.fillStyle = "#cbd5e1";
    ctx.font = "bold 14px sans-serif";
    ctx.fillText(`km/h [${state.gear}]`, 134, 226);

    ctx.fillStyle = "#111c33";
    ctx.fillRect(10, 250, leftW - 20, 64);
    ctx.strokeStyle = "#334155";
    ctx.lineWidth = 1;
    ctx.strokeRect(10, 250, leftW - 20, 64);
    ctx.fillStyle = "#38bdf8";
    ctx.font = "bold 11px sans-serif";
    ctx.fillText(dict.navLandmarkHeader, 18, 268, 190);
    ctx.fillStyle = "#f8fafc";
    ctx.font = "bold 14px sans-serif";
    const localizedBldgName = localizeBuildingName(nearestBldg, locale);
    const maxBldgTitleLen = locale === "en" ? 18 : 12;
    const bldgTitle =
      localizedBldgName.length > maxBldgTitleLen
        ? `${localizedBldgName.slice(0, maxBldgTitleLen)}…`
        : localizedBldgName;
    ctx.fillText(bldgTitle, 18, 289, 190);
    ctx.fillStyle = "#94a3b8";
    ctx.font = "11px monospace";
    ctx.fillText(`H:${nearestBldg.measuredHeight}m / ${nearestBldg.storeysAboveGround}F`, 18, 306);

    // 4. 右側リアルタイム 3D/2D ベクトル地図ペイン (x: 225..640, y: 38..324)
    const mapX = leftW;
    const mapY = 38;
    const mapW = w - leftW;
    const mapH = h - 72;
    const centerPxX = mapX + mapW * 0.5;
    const centerPxY = mapY + mapH * 0.68;
    const scalePxPerMeter = 1.05;

    ctx.save();
    ctx.beginPath();
    ctx.rect(mapX, mapY, mapW, mapH);
    ctx.clip();

    ctx.fillStyle = "#081526";
    ctx.fillRect(mapX, mapY, mapW, mapH);

    const cosH = Math.cos(-heading);
    const sinH = Math.sin(-heading);
    const worldToMapPx = (wx: number, wz: number): { x: number; y: number } => {
      const dx = wx - carX;
      const dz = wz - carZ;
      const localRight = -dx * cosH - dz * sinH;
      const localForward = -dx * sinH + dz * cosH;
      return {
        x: centerPxX + localRight * scalePxPerMeter,
        y: centerPxY - localForward * scalePxPerMeter,
      };
    };

    ctx.strokeStyle = "rgba(56, 189, 248, 0.12)";
    ctx.lineWidth = 1;
    for (const rMeters of [80, 160, 240]) {
      ctx.beginPath();
      ctx.arc(centerPxX, centerPxY, rMeters * scalePxPerMeter, 0, Math.PI * 2);
      ctx.stroke();
    }

    // 4.1 皇居外苑内濠・渋谷川・隅田川・東京湾の水域描画
    if (!this.cachedWaterBodies) {
      this.cachedWaterBodies = [
        ...openData.waterBodies,
        { localX: -692.0, localZ: 562.0, width: 10.0, depth: 115.0 },
        { localX: -612.0, localZ: 676.0, width: 10.0, depth: 125.0 },
        { localX: -522.0, localZ: 804.0, width: 10.0, depth: 135.0 },
        { localX: 1785.0, localZ: 1600.0, width: 270.0, depth: 5600.0 },
        { localX: 1900.0, localZ: -2700.0, width: 1100.0, depth: 3000.0 },
      ];
    }
    for (const wb of this.cachedWaterBodies) {
      const distWater = Math.hypot(wb.localX - carX, wb.localZ - carZ);
      const isWaterVisible = distWater < Math.max(650, Math.hypot(wb.width, wb.depth) * 0.55 + 450);
      if (!isWaterVisible) {
        continue;
      }
      const corners = [
        worldToMapPx(wb.localX - wb.width * 0.5, wb.localZ - wb.depth * 0.5),
        worldToMapPx(wb.localX + wb.width * 0.5, wb.localZ - wb.depth * 0.5),
        worldToMapPx(wb.localX + wb.width * 0.5, wb.localZ + wb.depth * 0.5),
        worldToMapPx(wb.localX - wb.width * 0.5, wb.localZ + wb.depth * 0.5),
      ];
      ctx.beginPath();
      ctx.moveTo(corners[0].x, corners[0].y);
      for (let i = 1; i < corners.length; i++) {
        ctx.lineTo(corners[i].x, corners[i].y);
      }
      ctx.closePath();
      ctx.fillStyle = "rgba(3, 105, 161, 0.52)";
      ctx.fill();
      ctx.strokeStyle = "rgba(56, 189, 248, 0.35)";
      ctx.lineWidth = 1.0;
      ctx.stroke();
    }

    // 4.2 PLATEAU 3D ビル群フットプリント描画
    if (!this.cachedMapBuildings) {
      this.cachedMapBuildings = [
        ...getPlateauBuildingsForMap(),
        {
          buildingId: "13101-bldg-tokyo-station",
          x: 0,
          z: -36,
          w: 310,
          d: 24,
          h: 46,
        },
        ...getShibuyaPlateauBuildingsForMap(),
        ...getGreaterTokyoPlateauBuildingsForMap(),
        ...GREATER_TOKYO_LANDMARKS.map((lm) => ({
          buildingId: lm.id,
          x: lm.x,
          z: lm.z,
          w: lm.width,
          d: lm.depth,
          h: lm.height,
        })),
      ];
    }
    for (const bldg of this.cachedMapBuildings) {
      const isChiyodaOverlapInShibuya =
        isShibuyaZone && bldg.buildingId.startsWith("13101-") && bldg.x < -280;
      if (isChiyodaOverlapInShibuya) {
        continue;
      }
      const distFromCar = Math.hypot(bldg.x - carX, bldg.z - carZ);
      const isWithinView = distFromCar < 460;
      if (!isWithinView) {
        continue;
      }
      const isClosest = bldg.buildingId === nearestBldg.buildingId;
      const isTokyoStation = bldg.buildingId === "13101-bldg-tokyo-station";
      const hw = bldg.w * 0.5;
      const hd = bldg.d * 0.5;
      const baseCorners = [
        worldToMapPx(bldg.x - hw, bldg.z - hd),
        worldToMapPx(bldg.x + hw, bldg.z - hd),
        worldToMapPx(bldg.x + hw, bldg.z + hd),
        worldToMapPx(bldg.x - hw, bldg.z + hd),
      ];

      ctx.beginPath();
      ctx.moveTo(baseCorners[0].x, baseCorners[0].y);
      for (let i = 1; i < baseCorners.length; i++) {
        ctx.lineTo(baseCorners[i].x, baseCorners[i].y);
      }
      ctx.closePath();
      ctx.fillStyle = isTokyoStation
        ? "rgba(153, 27, 27, 0.72)"
        : isClosest
          ? "rgba(14, 116, 144, 0.55)"
          : "rgba(15, 23, 42, 0.78)";
      ctx.fill();

      const roofShiftPx = Math.min(4.2, Math.max(1.4, bldg.h * 0.02));
      ctx.beginPath();
      ctx.moveTo(baseCorners[0].x - roofShiftPx * 0.6, baseCorners[0].y - roofShiftPx);
      for (let i = 1; i < baseCorners.length; i++) {
        ctx.lineTo(baseCorners[i].x - roofShiftPx * 0.6, baseCorners[i].y - roofShiftPx);
      }
      ctx.closePath();
      ctx.fillStyle = isTokyoStation
        ? "rgba(185, 28, 28, 0.82)"
        : isClosest
          ? "rgba(56, 189, 248, 0.38)"
          : "rgba(30, 41, 59, 0.84)";
      ctx.fill();
      ctx.strokeStyle = isTokyoStation ? "#f87171" : isClosest ? "#38bdf8" : "#475569";
      ctx.lineWidth = isClosest || isTokyoStation ? 1.6 : 1.0;
      ctx.stroke();
    }

    // 4.3 道路コリドー・マルチパス合成描画
    const navCorridors = [
      ...getNavigationRoadCorridors(),
      ...GREATER_TOKYO_ARTERIAL_ROADS.map((road) => ({
        id: road.id,
        displayName: road.displayName,
        routeCode: road.routeCode,
        category: road.routeCode.startsWith("国道")
          ? ("national_highway" as const)
          : ("major_avenue" as const),
        widthMeters: road.widthMeters,
        hasMedianLine: true,
        points: road.points,
      })),
    ];
    const navIntersections = getNavigationIntersections();
    const visibleNavCorridors = navCorridors.filter((corridor) => {
      const isValidCorridor = corridor.points.length >= 2;
      if (!isValidCorridor) {
        return false;
      }
      for (let i = 0; i < corridor.points.length - 1; i++) {
        const a = corridor.points[i];
        const b = corridor.points[i + 1];
        const minSegX = Math.min(a.x, b.x) - 560;
        const maxSegX = Math.max(a.x, b.x) + 560;
        const minSegZ = Math.min(a.z, b.z) - 560;
        const maxSegZ = Math.max(a.z, b.z) + 560;
        if (carX >= minSegX && carX <= maxSegX && carZ >= minSegZ && carZ <= maxSegZ) {
          return true;
        }
      }
      return false;
    });

    // Pass 1: 全道路コリドーの外枠（縁石・ケーシング）を一括描画
    ctx.lineCap = "round";
    ctx.lineJoin = "round";
    for (const corridor of visibleNavCorridors) {
      const roadPxWidth = corridor.widthMeters * scalePxPerMeter;
      const startPt = worldToMapPx(corridor.points[0].x, corridor.points[0].z);
      ctx.beginPath();
      ctx.moveTo(startPt.x, startPt.y);
      for (let i = 1; i < corridor.points.length; i++) {
        const pt = worldToMapPx(corridor.points[i].x, corridor.points[i].z);
        ctx.lineTo(pt.x, pt.y);
      }
      ctx.strokeStyle = "#1e293b";
      ctx.lineWidth = roadPxWidth + 3.4;
      ctx.stroke();
    }

    // Pass 2: 全道路コリドーのアスファルト路面塗り
    for (const corridor of visibleNavCorridors) {
      const roadPxWidth = corridor.widthMeters * scalePxPerMeter;
      const startPt = worldToMapPx(corridor.points[0].x, corridor.points[0].z);
      ctx.beginPath();
      ctx.moveTo(startPt.x, startPt.y);
      for (let i = 1; i < corridor.points.length; i++) {
        const pt = worldToMapPx(corridor.points[i].x, corridor.points[i].z);
        ctx.lineTo(pt.x, pt.y);
      }
      const isNationalHighway = corridor.category === "national_highway";
      const isMajorAvenue = corridor.category === "major_avenue";
      ctx.strokeStyle = isNationalHighway ? "#64748b" : isMajorAvenue ? "#52637a" : "#3f4f63";
      ctx.lineWidth = roadPxWidth;
      ctx.stroke();
    }

    // Pass 3: 幹線道路の中央線・複数車線区分線および交差点内のクリアランス描画
    ctx.lineCap = "butt";
    const hasLineDashSupport = typeof ctx.setLineDash === "function";
    for (const corridor of visibleNavCorridors) {
      const shouldDrawCenterline = corridor.hasMedianLine;
      if (!shouldDrawCenterline) {
        continue;
      }

      const isWideMultiLane = corridor.widthMeters >= 17 && corridor.points.length >= 2;
      if (isWideMultiLane && hasLineDashSupport) {
        const laneOffsetMeters = corridor.widthMeters * 0.24;
        for (const sideSign of [-1, 1]) {
          ctx.beginPath();
          for (let i = 0; i < corridor.points.length; i++) {
            const curr = corridor.points[i];
            const prev = corridor.points[Math.max(0, i - 1)];
            const next = corridor.points[Math.min(corridor.points.length - 1, i + 1)];
            const dx = next.x - prev.x;
            const dz = next.z - prev.z;
            const len = Math.hypot(dx, dz) || 1;
            const nx = (dz / len) * sideSign * laneOffsetMeters;
            const nz = (-dx / len) * sideSign * laneOffsetMeters;
            const pt = worldToMapPx(curr.x + nx, curr.z + nz);
            if (i === 0) {
              ctx.moveTo(pt.x, pt.y);
            } else {
              ctx.lineTo(pt.x, pt.y);
            }
          }
          ctx.setLineDash([4, 5]);
          ctx.strokeStyle = "rgba(226, 232, 240, 0.28)";
          ctx.lineWidth = 0.85;
          ctx.stroke();
        }
        ctx.setLineDash([]);
      }

      const startPt = worldToMapPx(corridor.points[0].x, corridor.points[0].z);
      ctx.beginPath();
      ctx.moveTo(startPt.x, startPt.y);
      for (let i = 1; i < corridor.points.length; i++) {
        const pt = worldToMapPx(corridor.points[i].x, corridor.points[i].z);
        ctx.lineTo(pt.x, pt.y);
      }
      const isNationalHighway = corridor.category === "national_highway";
      if (hasLineDashSupport) {
        ctx.setLineDash(isNationalHighway ? [] : [6, 6]);
      }
      ctx.strokeStyle = isNationalHighway
        ? "rgba(251, 191, 36, 0.52)"
        : "rgba(226, 232, 240, 0.38)";
      ctx.lineWidth = isNationalHighway ? 1.2 : 1.0;
      ctx.stroke();
      if (hasLineDashSupport) {
        ctx.setLineDash([]);
      }
    }

    for (const inter of navIntersections) {
      const isInterNearCar = Math.abs(inter.x - carX) < 420 && Math.abs(inter.z - carZ) < 420;
      if (!isInterNearCar) {
        continue;
      }
      const hw = inter.widthMeters * 0.56;
      const hd = inter.depthMeters * 0.56;
      const corners = [
        worldToMapPx(inter.x - hw, inter.z - hd),
        worldToMapPx(inter.x + hw, inter.z - hd),
        worldToMapPx(inter.x + hw, inter.z + hd),
        worldToMapPx(inter.x - hw, inter.z + hd),
      ];
      ctx.beginPath();
      ctx.moveTo(corners[0].x, corners[0].y);
      for (let i = 1; i < corners.length; i++) {
        ctx.lineTo(corners[i].x, corners[i].y);
      }
      ctx.closePath();
      ctx.fillStyle = "#5b6b80";
      ctx.fill();

      if (hasLineDashSupport) {
        ctx.strokeStyle = "rgba(248, 250, 252, 0.45)";
        ctx.lineWidth = 1.6;
        ctx.setLineDash([2, 2]);
        const cwSpanX = inter.widthMeters * 0.34;
        const cwSpanZ = inter.depthMeters * 0.34;
        const cwOffsetZ = inter.depthMeters * 0.48;
        const cwOffsetX = inter.widthMeters * 0.48;
        for (const zSign of [-1, 1]) {
          const p1 = worldToMapPx(inter.x - cwSpanX, inter.z + zSign * cwOffsetZ);
          const p2 = worldToMapPx(inter.x + cwSpanX, inter.z + zSign * cwOffsetZ);
          ctx.beginPath();
          ctx.moveTo(p1.x, p1.y);
          ctx.lineTo(p2.x, p2.y);
          ctx.stroke();
        }
        for (const xSign of [-1, 1]) {
          const p1 = worldToMapPx(inter.x + xSign * cwOffsetX, inter.z - cwSpanZ);
          const p2 = worldToMapPx(inter.x + xSign * cwOffsetX, inter.z + cwSpanZ);
          ctx.beginPath();
          ctx.moveTo(p1.x, p1.y);
          ctx.lineTo(p2.x, p2.y);
          ctx.stroke();
        }
        ctx.setLineDash([]);
      }
    }

    // 4.3b 首都高速3号渋谷線＆JR山手線高架橋オーバーレイ
    if (isShibuyaZone) {
      const shutokoPolyline = [
        { x: -1625, z: 740 },
        { x: -1440, z: 675 },
        { x: -1177.4, z: 600.6 },
        { x: -974.8, z: 519.7 },
        { x: -762.8, z: 435.5 },
        { x: -611.9, z: 436.5 },
        { x: -380, z: 400 },
      ].map((pt) => worldToMapPx(pt.x, pt.z));

      const traceShutoko = (): void => {
        ctx.beginPath();
        ctx.moveTo(shutokoPolyline[0].x, shutokoPolyline[0].y);
        for (let i = 1; i < shutokoPolyline.length; i++) {
          ctx.lineTo(shutokoPolyline[i].x, shutokoPolyline[i].y);
        }
      };

      ctx.strokeStyle = "rgba(2, 44, 34, 0.88)";
      ctx.lineWidth = 10.5;
      traceShutoko();
      ctx.stroke();

      ctx.strokeStyle = "#10b981";
      ctx.lineWidth = 5.2;
      traceShutoko();
      ctx.stroke();

      ctx.strokeStyle = "rgba(236, 253, 245, 0.78)";
      ctx.lineWidth = 1.3;
      ctx.setLineDash([6, 6]);
      traceShutoko();
      ctx.stroke();

      const jrPolyline = [
        { x: -925, z: -120 },
        { x: -895, z: 260.2 },
        { x: -870, z: 391 },
        { x: -855, z: 466 },
        { x: -815, z: 680 },
      ].map((pt) => worldToMapPx(pt.x, pt.z));
      ctx.strokeStyle = "rgba(148, 163, 184, 0.65)";
      ctx.lineWidth = 3.2;
      ctx.setLineDash([8, 5]);
      ctx.beginPath();
      ctx.moveTo(jrPolyline[0].x, jrPolyline[0].y);
      for (let i = 1; i < jrPolyline.length; i++) {
        ctx.lineTo(jrPolyline[i].x, jrPolyline[i].y);
      }
      ctx.stroke();
      ctx.setLineDash([]);
    }

    // 4.4 推奨ナビゲーションルート
    const routeWaypoints: ReadonlyArray<{ x: number; z: number }> = isShibuyaZone
      ? [
          { x: -457.3, z: 725.0 },
          { x: -595.6, z: 594.9 },
          { x: -678.0, z: 518.2 },
          { x: -737.3, z: 462.6 },
          { x: -762.8, z: 435.5 },
          { x: -680.0, z: 415.0 },
          { x: -607.1, z: 349.8 },
          { x: -501.1, z: 194.8 },
          { x: -440.0, z: 142.0 },
          { x: -380.0, z: 98.0 },
          { x: -283.0, z: 95.0 },
          { x: -268.0, z: 250.0 },
          { x: 0.0, z: 250.0 },
        ]
      : [
          { x: 0.0, z: 5.0 },
          { x: 0.0, z: 250.0 },
          { x: 270.0, z: 250.0 },
          { x: 270.0, z: 5.0 },
          { x: -268.0, z: 5.0 },
          { x: -268.0, z: 250.0 },
          { x: 0.0, z: 250.0 },
        ];

    const traceRoundedRoute = (
      waypoints: ReadonlyArray<{ x: number; z: number }>,
      cornerRadiusMeters: number,
    ): void => {
      const hasEnoughPoints = waypoints.length >= 2;
      if (!hasEnoughPoints) {
        return;
      }
      const firstPx = worldToMapPx(waypoints[0].x, waypoints[0].z);
      ctx.beginPath();
      ctx.moveTo(firstPx.x, firstPx.y);

      const hasQuadraticCurve = typeof ctx.quadraticCurveTo === "function";
      for (let i = 1; i < waypoints.length - 1; i++) {
        const prev = waypoints[i - 1];
        const curr = waypoints[i];
        const next = waypoints[i + 1];
        const inDx = curr.x - prev.x;
        const inDz = curr.z - prev.z;
        const outDx = next.x - curr.x;
        const outDz = next.z - curr.z;
        const inLen = Math.hypot(inDx, inDz);
        const outLen = Math.hypot(outDx, outDz);
        const canRoundCorner = hasQuadraticCurve && inLen > 1 && outLen > 1;
        if (!canRoundCorner) {
          const currPx = worldToMapPx(curr.x, curr.z);
          ctx.lineTo(currPx.x, currPx.y);
          continue;
        }
        const radius = Math.min(cornerRadiusMeters, inLen * 0.35, outLen * 0.35);
        const enterWorldX = curr.x - (inDx / inLen) * radius;
        const enterWorldZ = curr.z - (inDz / inLen) * radius;
        const exitWorldX = curr.x + (outDx / outLen) * radius;
        const exitWorldZ = curr.z + (outDz / outLen) * radius;

        const enterPx = worldToMapPx(enterWorldX, enterWorldZ);
        const ctrlPx = worldToMapPx(curr.x, curr.z);
        const exitPx = worldToMapPx(exitWorldX, exitWorldZ);
        ctx.lineTo(enterPx.x, enterPx.y);
        ctx.quadraticCurveTo(ctrlPx.x, ctrlPx.y, exitPx.x, exitPx.y);
      }

      const lastWp = waypoints[waypoints.length - 1];
      const lastPx = worldToMapPx(lastWp.x, lastWp.z);
      ctx.lineTo(lastPx.x, lastPx.y);
    };

    ctx.lineCap = "round";
    ctx.lineJoin = "round";

    if (isShibuyaZone) {
      const shibuyaConnectedBranches: ReadonlyArray<ReadonlyArray<{ x: number; z: number }>> = [
        [
          { x: -762.8, z: 435.5 },
          { x: -778.2, z: 386.1 },
          { x: -818.4, z: 245.8 },
          { x: -895.0, z: 260.2 },
          { x: -990.7, z: 275.8 },
          { x: -1159.4, z: 272.4 },
          { x: -1266.1, z: 355.0 },
          { x: -1380.0, z: 515.0 },
          { x: -1440.0, z: 675.0 },
          { x: -1267.8, z: 634.6 },
          { x: -974.8, z: 519.7 },
          { x: -762.8, z: 435.5 },
        ],
        [
          { x: -1024.0, z: 249.0 },
          { x: -1155.0, z: 128.0 },
          { x: -1325.0, z: 151.3 },
          { x: -1201.8, z: 213.9 },
          { x: -1159.4, z: 272.4 },
        ],
        [
          { x: -990.7, z: 275.8 },
          { x: -981.6, z: 185.0 },
          { x: -1055.0, z: 25.0 },
          { x: -1108.1, z: -43.6 },
          { x: -1165.0, z: -120.0 },
          { x: -841.2, z: -61.2 },
          { x: -829.2, z: 187.2 },
          { x: -818.4, z: 245.8 },
        ],
        [
          { x: -818.4, z: 245.8 },
          { x: -660.0, z: 220.0 },
          { x: -501.1, z: 194.8 },
        ],
        [
          { x: -762.8, z: 435.5 },
          { x: -611.9, z: 436.5 },
          { x: -380.0, z: 400.0 },
        ],
      ];

      for (const branch of shibuyaConnectedBranches) {
        traceRoundedRoute(branch, 10.0);
        ctx.strokeStyle = "rgba(8, 145, 178, 0.72)";
        ctx.lineWidth = 5.6;
        ctx.stroke();

        traceRoundedRoute(branch, 10.0);
        ctx.strokeStyle = "#22d3ee";
        ctx.lineWidth = 2.6;
        ctx.stroke();
      }
    }

    traceRoundedRoute(routeWaypoints, 16.0);
    ctx.strokeStyle = "rgba(3, 105, 161, 0.92)";
    ctx.lineWidth = 8.5;
    ctx.stroke();

    traceRoundedRoute(routeWaypoints, 16.0);
    ctx.strokeStyle = "#38bdf8";
    ctx.lineWidth = 4.2;
    ctx.stroke();

    ctx.strokeStyle = "#e0f2fe";
    ctx.lineWidth = 1.6;
    for (let i = 0; i < routeWaypoints.length - 1; i++) {
      const pStart = routeWaypoints[i];
      const pEnd = routeWaypoints[i + 1];
      const segDx = pEnd.x - pStart.x;
      const segDz = pEnd.z - pStart.z;
      const segLen = Math.hypot(segDx, segDz);
      const isLongEnoughForChevron = segLen >= 70;
      if (!isLongEnoughForChevron) {
        continue;
      }
      const stepMeters = 85;
      for (let dist = 42; dist < segLen - 32; dist += stepMeters) {
        const t = dist / segLen;
        const wx = pStart.x + segDx * t;
        const wz = pStart.z + segDz * t;
        const aheadWx = pStart.x + segDx * Math.min(1, (dist + 4) / segLen);
        const aheadWz = pStart.z + segDz * Math.min(1, (dist + 4) / segLen);
        const cPx = worldToMapPx(wx, wz);
        const aPx = worldToMapPx(aheadWx, aheadWz);
        const dirAngle = Math.atan2(aPx.y - cPx.y, aPx.x - cPx.x);
        const wingLen = 3.8;
        ctx.beginPath();
        ctx.moveTo(
          cPx.x - Math.cos(dirAngle - 0.65) * wingLen,
          cPx.y - Math.sin(dirAngle - 0.65) * wingLen,
        );
        ctx.lineTo(cPx.x, cPx.y);
        ctx.lineTo(
          cPx.x - Math.cos(dirAngle + 0.65) * wingLen,
          cPx.y - Math.sin(dirAngle + 0.65) * wingLen,
        );
        ctx.stroke();
      }
    }

    // 主要ランドマーク名ラベル
    const labels = getNavigationMapLabels(isShibuyaZone, locale);
    ctx.font = "bold 12px sans-serif";
    for (const lbl of labels) {
      const pt = worldToMapPx(lbl.x, lbl.z);
      const isInsideMap =
        pt.x > mapX + 15 && pt.x < w - 55 && pt.y > mapY + 18 && pt.y < mapY + mapH - 12;
      if (isInsideMap) {
        let textWidth = this.labelWidthCache.get(lbl.text);
        if (textWidth === undefined) {
          const hasMeasureText = typeof ctx.measureText === "function";
          const measuredWidth = hasMeasureText ? ctx.measureText(lbl.text).width : 0;
          textWidth = measuredWidth > 0 ? measuredWidth : lbl.text.length * 10;
          this.labelWidthCache.set(lbl.text, textWidth);
        }
        ctx.fillStyle = "rgba(15, 23, 42, 0.84)";
        ctx.fillRect(pt.x - 28, pt.y - 11, textWidth + 12, 18);
        ctx.fillStyle = lbl.color;
        ctx.fillText(lbl.text, pt.x - 24, pt.y + 2);
      }
    }

    // 4.5 自車位置マーカー
    ctx.beginPath();
    ctx.arc(centerPxX, centerPxY, 18, 0, Math.PI * 2);
    ctx.fillStyle = "rgba(239, 68, 68, 0.24)";
    ctx.fill();
    ctx.strokeStyle = "#f87171";
    ctx.lineWidth = 2;
    ctx.stroke();

    ctx.beginPath();
    ctx.moveTo(centerPxX, centerPxY - 14);
    ctx.lineTo(centerPxX - 11, centerPxY + 11);
    ctx.lineTo(centerPxX, centerPxY + 5);
    ctx.lineTo(centerPxX + 11, centerPxY + 11);
    ctx.closePath();
    ctx.fillStyle = "#ef4444";
    ctx.fill();
    ctx.strokeStyle = "#ffffff";
    ctx.lineWidth = 2;
    ctx.stroke();

    // コンパスアイコン
    const compX = w - 34;
    const compY = mapY + 32;
    ctx.beginPath();
    ctx.arc(compX, compY, 18, 0, Math.PI * 2);
    ctx.fillStyle = "rgba(15, 23, 42, 0.85)";
    ctx.fill();
    ctx.strokeStyle = "#64748b";
    ctx.lineWidth = 1.5;
    ctx.stroke();

    const northDirX = Math.sin(heading);
    const northDirY = -Math.cos(heading);
    ctx.beginPath();
    ctx.moveTo(compX + northDirX * 13, compY + northDirY * 13);
    ctx.lineTo(compX - northDirY * 3.5, compY + northDirX * 3.5);
    ctx.lineTo(compX + northDirY * 3.5, compY - northDirX * 3.5);
    ctx.closePath();
    ctx.fillStyle = "#ef4444";
    ctx.fill();

    ctx.fillStyle = "#ef4444";
    ctx.font = "bold 11px sans-serif";
    ctx.fillText("N", compX - 4, compY - 3);
    ctx.fillStyle = "#cbd5e1";
    ctx.font = "10px sans-serif";
    ctx.fillText("100m", compX - 13, compY + 11);

    ctx.restore();

    ctx.strokeStyle = "#1e3a8a";
    ctx.lineWidth = 2;
    ctx.beginPath();
    ctx.moveTo(leftW, 38);
    ctx.lineTo(leftW, h - 34);
    ctx.stroke();

    // 5. 下部ナビメニュー＆ステータスバー
    ctx.fillStyle = "#0f172a";
    ctx.fillRect(0, h - 34, w, 34);
    ctx.strokeStyle = "#1e3a8a";
    ctx.lineWidth = 1.5;
    ctx.beginPath();
    ctx.moveTo(0, h - 34);
    ctx.lineTo(w, h - 34);
    ctx.stroke();

    ctx.fillStyle = "#38bdf8";
    ctx.font = "bold 12px sans-serif";
    ctx.fillText("MENU", 16, h - 12);
    ctx.fillStyle = "#e2e8f0";
    ctx.fillText("MAP 3D", 74, h - 12);
    ctx.fillStyle = "#94a3b8";
    ctx.fillText("AUDIO: TOKYO FM 80.0", 142, h - 12);
    ctx.fillStyle = "#34d399";
    ctx.font = "bold 11px monospace";
    ctx.fillText(
      `LAT ${wgs.lat.toFixed(5)}N LON ${wgs.lon.toFixed(5)}E (X:${Math.round(carX)} Z:${Math.round(carZ)})`,
      315,
      h - 12,
      w - 325,
    );

    tex.needsUpdate = true;
  }

  public dispose(): void {
    if (this.texture !== null) {
      this.texture.dispose();
      this.texture = null;
    }
    this.canvas = null;
    this.context = null;
    this.labelWidthCache.clear();
    this.cachedWaterBodies = null;
    this.cachedMapBuildings = null;
  }
}
