import "fake-indexeddb/auto";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  adaptiveEvidenceReset,
  isNativeCandidateHost,
  recordJsServeOutcome,
} from "../adaptive-evidence";
import { planResponseTransit, type TransitDecision } from "../transit";

describe("adaptive NativeTransit promotion", () => {
  beforeEach(() => {
    adaptiveEvidenceReset();
  });

  afterEach(() => {
    adaptiveEvidenceReset();
  });

  it("promotes an origin to ADAPTIVE_NATIVE after 20 proven-unchanged serves", () => {
    const url = "https://cdn.example/bundle.js";
    for (let i = 0; i < 19; i++) {
      recordJsServeOutcome(url, { specifierChanged: false, literalChanged: false, literalSkipped: false });
    }
    expect(isNativeCandidateHost(url)).toBe(false);

    recordJsServeOutcome(url, { specifierChanged: false, literalChanged: false, literalSkipped: false });
    expect(isNativeCandidateHost(url)).toBe(true);

    const base: TransitDecision = { mode: "NativeTransit", reason: "NON_DOCUMENT_RESOURCE" };
    const plan = planResponseTransit(base, "application/javascript", "script", url, null, undefined, false, {
      adaptiveNative: isNativeCandidateHost(url),
    });
    expect(plan.decision).toEqual({ mode: "NativeTransit", reason: "ADAPTIVE_NATIVE" });
    expect(plan.strategy).toBe("native");
    expect(plan.evidence).toBe("adaptive-evidence");
  });

  it("does not promote an origin when any script changed", () => {
    const url = "https://app.example/main.js";
    for (let i = 0; i < 20; i++) {
      recordJsServeOutcome(url, { specifierChanged: false, literalChanged: i === 5, literalSkipped: false });
    }
    expect(isNativeCandidateHost(url)).toBe(false);
  });
});
