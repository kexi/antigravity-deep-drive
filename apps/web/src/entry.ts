import {
  buildDrivePageUrl,
  hasStoredDataConsent,
  markConsentHandoff,
  requestStartupDataConsent,
} from "./core/dataConsentGate";

/**
 * 確認専用ページ（index.html）の超軽量エントリポイント。
 * Why `main.ts` を動的 import すらしないか:
 * ビルドグラフから Three.js / Rapier WASM / React / 3D シミュレーター本体を物理的に切り離し、
 * 初回アクセス時は大容量通信の確認画面を最速・最小バイトで一番最初に表示するため。
 */
async function startConsentGatePage(): Promise<void> {
  if (typeof document === "undefined") {
    return;
  }

  const outcome = await requestStartupDataConsent();
  const isAccepted = outcome.decision === "accepted";
  if (!isAccepted) {
    return;
  }

  const hasSavedHandoff = markConsentHandoff();
  const hasPersistentConsent = hasStoredDataConsent();
  const driveUrl = buildDrivePageUrl(window.location, {
    locale: outcome.locale,
    includeLocaleParam: outcome.wasPrompted,
    fallbackConsentParam: !hasSavedHandoff && !hasPersistentConsent,
  });
  window.location.replace(driveUrl);
}

void startConsentGatePage();
