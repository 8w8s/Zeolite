import { decodePath } from "../codec";
import { NativeURL } from "./anchorshim";
import { swc, swOn } from "./siteid";
import { beginVirtualOriginVerification, childProxyByFrame, completeVirtualOriginVerification, hookVerbatimParent, mintChildProxy, onlyStashlessProxy, patchRawChildPm, rchProxyOf, verifiedOriginOf } from "./postmsg";
import { nativeGetter } from "./native";

const frameVOs = new Map<string, string>();
const frameVORoutes = new Map<string, string>();
const FRAME_VO_CAP = 256;

function noteFrameVO(keys: unknown, vo: unknown, voRoute: unknown): void {
  if (!Array.isArray(keys) || typeof vo !== "string" || !vo) return;
  for (const k of keys) {
    if (typeof k !== "string" || !k) continue;
    if (frameVOs.size >= FRAME_VO_CAP && !frameVOs.has(k)) {
      const oldest = frameVOs.keys().next().value;
      if (oldest !== undefined) {
        frameVOs.delete(oldest);
        frameVORoutes.delete(oldest);
      }
    }
    frameVOs.set(k, vo);
    if (typeof voRoute === "string" && voRoute && vo !== "https://challenges.cloudflare.com") frameVORoutes.set(k, voRoute);
  }
}

const VO_WAIT_MS = 2500;

export function requestVirtualOrigin(
  ctl: { postMessage: (msg: unknown, transfer: Transferable[]) => void },
  onDone: (vo: string | null, meta: { timedOut: boolean; retries: number }) => void,
  timeoutMs = VO_WAIT_MS,
): boolean {
  let done = false;
  let retries = 0;
  let timer: ReturnType<typeof setTimeout> | null = null;
  let port: MessagePort | null = null;

  const cleanup = (): void => {
    if (timer !== null) { clearTimeout(timer); timer = null; }
    if (port) {
      port.onmessage = null;
      try { port.close(); } catch {}
      port = null;
    }
  };

  const finish = (vo: string | null, timedOut: boolean): void => {
    if (done) return;
    done = true;
    cleanup();
    onDone(vo, { timedOut, retries });
  };

  const attempt = (): boolean => {
    cleanup();
    // Bounded wait with one bootstrap retry; no polling.
    const ch = new MessageChannel();
    port = ch.port1;
    port.onmessage = (ev) => {
      const vo = (ev.data as { vo?: unknown } | null)?.vo;
      finish(typeof vo === "string" && vo ? vo : null, false);
    };
    timer = setTimeout(() => {
      if (done) return;
      if (retries < 1) {
        retries++;
        if (!attempt()) finish(null, true);
      } else {
        finish(null, true);
      }
    }, timeoutMs);
    try {
      ctl.postMessage({ type: "zl:getVirtualOrigin" }, [ch.port2]);
      return true;
    } catch {
      cleanup();
      return false;
    }
  };

  return attempt();
}

export function applyVirtualOrigin(w: Record<string, unknown>): void {
  const virtual = (w.__ZL as { locationOrigin?: unknown } | undefined)?.locationOrigin === "virtual";
  const verification = virtual ? beginVirtualOriginVerification(w) : undefined;
  if (virtual && !verification) return;
  const failVerification = (): void => {
    if (!verification) return;
    completeVirtualOriginVerification(w, verification, null);
    try { delete w.__zlVO; } catch {}
  };

  const ctl = swc();
  if (!ctl) {
    failVerification();
    return;
  }

  let rawIdentity = false;
  try {
    rawIdentity = (w as { __ZL?: { rawFrame?: string } }).__ZL?.rawFrame === "on";
  } catch {
    rawIdentity = false;
  }
  let real = "";
  try {
    real = (w.location as Location | undefined)?.origin ?? "";
  } catch {
    return;
  }
  if (!real) {
    failVerification();
    return;
  }

  const setVo = (v: string): void => {
    try {
      Object.defineProperty(w, "__zlVO", { value: v, configurable: true });
    } catch {
    }
  };
  try {
    const pn = (w.location as Location | undefined)?.pathname ?? "";
    let seed = "";
    const zl = w.__ZL as { voSeed?: unknown } | undefined;
    if (zl && typeof zl.voSeed === "string" && zl.voSeed) {
      const dec = decodePath(zl.voSeed);
      try { delete zl.voSeed; } catch {}
      if (dec) {
        const u = new NativeURL(dec);
        if (/^https?:$/.test(u.protocol) && u.origin !== real) seed = u.origin;
      }
    }
    if (!seed && pn.startsWith("/j/")) {
      const dec = decodePath(pn);
      if (dec) {
        const u = new NativeURL(dec);
        if (/^https?:$/.test(u.protocol) && u.origin !== real) seed = u.origin;
      }
    } else if (!seed && pn && !pn.startsWith("/j/") && !pn.startsWith("/zl/") && !pn.startsWith("/__zl_nav__/") && !pn.includes("/cdn-cgi/challenge-platform/")) {
      const pvo = (w.parent as Record<string, unknown> | undefined)?.__zlVO;
      if (typeof pvo === "string" && pvo) seed = pvo;
    }
    if (seed) setVo(seed);
  } catch {
  }

  if (!requestVirtualOrigin(ctl, (vo) => {
    if (verification) {
      const verified = completeVirtualOriginVerification(w, verification, vo);
      if (verified === undefined) return;
      if (verified) setVo(verified);
      else { try { delete w.__zlVO; } catch {} }
      return;
    }
    if (typeof vo === "string" && vo) setVo(vo);
    else { try { delete w.__zlVO; } catch {} }
  })) {
    failVerification();
    return;
  }

  try {
    swOn(w, "message", (ev: MessageEvent) => {
      const d = ev.data as { type?: unknown; keys?: unknown; vo?: unknown; voRoute?: unknown } | null;
      if (d && d.type === "zl:frameVO") noteFrameVO(d.keys, d.vo, d.voRoute);
    });
  } catch {

  }

  const def = (o: object, k: string, v: unknown) => { try { Object.defineProperty(o, k, { get: nativeGetter(k, () => v)!, configurable: true }); } catch {} };
  const relabel = (ev: unknown): unknown => {
    const e = ev as { origin?: unknown; source?: unknown };
    if (!e || e.origin !== real) return ev;

    const src = e.source;

    if (src && typeof src === "object" && (src as object) !== (w as object)) {
      const px = rawIdentity ? undefined : childProxyByFrame(w, real, src);
      if (px) {
        def(e, "source", px);
      } else {
        try {
          if (typeof (src as Record<string, unknown>).__zlNativePM !== "function") {
            patchRawChildPm(src as Record<string, unknown>, real);
          }
        } catch {  }
      }
    }

    const verifiedOwn = verifiedOriginOf(w);
    const own = verifiedOwn === undefined ? (w as Record<string, unknown>).__zlVO : verifiedOwn || undefined;
    let svo: unknown;
    let href: string | undefined;
    let verbatim = false;
    if (src && typeof src === "object" && (src as object) !== (w as object)) {
      try {
        const verifiedSender = verifiedOriginOf(src as Record<string, unknown>);
        svo = verifiedSender === undefined
          ? (src as Record<string, unknown>).__zlVO
          : verifiedSender || undefined;
      } catch {
        svo = undefined;
      }
      try {
        href = ((src as { location?: Location }).location as Location | undefined)?.href;
      } catch {
        href = undefined;
      }
      if ((typeof svo !== "string" || !svo) && href) {
        svo = frameVOs.get(href) ?? frameVOs.get(href.split("#")[0]);
        if ((typeof svo !== "string" || !svo) && href.includes("/cdn-cgi/challenge-platform/")) {
          svo = "https://challenges.cloudflare.com";
        }
        let bootstrapped = false;
        try {
          bootstrapped = "__zl" in (src as Record<string, unknown>) || "__ZL" in (src as Record<string, unknown>);
        } catch {
        }
        if (!bootstrapped) verbatim = true;
      }
    } else if (src && (src as object) === (w as object)) {
      const wLen = Number((w as { length?: unknown }).length) || 0;
      if (wLen > 0 || frameVOs.size > 0) {
      let matched: unknown;
      let matchedHref: string | undefined;
      let matchedVo: string | undefined;
      let multiSameVo = false;
      try {
        for (let i = 0; i < wLen; i++) {
          let cw: unknown;
          try { cw = w[i]; } catch { continue; }
          if (!cw || typeof cw !== "object" || cw === w) continue;
          let bootstrapped = false;
          try { bootstrapped = "__zl" in (cw as Record<string, unknown>) || "__ZL" in (cw as Record<string, unknown>); } catch {}
          if (bootstrapped) continue;
          if (!rawIdentity) hookVerbatimParent(w as Record<string, any>, cw as Record<string, any>, real);
          let chref = "";
          try { chref = String((cw as { location?: { href?: unknown } }).location?.href ?? ""); } catch { continue; }
          if (!chref) continue;
          let cvo = frameVOs.get(chref) ?? frameVOs.get(chref.split("#")[0]);
          if ((typeof cvo !== "string" || !cvo) && chref.includes("/cdn-cgi/challenge-platform/")) {
            cvo = "https://challenges.cloudflare.com";
          }
          if (typeof cvo === "string" && cvo && cvo !== own) {
            if (matchedVo) {
              if (cvo === matchedVo) {
                multiSameVo = true;
                matched = undefined;
                continue;
              }
              matched = undefined; matchedHref = undefined; matchedVo = undefined; multiSameVo = false; break;
            }
            matched = cw;
            matchedHref = chref;
            matchedVo = cvo;
          }
        }
      } catch {}

      if (matchedVo) {
        svo = matchedVo;
        href = matchedHref;
        verbatim = true;
        if (!rawIdentity && matched && !multiSameVo) {
          const spx = mintChildProxy(real, matched, w as Record<string, unknown>) ?? onlyStashlessProxy(real);
          if (spx) def(e, "source", spx);
        }
      } else {
        let cand: string | null = null;
        let n = 0;
        for (const v of new Set(frameVOs.values())) {
          if (v !== own) {
            cand = v;
            n++;
          }
        }
        if (n === 1) {
          svo = cand;
          verbatim = true;
          for (const [k, v] of frameVOs) {
            if (v === cand) {
              href = k;
              break;
            }
          }

          if (!rawIdentity) {
            const spx = onlyStashlessProxy(real);
            if (spx) {
              def(e, "source", spx);
            }
          }
        }
      }
      }
    }
    if (
      (typeof svo !== "string" || !svo || svo === own) &&
      (e as { data?: { source?: unknown } }).data?.source === "cloudflare-challenge"
    ) {
      svo = "https://challenges.cloudflare.com";
      verbatim = true;
    }
    if (!rawIdentity && svo === "https://challenges.cloudflare.com") {
      const d = (e as { data?: Record<string, unknown> }).data;
      if (d && typeof d === "object") {
        let found: unknown;
        if (typeof d.widgetId === "string" && d.widgetId) {
          found = rchProxyOf(d.widgetId);
        }
        const vals: string[] = [];
        for (const v of Object.values(d)) {
          if (typeof v === "string" && v.length >= 4 && v.length <= 128) {
            vals.push(v);
            if (!found && v.length <= 64) found = rchProxyOf(v);
          }
        }
        if (found) {
          def(e, "source", found);
        } else if (src === w && vals.length) {
          try {
            const len = Number((w as { length?: unknown }).length) || 0;
            outer: for (let i = 0; i < len; i++) {
              let cw: unknown;
              try { cw = w[i]; } catch { continue; }
              if (!cw || typeof cw !== "object" || cw === w) continue;
              let chref = "";
              try { chref = String((cw as { location?: { href?: unknown } }).location?.href ?? ""); } catch { continue; }
              const m = chref.match(/\/rch\/([^/?#]+)\//);
              if (!m) continue;
              const rch = m[1];
              for (const val of vals) {
                if (val.includes(rch)) {
                  const spx = mintChildProxy(real, cw, w as Record<string, unknown>);
                  if (spx) def(e, "source", spx);
                  break outer;
                }
              }
            }
          } catch {}
        }
      }
    }
    if (typeof svo === "string" && svo && svo !== own) {

      const label = (verbatim && href && frameVORoutes.get(href)) || svo;
      def(e, "origin", label);
    } else if (
      typeof own === "string" &&
      own &&
      (w.__ZL as { locationOrigin?: unknown } | undefined)?.locationOrigin === "virtual" &&
      (src === w || svo === own)
    ) {
      def(e, "origin", own);
    }

    return ev;
  };

  const nativeAdd = (w.addEventListener as (...a: unknown[]) => unknown).bind(w);
  const nativeRemove = (w.removeEventListener as (...a: unknown[]) => unknown).bind(w);

  const fwd = new WeakMap<object, Map<boolean, (this: unknown, ev: unknown) => unknown>>();
  const capOf = (o: unknown): boolean =>
    !!o && (typeof o === "object" ? !!(o as { capture?: unknown }).capture : true);

  const isListener = (l: unknown): l is object =>
    typeof l === "function" ||
    (!!l && typeof (l as { handleEvent?: unknown }).handleEvent === "function");
  const addWrap = function (...a: unknown[]): unknown {
    if (a[0] === "message" && isListener(a[1])) {
      const orig = a[1] as object;
      const cap = capOf(a[2]);
      let byCap = fwd.get(orig);
      if (!byCap) {
        byCap = new Map();
        fwd.set(orig, byCap);
      }
      let f = byCap.get(cap);
      if (!f) {
        f = function (this: unknown, ev: unknown) {
          const r = relabel(ev);
          if (typeof orig === "function") (orig as (e: unknown) => unknown).call(this, r);
          else (orig as { handleEvent: (e: unknown) => unknown }).handleEvent(r);
        };
        byCap.set(cap, f);
      }
      return nativeAdd(a[0], f, a[2]);
    }
    return nativeAdd(...a);
  };
  const remWrap = function (...a: unknown[]): unknown {
    const f =
      a[0] === "message" && isListener(a[1])
        ? fwd.get(a[1] as object)?.get(capOf(a[2]))
        : undefined;
    return nativeRemove(a[0], f ?? a[1], a[2]);
  };

  const installListenerShim = (name: string, fn: (...a: unknown[]) => unknown, len: number): void => {
    const shim = fn.bind(w);
    try {
      Object.defineProperties(shim, { name: { value: name }, length: { value: len } });
    } catch {
    }
    const proto = Object.getPrototypeOf(w) as object | null;
    // chaining matters: an earlier shim may own the property outright, and a
    // prototype install would never be reached from the instance.
    const own = Object.prototype.hasOwnProperty.call(w, name);
    const target: object = !own && proto && w === (w as { window?: unknown }).window ? proto : w;
    try {
      Object.defineProperty(target, name, { value: shim, configurable: true });
    } catch {
      try {
        Object.defineProperty(w, name, { value: shim, configurable: true });
      } catch {
      }
    }
  };
  installListenerShim("addEventListener", addWrap, 2);
  installListenerShim("removeEventListener", remWrap, 2);

  let onmsg: ((ev: unknown) => unknown) | null = null;
  let dispatchOn = false;
  const dispatch = function (ev: unknown): unknown {
    if (!onmsg) return undefined;
    return (onmsg as (e: unknown) => unknown).call(w, relabel(ev));
  };
  const armDispatch = (): void => {
    if (dispatchOn) return;
    dispatchOn = true;
    try {
      // a handler only runs from a registered listener, so give onmessage one
      nativeAdd("message", dispatch, false);
    } catch {
      dispatchOn = false;
    }
  };
  try {
    Object.defineProperty(w, "onmessage", {
      configurable: true,
      enumerable: true,
      get: () => onmsg,
      set: (fn: unknown) => {
        onmsg = typeof fn === "function" ? (fn as (e: unknown) => unknown) : null;
        if (onmsg) armDispatch();
      },
    });
  } catch {
  }
}
