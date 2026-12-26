import { existsSync } from "node:fs";
import { resolve } from "node:path";
import { defineConfig, type Plugin } from "vite";
import wasm from "vite-plugin-wasm";

function wasmGlueTestFallback(): Plugin {

  const glues = [
    { suffix: "rewriter_wasm/rewriter_wasm.js", real: "src/rewriter_wasm/rewriter_wasm.js", stub: "./src/rewriter_wasm_stub.ts" },
    { suffix: "seam_wasm/seam_wasm.js", real: "src/seam_wasm/seam_wasm.js", stub: "./src/seam_wasm_stub.ts" },
    { suffix: "adblock_wasm/adblock_wasm.js", real: "src/adblock_wasm/adblock_wasm.js", stub: "./src/adblock_wasm_stub.ts" },
    { suffix: "cookies_wasm/cookies_wasm.js", real: "src/cookies_wasm/cookies_wasm.js", stub: "./src/cookies_wasm_stub.ts" },
  ].map((g) => ({ ...g, realPath: resolve(process.cwd(), g.real), stubPath: resolve(process.cwd(), g.stub) }));
  return {
    name: "zl-wasm-glue-test-fallback",
    enforce: "pre",
    resolveId(id) {
      for (const g of glues) {
        if (!id.endsWith(g.suffix)) continue;
        if (existsSync(g.realPath)) return null;
        return g.stubPath;
      }
      return null;
    },
  };
}

function pslDataProdStub(): Plugin {
  const stubPath = resolve(process.cwd(), "./src/psl-data-empty.ts");
  return {
    name: "zl-psl-data-prod-stub",
    enforce: "pre",
    resolveId(id) {
      if (id === "./psl-data" || id.endsWith("/psl-data") || id.endsWith("/psl-data.ts")) {
        return stubPath;
      }
      return null;
    },
  };
}

export default defineConfig({
  plugins: [wasm(), ...(process.env.VITEST ? [wasmGlueTestFallback()] : [pslDataProdStub()])],

  define: {
    __ZL_LISTS_ORIGIN__: JSON.stringify(process.env.VITE_ZL_LISTS_ORIGIN ?? "https://raw.githubusercontent.com"),
  },

  base: "./",
  build: {

    rollupOptions: {
      input: {
        main: "index.html",
        devtools: "devtools.html",
        guestHost: "guest-host.html",
        sw: "src/sw.ts",
        evalrw: "src/evalrw.ts",
      },
      output: {
        entryFileNames: "[name].js",
        chunkFileNames: "[name].js",
        assetFileNames: "[name][extname]",
      },
    },
  },
});
