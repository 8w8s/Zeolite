import { swc } from "./siteid";

interface FacadeRecord {
  name: string;
  value: string;
  path?: string;
  secure?: boolean;
  sameSite?: string;
  expires?: number;
}

interface ChangeEv {
  type: "change";
  changed: Array<{ name: string; value: string }>;
  deleted: Array<{ name: string; value: string }>;
}

type ChangeHandler = (ev: ChangeEv) => void;

export function applyCookieStore(
  site: string,
  _w: Record<string, unknown>,
): Record<string, unknown> | null {
  const ctl = swc();
  if (!ctl || !site) return null;
  let cur = "";
  let seq = 0;
  let onchg: ChangeHandler | null = null;
  const subs = new Set<ChangeHandler>();
  const waiting = new Map<number, (r: { items?: FacadeRecord[]; ok?: boolean; error?: string }) => void>();
  const LOST = { ok: false, error: "cookie store port lost" };
  const TIMEOUT = { ok: false, error: "cookie store request timed out" };
  const REPLY_TIMEOUT_MS = 10_000;
  let armed: ServiceWorker | undefined = ctl;
  let ch = new MessageChannel();
  const fire = (next: string): void => {
    const prev = cur;
    cur = next;
    if ((onchg === null && !subs.size) || prev === next) return;
    const of_ = (s: string): Array<[string, string]> =>
      s
        ? s.split("; ").map((p) => {
            const i = p.indexOf("=");
            return [i < 0 ? p : p.slice(0, i), i < 0 ? "" : p.slice(i + 1)] as [string, string];
          })
        : [];
    const a = of_(prev);
    const b = of_(next);
    const changed: Array<{ name: string; value: string }> = [];
    const deleted: Array<{ name: string; value: string }> = [];
    for (const [n, v] of b) {
      const old = a.find((e) => e[0] === n);
      if (!old || old[1] !== v) changed.push({ name: n, value: v });
    }
    for (const [n, v] of a) {
      if (!b.some((e) => e[0] === n)) deleted.push({ name: n, value: v });
    }
    if (!changed.length && !deleted.length) return;
    const ev: ChangeEv = { type: "change", changed, deleted };
    if (onchg) { try { onchg(ev); } catch {} }
    for (const h of [...subs]) { try { h(ev); } catch {} }
  };
  /* the port dies with the worker, so re-arm before every send */
  const wire = (): void => {
  ch.port1.onmessage = (ev) => {
    const d = ev.data as { cookie?: string; items?: FacadeRecord[]; rid?: number; ok?: boolean; error?: string };
    if (typeof d.cookie === "string") fire(d.cookie);
    if (typeof d.rid === "number") {
      const res = waiting.get(d.rid);
      if (res) {
        waiting.delete(d.rid);
        res(d);
      }
    }
  };
  armed?.postMessage({ type: "zl:docCookie" }, [ch.port2]);
  };
  wire();

  const send = (cs: Record<string, unknown>): Promise<{ ok?: boolean; error?: string; items?: FacadeRecord[] }> =>
    new Promise((res) => {
      const now = swc();
      if (now !== armed) {
        for (const pending of waiting.values()) pending(LOST);
        waiting.clear();
        armed = now;
        try { ch.port1.close(); } catch {}
        if (!armed) {
          res(LOST);
          return;
        }
        ch = new MessageChannel();
        wire();
      }
      const rid = ++seq;
      const timer = setTimeout(() => {
        if (waiting.delete(rid)) res(TIMEOUT);
      }, REPLY_TIMEOUT_MS);
      waiting.set(rid, (r) => {
        clearTimeout(timer);
        res(r);
      });
      try {
        ch.port1.postMessage({ cs: { ...cs, rid } });
      } catch {
        clearTimeout(timer);
        waiting.delete(rid);
        res(LOST);
      }
    });

  const expectOk = (r: { ok?: boolean; error?: string }): void => {
    if (r.ok === false) throw new TypeError(r.error || "rejected");
  };
  const norm = (i: FacadeRecord): FacadeRecord => ({
    name: i.name,
    value: i.value,
    path: i.path,
    secure: i.secure,
    sameSite: i.sameSite,
    expires: i.expires,
  });

  const nameOf = (a: unknown): string | undefined =>
    typeof a === "string" ? a : a && typeof a === "object" && "name" in a ? String((a as { name: unknown }).name) : undefined;
  return {
    async get(name: unknown): Promise<FacadeRecord | null> {
      const r = await send({ op: "getAll" });
      expectOk(r);
      const n = nameOf(name);
      const found = (r.items ?? []).find((i) => i.name === n);
      return found ? norm(found) : null;
    },
    async getAll(name?: unknown): Promise<FacadeRecord[]> {
      const r = await send({ op: "getAll" });
      expectOk(r);
      const n = name === undefined ? undefined : nameOf(name);
      return (r.items ?? []).filter((i) => n === undefined || i.name === n).map(norm);
    },
    async set(a: unknown, b?: unknown): Promise<void> {
      const init =
        typeof a === "string"
          ? b === undefined
            ? { name: a }
            : { name: a, value: String(b) }
          : ((a as Record<string, unknown>) ?? {});
      expectOk(await send({ op: "set", init }));
    },
    async delete(a: unknown): Promise<void> {
      const init = typeof a === "string" ? { name: a } : ((a as Record<string, unknown>) ?? {});
      expectOk(await send({ op: "delete", init }));
    },
    get onchange(): ChangeHandler | null {
      return onchg;
    },
    set onchange(h: ChangeHandler | null) {
      onchg = typeof h === "function" ? h : null;
    },
    addEventListener(t: string, h: ChangeHandler): void {
      if (t === "change" && typeof h === "function") subs.add(h);
    },
    removeEventListener(t: string, h: ChangeHandler): void {
      if (t === "change") subs.delete(h);
    },
  };
}
