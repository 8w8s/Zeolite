import { afterEach, describe, expect, it, vi } from "vitest";
import { applyNavGuard } from "../bootstrap/navguard";

const LOC = "https://engine.host/j/abc";
const ENGINE = "https://engine.host";

class FakeXHR {
  status = 0;
  responseText = "";
  open() {}
  setRequestHeader() {}
  send() {}
}

function makeWin() {
  const written: string[] = [];
  const proto: Record<string, any> = {
    write(...args: string[]) {
      written.push(args.join(""));
    },
    writeln(...args: string[]) {
      written.push(args.join("") + "\n");
    },
  };
  const w: Record<string, any> = {
    Document: { prototype: proto },
    XMLHttpRequest: FakeXHR,
    RTCPeerConnection: function RTCPeerConnection() {},
    webkitRTCPeerConnection: function webkitRTCPeerConnection() {},
  };
  /* the docwrite seam arms embedded realms only */
  w.top = {};
  w.parent = {};
  return { w, proto, written };
}

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("document.write doctype ordering (#18)", () => {
  it("keeps a written doctype in front of the prelude", () => {
    const { w, proto, written } = makeWin();
    applyNavGuard(w, LOC, ENGINE);
    proto.write("<!doctype html><p>hi");
    expect(written.length).toBe(1);
    expect(written[0]!.startsWith("<!doctype html>")).toBe(true);
    expect(written[0]!.indexOf("__zlAnc")).toBeGreaterThan("<!doctype html>".length);
    expect(written[0]!.endsWith("<p>hi")).toBe(true);
  });

  it("still puts the prelude first when no doctype is written", () => {
    const { w, proto, written } = makeWin();
    applyNavGuard(w, LOC, ENGINE);
    proto.write("<p>hi");
    expect(written[0]!.startsWith("<script>")).toBe(true);
    expect(written[0]!.endsWith("<p>hi")).toBe(true);
  });

  it("injects the prelude once per realm", () => {
    const { w, proto, written } = makeWin();
    applyNavGuard(w, LOC, ENGINE);
    proto.write("<p>a");
    proto.write("<p>b");
    expect(written[1]).toBe("<p>b");
  });
});
