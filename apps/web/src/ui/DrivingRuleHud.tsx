import { useState, useSyncExternalStore } from "react";
import { createRoot, type Root } from "react-dom/client";
import type { AppStore } from "../core/appStore";
import type { SupportedLocale } from "../core/i18n";
import {
  getLocalizedViolationTitle,
  type DrivingRuleHudSnapshot,
  type DrivingRuleViolationEvent,
} from "../rules/drivingRuleSchema";
import { useAppStateKey } from "./useAppStore";

interface DrivingRuleHudText {
  offPill: string;
  scoreLabel: string;
  violationsLabel: string;
  streakLabel: string;
  historyToggle: string;
  historyEmpty: string;
  resetTitle: string;
  offTitle: string;
  wrongWayWarn: string;
  sidewalkWarn: string;
  stopAheadWarn: string;
  noLaneChangeWarn: string;
  redSignalWarn: string;
  yellowSignalWarn: string;
  rightArrowSignalWarn: string;
}

const HUD_TEXT_BY_LOCALE: Readonly<Record<SupportedLocale, DrivingRuleHudText>> = {
  ja: {
    offPill: "🛡 交通ルール: OFF [1]",
    scoreLabel: "安全運転",
    violationsLabel: "違反",
    streakLabel: "無違反",
    historyToggle: "履歴",
    historyEmpty: "まだ交通違反は検出されていません",
    resetTitle: "安全運転スコアと違反履歴をリセット",
    offTitle: "交通ルール判定を OFF にする [1]",
    wrongWayWarn: "⛔ 逆走注意",
    sidewalkWarn: "⚠ 歩道侵入",
    stopAheadWarn: "▼ 一時停止",
    noLaneChangeWarn: "┃ 進路変更禁止",
    redSignalWarn: "● 赤信号",
    yellowSignalWarn: "● 黄信号",
    rightArrowSignalWarn: "➡ 右折矢印",
  },
  en: {
    offPill: "🛡 Traffic Rules: OFF [1]",
    scoreLabel: "SAFETY",
    violationsLabel: "Viol.",
    streakLabel: "Clean",
    historyToggle: "Log",
    historyEmpty: "No traffic violations recorded",
    resetTitle: "Reset safety score and violation log",
    offTitle: "Disable traffic rule evaluation [1]",
    wrongWayWarn: "⛔ WRONG WAY",
    sidewalkWarn: "⚠ SIDEWALK",
    stopAheadWarn: "▼ STOP AHEAD",
    noLaneChangeWarn: "┃ NO LANE CHANGE",
    redSignalWarn: "● RED LIGHT",
    yellowSignalWarn: "● YELLOW",
    rightArrowSignalWarn: "➡ RIGHT ARROW",
  },
  zh: {
    offPill: "🛡 交通规则: OFF [1]",
    scoreLabel: "安全评分",
    violationsLabel: "违规",
    streakLabel: "连续安全",
    historyToggle: "记录",
    historyEmpty: "暂未检测到交通违规",
    resetTitle: "重置安全驾驶分数与违规记录",
    offTitle: "关闭交通规则判定 [1]",
    wrongWayWarn: "⛔ 逆向行驶警告",
    sidewalkWarn: "⚠ 驶入人行道",
    stopAheadWarn: "▼ 前方停车让行",
    noLaneChangeWarn: "┃ 禁止实线变道",
    redSignalWarn: "● 红灯",
    yellowSignalWarn: "● 黄灯",
    rightArrowSignalWarn: "➡ 右转箭头",
  },
};

export class DrivingRuleHudChannel {
  private snapshot: DrivingRuleHudSnapshot;
  private readonly listeners = new Set<() => void>();

  constructor(initial: DrivingRuleHudSnapshot) {
    this.snapshot = initial;
  }

  public getSnapshot = (): DrivingRuleHudSnapshot => this.snapshot;

  public subscribe = (listener: () => void): (() => void) => {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  };

  public publish(next: DrivingRuleHudSnapshot): void {
    this.snapshot = next;
    for (const listener of this.listeners) {
      listener();
    }
  }

  public dispose(): void {
    this.listeners.clear();
  }
}

function formatDistanceMeters(meters: number): string {
  if (meters >= 1000) {
    return `${(meters / 1000).toFixed(2)}km`;
  }
  return `${Math.round(meters)}m`;
}

function renderViolationItem(v: DrivingRuleViolationEvent, locale: SupportedLocale) {
  return (
    <li key={v.id} className={`driving-rule-history-item severity-${v.severity}`}>
      <div className="driving-rule-history-head">
        <span className="driving-rule-history-title">{getLocalizedViolationTitle(v, locale)}</span>
        <span className="driving-rule-history-penalty">-{v.penaltyPoints}</span>
      </div>
      <div className="driving-rule-history-meta">
        <span>{v.statuteArticle}</span>
        <span>{v.roadName}</span>
      </div>
    </li>
  );
}

interface DrivingRuleHudRootProps {
  store: AppStore;
  channel: DrivingRuleHudChannel;
  onToggleEnabled: (next: boolean) => void;
  onResetSession: () => void;
}

export function DrivingRuleHudRoot({
  store,
  channel,
  onToggleEnabled,
  onResetSession,
}: DrivingRuleHudRootProps) {
  const isDismissed = useAppStateKey(store, "isTitleScreenDismissed");
  const enabled = useAppStateKey(store, "drivingRulesEnabled");
  const locale = useAppStateKey(store, "locale");
  const snapshot = useSyncExternalStore(
    channel.subscribe,
    channel.getSnapshot,
    channel.getSnapshot,
  );
  const [historyOpen, setHistoryOpen] = useState(false);

  if (!isDismissed) {
    return null;
  }

  const txt = HUD_TEXT_BY_LOCALE[locale];

  if (!enabled) {
    return (
      <div className="driving-rule-hud-root">
        <button
          type="button"
          className="driving-rule-off-pill"
          data-testid="driving-rule-off-pill"
          onClick={() => onToggleEnabled(true)}
        >
          {txt.offPill}
        </button>
      </div>
    );
  }

  const speedLimitLabel = snapshot.currentSpeedLimitKmh ?? 50;
  const activeToast = snapshot.activeToast;
  const hasSignalAlert =
    snapshot.approachingSignalAspect === "red" ||
    snapshot.approachingSignalAspect === "yellow" ||
    snapshot.approachingSignalAspect === "red_right_arrow";

  const hasAnyWarningPill =
    snapshot.isWrongWayWarning ||
    snapshot.isOnSidewalkWarning ||
    snapshot.approachingStopRequired ||
    snapshot.inNoLaneChangeZone ||
    hasSignalAlert;

  return (
    <div className="driving-rule-hud-root">
      {activeToast !== null ? (
        <div
          className={`driving-rule-toast severity-${activeToast.severity}`}
          data-testid="driving-rule-toast"
          role="alert"
        >
          <div className="driving-rule-toast-header">
            <span className="driving-rule-toast-title">
              ⚠ {getLocalizedViolationTitle(activeToast, locale)}
            </span>
            <span className="driving-rule-toast-penalty">-{activeToast.penaltyPoints} pt</span>
          </div>
          <div className="driving-rule-toast-detail">{activeToast.detail}</div>
          <div className="driving-rule-toast-meta">
            <span>{activeToast.statuteArticle}</span>
            <span>{activeToast.roadName}</span>
          </div>
        </div>
      ) : null}

      <div className="driving-rule-card" data-testid="driving-rule-card">
        <div className="driving-rule-card-main">
          <div
            className={`driving-rule-speed-sign${snapshot.isOverSpeedLimit ? " is-over-limit" : ""}`}
            aria-label={`Speed limit ${speedLimitLabel} km/h`}
          >
            <span>{speedLimitLabel}</span>
          </div>

          <div className="driving-rule-score-block">
            <div className="driving-rule-score-row">
              <span className="driving-rule-score-label">{txt.scoreLabel}</span>
              <span className="driving-rule-score-value">{snapshot.score}</span>
              <span className={`driving-rule-grade-badge grade-${snapshot.grade}`}>
                {snapshot.grade}
              </span>
            </div>
            <div className="driving-rule-stats-row">
              <span>
                {txt.violationsLabel}: <strong>{snapshot.totalViolations}</strong>
              </span>
              <span>
                {txt.streakLabel}:{" "}
                <strong>{formatDistanceMeters(snapshot.cleanStreakMeters)}</strong>
              </span>
            </div>
          </div>

          <div className="driving-rule-actions">
            <button
              type="button"
              className={`driving-rule-mini-btn${historyOpen ? " active" : ""}`}
              onClick={() => setHistoryOpen((prev) => !prev)}
            >
              {txt.historyToggle} ({snapshot.recentViolations.length})
            </button>
            <button
              type="button"
              className="driving-rule-mini-btn"
              title={txt.resetTitle}
              onClick={onResetSession}
            >
              ↺
            </button>
            <button
              type="button"
              className="driving-rule-mini-btn"
              title={txt.offTitle}
              onClick={() => onToggleEnabled(false)}
            >
              OFF
            </button>
          </div>
        </div>

        {hasAnyWarningPill ? (
          <div className="driving-rule-warnings-row">
            {snapshot.isWrongWayWarning ? (
              <span className="driving-rule-warn-pill tone-critical">{txt.wrongWayWarn}</span>
            ) : null}
            {snapshot.isOnSidewalkWarning ? (
              <span className="driving-rule-warn-pill tone-critical">{txt.sidewalkWarn}</span>
            ) : null}
            {snapshot.approachingStopRequired ? (
              <span className="driving-rule-warn-pill tone-major">
                {txt.stopAheadWarn}
                {snapshot.approachingStopDistanceM !== null
                  ? ` ${Math.round(snapshot.approachingStopDistanceM)}m`
                  : ""}
              </span>
            ) : null}
            {snapshot.approachingSignalAspect === "red" ? (
              <span className="driving-rule-warn-pill tone-critical">
                {txt.redSignalWarn}
                {snapshot.approachingSignalDistanceM !== null
                  ? ` ${Math.round(snapshot.approachingSignalDistanceM)}m`
                  : ""}
              </span>
            ) : null}
            {snapshot.approachingSignalAspect === "yellow" ? (
              <span className="driving-rule-warn-pill tone-major">{txt.yellowSignalWarn}</span>
            ) : null}
            {snapshot.approachingSignalAspect === "red_right_arrow" ? (
              <span className="driving-rule-warn-pill tone-info">{txt.rightArrowSignalWarn}</span>
            ) : null}
            {snapshot.inNoLaneChangeZone ? (
              <span className="driving-rule-warn-pill tone-minor">{txt.noLaneChangeWarn}</span>
            ) : null}
          </div>
        ) : null}

        {historyOpen ? (
          <div className="driving-rule-history-drawer">
            {snapshot.recentViolations.length === 0 ? (
              <div className="driving-rule-history-empty">{txt.historyEmpty}</div>
            ) : (
              <ul className="driving-rule-history-list">
                {snapshot.recentViolations.map((v) => renderViolationItem(v, locale))}
              </ul>
            )}
          </div>
        ) : null}
      </div>
    </div>
  );
}

export interface MountDrivingRuleHudOptions {
  store: AppStore;
  initialSnapshot: DrivingRuleHudSnapshot;
  onToggleEnabled: (next: boolean) => void;
  onResetSession: () => void;
}

export interface DrivingRuleHudHandle {
  updateSnapshot: (next: DrivingRuleHudSnapshot) => void;
  unmount: () => void;
}

/**
 * リアルタイム交通ルール・安全運転評価 HUD を指定コンテナへマウントする。
 */
export function mountDrivingRuleHud(
  container: HTMLElement,
  options: MountDrivingRuleHudOptions,
): DrivingRuleHudHandle {
  const channel = new DrivingRuleHudChannel(options.initialSnapshot);
  const root: Root = createRoot(container);

  root.render(
    <DrivingRuleHudRoot
      store={options.store}
      channel={channel}
      onToggleEnabled={options.onToggleEnabled}
      onResetSession={options.onResetSession}
    />,
  );

  return {
    updateSnapshot: (next) => {
      channel.publish(next);
    },
    unmount: () => {
      root.unmount();
      channel.dispose();
    },
  };
}
