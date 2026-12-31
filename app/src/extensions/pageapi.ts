import { MESSENGER, getExtensionContext } from "./context";
import { normalizeExtensionPath } from "./origin";
import type { ExtensionRecord } from "./types";

export function sanitizedPageSenderUrl(extId: string, senderUrl: string | null): string | null {
  if (!senderUrl) return null;
  try {
    const u = new URL(senderUrl);
    const prefix = "/zl-ext/" + extId;
    let rawPath = u.pathname;
    if (rawPath === prefix) rawPath = "/";
    else if (rawPath.startsWith(prefix + "/")) rawPath = rawPath.slice(prefix.length);
    const norm = normalizeExtensionPath(rawPath);
    return norm ? "extension://" + extId + norm : null;
  } catch {
    return null;
  }
}

interface ExtPageCall {
  path?: unknown;
  args?: unknown;
}

function msgOf(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

export function pageCallList(rec: ExtensionRecord): string[] {
  const calls: string[] = ["runtime.getManifest", "runtime.sendMessage"];
  if (rec.permissions.includes("storage")) {
    for (const area of ["local", "sync", "session"]) {
      for (const op of ["get", "set", "remove", "clear", "getBytesInUse", "getKeys"]) {
        calls.push("storage." + area + "." + op);
      }
    }
  }
  if (rec.permissions.includes("cookies")) {
    for (const op of ["get", "getAll", "set", "remove"]) calls.push("cookies." + op);
  }
  for (const op of ["download", "search"]) calls.push("downloads." + op);
  if (rec.permissions.includes("notifications")) {
    for (const op of ["create", "update", "clear", "getAll"]) calls.push("notifications." + op);
  }
  for (const ns of ["contextMenus", "menus"]) {
    for (const op of ["create", "update", "remove", "removeAll"]) calls.push(ns + "." + op);
  }

  /* Popups drive the shell over tabs: query, get, message, create. */
  for (const op of ["query", "get", "sendMessage", "create"]) calls.push("tabs." + op);

  const actionKindOf = rec.action?.kind;
  if (actionKindOf === "page_action") {
    for (const op of ["isShown", "show", "hide", "getTitle", "setTitle", "getPopup", "setPopup", "setIcon"]) {
      calls.push("pageAction." + op);
    }
  } else if (actionKindOf === "browser_action") {
    for (const op of [
      "isEnabled", "enable", "disable", "getTitle", "setTitle", "getBadgeText", "setBadgeText",
      "getBadgeBackgroundColor", "setBadgeBackgroundColor", "getBadgeTextColor", "setBadgeTextColor",
      "getPopup", "setPopup", "setIcon",
    ]) {
      calls.push("browserAction." + op);
    }
  } else if (actionKindOf === "action") {
    for (const op of [
      "isEnabled", "enable", "disable", "getTitle", "setTitle", "getBadgeText", "setBadgeText",
      "getBadgeBackgroundColor", "setBadgeBackgroundColor", "getBadgeTextColor", "setBadgeTextColor",
      "getPopup", "setPopup", "setIcon",
    ]) {
      calls.push("action." + op);
    }
  }
  return calls;
}

export function pageNamespaceList(rec: ExtensionRecord): string[] {
  const ns: string[] = [];
  if (rec.manifestVersion === 2) ns.push("extension");
  if (rec.permissions.includes("webRequest")) ns.push("webRequest");
  return ns;
}

/* Data members a page reads synchronously (lastError, enums, ids): the
   page proxy answers a callable for anything unknown, which turns
   chrome.runtime.lastError into a truthy object and rejects every call
   an extension's own promise shim wraps. Only real values ride along. */
export function pageConstList(api: Record<string, unknown>): Record<string, unknown> {
  const out: Record<string, unknown> = { "runtime.lastError": null, "extension.lastError": null };
  for (const ns of Object.keys(api)) {
    const group = api[ns];
    if (typeof group !== "object" || group === null) continue;
    for (const key of Object.keys(group as Record<string, unknown>)) {
      const v = (group as Record<string, unknown>)[key];
      if (typeof v === "function" || v === undefined) continue;
      if (!isPageData(v, 0)) continue;
      out[ns + "." + key] = v;
    }
  }
  return out;
}

function isPageData(v: unknown, depth: number): boolean {
  if (v === null) return true;
  const t = typeof v;
  if (t === "string") return (v as string).length <= 2048;
  if (t === "number" || t === "boolean") return true;
  if (t !== "object" || depth > 2) return false;
  const obj = v as Record<string, unknown>;
  const keys = Object.keys(obj);
  if (keys.length > 64) return false;
  for (const k of keys) {
    if (!isPageData(obj[k], depth + 1)) return false;
  }
  return true;
}

export async function handleExtPageCall(
  rec: ExtensionRecord,
  senderUrl: string | null,
  call: ExtPageCall,
  senderClientId?: string,
): Promise<{ ok: boolean; response?: unknown; error?: string }> {
  const rawPath = Array.isArray(call.path) ? call.path : null;
  if (!rawPath || rawPath.length === 0 || rawPath.some((s) => typeof s !== "string")) {
    return { ok: false, error: "bad call path" };
  }
  const path = rawPath as string[];
  const args = Array.isArray(call.args) ? call.args : [];
  /* 2026-12-14: pages reach every engine namespace, not a curated few.
     The path is resolved against the live api object below, so a name the
     engine does not implement answers "no such api" and nothing more. */
  for (const seg of path) {
    if (seg.startsWith("on")) {
      return { ok: false, error: "events are not delivered to extension pages" };
    }
    if (seg === "connect") {
      return { ok: false, error: "ports are not supported in extension pages" };
    }
  }
  if (path[0] === "runtime" && path[1] === "sendMessage") {
    try {
      const reply = await MESSENGER.sendMessage(rec.id, {
        extensionId: rec.id,
        id: rec.id,
        context: "extension-page",

        url: sanitizedPageSenderUrl(rec.id, senderUrl),
        origin: "extension://" + rec.id,
      }, args[0]);
      return { ok: true, response: reply };
    } catch (err) {
      return { ok: false, error: msgOf(err) };
    }
  }
  const ctx = await getExtensionContext(rec);
  let node: unknown = ctx.api.browser;
  for (const seg of path) {
    if (typeof node !== "object" || node === null) {
      return { ok: false, error: "no such api: " + path.join(".") };
    }
    node = (node as Record<string, unknown>)[seg];
  }
  if (typeof node !== "function") {
    return { ok: false, error: "no such api: " + path.join(".") };
  }
  try {
    const response = await (node as (...a: unknown[]) => unknown)(...args);
    return { ok: true, response };
  } catch (err) {
    return { ok: false, error: msgOf(err) };
  }
}
