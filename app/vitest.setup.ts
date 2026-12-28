import { existsSync, readFileSync } from "node:fs";
import { resolve } from "node:path";
import * as cookiesWasm from "./src/cookies_wasm/cookies_wasm.js";
import { attachCookiesWasmForTests } from "./src/cookies";
import { attachSeamWasmForTests, type SeamWasm } from "./src/seam";
import type { CookiesWasmCore } from "./src/cookieswasm";

const cookiesWasmPath = resolve(process.cwd(), "src/cookies_wasm/cookies_wasm_bg.wasm");
if (existsSync(cookiesWasmPath)) {
  const mod = cookiesWasm as unknown as CookiesWasmCore & SeamWasm & { initSync?: (bytes: { module: BufferSource }) => unknown };
  if (typeof mod.initSync === "function") {
    mod.initSync({ module: readFileSync(cookiesWasmPath) });
    (globalThis as Record<symbol, unknown>)[Symbol.for("__zlTestCookiesWasm")] = mod;
    (globalThis as Record<symbol, unknown>)[Symbol.for("__zlTestSeamWasm")] = mod;
    attachCookiesWasmForTests(mod);
    attachSeamWasmForTests(mod);
  }
}
