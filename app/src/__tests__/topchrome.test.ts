import { describe, expect, it } from "vitest";
import { initScript } from "../pageload";

describe("top-level chrome", () => {
  it("emits no chrome scripts by default", () => {
    const out = initScript("https://example.com/a", null);
    expect(out).not.toContain("__zlTopExit");
    expect(out).not.toContain("__zlTopUrl");
  });

  it("emits the exit helper before the page init", () => {
    const out = initScript(
      "https://example.com/a",
      null,
      "native",
      "off",
      "off",
      false,
      "off",
      "off",
      "off",
      "off",
      "",
      "off",
      { js: "document.title='chrome'", url: "https://example.com/a", origin: "https://engine.example" },
    );
    expect(out).toContain("__zlTopExit");
    expect(out).toContain("__zlTopUrl");
    expect(out).toContain("zlTopClear=1");
    expect(out).toContain("document.title='chrome'");
    expect(out.indexOf("__zlTopExit")).toBeLessThan(out.indexOf("window.__ZL="));
  });
});
