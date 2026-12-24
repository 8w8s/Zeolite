# Engine adapter

## How a host loads Zeolite

A host embeds Zeolite as a full-page iframe pointing at the engine origin. The engine owns its origin because its service worker must control every proxied request.

Legacy embed URL:

```
https://<zeolite-host>/?url=<encoded-target>
```

`app/src/main.ts` brings up the engine via the adapter, rehydrates persisted per-site toggles, and navigates the frame to the encoded route.

The `?url=` embed is on a deprecation path because it exposes a plaintext destination in a browser-visible URL. Hosts adopting opaque navigation handles send `zl:config { navHandles: true }`, request `zl:navHandle { dest }` from the service worker, and navigate the frame to the returned `/__zl_navh__/<keyed token>` route instead. While `navHandles` is off or unset, the legacy `?url=` embed continues to work.

One contract detail every embedder must keep: the engine's service worker is registered as an ES module worker:

```js
navigator.serviceWorker.register("/sw.js", { scope: "/", type: "module" });
```

`sw.js` shares chunks with `main.js`, so classic registration fails at script evaluation and Chromium 91+ is required. Page- and worker-facing artifacts (`bootstrap.js`, `worker-prelude.js`, `finder.js`) are compiled as classic single-file IIFE scripts because classic `<script src>` tags and classic workers cannot parse ESM syntax.

## JavaScript adapter

Implemented in `app/src/engine.ts` (`ZeoliteEngine`):

```ts
export interface ZeoliteEngine {
  init(config: EngineConfig): Promise<boolean>;
  navigate(target: string): string;
  navigateOpaque(target: string): Promise<string>;
  setSiteRoute(site: string, enabled: boolean): Promise<void>;
  teardown(): Promise<void>;
}

interface EngineConfig {
  wispUrl?: string;       // default wss://<origin>/wisp/
  pathScheme?: "b64u";    // fixed to b64u
  pathPrefix?: string;    // default "/j/"
  profile?: string;       // cookie jar profile, default "default"
  httpsUpgrade?: boolean; // opt-in: upgrade http:// destinations before fetching
  navHandles?: boolean;   // opt-in: refuse plaintext ?url= embed
  strictOpacity?: boolean; // opt-in: refuse keyless mints instead of legacy fallback
}
```

## Control plane (SW postMessage protocol)

Messages carry a `MessageChannel` reply port; every operation is acknowledged. The live handler lives in `app/src/sw.ts`. Adapter-relevant verbs:

| Message | Payload | Effect |
| --- | --- | --- |
| `zl:ping` | none | Liveness probe returning version, degraded state, route shape, flags, and custody mode (`keyed`/`legacy`). |
| `zl:config` | `prefix`, `httpsUpgrade?`, `navHandles?`, `strictOpacity?` | Rotate route prefix and toggle opt-in flags at runtime; `scheme` is fixed to `"b64u"`. |
| `zl:mint` | `dest` | Mint an opaque route (`{ ok, route, codec }`) using the worker-held key. With `strictOpacity` enabled and no key available, refuses with a named reason. |
| `zl:navHandle` | `dest` | Host-only. Mint a short-lived (120 s) stateless initial-navigation handle (`/__zl_navh__/<keyed token>`). Refuses if no route key is available. |
| `zl:adblock` | `enabled` | Global toggle for `/rules.kdl` and Ghostery network blocking. |
| `zl:rules` | `ua`, `rules` | Host-app per-site adblock and User-Agent overrides (`rules.ts`). |
| `zl:jarProfile` | `profile` or `null` | Switch the cookie jar to a throwaway session profile. |
| `zl:getJars` | none | Host-only. Enumerate jar profiles and per-origin cookie records. |
| `zl:clearJar` | `profile`, `origin` | Host-only. Clear a jar profile or a single origin inside it. |
| `zl:listMenus` | `extId?` | List registered context-menu items for enabled extensions. |
| `zl:downloadState` | `id`, `status`, `received?`, `size?`, `error?` | Report host download handoff state back to the extension downloads registry. |
| `zl:notifyEvent` | `extId`, `msg` | Report notification interactions (`onClosed`, `onClicked`, `onButtonClicked`) back to the extension. |
| `zl:openExtPage` | `extId`, `which?` | Host-only. Resolve an extension's `options` or `popup` page and mint a 5-minute rooted page token. |
| `zl:siteRoute` | `site`, `enabled` | Per-site interception toggle (returns 403 when disabled). |
| `zl:teardown` | none | Drop all service worker caches and unregister `/sw.js`. |
| `zl:find` | `dest`, `cmd`, `pattern`, `options` | In-page find in the addressed proxied document using the CSS Custom Highlight API where available. |
| `zl:loadState` | `host?` | Host-only. Count of in-flight upstream requests (TTFB semantics) plus active rewrite streams. |

Page-internal messages sent by the injected bootstrap include `zl:wsOpen` (bridging page WebSockets with per-origin `Origin`, jar cookies, and UA) and `zl:docCookie` (per-origin `document.cookie` sync).

## Isolation guarantees

- Storage: proxied site data is namespaced `zl:<sitehash>:` per site through the per-window shim. Treat this as namespacing rather than a hard security boundary: same-origin proxied script can reach an unwrapped storage factory through `window.parent` or an `about:blank` iframe on the engine origin.
- Host-app traffic: the service worker routes foreign-origin requests only for proxied clients. The embedding host's own cross-origin calls keep the direct browser path.
- Teardown: `teardown()` unregisters `/sw.js` and deletes every cache it owned.
- Session transfer: use the encrypted service worker `zl:exportSession` / `zl:importSession` control-plane messages (see [Session Export and Import](session.md)).

## Keepalive and reconnect

There is no client-side heartbeat. The vendored `libcurl` transport multiplexes streams over one WebSocket and reconnects on the next request if the socket drops; failed page fetches surface loudly rather than hanging.

## Registered embedder page messages

A trusted host registers its HTTPS origin with `zl:embedderOrigin` on boot and after worker replacement. Embedded pages query `zl:getEmbedder` and post structured events only to that registered parent origin. Hosts must validate both `event.origin` and `event.source`:

- `{ lb: "nav", data: { url, title, clientId, favicon } }`: synchronizes page metadata.
- `{ lb: "navigate", data: { href, newTab: true, clientId } }`: requests a new host tab (or `{ href: "", newTab: true, blank: true, clientId }` for a blank popup).
- `{ lb: "popupClose" | "popupFocus" | "popupMessage", data: { pid, name, msg?, targetOrigin? } }`: facade operations correlated by opaque `pid`, with `targetOrigin` normalized before sending.

Handled `window.open()` calls in embedded mode return an opaque facade or `null` rather than a native `WindowProxy`. Standalone top-level pages keep native popup behavior.
