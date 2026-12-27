# Zeolite Integration

Embed Zeolite by serving the built `app/dist/` bundle on the shell origin and pointing the Service Worker + bootstrap at your Menura relay endpoint (or a Wisp server using Menura WISP mode).

## Entrypoints (`app/dist/`)
- `bootstrap.js` — injected into rewritten documents to virtualize `location`, history, `document.cookie`, and navigation hooks.
- `worker-prelude.js` — Service Worker / dedicated worker prelude for rewritten worker scripts.
- `rewrite-worker.js` — off-thread WASM HTML/JS/CSS rewriter worker.
- `finder.js`, `lazy-shims.js`, `dominspect.js`, `cosmetics-runtime.js` — optional runtime shims loaded on demand.

## Transport & Auth
- Zeolite is Menura-first (`zl:menuraPrimary` / `ZL_MENURA_URL`), negotiating `wisp+menura` first. To connect to a standard Wisp server (`crates/zeolite-server` or any Wisp v2.1 server), enable Menura WISP mode (`wispMode: true` or `transport: "wisp"`).
- When Wisp auth is enabled, pass signed bearer/query credentials via the host's `/wispauth` endpoint before opening the Wisp WebSocket.

## Cookies, Storage & Workers
- Virtual cookies are stored per-origin in IndexedDB (`app/src/cookies.ts` + `crates/cookies-wasm`) and projected into `document.cookie` and outgoing `Cookie` headers.
- `localStorage` / `sessionStorage` are partitioned by virtual origin inside the host origin.
- Dedicated, shared, and service workers are rewritten through `worker-prelude.js`.
