import { useSyncExternalStore } from "react";
import { createRoot, type Root } from "react-dom/client";
import type { AppStore } from "../core/appStore";
import { GpsStatusBar, type GpsDisplayData } from "./GpsStatusBar";
import { TelemetryBadge } from "./TelemetryBadge";

export interface HudTelemetrySnapshot {
  speedKmh: number;
  gear: string;
  gps: GpsDisplayData;
}

class HudTelemetryChannel {
  private snapshot: HudTelemetrySnapshot;
  private readonly listeners = new Set<() => void>();

  constructor(initial: HudTelemetrySnapshot) {
    this.snapshot = initial;
  }

  public getSnapshot = (): HudTelemetrySnapshot => this.snapshot;

  public subscribe = (listener: () => void): (() => void) => {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  };

  public publish(next: HudTelemetrySnapshot): void {
    this.snapshot = next;
    for (const listener of this.listeners) {
      listener();
    }
  }

  public dispose(): void {
    this.listeners.clear();
  }
}

interface AppHudBridgeRootProps {
  store: AppStore;
  channel: HudTelemetryChannel;
  onCopyGps?: () => void;
}

function AppHudBridgeRoot({ store, channel, onCopyGps }: AppHudBridgeRootProps) {
  const telemetry = useSyncExternalStore(
    channel.subscribe,
    channel.getSnapshot,
    channel.getSnapshot,
  );

  return (
    <div className="react-hud-bridge-root" data-testid="react-hud-bridge-root">
      <TelemetryBadge store={store} speedKmh={telemetry.speedKmh} gear={telemetry.gear} />
      <GpsStatusBar gps={telemetry.gps} onCopy={onCopyGps} />
    </div>
  );
}

export interface MountReactHudBridgeOptions {
  store: AppStore;
  initialTelemetry: HudTelemetrySnapshot;
  onCopyGps?: () => void;
}

export interface ReactHudBridgeHandle {
  updateTelemetry: (next: HudTelemetrySnapshot) => void;
  unmount: () => void;
}

/**
 * 既存の Three.js メインループと `AppStore` に対して、軽量な React 宣言的 HUD レイヤーを
 * マウント・更新・破棄するためのブリッジ。
 */
export function mountReactHudBridge(
  container: HTMLElement,
  options: MountReactHudBridgeOptions,
): ReactHudBridgeHandle {
  const channel = new HudTelemetryChannel(options.initialTelemetry);
  const root: Root = createRoot(container);

  root.render(
    <AppHudBridgeRoot store={options.store} channel={channel} onCopyGps={options.onCopyGps} />,
  );

  return {
    updateTelemetry: (next) => {
      channel.publish(next);
    },
    unmount: () => {
      root.unmount();
      channel.dispose();
    },
  };
}
