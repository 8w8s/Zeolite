import { senderIsProxiedPath } from "./cpgate";

declare const self: ServiceWorkerGlobalScope;

export interface ErudaResult {
  ok: boolean;
  state?: string;
  error?: string;
}

const ERUDA_CODE_CAP = 4 * 1024 * 1024;

let erudaSource: Promise<string | null> | null = null;
function loadErudaSource(): Promise<string | null> {
  erudaSource ??= fetch(new URL("/eruda.js", self.location.href))
    .then((r) => (r.ok ? r.text() : null))
    .then((t) => (t && t.length <= ERUDA_CODE_CAP ? t : null))
    .catch(() => null)
    .then((t) => {
      /* a missing artifact (half published build, dead fetch) must not poison
         the loader for the whole worker lifetime: forget the miss and let the
         next call retry */
      if (t === null) erudaSource = null;
      return t;
    });
  return erudaSource;
}

export function erudaResetForTests(): void {
  erudaSource = null;
}

function proxiedClientOk(url: string): boolean {
  try {
    const u = new URL(url);
    return u.origin === self.location.origin && senderIsProxiedPath(u.pathname, u.search);
  } catch {
    return false;
  }
}

/* Resolve the page that should receive zl:erudaCtl: by clientId, by
   exact url, or the single live proxied page when neither is given.
   Host pages (shell, boot, devtools) are never targets. */
async function resolveErudaClient(clientId: string, url: string): Promise<Client | null> {
  if (clientId) {
    if (clientId.length < 1 || clientId.length > 256) return null;
    let client: Client | undefined;
    try {
      client = await self.clients.get(clientId);
    } catch {
      return null;
    }
    if (!client || !client.url || !proxiedClientOk(client.url)) return null;
    return client;
  }
  const all = await self.clients.matchAll({ type: "window" });
  const live = all.filter((c) => c.url && proxiedClientOk(c.url));
  if (url) {
    let href: string;
    try {
      const u = new URL(url);
      if (u.origin !== self.location.origin) return null;
      href = u.href;
    } catch {
      return null;
    }
    for (const c of live) {
      if (c.url === href) return c;
    }
    return null;
  }
  return live.length === 1 ? live[0] : null;
}

/* zl:eruda: ship the eruda bundle to one proxied page. The page shim
   rewrites URL assignments in proxied documents, so a <script src>
   would resolve against the virtual site; instead the worker fetches
   /eruda.js itself (same origin, no shims in the worker realm) and
   sends the code, exactly like the domInspect bridge does. The page
   bridge (bootstrap/eruda.ts) evals it or inlines it, then inits. */
export async function erudaToggle(
  clientId: string,
  url: string,
  timeoutMs = 8000,
): Promise<ErudaResult> {
  const client = await resolveErudaClient(clientId, url);
  if (!client) return { ok: false, error: "no live proxied client for the target" };
  const code = await loadErudaSource();
  if (code === null) return { ok: false, error: "eruda.js unavailable on the engine origin" };
  return new Promise<ErudaResult>((resolve) => {
    const mc = new MessageChannel();
    let done = false;
    const finish = (v: ErudaResult): void => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      mc.port1.onmessage = null;
      resolve(v);
    };
    const timer = setTimeout(() => finish({ ok: false, error: "page did not answer zl:erudaCtl" }), timeoutMs);
    mc.port1.onmessage = (ev: MessageEvent) => {
      const d = ev.data as ErudaResult | null | undefined;
      finish(d && typeof d === "object" ? d : { ok: false, error: "bad page reply" });
    };
    try {
      client.postMessage({ type: "zl:erudaCtl", code }, [mc.port2]);
    } catch {
      finish({ ok: false, error: "postMessage failed" });
    }
  });
}
