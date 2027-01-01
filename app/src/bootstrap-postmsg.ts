import { applyAncestorStrings, applyPostMessage, applySenderShim, hookSubcontext, pendingProxiedFrame, recordShadowRoot } from "./bootstrap/postmsg";
import { applyVirtualOrigin } from "./bootstrap/vorigin";
import { runShim } from "./bootstrap/apply";

const w = window as unknown as Record<string, unknown>;
const ZL = (w.__ZL as { rawFrame?: "on"; locationOrigin?: "virtual" } | undefined) ?? {};

try {
  Object.defineProperty(w, "__zlPostHooks", {
    value: { applySenderShim, hookSubcontext, pendingProxiedFrame, recordShadowRoot },
    configurable: true,
    enumerable: false,
  });
} catch {}
runShim("postmsg", applyPostMessage, w, ZL.rawFrame === "on");
runShim("ancstr", applyAncestorStrings, w);
runShim("vorigin", applyVirtualOrigin, w);

const bridge = w.__zlPostBridge as { presentSurface?: (win: Record<string, unknown>) => void } | undefined;
if (bridge?.presentSurface) {
  try {
    bridge.presentSurface(w);
  } catch {
  }
  try {
    delete w.__zlPostBridge;
  } catch {
  }
}

if (ZL.locationOrigin === "virtual") {
  try { document.currentScript?.remove(); } catch {}
  try {
    for (const l of Array.from(document.querySelectorAll('link[rel="preload"][href*="rewriter_wasm_bg.wasm"]'))) {
      l.remove();
    }
  } catch {}
}
