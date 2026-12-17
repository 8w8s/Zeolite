import { describe, expect, it, vi } from "vitest";
import { applySCTextShim } from "../bootstrap/sctextshim";

type AnyRecord = Record<string, unknown>;

function descriptor(): PropertyDescriptor {
  return {
    get(this: AnyRecord) {
      return this.stored as string;
    },
    set(this: AnyRecord, v: unknown) {
      this.stored = String(v);
    },
    configurable: true,
    enumerable: true,
  };
}

function makeWin(sub = false) {
  class FakeNode {
    stored = "";
  }
  Object.defineProperty(FakeNode.prototype, "textContent", descriptor());
  class FakeScript extends FakeNode {
    type = "";
  }
  Object.defineProperty(FakeScript.prototype, "textContent", descriptor());
  Object.defineProperty(FakeScript.prototype, "text", descriptor());
  const w: AnyRecord = { Node: FakeNode, HTMLScriptElement: FakeScript };
  w.top = sub ? { other: true } : w;
  const rename = vi.fn((js: string) => js.replace(/\blocation\b/g, "__zl"));
  w.__zlRG = rename;
  return { w, FakeNode, FakeScript, rename };
}

function accSet(proto: object, key: string) {
  return Object.getOwnPropertyDescriptor(proto, key)?.set;
}

describe("applySCTextShim (the #708 script-text lane)", () => {
  it("installs nothing when the site gate is off", () => {
    const { w, FakeScript } = makeWin();
    const before = accSet(FakeScript.prototype, "textContent");
    applySCTextShim(w, "native", "on");
    expect(w.__zlSCTShim).toBeUndefined();
    expect(accSet(FakeScript.prototype, "textContent")).toBe(before);
  });

  it("installs nothing when eval-shim is off (the run-18 default disarm)", () => {
    const { w } = makeWin();
    applySCTextShim(w, "virtual", "off");
    applySCTextShim(w, "virtual", undefined);
    expect(w.__zlSCTShim).toBeUndefined();
  });

  it("arms under its own script-text key with the eval-shim key off", () => {
    const { w, FakeScript, rename } = makeWin();
    applySCTextShim(w, "virtual", "off", "on");
    expect(w.__zlSCTShim).toBe(true);
    const s = new FakeScript() as unknown as AnyRecord;
    s.textContent = "location.href;";
    expect(s.stored).toBe("__zl.href;");
    expect(rename).toHaveBeenCalledTimes(1);
  });

  it("stays off for script-text off on a native origin", () => {
    const { w } = makeWin();
    applySCTextShim(w, "native", undefined, "on");
    applySCTextShim(w, "virtual", undefined, "off");
    expect(w.__zlSCTShim).toBeUndefined();
  });

  it("covers script innerText and leaves other elements alone", () => {
    const { w, FakeNode, FakeScript } = makeWin();
    class FakeEl extends FakeNode {}
    Object.defineProperty(FakeEl.prototype, "innerText", descriptor());
    class FakeScriptEl extends FakeScript {}
    Object.setPrototypeOf(FakeScriptEl.prototype, FakeEl.prototype);
    w.HTMLElement = FakeEl;
    w.HTMLScriptElement = FakeScriptEl;
    applySCTextShim(w, "virtual", undefined, "on");
    const s = new FakeScriptEl() as unknown as AnyRecord;
    s.innerText = "location.href";
    expect(s.stored).toBe("__zl.href");
    expect(s.innerText).toBe("location.href");
    const d = new FakeEl() as unknown as AnyRecord;
    d.innerText = "location.href";
    expect(d.stored).toBe("location.href");
  });

  it("renames script text on set, returns the original on read", () => {
    const { w, FakeScript, rename } = makeWin();
    applySCTextShim(w, "virtual", "on");
    const s = new FakeScript() as unknown as AnyRecord;
    s.textContent = "location.href;";
    expect(s.stored).toBe("__zl.href;");
    expect(s.textContent).toBe("location.href;");
    expect(rename).toHaveBeenCalledWith("location.href;", false);
  });

  it("renames through the text alias with a shared read-back", () => {
    const { w, FakeScript } = makeWin();
    applySCTextShim(w, "virtual", "on");
    const s = new FakeScript() as unknown as AnyRecord;
    s.text = "location.x";
    expect(s.stored).toBe("__zl.x");
    expect(s.text).toBe("location.x");
    expect(s.textContent).toBe("location.x");
  });

  it("leaves non-script nodes byte-identical", () => {
    const { w, FakeNode, rename } = makeWin();
    applySCTextShim(w, "virtual", "on");
    const n = new FakeNode() as unknown as AnyRecord;
    n.textContent = "location.href";
    expect(n.stored).toBe("location.href");
    expect(rename).not.toHaveBeenCalled();
  });

  it("fails closed when the renamer throws", () => {
    const { w, FakeScript } = makeWin();
    applySCTextShim(w, "virtual", "on");
    w.__zlRG = () => {
      throw new Error("boom");
    };
    const s = new FakeScript() as unknown as AnyRecord;
    s.textContent = "location.href";
    expect(s.stored).toBe("location.href");
  });

  it("fails closed before the renamer publishes", () => {
    const { w, FakeScript, rename } = makeWin();
    applySCTextShim(w, "virtual", "on");
    delete w.__zlRG;
    const s = new FakeScript() as unknown as AnyRecord;
    s.textContent = "location.href";
    expect(s.stored).toBe("location.href");
    expect(rename).not.toHaveBeenCalled();
  });

  it("passes non-string and empty values natively", () => {
    const { w, FakeScript, rename } = makeWin();
    applySCTextShim(w, "virtual", "on");
    const s = new FakeScript() as unknown as AnyRecord;
    s.textContent = null;
    expect(s.stored).toBe("null");
    s.textContent = "";
    expect(s.stored).toBe("");
    expect(rename).not.toHaveBeenCalled();
  });

  it("skips data-block script types", () => {
    const { w, FakeScript, rename } = makeWin();
    applySCTextShim(w, "virtual", "on");
    const s = new FakeScript() as unknown as AnyRecord;
    s.type = "application/json";
    s.textContent = "location.href";
    expect(s.stored).toBe("location.href");
    expect(rename).not.toHaveBeenCalled();
    s.type = "module";
    s.textContent = "location.href";
    expect(s.stored).toBe("__zl.href");
  });

  it("rides the frame flag in a subframe realm", () => {
    const { w, FakeScript, rename } = makeWin(true);
    applySCTextShim(w, "virtual", "on");
    const s = new FakeScript() as unknown as AnyRecord;
    s.textContent = "location.href";
    expect(rename).toHaveBeenCalledWith("location.href", true);
  });

  it("is once per realm", () => {
    const { w, FakeScript } = makeWin();
    applySCTextShim(w, "virtual", "on");
    const after = accSet(FakeScript.prototype, "textContent");
    applySCTextShim(w, "virtual", "on");
    expect(accSet(FakeScript.prototype, "textContent")).toBe(after);
  });

  it("keeps the descriptor an accessor", () => {
    const { w, FakeScript } = makeWin();
    applySCTextShim(w, "virtual", "on");
    const d = Object.getOwnPropertyDescriptor(FakeScript.prototype, "textContent");
    expect(typeof d?.get).toBe("function");
    expect(typeof d?.set).toBe("function");
    expect(d?.configurable).toBe(true);
  });

  it("stores nothing when the rename changes nothing", () => {
    const { w, FakeScript } = makeWin();
    applySCTextShim(w, "virtual", "on");
    const s = new FakeScript() as unknown as AnyRecord;
    s.textContent = "plain";
    expect(s.stored).toBe("plain");
    expect(s.textContent).toBe("plain");
  });

  it("falls back to the Node.prototype trap when the script prototype lacks the own accessor", () => {

    class FakeNode {
      stored = "";
      type = "";
    }
    Object.defineProperty(FakeNode.prototype, "textContent", descriptor());
    class FakeScript extends FakeNode {}
    const w: AnyRecord = { Node: FakeNode, HTMLScriptElement: FakeScript };
    const rename = vi.fn((js: string) => js.replace(/\blocation\b/g, "__zl"));
    w.__zlRG = rename;
    applySCTextShim(w, "virtual", "on");
    const s = new FakeScript() as unknown as AnyRecord;
    s.textContent = "location.href";
    expect(s.stored).toBe("__zl.href");
    const n = new FakeNode() as unknown as AnyRecord;
    n.textContent = "location.href";
    expect(n.stored).toBe("location.href");
    expect(rename).toHaveBeenCalledTimes(1);
  });
  it("rewrites a TrustedScript and hands the setter a TrustedScript back", () => {
    const { w, FakeScript } = makeWin();
    class TS {
      constructor(public v: string) {}
      toString() {
        return this.v;
      }
    }
    const created: string[] = [];
    w.trustedTypes = {
      isScript: (v: unknown) => v instanceof TS,
      createPolicy: () => ({
        createScript: (x: string) => {
          created.push(x);
          return new TS(x);
        },
      }),
    };
    applySCTextShim(w, "virtual", "off", "on");
    const s = new FakeScript() as unknown as AnyRecord;
    s.textContent = new TS("location.href");
    expect(s.stored).toBe("__zl.href");
    expect(created).toEqual(["location.href".replace("location", "__zl")]);
    expect(s.textContent).toBe("location.href");
  });

  it("passes a TrustedScript through untouched when no policy can be minted", () => {
    const { w, FakeScript } = makeWin();
    class TS {
      toString() {
        return "location.href";
      }
    }
    const ts = new TS();
    w.trustedTypes = {
      isScript: (v: unknown) => v instanceof TS,
      createPolicy: () => {
        throw new TypeError("blocked by CSP");
      },
    };
    applySCTextShim(w, "virtual", "off", "on");
    const s = new FakeScript() as unknown as AnyRecord;
    s.textContent = ts;
    expect(s.stored).toBe("location.href");
  });

  it("traps innerText on the script prototype itself, not only HTMLElement", () => {
    const { w, FakeScript } = makeWin();
    class FakeEl {
      stored = "";
    }
    Object.defineProperty(FakeEl.prototype, "innerText", descriptor());
    Object.defineProperty(FakeScript.prototype, "innerText", descriptor());
    w.HTMLElement = FakeEl;
    applySCTextShim(w, "virtual", "off", "on");
    const s = new FakeScript() as unknown as AnyRecord;
    s.innerText = "location.href";
    expect(s.stored).toBe("__zl.href");
  });
});
