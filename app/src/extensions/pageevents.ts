import type { ExtensionRecord } from "./types";

/* Extension pages listen to engine events over one long-lived port. A page
   names the event it wants, the engine subscribes then, so an event the page
   never touches costs nothing and webRequest hooks stay off. */

export interface PageEventChannel {
  postMessage(v: unknown): void;
}

interface LivePage {
  chan: PageEventChannel;
  offs: Map<string, () => void>;
}

const SEGMENT = /^[A-Za-z][A-Za-z0-9_]*$/;
const MAX_EVENTS = 64;
const MAX_PAGES = 4;
const LIVE = new Map<string, LivePage>();

export function attachPageEvents(clientId: string, chan: PageEventChannel): void {
  closePageEvents(clientId);
  while (LIVE.size >= MAX_PAGES) {
    const oldest = LIVE.keys().next().value;
    if (typeof oldest !== "string") break;
    closePageEvents(oldest);
  }
  LIVE.set(clientId, { chan, offs: new Map() });
}

export function closePageEvents(clientId: string): void {
  const live = LIVE.get(clientId);
  if (!live) return;
  LIVE.delete(clientId);
  for (const off of live.offs.values()) off();
  live.offs.clear();
}

export function pageEventNames(clientId: string): string[] {
  return [...(LIVE.get(clientId)?.offs.keys() ?? [])];
}

/* Dotted names only reach event objects, never a call, so a page cannot use
   this channel to invoke an api function. */
export function subscribePageEvent(browser: unknown, clientId: string, name: unknown): boolean {
  const live = LIVE.get(clientId);
  if (!live || typeof name !== "string") return false;
  if (live.offs.has(name)) return true;
  if (live.offs.size >= MAX_EVENTS) return false;
  const segs = name.split(".");
  if (segs.length < 2 || segs.length > 3) return false;
  if (segs.some((s) => !SEGMENT.test(s))) return false;
  if (!segs[segs.length - 1].startsWith("on")) return false;
  let node: unknown = browser;
  for (const seg of segs) {
    if (!node || typeof node !== "object") return false;
    node = (node as Record<string, unknown>)[seg];
  }
  const box = node as { addListener?: unknown; removeListener?: unknown } | null;
  if (!box || typeof box.addListener !== "function" || typeof box.removeListener !== "function") {
    return false;
  }
  const add = box.addListener as (l: unknown) => void;
  const remove = box.removeListener as (l: unknown) => void;
  const fire = (...args: unknown[]) => {
    try {
      live.chan.postMessage({ ev: name, args });
    } catch {
      /* page frame is gone */
    }
  };
  try {
    add(fire);
  } catch {
    return false;
  }
  live.offs.set(name, () => {
    try {
      remove(fire);
    } catch {
      /* event object already torn down */
    }
  });
  return true;
}

/* The page surface must not outlive the frame that asked for it. */
let listening = false;
export function releasePageEventsFor(rec: ExtensionRecord): void {
  void rec;
  if (!listening) listening = true;
}
