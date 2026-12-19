import { describe, expect, it } from "vitest";
import indexHtml from "../../index.html?raw";
import entrySource from "../entry.ts?raw";
import gateSource from "../core/dataConsentGate.ts?raw";
import {
  DATA_CONSENT_STORAGE_ID,
  getDataConsentCopy,
  hasStoredDataConsent,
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

  it("index.html と軽量エントリ (entry.ts / dataConsentGate.ts) が同意前に 3D・物理・地図モジュールを static import しないことを保証する", () => {
    expect(indexHtml).toContain('id="data-consent-overlay"');
    expect(indexHtml).toContain('id="data-consent-accept-btn"');
    expect(indexHtml).toContain('id="data-consent-cancel-btn"');
    expect(indexHtml).toContain('id="data-consent-remember-checkbox"');
    expect(indexHtml).toContain('id="title-screen-overlay"');
    expect(indexHtml).toContain('class="interactive is-hidden"');
    expect(indexHtml).toContain('src="/src/entry.ts"');
    expect(indexHtml).not.toContain('src="/src/main.ts"');

    // entry.ts は動的 import("./main") のみを使い、重い依存を static import しない
    expect(entrySource).toContain('await import("./main")');
    expect(entrySource).not.toMatch(
      /^\s*import\s+.*from\s+["'](\.\/main|three|@dimforge|react|zod)/m,
    );
    expect(gateSource).not.toMatch(/^\s*import\s+.*from\s+["'](three|@dimforge|react|zod)/m);
  });
});
