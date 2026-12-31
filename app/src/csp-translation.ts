import { requireSeam } from "./seam";

type CspUnsupportedReason =
  | "oversize" | "invalid-syntax" | "duplicate-directive"
  | "unsupported-directive" | "unsupported-source"
  | "report-only";

type CspTranslationPlan =
  | { kind: "candidate"; policy: string; directives: readonly string[] }
  | { kind: "unsupported"; reason: CspUnsupportedReason };

export function planCspTranslation(
  raw: string,
  options: { reportOnly?: boolean } = {},
): CspTranslationPlan {
  return JSON.parse(requireSeam().planTranslation(raw, !!options.reportOnly)) as CspTranslationPlan;
}

export function planCspHeaders(headers: { get(name: string): string | null }): {
  enforcing: CspTranslationPlan | null;
  reportOnly: CspTranslationPlan | null;
} {
  const enforce = headers.get("content-security-policy");
  const report = headers.get("content-security-policy-report-only");
  return {
    enforcing: enforce === null ? null : planCspTranslation(enforce),
    reportOnly: report === null ? null : planCspTranslation(report, { reportOnly: true }),
  };
}

export function applyExperimentalCsp(
  downstream: Headers,
  upstream: { get(name: string): string | null },
  contentType: string,
  isDocument: boolean,
  debug = false,
): boolean {
  if (!isDocument || !/^(?:text\/html|application\/xhtml\+xml)(?:\s*;|\s*$)/i.test(contentType.trim()))
    return false;
  const raw = upstream.get("content-security-policy");
  if (!raw) return false;
  const plan = planCspTranslation(raw);
  if (plan.kind !== "candidate") {
    if (debug) downstream.set("x-zl-csp", "unsupported " + plan.reason);
    if (cspRequiresTrustedScript(raw)) {
      downstream.set("content-security-policy", "require-trusted-types-for 'script'");
      return true;
    }
    return false;
  }
  downstream.set("content-security-policy", plan.policy);
  if (debug) downstream.set("x-zl-csp", "enforced " + plan.directives.join(","));
  downstream.delete("content-security-policy-report-only");
  return true;
}

// Multi-policy CSP3 intersection for unsafe-eval.
// Split CSP header on unquoted commas into policies.
export function splitCspPolicies(raw: string): string[] {
  const out: string[] = [];
  let start = 0;
  let quote: string | null = null;
  let esc = false;
  for (let i = 0; i < raw.length; i++) {
    const ch = raw[i];
    if (esc) { esc = false; continue; }
    if (quote && ch === "\\") { esc = true; continue; }
    if (quote) { if (ch === quote) quote = null; continue; }
    if (ch === "'" || ch === '"') quote = ch;
    else if (ch === ",") { out.push(raw.slice(start, i)); start = i + 1; }
  }
  out.push(raw.slice(start));
  return out;
}

export function cspBlocksEval(raw: string | null): boolean {
  if (!raw) return false;
  for (const policy of splitCspPolicies(raw)) {
    let scriptTokens: string[] | null = null;
    let defaultTokens: string[] | null = null;
    for (const part of policy.split(";")) {
      const tokens = part.trim().split(/\s+/);
      const name = tokens[0]?.toLowerCase();
      if (name === "script-src" && scriptTokens === null) scriptTokens = tokens.slice(1);
      else if (name === "default-src" && defaultTokens === null) defaultTokens = tokens.slice(1);
    }
    const eff = scriptTokens ?? defaultTokens;
    if (eff && !eff.some((t) => t.toLowerCase() === "'unsafe-eval'")) return true;
  }
  return false;
}

// Preserve require-trusted-types-for 'script' when full CSP translation is unsupported
// and no restrictive trusted-types allowlist blocks engine policies.
export function cspRequiresTrustedScript(raw: string | null): boolean {
  if (!raw) return false;
  let reqScript = false;
  for (const policy of splitCspPolicies(raw)) {
    for (const part of policy.split(";")) {
      const tokens = part.trim().split(/\s+/);
      const name = tokens[0]?.toLowerCase();
      if (name === "trusted-types") return false;
      if (name === "require-trusted-types-for" && tokens.slice(1).some((t) => t.toLowerCase() === "'script'")) {
        reqScript = true;
      }
    }
  }
  return reqScript;
}
