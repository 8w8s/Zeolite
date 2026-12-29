# What is Zeolite?

Zeolite is a proxy engine you build into a browser app. Your app is the host. It registers Zeolite's service worker, asks it for a route to some address, and puts that route in an iframe. The proxied site then runs inside your origin, with its requests carried by a relay server.

It is experimental. APIs and wire formats can change between versions.

## The parts

| Part | Where it runs | What it does |
|---|---|---|
| Service worker (`app/src/sw.ts`) | Browser | Catches every request, decides how to handle it, keeps the cookie jar |
| Rewriters (`crates/rewriter`) | Browser, as WASM | Change HTML, CSS and JavaScript so they keep working under a different origin |
| Page bootstrap (`app/src/bootstrap.ts`) | Inside proxied pages | Makes `location`, storage, cookies, sockets and friends report the virtual site |
| Transport (epoxy, WASM) | Browser | Does HTTP and TLS itself, over a WebSocket to the relay |
| Relay (`crates/zeolite-server`) | Your server | Opens TCP and UDP connections and serves the built app |

Because TLS ends in the browser, the relay sees the hostname and port of an HTTPS connection but not its contents. Plain HTTP is readable by the relay.

## A request, start to finish

1. The host asks the engine for a route. It gets back a path under `/j/` that stands for the real address.
2. The service worker sees the fetch for that path and works out the real destination.
3. Rules and policy decide whether it is blocked, passed through or rewritten.
4. The transport sends it to the relay over `/menura/`.
5. The response comes back, gets rewritten if it needs it, and goes to the page. Media is streamed as it is.

## What it isn't

It is not a browser and not a security sandbox on the level of one. Every proxied site shares your origin, and the separation between them is done in JavaScript. Read [limitations](limitations.md) and [security](security.md) before you point it at anything you care about.

## Versions

The workspace is at 3.4.17. The rewriter crate carries its own `VERSION` string that says 3.4.2, so don't use that one to identify a build.
