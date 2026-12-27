const g = globalThis as typeof globalThis & {
  ZL_MENURA_URL?: string;
  ZL_WISP_URL?: string;
  location?: Location;
};

const ZL_WISP_URL: string =
  g.ZL_MENURA_URL ??
  g.ZL_WISP_URL ??
  ((g.location?.protocol === "https:" ? "wss://" : "ws://") +
    (g.location?.host ?? "localhost:6002") +
    "/wisp/");

let primaryWispOverride: string | null = null;

export function normalizeWispUrl(url: string): string | null {
  if (typeof url !== "string") return null;
  const t = url.trim();
  if (!t.startsWith("ws://") && !t.startsWith("wss://")) return null;
  try {
    const u = new URL(t);
    if (u.protocol !== "ws:" && u.protocol !== "wss:") return null;
    return u.href;
  } catch {
    return null;
  }
}

export function primaryWispUrl(): string {
  return primaryWispOverride ?? ZL_WISP_URL;
}

export function primaryWispOverrideValue(): string | null {
  return primaryWispOverride;
}

export function setPrimaryWispOverride(url: string | null): void {
  primaryWispOverride = url;
}

export function httpsUpgraded(dest: string, enabled: boolean): string {
  return enabled && dest.startsWith("http://")
    ? "https://" + dest.slice("http://".length)
    : dest;
}

// Menura is the primary transport. Standard WISP servers use Menura in WISP mode ("wisp").
export type TransportProfile = "menura" | "wisp";

let transportProfileValue: TransportProfile = "menura";

export function transportProfile(): TransportProfile {
  return transportProfileValue;
}

export function menuraWispMode(): boolean {
  return transportProfileValue === "wisp";
}

export function setMenuraWispMode(enabled: boolean): TransportProfile {
  transportProfileValue = enabled ? "wisp" : "menura";
  return transportProfileValue;
}

export function setTransportProfile(value: unknown): TransportProfile {
  transportProfileValue = value === "wisp" || value === "menura-wisp" ? "wisp" : "menura";
  return transportProfileValue;
}

export interface TurnRelayConfig {
  urls: string;
  username?: string;
  credential?: string;
}

let turnRelayValue: TurnRelayConfig | null = null;

function normalizeTurnRelay(raw: unknown): TurnRelayConfig | null {
  if (!raw || typeof raw !== "object") return null;
  const r = raw as { urls?: unknown; username?: unknown; credential?: unknown };
  if (typeof r.urls !== "string") return null;
  const urls = r.urls.trim();
  if (!/^turns?:[^\s]+$/i.test(urls)) return null;
  const out: TurnRelayConfig = { urls };
  if (typeof r.username === "string" && r.username.length > 0) out.username = r.username;
  if (typeof r.credential === "string" && r.credential.length > 0) out.credential = r.credential;
  return out;
}

export function turnRelayConfig(): TurnRelayConfig | null {
  return turnRelayValue;
}

export function setTurnRelayConfig(raw: unknown): TurnRelayConfig | null {
  turnRelayValue = normalizeTurnRelay(raw);
  return turnRelayValue;
}
