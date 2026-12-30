export const ZL_PRETRANSFORMED = "x-zl-pretransformed";

export function pretransformedTag(parts: ReadonlyArray<string | number | boolean>): string {
  let h = 2166136261;
  for (const part of parts) {
    const s = String(part);
    for (let i = 0; i < s.length; i++) {
      h ^= s.charCodeAt(i);
      h = Math.imul(h, 16777619);
    }
    h ^= 0xff;
    h = Math.imul(h, 16777619);
  }
  return (h >>> 0).toString(36);
}

export function matchesPretransformed(headers: Headers, expectedTag: string): boolean {
  return !!expectedTag && headers.get(ZL_PRETRANSFORMED) === expectedTag;
}

/**
 * Stream-slices [start, end] (inclusive) from a ReadableStream without buffering
 * the entire response body into memory. Cancels the upstream reader immediately
 * once `end` has been emitted.
 */
export function streamRangeSlice(
  body: ReadableStream<Uint8Array>,
  start: number,
  end: number,
): ReadableStream<Uint8Array> {
  const reader = body.getReader();
  let offset = 0;
  let finished = false;
  return new ReadableStream<Uint8Array>({
    async pull(controller) {
      if (finished) return;
      try {
        for (;;) {
          const { done, value } = await reader.read();
          if (done) {
            finished = true;
            controller.close();
            return;
          }
          if (!value || value.byteLength === 0) continue;
          const chunkStart = offset;
          const chunkEnd = offset + value.byteLength - 1;
          offset += value.byteLength;
          if (chunkEnd < start) continue;
          const sliceStart = Math.max(0, start - chunkStart);
          const sliceEnd = Math.min(value.byteLength, end - chunkStart + 1);
          if (sliceEnd > sliceStart) {
            controller.enqueue(
              sliceStart === 0 && sliceEnd === value.byteLength
                ? value
                : value.subarray(sliceStart, sliceEnd),
            );
          }
          if (chunkEnd >= end) {
            finished = true;
            await reader.cancel().catch(() => {});
            controller.close();
            return;
          }
          if (sliceEnd > sliceStart) return;
        }
      } catch (err) {
        finished = true;
        controller.error(err);
      }
    },
    cancel(reason) {
      finished = true;
      return reader.cancel(reason).catch(() => {});
    },
  });
}

interface BucketUsageEntry {
  identity: string;
  key: Request;
  bytes: number;
  lastUsed: number;
  client?: string;
}

/**
 * O(1) in-memory cache usage index hydrated once per Service Worker lifetime,
 * eliminating per-write cache.keys() scans so pageCacheStore can begin draining
 * into Cache Storage immediately.
 */
export class BucketUsageIndex {
  private hydrated = false;
  private entries = new Map<string, BucketUsageEntry>();
  private totalBytes = 0;
  private clientBytes = new Map<string, number>();

  isHydrated(): boolean {
    return this.hydrated;
  }

  hydrate(rows: Iterable<BucketUsageEntry>): void {
    this.entries.clear();
    this.clientBytes.clear();
    this.totalBytes = 0;
    for (const row of rows) {
      this.record(row);
    }
    this.hydrated = true;
  }

  clear(): void {
    this.entries.clear();
    this.clientBytes.clear();
    this.totalBytes = 0;
    this.hydrated = false;
  }

  record(entry: BucketUsageEntry): void {
    const prev = this.entries.get(entry.identity);
    if (prev) this.removeAccounting(prev);
    this.entries.set(entry.identity, entry);
    this.totalBytes += entry.bytes;
    if (entry.client) {
      this.clientBytes.set(entry.client, (this.clientBytes.get(entry.client) ?? 0) + entry.bytes);
    }
  }

  touch(identity: string, lastUsed: number): void {
    const cur = this.entries.get(identity);
    if (cur) cur.lastUsed = lastUsed;
  }

  delete(identity: string): boolean {
    const prev = this.entries.get(identity);
    if (!prev) return false;
    this.entries.delete(identity);
    this.removeAccounting(prev);
    return true;
  }

  size(): number {
    return this.entries.size;
  }

  bytes(): number {
    return this.totalBytes;
  }

  bytesForClient(clientId: string): number {
    return this.clientBytes.get(clientId) ?? 0;
  }

  selectEvictions(opts: {
    excludeIdentity: string;
    incomingBytes: number;
    reservedBytes: number;
    limit: number;
    totalMax: number;
    clientId?: string;
    clientCap?: number;
  }): BucketUsageEntry[] {
    const victims: BucketUsageEntry[] = [];
    const excluded = new Set<string>([opts.excludeIdentity]);
    const existing = this.entries.get(opts.excludeIdentity);

    let projectedCount = this.entries.size - (existing ? 1 : 0);
    let projectedTotal = this.totalBytes - (existing ? existing.bytes : 0) + opts.reservedBytes + opts.incomingBytes;
    let projectedClient = opts.clientId
      ? (this.clientBytes.get(opts.clientId) ?? 0) -
        (existing && existing.client === opts.clientId ? existing.bytes : 0) +
        opts.incomingBytes
      : 0;

    const needsClientTrim = !!opts.clientId && typeof opts.clientCap === "number" && projectedClient > opts.clientCap;
    const needsBucketTrim = projectedCount + 1 > opts.limit || projectedTotal > opts.totalMax;
    if (!needsClientTrim && !needsBucketTrim) return victims;

    const candidates: BucketUsageEntry[] = [];
    for (const row of this.entries.values()) {
      if (!excluded.has(row.identity)) candidates.push(row);
    }
    candidates.sort((a, b) => a.lastUsed - b.lastUsed || (a.key.url < b.key.url ? -1 : a.key.url > b.key.url ? 1 : 0));

    if (needsClientTrim && opts.clientId && typeof opts.clientCap === "number") {
      for (const row of candidates) {
        if (projectedClient <= opts.clientCap) break;
        if (row.client !== opts.clientId) continue;
        victims.push(row);
        excluded.add(row.identity);
        projectedClient -= row.bytes;
        projectedTotal -= row.bytes;
        projectedCount--;
      }
    }

    for (const row of candidates) {
      if (projectedCount + 1 <= opts.limit && projectedTotal <= opts.totalMax) break;
      if (excluded.has(row.identity)) continue;
      victims.push(row);
      excluded.add(row.identity);
      projectedTotal -= row.bytes;
      projectedCount--;
    }

    return victims;
  }

  private removeAccounting(entry: BucketUsageEntry): void {
    this.totalBytes = Math.max(0, this.totalBytes - entry.bytes);
    if (entry.client) {
      const next = (this.clientBytes.get(entry.client) ?? 0) - entry.bytes;
      if (next <= 0) this.clientBytes.delete(entry.client);
      else this.clientBytes.set(entry.client, next);
    }
  }
}
