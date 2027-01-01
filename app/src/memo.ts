// Repeat-request memoization
// Immutable subresources are asked for more than once in a single load: the
// modulepreload pass, then the import graph, then client-side re-imports. A
// direct browser answers the repeat from its own memory cache; a service
// worker response is not kept there, so every repeat comes back to us and pays
// a full relay round trip (Brave sample: 500 requests for 285 distinct URLs,
// 215 repeats at ~450 ms each). This keeps the just-served bytes for a few
// seconds, scoped to one client, so a repeat is answered locally. Memory only,
// never outlives the worker, dropped with the page cache.
//
// Deliberately dependency free: request.ts and siteconfig.ts both import it,
// so it must not import either of them back.

const MEMO_TTL_MS = 30_000;
const MEMO_ENTRY_MAX = 1024 * 1024;
const MEMO_TOTAL_MAX = 32 * 1024 * 1024;
const MEMO_ENTRIES_MAX = 512;
const MEMO_DESTS = new Set(["script", "style", "font"]);
// A content-hashed name that calls itself immutable cannot change under that
// URL, so the 30 s window is the wrong bound for it.
const MEMO_IMMUTABLE_TTL_MS = 30 * 60_000;
const HASHED_PATH = /(?:[.\-_\/][0-9a-f]{8,}(?:[.\-_]|$)|-[A-Za-z0-9_-]{8}\.(?:m?js|css|woff2?)$)/i;

type MemoEntry = { exp: number; body: Uint8Array; headers: Headers };
const memoTable = new Map<string, MemoEntry>();
const memoAliases = new Map<string, string>();
let memoTotal = 0;

function memoKey(req: Request, clientId?: string, mode = "", targetUrl?: string): string | null {
  if (!clientId) return null;
  if (req.method !== "GET" || req.mode === "navigate") return null;
  if (!MEMO_DESTS.has(req.destination)) return null;
  if (req.headers.has("range") || req.headers.has("authorization")) return null;
  return clientId + " " + (targetUrl || req.url) + (mode ? "|" + mode : "");
}

// Same rule as cacheTtl() in request.ts, but local so this module stays a leaf:
// an explicit max-age may shorten the window, never lengthen it past the cap.
function memoMaxAge(headers: Headers): number {
  const cc = (headers.get("cache-control") ?? "").toLowerCase();
  if (/\bno-store\b|\bno-cache\b/.test(cc)) return 0;
  const m = /(?:^|[,\s])max-age=(\d+)/.exec(cc);
  if (m) return Math.min(Number(m[1]) * 1000, MEMO_TTL_MS);
  return MEMO_TTL_MS;
}

function memoImmutableTtl(req: Request, headers: Headers, targetUrl?: string): number {
  const cc = (headers.get("cache-control") ?? "").toLowerCase();
  if (!/\bimmutable\b/.test(cc) || /\bno-store\b|\bno-cache\b/.test(cc)) return 0;
  const raw = targetUrl ?? req.url;
  let path = raw;
  try { path = new URL(raw).pathname; } catch { return 0; }
  if (!HASHED_PATH.test(path)) return 0;
  const m = /(?:^|[,\s])max-age=(\d+)/.exec(cc);
  return m ? Math.min(Number(m[1]) * 1000, MEMO_IMMUTABLE_TTL_MS) : MEMO_IMMUTABLE_TTL_MS;
}

function memoHeaders(h: Headers): Headers {
  const out = new Headers(h);
  for (const name of [...out.keys()]) {
    if (name.startsWith("x-zl-")) out.delete(name);
  }
  out.delete("content-encoding");
  out.delete("content-length");
  return out;
}

let memoEpoch = 0;

export function memoClear(): void {
  memoEpoch++;
  memoTable.clear();
  memoAliases.clear();
  memoTotal = 0;
}

export function memoMatch(req: Request, clientId?: string, mode = "", targetUrl?: string): Response | null {
  const key = memoKey(req, clientId, mode, targetUrl);
  if (!key) return null;
  const suffix = mode ? "|" + mode : "";
  const candidates: string[] = [key];
  if (targetUrl) candidates.push("imm " + targetUrl + suffix);
  if (targetUrl && targetUrl !== req.url) candidates.push(clientId + " " + req.url + suffix);
  candidates.push("imm " + req.url + suffix);
  let hitKey = "";
  let entry: MemoEntry | undefined;
  for (const cand of candidates) {
    entry = memoTable.get(cand);
    if (entry) {
      hitKey = cand;
      break;
    }
    const alias = memoAliases.get(cand);
    if (alias) {
      entry = memoTable.get(alias);
      if (entry) {
        hitKey = alias;
        break;
      }
      memoAliases.delete(cand);
    }
  }
  if (!entry) return null;
  if (Date.now() >= entry.exp) {
    memoTotal -= entry.body.byteLength;
    memoTable.delete(hitKey);
    return null;
  }
  memoTable.delete(hitKey);
  memoTable.set(hitKey, entry);
  return new Response(entry.body as Uint8Array<ArrayBuffer>, { status: 200, headers: new Headers(entry.headers) });
}

async function readMemoBody(resp: Response, cap: number): Promise<Uint8Array | null> {
  const body = resp.body;
  if (!body) return null;
  const reader = body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      if (!value) continue;
      total += value.byteLength;
      if (total > cap) {
        await reader.cancel().catch(() => {});
        return null;
      }
      chunks.push(value);
    }
  } catch {
    return null;
  }
  if (chunks.length === 1) return chunks[0];
  const out = new Uint8Array(total);
  let at = 0;
  for (const chunk of chunks) {
    out.set(chunk, at);
    at += chunk.byteLength;
  }
  return out;
}

export function memoRemember(req: Request, resp: Response, clientId?: string, targetUrl?: string, mode = ""): void {
  const canonicalUrl = targetUrl || req.url;
  const key = memoKey(req, clientId, mode, canonicalUrl);
  if (!key || resp.status !== 200 || !resp.body) return;
  const cc = (resp.headers.get("cache-control") ?? "").toLowerCase();
  if (/\bno-store\b|\bno-cache\b|\bprivate\b/.test(cc)) return;
  if (resp.headers.has("set-cookie")) return;
  const immTtl = memoImmutableTtl(req, resp.headers, canonicalUrl);
  const ttl = immTtl || memoMaxAge(resp.headers);
  if (ttl < 5_000) return;
  const suffix = mode ? "|" + mode : "";
  const storeKey = immTtl > 0 ? "imm " + canonicalUrl + suffix : key;
  const aliasKey = targetUrl && targetUrl !== req.url
    ? (immTtl > 0 ? "imm " + req.url + suffix : clientId + " " + req.url + suffix)
    : null;
  const declared = Number(resp.headers.get("content-length") ?? "");
  if (Number.isFinite(declared) && declared > MEMO_ENTRY_MAX) return;
  const epoch = memoEpoch;
  const clone = resp.clone();
  void (async () => {
    const body = await readMemoBody(clone, MEMO_ENTRY_MAX);
    if (!body || epoch !== memoEpoch) return;
    const headers = memoHeaders(clone.headers);
    const previous = memoTable.get(storeKey);
    if (previous) memoTotal -= previous.body.byteLength;
    memoTable.set(storeKey, { exp: Date.now() + ttl, body, headers });
    if (aliasKey) {
      memoAliases.set(aliasKey, storeKey);
      if (memoAliases.size > MEMO_ENTRIES_MAX * 2) {
        const oldestAlias = memoAliases.keys().next();
        if (!oldestAlias.done) memoAliases.delete(oldestAlias.value);
      }
    }
    memoTotal += body.byteLength;
    while (memoTable.size > MEMO_ENTRIES_MAX || memoTotal > MEMO_TOTAL_MAX) {
      const oldest = memoTable.keys().next();
      if (oldest.done) break;
      const victim = memoTable.get(oldest.value);
      if (victim) memoTotal -= victim.body.byteLength;
      memoTable.delete(oldest.value);
    }
  })().catch(() => {});
}
