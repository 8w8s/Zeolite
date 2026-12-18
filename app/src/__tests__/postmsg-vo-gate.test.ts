import { describe, expect, it } from "vitest";
import { patchRawChildPm } from "../bootstrap/postmsg";

function child(vo?: string) {
  const sent: unknown[][] = [];
  const c: Record<string, any> = {
    postMessage: (...a: unknown[]) => { sent.push(a); },
  };
  if (vo !== undefined) c.__zlVO = vo;
  return { c, sent };
}

describe("patchRawChildPm honours the frame virtual origin (#271)", () => {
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

  it("still forwards wildcard and same-origin sends untouched", () => {
    const { c, sent } = child("https://frame.example");
    patchRawChildPm(c, "https://engine.example");
    c.postMessage("hi", "*");
    c.postMessage("hi", "https://engine.example");
    expect(sent).toEqual([["hi", "*"], ["hi", "https://engine.example"]]);
  });
});

