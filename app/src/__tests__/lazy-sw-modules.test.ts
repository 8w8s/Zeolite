import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";
import { ASSETS as ENGINE_ASSETS } from "../engine-assets";
import { ASSETS as DOCTOR_ASSETS } from "../doctor";
import { EXT_CONTROL_TYPES as SPLIT_EXT_TYPES } from "../extensions/control-types";
import { EXT_CONTROL_TYPES as FULL_EXT_TYPES } from "../extensions/control";

describe("lazy SW module boundaries", () => {
  it("keeps diagnostic and extension control modules off the eager control.ts graph", () => {
    const src = readFileSync(resolve(__dirname, "../control.ts"), "utf8");
    const eagerValueImports = src
      .split("\n")
      .filter((line) => /^import\s+(?!type\b)/.test(line.trim()));

    for (const mod of ["./doctor", "./compat-debugger", "./recording", "./eruda", "./extensions/control"]) {
      const hit = eagerValueImports.find((line) => line.includes(`"${mod}"`));
      expect(hit, `unexpected eager import of ${mod}`).toBeUndefined();
    }
  });

  it("keeps engine-precache.ts decoupled from doctor.ts", () => {
    const src = readFileSync(resolve(__dirname, "../engine-precache.ts"), "utf8");
    expect(src).not.toContain('from "./doctor"');
    expect(src).toContain('from "./engine-assets"');
  });

  it("preserves identical re-exports for ASSETS and EXT_CONTROL_TYPES", () => {
    expect(DOCTOR_ASSETS).toBe(ENGINE_ASSETS);
    expect(FULL_EXT_TYPES).toBe(SPLIT_EXT_TYPES);
  });
});
