import { erudaHandler } from "./bootstrap/eruda";
import { pageErrHandler } from "./bootstrap/pageerr";
import { updateNoticeHandler } from "./bootstrap/update";

const w = window as unknown as Record<string, unknown>;
let updH: ((ev: MessageEvent) => void) | null = null;
let erudaH: ((ev: MessageEvent) => void) | null = null;

w.__zlLazyShims = Object.assign((w.__zlLazyShims as Record<string, unknown> | undefined) ?? {}, {
  update: (replay?: unknown[]): void => {
    const h = (updH ??= updateNoticeHandler(w));
    for (const ev of replay ?? []) {
      try {
        h(ev as MessageEvent);
      } catch {
      }
    }
  },
  pageerr: (replay?: unknown[]): void => {
    const h = pageErrHandler();
    const add = (w as unknown as { addEventListener?: (t: string, f: (ev: Event) => void) => void }).addEventListener;
    if (typeof add === "function") {
      add("error", h);
      add("unhandledrejection", h);
    }
    for (const ev of replay ?? []) {
      try {
        h(ev as Event);
      } catch {
      }
    }
  },
  eruda: (replay?: unknown[]): void => {
    const nav = (w as { navigator?: { serviceWorker?: { controller?: unknown } } }).navigator;
    const ns = nav && nav.serviceWorker;
    const ctl = (w as { __zlSwCtl?: unknown }).__zlSwCtl || (ns && ns.controller);
    if (!ctl) return;
    const h = (erudaH ??= erudaHandler(w, ctl));
    for (const ev of replay ?? []) {
      try {
        h(ev as MessageEvent);
      } catch {
      }
    }
  },
});
