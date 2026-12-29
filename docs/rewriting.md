# Rewriting

A page written for `https://example.com` has to run from your origin and still work. Zeolite changes it before it runs and while it runs.

## Before the page runs

The service worker rewrites responses using Rust compiled to WASM:

- HTML is rewritten as it streams: links, forms and resource addresses point back through the engine, and the bootstrap script is injected.
- CSS has its URLs rewritten.
- JavaScript has module imports and reads of `location` rewritten. If a script can't be changed safely, it is left as it was.

Routes look like `/j/` followed by an encoded token. The prefix is configurable.

## While the page runs

The bootstrap replaces the APIs that would give away the real origin or skip the engine: history and navigation, `document.cookie`, storage, `postMessage`, `fetch`, `WebSocket`, workers. Worker scripts get the same treatment through `worker-prelude.js`.

## Per-site tuning

Three KDL files in [`app/public`](https://github.com/8w8s/Zeolite/tree/main/app/public) change behavior without a code change:

| File | Controls |
|---|---|
| `rules.kdl` | Hosts to block or allow |
| `policy.kdl` | Which requests skip rewriting |
| `siteconfig.kdl` | Compatibility switches for individual sites |

When a site breaks, `siteconfig.kdl` is usually where the fix goes. `zl:siteRoute` turns the engine off for one site, which tells you quickly whether rewriting is the cause.
