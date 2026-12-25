import "fake-indexeddb/auto";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { CAPTCHA_TRACE } from "../captcha-trace";
import { handleControlEvent, type ControlMessage } from "../control";
import { DIAG } from "../diag";

const ORIGIN = "https://w.example.org";
const T0 = 1_700_000_000_000;

describe("turnstile challenge diagnostics and token redaction", () => {
  const mkMsgEvent = (sourceUrl: string, msg: Record<string, unknown>) => {
    const posted: unknown[] = [];
    const ev = {
      data: msg as unknown as ControlMessage,
      ports: [{ postMessage: (p: unknown) => posted.push(p), close: () => {} }],
      source: { url: sourceUrl, id: "c-ts" },
    } as unknown as ExtendableMessageEvent;
    return { ev, posted };
  };
  const deps = { ready: Promise.resolve(), persistRoute: async () => {} };

  beforeEach(() => {
    CAPTCHA_TRACE.resetForTests();
    vi.stubGlobal("self", { location: { origin: ORIGIN } });
  });
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("records per-stage elapsed ms, retryCount, and finalErrorCode across all stages", async () => {
    const base = {
      type: "zl:challengeEvent",
      provider: "turnstile",
      attemptId: "zl-ts-1",
      url: "https://challenges.cloudflare.com/turnstile/v0/api.js",
    };
    await handleControlEvent(mkMsgEvent(ORIGIN + "/j/tok", { ...base, stage: "BOOTSTRAP_SEEN", ts: T0 }).ev, deps);
    await handleControlEvent(mkMsgEvent(ORIGIN + "/j/tok", { ...base, stage: "ASSET_LOAD", ts: T0 + 40 }).ev, deps);
    await handleControlEvent(mkMsgEvent(ORIGIN + "/j/tok", { ...base, stage: "FRAME_HANDSHAKE", ts: T0 + 110, retry: true }).ev, deps);
    await handleControlEvent(mkMsgEvent(ORIGIN + "/j/tok", { ...base, stage: "SUBMISSION", ts: T0 + 250 }).ev, deps);
    await handleControlEvent(mkMsgEvent(ORIGIN + "/j/tok", { ...base, stage: "VERIFY_OUTCOME", ts: T0 + 400, outcome: "403", errorCode: "600010" }).ev, deps);

    const s = CAPTCHA_TRACE.snapshot();
    expect(s.attempts).toHaveLength(1);
    const att = s.attempts[0]!;
    expect(att.retryCount).toBe(1);
    expect(att.finalErrorCode).toBe("600010");
    expect(att.stages.map((r) => r.stage)).toEqual([
      "BOOTSTRAP_SEEN",
      "ASSET_LOAD",
      "FRAME_HANDSHAKE",
      "SUBMISSION",
      "VERIFY_OUTCOME",
    ]);
    expect(att.stages.map((r) => r.stageMs)).toEqual([undefined, 40, 70, 140, 150]);
    expect(att.stages[4]?.errorCode).toBe("600010");
  });

  it("never leaks a Turnstile token or secret in any diagnostic event", async () => {
    const tok = "0.AbCdEfGhIjKlMnOpQrStUvWxYz0123456789.ZyXwVuTsRqPoNmLkJiHgFeDcBa9876543210";
    const sec = "0x4AAAAAA_super_secret_key_value";
    const { ev } = mkMsgEvent(ORIGIN + "/j/tok", {
      type: "zl:challengeEvent",
      provider: "turnstile",
      attemptId: "zl-ts-redact",
      stage: "VERIFY_OUTCOME",
      ts: T0,
      url: "https://challenges.cloudflare.com/turnstile/v0/verify?cf-turnstile-response=" + tok + "&secret=" + sec,
      note: "token=" + tok + " raw " + tok,
      errorCode: "err:" + tok,
      token: tok,
      secret: sec,
    });
    await handleControlEvent(ev, deps);

    const snapNow = CAPTCHA_TRACE.snapshot();
    expect(snapNow.attempts).toHaveLength(1);
    const traceJson = JSON.stringify(snapNow);
    expect(traceJson).not.toContain(tok);
    expect(traceJson).not.toContain(sec);
    const diagJson = JSON.stringify(DIAG.snapshot(0));
    expect(diagJson).not.toContain(tok);
    expect(diagJson).not.toContain(sec);
  });
});
