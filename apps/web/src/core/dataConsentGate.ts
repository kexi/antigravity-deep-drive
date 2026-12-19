/**
 * 起動時の大容量データ通信確認ゲート（ゼロ外部依存・超軽量モジュール）。
 *
 * Why 外部ライブラリ（Three.js / Rapier / Zod / 大規模 i18n）を一切 import しないか:
 * ユーザーが通信に同意する前に数 MB 級の 3D エンジン・物理 WASM・GLB モデル・PLATEAU 3D Tiles・
 * 国土地理院 航空写真タイルが先行ダウンロードされるのを物理的に防ぐため。
 */

export const DATA_CONSENT_STORAGE_ID = "antigravity_deep_drive_data_consent_v1";
export const DATA_CONSENT_HANDOFF_STORAGE_ID = "antigravity_deep_drive_consent_handoff_v1";
export const DATA_CONSENT_FALLBACK_QUERY_KEY = "_consent";

export type ConsentLocale = "ja" | "en" | "zh";
export type DataConsentDecision = "accepted" | "cancelled";

export interface DataConsentCopy {
  readonly badge: string;
  readonly heading: string;
  readonly lead: string;
  readonly initialLabel: string;
  readonly initialValue: string;
  readonly streamingLabel: string;
  readonly streamingValue: string;
  readonly recommendationLabel: string;
  readonly recommendationValue: string;
  readonly rememberLabel: string;
  readonly acceptBtn: string;
  readonly cancelBtn: string;
  readonly footnote: string;
  readonly cancelledHeading: string;
  readonly cancelledBody: string;
  readonly resumeBtn: string;
  readonly loadingEngineText: string;
  readonly loadErrorText: string;
}

const CONSENT_COPY: Readonly<Record<ConsentLocale, DataConsentCopy>> = {
  ja: {
    badge: "DATA TRANSFER NOTICE · 大容量通信のご確認",
    heading: "大容量のデータ通信が発生します",
    lead: "この 3D ドライブシミュレーターは、高精細 3D モデルと国土交通省 Project PLATEAU・国土地理院のオープンデータをリアルタイムに読み込みます。",
    initialLabel: "初回読み込み（3D エンジン・車両・都市モデル・テクスチャ）",
    initialValue: "約 30〜70 MB",
    streamingLabel: "走行中のリアルタイム配信（PLATEAU 3D 都市・道路・航空写真）",
    streamingValue: "走行エリアに応じて数十〜数百 MB",
    recommendationLabel: "推奨回線",
    recommendationValue: "Wi-Fi または通信量無制限の回線環境を推奨します",
    rememberLabel: "次回からこの確認を省略する（このブラウザに保存）",
    acceptBtn: "同意して起動する（ダウンロード開始）",
    cancelBtn: "キャンセル（通信しない）",
    footnote:
      "「同意して起動する」を押すまで、3D データや地図タイルのダウンロードは開始されません。",
    cancelledHeading: "読み込みを中止しました",
    cancelledBody:
      "3D アセットおよび外部地図データの通信は行われていません。Wi-Fi 環境に接続したあと、下のボタンからいつでも再開できます。",
    resumeBtn: "確認画面に戻る",
    loadingEngineText: "3D エンジン・物理シミュレーターを読み込み中...",
    loadErrorText: "読み込みに失敗しました。通信環境を確認のうえ再試行してください。",
  },
  en: {
    badge: "DATA TRANSFER NOTICE",
    heading: "Large Data Transfer Required",
    lead: "This 3D driving simulator downloads high-resolution 3D models and streams real-time open data from Project PLATEAU and GSI Japan.",
    initialLabel: "Initial load (3D engine, vehicles, city models & textures)",
    initialValue: "Approx. 30–70 MB",
    streamingLabel: "Live streaming while driving (PLATEAU 3D Tiles, roads & aerial imagery)",
    streamingValue: "Tens to hundreds of MB depending on area",
    recommendationLabel: "Recommended connection",
    recommendationValue: "Wi-Fi or an unmetered internet connection is recommended",
    rememberLabel: "Don't ask again on this browser",
    acceptBtn: "Agree & Start (Begin Download)",
    cancelBtn: "Cancel (Do Not Download)",
    footnote: "No 3D assets or external map tiles are downloaded until you choose to proceed.",
    cancelledHeading: "Startup Cancelled",
    cancelledBody:
      "No 3D assets or external map tiles were downloaded. You can return and start whenever you are on Wi-Fi.",
    resumeBtn: "Back to Confirmation",
    loadingEngineText: "Loading 3D engine & physics simulator...",
    loadErrorText: "Failed to load simulator modules. Please check your connection and retry.",
  },
  zh: {
    badge: "DATA TRANSFER NOTICE · 大流量通信确认",
    heading: "即将产生大容量数据通信",
    lead: "本 3D 驾驶模拟器需要下载高精度 3D 模型，并实时流式加载日本国土交通省 Project PLATEAU 与国土地理院的开放地图数据。",
    initialLabel: "首次加载（3D 引擎、车辆、城市模型与贴图）",
    initialValue: "约 30–70 MB",
    streamingLabel: "行驶中实时流式加载（PLATEAU 3D 城市、道路与航拍影像）",
    streamingValue: "视行驶区域而定，约数十至数百 MB",
    recommendationLabel: "推荐网络环境",
    recommendationValue: "建议在 Wi-Fi 或不限流量网络环境下使用",
    rememberLabel: "下次不再提示（保存在此浏览器中）",
    acceptBtn: "同意并启动（开始下载）",
    cancelBtn: "取消（不下载）",
    footnote: "在您点击「同意并启动」之前，不会下载任何 3D 模型或外部地图瓦片。",
    cancelledHeading: "已取消加载",
    cancelledBody:
      "未下载任何 3D 资源或外部地图数据。连接至 Wi-Fi 后，您可以随时点击下方按钮重新开始。",
    resumeBtn: "返回确认界面",
    loadingEngineText: "正在加载 3D 引擎与物理模拟器...",
    loadErrorText: "加载失败，请检查网络连接后重试。",
  },
};

function normalizeConsentLocaleTag(raw: string | null | undefined): ConsentLocale | null {
  const isEmpty = typeof raw !== "string" || raw.trim().length === 0;
  if (isEmpty) {
    return null;
  }
  const primary = raw.trim().toLowerCase().split(/[-_]/)[0] ?? "";
  const isJa = primary === "ja" || primary === "jp" || primary === "jpn";
  if (isJa) {
    return "ja";
  }
  const isEn = primary === "en" || primary === "eng";
  if (isEn) {
    return "en";
  }
  const isZh =
    primary === "zh" ||
    primary === "cmn" ||
    primary === "yue" ||
    primary === "cn" ||
    primary === "chs" ||
    primary === "cht";
  if (isZh) {
    return "zh";
  }
  return null;
}

/**
 * URL クエリ (`?lang=`) またはブラウザ言語設定から確認ダイアログの表示言語を解決する。
 */
export function resolveConsentLocale(options?: {
  search?: string;
  languages?: readonly string[];
  language?: string | null;
}): ConsentLocale {
  const search = options?.search ?? (typeof window !== "undefined" ? window.location.search : "");
  const hasSearch = search.trim().length > 0;
  if (hasSearch) {
    const normalizedSearch = search.startsWith("?") ? search : `?${search}`;
    const params = new URLSearchParams(normalizedSearch);
    const fromQuery = normalizeConsentLocaleTag(params.get("lang") ?? params.get("locale"));
    if (fromQuery !== null) {
      return fromQuery;
    }
  }

  const candidateLanguages: readonly string[] =
    options?.languages !== undefined
      ? options.languages
      : typeof navigator !== "undefined" && Array.isArray(navigator.languages)
        ? navigator.languages
        : [];
  for (const candidate of candidateLanguages) {
    const matched = normalizeConsentLocaleTag(candidate);
    if (matched !== null) {
      return matched;
    }
  }

  const primaryLanguage =
    options?.language !== undefined
      ? options.language
      : typeof navigator !== "undefined"
        ? navigator.language
        : null;
  return normalizeConsentLocaleTag(primaryLanguage) ?? "ja";
}

export function getDataConsentCopy(locale: ConsentLocale): DataConsentCopy {
  return CONSENT_COPY[locale];
}

export function hasStoredDataConsent(storage?: Pick<Storage, "getItem"> | null): boolean {
  const targetStorage =
    storage !== undefined ? storage : typeof window !== "undefined" ? safeGetLocalStorage() : null;
  if (!targetStorage) {
    return false;
  }
  try {
    return targetStorage.getItem(DATA_CONSENT_STORAGE_ID) === "accepted";
  } catch {
    return false;
  }
}

export function saveStoredDataConsent(
  remember: boolean,
  storage?: Pick<Storage, "setItem" | "removeItem"> | null,
): void {
  const targetStorage =
    storage !== undefined ? storage : typeof window !== "undefined" ? safeGetLocalStorage() : null;
  if (!targetStorage) {
    return;
  }
  try {
    if (remember) {
      targetStorage.setItem(DATA_CONSENT_STORAGE_ID, "accepted");
    } else {
      targetStorage.removeItem(DATA_CONSENT_STORAGE_ID);
    }
  } catch {
    // プライベートブラウジング等のストレージ制限時はセッション内同意として継続
  }
}

function safeGetLocalStorage(): Storage | null {
  try {
    return typeof window !== "undefined" ? window.localStorage : null;
  } catch {
    return null;
  }
}

function safeGetSessionStorage(): Storage | null {
  try {
    return typeof window !== "undefined" ? window.sessionStorage : null;
  } catch {
    return null;
  }
}

function isTruthyQueryFlag(raw: string | null): boolean {
  if (raw === null) {
    return false;
  }
  const normalized = raw.trim().toLowerCase();
  return normalized === "" || normalized === "1" || normalized === "true" || normalized === "on";
}

function isFalsyQueryFlag(raw: string | null): boolean {
  if (raw === null) {
    return false;
  }
  const normalized = raw.trim().toLowerCase();
  return (
    normalized === "0" || normalized === "false" || normalized === "off" || normalized === "no"
  );
}

/**
 * URL クエリに強制確認再表示フラグ (`?confirmData=1` / `?dataConfirm=1`) が含まれるか判定する。
 */
export function isForceConfirmDataQuery(search?: string): boolean {
  const rawSearch = search ?? (typeof window !== "undefined" ? window.location.search : "");
  const hasSearch = rawSearch.trim().length > 0;
  if (!hasSearch) {
    return false;
  }
  const normalizedSearch = rawSearch.startsWith("?") ? rawSearch : `?${rawSearch}`;
  const params = new URLSearchParams(normalizedSearch);
  return (
    isTruthyQueryFlag(params.get("confirmData")) || isTruthyQueryFlag(params.get("dataConfirm"))
  );
}

/**
 * 確認ページで同意した直後に 1 回限りの遷移ハンドオフトークンを sessionStorage へ保存する。
 */
export function markConsentHandoff(sessionStorage?: Pick<Storage, "setItem"> | null): boolean {
  const targetStorage =
    sessionStorage !== undefined
      ? sessionStorage
      : typeof window !== "undefined"
        ? safeGetSessionStorage()
        : null;
  if (!targetStorage) {
    return false;
  }
  try {
    targetStorage.setItem(DATA_CONSENT_HANDOFF_STORAGE_ID, "1");
    return true;
  } catch {
    return false;
  }
}

/**
 * 本体ページ（drive.html）起動時に 1 回限りの遷移ハンドオフトークンを消費する。
 */
export function consumeConsentHandoff(
  sessionStorage?: Pick<Storage, "getItem" | "removeItem"> | null,
): boolean {
  const targetStorage =
    sessionStorage !== undefined
      ? sessionStorage
      : typeof window !== "undefined"
        ? safeGetSessionStorage()
        : null;
  if (!targetStorage) {
    return false;
  }
  try {
    const token = targetStorage.getItem(DATA_CONSENT_HANDOFF_STORAGE_ID);
    const hasToken = token === "1";
    if (!hasToken) {
      return false;
    }
    targetStorage.removeItem(DATA_CONSENT_HANDOFF_STORAGE_ID);
    return true;
  } catch {
    return false;
  }
}

/**
 * シミュレーター本体ページ（drive.html）の読み込みを許可できるか判定する。
 */
export function hasDrivePageConsent(options?: {
  search?: string;
  localStorage?: Pick<Storage, "getItem"> | null;
  sessionStorage?: Pick<Storage, "getItem" | "removeItem"> | null;
}): boolean {
  const rawSearch =
    options?.search ?? (typeof window !== "undefined" ? window.location.search : "");
  const isForced = isForceConfirmDataQuery(rawSearch);
  if (isForced) {
    return false;
  }
  const hasPersistentConsent = hasStoredDataConsent(options?.localStorage);
  if (hasPersistentConsent) {
    return true;
  }
  const hasHandoff = consumeConsentHandoff(options?.sessionStorage);
  if (hasHandoff) {
    return true;
  }
  const hasSearch = rawSearch.trim().length > 0;
  if (!hasSearch) {
    return false;
  }
  const normalizedSearch = rawSearch.startsWith("?") ? rawSearch : `?${rawSearch}`;
  const params = new URLSearchParams(normalizedSearch);
  return isTruthyQueryFlag(params.get(DATA_CONSENT_FALLBACK_QUERY_KEY));
}

export interface ConsentLocationLike {
  pathname: string;
  search?: string;
  hash?: string;
}

/**
 * 確認ページ（index.html）または SPA サブルート（`/boost`, `/asset-manager` 等）から
 * シミュレーター本体ページ（`drive.html`）への遷移 URL を構築する。
 */
export function buildDrivePageUrl(
  locationLike: ConsentLocationLike,
  options?: {
    locale?: ConsentLocale;
    includeLocaleParam?: boolean;
    fallbackConsentParam?: boolean;
  },
): string {
  const rawPath = locationLike.pathname || "/";
  const normalizedPath = rawPath.startsWith("/") ? rawPath : `/${rawPath}`;
  const lowerPath = normalizedPath.toLowerCase();

  let hasBoostSegment = false;
  let hasAssetsSegment = false;
  let baseDir = normalizedPath;

  const stripSuffixPatterns: ReadonlyArray<{
    regex: RegExp;
    boost?: boolean;
    assets?: boolean;
  }> = [
    { regex: /\/boost\/assets(?:\/index\.html|\/)?$/i, boost: true, assets: true },
    { regex: /\/boost(?:\/index\.html|\/)?$/i, boost: true },
    { regex: /\/asset-manager(?:\/index\.html|\/)?$/i, assets: true },
    { regex: /\/assets(?:\/index\.html|\/)?$/i, assets: true },
    { regex: /\/index\.html$/i },
    { regex: /\/drive\.html$/i },
  ];

  for (const entry of stripSuffixPatterns) {
    if (entry.regex.test(lowerPath)) {
      baseDir = normalizedPath.replace(entry.regex, "");
      hasBoostSegment = Boolean(entry.boost);
      hasAssetsSegment = Boolean(entry.assets);
      break;
    }
  }

  if (!baseDir.endsWith("/")) {
    baseDir = `${baseDir}/`;
  }
  const drivePath = `${baseDir}drive.html`;

  const rawSearch = locationLike.search ?? "";
  const normalizedSearch = rawSearch.startsWith("?") ? rawSearch : rawSearch ? `?${rawSearch}` : "";
  const params = new URLSearchParams(normalizedSearch);

  // 無限リダイレクト防止のため強制再確認クエリは必ず除去する
  params.delete("confirmData");
  params.delete("dataConfirm");

  if (hasBoostSegment && !isFalsyQueryFlag(params.get("boost")) && !params.has("boost")) {
    params.set("boost", "1");
  }
  if (hasAssetsSegment && !isFalsyQueryFlag(params.get("assets")) && !params.has("assets")) {
    params.set("assets", "1");
  }
  if (options?.includeLocaleParam && options.locale) {
    params.set("lang", options.locale);
  }
  if (options?.fallbackConsentParam) {
    params.set(DATA_CONSENT_FALLBACK_QUERY_KEY, "1");
  } else {
    params.delete(DATA_CONSENT_FALLBACK_QUERY_KEY);
  }

  const nextSearch = params.toString();
  const hash = locationLike.hash ?? "";
  return `${drivePath}${nextSearch ? `?${nextSearch}` : ""}${hash}`;
}

/**
 * 未同意で `drive.html` に直接アクセスされた際に戻す確認専用ページ（`index.html`）URL を構築する。
 */
export function buildConsentGateUrl(locationLike: ConsentLocationLike): string {
  const rawPath = locationLike.pathname || "/";
  const normalizedPath = rawPath.startsWith("/") ? rawPath : `/${rawPath}`;
  let gatePath = normalizedPath.replace(/drive\.html$/i, "");
  if (!gatePath.endsWith("/")) {
    gatePath = `${gatePath}/`;
  }

  const rawSearch = locationLike.search ?? "";
  const normalizedSearch = rawSearch.startsWith("?") ? rawSearch : rawSearch ? `?${rawSearch}` : "";
  const params = new URLSearchParams(normalizedSearch);
  params.delete(DATA_CONSENT_FALLBACK_QUERY_KEY);

  const nextSearch = params.toString();
  const hash = locationLike.hash ?? "";
  return `${gatePath}${nextSearch ? `?${nextSearch}` : ""}${hash}`;
}

/**
 * 起動時に大容量データ通信の確認ダイアログを表示すべきかを判定する。
 * Why `?autostart=1` でも確認ダイアログを省略しないか:
 * 共有リンクを開いた初回ユーザーへ断りなく数十〜数百 MB の通信を開始させないため。
 * ユーザーが「次回から省略」を保存済みの場合のみ次回以降をスキップし、`?confirmData=1` で強制再表示できる。
 */
export function shouldShowDataConsentDialog(options?: {
  search?: string;
  storage?: Pick<Storage, "getItem"> | null;
}): boolean {
  const forceShow = isForceConfirmDataQuery(options?.search);
  if (forceShow) {
    return true;
  }
  return !hasStoredDataConsent(options?.storage);
}

export interface DataConsentOutcome {
  readonly decision: DataConsentDecision;
  readonly locale: ConsentLocale;
  readonly wasPrompted: boolean;
}

/**
 * 起動時の大容量データ通信確認ダイアログを表示し、ユーザーの同意を待つ。
 * キャンセル時は通信を行わずに待機画面を表示し、「確認画面に戻る」から再同意できる。
 */
export function requestStartupDataConsent(options?: {
  doc?: Document;
  search?: string;
  storage?: Storage | null;
}): Promise<DataConsentOutcome> {
  const doc = options?.doc ?? (typeof document !== "undefined" ? document : undefined);
  let activeLocale = resolveConsentLocale({ search: options?.search });

  const hasNoDocument = !doc;
  if (hasNoDocument) {
    return Promise.resolve({ decision: "accepted", locale: activeLocale, wasPrompted: false });
  }

  const overlay = doc.getElementById("data-consent-overlay");
  const shouldShow = shouldShowDataConsentDialog({
    search: options?.search,
    storage: options?.storage,
  });

  if (!overlay || !shouldShow) {
    overlay?.classList.add("is-hidden");
    overlay?.setAttribute("aria-hidden", "true");
    return Promise.resolve({ decision: "accepted", locale: activeLocale, wasPrompted: false });
  }

  const promptPane = doc.getElementById("data-consent-prompt-pane");
  const cancelledPane = doc.getElementById("data-consent-cancelled-pane");
  const acceptBtn = doc.getElementById("data-consent-accept-btn") as HTMLButtonElement | null;
  const cancelBtn = doc.getElementById("data-consent-cancel-btn") as HTMLButtonElement | null;
  const resumeBtn = doc.getElementById("data-consent-resume-btn") as HTMLButtonElement | null;
  const rememberCheckbox = doc.getElementById(
    "data-consent-remember-checkbox",
  ) as HTMLInputElement | null;
  const langButtons = overlay.querySelectorAll<HTMLButtonElement>("button[data-consent-lang]");

  const setTextById = (id: string, text: string): void => {
    const el = doc.getElementById(id);
    if (el) {
      el.textContent = text;
    }
  };

  const applyCopy = (locale: ConsentLocale): void => {
    activeLocale = locale;
    doc.documentElement.lang = locale;
    const copy = getDataConsentCopy(locale);
    setTextById("data-consent-badge", copy.badge);
    setTextById("data-consent-heading", copy.heading);
    setTextById("data-consent-lead", copy.lead);
    setTextById("data-consent-initial-label", copy.initialLabel);
    setTextById("data-consent-initial-value", copy.initialValue);
    setTextById("data-consent-streaming-label", copy.streamingLabel);
    setTextById("data-consent-streaming-value", copy.streamingValue);
    setTextById("data-consent-recommendation-label", copy.recommendationLabel);
    setTextById("data-consent-recommendation-value", copy.recommendationValue);
    setTextById("data-consent-remember-label", copy.rememberLabel);
    setTextById("data-consent-accept-btn", copy.acceptBtn);
    setTextById("data-consent-cancel-btn", copy.cancelBtn);
    setTextById("data-consent-footnote", copy.footnote);
    setTextById("data-consent-cancelled-heading", copy.cancelledHeading);
    setTextById("data-consent-cancelled-body", copy.cancelledBody);
    setTextById("data-consent-resume-btn", copy.resumeBtn);
    langButtons.forEach((btn) => {
      btn.classList.toggle("active", btn.dataset.consentLang === locale);
    });
  };

  const showPromptPane = (): void => {
    promptPane?.classList.remove("is-hidden");
    cancelledPane?.classList.add("is-hidden");
    acceptBtn?.focus();
  };

  const showCancelledPane = (): void => {
    promptPane?.classList.add("is-hidden");
    cancelledPane?.classList.remove("is-hidden");
    resumeBtn?.focus();
  };

  applyCopy(activeLocale);
  overlay.classList.remove("is-hidden");
  overlay.setAttribute("aria-hidden", "false");
  showPromptPane();

  return new Promise<DataConsentOutcome>((resolve) => {
    let settled = false;

    const cleanup = (): void => {
      acceptBtn?.removeEventListener("click", handleAccept);
      cancelBtn?.removeEventListener("click", handleCancel);
      resumeBtn?.removeEventListener("click", handleResume);
      doc.removeEventListener("keydown", handleKeyDown);
      langButtons.forEach((btn) => {
        btn.removeEventListener("click", handleLangClick);
      });
    };

    const handleLangClick = (event: Event): void => {
      const target = event.currentTarget as HTMLButtonElement | null;
      const nextLang = normalizeConsentLocaleTag(target?.dataset.consentLang);
      if (nextLang !== null) {
        applyCopy(nextLang);
      }
    };

    const handleAccept = (): void => {
      if (settled) {
        return;
      }
      settled = true;
      const shouldRemember = Boolean(rememberCheckbox?.checked);
      if (shouldRemember) {
        saveStoredDataConsent(true, options?.storage);
      }
      cleanup();
      overlay.classList.add("is-hidden");
      overlay.setAttribute("aria-hidden", "true");
      resolve({
        decision: "accepted",
        locale: activeLocale,
        wasPrompted: true,
      });
    };

    const handleCancel = (): void => {
      if (settled) {
        return;
      }
      showCancelledPane();
    };

    const handleResume = (): void => {
      if (settled) {
        return;
      }
      showPromptPane();
    };

    const handleKeyDown = (event: KeyboardEvent): void => {
      if (settled) {
        return;
      }
      const isEscape = event.key === "Escape";
      if (isEscape) {
        event.preventDefault();
        showCancelledPane();
      }
    };

    acceptBtn?.addEventListener("click", handleAccept);
    cancelBtn?.addEventListener("click", handleCancel);
    resumeBtn?.addEventListener("click", handleResume);
    doc.addEventListener("keydown", handleKeyDown);
    langButtons.forEach((btn) => {
      btn.addEventListener("click", handleLangClick);
    });
  });
}
