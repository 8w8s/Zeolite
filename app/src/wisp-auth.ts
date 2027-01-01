import { normalizeWispUrl, primaryWispUrl } from "./config";
import { DIAG } from "./diag";
import { registerHints } from "./wisp-hints";

type WispAuthOutcome = "auth-required" | "invalid-credential" | "auth-unsupported";

interface WispAuthStatus {
  mode: "none" | "password";
  endpoint: string | null;

  secure: boolean;

  lastOutcome: WispAuthOutcome | null;
}

const EXT_PASSWORD_AUTH = 0x02;
const PKT_CONNECT = 0x01;
const PKT_DATA = 0x02;
const PKT_INFO = 0x05;
const PKT_CONTINUE = 0x03;
const PKT_CLOSE = 0x04;
const CLOSE_AUTH_BAD_CREDENTIALS = 0xc0;
const CLOSE_AUTH_BAD_SIGNATURE = 0xc1;
const CLOSE_AUTH_REQUIRED = 0xc2;
const HANDSHAKE_TIMEOUT_MS = 10000;

const EXT_NATIVE = 0x48;
const EXT_HINTS = 0x49;
export const MENURA_SUBPROTOCOL = "wisp+menura";

export const WISP_GRANT_PACKETS = 0x10000;

const enc = new TextEncoder();

let cred: { endpoint: string; user: string; password: string; secure: boolean } | null = null;
let lastOutcome: WispAuthOutcome | null = null;
const menuraProfile = true;
let lastRelayExts: number[] = [];
let nativeEarly = false;
// Relay sockets that negotiated NATIVE; the flag stays on while any is open.
const earlySockets = new Set<object>();

function outcome(o: WispAuthOutcome): void {
  if (lastOutcome === o) return;
  lastOutcome = o;
  DIAG.emit({
    category: "TRANSPORT",
    severity: "warning",
    message: "wisp auth: " + o,
  });
}

function endpointKey(url: string): string | null {
  try {
    const u = new URL(url);
    return u.origin + u.pathname;
  } catch {
    return null;
  }
}

function isLoopback(url: string): boolean {
  try {
    const h = new URL(url).hostname;
    return h === "localhost" || h === "127.0.0.1" || h === "[::1]";
  } catch {
    return false;
  }
}

export function configureWispAuth(
  endpoint: string,
  user: string,
  password: string,
): { ok: boolean; error?: string } {
  const norm = normalizeWispUrl(endpoint);
  if (!norm) return { ok: false, error: "wisp auth endpoint must be a parseable ws:// or wss:// URL" };
  const secure = norm.startsWith("wss://");
  if (!secure && !isLoopback(norm)) {
    return { ok: false, error: "wisp auth refuses credentials over ws:// outside loopback (wss:// required)" };
  }
  const u = enc.encode(user);
  const p = enc.encode(password);
  if (u.length === 0) return { ok: false, error: "wisp auth username is empty" };
  if (u.length > 255) return { ok: false, error: "wisp auth username exceeds 255 bytes" };
  if (p.length === 0) return { ok: false, error: "wisp auth password is empty" };
  if (p.length > 1024) return { ok: false, error: "wisp auth password exceeds 1024 bytes" };
  const key = endpointKey(norm);
  if (!key) return { ok: false, error: "wisp auth endpoint does not parse" };
  cred = { endpoint: key, user, password, secure };
  lastOutcome = null;
  return { ok: true };
}

export function clearWispAuth(): void {
  cred = null;
  lastOutcome = null;
}

export function configureTransportNegotiation(_profile: "menura"): void {
  // Zeolite is Menura-only.
}

export function transportNegotiation(): {
  profile: "menura";
  wispMode: false;
  extensions: number[];
} {
  return {
    profile: "menura",
    wispMode: false,
    extensions: [...lastRelayExts],
  };
}

// NATIVE (0x48) lets a stream write its request before the relay's first
// CONTINUE, which saves one round trip per stream. It needs both halves: the
// subprotocol was negotiated and the relay advertised 0x48 in its INFO.
export function nativeEarlyEnabled(protocol: string | undefined, exts: readonly number[]): boolean {
  return protocol === MENURA_SUBPROTOCOL && exts.includes(EXT_NATIVE);
}

export function nativeEarlyActive(): boolean {
  return nativeEarly;
}

// The vendored WISP client cannot import engine code, so it reads this flag.
function publishNativeEarly(on: boolean, reason?: number): void {
  const changed = nativeEarly !== on;
  nativeEarly = on;
  (globalThis as unknown as Record<string, unknown>).__zlWispNative = on;
  if (!changed) return;
  DIAG.emit(
    on
      ? { category: "TRANSPORT", severity: "info", message: "menura NATIVE early data on" }
      : {
          category: "TRANSPORT",
          severity: "warning",
          message:
            "menura NATIVE early data off" +
            (reason === undefined ? "" : " after close 0x" + reason.toString(16)) +
            ", buffering again",
        },
  );
}

export function wispAuthStatus(): WispAuthStatus {
  return {
    mode: cred ? "password" : "none",
    endpoint: cred?.endpoint ?? null,
    secure: cred?.secure ?? true,
    lastOutcome,
  };
}

export function passwordAuthPayload(user: string, password: string): Uint8Array<ArrayBuffer> | null {
  const u = enc.encode(user);
  const p = enc.encode(password);
  if (u.length === 0 || u.length > 255 || p.length === 0 || p.length > 1024) return null;
  const out = new Uint8Array(1 + u.length + p.length);
  out[0] = u.length;
  out.set(u, 1);
  out.set(p, 1 + u.length);
  return out;
}

export function clientInfoWithAuth(user: string, password: string): Uint8Array<ArrayBuffer> | null {
  const auth = passwordAuthPayload(user, password);
  if (!auth) return null;
  const out = new Uint8Array(12 + auth.length);
  out[0] = PKT_INFO;
  const dv = new DataView(out.buffer);
  out[5] = 2;
  out[6] = 1;
  out[7] = EXT_PASSWORD_AUTH;
  dv.setUint32(8, auth.length, true);
  out.set(auth, 12);
  return out;
}

const MAX_EXTS = 64;
const MAX_EXT_META = 4096;

function u32le(b: Uint8Array, p: number): number {
  return b[p] | (b[p + 1] << 8) | (b[p + 2] << 16) | (b[p + 3] << 24);
}

function infoExtensions(frame: Uint8Array): Array<[number, Uint8Array]> | null {
  if (frame.length < 7 || frame[0] !== PKT_INFO) return null;
  if (u32le(frame, 1) !== 0) return null;
  const exts: Array<[number, Uint8Array]> = [];
  let pos = 7;
  while (pos < frame.length) {
    if (pos + 5 > frame.length || exts.length >= MAX_EXTS) return null;
    const id = frame[pos];
    const len = u32le(frame, pos + 1);
    if (len < 0 || len > MAX_EXT_META || pos + 5 + len > frame.length) return null;
    exts.push([id, frame.slice(pos + 5, pos + 5 + len)]);
    pos += 5 + len;
  }
  return exts;
}

function appendExtension(
  frame: Uint8Array,
  id: number,
): Uint8Array<ArrayBuffer> | null {
  const exts = infoExtensions(frame);
  if (!exts) return null;
  if (exts.some(([have]) => have === id)) {
    const same = new Uint8Array(frame.length);
    same.set(frame);
    return same;
  }
  const total = 7 + exts.reduce((n, [, m]) => n + 5 + m.length, 0) + 5;
  const out = new Uint8Array(total);
  out.set(frame.slice(0, 7), 0);
  const dv = new DataView(out.buffer);
  let w = 7;
  for (const [have, meta] of exts) {
    out[w] = have;
    dv.setUint32(w + 1, meta.length, true);
    out.set(meta, w + 5);
    w += 5 + meta.length;
  }
  out[w] = id;
  dv.setUint32(w + 1, 0, true);
  return out;
}

export function appendNativeExtension(frame: Uint8Array): Uint8Array<ArrayBuffer> | null {
  return appendExtension(frame, EXT_NATIVE);
}

export function appendPasswordAuth(
  frame: Uint8Array,
  user: string,
  password: string,
): Uint8Array<ArrayBuffer> | null {
  const exts = infoExtensions(frame);
  if (!exts) return null;
  const auth = passwordAuthPayload(user, password);
  if (!auth) return null;
  const total = 7 + exts.reduce((n, [, m]) => n + 5 + m.length, 0) + 5 + auth.length;
  const out = new Uint8Array(total);
  out.set(frame.slice(0, 7), 0);
  const dv = new DataView(out.buffer);
  let w = 7;
  for (const [id, meta] of exts) {
    out[w] = id;
    dv.setUint32(w + 1, meta.length, true);
    out.set(meta, w + 5);
    w += 5 + meta.length;
  }
  out[w] = EXT_PASSWORD_AUTH;
  dv.setUint32(w + 1, auth.length, true);
  out.set(auth, w + 5);
  return out;
}

export function upgradeConnectFrame(frame: Uint8Array): Uint8Array<ArrayBuffer> | null {
  if (frame.length < 8 || frame[0] !== PKT_CONNECT) return null;
  const hostLen = frame.length - 8;
  if (hostLen > 255) return null;
  const out = new Uint8Array(frame.length + 1);
  out.set(frame.slice(0, 8), 0);
  out[8] = hostLen;
  out.set(frame.slice(8), 9);
  return out;
}

export function closeAuthOutcome(frame: Uint8Array): WispAuthOutcome | null {
  if (frame.length < 6 || frame[0] !== PKT_CLOSE) return null;
  if (u32le(frame, 1) !== 0) return null;
  switch (frame[5]) {
    case CLOSE_AUTH_BAD_CREDENTIALS:
      return "invalid-credential";
    case CLOSE_AUTH_REQUIRED:
      return "auth-required";
    case CLOSE_AUTH_BAD_SIGNATURE:
      return "auth-unsupported";
    default:
      return null;
  }
}

const AUTH_FLAG = "__zlWispAuth";

interface AuthGlobal {
  WebSocket?: typeof WebSocket;
  location?: { href: string };
}

function firstByte(d: unknown): number {
  if (d instanceof ArrayBuffer) return d.byteLength > 0 ? new Uint8Array(d, 0, 1)[0] : -1;
  if (ArrayBuffer.isView(d)) return d.byteLength > 0 ? new Uint8Array(d.buffer, d.byteOffset, 1)[0] : -1;
  return -1;
}

function viewBytes(d: unknown): Uint8Array | null {
  if (d instanceof ArrayBuffer) return new Uint8Array(d);
  if (ArrayBuffer.isView(d)) return new Uint8Array(d.buffer, d.byteOffset, d.byteLength);
  return null;
}

function toBytes(d: unknown): Uint8Array<ArrayBuffer> | null {
  if (d instanceof ArrayBuffer) return new Uint8Array(d);
  if (ArrayBuffer.isView(d)) {
    const v = d as ArrayBufferView;
    const out = new Uint8Array(v.byteLength);
    out.set(new Uint8Array(v.buffer, v.byteOffset, v.byteLength));
    return out;
  }
  return null;
}

type HsState = "wait-info" | "wait-continue" | "done";

export function installWispAuthSocket(g: AuthGlobal = globalThis as AuthGlobal): void {
  const Orig = g.WebSocket;
  if (!Orig || (Orig as unknown as Record<string, unknown>)[AUTH_FLAG]) return;
  (g as unknown as Record<string, unknown>).__zlWispEarlyOff = (reason: number) =>
    publishNativeEarly(false, reason);

  class ZlWispAuthWebSocket extends Orig {
    private armed = false;
    private nativeV2 = false;
    private ownHandshake = false;
    private hs: HsState = "wait-info";
    private rewrote = false;
    private held: Uint8Array<ArrayBuffer>[] = [];
    private menura = false;
    private menuraSeen = false;
    private extsSeen = false;

    private credits = new Map<number, number>();
    private timer: ReturnType<typeof setTimeout> | null = null;
    constructor(url: string | URL, protocols?: string | string[]) {
      const c = cred;
      const key = endpointKey(String(url));
      const matched = c !== null && key === c.endpoint;
      const menuraKey = endpointKey(primaryWispUrl());
      const menura = menuraProfile && key !== null && key === menuraKey;
      let protos: string | string[] | undefined = protocols;
      let list: string[] = [];
      let native = false;
      if (matched || menura) {
        list = protocols === undefined ? [] : Array.isArray(protocols) ? [...protocols] : [protocols];
        native = list.some((p) => p.toLowerCase() === "wisp");
        const next = [...list];
        if (matched && !native) next.push("wisp");
        if (menura) {
          // Menura first: advertise wisp+menura ahead of wisp fallback.
          const rest = next.filter((p) => p !== MENURA_SUBPROTOCOL);
          protos = [MENURA_SUBPROTOCOL, ...rest];
        } else {
          protos = next;
        }
      }
      super(url, protos);
      this.menura = menura;
      if (menura) {
        this.addEventListener("close", () => {
          earlySockets.delete(this);
          publishNativeEarly(earlySockets.size > 0);
        });
      }
      this.armed = matched;
      if (!matched) {
        if (menura) this.addEventListener("message", (ev: MessageEvent) => this.onMenuraMessage(ev));
        return;
      }
      this.nativeV2 = native;
      // epoxy signals v2 with a random subprotocol and sends its own INFO; a second one from us kills the session.
      this.ownHandshake = !native && list.length > 0;
      this.timer = setTimeout(() => {
        if (this.hs !== "done") this.failClosed("auth-unsupported");
      }, HANDSHAKE_TIMEOUT_MS);

      this.addEventListener("message", (ev: MessageEvent) => this.onAuthMessage(ev));
      if (menura) this.addEventListener("message", (ev: MessageEvent) => this.onMenuraMessage(ev));
    }
    private onAuthMessage(ev: MessageEvent): void {
      const b0 = firstByte(ev.data);
      if (b0 < 0) return;
      if (this.hs === "done" && this.nativeV2 && b0 !== PKT_CLOSE) return;
      const bytes = viewBytes(ev.data);
      if (!bytes) return;
      const o = closeAuthOutcome(bytes);
      if (o) {

        outcome(o);
        if (this.hs !== "done") this.failClosed();
        return;
      }
      if (this.nativeV2 || this.ownHandshake || this.hs === "done") {
        if (this.hs !== "done" && bytes.length >= 5 && bytes[0] === PKT_CONTINUE && u32le(bytes, 1) === 0) {
          this.hs = "done";
          if (this.timer !== null) clearTimeout(this.timer);
          this.timer = null;
        }
        this.maybeGrant(bytes);
        return;
      }
      if (this.hs === "wait-info") {
        if (bytes.length < 5 || bytes[0] !== PKT_INFO || u32le(bytes, 1) !== 0) return;

        this.hs = "wait-continue";
        const c = cred;
        const info = c ? clientInfoWithAuth(c.user, c.password) : null;
        if (!info) {
          this.failClosed();
          return;
        }
        super.send(this.withMenura(info));
        return;
      }

      if (bytes.length >= 5 && bytes[0] === PKT_CONTINUE && u32le(bytes, 1) === 0) {
        const c = cred;
        this.hs = "done";
        if (this.timer !== null) clearTimeout(this.timer);
        this.timer = null;
        if (!c) {
          this.failClosed();
          return;
        }

        for (const f of this.held) {
          const up = f[0] === PKT_CONNECT ? upgradeConnectFrame(f) : f;
          if (!up) {
            this.failClosed("auth-unsupported");
            return;
          }
          super.send(up);
        }
        this.held = [];
      }
    }
    send(data: string | ArrayBufferLike | Blob | ArrayBufferView): void {
      if (!this.armed) {
        if (this.menura && !this.menuraSeen && firstByte(data) === PKT_INFO) {
          const menuraBytes = toBytes(data);
          if (menuraBytes) {
            super.send(this.withMenura(menuraBytes));
            return;
          }
        }
        super.send(data as string | Blob | BufferSource);
        return;
      }
      if (this.nativeV2 || this.ownHandshake) {
        if (this.rewrote) {
          // zeolite-server's v2 CONNECT is length-prefixed; epoxy sends it bare.
          if (this.ownHandshake && firstByte(data) === PKT_CONNECT) {
            const frame = viewBytes(data);
            const up = frame ? upgradeConnectFrame(frame) : null;
            if (up) {
              super.send(up);
              return;
            }
          }
          super.send(data as string | Blob | BufferSource);
          return;
        }
        this.rewrote = true;
        const c = cred;
        const bytes = toBytes(data);
        const rewritten = c && bytes ? appendPasswordAuth(bytes, c.user, c.password) : null;
        if (!rewritten) {

          this.failClosed("auth-unsupported");
          return;
        }
        super.send(this.withMenura(rewritten));
        return;
      }

      const bytes = toBytes(data);
      if (!bytes) {
        this.failClosed("auth-unsupported");
        return;
      }
      if (this.hs !== "done") {
        this.held.push(bytes);
        return;
      }
      if (bytes[0] === PKT_CONNECT) {
        const up = upgradeConnectFrame(bytes);
        if (!up) {
          this.failClosed("auth-unsupported");
          return;
        }
        super.send(up);
        return;
      }
      super.send(data as string | Blob | BufferSource);
    }

    private withMenura(frame: Uint8Array<ArrayBuffer>): Uint8Array<ArrayBuffer> {
      if (!this.menura || this.menuraSeen || (this.protocol && this.protocol !== MENURA_SUBPROTOCOL)) return frame;
      const native = appendNativeExtension(frame);
      const both = native ? appendExtension(native, EXT_HINTS) : null;
      if (both) this.menuraSeen = true;
      return both ?? frame;
    }

    // Hints skip the send override: it holds frames until auth is done.
    private hint(frame: Uint8Array): void {
      super.send(frame as unknown as BufferSource);
    }

    private onMenuraMessage(ev: MessageEvent): void {
      if (!this.menura || (this.protocol && this.protocol !== MENURA_SUBPROTOCOL)) return;
      const b0 = firstByte(ev.data);
      if (b0 < 0) return;
      if (b0 > PKT_INFO) {
        ev.stopImmediatePropagation();
        return;
      }
      if (this.extsSeen || b0 !== PKT_INFO) return;
      const bytes = viewBytes(ev.data);
      if (!bytes) return;
      const exts = infoExtensions(bytes);
      if (!exts) return;
      this.extsSeen = true;
      lastRelayExts = exts.map(([id]) => id);
      if (nativeEarlyEnabled(this.protocol, lastRelayExts)) earlySockets.add(this);
      publishNativeEarly(earlySockets.size > 0);
      registerHints({ send: (frame: Uint8Array) => this.hint(frame) }, lastRelayExts);
      DIAG.emit({
        category: "TRANSPORT",
        severity: "info",
        message:
          "menura relay extensions: " +
          (lastRelayExts.length === 0
            ? "none"
            : lastRelayExts.map((id) => "0x" + id.toString(16)).join(",")),
      });
    }

    private maybeGrant(bytes: Uint8Array): void {
      if (!this.armed || this.nativeV2 || bytes.length < 5) return;
      const t = bytes[0];
      const id = u32le(bytes, 1);
      if (t === PKT_CLOSE) {
        this.credits.delete(id);
        return;
      }
      if (t !== PKT_CONTINUE && t !== PKT_DATA) return;
      if (id === 0) return;
      if (!this.credits.has(id)) {
        this.credits.set(id, 0);
        this.grant(id);
        return;
      }
      if (t === PKT_CONTINUE) return;
      const n = (this.credits.get(id) ?? 0) + 1;
      if (n >= WISP_GRANT_PACKETS / 2) {
        this.credits.set(id, 0);
        this.grant(id);
      } else {
        this.credits.set(id, n);
      }
    }
    private grant(id: number): void {
      const out = new Uint8Array(9);
      const dv = new DataView(out.buffer);
      out[0] = PKT_CONTINUE;
      dv.setUint32(1, id, true);
      dv.setUint32(5, WISP_GRANT_PACKETS, true);
      super.send(out);
    }
    private failClosed(o?: WispAuthOutcome): void {
      if (o) outcome(o);
      this.hs = "done";
      this.held = [];
      if (this.timer !== null) clearTimeout(this.timer);
      this.timer = null;
      try {
        this.close();
      } catch {
      }
    }
  }

  (ZlWispAuthWebSocket as unknown as Record<string, unknown>)[AUTH_FLAG] = true;
  g.WebSocket = ZlWispAuthWebSocket;
}
