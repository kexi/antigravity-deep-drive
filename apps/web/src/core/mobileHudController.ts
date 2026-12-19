import type { DriveAreaId } from "../openData/geoCoords";
import type { CameraMode, GazePreset, GraphicsQuality } from "../types";
import {
  LOCALE_DISPLAY_LABELS,
  i18n,
  localizeGraphicsQualityTexts,
  type SupportedLocale,
} from "./i18n";
import type { InputManager } from "./inputManager";
import { logger } from "./logger";

export type TouchUiVisibilityMode = "auto" | "on" | "off";

/**
 * URL クエリ文字列 (`?hud=0|off|false` または `?ui=0|off|false`) から初期 HUD 表示状態を解決する。
 * 既定では `true`（UI 表示）を返す。
 */
export function parseHudVisibilityQuery(search: string): boolean {
  const isEmptySearch = typeof search !== "string" || search.trim().length === 0;
  if (isEmptySearch) {
    return true;
  }
  const params = new URLSearchParams(search);
  const rawHud = (params.get("hud") ?? params.get("ui") ?? "").trim().toLowerCase();
  const isForcedOff = rawHud === "0" || rawHud === "off" || rawHud === "false" || rawHud === "hide";
  if (isForcedOff) {
    return false;
  }
  return true;
}

export interface MobileHudQuickBarState {
  cameraMode: CameraMode;
  gazePreset: GazePreset;
  area: DriveAreaId;
  graphicsQuality?: GraphicsQuality;
  locale?: SupportedLocale;
}

export interface MobileHudControllerOptions {
  inputManager: InputManager;
  onToggleCamera?: () => void;
  onSelectGazePreset?: (preset: GazePreset) => void;
  onToggleArea?: () => void;
  onToggleGraphicsQuality?: () => void;
  onToggleSound?: () => void;
  onToggleLocale?: () => void;
  onResetVehicle?: () => void;
}

/**
 * スマートフォン（Chrome for Android / iOS）およびタブレット・PCレスポンシブ HUD・仮想タッチコントローラー管理
 * - Why not PC用の全設定パネル（9グループ）とGISテレメトリをスマホ画面で常時展開したままにしないか:
 *   スマートフォン（縦持ち 390×844 / 横持ち 844×390 等）では、設定パネル群とテレメトリ枠を常時表示すると
 *   フロントガラスの視界と仮想ペダル領域の大半が覆い隠され、運転操作と視認性が著しく損なわれるため。
 * - How:
 *   1. 画面上部に1タップで操作できる「クイック操作バー（視点・正面・左右/ルームミラー・計器ナビ・エリア・リセット・言語・設定開閉）」を配置する。
 *   2. 詳細環境設定（言語・時間帯・天候・路面・ワイパー・ブラー・標識作成）は折りたたみドロワー（`#hud-controls-drawer`）に格納し、開閉状態と `aria-expanded` を同期する。
 *   3. 画面下部には左手親指用の操舵クラスター（アナログスライドパッド＋左右ボタン）と右手親指用のペダルクラスター（アクセル・ブレーキ/後退・サイドブレーキ）をセーフエリア対応で配置する。
 */
export class MobileHudController {
  private readonly options: MobileHudControllerOptions;
  private isDrawerOpen = false;
  private isGisExpandedOnMobile = false;
  private isHudVisible = true;
  private hasDetectedTouch = false;
  private touchUiMode: TouchUiVisibilityMode = "auto";
  private lastQuickBarState: MobileHudQuickBarState | null = null;

  private readonly menuToggleBtn: HTMLButtonElement | null;
  private readonly desktopSettingsToggleBtn: HTMLButtonElement | null;
  private readonly controlsDrawer: HTMLElement | null;
  private readonly drawerBackdrop: HTMLElement | null;
  private readonly gisBox: HTMLElement | null;
  private readonly gisToggleBtn: HTMLButtonElement | null;
  private readonly hudUiToggleBtn: HTMLButtonElement | null;
  private readonly quickUiOffBtn: HTMLButtonElement | null;
  private readonly uiRestoreFab: HTMLButtonElement | null;
  private readonly uiVisibilityBtns: NodeListOf<HTMLButtonElement> | null;
  private readonly virtualTouchContainer: HTMLElement | null;
  private readonly steerPadEl: HTMLElement | null;
  private readonly steerReadoutEl: HTMLElement | null;
  private readonly touchUiModeBtns: NodeListOf<HTMLButtonElement> | null;
  private readonly quickCameraBtn: HTMLElement | null;
  private readonly quickGazeForwardBtn: HTMLElement | null;
  private readonly quickMirrorLeftBtn: HTMLElement | null;
  private readonly quickMirrorRearBtn: HTMLElement | null;
  private readonly quickMirrorRightBtn: HTMLElement | null;
  private readonly quickNavGazeBtn: HTMLElement | null;
  private readonly quickAreaBtn: HTMLElement | null;
  private readonly quickGraphicsBtn: HTMLElement | null;
  private readonly quickSoundBtn: HTMLElement | null;
  private readonly quickResetBtn: HTMLElement | null;
  private readonly quickLangBtn: HTMLElement | null;
  private readonly cleanupCallbacks: Array<() => void> = [];

  constructor(options: MobileHudControllerOptions) {
    this.options = options;
    const hasDoc = typeof document !== "undefined";

    this.menuToggleBtn = hasDoc
      ? (document.getElementById("hud-menu-toggle-btn") as HTMLButtonElement | null)
      : null;
    this.desktopSettingsToggleBtn = hasDoc
      ? (document.getElementById("desktop-settings-toggle-btn") as HTMLButtonElement | null)
      : null;
    this.controlsDrawer = hasDoc ? document.getElementById("hud-controls-drawer") : null;
    this.drawerBackdrop = hasDoc ? document.getElementById("hud-drawer-backdrop") : null;
    this.gisBox = hasDoc ? document.getElementById("gis-telemetry-box") : null;
    this.gisToggleBtn = hasDoc
      ? (document.getElementById("gis-toggle-btn") as HTMLButtonElement | null)
      : null;
    this.hudUiToggleBtn = hasDoc
      ? (document.getElementById("hud-ui-toggle-btn") as HTMLButtonElement | null)
      : null;
    this.quickUiOffBtn = hasDoc
      ? (document.getElementById("quick-ui-off-btn") as HTMLButtonElement | null)
      : null;
    this.uiRestoreFab = hasDoc
      ? (document.getElementById("ui-restore-fab") as HTMLButtonElement | null)
      : null;
    this.uiVisibilityBtns = hasDoc
      ? document.querySelectorAll<HTMLButtonElement>("#ui-visibility-buttons button")
      : null;
    this.virtualTouchContainer = hasDoc ? document.getElementById("virtual-touch-controls") : null;
    this.steerPadEl = hasDoc ? document.getElementById("touch-steer-pad") : null;
    this.steerReadoutEl = hasDoc ? document.getElementById("touch-steer-readout") : null;
    this.touchUiModeBtns = hasDoc
      ? document.querySelectorAll<HTMLButtonElement>("#touch-ui-mode-buttons button")
      : null;
    this.quickCameraBtn = hasDoc ? document.getElementById("quick-camera-btn") : null;
    this.quickGazeForwardBtn = hasDoc ? document.getElementById("quick-gaze-forward-btn") : null;
    this.quickMirrorLeftBtn = hasDoc ? document.getElementById("quick-mirror-left-btn") : null;
    this.quickMirrorRearBtn = hasDoc ? document.getElementById("quick-mirror-rear-btn") : null;
    this.quickMirrorRightBtn = hasDoc ? document.getElementById("quick-mirror-right-btn") : null;
    this.quickNavGazeBtn = hasDoc ? document.getElementById("quick-nav-gaze-btn") : null;
    this.quickAreaBtn = hasDoc ? document.getElementById("quick-area-btn") : null;
    this.quickGraphicsBtn = hasDoc ? document.getElementById("quick-graphics-btn") : null;
    this.quickSoundBtn = hasDoc ? document.getElementById("quick-sound-btn") : null;
    this.quickResetBtn = hasDoc ? document.getElementById("quick-reset-btn") : null;
    this.quickLangBtn = hasDoc ? document.getElementById("quick-lang-btn") : null;

    this.initialize();
  }

  private addManagedListener(
    target: EventTarget | null | undefined,
    type: string,
    listener: EventListenerOrEventListenerObject,
  ): void {
    if (!target) {
      return;
    }
    target.addEventListener(type, listener);
    this.cleanupCallbacks.push(() => {
      target.removeEventListener(type, listener);
    });
  }

  /**
   * 登録したすべての DOM / window リスナーおよび i18n 購読を確実に解除する。
   */
  public dispose(): void {
    for (const cleanup of this.cleanupCallbacks) {
      cleanup();
    }
    this.cleanupCallbacks.length = 0;
  }

  /**
   * 現在の環境がスマートフォン・タブレット等のタッチ主体またはコンパクト画面かどうかを判定する
   */
  public isCompactOrTouchViewport(): boolean {
    const isTouchDetected = this.hasDetectedTouch;
    if (isTouchDetected) {
      return true;
    }
    const isMissingWindow = typeof window === "undefined";
    if (isMissingWindow) {
      return false;
    }
    const isNarrowViewport = window.innerWidth <= 1024 || window.innerHeight <= 540;
    if (isNarrowViewport) {
      return true;
    }
    const hasMatchMedia = typeof window.matchMedia === "function";
    if (hasMatchMedia) {
      const isCoarsePointer = window.matchMedia("(pointer: coarse)").matches;
      if (isCoarsePointer) {
        return true;
      }
    }
    return false;
  }

  private initialize(): void {
    const { inputManager } = this.options;
    const isMissingDoc = typeof document === "undefined";
    if (isMissingDoc) {
      return;
    }

    // URLクエリ `?touch=1` または `?touch=on` 指定時は初期からタッチUIを強制表示、
    // `?hud=0` / `?ui=off` 指定時は初期から UI OFF（没入モード）で起動する
    const hasWindow = typeof window !== "undefined";
    if (hasWindow) {
      const params = new URLSearchParams(window.location.search);
      const touchParam = params.get("touch");
      const isForcedTouchOn = touchParam === "1" || touchParam === "on" || touchParam === "true";
      const isForcedTouchOff = touchParam === "0" || touchParam === "off" || touchParam === "false";
      if (isForcedTouchOn) {
        this.touchUiMode = "on";
      } else if (isForcedTouchOff) {
        this.touchUiMode = "off";
      }
      this.isHudVisible = parseHudVisibilityQuery(window.location.search);
    }

    // 1. 仮想タッチコントローラー要素を InputManager に接続
    inputManager.onTouchDetected = () => {
      const isFirstTouch = !this.hasDetectedTouch;
      this.hasDetectedTouch = true;
      if (isFirstTouch) {
        this.syncTouchUiVisibility();
      }
    };

    inputManager.attachVirtualControls({
      throttleBtn: document.getElementById("touch-throttle-btn"),
      brakeBtn: document.getElementById("touch-brake-btn"),
      handbrakeBtn: document.getElementById("touch-handbrake-btn"),
      steerLeftBtn: document.getElementById("touch-steer-left"),
      steerRightBtn: document.getElementById("touch-steer-right"),
      steerPad: document.getElementById("touch-steer-pad"),
      steerThumb: document.getElementById("touch-steer-thumb"),
      onSteerVisualChange: (steer) => {
        this.updateSteerReadout(steer);
      },
    });

    // 2. 設定ドロワー開閉ボタンとバックドロップ
    this.addManagedListener(this.menuToggleBtn, "click", () => {
      this.setDrawerOpen(!this.isDrawerOpen);
    });
    this.addManagedListener(this.desktopSettingsToggleBtn, "click", () => {
      this.setDrawerOpen(!this.isDrawerOpen);
    });
    this.addManagedListener(this.drawerBackdrop, "click", () => {
      this.setDrawerOpen(false);
    });

    const closeDrawerBtn = document.getElementById("hud-drawer-close-btn");
    this.addManagedListener(closeDrawerBtn, "click", () => {
      this.setDrawerOpen(false);
    });

    // 標識作成モーダルを開く際はドロワーを自動的に閉じる
    const openSignBtn = document.getElementById("open-sign-creator-btn");
    this.addManagedListener(openSignBtn, "click", () => {
      this.setDrawerOpen(false);
    });

    // 3. モバイル用 GIS テレメトリ折りたたみボタン
    this.addManagedListener(this.gisToggleBtn, "click", () => {
      this.setGisExpandedOnMobile(!this.isGisExpandedOnMobile);
    });

    // 4. タッチUI表示モード切替ボタン（AUTO / ON / OFF）
    this.touchUiModeBtns?.forEach((btn) => {
      this.addManagedListener(btn, "click", () => {
        const rawMode = btn.dataset.touchUiMode ?? btn.dataset.touchUi;
        const mode: TouchUiVisibilityMode =
          rawMode === "on" || rawMode === "off" ? rawMode : "auto";
        this.setTouchUiMode(mode);
      });
    });

    // 4.5. HUD UI 表示モード（UI ON / UI OFF 没入モード）切替ボタンとキーボードショートカット [Tab]
    this.addManagedListener(this.hudUiToggleBtn, "click", () => {
      this.toggleHudVisibility("header_button");
    });
    this.addManagedListener(this.quickUiOffBtn, "click", () => {
      this.setHudVisible(false, "quick_bar");
    });
    this.addManagedListener(this.uiRestoreFab, "click", () => {
      this.setHudVisible(true, "restore_fab");
    });
    this.uiVisibilityBtns?.forEach((btn) => {
      this.addManagedListener(btn, "click", () => {
        const isVisibleTarget = btn.dataset.uiVisibility !== "off";
        this.setHudVisible(isVisibleTarget, "control_panel");
      });
    });
    inputManager.onHudVisibilityToggle = () => {
      this.toggleHudVisibility("keyboard_tab");
    };

    // 5. クイックアクションバーのボタン接続
    this.bindQuickActionButtons();

    // 6. 初期状態の反映・言語変更追従・リサイズ追従
    this.syncDrawerState();
    this.syncGisState();
    this.syncTouchUiVisibility();
    this.syncHudVisibilityState();

    const unsubscribeI18n = i18n.onChange(() => {
      this.syncDrawerState();
      if (this.lastQuickBarState) {
        this.syncQuickBarState(this.lastQuickBarState);
      }
    });
    this.cleanupCallbacks.push(unsubscribeI18n);

    if (hasWindow) {
      this.addManagedListener(window, "resize", () => {
        inputManager.invalidateSteerPadRectCache();
        this.syncTouchUiVisibility();
      });
      this.addManagedListener(window.visualViewport, "resize", () => {
        inputManager.invalidateSteerPadRectCache();
        this.syncTouchUiVisibility();
      });
      this.addManagedListener(window, "keydown", (ev) => {
        const e = ev as KeyboardEvent;
        const isEscape = e.key === "Escape" && this.isDrawerOpen;
        if (isEscape) {
          this.setDrawerOpen(false);
        }
      });
    }
  }

  private bindQuickActionButtons(): void {
    this.addManagedListener(this.quickCameraBtn, "click", () => {
      this.options.onToggleCamera?.();
    });

    this.addManagedListener(this.quickGazeForwardBtn, "click", () => {
      this.options.onSelectGazePreset?.("forward");
    });

    this.addManagedListener(this.quickMirrorLeftBtn, "click", () => {
      this.options.onSelectGazePreset?.("left_mirror");
    });

    this.addManagedListener(this.quickMirrorRearBtn, "click", () => {
      this.options.onSelectGazePreset?.("rearview_mirror");
    });

    this.addManagedListener(this.quickMirrorRightBtn, "click", () => {
      this.options.onSelectGazePreset?.("right_mirror");
    });

    this.addManagedListener(this.quickNavGazeBtn, "click", () => {
      this.options.onSelectGazePreset?.("dashboard");
    });

    this.addManagedListener(this.quickAreaBtn, "click", () => {
      this.options.onToggleArea?.();
    });

    this.addManagedListener(this.quickGraphicsBtn, "click", () => {
      this.options.onToggleGraphicsQuality?.();
    });

    this.addManagedListener(this.quickSoundBtn, "click", () => {
      this.options.onToggleSound?.();
    });

    this.addManagedListener(this.quickResetBtn, "click", () => {
      this.options.onResetVehicle?.();
    });

    this.addManagedListener(this.quickLangBtn, "click", () => {
      this.options.onToggleLocale?.();
    });
  }

  public setDrawerOpen(open: boolean): void {
    this.isDrawerOpen = open;
    this.syncDrawerState();
    logger.info("ui", "hud.drawer.toggle", "HUD settings drawer toggled", { open });
  }

  public getDrawerOpen(): boolean {
    return this.isDrawerOpen;
  }

  private syncDrawerState(): void {
    this.controlsDrawer?.classList.toggle("is-open", this.isDrawerOpen);
    this.drawerBackdrop?.classList.toggle("is-open", this.isDrawerOpen);
    const menuBtn = this.menuToggleBtn;
    const hasMenuBtn = menuBtn !== null;
    if (hasMenuBtn) {
      const dict = i18n.t();
      menuBtn.setAttribute("aria-expanded", this.isDrawerOpen ? "true" : "false");
      menuBtn.classList.toggle("active", this.isDrawerOpen);
      menuBtn.textContent = this.isDrawerOpen ? dict.menuCloseBtn : dict.menuOpenBtn;
    }
    const desktopBtn = this.desktopSettingsToggleBtn;
    if (desktopBtn !== null) {
      desktopBtn.setAttribute("aria-expanded", this.isDrawerOpen ? "true" : "false");
      desktopBtn.classList.toggle("active", this.isDrawerOpen);
    }
  }

  public setGisExpandedOnMobile(expanded: boolean): void {
    this.isGisExpandedOnMobile = expanded;
    this.syncGisState();
    logger.info("ui", "hud.gis.toggle", "Mobile GIS telemetry visibility toggled", { expanded });
  }

  public getGisExpandedOnMobile(): boolean {
    return this.isGisExpandedOnMobile;
  }

  private syncGisState(): void {
    this.gisBox?.classList.toggle("is-collapsed-mobile", !this.isGisExpandedOnMobile);
    this.gisBox?.classList.toggle("is-mobile-expanded", this.isGisExpandedOnMobile);
    const gisBtn = this.gisToggleBtn;
    const hasGisBtn = gisBtn !== null;
    if (hasGisBtn) {
      gisBtn.setAttribute("aria-expanded", this.isGisExpandedOnMobile ? "true" : "false");
      gisBtn.classList.toggle("active", this.isGisExpandedOnMobile);
    }
  }

  public setTouchUiMode(mode: TouchUiVisibilityMode): void {
    this.touchUiMode = mode;
    this.syncTouchUiVisibility();
    logger.info("ui", "hud.touchMode.change", "Virtual touch controller visibility mode updated", {
      mode,
    });
  }

  public getTouchUiMode(): TouchUiVisibilityMode {
    return this.touchUiMode;
  }

  /**
   * HUD 全パネル（ヘッダー・テレメトリ・右設定パネル群・フッター操作ガイド・速度計）の表示 / 非表示（UI OFF モード）を切り替える
   */
  public setHudVisible(visible: boolean, source = "api"): void {
    const isUnchanged = this.isHudVisible === visible;
    this.isHudVisible = visible;
    const isHidingWithOpenDrawer = !visible && this.isDrawerOpen;
    if (isHidingWithOpenDrawer) {
      this.setDrawerOpen(false);
    }
    this.syncHudVisibilityState();
    this.syncTouchUiVisibility();
    if (!isUnchanged) {
      logger.withTrace(
        "ui",
        "hud.visibility.change",
        () => {
          // 構造化ログとして traceId 付きで記録
        },
        {
          hudVisible: visible,
          uiOffMode: !visible,
          source,
        },
      );
    }
  }

  public toggleHudVisibility(source = "toggle"): boolean {
    const nextVisible = !this.isHudVisible;
    this.setHudVisible(nextVisible, source);
    return nextVisible;
  }

  public getHudVisible(): boolean {
    return this.isHudVisible;
  }

  private syncHudVisibilityState(): void {
    const isUiOff = !this.isHudVisible;
    const hasDocBody = typeof document !== "undefined" && Boolean(document.body);
    if (hasDocBody) {
      document.body.classList.toggle("ui-off-mode", isUiOff);
      document.body.dataset.hudVisibility = this.isHudVisible ? "visible" : "hidden";
    }

    this.hudUiToggleBtn?.setAttribute("aria-pressed", isUiOff ? "true" : "false");
    this.hudUiToggleBtn?.classList.toggle("active", isUiOff);
    this.quickUiOffBtn?.setAttribute("aria-pressed", isUiOff ? "true" : "false");
    this.quickUiOffBtn?.classList.toggle("active", isUiOff);
    this.uiRestoreFab?.setAttribute("aria-hidden", isUiOff ? "false" : "true");

    this.uiVisibilityBtns?.forEach((btn) => {
      const targetVisible = btn.dataset.uiVisibility !== "off";
      btn.classList.toggle("active", targetVisible === this.isHudVisible);
    });
  }

  public isVirtualTouchVisible(): boolean {
    const isForcedOff = this.touchUiMode === "off";
    if (isForcedOff) {
      return false;
    }
    const isForcedOn = this.touchUiMode === "on";
    if (isForcedOn) {
      return true;
    }
    // スマホ・タブレット等のタッチ操作環境では、UI OFF（没入モード）であっても
    // 物理キーボードが存在せず操作不能になるのを防ぐため、ステアリングとペダル操作パッドを表示維持する。
    const isTouchOrCompact = this.isCompactOrTouchViewport();
    if (isTouchOrCompact) {
      return true;
    }
    const isHiddenByUiOff = !this.isHudVisible;
    if (isHiddenByUiOff) {
      return false;
    }
    return false;
  }

  public syncTouchUiVisibility(): void {
    const isVisible = this.isVirtualTouchVisible();
    this.virtualTouchContainer?.classList.toggle("is-visible", isVisible);
    this.virtualTouchContainer?.setAttribute("aria-hidden", isVisible ? "false" : "true");

    const hasDocBody = typeof document !== "undefined" && Boolean(document.body);
    if (hasDocBody) {
      document.body.dataset.touchUi = isVisible ? "visible" : "hidden";
      document.body.dataset.touchUiMode = this.touchUiMode;
      document.body.classList.toggle("touch-ui-active", isVisible);
    }

    this.touchUiModeBtns?.forEach((btn) => {
      const btnMode = btn.dataset.touchUiMode ?? btn.dataset.touchUi;
      btn.classList.toggle("active", btnMode === this.touchUiMode);
    });
  }

  private updateSteerReadout(steer: number): void {
    this.steerPadEl?.setAttribute("aria-valuenow", String(Math.round(steer * 100)));
    const readoutEl = this.steerReadoutEl;
    const isMissingReadoutEl = readoutEl === null;
    if (isMissingReadoutEl) {
      return;
    }
    const pct = Math.round(steer * 100);
    const isStraight = Math.abs(pct) <= 2;
    if (isStraight) {
      readoutEl.textContent = "0%";
      return;
    }
    const dirLabel = pct < 0 ? "L" : "R";
    readoutEl.textContent = `${dirLabel} ${Math.abs(pct)}%`;
  }

  /**
   * クイックバー上のカメラ・視線・エリア・画質・言語表示バッジを現在の状態に同期する
   */
  public syncQuickBarState(state: MobileHudQuickBarState): void {
    this.lastQuickBarState = { ...state };
    const isMissingDoc = typeof document === "undefined";
    if (isMissingDoc) {
      return;
    }

    const locale = state.locale ?? i18n.getLocale();
    const dict = i18n.t();

    if (this.quickCameraBtn !== null) {
      const isCockpit = state.cameraMode === "cockpit";
      const isWalk = state.cameraMode === "walk";
      this.quickCameraBtn.textContent = isWalk
        ? dict.quickCameraWalk
        : isCockpit
          ? dict.quickCameraCockpit
          : dict.quickCameraChase;
      this.quickCameraBtn.classList.toggle("active", !isCockpit);
    }

    if (this.quickAreaBtn !== null) {
      const quickAreaLabelMap: Record<MobileHudQuickBarState["area"], string> = {
        shibuya: dict.quickAreaShibuya,
        tokyo: dict.quickAreaTokyo,
        shinjuku: dict.quickAreaShinjuku,
        odaiba: dict.quickAreaOdaiba,
        skytree: dict.quickAreaSkytree,
        sangenjaya: dict.quickAreaSangenjaya,
        enoshima: dict.quickAreaEnoshima,
      };
      this.quickAreaBtn.textContent = quickAreaLabelMap[state.area] ?? dict.quickAreaShibuya;
      this.quickAreaBtn.classList.toggle("active", state.area !== "tokyo");
    }

    if (this.quickGraphicsBtn !== null && state.graphicsQuality !== undefined) {
      const localizedGfx = localizeGraphicsQualityTexts(state.graphicsQuality, locale);
      this.quickGraphicsBtn.textContent = localizedGfx.quickChipText;
      this.quickGraphicsBtn.classList.toggle("active", state.graphicsQuality !== "high");
    }

    if (this.quickLangBtn !== null) {
      this.quickLangBtn.textContent = `🌐 ${LOCALE_DISPLAY_LABELS[locale]}`;
    }

    const gazeQuickMap: Array<{ el: HTMLElement | null; preset: GazePreset }> = [
      { el: this.quickGazeForwardBtn, preset: "forward" },
      { el: this.quickMirrorLeftBtn, preset: "left_mirror" },
      { el: this.quickMirrorRearBtn, preset: "rearview_mirror" },
      { el: this.quickMirrorRightBtn, preset: "right_mirror" },
      { el: this.quickNavGazeBtn, preset: "dashboard" },
    ];
    for (const item of gazeQuickMap) {
      item.el?.classList.toggle("active", state.gazePreset === item.preset);
    }
  }
}
