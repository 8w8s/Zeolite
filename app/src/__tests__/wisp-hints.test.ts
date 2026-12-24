import { beforeEach, describe, expect, it } from "vitest";
import { clearHints, hintPacket, hintTargets, registerHints, sendHints } from "../wisp-hints";

const sent: Uint8Array[] = [];

beforeEach(() => {
  sent.length = 0;
  clearHints();
});

describe("wisp hints", () => {
  it("collects hosts from the head, in order, once each, and skips non http", () => {
    const html =
      '<link href="/app.css"><img src="//cdn.example/a.png"><img src="https://cdn.example/b.png">' +
      '<script src="data:text/javascript,1"></script><a href="mailto:x@y">m</a><video poster="https://media.example/p.jpg">';
    expect(hintTargets(html, "https://site.example/page")).toEqual([
      ["site.example", 443],
      ["cdn.example", 443],
      ["media.example", 443],
    ]);
  });

  it("reads srcset candidates and keeps an explicit port", () => {
    const html = '<img srcset="https://a.example/1.png 1x, http://b.example:8080/2.png 2x">';
    expect(hintTargets(html, "https://site.example/")).toEqual([
      ["a.example", 443],
      ["b.example", 8080],
    ]);
  });

  it("caps the list", () => {
    const html = Array.from({ length: 40 }, (_, i) => '<img src="https://h' + i + '.example/x">').join("");
    expect(hintTargets(html, "https://site.example/")).toHaveLength(12);
  });

  it("builds the packet the relay parses", () => {
    const packet = hintPacket([["a.example", 443]]);
    expect(packet).not.toBeNull();
    const bytes = Array.from(packet as Uint8Array);
    expect(bytes.slice(0, 6)).toEqual([0x0e, 0, 0, 0, 0, 1]);
    expect(bytes.slice(6, 8)).toEqual([0xbb, 0x01]);
    expect(String.fromCharCode(...bytes.slice(8, -1))).toBe("a.example");
    expect(bytes[bytes.length - 1]).toBe(0);
  });

  it("refuses an empty list", () => {
    expect(hintPacket([])).toBeNull();
  });

  it("does not name the same host twice in a minute", () => {
    registerHints({ send: (frame) => sent.push(frame) }, [0x49]);
    const html = '<img src="https://cdn.example/a.png">';
    expect(sendHints(html, "https://site.example/")).toBe(1);
    expect(sendHints(html, "https://site.example/")).toBe(0);
    expect(sent).toHaveLength(1);
  });

  it("still names a new host inside the window", () => {
    registerHints({ send: (frame) => sent.push(frame) }, [0x49]);
    sendHints('<img src="https://a.example/1.png">', "https://site.example/");
    expect(sendHints('<img src="https://b.example/2.png">', "https://site.example/")).toBe(1);
    expect(sent).toHaveLength(2);
  });

  it("sends only once the relay advertised 0x49", () => {
    registerHints({ send: (frame) => sent.push(frame) }, [0x01, 0x48]);
    expect(sendHints('<img src="https://cdn.example/a.png">', "https://site.example/")).toBe(0);
    expect(sent).toHaveLength(0);

    registerHints({ send: (frame) => sent.push(frame) }, [0x01, 0x48, 0x49]);
    expect(sendHints('<img src="https://cdn.example/a.png">', "https://site.example/")).toBe(1);
    expect(sent).toHaveLength(1);
    expect(sent[0][0]).toBe(0x0e);
  });
});
