// ---- cache refusal tally ---------------------------------------------------
// The page cache exists but served nothing in a measured session (Brave,
// 2026-12-14: no row under 60 ms while 43% of the wire was repeat fetches).
// Every gate that declines now names itself, so one export answers which
// policy line to change instead of guessing at no-store handling.
// Dependency free leaf: request.ts imports it, it imports nothing back.

const tally = new Map<string, number>();
let served = 0;

export function cacheReason(reason: string): void {
  tally.set(reason, (tally.get(reason) ?? 0) + 1);
}

export function cacheServed(): void {
  served++;
}

export function cacheReasonsSnapshot(): { served: number; reasons: Record<string, number> } {
  const reasons: Record<string, number> = {};
  for (const [name, count] of tally) reasons[name] = count;
  return { served, reasons };
}

export function cacheReasonsClear(): void {
  tally.clear();
  served = 0;
}
