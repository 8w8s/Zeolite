import * as adblockWasm from "./adblock_wasm/adblock_wasm.js";
import { fetchWithPrecache } from "./engine-precache";

export interface WasmAdblockLike {
  check_network(url: string, source: string, cpt: string, method: string): string | null | undefined;
  cosmetic(url: string): string;
  hidden_css(url: string, classes_json: string, ids_json: string): string;
  input_rules(): number;

  canary_blocks(): boolean;
}
export interface AdblockWasmGlue {
  WasmAdblock: new (listsJson: string) => WasmAdblockLike;
  default(path?: unknown): Promise<unknown>;
}
let glueInit: Promise<AdblockWasmGlue> | null = null;

export function initAdblockWasm(): Promise<AdblockWasmGlue> {
  if (!glueInit) {
    glueInit = (async () => {
      const mod = adblockWasm as unknown as AdblockWasmGlue;
      await mod.default({ module_or_path: await fetchWithPrecache(new URL("adblock_wasm_bg.wasm", self.location.href)) });
      return mod;
    })().catch((err) => {
      glueInit = null; // allow retry after transient failure
      throw err;
    });
  }
  return glueInit;
}
