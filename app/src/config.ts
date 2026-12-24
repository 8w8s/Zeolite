const g = globalThis as typeof globalThis & {
  ZL_WISP_URL?: string;
  location?: Location;
};

export const ZL_WISP_URL: string =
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

export type TransportProfile = "wisp" | "menura";

let transportProfileValue: TransportProfile = "menura";

export function transportProfile(): TransportProfile {
  return transportProfileValue;
}

export function setTransportProfile(value: unknown): TransportProfile {
  transportProfileValue = value === "menura" ? "menura" : "wisp";
  return transportProfileValue;
}

export interface TurnRelayConfig {
  urls: string;
  username?: string;
  credential?: string;
}

let turnRelayValue: TurnRelayConfig | null = null;

export function normalizeTurnRelay(raw: unknown): TurnRelayConfig | null {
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
