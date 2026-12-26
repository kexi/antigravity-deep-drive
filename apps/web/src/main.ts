import * as THREE from "three";
import { PhysicsWorld } from "./physics/physicsWorld";
import { VehiclePhysics } from "./physics/vehicle";
import { CarModel } from "./vehicle/carModel";
import {
  PlayerAutopilotController,
  type PlayerAutopilotDrivingStyle,
} from "./vehicle/playerAutopilot";
import { TokyoStationMap, yieldToMainThread, type DriveAreaId } from "./city/tokyoStationMap";
import { GsiAerialGroundSystem } from "./city/gsiAerialGroundSystem";
import { NpcTrafficSystem } from "./city/npcTrafficSystem";
import { UrbanStreetscapeSystem } from "./city/urbanStreetscapeSystem";
import { UrbanTransitSystem } from "./city/urbanTransitSystem";
import {
  OpenWorldStreamingSystem,
  type OpenWorldStreamingStatus,
  type WorldChunkId,
} from "./city/openWorldStreaming";
import { getExposureForEnvironment, WeatherSystem } from "./weather/weatherSystem";
import { CameraController } from "./core/cameraController";
import { InputManager } from "./core/inputManager";
import { MobileHudController } from "./core/mobileHudController";
import { EngineAudioSystem } from "./audio/engineAudioSystem";
import {
  AppStore,
  DRIVE_AREA_IDS,
  parseAppUrlQuery,
  type AppEnoshimaDriveSpotId,
} from "./core/appStore";
import { installDebugBridge, uninstallDebugBridge } from "./core/debugBridge";
import {
  DynamicResolutionScaler,
  getGraphicsQualityPreset,
  getNextGraphicsQuality,
  isGraphicsQuality,
} from "./core/graphicsQuality";
import {
  applyDocumentTranslations,
  formatGsiRoadTelemetry,
  formatLabelPair,
  formatPlateauBuildingTelemetry,
  getUiTranslations,
  i18n,
  isSupportedLocale,
  localizeGamepadStatusText,
  localizeGisAreaHeader,
  localizeGraphicsQualityTexts,
  resolveInitialLocale,
} from "./core/i18n";
import { logger } from "./core/logger";
import {
  buildUrlWithBoostOption,
  parseBoostOption,
  prebuildSceneShaders,
  type ShaderPrebuildReport,
} from "./core/shaderPrebuilder";
import {
  computeStreetReaderContext,
  getObserverRelativePosition,
  sampleStreetReaderTelemetry,
  type StreetReaderRelativePoiItem,
  type StreetReaderRelativePosition,
  type StreetReaderSpatialContext,
} from "./core/streetReader";
import { RoadSignCreatorUI } from "./roads/roadSignCreatorUI";
import { RoadProps } from "./roads/roadProps";
import { JapaneseRoadMaterial } from "./roads/japaneseRoadMaterial";
import { buildLaneDebugOverlayGroup } from "./roads/lanes";
import { setCurbDetailGraphicsQuality } from "./roads/sidewalks/sidewalkMaterials";
import { PuddleMaterial } from "./shaders/puddleShader";
import { resolveCsmSafeShadowMapType } from "./shaders/csmSun";
import { RenderPipeline } from "./shaders/renderPipeline";
import { assetManager } from "./assets/assetManager";
import type { AssetManagerUI } from "./assets/assetManagerUI";
import { shibuyaTextureManager } from "./textures/shibuyaTextureManager";
import { Procedural3DTextureGenerator } from "./textures/procedural3DTexture";
import { configureTextureAnisotropyContext } from "./textures/textureAnisotropy";
import {
  detectDriveArea,
  DRIVE_AREA_DEFINITIONS,
  localToWgs84,
  wgs84ToLocal,
} from "./openData/geoCoords";
import {
  ENOSHIMA_CROSSING_LOCAL,
  ENOSHIMA_HERO_EXCLUSION_BOX,
  ENOSHIMA_ISLAND_HERO_EXCLUSIONS,
  isInsideEnoshimaRegion,
  loadEnoshimaOpenData,
} from "./openData/enoshimaTerrain";
import {
  ENOSHIMA_VIEWPOINTS,
  FirstPersonWalkController,
  type EnoshimaViewpointId,
} from "./core/firstPersonWalkController";
import type { EnoshimaCrossingPhase } from "./city/enoshimaCrossingController";
import { ENOSHIMA_PHASE2_SPAWNS } from "./city/enoshimaSceneBuilder";
import {
  loadTokyoOpenData,
  resolveVehicleSpawnY,
  sampleGsiDemElevation,
  sampleShibuyaTerrainY,
  sampleWorldGroundY,
} from "./openData/gsiPlateauLoader";
import { loadUrbanOpenData } from "./openData/urbanOpenData";
import {
  Plateau3DTilesStreamer,
  type Plateau3DTileLayerId,
  type Plateau3DTilesMode,
  type PlateauThematicMode,
} from "./openData/plateau3dTilesStreamer";
import { PlateauRoadNetworkStreamer } from "./openData/plateauRoadNetworkStreamer";
import {
  PlateauVectorDataSystem,
  type PlateauVectorOverlayId,
} from "./openData/plateauVectorDataSystem";
import { mountReactHudBridge, type ReactHudBridgeHandle } from "./ui/AppHudBridge";
import { mountDrivingRuleHud, type DrivingRuleHudHandle } from "./ui/DrivingRuleHud";
import { DrivingTrafficRuleEngine, SpatialRoadRuleIndex } from "./rules";
import type {
  CameraMode,
  GazePreset,
  GraphicsQuality,
  RoadSurfaceCondition,
  TimeOfDay,
  TurnSignalState,
  WeatherCondition,
  WiperMode,
} from "./types";

export {
  computeStreetReaderContext,
  getObserverRelativePosition,
  type StreetReaderRelativePoiItem,
  type StreetReaderRelativePosition,
  type StreetReaderSpatialContext,
};

export interface ParsedUrlLocationQuery {
  area: DriveAreaId;
  hasCustomCoordinates: boolean;
  hasLatLonQuery: boolean;
  hasXzQuery: boolean;
  hasHeadingQuery: boolean;
  lat: number | null;
  lon: number | null;
  x: number;
  z: number;
  yawRadians: number;
}

interface GpsTelemetrySnapshot {
  lat: number;
  lon: number;
  x: number;
  z: number;
  elevationTpM: number;
  headingDeg: number;
  roadName: string;
  streetscapeContext?: StreetReaderSpatialContext;
}

const COMPASS_LABELS_JA = ["北", "北東", "東", "南東", "南", "南西", "西", "北西"] as const;
const COMPASS_LABELS_EN = ["N", "NE", "E", "SE", "S", "SW", "W", "NW"] as const;

/**
 * コンパス方位角（0°=北, 90°=東, 180°=南, 270°=西）を指定緯度経度における単一右手法線座標系のヨー角（rad）へ変換する。
 */
export function compassHeadingDegToLocalYawRad(
  lat: number,
  lon: number,
  headingDeg: number,
): number {
  const rad = THREE.MathUtils.degToRad(headingDeg);
  const dLat = (Math.cos(rad) * 10.0) / 110946.0;
  const dLon = (Math.sin(rad) * 10.0) / 91188.0;
  const originLocal = wgs84ToLocal(lat, lon);
  const aheadLocal = wgs84ToLocal(lat + dLat, lon + dLon);
  return Math.atan2(aheadLocal.x - originLocal.x, aheadLocal.z - originLocal.z);
}

/**
 * ブラウザ URL クエリ文字列 (`?lat=...&lon=...&area=...&heading=...` または `?x=...&z=...`) を解析し、
 * 初期スポーンまたはワープ用のローカル3D座標 `(x, z)`・6エリア・方位角を返す。
 */
function getEnoshimaDriveWarpSpots(): Record<
  AppEnoshimaDriveSpotId,
  { xRel: number; zRel: number; yawRad: number }
> {
  const pick = (key: string): { xRel: number; zRel: number; yawRad: number } => {
    const s = ENOSHIMA_PHASE2_SPAWNS[key]!;
    return { xRel: s.xRel, zRel: s.zRel, yawRad: s.yawRad };
  };
  return {
    r134_kamakura: pick("r134_kamakura"),
    r134_koshigoe: pick("r134_koshigoe"),
    katase_subana: pick("katase_subana"),
    enoshima_ohashi: pick("enoshima_ohashi_mid"),
    enoshima_parking: pick("enoshima_spa_parking"),
    enoshima_harbor: pick("enoshima_harbor"),
    slope_classic: pick("slope_classic"),
    crossing_closeup: pick("crossing_closeup"),
    r134_enoshima: pick("r134_enoshima"),
    beach_lookback: pick("beach_lookback"),
    station_platform: pick("station_platform"),
    katase_bridge: pick("katase_bridge"),
    bronze_torii_nakamise: pick("bronze_torii_nakamise"),
    shrine_zuishinmon: pick("shrine_zuishinmon"),
    seacandle_summit: pick("seacandle_summit"),
    chigogafuchi_iwaya: pick("chigogafuchi_iwaya"),
    yacht_harbor: pick("yacht_harbor"),
  };
}

export function parseUrlLocationQuery(
  search: string,
  defaultArea: DriveAreaId = "shibuya",
): ParsedUrlLocationQuery {
  const parsed = parseAppUrlQuery(search);
  const urlParams = new URLSearchParams(search.startsWith("?") ? search : `?${search}`);
  const rawHeading = urlParams.get("heading");

  const hasLatLonQuery = parsed.lat !== undefined && parsed.lon !== undefined;
  const hasValidX = parsed.x !== undefined;
  const hasValidZ = parsed.z !== undefined;
  const hasXzQuery = hasValidX || hasValidZ;
  const localFromLatLon = hasLatLonQuery ? wgs84ToLocal(parsed.lat!, parsed.lon!) : null;

  let resolvedArea: DriveAreaId = parsed.area ?? (parsed.drive ? "enoshima" : defaultArea);
  if (hasLatLonQuery && localFromLatLon) {
    resolvedArea = parsed.area ?? detectDriveArea(localFromLatLon.x, localFromLatLon.z);
  } else if (hasValidX || hasValidZ) {
    const fallbackSpawn = DRIVE_AREA_DEFINITIONS[resolvedArea].spawnLocal;
    resolvedArea =
      parsed.area ?? detectDriveArea(parsed.x ?? fallbackSpawn.x, parsed.z ?? fallbackSpawn.z);
  }

  const areaSpawn = TokyoStationMap.getAreaSpawnTransform(resolvedArea);
  const driveSpot =
    !hasLatLonQuery && !hasXzQuery && parsed.drive
      ? getEnoshimaDriveWarpSpots()[parsed.drive]
      : null;
  const defaultX = driveSpot ? ENOSHIMA_CROSSING_LOCAL.x + driveSpot.xRel : areaSpawn.position.x;
  const defaultZ = driveSpot ? ENOSHIMA_CROSSING_LOCAL.z + driveSpot.zRel : areaSpawn.position.z;
  const x = hasValidX ? parsed.x! : localFromLatLon ? localFromLatLon.x : defaultX;
  const z = hasValidZ ? parsed.z! : localFromLatLon ? localFromLatLon.z : defaultZ;

  const hasHeadingQuery = parsed.heading !== undefined;
  let yawRadians = driveSpot ? driveSpot.yawRad : areaSpawn.yawRadians;
  if (hasHeadingQuery) {
    const isDegreeInput =
      Math.abs(parsed.heading!) > Math.PI * 2 ||
      (hasLatLonQuery && !hasXzQuery && !(rawHeading ?? "").includes("."));
    if (isDegreeInput) {
      const refWgs = hasLatLonQuery ? { lat: parsed.lat!, lon: parsed.lon! } : localToWgs84(x, z);
      yawRadians = compassHeadingDegToLocalYawRad(refWgs.lat, refWgs.lon, parsed.heading!);
    } else {
      yawRadians = parsed.heading!;
    }
  }

  return {
    area: resolvedArea,
    hasCustomCoordinates: hasLatLonQuery || hasXzQuery,
    hasLatLonQuery,
    hasXzQuery,
    hasHeadingQuery,
    lat: hasLatLonQuery ? parsed.lat! : null,
    lon: hasLatLonQuery ? parsed.lon! : null,
    x,
    z,
    yawRadians,
  };
}

/**
 * 現在の URL のパス・既存クエリパラメータを保持したまま、`area`, `lat`, `lon`, `heading` を更新した相対 URL を構築する。
 */
export function buildUrlWithGpsCoordinates(
  currentLocationHref: string,
  params: {
    area: DriveAreaId;
    lat: number;
    lon: number;
    headingDeg: number;
  },
): string {
  const url = new URL(currentLocationHref, "http://localhost:3000");
  url.searchParams.set("area", params.area);
  url.searchParams.set("lat", params.lat.toFixed(5));
  url.searchParams.set("lon", params.lon.toFixed(5));
  const normalizedHeadingDeg = ((Math.round(params.headingDeg) % 360) + 360) % 360;
  url.searchParams.set("heading", String(normalizedHeadingDeg));
  url.searchParams.delete("x");
  url.searchParams.delete("z");
  url.searchParams.delete("drive");
  url.searchParams.delete("viewpoint");
  return `${url.pathname}${url.search}${url.hash}`;
}

/**
 * 明示的な共有操作（「共有URLコピー」）時のみ呼び出す、現在地の座標付き完全共有 URL を生成する。
 */
export function buildShareableLocationUrl(
  currentLocationHref: string,
  params: {
    area: DriveAreaId;
    lat: number;
    lon: number;
    headingDeg: number;
  },
): string {
  const fallbackBase = "http://localhost:3000";
  const baseHref = /^https?:\/\//i.test(currentLocationHref) ? currentLocationHref : fallbackBase;
  const relativeUrl = buildUrlWithGpsCoordinates(baseHref, params);
  const fullUrl = new URL(relativeUrl, baseHref);
  // Why /drive.html をルートパスへ正規化するか:
  // 共有リンクを開いた受け手が必ず OGP 付き軽量確認ページ（index.html）へ最初に着地し、
  // 大容量データ通信に同意したうえで該当座標へスポーンできるようにするため。
  const isDrivePagePath = fullUrl.pathname.toLowerCase().endsWith("/drive.html");
  if (isDrivePagePath) {
    fullUrl.pathname = fullUrl.pathname.replace(/drive\.html$/i, "");
  }
  return fullUrl.href;
}

const LOCATION_COORD_QUERY_KEYS = ["lat", "lon", "lng", "x", "z", "heading"] as const;

function hasLocationCoordsInSearch(search: string): boolean {
  const params = new URLSearchParams(search.startsWith("?") ? search : `?${search}`);
  return LOCATION_COORD_QUERY_KEYS.some((key) => params.has(key));
}

/**
 * URL クエリから緯度経度・ローカル座標・方位角（lat/lon/lng/x/z/heading）を除去し、
 * その他のオプション（area/time/weather/camera/graphics/autostart 等）を保持した相対 URL を返す。
 */
export function stripLocationCoordsFromUrl(currentLocationHref: string): string {
  const url = new URL(currentLocationHref, "http://localhost:3000");
  for (const key of LOCATION_COORD_QUERY_KEYS) {
    url.searchParams.delete(key);
  }
  return `${url.pathname}${url.search}${url.hash}`;
}

function shouldAutoOpenAssetManager(loc: Location): boolean {
  const segments = loc.pathname
    .toLowerCase()
    .split("/")
    .filter((s) => s.length > 0);
  if (segments.includes("assets") || segments.includes("asset-manager")) {
    return true;
  }
  const params = new URLSearchParams(loc.search);
  const raw = (
    params.get("assets") ??
    params.get("assetManager") ??
    params.get("asset_manager") ??
    ""
  )
    .trim()
    .toLowerCase();
  if (raw === "1" || raw === "true" || raw === "on" || raw === "open") {
    return true;
  }
  const cleanHash = loc.hash.replace(/^#\/?/, "").trim().toLowerCase();
  return cleanHash === "assets" || cleanHash === "asset-manager";
}

export interface BootstrapAppOptions {
  readonly initialLocaleOverride?: "ja" | "en" | "zh";
}

export async function bootstrapApp(options: BootstrapAppOptions = {}): Promise<void> {
  if (typeof document === "undefined") {
    return;
  }
  const canvas = document.getElementById("webgl-canvas") as HTMLCanvasElement | null;
  if (!canvas) {
    return;
  }

  const bootTrace = logger.startTrace("app.bootstrap");
  const urlQuery = parseAppUrlQuery(window.location.search);
  const initialLocale =
    options.initialLocaleOverride ?? resolveInitialLocale({ search: window.location.search });
  const initialLocationQuery = parseUrlLocationQuery(window.location.search, "shibuya");
  const initialQuality: GraphicsQuality = urlQuery.quality ?? "high";
  const initialGraphicsPreset = getGraphicsQualityPreset(initialQuality);

  const store = new AppStore({
    area: initialLocationQuery.area,
    graphicsQuality: initialQuality,
    motionBlurEnabled: initialGraphicsPreset.postProcessMotionBlur,
    boostEnabled: parseBoostOption(window.location),
    drivingRulesEnabled: urlQuery.drivingRules ?? true,
    autopilotEnabled: urlQuery.autopilot ?? false,
    locale: initialLocale,
  });

  // --- DOM 要素参照（起動時に1回だけ取得） ---
  const titleScreenOverlay = document.getElementById("title-screen-overlay");
  const loadingProgressBar = document.getElementById("loading-progress-bar");
  const loadingProgressFill = document.getElementById("loading-progress-fill");
  const loadingStatusText = document.getElementById("loading-status-text");
  const loadingPercentText = document.getElementById("loading-percent-text");
  const loadingChunkDetail = document.getElementById("loading-chunk-detail");
  const loadingRetryBtn = document.getElementById("loading-retry-btn") as HTMLButtonElement | null;
  const startDriveBtn = document.getElementById("start-drive-btn") as HTMLButtonElement | null;

  const worldStreamingBanner = document.getElementById("world-streaming-banner");
  const streamingBannerTitle = document.getElementById("streaming-banner-title");
  const streamingBannerPercent = document.getElementById("streaming-banner-percent");
  const streamingBannerFill = document.getElementById("streaming-banner-fill");
  const streamingBannerDetail = document.getElementById("streaming-banner-detail");
  const streamingBannerRetryBtn = document.getElementById(
    "streaming-banner-retry-btn",
  ) as HTMLButtonElement | null;

  const speedDisplay = document.getElementById("speed-display");
  const gearIndicator = document.getElementById("gear-indicator");
  const turnSignalStatus = document.getElementById("turn-signal-status");
  const hudTurnSignalBadge = document.getElementById("hud-turn-signal-badge");
  const soundStatus = document.getElementById("sound-status");
  const blurStatus = document.getElementById("blur-status");
  const graphicsStatus = document.getElementById("graphics-status");
  const boostStatus = document.getElementById("boost-status");
  const gamepadStatusBadge = document.getElementById("gamepad-status-badge");
  const gamepadHudStatus = document.getElementById("gamepad-hud-status");
  const hudClockBadge = document.getElementById("hud-clock-badge");
  const hudGazeBadge = document.getElementById("hud-gaze-badge");
  const hudSoundBadge = document.getElementById("hud-sound-badge");
  const soundVolumeSlider = document.getElementById(
    "sound-volume-slider",
  ) as HTMLInputElement | null;
  const soundVolumeValue = document.getElementById("sound-volume-value");
  const hudGraphicsBadge = document.getElementById("hud-graphics-badge");
  const hudBoostBadge = document.getElementById("hud-boost-badge");
  const quickSoundBtn = document.getElementById("quick-sound-btn") as HTMLButtonElement | null;
  const quickRulesBtn = document.getElementById("quick-rules-btn") as HTMLButtonElement | null;
  const quickAutopilotBtn = document.getElementById(
    "quick-autopilot-btn",
  ) as HTMLButtonElement | null;
  const hudAutopilotBadge = document.getElementById("hud-autopilot-badge");
  const hudDrivingRulesBadge = document.getElementById("hud-driving-rules-badge");
  const resetDrivingRulesBtn = document.getElementById(
    "reset-driving-rules-btn",
  ) as HTMLButtonElement | null;
  const gisAreaHeader = document.getElementById("gis-area-header");
  const gisCoordDisplay = document.getElementById("gis-coord-display");
  const gisRoadDisplay = document.getElementById("gis-road-display");
  const gisBldgDisplay = document.getElementById("gis-bldg-display");
  const gisPlateauUrbanDisplay = document.getElementById("gis-plateau-urban-display");
  const gisPlateauPoiDisplay = document.getElementById("gis-plateau-poi-display");
  const gisStreamingDisplay = document.getElementById("gis-streaming-display");
  const plateauModeBtns = document.querySelectorAll<HTMLButtonElement>(
    "#plateau-mode-buttons button[data-plateau-mode]",
  );
  const plateauRoadMvtBtn = document.querySelector<HTMLButtonElement>(
    '#plateau-mode-buttons button[data-plateau-road-mvt="toggle"]',
  );
  const plateauThemeBtns = document.querySelectorAll<HTMLButtonElement>(
    "#plateau-theme-buttons button",
  );
  const plateauLayerBtns = document.querySelectorAll<HTMLButtonElement>(
    "#plateau-3d-layer-buttons button",
  );
  const plateauVectorBtns = document.querySelectorAll<HTMLButtonElement>(
    "#plateau-vector-overlay-buttons button",
  );
  const gpsLiveLatLon = document.getElementById("gps-live-latlon");
  const gpsLiveXyz = document.getElementById("gps-live-xyz");
  const gpsCopyBtn = document.getElementById("gps-copy-btn") as HTMLButtonElement | null;
  const shareLocationBtn = document.getElementById(
    "share-location-btn",
  ) as HTMLButtonElement | null;
  const quickShareBtn = document.getElementById("quick-share-btn") as HTMLButtonElement | null;
  const shareLocationModal = document.getElementById(
    "share-location-modal",
  ) as HTMLDivElement | null;
  const shareModalPreviewUrl = document.getElementById(
    "share-modal-preview-url",
  ) as HTMLElement | null;
  const shareModalConfirmBtn = document.getElementById(
    "share-modal-confirm-btn",
  ) as HTMLButtonElement | null;
  const shareModalCancelBtn = document.getElementById(
    "share-modal-cancel-btn",
  ) as HTMLButtonElement | null;
  const hudCoordStatus = document.getElementById("hud-coord-status");
  const streamingStatus = document.getElementById("streaming-status");

  const langBtns = document.querySelectorAll<HTMLButtonElement>(
    "#lang-buttons button, #title-lang-buttons button",
  );
  const areaBtns = document.querySelectorAll<HTMLButtonElement>(
    "#area-buttons button, #title-area-buttons button",
  );
  const timeBtns = document.querySelectorAll<HTMLButtonElement>("#time-buttons button");
  const weatherBtns = document.querySelectorAll<HTMLButtonElement>("#weather-buttons button");
  const roadSurfaceBtns = document.querySelectorAll<HTMLButtonElement>(
    "#road-surface-buttons button",
  );
  const cameraBtns = document.querySelectorAll<HTMLButtonElement>("#camera-buttons button");
  const enoshimaViewpointBar = document.getElementById("enoshima-viewpoint-bar");
  const enoshimaViewpointBtns = document.querySelectorAll<HTMLButtonElement>(
    "#enoshima-viewpoint-bar button[data-enoshima-viewpoint]",
  );
  const enoshimaDriveWarpBtns = document.querySelectorAll<HTMLButtonElement>(
    "#enoshima-drive-warp-buttons button[data-enoshima-drive]",
  );
  const enoshimaWalkHintEl = document.getElementById("enoshima-walk-hint");
  const gazeBtns = document.querySelectorAll<HTMLButtonElement>("#gaze-buttons button");
  const wiperBtns = document.querySelectorAll<HTMLButtonElement>("#wiper-buttons button");
  const turnSignalBtns = document.querySelectorAll<HTMLButtonElement>(
    "#turn-signal-buttons button",
  );
  const blurBtns = document.querySelectorAll<HTMLButtonElement>("#blur-buttons button");
  const soundBtns = document.querySelectorAll<HTMLButtonElement>("#sound-buttons button");
  const graphicsBtns = document.querySelectorAll<HTMLButtonElement>(
    "#graphics-buttons button, #title-graphics-buttons button",
  );
  const boostBtns = document.querySelectorAll<HTMLButtonElement>(
    "#boost-buttons button, #title-boost-buttons button",
  );
  const drivingRulesBtns = document.querySelectorAll<HTMLButtonElement>(
    "#driving-rules-buttons button[data-driving-rules]",
  );
  const autopilotBtns = document.querySelectorAll<HTMLButtonElement>(
    "#autopilot-buttons button[data-autopilot]",
  );
  const autopilotStyleBtns = document.querySelectorAll<HTMLButtonElement>(
    "#autopilot-style-buttons button[data-autopilot-style]",
  );

  type LoadingStageKey =
    | "loadingStageInit"
    | "loadingStageOpenData"
    | "loadingStageTextures"
    | "loadingStagePhysics"
    | "loadingStageCity"
    | "loadingStagePriorityChunks"
    | "loadingStageShaderPrebuild"
    | "loadingStageReady";

  let currentLoadingStageKey: LoadingStageKey = "loadingStageInit";
  let currentLoadingPercent = 10;

  const updateLoadingProgress = (percent: number, stageKey: LoadingStageKey): void => {
    currentLoadingPercent = Math.max(0, Math.min(100, Math.round(percent)));
    currentLoadingStageKey = stageKey;
    const dict = i18n.t();
    if (loadingProgressFill) {
      loadingProgressFill.style.width = `${currentLoadingPercent}%`;
    }
    loadingProgressBar?.setAttribute("aria-valuenow", String(currentLoadingPercent));
    if (loadingPercentText) {
      loadingPercentText.textContent = `${currentLoadingPercent}%`;
    }
    if (loadingStatusText) {
      loadingStatusText.textContent = dict[stageKey];
    }
  };

  // 0. 言語初期化 & アセット・オープンデータ読込
  i18n.setLocale(initialLocale);
  applyDocumentTranslations(initialLocale);
  updateLoadingProgress(15, "loadingStageOpenData");

  await logger.withAsyncTrace(
    "bootstrap",
    "loadAssetsAndOpenData",
    async () => {
      await Promise.all([
        assetManager.loadFromUrl(),
        loadTokyoOpenData(),
        loadUrbanOpenData(),
        loadEnoshimaOpenData(),
      ]);
    },
    {
      target:
        "assets.yml + plateau_25_municipalities_2025 + gsi_dem1a_aerial + tokyo_urban_opendata + enoshima_opendata",
    },
  );
  updateLoadingProgress(40, "loadingStageTextures");

  // 1. レンダラー・シーン・カメラ・統合描画パイプライン初期化
  const renderer = new THREE.WebGLRenderer({
    canvas,
    antialias: true,
    powerPreference: "high-performance",
  });
  const dynamicResolutionScaler = new DynamicResolutionScaler(
    initialQuality,
    window.devicePixelRatio,
  );
  const initialEffectivePixelRatio = dynamicResolutionScaler.getCurrentPixelRatio();
  renderer.setPixelRatio(initialEffectivePixelRatio);
  renderer.setSize(window.innerWidth, window.innerHeight);
  renderer.shadowMap.enabled = initialGraphicsPreset.shadowsEnabled;
  renderer.shadowMap.type = resolveCsmSafeShadowMapType(
    initialGraphicsPreset.shadowMapType,
    initialGraphicsPreset.csmEnabled,
  );
  renderer.shadowMap.autoUpdate = false;
  renderer.shadowMap.needsUpdate = true;
  renderer.outputColorSpace = THREE.SRGBColorSpace;
  renderer.toneMapping = THREE.ACESFilmicToneMapping;
  renderer.toneMappingExposure = getExposureForEnvironment("day", "clear", false);

  // 都市・道路・航空写真テクスチャの生成より前に GPU ハードウェア最大異方性と初期品質を確定する
  const rendererMaxAnisotropy = renderer.capabilities.getMaxAnisotropy();
  configureTextureAnisotropyContext(rendererMaxAnisotropy, initialQuality);
  shibuyaTextureManager.setGraphicsQuality(initialQuality, rendererMaxAnisotropy);
  Procedural3DTextureGenerator.setGraphicsQuality(initialQuality);
  JapaneseRoadMaterial.setGraphicsQuality(initialQuality);
  PuddleMaterial.setGraphicsQuality(initialQuality);
  setCurbDetailGraphicsQuality(initialQuality);

  const scene = new THREE.Scene();
  const cameraController = new CameraController(window.innerWidth / window.innerHeight);
  // Why initialEffectivePixelRatio を乗算するか:
  // CSS ピクセル寸法のままオフスクリーン描画すると Retina 環境で実質 0.5x 未満の解像度になり、
  // 道路青看板や袖看板の漢字・細線が拡大ぼけするため物理ピクセル基準でレンダーターゲットを確保する。
  const renderPipeline = new RenderPipeline(
    renderer,
    cameraController.camera,
    Math.round(window.innerWidth * initialEffectivePixelRatio),
    Math.round(window.innerHeight * initialEffectivePixelRatio),
    initialQuality,
  );

  // 2. 物理エンジン・都市マップ・チャンクストリーミング構築
  updateLoadingProgress(58, "loadingStagePhysics");
  const physics = await logger.withAsyncTrace("physics", "initRapierWorld", async () =>
    PhysicsWorld.getInstance(),
  );
  updateLoadingProgress(58, "loadingStageCity");
  const cityMap = await logger.withAsyncTrace("city", "buildTokyoStationMap", async () =>
    TokyoStationMap.createProgressive(scene, physics.world, physics.rapier, {
      deferGlbLoads: true,
      graphicsQuality: initialQuality,
      onBuildProgress: (progress01) => {
        updateLoadingProgress(58 + Math.round(progress01 * 20), "loadingStageCity");
      },
    }),
  );

  const streamingSystem = new OpenWorldStreamingSystem({
    quality: initialQuality,
    callbacks: {
      onActivateChunk: async (chunkId) => {
        await cityMap.activateWorldChunk(chunkId);
        renderPipeline.syncAllCsmMaterials(scene);
        renderer.shadowMap.needsUpdate = true;
      },
      onEvictChunk: (chunkId) => {
        cityMap.evictWorldChunk(chunkId);
        renderer.shadowMap.needsUpdate = true;
      },
      onUpdateChunkTransition: (chunkId, alpha) => {
        cityMap.setWorldChunkTransition(chunkId, alpha);
      },
      getGpuMemoryStats: () => ({
        geometries: renderer.info.memory.geometries,
        textures: renderer.info.memory.textures,
      }),
    },
  });
  for (const [chunkId, count] of Object.entries(cityMap.getChunkObjectCounts())) {
    streamingSystem.setChunkBoundObjectCount(chunkId as WorldChunkId, count);
  }

  // 車線デバッグ可視化 & Instanced NPC 交通車両システム & リアルタイム交通ルールエンジン
  const laneGraph = cityMap.getLaneGraph();
  const roadInfrastructure = cityMap.getRoadInfrastructure();
  const trafficSignalController = cityMap.getTrafficSignalController();
  const sidewalkSystem = cityMap.getSidewalkSystem();
  const spatialRuleIndex = new SpatialRoadRuleIndex(laneGraph, roadInfrastructure.signs());
  const drivingRuleEngine = new DrivingTrafficRuleEngine(
    spatialRuleIndex,
    store.get("drivingRulesEnabled"),
  );
  const playerAutopilot = new PlayerAutopilotController(laneGraph);
  const npcTraffic = new NpcTrafficSystem(laneGraph, {
    maxVehicles: 56,
    physics: { world: physics.world, rapier: physics.rapier },
  });
  scene.add(npcTraffic.group);

  // 実測オープンデータ駆動の街並み強化4系統（GSI空中写真グラウンド・日本の街並みプロップ・実路線電車・PLATEAU 3D Tiles）
  const gsiAerialGround = new GsiAerialGroundSystem({
    quality: initialQuality,
    maxAnisotropy: rendererMaxAnisotropy,
  });
  gsiAerialGround.attachRoadCorridors(laneGraph);
  const shibuyaTerrainMesh = cityMap.getShibuyaTerrainMesh();
  if (shibuyaTerrainMesh) {
    gsiAerialGround.applyAerialTextureToShibuyaTerrain(shibuyaTerrainMesh);
  }
  scene.add(gsiAerialGround.group);

  await yieldToMainThread();
  updateLoadingProgress(79, "loadingStageCity");
  const urbanStreetscape = new UrbanStreetscapeSystem({
    quality: initialQuality,
    isBlockedByRoad: (x, z, clearanceM) => cityMap.isPointOnDrivableRoad(x, z, clearanceM),
    sampleGroundY: sampleWorldGroundY,
  });
  urbanStreetscape.buildFromOpenData();
  scene.add(urbanStreetscape.group);

  await yieldToMainThread();
  updateLoadingProgress(81, "loadingStageCity");
  const urbanTransit = new UrbanTransitSystem({
    sampleGroundY: sampleWorldGroundY,
    isBlockedByRoad: (x, z, clearanceM) => cityMap.isPointOnDrivableRoad(x, z, clearanceM),
  });
  urbanTransit.setGraphicsQuality(initialQuality);
  urbanTransit.buildFromOpenData();
  scene.add(urbanTransit.group);

  const plateauRoadNetwork = new PlateauRoadNetworkStreamer({
    enabled: true,
    quality: initialQuality,
    sampleGroundY: sampleWorldGroundY,
    maxConcurrentDownloads: initialQuality === "high" ? 4 : 3,
  });
  scene.add(plateauRoadNetwork.group);

  const plateau3dTiles = new Plateau3DTilesStreamer({
    mode: urlQuery.plateau3dTiles ?? "hybrid",
    thematicMode: urlQuery.plateauTheme ?? "realistic",
    enabledLayers: urlQuery.plateauLayers,
    quality: initialQuality,
    exclusionBoxes: [
      ...cityMap.getPlateauDistrictCoverageBoxes(),
      ENOSHIMA_HERO_EXCLUSION_BOX,
      ...ENOSHIMA_ISLAND_HERO_EXCLUSIONS,
    ],
    sampleGroundY: sampleWorldGroundY,
    isBlockedByRoad: (x, z, clearanceM) =>
      cityMap.isPointOnDrivableRoad(x, z, clearanceM) ||
      plateauRoadNetwork.isPointOnPlateauRoad(x, z, clearanceM),
    physics: {
      world: physics.world,
      rapier: physics.rapier,
      staticBody: cityMap.getWorldOriginStaticBody(),
    },
    onBuildingTileCoverageChange: (tileId, bounds) => {
      cityMap.setDynamicPlateauTileSuppression(tileId, bounds);
    },
    maxConcurrentDownloads: initialQuality === "high" ? 6 : 4,
  });
  scene.add(plateau3dTiles.group);

  const plateauVectorData = new PlateauVectorDataSystem({
    sampleGroundY: sampleWorldGroundY,
  });
  scene.add(plateauVectorData.group);

  const syncPlateauControlButtons = (): void => {
    const activeMode = plateau3dTiles.getMode();
    plateauModeBtns.forEach((btn) =>
      btn.classList.toggle("active", btn.dataset.plateauMode === activeMode),
    );
    if (plateauRoadMvtBtn) {
      plateauRoadMvtBtn.classList.toggle("active", plateauRoadNetwork.isEnabled());
    }
    const activeTheme = plateau3dTiles.getThematicMode();
    plateauThemeBtns.forEach((btn) =>
      btn.classList.toggle("active", btn.dataset.plateauTheme === activeTheme),
    );
    plateauLayerBtns.forEach((btn) => {
      const layer = btn.dataset.plateauLayer as Plateau3DTileLayerId | undefined;
      btn.classList.toggle("active", layer ? plateau3dTiles.isLayerEnabled(layer) : false);
    });
    plateauVectorBtns.forEach((btn) => {
      const overlay = btn.dataset.plateauVector as PlateauVectorOverlayId | undefined;
      btn.classList.toggle("active", overlay ? plateauVectorData.isOverlayEnabled(overlay) : false);
    });
  };
  syncPlateauControlButtons();

  (
    window as unknown as {
      __DEEP_DRIVE_URBAN_SYSTEMS__?: () => Record<string, unknown>;
    }
  ).__DEEP_DRIVE_URBAN_SYSTEMS__ = () => {
    const pos = vehiclePhysics.getState().position;
    return {
      streetscape: urbanStreetscape.getStats(),
      utilityPoles: cityMap.getUtilityPoleSummary(),
      transit: urbanTransit.getStats(),
      transitAudit: urbanTransit.getTrackSupportAudit(),
      plateau3dTiles: plateau3dTiles.getStats(),
      plateau3dTilesGroundingAudit: plateau3dTiles.getGroundingAudit(),
      plateauRoads: plateauRoadNetwork.getStats(),
      plateauVector: plateauVectorData.getStats(),
      plateauUrbanContext: plateauVectorData.queryUrbanContext(pos.x, pos.z),
      gsiAerial: gsiAerialGround.getStats(),
      gsiAerialLiveTiles: gsiAerialGround.getLoadedLiveTileCount(),
      npcFleet: npcTraffic.getFleetBreakdown(),
      npcModelSource: npcTraffic.getModelSource(),
      transitModelSource: urbanTransit.getModelSource(),
    };
  };
  let laneDebugOverlayGroup: THREE.Group | null = null;
  const setDebugLanesVisible = (enabled: boolean): boolean => {
    if (enabled && !laneDebugOverlayGroup) {
      laneDebugOverlayGroup = buildLaneDebugOverlayGroup(laneGraph, {
        elevationSampler: sampleWorldGroundY,
      });
      scene.add(laneDebugOverlayGroup);
    }
    if (laneDebugOverlayGroup) {
      laneDebugOverlayGroup.visible = enabled;
    }
    return enabled;
  };
  if (urlQuery.debugLanes) {
    setDebugLanesVisible(true);
  }

  // 3. 車両物理・3Dモデル・天候・入力・音響初期化
  const initialAreaSpawn = TokyoStationMap.getAreaSpawnTransform(initialLocationQuery.area);
  const shouldSampleExactSpawnY =
    initialLocationQuery.hasCustomCoordinates || initialLocationQuery.area === "enoshima";
  const startY = shouldSampleExactSpawnY
    ? resolveVehicleSpawnY(initialLocationQuery.x, initialLocationQuery.z)
    : initialAreaSpawn.position.y;
  const startPosition = new THREE.Vector3(initialLocationQuery.x, startY, initialLocationQuery.z);
  let activeSpawnTransform = {
    position: startPosition.clone(),
    yawRadians: initialLocationQuery.yawRadians,
  };

  const vehiclePhysics = new VehiclePhysics(physics.world, physics.rapier, startPosition);
  if (initialLocationQuery.yawRadians !== 0) {
    vehiclePhysics.resetPosition(startPosition, initialLocationQuery.yawRadians);
  }
  vehiclePhysics.setObstacleColliderHandles(cityMap.obstacleColliderHandles);
  vehiclePhysics.setDrivableColliderHandles(cityMap.getDrivableColliderHandles());
  vehiclePhysics.setDynamicObstacleColliderHandles(npcTraffic.getPhysicsColliderHandles());
  cityMap.onObstacleCollidersChanged = (handles) => {
    vehiclePhysics.setObstacleColliderHandles(handles);
  };
  cityMap.onDrivableCollidersChanged = (handles) => {
    vehiclePhysics.setDrivableColliderHandles(handles);
  };

  const carModel = new CarModel();
  carModel.setLocale(initialLocale);
  scene.add(carModel.group);

  const weatherSystem = new WeatherSystem(scene);
  weatherSystem.applyPreset(assetManager.getDefaultWeather());
  cityMap.updateRainWetness(weatherSystem.wetness, 0, weatherSystem.getPuddleEnvironmentParams());

  const inputManager = new InputManager(canvas);
  const engineAudio = new EngineAudioSystem();

  // --- GPS & URL 同期 ---
  let latestGpsTelemetry: GpsTelemetrySnapshot = {
    lat: DRIVE_AREA_DEFINITIONS[initialLocationQuery.area].wgs84.lat,
    lon: DRIVE_AREA_DEFINITIONS[initialLocationQuery.area].wgs84.lon,
    x: startPosition.x,
    z: startPosition.z,
    elevationTpM: 15.2,
    headingDeg: 0,
    roadName: "",
  };
  let reactHudHandle: ReactHudBridgeHandle | null = null;
  let drivingRuleHudHandle: DrivingRuleHudHandle | null = null;

  // Why not 走行中に history.replaceState で ?lat=&lon= を自動更新しないか:
  // 緯度経度は自宅・職場等のプライバシー情報となり得るため、アドレスバー・ブラウザ履歴への常時露出を避け、
  // ユーザーが明示的に「共有URLコピー」を実行したときのみ座標付き URL を生成する。
  const updateGpsDisplays = (
    pos: { x: number; z: number },
    headingAngleRad: number,
  ): {
    snapshot: GpsTelemetrySnapshot;
    telemetry: ReturnType<typeof sampleStreetReaderTelemetry>;
    compassLabel: string;
  } => {
    const wgs = localToWgs84(pos.x, pos.z);
    const demTp = sampleGsiDemElevation(pos.x, pos.z);
    const fwdX = Math.sin(headingAngleRad);
    const fwdZ = Math.cos(headingAngleRad);
    const wgsAhead = localToWgs84(pos.x + fwdX * 10, pos.z + fwdZ * 10);
    const dLat = wgsAhead.lat - wgs.lat;
    const dLon = (wgsAhead.lon - wgs.lon) * Math.cos((wgs.lat * Math.PI) / 180);
    const headingDeg =
      ((Math.round(THREE.MathUtils.radToDeg(Math.atan2(dLon, dLat))) % 360) + 360) % 360;
    const compassIdx = Math.round(headingDeg / 45) % 8;
    const locale = i18n.getLocale();
    const compassLabel =
      locale === "en" ? COMPASS_LABELS_EN[compassIdx] : COMPASS_LABELS_JA[compassIdx];
    const telemetry = sampleStreetReaderTelemetry(pos.x, pos.z, headingAngleRad, locale);

    latestGpsTelemetry = {
      lat: wgs.lat,
      lon: wgs.lon,
      x: Number(pos.x.toFixed(2)),
      z: Number(pos.z.toFixed(2)),
      elevationTpM: demTp,
      headingDeg,
      roadName: telemetry.nearestRoad.displayName,
      streetscapeContext: telemetry.context,
    };

    const latLonText = `${wgs.lat.toFixed(5)}°N, ${wgs.lon.toFixed(5)}°E`;
    if (gisCoordDisplay) {
      gisCoordDisplay.textContent = `${latLonText} (TP +${demTp.toFixed(2)}m)`;
    }
    if (gpsLiveLatLon) {
      gpsLiveLatLon.textContent = latLonText;
    }
    if (gpsLiveXyz) {
      gpsLiveXyz.textContent = `X: ${pos.x.toFixed(1)} · Z: ${pos.z.toFixed(1)} · TP +${demTp.toFixed(1)}m · ${compassLabel} ${headingDeg}°`;
      gpsLiveXyz.title = telemetry.context.sceneSummary;
    }
    if (hudCoordStatus) {
      hudCoordStatus.textContent = `${latLonText} (X:${Math.round(pos.x)} Z:${Math.round(pos.z)})`;
    }
    return { snapshot: latestGpsTelemetry, telemetry, compassLabel };
  };

  const initialGpsResult = updateGpsDisplays(startPosition, initialLocationQuery.yawRadians);

  // 共有 URL 経由で起動した場合も、初期座標復元後はアドレスバーから緯度経度・座標クエリを除去する
  const stripCoordsFromBrowserAddressBar = (): void => {
    const canReplaceUrl = typeof window.history?.replaceState === "function";
    if (!canReplaceUrl || !hasLocationCoordsInSearch(window.location.search)) {
      return;
    }
    window.history.replaceState(null, "", stripLocationCoordsFromUrl(window.location.href));
  };
  stripCoordsFromBrowserAddressBar();

  type PendingShareLocationPayload = {
    shareUrl: string;
    area: ReturnType<typeof detectDriveArea>;
    headingDeg: number;
    roadName: string;
    triggerBtn: HTMLButtonElement | null;
  };
  let pendingSharePayload: PendingShareLocationPayload | null = null;

  const isShareModalOpen = (): boolean =>
    Boolean(shareLocationModal && !shareLocationModal.classList.contains("is-hidden"));

  const closeShareLocationModal = (): void => {
    shareLocationModal?.classList.add("is-hidden");
    const prevTriggerBtn = pendingSharePayload?.triggerBtn ?? null;
    pendingSharePayload = null;
    shareModalConfirmBtn?.blur();
    shareModalCancelBtn?.blur();
    prevTriggerBtn?.blur();
  };

  const executeShareLocationCopy = async (payload: PendingShareLocationPayload): Promise<void> => {
    const feedbackBtn = payload.triggerBtn ?? gpsCopyBtn;
    const isHeaderShareBtn = feedbackBtn === shareLocationBtn || feedbackBtn === quickShareBtn;
    try {
      await navigator.clipboard.writeText(payload.shareUrl);
      if (feedbackBtn) {
        const dict = getUiTranslations(i18n.getLocale());
        const doneLabel = isHeaderShareBtn ? dict.shareLocationCopiedBtn : dict.gpsCopyShareUrlDone;
        feedbackBtn.textContent = doneLabel;
        window.setTimeout(() => {
          const currentDict = getUiTranslations(i18n.getLocale());
          if (feedbackBtn.textContent === doneLabel) {
            feedbackBtn.textContent = isHeaderShareBtn
              ? currentDict.shareLocationBtn
              : currentDict.gpsCopyShareUrlBtn;
          }
        }, 1600);
      }
    } catch {
      // クリップボード権限非対応時はログのみ記録
    }
    // プライバシー配慮として構造化ログへ精密な lat/lon は記録しない
    logger.info("gis", "share_url.copied", "現在地の座標付き共有URLをクリップボードへコピー", {
      area: payload.area,
      headingDeg: payload.headingDeg,
      road: payload.roadName,
    });
    feedbackBtn?.blur();
  };

  const openShareLocationModal = (triggerBtn?: HTMLButtonElement | null): void => {
    const loc = latestGpsTelemetry;
    const area = detectDriveArea(loc.x, loc.z);
    const shareUrl = buildShareableLocationUrl(window.location.href, {
      area,
      lat: loc.lat,
      lon: loc.lon,
      headingDeg: loc.headingDeg,
    });
    const payload: PendingShareLocationPayload = {
      shareUrl,
      area,
      headingDeg: loc.headingDeg,
      roadName: loc.roadName,
      triggerBtn: triggerBtn ?? null,
    };
    const hasModalDom = shareLocationModal !== null && shareModalConfirmBtn !== null;
    if (!hasModalDom) {
      void executeShareLocationCopy(payload);
      return;
    }
    pendingSharePayload = payload;
    if (shareModalPreviewUrl) {
      shareModalPreviewUrl.textContent = payload.shareUrl;
    }
    shareLocationModal.classList.remove("is-hidden");
    // Why not 確認ボタンへ初期フォーカスするか:
    // 運転中の Space(ハンドブレーキ) / Enter 誤押下で即コピー確定される事故を防ぐため、安全なキャンセル側へフォーカスする。
    shareModalCancelBtn?.focus();
  };

  const confirmCopyShareLocationUrl = async (): Promise<void> => {
    const payload = pendingSharePayload;
    closeShareLocationModal();
    const hasPayload = payload !== null;
    if (!hasPayload) {
      return;
    }
    await executeShareLocationCopy(payload);
  };

  gpsCopyBtn?.addEventListener("click", () => {
    openShareLocationModal(gpsCopyBtn);
  });
  shareLocationBtn?.addEventListener("click", () => {
    openShareLocationModal(shareLocationBtn);
  });
  quickShareBtn?.addEventListener("click", () => {
    openShareLocationModal(quickShareBtn);
  });
  shareModalConfirmBtn?.addEventListener("click", () => {
    void confirmCopyShareLocationUrl();
  });
  shareModalCancelBtn?.addEventListener("click", () => {
    closeShareLocationModal();
  });
  shareLocationModal?.addEventListener("click", (event) => {
    const isBackdropClick = event.target === shareLocationModal;
    if (isBackdropClick) {
      closeShareLocationModal();
    }
  });
  window.addEventListener("keydown", (event) => {
    const isEscapeWhileModalOpen = event.key === "Escape" && isShareModalOpen();
    if (!isEscapeWhileModalOpen) {
      return;
    }
    event.preventDefault();
    closeShareLocationModal();
  });

  // オプション React HUD マウント（`#react-hud-mount` が存在する場合にリアクティブ層を起動）
  const reactHudContainer = document.getElementById("react-hud-mount");
  if (reactHudContainer) {
    reactHudHandle = mountReactHudBridge(reactHudContainer, {
      store,
      initialTelemetry: {
        speedKmh: 0,
        gear: "D 1",
        gps: {
          ...initialGpsResult.snapshot,
          compassLabel: initialGpsResult.compassLabel,
          sceneSummary: initialGpsResult.telemetry.context.sceneSummary,
        },
      },
      onCopyGps: () => {
        openShareLocationModal();
      },
    });
  }

  const syncDrivingRuleUiTexts = (): void => {
    const enabled = store.get("drivingRulesEnabled");
    const snap = drivingRuleEngine.getSnapshot();
    const dict = getUiTranslations(i18n.getLocale());
    if (quickRulesBtn) {
      quickRulesBtn.textContent = enabled ? dict.quickRulesOn : dict.quickRulesOff;
      quickRulesBtn.classList.toggle("active", enabled);
    }
    drivingRulesBtns.forEach((btn) => {
      btn.classList.toggle("active", btn.dataset.drivingRules === (enabled ? "on" : "off"));
    });
    if (hudDrivingRulesBadge) {
      hudDrivingRulesBadge.textContent = enabled ? `ON (${snap.score} · ${snap.grade})` : "OFF";
    }
  };

  const setDrivingRulesEnabled = (enabled: boolean, source: string): void => {
    store.setState({ drivingRulesEnabled: enabled });
    drivingRuleEngine.setEnabled(enabled);
    const snap = drivingRuleEngine.getSnapshot();
    drivingRuleHudHandle?.updateSnapshot(snap);
    syncDrivingRuleUiTexts();
    logger.info("driving-rules", "driving_rules.toggle", "交通ルール評価システム切替", {
      enabled,
      source,
      score: snap.score,
    });
  };

  const resetDrivingRuleSession = (source: string): void => {
    const snap = drivingRuleEngine.resetSession();
    drivingRuleHudHandle?.updateSnapshot(snap);
    syncDrivingRuleUiTexts();
    logger.info("driving-rules", "driving_rules.reset", "交通ルール評価スコアをリセット", {
      source,
    });
  };

  const drivingRuleHudContainer = document.getElementById("driving-rule-hud-mount");
  if (drivingRuleHudContainer) {
    drivingRuleHudHandle = mountDrivingRuleHud(drivingRuleHudContainer, {
      store,
      initialSnapshot: drivingRuleEngine.getSnapshot(),
      onToggleEnabled: (next) => setDrivingRulesEnabled(next, "hud"),
      onResetSession: () => resetDrivingRuleSession("hud"),
    });
  }
  quickRulesBtn?.addEventListener("click", () => {
    setDrivingRulesEnabled(!store.get("drivingRulesEnabled"), "quickbar");
  });
  drivingRulesBtns.forEach((btn) => {
    btn.addEventListener("click", () => {
      setDrivingRulesEnabled(btn.dataset.drivingRules === "on", "drawer");
    });
  });
  resetDrivingRulesBtn?.addEventListener("click", () => {
    resetDrivingRuleSession("drawer");
  });
  inputManager.onDrivingRulesToggle = () => {
    setDrivingRulesEnabled(!store.get("drivingRulesEnabled"), "keyboard");
  };
  syncDrivingRuleUiTexts();

  const syncAutopilotUiTexts = (): void => {
    const enabled = store.get("autopilotEnabled");
    const dict = getUiTranslations(i18n.getLocale());
    if (quickAutopilotBtn) {
      quickAutopilotBtn.textContent = enabled ? dict.quickAutopilotOn : dict.quickAutopilotOff;
      quickAutopilotBtn.classList.toggle("active", enabled);
    }
    autopilotBtns.forEach((btn) => {
      btn.classList.toggle("active", btn.dataset.autopilot === (enabled ? "on" : "off"));
    });
    const activeStyle = playerAutopilot.getDrivingStyle();
    autopilotStyleBtns.forEach((btn) => {
      btn.classList.toggle("active", btn.dataset.autopilotStyle === activeStyle);
    });
    if (hudAutopilotBadge) {
      const status = playerAutopilot.getStatus();
      hudAutopilotBadge.textContent = enabled
        ? `ON (${status.mode}${status.aebActive ? " · AEB" : ""} · ${status.targetSpeedKmh} km/h · ${status.drivingStyle})`
        : "OFF";
    }
  };

  const setAutopilotEnabled = (enabled: boolean, source: string): void => {
    const wasEnabled = store.get("autopilotEnabled");
    store.setState({ autopilotEnabled: enabled });
    playerAutopilot.reset();
    if (!enabled && wasEnabled && store.get("turnSignal") !== "hazard") {
      setTurnSignalState("off", "autopilot");
    }
    syncAutopilotUiTexts();
    logger.info("vehicle", "autopilot.toggle", "自車オートパイロット切替", {
      enabled,
      source,
    });
  };

  quickAutopilotBtn?.addEventListener("click", () => {
    setAutopilotEnabled(!store.get("autopilotEnabled"), "quickbar");
  });
  autopilotBtns.forEach((btn) => {
    btn.addEventListener("click", () => {
      setAutopilotEnabled(btn.dataset.autopilot === "on", "drawer");
    });
  });
  autopilotStyleBtns.forEach((btn) => {
    btn.addEventListener("click", () => {
      const style = btn.dataset.autopilotStyle as PlayerAutopilotDrivingStyle | undefined;
      if (!style) {
        return;
      }
      playerAutopilot.setDrivingStyle(style);
      syncAutopilotUiTexts();
      logger.info("vehicle", "autopilot.style", "自車オートパイロット走行スタイル切替", {
        drivingStyle: style,
      });
    });
  });
  inputManager.onAutopilotToggle = () => {
    setAutopilotEnabled(!store.get("autopilotEnabled"), "keyboard");
  };
  syncAutopilotUiTexts();

  // --- 各種サブシステム状態制御ヘルパー ---
  const setWiperMode = (mode: WiperMode): void => {
    store.setState({ wiperMode: mode });
    carModel.setWiperMode(mode);
    wiperBtns.forEach((b) => {
      b.classList.toggle("active", b.dataset.wiper === mode);
    });
    logger.info("vehicle", "wiper.change", "Wiper mode updated", { wiperMode: mode });
  };
  setWiperMode(weatherSystem.currentWeatherCondition === "rain" ? "slow" : "off");

  let warpBannerHideTimerId: number | null = null;
  const getLocalizedChunkName = (status: OpenWorldStreamingStatus): string => {
    const locale = i18n.getLocale();
    if (locale === "en") {
      return status.currentChunkNameEn;
    }
    if (locale === "zh") {
      return status.currentChunkNameZh;
    }
    return status.currentChunkNameJa;
  };

  let lastLayerHudSignature = "";
  const buildMultiLayerStreamingSuffix = (): string => {
    const plateauStats = plateau3dTiles.getStats();
    const roadStats = plateauRoadNetwork.getStats();
    const aerialStats = gsiAerialGround.getStats();
    const parts: string[] = [];
    const hasPlateauActivity =
      plateauStats.activeLeafTiles > 0 || plateauStats.inFlightDownloads > 0;
    if (hasPlateauActivity) {
      parts.push(`3DT ${plateauStats.activeLeafTiles}+${plateauStats.inFlightDownloads}`);
    }
    const hasRoadActivity = roadStats.activeTiles > 0 || roadStats.inFlightDownloads > 0;
    if (hasRoadActivity) {
      parts.push(`Road ${roadStats.activeTiles}`);
    }
    const hasAerialActivity = aerialStats.loadedLiveTiles > 0 || aerialStats.loadingLiveTiles > 0;
    if (hasAerialActivity) {
      parts.push(`Aerial ${aerialStats.loadedLiveTiles}+${aerialStats.loadingLiveTiles}`);
    }
    return parts.length > 0 ? ` · ${parts.join(" · ")}` : "";
  };

  const syncStreamingHudAndBanner = (status: OpenWorldStreamingStatus): void => {
    const dict = i18n.t();
    const chunkLabel = getLocalizedChunkName(status);
    const layerSuffix = buildMultiLayerStreamingSuffix();
    const detailSummary = `${chunkLabel} · ${status.activeChunkCount}/${status.totalChunkCount} Chunks (${status.estimatedMemoryUsedMb.toFixed(0)}/${status.memoryBudgetMb} MB)${layerSuffix}`;
    const isWarping = store.get("isWarpStreamingInProgress");

    if (loadingChunkDetail) {
      loadingChunkDetail.textContent = status.canRetry
        ? `⚠️ ${status.lastErrorMessage ?? "Chunk Load Error"}`
        : `STREAMING: ${detailSummary}`;
      loadingChunkDetail.style.color = status.canRetry ? "#fda4af" : "#7dd3fc";
    }
    if (loadingRetryBtn) {
      loadingRetryBtn.style.display = status.canRetry ? "inline-block" : "none";
    }
    if (gisStreamingDisplay) {
      const prefetchSuffix =
        status.prefetchTargetIds.length > 0
          ? ` · +${status.prefetchTargetIds.length} Prefetch`
          : "";
      const evictedSuffix =
        status.totalEvictedCount > 0 ? ` · Evicted ${status.totalEvictedCount}` : "";
      gisStreamingDisplay.textContent = `${chunkLabel} (${status.activeChunkCount}/${status.totalChunkCount} Chunks · ${status.estimatedMemoryUsedMb.toFixed(0)}/${status.memoryBudgetMb}MB${prefetchSuffix}${evictedSuffix}${layerSuffix})`;
      gisStreamingDisplay.style.color = status.canRetry ? "#fda4af" : "#38bdf8";
    }
    if (streamingStatus) {
      const stateBadge = status.canRetry
        ? "RETRY"
        : status.phase === "streaming" || status.phase === "warping"
          ? "PREFETCH"
          : "ACTIVE";
      streamingStatus.textContent = `${dict.streamingStatusLabel}: ${status.activeChunkCount}/${status.totalChunkCount} CHUNKS · ${status.estimatedMemoryUsedMb.toFixed(0)}/${status.memoryBudgetMb}MB${layerSuffix} (${stateBadge})`;
      streamingStatus.style.color = status.canRetry
        ? "#f43f5e"
        : stateBadge === "PREFETCH"
          ? "#facc15"
          : "#38bdf8";
    }
    if (worldStreamingBanner) {
      const shouldShowBanner = isWarping || status.phase === "warping" || status.canRetry;
      if (shouldShowBanner) {
        worldStreamingBanner.classList.add("is-visible");
        worldStreamingBanner.classList.toggle("has-error", status.canRetry);
        worldStreamingBanner.setAttribute("aria-hidden", "false");
      } else if (warpBannerHideTimerId === null) {
        worldStreamingBanner.classList.remove("is-visible", "has-error");
        worldStreamingBanner.setAttribute("aria-hidden", "true");
      }
      if (streamingBannerTitle) {
        streamingBannerTitle.textContent = status.canRetry
          ? `⚠️ ${status.lastErrorMessage ?? dict.streamingBannerAreaTitle}`
          : isWarping
            ? dict.streamingBannerAreaTitle
            : dict.streamingBannerPrefetchTitle;
      }
      if (streamingBannerPercent) {
        streamingBannerPercent.textContent = `${status.priorityLoadProgressPercent}%`;
      }
      if (streamingBannerFill) {
        streamingBannerFill.style.width = `${status.priorityLoadProgressPercent}%`;
      }
      if (streamingBannerDetail) {
        streamingBannerDetail.textContent = detailSummary;
      }
      streamingBannerRetryBtn?.classList.toggle("is-visible", status.canRetry);
    }
  };
  streamingSystem.onStatusChange(syncStreamingHudAndBanner);

  const handleManualStreamingRetry = (): void => {
    for (const chunkState of streamingSystem.getAllChunkStates()) {
      if (chunkState.state === "failed") {
        streamingSystem.setSimulatedChunkFailure(chunkState.definition.id, false);
      }
    }
    void streamingSystem.retryFailedChunks().then((status) => {
      syncStreamingHudAndBanner(status);
      if (!status.canRetry && startDriveBtn) {
        startDriveBtn.disabled = false;
      }
    });
  };
  loadingRetryBtn?.addEventListener("click", handleManualStreamingRetry);
  streamingBannerRetryBtn?.addEventListener("click", handleManualStreamingRetry);

  const syncGamepadHudStatus = (): void => {
    const status = inputManager.getGamepadStatus();
    const localizedText = localizeGamepadStatusText(status, i18n.getLocale());
    if (gamepadStatusBadge) {
      gamepadStatusBadge.textContent = localizedText;
      gamepadStatusBadge.classList.toggle("active", status.connected);
    }
    if (gamepadHudStatus) {
      gamepadHudStatus.textContent = localizedText;
      gamepadHudStatus.style.color = status.connected ? "#4ade80" : "#64748b";
    }
  };
  inputManager.onGamepadStatusChange = syncGamepadHudStatus;
  syncGamepadHudStatus();

  const syncSoundHudTexts = (): void => {
    const isMuted = engineAudio.isMuted();
    const volumePct = Math.round(engineAudio.getVolume() * 100);
    const effectiveVolumePct = isMuted ? 0 : volumePct;
    const dict = i18n.t();
    soundBtns.forEach((btn) => {
      btn.classList.toggle("active", btn.dataset.sound === (isMuted ? "off" : "on"));
    });
    if (soundVolumeSlider) {
      soundVolumeSlider.value = String(effectiveVolumePct);
    }
    if (soundVolumeValue) {
      soundVolumeValue.textContent = `${effectiveVolumePct}%`;
    }
    if (hudSoundBadge) {
      hudSoundBadge.textContent = isMuted
        ? dict.soundBadgeMuted
        : `${dict.soundBadgeActive} · ${volumePct}%`;
    }
    if (soundStatus) {
      soundStatus.textContent = isMuted
        ? dict.soundStatusMuted
        : `${dict.soundStatusActive} (${volumePct}%)`;
      soundStatus.style.color = isMuted ? "#64748b" : "#34d399";
    }
    if (quickSoundBtn) {
      quickSoundBtn.textContent = isMuted ? dict.quickSoundOff : dict.quickSoundOn;
      quickSoundBtn.classList.toggle("active", !isMuted);
    }
  };

  const setSoundMuted = (muted: boolean): void => {
    if (!muted && engineAudio.needsUnlockRetry()) {
      engineAudio.unlockAudio(true);
    }
    if (!muted && engineAudio.getVolume() <= 0) {
      engineAudio.setVolume(0.75);
    }
    engineAudio.setMuted(muted);
    cityMap.enoshimaSceneBuilder?.setMuted(muted);
    syncSoundHudTexts();
  };

  soundBtns.forEach((btn) => {
    btn.addEventListener("click", () => setSoundMuted(btn.dataset.sound === "off"));
  });
  soundVolumeSlider?.addEventListener("input", () => {
    const nextRatio = Number(soundVolumeSlider.value) / 100;
    if (nextRatio > 0 && engineAudio.needsUnlockRetry()) {
      engineAudio.unlockAudio(true);
    }
    engineAudio.setVolume(nextRatio);
    syncSoundHudTexts();
  });
  inputManager.onSoundToggle = () => setSoundMuted(!engineAudio.isMuted());
  inputManager.onSoundVolumeStep = (delta) => {
    if (delta > 0 && engineAudio.needsUnlockRetry()) {
      engineAudio.unlockAudio(true);
    }
    engineAudio.adjustVolume(delta);
    syncSoundHudTexts();
  };
  syncSoundHudTexts();

  const syncLanguageButtons = (): void => {
    const activeLocale = i18n.getLocale();
    langBtns.forEach((btn) => {
      btn.classList.toggle("active", btn.dataset.lang === activeLocale);
    });
  };
  syncLanguageButtons();

  // 時間帯 × 天候 × 路面状態の統合反映（IBL & ポストプロセス含む）
  const applyEnvironmentState = (
    timeOfDay: TimeOfDay,
    weather: WeatherCondition,
    roadSurface?: RoadSurfaceCondition,
  ): void => {
    logger.withTrace(
      "environment",
      "environment.change",
      () => {
        const nextRoadSurface: RoadSurfaceCondition =
          roadSurface ?? (weather === "rain" ? "puddle" : weatherSystem.currentRoadSurface);

        weatherSystem.setEnvironment(timeOfDay, weather, nextRoadSurface);
        store.setState({ timeOfDay, weather, roadSurface: weatherSystem.currentRoadSurface });

        cityMap.setNightMode(weatherSystem.shouldEnableHeadlights());
        carModel.setHeadlights(weatherSystem.shouldEnableHeadlights());
        carModel.setInteriorLighting(timeOfDay, weather);
        vehiclePhysics.setRoadSurfaceCondition(weatherSystem.currentRoadSurface);
        cityMap.updateRainWetness(
          weatherSystem.wetness,
          performance.now() * 0.001,
          weatherSystem.getPuddleEnvironmentParams(),
        );
        const puddleParamsForEnoshima = weatherSystem.getPuddleEnvironmentParams();
        const cloudCover = weather === "rain" ? 0.92 : weather === "cloudy" ? 0.72 : 0.18;
        cityMap.enoshimaSceneBuilder?.setEnvironment(
          timeOfDay,
          weather,
          puddleParamsForEnoshima.sunDirection,
          puddleParamsForEnoshima.sunColor,
          puddleParamsForEnoshima.skyHorizonColor,
          puddleParamsForEnoshima.skyZenithColor,
          weatherSystem.wetness,
          cloudCover,
        );
        renderer.shadowMap.needsUpdate = true;

        const currentWiper = store.get("wiperMode");
        if (weather === "rain" && currentWiper === "off") {
          setWiperMode("slow");
        } else if (weather !== "rain" && currentWiper !== "off") {
          setWiperMode("off");
        }

        renderPipeline.syncEnvironment(scene, weatherSystem, store.get("graphicsQuality"));

        const activeLocale = i18n.getLocale();
        const summary = weatherSystem.getEnvironmentSummary(activeLocale);
        if (hudClockBadge) {
          hudClockBadge.textContent = `${summary.clockText} (${summary.timeLabel})`;
        }
        carModel.setEnvironmentDisplay(
          summary.clockText,
          summary.timeLabel,
          formatLabelPair(summary.weatherLabel, summary.roadSurfaceLabel, activeLocale),
        );

        timeBtns.forEach((btn) => btn.classList.toggle("active", btn.dataset.time === timeOfDay));
        weatherBtns.forEach((btn) =>
          btn.classList.toggle("active", btn.dataset.weather === weather),
        );
        roadSurfaceBtns.forEach((btn) =>
          btn.classList.toggle("active", btn.dataset.surface === weatherSystem.currentRoadSurface),
        );
      },
      { timeOfDay, weather, roadSurface: roadSurface ?? weatherSystem.currentRoadSurface },
    );
  };

  applyEnvironmentState(
    weatherSystem.currentTimeOfDay,
    weatherSystem.currentWeatherCondition,
    weatherSystem.currentRoadSurface,
  );
  // 初期起動直後は補間せず初期環境（URL 指定含む）の露出および 3D LUT へ即時同期する
  weatherSystem.snapExposureToTarget();
  renderPipeline.snapColorGradingTransition();
  renderer.toneMappingExposure = weatherSystem.getCurrentExposure();
  cityMap.updateDistanceCulling(activeSpawnTransform.position, 380);

  // モバイル HUD コントローラー
  const mobileHud = new MobileHudController({
    inputManager,
    onToggleCamera: () => setCameraMode(cameraController.mode === "cockpit" ? "chase" : "cockpit"),
    onSelectGazePreset: (preset) => {
      const currentPreset = cameraController.getGazeState(i18n.getLocale()).preset;
      applyGazePreset(preset !== "forward" && currentPreset === preset ? "forward" : preset);
    },
    onToggleArea: () => {
      const currentArea = store.get("area");
      const nextIdx = (DRIVE_AREA_IDS.indexOf(currentArea) + 1) % DRIVE_AREA_IDS.length;
      setDriveArea(DRIVE_AREA_IDS[nextIdx]!);
    },
    onToggleGraphicsQuality: () =>
      applyGraphicsQuality(getNextGraphicsQuality(store.get("graphicsQuality")), "quickbar"),
    onToggleSound: () => setSoundMuted(!engineAudio.isMuted()),
    onToggleLocale: () => i18n.cycleLocale(),
    onResetVehicle: () => inputManager.onResetVehicle?.(),
  });

  const syncMobileQuickBar = (): void => {
    mobileHud.syncQuickBarState({
      cameraMode: cameraController.mode,
      gazePreset: cameraController.getGazeState().preset,
      area: store.get("area"),
      graphicsQuality: store.get("graphicsQuality"),
    });
  };

  const syncAreaButtons = (area: DriveAreaId): void => {
    areaBtns.forEach((btn) => btn.classList.toggle("active", btn.dataset.area === area));
    syncMobileQuickBar();
  };
  syncAreaButtons(store.get("area"));

  const walkController = new FirstPersonWalkController({
    anchorX: ENOSHIMA_CROSSING_LOCAL.x,
    anchorZ: ENOSHIMA_CROSSING_LOCAL.z,
    sampleGroundY: sampleWorldGroundY,
  });
  const ENOSHIMA_VIEWPOINT_ORDER: readonly EnoshimaViewpointId[] = [
    "slope_classic",
    "crossing_closeup",
    "r134_enoshima",
    "beach_lookback",
    "station_platform",
    "katase_bridge",
    "bronze_torii_nakamise",
    "shrine_zuishinmon",
    "seacandle_summit",
    "chigogafuchi_iwaya",
    "yacht_harbor",
  ];
  type EnoshimaDriveWarpId = AppEnoshimaDriveSpotId;
  let activeEnoshimaDriveSpot: EnoshimaDriveWarpId | null = "r134_kamakura";
  const enoshimaAutoEnabledLayers = new Set<Plateau3DTileLayerId>();
  const syncEnoshimaPlateauLayers = (enable: boolean): void => {
    const targetLayers: readonly Plateau3DTileLayerId[] = ["brid_lod2", "tran_lod3"];
    if (enable) {
      for (const layer of targetLayers) {
        if (!plateau3dTiles.isLayerEnabled(layer)) {
          plateau3dTiles.setLayerEnabled(layer, true);
          enoshimaAutoEnabledLayers.add(layer);
        }
      }
      syncPlateauControlButtons();
      return;
    }
    if (enoshimaAutoEnabledLayers.size === 0) {
      return;
    }
    for (const layer of enoshimaAutoEnabledLayers) {
      plateau3dTiles.setLayerEnabled(layer, false);
    }
    enoshimaAutoEnabledLayers.clear();
    syncPlateauControlButtons();
  };
  const resolveEnoshimaDriveWarpSpots = getEnoshimaDriveWarpSpots;

  const syncEnoshimaViewpointBar = (): void => {
    const isEnoshima = store.get("area") === "enoshima";
    enoshimaViewpointBar?.classList.toggle("is-hidden", !isEnoshima);
    const isWalk = cameraController.mode === "walk";
    const activeVp = walkController.currentViewpoint;
    enoshimaViewpointBtns.forEach((btn) => {
      const targetKey = isWalk ? activeVp : activeEnoshimaDriveSpot;
      btn.classList.toggle("active", btn.dataset.enoshimaViewpoint === targetKey);
    });
    enoshimaDriveWarpBtns.forEach((btn) => {
      btn.classList.toggle(
        "active",
        !isWalk && btn.dataset.enoshimaDrive === activeEnoshimaDriveSpot,
      );
    });
    if (enoshimaWalkHintEl) {
      const dict = getUiTranslations(i18n.getLocale());
      enoshimaWalkHintEl.textContent = isWalk ? dict.enoshimaWalkHint : dict.enoshimaDriveHint;
    }
  };

  const getWalkCompassYawRad = (): number =>
    // Why +Math.PI するか: FirstPersonWalkController は yaw=0 が北 (-Z)、車両/updateGpsDisplays は yaw=0 が南 (+Z) のため 180° 反転を補正する。
    walkController.yawRad + Math.PI;

  const syncCoastalVisualMode = (isEnoshima: boolean, activeCameraMode: CameraMode): void => {
    weatherSystem.setCoastalPreset(isEnoshima);
    renderPipeline.setCoastalIblMode(isEnoshima);
    const isBodycamWalk = isEnoshima && activeCameraMode === "walk";
    renderPipeline.setAutoExposureEnabled(isBodycamWalk);
    renderPipeline.setBodycamParams(
      isBodycamWalk
        ? {
            barrelDistortion: 0.016,
            chromaticAberration: 0.0009,
            filmGrainIntensity: 0.015,
          }
        : {
            barrelDistortion: 0,
            chromaticAberration: 0,
            filmGrainIntensity: 0,
          },
    );
    // Why 歩行モード中は自車モデルを非表示にするか: 踏切・坂道の定番構図に自車が写り込んで視界を塞ぐのを防ぐため。
    carModel.group.visible = !isBodycamWalk;
    inputManager.setWalkMode(activeCameraMode === "walk");
    cityMap.enoshimaSceneBuilder?.setMuted(engineAudio.isMuted());
    syncEnoshimaViewpointBar();
  };

  let hasRequestedEnoshimaGlb = false;
  const triggerEnoshimaGlbLoad = (): void => {
    if (hasRequestedEnoshimaGlb || !cityMap.enoshimaSceneBuilder) {
      return;
    }
    hasRequestedEnoshimaGlb = true;
    void cityMap.enoshimaSceneBuilder.ensureGlbAssetsLoaded();
  };

  const setDriveArea = (area: DriveAreaId): void => {
    logger.withTrace(
      "city",
      "area.change",
      () => {
        const wasEnoshima = store.get("area") === "enoshima";
        const isEnoshima = area === "enoshima";
        store.setState({ area, isWarpStreamingInProgress: true });
        const spawn = TokyoStationMap.getAreaSpawnTransform(area);
        activeSpawnTransform = {
          position: spawn.position.clone(),
          yawRadians: spawn.yawRadians,
        };
        vehiclePhysics.resetPosition(spawn.position, spawn.yawRadians);
        playerAutopilot.reset();
        drivingRuleEngine.notifyTeleportOrReset();
        npcTraffic.clearAllAgents();

        let nextCameraMode = cameraController.mode;
        if (isEnoshima && !wasEnoshima) {
          void loadEnoshimaOpenData();
          triggerEnoshimaGlbLoad();
          syncEnoshimaPlateauLayers(true);
          activeEnoshimaDriveSpot = "r134_kamakura";
          nextCameraMode = cameraController.mode === "chase" ? "chase" : "cockpit";
          setCameraMode(nextCameraMode);
          syncCoastalVisualMode(true, nextCameraMode);
          applyEnvironmentState("sunset", "clear", "dry");
        } else if (!isEnoshima && wasEnoshima) {
          syncEnoshimaPlateauLayers(false);
          if (cameraController.mode === "walk") {
            nextCameraMode = "cockpit";
            setCameraMode("cockpit");
          }
          syncCoastalVisualMode(false, nextCameraMode);
          applyEnvironmentState(
            weatherSystem.currentTimeOfDay,
            weatherSystem.currentWeatherCondition,
            weatherSystem.currentRoadSurface,
          );
        } else {
          syncCoastalVisualMode(isEnoshima, nextCameraMode);
        }

        syncAreaButtons(area);
        const displayPos =
          isEnoshima && nextCameraMode === "walk" ? walkController.position : spawn.position;
        const displayYaw =
          isEnoshima && nextCameraMode === "walk" ? getWalkCompassYawRad() : spawn.yawRadians;
        updateGpsDisplays(displayPos, displayYaw);

        if (warpBannerHideTimerId !== null) {
          window.clearTimeout(warpBannerHideTimerId);
          warpBannerHideTimerId = null;
        }
        syncStreamingHudAndBanner(streamingSystem.getStatus());

        gsiAerialGround.prewarmAround(spawn.position.x, spawn.position.z, spawn.yawRadians);
        plateauRoadNetwork.prewarmAround(spawn.position.x, spawn.position.z, spawn.yawRadians);
        plateau3dTiles.prewarmAround(spawn.position.x, spawn.position.z, spawn.yawRadians);
        plateauVectorData.prewarmAround(spawn.position.x, spawn.position.z);

        void streamingSystem
          .loadPriorityAreaAround(spawn.position.x, spawn.position.z, {
            isWarp: true,
            headingAngleRad: spawn.yawRadians,
            forwardX: Math.sin(spawn.yawRadians),
            forwardZ: Math.cos(spawn.yawRadians),
            onProgress: (pct, status) => {
              syncStreamingHudAndBanner(status);
              if (!store.get("isTitleScreenDismissed")) {
                updateLoadingProgress(80 + Math.round(pct * 0.2), "loadingStagePriorityChunks");
              }
            },
          })
          .then((status) => {
            store.setState({ isWarpStreamingInProgress: false });
            const maxDrawDist = streamingSystem.getBudgetProfile().activeRadiusM;
            cityMap.updateDistanceCulling(spawn.position, maxDrawDist, true);
            renderer.shadowMap.needsUpdate = true;
            syncStreamingHudAndBanner(status);

            if (!store.get("isTitleScreenDismissed") && !status.canRetry) {
              updateLoadingProgress(100, "loadingStageReady");
            }
            if (!status.canRetry) {
              warpBannerHideTimerId = window.setTimeout(() => {
                warpBannerHideTimerId = null;
                syncStreamingHudAndBanner(streamingSystem.getStatus());
              }, 850);
            }
          });
      },
      { area },
    );
  };

  areaBtns.forEach((btn) => {
    btn.addEventListener("click", () => {
      const rawArea = btn.dataset.area;
      const isKnownArea = (DRIVE_AREA_IDS as readonly string[]).includes(rawArea ?? "");
      setDriveArea(isKnownArea ? (rawArea as DriveAreaId) : "shibuya");
    });
  });
  inputManager.onAreaToggle = () => {
    const currentArea = store.get("area");
    const nextIdx = (DRIVE_AREA_IDS.indexOf(currentArea) + 1) % DRIVE_AREA_IDS.length;
    setDriveArea(DRIVE_AREA_IDS[nextIdx]!);
  };

  timeBtns.forEach((btn) => {
    btn.addEventListener("click", () => {
      const nextTime = btn.dataset.time;
      if (
        nextTime === "morning" ||
        nextTime === "day" ||
        nextTime === "sunset" ||
        nextTime === "night"
      ) {
        applyEnvironmentState(
          nextTime,
          weatherSystem.currentWeatherCondition,
          weatherSystem.currentRoadSurface,
        );
      }
    });
  });
  inputManager.onTimeToggle = () => {
    const order: readonly TimeOfDay[] = ["morning", "day", "sunset", "night"];
    const nextIdx = (order.indexOf(weatherSystem.currentTimeOfDay) + 1) % order.length;
    applyEnvironmentState(
      order[nextIdx]!,
      weatherSystem.currentWeatherCondition,
      weatherSystem.currentRoadSurface,
    );
  };

  weatherBtns.forEach((btn) => {
    btn.addEventListener("click", () => {
      const nextWeather = btn.dataset.weather;
      if (nextWeather === "clear" || nextWeather === "cloudy" || nextWeather === "rain") {
        const autoSurface: RoadSurfaceCondition =
          nextWeather === "rain" ? "puddle" : weatherSystem.currentRoadSurface;
        applyEnvironmentState(weatherSystem.currentTimeOfDay, nextWeather, autoSurface);
      }
    });
  });

  roadSurfaceBtns.forEach((btn) => {
    btn.addEventListener("click", () => {
      const nextSurface = btn.dataset.surface;
      if (nextSurface === "dry" || nextSurface === "wet" || nextSurface === "puddle") {
        applyEnvironmentState(
          weatherSystem.currentTimeOfDay,
          weatherSystem.currentWeatherCondition,
          nextSurface,
        );
      }
    });
  });
  inputManager.onRoadSurfaceToggle = () => {
    const order: readonly RoadSurfaceCondition[] = ["dry", "wet", "puddle"];
    const nextIdx = (order.indexOf(weatherSystem.currentRoadSurface) + 1) % order.length;
    applyEnvironmentState(
      weatherSystem.currentTimeOfDay,
      weatherSystem.currentWeatherCondition,
      order[nextIdx]!,
    );
  };

  // カメラ & 視線
  const setCameraMode = (mode: CameraMode): void => {
    const prevMode = cameraController.mode;
    store.setState({ cameraMode: mode });
    cameraController.setMode(mode);
    cameraBtns.forEach((b) => b.classList.toggle("active", b.dataset.camera === mode));
    const isEnoshima = store.get("area") === "enoshima";
    if (mode === "walk" && prevMode !== "walk") {
      if (isEnoshima) {
        walkController.setViewpoint(walkController.currentViewpoint ?? "slope_classic");
      } else {
        const s = vehiclePhysics.getState();
        const headingDeg = THREE.MathUtils.radToDeg(
          Math.atan2(Math.sin(s.headingAngle), Math.cos(s.headingAngle)),
        );
        walkController.setPose(s.position.x, s.position.z, headingDeg, 0);
      }
      walkController.applyToCamera(cameraController.camera);
    }
    syncCoastalVisualMode(isEnoshima, mode);
    syncMobileQuickBar();
    logger.info("camera", "camera.change", "Camera view mode changed", { cameraMode: mode });
  };
  const applyEnoshimaViewpoint = (id: EnoshimaViewpointId, source = "ui"): void => {
    logger.withTrace(
      "enoshima",
      "viewpoint.change",
      () => {
        if (cameraController.mode !== "walk") {
          setCameraMode("walk");
        }
        walkController.setViewpoint(id);
        walkController.applyToCamera(cameraController.camera);
        syncEnoshimaViewpointBar();
        const compassYaw = getWalkCompassYawRad();
        updateGpsDisplays(walkController.position, compassYaw);
        // 視点切替時に 14204/14205 3D Tiles 1.1・道路・航空写真を即時プリウォームする
        gsiAerialGround.prewarmAround(
          walkController.position.x,
          walkController.position.z,
          compassYaw,
        );
        plateauRoadNetwork.prewarmAround(
          walkController.position.x,
          walkController.position.z,
          compassYaw,
        );
        plateau3dTiles.prewarmAround(
          walkController.position.x,
          walkController.position.z,
          compassYaw,
        );
        plateauVectorData.prewarmAround(walkController.position.x, walkController.position.z);
      },
      { viewpoint: id, source },
    );
  };
  const warpDriveToEnoshimaSpot = (spotId: EnoshimaDriveWarpId, source = "ui"): void => {
    const spots = resolveEnoshimaDriveWarpSpots();
    const spot = spots[spotId];
    if (!spot) {
      return;
    }
    logger.withTrace(
      "enoshima",
      "drive_warp.change",
      () => {
        if (store.get("area") !== "enoshima") {
          store.setState({ area: "enoshima" });
          syncAreaButtons("enoshima");
        }
        triggerEnoshimaGlbLoad();
        syncEnoshimaPlateauLayers(true);
        activeEnoshimaDriveSpot = spotId;
        const nextDriveCamera: CameraMode = cameraController.mode === "chase" ? "chase" : "cockpit";
        setCameraMode(nextDriveCamera);
        teleportVehicleToLocal(
          ENOSHIMA_CROSSING_LOCAL.x + spot.xRel,
          ENOSHIMA_CROSSING_LOCAL.z + spot.zRel,
          spot.yawRad,
          0,
        );
        syncEnoshimaViewpointBar();
      },
      { spotId, source },
    );
  };
  enoshimaDriveWarpBtns.forEach((btn) => {
    btn.addEventListener("click", () => {
      const spotId = btn.dataset.enoshimaDrive as EnoshimaDriveWarpId | undefined;
      if (spotId) {
        warpDriveToEnoshimaSpot(spotId, "shortcut_bar");
      }
    });
  });
  enoshimaViewpointBtns.forEach((btn) => {
    btn.addEventListener("click", () => {
      const vp = btn.dataset.enoshimaViewpoint as EnoshimaViewpointId | undefined;
      if (!vp || !(vp in ENOSHIMA_VIEWPOINTS)) {
        return;
      }
      // 運転モード中は歩行へ強制切替せず、その地点の車両スポーンへ直接ワープして運転継続させる
      const isDrivingMode = cameraController.mode !== "walk";
      if (isDrivingMode) {
        warpDriveToEnoshimaSpot(vp, "shortcut_bar");
        return;
      }
      applyEnoshimaViewpoint(vp, "shortcut_bar");
    });
  });
  cityMap.enoshimaSceneBuilder?.setViewpointCallback((vp) => {
    applyEnoshimaViewpoint(vp as EnoshimaViewpointId, "scene");
  });
  inputManager.onWalkViewpoint = (index) => {
    if (store.get("area") !== "enoshima") {
      return;
    }
    const vp = ENOSHIMA_VIEWPOINT_ORDER[index - 1];
    if (vp) {
      applyEnoshimaViewpoint(vp, "keyboard");
    }
  };
  cameraBtns.forEach((btn) => {
    btn.addEventListener("click", () => {
      const mode = btn.dataset.camera;
      if (mode === "cockpit" || mode === "chase" || mode === "walk") {
        setCameraMode(mode);
      }
    });
  });
  inputManager.onCameraToggle = () => {
    if (store.get("area") === "enoshima") {
      const order: readonly CameraMode[] = ["cockpit", "chase", "walk"];
      const nextIdx = (order.indexOf(cameraController.mode) + 1) % order.length;
      setCameraMode(order[nextIdx]!);
      return;
    }
    setCameraMode(cameraController.mode === "cockpit" ? "chase" : "cockpit");
  };

  let lastSyncedGazeKey = "";
  const syncGazeHud = (): void => {
    const currentLocale = i18n.getLocale();
    const gazeState = cameraController.getGazeState(currentLocale);
    const yawDeg = Math.round(THREE.MathUtils.radToDeg(gazeState.yawRad));
    const pitchDeg = Math.round(THREE.MathUtils.radToDeg(gazeState.pitchRad));
    const nextGazeKey = `${gazeState.preset}|${yawDeg}|${pitchDeg}|${cameraController.mode}|${currentLocale}`;
    if (nextGazeKey === lastSyncedGazeKey) {
      return;
    }
    lastSyncedGazeKey = nextGazeKey;
    store.setState({ gazePreset: gazeState.preset });
    gazeBtns.forEach((btn) =>
      btn.classList.toggle("active", btn.dataset.gaze === gazeState.preset),
    );
    if (hudGazeBadge) {
      const yawText = yawDeg > 0 ? `+${yawDeg}°` : `${yawDeg}°`;
      const pitchText = pitchDeg > 0 ? `+${pitchDeg}°` : `${pitchDeg}°`;
      hudGazeBadge.textContent = `${gazeState.label} (${yawText}, ${pitchText})`;
    }
    syncMobileQuickBar();
  };

  const applyGazePreset = (preset: GazePreset, isImmediate = false): void => {
    logger.withTrace(
      "camera",
      "gaze.change",
      () => {
        cameraController.setGazePreset(preset, isImmediate);
        syncGazeHud();
      },
      { preset, cameraMode: cameraController.mode },
    );
  };
  gazeBtns.forEach((btn) => {
    btn.addEventListener("click", () => {
      const preset = btn.dataset.gaze as GazePreset | undefined;
      if (preset) {
        applyGazePreset(preset);
      }
    });
  });
  inputManager.onGazePreset = (preset) => {
    const currentPreset = cameraController.getGazeState(i18n.getLocale()).preset;
    applyGazePreset(preset !== "forward" && currentPreset === preset ? "forward" : preset);
  };
  inputManager.onGazeDragDelta = (deltaYawRad, deltaPitchRad) => {
    if (cameraController.mode === "walk") {
      walkController.addLookDelta(deltaYawRad, deltaPitchRad);
      return;
    }
    cameraController.addGazeDelta(deltaYawRad, deltaPitchRad, true);
    syncGazeHud();
  };

  // URL クエリによる初期環境・カメラ・視線オーバーライド（江ノ島は既定 cockpit ドライブ + sunset + clear、?camera=walk / ?viewpoint= 指定時は歩行優先）
  const isInitialEnoshima = initialLocationQuery.area === "enoshima";
  if (isInitialEnoshima) {
    triggerEnoshimaGlbLoad();
    syncEnoshimaPlateauLayers(true);
    const wantsWalkByQuery =
      urlQuery.camera === "walk" ||
      (urlQuery.camera === undefined &&
        urlQuery.viewpoint !== undefined &&
        urlQuery.drive === undefined);
    const initialCameraMode: CameraMode =
      urlQuery.camera ?? (wantsWalkByQuery ? "walk" : "cockpit");
    const initialTime: TimeOfDay = urlQuery.time ?? "sunset";
    const initialWeather: WeatherCondition = urlQuery.weather ?? "clear";
    const initialSurface: RoadSurfaceCondition =
      urlQuery.roadSurface ?? (initialWeather === "rain" ? "puddle" : "dry");
    syncCoastalVisualMode(true, initialCameraMode);
    applyEnvironmentState(initialTime, initialWeather, initialSurface);
    setCameraMode(initialCameraMode);
    if (initialCameraMode === "walk") {
      walkController.setViewpoint(urlQuery.viewpoint ?? "slope_classic");
      walkController.applyToCamera(cameraController.camera);
      syncEnoshimaViewpointBar();
      updateGpsDisplays(walkController.position, getWalkCompassYawRad());
    } else {
      const hasDriveOverrideByViewpoint =
        !initialLocationQuery.hasCustomCoordinates &&
        urlQuery.drive === undefined &&
        urlQuery.viewpoint !== undefined;
      if (hasDriveOverrideByViewpoint && urlQuery.viewpoint) {
        const vpDriveSpot = getEnoshimaDriveWarpSpots()[urlQuery.viewpoint];
        const targetX = ENOSHIMA_CROSSING_LOCAL.x + vpDriveSpot.xRel;
        const targetZ = ENOSHIMA_CROSSING_LOCAL.z + vpDriveSpot.zRel;
        const targetPos = new THREE.Vector3(
          targetX,
          resolveVehicleSpawnY(targetX, targetZ),
          targetZ,
        );
        activeSpawnTransform = { position: targetPos.clone(), yawRadians: vpDriveSpot.yawRad };
        vehiclePhysics.resetPosition(targetPos, vpDriveSpot.yawRad);
        activeEnoshimaDriveSpot = urlQuery.viewpoint;
        syncEnoshimaViewpointBar();
        updateGpsDisplays(targetPos, vpDriveSpot.yawRad);
      } else {
        activeEnoshimaDriveSpot = urlQuery.drive ?? "r134_kamakura";
        syncEnoshimaViewpointBar();
        updateGpsDisplays(startPosition, initialLocationQuery.yawRadians);
      }
    }
  } else {
    if (urlQuery.time || urlQuery.weather || urlQuery.roadSurface) {
      applyEnvironmentState(
        urlQuery.time ?? weatherSystem.currentTimeOfDay,
        urlQuery.weather ?? weatherSystem.currentWeatherCondition,
        urlQuery.roadSurface ?? weatherSystem.currentRoadSurface,
      );
    }
    if (urlQuery.camera) {
      setCameraMode(urlQuery.camera);
    }
  }
  // URL 指定（?area=enoshima / ?time=night 等）反映後の初回フレームでも露出が急変しないよう即時同期する
  weatherSystem.snapExposureToTarget();
  renderer.toneMappingExposure = weatherSystem.getCurrentExposure();
  syncEnoshimaViewpointBar();
  if (urlQuery.gaze && urlQuery.gaze !== "free") {
    applyGazePreset(urlQuery.gaze, true);
  } else if (urlQuery.yawDeg !== undefined || urlQuery.pitchDeg !== undefined) {
    cameraController.setGazeAngles(
      THREE.MathUtils.degToRad(urlQuery.yawDeg ?? 0),
      THREE.MathUtils.degToRad(urlQuery.pitchDeg ?? 0),
      true,
    );
    syncGazeHud();
  }

  wiperBtns.forEach((btn) => {
    btn.addEventListener("click", () => {
      const mode = btn.dataset.wiper;
      if (mode === "off" || mode === "slow" || mode === "fast") {
        setWiperMode(mode);
      }
    });
  });
  inputManager.onWiperToggle = () => {
    const modes: readonly WiperMode[] = ["off", "slow", "fast"];
    const nextIdx = (modes.indexOf(store.get("wiperMode")) + 1) % modes.length;
    setWiperMode(modes[nextIdx]!);
  };

  // ウインカー制御
  let hasTurnSignalReachedSteerThreshold = false;
  const syncTurnSignalHud = (): void => {
    const dict = i18n.t();
    const state = store.get("turnSignal");
    const blinkOn = carModel.isTurnSignalBlinkOn();
    turnSignalBtns.forEach((btn) =>
      btn.classList.toggle("active", btn.dataset.turnSignal === state),
    );
    const statusText =
      state === "left"
        ? dict.turnSignalStatusLeft
        : state === "right"
          ? dict.turnSignalStatusRight
          : state === "hazard"
            ? dict.turnSignalStatusHazard
            : dict.turnSignalStatusOff;
    const badgeText =
      state === "left"
        ? "◀ LEFT"
        : state === "right"
          ? "RIGHT ▶"
          : state === "hazard"
            ? "◀▶ HAZARD"
            : "OFF";
    const isTurnActive = state !== "off";
    const isHazard = state === "hazard";
    if (hudTurnSignalBadge) {
      hudTurnSignalBadge.textContent = badgeText;
      hudTurnSignalBadge.style.color = !isTurnActive
        ? "#64748b"
        : isHazard
          ? blinkOn
            ? "#f59e0b"
            : "#78350f"
          : blinkOn
            ? "#4ade80"
            : "#14532d";
    }
    if (turnSignalStatus) {
      turnSignalStatus.textContent = statusText;
      turnSignalStatus.classList.toggle("is-active-turn", isTurnActive && !isHazard && blinkOn);
      turnSignalStatus.classList.toggle("is-active-hazard", isHazard && blinkOn);
      turnSignalStatus.classList.toggle("is-blink-off", isTurnActive && !blinkOn);
    }
  };

  const setTurnSignalState = (
    nextState: TurnSignalState,
    source: "keyboard" | "ui" | "auto_cancel" | "reset" | "init" | "autopilot" = "keyboard",
  ): void => {
    if (store.get("turnSignal") === nextState && source !== "init") {
      return;
    }
    logger.withTrace(
      "vehicle",
      "turnSignal.change",
      () => {
        store.setState({ turnSignal: nextState });
        hasTurnSignalReachedSteerThreshold = false;
        carModel.setTurnSignal(nextState);
        syncTurnSignalHud();
      },
      { turnSignal: nextState, source },
    );
  };

  const toggleTurnSignal = (
    target: "left" | "right" | "hazard",
    source: "keyboard" | "ui" = "keyboard",
  ): void => {
    if (engineAudio.needsUnlockRetry()) {
      engineAudio.unlockAudio(true);
    }
    setTurnSignalState(store.get("turnSignal") === target ? "off" : target, source);
  };

  carModel.onTurnSignalBlinkPhaseChange = (blinkOn) => {
    engineAudio.triggerTurnSignalClick(blinkOn);
    syncTurnSignalHud();
  };
  turnSignalBtns.forEach((btn) => {
    btn.addEventListener("click", () => {
      const raw = btn.dataset.turnSignal;
      if (raw === "left" || raw === "right" || raw === "hazard") {
        toggleTurnSignal(raw, "ui");
      } else {
        setTurnSignalState("off", "ui");
      }
    });
  });
  inputManager.onTurnSignalToggle = (target) => toggleTurnSignal(target, "keyboard");
  setTurnSignalState(urlQuery.turnSignal ?? "off", "init");

  // モーションブラー & グラフィック品質連動
  const setBlurMode = (enabled: boolean): void => {
    store.setState({ motionBlurEnabled: enabled });
    blurBtns.forEach((b) =>
      b.classList.toggle("active", b.dataset.blur === (enabled ? "on" : "off")),
    );
    if (blurStatus) {
      const dict = i18n.t();
      blurStatus.textContent = enabled ? dict.blurStatusActive : dict.blurStatusOff;
      blurStatus.style.color = enabled ? "#a855f7" : "#64748b";
    }
    logger.info("postprocess", "motionBlur.change", "Motion blur toggled", { enabled });
  };
  blurBtns.forEach((btn) => {
    btn.addEventListener("click", () => setBlurMode(btn.dataset.blur === "on"));
  });
  inputManager.onBlurToggle = () => setBlurMode(!store.get("motionBlurEnabled"));

  const syncGraphicsHudTexts = (): void => {
    const quality = store.get("graphicsQuality");
    const localizedGfx = localizeGraphicsQualityTexts(quality, i18n.getLocale());
    if (hudGraphicsBadge) {
      hudGraphicsBadge.textContent = localizedGfx.badgeText;
    }
    if (graphicsStatus) {
      graphicsStatus.textContent = localizedGfx.hudStatusText;
      graphicsStatus.style.color =
        quality === "high" ? "#38bdf8" : quality === "medium" ? "#facc15" : "#94a3b8";
    }
  };

  const applyGraphicsQuality = (
    quality: GraphicsQuality,
    source: "init" | "ui" | "quickbar" | "keyboard" = "ui",
  ): void => {
    const preset = getGraphicsQualityPreset(quality);
    logger.withTrace(
      "graphics",
      "graphics.change",
      () => {
        store.setState({ graphicsQuality: preset.quality });
        const nextPixelRatio = dynamicResolutionScaler.setPreset(
          preset.quality,
          window.devicePixelRatio,
        );
        renderer.setPixelRatio(nextPixelRatio);
        renderer.shadowMap.enabled = preset.shadowsEnabled;
        renderer.shadowMap.type = resolveCsmSafeShadowMapType(
          preset.shadowMapType,
          preset.csmEnabled,
        );
        renderer.shadowMap.needsUpdate = true;

        renderPipeline.setSize(
          Math.round(window.innerWidth * nextPixelRatio),
          Math.round(window.innerHeight * nextPixelRatio),
          preset.quality,
        );
        const maxAniso = renderer.capabilities.getMaxAnisotropy();
        configureTextureAnisotropyContext(maxAniso, preset.quality);
        JapaneseRoadMaterial.setGraphicsQuality(preset.quality);
        PuddleMaterial.setGraphicsQuality(preset.quality);
        setCurbDetailGraphicsQuality(preset.quality);
        weatherSystem.setGraphicsQuality(preset.quality);
        carModel.setGraphicsQuality(preset.quality);
        streamingSystem.setQualityProfile(preset.quality);
        gsiAerialGround.setGraphicsQuality(preset.quality, maxAniso);
        cityMap.setGraphicsQuality(preset.quality);
        urbanStreetscape.setGraphicsQuality(preset.quality);
        urbanTransit.setGraphicsQuality(preset.quality);
        plateauRoadNetwork.setGraphicsQuality(preset.quality);
        plateau3dTiles.setGraphicsQuality(preset.quality);
        const currentCarState = vehiclePhysics.getState();
        gsiAerialGround.prewarmAround(
          currentCarState.position.x,
          currentCarState.position.z,
          currentCarState.headingAngle,
        );
        plateauRoadNetwork.prewarmAround(
          currentCarState.position.x,
          currentCarState.position.z,
          currentCarState.headingAngle,
        );
        plateau3dTiles.prewarmAround(
          currentCarState.position.x,
          currentCarState.position.z,
          currentCarState.headingAngle,
        );
        plateauVectorData.prewarmAround(currentCarState.position.x, currentCarState.position.z);
        syncPlateauControlButtons();
        shibuyaTextureManager.setGraphicsQuality(
          preset.quality,
          renderer.capabilities.getMaxAnisotropy(),
        );
        Procedural3DTextureGenerator.setGraphicsQuality(preset.quality);

        setBlurMode(preset.postProcessMotionBlur);
        renderPipeline.syncEnvironment(scene, weatherSystem, preset.quality);

        graphicsBtns.forEach((btn) =>
          btn.classList.toggle("active", btn.dataset.graphics === preset.quality),
        );
        syncGraphicsHudTexts();
        syncMobileQuickBar();
      },
      { quality: preset.quality, source },
    );
  };
  graphicsBtns.forEach((btn) => {
    btn.addEventListener("click", () => {
      const raw = btn.dataset.graphics;
      applyGraphicsQuality(isGraphicsQuality(raw) ? raw : "high", "ui");
    });
  });
  inputManager.onGraphicsQualityToggle = () =>
    applyGraphicsQuality(getNextGraphicsQuality(store.get("graphicsQuality")), "keyboard");
  applyGraphicsQuality(initialQuality, "init");

  // /boost シェーダー事前プリビルド
  let lastPrebuildDurationMs: number | null = null;
  let lastPrebuildReport: ShaderPrebuildReport | null = null;
  const syncBoostHudTexts = (): void => {
    const dict = getUiTranslations(i18n.getLocale());
    const boostEnabled = store.get("boostEnabled");
    const shaderPrebuilt = store.get("shaderPrebuilt");
    boostBtns.forEach((btn) =>
      btn.classList.toggle("active", btn.dataset.boost === (boostEnabled ? "on" : "off")),
    );
    if (hudBoostBadge) {
      hudBoostBadge.textContent =
        shaderPrebuilt && boostEnabled
          ? dict.boostBadgePrebuilt
          : boostEnabled
            ? dict.boostBadgeOn
            : dict.boostBadgeOff;
    }
    if (boostStatus) {
      boostStatus.textContent = boostEnabled ? dict.boostStatusPrebuilt : dict.boostStatusOff;
      boostStatus.style.color = boostEnabled ? "#34d399" : "#64748b";
    }
  };

  const runShaderPrebuild = async (trigger: "bootstrap" | "ui"): Promise<ShaderPrebuildReport> => {
    return await logger.withAsyncTrace(
      "graphics",
      "shader.prebuild",
      async (span) => {
        await Promise.all([
          cityMap.waitForModelsLoaded(),
          carModel.waitForModelsLoaded(),
          shibuyaTextureManager.preloadAll(),
        ]);
        renderPipeline.syncAllCsmMaterials(scene);
        const report = await prebuildSceneShaders({
          renderer,
          scene,
          cameras: [cameraController.camera, carModel.rearCamera],
          postProcessPasses: renderPipeline.getPostProcessCompileTargets(),
        });
        cityMap.updateDistanceCulling(activeSpawnTransform.position, 380, true);
        store.setState({ shaderPrebuilt: true });
        lastPrebuildDurationMs = report.durationMs;
        lastPrebuildReport = report;
        syncBoostHudTexts();
        logger.info(
          "graphics",
          "shader.prebuild.completed",
          `Shader prebuild completed in ${report.durationMs}ms`,
          { trigger, ...report },
          { trace: span },
        );
        return report;
      },
      { trigger },
    );
  };

  boostBtns.forEach((btn) => {
    btn.addEventListener("click", () => {
      const enabled = btn.dataset.boost === "on";
      store.setState({ boostEnabled: enabled });
      window.history.replaceState(null, "", buildUrlWithBoostOption(window.location, enabled));
      syncBoostHudTexts();
      if (enabled) {
        void runShaderPrebuild("ui");
      }
    });
  });
  syncBoostHudTexts();

  // 多言語切替
  langBtns.forEach((btn) => {
    btn.addEventListener("click", () => {
      if (isSupportedLocale(btn.dataset.lang)) {
        i18n.setLocale(btn.dataset.lang);
      }
    });
  });
  inputManager.onLocaleToggle = () => i18n.cycleLocale();

  const unsubscribeI18n = i18n.onChange((locale) => {
    store.setState({ locale });
    applyDocumentTranslations(locale);
    updateLoadingProgress(currentLoadingPercent, currentLoadingStageKey);
    carModel.setLocale(locale);
    syncLanguageButtons();

    const summary = weatherSystem.getEnvironmentSummary(locale);
    if (hudClockBadge) {
      hudClockBadge.textContent = `${summary.clockText} (${summary.timeLabel})`;
    }
    carModel.setEnvironmentDisplay(
      summary.clockText,
      summary.timeLabel,
      formatLabelPair(summary.weatherLabel, summary.roadSurfaceLabel, locale),
    );
    syncGazeHud();
    syncTurnSignalHud();
    syncSoundHudTexts();
    setBlurMode(store.get("motionBlurEnabled"));
    syncGraphicsHudTexts();
    syncBoostHudTexts();
    syncDrivingRuleUiTexts();
    syncAutopilotUiTexts();
    syncGamepadHudStatus();
    syncEnoshimaViewpointBar();
    syncStreamingHudAndBanner(streamingSystem.getStatus());
  });

  // 車両リセット
  inputManager.onResetVehicle = () => {
    setTurnSignalState("off", "reset");
    vehiclePhysics.resetPosition(activeSpawnTransform.position, activeSpawnTransform.yawRadians);
    playerAutopilot.reset();
    drivingRuleEngine.notifyTeleportOrReset();
    cityMap.updateDistanceCulling(activeSpawnTransform.position, 380, true);
    updateGpsDisplays(activeSpawnTransform.position, activeSpawnTransform.yawRadians);
    logger.info("vehicle", "vehicle.reset", "Vehicle reset to start position", {
      area: store.get("area"),
      x: activeSpawnTransform.position.x,
      z: activeSpawnTransform.position.z,
    });
  };

  // 道路標識ビルダー UI
  const signCreatorUI = new RoadSignCreatorUI({
    signSystem: cityMap.signSystem,
    getVehiclePose: () => {
      const telemetry = vehiclePhysics.getState();
      return {
        x: telemetry.position.x,
        z: telemetry.position.z,
        headingRad: telemetry.headingAngle,
      };
    },
    onPlaceSign: (spec) => {
      const created = cityMap.addCustomRoadSign(spec);
      drivingRuleEngine.syncRoadSigns(roadInfrastructure.signs());
      vehiclePhysics.setObstacleColliderHandles(cityMap.obstacleColliderHandles);
      vehiclePhysics.setDrivableColliderHandles(cityMap.getDrivableColliderHandles());
      cityMap.setNightMode(weatherSystem.shouldEnableHeadlights());
      renderer.shadowMap.needsUpdate = true;
      return created;
    },
    onRemoveSign: (id) => {
      const removed = cityMap.removeCustomRoadSign(id);
      drivingRuleEngine.syncRoadSigns(roadInfrastructure.signs());
      vehiclePhysics.setObstacleColliderHandles(cityMap.obstacleColliderHandles);
      vehiclePhysics.setDrivableColliderHandles(cityMap.getDrivableColliderHandles());
      renderer.shadowMap.needsUpdate = true;
      return removed;
    },
    getPlacedCustomSigns: () => cityMap.getCustomRoadSigns(),
  });
  inputManager.onSignCreatorToggle = () => signCreatorUI.toggle();

  // Web アセット管理システム UI（動的 import による遅延ロードで初期バンドルを削減）
  let assetManagerUIInstance: AssetManagerUI | null = null;
  const applyModelTransformToScene = (model: {
    id: string;
    scale: [number, number, number];
    offset: [number, number, number];
  }): void => {
    const targetGroup =
      model.id === "car"
        ? carModel.glbModelGroup
        : model.id === "tokyo_station"
          ? cityMap.glbStationGroup
          : model.id === "shibuya_stream"
            ? cityMap.glbShibuyaStreamGroup
            : null;
    if (targetGroup) {
      targetGroup.scale.set(model.scale[0], model.scale[1], model.scale[2]);
      targetGroup.position.set(model.offset[0], model.offset[1], model.offset[2]);
    }
  };

  const ensureAssetManagerUI = async (): Promise<AssetManagerUI> => {
    if (assetManagerUIInstance) {
      return assetManagerUIInstance;
    }
    const { AssetManagerUI: AssetManagerUIClass } = await import("./assets/assetManagerUI");
    assetManagerUIInstance = new AssetManagerUIClass({
      manager: assetManager,
      bridge: {
        onApplyModelToScene: (model) => {
          applyModelTransformToScene(model);
          renderer.shadowMap.needsUpdate = true;
        },
        onApplyTexture3DToScene: () => {
          renderer.shadowMap.needsUpdate = true;
        },
        onApplyRoadToScene: (road) => {
          cityMap.applyRoadDefinitionOverride(road);
          renderer.shadowMap.needsUpdate = true;
        },
        onApplySignToScene: (sign) => {
          cityMap.removeCustomRoadSign(sign.id);
          cityMap.addCustomRoadSign(sign);
          drivingRuleEngine.syncRoadSigns(roadInfrastructure.signs());
          vehiclePhysics.setObstacleColliderHandles(cityMap.obstacleColliderHandles);
          vehiclePhysics.setDrivableColliderHandles(cityMap.getDrivableColliderHandles());
          cityMap.setNightMode(weatherSystem.shouldEnableHeadlights());
          renderer.shadowMap.needsUpdate = true;
        },
        onRemoveSignFromScene: (signId) => {
          cityMap.removeCustomRoadSign(signId);
          drivingRuleEngine.syncRoadSigns(roadInfrastructure.signs());
          vehiclePhysics.setObstacleColliderHandles(cityMap.obstacleColliderHandles);
          vehiclePhysics.setDrivableColliderHandles(cityMap.getDrivableColliderHandles());
          renderer.shadowMap.needsUpdate = true;
        },
        onApplyWeatherPresetToScene: (preset) => {
          const mappedWeather: WeatherCondition = preset.rain.enabled
            ? "rain"
            : preset.id === "cloudy"
              ? "cloudy"
              : "clear";
          const mappedSurface: RoadSurfaceCondition = preset.rain.enabled ? "puddle" : "wet";
          const mappedTime: TimeOfDay =
            preset.id === "sunset" || preset.id === "night" || preset.id === "morning"
              ? preset.id
              : weatherSystem.currentTimeOfDay;
          applyEnvironmentState(mappedTime, mappedWeather, mappedSurface);
          weatherSystem.applyPreset(preset);
          cityMap.updateRainWetness(
            weatherSystem.wetness,
            performance.now() * 0.001,
            weatherSystem.getPuddleEnvironmentParams(),
          );
          renderPipeline.syncEnvironment(scene, weatherSystem, store.get("graphicsQuality"));
          renderer.shadowMap.needsUpdate = true;
        },
        onManifestReloaded: () => {
          for (const model of assetManager.getManifest().models) {
            applyModelTransformToScene(model);
          }
          weatherSystem.applyPreset(assetManager.getDefaultWeather());
          renderPipeline.syncEnvironment(scene, weatherSystem, store.get("graphicsQuality"));
          renderer.shadowMap.needsUpdate = true;
        },
        onTriggerShaderPrebuild: async () => {
          store.setState({ boostEnabled: true });
          window.history.replaceState(null, "", buildUrlWithBoostOption(window.location, true));
          return await runShaderPrebuild("ui");
        },
        getShaderBoostState: () => ({
          enabled: store.get("boostEnabled"),
          prebuilt: store.get("shaderPrebuilt"),
          lastReport: lastPrebuildReport,
        }),
      },
    });
    return assetManagerUIInstance;
  };

  for (const btnId of [
    "open-asset-manager-btn",
    "quick-asset-manager-btn",
    "title-open-asset-manager-btn",
  ]) {
    document.getElementById(btnId)?.addEventListener("click", () => {
      void ensureAssetManagerUI().then((ui) => ui.open());
    });
  }
  inputManager.onAssetManagerToggle = () => {
    void ensureAssetManagerUI().then((ui) => ui.toggle());
  };
  if (shouldAutoOpenAssetManager(window.location)) {
    void ensureAssetManagerUI().then((ui) => ui.open());
  }

  // 初期位置周辺チャンク・空中写真・全道路MVT・3D Tiles・ベクターデータ 優先ロード & /boost プリビルド
  plateauModeBtns.forEach((btn) => {
    btn.addEventListener("click", () => {
      const nextMode = btn.dataset.plateauMode as Plateau3DTilesMode | undefined;
      if (!nextMode) {
        return;
      }
      plateau3dTiles.setMode(nextMode);
      if (nextMode !== "off") {
        const s = vehiclePhysics.getState();
        plateau3dTiles.prewarmAround(s.position.x, s.position.z, s.headingAngle);
      }
      syncPlateauControlButtons();
    });
  });
  plateauRoadMvtBtn?.addEventListener("click", () => {
    const nextEnabled = !plateauRoadNetwork.isEnabled();
    plateauRoadNetwork.setEnabled(nextEnabled);
    if (nextEnabled) {
      const s = vehiclePhysics.getState();
      plateauRoadNetwork.prewarmAround(s.position.x, s.position.z, s.headingAngle);
    }
    syncPlateauControlButtons();
  });
  plateauThemeBtns.forEach((btn) => {
    btn.addEventListener("click", () => {
      const nextTheme = btn.dataset.plateauTheme as PlateauThematicMode | undefined;
      if (!nextTheme) {
        return;
      }
      plateau3dTiles.setThematicMode(nextTheme);
      syncPlateauControlButtons();
    });
  });
  plateauLayerBtns.forEach((btn) => {
    btn.addEventListener("click", () => {
      const layer = btn.dataset.plateauLayer as Plateau3DTileLayerId | undefined;
      if (!layer) {
        return;
      }
      const nextEnabled = !plateau3dTiles.isLayerEnabled(layer);
      plateau3dTiles.setLayerEnabled(layer, nextEnabled);
      if (nextEnabled) {
        const s = vehiclePhysics.getState();
        plateau3dTiles.prewarmAround(s.position.x, s.position.z, s.headingAngle);
      }
      syncPlateauControlButtons();
    });
  });
  plateauVectorBtns.forEach((btn) => {
    btn.addEventListener("click", () => {
      const overlay = btn.dataset.plateauVector as PlateauVectorOverlayId | undefined;
      if (!overlay) {
        return;
      }
      const nextEnabled = !plateauVectorData.isOverlayEnabled(overlay);
      plateauVectorData.setOverlayEnabled(overlay, nextEnabled);
      if (nextEnabled) {
        const s = vehiclePhysics.getState();
        plateauVectorData.prewarmAround(s.position.x, s.position.z);
      }
      syncPlateauControlButtons();
    });
  });

  updateLoadingProgress(82, "loadingStagePriorityChunks");
  gsiAerialGround.prewarmAround(
    activeSpawnTransform.position.x,
    activeSpawnTransform.position.z,
    activeSpawnTransform.yawRadians,
  );
  plateauRoadNetwork.prewarmAround(
    activeSpawnTransform.position.x,
    activeSpawnTransform.position.z,
    activeSpawnTransform.yawRadians,
  );
  plateau3dTiles.prewarmAround(
    activeSpawnTransform.position.x,
    activeSpawnTransform.position.z,
    activeSpawnTransform.yawRadians,
  );
  plateauVectorData.prewarmAround(activeSpawnTransform.position.x, activeSpawnTransform.position.z);
  const initialStreamingStatus = await streamingSystem.loadPriorityAreaAround(
    activeSpawnTransform.position.x,
    activeSpawnTransform.position.z,
    {
      isWarp: false,
      headingAngleRad: activeSpawnTransform.yawRadians,
      forwardX: Math.sin(activeSpawnTransform.yawRadians),
      forwardZ: Math.cos(activeSpawnTransform.yawRadians),
      onProgress: (pct, status) => {
        updateLoadingProgress(82 + Math.round(pct * 0.12), "loadingStagePriorityChunks");
        syncStreamingHudAndBanner(status);
      },
    },
  );
  cityMap.updateDistanceCulling(
    activeSpawnTransform.position,
    streamingSystem.getBudgetProfile().activeRadiusM,
    true,
  );
  syncStreamingHudAndBanner(initialStreamingStatus);

  if (store.get("boostEnabled")) {
    updateLoadingProgress(95, "loadingStageShaderPrebuild");
    await runShaderPrebuild("bootstrap");
  }
  if (!initialStreamingStatus.canRetry) {
    updateLoadingProgress(100, "loadingStageReady");
  }

  // タイトル画面制御
  const dismissTitleScreen = (trigger: string): void => {
    if (store.get("isTitleScreenDismissed")) {
      return;
    }
    store.setState({ isTitleScreenDismissed: true });
    if (titleScreenOverlay) {
      titleScreenOverlay.classList.add("is-hidden");
      titleScreenOverlay.setAttribute("aria-hidden", "true");
    }
    if (trigger !== "url_query") {
      engineAudio.unlockAudio(true);
    }
    logger.info("bootstrap", "titleScreen.dismiss", "Title screen dismissed and drive started", {
      trigger,
      area: store.get("area"),
      graphicsQuality: store.get("graphicsQuality"),
    });
  };

  inputManager.onUserInteraction = () => {
    if (store.get("isTitleScreenDismissed") && engineAudio.needsUnlockRetry()) {
      engineAudio.unlockAudio(true);
    }
  };
  if (startDriveBtn) {
    startDriveBtn.disabled = false;
    startDriveBtn.addEventListener("click", () => dismissTitleScreen("click"));
  }

  const handleTitleStartKeyDown = (event: KeyboardEvent): void => {
    if (event.target instanceof HTMLElement && event.target.closest("a[href]") !== null) {
      return;
    }
    if (
      !store.get("isTitleScreenDismissed") &&
      (event.code === "Enter" ||
        event.code === "Space" ||
        event.code === "KeyW" ||
        event.code === "ArrowUp")
    ) {
      dismissTitleScreen(`key:${event.code}`);
    }
  };
  window.addEventListener("keydown", handleTitleStartKeyDown);

  if (
    urlQuery.autostart ||
    initialLocationQuery.hasCustomCoordinates ||
    initialLocationQuery.hasHeadingQuery
  ) {
    dismissTitleScreen("url_query");
  }

  const teleportVehicleToLocal = (x: number, z: number, headingRad = 0, speedKmh = 0) => {
    const inferredArea = detectDriveArea(x, z);
    if (inferredArea !== store.get("area")) {
      store.setState({ area: inferredArea });
      syncAreaButtons(inferredArea);
    }
    const targetPos = new THREE.Vector3(x, resolveVehicleSpawnY(x, z), z);
    activeSpawnTransform = { position: targetPos.clone(), yawRadians: headingRad };
    vehiclePhysics.resetPosition(targetPos, headingRad);
    playerAutopilot.reset();
    drivingRuleEngine.notifyTeleportOrReset();
    npcTraffic.clearAllAgents();
    const speedMs = speedKmh / 3.6;
    const status = streamingSystem.updateFrame({
      vehicleX: x,
      vehicleZ: z,
      velocityX: Math.sin(headingRad) * speedMs,
      velocityZ: Math.cos(headingRad) * speedMs,
      headingAngleRad: headingRad,
      forwardX: Math.sin(headingRad),
      forwardZ: Math.cos(headingRad),
      speedKmh,
      deltaSeconds: 0.05,
    });
    gsiAerialGround.prewarmAround(x, z, headingRad);
    plateauRoadNetwork.prewarmAround(x, z, headingRad);
    plateau3dTiles.prewarmAround(x, z, headingRad);
    plateauVectorData.prewarmAround(x, z);
    const budgetActiveRadius = streamingSystem.getBudgetProfile().activeRadiusM;
    cityMap.updateDistanceCulling(
      targetPos,
      Math.max(280, Math.min(420, budgetActiveRadius)),
      true,
    );
    updateGpsDisplays(targetPos, headingRad);
    return status;
  };

  const handlePopState = (): void => {
    const parsed = parseUrlLocationQuery(window.location.search, store.get("area"));
    if (parsed.hasCustomCoordinates) {
      teleportVehicleToLocal(parsed.x, parsed.z, parsed.yawRadians, 0);
      stripCoordsFromBrowserAddressBar();
    } else if (parsed.area !== store.get("area")) {
      setDriveArea(parsed.area);
    }
  };
  window.addEventListener("popstate", handlePopState);

  // デバッグブリッジ（DEV 環境または ?debug=1 時のみ公開）
  installDebugBridge({
    laneGraph,
    streaming: {
      getStatus: () => streamingSystem.getStatus(),
      getAllChunks: () => streamingSystem.getAllChunkStates(),
      getBudget: () => streamingSystem.getBudgetProfile(),
      getLodStats: () => cityMap.getLodStats(),
      setQualityProfile: (quality: GraphicsQuality, isMobileOverride?: boolean) =>
        streamingSystem.setQualityProfile(quality, isMobileOverride),
      warpToArea: (area: DriveAreaId) => {
        setDriveArea(area);
        return streamingSystem.getStatus();
      },
      teleportVehicle: (x: number, z: number, headingRad = 0, speedKmh = 0) =>
        teleportVehicleToLocal(x, z, headingRad, speedKmh),
      retryFailedChunks: handleManualStreamingRetry,
      forceEvictChunk: (chunkId: WorldChunkId) => streamingSystem.forceEvictChunk(chunkId),
    },
    gps: {
      getCurrentLocation: () => ({ ...latestGpsTelemetry }),
      getStreetscapeContext: () => latestGpsTelemetry.streetscapeContext ?? null,
      teleportToLatLon: (lat: number, lon: number, headingDeg = 0) => {
        const local = wgs84ToLocal(lat, lon);
        const yawRad = compassHeadingDegToLocalYawRad(lat, lon, headingDeg);
        return teleportVehicleToLocal(local.x, local.z, yawRad, 0);
      },
    },
    signals: {
      getIntersections: () => trafficSignalController.getIntersectionSummaries(),
      getElapsedSeconds: () => trafficSignalController.getElapsedSeconds(),
      setPaused: (paused: boolean) => trafficSignalController.setPaused(paused),
      setElapsedSeconds: (sec: number) => trafficSignalController.setElapsedSeconds(sec),
    },
    sidewalks: {
      getSummary: () => sidewalkSystem.getNetworkSummary(),
      getNetwork: () => sidewalkSystem.getSidewalkNetwork(),
      getMaterialStats: () => sidewalkSystem.materials.getCachedMaterialStats(),
      isPointOnSidewalk: (x: number, z: number) => sidewalkSystem.isPointOnSidewalk(x, z),
      findNearestSidewalk: (x: number, z: number, maxDist?: number) =>
        sidewalkSystem.findNearestSidewalk(x, z, maxDist),
    },
    roadSystems: {
      getFullSummary: () => roadInfrastructure.getFullSummary(),
      evaluateRuleConsistency: () => roadInfrastructure.evaluateRuleConsistency(),
      auditAll: () =>
        roadInfrastructure.auditAll(scene, {
          elevationSampler: sampleShibuyaTerrainY,
          elevationRegionFilter: (x) => x < -395,
        }),
    },
    drivingRules: {
      getSnapshot: () => drivingRuleEngine.getSnapshot(),
      setEnabled: (enabled: boolean) => setDrivingRulesEnabled(enabled, "debug"),
      resetSession: () => resetDrivingRuleSession("debug"),
      engine: drivingRuleEngine,
    },
    autopilot: {
      isEnabled: () => store.get("autopilotEnabled"),
      setEnabled: (enabled: boolean) => setAutopilotEnabled(enabled, "debug"),
      getStatus: () => playerAutopilot.getStatus(),
    },
    enoshima: {
      getViewpoints: () => Object.values(ENOSHIMA_VIEWPOINTS),
      getDriveWarpSpots: () => resolveEnoshimaDriveWarpSpots(),
      warpDrive: (spotId: EnoshimaDriveWarpId) => {
        warpDriveToEnoshimaSpot(spotId, "debug");
        return resolveEnoshimaDriveWarpSpots()[spotId];
      },
      getCurrentViewpoint: () => walkController.currentViewpoint,
      setViewpoint: (id: EnoshimaViewpointId) => {
        applyEnoshimaViewpoint(id, "debug");
        return walkController.getAnchorRelativePosition();
      },
      setWalkPose: (xRel: number, zRel: number, bearingDeg: number, pitchDeg = 0) => {
        if (cameraController.mode !== "walk") {
          setCameraMode("walk");
        }
        walkController.setPose(
          ENOSHIMA_CROSSING_LOCAL.x + xRel,
          ENOSHIMA_CROSSING_LOCAL.z + zRel,
          bearingDeg,
          pitchDeg,
        );
        walkController.applyToCamera(cameraController.camera);
        return walkController.getAnchorRelativePosition();
      },
      getWalkState: () => ({
        pos: walkController.position.toArray(),
        rel: walkController.getAnchorRelativePosition(),
        bearingDeg: walkController.getBearingDeg(),
        pitchDeg: THREE.MathUtils.radToDeg(walkController.pitchRad),
        headbob: walkController.getHeadbobOffset(),
        isMoving: walkController.isMoving,
        isSprinting: walkController.isSprinting,
      }),
      getCrossingState: () =>
        cityMap.enoshimaSceneBuilder?.crossingController.getSnapshot() ?? null,
      ensureGlbAssetsLoaded: () => {
        triggerEnoshimaGlbLoad();
        return cityMap.enoshimaSceneBuilder?.ensureGlbAssetsLoaded() ?? Promise.resolve();
      },
      setCrossingElapsedSeconds: (sec: number) => {
        cityMap.enoshimaSceneBuilder?.crossingController.setElapsedSeconds(sec);
        cityMap.enoshimaSceneBuilder?.update(0, sec, cameraController.camera.position);
        return cityMap.enoshimaSceneBuilder?.crossingController.getSnapshot() ?? null;
      },
      forceCrossingPhase: (phase: EnoshimaCrossingPhase | null, trainOffsetM?: number) => {
        cityMap.enoshimaSceneBuilder?.crossingController.forceCrossingPhase(phase, trainOffsetM);
        cityMap.enoshimaSceneBuilder?.update(
          0,
          performance.now() * 0.001,
          cameraController.camera.position,
        );
        return cityMap.enoshimaSceneBuilder?.crossingController.getSnapshot() ?? null;
      },
      setArea: (area: DriveAreaId) => setDriveArea(area),
      setCameraMode: (mode: CameraMode) => setCameraMode(mode),
      setEnvironment: (
        time: TimeOfDay,
        weather: WeatherCondition,
        surface?: RoadSurfaceCondition,
      ) => applyEnvironmentState(time, weather, surface),
      setPlateauMode: (mode: Plateau3DTilesMode) => {
        plateau3dTiles.setMode(mode);
        syncPlateauControlButtons();
      },
      setPlateauLayer: (layer: Plateau3DTileLayerId, enabled: boolean) => {
        plateau3dTiles.setLayerEnabled(layer, enabled);
        syncPlateauControlButtons();
      },
      getOceanAndLightingState: () => ({
        isCoastalPreset: weatherSystem.isCoastalPresetActive(),
        isCoastalIbl: renderPipeline.isCoastalIblMode(),
        cameraMode: cameraController.mode,
        csm: renderPipeline.getCsmDiagnostics(),
        planarReflection: renderPipeline.getPlanarReflectionDiagnostics(),
      }),
    },
    dev: {
      store,
      carModel,
      cameraController,
      vehiclePhysics,
      weatherSystem,
      renderPipeline,
      scene,
      renderer,
      cityMap,
      laneGraph,
      trafficSignalController,
      sidewalkSystem,
      roadInfrastructure,
      setDebugLanesVisible,
      dynamicResolution: {
        getDiagnostics: () => dynamicResolutionScaler.getDiagnostics(),
        setEnabled: (enabled: boolean) => {
          const res = dynamicResolutionScaler.setEnabled(enabled);
          if (res.changed) {
            applyPixelRatioResize(res.pixelRatio, false);
          }
          return dynamicResolutionScaler.getDiagnostics();
        },
        resetToFull: () => {
          const quality = store.get("graphicsQuality");
          const pr = dynamicResolutionScaler.setPreset(quality, window.devicePixelRatio);
          applyPixelRatioResize(pr, false);
          return dynamicResolutionScaler.getDiagnostics();
        },
      },
    },
  });

  logger.info(
    "bootstrap",
    "bootstrap.ready",
    "Antigravity Deep Drive initialized",
    {
      locale: i18n.getLocale(),
      area: store.get("area"),
      graphicsQuality: store.get("graphicsQuality"),
      boostEnabled: store.get("boostEnabled"),
      shaderPrebuildDurationMs: lastPrebuildDurationMs,
    },
    { trace: bootTrace },
  );

  // リサイズおよび動的解像度適用ハンドラ（プリセット上限・パス解像度テーブルと常に一貫連動）
  const applyPixelRatioResize = (
    effectivePixelRatio: number,
    updateViewportSize: boolean,
  ): void => {
    const width = window.innerWidth;
    const height = Math.max(window.innerHeight, 1);
    const quality = store.get("graphicsQuality");
    renderer.setPixelRatio(effectivePixelRatio);
    if (updateViewportSize) {
      renderer.setSize(width, height);
      cameraController.onResize(width / height);
    }
    renderPipeline.setSize(
      Math.round(width * effectivePixelRatio),
      Math.round(height * effectivePixelRatio),
      quality,
    );
  };
  const handleResize = (): void => {
    const effectivePixelRatio = dynamicResolutionScaler.syncDevicePixelRatio(
      window.devicePixelRatio,
    );
    applyPixelRatioResize(effectivePixelRatio, true);
  };
  window.addEventListener("resize", handleResize);
  window.visualViewport?.addEventListener("resize", handleResize);

  // --- メインループ ---
  let rafId = 0;
  let isDisposed = false;
  let lastTime = performance.now();
  const reusableCarPos = new THREE.Vector3();
  const reusableCarVelocity = new THREE.Vector3();
  const reusableHeadlightPosL = new THREE.Vector3();
  const reusableHeadlightPosR = new THREE.Vector3();
  const reusableVehicleForward = new THREE.Vector3();
  const reusableCameraForward = new THREE.Vector3();
  const prevDynamicResCameraPos = new THREE.Vector3();
  const prevDynamicResCameraQuat = new THREE.Quaternion();
  let hasPrevDynamicResCameraPose = false;
  const cockpitReflectionExcludeObjects: readonly THREE.Object3D[] = [carModel.group];
  const preStepPlayerVel = { x: 0, y: 0, z: 0 };
  let npcCollisionAudioCooldownSec = 0;
  let lastSpeedText = "";
  let lastGearText = "";
  let lastGisAreaHeaderText = "";
  let gisHudElapsedSec = 1.0;
  let frameCounter = 0;
  let smoothedFrameMs = 16.6;

  const animate = (): void => {
    if (isDisposed) {
      return;
    }
    rafId = requestAnimationFrame(animate);

    const currentTime = performance.now();
    const rawFrameMs = Math.max(1, currentTime - lastTime);
    smoothedFrameMs = smoothedFrameMs * 0.9 + rawFrameMs * 0.1;
    const dt = Math.min(rawFrameMs / 1000, 0.05);
    lastTime = currentTime;
    frameCounter += 1;

    const isDismissed = store.get("isTitleScreenDismissed");

    const rawInput = inputManager.getInput();
    if (!isDismissed && rawInput.throttle > 0.25) {
      dismissTitleScreen("gamepad_throttle");
    }
    if (!store.get("isTitleScreenDismissed") && frameCounter > 1 && frameCounter % 30 !== 0) {
      return;
    }

    let activeInput = rawInput;
    let autopilotRecommendedTurnSignal: "off" | "left" | "right" | null = null;
    if (!store.get("isTitleScreenDismissed")) {
      activeInput = { throttle: 0, brake: 1, steer: 0, handbrake: true };
    } else if (store.get("autopilotEnabled") && !store.get("isWarpStreamingInProgress")) {
      const hasManualTakeover =
        Math.abs(rawInput.steer) > 0.25 ||
        rawInput.brake > 0.25 ||
        rawInput.throttle > 0.45 ||
        rawInput.handbrake;
      if (hasManualTakeover) {
        setAutopilotEnabled(false, "manual_override");
      } else {
        const autopilotOut = playerAutopilot.computeControl({
          dt,
          vehicleState: vehiclePhysics.getState(),
          trafficSignalController,
          npcAgents: npcTraffic.getActiveAgentPoses(),
          roadSurface: store.get("roadSurface"),
          spatialRuleIndex,
        });
        activeInput = autopilotOut.input;
        autopilotRecommendedTurnSignal = autopilotOut.recommendedTurnSignal;
        if (frameCounter % 15 === 0) {
          syncAutopilotUiTexts();
        }
      }
    }

    const isWalkMode = cameraController.mode === "walk";
    let npcCollision: ReturnType<typeof npcTraffic.consumePlayerCollisionEvent> = null;
    if (store.get("isTitleScreenDismissed") && !isWalkMode) {
      physics.stepFixed(
        dt,
        (fixedDt, substepIndex, totalSubsteps) => {
          const v = vehiclePhysics.rigidBody.linvel();
          preStepPlayerVel.x = v.x;
          preStepPlayerVel.y = v.y;
          preStepPlayerVel.z = v.z;
          npcTraffic.syncPhysicsSubstep((substepIndex + 1) / totalSubsteps);
          vehiclePhysics.update(fixedDt, activeInput);
        },
        () => {
          npcTraffic.recordPlayerPhysicsContacts(vehiclePhysics.collider, preStepPlayerVel);
        },
      );
      npcCollisionAudioCooldownSec = Math.max(0, npcCollisionAudioCooldownSec - dt);
      npcCollision = npcTraffic.consumePlayerCollisionEvent();
      const shouldPlayNpcImpact =
        npcCollision !== null &&
        npcCollisionAudioCooldownSec <= 0 &&
        (npcCollision.impactSpeedKmh >= 3.0 || npcCollision.contactImpulseNs >= 400);
      if (shouldPlayNpcImpact && npcCollision !== null) {
        const intensity = THREE.MathUtils.clamp(npcCollision.impactSpeedKmh / 60.0, 0.15, 1.0);
        engineAudio.triggerCollisionSound(intensity);
        npcCollisionAudioCooldownSec = 0.35;
        logger.warn(
          "physics",
          "npc_vehicle_collision",
          "Physical collision between player vehicle and NPC vehicle",
          {
            vehicleKind: npcCollision.vehicleKind,
            impactSpeedKmh: Number(npcCollision.impactSpeedKmh.toFixed(1)),
            contactImpulseNs: Number(npcCollision.contactImpulseNs.toFixed(1)),
            agentX: Number(npcCollision.agentX.toFixed(2)),
            agentZ: Number(npcCollision.agentZ.toFixed(2)),
          },
        );
      }
    }

    const vehicleState = vehiclePhysics.getState();
    if (
      autopilotRecommendedTurnSignal !== null &&
      store.get("turnSignal") !== "hazard" &&
      store.get("turnSignal") !== autopilotRecommendedTurnSignal
    ) {
      setTurnSignalState(autopilotRecommendedTurnSignal, "autopilot");
    }
    const currentTurnSignal = store.get("turnSignal");
    if (
      !store.get("autopilotEnabled") &&
      (currentTurnSignal === "left" || currentTurnSignal === "right")
    ) {
      const isSteeredTowardSignal =
        (currentTurnSignal === "left" && vehicleState.steeringAngle >= 0.18) ||
        (currentTurnSignal === "right" && vehicleState.steeringAngle <= -0.18) ||
        Math.abs(vehicleState.steeringAngle) >= 0.22;
      if (isSteeredTowardSignal) {
        hasTurnSignalReachedSteerThreshold = true;
      }
      if (hasTurnSignalReachedSteerThreshold && Math.abs(vehicleState.steeringAngle) <= 0.05) {
        setTurnSignalState("off", "auto_cancel");
      }
    }
    vehicleState.turnSignal = store.get("turnSignal");

    const carPos = reusableCarPos.set(
      vehicleState.position.x,
      vehicleState.position.y,
      vehicleState.position.z,
    );
    const carVelocity = reusableCarVelocity.set(
      vehicleState.velocity.x,
      vehicleState.velocity.y,
      vehicleState.velocity.z,
    );

    // 江ノ島エリア運転中に海面下 (y < -0.6m) へ転落した場合は直前の安全地点へ自動リカバリする
    const shouldRescueFromSagamiBay =
      !isWalkMode &&
      store.get("area") === "enoshima" &&
      carPos.y < -0.6 &&
      !store.get("isWarpStreamingInProgress");
    if (shouldRescueFromSagamiBay) {
      logger.warn(
        "enoshima",
        "enoshima.water_rescue",
        "Rescued vehicle from Sagami Bay back to active coastal spawn",
        {
          fallX: Number(carPos.x.toFixed(2)),
          fallY: Number(carPos.y.toFixed(2)),
          fallZ: Number(carPos.z.toFixed(2)),
        },
      );
      vehiclePhysics.resetPosition(activeSpawnTransform.position, activeSpawnTransform.yawRadians);
      carPos.copy(activeSpawnTransform.position);
      vehicleState.position.x = activeSpawnTransform.position.x;
      vehicleState.position.y = activeSpawnTransform.position.y;
      vehicleState.position.z = activeSpawnTransform.position.z;
      carVelocity.set(0, 0, 0);
    }

    const gazePan = inputManager.getGazePanDelta(dt);
    if (isWalkMode) {
      if (Math.abs(gazePan.deltaYawRad) > 1e-6 || Math.abs(gazePan.deltaPitchRad) > 1e-6) {
        walkController.addLookDelta(gazePan.deltaYawRad, gazePan.deltaPitchRad);
      }
      const walkIn = store.get("isTitleScreenDismissed")
        ? inputManager.getWalkInput()
        : { forward: 0, right: 0, sprint: false };
      walkController.update(
        dt,
        {
          forward: walkIn.forward > 0,
          backward: walkIn.forward < 0,
          left: walkIn.right < 0,
          right: walkIn.right > 0,
          sprint: walkIn.sprint,
        },
        cameraController.camera,
      );
    } else {
      // Why cameraController.update より必ず先に carModel.update を実行するか:
      // 先にカメラを更新すると 1 フレーム前の車体位置にカメラが配置され、走行速度に比例して
      // カメラが運転席背もたれ・ヘッドレスト (z=-0.44..-0.515m) の後方へめり込み視界を塞ぐため。
      carModel.update(dt, vehicleState, weatherSystem.rainIntensity);
      if (Math.abs(gazePan.deltaYawRad) > 1e-6 || Math.abs(gazePan.deltaPitchRad) > 1e-6) {
        cameraController.addGazeDelta(gazePan.deltaYawRad, gazePan.deltaPitchRad);
      }
      cameraController.update(dt, vehicleState, carModel.group);
      syncGazeHud();
    }

    const activeFocusPos = isWalkMode ? walkController.position : carPos;
    const activeFocusYaw = isWalkMode ? getWalkCompassYawRad() : vehicleState.headingAngle;
    const isNearEnoshimaNow =
      store.get("area") === "enoshima" ||
      isInsideEnoshimaRegion(activeFocusPos.x, activeFocusPos.z);

    if (!store.get("isWarpStreamingInProgress")) {
      streamingSystem.updateFrame({
        vehicleX: activeFocusPos.x,
        vehicleZ: activeFocusPos.z,
        velocityX: isWalkMode ? 0 : carVelocity.x,
        velocityZ: isWalkMode ? 0 : carVelocity.z,
        headingAngleRad: activeFocusYaw,
        forwardX: Math.sin(activeFocusYaw),
        forwardZ: Math.cos(activeFocusYaw),
        speedKmh: isWalkMode ? 0 : vehicleState.speedKmh,
        deltaSeconds: dt,
      });
    }
    const isUnderFrameBudgetStress = rawFrameMs > 30.0 || smoothedFrameMs > 28.0;
    if (frameCounter === 1 || frameCounter % 4 === 1) {
      const budgetActiveRadius = streamingSystem.getBudgetProfile().activeRadiusM;
      cityMap.updateDistanceCulling(
        activeFocusPos,
        Math.max(280, Math.min(420, budgetActiveRadius)),
      );
    }

    weatherSystem.update(
      dt,
      activeFocusPos,
      isWalkMode ? reusableCarVelocity.set(0, 0, 0) : carVelocity,
      activeFocusYaw,
    );
    const puddleEnvParams = weatherSystem.getPuddleEnvironmentParams();
    cityMap.updateRainWetness(weatherSystem.wetness, currentTime * 0.001, puddleEnvParams);
    cityMap.updateTrafficSignals(dt);
    if (isNearEnoshimaNow) {
      triggerEnoshimaGlbLoad();
      cityMap.enoshimaSceneBuilder?.update(
        dt,
        currentTime * 0.001,
        cameraController.camera.position,
      );
    }

    if (!isWalkMode) {
      carModel.setWindshieldEnvironment(puddleEnvParams);
    }

    const fwdX = Math.sin(activeFocusYaw);
    const fwdZ = Math.cos(activeFocusYaw);
    const rightX = Math.cos(activeFocusYaw);
    const rightZ = -Math.sin(activeFocusYaw);
    reusableVehicleForward.set(fwdX, 0, fwdZ);
    cameraController.camera.getWorldDirection(reusableCameraForward);

    if (!isNearEnoshimaNow) {
      npcTraffic.update({
        dt,
        playerPos: carPos,
        playerForward: reusableVehicleForward,
        playerVelocity: carVelocity,
        cameraPos: cameraController.camera.position,
        cameraForward: reusableCameraForward,
        headlightsOn: weatherSystem.shouldEnableHeadlights(),
        nightFactor: puddleEnvParams.nightFactor ?? 0.0,
        timeOfDay: store.get("timeOfDay"),
        trafficSignalController,
        spatialRuleIndex,
        roadSurface: store.get("roadSurface"),
      });
    }

    const activeNightFactor = puddleEnvParams.nightFactor ?? 0.0;
    urbanStreetscape.setNightFactor(activeNightFactor);
    const isRainyStreetWind = (puddleEnvParams.rippleIntensity ?? 0) > 0.1;
    urbanStreetscape.syncTreeWindEnvironment({
      time: currentTime * 0.001,
      windSpeed: isRainyStreetWind ? 2.25 : 1.55,
      windStrength: isRainyStreetWind ? 0.36 : 0.22,
      sunDirection: puddleEnvParams.sunDirection,
      sunColor: puddleEnvParams.sunColor,
      nightFactor: activeNightFactor,
    });
    if (!isNearEnoshimaNow) {
      urbanTransit.setNightFactor(activeNightFactor);
      urbanTransit.update(dt);
    }
    plateauRoadNetwork.setRainWetness(weatherSystem.wetness);
    plateau3dTiles.setNightFactor(activeNightFactor);
    plateau3dTiles.advanceTransitions(dt);
    if (frameCounter === 1 || frameCounter % 8 === 0) {
      const layerUpdateOptions = {
        velocityX: isWalkMode ? 0 : carVelocity.x,
        velocityZ: isWalkMode ? 0 : carVelocity.z,
        headingAngleRad: activeFocusYaw,
        speedKmh: isWalkMode ? 0 : vehicleState.speedKmh,
      };
      gsiAerialGround.update(activeFocusPos.x, activeFocusPos.z, layerUpdateOptions);
      plateauRoadNetwork.update(activeFocusPos.x, activeFocusPos.z, layerUpdateOptions);
      plateau3dTiles.update(activeFocusPos.x, activeFocusPos.z, layerUpdateOptions);
    }
    if (frameCounter === 1 || frameCounter % 12 === 0) {
      plateauVectorData.update(activeFocusPos.x, activeFocusPos.z);
    }
    if (frameCounter === 1 || frameCounter % 15 === 0) {
      const plateauStats = plateau3dTiles.getStats();
      const roadStats = plateauRoadNetwork.getStats();
      const aerialStats = gsiAerialGround.getStats();
      const nextLayerHudSignature = `${plateauStats.activeLeafTiles}:${plateauStats.inFlightDownloads}:${roadStats.activeTiles}:${aerialStats.loadedLiveTiles}:${aerialStats.loadingLiveTiles}`;
      if (nextLayerHudSignature !== lastLayerHudSignature) {
        lastLayerHudSignature = nextLayerHudSignature;
        syncStreamingHudAndBanner(streamingSystem.getStatus());
      }
    }

    const drivingRuleResult =
      !isWalkMode && store.get("isTitleScreenDismissed") && !store.get("isWarpStreamingInProgress")
        ? drivingRuleEngine.update({
            dt,
            enabled: store.get("drivingRulesEnabled"),
            position: { x: carPos.x, z: carPos.z },
            headingRad: vehicleState.headingAngle,
            speedKmh: vehicleState.speedKmh,
            gear: vehicleState.gear,
            turnSignal: vehicleState.turnSignal,
            longitudinalG: vehicleState.longitudinalG ?? 0,
            lateralG: vehicleState.lateralG ?? 0,
            trafficSignalController,
            isPointOnSidewalk: (x, z) => sidewalkSystem.isPointOnSidewalk(x, z),
            checkNpcProximity: (x, z, headingRad) =>
              npcTraffic.checkPlayerProximity(x, z, headingRad),
          })
        : null;
    if (drivingRuleResult?.triggeredViolation) {
      drivingRuleHudHandle?.updateSnapshot(drivingRuleResult.snapshot);
      syncDrivingRuleUiTexts();
      const isObstacleCollisionViolation =
        drivingRuleResult.triggeredViolation.ruleId === "collision" &&
        npcCollision === null &&
        npcCollisionAudioCooldownSec <= 0;
      if (isObstacleCollisionViolation) {
        engineAudio.triggerCollisionSound(
          THREE.MathUtils.clamp(vehicleState.speedKmh / 65.0, 0.25, 1.0),
        );
        npcCollisionAudioCooldownSec = 0.35;
      }
    }

    reusableHeadlightPosL.set(
      carPos.x - rightX * 0.64 + fwdX * 2.34,
      carPos.y + 0.67,
      carPos.z - rightZ * 0.64 + fwdZ * 2.34,
    );
    reusableHeadlightPosR.set(
      carPos.x + rightX * 0.64 + fwdX * 2.34,
      carPos.y + 0.67,
      carPos.z + rightZ * 0.64 + fwdZ * 2.34,
    );
    RoadProps.syncRetroreflectorEnvironment({
      headlightPosL: reusableHeadlightPosL,
      headlightPosR: reusableHeadlightPosR,
      vehicleForward: reusableVehicleForward,
      headlightsActive: weatherSystem.shouldEnableHeadlights() ? 1.0 : 0.25,
      nightFactor: puddleEnvParams.nightFactor ?? 0.0,
    });

    if (store.get("isTitleScreenDismissed") && !isWalkMode) {
      engineAudio.update(dt, {
        rpm: carModel.getSmoothedRpm(),
        speedKmh: vehicleState.speedKmh,
        throttle: activeInput.throttle,
        brake: activeInput.brake,
        gear: vehicleState.gear,
        cameraMode: cameraController.mode,
        rainIntensity: weatherSystem.rainIntensity,
        wiperActive: store.get("wiperMode") !== "off",
      });
    }

    weatherSystem.updateSky(currentTime * 0.001, cameraController.camera.position);

    if (cameraController.mode === "cockpit" && store.get("isTitleScreenDismissed")) {
      const gazePreset = cameraController.getGazeState().preset;
      const isLookingAtMirror =
        gazePreset === "rearview_mirror" ||
        gazePreset === "left_mirror" ||
        gazePreset === "right_mirror";
      if (isLookingAtMirror) {
        carModel.updateMirrors(renderer, scene, true);
      } else {
        const isUnderSevereLoad = rawFrameMs > 42.0 && smoothedFrameMs > 38.0;
        if (!isUnderSevereLoad || frameCounter % 4 === 0) {
          carModel.updateMirrors(renderer, scene, false);
        }
      }
    }

    if (renderer.shadowMap.enabled) {
      const isCsmActive = renderPipeline.csmSun.isEnabled();
      if (isCsmActive) {
        // Why csm.update() と shadowMap.needsUpdate を同一フレームで同期するか:
        // CSM カスケード行列だけ動かしてシャドウマップ再描画を省くと、シェーダーの投影行列と
        // 深度マップが食い違って視線回転・走行中に影全体が泳ぐ破綻が起きるため。
        const shouldUpdateCsmShadow =
          renderer.shadowMap.needsUpdate || !isUnderFrameBudgetStress || frameCounter % 2 === 0;
        if (shouldUpdateCsmShadow) {
          renderPipeline.updateCsmSun(cameraController.camera, weatherSystem);
          renderer.shadowMap.needsUpdate = true;
        }
      } else if (!isUnderFrameBudgetStress && frameCounter % 8 === 0) {
        renderer.shadowMap.needsUpdate = true;
      }
    }

    // 動的解像度スケーリング（フレーム時間移動平均＋ヒステリシス＋静止時フル解像度復帰）
    const activeCam = cameraController.camera;
    const safeFrameSec = Math.max(dt, 1e-3);
    const camMoveSpeedMps = hasPrevDynamicResCameraPose
      ? prevDynamicResCameraPos.distanceTo(activeCam.position) / safeFrameSec
      : 99.0;
    const camRotSpeedRadPerSec = hasPrevDynamicResCameraPose
      ? prevDynamicResCameraQuat.angleTo(activeCam.quaternion) / safeFrameSec
      : 99.0;
    prevDynamicResCameraPos.copy(activeCam.position);
    prevDynamicResCameraQuat.copy(activeCam.quaternion);
    hasPrevDynamicResCameraPose = true;

    const isMovingNow = isWalkMode ? walkController.isMoving : vehicleState.speedKmh > 0.8;
    const isStationaryNow = !isMovingNow && camMoveSpeedMps <= 0.12 && camRotSpeedRadPerSec <= 0.04;
    const dynamicResUpdate = dynamicResolutionScaler.update({
      rawFrameMs,
      nowMs: currentTime,
      isActive: store.get("isTitleScreenDismissed"),
      isStationary: isStationaryNow,
    });
    if (dynamicResUpdate.changed) {
      applyPixelRatioResize(dynamicResUpdate.pixelRatio, false);
      const diag = dynamicResolutionScaler.getDiagnostics();
      logger.info(
        "graphics",
        "dynamic_resolution.adjust",
        `Dynamic resolution adjusted pixelRatio ${dynamicResUpdate.previousPixelRatio} -> ${dynamicResUpdate.pixelRatio} (${dynamicResUpdate.reason})`,
        {
          quality: diag.quality,
          reason: dynamicResUpdate.reason,
          previousPixelRatio: dynamicResUpdate.previousPixelRatio,
          pixelRatio: dynamicResUpdate.pixelRatio,
          upperPixelRatio: diag.upperPixelRatio,
          stepIndex: diag.currentStepIndex,
          totalSteps: diag.steps.length,
          averageFrameMs: Number(dynamicResUpdate.averageFrameMs.toFixed(2)),
          isStationary: isStationaryNow,
        },
      );
    }

    const currentExposure = weatherSystem.getCurrentExposure();
    renderer.toneMappingExposure = currentExposure;

    // 路面 1 平面 Planar Reflection 用の足元標高（丸の内=0.0m、渋谷・江ノ島=現在地点の路面標高）
    const activeRoadPlaneY = sampleWorldGroundY(activeFocusPos.x, activeFocusPos.z);
    const shouldExcludeCarFromReflection = cameraController.mode === "cockpit" || isWalkMode;

    renderPipeline.render({
      scene,
      camera: cameraController.camera,
      quality: store.get("graphicsQuality"),
      isTitleScreenDismissed: store.get("isTitleScreenDismissed"),
      motionBlurEnabled: store.get("motionBlurEnabled"),
      speedKmh: isWalkMode ? 0 : vehicleState.speedKmh,
      cameraMode: cameraController.mode,
      exposure: currentExposure,
      dt,
      elapsedSec: currentTime * 0.001,
      wetness: weatherSystem.wetness,
      groundPlaneY: activeRoadPlaneY,
      sky: weatherSystem.sky,
      excludeObjects: shouldExcludeCarFromReflection ? cockpitReflectionExcludeObjects : undefined,
    });

    // HUD 更新
    if (speedDisplay) {
      const nextSpeedText = Math.round(vehicleState.speedKmh).toString();
      if (nextSpeedText !== lastSpeedText) {
        lastSpeedText = nextSpeedText;
        speedDisplay.textContent = nextSpeedText;
      }
    }
    if (gearIndicator && vehicleState.gear !== lastGearText) {
      lastGearText = vehicleState.gear;
      gearIndicator.textContent = vehicleState.gear;
    }

    gisHudElapsedSec += dt;
    if (gisHudElapsedSec >= 0.1) {
      gisHudElapsedSec = 0;
      const currentLocale = i18n.getLocale();
      const detectedArea = detectDriveArea(activeFocusPos.x, activeFocusPos.z);
      if (detectedArea !== store.get("area")) {
        store.setState({ area: detectedArea });
        syncAreaButtons(detectedArea);
        syncEnoshimaViewpointBar();
      }
      if (gisAreaHeader) {
        const nextAreaHeaderText = localizeGisAreaHeader(detectedArea, currentLocale);
        if (nextAreaHeaderText !== lastGisAreaHeaderText) {
          lastGisAreaHeaderText = nextAreaHeaderText;
          gisAreaHeader.textContent = nextAreaHeaderText;
        }
      }

      const gpsResult = updateGpsDisplays(activeFocusPos, activeFocusYaw);
      const { nearestRoad, nearestBuilding, context: streetContext } = gpsResult.telemetry;

      if (gisRoadDisplay) {
        const baseRoadText = formatGsiRoadTelemetry(nearestRoad, currentLocale);
        const intersectionSuffix = streetContext.intersectionAnnouncement
          ? ` · ${streetContext.intersectionAnnouncement}`
          : "";
        const plateauRoad = plateauRoadNetwork.queryRoadAtPoint(activeFocusPos.x, activeFocusPos.z);
        const plateauRoadSuffix = plateauRoad
          ? ` · PLATEAU:${plateauRoad.label ?? plateauRoad.tranFunction ?? plateauRoad.category}`
          : "";
        gisRoadDisplay.textContent = `${baseRoadText}${intersectionSuffix}${plateauRoadSuffix}`;
      }
      if (gisBldgDisplay) {
        const baseBldgText = formatPlateauBuildingTelemetry(nearestBuilding, currentLocale);
        const relBadge =
          currentLocale === "en"
            ? ` [${streetContext.nearestBuildingRelativePosition}]`
            : ` [${streetContext.nearestBuildingLocalizedRelativeLabel} · ${streetContext.nearestBuildingRelativePosition}]`;
        const streamedBldg = plateau3dTiles.queryNearestStreamedBuilding(
          activeFocusPos.x,
          activeFocusPos.z,
          140,
        );
        const semanticParts: string[] = [];
        if (streamedBldg?.attributes.usage) {
          semanticParts.push(streamedBldg.attributes.usage);
        }
        if (streamedBldg?.attributes.storeysAboveGround) {
          semanticParts.push(`${streamedBldg.attributes.storeysAboveGround}F`);
        }
        if (streamedBldg?.attributes.floodRiskRank) {
          semanticParts.push(`浸水:${streamedBldg.attributes.floodRiskRank}`);
        }
        const semanticSuffix = semanticParts.length > 0 ? ` · ${semanticParts.join("/")}` : "";
        gisBldgDisplay.textContent = `${baseBldgText}${relBadge}${semanticSuffix}`;
        gisBldgDisplay.title = streamedBldg?.attributes.address
          ? `${streetContext.sceneSummary}\n${streamedBldg.attributes.address}`
          : streetContext.sceneSummary;
      }
      const urbanCtx = plateauVectorData.queryUrbanContext(activeFocusPos.x, activeFocusPos.z);
      if (gisPlateauUrbanDisplay) {
        const streamedNear = plateau3dTiles.queryNearestStreamedBuilding(
          activeFocusPos.x,
          activeFocusPos.z,
          140,
        );
        const zone =
          urbanCtx.planning.useDistrict ?? streamedNear?.attributes.districtsAndZonesType;
        const cov =
          urbanCtx.planning.buildingCoverageRate ?? streamedNear?.attributes.buildingCoverageRate;
        const far = urbanCtx.planning.floorAreaRate ?? streamedNear?.attributes.floorAreaRate;
        const fire =
          urbanCtx.planning.firePreventionZone ?? streamedNear?.attributes.firePreventionZone;
        const parts: string[] = [];
        if (zone) {
          const ratioText = cov && far ? ` (${cov}/${far}%)` : "";
          parts.push(`${zone}${ratioText}`);
        }
        if (fire) {
          parts.push(fire);
        }
        if (urbanCtx.planning.heightControlDistrict) {
          parts.push(urbanCtx.planning.heightControlDistrict);
        }
        if (urbanCtx.planning.sedimentDisasterType) {
          parts.push(`⚠${urbanCtx.planning.sedimentDisasterType}`);
        }
        if (urbanCtx.activeEmergencyRoute?.isOnRoute) {
          parts.push(
            `${urbanCtx.activeEmergencyRoute.rank}${urbanCtx.activeEmergencyRoute.routeName ? `:${urbanCtx.activeEmergencyRoute.routeName}` : ""}`,
          );
        }
        gisPlateauUrbanDisplay.textContent =
          parts.length > 0
            ? parts.join(" · ")
            : `${urbanCtx.nearestWardName ?? (isNearEnoshimaNow ? "鎌倉・藤沢" : "東京23区")} · 読込中`;
      }
      if (gisPlateauPoiDisplay) {
        const poiParts: string[] = [];
        if (urbanCtx.nearestStation) {
          poiParts.push(
            `駅:${urbanCtx.nearestStation.name}(${urbanCtx.nearestStation.distanceM}m)`,
          );
        }
        if (urbanCtx.nearestShelter) {
          const cap = urbanCtx.nearestShelter.capacity
            ? `/${urbanCtx.nearestShelter.capacity}人`
            : "";
          poiParts.push(
            `避難:${urbanCtx.nearestShelter.name}(${urbanCtx.nearestShelter.distanceM}m${cap})`,
          );
        }
        if (urbanCtx.nearestLandmark) {
          poiParts.push(`${urbanCtx.nearestLandmark.name}(${urbanCtx.nearestLandmark.distanceM}m)`);
        }
        gisPlateauPoiDisplay.textContent = poiParts.length > 0 ? poiParts.join(" · ") : "—";
      }

      reactHudHandle?.updateTelemetry({
        speedKmh: vehicleState.speedKmh,
        gear: vehicleState.gear,
        gps: {
          ...gpsResult.snapshot,
          compassLabel: gpsResult.compassLabel,
          sceneSummary: streetContext.sceneSummary,
        },
      });
      if (drivingRuleResult) {
        drivingRuleHudHandle?.updateSnapshot(drivingRuleResult.snapshot);
        syncDrivingRuleUiTexts();
      }
      syncStreamingHudAndBanner(streamingSystem.getStatus());
    }
  };

  // --- リソース完全解放ライフサイクル ---
  const disposeApp = (): void => {
    if (isDisposed) {
      return;
    }
    isDisposed = true;
    cancelAnimationFrame(rafId);
    if (warpBannerHideTimerId !== null) {
      window.clearTimeout(warpBannerHideTimerId);
      warpBannerHideTimerId = null;
    }
    window.removeEventListener("resize", handleResize);
    window.visualViewport?.removeEventListener("resize", handleResize);
    window.removeEventListener("keydown", handleTitleStartKeyDown);
    window.removeEventListener("popstate", handlePopState);
    unsubscribeI18n();
    drivingRuleHudHandle?.unmount();
    reactHudHandle?.unmount();
    uninstallDebugBridge();

    renderPipeline.dispose();
    npcTraffic.dispose();
    gsiAerialGround.dispose();
    urbanStreetscape.dispose();
    urbanTransit.dispose();
    plateauRoadNetwork.dispose();
    plateau3dTiles.dispose();
    plateauVectorData.dispose();
    carModel.dispose();
    cityMap.dispose();
    weatherSystem.dispose();
    inputManager.dispose();
    mobileHud.dispose();
    cameraController.dispose();
    engineAudio.dispose();
    walkController.dispose();
    shibuyaTextureManager.dispose();
    Procedural3DTextureGenerator.disposeAll();
    assetManager.dispose();
    store.dispose();
    renderer.dispose();
  };
  window.addEventListener("pagehide", disposeApp);
  window.addEventListener("beforeunload", disposeApp);

  animate();
}
