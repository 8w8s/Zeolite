import { describe, expect, it } from "vitest";
import {
  applyAncestorStrings,
  beginVirtualOriginVerification,
  completeVirtualOriginVerification,
} from "../bootstrap/postmsg";

const ENGINE = "https://engine.example";
const SITE = "https://site.example";
const OTHER = "https://other.example";

type Realm = {
  w: Record<string, unknown>;
  location: { href: string; origin: string };
  document: { title: string };
  state: { title: string; failOrigin: boolean };
};

function makeRealm(): Realm {
  const state = { title: "Top title", failOrigin: false };
  const locationProto = {
    get origin(): string {
      if (state.failOrigin) throw new Error("native origin failure");
      return ENGINE;
    },
  };
  const location = Object.create(locationProto) as { href: string; origin: string };
  location.href = ENGINE + "/frame";
  const documentProto = {
    get title(): string {
      return state.title;
    },
  };
  const document = Object.create(documentProto) as { title: string };
  const w: Record<string, unknown> = { location, document };
  w.window = w;
  w.self = w;
  w.top = w;
  w.parent = w;
  return { w, location, document, state };
}

function begin(realm: Realm): object {
  applyAncestorStrings(realm.w);
  const nonce = beginVirtualOriginVerification(realm.w);
  if (!nonce) throw new Error("watcher installation failed");
  return nonce;
}

function verified(origin = SITE): Realm {
  const realm = makeRealm();
  const nonce = begin(realm);
  completeVirtualOriginVerification(realm.w, nonce, origin);
  return realm;
}

function pair(): { top: Realm; child: Realm } {
  const top = verified();
  const child = verified();
  child.w.top = top.w;
  return { top, child };
}

function reader(w: Record<string, unknown>): (kind: string) => string {
  const read = w.__zlAncStr;
  if (typeof read !== "function") throw new Error("ancestor helper missing");
  return read as (kind: string) => string;
}

function expectSecurity(fn: () => unknown): void {
  try {
    fn();
  } catch (error) {
    expect((error as { name?: unknown }).name).toBe("SecurityError");
    return;
  }
  throw new Error("expected SecurityError");
}

describe("verified ancestor string reads", () => {
  it("returns the verified origin and current native title", () => {
    const { top, child } = pair();
    expect(reader(child.w)("topOrigin")).toBe(SITE);
    expect(reader(child.w)("topTitle")).toBe("Top title");
    top.state.title = "Changed title";
    expect(reader(child.w)("topTitle")).toBe("Changed title");
  });

  it("rejects pending verification", () => {
    const top = makeRealm();
    const child = makeRealm();
    begin(top);
    begin(child);
    child.w.top = top.w;
    expectSecurity(() => reader(child.w)("topOrigin"));
  });

  it("rejects a stale verification nonce", () => {
    const top = makeRealm();
    const stale = begin(top);
    top.w.document = makeRealm().document;
    begin(top);
    completeVirtualOriginVerification(top.w, stale, SITE);
    const child = verified();
    child.w.top = top.w;
    expectSecurity(() => reader(child.w)("topTitle"));
  });

  it("rejects a navigated top document", () => {
    const { top, child } = pair();
    top.location.href = ENGINE + "/navigated";
    expectSecurity(() => reader(child.w)("topOrigin"));
  });

  it("rejects a navigated calling document", () => {
    const { child } = pair();
    child.location.href = ENGINE + "/navigated-child";
    expectSecurity(() => reader(child.w)("topTitle"));
  });

  it("does not trust forged public origin markers", () => {
    const top = makeRealm();
    const child = makeRealm();
    begin(top);
    begin(child);
    Object.defineProperty(top.w, "__zlVO", { value: SITE, configurable: true });
    Object.defineProperty(child.w, "__zlVO", { value: SITE, configurable: true });
    child.w.top = top.w;
    expectSecurity(() => reader(child.w)("topOrigin"));
  });

  it("rejects a missing intermediate watcher", () => {
    const top = makeRealm();
    applyAncestorStrings(top.w);
    const child = verified();
    child.w.top = top.w;
    expectSecurity(() => reader(child.w)("topTitle"));
  });

  it("rejects a cross-site caller", () => {
    const top = verified();
    const child = verified(OTHER);
    child.w.top = top.w;
    expectSecurity(() => reader(child.w)("topOrigin"));
  });

  it("rejects an unverified cross-realm caller", () => {
    const top = verified();
    const outsider = makeRealm();
    const watch = (top.w as Record<PropertyKey, unknown>)[Symbol.for("__zlVOVerified")];
    if (!watch || typeof watch !== "object") throw new Error("watcher missing");
    const readAncStr = (watch as { readAncStr?: unknown }).readAncStr;
    if (typeof readAncStr !== "function") throw new Error("reader missing");
    expectSecurity(() => Reflect.apply(readAncStr, watch, ["topOrigin", outsider.w]));
  });

  it("converts native origin getter failure to SecurityError", () => {
    const { top, child } = pair();
    top.state.failOrigin = true;
    expectSecurity(() => reader(child.w)("topOrigin"));
  });

  it("rejects a missing native title getter", () => {
    const top = makeRealm();
    top.w.document = Object.create(null) as { title: string };
    const nonce = begin(top);
    completeVirtualOriginVerification(top.w, nonce, SITE);
    const child = verified();
    child.w.top = top.w;
    expectSecurity(() => reader(child.w)("topTitle"));
  });

  it("installs a stable non-configurable helper and rejects unknown kinds", () => {
    const { child } = pair();
    const before = Object.getOwnPropertyDescriptor(child.w, "__zlAncStr");
    expect(before).toMatchObject({
      configurable: false,
      enumerable: false,
      writable: false,
    });
    const installed = before?.value as unknown;
    if (typeof installed !== "function") throw new Error("helper descriptor missing");
    expect(installed.name).toBe("__zlAncStr");
    expect(installed.length).toBe(1);
    applyAncestorStrings(child.w);
    expect(Object.getOwnPropertyDescriptor(child.w, "__zlAncStr")?.value).toBe(before?.value);
    expectSecurity(() => reader(child.w)("topHref"));
  });
});
