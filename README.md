# Zeolite

```
  _____              ___ __
/__  /  ___  ____  / (_) /____
  / /  / _ \/ __ \/ / / __/ _ \
 / /__/  __/ /_/ / / / /_/  __/
/____/\___/\____/_/_/\__/\___/
```

A standalone interception and proxy engine for browser-based hosts.

> Experimental software. APIs and wire formats may change.

## Overview

Zeolite is a reusable proxy engine for web apps, proxy frontends, and embedded browser shells. It routes traffic over a Wisp relay, isolates per-site state, and rewrites HTML, CSS, and JS in Rust/WASM where native browser behavior falls short.

## What works

- **Wisp v2.1 transport**: handshake, TCP CONNECT, bidirectional relay, upstream status preservation, Set-Cookie relay, and media/download streaming (`suite/capabilities.mjs`).
- **Rust-to-WASM rewriters**: streaming HTML/CSS rewriting, JS URL and module transforms, and pre-execution location rewriting ([details](docs/hybrid-location-rewrite.md)).
- **Delivery tracking**: transport failures are classified as `definitely-not-delivered`, `delivered-response`, or `delivery-unknown`, so non-idempotent requests are not auto-retried blindly ([policy](docs/transport-lifecycle.md)).
- **Site isolation**: virtual origins, per-site cookie jars, separated storage, and guest-realm service workers.
- **Pluggable transports**: libcurl (WASM) and epoxy (rustls + hyper), with server-side SSRF and auth checks.
- **Relay profiles**: Menura (`transport: menura`) by default — negotiating the `wisp+menura` subprotocol and extension `0x48 NATIVE` — with standard Wisp v2.1 mode (`transport: wisp`) still supported.
- **WebExtension APIs**: partial Firefox-compatible subset ([gaps](docs/firefox-api-gaps.md)), plus downloads, WebSockets, and session import/export.
- **Diagnostics**: scoped logs with secret redaction, compatibility debugger, and record/replay tools.

## Known limits

- **CAPTCHA**: tested with Google reCAPTCHA and Anubis proof-of-work. Not a general Cloudflare bypass or CAPTCHA solver.
- **Service workers**: partial support via an isolated guest realm with install/activate/fetch, bounded `waitUntil`, bridged fetch, and session-scoped caches (`suite/e2e/guest-sw.mjs`). No client enumeration, controller events, push, or page messaging ([details](docs/workers.md)).
- **`window.location`**: `window.location` is `LegacyUnforgeable`, so direct reads outside rewritten scripts still rely on route-shaped workarounds.
- **Egress**: sites that block datacenter IP ranges will still reject requests from datacenter hosts.
- **Rewriting**: complex or dynamic scripts that cannot be safely rewritten fall back conservatively.

See the [support matrix](docs/matrix.md) and [limitations](docs/limitations.md) for details.

## Quick start

Requirements: Rust with the `wasm32-unknown-unknown` target, Node.js/npm, and Chromium for the e2e suite.

```bash
cargo check -p zeolite-rewriter -p zeolite-wisp --target wasm32-unknown-unknown
cd app && npm install && npm run check && npm test && npm run build
cd .. && cargo run -p zeolite-server -- --port 6002 --static app/dist
```

The server binds to loopback by default and accepts `--port`, `--static`, `--bind`, and `--config`. Configure auth and allowed origins before exposing it on a network ([security](docs/security.md)).

```bash
node suite/capabilities.mjs --base http://localhost:6002
```
