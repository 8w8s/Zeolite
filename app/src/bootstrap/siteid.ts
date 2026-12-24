import { NativeURL } from "./anchorshim";
import { nativeFn, nativeGetter } from "./native";

export function fnv1a(s: string): string {
  let h = 0x811c9dc5;
  for (let i = 0; i < s.length; i++) {
    h ^= s.charCodeAt(i);

    h = Math.imul(h, 0x01000193) >>> 0;
  }
  return h.toString(36);
}

export function pageOrigin(dest: string): string {
  try {
    return new NativeURL(dest).origin;
  } catch {
    return "";
  }
}

export function swc(): ServiceWorker | undefined {

  const held = (globalThis as unknown as { __zlSwCtl?: ServiceWorker }).__zlSwCtl;
  if (held) return held;
  const sw = (navigator as { serviceWorker?: { controller?: ServiceWorker } })
    .serviceWorker;
  return sw && sw.controller;
}

export function swOn(
  w: Record<string, unknown>,
  type: string,
  fn: (ev: any) => void,
): void {
  const raw = (w as { __zlSwAdd?: (t: string, f: (ev: any) => void) => void }).__zlSwAdd;
  if (typeof raw === "function") {
    raw(type, fn);
    return;
  }
  const sw = (
    (w.navigator ?? (typeof navigator !== "undefined" ? navigator : undefined)) as
      | { serviceWorker?: { addEventListener?: (t: string, f: (ev: any) => void) => void } }
      | undefined
  )?.serviceWorker;
  sw?.addEventListener?.(type, fn);
}

export function inertServiceWorker(w: Record<string, unknown>): void {
  const sw = (w.navigator as { serviceWorker?: ServiceWorkerContainer } | undefined)?.serviceWorker;
  const hold = (ctl: ServiceWorker | null | undefined): void => {
    if (ctl) try { Object.defineProperty(w, "__zlSwCtl", { value: ctl, configurable: true, enumerable: false }); } catch {}
  };
  if (sw) {
    hold(sw.controller);
    if (typeof sw.addEventListener === "function") {
      try { Object.defineProperty(w, "__zlSwAdd", { value: sw.addEventListener.bind(sw), configurable: true, enumerable: false }); } catch {}
    }
    try { sw.addEventListener("controllerchange", () => hold(sw.controller)); } catch {}
  }
  const NP = (w as { Navigator?: { prototype?: Record<string, unknown> } }).Navigator?.prototype;
  if (!NP || !("serviceWorker" in NP)) return;
  const SWC = (w as { ServiceWorkerContainer?: { prototype?: object } }).ServiceWorkerContainer?.prototype;
  const inert: Record<string, unknown> = SWC ? Object.create(SWC) : {};
  const never = new Promise<never>(() => {});
  const ro = (k: string, v: unknown) => {
    let d = SWC ? Object.getOwnPropertyDescriptor(SWC, k) : undefined;
    for (let p = SWC ? Object.getPrototypeOf(SWC) : null; !d && p; p = Object.getPrototypeOf(p)) {
      d = Object.getOwnPropertyDescriptor(p, k);
    }
    if (SWC && d && d.configurable) {
      /* Real navigator.serviceWorker has no own keys and sits directly on the
         prototype, so the inert answers are served from the prototype itself
         and only for this one instance. */
      try {
        if (typeof d.get === "function") {
          const og = d.get;
          const g = function (this: unknown): unknown { return this === inert ? v : og.call(this); };
          Object.defineProperty(SWC, k, { ...d, get: nativeGetter(k, g) ?? g });
        } else if (typeof d.value === "function") {
          const ov = d.value as (...a: unknown[]) => unknown;
          const f = function (this: unknown, ...a: unknown[]): unknown {
            return this === inert ? (v as (...b: unknown[]) => unknown)(...a) : ov.apply(this, a);
          };
          Object.defineProperty(SWC, k, { ...d, value: nativeFn(f, k, ov.length) });
        }
        return;
      } catch {
      }
    }
    try { Object.defineProperty(inert, k, { value: v, configurable: true, enumerable: true }); } catch {}
  };
  ro("controller", null);
  ro("ready", never);
  ro("oncontrollerchange", null);
  ro("onmessage", null);
  ro("onmessageerror", null);
  ro("register", nativeFn(() => Promise.reject(new DOMException("ServiceWorker registration is not supported", "SecurityError")), "register", 1));
  ro("getRegistration", nativeFn(() => Promise.resolve(undefined), "getRegistration", 0));
  ro("getRegistrations", nativeFn(() => Promise.resolve([]), "getRegistrations", 0));
  ro("addEventListener", nativeFn(() => {}, "addEventListener", 2));
  ro("removeEventListener", nativeFn(() => {}, "removeEventListener", 2));
  ro("dispatchEvent", nativeFn(() => false, "dispatchEvent", 1));
  ro("startMessages", nativeFn(() => {}, "startMessages", 0));
  try {
    Object.defineProperty(NP, "serviceWorker", { configurable: true, enumerable: true, get() { return inert; } });
  } catch {
    delete NP.serviceWorker;
  }
}

export function hideInitMark(w: object): void {
  const m = (w as { __ZL?: unknown }).__ZL;
  if (!m || typeof m !== "object") return;
  try {
    Object.defineProperty(w, "__ZL", { value: m, writable: true, configurable: true, enumerable: false });
  } catch {
  }
}
