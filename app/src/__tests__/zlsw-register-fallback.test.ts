import { describe, expect, it } from "vitest";
import swSource from "../sw.ts?raw";

describe("/zlsw-register 204 fallback", () => {
  it("constructs the 204 fallback with a null body", () => {
    const start = swSource.indexOf('"/zlsw-register"');
    expect(start).toBeGreaterThan(-1);
    const block = swSource.slice(start, start + 300);
    // Null body avoids TypeError on status 204.
    expect(block).toContain('new Response(null, { status: 204, headers: { "cache-control": "no-store" } })');
    expect(block).not.toContain('new Response("", { status: 204');
  });

  it("matches Fetch null-body status semantics for 204", () => {
    expect(() => new Response("", { status: 204 })).toThrow(TypeError);
    const res = new Response(null, { status: 204, headers: { "cache-control": "no-store" } });
    expect(res.status).toBe(204);
    expect(res.headers.get("cache-control")).toBe("no-store");
  });
});
