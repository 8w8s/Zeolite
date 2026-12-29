export function findLoadHandler(w: Record<string, unknown>, sw: { controller?: unknown }, rawEval?: (s: string) => unknown): (ev: MessageEvent) => void {
  return (ev: MessageEvent) => {
    // resolve the live controller: a swap must not mute the listener
    const active =
      (w as { __zlSwCtl?: unknown }).__zlSwCtl || (sw && sw.controller) || null;
    if (!active || ev.source !== active) return;
    const m = ev.data as { type?: string; code?: string };
    if (!m) return;

    const inspect = m.type === "zl:domInspectCtl" && typeof m.code === "string";
    if (!inspect && m.type !== "zl:findLoad") return;
    const g = inspect ? "__zlDomInspect" : "__zlFind";
    let fresh = false;
    try {
      if (typeof w[g] !== "function") {
        (rawEval ?? (w.eval as (s: string) => unknown))(m.code ?? "");
        fresh = true;
      }
    } catch {  }
    const h = w[g] as ((ev: MessageEvent) => void) | undefined;

    if (inspect && !fresh) return;
    if (typeof h === "function") {
      try {
        h(ev);
      } catch {  }
    }
  };
}

export function applyFindLoad(w: Record<string, unknown>): void {
  const nav = w.navigator as
    | {
        serviceWorker?: {
          controller?: unknown;
          addEventListener: (t: string, f: (ev: MessageEvent) => void) => void;
        };
      }
    | undefined;
  const sw = nav && nav.serviceWorker;

  const ctl = (w as unknown as { __zlSwCtl?: unknown }).__zlSwCtl || (sw && sw.controller);
  if (!sw || !ctl) return;
  sw.addEventListener("message", findLoadHandler(w, sw));
}
