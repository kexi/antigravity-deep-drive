import { z } from "zod";
import type {
  CameraMode,
  GazePreset,
  GraphicsQuality,
  RoadSurfaceCondition,
  TimeOfDay,
  TurnSignalState,
  WeatherCondition,
  WiperMode,
} from "../types";
import type { SupportedLocale } from "./i18n";

/**
 * 大東京オープンワールドおよび江ノ島・鎌倉エリアでサポートする全7走行エリアの単一真実情報源 (SSOT)。
 */
export const DRIVE_AREA_IDS = [
  "shibuya",
  "tokyo",
  "shinjuku",
  "odaiba",
  "skytree",
  "sangenjaya",
  "enoshima",
] as const;

export const DriveAreaIdSchema = z.enum(DRIVE_AREA_IDS);
export type AppDriveAreaId = z.infer<typeof DriveAreaIdSchema>;

export const TimeOfDaySchema = z.enum(["morning", "day", "sunset", "night"]);
export const WeatherConditionSchema = z.enum(["clear", "cloudy", "rain"]);
export const RoadSurfaceConditionSchema = z.enum(["dry", "wet", "puddle"]);
export const CameraModeSchema = z.enum(["cockpit", "chase", "walk"]);
export const EnoshimaViewpointIdSchema = z.enum([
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
]);
export type AppEnoshimaViewpointId = z.infer<typeof EnoshimaViewpointIdSchema>;
export const EnoshimaDriveSpotIdSchema = z.enum([
  "r134_kamakura",
  "r134_koshigoe",
  "katase_subana",
  "enoshima_ohashi",
  "enoshima_parking",
  "enoshima_harbor",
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
]);
export type AppEnoshimaDriveSpotId = z.infer<typeof EnoshimaDriveSpotIdSchema>;
export const WiperModeSchema = z.enum(["off", "slow", "fast"]);
export const TurnSignalStateSchema = z.enum(["off", "left", "right", "hazard"]);
export const GraphicsQualitySchema = z.enum(["high", "medium", "low"]);
export const SupportedLocaleSchema = z.enum(["ja", "en", "zh"]);
export const Plateau3DTilesModeSchema = z.enum(["off", "hybrid", "full_lod2"]);
export const PlateauThematicModeSchema = z.enum([
  "realistic",
  "usage",
  "zoning",
  "flood_risk",
  "height",
  "fireproof",
]);
export const Plateau3DTileLayerIdSchema = z.enum([
  "bldg_lod2",
  "brid_lod2",
  "veg_tree_lod3",
  "veg_cover_lod3",
  "frn_lod3",
  "wtr_lod1",
  "tran_lod3",
  "ubld",
  "hazard_flood",
  "usecase",
]);
export const GazePresetSchema = z.enum([
  "forward",
  "right_mirror",
  "left_mirror",
  "rearview_mirror",
  "dashboard",
  "right_shoulder",
  "left_shoulder",
  "free",
]);

function parseOptionalFiniteNumber(raw: string | null): number | undefined {
  if (raw === null || raw.trim() === "") {
    return undefined;
  }
  const parsed = Number(raw);
  return Number.isFinite(parsed) ? parsed : undefined;
}

function parseOptionalBooleanFlag(raw: string | null): boolean | undefined {
  if (raw === null) {
    return undefined;
  }
  const normalized = raw.trim().toLowerCase();
  if (normalized === "" || normalized === "1" || normalized === "true" || normalized === "on") {
    return true;
  }
  if (normalized === "0" || normalized === "false" || normalized === "off") {
    return false;
  }
  return undefined;
}

export const AppUrlQuerySchema = z.object({
  area: DriveAreaIdSchema.optional(),
  lat: z.number().min(-90).max(90).optional(),
  lon: z.number().min(-180).max(180).optional(),
  x: z.number().finite().optional(),
  z: z.number().finite().optional(),
  heading: z.number().finite().optional(),
  time: TimeOfDaySchema.optional(),
  weather: WeatherConditionSchema.optional(),
  roadSurface: RoadSurfaceConditionSchema.optional(),
  quality: GraphicsQualitySchema.optional(),
  camera: CameraModeSchema.optional(),
  viewpoint: EnoshimaViewpointIdSchema.optional(),
  drive: EnoshimaDriveSpotIdSchema.optional(),
  gaze: GazePresetSchema.optional(),
  yawDeg: z.number().finite().optional(),
  pitchDeg: z.number().finite().optional(),
  turnSignal: TurnSignalStateSchema.optional(),
  lang: SupportedLocaleSchema.optional(),
  hudVisible: z.boolean().optional(),
  autostart: z.boolean().optional(),
  debugLanes: z.boolean().optional(),
  boost: z.boolean().optional(),
  drivingRules: z.boolean().optional(),
  autopilot: z.boolean().optional(),
  plateau3dTiles: Plateau3DTilesModeSchema.optional(),
  plateauTheme: PlateauThematicModeSchema.optional(),
  plateauLayers: z.array(Plateau3DTileLayerIdSchema).optional(),
});

export type ParsedAppUrlQuery = z.infer<typeof AppUrlQuerySchema>;

/**
 * URL クエリ文字列 (`?area=...&lat=...&lon=...&time=...&weather=...` 等) を Zod で安全に検証・解析する。
 * Why not 各箇所で `urlParams.get(...) as TimeOfDay` のような未検証キャストを行わないか:
 * 不正なクエリ値が混入しても型安全にフォールバックし、状態破綻を未然に防ぐため。
 */
export function parseAppUrlQuery(search: string): ParsedAppUrlQuery {
  const normalizedSearch = search.startsWith("?") ? search : `?${search}`;
  const params = new URLSearchParams(normalizedSearch);

  const pickEnum = <T extends z.ZodTypeAny>(
    schema: T,
    raw: string | null,
  ): z.infer<T> | undefined => {
    if (raw === null || raw.trim() === "") {
      return undefined;
    }
    const res = schema.safeParse(raw.trim().toLowerCase());
    return res.success ? res.data : undefined;
  };

  const rawQuality = params.get("graphics") ?? params.get("quality");
  const normalizedQuality =
    rawQuality === "med" || rawQuality === "mid" || rawQuality === "中"
      ? "medium"
      : rawQuality === "高"
        ? "high"
        : rawQuality === "低"
          ? "low"
          : rawQuality;

  const rawLat = parseOptionalFiniteNumber(params.get("lat"));
  const rawLon = parseOptionalFiniteNumber(params.get("lon") ?? params.get("lng"));
  const hasValidLatLon =
    rawLat !== undefined &&
    rawLon !== undefined &&
    Math.abs(rawLat) <= 90 &&
    Math.abs(rawLon) <= 180;

  const rawPlateau3d = params.get("plateau3dtiles") ?? params.get("tiles3d");
  const normalizedPlateau3d =
    rawPlateau3d === "full" || rawPlateau3d === "lod2" || rawPlateau3d === "all"
      ? "full_lod2"
      : rawPlateau3d === "1" || rawPlateau3d === "on" || rawPlateau3d === "true"
        ? "hybrid"
        : rawPlateau3d === "0" || rawPlateau3d === "false"
          ? "off"
          : rawPlateau3d;

  const rawPlateauLayers = params.get("plateauLayers");
  let parsedPlateauLayers: z.infer<typeof Plateau3DTileLayerIdSchema>[] | undefined;
  if (rawPlateauLayers) {
    const trimmed = rawPlateauLayers.trim().toLowerCase();
    if (trimmed === "all") {
      parsedPlateauLayers = [...Plateau3DTileLayerIdSchema.options];
    } else {
      const matched = trimmed
        .split(",")
        .map((s) => Plateau3DTileLayerIdSchema.safeParse(s.trim()))
        .filter(
          (r): r is { success: true; data: z.infer<typeof Plateau3DTileLayerIdSchema> } =>
            r.success,
        )
        .map((r) => r.data);
      if (matched.length > 0) {
        parsedPlateauLayers = Array.from(new Set(matched));
      }
    }
  }

  return AppUrlQuerySchema.parse({
    area: pickEnum(DriveAreaIdSchema, params.get("area")),
    lat: hasValidLatLon ? rawLat : undefined,
    lon: hasValidLatLon ? rawLon : undefined,
    x: parseOptionalFiniteNumber(params.get("x")),
    z: parseOptionalFiniteNumber(params.get("z")),
    heading: parseOptionalFiniteNumber(params.get("heading")),
    time: pickEnum(TimeOfDaySchema, params.get("time")),
    weather: pickEnum(WeatherConditionSchema, params.get("weather")),
    roadSurface: pickEnum(RoadSurfaceConditionSchema, params.get("surface") ?? params.get("road")),
    quality: pickEnum(GraphicsQualitySchema, normalizedQuality),
    camera: pickEnum(CameraModeSchema, params.get("camera")),
    viewpoint: pickEnum(EnoshimaViewpointIdSchema, params.get("viewpoint")),
    drive: pickEnum(EnoshimaDriveSpotIdSchema, params.get("drive")),
    gaze: pickEnum(GazePresetSchema, params.get("gaze")),
    yawDeg: parseOptionalFiniteNumber(params.get("yaw")),
    pitchDeg: parseOptionalFiniteNumber(params.get("pitch")),
    turnSignal: pickEnum(TurnSignalStateSchema, params.get("blinker") ?? params.get("turnSignal")),
    lang: pickEnum(SupportedLocaleSchema, params.get("lang")),
    hudVisible: parseOptionalBooleanFlag(params.get("hud") ?? params.get("ui")),
    autostart: parseOptionalBooleanFlag(params.get("autostart")),
    debugLanes: parseOptionalBooleanFlag(params.get("debugLanes")),
    boost: parseOptionalBooleanFlag(params.get("boost") ?? params.get("shaderBoost")),
    drivingRules: parseOptionalBooleanFlag(params.get("rules") ?? params.get("drivingRules")),
    autopilot: parseOptionalBooleanFlag(params.get("autopilot") ?? params.get("auto")),
    plateau3dTiles: pickEnum(Plateau3DTilesModeSchema, normalizedPlateau3d),
    plateauTheme: pickEnum(PlateauThematicModeSchema, params.get("plateauTheme")),
    plateauLayers: parsedPlateauLayers,
  });
}

export interface AppState {
  area: AppDriveAreaId;
  timeOfDay: TimeOfDay;
  weather: WeatherCondition;
  roadSurface: RoadSurfaceCondition;
  cameraMode: CameraMode;
  gazePreset: GazePreset;
  wiperMode: WiperMode;
  turnSignal: TurnSignalState;
  graphicsQuality: GraphicsQuality;
  motionBlurEnabled: boolean;
  boostEnabled: boolean;
  shaderPrebuilt: boolean;
  drivingRulesEnabled: boolean;
  autopilotEnabled: boolean;
  locale: SupportedLocale;
  isTitleScreenDismissed: boolean;
  isWarpStreamingInProgress: boolean;
}

export type AppStateKey = keyof AppState;
export type AppStateListener = (
  state: Readonly<AppState>,
  changedKeys: readonly AppStateKey[],
) => void;
export type AppStateKeyListener<K extends AppStateKey> = (
  nextValue: AppState[K],
  prevValue: AppState[K],
  state: Readonly<AppState>,
) => void;

const DEFAULT_APP_STATE: AppState = {
  area: "shibuya",
  timeOfDay: "sunset",
  weather: "clear",
  roadSurface: "dry",
  cameraMode: "cockpit",
  gazePreset: "forward",
  wiperMode: "off",
  turnSignal: "off",
  graphicsQuality: "high",
  motionBlurEnabled: true,
  boostEnabled: false,
  shaderPrebuilt: false,
  drivingRulesEnabled: true,
  autopilotEnabled: false,
  locale: "ja",
  isTitleScreenDismissed: false,
  isWarpStreamingInProgress: false,
};

/**
 * `main.ts` の分散した可変クロージャ変数を統合管理するための型付きリアクティブ状態ストア。
 */
export class AppStore {
  private state: AppState;
  private readonly globalListeners = new Set<AppStateListener>();
  private readonly keyListeners = new Map<AppStateKey, Set<AppStateKeyListener<AppStateKey>>>();

  constructor(initialState?: Partial<AppState>) {
    this.state = {
      ...DEFAULT_APP_STATE,
      ...initialState,
    };
  }

  public getState(): Readonly<AppState> {
    return this.state;
  }

  public get<K extends AppStateKey>(key: K): AppState[K] {
    return this.state[key];
  }

  public setState(patch: Partial<AppState>): readonly AppStateKey[] {
    const changedKeys: AppStateKey[] = [];
    const prevSnapshot: Partial<AppState> = {};

    for (const rawKey of Object.keys(patch) as AppStateKey[]) {
      const nextValue = patch[rawKey];
      if (nextValue === undefined) {
        continue;
      }
      if (!Object.is(this.state[rawKey], nextValue)) {
        prevSnapshot[rawKey] = this.state[rawKey] as never;
        (this.state as unknown as Record<AppStateKey, unknown>)[rawKey] = nextValue;
        changedKeys.push(rawKey);
      }
    }

    if (changedKeys.length === 0) {
      return changedKeys;
    }

    for (const key of changedKeys) {
      const listenersForKey = this.keyListeners.get(key);
      if (listenersForKey) {
        for (const listener of listenersForKey) {
          listener(this.state[key], prevSnapshot[key] as AppState[typeof key], this.state);
        }
      }
    }

    for (const listener of this.globalListeners) {
      listener(this.state, changedKeys);
    }

    return changedKeys;
  }

  public subscribe(listener: AppStateListener): () => void {
    this.globalListeners.add(listener);
    return () => {
      this.globalListeners.delete(listener);
    };
  }

  public subscribeKey<K extends AppStateKey>(key: K, listener: AppStateKeyListener<K>): () => void {
    let set = this.keyListeners.get(key);
    if (!set) {
      set = new Set();
      this.keyListeners.set(key, set);
    }
    const typedListener = listener as unknown as AppStateKeyListener<AppStateKey>;
    set.add(typedListener);
    return () => {
      set?.delete(typedListener);
    };
  }

  public dispose(): void {
    this.globalListeners.clear();
    this.keyListeners.clear();
  }
}
