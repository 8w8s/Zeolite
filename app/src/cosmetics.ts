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

export interface ScriptletInvocation {
  name: string;
  args: string[];
}

interface CosmeticOutcome {
  styles: string;
  applied: number;
  skipped: number;
  unsupported: number;
  scriptlets: ScriptletInvocation[];
  truncated: boolean;
}

function cosmeticStyleTag(styles: string): string {
  if (!styles.trim()) return "";
  const safe = styles.replace(/<\/(style)/gi, "<\\/$1");
  return `<style data-zl-cosmetic>${safe}</style>`;
}

let runtimeSource: Promise<string | null> | null = null;
function loadCosmeticRuntime(): Promise<string | null> {
  runtimeSource ??= Promise.resolve()
    .then(() => fetch(new URL("cosmetics-runtime.js", self.location.href)))
    .then((r) => (r.ok ? r.text() : null))
    .catch(() => null)
    .then((v) => {
      if (v === null) runtimeSource = null;
      return v;
    });
  return runtimeSource;
}

async function cosmeticRuntimeTag(scriptlets: ScriptletInvocation[]): Promise<string> {
  const src = await loadCosmeticRuntime();
  if (src === null) return "";
  if (src.toLowerCase().includes("</" + "script")) return "";
  const BS = String.fromCharCode(92);
  const payload = JSON.stringify({ s: scriptlets }).split("<").join(BS + "u003c");
  return "<script data-zl-cosmetic-run>" + src + ";__zlCosmeticRun(" + payload + ");</script>";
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
    skipped: 0,
    unsupported: dec.unsupported ?? 0,
    scriptlets: [],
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

  if (outcome.applied > 0 || outcome.skipped > 0 || outcome.unsupported > 0 || outcome.truncated) {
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
        outcome.skipped + " skipped by exception, " +
        outcome.unsupported + " unsupported, " +
        outcome.scriptlets.length + " allowlisted scriptlets" +
        " (wasm arm refuses scriptlets), " +
        outcome.styles.length + " bytes" +
        (outcome.truncated ? ", truncated at " + COSMETIC_STYLE_CAP + " bytes" : ""),
      url: docUrl,
    });
  }
  const styleTag = cosmeticStyleTag(outcome.styles);
  if (outcome.scriptlets.length === 0) return styleTag;
  const runtimeTag = await cosmeticRuntimeTag(outcome.scriptlets);
  return styleTag + runtimeTag;
}
