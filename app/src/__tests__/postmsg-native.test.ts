import { describe, expect, it } from "vitest";
import { applyPostMessage, mintChildProxy, patchRawChildPm } from "../bootstrap/postmsg";

const ENGINE = "https://engine.example";

function realm(): Record<string, any> {
  const w: Record<string, any> = {
    location: { origin: ENGINE, href: ENGINE + "/" },
    postMessage: () => {},
    addEventListener: () => {},
  };
  w.window = w;
  w.parent = w;
  return w;
}

function looksNative(fn: any): void {
  expect(Function.prototype.toString.call(fn)).toContain("[native code]");
  expect(Function.prototype.toString.call(fn)).not.toContain("__zl");
  expect(fn.name).toBe("postMessage");
  expect(fn.length).toBe(1);
}

describe("postMessage wrappers present as native", () => {
  it("window.postMessage keeps name, arity and string form", () => {
    const w = realm();
    applyPostMessage(w);
    looksNative(w.postMessage);
  });

  it("a raw child window reads the same way", () => {
    const c = realm();
    patchRawChildPm(c, ENGINE);
    looksNative(c.postMessage);
  });

  it("a child proxy hands out one stable native-looking sender", () => {
    const c = realm();
    const px = mintChildProxy(ENGINE, c)!;
    expect(px).toBeTruthy();
    looksNative(px.postMessage);
    expect(px.postMessage).toBe(px.postMessage);
  });
});
