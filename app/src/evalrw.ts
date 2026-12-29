import init, { rewriteGlobals, rewriteGlobalsDynamic, rewriteGlobalsFrame, rewriteGlobalsSentinel } from "./rewriter_wasm/rewriter_wasm.js";

init().then(
  () => {

    const g = globalThis as unknown as Record<string, unknown>;
    const realmFrame = (): boolean => {
      try {
        const p = g.parent as Record<string, unknown> | undefined;
        return !!p && (p as object) !== (g as object) && "__zl" in p;
      } catch {
        return false;
      }
    };
    const realmSentinel = (): boolean => {
      try {
        return g.__zlAnc !== undefined;
      } catch {
        return false;
      }
    };
    const rg = (js: unknown, frame?: boolean, sentinel?: boolean): unknown => {
      if (typeof js !== "string") return js;
      const src = js;
      if (src.indexOf("__zlP((") !== -1) return js;
      try {
        const isSent = sentinel ?? realmSentinel();
        const isFrm = frame ?? realmFrame();
        if (typeof rewriteGlobalsDynamic === "function") {
          return rewriteGlobalsDynamic(src, isFrm, isSent);
        }
        return isSent
          ? rewriteGlobalsSentinel(src)
          : isFrm
            ? rewriteGlobalsFrame(src)
            : rewriteGlobals(src);
      } catch {
        return js;
      }
    };
    try {

      Object.defineProperty(globalThis, "__zlRG", {
        value: rg,
        configurable: true,
        enumerable: false,
      });
    } catch {
    }
  },
  (err: unknown) => {
    try { (globalThis as Record<string, unknown>).__zlRGErr = String(err); } catch {}
  },
);
