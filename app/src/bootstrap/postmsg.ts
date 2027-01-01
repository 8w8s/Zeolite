import { NativeURL } from "./anchorshim";
import { applyLocMap } from "./locmap";
import { evalSub, installToString, nativeGetter, nativeMethod } from "./native";
import { inertServiceWorker } from "./siteid";
import { applyVloc } from "./vloc";
import { inheritEngineStorage } from "./storage";
type AnyRecord = Record<string, any>;

const VO_WATCH = Symbol.for("__zlVOVerified");
const VO_QUEUE_WAIT_MS = 6000;
const VO_QUEUE_MESSAGE_CAP = 32;
const VO_QUEUE_TARGET_CAP = 64;

type VOStatus = "pending" | "ready" | "failed";
type AncStrKind = "topOrigin" | "topTitle";
type AncStrReader = (kind: AncStrKind, verifiedOrigin: string) => string;
type VOSnapshot = Readonly<{ status: VOStatus; origin: string | null; nonce: object }>;
type VOListener = (state: VOSnapshot) => void;
type VOWatch = Readonly<{
  read: () => VOSnapshot;
  subscribe: (listener: VOListener) => () => void;
}>;
type AncStrWatch = VOWatch & Readonly<{
  readAncStr?: (kind: AncStrKind, caller: AnyRecord) => string;
}>;
type VOGeneration = {
  nonce: object;
  document: unknown;
  route: string;
  status: VOStatus;
  origin: string | null;
  ancHelper: AncStrReader | null;
};
type VOHolder = { current: VOGeneration; listeners: Set<VOListener> };

const voHolders = new WeakMap<object, VOHolder>();
const ancReaders = new WeakMap<object, AncStrReader>();

function ancSecurityError(): Error {
  try {
    return new DOMException("Blocked ancestor string read", "SecurityError");
  } catch {
    const error = new Error("Blocked ancestor string read");
    error.name = "SecurityError";
    return error;
  }
}

function ancNativeGetter(value: unknown, key: string): ((this: unknown) => unknown) | null {
  if (!value || (typeof value !== "object" && typeof value !== "function")) return null;
  try {
    let proto = Object.getPrototypeOf(value) as object | null;
    while (proto) {
      const descriptor = Object.getOwnPropertyDescriptor(proto, key);
      if (descriptor) return typeof descriptor.get === "function" ? descriptor.get as (this: unknown) => unknown : null;
      proto = Object.getPrototypeOf(proto) as object | null;
    }
  } catch {}
  return null;
}

function voRoute(w: AnyRecord): string {
  try {
    const loc = w.location as Location | undefined;
    return String(loc?.href ?? "") || String(loc?.origin ?? "") + String(loc?.pathname ?? "") + String(loc?.search ?? "");
  } catch {
    return "";
  }
}

function voGeneration(w: AnyRecord): VOGeneration {
  return { nonce: {}, document: w.document, route: voRoute(w), status: "pending", origin: null, ancHelper: ancReaders.get(w) ?? null };
}

function voSnapshot(g: VOGeneration): VOSnapshot {
  return Object.freeze({ status: g.status, origin: g.origin, nonce: g.nonce });
}

function voEmit(holder: VOHolder, g: VOGeneration): void {
  const state = voSnapshot(g);
  for (const listener of Array.from(holder.listeners)) {
    try { listener(state); } catch {}
  }
}

function voCurrent(w: AnyRecord, g: VOGeneration): boolean {
  try { return w.document === g.document && voRoute(w) === g.route; } catch { return false; }
}

function voOrigin(value: unknown): string | null {
  if (typeof value !== "string" || !value) return null;
  try {
    const u = new NativeURL(value);
    return (u.protocol === "https:" || u.protocol === "http:") && u.origin === value ? value : null;
  } catch {
    return null;
  }
}

export function beginVirtualOriginVerification(w: AnyRecord): object | null {
  const existing = voHolders.get(w);
  if (existing) {
    const current = existing.current;
    if (voCurrent(w, current)) return current.nonce;
    const next = voGeneration(w);
    existing.current = next;
    if (current.status === "pending") {
      current.status = "failed";
      voEmit(existing, current);
    }
    voEmit(existing, next);
    return next.nonce;
  }

  const holder: VOHolder = { current: voGeneration(w), listeners: new Set() };
  const api: AncStrWatch = Object.freeze({
    read: () => voSnapshot(holder.current),
    subscribe: (listener: VOListener): (() => void) => {
      if (typeof listener !== "function") return () => {};
      holder.listeners.add(listener);
      try { listener(voSnapshot(holder.current)); } catch {}
      return () => { holder.listeners.delete(listener); };
    },
    readAncStr: (kind: AncStrKind, caller: AnyRecord): string => {
      const current = holder.current;
      if ((kind !== "topOrigin" && kind !== "topTitle") || current.status !== "ready" || typeof current.origin !== "string" || !current.ancHelper || !voCurrent(w, current)) {
        throw ancSecurityError();
      }
      const callerHolder = voHolders.get(caller);
      if (!callerHolder) throw ancSecurityError();
      const callerCurrent = callerHolder.current;
      if (callerCurrent.status !== "ready" || typeof callerCurrent.origin !== "string" || callerCurrent.origin !== current.origin || !voCurrent(caller, callerCurrent)) {
        throw ancSecurityError();
      }
      try {
        if (caller.top !== w) throw ancSecurityError();
      } catch {
        throw ancSecurityError();
      }
      try {
        const value = current.ancHelper(kind, current.origin);
        if (typeof value !== "string") throw ancSecurityError();
        return value;
      } catch (error) {
        if (error && typeof error === "object" && (error as { name?: unknown }).name === "SecurityError") throw error;
        throw ancSecurityError();
      }
    },
  });
  try {
    Object.defineProperty(w, VO_WATCH, { value: api, configurable: true, enumerable: false, writable: false });
  } catch {
    return null;
  }
  voHolders.set(w, holder);
  return holder.current.nonce;
}

export function completeVirtualOriginVerification(
  w: AnyRecord,
  nonce: object,
  value: unknown,
): string | null | undefined {
  const holder = voHolders.get(w);
  if (!holder || holder.current.nonce !== nonce) return undefined;
  const current = holder.current;
  const origin = voCurrent(w, current) ? voOrigin(value) : null;
  current.status = origin ? "ready" : "failed";
  current.origin = origin;
  voEmit(holder, current);
  return origin;
}

function voWatchOf(target: AnyRecord): VOWatch | null | undefined {
  try {
    if (!Object.hasOwn(target, VO_WATCH)) return undefined;
    const api = Reflect.get(target, VO_WATCH) as VOWatch | undefined;
    if (!api || typeof api.read !== "function" || typeof api.subscribe !== "function") return null;
    return api;
  } catch {
    return null;
  }
}

export function verifiedOriginOf(target: AnyRecord): string | null | undefined {
  const api = voWatchOf(target);
  if (api === undefined) return undefined;
  if (api === null) return null;
  try {
    const state = api.read();
    if (!state || typeof state.nonce !== "object" || state.nonce === null) return null;
    return state.status === "ready" && typeof state.origin === "string" ? state.origin : null;
  } catch {
    return null;
  }
}


export function applyAncestorStrings(w: AnyRecord): void {
  if (Object.hasOwn(w, "__zlAncStr")) return;
  let location: Location | undefined;
  let document: Document | undefined;
  let originGetter: ((this: unknown) => unknown) | null = null;
  let titleGetter: ((this: unknown) => unknown) | null = null;
  try {
    location = w.location as Location | undefined;
    document = w.document as Document | undefined;
    originGetter = ancNativeGetter(location, "origin");
    titleGetter = ancNativeGetter(document, "title");
  } catch {
    return;
  }
  const reader: AncStrReader = (kind, verifiedOrigin): string => {
    if (kind === "topOrigin") {
      if (!location || !originGetter) throw ancSecurityError();
      const nativeOrigin = Reflect.apply(originGetter, location, []) as unknown;
      if (typeof nativeOrigin !== "string" || !nativeOrigin) throw ancSecurityError();
      return verifiedOrigin;
    }
    if (!document || !titleGetter) throw ancSecurityError();
    const title = Reflect.apply(titleGetter, document, []) as unknown;
    if (typeof title !== "string") throw ancSecurityError();
    return title;
  };
  const read = (kind: unknown): string => {
    if (kind !== "topOrigin" && kind !== "topTitle") throw ancSecurityError();
    let top: unknown;
    try { top = w.top; } catch { throw ancSecurityError(); }
    if (!top || (typeof top !== "object" && typeof top !== "function")) throw ancSecurityError();
    const api = voWatchOf(top as AnyRecord) as AncStrWatch | null | undefined;
    if (!api || typeof api.readAncStr !== "function") throw ancSecurityError();
    try {
      return api.readAncStr(kind, w);
    } catch (error) {
      if (error && typeof error === "object" && (error as { name?: unknown }).name === "SecurityError") throw error;
      throw ancSecurityError();
    }
  };
  try {
    Object.defineProperty(w, "__zlAncStr", {
      value: nativeMethod(read, "__zlAncStr", 1, w),
      configurable: true,
      enumerable: false,
      writable: false,
    });
  } catch {
    return;
  }
  ancReaders.set(w, reader);
  const holder = voHolders.get(w);
  if (holder) holder.current.ancHelper = reader;
}

type VOQueueEntry = { deliver: (origin?: string) => void; origin?: string };
type VOQueue = {
  nonce: object;
  entries: VOQueueEntry[];
  origin: string | null;
  flushing: boolean;
  timer: ReturnType<typeof setTimeout>;
  unsubscribe: () => void;
};
const voQueues = new Map<object, VOQueue>();

function dropVOQueue(target: object, queue: VOQueue): void {
  clearTimeout(queue.timer);
  queue.unsubscribe();
  queue.entries.length = 0;
  if (voQueues.get(target) === queue) voQueues.delete(target);
}

function flushVOQueue(target: object, queue: VOQueue): void {
  if (queue.flushing) return;
  queue.flushing = true;
  clearTimeout(queue.timer);
  if (queue.origin) {
    while (queue.entries.length > 0) {
      const entry = queue.entries.shift()!;
      try { entry.deliver(entry.origin ?? queue.origin ?? undefined); } catch {}
    }
  } else {
    queue.entries.length = 0;
  }
  queue.flushing = false;
  if (voQueues.get(target) === queue) voQueues.delete(target);
  queue.unsubscribe();
}

function dispatchVerifiedVO(target: AnyRecord, deliver: (origin?: string) => void): void {
  const api = voWatchOf(target);
  if (api === undefined) { deliver(); return; }
  if (api === null) return;
  let state: VOSnapshot;
  try { state = api.read(); } catch { return; }
  if (!state || typeof state.nonce !== "object" || state.nonce === null) return;

  const existing = voQueues.get(target);
  if (existing && existing.nonce !== state.nonce) dropVOQueue(target, existing);
  const queue = voQueues.get(target);
  if (state.status === "failed") {
    if (queue) dropVOQueue(target, queue);
    return;
  }
  if (state.status === "ready" && typeof state.origin === "string") {
    if (!queue) { deliver(state.origin); return; }
    if (queue.entries.length >= VO_QUEUE_MESSAGE_CAP) return;
    queue.entries.push({ deliver, origin: state.origin });
    flushVOQueue(target, queue);
    return;
  }
  if (state.status !== "pending") return;

  let pending = queue;
  if (!pending) {
    if (voQueues.size >= VO_QUEUE_TARGET_CAP) {
      const oldest = voQueues.keys().next().value;
      if (oldest !== undefined) {
        const oldQueue = voQueues.get(oldest);
        if (oldQueue) dropVOQueue(oldest, oldQueue);
      }
    }
    const created: VOQueue = {
      nonce: state.nonce,
      entries: [],
      origin: null,
      flushing: false,
      timer: setTimeout(() => {
        const current = voQueues.get(target);
        if (current === created) dropVOQueue(target, created);
      }, VO_QUEUE_WAIT_MS),
      unsubscribe: () => {},
    };
    pending = created;
    voQueues.set(target, created);
    const subscribed = api.subscribe((next) => {
      const current = voQueues.get(target);
      if (current !== created || next.nonce !== created.nonce) return;
      if (next.status === "pending") return;
      created.origin = next.status === "ready" ? next.origin : null;
      flushVOQueue(target, created);
    });
    if (voQueues.get(target) === created) created.unsubscribe = subscribed;
    else subscribed();
  }
  if (pending.entries.length >= VO_QUEUE_MESSAGE_CAP) return;
  pending.entries.push({ deliver });
}

function validTargetOrigin(value: unknown): value is string {
  if (typeof value !== "string") return false;
  if (value === "*" || value === "/") return true;
  try {
    const origin = new NativeURL(value).origin;
    return !!origin && origin !== "null";
  } catch {
    return false;
  }
}

function needsVerifiedOrigin(value: unknown, real: string): value is string {
  if (!validTargetOrigin(value)) return false;
  return value === "*" || value === "/" || !!foreignOrigin(value, real);
}

function canWaitForVO(args: unknown[], real: string): boolean {
  const a2 = args[1];
  const a3 = args[2];
  if (a2 && typeof a2 === "object" && !Array.isArray(a2)) {
    return needsVerifiedOrigin((a2 as { targetOrigin?: unknown }).targetOrigin, real);
  }
  if (typeof a2 === "string") {
    return needsVerifiedOrigin(a2, real) && (args.length < 3 || (a3 !== null && a3 !== undefined));
  }
  return Array.isArray(a2) && needsVerifiedOrigin(a3, real);
}

function virtualOriginMode(w: AnyRecord): boolean {
  try {
    return (w.__ZL as { locationOrigin?: unknown } | undefined)?.locationOrigin === "virtual";
  } catch {
    return false;
  }
}

function slashTarget(args: unknown[]): boolean {
  const a2 = args[1];
  const a3 = args[2];
  if (a2 && typeof a2 === "object" && !Array.isArray(a2)) {
    const value = (a2 as { targetOrigin?: unknown }).targetOrigin;
    return value === undefined || value === "/";
  }
  if (typeof a2 === "string") return a2 === "/";
  if (Array.isArray(a2)) return a3 === undefined || a3 === "/";
  return a2 === undefined && a3 === undefined;
}

function dispatchVerifiedSlash(
  sender: AnyRecord,
  target: AnyRecord,
  deliver: (origin?: string) => void,
): void {
  const senderVirtual = virtualOriginMode(sender);
  const targetVirtual = virtualOriginMode(target);
  if (senderVirtual && verifiedOriginOf(sender) === undefined) return;
  if (targetVirtual && verifiedOriginOf(target) === undefined) return;
  if (!senderVirtual || !targetVirtual) {
    dispatchVerifiedVO(target, deliver);
    return;
  }
  dispatchVerifiedVO(sender, (senderOrigin) => {
    if (typeof senderOrigin !== "string" || !senderOrigin) return;
    dispatchVerifiedVO(target, (targetOrigin) => {
      if (targetOrigin !== senderOrigin) return;
      deliver(targetOrigin);
    });
  });
}

export const isChallengePath = (u: unknown): boolean =>
  typeof u === "string" && u.includes("/cdn-cgi/challenge-platform/");

export function pendingProxiedFrame(parent: AnyRecord, child: unknown): boolean {
  if (!child || typeof child !== "object") return false;
  try {
    const c = child as AnyRecord;
    const href = String(c.location?.href ?? "");
    if (href !== "about:blank" && href !== "about:srcdoc") return false;
    const el = c.frameElement as AnyRecord | null;
    if (!el) return false;
    for (const value of [el.src, el.getAttribute?.("src")]) {
      if (typeof value !== "string" || !value) continue;
      if (
        value.includes("/__zl_prel__/") ||
        value.includes("/zlsw/navset") ||
        value.includes("/__zl_nav__/") ||
        value.includes("/__zl_navh__/") ||
        value.includes("/_/bscframe")
      ) return true;
      if (/^https?:\/\/[^/]+\/j\//.test(value)) return true;
      if (value.startsWith("/j/") && /^https?:\/\/[^/]+\/j\//.test(String(parent.location?.href ?? ""))) return true;
    }
  } catch {}
  return false;
}

type RealmTramp = (fn: (...a: unknown[]) => void, tgt: unknown, args: unknown[]) => void;

// Build a realm-local trampoline without violating noEval or Trusted Types.
function realmTrampoline(realm: AnyRecord): RealmTramp | null {
  try {
    const cached = realm.__zlPmTramp;
    if (typeof cached === "function") return cached as RealmTramp;
    const cfg = realm.__ZL as { noEval?: string } | undefined;
    if (cfg?.noEval === "on") return null;
    const tt = realm.trustedTypes as { createPolicy?: (n: string, r: { createScript: (s: string) => string }) => { createScript: (s: string) => unknown } } | undefined;
    let tramp: unknown;
    if (typeof tt?.createPolicy === "function") {
      const rEval = realm.eval as ((code: unknown) => unknown) | undefined;
      if (typeof rEval === "function") {
        const pol = (realm.__zlPmPol as { createScript: (s: string) => unknown } | undefined)
          ?? tt.createPolicy("rt-m", { createScript: (s: string) => s });
        realm.__zlPmPol = pol;
        tramp = rEval(pol.createScript("(function(n,t,a){return n.apply(t,a);})"));
      }
    } else {
      const Fn = realm.Function as ((...a: unknown[]) => unknown) | undefined;
      if (typeof Fn === "function") tramp = Fn("n", "t", "a", "return n.apply(t, a);");
    }
    if (typeof tramp === "function") {
      try { Object.defineProperty(realm, "__zlPmTramp", { value: tramp, configurable: true, enumerable: false }); } catch {}
      return tramp as RealmTramp;
    }
    return null;
  } catch {
    return null;
  }
}

export function hookVerbatimParent(parent: AnyRecord, child: AnyRecord, real: string): void {
  try {
    if (!child || child === parent || "__ZL" in child || "__zlP" in child || child.__zlVerbPar) return;
    const href = child.location?.href;
    if (typeof href !== "string" || !href || href === "about:blank" || href === "about:srcdoc" || isChallengePath(href)) return;
    const npPar = parent.__zlNativePM as ((...a: unknown[]) => void) | undefined;
    if (typeof npPar !== "function" || !real) return;
    const childInvoke = realmTrampoline(child);
    if (!childInvoke) return;
    const inv = (...a: unknown[]) => childInvoke!(npPar, parent, a);
    const parentPx = proxyOf(parent, senderPm(parent, inv, real, child), real, child);
    Object.defineProperty(child, "parent", {
      get: nativeGetter("parent", () => parentPx) ?? (() => parentPx),
      configurable: true,
      enumerable: true,
    });
    Object.defineProperty(child, "__zlVerbPar", { value: 1, configurable: true, enumerable: false });
  } catch {}
}

export function hookSubcontext(parent: AnyRecord, child: AnyRecord, opaque = false): void {
  try {
    const href = child.location?.href;
    // Do not inherit the parent's virtual origin into a real proxied child
    // document that carries its own __ZL init mark or /j/ route.
    if (
      "__zlP" in child ||
      "__ZL" in child ||
      Symbol.for("__zlVerbatim") in child ||
      typeof href !== "string" ||
      isChallengePath(href) ||
      (!opaque && /^https?:\/\/[^/]+\/j\//.test(href))
    )
      return;
    if (pendingProxiedFrame(parent, child)) return;
    // Opaque realms cannot share native engine storage.
    inheritEngineStorage(parent, child, opaque);
    if (!("__zlVO" in child)) {
      if (opaque) {
        Object.defineProperty(child, "__zlVO", { value: "null", configurable: true });
      } else {
        const voGet = () => parent.__zlVO;
        (voGet as AnyRecord).__zlInherited = 1;
        Object.defineProperty(child, "__zlVO", { get: voGet, configurable: true });
      }
    }
    const parentVirtual =
      opaque || (parent.__ZL as { locationOrigin?: unknown } | undefined)?.locationOrigin === "virtual";
    if (!("__zl" in child)) applyVloc(child, undefined, parentVirtual && !opaque ? "virtual" : undefined);
    applyLocMap(child);
    if (parentVirtual) {
      const originVal = (): string => {
        if (opaque) return "null";
        const pvo = parent.__zlVO;
        return typeof pvo === "string" && pvo ? pvo : String(child.location?.origin ?? "");
      };
      const patchOrig = (target: object | null): void => {
        if (!target) return;
        try {
          const d = Object.getOwnPropertyDescriptor(target, "origin");
          if (d && d.configurable && typeof d.get === "function") {
            Object.defineProperty(target, "origin", {
              configurable: true,
              enumerable: d.enumerable,
              get: nativeGetter("origin", originVal) ?? originVal,
            });
          }
        } catch {
        }
      };
      patchOrig(Object.getPrototypeOf(child) as object | null);
      patchOrig(child);
      if (!("__zlSwCtl" in child) && parent.__zlSwCtl) {
        try {
          Object.defineProperty(child, "__zlSwCtl", {
            value: parent.__zlSwCtl,
            configurable: true,
            enumerable: false,
          });
        } catch {
        }
      }
      const isBlankSub = href === "about:blank" || href === "about:srcdoc" || href === "";
      if (isBlankSub && !opaque && !("__zlNoSw" in child)) {
        const hasSw = !!(child.navigator as { serviceWorker?: { controller?: unknown } } | undefined)?.serviceWorker?.controller;
        if (!hasSw && parent.__zlSwCtl) {
          try {
            Object.defineProperty(child, "__zlNoSw", { value: 1, configurable: true, enumerable: false });
          } catch {}
        }
      }
      inertServiceWorker(child);
      if (opaque) {
        try {
          const fd = Object.getOwnPropertyDescriptor(child, "frameElement");
          if (fd?.configurable) {
            const nullFe = () => null;
            Object.defineProperty(child, "frameElement", {
              configurable: true,
              enumerable: fd.enumerable,
              get: nativeGetter("frameElement", nullFe) ?? nullFe,
            });
          }
        } catch {
        }
      }
      const esub = evalSub(parent);
      if (esub && (parent.__zlPerfStack || (parent.__ZL as { perfStack?: unknown } | undefined)?.perfStack === "on")) {
        esub.applyPerfStackShim(child);
      }
    }
    const rg = () => parent.__zlRG;
    Object.defineProperty(child, "__zlRG", { configurable: true, get: rg });
    const parentNoEval = (parent.__ZL as { noEval?: string } | undefined)?.noEval === "on";
    const isBlankSubframe = href === "about:blank" || href === "about:srcdoc" || href === "";
    const childNoEval = parentNoEval && isBlankSubframe;
    const esub = evalSub(parent);
    if (esub) {
      esub.installRuntimeEvalHooks(child, true, rg, childNoEval);
      esub.installIEval(child, true, rg, childNoEval);
    }
    if (parentVirtual && !child.__zlSubMsg) {
      try {
        Object.defineProperty(child, "__zlSubMsg", { value: 1, configurable: true, enumerable: false });
      } catch {}
      const realOrigin = (() => {
        try {
          const po = String((parent.location as Location | undefined)?.origin ?? "");
          if (po && po !== "null") return po;
        } catch {}
        try { return String((child.location as Location | undefined)?.origin ?? ""); } catch { return ""; }
      })();
      const parentRaw = (parent.__ZL as { rawFrame?: string } | undefined)?.rawFrame === "on";
      applyPostMessage(child, parentRaw, realOrigin || undefined);
      const npPar = parent.__zlNativePM as ((...a: unknown[]) => void) | undefined;
      let parentPx: AnyRecord | undefined;
      if (!parentRaw && typeof npPar === "function" && realOrigin) {
        const childInvoke = childNoEval ? null : realmTrampoline(child);
        const inv = childInvoke
          ? (...a: unknown[]) => childInvoke!(npPar, parent, a)
          : (...a: unknown[]) => npPar.apply(parent, a);
        parentPx = proxyOf(parent, senderPm(parent, inv, realOrigin, child));
        try {
          Object.defineProperty(child, "parent", {
            get: nativeGetter("parent", () => parentPx) ?? (() => parentPx),
            configurable: true,
            enumerable: true,
          });
          parentProxies.set(parent, parentPx);
        } catch {}
      }
      if (realOrigin && typeof child.addEventListener === "function") {
        const natAdd = (child.addEventListener as (...a: unknown[]) => unknown).bind(child);
        const natRem = typeof child.removeEventListener === "function"
          ? (child.removeEventListener as (...a: unknown[]) => unknown).bind(child)
          : null;
        const relabelSub = (ev: unknown): unknown => {
          const e = ev as { origin?: unknown; source?: unknown } | null;
          if (!e) return ev;
          if (e.origin === realOrigin) {
            const vo =
              e.source === parent && typeof parent.__zlVO === "string" && parent.__zlVO
                ? parent.__zlVO
                : child.__zlVO;
            if (typeof vo === "string" && vo) {
              try { Object.defineProperty(e, "origin", { get: nativeGetter("origin", () => vo)!, configurable: true }); } catch {}
            }
          }
          if (parentPx && e.source === parent) {
            try { Object.defineProperty(e, "source", { get: nativeGetter("source", () => parentPx)!, configurable: true }); } catch {}
          }
          return ev;
        };
        const fwd = new WeakMap<object, (this: unknown, ev: unknown) => unknown>();
        const isL = (l: unknown): l is object =>
          typeof l === "function" || (!!l && typeof (l as { handleEvent?: unknown }).handleEvent === "function");
        const addW = function (...a: unknown[]): unknown {
          if (a[0] === "message" && isL(a[1])) {
            const orig = a[1] as object;
            let f = fwd.get(orig);
            if (!f) {
              f = function (this: unknown, ev: unknown) {
                const r = relabelSub(ev);
                if (typeof orig === "function") (orig as (e: unknown) => unknown).call(this, r);
                else (orig as { handleEvent: (e: unknown) => unknown }).handleEvent(r);
              };
              fwd.set(orig, f);
            }
            return natAdd(a[0], f, a[2]);
          }
          return natAdd(...a);
        };
        try { Object.defineProperty(child, "addEventListener", { value: addW, configurable: true }); } catch {}
        if (natRem) {
          const remW = function (...a: unknown[]): unknown {
            const f = a[0] === "message" && isL(a[1]) ? fwd.get(a[1] as object) : undefined;
            return natRem(a[0], f ?? a[1], a[2]);
          };
          try { Object.defineProperty(child, "removeEventListener", { value: remW, configurable: true }); } catch {}
        }
        let onmsg: ((ev: unknown) => unknown) | null = null;
        let armed = false;
        try {
          Object.defineProperty(child, "onmessage", {
            configurable: true,
            enumerable: true,
            get: () => onmsg,
            set: (fn: unknown) => {
              onmsg = typeof fn === "function" ? (fn as (e: unknown) => unknown) : null;
              if (onmsg && !armed) {
                armed = true;
                try { natAdd("message", (ev: unknown) => onmsg?.call(child, relabelSub(ev)), false); } catch { armed = false; }
              }
            },
          });
        } catch {}
      }
    }
    installToString(child);
  } catch {
  }
}

const childProxies = new WeakMap<object, AnyRecord>();
const parentProxies = new WeakMap<object, AnyRecord>();
const SLOT = "__zlCP";

export function childProxyOf(child: unknown, real: string): AnyRecord | undefined {
  const c = child as AnyRecord | null;
  if (!c || typeof c !== "object") return undefined;
  try {
    const m = c[SLOT] as AnyRecord | undefined;
    const hit = m?.get?.(real) as AnyRecord | undefined;
    if (hit) return hit;
  } catch {}
  return childProxies.get(c) ?? parentProxies.get(c);
}

export function mintChildProxy(
  real: string,
  child: unknown,
  sender?: AnyRecord,
): AnyRecord | undefined {
  const c = child as AnyRecord | null;
  if (!c || typeof c !== "object") return undefined;
  let m: AnyRecord | undefined;
  try {
    m = c[SLOT] as AnyRecord | undefined;
  } catch {
    return undefined;
  }
  if (!m || typeof m.get !== "function") {
    m = new Map<string, AnyRecord>();
    try {
      Object.defineProperty(c, SLOT, { value: m, configurable: true });
    } catch {
      m = undefined;
    }
  }
  const cached = (m?.get(real) as AnyRecord | undefined) ?? childProxies.get(c);
  if (cached) { if (m) m.set(real, cached); return cached; }

  const ownVo = gateVO(c);
  const stashless = typeof c.__zlNativePM !== "function" && typeof ownVo !== "string";
  let np: ((...a: unknown[]) => void) | undefined;
  try {
    np = c.__zlNativePM;

    if (typeof np !== "function" && typeof ownVo !== "string") {
      np = c.postMessage as ((...a: unknown[]) => void) | undefined;
    }
  } catch {
    return undefined;
  }
  if (typeof np !== "function") return undefined;
  const livePm = (...a: unknown[]): void => {
    let fn: ((...x: unknown[]) => void) | undefined;
    try {
      fn = typeof c.__zlNativePM === "function"
        ? (c.__zlNativePM as (...x: unknown[]) => void)
        : (c.postMessage as ((...x: unknown[]) => void) | undefined);
    } catch {}
    if (typeof fn === "function") fn.apply(c, a);
    else np!.apply(c, a);
  };
  const px = proxyOf(c, senderPm(c, livePm, real, sender));
  if (m) m.set(real, px);
  childProxies.set(c, px);
  if (stashless) {
    if (stashlessMinted.size >= 8) {
      const first = stashlessMinted.keys().next().value;
      if (first !== undefined) stashlessMinted.delete(first);
    }
    stashlessMinted.set(real, px);
  }
  return px;
}

const stashlessMinted = new Map<string, AnyRecord>();
const rchProxies = new Map<string, AnyRecord>();

export function rchProxyOf(id: string): AnyRecord | undefined {
  return rchProxies.get(id);
}

function noteRchProxy(el: AnyRecord, px: AnyRecord): void {
  try {
    const src = String(el.getAttribute?.("src") ?? el.src ?? "");
    const m = src.match(/\/rch\/([^/?#]+)\//);
    let key = m ? m[1] : "";
    if (!key) {
      const id = String(el.id ?? "");
      const im = id.match(/^cf-chl-widget-([a-z0-9]+)$/i);
      if (im) key = im[1];
    }
    if (!key) return;
    if (rchProxies.size >= 64 && !rchProxies.has(key)) {
      const oldest = rchProxies.keys().next().value;
      if (oldest !== undefined) rchProxies.delete(oldest);
    }
    rchProxies.set(key, px);
  } catch {}
}

export function onlyStashlessProxy(real: string): AnyRecord | undefined {
  return stashlessMinted.size === 1 ? stashlessMinted.get(real) : undefined;
}

const proxyTargets = new WeakMap<object, AnyRecord>();
const unwrapProxy = (v: unknown): unknown =>
  v && typeof v === "object" ? (proxyTargets.get(v) ?? v) : v;

const notChild = new WeakMap<object, WeakSet<object>>();
const trackedShadows = new WeakMap<object, Set<WeakRef<AnyRecord>>>();

export function recordShadowRoot(w: AnyRecord, root: AnyRecord): void {
  if (!w || !root || typeof WeakRef !== "function") return;
  let s = trackedShadows.get(w);
  if (!s) trackedShadows.set(w, s = new Set());
  s.add(new WeakRef(root));
}

export function childProxyByFrame(w: AnyRecord, real: string, src: unknown): AnyRecord | undefined {
  const hit = childProxyOf(src, real);
  if (hit) return hit;
  if (!src || typeof src !== "object" || src === w) return undefined;
  if (notChild.get(w)?.has(src)) return undefined;
  try {
    const p = (src as AnyRecord).parent;
    if (p === w || unwrapProxy(p) === w || p?.window === w) return mintChildProxy(real, src, w);
    const ifP = (w.HTMLIFrameElement as { prototype?: object } | undefined)?.prototype;
    const frP = (w.HTMLFrameElement as { prototype?: object } | undefined)?.prototype;
    const ifG = ifP ? Object.getOwnPropertyDescriptor(ifP, "contentWindow")?.get : undefined;
    const frG = frP ? Object.getOwnPropertyDescriptor(frP, "contentWindow")?.get : undefined;
    const scanFrames = (root: AnyRecord): AnyRecord | undefined => {
      if (typeof root.querySelectorAll !== "function") return undefined;
      for (const el of root.querySelectorAll("iframe,frame") as Iterable<AnyRecord>) {
        try {
          const cw = (ifP && ifG && Object.prototype.isPrototypeOf.call(ifP, el)
            ? ifG.call(el)
            : frP && frG && Object.prototype.isPrototypeOf.call(frP, el)
              ? frG.call(el)
              : el.contentWindow) as AnyRecord | null | undefined;
          if (cw === src || unwrapProxy(cw) === src || cw?.window === src) return mintChildProxy(real, src, w);
        } catch {}
      }
      return undefined;
    };
    const shadowHooked = Boolean(((w.Element as AnyRecord | undefined)?.prototype?.attachShadow as AnyRecord | undefined)?.__zlShadow);
    const seen = new Set<object>();
    const find = (root: AnyRecord): AnyRecord | undefined => {
      const direct = scanFrames(root);
      if (direct) return direct;
      if (shadowHooked) return undefined;
      for (const el of root.querySelectorAll("*") as Iterable<AnyRecord>) {
        let sr: unknown;
        try { sr = el.shadowRoot; } catch { continue; }
        if (sr && typeof sr === "object" && !seen.has(sr)) {
          seen.add(sr);
          const m = find(sr as AnyRecord);
          if (m) return m;
        }
      }
      return undefined;
    };
    let found = w.document ? find(w.document as AnyRecord) : undefined;
    if (!found && shadowHooked) {
      const refs = trackedShadows.get(w);
      if (refs) {
        for (const ref of refs) {
          const sr = ref.deref();
          if (!sr) { refs.delete(ref); continue; }
          found = scanFrames(sr);
          if (found) break;
        }
      }
    }
    if (!found) {
      let ns = notChild.get(w);
      if (!ns) notChild.set(w, ns = new WeakSet());
      ns.add(src);
    }
    return found;
  } catch {
    return undefined;
  }
}

function gateVO(t: AnyRecord): unknown {
  const d = Object.getOwnPropertyDescriptor(t, "__zlVO");
  if (d && d.get && (d.get as AnyRecord).__zlInherited) return undefined;
  return t.__zlVO;
}

function foreignOrigin(t: unknown, real: string): string {
  if (typeof t !== "string" || t === "*" || t === "/" || t === real) return "";
  try {
    const o = new NativeURL(t).origin;
    return o === real ? "" : o;
  } catch {
    return "";
  }
}

function senderPm(
  target: AnyRecord,
  native: (...a: unknown[]) => void,
  real: string,
  sender?: AnyRecord,
): (msg: unknown, a2: unknown, a3: unknown) => void {
  let invoke: (t: AnyRecord, a: unknown[]) => void = (t, a) => { native.apply(t, a); };
  if (sender && sender !== globalThis) {
    const run = realmTrampoline(sender);
    if (run) invoke = (t, a) => { run(native, t, a); };
  }

  const resolve = (origin: string | undefined, hasPorts: boolean, verified?: string): string | undefined | null => {
    let to = origin;

    if (typeof origin !== "string" && hasPorts) to = real;
    const want = foreignOrigin(origin, real);
    if (want) {
      const vo = verified === undefined ? gateVO(target) : verified;
      if (typeof vo === "string" && vo && want !== vo) return null;
      to = real;
    }
    return to;
  };
  return function (msg, a2, a3) {
    const args = arguments.length === 1 ? [msg] : arguments.length === 2 ? [msg, a2] : [msg, a2, a3];
    const deliver = (verified?: string): void => {
      if (a2 && typeof a2 === "object" && !Array.isArray(a2)) {
        const opts = a2 as { targetOrigin?: unknown };
        const origin = typeof opts.targetOrigin === "string" ? opts.targetOrigin : undefined;
        const to = resolve(origin, false, verified);
        if (to === null) return;
        invoke(target, [msg, { ...opts, targetOrigin: to ?? "/" }]);
        return;
      }
      const origin = typeof a2 === "string" ? a2 : typeof a3 === "string" ? a3 : undefined;
      const to = resolve(origin, Array.isArray(a2), verified);
      if (to === null) return;
      const ports = typeof a2 === "string" ? a3 : a2;
      if (Array.isArray(ports)) invoke(target, [msg, to ?? "/", ports]);
      else invoke(target, [msg, to ?? "/"]);
    };
    if (sender && slashTarget(args)) dispatchVerifiedSlash(sender, target, deliver);
    else if (canWaitForVO(args, real)) dispatchVerifiedVO(target, deliver);
    else deliver();
  };
}

function proxyOf(
  target: AnyRecord,
  pm: (msg: unknown, a2: unknown, a3: unknown) => void,
  real?: string,
  owner?: AnyRecord,
): AnyRecord {
  const send = nativeMethod(pm, "postMessage", 1, target);
  const subProxies = real ? new WeakMap<object, AnyRecord>() : null;
  const boundCache = new Map<PropertyKey, { orig: unknown; bound: unknown }>();
  const px: AnyRecord = new Proxy(target, {
    get(t: AnyRecord, p: string | symbol): unknown {
      if (p === "postMessage") return send;
      if (p === "location") {
        try {
          const zl = (t as AnyRecord).__zl;
          if (zl && typeof zl === "object") return zl;
        } catch {}
      }
      if (p === "top") {
        const zlTop = (t as Record<PropertyKey, unknown>)[Symbol.for("__zlTop")];
        if (zlTop) return zlTop;
      }
      if (p === "parent") {
        const zlPar = (t as Record<PropertyKey, unknown>)[Symbol.for("__zlParent")];
        if (zlPar) return zlPar;
      }
      const v = Reflect.get(t, p, t);
      if ((p === "frames" || p === "self" || p === "window") && v === t) return px;
      if (subProxies && v && typeof v === "object" && v !== t && v !== owner) {
        let np: unknown;
        try { np = (v as AnyRecord).__zlNativePM; } catch {}
        if (typeof np === "function") {
          let sp = subProxies.get(v as object);
          if (!sp) {
            sp = proxyOf(v as AnyRecord, senderPm(v as AnyRecord, np as (...a: unknown[]) => void, real!, owner), real, owner);
            subProxies.set(v as object, sp);
          }
          return sp;
        }
      }
      if (typeof v !== "function") return v;

      const cached = boundCache.get(p);
      if (cached && cached.orig === v) return cached.bound;
      const d = Reflect.getOwnPropertyDescriptor(t, p);
      const pd = Object.getOwnPropertyDescriptor(v, "prototype");
      if ((d && !d.configurable) || (pd && !pd.writable)) return v;
      const bound = (v as (...a: unknown[]) => unknown).bind(t);
      boundCache.set(p, { orig: v, bound });
      return bound;
    },

    getOwnPropertyDescriptor(t: AnyRecord, p: string | symbol): PropertyDescriptor | undefined {
      const d = Reflect.getOwnPropertyDescriptor(t, p);
      if (p === "postMessage" && d && (d.configurable || d.writable)) {
        return { value: send, writable: d.writable ?? true, enumerable: d.enumerable, configurable: d.configurable };
      }
      return d;
    },

    set(t: AnyRecord, p: string | symbol, v: unknown): boolean {
      return Reflect.set(t, p, v, t);
    },
  });
  proxyTargets.set(px, target);
  return px;
}

function rewriteOptions(
  a2: unknown,
  real: string,
  vo?: unknown,
): AnyRecord | null | undefined {
  if (!a2 || typeof a2 !== "object" || Array.isArray(a2)) return undefined;
  const o = a2 as { targetOrigin?: unknown };
  const want = foreignOrigin(o.targetOrigin, real);
  if (!want) return undefined;
  if (typeof vo === "string" && vo && want !== vo) return null;
  return { ...o, targetOrigin: real };
}

const pmPatched = new WeakSet<object>();

function ownPm(
  target: AnyRecord,
  native: (...a: unknown[]) => void,
  real: string,
  readVo: () => unknown,
): (...args: unknown[]) => void {
  return function (...args: unknown[]): void {
    const deliver = (verified?: string): void => {
      const a2 = args[1];
      const a3 = args[2];
      const vo = verified === undefined ? readVo() : verified;
      const ro = rewriteOptions(a2, real, vo);
      if (ro === null) return;
      if (ro) {
        native.call(target, args[0], ro);
        return;
      }
      const origin = typeof a2 === "string" ? a2 : typeof a3 === "string" ? a3 : undefined;
      const want = foreignOrigin(origin, real);
      if (want) {
        if (typeof vo === "string" && vo && want !== vo) return;
        const ports = typeof a2 === "string" ? a3 : a2;
        if (Array.isArray(ports)) native.call(target, args[0], real, ports);
        else native.call(target, args[0], real);
        return;
      }
      native.apply(target, args);
    };
    if (canWaitForVO(args, real)) dispatchVerifiedVO(target, deliver);
    else deliver();
  };
}

export function patchRawChildPm(c: AnyRecord, real: string): void {
  if (pmPatched.has(c)) return;
  const native = c.postMessage as ((...a: unknown[]) => void) | undefined;
  if (typeof native !== "function") return;
  const shim = nativeMethod(ownPm(c, native, real, () => gateVO(c)), "postMessage", 1, c);
  try {
    Object.defineProperty(c, "postMessage", { value: shim, configurable: true });
    pmPatched.add(c);
  } catch {
  }
}

function patchParentPm(pw: AnyRecord, real: string): boolean {
  let native: unknown;
  try {
    native = pw.postMessage;
  } catch {
    return false;
  }
  if (typeof native !== "function") return false;
  const np = native as (...a: unknown[]) => void;
  if ((np as AnyRecord).__zlPPM) return false;
  const pm = senderPm(pw, np, real) as ((...a: unknown[]) => void) & AnyRecord;
  const shim = nativeMethod(pm, "postMessage", 1, pw) as ((...a: unknown[]) => void) & AnyRecord;
  shim.__zlPPM = 1;
  try {
    Object.defineProperty(pw, "postMessage", { value: shim, configurable: true });
  } catch {
    return false;
  }
  return true;
}

function patchAncestorPm(w: AnyRecord, real: string): void {
  const seen = new Set<unknown>();
  const pick = [(x: AnyRecord) => x.parent, (x: AnyRecord) => x.top];
  for (const get of pick) {
    let a: AnyRecord | undefined;
    try {
      a = get(w) as AnyRecord | undefined;
    } catch {
      a = undefined;
    }
    if (!a || (a as unknown) === (w as unknown) || seen.has(a)) continue;
    seen.add(a);
    patchParentPm(a, real);
  }
}

function applyChildWindowShim(w: AnyRecord, real: string, rawIdentity = false): void {
  const hookedLoad = new WeakSet<object>();
  const wrap = (child: unknown): unknown => {
    const c = child as AnyRecord | null;
    if (!c || typeof c !== "object") return child;
    hookSubcontext(w, c);
    if (!rawIdentity) hookVerbatimParent(w, c, real);
    if (rawIdentity) {

      patchRawChildPm(c, real);
      return child;
    }
    const px = mintChildProxy(real, c, w);
    if (px) return px;
    patchRawChildPm(c, real);
    return child;
  };
  const shadow = (ctorName: string): void => {
    const proto = (w[ctorName] as AnyRecord | undefined)?.prototype as AnyRecord | undefined;
    if (!proto) return;
    const d = Object.getOwnPropertyDescriptor(proto, "contentWindow");
    if (!d || !d.configurable || typeof d.get !== "function") return;
    if ((d.get as AnyRecord).__zlCW) return;
    const orig = d.get as (this: AnyRecord) => unknown;
    const run = function (this: AnyRecord): unknown {
      if (!rawIdentity && !hookedLoad.has(this) && typeof this.addEventListener === "function") {
        hookedLoad.add(this);
        try {
          this.addEventListener("load", () => {
            try {
              const cw = orig.call(this);
              if (cw && typeof cw === "object") hookVerbatimParent(w, cw as AnyRecord, real);
            } catch {}
          });
        } catch {}
      }
      try {
        const child = orig.call(this);
        if (pendingProxiedFrame(w, child)) return child;
        const res = wrap(child);
        if (!rawIdentity && res && typeof res === "object") noteRchProxy(this, res as AnyRecord);
        return res;
      } catch {
        return orig.call(this);
      }
    };
    const get = nativeGetter("contentWindow", run) ?? run;
    (get as AnyRecord).__zlCW = 1;
    try {
      Object.defineProperty(proto, "contentWindow", { get, configurable: true });
    } catch {
    }
    const cd = Object.getOwnPropertyDescriptor(proto, "contentDocument");
    if (cd?.configurable && typeof cd.get === "function" && !(cd.get as AnyRecord).__zlCD) {
      const origDoc = cd.get as (this: AnyRecord) => unknown;
      const runDoc = function (this: AnyRecord): unknown {
        try { const cw = orig.call(this); if (cw && typeof cw === "object") hookSubcontext(w, cw as AnyRecord); } catch {}
        return origDoc.call(this);
      };
      const getDoc = nativeGetter("contentDocument", runDoc) ?? runDoc;
      (getDoc as AnyRecord).__zlCD = 1;
      try { Object.defineProperty(proto, "contentDocument", { get: getDoc, configurable: true }); } catch {}
    }
  };
  shadow("HTMLIFrameElement");
  shadow("HTMLFrameElement");
}

function installAncestorPm(w: AnyRecord, real: string): void {
  const cache = new WeakMap<object, AnyRecord>();
  const unwrap = (value: unknown): unknown => {
    let current = value;
    const seen = new Set<object>();
    while (current && typeof current === "object" && !seen.has(current)) {
      seen.add(current);
      const target = proxyTargets.get(current);
      if (!target) break;
      current = target;
    }
    return current;
  };
  const isAncestor = (target: AnyRecord): boolean => {
    let current = w as AnyRecord;
    const seen = new Set<object>();
    while (current && typeof current === "object" && !seen.has(current)) {
      seen.add(current);
      let parent: unknown;
      try { parent = current.parent; } catch { return false; }
      const raw = unwrap(parent);
      if (raw === target) return true;
      if (!raw || typeof raw !== "object" || raw === current) return false;
      current = raw as AnyRecord;
    }
    return false;
  };
  const ancestorPm = (receiver: unknown): unknown => {
    if (!receiver || typeof receiver !== "object") return receiver;
    const raw = unwrap(receiver);
    if (!raw || typeof raw !== "object") return receiver;
    const target = raw as AnyRecord;
    if (target === w) return w;
    if (!isAncestor(target)) return receiver;
    const cached = cache.get(target);
    if (cached) return cached;
    let native: unknown;
    try { native = target.__zlNativePM; } catch { return receiver; }
    if (typeof native !== "function") return receiver;
    const px = proxyOf(
      target,
      senderPm(target, native as (...args: unknown[]) => void, real, w),
      real,
      w,
    );
    cache.set(target, px);
    return px;
  };
  try {
    Object.defineProperty(w, "__zlAncPm", {
      value: nativeMethod(ancestorPm, "__zlAncPm", 1, w),
      configurable: true,
      enumerable: false,
      writable: false,
    });
  } catch {}
}

const realOrigins = new WeakMap<object, string>();

export function applySenderShim(w: AnyRecord, rawIdentity?: boolean, realOverride?: string): void {
  const raw = rawIdentity ?? ((w.__ZL as { rawFrame?: string } | undefined)?.rawFrame === "on");
  let real = realOverride ?? realOrigins.get(w) ?? "";
  if (!real) {
    try {
      real = (w.location as Location | undefined)?.origin ?? "";
    } catch {
      return;
    }
  }
  if (!real || real === "null") return;
  if (!realOrigins.has(w)) realOrigins.set(w, real);

  installAncestorPm(w, real);
  applyChildWindowShim(w, real, raw);
  let pw: AnyRecord | undefined;
  let np: ((...a: unknown[]) => void) | undefined;
  try {
    pw = w.parent as AnyRecord | undefined;
  } catch {
    return;
  }
  if (!pw || (pw as unknown) === (w as unknown) || proxyTargets.has(pw)) return;
  if (raw) {
    // gsign: raw mode keeps the ancestor handles themselves native so page
    // identity checks still hold, but the send path cannot stay native. A raw
    // realm computes its targetOrigin from the virtual location, the real
    // ancestor origin is the engine origin, and the browser drops the post with
    // no error and no trace. The botguard frame handshake is exactly that post.
    patchAncestorPm(w, real);
    return;
  }
  try {
    np = pw.__zlNativePM as ((...a: unknown[]) => void) | undefined;
  } catch {
    return;
  }
  if (typeof np !== "function") return;
  try {
    const a = gateVO(w);
    const b = pw.__zlVO;
    if (typeof a === "string" && a.length > 0 && a === b) {
      // Same virtual origin: parent already owns ownPm on postMessage, so keep
      // w.parent native when parent is already top. When parent sits inside
      // the Zeolite shell, native parent.parent escapes to the shell.
      let pwp: unknown;
      try { pwp = pw.parent; } catch { pwp = undefined; }
      if (!pwp || pwp === pw) return;
    }
  } catch {
  }
  const target = pw;
  // Build the parent proxy in this child's own realm (never shared via
  // target.__zlCP), otherwise Chromium stamps MessageEvent.source with the
  // first sibling iframe's realm for every later sibling's parent.postMessage.
  const parentPx = proxyOf(target, senderPm(target, np, real, w), real, w);
  try {
    Object.defineProperty(w, "parent", {

      get: nativeGetter("parent", () => parentPx) ?? (() => parentPx),
      configurable: true,
      enumerable: true,
    });
    parentProxies.set(pw, parentPx);
  } catch {
  }
}

export function applyPostMessage(w: AnyRecord, rawIdentity = false, realOverride?: string): void {
  const native = w.postMessage as ((...a: unknown[]) => void) | undefined;
  if (typeof native !== "function") return;
  let real = realOverride ?? "";
  if (!real) {
    try {
      real = (w.location as Location | undefined)?.origin ?? "";
    } catch {
      return;
    }
  }
  if (!real || real === "null") {
    try {
      const po = ((w.parent as AnyRecord | undefined)?.location as Location | undefined)?.origin ?? "";
      if (po && po !== "null") real = po;
    } catch {}
  }
  if (!real || real === "null") return;

  try {
    Object.defineProperty(w, "__zlNativePM", {
      value: native,
      configurable: true,
    });
  } catch {

  }
  try {
    Object.defineProperty(w, "postMessage", {
      value: nativeMethod(ownPm(w, native, real, () => w.__zlVO), "postMessage", 1, w),
      configurable: true,
    });
  } catch {
  }

  applySenderShim(w, rawIdentity, real);
}
