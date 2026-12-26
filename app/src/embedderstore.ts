const DB_NAME = "zl-embedder";
const STORE = "kv";
const ID = "origin";
const ORIGIN_RE = /^https:\/\/[^/]+$/;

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
      reject(req.error ?? new Error("zl-embedder open failed"));
    };
  });
  return cachedDb;
}

function getText(db: IDBDatabase, id: string): Promise<unknown> {
  return new Promise((resolve, reject) => {
    const req = db.transaction(STORE).objectStore(STORE).get(id);
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error ?? new Error("zl-embedder get failed"));
  });
}

function putText(db: IDBDatabase, id: string, value: string): Promise<void> {
  return new Promise((resolve, reject) => {
    const tx = db.transaction(STORE, "readwrite");
    tx.objectStore(STORE).put(value, id);
    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(tx.error ?? new Error("zl-embedder put failed"));
    tx.onabort = () => reject(tx.error ?? new Error("zl-embedder put aborted"));
  });
}

function delText(db: IDBDatabase, id: string): Promise<void> {
  return new Promise((resolve, reject) => {
    const tx = db.transaction(STORE, "readwrite");
    tx.objectStore(STORE).delete(id);
    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(tx.error ?? new Error("zl-embedder delete failed"));
    tx.onabort = () => reject(tx.error ?? new Error("zl-embedder delete aborted"));
  });
}

export async function loadEmbedderOrigin(): Promise<string> {
  try {
    const db = await openDb();
    let got: unknown;
    try {
      got = await getText(db, ID);
    } catch {
      got = await getText(db, ID);
    }
    return typeof got === "string" && ORIGIN_RE.test(got) ? got : "";
  } catch {
    return "";
  }
}

export async function saveEmbedderOrigin(o: string): Promise<void> {
  if (!ORIGIN_RE.test(o)) return;
  try {
    const db = await openDb();
    await putText(db, ID, o);
  } catch {
  }
}

export async function clearEmbedderOrigin(): Promise<void> {
  try {
    const db = await openDb();
    await delText(db, ID);
  } catch {
  }
}
