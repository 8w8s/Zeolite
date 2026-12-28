import { describe, expect, it, vi } from "vitest";
import { secFetchHeaders } from "../origin";
import { applyEmbedSync } from "../bootstrap/embedsync";
import { ghosteryCosmeticsForDocument } from "../cosmetics";

describe("Google sign-in subframe fixes", () => {
  it("stamps subframe Sec-Fetch headers for no-referrer iframe navigations", () => {
    const sf = secFetchHeaders(
      null,
      "https://accounts.youtube.com/accounts/CheckConnection?pmpo=https%3A%2F%2Faccounts.google.com",
      "GET",
      "navigate",
      "iframe",
      false,
    );
    expect(sf.dest).toBe("iframe");
    expect(sf.site).toBe("cross-site");
    expect(sf.user).toBeUndefined();
  });

  it("keeps document Sec-Fetch headers for ServiceLogin without initiator", () => {
    const sf = secFetchHeaders(null, "https://accounts.google.com/ServiceLogin?passive=1209600", "GET", "navigate", "iframe", false);
    expect(sf.dest).toBe("document");
    expect(sf.site).toBe("none");
    expect(sf.user).toBe("?1");
  });

  it("skips applyEmbedSync in nested subframes where parent !== top", () => {
    const postMessage = vi.fn();
    const topWin = { postMessage };
    const parentWin = { postMessage };
    const childWin: Record<string, unknown> = {
      parent: parentWin,
      top: topWin,
      navigator: { serviceWorker: { controller: { postMessage } } },
    };
    applyEmbedSync(childWin);
    expect(postMessage).not.toHaveBeenCalled();
  });

  it("skips cosmetic injection on Google sign-in sentinel iframes", async () => {
    const bsc = await ghosteryCosmeticsForDocument({ allow: [], block: [] } as never, "https://accounts.google.com/_/bscframe", "iframe");
    const chk = await ghosteryCosmeticsForDocument({ allow: [], block: [] } as never, "https://accounts.youtube.com/accounts/CheckConnection", "iframe");
    expect(bsc).toBe("");
    expect(chk).toBe("");
  });
});
