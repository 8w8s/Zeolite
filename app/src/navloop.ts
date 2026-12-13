import { DIAG, type DiagEvent } from "./diag";

export const NAVLOOP_WINDOW_MS = 30_000;
export const NAVLOOP_THRESHOLD = 3;
const NAVLOOP_CAP = 128;
const UNANSWERED_WINDOW_MS = 60_000;
const UNANSWERED_SAMPLES = 4;
const UNANSWERED_SAMPLE_URL_MAX = 120;
const CROSS_GEN_THRESHOLD = 4;
const CROSS_GEN_MIN_CLIENTS = 4;
const CROSS_GEN_MIN_GAP_MS = 800;

export interface NavLoopHit {
  url: string;
  ts: number;
  clientId: string;
  destination: string;
  traceId?: string;

  user?: boolean;

  reload?: boolean;

  referrer?: string;
}

let hits: NavLoopHit[] = [];

export function navLoopVerdict(
  windowHits: NavLoopHit[],
  dest: string,
  now: number,
): { count: number; spanMs: number } | null {
  const same = windowHits.filter((h) => h.url === dest && now - h.ts <= NAVLOOP_WINDOW_MS);
  if (same.length < NAVLOOP_THRESHOLD) return null;
  return { count: same.length, spanMs: now - same[0].ts };
}

export function unansweredUpstreams(now: number): { total: number; samples: string[] } {
  const all = DIAG.eventsSince(0);
  const byTrace = new Map<string, DiagEvent[]>();
  for (const ev of all) {
    if (!ev.traceId) continue;
    const arr = byTrace.get(ev.traceId);
    if (arr) arr.push(ev);
    else byTrace.set(ev.traceId, [ev]);
  }
  let total = 0;
  const samples: string[] = [];
  for (const evs of byTrace.values()) {
    const req = evs.find((x) => x.stage === "UPSTREAM_REQUEST");
    if (!req) continue;
    const settled = evs.some((x) => x.seq > req.seq && x.stage !== "UPSTREAM_REQUEST");
    if (settled) continue;
    total++;
    if (samples.length < UNANSWERED_SAMPLES && req.url && now - req.ts <= UNANSWERED_WINDOW_MS) {
      samples.push(
        req.url.length > UNANSWERED_SAMPLE_URL_MAX
          ? req.url.slice(0, UNANSWERED_SAMPLE_URL_MAX) + "..."
          : req.url,
      );
    }
  }
  return { total, samples };
}

function hitTrail(dest: string, now: number): string {
  const same = hits.filter((h) => h.url === dest && now - h.ts <= NAVLOOP_WINDOW_MS);
  if (same.length === 0) return "-";
  const base = same[0].ts;
  return same
    .slice(-6)
    .map((h) => {
      const at = Math.round((h.ts - base) / 100) / 10;
      let ref = " no-ref";
      if (h.referrer) {
        try {
          const r = new URL(h.referrer);
          const d = new URL(dest);
          ref = r.origin === d.origin ? " @same" : " @" + r.host;
        } catch {
          ref = " @?";
        }
      }
      const who = h.clientId ? " #" + h.clientId.slice(0, 4) : "";
      return at + "s " + (h.reload ? "reload" : "nav") + ref + who;
    })
    .join(" | ");
}

export function recordNavigationAt(
  dest: string,
  clientId: string | undefined,
  now: number,
  destination = "",
  traceId?: string,
  user = false,
  reload = false,
  referrer = "",
): void {
  hits.push({ url: dest, ts: now, clientId: clientId ?? "", destination, traceId, user, reload, referrer });
  while (hits.length > 0 && now - hits[0].ts > NAVLOOP_WINDOW_MS) hits.shift();
  if (hits.length > NAVLOOP_CAP) hits = hits.slice(-NAVLOOP_CAP);
  const verdict = navLoopVerdict(hits, dest, now);
  if (!verdict || !clientId) return;
  const un = unansweredUpstreams(now);
  const unPart =
    un.total > 0
      ? "; " + un.total + " upstream request(s) with no response row" +
        (un.samples.length ? " e.g. " + un.samples.join(", ") : "")
      : "";
  const trace = DIAG.trace(clientId);
  DIAG.emit({
    traceId: trace,
    requestId: trace,
    category: "NAVIGATION",
    severity: "warning",
    stage: "REQUEST_INTERCEPTED",
    message:
      "navigation loop: " + verdict.count + " navigate-mode requests to " + dest +
      " within " + (Math.round(verdict.spanMs / 100) / 10) + "s across client generations (#745, destination=" + (destination || "?") + "); hits " + hitTrail(dest, now) + unPart,
    technicalReason:
      "repeated same-destination navigations; each reload mints a new client id, so earlier rows sit outside the live document's scoped export - this row is scoped to the current client on purpose",
    url: dest,
  });
}

export function recordNavigation(
  dest: string,
  clientId: string | undefined,
  traceId?: string,
  destination?: string,
  user = false,
  reload = false,
  referrer = "",
): void {
  recordNavigationAt(dest, clientId, Date.now(), destination ?? "", traceId, user, reload, referrer);
}

const NAVLOOP_BYPASS_CAP = 64;
const bypasses = new Set<string>();

export function armNavLoopBypass(dest: string): void {
  if (!/^https?:\/\//i.test(dest)) return;
  bypasses.add(dest);
  if (bypasses.size > NAVLOOP_BYPASS_CAP) {
    const oldest = bypasses.values().next().value;
    if (oldest !== undefined) bypasses.delete(oldest);
  }
}

function crossGenerationReloadLoop(same: NavLoopHit[]): boolean {
  if (same.length < CROSS_GEN_THRESHOLD) return false;
  const clients = new Set<string>();
  for (const h of same) if (h.clientId) clients.add(h.clientId);
  if (clients.size < CROSS_GEN_MIN_CLIENTS) return false;
  const ts = same.map((h) => h.ts).sort((a, b) => a - b);
  const gaps: number[] = [];
  for (let i = 1; i < ts.length; i++) gaps.push(ts[i] - ts[i - 1]);
  gaps.sort((a, b) => a - b);
  // sequential reload loop, not a parallel iframe fan-out burst
  return gaps[Math.floor(gaps.length / 2)] >= CROSS_GEN_MIN_GAP_MS;
}

export function navLoopBlockedAt(dest: string, now: number): boolean {
  if (bypasses.has(dest)) {
    bypasses.delete(dest);
    return false;
  }
  const same = hits.filter((h) => h.url === dest && now - h.ts <= NAVLOOP_WINDOW_MS);
  if (same.length < NAVLOOP_THRESHOLD) return false;

  const last = same[same.length - 1];
  if (last.user) return false;
  const perClient = new Map<string, number>();
  for (const h of same) {
    if (h.clientId === "") continue;
    perClient.set(h.clientId, (perClient.get(h.clientId) ?? 0) + 1);
  }
  for (const n of perClient.values()) {
    if (n >= 2) return true;
  }
  // x.com #745 shape: every reload mints a fresh client
  return crossGenerationReloadLoop(same);
}

export function navLoopBlocked(dest: string): boolean {
  return navLoopBlockedAt(dest, Date.now());
}

function escapeHtml(s: string): string {
  return s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
}

export function navLoopBreakHtml(dest: string): string {
  const safe = JSON.stringify(dest);
  return "<!doctype html><meta charset=utf-8><title>Reload loop paused</title>" +
    '<body style="font:14px/1.5 system-ui,sans-serif;max-width:34rem;margin:48px auto;padding:0 16px">' +
    '<h1 style="font-size:16px">This site kept reloading itself</h1>' +
    "<p>The engine paused the reload loop for <code>" + escapeHtml(dest) + "</code> after repeated reloads within a few seconds.</p>" +
    '<p><button id="zl-b" style="font:inherit;padding:6px 14px">Reload once</button></p>' +
    "<script>(function(){var d=" + safe + ";var b=document.getElementById('zl-b');" +
    "b.onclick=function(){var sw=navigator.serviceWorker&&navigator.serviceWorker.controller;" +
    "if(sw){var ch=new MessageChannel();ch.port1.onmessage=function(){location.reload();};" +
    "sw.postMessage({type:'zl:navLoopBypass',dest:d},[ch.port2]);setTimeout(function(){location.reload();},1500);}" +
    "else{location.reload();}};})();</scr" + "ipt></body>";
}

export function navLoopResetForTests(): void {
  hits = [];
  bypasses.clear();
}
