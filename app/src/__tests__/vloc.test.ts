import { afterEach, describe, expect, it } from "vitest";
import { applyVloc, applyAncLoc, applyIntersectionObserver, installReloadGuard, setVlocSiteOrigin } from "../bootstrap/vloc";
import { onVlocChange } from "../bootstrap/vloc";

const ENGINE = "https://engine.host";
const ENTRY = "/j/abc123";

function makeWin(href: string) {
  const state = { href };
  const nat = {
    get href() {
      return state.href;
    },
    get hash() {
      return new URL(state.href).hash;
    },
    set hash(v: string) {
      const u = new URL(state.href);
      u.hash = v;
      state.href = u.href;
    },
    get origin() {
      return new URL(state.href).origin;
    },
    assign(u: string) {
      state.href = new URL(u, state.href).href;
    },
    replace(u: string) {
      state.href = new URL(u, state.href).href;
    },
    reload() {
      state.href = state.href;
    },
  };
  const calls: string[] = [];
  const hist = {
    pushState(_s: unknown, _t: string, u?: string | null) {
      if (u != null) state.href = new URL(u, state.href).href;
      calls.push("push " + String(u));
    },
    replaceState(_s: unknown, _t: string, u?: string | null) {
      if (u != null) state.href = new URL(u, state.href).href;
      calls.push("replace " + String(u));
    },
  };
  const listeners: Record<string, Array<() => void>> = {};
  const w: Record<string, unknown> = {
    location: nat,
    history: hist,
    addEventListener(t: string, fn: () => void) {
      (listeners[t] ?? (listeners[t] = [])).push(fn);
    },
  };
  return { w, state, calls, listeners, fire(t: string) {
    for (const fn of listeners[t] ?? []) fn();
  } };
}

const zl = (w: Record<string, unknown>) =>
  w.__zl as {
    href: string;
    pathname: string;
    search: string;
    hash: string;
    origin: string;
    assign(u: string): void;
    replace(u: string): void;
  };

describe("applyVloc", () => {
  it("seeds the virtual path from the injected vpath", () => {
    const { w } = makeWin(ENGINE + ENTRY);
    applyVloc(w, "/real/page?q=1#h");
    const l = zl(w);
    expect(l.pathname).toBe("/real/page");
    expect(l.search).toBe("?q=1");
    expect(l.hash).toBe("#h");
    expect(l.href).toBe(ENGINE + "/real/page?q=1#h");
    expect(l.origin).toBe(ENGINE);
  });

  it("joins the committed fragment when the injected vpath is fragment-free", () => {
    const { w } = makeWin(ENGINE + ENTRY + "#sec");
    applyVloc(w, "/real/page");
    const l = zl(w);
    expect(l.pathname).toBe("/real/page");
    expect(l.hash).toBe("#sec");
    expect(l.href).toBe(ENGINE + "/real/page#sec");
  });

  it("keeps the vpath fragment when it carried the payload hash (pre-shape)", () => {
    const { w } = makeWin(ENGINE + ENTRY);
    applyVloc(w, "/real/page#h");
    expect(zl(w).hash).toBe("#h");
  });

  it("parses the real path back off a NAVH handle URL", () => {
    const { w } = makeWin(ENGINE + "/__zl_navh__/TOKEN123/real/path?x=1");
    applyVloc(w);
    expect(zl(w).pathname).toBe("/real/path");
    expect(zl(w).search).toBe("?x=1");
  });

  it("reads the real path on a NAVH handle whose destination query carries the param name", () => {

    const { w } = makeWin(ENGINE + "/__zl_navh__/TOKEN123/real/path?zlNavh=impostor");
    applyVloc(w);
    expect(zl(w).pathname).toBe("/real/path");
    expect(zl(w).search).toBe("?zlNavh=impostor");
  });

  it("query-shape routes restore the escaped leading-slash run on read", () => {
    const { w } = makeWin(ENGINE + "/%2Fp?q=1&zlNavh=TOKEN123");
    applyVloc(w);
    expect(zl(w).pathname).toBe("//p");
    expect(zl(w).search).toBe("?q=1");
  });

  it("re-commits a // virtual path escaped in query mode", () => {

    const { w, state } = makeWin(ENGINE + "/%2Fp?q=1&zlNavh=TOKEN123");
    applyVloc(w);
    const h = w.history as { pushState(s: unknown, t: string, u?: string | null): void };
    h.pushState({}, "", "/%2Fp?q=1");
    expect(state.href).toBe(ENGINE + "/%2Fp?q=1&zlNavh=TOKEN123");
  });

  it("falls back to the opaque route view without vpath or handle", () => {
    const { w } = makeWin(ENGINE + ENTRY + "?z=9#top");
    applyVloc(w);
    expect(zl(w).pathname).toBe(ENTRY);
    expect(zl(w).search).toBe("?z=9");
    expect(zl(w).hash).toBe("#top");
  });

  it("re-anchors pushState through the entry route", () => {
    const { w, state } = makeWin(ENGINE + ENTRY);
    applyVloc(w, "/home");
    const h = w.history as { pushState(s: unknown, t: string, u?: string | null): void };
    h.pushState({}, "", "/spa/route?k=2");
    expect(state.href).toBe(ENGINE + ENTRY + "/__zl_prel__/" + encodeURIComponent("/spa/route?k=2"));
    expect(zl(w).pathname).toBe("/spa/route");
    expect(zl(w).search).toBe("?k=2");
  });

  it("restores the prior clean route on popstate after pushState", () => {
    const { w, state, fire } = makeWin(ENGINE + "/foryou");
    applyVloc(w, "/foryou", "virtual", true);
    const seen: string[] = [];
    onVlocChange((v) => seen.push(v));
    const h = w.history as { pushState(s: unknown, t: string, u?: string | null): void };
    h.pushState({ modal: true }, "", "/@doctorhaw/video/7718322018315308308");
    expect(state.href).toBe(ENGINE + "/@doctorhaw/video/7718322018315308308");
    expect(zl(w).pathname).toBe("/@doctorhaw/video/7718322018315308308");
    state.href = ENGINE + "/foryou";
    fire("popstate");
    expect(zl(w).pathname).toBe("/foryou");
    expect(seen).toEqual(["/@doctorhaw/video/7718322018315308308", "/foryou"]);
  });

  it("restores the initial opaque entry route on popstate back from pushState", () => {
    const { w, state, fire } = makeWin(ENGINE + ENTRY);
    applyVloc(w, "/home");
    const seen: string[] = [];
    onVlocChange((v) => seen.push(v));
    const h = w.history as { pushState(s: unknown, t: string, u?: string | null): void };
    h.pushState({}, "", "/@doctorhaw/video/7718322018315308308");
    expect(zl(w).pathname).toBe("/@doctorhaw/video/7718322018315308308");
    state.href = ENGINE + ENTRY;
    fire("popstate");
    expect(zl(w).pathname).toBe("/home");
    expect(seen).toEqual(["/@doctorhaw/video/7718322018315308308", "/home"]);
  });

  it("restores the virtual path on popstate (deep-link reload shape)", () => {
    const { w, state, fire } = makeWin(ENGINE + ENTRY);
    applyVloc(w, "/home");
    state.href = ENGINE + ENTRY + "/__zl_prel__/" + encodeURIComponent("/deep/link?q=1");
    fire("popstate");
    expect(zl(w).pathname).toBe("/deep/link");
    expect(zl(w).search).toBe("?q=1");
  });

  it("keeps a native hash ahead of the pushed one", () => {
    const { w, state, fire } = makeWin(ENGINE + ENTRY);
    applyVloc(w, "/home");
    const h = w.history as { pushState(s: unknown, t: string, u?: string | null): void };
    h.pushState({}, "", "/spa/route#pushed");
    const u = new URL(state.href);
    u.hash = "#clicked";
    state.href = u.href;
    fire("hashchange");
    expect(zl(w).pathname).toBe("/spa/route");
    expect(zl(w).hash).toBe("#clicked");
  });

  it("assign re-anchors a virtual path; cross-origin stays native", () => {
    const { w, state } = makeWin(ENGINE + ENTRY);
    applyVloc(w, "/home");
    zl(w).assign("/spa/next");
    expect(state.href).toBe(ENGINE + ENTRY + "/__zl_prel__/" + encodeURIComponent("/spa/next"));
    zl(w).assign("https://other.site/x");
    expect(state.href).toBe("https://other.site/x");
  });

  it("installs nothing on an engine-origin root document", () => {
    const { w } = makeWin(ENGINE + "/");
    applyVloc(w, "/home");
    expect(w.__zl).toBeUndefined();
  });

  it("anchors on the bare entry after loading at a prel URL (no tail nesting)", () => {
    const { w, state } = makeWin(
      ENGINE + ENTRY + "/__zl_prel__/" + encodeURIComponent("/spa/one?k=1"),
    );
    applyVloc(w, "/spa/one?k=1");
    const h = w.history as { pushState(s: unknown, t: string, u?: string | null): void };
    h.pushState({}, "", "/spa/two?k=2");
    expect(state.href).toBe(
      ENGINE + ENTRY + "/__zl_prel__/" + encodeURIComponent("/spa/two?k=2"),
    );
  });

  it("decodes a prel tail on the handle route instead of reading it as path", () => {
    const { w } = makeWin(
      ENGINE + "/__zl_navh__/TOKEN123/search/__zl_prel__/" + encodeURIComponent("/search?q=a"),
    );
    applyVloc(w);
    expect(zl(w).pathname).toBe("/search");
    expect(zl(w).search).toBe("?q=a");
  });

  it("restores the tail view on popstate (NAVH + prel)", () => {
    const { w, state, fire } = makeWin(ENGINE + "/__zl_navh__/TOKEN123/search");
    applyVloc(w, "/search");
    state.href =
      ENGINE + "/__zl_navh__/TOKEN123/search/__zl_prel__/" + encodeURIComponent("/search?q=b");
    fire("popstate");
    expect(zl(w).pathname).toBe("/search");
    expect(zl(w).search).toBe("?q=b");
  });

  it("strips an embedded marker from a legacy accumulated tail", () => {
    const { w } = makeWin(
      ENGINE +
        ENTRY +
        "/__zl_prel__/" +
        encodeURIComponent("/spa/one") +
        "/__zl_prel__/" +
        encodeURIComponent("/spa/two"),
    );
    applyVloc(w);
    expect(zl(w).pathname).toBe("/spa/one");
  });

  it("passes cross-origin protocol-relative inputs through natively", () => {
    const { w, calls } = makeWin(ENGINE + ENTRY);
    applyVloc(w, "/real");
    (w.history as { pushState(s: unknown, t: string, u?: string | null): void })
      .pushState(1, "", "//evil.com/x?a=1");
    expect(calls[0]).toBe("push //evil.com/x?a=1");
    expect(zl(w).pathname).toBe("/real");
  });

  it("passes whitespace-prefixed cross-origin URLs through natively", () => {
    const { w, state } = makeWin(ENGINE + ENTRY);
    applyVloc(w, "/real");
    zl(w).assign("  https://evil.com/x");
    expect(state.href).toBe("https://evil.com/x");
    expect(zl(w).href).toBe(ENGINE + "/real");
  });

  it("is idempotent: a second run keeps the first view", () => {
    const { w } = makeWin(ENGINE + ENTRY);
    applyVloc(w, "/one");
    applyVloc(w, "/two");
    expect(zl(w).pathname).toBe("/one");
  });

  it("reports a plausible empty ancestorOrigins on the view (bscframe row 8)", () => {
    const { w } = makeWin(ENGINE + ENTRY);
    applyVloc(w, "/real/page");
    const l = zl(w) as unknown as {
      ancestorOrigins: {
        length: number;
        item(i: number): string | null;
        contains(s: string): boolean;
      };
    };
    expect(l.ancestorOrigins.length).toBe(0);
    expect(l.ancestorOrigins.item(0)).toBe(null);
    expect(l.ancestorOrigins.contains(ENGINE)).toBe(false);

    expect(l.ancestorOrigins).toBe(l.ancestorOrigins);
  });

  it("reports virtual ancestorOrigins for proxied child iframes without leaking shell origin", () => {
    const shell = { location: { origin: "https://shell.example" } };
    const { w: parentWin } = makeWin(ENGINE + ENTRY);
    parentWin.parent = shell;
    parentWin.__zlVO = "https://accounts.google.com";
    applyVloc(parentWin, "/v3/signin/identifier", "virtual");

    const { w: childWin } = makeWin(ENGINE + ENTRY);
    childWin.parent = parentWin;
    childWin.__zlVO = "https://accounts.google.com";
    applyVloc(childWin, "/_/bscframe", "virtual");

    const pAnc = (zl(parentWin) as unknown as { ancestorOrigins: Iterable<string> & { length: number; [i: number]: string; item(i: number): string | null; contains(s: string): boolean } }).ancestorOrigins;
    expect(pAnc.length).toBe(0);
    expect([...pAnc]).toEqual([]);

    const cAnc = (zl(childWin) as unknown as { ancestorOrigins: Iterable<string> & { length: number; [i: number]: string; item(i: number): string | null; contains(s: string): boolean } }).ancestorOrigins;
    expect(cAnc.length).toBe(1);
    expect(cAnc[0]).toBe("https://accounts.google.com");
    expect(cAnc.item(0)).toBe("https://accounts.google.com");
    expect(cAnc.item(1)).toBe(null);
    expect(cAnc.contains("https://accounts.google.com")).toBe(true);
    expect(cAnc.contains("https://shell.example")).toBe(false);
    expect([...cAnc]).toEqual(["https://accounts.google.com"]);
    expect((zl(childWin) as unknown as { ancestorOrigins: unknown }).ancestorOrigins).toBe(cAnc);
  });
});

describe("route-shaped inputs decode, never stack (prel-of-prel mint)", () => {
  it("assign of the page's own opaque route re-anchors, not stacks", () => {
    const href =
      ENGINE + "/__zl_navh__/TOKEN123/ai/__zl_prel__/" + encodeURIComponent("/search?udm=50");
    const { w, state } = makeWin(href);
    applyVloc(w);
    zl(w).assign(href);
    expect(state.href).toBe(href);
  });

  it("pushState of a re-emitted engine-origin href stays single-level", () => {
    const href = ENGINE + ENTRY + "/__zl_prel__/" + encodeURIComponent("/spa/one");
    const { w, state } = makeWin(href);
    applyVloc(w, "/spa/one");
    const h = w.history as { pushState(s: unknown, t: string, u?: string | null): void };
    h.pushState({}, "", href);
    expect(state.href).toBe(href);
  });
});
describe("carried tokens strip on re-anchor, never stack", () => {
  it("replaceState re-emitting the committed URL keeps one token", () => {
    const { w, state } = makeWin(ENGINE + "/%2Fp?q=1&zlNavh=TOKEN123");
    applyVloc(w);
    const h = w.history as { replaceState(s: unknown, t: string, u?: string | null): void };
    h.replaceState({}, "", "/%2Fp?q=1&zlNavh=TOKEN123&new=2");
    expect(state.href).toBe(ENGINE + "/%2Fp?q=1&new=2&zlNavh=TOKEN123");
  });

  it("an already-stacked double carry collapses back to one token", () => {
    const { w, state } = makeWin(ENGINE + "/%2Fp?q=1&zlNavh=TOKEN123");
    applyVloc(w);
    const h = w.history as { pushState(s: unknown, t: string, u?: string | null): void };
    h.pushState({}, "", "/%2Fp?q=1&zlNavh=TOKEN123&x=2&zlNavh=TOKEN123");
    expect(state.href).toBe(ENGINE + "/%2Fp?q=1&x=2&zlNavh=TOKEN123");
  });
});

describe("query-shape re-emissions decode; the token never enters the view", () => {
  it("pushState of the page's own committed URL keeps the token out of the view", () => {

    const { w } = makeWin(ENGINE + "/?zlNavh=TOKEN123");
    applyVloc(w, "/");
    const seen: string[] = [];
    onVlocChange((v) => seen.push(v));
    const h = w.history as { pushState(s: unknown, t: string, u?: string | null): void };
    h.pushState({}, "", "/?zlNavh=TOKEN123&zx=1796060862759");
    const zl = w.__zl as { href: string };
    expect(zl.href).toBe(ENGINE + "/?zx=1796060862759");
    expect(seen).toEqual(["/?zx=1796060862759"]);
  });

  it("a full ServiceLogin-shaped re-emission keeps the real params and drops the token", () => {
    const { w, state } = makeWin(
      ENGINE + "/ServiceLogin?hl=en&passive=true&zlNavh=TOKEN123",
    );
    applyVloc(w, "/ServiceLogin?hl=en&passive=true");
    const h = w.history as { replaceState(s: unknown, t: string, u?: string | null): void };
    h.replaceState({}, "", "/ServiceLogin?hl=en&passive=true&zlNavh=TOKEN123");
    const zl = w.__zl as { href: string };
    expect(zl.href).toBe(ENGINE + "/ServiceLogin?hl=en&passive=true");

    expect(state.href).toBe(ENGINE + "/ServiceLogin?hl=en&passive=true&zlNavh=TOKEN123");
  });

  it("a hash-carrying re-emission keeps the token out of the view and the stream", () => {
    const { w, state } = makeWin(ENGINE + "/ServiceLogin?hl=en&zlNavh=TOKEN123");
    applyVloc(w, "/ServiceLogin?hl=en");
    const seen: string[] = [];
    onVlocChange((v) => seen.push(v));
    const h = w.history as { pushState(s: unknown, t: string, u?: string | null): void };
    h.pushState({}, "", "/ServiceLogin?hl=en&zlNavh=TOKEN123#step2");
    const zl = w.__zl as { href: string; search: string; hash: string };
    expect(zl.search).toBe("?hl=en");
    expect(zl.hash).toBe("#step2");
    expect(zl.href).toBe(ENGINE + "/ServiceLogin?hl=en#step2");
    expect(seen).toEqual(["/ServiceLogin?hl=en#step2"]);
    expect(seen.every((v) => !v.includes("zlNavh"))).toBe(true);

    expect(state.href).toBe(ENGINE + "/ServiceLogin?hl=en&zlNavh=TOKEN123#step2");
    expect(state.href.match(/zlNavh/g)?.length).toBe(1);
  });

  it("a token-only query re-emitted with a hash decodes to the bare path plus hash", () => {
    const { w, state } = makeWin(ENGINE + "/?zlNavh=TOKEN123");
    applyVloc(w, "/");
    const seen: string[] = [];
    onVlocChange((v) => seen.push(v));
    const h = w.history as { replaceState(s: unknown, t: string, u?: string | null): void };
    h.replaceState({}, "", "/?zlNavh=TOKEN123#frag");
    const zl = w.__zl as { href: string; search: string; hash: string };
    expect(zl.search).toBe("");
    expect(zl.hash).toBe("#frag");
    expect(zl.href).toBe(ENGINE + "/#frag");
    expect(seen).toEqual(["/#frag"]);
    expect(state.href).toBe(ENGINE + "/?zlNavh=TOKEN123#frag");
  });
});

describe("backslash-form absolute URLs are cross-origin", () => {
  it("never resolves a \\\\host form to a same-site virtual path", () => {
    const { w, state } = makeWin(ENGINE + ENTRY);
    applyVloc(w);
    const nav = w.location as unknown as { assign: (u: string) => void };
    void nav;
    (w.history as unknown as { pushState: (s: unknown, t: string, u: string) => void }).pushState(null, "", "\\\\evil.example/x");
    expect(state.href).toBe("https://evil.example/x");
  });
});

describe("onVlocChange", () => {
  it("observes real virtual-path moves only", () => {
    const { w, fire } = makeWin(ENGINE + ENTRY);
    applyVloc(w, "/start");
    const seen: string[] = [];
    onVlocChange((v) => seen.push(v));
    const h = w.history as { pushState(s: unknown, t: string, u?: string | null): void };
    h.pushState({}, "", "/next?q=1");
    expect(seen).toEqual(["/next?q=1"]);

    fire("popstate");
    expect(seen).toEqual(["/next?q=1", "/next?q=1"]);
  });
});

describe("location member writes reach the view", () => {
  it("hash write mirrors natively and reads back immediately", () => {
    const m = makeWin(ENGINE + ENTRY);
    applyVloc(m.w, "/a/b?x=1");
    const zl = m.w.__zl as { hash: string; pathname: string };
    zl.hash = "#go";
    expect(zl.hash).toBe("#go");
    expect(new URL(m.state.href).hash).toBe("#go");
    expect(zl.pathname).toBe("/a/b");
  });

  it("hash write without the leading hash sign normalizes", () => {
    const m = makeWin(ENGINE + ENTRY);
    applyVloc(m.w, "/a");
    const zl = m.w.__zl as { hash: string };
    zl.hash = "go";
    expect(zl.hash).toBe("#go");
    expect(new URL(m.state.href).hash).toBe("#go");
  });

  it("search write keeps path and hash and re-anchors", () => {
    const m = makeWin(ENGINE + ENTRY);
    applyVloc(m.w, "/a/b?x=1#h");
    const zl = m.w.__zl as { search: string };
    zl.search = "q=2";
    expect(m.state.href).toBe(
      ENGINE + ENTRY + "/__zl_prel__/" + encodeURIComponent("/a/b?q=2#h"),
    );
  });

  it("pathname write keeps search and hash and re-anchors", () => {
    const m = makeWin(ENGINE + ENTRY);
    applyVloc(m.w, "/a/b?x=1#h");
    const zl = m.w.__zl as { pathname: string };
    zl.pathname = "/c";
    expect(m.state.href).toBe(
      ENGINE + ENTRY + "/__zl_prel__/" + encodeURIComponent("/c?x=1#h"),
    );
  });
});

describe("__zl.baseURI", () => {
  type BaseEl = { href: string; getAttribute(n: string): string | null };
  const setup = (hrefs: string[], vbase?: string) => {
    const { w } = makeWin(ENGINE + ENTRY);
    const swListeners: Array<(ev: { data: unknown }) => void> = [];
    w.navigator = {
      serviceWorker: {
        addEventListener: (_t: string, f: (ev: { data: unknown }) => void) => swListeners.push(f),
      },
    };
    const bases: BaseEl[] = hrefs.map((h) => ({
      href: h,
      getAttribute(n: string) {
        return n === "href" ? this.href : null;
      },
    }));
    w.document = {
      querySelectorAll: (sel: string) => (sel === "base" ? bases : []),
    };
    applyVloc(w, "/real/page");
    if (vbase !== undefined) {
      for (const f of swListeners) f({ data: { type: "zl:vbase", vbase } });
    }
    const read = () => (w.__zl as { baseURI: string }).baseURI;
    return { read, bases, swListeners };
  };

  it("defaults to the virtual document URL without a base element", () => {
    expect(setup([]).read()).toBe(ENGINE + "/real/page");
  });

  it("serves the delivered hostless base for the served href", () => {
    expect(setup(["/j/opaque"], "/assets/dir/?q=1").read()).toBe(ENGINE + "/assets/dir/?q=1");
  });

  it("captures the served raw href at delivery, then follows page rewrites", () => {
    const { read, bases } = setup(["/j/opaque"], "/assets/dir/");
    expect(read()).toBe(ENGINE + "/assets/dir/");

    bases[0].href = "/x/y/";
    expect(read()).toBe(ENGINE + "/x/y/");
  });

  it("a page-set cross-origin base is page truth, returned as-is", () => {
    const { read, bases } = setup(["/j/opaque"], "/assets/dir/");
    bases[0].href = "https://other.example/root/";
    expect(read()).toBe("https://other.example/root/");
  });

  it("a page-set NAVH-shaped base decodes to the visible path", () => {
    const { read, bases } = setup(["/j/opaque"], "/assets/dir/");
    bases[0].href = ENGINE + "/__zl_navh__/tok/real/base/";
    expect(read()).toBe(ENGINE + "/real/base/");
  });

  it("without delivery the fallback is the opaque path, never a hang or leak", () => {
    expect(setup(["/j/opaque"]).read()).toBe(ENGINE + "/j/opaque");
  });

  it("an empty-href base does not count (HTML first-base rule)", () => {
    expect(setup(["", "/plain/"]).read()).toBe(ENGINE + "/plain/");
  });

  it("a delivered base only applies while the first base keeps the served href", () => {
    const { read, bases, swListeners } = setup(["/j/opaque"], "/assets/dir/");
    bases[0].href = "/page-set/";
    expect(read()).toBe(ENGINE + "/page-set/");

    for (const f of swListeners) f({ data: { type: "zl:vbase", vbase: "/late/" } });
    expect(read()).toBe(ENGINE + "/page-set/");
  });
});

describe("about: nested documents", () => {
  it("installs a faithful about:srcdoc view instead of leaving __zl undefined", () => {
    const { w, state } = makeWin("about:srcdoc");
    applyVloc(w);
    const l = w.__zl as { href: string; baseURI: string; toString(): string; assign(u: string): void };

    expect(l.href).toBe("about:srcdoc");
    expect(l.baseURI).toBe("about:srcdoc");
    expect(l.toString()).toBe("about:srcdoc");

    l.assign("https://other.example/x");
    expect(state.href).toBe("https://other.example/x");
  });

  it("an about:blank frame keeps the same faithful view", () => {
    const { w } = makeWin("about:blank");
    applyVloc(w);
    const l = w.__zl as { href: string; baseURI: string };
    expect(l.href).toBe("about:blank");
    expect(l.baseURI).toBe("about:blank");
  });
});

describe("origin reporting", () => {
  it("reports the marker origin on a gated realm", () => {
    const { w } = makeWin(ENGINE + ENTRY + "/signin?x=1");
    w.__zlVO = "https://accounts.google.com";
    applyVloc(w, "/signin?x=1", "virtual");
    const l = w.__zl as Record<string, unknown>;
    expect(l.origin).toBe("https://accounts.google.com");
    expect(l.href).toBe("https://accounts.google.com/signin?x=1");
    expect(l.host).toBe("accounts.google.com");
    expect(l.hostname).toBe("accounts.google.com");
    expect(l.protocol).toBe("https:");
    expect(l.port).toBe("");
    expect(l.pathname).toBe("/signin");
  });

  it("picks the marker up late (lazy read)", () => {
    const { w } = makeWin(ENGINE + ENTRY + "/signin");
    applyVloc(w, "/signin", "virtual");
    const l = w.__zl as { origin: string };
    expect(l.origin).toBe(ENGINE);
    w.__zlVO = "https://accounts.google.com";
    expect(l.origin).toBe("https://accounts.google.com");
  });

  it("fails closed without a marker", () => {
    const { w } = makeWin(ENGINE + ENTRY + "/signin");
    applyVloc(w, "/signin", "virtual");
    const l = w.__zl as { origin: string; href: string };
    expect(l.origin).toBe(ENGINE);
    expect(l.href).toBe(ENGINE + "/signin");
  });

  it("ignores a garbage marker", () => {
    const { w } = makeWin(ENGINE + ENTRY + "/signin");
    applyVloc(w, "/signin", "virtual");
    w.__zlVO = "not a url";
    const l = w.__zl as { origin: string };
    expect(l.origin).toBe(ENGINE);
  });

  it("keeps the native view without the site gate", () => {
    const { w } = makeWin(ENGINE + ENTRY + "/signin");
    w.__zlVO = "https://accounts.google.com";
    applyVloc(w, "/signin");
    const l = w.__zl as Record<string, unknown>;
    expect(l.origin).toBe(ENGINE);
    expect(l.href).toBe(ENGINE + "/signin");
  });

  it("serves baseURI from the marker origin", () => {
    const { w } = makeWin(ENGINE + ENTRY + "/signin");
    applyVloc(w, "/signin", "virtual");
    w.__zlVO = "https://accounts.google.com";
    const l = w.__zl as { baseURI: string };
    expect(l.baseURI).toBe("https://accounts.google.com/signin");
  });

  it("re-anchors navigations on the native origin, never the marker", () => {
    const { w, state } = makeWin(ENGINE + ENTRY + "/signin");
    applyVloc(w, "/signin", "virtual");
    w.__zlVO = "https://accounts.google.com";
    const l = w.__zl as { assign(u: string): void };
    l.assign("/next");

    expect(state.href.startsWith(ENGINE + "/")).toBe(true);
    expect(state.href).not.toContain("accounts.google.com");
  });
});

describe("virtual location identity (residual wave)", () => {
  it("passes instanceof Location when the realm defines one", () => {
    const m = makeWin(ENGINE + ENTRY);
    const Fake = class Location {};
    (m.w as Record<string, unknown>).Location = Fake;
    applyVloc(m.w as Record<string, unknown>, "/real/page");
    const zl = (m.w as Record<string, unknown>).__zl as object;
    expect(zl).toBeTruthy();
    expect(zl instanceof Fake).toBe(true);
    expect((zl as { constructor: unknown }).constructor).toBe(Fake);
  });

  it("keeps the plain shape without a realm Location", () => {
    const m = makeWin(ENGINE + ENTRY);
    applyVloc(m.w as Record<string, unknown>, "/real/page");
    const zl = (m.w as Record<string, unknown>).__zl as { constructor: unknown };
    expect(zl.constructor).toBe(Object);
  });
});

describe("applyVloc reload guard (pin 286, page-vs-self split)", () => {
  function makeWinSs(href: string, store?: Map<string, string>) {
    const base = makeWin(href);
    let reloads = 0;
    const nat = base.w.location as unknown as { reload(): void };
    nat.reload = () => {
      reloads++;
    };
    const m = store ?? new Map<string, string>();
    base.w.sessionStorage = {
      getItem: (k: string) => (m.has(k) ? (m.get(k) as string) : null),
      setItem: (k: string, v: string) => {
        m.set(k, String(v));
      },
      removeItem: (k: string) => {
        m.delete(k);
      },
    } as unknown as Storage;
    return { ...base, reloads: () => reloads, store: m };
  }
  it("allows the first page reload, then refuses a repeat of the same document inside the window (x.com loop)", () => {
    const { w, reloads } = makeWinSs(ENGINE + ENTRY);
    applyVloc(w, "/");
    const l = zl(w) as unknown as { reload(): void };
    l.reload();
    expect(reloads()).toBe(1);
    l.reload();
    l.reload();
    expect(reloads()).toBe(1);
  });
  it("lets a page reload through once the repeat window has expired", () => {
    const { w, reloads, store } = makeWinSs(ENGINE + ENTRY);
    applyVloc(w, "/");
    store.set("zl:reload-guard-v2", JSON.stringify({ v: "/", t: Date.now() - 61_000, n: 3, s: "page" }));
    (zl(w) as unknown as { reload(): void }).reload();
    expect(reloads()).toBe(1);
  });
  it("counts a reload of a different document separately", () => {
    const { w, reloads } = makeWinSs(ENGINE + ENTRY);
    applyVloc(w, "/");
    const hist = w.history as unknown as {
      pushState(s: unknown, t: string, u?: string | null): void;
    };
    const l = zl(w) as unknown as { reload(): void };
    l.reload();
    hist.pushState({}, "", ENGINE + "/other");
    l.reload();
    expect(reloads()).toBe(2);
  });
  it("keeps one reload record for every guard", () => {
    const { w, reloads, store } = makeWinSs(ENGINE + ENTRY);
    applyVloc(w, "/");
    (zl(w) as unknown as { reload(): void }).reload();
    expect(reloads()).toBe(1);
    expect(store.has("zl:page-reload")).toBe(false);
    expect(store.has("zl:reload-guard")).toBe(false);
    const saved = JSON.parse(store.get("zl:reload-guard-v2") ?? "{}") as { v?: string; s?: string };
    expect(saved.v).toBe("/");
    expect(saved.s).toBe("page");
  });
  it("refuses a page reload that another guard already recorded", () => {
    const { w, reloads, store } = makeWinSs(ENGINE + ENTRY);
    applyVloc(w, "/");
    store.set("zl:reload-guard-v2", JSON.stringify({ v: "/", t: Date.now(), n: 1, s: "self" }));
    (zl(w) as unknown as { reload(): void }).reload();
    expect(reloads()).toBe(0);
  });
  it("does not let the boot record refuse the first page reload", () => {
    const { w, reloads, store } = makeWinSs(ENGINE + ENTRY);
    applyVloc(w, "/");
    store.set("zl:reload-guard-v2", JSON.stringify({ v: "/", t: Date.now(), n: 0, s: "boot" }));
    (zl(w) as unknown as { reload(): void }).reload();
    expect(reloads()).toBe(1);
  });
  it("pauses an engine self-reload of the same URL inside the window; the flag is one-shot", () => {
    const { w, reloads } = makeWinSs(ENGINE + ENTRY);
    applyVloc(w, "/");
    const l = zl(w) as unknown as { reload(): void };
    (w as Record<string, unknown>).__zlSelfReload = true;
    l.reload();
    expect(reloads()).toBe(0);

    l.reload();
    expect(reloads()).toBe(1);

    (w as Record<string, unknown>).__zlSelfReload = true;
    l.reload();
    expect(reloads()).toBe(1);
  });
  it("lets a flagged self-reload through once the window has expired", () => {
    const { w, reloads, store } = makeWinSs(ENGINE + ENTRY);
    applyVloc(w, "/");
    store.set("zl:reload-guard-v2", JSON.stringify({ v: "/", t: Date.now() - 16_000, n: 0, s: "page" }));
    (w as Record<string, unknown>).__zlSelfReload = true;
    (zl(w) as unknown as { reload(): void }).reload();
    expect(reloads()).toBe(1);
  });
  it("allows a flagged self-reload when the virtual URL moved since boot (SPA nav)", () => {
    const { w, reloads } = makeWinSs(ENGINE + ENTRY);
    applyVloc(w, "/");
    const hist = w.history as unknown as {
      pushState(s: unknown, t: string, u?: string | null): void;
    };
    hist.pushState({}, "", ENGINE + "/other");
    (w as Record<string, unknown>).__zlSelfReload = true;
    (zl(w) as unknown as { reload(): void }).reload();
    expect(reloads()).toBe(1);
  });
  it("passes reloads through when storage is unavailable (sandboxed)", () => {
    const { w } = makeWin(ENGINE + ENTRY);
    let reloads = 0;
    const nat = w.location as unknown as { reload(): void };
    nat.reload = () => {
      reloads++;
    };
    applyVloc(w, "/");
    const l = zl(w) as unknown as { reload(): void };
    l.reload();
    l.reload();
    expect(reloads).toBe(2);
  });
  it("keeps the repeat count across document boots", () => {
    const store = new Map<string, string>();
    const first = makeWinSs(ENGINE + ENTRY, store);
    applyVloc(first.w, "/");
    (zl(first.w) as unknown as { reload(): void }).reload();
    expect(first.reloads()).toBe(1);

    const second = makeWinSs(ENGINE + ENTRY, store);
    applyVloc(second.w, "/");
    (zl(second.w) as unknown as { reload(): void }).reload();
    expect(second.reloads()).toBe(0);
  });

  it("shares the repeat count between mirror and native reloads", () => {
    const { w, reloads } = makeWinSs(ENGINE + ENTRY);
    const nat = w.location as unknown as { reload(): void };
    const Location = class {
      reload(): void {
        nat.reload();
      }
    };
    w.Location = Location;
    expect(installReloadGuard(w)).toBe(true);
    applyVloc(w, "/");
    const mirror = zl(w) as unknown as { reload(): void };

    mirror.reload();
    new Location().reload();
    mirror.reload();
    expect(reloads()).toBe(1);
  });
});

describe("virtual-origin absolute URLs re-anchor, never punt to native (gsign-b13)", () => {
  const VO = "https://accounts.google.com";

  it("replaceState with an absolute virtual-origin URL re-anchors instead of punting", () => {
    const { w, state, calls } = makeWin(ENGINE + ENTRY);
    w.__zlVO = VO;
    applyVloc(w, "/v3/signin/identifier?hl=en", "virtual");
    const h = w.history as { replaceState(s: unknown, t: string, u?: string | null): void };
    h.replaceState({}, "", VO + "/v3/signin/identifier?hl=en&passive=true");
    const anchored = ENGINE + ENTRY + "/__zl_prel__/" + encodeURIComponent("/v3/signin/identifier?hl=en&passive=true");
    expect(state.href).toBe(anchored);
    expect(calls[0]).toBe("replace " + ENTRY + "/__zl_prel__/" + encodeURIComponent("/v3/signin/identifier?hl=en&passive=true"));
    expect(zl(w).href).toBe(VO + "/v3/signin/identifier?hl=en&passive=true");
  });

  it("pushState with an absolute virtual-origin URL re-anchors too", () => {
    const { w, state } = makeWin(ENGINE + ENTRY);
    w.__zlVO = VO;
    applyVloc(w, "/v3/signin/identifier", "virtual");
    const h = w.history as { pushState(s: unknown, t: string, u?: string | null): void };
    h.pushState({}, "", VO + "/v3/signin/challenge?kind=pwd");
    expect(state.href).toBe(ENGINE + ENTRY + "/__zl_prel__/" + encodeURIComponent("/v3/signin/challenge?kind=pwd"));
    expect(zl(w).href).toBe(VO + "/v3/signin/challenge?kind=pwd");
  });

  it("assign of an absolute virtual-origin URL stays inside the engine", () => {
    const { w, state } = makeWin(ENGINE + ENTRY);
    w.__zlVO = VO;
    applyVloc(w, "/v3/signin/identifier", "virtual");
    zl(w).assign(VO + "/v3/signin/challenge");
    expect(state.href).toBe(ENGINE + ENTRY + "/__zl_prel__/" + encodeURIComponent("/v3/signin/challenge"));
  });

  it("cross-origin absolutes still punt to the native call", () => {
    const { w, calls } = makeWin(ENGINE + ENTRY);
    w.__zlVO = VO;
    applyVloc(w, "/real", "virtual");
    (w.history as { replaceState(s: unknown, t: string, u?: string | null): void })
      .replaceState(1, "", "https://evil.com/x?a=1");
    expect(calls[0]).toBe("replace https://evil.com/x?a=1");
  });
});
describe("ancestor location helper (gsign)", () => {
  const anc = () => {
    const sets: string[] = [];
    const calls: string[] = [];
    const loc = {
      get href(): string {
        throw new Error("Blocked a frame with a cross-origin location read");
      },
      set href(v: string) {
        sets.push("href " + v);
      },
      replace(u: string) {
        calls.push("replace " + u);
      },
      assign(u: string) {
        calls.push("assign " + u);
      },
      reload() {
        calls.push("reload");
      },
    };
    return { win: { location: loc }, loc, sets, calls };
  };
  const helperOf = (w: Record<string, unknown>) =>
    w.__zlAncLoc as (win: unknown) => Record<string, unknown>;

  it("answers property reads from the realm's own virtual view", () => {
    const { w } = makeWin(ENGINE + ENTRY);
    applyVloc(w, "/home");
    applyAncLoc(w);
    const loc = helperOf(w)(anc().win);
    expect(loc.href).toBe(ENGINE + "/home");
    expect(loc.origin).toBe(ENGINE);
    expect(String(loc)).toBe(ENGINE + "/home");
  });

  it("forwards navigation writes and methods to the real ancestor", () => {
    const { w } = makeWin(ENGINE + ENTRY);
    applyVloc(w, "/home");
    applyAncLoc(w);
    const a = anc();
    const loc = helperOf(w)(a.win);
    (loc as { href: string }).href = "https://shell.host/";
    (loc as { replace: (u: string) => void }).replace("https://shell.host/x");
    expect(a.sets).toEqual(["href https://shell.host/"]);
    expect(a.calls).toEqual(["replace https://shell.host/x"]);
  });

  it("passes a same-origin ancestor through untouched", () => {
    const { w } = makeWin(ENGINE + ENTRY);
    applyVloc(w, "/home");
    applyAncLoc(w);
    const same = { location: { href: "https://same.host/x" } };
    expect(helperOf(w)(same)).toBe(same.location);
  });

  it.each(["readable", "throwing"] as const)(
    "uses the ancestor virtual origin for a %s ancestor",
    (kind) => {
      const { w } = makeWin(ENGINE + ENTRY);
      applyVloc(w, "/home");
      applyAncLoc(w);
      const vo = "https://ancestor.example";
      const throwing = anc();
      const win = kind === "readable"
        ? { location: { href: ENGINE + "/native", origin: ENGINE }, __zlVO: vo }
        : Object.assign(throwing.win, { __zlVO: vo });
      const loc = helperOf(w)(win);
      expect(loc.origin).toBe(vo);
      expect(loc.href).toBe(kind === "readable" ? ENGINE + "/native" : ENGINE + "/home");
    },
  );

  it("accepts a normalized default-port HTTP origin", () => {
    const { w } = makeWin(ENGINE + ENTRY);
    applyVloc(w, "/home");
    applyAncLoc(w);
    const readable = { href: ENGINE + "/native", origin: ENGINE };
    const loc = helperOf(w)({
      location: readable,
      __zlVO: "https://ancestor.example:443",
    });
    expect(loc.origin).toBe("https://ancestor.example");
    expect(loc.href).toBe(ENGINE + "/native");
  });

  it("keeps readable ancestor methods and writes forwarded with a marker", () => {
    const { w } = makeWin(ENGINE + ENTRY);
    applyVloc(w, "/home");
    applyAncLoc(w);
    const calls: string[] = [];
    let href = ENGINE + "/native";
    const location = {
      get href(): string { return href; },
      set href(v: string) { href = v; },
      origin: ENGINE,
      replace(u: string) { calls.push("replace " + u); },
      assign(u: string) { calls.push("assign " + u); },
      reload() { calls.push("reload"); },
    };
    const loc = helperOf(w)({ location, __zlVO: "https://ancestor.example" }) as {
      href: string;
      origin: string;
      replace(u: string): void;
      assign(u: string): void;
      reload(): void;
    };
    expect(loc.origin).toBe("https://ancestor.example");
    expect(loc.href).toBe(ENGINE + "/native");
    loc.replace("https://shell.host/x");
    loc.assign("https://shell.host/y");
    loc.reload();
    loc.href = "https://shell.host/";
    expect(href).toBe("https://shell.host/");
    expect(calls).toEqual([
      "replace https://shell.host/x",
      "assign https://shell.host/y",
      "reload",
    ]);
  });

  it("overrides a non-configurable origin accessor without changing href", () => {
    const { w } = makeWin(ENGINE + ENTRY);
    applyVloc(w, "/home");
    applyAncLoc(w);
    const location = { href: ENGINE + "/native" };
    Object.defineProperty(location, "origin", {
      get: () => ENGINE,
      configurable: false,
    });
    const loc = helperOf(w)({
      location,
      __zlVO: "https://ancestor.example",
    }) as { href: string; origin: string };
    expect(loc.origin).toBe("https://ancestor.example");
    expect(loc.href).toBe(ENGINE + "/native");
  });

  it.each([
    ["readable", "https://ancestor.example/path"],
    ["readable", "javascript:https://ancestor.example"],
    ["throwing", "https://ancestor.example/path"],
    ["throwing", "javascript:https://ancestor.example"],
  ] as const)("falls back for a %s ancestor with marker %s", (kind, marker) => {
    const { w } = makeWin(ENGINE + ENTRY);
    applyVloc(w, "/home");
    applyAncLoc(w);
    const a = anc();
    const readable = { href: ENGINE + "/native", origin: ENGINE };
    const win = kind === "readable"
      ? { location: readable, __zlVO: marker }
      : Object.assign(a.win, { __zlVO: marker });
    const loc = helperOf(w)(win) as { href: string; origin: string };
    if (kind === "readable") {
      expect(loc).toBe(readable);
      return;
    }
    expect(loc.href).toBe(ENGINE + "/home");
    expect(loc.origin).toBe(ENGINE);
  });

  it("uses the highest virtual ancestor for a native top handle only", () => {
    const { w } = makeWin(ENGINE + ENTRY);
    applyVloc(w, "/home");
    applyAncLoc(w);
    w.__zlVO = "https://child.example";
    const top = { location: { href: ENGINE + "/ui", origin: ENGINE } };
    const outer: Record<string, any> = { location: { href: ENGINE + "/outer", origin: ENGINE } };
    outer.parent = outer;
    const site = {
      location: { href: ENGINE + "/site", origin: ENGINE },
      __zl: {},
      __zlVO: "https://site.example",
      parent: outer,
    };
    w.parent = site;
    w.top = top;
    expect(helperOf(w)(top).origin).toBe("https://site.example");
    const arbitrary = { location: { href: ENGINE + "/other", origin: ENGINE } };
    expect(helperOf(w)(arbitrary)).toBe(arbitrary.location);
  });

  it("answers the realm's own window with its virtual view", () => {
    const { w } = makeWin(ENGINE + ENTRY);
    applyVloc(w, "/home");
    applyAncLoc(w);
    expect(helperOf(w)(w)).toBe(w.__zl);
  });

  it("falls back to native reads when no virtual view exists", () => {
    const { w } = makeWin(ENGINE + ENTRY);
    applyAncLoc(w);
    const a = anc();
    expect(helperOf(w)(a.win)).toBe(a.loc);
  });

  it("installs non-enumerable and is idempotent", () => {
    const { w } = makeWin(ENGINE + ENTRY);
    applyVloc(w, "/home");
    applyAncLoc(w);
    applyAncLoc(w);
    expect(Object.keys(w).includes("__zlAncLoc")).toBe(false);
    expect(typeof w.__zlAncLoc).toBe("function");
  });
});

describe("applyVloc virtual document surface", () => {
  function makeDocWin(href: string) {
    const docProto: Record<string, unknown> = {};
    const pairs: Array<[string, string]> = [
      ["URL", href],
      ["documentURI", href],
      ["baseURI", "https://engine.host/j/"],
      ["referrer", "https://engine.host/shell"],
    ];
    for (const [k, v] of pairs) {
      Object.defineProperty(docProto, k, {
        configurable: true,
        enumerable: true,
        get(): string {
          return v;
        },
      });
    }
    const doc = Object.create(docProto) as Record<string, unknown>;
    const proto: Record<string, unknown> = {};
    Object.defineProperty(proto, "origin", {
      configurable: true,
      enumerable: true,
      get(): string {
        return "https://engine.host";
      },
    });
    const win = Object.create(proto) as Record<string, unknown>;
    win.location = {
      href,
      origin: "https://engine.host",
      hash: "",
      assign(_u: string): void {},
      replace(_u: string): void {},
      reload(): void {},
    };
    win.history = {
      pushState(_s: unknown, _t: string, _u?: string | null): void {},
      replaceState(_s: unknown, _t: string, _u?: string | null): void {},
    };
    win.addEventListener = (): void => {};
    win.document = doc;
    win.__zlVO = "https://accounts.google.com";
    return { win, doc };
  }

  it("reports the virtual URL, base, referrer and origin in a virtual-origin realm", () => {
    const { win, doc } = makeDocWin("https://engine.host/j/abc123");
    applyVloc(win, "/v3/signin/identifier", "virtual");
    expect(String(doc.URL)).toBe("https://accounts.google.com/v3/signin/identifier");
    expect(String(doc.documentURI)).toBe("https://accounts.google.com/v3/signin/identifier");
    expect(String(doc.baseURI).startsWith("https://accounts.google.com/")).toBe(true);
    expect(String(doc.referrer)).toBe("https://accounts.google.com/");
    expect(String(win.origin)).toBe("https://accounts.google.com");
  });

  it("spoofs window.origin when it is an own accessor on the global (Chromium shape)", () => {
    const { win } = makeDocWin("https://engine.host/j/abc123");
    // Chromium defines origin on the window itself, not on Window.prototype.
    Object.defineProperty(win, "origin", {
      configurable: true,
      enumerable: true,
      get(): string {
        return "https://engine.host";
      },
    });
    applyVloc(win, "/v3/signin/identifier", "virtual");
    expect(String(win.origin)).toBe("https://accounts.google.com");
  });

  it("leaves the native document surface alone outside virtual-origin realms", () => {
    const { win, doc } = makeDocWin("https://engine.host/j/abc123");
    applyVloc(win, "/v3/signin/identifier");
    expect(String(doc.URL)).toBe("https://engine.host/j/abc123");
    expect(String(doc.documentURI)).toBe("https://engine.host/j/abc123");
    expect(String(doc.referrer)).toBe("https://engine.host/shell");
    expect(String(win.origin)).toBe("https://engine.host");
  });
});

describe("site-absolute URLs", () => {
  afterEach(() => setVlocSiteOrigin(""));

  it("maps a site-absolute pushState instead of letting the native call throw", () => {
    setVlocSiteOrigin("https://site.example");
    const { w, state } = makeWin(ENGINE + ENTRY);
    applyVloc(w, "/real");
    const h = w.history as { pushState(s: unknown, t: string, u?: string | null): void };
    h.pushState({}, "", "https://site.example/abs?y=2");
    expect(zl(w).pathname).toBe("/abs");
    expect(zl(w).search).toBe("?y=2");
    expect(state.href).toContain("/__zl_prel__/");
  });

  it("re-anchors a site-absolute assign onto the entry route", () => {
    setVlocSiteOrigin("https://site.example");
    const { w, state } = makeWin(ENGINE + ENTRY);
    applyVloc(w, "/real");
    zl(w).assign("https://site.example/spa/next?k=1");
    expect(state.href).toBe(ENGINE + ENTRY + "/__zl_prel__/" + encodeURIComponent("/spa/next?k=1"));
  });

  it("keeps a genuinely other-origin URL native", () => {
    setVlocSiteOrigin("https://site.example");
    const { w, state } = makeWin(ENGINE + ENTRY);
    applyVloc(w, "/real");
    zl(w).assign("https://other.site/x");
    expect(state.href).toBe("https://other.site/x");
  });

  it("stays inert until the handshake hands the site origin over", () => {
    const { w } = makeWin(ENGINE + ENTRY);
    applyVloc(w, "/real");
    const h = w.history as { pushState(s: unknown, t: string, u?: string | null): void };
    h.pushState({}, "", "https://site.example/abs");
    expect(zl(w).pathname).toBe("/real");
  });

  it("exposes an iterable ancestorOrigins DOMStringList", () => {
    const { w } = makeWin(ENGINE + ENTRY);
    applyVloc(w, "/real");
    const ao = (w.__zl as { ancestorOrigins: Iterable<string> & { length: number } }).ancestorOrigins;
    expect(ao.length).toBe(0);
    expect([...ao]).toEqual([]);
  });

  it("does not throw SecurityError when wrapping a cross-origin Location whose [[GetOwnProperty]] throws", () => {
    const view = {
      href: "https://accounts.google.com/v3/signin/identifier",
      origin: "https://accounts.google.com",
      hostname: "accounts.google.com",
      pathname: "/v3/signin/identifier",
      toString() { return this.href; },
    };
    const xoLoc = new Proxy({}, {
      get(_t, k) {
        if (k === "replace") return () => {};
        throw new DOMException("Blocked a frame from accessing a cross-origin frame.", "SecurityError");
      },
      getOwnPropertyDescriptor() {
        throw new DOMException("Blocked a frame from accessing a cross-origin frame.", "SecurityError");
      },
    });
    const w: Record<string, unknown> = { __zl: view };
    applyAncLoc(w);
    const ancLoc = w.__zlAncLoc as (win: unknown) => Record<string, unknown>;
    const topLoc = ancLoc({ location: xoLoc });
    expect(topLoc.href).toBe("https://accounts.google.com/v3/signin/identifier");
    expect(topLoc.origin).toBe("https://accounts.google.com");
    expect(String(topLoc)).toBe("https://accounts.google.com/v3/signin/identifier");
  });
});

describe("applyVloc synchronous voSeed", () => {
  it("seeds __zlVO before bootstrap-postmsg loads so __zl.origin never leaks proxy origin", () => {
    const w: Record<string, any> = {
      location: {
        href: "https://xylene-content.example/v3/signin/identifier",
        origin: "https://xylene-content.example",
        host: "xylene-content.example",
        hostname: "xylene-content.example",
        protocol: "https:",
        port: "",
        pathname: "/v3/signin/identifier",
        search: "",
        hash: "",
        assign() {},
        replace() {},
        reload() {},
      },
      __ZL: {
        locationOrigin: "virtual",
        voSeed: "/j/aHR0cHM6Ly9hY2NvdW50cy5nb29nbGUuY29t",
      },
    };
    w.parent = w;
    applyVloc(w, "/v3/signin/identifier", "virtual", true);
    expect(w.__zlVO).toBe("https://accounts.google.com");
    expect(w.__zl.origin).toBe("https://accounts.google.com");
    expect(w.__zl.host).toBe("accounts.google.com");
    expect(w.__ZL.voSeed).toBeUndefined();
  });

  it("preserves voSeed on decode failure and strips trailing path segments", () => {
    const bad = {
      location: { href: "https://proxy.example/r/abc", origin: "https://proxy.example", pathname: "/r/abc", search: "", hash: "", assign() {}, replace() {}, reload() {} },
      __ZL: { locationOrigin: "virtual", voSeed: "/j/!!!invalid!!!" },
    } as Record<string, unknown>;
    applyVloc(bad, "/", "virtual");
    expect(bad.__zlVO).toBeUndefined();
    expect((bad.__ZL as { voSeed?: string }).voSeed).toBe("/j/!!!invalid!!!");

    const trailing = {
      location: { href: "https://proxy.example/r/abc", origin: "https://proxy.example", pathname: "/r/abc", search: "", hash: "", assign() {}, replace() {}, reload() {} },
      __ZL: { locationOrigin: "virtual", voSeed: "/j/aHR0cHM6Ly9hY2NvdW50cy5nb29nbGUuY29t/extra" },
    } as Record<string, unknown>;
    applyVloc(trailing, "/", "virtual");
    expect(trailing.__zlVO).toBe("https://accounts.google.com");
    expect((trailing.__zl as { origin: string }).origin).toBe("https://accounts.google.com");
    expect((trailing.__zl as { host: string }).host).toBe("accounts.google.com");
    expect((trailing.__ZL as { voSeed?: string }).voSeed).toBeUndefined();
  });
});

describe("vloc /__zl_nav__/ decoding in history and baseURI", () => {
  it("decodes a same-virtual-origin /__zl_nav__/ URL in replaceState and resolveBase", () => {
    const target = "https://login.nvgs.nvidia.com/v1/login/identifier?preferred_nvidia=true";
    const marker = "/__zl_nav__/" + Buffer.from(target).toString("base64url");
    const baseMarker = "/__zl_nav__/" + Buffer.from("https://login.nvgs.nvidia.com/").toString("base64url");
    const pushed: string[] = [];
    const loc = {
      href: "https://engine.host/authorize?code=1",
      origin: "https://engine.host",
      pathname: "/authorize",
      search: "?code=1",
      hash: "",
      assign() {},
      replace() {},
      reload() {},
    };
    const history = {
      pushState(_s: unknown, _t: string, u?: string | null) { if (u) pushed.push(u); },
      replaceState(_s: unknown, _t: string, u?: string | null) { if (u) pushed.push(u); },
    };
    const w: Record<string, unknown> = {
      location: loc,
      history,
      __zlVO: "https://login.nvgs.nvidia.com",
      document: {
        querySelector: (sel: string) => sel === "base[href]" ? { getAttribute: () => baseMarker } : null,
      },
      addEventListener() {},
    };
    applyVloc(w, "/v1/login?preferred_nvidia=true", "virtual", true);
    const zl = w.__zl as { pathname: string; search: string; baseURI: string };
    expect(zl.baseURI).toBe("https://login.nvgs.nvidia.com/");
    history.replaceState({}, "", marker);
    expect(zl.pathname).toBe("/v1/login/identifier");
    expect(zl.search).toBe("?preferred_nvidia=true");
    expect(pushed[pushed.length - 1]).toBe("/v1/login/identifier?preferred_nvidia=true");
  });
});

describe("Navigation API url shimming (virtual origin)", () => {
  it("rewrites NavigationHistoryEntry.prototype.url and NavigationDestination.prototype.url", () => {
    class FakeNHE {}
    class FakeND {}
    Object.defineProperty(FakeNHE.prototype, "url", {
      configurable: true,
      enumerable: true,
      get(this: { _url: string }) { return this._url; },
    });
    Object.defineProperty(FakeND.prototype, "url", {
      configurable: true,
      enumerable: true,
      get(this: { _url: string }) { return this._url; },
    });
    const w: Record<string, unknown> = {
      __zlVO: "https://accounts.google.com",
      NavigationHistoryEntry: FakeNHE,
      NavigationDestination: FakeND,
      location: {
        href: "http://localhost:6002/v3/signin/identifier",
        origin: "http://localhost:6002",
        pathname: "/v3/signin/identifier",
        search: "",
        hash: "",
        assign() {},
        replace() {},
        reload() {},
      },
    };
    w.parent = w;
    applyVloc(w, "/v3/signin/identifier", "virtual", true);
    const e1 = Object.assign(Object.create(FakeNHE.prototype), { _url: "http://localhost:6002/v3/signin/identifier" });
    const e2 = Object.assign(Object.create(FakeNHE.prototype), { _url: "http://localhost:6002/v3/signin/identifier/__zl_prel__/%2F_%2Fbscframe" });
    const d1 = Object.assign(Object.create(FakeND.prototype), { _url: "http://localhost:6002/v3/signin/challenge/pwd" });
    expect(e1.url).toBe("https://accounts.google.com/v3/signin/identifier");
    expect(e2.url).toBe("https://accounts.google.com/_/bscframe");
    expect(d1.url).toBe("https://accounts.google.com/v3/signin/challenge/pwd");
    expect(Object.getOwnPropertyDescriptor(FakeNHE.prototype, "url")!.get?.name).toBe("get url");
  });
});

describe("applyIntersectionObserver", () => {
  it("substitutes document as root when rootMargin is non-zero in a cross-origin frame", () => {
    const seen: unknown[] = [];
    class FakeIO {
      constructor(_cb: unknown, opts?: unknown) {
        seen.push(opts);
      }
    }
    const doc = { nodeType: 9 };
    const xoTop = {
      get location() {
        throw new Error("SecurityError");
      },
    };
    const w: Record<string, unknown> = {
      IntersectionObserver: FakeIO,
      document: doc,
      top: xoTop,
    };
    applyIntersectionObserver(w);
    const IO = w.IntersectionObserver as new (cb: unknown, opts?: unknown) => unknown;
    const inst = new IO(() => {}, { root: null, rootMargin: "300px" });
    expect(inst instanceof FakeIO).toBe(true);
    expect(seen[0]).toEqual({ root: doc, rootMargin: "300px" });
    new IO(() => {}, { root: null, rootMargin: "0px" });
    expect(seen[1]).toEqual({ root: null, rootMargin: "0px" });
    const explicitRoot = { nodeType: 1 };
    new IO(() => {}, { root: explicitRoot, rootMargin: "300px" });
    expect(seen[2]).toEqual({ root: explicitRoot, rootMargin: "300px" });
  });
});
