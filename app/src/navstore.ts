export interface NavRec {
  token: string;
  exp: number;
  root?: string;
  origin: string;

  at: number;
}

interface GlobalRec {
  rec: NavRec;
  ambiguous: boolean;
}

interface NavHit {
  rec: NavRec;
  own: boolean;
}

const PRUNE_AFTER_MS = 7 * 24 * 3600 * 1000;

const mem = new Map<string, NavRec | GlobalRec>();
let hydrated = false;

let dbP: Promise<IDBDatabase> | null = null;

function db(): Promise<IDBDatabase> {
  if (dbP) return dbP;
  dbP = new Promise((resolve, reject) => {
    let req: IDBOpenDBRequest;
    try {
      req = indexedDB.open("zl-nav", 1);
    } catch (err) {
      reject(err);
      return;
    }
    req.onupgradeneeded = () => {
      const d = req.result;
      if (!d.objectStoreNames.contains("k")) d.createObjectStore("k");
    };
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => {
      dbP = null;
      reject(req.error ?? new Error("zl-nav open failed"));
    };
  });
  dbP.catch(() => { dbP = null; });
  return dbP;
}

function ckey(clientId: string, u: URL): string {
  return "c:" + clientId + "|" + u.pathname + u.search;
}
function pkey(u: URL): string {
  return "p:" + u.pathname + u.search;
}

function ppkey(u: URL): string {
  return "pp:" + u.pathname;
}

function readRec(v: NavRec | GlobalRec | undefined): NavRec | null {
  if (!v) return null;
  if ("rec" in v) return v.ambiguous ? null : v.rec;
  return v;
}

function readHit(v: NavRec | GlobalRec | undefined, own: boolean): NavHit | null {
  const rec = readRec(v);
  return rec ? { rec, own } : null;
}

async function readStored(d: IDBDatabase, k: string): Promise<NavRec | GlobalRec | undefined> {
  return new Promise((resolve, reject) => {
    const tx = d.transaction("k", "readonly");
    const rq = tx.objectStore("k").get(k);
    rq.onsuccess = () => resolve(rq.result as NavRec | GlobalRec | undefined);
    rq.onerror = () => reject(rq.error ?? new Error("zl-nav get failed"));
  });
}

export function navHitSync(clientId: string, u: URL): NavHit | null {
  const own = readHit(mem.get(ckey(clientId, u)), true);
  if (own) return own;
  return readHit(mem.get(pkey(u)), false);
}

export function navGetSync(clientId: string, u: URL): NavRec | null {
  return navHitSync(clientId, u)?.rec ?? null;
}

/* Root recovery must find the client's own persisted record before it
   considers a shared record already cached in memory. */
export async function navHit(clientId: string, u: URL): Promise<NavHit | null> {
  const ck = ckey(clientId, u);
  const pk = pkey(u);
  const ownMem = readHit(mem.get(ck), true);
  if (ownMem) return ownMem;
  if (hydrated) return readHit(mem.get(pk), false);
  if (typeof indexedDB !== "undefined") {
    try {
      const d = await db();
      const v = await readStored(d, ck);
      if (v) mem.set(ck, v);
      const own = readHit(v, true);
      if (own) return own;
    } catch {
      // Fall through to in-memory global entry on IDB error
    }
  }
  const globalMem = readHit(mem.get(pk), false);
  if (globalMem) return globalMem;
  if (typeof indexedDB === "undefined") return null;
  try {
    const d = await db();
    const v = await readStored(d, pk);
    if (v) mem.set(pk, v);
    return readHit(v, false);
  } catch {
    return null;
  }
}

export function navRootHitAllowed(
  hit: NavHit,
  clientId: string,
  resultingClientId: string,
  replacesClientId: string,
): boolean {
  if (hit.own) return true;
  if (!clientId) return false;
  const root = hit.rec.root;
  return !!root && root !== clientId && root !== resultingClientId && root !== replacesClientId;
}

export async function navGet(clientId: string, u: URL): Promise<NavRec | null> {
  const hit = navGetSync(clientId, u);
  if (hit) return hit;
  if (hydrated || typeof indexedDB === "undefined") return null;
  const ks = [ckey(clientId, u), pkey(u)];
  try {
    const d = await db();
    for (const k of ks) {
      const v = await readStored(d, k);
      if (v) mem.set(k, v);
      const rec = readRec(v);
      if (rec) return rec;
    }
    return null;
  } catch {
    return null;
  }
}

export async function navGetPath(u: URL): Promise<NavRec | null> {
  const k = ppkey(u);
  const hit = readRec(mem.get(k));
  if (hit) return hit;
  if (hydrated || typeof indexedDB === "undefined") return null;
  try {
    const d = await db();
    const v = await new Promise<NavRec | GlobalRec | undefined>((resolve, reject) => {
      const tx = d.transaction("k", "readonly");
      const rq = tx.objectStore("k").get(k);
      rq.onsuccess = () => resolve(rq.result as NavRec | GlobalRec | undefined);
      rq.onerror = () => reject(rq.error ?? new Error("zl-nav get failed"));
    });
    if (v) mem.set(k, v);
    return readRec(v);
  } catch {
    return null;
  }
}

export function navPut(clientId: string, u: URL, rec: NavRec): Promise<void> {
  const ck = ckey(clientId, u);
  const pk = pkey(u);
  mem.set(ck, rec);
  const prev = mem.get(pk);
  let g: GlobalRec;
  if (prev && "rec" in prev) {
    g = { rec: prev.rec, ambiguous: prev.ambiguous || prev.rec.origin !== rec.origin };
    if (!prev.ambiguous && prev.rec.origin === rec.origin) g.rec = rec;
  } else if (prev) {
    g = { rec, ambiguous: prev.origin !== rec.origin };
  } else {
    g = { rec, ambiguous: false };
  }
  mem.set(pk, g);

  const ppk = ppkey(u);
  const ppPrev = mem.get(ppk);
  let ppg: GlobalRec;
  if (ppPrev && "rec" in ppPrev) {
    ppg = { rec: ppPrev.rec, ambiguous: ppPrev.ambiguous || ppPrev.rec.origin !== rec.origin };
    if (!ppPrev.ambiguous && ppPrev.rec.origin === rec.origin) ppg.rec = rec;
  } else if (ppPrev) {
    ppg = { rec, ambiguous: ppPrev.origin !== rec.origin };
  } else {
    ppg = { rec, ambiguous: false };
  }
  mem.set(ppk, ppg);
  if (typeof indexedDB === "undefined") return Promise.resolve();
  return db()
    .then(
      (d) =>
        new Promise<void>((resolve) => {
          const tx = d.transaction("k", "readwrite");
          tx.objectStore("k").put(rec, ck);
          tx.objectStore("k").put(g, pk);
          tx.objectStore("k").put(ppg, ppk);
          tx.oncomplete = () => resolve();
          tx.onerror = () => resolve();
          tx.onabort = () => resolve();
        }),
    )
    .catch(() => {
    });
}

export async function navHydrate(): Promise<void> {
  if (typeof indexedDB === "undefined") return;
  try {
    const d = await db();
    const all = await new Promise<[string, NavRec | GlobalRec][]>((resolve, reject) => {
      const tx = d.transaction("k", "readonly");
      const rq = tx.objectStore("k").openCursor();
      const out: [string, NavRec | GlobalRec][] = [];
      rq.onsuccess = () => {
        const c = rq.result;
        if (!c) { resolve(out); return; }
        out.push([c.key as string, c.value as NavRec | GlobalRec]);
        c.continue();
      };
      rq.onerror = () => reject(rq.error ?? new Error("zl-nav cursor failed"));
    });
    const now = Date.now();
    const stale: string[] = [];
    for (const [k, v] of all) {
      const rec = "rec" in (v as GlobalRec) ? (v as GlobalRec).rec : (v as NavRec);
      if (!rec || typeof rec.token !== "string" || now - (rec.at || 0) > PRUNE_AFTER_MS) {
        stale.push(k);
        continue;
      }
      mem.set(k, v);
    }
    if (stale.length > 0) {
      await new Promise<void>((resolve) => {
        const tx = d.transaction("k", "readwrite");
        for (const k of stale) tx.objectStore("k").delete(k);
        tx.oncomplete = () => resolve();
        tx.onerror = () => resolve();
        tx.onabort = () => resolve();
      });
    }
    hydrated = true;
  } catch {
  }
}

export function navStoreReset(): void {
  mem.clear();
  hydrated = false;
  dbP = null;
}
