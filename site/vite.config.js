import { defineConfig } from "vite";

export default defineConfig({
  base: "./",
  build: {
    outDir: "dist",
    emptyOutDir: true,
    cssCodeSplit: false,
    rollupOptions: {
      input: "src/main.js",
      output: {
        entryFileNames: "assets/wiki.js",
        chunkFileNames: "assets/[name].js",
        assetFileNames: "assets/wiki[extname]"
      }
    }
  }
});
