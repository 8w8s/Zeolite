export type Asset = {
  name: string;
  path: string;
  mime: "script" | "wasm";
  resolve: "script" | "sibling" | "root";
};

export const ASSETS: readonly Asset[] = [
  { name: "service-worker", path: "", mime: "script", resolve: "script" },
  { name: "bootstrap", path: "bootstrap.js", mime: "script", resolve: "sibling" },
  { name: "codec", path: "codec.js", mime: "script", resolve: "sibling" },
  { name: "worker-prelude", path: "worker-prelude.js", mime: "script", resolve: "sibling" },
  { name: "rewriter-wasm", path: "rewriter_wasm_bg.wasm", mime: "wasm", resolve: "sibling" },
  { name: "seam-wasm", path: "seam_wasm_bg.wasm", mime: "wasm", resolve: "sibling" },
  { name: "adblock-wasm", path: "adblock_wasm_bg.wasm", mime: "wasm", resolve: "sibling" },
  { name: "cookies-wasm", path: "cookies_wasm_bg.wasm", mime: "wasm", resolve: "sibling" },
  { name: "cosmetics-runtime", path: "cosmetics-runtime.js", mime: "script", resolve: "sibling" },
  { name: "epoxy-js", path: "epoxy/epoxy.js", mime: "script", resolve: "root" },
  { name: "epoxy-wasm", path: "epoxy/epoxy.wasm", mime: "wasm", resolve: "root" },
];
