import { beforeEach, describe, expect, it } from "vitest";
import { installIEval } from "../bootstrap/evalshim";

function harness(rg: (s: string, frame?: boolean, sentinel?: boolean) => string) {
  const w: Record<string, unknown> = {
    eval: (s: string) => (0, eval)(s),
    Function,
  };
  const wrapped = installIEval(w, false, () => rg);
  if (!wrapped) throw new Error("installIEval returned null");
  return wrapped;
}

beforeEach(() => {
  delete (globalThis as Record<string, unknown>).__zlRuns;
});

describe("eval shim never runs a script twice (#270)", () => {
  it("propagates a runtime SyntaxError instead of re-running unrewritten", () => {
    const w = harness((s) => s);
    expect(() =>
      w("globalThis.__zlRuns = (globalThis.__zlRuns || 0) + 1; JSON.parse('{');"),
    ).toThrow(SyntaxError);
    expect((globalThis as Record<string, unknown>).__zlRuns).toBe(1);
  });

  it("still falls back to the original source when the rewrite does not parse", () => {
    const w = harness(() => "function (");
    expect(w("globalThis.__zlRuns = 1;")).toBe(1);
    expect((globalThis as Record<string, unknown>).__zlRuns).toBe(1);
  });
});

