interface InventoryMember {
  name: string;
  kind: "method" | "event" | "constant";
}

interface InventoryNamespace {
  name: string;
  members: InventoryMember[];
}

function isEventObject(v: unknown): boolean {
  if (typeof v !== "object" || v === null) return false;
  const o = v as Record<string, unknown>;
  return typeof o.addListener === "function" && typeof o.removeListener === "function" && typeof o.hasListener === "function";
}

export function buildInventory(api: Record<string, unknown>): InventoryNamespace[] {
  const out: InventoryNamespace[] = [];
  for (const nsName of Object.keys(api).sort()) {
    const ns = api[nsName];
    if (typeof ns !== "object" || ns === null) {
      out.push({ name: nsName, members: [{ name: String(nsName), kind: "constant" }] });
      continue;
    }
    const members: InventoryMember[] = [];
    for (const m of Object.keys(ns as Record<string, unknown>).sort()) {
      const v = (ns as Record<string, unknown>)[m];
      members.push({
        name: m,
        kind: typeof v === "function" ? "method" : isEventObject(v) ? "event" : "constant",
      });
    }
    out.push({ name: nsName, members });
  }
  return out;
}

