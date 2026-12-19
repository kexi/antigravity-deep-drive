import {
  buildConsentGateUrl,
  DATA_CONSENT_FALLBACK_QUERY_KEY,
  getDataConsentCopy,
  hasDrivePageConsent,
  resolveConsentLocale,
} from "./core/dataConsentGate";

/**
 * シミュレーター本体ページ（drive.html）の軽量ブートストラップ。
 * 未同意状態での直接アクセス時は本体モジュールを一切ダウンロードせず、
 * 確認専用ページ（index.html）へ即座にリダイレクトする。
 */
async function startDriveAppPage(): Promise<void> {
  if (typeof document === "undefined") {
    return;
  }

  const hasConsent = hasDrivePageConsent();
  if (!hasConsent) {
    const gateUrl = buildConsentGateUrl(window.location);
    window.location.replace(gateUrl);
    return;
  }

  // ストレージ遮断環境向けフォールバッククエリが付いている場合はアドレスバーから即除去する
  const currentParams = new URLSearchParams(window.location.search);
  const hasFallbackParam = currentParams.has(DATA_CONSENT_FALLBACK_QUERY_KEY);
  if (hasFallbackParam && typeof window.history?.replaceState === "function") {
    currentParams.delete(DATA_CONSENT_FALLBACK_QUERY_KEY);
    const nextSearch = currentParams.toString();
    const cleanedUrl = `${window.location.pathname}${nextSearch ? `?${nextSearch}` : ""}${window.location.hash}`;
    window.history.replaceState(null, "", cleanedUrl);
  }

  const resolvedLocale = resolveConsentLocale();
  const copy = getDataConsentCopy(resolvedLocale);
  const titleScreenOverlay = document.getElementById("title-screen-overlay");
  const loadingStatusText = document.getElementById("loading-status-text");
  const loadingPercentText = document.getElementById("loading-percent-text");
  const loadingProgressFill = document.getElementById("loading-progress-fill");
  const loadingRetryBtn = document.getElementById("loading-retry-btn") as HTMLButtonElement | null;

  titleScreenOverlay?.classList.remove("is-hidden");
  titleScreenOverlay?.setAttribute("aria-hidden", "false");
  if (loadingStatusText) {
    loadingStatusText.textContent = copy.loadingEngineText;
  }
  if (loadingPercentText) {
    loadingPercentText.textContent = "5%";
  }
  if (loadingProgressFill) {
    loadingProgressFill.style.width = "5%";
  }

  try {
    const { bootstrapApp } = await import("./main");
    await bootstrapApp({ initialLocaleOverride: resolvedLocale });
  } catch (err) {
    console.error("[driveEntry] Failed to load simulator runtime:", err);
    if (loadingStatusText) {
      loadingStatusText.textContent = copy.loadErrorText;
    }
    if (loadingRetryBtn) {
      loadingRetryBtn.classList.add("is-visible");
      loadingRetryBtn.onclick = () => {
        window.location.reload();
      };
    }
  }
}

void startDriveAppPage();
