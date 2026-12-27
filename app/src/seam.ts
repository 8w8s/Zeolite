import * as seamWasm from "./seam_wasm/seam_wasm.js";
import { fetchWithPrecache } from "./engine-precache";

export interface SeamWasm {
  planTranslation(raw: string, reportOnly: boolean): string;
  planEngineCsp(raw: string, docUrl: string): string;
  parseRulesKdl(body: string): string | null;
  parseSiteconfigKdl(body: string): string | null;
  redactSecrets(s: string): string;
  default(path?: unknown): Promise<unknown>;
}

type Seam = Omit<SeamWasm, "default">;

const TEST_SEAM_SYM = Symbol.for("__zlTestSeamWasm");
let seam: Seam | null = ((globalThis as Record<symbol, Seam | undefined>)[TEST_SEAM_SYM] ?? null);
let seamInit: Promise<void> | null = null;

export function attachSeamWasmForTests(core: Seam | null): void {
  seam = core;
}

export function initSeamWasm(): Promise<void> {
  if (!seamInit) {
    seamInit = (async () => {
      const mod = seamWasm as unknown as SeamWasm;
      await mod.default({ module_or_path: await fetchWithPrecache(new URL("seam_wasm_bg.wasm", self.location.href)) });
      seam = mod;
    })();
  }
  return seamInit;
}

export function activeSeam(): Seam | null {
  return seam;
}

export function requireSeam(): Seam {
  if (!seam) throw new Error("zeolite: seam wasm not initialized");
  return seam;
}
