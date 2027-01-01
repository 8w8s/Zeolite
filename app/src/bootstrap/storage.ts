import { nativeFn, nativeGetter, nativeSetter } from "./native";

export interface ScopedStorages {
  scopedLocal?: Storage;
  scopedSession?: Storage;
  realLocal?: Storage;
  realSession?: Storage;
  installed: boolean;
}

export type EngineStore = Pick<Storage, "getItem" | "setItem" | "removeItem">;

type RealmStorage = {
  prefix: string;
  rawSession?: Storage;
  engineSession?: EngineStore;
};

const realmStores = new WeakMap<object, RealmStorage>();
const opaqueRealms = new WeakSet<object>();
const scopedStores = new WeakSet<object>();

function realmStore(w: Record<string, unknown>): RealmStorage {
  let realm = realmStores.get(w);
  if (!realm) {
    realm = { prefix: "" };
    realmStores.set(w, realm);
  }
  return realm;
}

function captureSession(w: Record<string, unknown>, realm: RealmStorage): void {
  if (realm.rawSession) return;
  try {
    const raw = w.sessionStorage;
    if (raw && typeof raw === "object" && !scopedStores.has(raw)) {
      realm.rawSession = raw as Storage;
    }
  } catch {}
}

export function engineSessionStorage(w: Record<string, unknown>): EngineStore | undefined {
  if (opaqueRealms.has(w)) return undefined;
  const realm = realmStore(w);
  if (realm.engineSession) return realm.engineSession;
  captureSession(w, realm);
  const raw = (): Storage | undefined => opaqueRealms.has(w) ? undefined : realm.rawSession;
  const key = (k: string): string => realm.prefix + String(k);
  return (realm.engineSession = {
    getItem(k) {
      const store = raw();
      return store ? store.getItem(key(k)) : null;
    },
    setItem(k, v) {
      const store = raw();
      if (store) store.setItem(key(k), v);
    },
    removeItem(k) {
      const store = raw();
      if (store) store.removeItem(key(k));
    },
  });
}

export function inheritEngineStorage(
  parent: Record<string, unknown>,
  child: Record<string, unknown>,
  opaque = false,
): void {
  if (opaque) {
    opaqueRealms.add(child);
    return;
  }
  const parentRealm = realmStores.get(parent);
  if (parentRealm) realmStore(child).prefix = parentRealm.prefix;
}

export function applyStorage(
  w: Record<string, unknown>,
  P: string,
): ScopedStorages {
  if (opaqueRealms.has(w)) return { installed: false };
  const realm = realmStore(w);
  realm.prefix = P;
  captureSession(w, realm);

function asAccessor(w: Record<string, unknown>, name: string, value: unknown): void {
  Object.defineProperty(w, name, {
    get: nativeGetter(name, () => value) ?? (() => value),
    set: nativeSetter(name, () => {}) ?? (() => {}),
    configurable: true,
    enumerable: true,
  });
}

  const st: ScopedStorages = { installed: true };
  const pre = (n: string) => P + n;

function siteKeys(store: Storage): string[] {
 const ks: string[] = [];
 for (let i = 0; i < store.length; i++) {
 const k = store.key(i);
 if (k && k.startsWith(P)) ks.push(k);
 }
 return ks;
}

const HIDE = new Set([
 "zl:reload-guard",
 "zl:reload-guard-v2",
 "zl:page-reload",
 "zl:navreplace",
 "zl:railfix",
 "zlUpd",
 "__zl-name",
]);
function pageKeys(store: Storage): string[] {
 return siteKeys(store).filter((k) => !HIDE.has(k.slice(P.length)));
}

{
 const SP = (w as { Storage?: { prototype?: object } }).Storage?.prototype;
 for (const name of ["localStorage", "sessionStorage"] as const) {
 const LS = w[name] as Storage | undefined;
 if (!LS) { st.installed = false; continue; }
 let cachedKeys: string[] | null = null;
 let cachedLen = -1;
 const getPageKeys = (): string[] => {
  const len = LS.length;
  if (cachedKeys !== null && len === cachedLen) return cachedKeys;
  cachedKeys = pageKeys(LS);
  cachedLen = len;
  return cachedKeys;
 };
 const invalidateKeys = (): void => {
  cachedKeys = null;
 };
 try {
  const add = (w as { addEventListener?: (t: string, f: () => void) => void }).addEventListener;
  if (typeof add === "function") add.call(w, "storage", invalidateKeys);
 } catch {}
 const base: Record<string, unknown> = SP ? Object.create(SP) : {};
 base.getItem = nativeFn(function getItem(k: string) { const s = String(k); return HIDE.has(s) ? null : LS.getItem(pre(s)); }, "getItem", 1);
 base.setItem = nativeFn(function setItem(k: string, v: string) {
  const s = String(k);
  if (!HIDE.has(s)) {
   LS.setItem(pre(s), v);
   invalidateKeys();
  }
 }, "setItem", 2);
 base.removeItem = nativeFn(function removeItem(k: string) {
  const s = String(k);
  if (!HIDE.has(s)) {
   LS.removeItem(pre(s));
   invalidateKeys();
  }
 }, "removeItem", 1);
 base.clear = nativeFn(function clear() {
  getPageKeys().forEach((k) => LS.removeItem(k));
  invalidateKeys();
 }, "clear", 0);
 base.key = nativeFn(function key(i: number) {
  const k = getPageKeys()[i];
  return k ? k.slice(P.length) : null;
 }, "key", 1);
 Object.defineProperty(base, "length", {
  get: nativeGetter("length", () => getPageKeys().length) ?? (() => getPageKeys().length),
  enumerable: true,
  configurable: true,
 });

 const scoped = new Proxy(base, {
 get: (t, p) =>
  typeof p === "symbol" || p in t
   ? (t as Record<string | symbol, unknown>)[p]
   : HIDE.has(String(p))
    ? undefined
    : LS.getItem(pre(p)) ?? undefined,
 set: (t, p, v) => {
  if (typeof p !== "symbol" && !(p in t)) {
   if (!HIDE.has(String(p))) {
    LS.setItem(pre(p), String(v));
    invalidateKeys();
   }
  } else (t as Record<string | symbol, unknown>)[p] = v;
  return true;
 },
 deleteProperty: (t, p) => {
  if (typeof p !== "symbol" && !(p in t) && !HIDE.has(String(p))) {
   LS.removeItem(pre(p));
   invalidateKeys();
  }
  return true;
 },
 has: (t, p) =>
  typeof p === "symbol" || p in t
   ? p in t
   : !HIDE.has(String(p)) && LS.getItem(pre(p)) !== null,
 ownKeys: () => getPageKeys().map((k) => k.slice(P.length)),
 getOwnPropertyDescriptor: (t, p) =>
  typeof p === "symbol"
   ? Object.getOwnPropertyDescriptor(t, p)
   : HIDE.has(String(p)) || LS.getItem(pre(p)) === null
    ? undefined
    : {
      configurable: true,
      enumerable: true,
      writable: true,
      value: LS.getItem(pre(p)),
     },
 }) as unknown as Storage;
 scopedStores.add(scoped);
 try {
 asAccessor(w, name, scoped);
 } catch {
 st.installed = false;
 continue;
 }
 if (name === "localStorage") {
 st.scopedLocal = scoped;
 st.realLocal = LS;
 } else {
 st.scopedSession = scoped;
 st.realSession = LS;
 }
 }
}

{
 const IDB = w.indexedDB as IDBFactory | undefined;
 if (IDB) {
 const OPEN = IDB.open.bind(IDB);
 const DEL = IDB.deleteDatabase.bind(IDB);
 const IP = (w as { IDBFactory?: { prototype?: object } }).IDBFactory?.prototype;
 const shim: Record<string, unknown> = IP ? Object.create(IP) : {};
 shim.open = nativeFn(function open(n: string, v?: number) { return v === undefined ? OPEN(pre(n)) : OPEN(pre(n), v); }, "open", 1);
 shim.deleteDatabase = nativeFn(function deleteDatabase(n: string) { return DEL(pre(n)); }, "deleteDatabase", 1);
 const DBS = (IDB as unknown as {
   databases?: () => Promise<Array<{ name?: string; version?: number }>>;
 }).databases;
 if (typeof DBS === "function") {
   const call = DBS.bind(IDB);
   shim.databases = nativeFn(async function databases() {
     return (await call())
       .filter((d) => typeof d.name === "string" && d.name.startsWith(P))
       .map((d) => ({ name: (d.name as string).slice(P.length), version: d.version }));
   }, "databases", 0);
 }
 if (typeof IDB.cmp === "function") {
   const CMP = IDB.cmp.bind(IDB);
   shim.cmp = nativeFn(function cmp(a: unknown, b: unknown) { return CMP(a, b); }, "cmp", 2);
 }
 try {
 asAccessor(w, "indexedDB", shim);
 } catch {
 st.installed = false;
 }
 }
}

{
 const CA = w.caches as CacheStorage | undefined;
 if (CA) {
 const OPEN = CA.open.bind(CA);
 const DEL = CA.delete.bind(CA);
 const HAS = CA.has.bind(CA);
 const KEYS = CA.keys.bind(CA);
 const own = (n: string) => n.startsWith(P);
 const CP = (w as { CacheStorage?: { prototype?: object } }).CacheStorage?.prototype;
 const shim: Record<string, unknown> = CP ? Object.create(CP) : {};
 shim.open = nativeFn(function open(n: string) { return OPEN(pre(n)); }, "open", 1);
 shim.delete = nativeFn(function _delete(n: string) { return DEL(pre(n)); }, "delete", 1);
 shim.has = nativeFn(function has(n: string) { return HAS(pre(n)); }, "has", 1);
 shim.keys = nativeFn(function keys() { return KEYS().then((ks) => ks.filter(own).map((n) => n.slice(P.length))); }, "keys", 0);
 shim.match = nativeFn(async function match(rq: Request | string, o?: CacheQueryOptions & { cacheName?: string }) {
 if (o && typeof o.cacheName === "string") {
 const n = pre(o.cacheName);
 if (!(await HAS(n))) return undefined;
 return (await CA.open(n)).match(rq, o);
 }
 for (const n of await KEYS()) {
 if (!own(n)) continue;
 const hit = await (await CA.open(n)).match(rq, o);
 if (hit) return hit;
 }
 return undefined;
 }, "match", 1);
 try {
 asAccessor(w, "caches", shim);
 } catch {
 st.installed = false;
 }
 }
}

return st;
}
