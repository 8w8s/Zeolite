const DB_NAME = "zl-route";
const STORE = "keys";
const KEY_ID = "route";
const HIST_ID = "history";

const KEY_HISTORY_LIMIT = 16;

let cachedDb: Promise<IDBDatabase> | null = null;

function openDb(): Promise<IDBDatabase> {
  if (cachedDb) return cachedDb;
  cachedDb = new Promise<IDBDatabase>((resolve, reject) => {
    const req = indexedDB.open(DB_NAME, 1);
    req.onupgradeneeded = () => {
      if (!req.result.objectStoreNames.contains(STORE)) req.result.createObjectStore(STORE);
    };
    req.onsuccess = () => {
      const db = req.result;
      db.onclose = () => { cachedDb = null; };
      db.onversionchange = () => { db.close(); cachedDb = null; };
      resolve(db);
    };
    req.onerror = () => {
      cachedDb = null;
      reject(req.error ?? new Error("zl-route open failed"));
    };
  });
  return cachedDb;
}

function getBytes(db: IDBDatabase, id: string): Promise<unknown> {
  return new Promise((resolve, reject) => {
    const req = db.transaction(STORE).objectStore(STORE).get(id);
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error ?? new Error("zl-route get failed"));
  });
}

async function getBytesRetry(db: IDBDatabase, id: string): Promise<unknown> {
  try {
    return await getBytes(db, id);
  } catch {
    return await getBytes(db, id);
  }
}

export async function loadRouteKey(): Promise<Uint8Array | null> {
  try {
    const db = await openDb();
    const got = await getBytesRetry(db, KEY_ID);
    return got instanceof Uint8Array && got.byteLength === 16 ? got : null;
  } catch {
    return null;
  }
}

export async function loadRouteHistory(): Promise<Uint8Array[] | null> {
  try {
    const db = await openDb();
    const raw = await getBytesRetry(db, HIST_ID);
    if (Array.isArray(raw)) {
      return raw.filter((k): k is Uint8Array => k instanceof Uint8Array && k.byteLength === 16);
    }
    const cur = await getBytesRetry(db, KEY_ID);
    return cur instanceof Uint8Array && cur.byteLength === 16 ? [cur] : [];
  } catch {

    return null;
  }
}

export async function saveRouteKey(bytes: Uint8Array): Promise<void> {
  const db = await openDb();
  await new Promise<void>((resolve, reject) => {
    const tx = db.transaction(STORE, "readwrite");
    const store = tx.objectStore(STORE);
    const getReq = store.get(HIST_ID);
    getReq.onsuccess = () => {
      let hist: Uint8Array[] = [];
      const raw = getReq.result;
      if (Array.isArray(raw)) {
        hist = raw.filter((k): k is Uint8Array => k instanceof Uint8Array && k.byteLength === 16);
      }
      if (bytes instanceof Uint8Array && bytes.byteLength === 16) {
        if (hist[0] !== bytes) hist.unshift(bytes);
        if (hist.length > KEY_HISTORY_LIMIT) hist.length = KEY_HISTORY_LIMIT;
      }
      store.put(hist, HIST_ID);
    };
    store.put(bytes, KEY_ID);
    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(tx.error ?? new Error("zl-route put failed"));
    tx.onabort = () => reject(tx.error ?? new Error("zl-route put aborted")) ;
  });
}
