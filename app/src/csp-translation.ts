import { requireSeam } from "./seam";

export type CspUnsupportedReason =
  | "oversize" | "invalid-syntax" | "duplicate-directive"
  | "unsupported-directive" | "unsupported-source"
  | "report-only";

export type CspTranslationPlan =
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
): boolean {
  if (!isDocument || !/^(?:text\/html|application\/xhtml\+xml)(?:\s*;|\s*$)/i.test(contentType.trim()))
    return false;
  const raw = upstream.get("content-security-policy");
  if (!raw) return false;
  const plan = planCspTranslation(raw);
  if (plan.kind !== "candidate") {
    downstream.set("x-zl-csp", "unsupported " + plan.reason);
    return false;
  }
  downstream.set("content-security-policy", plan.policy);
  downstream.set("x-zl-csp", "enforced " + plan.directives.join(","));
  downstream.delete("content-security-policy-report-only");
  return true;
}
