import { describe, expect, it } from "vitest";
import { applyPostMessage, patchRawChildPm } from "../bootstrap/postmsg";

function child(vo?: string) {
  const sent: unknown[][] = [];
  const c: Record<string, any> = {
    postMessage: (...a: unknown[]) => { sent.push(a); },
  };
  if (vo !== undefined) c.__zlVO = vo;
  return { c, sent };
}

describe("patchRawChildPm honours the frame virtual origin", () => {
  it("drops a message aimed at a foreign origin", () => {
    const { c, sent } = child("https://frame.example");
    patchRawChildPm(c, "https://engine.example");
    c.postMessage("hi", "https://other.example");
    expect(sent.length).toBe(0);
  });

  it("drops an options-object message aimed at a foreign origin", () => {
    const { c, sent } = child("https://frame.example");
    patchRawChildPm(c, "https://engine.example");
    c.postMessage("hi", { targetOrigin: "https://other.example" });
    expect(sent.length).toBe(0);
  });

  it("keeps the frame own virtual origin, rewritten to the real one", () => {
    const { c, sent } = child("https://frame.example");
    patchRawChildPm(c, "https://engine.example");
    c.postMessage("hi", "https://frame.example");
    expect(sent).toEqual([["hi", "https://engine.example"]]);
    c.postMessage("yo", { targetOrigin: "https://frame.example" });
    expect(sent[1]).toEqual(["yo", { targetOrigin: "https://engine.example" }]);
  });

  it("keeps origin marker read failures closed", () => {
    const { c, sent } = child();
    Object.defineProperty(c, "__zlVO", {
      get: () => { throw new Error("denied"); },
      configurable: true,
    });
    patchRawChildPm(c, "https://engine.example");

    expect(() => c.postMessage("hi", "https://other.example")).toThrow("denied");
    expect(sent).toHaveLength(0);
  });

  it("does not use an inherited parent origin as the child marker", () => {
    const sent: unknown[][] = [];
    const c: Record<string, any> = {
      location: { origin: "https://engine.example", href: "https://engine.example/child" },
      postMessage: (...a: unknown[]) => { sent.push(a); },
      addEventListener: () => {},
    };
    const p: Record<string, any> = {
      location: { origin: "https://engine.example", href: "https://engine.example/" },
      postMessage: () => {},
      __zlVO: "https://parent.example",
    };
    p.parent = p;
    c.parent = p;
    const proto: Record<string, unknown> = {};
    Object.defineProperty(proto, "contentWindow", { get: () => c, configurable: true });
    p.HTMLIFrameElement = { prototype: proto };

    applyPostMessage(p, true);
    Object.getOwnPropertyDescriptor(proto, "contentWindow")!.get!.call({});
    c.postMessage("hi", "https://child.example");

    expect(sent).toEqual([["hi", "https://engine.example"]]);
  });

  it("still forwards wildcard and same-origin sends untouched", () => {
    const { c, sent } = child("https://frame.example");
    patchRawChildPm(c, "https://engine.example");
    c.postMessage("hi", "*");
    c.postMessage("hi", "https://engine.example");
    expect(sent).toEqual([["hi", "*"], ["hi", "https://engine.example"]]);
  });
});


it("passes recovered parent origin to applySenderShim when location.origin is null", () => {
  const parentSent: unknown[][] = [];
  const parent: Record<string, unknown> = {
    location: { origin: "https://engine.example" },
    __zlVO: "https://accounts.google.com",
    __zlNativePM: (...a: unknown[]) => parentSent.push(a),
  };
  const child: Record<string, unknown> = {
    location: { origin: "null" },
    parent,
    postMessage: () => {},
    __zlVO: "https://accounts.youtube.com",
  };
  child.window = child;
  child.self = child;
  child.top = parent;
  applyPostMessage(child, false);
  const p = child.parent as { postMessage?: (...a: unknown[]) => void };
  expect(typeof p.postMessage).toBe("function");
  p.postMessage!("youtube:ok:1", "https://accounts.google.com");
  expect(parentSent.length).toBe(1);
  expect(parentSent[0][0]).toBe("youtube:ok:1");
  expect(parentSent[0][1]).toBe("https://engine.example");
});
