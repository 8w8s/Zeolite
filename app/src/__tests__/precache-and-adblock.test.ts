import { describe, expect, it } from "vitest";
import fs from "node:fs";
import path from "node:path";

describe("precache, adblockwasm, and wisp-auth regression guards", () => {
  it("guards Menura INFO extensions and opcodes on negotiated subprotocol", () => {
    const src = fs.readFileSync(path.resolve(__dirname, "../wisp-auth.ts"), "utf8");
    expect(src).toContain("this.protocol !== MENURA_SUBPROTOCOL");
  });

  it("uses default cache mode in engine precache warm", () => {
    const src = fs.readFileSync(path.resolve(__dirname, "../engine-precache.ts"), "utf8");
    expect(src).toContain('cache: "default"');
  });

  it("clears glueInit on transient adblock WASM load error", () => {
    const src = fs.readFileSync(path.resolve(__dirname, "../adblockwasm.ts"), "utf8");
    expect(src).toContain("glueInit = null;");
  });
});
