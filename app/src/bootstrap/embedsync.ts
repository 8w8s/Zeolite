import { controlQuery } from "./controlquery";
import { wallFromPlayer, wallFromText, type Wall } from "../wall";
import { onVlocChange, setVlocSiteOrigin } from "./vloc";
import { NativeURL } from "./anchorshim";

type Popup = { href: string; fallback: () => void; top?: boolean; pid: string; name: string; dead?: boolean };
const popups = new WeakMap<object, (p: Popup) => void>();

const facadeRouted = new WeakSet<object>();
const shut = new WeakSet<object>();
const byPid = new Map<string, object>();
const pidOf = new WeakMap<object, string>();
const pendingByPid = new Map<string, Popup>();
const lastOpen = new WeakMap<object, { pid: string; name: string }>();
const ops = new WeakMap<object, (op: string, pid: string, name: string, data?: Record<string, unknown>) => void>();
let pidSeq = 0;
/* Native postMessage parses targetOrigin and passes the parse result along: a
   value with a path travels as its origin, an origin-less one serializes to
   "null" (which no document matches), and only an unparseable value throws.
   The host compares shipped origins, so normalize here and never forward raw
   input that a path or a userinfo section could skew. */
function targetOriginOf(t: unknown): string {
  if (typeof t !== "string") return "*";
  if (t === "*" || t === "/") return "*";
  let origin: string | null;
  try {
    origin = new NativeURL(t).origin;
  } catch {
    origin = null;
  }
  if (origin === null) {
    const DE = (globalThis as Record<string, unknown>).DOMException;
    if (typeof DE === "function")
      throw new (DE as new (m: string, n: string) => Error)("Invalid targetOrigin '" + t + "'", "SyntaxError");
    throw new Error("Invalid targetOrigin '" + t + "'");
  }
  return origin;
}
/* A soft navigation through the Navigation API ("navigation.navigate" plus a
   "navigate" event the page intercepts) rewrites the document URL without
   touching pushState and without firing popstate, so vloc never saw it.
   YouTube's own search box is exactly that shape: the pane rendered the
   results while the address bar still showed the pre-search URL (#866). Map
   the committed entry back onto the embedder's site URL instead. Engine routes
   stay with vloc, which owns their virtual decoding. */
/* A site that replaces its own URL (location.replace, a soft replace then a
   reload) leaves no trace in the URL itself, so a fresh document cannot tell a
   replace from a push. The document that replaces writes a short-lived marker
   and the next document spends it on its first emit, which is what keeps the
   shell's history stack honest (#866). */
const NAVREPL_KEY = "zl:navreplace";
const NAVREPL_TTL = 15_000;

export function takeNavReplace(w: Record<string, unknown>): boolean {
  try {
    const ss = w.sessionStorage as Storage | undefined;
    if (!ss) return false;
    const raw = ss.getItem(NAVREPL_KEY);
    if (raw === null) return false;
    ss.removeItem(NAVREPL_KEY);
    const at = Number(raw);
    return Number.isFinite(at) && Math.abs(Date.now() - at) < NAVREPL_TTL;
  } catch {
    return false;
  }
}

export function markNavReplace(w: Record<string, unknown>, on: boolean): void {
  try {
    const ss = w.sessionStorage as Storage | undefined;
    if (!ss) return;
    if (on) ss.setItem(NAVREPL_KEY, String(Date.now()));
    else ss.removeItem(NAVREPL_KEY);
  } catch {  }
}

export function softNavUrl(entryUrl: string, base: string, nativeOrigin: string): string | null {
  if (entryUrl === "" || base === "" || nativeOrigin === "") return null;
  let u: URL;
  try {
    u = new NativeURL(entryUrl);
  } catch {
    return null;
  }
  if (u.origin !== nativeOrigin) return null;
  if (u.pathname.startsWith("/__zl_") || u.searchParams.has("zlNavh")) return null;
  return base + u.pathname + u.search + u.hash;
}

/* A watch page's rail is drawn from the document's own data, but after a soft
   navigation it comes from the client's nav payload instead. Under a walled
   (bot check) session YouTube's client leaves that column empty: the pane lands
   on a watch page with a gutted #secondary, no recommendations and no mix
   panel, while a plain document load of the same url draws the whole rail
   again. Watch the rail after every watch nav and redo that navigation as a
   document load when it stays starved (#867).

   The bookkeeping is keyed by video id instead of the whole url, and it is
   released the moment the rail draws, because the first cut keyed on the exact
   url and never released it: one good load of that url (a plain F5, or the
   engine's own reload) disarmed the fix for that url for the rest of the tab,
   so a refused or unlucky reload could never be retried. */
const RAILFIX_KEY = "zl:railfix";
const RAIL_ITEMS = "#secondary :is(yt-lockup-view-model,ytd-compact-video-renderer,ytd-playlist-panel-video-renderer)";
const RAIL_FIRST_MS = 6_000;
const RAIL_POLL_MS = 2_000;
const RAIL_DEADLINE_MS = 16_000;
const RAIL_MAX_TRIES = 2;
const RAIL_EPISODE_MS = 120_000;

type RailDoc = {
  querySelector?: (sel: string) => unknown;
  querySelectorAll?: (sel: string) => ArrayLike<unknown>;
};

export type RailShape = { flexy: boolean; secondary: boolean; items: number; visible: number; height: number };

/* What the secondary column looks like right now. It counts the rail items AND
   how many of them take up space, because a column that holds lockups at zero
   height reads as drawn to a bare count while the operator sees an empty rail.
   Every rail decision rides this shape into the engine diagnostics, so one
   export says why the watch acted or stood down (#871). */
export function railShape(doc: RailDoc | undefined | null): RailShape {
  const shape: RailShape = { flexy: false, secondary: false, items: 0, visible: 0, height: 0 };
  try {
    if (!doc?.querySelector) return shape;
    shape.flexy = !!doc.querySelector("ytd-watch-flexy");
    const column = doc.querySelector("#secondary") as { getBoundingClientRect?: () => { height?: unknown } } | null | undefined;
    shape.secondary = !!column;
    if (column && typeof column.getBoundingClientRect === "function") {
      const rect = column.getBoundingClientRect();
      if (typeof rect.height === "number" && Number.isFinite(rect.height)) shape.height = Math.round(rect.height);
    }
    const all = doc.querySelectorAll?.(RAIL_ITEMS);
    shape.items = all ? all.length : 0;
    if (!all || shape.items === 0) return shape;
    let measured = 0;
    let visible = 0;
    for (let i = 0; i < shape.items; i++) {
      const el = all[i] as { getBoundingClientRect?: () => { height?: unknown } } | undefined;
      const rect = el && typeof el.getBoundingClientRect === "function" ? el.getBoundingClientRect() : null;
      if (!rect) continue;
      measured++;
      if (typeof rect.height === "number" && rect.height > 0) visible++;
    }
    /* A document without layout (a fixture, a detached document) cannot
       measure, so there a present item counts as visible. */
    shape.visible = measured === 0 ? shape.items : visible;
    return shape;
  } catch {
    return shape;
  }
}

export function railStarved(doc: RailDoc | undefined | null): boolean {
  const shape = railShape(doc);
  return shape.flexy && shape.visible === 0;
}

export type RailTries = { k: string; n: number; t: number };

/* "" for anything that is not a watch page, otherwise the video id as a key.
   YouTube rewrites its own query string (list, index, pp, t) and the exact-url
   key used to abort the fix the moment one of those landed. */
export function railWatchKey(url: string, Ctor: typeof URL = URL): string {
  try {
    const u = new Ctor(url);
    if (u.pathname !== "/watch") return "";
    const v = u.searchParams.get("v") ?? "";
    return v ? "/watch?v=" + v : "";
  } catch {
    return "";
  }
}

/* What a starved rail should do next. The attempt is counted before the reload,
   so a reload that lands in the same starved state cannot start fresh; the
   count survives the reload through session storage, expires after
   RAIL_EPISODE_MS of quiet so a hand retry much later still works, and is
   cleared the moment the rail draws. */
export function railNext(
  prev: RailTries | null,
  key: string,
  now: number,
): { act: "reload" | "stop"; next: RailTries | null } {
  if (!key) return { act: "stop", next: prev };
  if (!prev || prev.k !== key || !(now - prev.t < RAIL_EPISODE_MS)) {
    return { act: "reload", next: { k: key, n: 1, t: now } };
  }
  if (prev.n >= RAIL_MAX_TRIES) return { act: "stop", next: prev };
  return { act: "reload", next: { k: key, n: prev.n + 1, t: now } };
}

const namedFacades = new Map<string, object>();
export function popupFacade(w: object): object | null {
  if (!facadeRouted.has(w)) return null;
  const st = lastOpen.get(w);
  if (!st) return null;
  const n = st.name;
  let f = n ? namedFacades.get(n) : undefined;
  if (!f) {
    const pid = st.pid;
    const send = (op: string, data?: Record<string, unknown>): void => {
      ops.get(w)?.(op, pidOf.get(f as object) ?? pid, n, data);
    };
    f = {
      name: n,
      get closed(): boolean {
        return shut.has(f as object);
      },
      focus() {
        send("popupFocus");
      },

      close() {
        shut.add(f as object);
        const p = pendingByPid.get(pidOf.get(f as object) ?? pid);
        if (p) p.dead = true;
        else send("popupClose");
      },
      postMessage(msg: unknown, targetOrigin?: unknown) {
        send("popupMessage", { msg, targetOrigin: targetOriginOf(targetOrigin) });
      },
    };
    pidOf.set(f, pid);
    byPid.set(pid, f);
    if (n) namedFacades.set(n, f);
  } else {

    const old = pidOf.get(f);
    if (old !== undefined) {
      const q = pendingByPid.get(old);
      if (q) q.dead = true;
      byPid.delete(old);
      pendingByPid.delete(old);
    }
    pidOf.set(f, st.pid);
    byPid.set(st.pid, f);
  }
  return f;
}

export function embedPopup(w: object, href: string, fallback: () => void, top?: boolean, name?: string): boolean {
  const open = popups.get(w);
  if (!open) return false;
  const n = typeof name === "string" ? name : "";
  const pid = "zlp" + ++pidSeq;
  open({ href, fallback, top, pid, name: n });
  lastOpen.set(w, { pid, name: n });
  return true;
}

export function applyEmbedSync(w: Record<string, unknown>): void {
  let parent: unknown;
  try { parent = w.parent; } catch { return; }
  if (!parent || parent === w) return;
  let origin = "";
  let base = "";
  let cur = "";
  let clientId = "";
  const pending: Popup[] = [];
  let settled = false;

  let cancel = () => {};
  let attempts = 0;
  const finish = (standalone: boolean): void => {
    if (settled) return;
    settled = true;
    cancel();
    facadeRouted.delete(w);
    ops.delete(w);

    for (const f of byPid.values()) shut.add(f);
    byPid.clear();
    pendingByPid.clear();
    namedFacades.clear();
    if (standalone) popups.delete(w);
    else popups.set(w, () => {});
    for (const p of pending.splice(0)) {
      if (standalone) { try { p.fallback(); } catch {  } }
    }
  };
  /* Every arm below stands the embedder channel down for the rest of the
     document: no lb:nav URL sync, no title, no favicon, and the toolbar keeps
     whatever it showed at load. Failing closed is deliberate (#323), but it
     used to be silent in both logs, so a dead URL bar gave a bug report
     nothing to point at. One line per document names the arm. */
  const standDown = (why: string, standalone: boolean): void => {
    try { (w.console as { warn?: (m: string) => void } | undefined)?.warn?.("zeolite: embedsync " + why); } catch {  }
    finish(standalone);
  };
  popups.set(w, (p) => { if (pending.length < 32) { pending.push(p); pendingByPid.set(p.pid, p); } });

  facadeRouted.add(w);
  const post = (m: unknown): void => {
    try { (parent as { postMessage(m: unknown, o: string): void }).postMessage(m, origin); }
    catch {  }
  };

  let mediaPausedByUs: HTMLMediaElement[] = [];
  const setMediaPaused = (paused: boolean): void => {
    const doc = w.document as Document | undefined;
    if (!doc || typeof doc.querySelectorAll !== "function") return;
    if (paused) {
      mediaPausedByUs = [];
      for (const el of doc.querySelectorAll("video, audio")) {
        const m = el as HTMLMediaElement;
        if (m.paused || m.ended) continue;
        try { m.pause(); } catch {  }
        mediaPausedByUs.push(m);
      }
      return;
    }
    for (const m of mediaPausedByUs.splice(0)) {
      if (m.ended || !m.paused) continue;
      try { void Promise.resolve(m.play()).catch(() => {  }); }
      catch {  }
    }
  };

  const iconCache = new Map<string, { mime: string; bytes: ArrayBuffer } | null>();
  const iconInflight = new Set<string>();
  const iconQueue: string[] = [];
  let iconBusy = false;
  const pumpIcons = (): void => {
    if (iconBusy) return;
    const href = iconQueue.shift();
    if (!href) return;
    iconBusy = true;
    iconInflight.add(href);
    void (async () => {
      const ac = new AbortController();
      const timer = setTimeout(() => ac.abort(), 8000);
      try {
        const res = await fetch(href, { credentials: "omit", cache: "no-store", signal: ac.signal });
        if (!res.ok) throw new Error("icon http " + res.status);
        const mime = (res.headers.get("content-type") || "").split(";")[0].trim().toLowerCase();
        if (!mime.startsWith("image/")) throw new Error("icon mime " + mime);
        const bytes = await res.arrayBuffer();
        if (bytes.byteLength === 0 || bytes.byteLength > 400000) throw new Error("icon size");
        iconCache.set(href, { mime, bytes });
      } catch {
        iconCache.set(href, null);
      } finally {
        clearTimeout(timer);
        iconBusy = false;
        iconInflight.delete(href);
        pumpIcons();
      }
      emit();
    })();
  };
  /* Watch the rail after every watch nav: a nav that leaves the secondary
     column visibly starved is redone as a document load, and that reload
     carries replace so the shell stack keeps one entry (#867). The column is
     polled from six to sixteen seconds instead of looked at once, because a
     watch page on a thin upstream can still be filling in at ten seconds and
     a reload costs the operator the whole player. The attempt is counted in
     session storage before the reload, the count is released as soon as the
     rail draws, and the reload is flagged engine initiated so the page-reload
     guard cannot refuse it (#856). Every decision is also posted to the
     engine's diagnostics ring, because a pane console.warn never reaches an
     export (#871). */
  const railNote = (what: string): void => {
    try { (w.console as { warn?: (m: string) => void } | undefined)?.warn?.("[zl] railfix " + what); } catch {  }
  };
  const readRailTries = (ss: Storage | undefined): RailTries | null => {
    try {
      const raw = ss?.getItem(RAILFIX_KEY);
      if (!raw) return null;
      const o = JSON.parse(raw) as { k?: unknown; n?: unknown; t?: unknown };
      if (typeof o.k === "string" && typeof o.n === "number" && typeof o.t === "number") {
        return { k: o.k, n: o.n, t: o.t };
      }
    } catch {  }
    return null;
  };
  const writeRailTries = (ss: Storage | undefined, v: RailTries | null): void => {
    try {
      if (v) ss?.setItem(RAILFIX_KEY, JSON.stringify(v));
      else ss?.removeItem(RAILFIX_KEY);
    } catch {  }
  };
  const railProbe = (act: string, key: string, shape: RailShape, tries: number, why?: string): void => {
    railNote(act + " " + key + " items=" + shape.items + " visible=" + shape.visible + " h=" + shape.height + (why ? " why=" + why : ""));
    try {
      controlQuery(
        {
          type: "zl:railProbe",
          act,
          key,
          tries,
          items: shape.items,
          visible: shape.visible,
          height: shape.height,
          secondary: shape.secondary,
          flexy: shape.flexy,
          why,
        },
        () => {},
        2000,
      );
    } catch {  }
  };
  /* A refusal, if the pane is looking at one. The initial player response is
     only trusted while it belongs to the video that is playing now, because a
     soft nav leaves the previous document's response behind, and the error
     screen covers the case where the refusal arrived after the soft nav. Read
     only on a starved rail, so one branch per poll costs nothing (#876). */
  const paneWall = (key: string): Wall | null => {
    try {
      const initial = (w as { ytInitialPlayerResponse?: unknown }).ytInitialPlayerResponse;
      const fromPlayer = wallFromPlayer(initial);
      if (fromPlayer) {
        const id = (initial as { videoDetails?: { videoId?: unknown } } | undefined)?.videoDetails?.videoId;
        if (typeof id !== "string" || !id || id === key.slice(-11)) return fromPlayer;
      }
      const doc = w.document as
        | { querySelector?: (sel: string) => { textContent?: unknown } | null }
        | undefined;
      const node = doc?.querySelector?.("ytd-player-error-message-renderer, #error-screen, .ytp-error");
      return wallFromText(node?.textContent);
    } catch {
      return null;
    }
  };
  const railLook = (key: string, ss: Storage | undefined, t0: number): void => {
    if (railWatchKey(cur, NativeURL) !== key) return;
    const shape = railShape(w.document as RailDoc);
    if (!shape.flexy) return;
    if (shape.visible > 0) {
      writeRailTries(ss, null);
      railProbe("drawn", key, shape, 0);
      return;
    }
    /* A reload cannot clear a refusal, and a retry storm on a walled page only
       feeds the velocity term the risk engine already scores. Stand down and
       say why, so the export names the wall instead of a starved column. */
    const wall = paneWall(key);
    if (wall) {
      writeRailTries(ss, null);
      railProbe("walled", key, shape, 0, wall.kind + " " + wall.reason);
      return;
    }
    if (Date.now() - t0 < RAIL_DEADLINE_MS) {
      setTimeout(() => railLook(key, ss, t0), RAIL_POLL_MS);
      return;
    }
    const step = railNext(readRailTries(ss), key, Date.now());
    if (step.act !== "reload") {
      railNote("still starved, out of tries: " + key);
      railProbe("out of tries", key, shape, step.next?.n ?? 0);
      return;
    }
    writeRailTries(ss, step.next);
    railNote("starved rail, redoing as a document load (" + (step.next?.n ?? 1) + "/" + RAIL_MAX_TRIES + "): " + key);
    railProbe("reload", key, shape, step.next?.n ?? 1);
    markNavReplace(w, true);
    try { (w as { __zlSelfReload?: unknown }).__zlSelfReload = true; } catch {  }
    try { (w.location as { reload?: () => void }).reload?.(); } catch {  }
  };
  /* One watch per video id. The head MutationObserver calls emit() on every
     title or favicon change, so without this the poll would be armed dozens of
     times over one nav. */
  let railArmedKey = "";
  const armRailFix = (): void => {
    const key = railWatchKey(cur, NativeURL);
    if (!key || key === railArmedKey) return;
    railArmedKey = key;
    const ss = (w as { sessionStorage?: Storage }).sessionStorage;
    const t0 = Date.now();
    setTimeout(() => railLook(key, ss, t0), RAIL_FIRST_MS);
  };

  const emit = (replace?: boolean): void => {
    if (!origin || !cur) return;
    const doc = w.document as Document | undefined;
    let title = "";
    let favicon = "";
    try {
      title = doc ? doc.title : "";
      favicon = String((doc?.querySelector('link[rel~="icon"]') as HTMLLinkElement | null)?.href ?? "").slice(0, 2048);
    } catch {  }
    if (favicon && !iconCache.has(favicon) && !iconInflight.has(favicon)) {
      iconQueue.push(favicon);
      pumpIcons();
    }
    const icon = favicon ? iconCache.get(favicon) : undefined;
    post({ lb: "nav", data: { url: cur, title, clientId, favicon, ...(replace ? { replace: true } : {}), ...(icon ? { faviconMime: icon.mime, faviconBytes: icon.bytes } : {}) } });
    armRailFix();
  };
  const startHandshake = (): void => {
    if (settled) return;
    if (++attempts > 4) { standDown("no answer from the worker after " + attempts + " asks", false); return; }
    cancel = controlQuery({ type: "zl:getEmbedder" }, d => {
      if (settled) return;
      if (!d) { pending.length = 0; startHandshake(); return; }
      if (d?.ok !== true) {
        standDown("worker refused zl:getEmbedder" + (d?.error ? ": " + String(d.error) : ""), false);
        return;
      }
      if (d.origin === null) { standDown("worker has no embedder origin yet (standalone document)", true); return; }
      if (typeof d.origin !== "string" || !/^https:\/\/[^/]+$/.test(d.origin) ||
          typeof d.url !== "string" || !/^https?:\/\//.test(d.url)) { standDown("handshake reply is malformed", false); return; }
      try { base = new NativeURL(d.url).origin; } catch { standDown("handshake url is not a url", false); return; }
      setVlocSiteOrigin(base);
      settled = true;
      cancel();
      origin = d.origin;
      cur = d.url;
      clientId = typeof d.clientId === "string" ? d.clientId : "";
      const open = (p: Popup): void => {

        pendingByPid.delete(p.pid);
        if (p.dead) return;
        if (p.top) return post({ lb: "navigateTab", data: { href: p.href } });
        if (!p.href || p.href === "about:blank") {
          post({ lb: "navigate", data: { href: "", newTab: true, blank: true, clientId, pid: p.pid, name: p.name } });
          return;
        }
        let u: URL;
        try { u = new NativeURL(p.href, cur); } catch { return; }
        if (!/^https?:$/.test(u.protocol)) return;
        const send = (href: string) => post({ lb: "navigate", data: { href, newTab: true, clientId, pid: p.pid, name: p.name } });
        const loc = w.location as { origin?: string } | undefined;
        if (u.origin !== loc?.origin) { send(u.href); return; }

        if (!u.pathname.startsWith("/__zl_") && !/^[\w-]{12,}$/.test(u.pathname.split("/")[2] ?? "") &&
            !u.searchParams.has("zlNavh")) {
          send(new NativeURL(u.pathname + u.search + u.hash, cur).href);
          return;
        }
        controlQuery({ type: "zl:decodeRoutes", routes: [u.href] }, e => {
          const href = e?.ok === true && e.dests?.[0];
          if (typeof href === "string" && /^https?:\/\//.test(href)) send(u.hash ? href.split("#")[0] + u.hash : href);
        });
      };
      popups.set(w, open);
      facadeRouted.add(w);
      ops.set(w, (op, pid, name, data) => { post({ lb: op, data: Object.assign({ pid, name }, data) }); });
      for (const p of pending.splice(0)) open(p);
      emit(takeNavReplace(w));
      onVlocChange((virt: string) => { if (base) { cur = base + virt; emit(); } });
      const navApi = (w as {
        navigation?: {
          addEventListener?: (t: string, fn: (e?: unknown) => void) => void;
          currentEntry?: { url?: string };
        };
      }).navigation;
      const nativeOrigin = String((w.location as { origin?: string } | undefined)?.origin ?? "");
      let navType = "";
      if (navApi && typeof navApi.addEventListener === "function") {
        try {
          navApi.addEventListener("navigate", (ev: unknown) => {
            const e = ev as { navigationType?: string; destination?: { url?: string } };
            const type = String(e.navigationType ?? "");
            const dest = String(e.destination?.url ?? "");
            navType = type;
            if (type === "push") markNavReplace(w, false);
            else if (type === "replace" && dest !== "" && dest !== String((w.location as { href?: string } | undefined)?.href ?? "")) {
              markNavReplace(w, true);
            }
          });
        } catch {  }
        try {
          navApi.addEventListener("currententrychange", () => {
            const next = softNavUrl(String(navApi.currentEntry?.url ?? ""), base, nativeOrigin);
            const replace = navType === "replace";
            navType = "";
            if (next === null || next === cur) return;
            cur = next;
            emit(replace);
          });
        } catch {  }
      }

      try {
        (w.addEventListener as Window["addEventListener"] | undefined)?.call(
          w as unknown as Window,
          "message",
          ((ev: MessageEvent) => {
            if (ev.origin !== origin || ev.source !== parent) return;
            const d = ev.data as { lb?: string; data?: { pid?: unknown; closed?: unknown; paused?: unknown } } | null;
            if (!d || typeof d.lb !== "string") return;
            if (d.lb === "mediaState" && typeof d.data?.paused === "boolean") {
              setMediaPaused(d.data.paused);
              return;
            }
            if (d.lb !== "popupState" || typeof d.data?.pid !== "string") return;
            const f = byPid.get(d.data.pid);
            if (f && d.data.closed === true) shut.add(f);
          }) as EventListener,
        );
      } catch {  }
    });
  };

  const sw = (navigator as { serviceWorker?: { addEventListener?: (t: string, fn: () => void) => void } })
    .serviceWorker;
  try { sw?.addEventListener?.("controllerchange", () => {
    if (!settled) { cancel(); pending.length = 0; startHandshake(); }
  }); } catch {  }
  startHandshake();
  (w.addEventListener as Window["addEventListener"] | undefined)?.call(w as unknown as Window, "load", () => emit());
  const MO = (w as { MutationObserver?: typeof MutationObserver }).MutationObserver;
  const doc = w.document as Document | undefined;
  if (typeof MO === "function" && doc) {
    try {
      const mo = new MO(() => emit());
      if (doc.head) mo.observe(doc.head, { subtree: true, characterData: true, childList: true,
        attributes: true, attributeFilter: ["href", "rel"] });
    } catch {  }
  }
}
