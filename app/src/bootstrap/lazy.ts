export function applyLazy(w: Record<string, unknown>): void {
  const addEvt = w.addEventListener as ((t: string, f: (ev: Event) => void) => void) | undefined;
  const nav = w.navigator as
    | { serviceWorker?: { controller?: unknown; addEventListener?: (t: string, f: (ev: MessageEvent) => void) => void } }
    | undefined;
  const sw = nav && nav.serviceWorker;
  const liveCtl = () =>
    ((w as { __zlSwCtl?: unknown }).__zlSwCtl || (sw && sw.controller)) as
      | { postMessage?: (m: unknown) => void }
      | undefined;
  const nativeEval = w.eval as ((s: string) => unknown) | undefined;
  const want = (name: string): void => {
    try {
      liveCtl()?.postMessage?.({ type: "zl:wantLazy", name });
    } catch {
    }
  };
  const stash: Record<string, unknown[]> = {};
  const waiters: Record<string, (() => void)[]> = {};
  const done = new Set<string>();
  const asked = new Set<string>();
  const ask = (name: string, cb?: () => void): void => {
    if (done.has(name)) {
      if (cb) try { cb(); } catch {}
      return;
    }
    if (cb) (waiters[name] ??= []).push(cb);
    if (asked.has(name)) return;
    asked.add(name);
    want(name);
  };
  try {
    Object.defineProperty(w, "__zlLazyAsk", { value: ask, configurable: true, enumerable: false });
  } catch {
  }
  if (!Object.prototype.hasOwnProperty.call(w, "__zlLazyShims")) {
    try {
      Object.defineProperty(w, "__zlLazyShims", { value: {}, configurable: true, enumerable: false, writable: true });
    } catch {
    }
  }
  const reg = (): Record<string, (replay?: unknown[], rawEval?: (s: string) => unknown) => void> | undefined =>
    (w as Record<string, unknown>).__zlLazyShims as Record<string, (replay?: unknown[], rawEval?: (s: string) => unknown) => void> | undefined;
  const install = (name: string): void => {
    if (done.has(name)) return;
    done.add(name);
    const f = reg()?.[name];
    if (typeof f === "function") {
      try {
        f(stash[name], nativeEval);
      } catch {
      }
    }
    delete stash[name];
    const list = waiters[name];
    delete waiters[name];
    if (list) for (const fn of list) try { fn(); } catch {}
  };
  const push = (name: string, ev: unknown, cap: number): void => {
    const a = (stash[name] ??= []);
    a.push(ev);
    if (a.length > cap) a.shift();
  };
  if (sw && liveCtl() && typeof sw.addEventListener === "function") {
    sw.addEventListener("message", (ev: MessageEvent) => {
      // resolve the live controller: a swap must not mute the listener
    const active =
      (w as { __zlSwCtl?: unknown }).__zlSwCtl || (sw && sw.controller) || null;
    if (!active || ev.source !== active) return;
      const m = ev.data as { type?: unknown; name?: unknown; code?: unknown } | null;
      if (!m || typeof m.type !== "string") return;
      if (m.type === "zl:lazy" && typeof m.name === "string" && typeof m.code === "string") {
        try {
          if (!reg()?.[m.name]) {
            let src: unknown = m.code;
            try {
              const tt = w.trustedTypes as { createPolicy?: (n: string, r: { createScript: (x: string) => string }) => { createScript: (x: string) => unknown } } | undefined;
              if (typeof tt?.createPolicy === "function") {
                const pol = (w.__zlLazyPol as { createScript: (x: string) => unknown } | undefined) ?? tt.createPolicy("rt-l", { createScript: (x: string) => x });
                try {
                  Object.defineProperty(w, "__zlLazyPol", { value: pol, configurable: true, enumerable: false, writable: true });
                } catch {}
                src = pol.createScript(m.code);
              }
            } catch {}
            (nativeEval ?? (w.eval as (s: unknown) => unknown))(src as string);
          }
          install(m.name);
        } catch {
          asked.delete(m.name);
          const list = waiters[m.name];
          delete waiters[m.name];
          if (list) for (const fn of list) try { fn(); } catch {}
        }
        return;
      }
      const route = (name: string) => {
        if (done.has(name)) try { reg()?.[name]?.([ev], nativeEval); } catch {}
        else { push(name, ev, 4); ask(name); }
      };
      if (m.type === "zl:engineUpdate") route("update");
      else if (m.type === "zl:erudaCtl") route("eruda");
    });
  }
  if (typeof addEvt === "function") {
    const onEvt = (ev: Event): void => {
      if (done.has("pageerr")) return;
      push("pageerr", ev, 8);
      ask("pageerr");
    };
    addEvt("error", onEvt);
    addEvt("unhandledrejection", onEvt);
  }
}
