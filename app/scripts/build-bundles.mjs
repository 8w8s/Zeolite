import { build } from "esbuild";

const buildId = process.env.VITE_ZEOLITE_BUILD_ID || String(Math.floor(Date.now() / 1000));

const iifeEntries = [
  ["src/bootstrap.ts", "dist/bootstrap.js"],
  ["src/bootstrap-eval.ts", "dist/bootstrap-eval.js"],
  ["src/bootstrap-postmsg.ts", "dist/bootstrap-postmsg.js"],
  ["src/bootstrap-embed.ts", "dist/bootstrap-embed.js"],
  ["src/bootstrap-swshim.ts", "dist/bootstrap-swshim.js"],
  ["src/worker-prelude.ts", "dist/worker-prelude.js"],
  ["src/finder.ts", "dist/finder.js"],
  ["src/lazy-shims.ts", "dist/lazy-shims.js"],
  ["src/dominspect.ts", "dist/dominspect.js"],
  ["src/cosmetics-runtime.ts", "dist/cosmetics-runtime.js"],
];

await Promise.all([
  ...iifeEntries.map(([entry, outfile]) =>
    build({
      entryPoints: [entry],
      bundle: true,
      minify: true,
      target: "es2022",
      legalComments: "none",
      drop: ["debugger"],
      format: "iife",
      outfile,
    }),
  ),
  build({
    entryPoints: ["src/rewrite-worker.ts"],
    bundle: true,
    minify: true,
    target: "es2022",
    legalComments: "none",
    drop: ["debugger"],
    format: "esm",
    define: { "import.meta.env.VITE_ZEOLITE_BUILD_ID": JSON.stringify(buildId) },
    outfile: "dist/rewrite-worker.js",
  }),
]);
