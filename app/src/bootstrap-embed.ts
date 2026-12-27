import { applyEmbedSync } from "./bootstrap/embedsync";
import { runShim } from "./bootstrap/apply";

const w = window as unknown as Record<string, unknown>;
const reg = ((w.__zlLazyShims as Record<string, (replay?: unknown[]) => void> | undefined) ??= {});
reg.embedsync = (): void => {
  runShim("embedsync", applyEmbedSync, w);
};
