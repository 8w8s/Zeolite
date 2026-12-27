import { requireSeam } from "./seam";

const CLIENTS_CAP = 256;

const DEST_DIRECTIVE: Record<string, string> = {
  script: "script-src",
  style: "style-src",
  image: "img-src",
  font: "font-src",
  media: "media-src",
  audio: "media-src",
  video: "media-src",
  track: "media-src",
  empty: "connect-src",
};

export interface CspSource {
  k: "self" | "any" | "scheme" | "host";
  scheme?: string;
  host?: string;
  wildcard?: boolean;
  port?: string;
  path?: string;
}

export interface CspEnginePlan {
  selfOrigin: string;
  pageScheme: string;
  enforced: string[];

  unsupported: string[];
  sources: Map<string, CspSource[]>;
  defaultSrc: CspSource[] | null;
}

export function emptyCspPlan(selfOrigin: string, pageScheme: string): CspEnginePlan {
  return {
    selfOrigin,
    pageScheme,
    enforced: [],
    unsupported: [],
    sources: new Map(),
    defaultSrc: null,
  };
}

export function planEngineCsp(raw: string, docUrl: string): CspEnginePlan {
  const j = JSON.parse(requireSeam().planEngineCsp(raw, docUrl)) as {
    selfOrigin: string;
    pageScheme: string;
    enforced: string[];
    unsupported: string[];
    sources: Record<string, CspSource[]>;
    defaultSrc: CspSource[] | null;
  };
  return {
    selfOrigin: j.selfOrigin,
    pageScheme: j.pageScheme,
    enforced: j.enforced,
    unsupported: j.unsupported,
    sources: new Map(Object.entries(j.sources)),
    defaultSrc: j.defaultSrc,
  };
}

const SCHEME_DEFAULT_PORTS: Record<string, string> = { "http": "80", "https": "443", "ws": "80", "wss": "443" };

export function schemeSourceMatches(source: string, urlScheme: string): boolean {
  if (source === urlScheme) return true;
  if (source === "http") return urlScheme === "https";
  if (source === "ws") return urlScheme === "wss" || urlScheme === "http" || urlScheme === "https";
  if (source === "wss") return urlScheme === "https";
  return false;
}

export function sourceMatches(s: CspSource, u: URL, plan: CspEnginePlan): boolean {
  if (s.k === "self") {
    if (u.origin === plan.selfOrigin) return true;

    if (plan.pageScheme !== "http:" || u.protocol !== "https:") return false;
    const so = new URL(plan.selfOrigin);
    return u.hostname === so.hostname && (so.port === "" ? u.port === "" : u.port === so.port);
  }
  if (s.k === "any") return u.protocol === "http:" || u.protocol === "https:";
  if (s.k === "scheme") return schemeSourceMatches(s.scheme!, u.protocol.replace(/:$/, ""));
  if (!schemeSourceMatches(s.scheme ?? plan.pageScheme.replace(/:$/, ""), u.protocol.replace(/:$/, ""))) return false;
  const uh = u.hostname.toLowerCase();
  const hostOk = s.wildcard
    ? uh.endsWith("." + s.host!)
    : uh === s.host!;
  if (!hostOk) return false;
  if (s.port === undefined) {

    if (u.port !== "") return false;
  } else if (s.port !== "*") {
    const sp = s.port === SCHEME_DEFAULT_PORTS[s.scheme ?? plan.pageScheme.replace(/:$/, "")] ? "" : s.port;
    if (u.port !== sp) return false;
  }
  if (s.path !== undefined) {
    if (s.path.endsWith("/")) {
      if (!u.pathname.startsWith(s.path)) return false;
    } else if (u.pathname !== s.path) return false;
  }
  return true;
}

export interface CspRegistry {
  clients: Map<string, CspEnginePlan>;
}

export function newCspRegistry(): CspRegistry {
  return { clients: new Map() };
}

export function cspSetClient(reg: CspRegistry, clientId: string, plan: CspEnginePlan): void {
  if (!clientId) return;
  if (reg.clients.size >= CLIENTS_CAP && !reg.clients.has(clientId)) {
    const oldest = reg.clients.keys().next().value;
    if (oldest !== undefined) reg.clients.delete(oldest);
  }
  reg.clients.set(clientId, plan);
}

export function cspClearClient(reg: CspRegistry, clientId: string | undefined): void {
  if (clientId) reg.clients.delete(clientId);
}

export interface CspGateDecision {
  blocked: boolean;

  directive?: string;
}

export function cspGate(
  reg: CspRegistry,
  clientId: string | undefined,
  dest: string,
  absUrl: string,
): CspGateDecision {
  const directive = DEST_DIRECTIVE[dest];
  if (!directive || !clientId) return { blocked: false };
  const plan = reg.clients.get(clientId);
  if (!plan || (!plan.sources.size && !plan.defaultSrc)) return { blocked: false };
  let u: URL;
  try {
    u = new URL(absUrl);
  } catch {
    return { blocked: false };
  }
  if (u.protocol !== "http:" && u.protocol !== "https:") return { blocked: false };

  if (u.origin === plan.selfOrigin) return { blocked: false, directive };

  if (u.pathname.startsWith("/cdn-cgi/")) return { blocked: false };
  const explicit = plan.sources.get(directive);
  if (explicit) {
    for (const s of explicit) if (sourceMatches(s, u, plan)) return { blocked: false, directive };
    return { blocked: true, directive };
  }

  if (plan.unsupported.includes(directive)) return { blocked: false, directive };
  if (plan.defaultSrc) {
    for (const s of plan.defaultSrc) if (sourceMatches(s, u, plan)) return { blocked: false, directive: "default-src" };
    return { blocked: true, directive: "default-src" };
  }
  return { blocked: false };
}

export function engineCspMarker(plan: CspEnginePlan): string | null {
  const segs: string[] = [];

  const enforced = [...plan.enforced, ...(plan.defaultSrc ? ["default-src"] : [])];
  if (enforced.length) segs.push("engine " + enforced.join(","));
  if (plan.unsupported.length) segs.push("engine-unsupported " + plan.unsupported.join(","));
  return segs.length ? segs.join("; ") : null;
}
