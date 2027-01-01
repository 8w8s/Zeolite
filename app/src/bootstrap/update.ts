import { engineSessionStorage } from "./storage";

export function updateNoticeHandler(w: Record<string, unknown>): (ev: MessageEvent) => void {
  let lastSha: string | null = null;
  return (ev: MessageEvent): void => {
    const d = ev.data as { type?: unknown; sha?: unknown; version?: unknown } | null;
    if (!d || d.type !== "zl:engineUpdate" || typeof d.sha !== "string") return;
    if (d.sha === lastSha) return;
    lastSha = d.sha;
    try {
      const ss = engineSessionStorage(w);
      if (ss?.getItem("zlUpd") === d.sha) return;
      ss?.setItem("zlUpd", d.sha);
    } catch {
    }
    const con = w.console as { info?: (m: string) => void } | undefined;
    if (con && typeof con.info === "function") {
      con.info("[zeolite] engine updated (" + d.sha + "); reload the page to pick it up");
    }
    try {
      const de = (w as unknown as { dispatchEvent?: (e: Event) => boolean }).dispatchEvent;
      if (typeof de === "function") {
        de.call(w, new CustomEvent("zl:engineUpdate", { detail: { sha: d.sha, version: d.version } }));
      }
    } catch {
    }
  };
}

import { swOn } from "./siteid";

export function applyUpdateNotice(w: Record<string, unknown>): void {
  swOn(w, "message", updateNoticeHandler(w));
}
