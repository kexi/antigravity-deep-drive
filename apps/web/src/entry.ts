import { getDataConsentCopy, requestStartupDataConsent } from "./core/dataConsentGate";

/**
 * 超軽量エントリポイント。
 * 1. 大容量データ通信の確認ダイアログでユーザー同意を取得する（未同意時は一切の 3D/WASM/地図通信を発生させない）。
 * 2. 同意後に初めて `./main`（Three.js / Rapier WASM / PLATEAU 3D Tiles / GSI タイル等）を動的 import して起動する。
 */
async function startEntry(): Promise<void> {
  if (typeof document === "undefined") {
    return;
  }

  const outcome = await requestStartupDataConsent();
  const isAccepted = outcome.decision === "accepted";
  if (!isAccepted) {
    return;
  }

  const titleScreenOverlay = document.getElementById("title-screen-overlay");
  const loadingStatusText = document.getElementById("loading-status-text");
  const loadingPercentText = document.getElementById("loading-percent-text");
  const loadingProgressFill = document.getElementById("loading-progress-fill");
  const loadingRetryBtn = document.getElementById("loading-retry-btn") as HTMLButtonElement | null;

  const copy = getDataConsentCopy(outcome.locale);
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
    await bootstrapApp({ initialLocaleOverride: outcome.locale });
  } catch (err) {
    console.error("[entry] Failed to load simulator runtime:", err);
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

void startEntry();
