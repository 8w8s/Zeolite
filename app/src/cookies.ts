import { decodeNavHandleRoot } from "./codec";
import { DIAG } from "./diag";
import { traceDecision } from "./tracing";
import { openDb, idbGet, idbPut, STORE_COOKIES } from "./extensions/idb";

import { attachWasmPsl, getDomain } from "./psl";
import { initCookiesWasmGlue, type CookiesWasmCore } from "./cookieswasm";

export type SameSite = "strict" | "lax" | "none";

function parseWasmJson<T>(raw: string, fallback: T): T {
  try {
    return JSON.parse(raw) as T;
  } catch {
    return fallback;
  }
}


type SameSitePolicy = "off" | "approx";

export type JarConflictRule = "import-wins" | "keep-existing" | "keep-newest";

export interface CookieRequestContext {

  initiator?: string;

  navigation?: boolean;

  clientId?: string;
}

let sameSitePolicy: SameSitePolicy = "off";

export function setSameSitePolicy(p: unknown): SameSitePolicy {
  sameSitePolicy = p === "approx" ? "approx" : "off";
  return sameSitePolicy;
}

export interface Cookie {
  name: string;
  value: string;
  domain: string;

  hostOnly: boolean;
  path: string;
  secure: boolean;
  httpOnly: boolean;
  sameSite: SameSite | null;
  expires: number;
  created: number;
}

interface VirtualOrigin {
  origin: string;
  id: string;
}

export interface SetCookieResult {
  name: string;
  stored: boolean;
  deleted: boolean;
  rejected?: string;
  cookie?: Cookie;
  replaced?: boolean;
  namespace?: string;
}

const COOKIE_NAME_RE = /^[!#$%&'*+\-.^_`|~0-9A-Za-z]+$/;

const COOKIE_OCTET_RE = /^[\x21\x23-\x2B\x2D-\x3A\x3C-\x5B\x5D-\x7E]*$/;

function isValidCookieName(s: string): boolean {
  return COOKIE_NAME_RE.test(s);
}

function isValidCookieValue(s: string): boolean {
  return COOKIE_OCTET_RE.test(s);
}

function isValidFacadePath(p: string): boolean {
  return !/[\x00-\x1F\x7F;]/.test(p);
}

export interface JarCookieChange {
  result: SetCookieResult;
  responseUrl: string;
  fromScript: boolean;
}

const jarChangeListeners = new Set<(c: JarCookieChange) => void>();

export function onCookieJarChange(l: (c: JarCookieChange) => void): () => void {
  jarChangeListeners.add(l);
  return () => jarChangeListeners.delete(l);
}

function noteJarChange(result: SetCookieResult, responseUrl: string, fromScript: boolean): void {
  if (!result.cookie) return;
  for (const l of [...jarChangeListeners]) {
    try {
      l({ result, responseUrl, fromScript });
    } catch {
    }
  }
}

const registry = new Map<string, VirtualOrigin>();

const originById = new Map<string, string>();

const COOKIE_ENC = new TextEncoder();

function originJarId(origin: string): string {
  return "o" + Array.from(COOKIE_ENC.encode(new URL(origin).origin), b => b.toString(16).padStart(2, "0")).join("");
}

export function registerOrigin(origin: string): VirtualOrigin {
  origin = new URL(origin).origin;
  let e = registry.get(origin);
  if (!e) {
    e = { origin, id: originJarId(origin) };
    registry.set(origin, e);
    originById.set(e.id, origin);
  }
  return e;
}

const TEST_WASM_SYM = Symbol.for("__zlTestCookiesWasm");
let testWasmCore: CookiesWasmCore | null =
  ((globalThis as Record<symbol, CookiesWasmCore | undefined>)[TEST_WASM_SYM] ?? null);
let wasmCore: CookiesWasmCore | null = testWasmCore;
if (wasmCore && typeof wasmCore.getPublicSuffix === "function" && typeof wasmCore.getDomain === "function") {
  const c = wasmCore;
  attachWasmPsl({
    getPublicSuffix: (input, allowPrivate) => c.getPublicSuffix!(input, allowPrivate),
    getDomain: (input, allowPrivate) => c.getDomain!(input, allowPrivate),
  });
}

function requireWasm(): CookiesWasmCore {
  if (!wasmCore) throw new Error("zeolite: cookies wasm not initialized");
  return wasmCore;
}

export function attachCookiesWasmForTests(core: CookiesWasmCore | null): void {
  testWasmCore = core;
  wasmCore = core;
  if (core && typeof core.getPublicSuffix === "function" && typeof core.getDomain === "function") {
    attachWasmPsl({
      getPublicSuffix: (input, allowPrivate) => core.getPublicSuffix!(input, allowPrivate),
      getDomain: (input, allowPrivate) => core.getDomain!(input, allowPrivate),
    });
  }
}

const jarChains = new Map<string, Promise<unknown>>();
const JAR_CHAIN_GLOBAL = "\u0000jar";
let wholeJarBarrier: Promise<void> = Promise.resolve();

function setJarTail(key: string, p: Promise<unknown>): void {
  const settled = p.then(() => undefined, () => undefined);
  jarChains.set(key, settled);
  void settled.finally(() => {
    if (jarChains.get(key) === settled) jarChains.delete(key);
  });
}

export function onJarChain<T>(key: string, fn: () => T): T {
  const prev = jarChains.get(key) ?? Promise.resolve();
  let out!: T;
  let err: unknown;
  let threw = false;
  try {
    out = fn();
  } catch (e) {
    threw = true;
    err = e;
  }
  setJarTail(key, prev);
  if (threw) throw err;
  return out;
}

export function withJarChain<T>(key: string, fn: () => T): Promise<T> {
  const prev = jarChains.get(key) ?? Promise.resolve();
  const gate = key === JAR_CHAIN_GLOBAL ? prev : Promise.all([prev, wholeJarBarrier]);
  const run = gate.then(fn, fn);
  setJarTail(key, run);
  return run;
}

async function withWholeJar<T>(fn: () => T): Promise<T> {
  let release!: () => void;
  const prevBarrier = wholeJarBarrier;
  wholeJarBarrier = new Promise<void>((r) => { release = r; });
  try {
    await prevBarrier;
    await Promise.all([...jarChains.values()].map((p) => p.catch(() => undefined)));
    return await withJarChain(JAR_CHAIN_GLOBAL, fn);
  } finally {
    release();
  }
}

interface WasmOutcome {
  name: string;
  stored: boolean;
  deleted: boolean;
  rejected?: string;
  cookie?: Cookie | null;
  replaced?: boolean;
  evicted?: Cookie[];
}

export async function initCookiesWasm(): Promise<void> {
  const core = await initCookiesWasmGlue();
  if (typeof core.getPublicSuffix === "function" && typeof core.getDomain === "function") {
    attachWasmPsl({
      getPublicSuffix: (input, allowPrivate) => core.getPublicSuffix!(input, allowPrivate),
      getDomain: (input, allowPrivate) => core.getDomain!(input, allowPrivate),
    });
  }
  await withWholeJar(() => {
    wasmCore = core;
  });
}

const PROFILE_DEFAULT = "default";

export function isDefaultJarNamespace(ns: string | undefined): boolean {
  return ns === PROFILE_DEFAULT;
}

const PROFILE_UNBOUND = "\u0000unbound";
const SEP = "\u0000";
let profile = PROFILE_DEFAULT;

const clientRoots = new Map<string, string>();
const rootProfiles = new Map<string, string>();
const unboundClients = new Set<string>();

function rootOf(clientId?: string): string | null {
  if (!clientId) return null;
  return clientRoots.get(clientId) ?? (rootProfiles.has(clientId) ? clientId : null);
}

function activeProfile(clientId?: string): string {
  const root = rootOf(clientId);
  if (root) {

    return rootProfiles.get(root) ?? (profileRestoreFailed || anySessionProfileActive() ? PROFILE_UNBOUND : PROFILE_DEFAULT);
  }
  if (clientId && unboundClients.has(clientId)) return PROFILE_UNBOUND;
  if (profileRestoreFailed && !globalProfileAssigned) return PROFILE_UNBOUND;
  return profile;
}

function namespaceForProfile(pid: string, root: string | null): string {
  if (pid === PROFILE_DEFAULT) return PROFILE_DEFAULT;
  return root ? `client:${encodeURIComponent(root)}:${encodeURIComponent(pid)}` : `legacy:${encodeURIComponent(pid)}`;
}

function namespaceForClient(clientId?: string): string {
  return namespaceForProfile(activeProfile(clientId), rootOf(clientId));
}

const UNBOUND_GLOBAL_NAMESPACE = namespaceForProfile(PROFILE_UNBOUND, null);

export function anySessionProfileActive(): boolean {
  if (profile !== PROFILE_DEFAULT) return true;
  for (const pid of rootProfiles.values()) if (pid !== PROFILE_DEFAULT) return true;
  return false;
}

const PROFILE_CACHE = "zeolite-jar-profile-v1";
let jarProfilesPromise: Promise<void> | null = null;
let profilePersistChain: Promise<void> = Promise.resolve();
let profileRestoreFailed = false;
let globalProfileAssigned = false;
const assignedRoots = new Set<string>();

function validProfileName(value: unknown): value is string {
  return typeof value === "string" && value.length > 0 && value.length <= 64 && !value.includes(SEP);
}

export function jarProfilesReady(): Promise<void> {
  if (!jarProfilesPromise) {
    jarProfilesPromise = (async () => {
      if (typeof caches === "undefined") throw new Error("profile storage unavailable");
      const c = await caches.open(PROFILE_CACHE);
      const r = await c.match("profiles");
      if (!r) return;
      const j = (await r.json()) as { v?: unknown; profile?: unknown; roots?: unknown; uncertain?: unknown };
      if (!j || (j.v !== undefined && j.v !== 1) || (j.uncertain !== undefined && typeof j.uncertain !== "boolean") || !validProfileName(j.profile) || !j.roots || typeof j.roots !== "object" || Array.isArray(j.roots)) {
        throw new Error("invalid profile snapshot");
      }
      const roots = Object.entries(j.roots);
      if (roots.some(([root, pid]) => !root || !validProfileName(pid))) throw new Error("invalid root profile");
      if (j.uncertain === true) profileRestoreFailed = true;

      if (!globalProfileAssigned) profile = j.profile;
      for (const [root, pid] of roots) {
        if (!assignedRoots.has(root)) rootProfiles.set(root, pid as string);
      }
    })().catch(() => {

      profileRestoreFailed = true;
    });
  }
  return jarProfilesPromise;
}

function persistJarProfiles(): void {
  profilePersistChain = profilePersistChain.then(async () => {
    // Restore untouched roots before writing, otherwise a host pushing

    await jarProfilesReady();
    if (typeof caches === "undefined") return;
    const snapshot = { v: 1, profile, roots: Object.fromEntries(rootProfiles), uncertain: profileRestoreFailed };
    const c = await caches.open(PROFILE_CACHE);
    await c.put("profiles", new Response(JSON.stringify(snapshot)));
  }).catch(() => {

  });
}

function profileNameForNamespace(namespace: string): string {
  if (namespace === PROFILE_DEFAULT) return PROFILE_DEFAULT;
  const clientNamespace = namespace.startsWith("client:");
  const rest = clientNamespace ? namespace.slice("client:".length) : namespace;
  const value = clientNamespace
    ? rest.slice(rest.lastIndexOf(":") + 1)
    : rest.startsWith("legacy:")
      ? rest.slice("legacy:".length)
      : rest;
  try {
    return decodeURIComponent(value);
  } catch {
    return value;
  }
}

function clearNamespace(namespace: string): void {
  if (wasmCore) wasmCore.clearNs(namespace);
}

const navHandleRoots = new Map<string, { root: string; expires: number }>();

function navHandleToken(routeUrl: string | undefined): string | null {
  if (!routeUrl) return null;
  try {
    const u = routeUrl.startsWith("/") ? new URL(routeUrl, "https://z.invalid") : new URL(routeUrl);
    const q = u.searchParams.get("zlNavh");
    if (q) return q;
    return /^\/__zl_navh__\/([^/]+)/.exec(u.pathname)?.[1] ?? null;
  } catch {
    return null;
  }
}

export function registerJarNavHandle(routeUrl: string, clientId?: string): void {
  const root = rootOf(clientId) ?? clientId ?? null;
  const token = navHandleToken(routeUrl);
  if (!root || !rootProfiles.has(root) || !token) return;
  const now = Date.now();
  for (const [key, value] of navHandleRoots) if (value.expires <= now) navHandleRoots.delete(key);
  navHandleRoots.set(token, { root, expires: now + 120_000 });
  while (navHandleRoots.size > 256) {
    const oldest = navHandleRoots.keys().next().value;
    if (oldest === undefined) break;
    navHandleRoots.delete(oldest);
  }
}

export function inheritJarClient(
  sourceId: string | undefined,
  resultingId: string | undefined,
  routeUrl?: string,
): string | undefined {
  const token = navHandleToken(routeUrl);
  const pending = token ? navHandleRoots.get(token) : undefined;
  if (token && pending) navHandleRoots.delete(token);
  const root = rootOf(sourceId) ?? (
    pending && pending.expires > Date.now() && rootProfiles.has(pending.root) ? pending.root : null
  ) ?? (token ? decodeNavHandleRoot(token) : null);
  if (sourceId && root) {
    clientRoots.set(sourceId, root);
    unboundClients.delete(sourceId);
  }
  if (resultingId) {
    if (root) {
      clientRoots.set(resultingId, root);
      unboundClients.delete(resultingId);
    } else {
      clientRoots.delete(resultingId);
      unboundClients.delete(resultingId);
    }
  }
  return root ?? sourceId;
}

export function markJarClientUnbound(clientId?: string): void {
  if (clientId && !rootOf(clientId) && anySessionProfileActive()) unboundClients.add(clientId);
}

export function pruneJarClients(activeClientIds: ReadonlySet<string>): void {
  const liveRoots = new Set<string>();
  let prunedProfiles = false;
  for (const [id, root] of clientRoots) if (activeClientIds.has(id)) liveRoots.add(root);
  for (const [root, pid] of rootProfiles) {
    if (!activeClientIds.has(root) && !liveRoots.has(root)) {
      assignedRoots.add(root);
      rootProfiles.delete(root);
      prunedProfiles = true;
      if (pid !== PROFILE_DEFAULT) clearNamespace(namespaceForProfile(pid, root));
    }
  }
  for (const [id, root] of clientRoots) {
    if (!activeClientIds.has(id)) {
      clientRoots.delete(id);
    } else if (!rootProfiles.has(root) && anySessionProfileActive()) {

      clientRoots.delete(id);
      unboundClients.add(id);
    }
  }
  for (const id of unboundClients) if (!activeClientIds.has(id)) unboundClients.delete(id);
  for (const [token, entry] of navHandleRoots) {
    if (entry.expires <= Date.now() || !rootProfiles.has(entry.root)) navHandleRoots.delete(token);
  }

  if (prunedProfiles) persistJarProfiles();
}

export function setJarProfile(p: unknown, clientId?: string): { ok: boolean; profile: string } {
  const next = validProfileName(p) ? p : PROFILE_DEFAULT;
  if (clientId) {
    const root = rootOf(clientId) ?? clientId;
    const prev = rootProfiles.get(root) ?? PROFILE_DEFAULT;
    assignedRoots.add(root);
    rootProfiles.set(root, next);
    clientRoots.set(clientId, root);
    if (prev !== PROFILE_DEFAULT && prev !== next) {
      clearNamespace(namespaceForProfile(prev, root));
    }
    persistJarProfiles();
    return { ok: true, profile: next };
  }
  globalProfileAssigned = true;
  const prev = profile;
  if (prev !== PROFILE_DEFAULT && prev !== next) {
    clearNamespace(namespaceForProfile(prev, null));
  }
  profile = next;
  persistJarProfiles();
  return { ok: true, profile };
}

export function jarProfileState(clientId?: string): string {
  return activeProfile(clientId);
}

export function jarClientHasRoot(clientId?: string): boolean {
  return !!rootOf(clientId);
}

interface ParsedUrl {
  origin: string;
  host: string;
  path: string;
  secure: boolean;
}

function parseUrl(u: string): ParsedUrl | null {
  try {
    const p = new URL(u);
    if (p.protocol !== "https:" && p.protocol !== "http:") return null;
    return {
      origin: p.origin,
      host: p.hostname.toLowerCase(),
      path: p.pathname || "/",
      secure: p.protocol === "https:",
    };
  } catch {
    return null;
  }
}

function looksLikeIp(host: string): boolean {
  return /^\d+\.\d+\.\d+\.\d+$/.test(host);
}

export function domainMatch(host: string, domain: string): boolean {
  return requireWasm().domainMatch!(host, domain);
}

function siteOfHost(host: string): string {
  if (looksLikeIp(host) || !host.includes(".")) return host;
  return getDomain(host, { allowPrivateDomains: true }) ?? host;
}

function sameSiteModeFor(u: ParsedUrl, ctx?: CookieRequestContext): 0 | 1 | 2 {
  if (sameSitePolicy !== "approx") return 0;
  const init = ctx?.initiator ? parseUrl(ctx.initiator) : null;
  if (!init) return 0;
  if (u.secure === init.secure && siteOfHost(u.host) === siteOfHost(init.host)) return 0;
  return ctx?.navigation === true ? 1 : 2;
}

function sameSiteAllowsMode(c: Cookie, mode: 0 | 1 | 2): boolean {
  if (mode === 0) return true;
  const effective = c.sameSite ?? "lax";
  if (effective === "none") return true;
  return mode === 1 && effective === "lax";
}

export function pathMatch(reqPath: string, cookiePath: string): boolean {
  return requireWasm().pathMatch!(reqPath, cookiePath);
}

export function parseCookieDate(s: string): number | null {
  return requireWasm().parseCookieDate!(s) ?? null;
}

export const COOKIE_MAX_PER_DOMAIN = 180;

export const COOKIE_MAX_TOTAL = 3300;

function noteEvictions(removed: Cookie[], namespace: string): void {
  if (!removed.length) return;
  for (const c of removed) {
    noteJarChange(
      { name: c.name, stored: false, deleted: true, cookie: c, replaced: true, namespace },
      "",
      false,
    );
  }
  DIAG.emit({
    category: "COOKIE",
    cause: "browser_limit",
    severity: "info",
    message: "jar limit enforcement removed " + removed.length + " cookie(s)",
  });
}

function emitWasmRejection(reason: string, name: string, responseUrl: string): void {
  switch (reason) {
    case "malformed":
      DIAG.emit({ category: "COOKIE", cause: "blocked", severity: "warning", message: "set-cookie rejected: malformed" });
      return;
    case "control character":
      DIAG.emit({ category: "COOKIE", cause: "blocked", severity: "warning", message: "set-cookie rejected: control character in name or value" });
      return;
    case "samesite none without secure":
      DIAG.emit({ category: "COOKIE", cause: "blocked", severity: "warning", message: "set-cookie rejected: samesite none without secure" });
      return;
    case "secure from insecure origin":
      DIAG.emit({ category: "COOKIE", cause: "blocked", severity: "warning", message: "set-cookie rejected: secure cookie from insecure origin" });
      return;
    case "domain":
      DIAG.emit({
        category: "COOKIE",
        cause: "blocked",
        severity: "warning",
        message: "set-cookie rejected: domain does not scope response host",
        url: responseUrl,
      });
      traceDecision({ subsystem: "cookies", original: responseUrl, result: "rejected:domain " + name });
      return;
    case "prefix requires secure":
      DIAG.emit({ category: "COOKIE", cause: "blocked", severity: "warning", message: "set-cookie rejected: __Secure- or __Host- prefix without secure" });
      return;
    case "__Host- requires host-only and path /":
      DIAG.emit({ category: "COOKIE", cause: "blocked", severity: "warning", message: "set-cookie rejected: __Host- prefix needs host-only and path /" });
      return;
    case "size":
      DIAG.emit({ category: "COOKIE", cause: "blocked", severity: "warning", message: "set-cookie rejected: name+value exceed the 4096-byte limit" });
      traceDecision({ subsystem: "cookies", original: responseUrl, result: "rejected:size " + name });
      return;
    case "httponly":
      DIAG.emit({ category: "COOKIE", cause: "blocked", severity: "warning", message: "document.cookie write refused: HttpOnly cookie" });
      return;
    case "secure shadow":
      DIAG.emit({ category: "COOKIE", cause: "blocked", severity: "warning", message: "set-cookie refused: a non-secure write would shadow a secure cookie" });
      return;
  }
}

function wasmOutcomeToResult(o: WasmOutcome, namespace: string, responseUrl: string, fromScript: boolean): SetCookieResult {
  if (o.stored && o.cookie) {
    noteEvictions(o.evicted ?? [], namespace);
    schedulePersist();
    traceDecision({ subsystem: "cookies", original: responseUrl, result: "stored " + o.cookie.name });
    const result: SetCookieResult = { name: o.name, stored: true, deleted: false, cookie: o.cookie, replaced: !!o.replaced, namespace };
    noteJarChange(result, responseUrl, fromScript);
    return result;
  }
  if (o.deleted) {
    schedulePersist();
    traceDecision({ subsystem: "cookies", original: responseUrl, result: "deleted " + o.name });
    const result: SetCookieResult = { name: o.name, stored: false, deleted: true, cookie: o.cookie ?? undefined, replaced: true, namespace };
    noteJarChange(result, responseUrl, fromScript);
    return result;
  }
  if (o.rejected) {
    emitWasmRejection(o.rejected, o.name, responseUrl);
    return { name: o.name, stored: false, deleted: false, rejected: o.rejected };
  }
  return { name: o.name, stored: false, deleted: false };
}

function admitCookie(
  responseUrl: string,
  header: string,
  fromScript = false,
  namespace = PROFILE_DEFAULT,
): SetCookieResult {
  const u = parseUrl(responseUrl);
  if (!u) return { name: "", stored: false, deleted: false, rejected: "malformed" };
  const bucket = registerOrigin(u.origin).id;
  const batch = requireWasm().storeBatch(namespace, bucket, responseUrl, JSON.stringify([header]), fromScript, Date.now());
  const parsed = parseWasmJson<WasmOutcome[]>(batch, []);
  if (parsed.length === 1) return wasmOutcomeToResult(parsed[0], namespace, responseUrl, fromScript);
  return { name: "", stored: false, deleted: false, rejected: "malformed" };
}

export function jarHeaders(resp: Response): Headers {
  const raw = (resp as Response & { rawHeaders?: Array<[string, string]> }).rawHeaders;
  if (!Array.isArray(raw)) return resp.headers;
  let hasSetCookie = false;
  for (let i = 0; i < raw.length; i++) {
    const k = raw[i][0];
    if (k.length === 10 && k.toLowerCase() === "set-cookie") {
      hasSetCookie = true;
      break;
    }
  }
  if (!hasSetCookie) return resp.headers;
  const h = new Headers();

  const setCookies: string[] = [];
  for (const [k, v] of raw) {
    if (k.length === 10 && k.toLowerCase() === "set-cookie") setCookies.push(v);
    h.append(k, v);
  }
  if (setCookies.length) (h as Headers & { rawSetCookies?: string[] }).rawSetCookies = setCookies;
  return h;
}

function cookieAttrBits(header: string): string {
  const d = /;\s*domain=([^;]+)/i.exec(header);
  const p = /;\s*path=([^;]+)/i.exec(header);
  const ss = /;\s*samesite=([^;]+)/i.exec(header);
  return (
    "d=" + (d ? d[1].trim().toLowerCase() : "-") +
    " p=" + (p ? p[1].trim() : "-") +
    (/(?:^|;\s*)secure\b/i.test(header) ? " sec" : "") +
    (/(?:^|;\s*)httponly\b/i.test(header) ? " http" : "") +
    " ss=" + (ss ? ss[1].trim().toLowerCase() : "-")
  );
}

export function signInDiagHost(u: string): boolean {
  try {
    return /(^|\.)(google|youtube|googleusercontent|gstatic|ggpht|googleapis)\.com$/.test(new URL(u).hostname);
  } catch {
    return false;
  }
}

function logSetCookie(url: string, header: string, r: SetCookieResult, via: string, traceId?: string, clientId?: string): void {
  const word = r.rejected ? "rejected:" + r.rejected : r.deleted ? "deleted" : r.stored ? "stored" : "noop";
  DIAG.emit({ traceId, clientId, category: "COOKIE", severity: signInDiagHost(url) ? "warning" : "info", cause: "proxy", message: "set-cookie " + r.name + " " + cookieAttrBits(header) + " -> " + word + " " + via, url });
}

export function applySetCookie(responseUrl: string, headers: Headers, clientId?: string, traceId?: string): SetCookieResult[] {
  const rawSetCookies = (headers as Headers & { rawSetCookies?: string[] }).rawSetCookies;
  const getSetCookie = (headers as Headers & { getSetCookie?: () => string[] }).getSetCookie;
  const raw = rawSetCookies ?? (typeof getSetCookie === "function" ? getSetCookie.call(headers) : []);
  const joined = raw.length === 0 && headers.has("set-cookie") ? headers.get("set-cookie")! : "";
  const list = raw.length > 0 ? raw : joined ? joined.split(/,(?=\s*[!#$%&'*+.^_`|~0-9A-Za-z-]+\s*=)/) : [];
  if (list.length === 0) return [];

  const ns = namespaceForClient(clientId);
  if (ns === UNBOUND_GLOBAL_NAMESPACE) return [];

  const u = parseUrl(responseUrl);
  const originKey = u ? u.origin : responseUrl;
  return onJarChain(originKey, () => {
    let out: SetCookieResult[];
    if (!u) {
      out = list.map(() => ({ name: "", stored: false, deleted: false, rejected: "malformed" }));
    } else {
      const bucket = registerOrigin(u.origin).id;
      const batch = requireWasm().storeBatch(ns, bucket, responseUrl, JSON.stringify(list), false, Date.now());
      const parsed = parseWasmJson<WasmOutcome[]>(batch, []);
      out = list.map((_, i) =>
        i < parsed.length
          ? wasmOutcomeToResult(parsed[i], ns, responseUrl, false)
          : { name: "", stored: false, deleted: false, rejected: "malformed" },
      );
    }
    for (let i = 0; i < list.length; i++) logSetCookie(responseUrl, list[i], out[i], "net", traceId, clientId);
    return out;
  });
}

export function cookieHeaderFor(requestUrl: string, ctx?: CookieRequestContext): string | null {
  const u = parseUrl(requestUrl);
  if (!u) return null;
  const namespace = namespaceForClient(ctx?.clientId);
  if (namespace === UNBOUND_GLOBAL_NAMESPACE) return null;
  const mode = sameSiteModeFor(u, ctx);
  const w = requireWasm();
  const raw = w.matchRequestHeader!(namespace, requestUrl, Date.now(), mode);
  if (raw.charCodeAt(0) === 49) schedulePersist();
  return raw.length > 1 ? raw.slice(1) : null;
}

export function documentCookieRead(pageUrl: string, clientId?: string): string {
  const u = parseUrl(pageUrl);
  if (!u) return "";
  const namespace = namespaceForClient(clientId);
  if (namespace === UNBOUND_GLOBAL_NAMESPACE) return "";
  return requireWasm().matchDocumentHeader!(namespace, pageUrl, Date.now());
}

function matchDocumentCookies(pageUrl: string, clientId?: string): Cookie[] {
  const u = parseUrl(pageUrl);
  if (!u) return [];
  const namespace = namespaceForClient(clientId);
  if (namespace === UNBOUND_GLOBAL_NAMESPACE) return [];
  return parseWasmJson<Cookie[]>(requireWasm().matchDocument(namespace, pageUrl, Date.now()), []);
}

export interface FacadeCookie {
  name: string;
  value: string;
  path: string;
  secure: boolean;
  sameSite: SameSite | null;
  expires: number;
}

export function documentCookieItems(pageUrl: string, clientId?: string): FacadeCookie[] {
  return matchDocumentCookies(pageUrl, clientId).map((c) => ({
    name: c.name,
    value: c.value,
    path: c.path,
    secure: c.secure,
    sameSite: c.sameSite,
    expires: c.expires,
  }));
}

export function cookieStoreOp(
  op: string | undefined,
  init: Record<string, unknown> | undefined,
  pageUrl: string,
  clientId?: string,
): { items: FacadeCookie[]; view: string } {
  if (init) {

    if (op === "set") {
      const name = String(init.name ?? "");
      const value = String(init.value ?? "");
      if (!isValidCookieName(name)) throw new TypeError("cookieStore.set: invalid cookie name");
      if (!isValidCookieValue(value)) throw new TypeError("cookieStore.set: invalid cookie value");
      if (typeof init.path === "string" && init.path !== "" && (!init.path.startsWith("/") || !isValidFacadePath(init.path))) {
        throw new TypeError("cookieStore.set: invalid cookie path");
      }
      const parts: string[] = [name + "=" + value];
      if (typeof init.domain === "string" && init.domain.trim()) {
        const d = init.domain.trim();
        if (/[\x00-\x20\x7f;]/.test(d)) throw new TypeError("cookieStore.set: invalid cookie domain");
        parts.push("Domain=" + d);
      }
      if (typeof init.path === "string" && init.path.startsWith("/")) parts.push("Path=" + init.path);
      if (typeof init.expires === "number" && Number.isFinite(init.expires)) {
        parts.push(init.expires > 0 ? "Expires=" + new Date(init.expires).toUTCString() : "Max-Age=0");
      }
      const ss = init.sameSite;
      if (ss === "strict" || ss === "lax" || ss === "none") parts.push("SameSite=" + ss);
      if (init.secure === true) parts.push("Secure");
      documentCookieWrite(pageUrl, parts.join("; "), clientId);
    } else if (op === "delete") {
      const name = String(init.name ?? "");
      if (!isValidCookieName(name)) throw new TypeError("cookieStore.delete: invalid cookie name");
      if (typeof init.path === "string" && init.path !== "" && (!init.path.startsWith("/") || !isValidFacadePath(init.path))) {
        throw new TypeError("cookieStore.delete: invalid cookie path");
      }
      const parts: string[] = [name + "="];
      if (typeof init.domain === "string" && init.domain.trim()) {
        const d = init.domain.trim();
        if (/[\x00-\x20\x7f;]/.test(d)) throw new TypeError("cookieStore.delete: invalid cookie domain");
        parts.push("Domain=" + d);
      }
      if (typeof init.path === "string" && init.path.startsWith("/")) parts.push("Path=" + init.path);
      if (pageUrl.startsWith("https:") || name.startsWith("__Secure-") || name.startsWith("__Host-")) parts.push("Secure");
      parts.push("Max-Age=0");
      documentCookieWrite(pageUrl, parts.join("; "), clientId);
    }
  }
  return { items: documentCookieItems(pageUrl, clientId), view: documentCookieRead(pageUrl, clientId) };
}

let engineHostForTests: string | null = null;

function engineServingHost(): string {
  if (engineHostForTests !== null) return engineHostForTests;
  try {
    return String(self.location.hostname).toLowerCase();
  } catch {
    return "";
  }
}

function normalizeEngineScopedDomain(pageUrl: string, cookie: string): string {
  const m = /;\s*domain=([^\s;]+)/i.exec(cookie);
  if (!m) return cookie;
  const d = m[1].toLowerCase().replace(/^\./, "");
  const page = parseUrl(pageUrl);
  const pageHost = page ? page.host.toLowerCase() : "";

  if (pageHost && (pageHost === d || pageHost.endsWith("." + d))) return cookie;
  const host = engineServingHost();
  if (!host || (host !== d && !host.endsWith("." + d))) return cookie;
  DIAG.emit({
    category: "COOKIE",
    cause: "proxy",
    severity: "info",
    message: "document.cookie Domain=" + d + " scopes the engine host; stored host-only on the page origin",
  });
  return cookie.replace(/;\s*domain=[^\s;]+/gi, "");
}

export function documentCookieWrite(pageUrl: string, cookie: string, clientId?: string, traceId?: string): SetCookieResult {

  if (namespaceForClient(clientId) === UNBOUND_GLOBAL_NAMESPACE) {
    const pair = cookie.replace(/;\s*httponly\b/gi, "").split(";")[0].trim();
    const eq = pair.indexOf("=");
    return { name: eq > 0 ? pair.slice(0, eq).trim() : pair, stored: false, deleted: false, rejected: "unbound-client" };
  }
  const pageOriginKey = (() => {
    try {
      return new URL(pageUrl).origin;
    } catch {
      return pageUrl;
    }
  })();
  return onJarChain(pageOriginKey, () => {
    const h = normalizeEngineScopedDomain(pageUrl, cookie).replace(/;\s*httponly\b/gi, "");
    const r = admitCookie(pageUrl, h, true, namespaceForClient(clientId));
    logSetCookie(pageUrl, h, r, "doc", traceId, clientId);
    return r;
  });
}

export function jarRemoveIdentities(
  ids: Array<{ name: string; domain: string; hostOnly: boolean; path: string }>,
  clientId?: string,
): number {
  const removed = requireWasm().removeIdentities(
    namespaceForClient(clientId),
    JSON.stringify(ids),
  );
  if (removed > 0) {
    schedulePersist();
    for (const i of ids) {
      traceDecision({ subsystem: "cookies", original: "browser.cookies.remove", result: "api-removed " + i.name });
    }
  }
  return removed;
}

export function jarSnapshot(clientId?: string): Map<string, Cookie[]> {
  const out = new Map<string, Cookie[]>();
  const namespace = namespaceForClient(clientId);
  const entries = parseWasmJson<Array<[string, Cookie[]]>>(requireWasm().exportNs(namespace), []);
  for (const [id, list] of entries) out.set(id, list.map((c) => ({ ...c })));
  return out;
}

function originIdOf(origin: unknown): string | null {
  if (typeof origin !== "string" || origin.length === 0) return null;
  const u = parseUrl(origin);
  if (u) return registerOrigin(u.origin).id;
  return /^[a-z0-9]+$/.test(origin) ? origin : null;
}

interface JarOriginView {

  origin: string | null;
  id: string;
  cookies: Cookie[];
}

interface JarProfileView {
  profile: string;
  active: boolean;
  cookies: number;
  origins: JarOriginView[];
}

export function jarEnumeration(clientId?: string): JarProfileView[] {
  const byProfile = new Map<string, Map<string, Cookie[]>>();
  const activeNamespace = namespaceForClient(clientId);
  const core = requireWasm();
  const all: Array<[string, Array<[string, Cookie[]]>]> = clientId
    ? [[activeNamespace, parseWasmJson<Array<[string, Cookie[]]>>(core.exportNs(activeNamespace), [])]]
    : Object.entries(parseWasmJson<Record<string, Array<[string, Cookie[]]>>>(core.exportAll(), {}));
  for (const [ns, entries] of all) {
    const pid = profileNameForNamespace(ns);
    let m = byProfile.get(pid);
    if (!m) {
      m = new Map<string, Cookie[]>();
      byProfile.set(pid, m);
    }
    for (const [id, list] of entries) m.set(id, list);
  }
  const active = activeProfile(clientId);
  if (!byProfile.has(active)) byProfile.set(active, new Map<string, Cookie[]>());
  const out: JarProfileView[] = [];
  for (const [pid, m] of byProfile) {
    const origins: JarOriginView[] = [];
    let count = 0;
    for (const [id, list] of m) {
      count += list.length;
      origins.push({ origin: originById.get(id) ?? null, id, cookies: list.map((c) => ({ ...c })) });
    }
    origins.sort((a, b) => (a.origin ?? a.id).localeCompare(b.origin ?? b.id));
    out.push({ profile: pid, active: pid === active, cookies: count, origins });
  }
  return out;
}

export function jarDefaultEnumeration(): JarProfileView[] {
  const views: JarOriginView[] = [];
  let count = 0;
  const entries = parseWasmJson<Array<[string, Cookie[]]>>(requireWasm().exportNs(PROFILE_DEFAULT), []);
  for (const [id, list] of entries) {
    count += list.length;
    views.push({ origin: originById.get(id) ?? null, id, cookies: list.map((c) => ({ ...c })) });
  }
  views.sort((a, b) => (a.origin ?? a.id).localeCompare(b.origin ?? b.id));
  return [{ profile: PROFILE_DEFAULT, active: true, cookies: count, origins: views }];
}

export function jarClearScope(
  profileId: unknown,
  origin: unknown,
  clientId?: string,
): { ok: boolean; error?: string; jars: number; cookies: number } {
  let pid: string;
  if (profileId === undefined || profileId === null) {
    pid = activeProfile(clientId);
  } else if (validProfileName(profileId)) {
    pid = profileId;
  } else {
    return { ok: false, error: "invalid profile", jars: 0, cookies: 0 };
  }
  let id: string | null;
  if (origin === undefined) {
    id = null;
  } else {
    id = originIdOf(origin);
    if (id === null) return { ok: false, error: "invalid origin", jars: 0, cookies: 0 };
  }
  const core = requireWasm();
  const namespace = namespaceForProfile(pid, rootOf(clientId));
  let jarsCleared = 0;
  let cookiesCleared = 0;
  if (id === null) {
    const cleared = parseWasmJson<{ jars: number; cookies: number }>(core.clearNs(namespace), { jars: 0, cookies: 0 });
    jarsCleared = cleared.jars;
    cookiesCleared = cleared.cookies;
  } else {
    const host = parseUrl(String(origin))?.host ?? null;
    if (host !== null) {
      const cleared = parseWasmJson<{ jars: number; cookies: number }>(core.clearScoped(namespace, host), { jars: 0, cookies: 0 });
      jarsCleared = cleared.jars;
      cookiesCleared = cleared.cookies;
    } else {
      cookiesCleared = core.clearBucket(namespace, id);
      jarsCleared = cookiesCleared > 0 ? 1 : 0;
    }
  }
  if (jarsCleared > 0 && pid === PROFILE_DEFAULT) schedulePersist();
  return { ok: true, jars: jarsCleared, cookies: cookiesCleared };
}

let saveTimer: ReturnType<typeof setTimeout> | null = null;

let persistChain: Promise<void> = Promise.resolve();

function persistDiag(err: unknown): void {
  DIAG.failure({
    category: "STORAGE",
    cause: "failure",
    message: "cookie-jar persistence failed",
    technicalReason: String(err),
  });
}

function runPersist(): Promise<void> {
  persistChain = persistChain.then(jarPersist, jarPersist);
  return persistChain;
}

export async function flushJarPersist(): Promise<void> {
  if (saveTimer !== null) {
    clearTimeout(saveTimer);
    saveTimer = null;
  }
  try {
    await runPersist();
  } catch (err) {
    persistDiag(err);
  }
}

export function schedulePersist(): void {
  if (saveTimer !== null) return;
  saveTimer = setTimeout(() => {
    saveTimer = null;
    runPersist().catch(persistDiag);
  }, 1000);
}

export async function jarPersist(): Promise<void> {
  const core = requireWasm();
  noteEvictions(parseWasmJson<Cookie[]>(core.sweep(PROFILE_DEFAULT, Date.now()), []), PROFILE_DEFAULT);
  const db = await openDb();
  const entries = parseWasmJson<Array<[string, Cookie[]]>>(core.exportNs(PROFILE_DEFAULT), []);
  await idbPut(db, STORE_COOKIES, "jar", entries);

  const durable = new Set(entries.map(([k]) => k));
  const ids: Array<[string, string]> = [];
  for (const [id, o] of originById) if (durable.has(id)) ids.push([id, o]);
  await idbPut(db, STORE_COOKIES, "origins", ids);
}

function recordHasControlChar(s: string): boolean {
  for (let i = 0; i < s.length; i++) {
    const cc = s.charCodeAt(i);
    if (cc < 0x20 || cc === 0x7f) return true;
  }
  return false;
}

function isStoredCookie(c: unknown): c is Cookie {
  const o = c as Partial<Cookie>;
  return (
    typeof o?.name === "string" &&
    typeof o?.value === "string" &&
    typeof o?.domain === "string" &&
    typeof o?.hostOnly === "boolean" &&
    typeof o?.path === "string" &&
    typeof o?.secure === "boolean" &&
    typeof o?.httpOnly === "boolean" &&
    typeof o?.expires === "number" &&
    typeof o?.created === "number" &&
    !recordHasControlChar(o.name) &&
    !recordHasControlChar(o.value) &&
    !recordHasControlChar(o.domain) &&
    !recordHasControlChar(o.path)
  );
}

export async function jarLoad(wasmReady?: Promise<unknown>): Promise<void> {
  try {
    const db = await openDb();
    const [rec, ids] = (await Promise.all([
      idbGet(db, STORE_COOKIES, "jar"),
      idbGet(db, STORE_COOKIES, "origins"),
    ])) as [Array<[string, Cookie[]]> | undefined, Array<[string, string]> | undefined];
    if (wasmReady) await wasmReady;
    const liveOrigins = new Map(originById);

    originById.clear();
    if (Array.isArray(ids)) {
      for (const entry of ids) {
        if (Array.isArray(entry) && typeof entry[0] === "string" && typeof entry[1] === "string") {
          originById.set(entry[0], entry[1]);
        }
      }
    }

    const oldOrigins = new Map(originById);
    const migrated = new Map<string, string>();
    for (const o of oldOrigins.values()) {
      try {
        migrated.set(originJarId(o), new URL(o).origin);
      } catch {
      }
    }
    originById.clear();
    for (const [k, v] of liveOrigins) originById.set(k, v);
    for (const [k, v] of migrated) originById.set(k, v);

    const byNs = new Map<string, Array<[string, Cookie[]]>>();
    if (Array.isArray(rec)) {
      for (const entry of rec) {
        if (Array.isArray(entry) && typeof entry[0] === "string" && Array.isArray(entry[1])) {
          const list = entry[1].filter(isStoredCookie);
          if (!list.length) continue;
          const sep = entry[0].indexOf(SEP);
          const pid = sep < 0 ? "" : entry[0].slice(0, sep);
          const id = sep < 0 ? entry[0] : entry[0].slice(sep + SEP.length);
          const origin = oldOrigins.get(id);
          let newId = id;
          if (origin) {
            try {
              newId = originJarId(origin);
            } catch {
            }
          }
          const ns =
            pid === ""
              ? PROFILE_DEFAULT
              : pid.startsWith("client:") || pid.startsWith("legacy:")
                ? pid
                : namespaceForProfile(pid, null);
          let arr = byNs.get(ns);
          if (!arr) byNs.set(ns, (arr = []));
          arr.push([newId, list]);
        }
      }
    }
    const core = requireWasm();
    await withWholeJar(() => {
      const live = core.exportAll();
      core.clearAll();
      for (const [ns, entries] of byNs) core.replaceNs(ns, JSON.stringify(entries));
      const liveNs = JSON.parse(live) as Record<string, Array<[string, Cookie[]]>>;
      for (const [ns, entries] of Object.entries(liveNs)) {
        if (entries.length) core.mergeNs(ns, JSON.stringify(entries), "keep-newest");
      }
    });
  } catch {
  }
}

function validImportKey(k: unknown): k is string {
  return typeof k === "string" && k.length > 0 && !k.includes(SEP);
}

export function jarReplace(entries: Array<[string, unknown[]]>, clientId?: string): void {
  const namespace = namespaceForClient(clientId);
  const clean: Array<[string, Cookie[]]> = [];
  for (const entry of entries) {
    if (Array.isArray(entry) && validImportKey(entry[0]) && Array.isArray(entry[1])) {
      const list = entry[1].filter(isStoredCookie);
      if (list.length) clean.push([entry[0], list]);
    }
  }
  requireWasm().replaceNs(namespace, JSON.stringify(clean));
  runPersist().catch(persistDiag);
}

export function jarMerge(
  entries: Array<[string, unknown[]]>,
  rule: JarConflictRule,
  clientId?: string,
): { jars: number; cookies: number; conflicts: number } {
  const namespace = namespaceForClient(clientId);
  const clean: Array<[string, Cookie[]]> = [];
  for (const entry of entries) {
    if (!Array.isArray(entry) || !validImportKey(entry[0]) || !Array.isArray(entry[1])) continue;
    const list = entry[1].filter(isStoredCookie);
    if (list.length) clean.push([entry[0], list]);
  }
  const r = parseWasmJson<{ jars: number; cookies: number; conflicts: number }>(
    requireWasm().mergeNs(namespace, JSON.stringify(clean), rule),
    { jars: 0, cookies: 0, conflicts: 0 },
  );
  runPersist().catch(persistDiag);
  return r;
}

export function jarClear(): void {
  if (wasmCore) wasmCore.clearAll();
  registry.clear();
  originById.clear();
  clientRoots.clear();
  rootProfiles.clear();
  assignedRoots.clear();
  navHandleRoots.clear();
  unboundClients.clear();
  profile = PROFILE_DEFAULT;
  globalProfileAssigned = false;
  persistJarProfiles();
  runPersist().catch(persistDiag);
}

export function cookiesSetEngineHostForTests(h: string | null): void {
  engineHostForTests = h;
}

export function cookiesResetForTests(): void {
  if (saveTimer !== null) {
    clearTimeout(saveTimer);
    saveTimer = null;
  }
  if (wasmCore) wasmCore.clearAll();
  wasmCore = testWasmCore;
  if (testWasmCore) testWasmCore.clearAll();
  engineHostForTests = null;
  registry.clear();
  originById.clear();
  sameSitePolicy = "off";
  profile = PROFILE_DEFAULT;
  clientRoots.clear();
  rootProfiles.clear();
  navHandleRoots.clear();
  unboundClients.clear();
  persistChain = Promise.resolve();
  profilePersistChain = Promise.resolve();
  jarProfilesPromise = null;
  profileRestoreFailed = false;
  globalProfileAssigned = false;
  assignedRoots.clear();
  jarChains.clear();
}

export function isPassChallenge(dest: string): boolean {
  if (!dest.includes("/pass-challenge")) return false;
  try {
    return new URL(dest).pathname === "/.within.website/x/cmd/anubis/api/pass-challenge";
  } catch {
    return false;
  }
}

export function jarProfilePersistDrain(): Promise<void> { return profilePersistChain; }
