# Security

## Run the relay safely

Out of the box `zeolite-server` listens on `127.0.0.1` with no authentication. If you expose it without protection, strangers can use it to reach public addresses as you.

On `main` you can't fix that with the server's password, because the bundled client can't log in with it (see [limitations](limitations.md)). Put authentication in front, at your reverse proxy, or keep it private.

The server does not do TLS. Terminate it at the proxy so the app gets `wss://`.

## Origin check

A WebSocket upgrade with an `Origin` header must match `ZL_ALLOWED_ORIGINS`, or the request's own host when that is empty. Upgrades with no `Origin` header are accepted, so the check only stops other websites running in a browser. Scripts and command line clients can leave the header out.

## What the relay refuses to connect to

Loopback, private, link-local, carrier-grade NAT, multicast, reserved and documentation ranges, for IPv4 and IPv6, including IPv4 addresses embedded in IPv6. Also names such as `localhost`, `*.local`, `*.internal`, `*.home.arpa` and cloud metadata hosts.

`ZL_TEST_EGRESS=1` together with `ZL_TEST_ALLOW_PRIVATE_DESTS=1` switches this off. Those are for tests. Never set them in production.

Static file serving returns 404 for dotfiles, `Cargo.toml`, `target` and similar.

## Settings

| Variable | Meaning |
|---|---|
| `ZL_BIND`, `PORT` | Listen address, default `127.0.0.1:6002` |
| `ZL_STATIC` | Directory to serve, default `app/dist` |
| `ZL_ALLOWED_ORIGINS` | Comma separated origins allowed to open the relay |
| `ZL_FRAME_ANCESTORS` | Sets the `frame-ancestors` policy |
| `ZL_WISP_USER`, `ZL_WISP_PASSWORD` | Password auth, both or neither |
| `ZL_WISP_ED25519_HEX`, `ZL_WISP_KEY_USER` | Key auth |
| `ZL_DNS` | `quad9` (default, over HTTPS), `cloudflare` or `system` |
| `MAX_CONNECTIONS` | Default 256 |
| `MAX_CONNECTIONS_PER_IP` | Default 0, meaning no limit |
| `TRUSTED_PROXY_HOPS` | How many proxies to trust for the client address |

The same settings can come from a KDL file given with `--config` or `ZL_CONFIG`.

After 10 failed logins from one address, that address is blocked for 30 seconds, doubling up to 10 minutes. Behind a reverse proxy, set `TRUSTED_PROXY_HOPS` or every user shares one address.

## Keep your app's secrets elsewhere

Proxied sites run on the origin that serves the engine. Don't serve your own account pages, tokens or admin tools from it. Give the engine a separate origin and frame it.
