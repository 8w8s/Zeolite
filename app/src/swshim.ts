import { NativeURL } from "./bootstrap/anchorshim";

export interface VirtualWorker extends EventTarget {
  scriptURL: string;
  state: string;
  postMessage(data: unknown): void;
}

export interface VirtualRegistration extends EventTarget {
  scope: string;
  waiting: VirtualWorker | null;
  installing: VirtualWorker | null;
  active: VirtualWorker | null;
  update(): Promise<VirtualRegistration>;
  unregister(): Promise<boolean>;
}

let guestCtl: { postMessage(m: unknown): void } | null = null;

function guestForward(m: Record<string, unknown>): void {
  try {
    if (guestCtl) guestCtl.postMessage(m);
  } catch {
  }
}

export interface SwShimStore {
  get(): string | null;
  set(v: string): void;
  clear(): void;
}

export interface SwShimDeps {
  engineOrigin?: string;
  baseWaitMs?: number;
  decodeRoutes?: (routes: string[]) => Promise<(string | null)[] | null>;
  forwardRegister?: (payload: Record<string, unknown>) => Promise<{ ok?: boolean; error?: string } | null>;
  forwardUnregister?: (payload: Record<string, unknown>) => Promise<{ ok?: boolean; error?: string } | null>;
  forwardUpdate?: (payload: Record<string, unknown>) => Promise<{ ok?: boolean; error?: string } | null>;
  forwardMessage?: (payload: Record<string, unknown>) => Promise<{ ok?: boolean; error?: string } | null>;
}

function scopeFor(pageUrl: string, scope: string | undefined, scriptHref: string): string {
  const pageOrigin = new NativeURL(pageUrl).origin;
  if (scope === undefined) {
    const s = new NativeURL("./", scriptHref);
    if (s.origin !== pageOrigin) {
      throw new TypeError("Origin");
    }
    return s.href;
  }
  let s: URL | null = null;
  try {
    s = new NativeURL(scope, pageUrl);
  } catch {
  }
  if (!s || s.origin !== pageOrigin) {
    throw new TypeError("Origin");
  }
  return s.href;
}

type StoredRegistration = { scriptURL: string; scope: string };

function storedRecords(store: SwShimStore): StoredRegistration[] {
  const raw = store.get();
  if (raw === null) return [];
  try {
    const parsed = JSON.parse(raw);
    const entries = Array.isArray(parsed) ? parsed : [parsed];
    return entries.filter((r): r is StoredRegistration =>
      !!r && typeof r === "object" &&
      typeof r.scriptURL === "string" && typeof r.scope === "string"
    );
  } catch {
    return [];
  }
}

function writeStoredRecords(store: SwShimStore, records: StoredRegistration[]): void {
  if (records.length) store.set(JSON.stringify(records));
  else store.clear();
}

const readyWaiters = new Set<{
  store: SwShimStore;
  pageUrl: SwShimPageBase;
  deps?: SwShimDeps;
  resolve: (reg: VirtualRegistration) => void;
}>();

function settleReadyWaiters(): void {
  for (const w of Array.from(readyWaiters)) {
    void readyVirtualBase(w.pageUrl, w.deps).then((b) => {
      const reg = b ? swShimGet(w.store, b, undefined, w.deps) : undefined;
      if (reg) {
        readyWaiters.delete(w);
        w.resolve(reg);
      }
    });
  }
}

function putStoredRecord(store: SwShimStore, record: StoredRegistration): void {
  const records = storedRecords(store).filter((r) => r.scope !== record.scope);
  records.push(record);
  writeStoredRecords(store, records);
  settleReadyWaiters();
}

function removeStoredRecord(store: SwShimStore, scope: string, scriptURL: string): void {
  const records = storedRecords(store).filter((r) => r.scope !== scope || r.scriptURL !== scriptURL);
  writeStoredRecords(store, records);
}

function recordsForOrigin(store: SwShimStore, pageUrl: string): StoredRegistration[] {
  const origin = new NativeURL(pageUrl).origin;
  return storedRecords(store).filter((record) => {
    try {
      const script = new NativeURL(record.scriptURL);
      const scope = new NativeURL(record.scope);
      const badPath = /%(?:2f|5c)/i;
      return script.origin === origin && scope.origin === origin &&
        /^https?:$/.test(script.protocol) && /^https?:$/.test(scope.protocol) &&
        script.href === record.scriptURL && scope.href === record.scope &&
        !badPath.test(script.pathname) && !badPath.test(scope.pathname) &&
        !script.hash && !scope.hash && !scope.search &&
        !script.username && !script.password;
    } catch {
      return false;
    }
  });
}

function registration(
  scriptURL: string,
  scope: string,
  store: SwShimStore,
  settled: boolean,
  deps?: SwShimDeps,
): VirtualRegistration {

  const worker = Object.assign(new EventTarget(), {
    scriptURL,
    state: settled ? "activated" : "installing",
    postMessage: (data: unknown) => {
      const payload = { type: "zl:guestMessage", scriptURL, scope, data };
      if (deps?.forwardMessage) void deps.forwardMessage(payload).catch(() => null);
      else guestForward(payload);
    },
  }) as VirtualWorker;
  const reg = Object.assign(new EventTarget(), {
    scope,
    waiting: null,
    installing: settled ? null : worker,
    active: settled ? worker : null,
    update: async () => {
      const payload = { type: "zl:guestUpdate", scriptURL, scope };
      if (deps?.forwardUpdate) await deps.forwardUpdate(payload).catch(() => null);
      else guestForward(payload);
      return reg;
    },
    unregister: async () => {
      if (deps?.forwardUnregister) {
        const result = await deps.forwardUnregister({
          type: "zl:guestUnregister",
          scriptURL,
          scope,
        }).catch(() => null);
        if (!result || result.ok !== true) return false;
      } else {
        guestForward({ type: "zl:guestUnregister", scriptURL, scope });
      }
      removeStoredRecord(store, scope, scriptURL);
      return true;
    },
  });
  if (!settled) {
    void Promise.resolve()
      .then(() => Promise.resolve())
      .then(() => {
        worker.state = "activated";
        reg.installing = null;
        reg.active = worker;
        worker.dispatchEvent(new Event("statechange"));
      });
  }
  return reg;
}

function swShimRecord(
  pageUrl: string,
  scriptURL: string | URL,
  options?: { scope?: string },
): { scriptURL: string; scope: string } {

  let script: URL | null = null;
  try {
    script = new NativeURL(scriptURL + "", pageUrl);
  } catch {
  }
  if (!script || script.origin !== new NativeURL(pageUrl).origin) {
    throw new TypeError("Origin");
  }
  return { scriptURL: script.href, scope: scopeFor(pageUrl, options?.scope, script.href) };
}

export function swShimRegister(
  store: SwShimStore,
  pageUrl: string,
  scriptURL: string | URL,
  options?: { scope?: string },
): VirtualRegistration {
  const rec = swShimRecord(pageUrl, scriptURL, options);
  putStoredRecord(store, rec);
  return registration(rec.scriptURL, rec.scope, store, false);
}

export function swShimGet(
  store: SwShimStore,
  pageUrl: string,
  clientUrl?: string,
  deps?: SwShimDeps,
): VirtualRegistration | undefined {
  let target: URL;
  try {
    target = new NativeURL(clientUrl ?? pageUrl, pageUrl);
  } catch {
    return undefined;
  }
  const origin = new NativeURL(pageUrl).origin;
  if (target.origin !== origin) return undefined;
  const rec = recordsForOrigin(store, pageUrl)
    .filter((candidate) => {
      try {
        const scope = new NativeURL(candidate.scope);
        return scope.origin === origin && target.pathname.startsWith(scope.pathname);
      } catch {
        return false;
      }
    })
    .sort((a, b) => b.scope.length - a.scope.length)[0];
  return rec ? registration(rec.scriptURL, rec.scope, store, true, deps) : undefined;
}

function swShimGetAll(
  store: SwShimStore,
  pageUrl: string,
  deps?: SwShimDeps,
): VirtualRegistration[] {
  return recordsForOrigin(store, pageUrl)
    .sort((a, b) => a.scope.localeCompare(b.scope))
    .map((r) => registration(r.scriptURL, r.scope, store, true, deps));
}

type SwShimPageBase = string | (() => string);

function shimPageBase(pageUrl: SwShimPageBase): string {
  let v = "";
  try {
    v = typeof pageUrl === "function" ? pageUrl() : pageUrl;
  } catch {
    v = "";
  }
  return typeof v === "string" && v ? v : "";
}

function originOf(u: string): string | null {
  try {
    return new NativeURL(u).origin;
  } catch {
    return null;
  }
}

async function decodeEngineArg(deps: SwShimDeps | undefined, value: string, base?: string): Promise<string> {
  if (!deps || !deps.engineOrigin || !deps.decodeRoutes) return value;
  if (originOf(value) !== deps.engineOrigin) return value;
  const dests = await deps.decodeRoutes([value]).catch(() => null);
  const d = dests && dests[0];
  if (typeof d === "string" && d) return d;
  if (base && originOf(base) !== deps.engineOrigin) {
    try {
      const u = new NativeURL(value);
      if (!/^\/(?:j|zlsw|__zl_[^/]*)\//.test(u.pathname)) {
        return new NativeURL(u.pathname + u.search, base).href;
      }
    } catch {
    }
  }
  throw new TypeError("Origin");
}

async function readyVirtualBase(pageUrl: SwShimPageBase, deps: SwShimDeps | undefined): Promise<string> {
  let b = shimPageBase(pageUrl);
  if (!deps || !deps.engineOrigin || originOf(b) !== deps.engineOrigin) return b;
  const deadline = Date.now() + (deps.baseWaitMs ?? 2000);
  while (originOf(b) === deps.engineOrigin) {
    if (Date.now() >= deadline) break;
    await new Promise((r) => setTimeout(r, 25));
    b = shimPageBase(pageUrl);
  }
  if (originOf(b) !== deps.engineOrigin) return b;
  if (deps.decodeRoutes) {
    const dests = await deps.decodeRoutes([b]).catch(() => null);
    const d = dests && dests[0];
    if (typeof d === "string" && d && originOf(d) !== deps.engineOrigin) return d;

    b = shimPageBase(pageUrl);
    if (originOf(b) !== deps.engineOrigin) return b;
  }
  return "";
}

export function swShimApply(
  container: object,
  store: SwShimStore,
  pageUrl: SwShimPageBase,
  deps?: SwShimDeps,
): void {
  const c = container as Record<string, unknown>;
  try {
    const ctl = c.controller;
    guestCtl = ctl && typeof (ctl as { postMessage?: unknown }).postMessage === "function"
      ? (ctl as { postMessage(m: unknown): void })
      : null;
  } catch {
    guestCtl = null;
  }

  const pd = Object.getOwnPropertyDescriptor(Object.getPrototypeOf(c) ?? {}, "controller");
  const nativeCtlGet: (() => unknown) | undefined = pd && typeof pd.get === "function" ? () => pd.get!.call(c) : undefined;
  const recapture = (): void => {
    try {
      if (!nativeCtlGet) return;
      const live = nativeCtlGet();
      guestCtl = live && typeof (live as { postMessage?: unknown }).postMessage === "function"
        ? (live as { postMessage(m: unknown): void })
        : null;
      if (guestCtl) {
        try {
          Object.defineProperty(globalThis, "__zlSwCtl", {
            configurable: true,
            writable: true,
            enumerable: false,
            value: guestCtl,
          });
        } catch {
        }
      }
    } catch {
    }
  };
  try {
    (c as { addEventListener?: (t: string, l: () => void) => void }).addEventListener?.("controllerchange", recapture);
  } catch {
  }

  // Unwrap zl:guestClientMessage into a clean virtual-origin MessageEvent and
  // hide internal zl:* engine SW messages from proxied page listeners.
  try {
    const rawAdd = typeof (c as { addEventListener?: unknown }).addEventListener === "function"
      ? ((c as { addEventListener: Function }).addEventListener).bind(c)
      : null;
    const rawRem = typeof (c as { removeEventListener?: unknown }).removeEventListener === "function"
      ? ((c as { removeEventListener: Function }).removeEventListener).bind(c)
      : null;
    if (rawAdd && rawRem) {
      const wrapped = new WeakMap<object, EventListener>();
      const wrapMsg = (fn: EventListenerOrEventListenerObject): EventListener => {
        const existing = wrapped.get(fn as object);
        if (existing) return existing;
        const handler: EventListener = (ev: Event) => {
          const d = (ev as MessageEvent).data as Record<string, unknown> | null | undefined;
          const b = shimPageBase(pageUrl);
          const vo = originOf(b);
          const eo = deps && deps.engineOrigin;
          if (eo && vo && vo !== eo && d && typeof d === "object" && typeof d.type === "string" && d.type.startsWith("zl:")) {
            if (d.type === "zl:guestControllerChange") {
              if (typeof d.origin === "string" && d.origin !== vo) return;
              try {
                if (typeof c.dispatchEvent === "function") c.dispatchEvent(new Event("controllerchange"));
              } catch {}
              return;
            }
            if (d.type !== "zl:guestClientMessage") return;
            if (typeof d.origin === "string" && d.origin !== vo) return;
            const reg = swShimGet(store, b, typeof d.scope === "string" ? d.scope : undefined, deps);
            let synthetic: Event;
            if (typeof MessageEvent === "function") {
              synthetic = new MessageEvent("message", { data: d.data, origin: vo });
              try {
                Object.defineProperty(synthetic, "source", { value: reg?.active ?? null, configurable: true });
              } catch {}
            } else {
              synthetic = { type: "message", data: d.data, origin: vo, source: reg?.active ?? null } as unknown as Event;
            }
            if (typeof fn === "function") fn.call(c, synthetic);
            else if (fn && typeof fn.handleEvent === "function") fn.handleEvent(synthetic);
            return;
          }
          if (typeof fn === "function") fn.call(c, ev);
          else if (fn && typeof fn.handleEvent === "function") fn.handleEvent(ev);
        };
        wrapped.set(fn as object, handler);
        return handler;
      };
      Object.defineProperty(c, "addEventListener", {
        configurable: true,
        writable: true,
        value: (type: string, listener: EventListenerOrEventListenerObject | null, opts?: boolean | AddEventListenerOptions) => {
          if (type === "message" && listener) return rawAdd(type, wrapMsg(listener), opts);
          return rawAdd(type, listener, opts);
        },
      });
      Object.defineProperty(c, "removeEventListener", {
        configurable: true,
        writable: true,
        value: (type: string, listener: EventListenerOrEventListenerObject | null, opts?: boolean | AddEventListenerOptions) => {
          if (type === "message" && listener) {
            const w = wrapped.get(listener as object);
            return rawRem(type, w ?? listener, opts);
          }
          return rawRem(type, listener, opts);
        },
      });
      let onMsgFn: ((this: ServiceWorkerContainer, ev: MessageEvent) => unknown) | null = null;
      let onMsgWrapped: EventListener | null = null;
      Object.defineProperty(c, "onmessage", {
        configurable: true,
        get: () => onMsgFn,
        set: (fn: ((this: ServiceWorkerContainer, ev: MessageEvent) => unknown) | null) => {
          if (onMsgWrapped) {
            rawRem("message", onMsgWrapped);
            onMsgWrapped = null;
          }
          onMsgFn = typeof fn === "function" ? fn : null;
          if (onMsgFn) {
            onMsgWrapped = wrapMsg(onMsgFn as unknown as EventListener);
            rawAdd("message", onMsgWrapped);
          }
        },
      });
    }
  } catch {
  }

  if (guestCtl) {
    try {
      Object.defineProperty(globalThis, "__zlSwCtl", {
        configurable: true,
        writable: true,
        enumerable: false,
        value: guestCtl,
      });
    } catch {
    }
    try {
      Object.defineProperty(c, "controller", {
        configurable: true,
        get: () => {
          const eo = deps && deps.engineOrigin;

          const live = nativeCtlGet ? nativeCtlGet() : guestCtl;
          if (!eo) return live;
          const b = shimPageBase(pageUrl);
          const o = originOf(b);
          if (o && o !== eo) {
            const reg = swShimGet(store, b, undefined, deps);
            return reg?.active ?? null;
          }
          return live;
        },
      });
    } catch {
    }
  }
  c.register = ((u: string | URL, o?: { scope?: string }) => {

    return (async () => {
      const base = await readyVirtualBase(pageUrl, deps);
      const script = await decodeEngineArg(deps, u + "", base);
      const scope = o && o.scope != null ? await decodeEngineArg(deps, o.scope + "", base) : undefined;
      const rec = swShimRecord(base, script, scope === undefined ? undefined : { scope });
      if (deps?.forwardRegister) {

        const fwd = await deps.forwardRegister({
          type: "zl:guestRegister",
          scriptURL: rec.scriptURL,
          scope: rec.scope,
        }).catch(() => null);
        if (!fwd || fwd.ok !== true) {
          const reason = fwd && typeof fwd.error === "string" && fwd.error
            ? fwd.error
            : "service worker registration failed";
          throw new TypeError(reason);
        }
        putStoredRecord(store, rec);
      } else {
        putStoredRecord(store, rec);
        guestForward({ type: "zl:guestRegister", scriptURL: rec.scriptURL, scope: rec.scope });
      }
      const r = registration(rec.scriptURL, rec.scope, store, false, deps);
      try {
        r.installing?.addEventListener("statechange", () => {
          if (r.active && typeof (c as { dispatchEvent?: (e: Event) => boolean }).dispatchEvent === "function") {
            (c as { dispatchEvent: (e: Event) => boolean }).dispatchEvent(new Event("controllerchange"));
          }
        });
      } catch {}
      return r;
    })();
  }) as unknown;
  c.getRegistration = ((s?: string) => {
    return (async () => {
      const b = await readyVirtualBase(pageUrl, deps);
      const scope = s != null ? await decodeEngineArg(deps, s, b) : undefined;
      return b ? swShimGet(store, b, scope, deps) : undefined;
    })();
  }) as unknown;
  c.getRegistrations = (() => {
    return (async () => {
      const b = await readyVirtualBase(pageUrl, deps);
      return b ? swShimGetAll(store, b, deps) : [];
    })();
  }) as unknown;
  try {
    Object.defineProperty(c, "ready", {
      configurable: true,

      get: () =>
        readyVirtualBase(pageUrl, deps).then((b) => {
          const reg = b ? swShimGet(store, b, undefined, deps) : undefined;
          if (reg) return Promise.resolve(reg);
          return new Promise<VirtualRegistration>((resolve) => {
            readyWaiters.add({ store, pageUrl, deps, resolve });
          });
        }),
    });
  } catch {
  }
}
