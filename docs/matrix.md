# Support and limitation matrix

Every row states what ships today, verified against the codebase and test suite.

- **supported**: implemented, wired through the service worker or server, and covered by tests.
- **partial**: implemented with documented limitations.
- **not supported**: absent by design, not faked.

| Feature | Status | Notes and limits |
| --- | --- | --- |
| CSP translation + engine enforcement | partial | Upstream CSP/CSP-RO headers and meta tags are stripped by default. Behind the opt-in `cspTranslation` flag, a deny-only subset (`object`, `base-uri`, `form-action`, `worker`, `frame`, `child 'none'`) is browser-enforced, while origin/path/`'self'` source lists are enforced at the fetch seam (`app/src/csp-enforce.ts`) against decoded upstream URLs. Nonce/hash/`strict-dynamic`, report-only, inline/eval, and cache-hit documents are ungated (see [Known Limitations](limitations.md)). |
| Subresource integrity | partial | The rewriter strips `integrity` attributes and verifies fresh script/stylesheet subresources over raw upstream bytes (SHA-256/384/512) before transforms, blocking tampered bodies with 500 `no-store` + `x-zl-sri`. Registry is memory-only per client; cached transformed scripts record without blocking. |
| Import maps | partial | The WASM rewriter rewrites import map values to engine routes (256 KiB parse cap) so page modules resolve natively. The engine also tracks each document's merged import map to emulate bare-specifier resolution for module workers at the serve seam (up to 8 MiB worker body cap). |
| Streaming HTML rewriting | supported | Chunked through a `TransformStream` with no full-body buffering. Raw `<script>`/`<style>` blocks are bounded by a 2 MiB `RAW_PASS_CAP`, switching to verbatim passthrough fail-open above the cap. |
| Streaming CSS rewriting | supported | `url()` references rewritten. Inline `<style>` blocks rewrite inside the HTML stream; standalone stylesheets stream chunk by chunk. |
| JS rewriting | partial | Rust/WASM `JsRewriter` runs on scripts and inline handlers. Token-level decisions surface to opt-in tracing as fixed-vocabulary `(pass, decision, count)` tuples with zero page data. |
| Frame-buster neutralization | supported | `js::antiframe` folds framed-detection guards and sinks `top.location` writes into `self.zl_antiframe` on every script body and inline event handler. |
| Opaque URL passthrough | supported | `blob:` and `data:` URLs are never rewritten; `isOpaqueUrl` guards the fetch path. |
| Nested-route unwrap at decode | supported | Decoded destinations that are themselves engine routes are unwrapped (bounded to 8 layers) before transport. |
| Rotatable route prefix (`b64u` only) | supported | `zl:config` rotates the route prefix at runtime and persists across service worker restarts. Only `b64u` is accepted. |
| Range-aware page cache | supported | Stored 200 entries answer `Range` requests with 206 slices. `Vary` responses store normalized selecting headers (`Vary: *` stays uncacheable). Entry cap is strictly bounded. |
| Conditional revalidation | supported | Stored entries retain `ETag`/`Last-Modified` validators, send `If-None-Match`/`If-Modified-Since`, and refresh on 304. `no-cache` entries revalidate before every use; `no-store` is never stored. |
| Escaped same-origin fetch reroute | partial | Same-origin non-asset requests from a rewritten page reroute against the origin recovered from the request referrer. Requests without a decodable referrer pass through. |
| Cross-origin subresource routing | supported | Foreign-origin `http(s)` requests from proxied clients route through the full pipeline (SSRF, header surgery, cookie jar, rewriter, netLog). CORS preflights are answered locally by the engine. |
| Wisp v2.1 transport | supported | All proxied traffic rides the Wisp hop with client-side TLS termination (`libcurl` WASM or `epoxy` rustls/hyper), including close-delimited empty-body response handling. |
| Runtime WebSocket bridge | supported | Page WebSockets bridge through the service worker with per-origin `Origin`, jar cookies, and UA. Stalled opens fail cleanly after 20 s with code 1006. |
| `ws://` WebSocket targets | supported | Passed through as plaintext over the Wisp tunnel without forcing `wss://`. |
| WebRTC (`RTCPeerConnection`) | not supported | Deleted by the bootstrap navguard (including `webkitRTCPeerConnection`) because ICE/STUN negotiates direct peer paths that bypass the proxy. Reported via `zl:ping` as `webrtc: "unavailable"`. |
| Virtual origins + per-origin cookie jars | partial | RFC 6265 parsing (`Domain`, `Path`, `Secure`, `HttpOnly`, `SameSite`). Redirect-hop `Set-Cookie` headers are captured up to 10 hops. `SameSite` enforcement is opt-in via `zl:sameSite`. |
| `document.cookie` virtualization | partial | Per-origin, synced to the service worker over a transferred port with jar pushes on `Set-Cookie`. Direct local JS cookie deletions are eventually consistent. |
| `localStorage` / `sessionStorage` scoping | supported | Scoped per virtual origin using the same FNV1a36 site id as cookie jars. |
| IndexedDB virtualization | supported | Database names prefixed per virtual origin via `defineProperty` shims; `databases()` filters and strips prefixes where supported by the host browser. |
| Cache API virtualization | supported | `open`, `delete`, `has`, `keys`, and `match` scoped per virtual origin via `defineProperty` shims. |
| Storage event isolation | supported | Re-dispatches only same-virtual-site `storage` events with stripped keys and scoped `storageArea`. |
| `BroadcastChannel` isolation | supported | Channels move onto site-prefixed names while keeping the page's visible `.name`. |
| `window.name` scoping | supported | Scoped through site-scoped `sessionStorage` while seeding frame element names for named-frame lookups. |
| `cookieStore` | facade | Promise-based facade over `zl:docCookie` omitting `HttpOnly` records and ignoring page-supplied `Domain`. Not available inside workers. |
| `postMessage` cross-window origin | partial | Virtual sites share the real engine origin in `event.origin`; control-plane `zl:` messages never ride `postMessage`. Nested frame `event.source` identity converges with `iframe.contentWindow`. |
| Adaptive rewriting and recovery | opt-in | Off by default (`adaptive-transit` / `adaptiveTransit`). Tracks bounded per-origin literal-pass throw counts (512 origins, 7-day TTL) and skips only the literal pass on corroborated failures on subsequent navigations. |
| Worker virtualization | supported | Dedicated, shared, module, and page-created `blob:` workers receive the worker prelude (`importScripts` routing, WebSocket bridge, fingerprint profile, and module specifier rewriting). |
| Navigation escape boundary | partial by platform | Navguard shims anchors, forms, `setAttribute`, parser insertions, and open shadow roots. `location.href`/`assign()`/`replace()` writes, closed shadow roots, and sandboxed cross-origin child frames remain outside page-side reach without a privileged host hook (see [Integration Guide](integration-guide.md)). |
| Engine-route CORS surgery | supported | Upstream `Access-Control-*` headers are replaced with engine-origin CORS facts (`*` uncredentialed, engine origin + credentials when credentialed). |
| `srcdoc` iframe subresources | supported | `srcdoc` HTML is rewritten like nested HTML. On modern Chromium builds where `about:srcdoc` is a service worker client, subresources ride the engine end to end. `about:blank` documents written via `document.write` bypass the service worker. |
| `srcset` `data:` candidates | supported | Opaque `data:` candidates stay byte-exact while `http(s)` candidates rewrite to engine routes. |
| Engine error page | supported | Failed navigations return a minimal engine-owned error page with category (`dns`, `tls`, `timeout`, `blocked`, `route`, `stream`), retry button, and `zl-error` metadata without printing target URLs. |
| Service worker registration for proxied sites | partial | `register()` spawns an isolated guest realm in a `DedicatedWorker` with `install`/`activate`/`fetch` events, 5 s `waitUntil` budget, bridged `fetch()`, and session-scoped caches. Limits: 250 ms fetch dispatch budget, no `clients.matchAll()`, no `controller`/`controllerchange`, no push, and no page messaging (see [Workers](workers.md)). |
| Download registry | supported | Counting passthrough with filename detection, cancellation, and IndexedDB persistence across service worker restarts. No resume. |
| Session export/import | supported | AES-256-GCM + PBKDF2-SHA256 (120k iterations) with `replace` and `merge` import modes. |
| Fingerprinting resistance | partial | Consistent profile across navigator, screen, Date/Intl, canvas, and WebGL in documents and workers, mirrored onto upstream headers. Fixed-offset timezone with no DST simulation. |
| Session recording + replay | supported | Deterministic `zlRecord` artifacts comparing reachability, status class, URL shape, WebSocket lifecycle, and cookie-jar shape. Bodies and secrets are never recorded. |
| Opt-in rewrite tracing | supported | 512-decision ring with zero allocation when off. |
| Network inspector | supported | 256-entry ring with delta polling and request initiator labels. |
| Diagnostics | supported | 512 events, 256 trace references, one trace ID per request, automatic secret redaction. |
| SSRF / destination protection | supported | Local names blocked pre-DNS; resolved IPs re-checked pre-connect (loopback, private, link-local, metadata, ULA blocked). |
| WebExtension compatibility | partial | Runtime for content scripts, storage, tabs, messaging, alarms, permissions, webNavigation, webRequest, management, menus, scripting, browsingData, declarativeNetRequest, and bookmarks. Member-by-member status in [Firefox API Gaps](firefox-api-gaps.md). |
| Extension background pages (MV2) | partial | Inline and external classic scripts execute in document order in the background sandbox without a DOM. |
| Embedded `window.open` returns | partial | Routed popups return an opaque facade (`pid`, `close()`, `focus()`, `postMessage()`) when an embedder is registered, or `null` when fail-closed. |
| SPA routing | supported | Covered by client runtime and unit tests. |

Bounded rings by design: 256 network-log entries, 512 tracing decisions, 512 diagnostic events, and a 512 KB interception body cap (`BODY_LIMIT` in `intercept.ts`).

## Hybrid location policy

SiteConfig `legacy`, `hybrid`, and `off` controls share owner-page policy across inline and external scripts with bounded AST work and reason diagnostics. See [Hybrid Location Rewrite](hybrid-location-rewrite.md).
