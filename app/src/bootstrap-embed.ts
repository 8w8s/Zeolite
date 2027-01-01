import { applyEmbedSync } from "./bootstrap/embedsync";
import { runShim } from "./bootstrap/apply";

const w = window as unknown as Record<string, unknown>;
let reg = w.__zlLazyShims as Record<string, (replay?: unknown[]) => void> | undefined;
if (!reg) {
  reg = {};
  try {
    Object.defineProperty(w, "__zlLazyShims", { value: reg, configurable: true, enumerable: false, writable: true });
  } catch {
    w.__zlLazyShims = reg;
  }
}
reg.embedsync = (): void => {
  runShim("embedsync", applyEmbedSync, w);
};
