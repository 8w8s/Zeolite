import { swShimApply } from "./swshim";

const w = window as unknown as Record<string, unknown>;
const reg = ((w.__zlLazyShims as Record<string, (replay?: unknown[]) => void> | undefined) ??= {});
reg.swshim = (): void => {
  const cfg = w.__zlSwShimCfg as Parameters<typeof swShimApply> | undefined;
  if (!cfg) return;
  try {
    delete w.__zlSwShimCfg;
  } catch {
  }
  swShimApply(...cfg);
};
