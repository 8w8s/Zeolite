import { installWispAuthSocket } from "./wisp-auth";
import { DIAG } from "./diag";
import { fetchWithPrecache } from "./engine-precache";

type RawHeaders = Array<[string, string]>;
let wispGeneration = 0;

export function bustWispUrl(url: string, generation: number): string {
  if (generation <= 0) return url;
  const base = url.endsWith("/") ? url : url + "/";
  const sep = base.includes("?") ? "&" : "?";
  return base + sep + "zlG=" + generation + "/";
}

export type TransportEngine = "epoxy";

const ENGINE_DEFAULT: TransportEngine = "epoxy";

let engine: TransportEngine = ENGINE_DEFAULT;

export function setEngine(e: TransportEngine): void {
  if (e !== "epoxy") {
    throw new Error("zeolite: unknown transport engine " + String(e));
  }
  engine = e;
}

export function currentEngine(): TransportEngine {
  return engine;
}

const EPOXY_MISSING = "zeolite: epoxy transport not vendored (CI must copy @mercuryworkshop/epoxy-tls full/ into app/public/epoxy)";

function epoxyModuleUrl(): string {
  const g = globalThis as Record<string, unknown>;
  if (typeof g.__ZL_EPOXY_URL__ === "string") return g.__ZL_EPOXY_URL__ as string;
  return new URL("epoxy/epoxy.js", self.location.origin + "/").href;
}

function epoxyWasmUrl(): string {
  return new URL("epoxy/epoxy.wasm", self.location.origin + "/").href;
}

export function stripEsmExports(src: string, metaUrl: string): string {
  return src
    .replace(/\bexport\s+default\s+/g, "")
    .replace(/\bexport\s+\{/g, "{")
    .replace(/\bexport\s+(?=(?:async\s+)?(?:function|class|const|let|var)\b)/g, "")
    .replace(/import\.meta\.url/g, JSON.stringify(metaUrl));
}

export function inlineDataImports(src: string): string {
  return src.replace(
    /import\s*\{[^}]*\}\s*from\s*(["'])data:text\/javascript;base64,([A-Za-z0-9+/=]*)\1\s*;?/g,
    (_match: string, _quote: string, b64: string) => { try { return atob(b64); } catch { return _match; } },
  );
}

interface EpoxySocketLike {
  send(data: string | ArrayBuffer): Promise<void>;
  close(code: number, reason: string): Promise<void>;
}

interface EpoxyFetchClient {
  fetch(url: string, options: object): Promise<Response>;
  connect_websocket?(
    handlers: unknown,
    url: string,
    protocols: string[],
    headers: Record<string, string>,
  ): Promise<EpoxySocketLike>;
}

interface EpoxyClientOptionsLike {
  wisp_v2: boolean;
  user_agent: string;

  identity?: number;
}

interface EpoxyHandlersCtor {
  new (
    onopen: () => void,
    onclose: () => void,
    onerror: (err: unknown) => void,
    onmessage: (data: string | Uint8Array) => void,
  ): unknown;
}

interface EpoxyModule {
  init?: (o: { module_or_path: string | URL | Response | WebAssembly.Module }) => Promise<void>;
  EpoxyClient?: new (transport: string, options: EpoxyClientOptionsLike) => EpoxyFetchClient;
  EpoxyClientOptions?: new () => EpoxyClientOptionsLike;
  EpoxyHandlers?: EpoxyHandlersCtor;
}

export function epoxyRawHeadersToPairs(raw: unknown): RawHeaders {
  const pairs: RawHeaders = [];
  if (!raw || typeof raw !== "object") return pairs;
  for (const [name, value] of Object.entries(raw as Record<string, unknown>)) {
    if (typeof value === "string") pairs.push([name, value]);
    else if (Array.isArray(value)) {
      for (const v of value) if (typeof v === "string") pairs.push([name, v]);
    }
  }
  return pairs;
}

const CHROME_NAVIGATION_ORDER = [
  "sec-ch-ua",
  "sec-ch-ua-mobile",
  "sec-ch-ua-platform",
  "sec-ch-ua-arch",
  "sec-ch-ua-bitness",
  "sec-ch-ua-form-factors",
  "sec-ch-ua-full-version",
  "sec-ch-ua-full-version-list",
  "sec-ch-ua-model",
  "sec-ch-ua-platform-version",
  "sec-ch-ua-wow64",
  "accept-language",
  "upgrade-insecure-requests",
  "content-type",
  "user-agent",
  "origin",
  "accept",
  "sec-fetch-site",
  "sec-fetch-mode",
  "sec-fetch-user",
  "sec-fetch-dest",
  "referer",
  "accept-encoding",
  "cookie",
  "priority",
];

const CHROME_FETCH_ORDER = [
  "sec-ch-ua-platform",
  "accept-language",
  "sec-ch-ua",
  "sec-ch-ua-full-version-list",
  "sec-ch-ua-full-version",
  "sec-ch-ua-arch",
  "sec-ch-ua-bitness",
  "sec-ch-ua-form-factors",
  "sec-ch-ua-model",
  "sec-ch-ua-platform-version",
  "sec-ch-ua-wow64",
  "content-type",
  "sec-ch-ua-mobile",
  "user-agent",
  "accept",
  "origin",
  "sec-fetch-site",
  "sec-fetch-mode",
  "sec-fetch-dest",
  "referer",
  "accept-encoding",
  "cookie",
  "priority",
];

export function epoxyFetchOptions(init?: RequestInit): Record<string, unknown> {
  const headers: Record<string, string> = {};
  if (init?.headers) {
    const raw: Record<string, string> = {};
    const h = init.headers instanceof Headers ? init.headers : new Headers(init.headers as HeadersInit);
    h.forEach((value, key) => {
      raw[key] = value;
    });
    const order = "upgrade-insecure-requests" in raw ? CHROME_NAVIGATION_ORDER : CHROME_FETCH_ORDER;
    for (const k of order) {
      if (k in raw) {
        headers[k] = raw[k];
        delete raw[k];
      }
    }
    for (const [k, v] of Object.entries(raw)) {
      headers[k] = v;
    }
  }
  return {
    method: (init?.method ?? "GET").toUpperCase(),
    headers,
    body: init?.body ?? null,
    redirect: "manual",
  };
}

async function epoxyPayload(data: unknown): Promise<string | ArrayBuffer> {
  if (typeof data === "string") return data;
  if (data instanceof ArrayBuffer) return data;
  if (ArrayBuffer.isView(data)) {
    const view = data as ArrayBufferView;
    return view.buffer.slice(view.byteOffset, view.byteOffset + view.byteLength) as ArrayBuffer;
  }
  if (data instanceof Blob) return (await data.arrayBuffer()) as ArrayBuffer;
  throw new Error("zeolite: epoxy ws payload must be string or binary");
}

export function epoxyWsHandle(
  h: WsHandlers,
  handlersCtor: EpoxyHandlersCtor,
  connect: (constructed: unknown, url: string, protocols: string[], headers: Record<string, string>) => Promise<EpoxySocketLike>,
  url: string,
  protocols: string[],
  requestHeaders: RawHeaders,
): WsHandle {
  let errored = false;
  let closed = false;
  let sock: EpoxySocketLike | null = null;
  const pending: Array<string | ArrayBuffer> = [];
  const headers: Record<string, string> = Object.fromEntries(requestHeaders) as Record<string, string>;
  const constructed = new handlersCtor(
    () => h.onopen(""),
    () => h.onclose(errored ? 1006 : 1000, ""),
    (err) => {
      errored = true;
      h.onerror(String(err));
    },
    (data) => h.onmessage(data instanceof Uint8Array ? (data.slice().buffer as ArrayBuffer) : data),
  );
  connect(constructed, url, protocols, headers)
    .then((s) => {
      sock = s;
      if (closed) {
        void s.close(1000, "").catch(() => undefined);
        return;
      }
      for (const d of pending.splice(0)) {
        void s.send(d).catch((err) => {
          errored = true;
          h.onerror(String(err));
        });
      }
    })
    .catch((err) => {
      errored = true;
      h.onerror(String(err));
    });
  let sendChain: Promise<void> = Promise.resolve();
  return {
    send(data) {
      if (closed) return;
      const p = epoxyPayload(data);
      sendChain = sendChain
        .then(() => p)
        .then((payload) => {
          if (closed) return;
          if (sock) {
            return sock.send(payload);
          }
          pending.push(payload);
        })
        .catch((err) => {
          errored = true;
          h.onerror(String(err));
        });
    },
    close(code, reason) {
      closed = true;
      if (sock) void sock.close(code, reason ?? "").catch(() => undefined);
    },
  };
}

let epoxyClient: EpoxyFetchClient | null = null;
let epoxyHandlers: EpoxyHandlersCtor | null = null;
let epoxyInitPromise: Promise<void> | null = null;

let epoxyUserAgent = "";

export function epoxyUserAgentValue(): string {
  return epoxyUserAgent;
}

export function epoxyIdentityForUa(ua: string): number {
  if (/Firefox\//.test(ua)) return 2;
  if (/(?:Chrome|Chromium)\//.test(ua)) return 1;
  return 0;
}

export function epoxyIdentityVoiceOf(v: unknown): number | null {
  if (v === "chromium") return 1;
  if (v === "firefox") return 2;
  if (v === "native") return 0;
  return null;
}

let epoxyIdentityVoice: number | null = null;

let epoxyVoiceFallbackArmed = false;

export function epoxyVoiceFallbackActive(): boolean {
  return epoxyVoiceFallbackArmed;
}

export function epoxyTlsRefusalError(err: unknown): boolean {
  return (
    err instanceof Error &&
    /AlertReceived|(Invalid|Corrupt)Message|PeerMisbehaved/i.test(err.message)
  );
}

export function effectiveEpoxyIdentity(): number {
  return epoxyVoiceFallbackArmed ? 0 : epoxyIdentityVoice ?? 0;
}

export function epoxyVoiceDefaultForUserAgent(ua: string): number {
  if (/Firefox\//.test(ua)) return 2;
  if (/(?:Chrome|Chromium|Edg|OPR)\//.test(ua)) return 1;
  return 0;
}

export function setEpoxyIdentityVoice(v: number | null): void {
  const next = v === 0 || v === 1 || v === 2 ? v : null;
  if (next === epoxyIdentityVoice) return;
  epoxyIdentityVoice = next;
  epoxyVoiceFallbackArmed = false;
  epoxyClient = null;
  epoxyInitPromise = null;
  altEpoxyClient = null;
  altEpoxyInitPromise = null;
}

export function setEpoxyUserAgent(ua: unknown): void {
  const next = typeof ua === "string" ? ua : "";
  if (next === epoxyUserAgent) return;
  epoxyUserAgent = next;
  epoxyVoiceFallbackArmed = false;
  epoxyClient = null;
  epoxyInitPromise = null;
  altEpoxyClient = null;
  altEpoxyInitPromise = null;
}

let epoxyModPromise: Promise<EpoxyModule> | null = null;

async function loadEpoxyModule(): Promise<EpoxyModule> {
  if (typeof self === "undefined" && typeof (globalThis as Record<string, unknown>).__ZL_EPOXY_URL__ !== "string") {
    throw new Error(EPOXY_MISSING);
  }
  const [res, wasmRes] = await Promise.all([
    fetchWithPrecache(epoxyModuleUrl()),
    fetchWithPrecache(epoxyWasmUrl()),
  ]);
  if (!res.ok) throw new Error(EPOXY_MISSING);
  const rawSrc = await res.text();
  const inlined = rawSrc.includes("data:text/javascript;base64,") ? inlineDataImports(rawSrc) : rawSrc;
  const src = inlined.includes("export ") || inlined.includes("import.meta.url")
    ? stripEsmExports(inlined, epoxyWasmUrl())
    : inlined;
  const factory = new Function(
    src + "\nreturn { init: typeof __wbg_init === \"function\" ? __wbg_init : undefined, EpoxyClient, EpoxyClientOptions, EpoxyHandlers };",
  );
  const mod = factory() as EpoxyModule;
  if (!mod.init || !mod.EpoxyClient || !mod.EpoxyClientOptions) {
    throw new Error("zeolite: epoxy bundle exports incomplete (init/EpoxyClient/EpoxyClientOptions)");
  }
  await mod.init({ module_or_path: wasmRes });
  return mod;
}

function getEpoxyModule(): Promise<EpoxyModule> {
  if (!epoxyModPromise) {
    epoxyModPromise = loadEpoxyModule().catch((e) => {
      epoxyModPromise = null;
      throw e;
    });
  }
  return epoxyModPromise;
}

async function getEpoxy(cfg: { websocket: string }): Promise<EpoxyFetchClient> {
  if (epoxyClient) return epoxyClient;
  if (!epoxyInitPromise) {
    epoxyInitPromise = (async () => {
      const mod = await getEpoxyModule();
      const options = new mod.EpoxyClientOptions!();
      options.wisp_v2 = true;
      if (epoxyUserAgent) options.user_agent = epoxyUserAgent;

      options.identity = effectiveEpoxyIdentity();
      epoxyClient = new mod.EpoxyClient!(cfg.websocket, options);
      epoxyHandlers = mod.EpoxyHandlers ?? null;
    })();
    epoxyInitPromise = epoxyInitPromise.catch((e) => {
      epoxyInitPromise = null;
      throw e;
    });
  }
  await epoxyInitPromise;
  if (!epoxyClient) throw new Error(EPOXY_MISSING);
  return epoxyClient;
}

export function uploadStreamingSupported(): boolean {
  return false;
}
import { setTransportState, transportState } from "./transport-lifecycle";
import { decodeTransportResponse, stripDecodedFraming } from "./transport-body";

const CONNECT_CLASS_RE =
  /websocket did not open|failed sending data|failure when receiving data|server returned nothing|error code (?:7|35|52|55|56)\b|muxtaskended|multiplexor task ended|wisp transport already closed|failed to (?:send|receive) multiplexor message|websocket implementation error: websocket closed/i;

// A wisp server reports its own upstream failure as prose, and the same class of error
// also arrives from a server that dialled the target itself: hyper connect and IO
// errors, broken pipes, resets. None of those produced a response, so they belong to
// the connect-class family and the one-shot retry has to cover them. Before this, a
// burst that killed several upstream sockets reached the page as status=0 with no
// retry and no diagnostic row at all (x.com chunk burst, 2026-12-14).
const UPSTREAM_CONNECT_CLASS_RE =
  /hyper client|hyper::Error\(Io|broken pipe|connection reset|connection refused|connection error|dns error|name or service not known|cannot connect to upstream/i;

export function isConnectClassError(err: unknown): boolean {

  if (err instanceof Error && err.name === "RuntimeError") return true;
  const text = String(err);
  return (
    CONNECT_CLASS_RE.test(text) ||
    UPSTREAM_CONNECT_CLASS_RE.test(text) ||
    /memory access out of bounds|out of bounds memory access|unreachable executed/i.test(text)
  );
}

export function reset(): void {
  if (transportState() === "connecting" || transportState() === "connected") {
    setTransportState("dead", "singleton reset");
  }

  wispGeneration++;

  liveWisp.clear();
  epoxyClient = null;
  epoxyInitPromise = null;
  altEpoxyClient = null;
  altEpoxyInitPromise = null;
}

let altEpoxyClient: EpoxyFetchClient | null = null;
let altEpoxyInitPromise: Promise<void> | null = null;
let altUrl: string | null = null;

let altGeneration = 0;

export function altRegister(url: string): void {
  if (typeof url !== "string") return;
  if (url !== "" && !url.startsWith("ws://") && !url.startsWith("wss://")) return;
  const next = url === "" ? null : url.endsWith("/") ? url : url + "/";
  if (next === altUrl) return;
  altUrl = next;

  altGeneration++;
  altEpoxyClient = null;
  altEpoxyInitPromise = null;
}

export function altConfigured(): boolean {
  return altUrl !== null;
}

export function altEndpoint(): string | null {
  return altUrl;
}

export function altStateForTests(): { url: string | null; generation: number } {
  return { url: altUrl, generation: altGeneration };
}

export function altReset(): void {

  altGeneration++;
  altEpoxyClient = null;
  altEpoxyInitPromise = null;
}

async function ensureAltEpoxy(): Promise<EpoxyFetchClient> {
  if (altEpoxyClient) return altEpoxyClient;
  const url = altUrl;
  if (!url) throw new Error("zeolite: wisp route without an announced public endpoint (zl:wispRegister)");
  if (!altEpoxyInitPromise) {
    altEpoxyInitPromise = (async () => {
      const mod = await getEpoxyModule();
      const options = new mod.EpoxyClientOptions!();
      options.wisp_v2 = true;
      if (epoxyUserAgent) options.user_agent = epoxyUserAgent;
      options.identity = effectiveEpoxyIdentity();
      altEpoxyClient = new mod.EpoxyClient!(url, options);
    })();
    altEpoxyInitPromise = altEpoxyInitPromise.catch((e) => {
      altEpoxyInitPromise = null;
      throw e;
    });
  }
  await altEpoxyInitPromise;
  if (!altEpoxyClient) throw new Error(EPOXY_MISSING);
  return altEpoxyClient;
}

function epoxyResponse(res: Response & { rawHeaders?: unknown }, init?: RequestInit): Response {
  const pairs = epoxyRawHeadersToPairs(res.rawHeaders);
  const h = new Headers();
  for (const [k, v] of pairs) h.append(k, v);
  const reqMethod = (init?.method ?? "GET").toUpperCase();
  const nullBody = reqMethod === "HEAD" || res.status === 204 || res.status === 304;
  if (nullBody && res.body && typeof (res.body as ReadableStream).cancel === "function") {
    void (res.body as ReadableStream).cancel().catch(() => {});
  }
  const resp = new Response(nullBody ? null : (res.body as BodyInit | null), {
    status: res.status,
    statusText: res.statusText,
    headers: h,
  });
  (resp as Response & { rawHeaders?: RawHeaders }).rawHeaders = pairs;
  return decodeTransportResponse(stripDecodedFraming(resp));
}

export async function altFetch(url: string, init?: RequestInit): Promise<Response> {
  const c = await ensureAltEpoxy();
  const res = (await c.fetch(url, epoxyFetchOptions(init))) as Response & { rawHeaders?: unknown };
  return epoxyResponse(res, init);
}

export function reconnectDelay(attempt: number): number {
  return Math.min(1000 * Math.pow(2, Math.max(0, attempt)), 60000);
}

interface WatcherGlobal {
  WebSocket?: typeof WebSocket;
  location?: { href: string };
}

const WATCH_FLAG = "__zlWispWatch";
const liveWisp = new Set<WebSocket>();

let wispOpened = 0;

export interface WispDispatchEvidence {

  live: number;

  opened: number;
}

function wispDispatchEvidence(): WispDispatchEvidence {
  return { live: liveWisp.size, opened: wispOpened };
}

export function provableNonDispatch(before: WispDispatchEvidence, after: WispDispatchEvidence): boolean {
  return before.live === 0 && after.opened === before.opened && after.live === 0;
}
let lastCfg: { websocket: string } | null = null;
let reconnectAttempt = 0;
let reconnectTimer: ReturnType<typeof setTimeout> | null = null;

function scheduleReconnect(): void {
  if (reconnectTimer !== null) return; // one timer at most
  const delay = reconnectDelay(reconnectAttempt++);
  reconnectTimer = setTimeout(() => {
    reconnectTimer = null;

    if (!lastCfg || liveWisp.size > 0) return;
    reset();
    init(lastCfg).catch(scheduleReconnect);
  }, delay);
}

export function installWispWatcher(g: WatcherGlobal = globalThis as WatcherGlobal): void {
  const Orig = g.WebSocket;
  if (!Orig || (Orig as unknown as Record<string, unknown>)[WATCH_FLAG]) return;
  class ZlWispWebSocket extends Orig {
    constructor(url: string | URL, protocols?: string | string[]) {
      super(url, protocols);
      try {
        const base = g.location?.href ?? "https://localhost/";
        const target = new URL(String(url), base);
        const wisp = lastCfg ? new URL(lastCfg.websocket, base) : null;
        if (!wisp || target.origin !== wisp.origin || target.pathname !== wisp.pathname) return;
        liveWisp.add(this);
        this.addEventListener("open", () => {
          wispOpened++;
          reconnectAttempt = 0; // healthy again: backoff restarts from 1s
          setTransportState("connected", "wisp socket open");
        });
        this.addEventListener("close", () => {
          liveWisp.delete(this);
          if (liveWisp.size === 0) {
            setTransportState("dead", "last wisp socket closed");
            if (lastCfg) scheduleReconnect();
          }
        });
      } catch {
      }
    }
  }
  (ZlWispWebSocket as unknown as Record<string, unknown>)[WATCH_FLAG] = true;
  g.WebSocket = ZlWispWebSocket as typeof WebSocket;
}

installWispWatcher();

installWispAuthSocket();

export function isStreamZeroClose(b: Uint8Array): boolean {
  return b.length >= 5 && b[0] === 4 && b[1] === 0 && b[2] === 0 && b[3] === 0 && b[4] === 0;
}

const CLOSE_GUARD_FLAG = "__zlWispCloseGuard";

interface CloseGuardGlobal {
  WebSocket?: typeof WebSocket;
  location?: { href: string };
}

export function installWispCloseGuard(_g: CloseGuardGlobal = globalThis as CloseGuardGlobal): void {
  // Stream 0 close handling is managed by epoxy-tls.
}

export async function init(cfg: { websocket: string }): Promise<void> {
  lastCfg = cfg;
  setTransportState("connecting", "init " + engine);
  try {
    await getEpoxy(cfg);
  } catch (err) {
    setTransportState("dead", "init failed");
    throw err;
  }
  setTransportState("connected", "init ok " + engine);
}

export async function fetch(url: string, init?: RequestInit): Promise<Response> {

    if (!epoxyClient && lastCfg) await getEpoxy(lastCfg);
    if (!epoxyClient) throw new Error("zeolite: transport not initialized (call init first)");
    const clientFetch = async (): Promise<Response & { rawHeaders?: unknown }> => {
      if (!epoxyClient && lastCfg) await getEpoxy(lastCfg);
      if (!epoxyClient) throw new Error("zeolite: transport not initialized (call init first)");
      return (await epoxyClient.fetch(
        url,
        epoxyFetchOptions(init),
      )) as Response & { rawHeaders?: unknown };
    };

    let res: Response & { rawHeaders?: unknown };
    try {
      res = await clientFetch();
    } catch (err) {
      if (epoxyIdentityVoice !== null || epoxyVoiceFallbackArmed || !epoxyTlsRefusalError(err)) throw err;

      if (effectiveEpoxyIdentity() === 0) throw err;
      epoxyVoiceFallbackArmed = true;
      epoxyClient = null;
      epoxyInitPromise = null;
      DIAG.emit({
        category: "TRANSPORT",
        severity: "warning",
        stage: "UPSTREAM_REQUEST",
        deliveryState: "definitely-not-delivered",
        deliveryTransport: "wisp",
        message:
          "TLS voice refused; auto-fallback to native: " +
          (err instanceof Error ? err.message.slice(0, 160) : String(err).slice(0, 80)),
      });
      res = await clientFetch();
    }

  return epoxyResponse(res, init);
}

export interface WsHandlers {
  onopen(protocol: string): void;
  onmessage(data: Blob | ArrayBuffer | string): void;
  onclose(code: number, reason: string): void;
  onerror(error: string): void;
}
export interface WsHandle {
  send(data: Blob | ArrayBuffer | string): void;
  close(code: number, reason?: string): void;
}
export function openWebSocket(
  url: string,
  protocols: string[],
  h: WsHandlers,
  requestHeaders: RawHeaders = [],
): WsHandle {

  if (!epoxyClient) throw new Error(EPOXY_MISSING);
  if (!epoxyHandlers || typeof epoxyClient.connect_websocket !== "function") {
    throw new Error("zeolite: epoxy build has no WebSocket API (vendor the full epoxy variant)");
  }
  const handlers = epoxyHandlers;
  const c = epoxyClient;
  return epoxyWsHandle(
    h,
    handlers,
    (constructed, u, p, hdrs) => c.connect_websocket!(constructed, u, p, hdrs),
    url,
    protocols,
    requestHeaders,
  );
}
