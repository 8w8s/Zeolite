/* The player refusal that says "Sign in to confirm you're not a bot" is not a
   captcha and not a cookie prompt. /youtubei/v1/player answers with
   playabilityStatus.status LOGIN_REQUIRED, a reason and an errorScreen
   subreason, and it omits videoDetails and streamingData entirely, so nothing
   downstream can read a stream or a title out of it.

   The engine cannot clear that refusal: the address, the session trust and the
   attestation all live outside the pane. What it can stop is the pretense that
   the page is merely slow. A document load cannot fix a refusal, so the rail
   watch stands down and the diagnostics export names the wall instead of
   showing a starved column forever (#876). */

export type WallKind = "player-bot" | "player-gated";

export interface Wall {
  kind: WallKind;
  status: string;
  reason: string;
}

const BOT_TEXT = /confirm you(?:'re| are|\u2019re)? not a bot|not a bot/i;
const MAX_TEXT = 120;

function asText(v: unknown): string {
  return typeof v === "string" ? v : "";
}

/* The subreason travels as { runs: [ { text } ] } but a string shows up in
   hand-made and older shapes, so both are read. */
function runsText(v: unknown): string {
  if (typeof v === "string") return v;
  if (!v || typeof v !== "object") return "";
  const runs = (v as { runs?: unknown }).runs;
  if (!Array.isArray(runs)) return "";
  let out = "";
  for (const run of runs) {
    if (run && typeof run === "object") out += asText((run as { text?: unknown }).text);
  }
  return out;
}

function clip(v: string): string {
  const one = v.replace(/\s+/g, " ").trim();
  return one.length > MAX_TEXT ? one.slice(0, MAX_TEXT) : one;
}

/* A playability refusal, when there is one. OK, LIVE_STREAM_OFFLINE, ERROR
   without the bot wording and anything unreadable all return null, because a
   wrong wall would silence a rail that a reload could have fixed. */
export function wallFromPlayer(json: unknown): Wall | null {
  try {
    if (!json || typeof json !== "object") return null;
    const player = json as {
      playabilityStatus?: {
        status?: unknown;
        reason?: unknown;
        errorScreen?: { playerErrorMessageRenderer?: { subreason?: unknown } };
      };
    };
    const p = player.playabilityStatus;
    if (!p || typeof p !== "object") return null;
    const status = asText(p.status).toUpperCase();
    if (status !== "LOGIN_REQUIRED" && status !== "ERROR") return null;
    const reason = clip(asText(p.reason));
    const sub = clip(runsText(p.errorScreen?.playerErrorMessageRenderer?.subreason));
    const hay = reason + " " + sub;
    if (BOT_TEXT.test(hay)) return { kind: "player-bot", status, reason: reason || sub };
    if (status === "LOGIN_REQUIRED") return { kind: "player-gated", status, reason: reason || sub };
    return null;
  } catch {
    return null;
  }
}

/* The same wording, read off the player error screen after a soft nav, where
   the initial player response still belongs to the document before it. */
export function wallFromText(text: unknown): Wall | null {
  try {
    const body = asText(text);
    if (!body || body.length > 4_000) return null;
    if (!BOT_TEXT.test(body)) return null;
    return { kind: "player-bot", status: "ERROR_SCREEN", reason: clip(body) };
  } catch {
    return null;
  }
}

export function wallNote(wall: Wall): string {
  const reason = wall.reason ? ": " + wall.reason : "";
  return wall.kind === "player-bot"
    ? "youtube refused this session, sign in to confirm you are not a bot" + reason
    : "youtube requires a sign-in for this video" + reason;
}

/* Neither refusal clears on a document load, so an engine-initiated reload is
   wasted and only feeds the velocity the risk engine already scores. */
export function wallSuppressesReload(wall: Wall | null): boolean {
  return !!wall;
}

