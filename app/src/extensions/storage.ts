import type { ExtensionId } from "./types";
import { idbDelete, idbGet, idbGetAllKeys, idbPut, openDb, STORE_STORAGE } from "./idb";

type StorageAreaName = "local" | "sync" | "session";
export type StorageValue = null | boolean | number | string | StorageValue[] | { [k: string]: StorageValue };
type StorageChange = { oldValue: StorageValue | undefined; newValue: StorageValue | undefined };
type ChangeListener = (changes: Record<string, StorageChange>, area: string) => void;

export const SYNC_QUOTA_BYTES = 102400;
export const SYNC_QUOTA_BYTES_PER_ITEM = 8192;
export const SYNC_MAX_ITEMS = 512;
export const SYNC_MAX_WRITE_OPERATIONS_PER_HOUR = 1800;
export const SYNC_MAX_WRITE_OPERATIONS_PER_MINUTE = 120;

const DEFAULT_QUOTA = { local: 5 * 1024 * 1024, sync: SYNC_QUOTA_BYTES, session: 1 * 1024 * 1024 };

type SessionAccessLevel =
  | "TRUSTED_CONTEXTS_ONLY"
  | "TRUSTED_AND_UNTRUSTED_CONTEXTS";
const sessionAccess = new Map<ExtensionId, SessionAccessLevel>();

function sessionAccessLevelOf(id: ExtensionId): SessionAccessLevel {
  return sessionAccess.get(id) ?? "TRUSTED_CONTEXTS_ONLY";
}

export function setSessionAccessLevel(id: ExtensionId, arg: unknown): void {
  if (typeof arg !== "string" && (typeof arg !== "object" || arg === null)) {
    throw new TypeError(
      "zeolite: storage.session.setAccessLevel: argument must be string | object",
    );
  }
  const level =
    arg === "TRUSTED_CONTEXTS_ONLY" || arg === "TRUSTED_AND_UNTRUSTED_CONTEXTS"
      ? arg
      : arg !== null && typeof arg === "object" &&
          ((arg as { accessLevel?: unknown }).accessLevel === "TRUSTED_CONTEXTS_ONLY" ||
            (arg as { accessLevel?: unknown }).accessLevel === "TRUSTED_AND_UNTRUSTED_CONTEXTS")
        ? (arg as { accessLevel: SessionAccessLevel }).accessLevel
        : null;
  if (level === null) {
    throw new Error(
      "zeolite: storage.session.setAccessLevel: access level must be 'TRUSTED_CONTEXTS_ONLY' or 'TRUSTED_AND_UNTRUSTED_CONTEXTS'",
    );
  }
  sessionAccess.set(id, level);
}

export function dropSessionAccess(id: ExtensionId): void {
  sessionAccess.delete(id);
}

export function contentScriptMayUseSession(id: ExtensionId): boolean {
  return sessionAccessLevelOf(id) === "TRUSTED_AND_UNTRUSTED_CONTEXTS";
}

export function makeManagedArea(): Record<string, unknown> {
  const readOnly = (): Promise<never> =>
    Promise.reject(new Error("zeolite: storage.managed is read-only"));
  return {
    get: async (keys: unknown = null): Promise<Record<string, unknown>> => {
      if (keys === null || keys === undefined) return {};
      if (typeof keys === "string") return {};
      if (Array.isArray(keys)) return {};

      if (typeof keys === "object") return { ...(keys as Record<string, unknown>) };
      return {};
    },
    getBytesInUse: async (): Promise<number> => 0,
    set: readOnly,
    remove: readOnly,
    clear: readOnly,
    onChanged: {
      addListener: () => undefined,
      removeListener: () => undefined,
      hasListener: () => false,
    },
  };
}

class WriteRateLimiter {
  private readonly ops: number[] = [];
  constructor(
    private readonly maxPerHour: number,
    private readonly maxPerMinute: number,
  ) {}
  admit(now = Date.now()): void {
    while (this.ops.length > 0 && now - this.ops[0] > 3600_000) this.ops.shift();
    if (this.ops.length >= this.maxPerHour) {
      throw new Error("zeolite: storage.sync MAX_WRITE_OPERATIONS_PER_HOUR exceeded");
    }
    let minute = 0;
    for (let i = this.ops.length - 1; i >= 0; i--) {
      if (now - this.ops[i] <= 60_000) minute++;
      else break;
    }
    if (minute >= this.maxPerMinute) {
      throw new Error("zeolite: storage.sync MAX_WRITE_OPERATIONS_PER_MINUTE exceeded");
    }
    this.ops.push(now);
  }
}
const PREFIX = (id: ExtensionId, area: StorageAreaName, key: string): string =>
  id + ":" + area + ":" + key;

function freeze(v: unknown): { ok: boolean; json: string } {
  try {
    const json = JSON.stringify(v);
    if (json === undefined) return { ok: false, json: "" };
    return { ok: true, json };
  } catch {
    return { ok: false, json: "" };
  }
}

function thaw(json: string): StorageValue {
  try {
    return JSON.parse(json) as StorageValue;
  } catch {
    return undefined as unknown as StorageValue;
  }
}

export class ExtensionStorageArea {
  private readonly mem = new Map<string, string>();
  private readonly listeners = new Set<ChangeListener>();
  private bytesInUse = 0;
  private readonly syncLimiter = new WriteRateLimiter(
    SYNC_MAX_WRITE_OPERATIONS_PER_HOUR,
    SYNC_MAX_WRITE_OPERATIONS_PER_MINUTE,
  );

  constructor(
    private readonly id: ExtensionId,
    readonly name: StorageAreaName,
    private readonly area: "local" | "sync" | "session",

    private readonly quotaOverride?: number
  ) {}

  private get quotaBytes(): number {
    return this.quotaOverride ?? DEFAULT_QUOTA[this.name];
  }

  private storageKey(key: string): string {
    return PREFIX(this.id, this.area, key);
  }

  async load(db: IDBDatabase): Promise<void> {
    if (this.area === "session") return;
    const keys = await idbGetAllKeys(db, STORE_STORAGE);
    const prefix = this.id + ":" + this.area + ":";
    for (const k of keys) {
      if (!k.startsWith(prefix)) continue;
      const val = await idbGet(db, STORE_STORAGE, k);
      if (typeof val !== "string") continue;
      this.mem.set(k.slice(prefix.length), val);
    }
    this.recount();
  }

  private recount(): void {
    let n = 0;
    for (const json of this.mem.values()) n += json.length;
    this.bytesInUse = n;
  }

  async get(keys?: string | string[] | Record<string, StorageValue> | null): Promise<Record<string, StorageValue>> {
    const out: Record<string, StorageValue> = {};
    if (keys === undefined || keys === null) {
      for (const [k, json] of this.mem) out[k] = thaw(json);
      return out;
    }
    const wanted: string[] = typeof keys === "string" ? [keys] : Array.isArray(keys) ? keys : Object.keys(keys);
    const defaults: Record<string, StorageValue> = typeof keys === "object" && !Array.isArray(keys) ? keys : {};
    for (const k of wanted) {
      const json = this.mem.get(k);

      if (json !== undefined) {
        out[k] = thaw(json);
      } else if (k in defaults) {
        out[k] = defaults[k] ?? null;
      }
    }
    return out;
  }

  async set(items: Record<string, unknown>): Promise<void> {
    const db = this.area === "session" ? null : await openDb();
    const changes: Record<string, StorageChange> = {};
    if (this.area === "sync") {

      const keys = new Set([...this.mem.keys(), ...Object.keys(items)]);
      if (keys.size > SYNC_MAX_ITEMS) {
        throw new Error("zeolite: storage.sync MAX_ITEMS (" + SYNC_MAX_ITEMS + ") exceeded");
      }
      for (const v of Object.values(items)) {
        const frozen = freeze(v);
        if (frozen.ok && frozen.json.length > SYNC_QUOTA_BYTES_PER_ITEM) {
          throw new Error("zeolite: storage.sync QUOTA_BYTES_PER_ITEM (" + SYNC_QUOTA_BYTES_PER_ITEM + ") exceeded");
        }
      }
    }
    for (const [k, v] of Object.entries(items)) {
      const frozen = freeze(v);
      if (!frozen.ok) throw new Error("zeolite: storage.set: value for '" + k + "' is not serializable");
      if (this.area === "sync") this.syncLimiter.admit();
      const old = this.mem.get(k);
      const nextBytes = this.bytesInUse - (old?.length ?? 0) + frozen.json.length;
      if (nextBytes > this.quotaBytes) {
        throw new Error("zeolite: storage." + this.name + " quota exceeded");
      }
      this.mem.set(k, frozen.json);
      this.bytesInUse = nextBytes;
      if (db) await idbPut(db, STORE_STORAGE, this.storageKey(k), frozen.json);
      changes[k] = { oldValue: old !== undefined ? thaw(old) : undefined, newValue: v as StorageValue };
    }
    this.recount();
    if (Object.keys(changes).length > 0) {
      for (const l of this.listeners) l(changes, this.name);
    }
  }

  async remove(keys: string | string[]): Promise<void> {
    const db = this.area === "session" ? null : await openDb();
    if (this.area === "sync") this.syncLimiter.admit();
    const list = typeof keys === "string" ? [keys] : keys;
    const changes: Record<string, StorageChange> = {};
    for (const k of list) {
      const old = this.mem.get(k);
      if (old === undefined) continue;
      this.mem.delete(k);
      if (db) await idbDelete(db, STORE_STORAGE, this.storageKey(k));
      changes[k] = { oldValue: thaw(old), newValue: undefined };
    }
    this.recount();
    if (Object.keys(changes).length > 0) {
      for (const l of this.listeners) l(changes, this.name);
    }
  }

  async clear(): Promise<void> {
    const keys = [...this.mem.keys()];
    await this.remove(keys);
  }

  async getBytesInUse(keys?: string | string[] | null): Promise<number> {
    if (keys === undefined || keys === null) return this.bytesInUse;
    const list = typeof keys === "string" ? [keys] : keys;
    let n = 0;
    for (const k of list) n += this.mem.get(k)?.length ?? 0;
    return n;
  }

  addListener(l: ChangeListener): () => void {
    this.listeners.add(l);
    return () => this.listeners.delete(l);
  }

  removeListener(l: ChangeListener): void {
    this.listeners.delete(l);
  }
}
