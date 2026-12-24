import { describe, expect, it } from "vitest";
import { homeAnchorDest, homeReferer } from "../homeanchor";

const ENGINE = "https://engine.test";

describe("homeAnchorDest", () => {
  it("anchors on the pane context url first", () => {
    expect(
      homeAnchorDest(
        "/i/api/1.1/flow/timeline.json",
        "?q=1",
        ["https://x.com/home", "https://fallback.test/"],
        ENGINE,
      ),
    ).toBe("https://x.com/i/api/1.1/flow/timeline.json?q=1");
  });

  it("falls back to the top site when the client has no context", () => {
    expect(
      homeAnchorDest(
        "/i/api/1.1/graphql/viewer_context.json",
        "",
        [undefined, "https://x.com/home"],
        ENGINE,
      ),
    ).toBe("https://x.com/i/api/1.1/graphql/viewer_context.json");
  });

  it("rejects a base that resolves back onto the engine origin", () => {
    expect(homeAnchorDest("/api/v1/x", "", ["https://engine.test/"], ENGINE)).toBe(null);
    expect(
      homeAnchorDest("/api/v1/x", "", ["https://engine.test/", "https://x.com/home"], ENGINE),
    ).toBe("https://x.com/api/v1/x");
  });

  it("rejects non-http results and unusable bases", () => {
    expect(homeAnchorDest("/api/v1/x", "", ["file:///tmp/"], ENGINE)).toBe(null);
    expect(homeAnchorDest("/api/v1/x", "", ["about:blank"], ENGINE)).toBe(null);
  });

  it("leaves root hits and engine assets alone", () => {
    expect(homeAnchorDest("/", "", ["https://x.com/home"], ENGINE)).toBe(null);
    expect(homeAnchorDest("/sw.js", "", ["https://x.com/home"], ENGINE)).toBe(null);
    expect(homeAnchorDest("api/v1/x", "", ["https://x.com/home"], ENGINE)).toBe(null);
  });
});

describe("homeReferer", () => {
  it("sends the pane url itself when the target shares its origin", () => {
    expect(homeReferer("https://x.com/home?ref=1#frag", "https://x.com/i/api/2/x", ENGINE)).toBe(
      "https://x.com/home?ref=1",
    );
  });

  it("sends the bare origin for a cross-origin target", () => {
    expect(homeReferer("https://x.com/home", "https://api.x.com/2/x", ENGINE)).toBe("https://x.com/");
  });

  it("never leaks the engine origin and never sends a non-http pane home", () => {
    expect(homeReferer("https://engine.test/home", "https://x.com/a", ENGINE)).toBe(null);
    expect(homeReferer("file:///home", "https://x.com/a", ENGINE)).toBe(null);
    expect(homeReferer(null, "https://x.com/a", ENGINE)).toBe(null);
    expect(homeReferer("not a url", "https://x.com/a", ENGINE)).toBe(null);
  });

  it("tolerates a target that does not parse", () => {
    expect(homeReferer("https://x.com/home", "not a url", ENGINE)).toBe("https://x.com/");
  });
});
