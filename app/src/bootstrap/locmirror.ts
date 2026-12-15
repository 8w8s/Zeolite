import { nativeFn, nativeGetter } from "./native";

type AnyRecord = Record<string, any>;

const KEYS = ["href", "origin", "protocol", "host", "hostname", "port", "pathname", "search", "hash"];

const nameOf = (f: unknown, d: string): string => {
  const n = (f as { name?: string } | null)?.name;
  return typeof n === "string" && n !== "" ? n : d;
};

/* Reads answer the virtual URL, setters stay native so routing never moves.
   Kill switch: localStorage zlLoc=off inside the pane. */
export function applyLocMirror(w: AnyRecord): boolean {
  const zl = w.__zl as AnyRecord | undefined;
  const proto = (w.Location as { prototype?: AnyRecord } | undefined)?.prototype;
  if (!zl || !proto) return false;
  try {
    const ls = w.localStorage as Storage | undefined;
    if (ls && ls.getItem("zlLoc") === "off") return false;
  } catch {
  }
  const mine = (t: unknown): boolean => t === w.location;
  let hits = 0;
  for (const k of KEYS) {
    const d = Object.getOwnPropertyDescriptor(proto, k);
    if (!d || typeof d.get !== "function") continue;
    const orig = d.get as (this: unknown) => unknown;
    const g = nativeGetter(k, function (this: unknown) {
      if (!mine(this)) return orig.call(this);
      return String(zl[k]);
    }, nameOf(orig, "get " + k));
    if (!g) continue;
    try {
      Object.defineProperty(proto, k, { configurable: true, enumerable: d.enumerable, get: g, set: d.set });
      hits++;
    } catch {
    }
  }
  for (const m of ["toString", "valueOf"]) {
    const d = Object.getOwnPropertyDescriptor(proto, m);
    if (!d || typeof d.value !== "function") continue;
    const orig = d.value as (this: unknown) => unknown;
    const f = nativeFn(function (this: unknown) {
      if (!mine(this)) return orig.call(this);
      return String(zl.href);
    } as any, m, 0);
    try {
      Object.defineProperty(proto, m, { configurable: true, enumerable: d.enumerable, writable: d.writable, value: f });
      hits++;
    } catch {
    }
  }
  return hits > 0;
}
