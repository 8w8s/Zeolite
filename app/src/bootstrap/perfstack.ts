import { b64uDecodeText, decodePath, engineOwnedPath } from "../codec";
import { anchorVirtual } from "./anchorshim";
import { lookupMinted } from "./mint";
import { evalBridge, markNative, nativeGetter } from "./native";

type Relabel = (u: string) => string | null;

function makeRelabel(w: Record<string, unknown>): {
  entry: Relabel;
  frame: (u: string) => string;
  navHref: () => string;
  text: (s: string) => string;
  stack: (s: string) => string;
} {
  // Keep the install-time bridge after bootstrap-eval removes the window property.
  const br = evalBridge(w);
  const engineOrigin = (): string => {
    try {
      const lo = w.location as Location | undefined;
      return lo && typeof lo.origin === "string" ? lo.origin : "";
    } catch {
      return "";
    }
  };
  const virtualOrigin = (): string | null => {
    const m = w.__zlVO;
    return typeof m === "string" && m !== "" ? m : null;
  };
  const swap = (rest: string): string => {
    const vo = virtualOrigin();
    return vo !== null ? vo + rest : engineOrigin() + rest;
  };
  const NAVP_MARK = "/__zl_prel__/";
  const navTarget = (u: string): string | null => {
    const at = u.indexOf(NAVP_MARK);
    if (at < 0) return null;
    let target: string;
    try {
      target = decodeURIComponent(u.slice(at + NAVP_MARK.length));
    } catch {
      return null;
    }
    return target.startsWith("/") ? target : null;
  };
  const navResolved = (u: string): string => {
    const target = navTarget(u);
    return target === null ? u : swap(target);
  };
  const core = (u: string): string | null => {
    if (typeof u !== "string" || u === "") return u;
    const eo = engineOrigin();
    if (eo === "" || !u.startsWith(eo)) return u;
    const rest = u.slice(eo.length);
    if (rest !== "" && !rest.startsWith("/") && !rest.startsWith("?") && !rest.startsWith("#")) return u;
    if (rest.startsWith("/")) {
      if (rest.startsWith("/__zl_nav__/")) {
        const navDec = b64uDecodeText(rest.slice(12).split(/[?#]/)[0]);
        if (navDec && /^https?:\/\//.test(navDec)) return navResolved(navDec);
      }
      try {
        const decoded = decodePath(rest);
        if (decoded) return navResolved(decoded);
      } catch {

      }

      const minted = (br?.lookupMinted ?? lookupMinted)(rest) ?? (br?.anchorVirtual ?? anchorVirtual)(u) ?? (br?.anchorVirtual ?? anchorVirtual)(rest);
      if (minted) return navResolved(minted);

      if (engineOwnedPath(rest)) return null;
    }
    return navResolved(swap(rest));
  };
  const text = (s: string): string => {
    const eo = engineOrigin();
    const vo = virtualOrigin();
    if (eo === "" || vo === null || s.indexOf(eo) < 0) return s;
    return s.split(eo).join(vo);
  };
  const stripKeyed = (rest: string): string => {
    const km = /^\/(?:zl|j)\/[A-Za-z0-9_-]{16,}(\/.*)?$/.exec(rest);
    return km ? km[1] || "/" : rest;
  };
  const frameOf = (u: string): string | null => core(u);

  const stackText = (rendered: string): string => {
    const eo = engineOrigin();
    if (eo === "" || rendered.indexOf(eo) < 0) return rendered;
    const out: string[] = [];
    for (const line of rendered.split("\n")) {
      let at = line.indexOf(eo);
      if (at < 0) {
        out.push(line);
        continue;
      }
      let rebuilt = "";
      let cursor = 0;
      let drop = false;
      while (at >= 0) {
        let end = at;
        while (end < line.length && !/\s/.test(line[end])) end++;
        let token = line.slice(at, end);
        let suffix = "";
        const sm = /[),]+$/.exec(token);
        if (sm) {
          suffix = sm[0];
          token = token.slice(0, -suffix.length);
        }
        let pos = "";
        const pm = /(:\d+){1,2}$/.exec(token);
        if (pm) {
          pos = pm[0];
          token = token.slice(0, token.length - pos.length);
        }
        const mapped = frameOf(token);
        if (mapped === null) {
          if (suffix.endsWith("),")) {
            const evalPrefix = /eval at [^\n(]*\($/.exec(line.slice(cursor, at));
            if (evalPrefix) {
              rebuilt += line.slice(cursor, at - evalPrefix[0].length);
              cursor = end;
              while (cursor < line.length && line[cursor] === " ") cursor++;
              at = line.indexOf(eo, cursor);
              continue;
            }
          }
          drop = true;
          break;
        }
        rebuilt += line.slice(cursor, at) + mapped + pos + suffix;
        cursor = end;
        at = line.indexOf(eo, cursor);
      }
      if (!drop) out.push(rebuilt + line.slice(cursor));
    }
    return out.join("\n");
  };
  const navHref = (): string => {
    try {
      const z = w.__zl as { href?: unknown } | undefined;
      if (z && typeof z.href === "string" && z.href !== "") return z.href;
    } catch {
    }
    return swap("/");
  };
  return {
    entry: core,
    frame: (u: string): string => core(u) ?? swap(stripKeyed(u.slice(engineOrigin().length))),
    navHref,
    text,
    stack: stackText,
  };
}

function relabelEntry(e: unknown, relabel: Relabel, navHref: () => string): unknown {
  if (!e || typeof e !== "object") return e;
  const name = (e as { name?: unknown }).name;
  if (typeof name !== "string") return e;
  let r = relabel(name);
  if (r === null) {
    if ((e as { entryType?: unknown }).entryType === "navigation") r = navHref();
    else return null;
  }
  if (r === name) return e;
  return new Proxy(e as object, {
    get(t, p) {
      if (p === "name") return r;
      if (p === "toJSON") {
        const fn = Reflect.get(t, "toJSON", t);
        if (typeof fn !== "function") return fn;
        return () => {
          const obj = Reflect.apply(fn as () => unknown, t, []);
          return obj && typeof obj === "object"
            ? { ...(obj as Record<string, unknown>), name: r }
            : obj;
        };
      }
      const v = Reflect.get(t, p, t);
      return typeof v === "function" ? (v as (...a: unknown[]) => unknown).bind(t) : v;
    },
  });
}

function relabelList(list: unknown, relabel: Relabel, navHref: () => string): unknown {
  if (!list || typeof list !== "object") return list;
  const natGet = (list as { getEntries?: unknown }).getEntries;
  if (typeof natGet !== "function") return list;
  const natByType = (list as { getEntriesByType?: unknown }).getEntriesByType;
  const mapEntries = (raw: unknown): unknown =>
    Array.isArray(raw)
      ? raw.map((e) => relabelEntry(e, relabel, navHref)).filter((e) => e !== null)
      : raw;
  return new Proxy(list as object, {
    get(t, p) {
      if (p === "getEntries") {
        return () => mapEntries(Reflect.apply(natGet as (...a: unknown[]) => unknown, t, []));
      }
      if (p === "getEntriesByType" && typeof natByType === "function") {
        return (type: unknown) =>
          mapEntries(Reflect.apply(natByType as (...a: unknown[]) => unknown, t, [type]));
      }
      if (p === "getEntriesByName") {
        return (name: unknown, type?: unknown) => {
          const raw =
            type !== undefined && typeof natByType === "function"
              ? Reflect.apply(natByType as (...a: unknown[]) => unknown, t, [type])
              : Reflect.apply(natGet as (...a: unknown[]) => unknown, t, []);
          const mapped = mapEntries(raw);
          if (!Array.isArray(mapped)) return mapped;
          const want = String(name);
          return mapped.filter((e) => (e as { name?: unknown }).name === want);
        };
      }
      const v = Reflect.get(t, p, t);
      return typeof v === "function" ? (v as (...a: unknown[]) => unknown).bind(t) : v;
    },
  });
}

type CallSiteLike = { getFileName(): unknown; toString(): string };

function defaultStack(err: Error, sites: CallSiteLike[]): string {
  const head = err && err.message ? `${err.name}: ${err.message}` : String(err?.name ?? "Error");
  let s = head;
  for (const cs of sites) s += "\n    at " + cs.toString();
  return s;
}

export function applyPerfStackShim(w: Record<string, unknown>): void {
  if (w.__zlPerfStack) return;
  try {
    Object.defineProperty(w, "__zlPerfStack", { value: true, configurable: true });
  } catch {
    return;
  }
  const { entry: relabel, frame, navHref, text: scrubText, stack: scrubStack } = makeRelabel(w);

  const perf = w.performance as Record<string, unknown> | undefined;
  const perfProto = (w.Performance as { prototype?: Record<string, unknown> } | undefined)?.prototype;
  const patchPerf = (target: Record<string, unknown>): void => {
    const natGetEntries = target.getEntries;
    const natGetEntriesByType = target.getEntriesByType;
    const natGetEntriesByName = target.getEntriesByName;
    for (const [m, nat] of [
      ["getEntries", natGetEntries],
      ["getEntriesByType", natGetEntriesByType],
    ] as const) {
      if (typeof nat !== "function") continue;
      try {
        Object.defineProperty(target, m, {
          value: (evalBridge(w)?.markNative ?? markNative)(function (this: unknown, ...args: unknown[]) {
            const out = Reflect.apply(nat as (...a: unknown[]) => unknown, this, args);
            return Array.isArray(out)
              ? out.map((e) => relabelEntry(e, relabel, navHref)).filter((e) => e !== null)
              : out;
          }, m),
          writable: true,
          configurable: true,
        });
      } catch {}
    }
    if (typeof natGetEntriesByName === "function") {
      try {
        Object.defineProperty(target, "getEntriesByName", {
          value: (evalBridge(w)?.markNative ?? markNative)(function (this: unknown, name: unknown, type?: unknown) {
            const raw =
              type !== undefined && typeof natGetEntriesByType === "function"
                ? Reflect.apply(natGetEntriesByType as (...a: unknown[]) => unknown, this, [type])
                : typeof natGetEntries === "function"
                  ? Reflect.apply(natGetEntries as (...a: unknown[]) => unknown, this, [])
                  : Reflect.apply(natGetEntriesByName as (...a: unknown[]) => unknown, this, [name, type]);
            if (!Array.isArray(raw)) return raw;
            const want = String(name);
            return raw
              .map((e) => relabelEntry(e, relabel, navHref))
              .filter((e) => e !== null && (e as { name?: unknown }).name === want);
          }, "getEntriesByName"),
          writable: true,
          configurable: true,
        });
      } catch {}
    }
  };
  if (perfProto && typeof perfProto.getEntries === "function") patchPerf(perfProto);
  if (perf && perf !== perfProto && (!perfProto || Object.hasOwn(perf, "getEntries") || Object.hasOwn(perf, "getEntriesByType") || Object.hasOwn(perf, "getEntriesByName"))) patchPerf(perf);

  const PO = w.PerformanceObserver;
  if (typeof PO === "function") {
    const wrapCb = (cb: unknown): unknown => {
      if (typeof cb !== "function") return cb;
      return function (this: unknown, list: unknown, obs: unknown) {
        return (cb as (...a: unknown[]) => unknown).call(this, relabelList(list, relabel, navHref), obs);
      };
    };
    const wrapped = (evalBridge(w)?.markNative ?? markNative)(new Proxy(PO as (...a: unknown[]) => unknown, {
      construct(t, args) {
        args[0] = wrapCb(args[0]);
        return Reflect.construct(t, args);
      },
      apply(t, thisArg, args) {
        args[0] = wrapCb(args[0]);
        return Reflect.apply(t, thisArg, args);
      },
    }), "PerformanceObserver");
    try {
      Object.defineProperty(w, "PerformanceObserver", {
        value: wrapped,
        writable: true,
        configurable: true,
      });
    } catch {
    }
  }

  const E = w.Error as (ErrorConstructor & { prepareStackTrace?: unknown }) | undefined;
  if (E) {
    try {
      const natPrep = E.prepareStackTrace as
        | ((err: Error, sites: CallSiteLike[]) => string)
        | undefined;
      const stackDesc = E.prototype ? Object.getOwnPropertyDescriptor(E.prototype, "stack") : undefined;
      if (natPrep === undefined && stackDesc && typeof stackDesc.get === "function") {
        const natGet = stackDesc.get;
        const impl = function (this: unknown): unknown {
          const raw = Reflect.apply(natGet, this, []);
          return typeof raw === "string" ? scrubText(scrubStack(raw)) : raw;
        };
        const ng = (evalBridge(w)?.nativeGetter ?? nativeGetter)("stack", impl) ?? impl;
        Object.defineProperty(E.prototype, "stack", {
          configurable: stackDesc.configurable ?? true,
          enumerable: stackDesc.enumerable ?? false,
          get: ng,
          set: stackDesc.set,
        });
      } else {
      E.prepareStackTrace = (evalBridge(w)?.markNative ?? markNative)((err: Error, sites: CallSiteLike[]): string => {
        let changed = false;
        const mapped = sites.map((cs) => {
          let f: unknown;
          try {
            f = cs.getFileName();
          } catch {
            return cs;
          }
          const r = typeof f === "string" ? frame(f) : f;
          if (r === null || r === f) return cs;
          changed = true;
          return new Proxy(cs, {
            get(t, p) {
              if (p === "getFileName") return () => r;
              const v = Reflect.get(t, p, t);
              return typeof v === "function"
                ? (v as (...a: unknown[]) => unknown).bind(t)
                : v;
            },
          }) as CallSiteLike;
        });
        const frames = changed ? mapped : sites;
        // native formatting reads CallSite internals, so frames are
        // relabelled after rendering, not through the proxies.
        const rendered =
          typeof natPrep === "function" ? natPrep(err, frames) : defaultStack(err, frames);
        return scrubText(scrubStack(rendered));
      }, "prepareStackTrace");
      }
    } catch {
    }
  }
}
