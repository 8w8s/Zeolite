# Integration guide

This gets a relay running and a site loading in an iframe.

## Build

You need Rust with the `wasm32-unknown-unknown` target, `wasm-pack`, Node.js and npm.

`npm run build` alone is not enough. The app imports four WASM packages and a transport binary that are not checked into the repository, so build and fetch those first:

```bash
for c in rewriter:rewriter_wasm seam-wasm:seam_wasm adblock:adblock_wasm cookies-wasm:cookies_wasm; do
  dir=${c%:*}; name=${c#*:}
  wasm-pack build crates/$dir --target web --release --out-name $name
  mkdir -p app/src/$name && cp crates/$dir/pkg/$name* app/src/$name/
done

mkdir -p app/public/epoxy
base=https://github.com/8w8s/epoxy-tls/releases/download/zeolite
for f in epoxy.js epoxy.wasm SHA256SUMS; do curl -fsSL -o app/public/epoxy/$f $base/$f; done
(cd app/public/epoxy && sha256sum -c SHA256SUMS)

cd app && npm install && npm run build && cd ..
cargo run --release -p zeolite-server -- --port 6002 --static app/dist
```

Open `http://localhost:6002/?url=https://example.com`. The page in `app/dist` is a minimal host that loads whatever you put in `url`.

## Embed it in your own app

Serve the contents of `app/dist` from your app's origin. The service worker has to be at `/sw.js` with scope `/`; `zeolite-server` sends the headers for that. `ZeoliteEngine` is not one of the built files, so compile [`app/src/engine.ts`](https://github.com/8w8s/Zeolite/blob/main/app/src/engine.ts) into your app from source.

```ts
import { ZeoliteEngine } from "./engine";

const engine = new ZeoliteEngine();
if (!(await engine.init())) {
  // the worker is not controlling the page yet: reload once
}
frame.src = await engine.navigateOpaque("https://example.com");
```

`init()` accepts `pathPrefix` (default `/j/`), `httpsUpgrade`, `spoolUploads` and `turnRelay`.

The demo host in [`app/src/main.ts`](https://github.com/8w8s/Zeolite/blob/main/app/src/main.ts) also handles the one-time reload and starts a pool of rewrite workers. Copy from it.

## Use a relay on another host

The transport connects to `/menura/` on the same host as the page. To change it, send the worker a `zl:menuraPrimary` message with a `ws://` or `wss://` URL.

## Talking to the engine

Everything else is a message to the service worker with a `type` that starts with `zl:`. The list lives in [`app/src/control.ts`](https://github.com/8w8s/Zeolite/blob/main/app/src/control.ts). Some common ones:

| Message | Use |
|---|---|
| `zl:config` | Path prefix, feature switches, TURN relay |
| `zl:siteRoute` | Turn the engine on or off for one site |
| `zl:adblock`, `zl:rules` | Blocking and per-site overrides |
| `zl:getJars`, `zl:clearJar`, `zl:jarProfile` | Cookies and profiles |
| `zl:exportSession`, `zl:importSession` | Move state between browsers |
| `zl:teardown` | Close sockets and clear cookies |

The message protocol is internal and changes without notice. Pin a commit.
