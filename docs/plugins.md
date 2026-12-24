# Plugin API

Chromium does not support dynamic `import()` inside the service worker, so plugins are compiled into the service worker bundle at build time through static imports. The registry lives in `app/src/plugins/registry.ts`; there is no runtime script loading from external origins or paths. A `plugins` entry naming an unregistered module is ignored and emits one `UNSUPPORTED` diagnostic per worker lifetime (a throwing `register()` degrades the same way with a `RUNTIME` warning).

A plugin is a TypeScript module in `app/src/plugins/` that exports `register(hooks)`, listed in a site's `plugins` child node in `siteconfig.kdl` and added to the registry:

```kdl
site "example.com" {
  plugins "sample-observer"
}
```

```ts
// app/src/plugins/sample-observer.ts
import type { PluginHooks } from "../plugins";
import { DIAG } from "../diag";

export function register(hooks: PluginHooks) {
  hooks.onRequest(({ url, headers }) => {
    if (url.startsWith("https://example.com")) {
      return { headers: { ...headers, "x-plugin": "demo" } };
    }
  });
  hooks.onResponse(({ url, status }) => {
    DIAG.emit({ category: "RUNTIME", severity: "info", message: "saw " + status + " " + url });
  });
}
```

## Contract

- `onRequest({ url, headers })` runs after header surgery and is awaited before the upstream send. Return `{ headers }` to replace request headers, or return `undefined` to leave them unchanged.
- `onResponse({ url, status, headers })` is a best-effort observer: header edits are ignored, the engine fires it without awaiting, and a throwing hook is isolated from the request path. It runs after hostile headers are stripped and cannot delay a response.
- `register(hooks)` runs once per plugin per worker lifetime; the resolved hook set is memoized.
- Hooks cannot read or rewrite bodies. Plugins are header and decision points; body rewriting belongs to the rewriter.
- Plugin code must not touch engine storage, the Wisp connection, or the rewriter directly.

## Scope and limits

A plugin only sees requests for sites whose rule lists it, using the real destination URL rather than the engine-local path. It cannot cancel a request (use a `block` rule) or inject scripts (use an `inject` rule).

## First-party signed modules (experimental)

Alongside the static registry, Zeolite includes an experimental signed-module runtime: a host can install a first-party module bundle via `zl:modulesInstall`, stored in IndexedDB. Each bundle carries a manifest (id, version, engine range, typed permissions, entry and file hashes) and an Ed25519 signature verified against a compiled-in signer key behind the host-only control gate. At boot, the engine re-verifies every installed module and fails closed if verification fails. `zl:modulesRevoke` unbinds a module or quarantines a signer key (`keyId`), and `zl:modulesList` returns installed summaries. Stream hooks (`onResponseStream`), host management UI, and `storage:site` / `spoof:configure` grants remain unimplemented.

## Deployment

Static plugins ship inside `sw.js` through the Vite build: add the module, register it in `app/src/plugins/registry.ts`, rebuild, and publish `dist`. Files served under `/plugins/` are not dynamically loaded.
