import { existsSync, readFileSync } from "node:fs";
import { resolve } from "node:path";
import * as cookiesWasm from "./src/cookies_wasm/cookies_wasm.js";
import { attachCookiesWasmForTests } from "./src/cookies";
import type { CookiesWasmCore } from "./src/cookieswasm";

const wasmPath = resolve(process.cwd(), "src/cookies_wasm/cookies_wasm_bg.wasm");
if (existsSync(wasmPath)) {
  const mod = cookiesWasm as unknown as CookiesWasmCore & { initSync?: (bytes: { module: BufferSource }) => unknown };
  if (typeof mod.initSync === "function") {
    mod.initSync({ module: readFileSync(wasmPath) });
    (globalThis as Record<symbol, unknown>)[Symbol.for("__zlTestCookiesWasm")] = mod;
    attachCookiesWasmForTests(mod);
  }
}
