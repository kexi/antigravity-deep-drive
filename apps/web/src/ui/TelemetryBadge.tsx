import type { AppStore } from "../core/appStore";
import { useAppStateKey } from "./useAppStore";

export interface TelemetryBadgeProps {
  store: AppStore;
  speedKmh: number;
  gear: string;
}

const AREA_DISPLAY_LABELS: Readonly<Record<string, string>> = {
  shibuya: "SHIBUYA",
  tokyo: "MARUNOUCHI",
  shinjuku: "SHINJUKU",
  odaiba: "ODAIBA",
  skytree: "SKYTREE",
  sangenjaya: "SANGENJAYA",
};

/**
 * `AppStore` のリアクティブ状態（エリア・画質・視点・ウインカー）と走行テレメトリを表示する宣言的バッジ。
 */
export function TelemetryBadge({ store, speedKmh, gear }: TelemetryBadgeProps) {
  const area = useAppStateKey(store, "area");
  const quality = useAppStateKey(store, "graphicsQuality");
  const cameraMode = useAppStateKey(store, "cameraMode");
  const turnSignal = useAppStateKey(store, "turnSignal");
  const autopilotEnabled = useAppStateKey(store, "autopilotEnabled");

  const roundedSpeed = Math.max(0, Math.round(speedKmh));
  const areaLabel = AREA_DISPLAY_LABELS[area] ?? area.toUpperCase();

  return (
    <div className="react-telemetry-badge" data-testid="react-telemetry-badge">
      <span className="react-telemetry-speed">
        {roundedSpeed} <small>km/h</small>
      </span>
      <span className="react-telemetry-gear">{gear}</span>
      <span className="react-telemetry-chip">{areaLabel}</span>
      <span className="react-telemetry-chip">{quality.toUpperCase()}</span>
      <span className="react-telemetry-chip">{cameraMode.toUpperCase()}</span>
      {autopilotEnabled ? <span className="react-telemetry-autopilot">AUTO</span> : null}
      {turnSignal !== "off" ? (
        <span className="react-telemetry-signal">{turnSignal.toUpperCase()}</span>
      ) : null}
    </div>
  );
}
