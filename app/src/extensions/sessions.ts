import type { ExtensionId } from "./types";
import { openDb, idbGet, idbPut, STORE_SESSIONS } from "./idb";
import { TABS } from "./tabs";
import type { UiTab } from "./tabs";

/* Firefox keeps 25 entries in the recently closed list. */
export const MAX_SESSION_RESULTS = 25;

const CLOSED_KEY = "closed";
const VALUES_PREFIX = "v:";
const MAX_KEYS_PER_CONTEXT = 256;

export interface SessionTab {
  id: number;
  index: number;
  windowId: number;
  url: string;
  title: string;
  pinned: boolean;
  sessionId: string;
}

export interface SessionWindow {
  id: number;
  sessionId: string;
  tabs: SessionTab[];
}

export interface ClosedSession {
  sessionId: string;
  kind: "tab" | "window";
  lastModified: number;
  tab?: SessionTab;
  window?: SessionWindow;
}

export type SessionChangeListener = (session?: ClosedSession) => void;

interface ExtValues {
  tabs: Record<string, Record<string, unknown>>;
  windows: Record<string, Record<string, unknown>>;
}

interface ExtState {
  values: ExtValues | null;
  loading: Promise<ExtValues> | null;
  listeners: Set<SessionChangeListener>;
}

function isPlainObject(v: unknown): v is Record<string, unknown> {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}

function finiteId(v: unknown): number | null {
  return typeof v === "number" && Number.isInteger(v) && v > 0 ? v : null;
}

function serializable(v: unknown): boolean {
  if (typeof v === "function") return false;
  try {
    const out = JSON.stringify(v, (_key, val) => {
      if (typeof val === "function") throw new Error("fn");
      return val;
    });
    return out !== undefined;
  } catch {
    return false;
  }
}

function cloneTab(t: SessionTab): SessionTab {
  return { ...t };
}

export class SessionRegistry {
  private closed: ClosedSession[] = [];
  private readonly global = new Set<SessionChangeListener>();
  private readonly exts = new Map<ExtensionId, ExtState>();
  private hydrated = false;
  private readonly inflight = new Set<Promise<void>>();
  private seq = 0;
  private wired = false;

  /* Recording starts at the first sessions-enabled boot. */
  wire(): void {
    if (this.wired) return;
    this.wired = true;
    TABS.setClosedSink((tab) => this.recordTab(tab));
    void this.hydrate();
  }

  private newSessionId(): string {
    return "zl-s" + Date.now().toString(36) + (++this.seq).toString(36);
  }

  private ext(id: ExtensionId): ExtState {
    let s = this.exts.get(id);
    if (!s) {
      s = { values: null, loading: null, listeners: new Set() };
      this.exts.set(id, s);
    }
    return s;
  }

  recordTab(tab: UiTab): void {
    if (typeof tab.url !== "string" || tab.url.length === 0) return;
    const sessionId = this.newSessionId();
    const entry: ClosedSession = {
      sessionId,
      kind: "tab",
      lastModified: Date.now(),
      tab: {
        id: tab.id,
        index: tab.index,
        windowId: tab.windowId ?? 1,
        url: tab.url,
        title: typeof tab.title === "string" ? tab.title : "",
        pinned: !!tab.pinned,
        sessionId,
      },
    };
    this.closed.unshift(entry);
    this.dropTabValues(tab.id);
    if (this.closed.length > MAX_SESSION_RESULTS) this.closed.length = MAX_SESSION_RESULTS;
    this.persist();
    this.fire(entry);
  }

  private capOf(filter: unknown): number {
    let want = MAX_SESSION_RESULTS;
    if (typeof filter === "number" && Number.isFinite(filter)) want = Math.floor(filter);
    else if (isPlainObject(filter) && typeof filter.maxResults === "number") {
      want = Math.floor(filter.maxResults as number);
    }
    if (!Number.isFinite(want) || want < 1) return MAX_SESSION_RESULTS;
    return Math.min(want, MAX_SESSION_RESULTS);
  }

  getRecentlyClosed(filter?: unknown): ClosedSession[] {
    const n = this.capOf(filter);
    return this.closed.slice(0, n).map((c) => ({ ...c, tab: c.tab ? cloneTab(c.tab) : undefined }));
  }

  private indexOf(sessionId: unknown): number {
    if (typeof sessionId !== "string") return -1;
    return this.closed.findIndex((c) => c.sessionId === sessionId);
  }

  async restore(sessionId?: unknown): Promise<ClosedSession> {
    if (this.closed.length === 0) {
      throw new Error("zeolite: no recently closed tab to restore");
    }
    const idx = sessionId === undefined ? 0 : this.indexOf(sessionId);
    if (idx < 0) throw new Error("zeolite: no such closed session: " + String(sessionId));
    const entry = this.closed[idx];
    if (entry.kind === "window" || !entry.tab) {
      throw new Error("zeolite: window sessions cannot be restored; the tab host has no window-create verb");
    }
    const opened = await TABS.create({ url: entry.tab.url, active: true });
    this.closed.splice(idx, 1);
    this.persist();
    this.fire();
    const sessionId2 = this.newSessionId();
    return {
      sessionId: sessionId2,
      kind: "tab",
      lastModified: Date.now(),
      tab: {
        ...cloneTab(entry.tab),
        id: opened.id,
        index: opened.index,
        windowId: opened.windowId ?? entry.tab.windowId,
        sessionId: sessionId2,
      },
    };
  }

  async forgetClosedTab(windowId: unknown, sessionId: unknown): Promise<void> {
    const idx = this.indexOf(sessionId);
    if (idx < 0) throw new Error("zeolite: no such closed tab: " + String(sessionId));
    const entry = this.closed[idx];
    if (entry.kind !== "tab") throw new Error("zeolite: that session is a window, not a tab");
    if (typeof windowId === "number" && entry.tab && (entry.tab.windowId ?? 1) !== windowId) {
      throw new Error("zeolite: no such closed tab in window " + String(windowId));
    }
    this.closed.splice(idx, 1);
    this.persist();
    this.fire();
  }

  async forgetClosedWindow(sessionId: unknown): Promise<void> {
    const idx = this.indexOf(sessionId);
    if (idx < 0 || this.closed[idx].kind !== "window") {
      throw new Error("zeolite: no such closed window: " + String(sessionId));
    }
    this.closed.splice(idx, 1);
    this.persist();
    this.fire();
  }

  onChanged(id: ExtensionId, l: SessionChangeListener): () => void {
    const s = this.ext(id);
    s.listeners.add(l);
    return () => {
      s.listeners.delete(l);
    };
  }

  private fire(entry?: ClosedSession): void {
    for (const l of [...this.global]) {
      try {
        l(entry);
      } catch {
      }
    }
    for (const s of this.exts.values()) {
      for (const l of [...s.listeners]) {
        try {
          l(entry);
        } catch {
        }
      }
    }
  }

  private async valuesOf(id: ExtensionId): Promise<ExtValues> {
    const s = this.ext(id);
    if (s.values) return s.values;
    if (s.loading) return s.loading;
    s.loading = (async () => {
      let v: ExtValues = { tabs: {}, windows: {} };
      try {
        const db = await openDb();
        const raw = await idbGet(db, STORE_SESSIONS, VALUES_PREFIX + id);
        if (isPlainObject(raw)) {
          v = {
            tabs: isPlainObject(raw.tabs) ? (raw.tabs as Record<string, Record<string, unknown>>) : {},
            windows: isPlainObject(raw.windows) ? (raw.windows as Record<string, Record<string, unknown>>) : {},
          };
        }
      } catch {
      }
      s.values = v;
      return v;
    })();
    return s.loading;
  }

  private persistValues(id: ExtensionId): void {
    const s = this.exts.get(id);
    if (!s || !s.values) return;
    const p = openDb()
      .then((db) => idbPut(db, STORE_SESSIONS, VALUES_PREFIX + id, s.values))
      .catch(() => undefined);
    this.inflight.add(p);
    void p.finally(() => {
      this.inflight.delete(p);
    });
  }

  private needTab(tabId: unknown): number {
    const id = finiteId(tabId);
    if (id === null) throw new Error("zeolite: sessions: tabId must be a positive integer");
    if (!TABS.get(id)) throw new Error("zeolite: sessions: no such tab: " + String(id));
    return id;
  }

  private needWindow(windowId: unknown): number {
    const id = finiteId(windowId);
    if (id === null) throw new Error("zeolite: sessions: windowId must be a positive integer");
    if (!TABS.list().some((t) => (t.windowId ?? 1) === id)) {
      throw new Error("zeolite: sessions: no such window: " + String(id));
    }
    return id;
  }

  private needKey(key: unknown): string {
    if (typeof key !== "string" || key.length === 0) {
      throw new Error("zeolite: sessions: key must be a non-empty string");
    }
    return key;
  }

  async getTabValue(id: ExtensionId, tabId: unknown, key: unknown): Promise<unknown> {
    const tab = this.needTab(tabId);
    const k = this.needKey(key);
    const v = await this.valuesOf(id);
    return v.tabs[String(tab)] ? v.tabs[String(tab)][k] : undefined;
  }

  async setTabValue(id: ExtensionId, tabId: unknown, key: unknown, value: unknown): Promise<void> {
    const tab = this.needTab(tabId);
    const k = this.needKey(key);
    if (!serializable(value)) throw new Error("zeolite: sessions.setTabValue: value is not JSON-serializable");
    const v = await this.valuesOf(id);
    const slot = v.tabs[String(tab)] ?? {};
    if (!(k in slot) && Object.keys(slot).length >= MAX_KEYS_PER_CONTEXT) {
      throw new Error("zeolite: sessions.setTabValue: too many keys on this tab");
    }
    slot[k] = value;
    v.tabs[String(tab)] = slot;
    this.persistValues(id);
  }

  async removeTabValue(id: ExtensionId, tabId: unknown, key: unknown): Promise<void> {
    const tab = this.needTab(tabId);
    const k = this.needKey(key);
    const v = await this.valuesOf(id);
    if (v.tabs[String(tab)]) {
      delete v.tabs[String(tab)][k];
      if (Object.keys(v.tabs[String(tab)]).length === 0) delete v.tabs[String(tab)];
      this.persistValues(id);
    }
  }

  async getWindowValue(id: ExtensionId, windowId: unknown, key: unknown): Promise<unknown> {
    const win = this.needWindow(windowId);
    const k = this.needKey(key);
    const v = await this.valuesOf(id);
    return v.windows[String(win)] ? v.windows[String(win)][k] : undefined;
  }

  async setWindowValue(id: ExtensionId, windowId: unknown, key: unknown, value: unknown): Promise<void> {
    const win = this.needWindow(windowId);
    const k = this.needKey(key);
    if (!serializable(value)) throw new Error("zeolite: sessions.setWindowValue: value is not JSON-serializable");
    const v = await this.valuesOf(id);
    const slot = v.windows[String(win)] ?? {};
    if (!(k in slot) && Object.keys(slot).length >= MAX_KEYS_PER_CONTEXT) {
      throw new Error("zeolite: sessions.setWindowValue: too many keys on this window");
    }
    slot[k] = value;
    v.windows[String(win)] = slot;
    this.persistValues(id);
  }

  async removeWindowValue(id: ExtensionId, windowId: unknown, key: unknown): Promise<void> {
    const win = this.needWindow(windowId);
    const k = this.needKey(key);
    const v = await this.valuesOf(id);
    if (v.windows[String(win)]) {
      delete v.windows[String(win)][k];
      if (Object.keys(v.windows[String(win)]).length === 0) delete v.windows[String(win)];
      this.persistValues(id);
    }
  }

  /* A closed tab takes its values with it. */
  dropTabValues(tabId: number): void {
    for (const [id, s] of this.exts) {
      if (!s.values || !s.values.tabs[String(tabId)]) continue;
      delete s.values.tabs[String(tabId)];
      this.persistValues(id);
    }
  }

  async hydrate(): Promise<void> {
    if (this.hydrated) return;
    this.hydrated = true;
    try {
      const db = await openDb();
      const raw = await idbGet(db, STORE_SESSIONS, CLOSED_KEY);
      if (Array.isArray(raw)) {
        for (const v of raw) {
          if (!isPlainObject(v) || typeof v.sessionId !== "string" || typeof v.lastModified !== "number") continue;
          if (v.kind !== "tab" && v.kind !== "window") continue;
          this.closed.push(v as unknown as ClosedSession);
        }
        this.closed = this.closed.slice(0, MAX_SESSION_RESULTS);
      }
    } catch {
    }
  }

  private persist(): void {
    if (!this.hydrated) return;
    const p = openDb()
      .then((db) => idbPut(db, STORE_SESSIONS, CLOSED_KEY, this.closed))
      .catch(() => undefined);
    this.inflight.add(p);
    void p.finally(() => {
      this.inflight.delete(p);
    });
  }

  async flushForTests(): Promise<void> {
    while (this.inflight.size > 0) await Promise.all([...this.inflight]);
  }

  async clearForTests(): Promise<void> {
    try {
      const db = await openDb();
      await new Promise<void>((resolve) => {
        const tx = db.transaction(STORE_SESSIONS, "readwrite");
        tx.objectStore(STORE_SESSIONS).clear();
        tx.oncomplete = () => resolve();
        tx.onerror = () => resolve();
        tx.onabort = () => resolve();
      });
    } catch {
    }
  }

  resetForTests(): void {
    this.closed = [];
    this.global.clear();
    this.exts.clear();
    this.hydrated = false;
    this.wired = false;
    this.seq = 0;
    TABS.setClosedSink(null);
  }
}

export const SESSIONS = new SessionRegistry();
