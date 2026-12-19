/**
 * 開発環境 (`import.meta.env.DEV`) または URL クエリ `?debug=1` / `?debug=true` 指定時にのみ
 * `window.__DEEP_DRIVE_*__` デバッグ API を公開・破棄するためのブリッジ。
 *
 * Why not 本番ビルドで無条件に 7 個の内部オブジェクトを `window` へ公開しないか:
 * グローバル名前空間汚染と内部実装の露出を避けつつ、開発時や E2E 自動検証時 (`?debug=1`) のみ
 * 必要な計測・テレポテーション API へアクセスできるようにするため。
 */

export interface DebugBridgeApis {
  laneGraph?: unknown;
  streaming?: unknown;
  gps?: unknown;
  signals?: unknown;
  sidewalks?: unknown;
  roadSystems?: unknown;
  drivingRules?: unknown;
  autopilot?: unknown;
  enoshima?: unknown;
  dev?: unknown;
}

const DEBUG_GLOBAL_KEYS = [
  "__DEEP_DRIVE_LANE_GRAPH__",
  "__DEEP_DRIVE_STREAMING__",
  "__DEEP_DRIVE_GPS__",
  "__DEEP_DRIVE_SIGNALS__",
  "__DEEP_DRIVE_SIDEWALKS__",
  "__DEEP_DRIVE_ROAD_SYSTEMS__",
  "__DEEP_DRIVE_RULES__",
  "__DEEP_DRIVE_AUTOPILOT__",
  "__DEEP_DRIVE_ENOSHIMA__",
  "__DEEP_DRIVE_DEV__",
] as const;

export function shouldExposeDebugBridge(search?: string): boolean {
  const isDevMode = Boolean((import.meta as { env?: { DEV?: boolean } }).env?.DEV);
  if (isDevMode) {
    return true;
  }
  const effectiveSearch = search ?? (typeof window !== "undefined" ? window.location.search : "");
  if (!effectiveSearch) {
    return false;
  }
  const params = new URLSearchParams(
    effectiveSearch.startsWith("?") ? effectiveSearch : `?${effectiveSearch}`,
  );
  const rawDebug = (params.get("debug") ?? "").trim().toLowerCase();
  return rawDebug === "1" || rawDebug === "true" || rawDebug === "on";
}

export function installDebugBridge(apis: DebugBridgeApis, search?: string): boolean {
  if (typeof window === "undefined") {
    return false;
  }
  if (!shouldExposeDebugBridge(search)) {
    return false;
  }
  const win = window as unknown as Record<string, unknown>;
  if (apis.laneGraph !== undefined) {
    win.__DEEP_DRIVE_LANE_GRAPH__ = apis.laneGraph;
  }
  if (apis.streaming !== undefined) {
    win.__DEEP_DRIVE_STREAMING__ = apis.streaming;
  }
  if (apis.gps !== undefined) {
    win.__DEEP_DRIVE_GPS__ = apis.gps;
  }
  if (apis.signals !== undefined) {
    win.__DEEP_DRIVE_SIGNALS__ = apis.signals;
  }
  if (apis.sidewalks !== undefined) {
    win.__DEEP_DRIVE_SIDEWALKS__ = apis.sidewalks;
  }
  if (apis.roadSystems !== undefined) {
    win.__DEEP_DRIVE_ROAD_SYSTEMS__ = apis.roadSystems;
  }
  if (apis.drivingRules !== undefined) {
    win.__DEEP_DRIVE_RULES__ = apis.drivingRules;
  }
  if (apis.autopilot !== undefined) {
    win.__DEEP_DRIVE_AUTOPILOT__ = apis.autopilot;
  }
  if (apis.enoshima !== undefined) {
    win.__DEEP_DRIVE_ENOSHIMA__ = apis.enoshima;
  }
  if (apis.dev !== undefined) {
    win.__DEEP_DRIVE_DEV__ = apis.dev;
  }
  return true;
}

export function uninstallDebugBridge(): void {
  if (typeof window === "undefined") {
    return;
  }
  const win = window as unknown as Record<string, unknown>;
  for (const key of DEBUG_GLOBAL_KEYS) {
    delete win[key];
  }
}
