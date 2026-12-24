# What is Zeolite?

Zeolite is a standalone interception and proxy engine for browser-based hosts. You embed it inside a web app, proxy frontend, or kiosk shell to route browser traffic through a Wisp relay, isolate each proxied site's state, and rewrite only the content that native browser behavior cannot handle on its own.

> Experimental software. Not production-ready. APIs can change.

## Core design rule

Preserve a site's native browser behavior wherever possible, and rewrite only when necessary.

Many browser proxies try to rewrite every script, DOM call, and header indiscriminately. That creates fragile edge cases and breaks modern web apps. Zeolite takes the opposite approach: route traffic cleanly through Wisp, keep native browser framing intact whenever a site allows it, and apply targeted Rust-to-WASM rewriting only on the seams that actually need it.

## How the pieces fit together

Zeolite is split into three main layers:

1. **Browser runtime (`app/`)**
   A TypeScript and Vite runtime built around a Service Worker (`app/src/sw.ts`) and host bootstrap scripts. It intercepts page navigations and subresource fetches, manages virtual origins, cookie jars, storage partitioning, workers, WebSockets, and exposes host-only inspection APIs like Zeolite Doctor and the network inspector.
2. **Rust and WebAssembly crates (`crates/`)**
   Performance-critical parsing, protocol framing, and isolation logic compiled to `wasm32-unknown-unknown` or run natively on the server:
   - `zeolite-server`: the HTTP static host and Wisp v2.1 relay server.
   - `rewriter`: streaming HTML, CSS, and JavaScript URL/module rewriter.
   - `wisp-core`, `wisp-wasm`, `wisp-extensions`: Wisp v2.1 protocol implementation and extensions.
   - `cookies` and `cookies-wasm`: RFC 6265 per-origin cookie jar logic.
   - `adblock`: network and cosmetic filter-list matching.
   - `csp`: Content Security Policy parsing and translation.
   - `seam-wasm`: boundary helpers shared between the runtime and WASM.
   - `config`: shared configuration parsing and validation.
3. **Compatibility and diagnostics suite (`suite/`)**
   Capability scoreboards (`suite/capabilities.mjs`), live site probes (`suite/probe.mjs`), deterministic session replay (`suite/replay.mjs`), and real-Chromium end-to-end tests (`suite/e2e/`).

## Request lifecycle

When a user navigates to a proxied URL inside a host embedding Zeolite:

1. The host creates or targets a route via the [Engine Adapter](engine-adapter.md) and passes configuration through the host-owned control channel.
2. The Service Worker intercepts the fetch, resolves the target origin from the route token, and runs the [Compatibility Policy](policy.md) and [Interception](interception.md) rules.
3. The request travels over a Wisp v2.1 WebSocket tunnel (`libcurl` WASM or `epoxy` rustls/hyper) to `zeolite-server`, which enforces SSRF checks and authentication before opening the upstream TCP connection.
4. Response headers are normalized: `Set-Cookie` is captured into the site's virtual [Cookie Jar](cookies.md), CSP headers are translated, and delivery certainty is tracked by the [Transport Lifecycle](transport-lifecycle.md).
5. HTML, CSS, and JavaScript responses pass through the Rust/WASM rewriters where needed, while binary media and downloads stream through byte-exact.

## Quick start

You need Rust with the `wasm32-unknown-unknown` target, Node.js and npm, and a Chromium browser if you want to run the end-to-end suite.

```bash
cargo check -p zeolite-rewriter -p zeolite-wisp --target wasm32-unknown-unknown
cd app && npm install && npm run check && npm test && npm run build
cd .. && cargo run -p zeolite-server -- --port 6002 --static app/dist
```

The server binds to loopback (`127.0.0.1`) by default and accepts `--port`, `--static`, `--bind`, and `--config`. Never expose `zeolite-server` to a public network without authentication and allowed origins configured. See the [Security Review](security.md) and [Trusted Egress Deployment](trusted-egress-deploy.md) guides before deploying.

To verify your local build against the fixture suite:

```bash
node suite/capabilities.mjs --base http://localhost:6002
node suite/probe.mjs --base http://localhost:6002
```

## Where to go next

- Embedding Zeolite in your own frontend: read the [Integration Guide](integration-guide.md) and [Engine Adapter](engine-adapter.md).
- Deploying a Wisp relay safely: read [Trusted Egress Deployment](trusted-egress-deploy.md) and [Wisp Auth Client](wisp-auth-client.md).
- Checking what works and what does not: read the [Support Matrix](matrix.md) and [Known Limitations](limitations.md).
- Debugging a broken site: start with [Zeolite Doctor](doctor.md), the [Compatibility Debugger](compatibility-debugger.md), and the [Network Inspector](network-inspector.md).
