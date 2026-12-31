import { describe, expect, it } from "vitest";
import { planCspTranslation, planCspHeaders, applyExperimentalCsp, cspBlocksEval } from "../csp-translation";
import { splitCspPolicies } from "../csp-translation";
import { stripHostile } from "../headers";

describe("CSP deny-only translation safety subset", () => {
  it("constructs only explicit deny-only candidates with no URL widening", () => {
    expect(planCspTranslation("object-src 'none'; base-uri 'none'; form-action 'none'")).toEqual({
      kind: "candidate",
      policy: "object-src 'none'; base-uri 'none'; form-action 'none'",
      directives: ["object-src", "base-uri", "form-action"],
    });
    expect(planCspTranslation("OBJECT-SRC 'NONE'")).toEqual({
      kind: "candidate", policy: "object-src 'none'", directives: ["object-src"],
    });
    expect(planCspTranslation("object-src 'none';")).toMatchObject({ kind: "candidate" });
  });

  it("rejects virtual-host unsafe 'self', external source URLs, wildcards and mixed 'none'", () => {
    const policies = [
      "script-src 'self'",
      "script-src https://cdn.example",
      "img-src *",
      "default-src 'none'",
      "object-src 'self'",
      "object-src https://trusted.example",
      "object-src 'none' https://other.example",
      "object-src 'none' 'self'",
      "base-uri 'unsafe-inline'",
      "form-action data:",
      "object-src",
    ];
    for (const value of policies) {
      const result = planCspTranslation(value);
      expect(result.kind, value).toBe("unsupported");
    }
  });

  it("does not drop nonce, hash, strict-dynamic, sandbox, or bootstrap-sensitive directives", () => {
    for (const policy of [
      "script-src 'nonce-Abc123'",
      "script-src 'sha256-AAAAAAAAAAAA'",
      "script-src 'strict-dynamic' 'nonce-X'",
      "sandbox allow-scripts",
      "upgrade-insecure-requests",
      "connect-src 'none'",
      "frame-ancestors 'none'",

      "report-uri https://report.example/csp",
      "report-to security",
    ]) {
      expect(planCspTranslation(policy).kind, policy).toBe("unsupported");
    }
  });

  it("rejects duplicates, comma-combined headers, control chars and malformed source names", () => {
    expect(planCspTranslation("object-src 'none'; OBJECT-SRC 'none'")).toEqual({
      kind: "unsupported", reason: "duplicate-directive",
    });
    expect(planCspTranslation("object-src 'none', base-uri 'none'")).toEqual({
      kind: "unsupported", reason: "invalid-syntax",
    });
    expect(planCspTranslation("object-src 'none'\r\nreport-uri https://evil.example")).toEqual({
      kind: "unsupported", reason: "invalid-syntax",
    });
    expect(planCspTranslation("obj@ct-src 'none'")).toEqual({
      kind: "unsupported", reason: "invalid-syntax",
    });
    expect(planCspTranslation(";")).toEqual({
      kind: "unsupported", reason: "invalid-syntax",
    });
  });

  it("rejects oversized input and excessive directive counts, without copying secrets into outcomes", () => {
    expect(planCspTranslation("x".repeat(9000))).toEqual({ kind: "unsupported", reason: "oversize" });
    const repetitive = Array.from({ length: 66 }, (_, i) => `x${i} 'none'`).join(";");
    expect(planCspTranslation(repetitive)).toEqual({ kind: "unsupported", reason: "oversize" });
    const report = planCspTranslation("report-uri https://secret.example/submit?token=hidden");
    expect(JSON.stringify(report)).not.toContain("hidden");
  });

  it("never emits a report-only policy with a direct report delivery path", () => {
    expect(planCspTranslation("object-src 'none'", { reportOnly: true })).toEqual({
      kind: "unsupported", reason: "report-only",
    });
    const h = new Headers({
      "content-security-policy": "object-src 'none'",
      "content-security-policy-report-only": "script-src https://tracker.example; report-uri /log",
    });
    expect(planCspHeaders(h)).toMatchObject({
      enforcing: { kind: "candidate", policy: "object-src 'none'" },
      reportOnly: { kind: "unsupported", reason: "report-only" },
    });
  });

  it("restores only safely denied sources to HTML documents when enabled", () => {
    const raw = new Headers({
      "content-security-policy": "object-src 'none'; base-uri 'none'",
      "content-security-policy-report-only": "report-uri https://secret.example/",
    });
    const out = stripHostile(raw);
    expect(applyExperimentalCsp(out, raw, "text/html; charset=utf-8", true, true)).toBe(true);
    expect(out.get("content-security-policy")).toBe("object-src 'none'; base-uri 'none'");
    expect(out.has("content-security-policy-report-only")).toBe(false);
  });

  it("never copies arbitrary CSP or enforces on non-document resources", () => {
    for (const value of [
      "default-src 'none'", "script-src 'self'", "object-src 'self'",
      "object-src 'none'; script-src https://cdn.example",
      "object-src 'none', base-uri 'none'",
    ]) {
      const original = new Headers({ "content-security-policy": value });
      const out = stripHostile(original);
      expect(applyExperimentalCsp(out, original, "text/html", true)).toBe(false);
      expect(out.has("content-security-policy")).toBe(false);
    }
    const raw = new Headers({ "content-security-policy": "object-src 'none'" });
    for (const [mime, doc] of [["text/css",true],["text/javascript",true],["text/html",false]] as const)
      expect(applyExperimentalCsp(new Headers(), raw, mime, doc)).toBe(false);
  });

  it("preserves the default stripping behavior when the experimental flag is off", () => {
    const headers = new Headers({
      "Content-Security-Policy": "object-src 'none'",
      "Content-Security-Policy-Report-Only": "object-src 'none'",
      "content-type": "text/html",
    });
    const out = stripHostile(headers);
    expect(out.has("content-security-policy")).toBe(false);
    expect(out.has("content-security-policy-report-only")).toBe(false);
    expect(out.get("content-type")).toBe("text/html");
  });
  it("translates the audited worker/frame/child deny directives (audit)", () => {
    const all = "object-src 'none'; worker-src 'none'; frame-src 'none'; child-src 'none'";
    expect(planCspTranslation(all)).toEqual({
      kind: "candidate",
      policy: all,
      directives: ["object-src", "worker-src", "frame-src", "child-src"],
    });
    for (const d of ["worker-src", "frame-src", "child-src"]) {
      expect(planCspTranslation(d + " 'none'").kind).toBe("candidate");
      expect(planCspTranslation(d + " 'self'").kind).toBe("unsupported");
      expect(planCspTranslation(d + " https://cdn.example").kind).toBe("unsupported");
    }
  });

  it("keeps the audited-unsupported directives rejected with typed reasons (audit)", () => {

    for (const d of ["frame-ancestors", "connect-src", "script-src", "img-src", "sandbox", "report-uri"]) {
      expect(planCspTranslation(d + " 'none'")).toEqual({ kind: "unsupported", reason: "unsupported-directive" });
    }
    expect(planCspTranslation("script-src 'nonce-abcd1234'").kind).toBe("unsupported");
    expect(planCspTranslation("script-src 'sha256-4iYvwKpOKvxQNR0lGBTyEK8TqwJcpK46DpKYoLzkX5M'").kind).toBe("unsupported");
  });
});

describe("visible translation decisions", () => {
  it("marks an enforced candidate with the translated directives only", () => {
    const raw = new Headers({ "content-security-policy": "frame-src 'none'; object-src 'none'" });
    const out = stripHostile(raw);
    expect(applyExperimentalCsp(out, raw, "text/html", true, true)).toBe(true);
    expect(out.get("content-security-policy")).toBe("frame-src 'none'; object-src 'none'");
    expect(out.get("x-zl-csp")).toBe("enforced frame-src,object-src");
  });

  it("marks an unsupported policy with the typed reason and keeps it stripped", () => {
    const raw = new Headers({ "content-security-policy": "script-src 'self' https://cdn.example" });
    const out = stripHostile(raw);
    expect(applyExperimentalCsp(out, raw, "text/html", true, true)).toBe(false);
    expect(out.get("x-zl-csp")).toBe("unsupported unsupported-directive");
    expect(out.has("content-security-policy")).toBe(false);
  });

  it("never emits a marker when no upstream CSP exists", () => {
    const raw = new Headers({ "content-type": "text/html" });
    const out = stripHostile(raw);
    expect(applyExperimentalCsp(out, raw, "text/html", true, true)).toBe(false);
    expect(out.has("x-zl-csp")).toBe(false);
  });

  it("never emits a marker on non-document resources", () => {
    const raw = new Headers({ "content-security-policy": "object-src 'none'" });
    const out = stripHostile(raw);
    expect(applyExperimentalCsp(out, raw, "text/javascript", true)).toBe(false);
    expect(out.has("x-zl-csp")).toBe(false);
    expect(applyExperimentalCsp(out, raw, "text/html", false)).toBe(false);
    expect(out.has("x-zl-csp")).toBe(false);
  });

  it("the enforced policy never carries an origin, scheme or quoted source (shared-origin isolation pin)", () => {
    const raw = new Headers({
      "content-security-policy":
        "object-src 'none'; base-uri 'none'; form-action 'none'; worker-src 'none'; frame-src 'none'; child-src 'none'",
    });
    const out = stripHostile(raw);
    expect(applyExperimentalCsp(out, raw, "text/html; charset=utf-8", true, true)).toBe(true);
    const policy = out.get("content-security-policy") ?? "";
    expect(policy).toMatch(/^[a-z-]+ 'none'(; [a-z-]+ 'none')*$/);
    expect(policy).not.toContain(":");
    const marker = out.get("x-zl-csp") ?? "";
    expect(marker).not.toContain("://");
  });

  it("the marker never carries upstream source text", () => {
    const raw = new Headers({ "content-security-policy": "object-src https://secret.example/path?token=hidden 'none'" });
    const out = stripHostile(raw);
    expect(applyExperimentalCsp(out, raw, "text/html", true, true)).toBe(false);
    const flat = JSON.stringify([...out.entries()]);
    expect(flat).not.toContain("secret.example");
    expect(flat).not.toContain("hidden");
  });
});

describe("cspBlocksEval multi-policy intersection", () => {
  it("blocks eval on Google /v3/signin/identifier 3-policy CSP", () => {
    const raw = "script-src 'report-sample' 'nonce-abc' 'unsafe-inline';object-src 'none';base-uri 'self', script-src 'unsafe-inline' 'unsafe-eval' https://apis.google.com, require-trusted-types-for 'script'";
    expect(cspBlocksEval(raw)).toBe(true);
  });

  it("allows eval on Google /_/bscframe CSP with unsafe-eval", () => {
    expect(cspBlocksEval("script-src 'unsafe-eval';require-trusted-types-for 'script';object-src 'none'")).toBe(false);
  });

  it("blocks eval on default-src fallback without unsafe-eval and allows null or TT-only", () => {
    expect(cspBlocksEval("default-src 'self'")).toBe(true);
    expect(cspBlocksEval("default-src 'none'; script-src 'self' 'unsafe-eval'")).toBe(false);
    expect(cspBlocksEval("require-trusted-types-for 'script'")).toBe(false);
    expect(cspBlocksEval(null)).toBe(false);
  });
  it("splits CSP policies on unquoted commas only", () => {
    expect(splitCspPolicies("script-src 'none', object-src 'none'")).toEqual([
      "script-src 'none'",
      " object-src 'none'",
    ]);
    expect(splitCspPolicies("report-to 'a,b', require-trusted-types-for 'script'")).toEqual([
      "report-to 'a,b'",
      " require-trusted-types-for 'script'",
    ]);
  });
});

it("omits x-zl-csp by default when debug is false", () => {
  const raw = new Headers({ "content-security-policy": "frame-src 'none'; object-src 'none'" });
  const out = stripHostile(raw);
  expect(applyExperimentalCsp(out, raw, "text/html", true)).toBe(true);
  expect(out.has("x-zl-csp")).toBe(false);
});
