import { DIAG } from "./diag";
import {
  allowlistedHostFor,
  isRulesEnabled,
  siteOverrideFor,
  type CompiledRules,
} from "./rules";
import { requestType, wasmAdblockEngine } from "./ghostery";
import type { WasmAdblockLike } from "./adblockwasm";

export const COSMETIC_STYLE_CAP = 64 * 1024;

interface CosmeticOutcome {
  styles: string;
  applied: number;
  unsupported: number;
  truncated: boolean;
}

function cosmeticStyleTag(styles: string): string {
  if (!styles.trim()) return "";
  const safe = styles.replace(/<\/(style)/gi, "<\\/$1");
  return `<style data-zl-cosmetic>${safe}</style>`;
}

function wasmCosmeticOutcome(
  wasm: WasmAdblockLike,
  docUrl: string,
): CosmeticOutcome | null {
  let dec: { active?: boolean; style?: string; unsupported?: number };
  try {
    dec = JSON.parse(wasm.cosmetic(docUrl));
  } catch {
    return null;
  }
  if (dec.active !== true) return null;
  let styles = typeof dec.style === "string" ? dec.style : "";
  let truncated = false;
  if (styles.length > COSMETIC_STYLE_CAP) {
    const cut = styles.lastIndexOf("\n", COSMETIC_STYLE_CAP);
    styles = cut > 0 ? styles.slice(0, cut) : styles.slice(0, COSMETIC_STYLE_CAP);
    truncated = true;
  }

  const applied = styles.split("{display:none!important}").length - 1;
  return {
    styles,
    applied,
    unsupported: dec.unsupported ?? 0,
    truncated,
  };
}

export async function ghosteryCosmeticsForDocument(
  engineRules: CompiledRules,
  docUrl: string,
  destination: string,
  traceId?: string,
): Promise<string> {
  if (!isRulesEnabled()) return "";
  if (allowlistedHostFor(engineRules, docUrl, "document") !== null) return "";
  if (siteOverrideFor(docUrl)?.adblock === false) return "";
  try {
    const u = new URL(docUrl);
    if (u.hostname === "accounts.google.com" || u.pathname === "/_/bscframe" || u.pathname === "/accounts/CheckConnection") return ""; // skip Google sign-in surfaces
  } catch {}
  const wasm = wasmAdblockEngine();
  if (!wasm) return "";
  const outcome = wasmCosmeticOutcome(wasm, docUrl);
  if (!outcome) return "";

  if (outcome.applied > 0 || outcome.unsupported > 0 || outcome.truncated) {
    const rtype = requestType("document", destination);
    DIAG.emit({
      traceId,
      requestId: traceId,
      category: "REWRITE",
      cause: "rewrite",
      severity: "info",
      stage: "REWRITE_STARTED",
      message:
        "adblock wasm cosmetic styles for " + rtype + ": " +
        outcome.applied + " applied, " +
        outcome.unsupported + " unsupported, " +
        "0 allowlisted scriptlets (wasm arm refuses scriptlets), " +
        outcome.styles.length + " bytes" +
        (outcome.truncated ? ", truncated at " + COSMETIC_STYLE_CAP + " bytes" : ""),
      url: docUrl,
    });
  }
  return cosmeticStyleTag(outcome.styles);
}
