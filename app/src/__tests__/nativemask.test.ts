import { describe, expect, it } from "vitest";
import { lookLike, mark, nativeProxy } from "../bootstrap/nativemask";

const text = (f: unknown): string => Function.prototype.toString.call(f);

describe("nativemask", () => {
  it("a proxied native prints the original's text, not 'function ()'", () => {
    const p = nativeProxy(Object.getOwnPropertyNames, { apply: (t, th, a) => Reflect.apply(t, th, a) });
    expect(text(p)).toBe("function getOwnPropertyNames() { [native code] }");
    expect(text(new Proxy(Object.keys, {}))).toBe("function () { [native code] }");
  });

  it("a replacement getter takes the native's name, length and text", () => {
    const orig = Object.getOwnPropertyDescriptor(Map.prototype, "size")!.get!;
    const nd = { get size(): number { return 7; } };
    const g = Object.getOwnPropertyDescriptor(nd, "size")!.get!;
    lookLike(g, orig);
    expect(g.name).toBe("get size");
    expect(g.length).toBe(0);
    expect(text(g)).toBe("function get size() { [native code] }");
    expect("prototype" in g).toBe(false);
  });

  it("the patched toString is itself native-shaped and leaves unregistered functions alone", () => {
    mark(function x() {}, Math.max);
    const ts = Function.prototype.toString;
    expect(ts.name).toBe("toString");
    expect("prototype" in ts).toBe(false);
    expect(() => new (ts as unknown as new () => unknown)()).toThrow(TypeError);
    expect(text(ts)).toBe("function toString() { [native code] }");
    const mine = function mine(): number { return 1; };
    expect(text(mine)).toContain("return 1");
    expect(() => ts.call({})).toThrow(TypeError);
  });

  it("a wrapper of a wrapper keeps the first original's text", () => {
    const a = nativeProxy(Math.max, {});
    const b = nativeProxy(a, {});
    expect(text(b)).toBe("function max() { [native code] }");
  });
});
