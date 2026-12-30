const DB_NAME = "zl-extensions";

const DB_VERSION = 10;
export const STORE_META = "meta";
export const STORE_FILES = "files";
export const STORE_STORAGE = "storage";
export const STORE_COOKIES = "cookies";
export const STORE_DOWNLOADS = "downloads";
export const STORE_PARTIALS = "download-partials";

export const STORE_HANDOFFS = "download-handoffs";

export const STORE_ALARMS = "alarms";
export const STORE_DNR = "dnr-rules";
export const STORE_CSREG = "cs-registrations";

const ALL_STORES = [
  STORE_META,
  STORE_FILES,
  STORE_STORAGE,
  STORE_COOKIES,
  STORE_DOWNLOADS,
  STORE_PARTIALS,
  STORE_HANDOFFS,
  STORE_ALARMS,
  STORE_DNR,
  STORE_CSREG,
];
let dbp: Promise<IDBDatabase> | null = null;

export function openDb(): Promise<IDBDatabase> {
  if (dbp) return dbp;
  dbp = new Promise((resolve, reject) => {
    const req = indexedDB.open(DB_NAME, DB_VERSION);
    req.onupgradeneeded = () => {
      const db = req.result;
      for (const s of ALL_STORES) {
        if (!db.objectStoreNames.contains(s)) db.createObjectStore(s);
      }
    };
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => {

      dbp = null;
      reject(req.error ?? new Error("zeolite: indexeddb open failed"));
    };
  });
  return dbp;
}

export function resetDbForTests(): void {
  dbp = null;
}

function tx(db: IDBDatabase, store: string, mode: IDBTransactionMode): IDBObjectStore {
  return db.transaction(store, mode).objectStore(store);
}

function wrap<T>(req: IDBRequest<T>): Promise<T> {
  return new Promise((resolve, reject) => {
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error ?? new Error("zeolite: indexeddb request failed"));
  });
}

export async function idbGet(db: IDBDatabase, store: string, key: string): Promise<unknown> {
  return wrap(tx(db, store, "readonly").get(key));
}

export async function idbGetAll(db: IDBDatabase, store: string): Promise<unknown[]> {
  return wrap(tx(db, store, "readonly").getAll());
}

export async function idbGetAllKeys(db: IDBDatabase, store: string): Promise<string[]> {
  const req = tx(db, store, "readonly").getAllKeys();
  return (await wrap(req)) as string[];
}

export async function idbPut(db: IDBDatabase, store: string, key: string, value: unknown): Promise<void> {
  await wrap(tx(db, store, "readwrite").put(value, key));
}

export async function idbDelete(db: IDBDatabase, store: string, key: string): Promise<void> {
  await wrap(tx(db, store, "readwrite").delete(key));
}

export async function idbClear(db: IDBDatabase, store: string): Promise<void> {
  await wrap(tx(db, store, "readwrite").clear());
}
