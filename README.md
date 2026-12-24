# Zeolite

```
  _____              ___ __
/__  /  ___  ____  / (_) /____ 
  / /  / _ \/ __ \/ / / __/ _ \
 / /__/  __/ /_/ / / / /_/  __/
/____/\___/\____/_/_/\__/\___/ 
```

**A standalone interception and proxy engine for browser-based hosts.**

> Experimental software. Not production-ready. APIs can change.

## What is Zeolite?

A reusable engine for web apps, proxy frontends, and kiosk shells. It routes traffic through a Wisp relay, isolates site state, and rewrites content where native browser behavior is not enough.

One rule drives the design: preserve the site's native behavior wherever possible, rewrite only when necessary.

## Real today

Gated by the repo's own tests. Run them yourself, commands below.

- Wisp v2.1 transport: handshake, TCP CONNECT, byte-exact bidirectional relay, upstream statuses preserved, Set-Cookie relay, and media and download bytes intact (`suite/capabilities.mjs`, 14 rows).
- Rust-to-WASM rewriters driven by the service worker: streaming HTML/CSS, JS URL and module transforms, and hybrid pre-execution location rewrite. Per-origin gated, size capped, fail-open ([details](docs/hybrid-location-rewrite.md)).
- Delivery certainty: every transport failure is `definitely-not-delivered`, `delivered-response`, or `delivery-unknown`. POST/PATCH with unknown delivery is never auto-retried ([policy](docs/transport-lifecycle.md)).
- Site isolation: virtual origins, per-site cookie jars, separated storage, and guest-realm service workers.
- Transport engines: libcurl (WASM) and epoxy (rustls + hyper), with different TLS fingerprints. SSRF and auth are enforced server-side: loopback CONNECT refused, keyless clients rejected.
- Relay profiles: stock Wisp v2.1 is the default primary relay. A menura profile (`zl:wispPrimary` carrying `transport: menura`, persisted as the `wisp-transport` route-config prop) offers the `wisp+menura` subprotocol and announces extension `0x48 NATIVE` in the client INFO. It changes negotiation, never the wire: a relay that ignores the extension gets plain Wisp behaviour.
- WebExtension APIs, tracked member-by-member against Firefox, with every gap explained ([gaps](docs/firefox-api-gaps.md)). Downloads, WebSockets, and session import/export.
- Diagnostics: scoped logs with secret redaction, debugger, record/replay, and two scoreboards.

## Partial or not real

Read this before deploying. The engine surfaces real errors rather than masking them.

- CAPTCHA: rendering and interaction are verified for Google reCAPTCHA and Anubis proof-of-work. This is not a universal CAPTCHA solver or a Cloudflare bypass. Per-stage challenge tracing is open work.
- Service workers: partial. `register()` spawns the site's worker script in an isolated guest realm with install/activate/fetch events, bounded `waitUntil`, bridged fetch through the engine pipeline, quota-bounded caches, and update/unregister lifecycle. Accepted in real Chromium (`suite/e2e/guest-sw.mjs`). Limits: cache-hit-speed answers only (250 ms dispatch budget), session-scoped caches, no client enumeration, no controller or controllerchange events, no push, and no messaging into virtual pages ([details](docs/workers.md)).
- Location: `window.location` is LegacyUnforgeable. Page-level reads of `location.pathname`, `search` and `origin` cannot be intercepted by a shim. The hybrid rewrite fixes script-source reads on gated origins only; everything else keeps route-shaped workarounds with known seams.
- Egress: sites that bot-wall datacenter IP ranges can fail from datacenter deployments regardless of the engine. The probe scoreboard marks these rows `egress-gate`. That is an environment fact, not an engine defect.
- Rewriting: some page scripts and navigation patterns cannot be rewritten or virtualized reliably. When the literal rewriter cannot rewrite a script safely, it falls back conservatively and logs the fallback.
- WebExtension APIs: a subset. Isolated extension worlds are partial or unsupported.

Feature-by-feature: [support matrix](docs/matrix.md), [limitations](docs/limitations.md).

## Quick start

You need Rust with the `wasm32-unknown-unknown` target, Node.js/npm, and a Chromium browser for the e2e suite.

```bash
cargo check -p zeolite-rewriter -p zeolite-wisp --target wasm32-unknown-unknown
cd app && npm install && npm run check && npm test && npm run build
cd .. && cargo run -p zeolite-server -- --port 6002 --static app/dist
```

The server binds to loopback by default and parses `--port`, `--static`, `--bind`, and `--config`. Do not expose it to a network without auth and allowed origins configured ([security review](docs/security.md)).

```bash
node suite/capabilities.mjs --base http://localhost:6002
node suite/probe.mjs --base http://localhost:6002
```

The capabilities suite needs `ZL_TEST_ALLOW_PRIVATE_DESTS=1` and `ZL_TEST_EGRESS=1` on the base server.

Full documentation lives in the [Zeolite Wiki](https://8w8s.github.io/Zeolite/) and `docs/` (start with [overview](docs/overview.md)): engine adapter and integration guide, plugin API, policy, cookies, session, storage, websocket, workers, recording, tracing, fingerprint, downloads, error pages, network inspector, performance, and versioning.

## Contributing

Issues and PRs are welcome. Include the site or feature, your browser and runtime, repro steps, and diagnostics. Never paste cookies, tokens, or other secrets into logs.

## License

AGPL-3.0-only. See [LICENSE](LICENSE).
