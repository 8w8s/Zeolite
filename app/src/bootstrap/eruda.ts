/* Eruda bridge: the controlling worker relays zl:erudaCtl carrying the
   eruda source (the worker fetches /eruda.js same-origin, because the
   page shim rewrites URL assignments in proxied documents). This shim
   runs the code in the page realm and inits eruda. Only messages from
   the controller are believed, same as findload. */
export function erudaHandler(w: Record<string, unknown>, ctl: unknown): (ev: MessageEvent) => void {
  return (ev: MessageEvent) => {
    // resolve the live controller: a swap must not mute the listener
    const nav = w.navigator as { serviceWorker?: { controller?: unknown } } | undefined;
    const sw = nav && nav.serviceWorker;
    const active = (w as { __zlSwCtl?: unknown }).__zlSwCtl || (sw && sw.controller) || ctl;
    if (!active || ev.source !== active) return;
    const m = ev.data as { type?: string; code?: string } | null;
    if (!m || m.type !== "zl:erudaCtl") return;
    const reply = (r: Record<string, unknown>): void => {
      try {
        const p = ev.ports && ev.ports[0];
        if (p) (p as MessagePort).postMessage(r);
      } catch {
        /* port detached */
      }
    };
    const wE = w as { eruda?: { init?: () => void; toggle?: () => void } };
    if (wE.eruda && typeof wE.eruda.toggle === "function") {
      try {
        wE.eruda.toggle();
      } catch {
        /* page realm threw */
      }
      reply({ ok: true, state: "toggled" });
      return;
    }
    const code = typeof m.code === "string" && m.code.length > 0 && m.code.length <= 4194304 ? m.code : "";
    if (!code) {
      reply({ ok: false, error: "no eruda code in zl:erudaCtl" });
      return;
    }
    if (typeof w.eval === "function") {
      try {
        (w.eval as (s: string) => unknown)(code);
        if (wE.eruda && typeof wE.eruda.init === "function") {
          try {
            wE.eruda.init();
          } catch {
            /* init threw */
          }
          reply({ ok: true, state: "loaded" });
        } else {
          reply({ ok: false, error: "eruda eval ran but did not register" });
        }
        return;
      } catch {
        /* page CSP may block eval; fall through to an inline script */
      }
    }
    const doc = w.document as
      | {
          head?: { appendChild(c: unknown): unknown } | null;
          createElement(t: string): unknown;
          querySelector(s: string): unknown;
        }
      | undefined;
    if (!doc || !doc.head || !doc.createElement) {
      reply({ ok: false, error: "no document in page realm" });
      return;
    }
    if (doc.querySelector("script[data-zl-eruda]")) {
      reply({ ok: true, state: "loading" });
      return;
    }
    const s = doc.createElement("script") as {
      setAttribute(n: string, v: string): void;
      textContent: string;
      onload: (() => void) | null;
      onerror: (() => void) | null;
    };
    s.setAttribute("data-zl-eruda", "1");
    s.textContent = code;
    const setTimeoutFn = w.setTimeout as (f: () => void, ms: number) => unknown;
    const clearTimeoutFn = w.clearTimeout as (t: unknown) => void;
    let settled = false;
    const finish = (r: Record<string, unknown>): void => {
      if (settled) return;
      settled = true;
      clearTimeoutFn(timer);
      reply(r);
    };
    const timer = setTimeoutFn(() => finish({ ok: false, error: "eruda script timed out (CSP?)" }), 10000);
    s.onload = () => {
      if (wE.eruda && typeof wE.eruda.init === "function") {
        try {
          wE.eruda.init();
        } catch {
          /* init threw */
        }
        finish({ ok: true, state: "loaded" });
      } else {
        finish({ ok: false, error: "eruda script ran but did not register" });
      }
    };
    s.onerror = () => finish({ ok: false, error: "eruda script blocked (CSP?)" });
    try {
      doc.head.appendChild(s);
      /* inline scripts run synchronously on append */
      if (wE.eruda && typeof wE.eruda.init === "function") s.onload();
    } catch {
      finish({ ok: false, error: "could not append eruda script" });
    }
  };
}

import { swOn } from "./siteid";

export function applyEruda(w: Record<string, unknown>): void {
  const nav = w.navigator as
    | { serviceWorker?: { controller?: unknown; addEventListener: (t: string, f: (ev: MessageEvent) => void) => void } }
    | undefined;
  const sw = nav && nav.serviceWorker;
  const live = (): unknown => (w as { __zlSwCtl?: unknown }).__zlSwCtl || (sw && sw.controller) || null;
  if (!live()) return;
  swOn(w, "message", (ev: MessageEvent) => {
    // resolve the live controller: a swap must not mute the listener
    const active = live();
    if (!active) return;
    erudaHandler(w, active)(ev);
  });
}
