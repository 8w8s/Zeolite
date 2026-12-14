import { describe, expect, it } from "vitest";
import { injectHookPath } from "../request";

const RULE = { inject: ["/hooks/x-passkey.js"] };

describe("injected hook serving (#856)", () => {
  it("claims the script request that lands on the site origin", () => {
    expect(injectHookPath(RULE, "https://x.com/hooks/x-passkey.js", { method: "GET", destination: "script" })).toBe(
      "/hooks/x-passkey.js",
    );
  });
  it("leaves the document and other destinations alone", () => {
    expect(injectHookPath(RULE, "https://x.com/hooks/x-passkey.js", { method: "GET", destination: "document" })).toBe(
      null,
    );
    expect(injectHookPath(RULE, "https://x.com/hooks/x-passkey.js", { method: "GET", destination: "image" })).toBe(null);
    expect(injectHookPath(RULE, "https://x.com/hooks/x-passkey.js", { method: "GET" })).toBe(null);
  });
  it("only answers GET", () => {
    expect(injectHookPath(RULE, "https://x.com/hooks/x-passkey.js", { method: "POST", destination: "script" })).toBe(
      null,
    );
  });
  it("ignores sites whose rule injects nothing, or something else", () => {
    expect(injectHookPath({}, "https://x.com/hooks/x-passkey.js", { method: "GET", destination: "script" })).toBe(null);
    expect(
      injectHookPath({ inject: [] }, "https://x.com/hooks/x-passkey.js", { method: "GET", destination: "script" }),
    ).toBe(null);
    expect(
      injectHookPath({ inject: ["/hooks/other.js"] }, "https://x.com/hooks/x-passkey.js", {
        method: "GET",
        destination: "script",
      }),
    ).toBe(null);
  });
  it("does not claim an injected path on a different request path", () => {
    expect(injectHookPath(RULE, "https://x.com/hooks/something.js", { method: "GET", destination: "script" })).toBe(
      null,
    );
  });
});
