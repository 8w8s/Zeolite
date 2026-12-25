import { CAPTCHA_TRACE, type CaptchaOutcome, type CaptchaProvider, type CaptchaStage } from "../captcha-trace";
import { DIAG } from "../diag";
import * as REG from "./registry";

export const MODULE_CONTROL_TYPES: ReadonlySet<string> = new Set([
  "zl:modulesInstall",
  "zl:modulesRevoke",
  "zl:modulesList",
  "zl:challengeEvent",
]);

interface Ctx {
  e: ExtendableMessageEvent;
  reply: (r: unknown) => void;
}

interface ModuleControlMessage {
  type?: string;
  module?: { manifest?: unknown; sig?: string; granted?: string[] };
  moduleId?: string;
  keyId?: string;
}

export async function dispatchModuleControl(msg: unknown, opts: Ctx): Promise<void> {
  const m = (msg ?? {}) as ModuleControlMessage;
  switch (m.type) {
    case "zl:modulesInstall": {

      if (!m.module || typeof m.module !== "object") {
        opts.reply({ ok: false, error: "missing module record" });
        break;
      }
      opts.e.waitUntil(
        REG.install({ manifest: m.module.manifest, sig: m.module.sig, granted: m.module.granted }).then(
          (r) =>
            opts.reply(
              r.ok
                ? { ok: true, id: r.record.id, version: r.record.version, granted: r.record.granted, updated: r.updated }
                : { ok: false, reason: r.reason },
            ),
          (err) => opts.reply({ ok: false, error: String(err) }),
        ),
      );
      break;
    }
    case "zl:modulesRevoke": {

      if (typeof m.moduleId === "string" && m.moduleId.length > 0) {
        opts.e.waitUntil(
          REG.revoke(m.moduleId).then(
            (r) => opts.reply(r.ok ? { ok: true, revoked: "module" } : { ok: false, reason: r.reason }),
            (err) => opts.reply({ ok: false, error: String(err) }),
          ),
        );
      } else if (typeof m.keyId === "string" && m.keyId.length > 0) {
        opts.e.waitUntil(
          REG.revokeKey(m.keyId).then(
            (r) => opts.reply({ ok: true, revoked: "key", quarantined: r.count }),
            (err) => opts.reply({ ok: false, error: String(err) }),
          ),
        );
      } else {
        opts.reply({ ok: false, error: "bad zl:modulesRevoke" });
      }
      break;
    }
    case "zl:challengeEvent": {
      // Challenge bridge records stage, timing, retries, and redacted errors.
      const ce = m as Record<string, unknown>;
      const stages: ReadonlySet<string> = new Set([
        "BOOTSTRAP_SEEN",
        "ASSET_LOAD",
        "FRAME_HANDSHAKE",
        "SUBMISSION",
        "VERIFY_OUTCOME",
      ]);
      if (typeof ce.stage !== "string" || !stages.has(ce.stage)) {
        opts.reply({ ok: false, error: "invalid challenge stage" });
        break;
      }
      const providers: ReadonlySet<string> = new Set(["recaptcha", "hcaptcha", "turnstile", "unknown"]);
      const outcomes: ReadonlySet<string> = new Set(["200", "403", "429", "other-status", "transport-failure"]);
      const provider = typeof ce.provider === "string" && providers.has(ce.provider) ? (ce.provider as CaptchaProvider) : undefined;
      const outcome = typeof ce.outcome === "string" && outcomes.has(ce.outcome) ? (ce.outcome as CaptchaOutcome) : undefined;
      const errorCode = typeof ce.errorCode === "string" || typeof ce.errorCode === "number" ? ce.errorCode : undefined;
      const src = opts.e.source as { id?: string } | null;
      const clientId = typeof src?.id === "string" && src.id ? src.id : undefined;
      const attemptId = CAPTCHA_TRACE.observe({
        attemptId: typeof ce.attemptId === "string" ? ce.attemptId : undefined,
        clientId,
        provider,
        stage: ce.stage as CaptchaStage,
        outcome,
        errorCode,
        retry: ce.retry === true,
        retryCount: typeof ce.retryCount === "number" ? ce.retryCount : undefined,
        url: typeof ce.url === "string" ? ce.url : undefined,
        note: typeof ce.note === "string" ? ce.note : undefined,
        ts: typeof ce.ts === "number" ? ce.ts : undefined,
      });
      DIAG.emit({
        traceId: attemptId ?? undefined,
        clientId,
        category: "CHALLENGE",
        cause: "challenge",
        severity: errorCode !== undefined ? "warning" : "info",
        stage: "SCRIPT_EXECUTION",
        message: "challenge " + ce.stage + (errorCode !== undefined ? " err=" + String(errorCode) : ""),
        url: typeof ce.url === "string" ? ce.url : undefined,
      });
      opts.reply({ ok: true, attemptId });
      break;
    }
    case "zl:modulesList": {

      opts.e.waitUntil(
        REG.list().then(
          (modules) => opts.reply({ ok: true, modules }),
          (err) => opts.reply({ ok: false, error: String(err) }),
        ),
      );
      break;
      }
  }
}
