import type { BoundedBody } from "./transform";

const EXT_HINTS = 0x49;
const PKT_HINTS = 0x0e;
const MAX_HOSTS = 12;
const MAX_PACKET_BYTES = 1400;
const MAX_SCAN_BYTES = 65536;
const REPEAT_MS = 60_000;
const SEEN_MAX = 256;

export type HintTarget = [string, number];

type HintSocket = { send: (data: Uint8Array) => void };

let socket: HintSocket | null = null;
let negotiated = false;
let hinted = new Map<string, number>();

export function registerHints(next: HintSocket, extensions: number[]): void {
  socket = next;
  negotiated = extensions.includes(EXT_HINTS);
}

export function clearHints(): void {
  socket = null;
  negotiated = false;
  hinted = new Map();
}

export function hintsReady(): boolean {
  return socket !== null && negotiated;
}

// srcset carries candidates and descriptors, so split before parsing.
export function hintTargets(html: string, base: string, limit = MAX_HOSTS): HintTarget[] {
  const out: HintTarget[] = [];
  const seen = new Set<string>();
  const pattern = /(?:src|srcset|href|data-src|poster)\s*=\s*["']([^"'<>]+)["']/gi;
  for (const match of html.matchAll(pattern)) {
    for (const part of String(match[1]).split(",")) {
      const candidate = part.trim().split(/\s+/)[0];
      if (!candidate) continue;
      let url: URL;
      try {
        url = new URL(candidate, base);
      } catch {
        continue;
      }
      if (url.protocol !== "http:" && url.protocol !== "https:") continue;
      const port = url.port ? Number(url.port) : url.protocol === "https:" ? 443 : 80;
      if (!Number.isInteger(port) || port <= 0 || port > 65535) continue;
      const key = url.hostname + ":" + port;
      if (seen.has(key)) continue;
      seen.add(key);
      out.push([url.hostname, port]);
      if (out.length >= limit) return out;
    }
  }
  return out;
}

export function hintPacket(targets: HintTarget[]): Uint8Array | null {
  const encoder = new TextEncoder();
  const body: number[] = [];
  let count = 0;
  for (const [host, port] of targets) {
    const name = encoder.encode(host);
    if (name.length === 0 || body.length + name.length + 3 > MAX_PACKET_BYTES) break;
    body.push(port & 0xff, (port >> 8) & 0xff, ...name, 0);
    count++;
    if (count === 255) break;
  }
  if (count === 0) return null;
  const out = new Uint8Array(6 + body.length);
  out[0] = PKT_HINTS;
  out[5] = count;
  out.set(body, 6);
  return out;
}

export function sendHints(html: string, base: string): number {
  if (!hintsReady()) return 0;
  try {
    const now = Date.now();
    const targets = hintTargets(html, base).filter(([host, port]) => {
      const at = hinted.get(host + ":" + port);
      return at === undefined || now - at >= REPEAT_MS;
    });
    const packet = hintPacket(targets);
    if (!packet || !socket) return 0;
    socket.send(packet);
    for (const [host, port] of targets.slice(0, packet[5])) {
      hinted.set(host + ":" + port, now);
    }
    if (hinted.size > SEEN_MAX) forget(now);
    return packet[5];
  } catch {
    return 0;
  }
}

// A host named in the last minute is left alone: the relay budget is small.
function forget(now: number): void {
  for (const [key, at] of hinted) {
    if (now - at >= REPEAT_MS) hinted.delete(key);
  }
  if (hinted.size > SEEN_MAX) hinted.clear();
}

// The document head names most of what the page will fetch.
export function hintFromDocument(bytes: Uint8Array, base: string): number {
  if (!hintsReady()) return 0;
  const head = bytes.subarray(0, MAX_SCAN_BYTES);
  return sendHints(new TextDecoder("utf-8", { fatal: false }).decode(head), base);
}

export function hintFromBody(body: BoundedBody, base: string): number {
  if (!body.over) return hintFromDocument(body.bytes, base);
  const size = Math.min(
    body.head.reduce((n, part) => n + part.byteLength, 0),
    MAX_SCAN_BYTES,
  );
  const head = new Uint8Array(size);
  let at = 0;
  for (const part of body.head) {
    const take = Math.min(part.byteLength, size - at);
    if (take > 0) {
      head.set(part.subarray(0, take), at);
      at += take;
    }
    if (at === size) break;
  }
  return hintFromDocument(head, base);
}
