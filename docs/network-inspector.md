# Network inspector

`/devtools.html` on the engine origin is the network inspector page. It is served by the engine and controlled by the same service worker, so it talks to the engine through the service worker control plane.

## How it works

1. The service worker keeps a fixed-size ring buffer (256 entries) of every proxied request: timestamp, method, engine-local path, real destination, status, time-to-response-headers in ms, and any error string when the upstream fetch failed. Foreign-origin requests from proxied pages are recorded as proxied traffic; CORS preflights answered locally log `"cors-preflight: answered by engine"` with transport `"engine"`. Passthrough rows (`"passthrough: cross-origin"`, transport `"browser"`) represent host-app and unattributable traffic only.
2. The page polls `{ type: "zl:getNetLog" }` once per second over a `MessageChannel` and renders a sortable table. Polling avoids extra service worker fan-out, and inactive tabs simply skip updates.
3. Click column headers to sort or reverse. Errors are highlighted and status classes are color-coded by first digit.

## Limits

- The log is in-memory only and resets when the service worker is reclaimed.
- Timing measures time-to-response-headers, not full body download.
- Response bodies are not captured by default because the rewriter streams them. Outgoing request bodies are captured only when a host enables the opt-in `zl:config` toggle `bodyCapture` (default off): each dispatched request records the first 16 KB of the upstream body, UTF-8 decoded non-fatally and redacted before entering the ring. One-shot stream uploads over the replay cap are skipped.
- Raw body mode (host-only, memory-only, off by default): a host page arms `zl:config` `netlogRawArm`, waits through a mandatory 5-second delay, and sends `netlogRaw: true` with the `netlogRawAck` phrase. While enabled, upstream responses are teed up to 64 KB pre-rewrite and ring reads skip redaction. Strict privacy mode refuses raw body mode.
- The DOM/CSS inspector provides a bounded tree snapshot, computed styles, a redacted console ring, CSSOM-only element highlighting, and a capped view of page `localStorage`/`sessionStorage`, host-gated per session. Strict privacy mode (`zl:privacy`, host-only, memory-only) refuses the inspector, network log, diagnostics ring, request-scoped exporter, and CAPTCHA trace while Zeolite Doctor continues to answer.
