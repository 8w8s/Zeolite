import { applyNavGuard } from "../bootstrap/navguard";
import { describe, expect, it } from "vitest";
import { installToString, nativeFn, nativeGetter, nativeSetter, nativeValue, unrewriteSource } from "../bootstrap/native";
import { presentSurface, snapshotSurface } from "../bootstrap/present";

const isNative = (f: unknown): boolean => String(f).includes("[native code]");

describe("native presentation", () => {
  it("presents a method and keeps this dynamic", () => {
    const impl = function (this: any, a: number, b: number) {
      return this.v + a + b;
    };
    const f = nativeFn(impl, "add", 2);
    expect(f.name).toBe("add");
    expect(f.length).toBe(2);
    expect(isNative(f)).toBe(true);
    expect(String(f)).not.toContain("this.v");
    expect(f.call({ v: 1 }, 2, 3)).toBe(6);
  });

  it("presents a getter and setter", () => {
    const g = nativeGetter("x", function (this: any) {
      return this.v;
    });
    const s = nativeSetter("x", function (this: any, v: any) {
      this.v = v;
    });
    expect(g).not.toBeNull();
    expect(s).not.toBeNull();
    expect(g!.name).toBe("get x");
    expect(s!.name).toBe("set x");
    expect(isNative(g)).toBe(true);
    expect(isNative(s)).toBe(true);
    const o: any = { v: 3 };
    expect(g!.call(o)).toBe(3);
    s!.call(o, 9);
    expect(o.v).toBe(9);
  });

  it("presents a constructor and keeps instanceof", () => {
    class Ch {
      constructor(public t: string) {}
    }
    const C = nativeValue(Ch, "BroadcastChannel", 1);
    expect(C.name).toBe("BroadcastChannel");
    expect(C.length).toBe(1);
    expect(isNative(C)).toBe(true);
    expect(new (C as any)("t") instanceof Ch).toBe(true);
  });

  it("presents surfaces installed after the snapshot", () => {
    function El(): void {}
    El.prototype.getAttribute = function getAttribute(this: any, n: string) {
      return "n:" + n;
    };
    const w: any = { Element: El };
    const holder = {
      get parent(): any {
        return w;
      },
    };
    const nativeParent = Object.getOwnPropertyDescriptor(holder, "parent")!.get!;
    Object.defineProperty(w, "parent", { configurable: true, get: nativeParent });
    snapshotSurface(w);
    El.prototype.getAttribute = function (this: any, n: string) {
      return "e:" + n;
    };
    Object.defineProperty(w, "parent", { configurable: true, get: () => w });
    presentSurface(w);
    const d = Object.getOwnPropertyDescriptor(El.prototype, "getAttribute")!;
    expect(typeof d.value).toBe("function");
    expect(d.value.name).toBe("getAttribute");
    expect(d.value.length).toBe(1);
    expect(isNative(d.value)).toBe(true);
    expect(d.value.call({}, "z")).toBe("e:z");
    const p = Object.getOwnPropertyDescriptor(w, "parent")!;
    expect(p.get!.name).toBe("get parent");
    expect(isNative(p.get)).toBe(true);
    expect(p.get!.call(w)).toBe(w);
  });

  it("restores exact native function names and strips rewrite wrappers in toString", () => {
    const f = nativeFn(() => 1, "fetch", 1);
    const g = nativeGetter("URL", () => "https://accounts.google.com")!;
    function FakeFn() {}
    FakeFn.prototype.toString = Function.prototype.toString;
    installToString({ Function: FakeFn });
    expect(FakeFn.prototype.toString.call(f)).toBe("function fetch() { [native code] }");
    expect(FakeFn.prototype.toString.call(g)).toBe("function get URL() { [native code] }");
    expect(FakeFn.prototype.toString.call(FakeFn.prototype.toString)).toBe("function toString() { [native code] }");
    expect(
      unrewriteSource('function x(o,k){return o[__zlP((k))]&&o[Symbol.for("__zlEval")](__zlRG(k))}'),
    );
    expect(
      unrewriteSource('function x(o,k){return o[__zlP((k),o)]}'),
    ).toBe('function x(o,k){return o[k]}');
    expect(
      unrewriteSource('function x(o,k){return o[__zlP((k))]&&o[Symbol.for("__zlEval")](__zlRG(k))}'),
    ).toBe("function x(o,k){return o[k]&&o.eval(k)}");
  });

  it("preserves Worker and SharedWorker constructor names", () => {
    class Worker { constructor(public u: string) {} }
    class SharedWorker { constructor(public u: string) {} }
    const w: any = { Worker, SharedWorker };
    snapshotSurface(w);
    w.Worker = class X { constructor(public u: string) {} };
    w.SharedWorker = class Y { constructor(public u: string) {} };
    presentSurface(w);
    expect(w.Worker.name).toBe("Worker");
    expect(w.SharedWorker.name).toBe("SharedWorker");
    expect(isNative(w.Worker)).toBe(true);
    expect(isNative(w.SharedWorker)).toBe(true);
  });

  it("masks child-realm contentDocument and installs Function.prototype.toString on guardChild", () => {
    const childFnProto = { toString: Function.prototype.toString };
    const childIfrProto: Record<string, any> = { get contentDocument() { return null; } };
    const childWin: Record<string, any> = {
      Function: { prototype: childFnProto },
      HTMLIFrameElement: { prototype: childIfrProto },
      Document: { prototype: { write() {} } },
      addEventListener() {},
      removeEventListener() {},
      location: { href: "about:blank", origin: "https://engine.test" },
      document: { baseURI: "https://engine.test/" },
    };
    childWin.document.defaultView = childWin;
    childWin.window = childWin;

    const parentFnProto = { toString: Function.prototype.toString };
    const parentIfrProto: Record<string, any> = { get contentDocument() { return childWin.document; } };
    const parentWin: Record<string, any> = {
      Function: { prototype: parentFnProto },
      HTMLIFrameElement: { prototype: parentIfrProto },
      Document: { prototype: { write() {} } },
      location: { href: "https://engine.test/", origin: "https://engine.test" },
      document: {},
    };
    parentWin.top = parentWin;
    childWin.top = parentWin;

    snapshotSurface(parentWin);
    applyNavGuard(parentWin, "https://www.roblox.com/", "https://engine.test");
    presentSurface(parentWin);

    const frame = Object.assign(Object.create(parentIfrProto), { addEventListener() {} });
    void frame.contentDocument;

    const parentGet = Object.getOwnPropertyDescriptor(parentIfrProto, "contentDocument")!.get!;
    const childGet = Object.getOwnPropertyDescriptor(childIfrProto, "contentDocument")!.get!;
    expect(childFnProto.toString.call(parentGet)).toBe("function get contentDocument() { [native code] }");
    expect(childFnProto.toString.call(childGet)).toBe("function get contentDocument() { [native code] }");
  });
  it("leaves pending engine-routed child postMessage to its own bootstrap", () => {
    const childFnProto = { toString: Function.prototype.toString };
    const originalChildFnToString = childFnProto.toString;
    const childIfrProto: Record<string, any> = { get contentDocument() { return null; } };
    const originalChildDocGet = Object.getOwnPropertyDescriptor(childIfrProto, "contentDocument")!.get;
    const nativePostMessage = function postMessage() {};
    const childWin: Record<string, any> = {
      Function: { prototype: childFnProto },
      HTMLIFrameElement: { prototype: childIfrProto },
      Document: { prototype: { write() {} } },
      addEventListener() {},
      removeEventListener() {},
      postMessage: nativePostMessage,
      location: { href: "about:blank", origin: "https://engine.test" },
      document: { baseURI: "https://engine.test/j/parent" },
    };
    childWin.document.defaultView = childWin;
    childWin.window = childWin;

    const parentFnProto = { toString: Function.prototype.toString };
    const parentIfrProto: Record<string, any> = {
      get contentDocument() { return childWin.document; },
      get contentWindow() { return childWin; },
    };
    const parentWin: Record<string, any> = {
      Function: { prototype: parentFnProto },
      HTMLIFrameElement: { prototype: parentIfrProto },
      Document: { prototype: { write() {} } },
      location: { href: "https://engine.test/j/parent", origin: "https://engine.test" },
      document: {},
    };
    parentWin.top = parentWin;
    parentWin.parent = parentWin;
    childWin.top = parentWin;
    childWin.parent = parentWin;

    const frame = Object.assign(Object.create(parentIfrProto), {
      addEventListener() {},
      src: "https://engine.test/j/child",
      getAttribute(name: string) { return name === "src" ? this.src : null; },
    });
    childWin.frameElement = frame;

    snapshotSurface(parentWin);
    applyNavGuard(parentWin, "https://www.roblox.com/", "https://engine.test");
    presentSurface(parentWin);
    void frame.contentDocument;

    expect(childWin.postMessage).toBe(nativePostMessage);
    expect(Object.getOwnPropertyDescriptor(childIfrProto, "contentDocument")!.get).toBe(originalChildDocGet);
    expect(childFnProto.toString).toBe(originalChildFnToString);
  });

});
