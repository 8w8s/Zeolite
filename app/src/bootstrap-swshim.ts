import { swShimApply } from "./swshim";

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
reg.swshim = (): void => {
  const cfg = w.__zlSwShimCfg as Parameters<typeof swShimApply> | undefined;
  if (!cfg) return;
  try {
    delete w.__zlSwShimCfg;
  } catch {
  }
  swShimApply(...cfg);
};
