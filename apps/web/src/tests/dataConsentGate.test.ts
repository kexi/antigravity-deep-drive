import { describe, expect, it } from "vitest";
import indexHtml from "../../index.html?raw";
import driveHtml from "../../drive.html?raw";
import entrySource from "../entry.ts?raw";
import driveEntrySource from "../driveEntry.ts?raw";
import gateSource from "../core/dataConsentGate.ts?raw";
import {
  buildConsentGateUrl,
  buildDrivePageUrl,
  consumeConsentHandoff,
  DATA_CONSENT_HANDOFF_STORAGE_ID,
  DATA_CONSENT_STORAGE_ID,
  getDataConsentCopy,
  hasDrivePageConsent,
  hasStoredDataConsent,
  markConsentHandoff,
  requestStartupDataConsent,
  resolveConsentLocale,
  saveStoredDataConsent,
  shouldShowDataConsentDialog,
  type ConsentLocale,
} from "../core/dataConsentGate";

function createMemoryStorage(): Storage {
  const map = new Map<string, string>();
  return {
    get length() {
      return map.size;
    },
    clear() {
      map.clear();
    },
    getItem(key: string) {
      return map.has(key) ? (map.get(key) ?? null) : null;
    },
    key(index: number) {
      return Array.from(map.keys())[index] ?? null;
    },
    removeItem(key: string) {
      map.delete(key);
    },
    setItem(key: string, value: string) {
      map.set(key, String(value));
    },
  };
}

class MockElement {
  public textContent = "";
  public checked = false;
  public focused = false;
  public readonly dataset: Record<string, string> = {};
  private readonly classes = new Set<string>();
  private readonly attrs = new Map<string, string>();
  private readonly listeners = new Map<string, Set<(ev: Event) => void>>();

  constructor(initialClasses: readonly string[] = [], dataset: Record<string, string> = {}) {
    for (const c of initialClasses) {
      this.classes.add(c);
    }
    Object.assign(this.dataset, dataset);
  }

  public readonly classList = {
    add: (...names: string[]) => {
      for (const n of names) {
        this.classes.add(n);
      }
    },
    remove: (...names: string[]) => {
      for (const n of names) {
        this.classes.delete(n);
      }
    },
    toggle: (name: string, force?: boolean) => {
      const next = force !== undefined ? force : !this.classes.has(name);
      if (next) {
        this.classes.add(name);
      } else {
        this.classes.delete(name);
      }
      return next;
    },
    contains: (name: string) => this.classes.has(name),
  };

  public setAttribute(name: string, value: string): void {
    this.attrs.set(name, value);
  }

  public getAttribute(name: string): string | null {
    return this.attrs.get(name) ?? null;
  }

  public addEventListener(type: string, listener: (ev: Event) => void): void {
    const set = this.listeners.get(type) ?? new Set();
    set.add(listener);
    this.listeners.set(type, set);
  }

  public removeEventListener(type: string, listener: (ev: Event) => void): void {
    this.listeners.get(type)?.delete(listener);
  }

  public click(): void {
    const ev = { currentTarget: this, preventDefault: () => {} } as unknown as Event;
    for (const fn of this.listeners.get("click") ?? []) {
      fn(ev);
    }
  }

  public focus(): void {
    this.focused = true;
  }
}

describe("Startup Data Consent Gate - 起動前大容量データ通信確認ダイアログ", () => {
  it("resolveConsentLocale が URL クエリ・ブラウザ優先言語・既定 ja を正しく解決することを保証する", () => {
    expect(resolveConsentLocale({ search: "?lang=en", languages: ["ja-JP"] })).toBe("en");
    expect(resolveConsentLocale({ search: "?locale=zh-CN", languages: ["en-US"] })).toBe("zh");
    expect(resolveConsentLocale({ search: "", languages: ["fr-FR", "en-GB"] })).toBe("en");
    expect(resolveConsentLocale({ search: "", languages: [], language: "zh-TW" })).toBe("zh");
    expect(resolveConsentLocale({ search: "", languages: [], language: "de-DE" })).toBe("ja");
  });

  it("shouldShowDataConsentDialog が未同意時（?autostart=1 含む）に必ず確認を要求し、保存済み同意および ?confirmData=1 を正しく扱うことを保証する", () => {
    const storage = createMemoryStorage();
    expect(hasStoredDataConsent(storage)).toBe(false);
    expect(shouldShowDataConsentDialog({ search: "", storage })).toBe(true);
    expect(shouldShowDataConsentDialog({ search: "?area=enoshima&autostart=1", storage })).toBe(
      true,
    );

    saveStoredDataConsent(true, storage);
    expect(storage.getItem(DATA_CONSENT_STORAGE_ID)).toBe("accepted");
    expect(hasStoredDataConsent(storage)).toBe(true);
    expect(shouldShowDataConsentDialog({ search: "", storage })).toBe(false);
    expect(shouldShowDataConsentDialog({ search: "?confirmData=1", storage })).toBe(true);
    expect(shouldShowDataConsentDialog({ search: "?dataConfirm=true", storage })).toBe(true);

    saveStoredDataConsent(false, storage);
    expect(hasStoredDataConsent(storage)).toBe(false);
    expect(shouldShowDataConsentDialog({ search: "", storage })).toBe(true);
  });

  it("全3言語（ja/en/zh）の確認ダイアログ文言が欠落なく定義されていることを保証する", () => {
    const locales: readonly ConsentLocale[] = ["ja", "en", "zh"];
    for (const locale of locales) {
      const copy = getDataConsentCopy(locale);
      expect(copy.heading.length).toBeGreaterThan(0);
      expect(copy.lead.length).toBeGreaterThan(0);
      expect(copy.initialValue).toContain("MB");
      expect(copy.streamingValue).toContain("MB");
      expect(copy.recommendationValue).toContain("Wi-Fi");
      expect(copy.acceptBtn.length).toBeGreaterThan(0);
      expect(copy.cancelBtn.length).toBeGreaterThan(0);
      expect(copy.resumeBtn.length).toBeGreaterThan(0);
    }
  });

  it("requestStartupDataConsent がキャンセル待機・確認復帰・言語切替・記憶付き同意を正しく制御することを保証する", async () => {
    const storage = createMemoryStorage();
    const elements = new Map<string, MockElement>();
    const ids = [
      "data-consent-overlay",
      "data-consent-prompt-pane",
      "data-consent-cancelled-pane",
      "data-consent-accept-btn",
      "data-consent-cancel-btn",
      "data-consent-resume-btn",
      "data-consent-remember-checkbox",
      "data-consent-badge",
      "data-consent-heading",
      "data-consent-lead",
      "data-consent-initial-label",
      "data-consent-initial-value",
      "data-consent-streaming-label",
      "data-consent-streaming-value",
      "data-consent-recommendation-label",
      "data-consent-recommendation-value",
      "data-consent-remember-label",
      "data-consent-footnote",
      "data-consent-cancelled-heading",
      "data-consent-cancelled-body",
    ];
    for (const id of ids) {
      elements.set(id, new MockElement(id === "data-consent-cancelled-pane" ? ["is-hidden"] : []));
    }
    const langJa = new MockElement(["active"], { consentLang: "ja" });
    const langEn = new MockElement([], { consentLang: "en" });
    const overlay = elements.get("data-consent-overlay")! as MockElement & {
      querySelectorAll?: () => MockElement[];
    };
    overlay.querySelectorAll = () => [langJa, langEn];

    const docListeners = new Map<string, Set<(ev: Event) => void>>();
    const mockDoc = {
      documentElement: { lang: "ja" },
      getElementById: (id: string) => elements.get(id) ?? null,
      addEventListener: (type: string, fn: (ev: Event) => void) => {
        const set = docListeners.get(type) ?? new Set();
        set.add(fn);
        docListeners.set(type, set);
      },
      removeEventListener: (type: string, fn: (ev: Event) => void) => {
        docListeners.get(type)?.delete(fn);
      },
    } as unknown as Document;

    let resolved = false;
    const promise = requestStartupDataConsent({ doc: mockDoc, search: "", storage }).then((res) => {
      resolved = true;
      return res;
    });

    // キャンセル時は待機画面へ切り替わり、起動 promise は解決されない（通信しない）
    elements.get("data-consent-cancel-btn")!.click();
    expect(elements.get("data-consent-prompt-pane")!.classList.contains("is-hidden")).toBe(true);
    expect(elements.get("data-consent-cancelled-pane")!.classList.contains("is-hidden")).toBe(
      false,
    );
    expect(resolved).toBe(false);

    // 確認画面へ復帰し、英語へ切り替えてからチェック付きで同意
    elements.get("data-consent-resume-btn")!.click();
    expect(elements.get("data-consent-prompt-pane")!.classList.contains("is-hidden")).toBe(false);
    langEn.click();
    expect(elements.get("data-consent-heading")!.textContent).toBe(
      getDataConsentCopy("en").heading,
    );
    elements.get("data-consent-remember-checkbox")!.checked = true;
    elements.get("data-consent-accept-btn")!.click();

    const outcome = await promise;
    expect(outcome).toEqual({ decision: "accepted", locale: "en", wasPrompted: true });
    expect(hasStoredDataConsent(storage)).toBe(true);
    expect(elements.get("data-consent-overlay")!.classList.contains("is-hidden")).toBe(true);

    // 保存済み同意がある次回起動時は確認を省略して即時 accepted
    const secondOutcome = await requestStartupDataConsent({ doc: mockDoc, search: "", storage });
    expect(secondOutcome.decision).toBe("accepted");
    expect(secondOutcome.wasPrompted).toBe(false);
  });

  it("確認専用ページ (index.html / entry.ts) と本体ページ (drive.html / driveEntry.ts) が物理分離され、同意前に本体通信が発生しないことを保証する", () => {
    // 確認専用ページはダイアログ・軽量CSS・entry.ts のみを含む
    expect(indexHtml).toContain('id="data-consent-overlay"');
    expect(indexHtml).toContain('id="data-consent-accept-btn"');
    expect(indexHtml).toContain('id="data-consent-cancel-btn"');
    expect(indexHtml).toContain('id="data-consent-remember-checkbox"');
    expect(indexHtml).toContain('href="/src/styles/consent.css"');
    expect(indexHtml).toContain('src="/src/entry.ts"');
    expect(indexHtml).not.toContain('id="webgl-canvas"');
    expect(indexHtml).not.toContain('id="ui-overlay"');
    expect(indexHtml).not.toContain('id="title-screen-overlay"');
    expect(indexHtml).not.toContain('id="share-location-modal"');
    expect(indexHtml).not.toContain("/src/styles/main.css");
    expect(indexHtml).not.toContain('src="/src/main.ts"');

    // 本体ページは確認ダイアログを含まず、driveEntry.ts から起動する
    expect(driveHtml).toContain('id="webgl-canvas"');
    expect(driveHtml).toContain('id="title-screen-overlay"');
    expect(driveHtml).toContain('id="share-location-modal"');
    expect(driveHtml).toContain('src="/src/driveEntry.ts"');
    expect(driveHtml).not.toContain('id="data-consent-overlay"');
    expect(driveHtml).not.toContain('src="/src/main.ts"');

    // entry.ts は main.ts を static でも dynamic でも一切 import せず drive.html へ遷移する
    expect(entrySource).toContain("markConsentHandoff");
    expect(entrySource).toContain("buildDrivePageUrl");
    expect(entrySource).not.toContain("./main");
    expect(entrySource).not.toMatch(/^\s*import\s+.*from\s+["'](three|@dimforge|react|zod)/m);

    // driveEntry.ts は同意ガード通過後のみ動的 import("./main") を呼ぶ
    expect(driveEntrySource).toContain("hasDrivePageConsent");
    expect(driveEntrySource).toContain("buildConsentGateUrl");
    expect(driveEntrySource).toContain('await import("./main")');
    expect(driveEntrySource).not.toMatch(
      /^\s*import\s+.*from\s+["'](\.\/main|three|@dimforge|react|zod)/m,
    );
    expect(gateSource).not.toMatch(/^\s*import\s+.*from\s+["'](three|@dimforge|react|zod)/m);
  });

  it("MPA 遷移 URL 生成 (buildDrivePageUrl / buildConsentGateUrl) と 1 回限りハンドオフ判定がサブパス・SPAルート込みで正しく動作することを保証する", () => {
    expect(
      buildDrivePageUrl(
        {
          pathname: "/",
          search: "?area=shibuya&autostart=1&lat=35.65755&lon=139.70362&heading=313&confirmData=1",
          hash: "#top",
        },
        { locale: "en", includeLocaleParam: true },
      ),
    ).toBe(
      "/drive.html?area=shibuya&autostart=1&lat=35.65755&lon=139.70362&heading=313&lang=en#top",
    );

    expect(
      buildDrivePageUrl(
        { pathname: "/antigravity-deep-drive/", search: "?area=tokyo" },
        { fallbackConsentParam: true },
      ),
    ).toBe("/antigravity-deep-drive/drive.html?area=tokyo&_consent=1");

    expect(buildDrivePageUrl({ pathname: "/boost", search: "?area=enoshima" })).toBe(
      "/drive.html?area=enoshima&boost=1",
    );
    expect(buildDrivePageUrl({ pathname: "/boost/assets", search: "" })).toBe(
      "/drive.html?boost=1&assets=1",
    );
    expect(buildDrivePageUrl({ pathname: "/antigravity-deep-drive/asset-manager/" })).toBe(
      "/antigravity-deep-drive/drive.html?assets=1",
    );

    expect(
      buildConsentGateUrl({
        pathname: "/drive.html",
        search: "?area=tokyo&autostart=1&_consent=1",
        hash: "#hud",
      }),
    ).toBe("/?area=tokyo&autostart=1#hud");
    expect(
      buildConsentGateUrl({
        pathname: "/antigravity-deep-drive/drive.html",
        search: "?area=shibuya",
      }),
    ).toBe("/antigravity-deep-drive/?area=shibuya");

    const local = createMemoryStorage();
    const session = createMemoryStorage();
    expect(hasDrivePageConsent({ search: "", localStorage: local, sessionStorage: session })).toBe(
      false,
    );
    expect(markConsentHandoff(session)).toBe(true);
    expect(session.getItem(DATA_CONSENT_HANDOFF_STORAGE_ID)).toBe("1");
    expect(hasDrivePageConsent({ search: "", localStorage: local, sessionStorage: session })).toBe(
      true,
    );
    // ハンドオフは 1 回消費されると無効になる
    expect(consumeConsentHandoff(session)).toBe(false);
    expect(hasDrivePageConsent({ search: "", localStorage: local, sessionStorage: session })).toBe(
      false,
    );
    // 永続同意があれば許可されるが ?confirmData=1 指定時は強制で確認ページへ戻す
    saveStoredDataConsent(true, local);
    expect(hasDrivePageConsent({ search: "", localStorage: local, sessionStorage: session })).toBe(
      true,
    );
    expect(
      hasDrivePageConsent({
        search: "?confirmData=1",
        localStorage: local,
        sessionStorage: session,
      }),
    ).toBe(false);
    // ストレージ遮断環境向けフォールバッククエリ
    saveStoredDataConsent(false, local);
    expect(
      hasDrivePageConsent({
        search: "?_consent=1",
        localStorage: local,
        sessionStorage: session,
      }),
    ).toBe(true);
  });
});
