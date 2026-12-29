# Transport

The browser side is epoxy, a Rust HTTP client compiled to WASM (rustls and hyper). It speaks Wisp over a WebSocket to `/menura/`. Menura is Zeolite's name for Wisp plus a few additions of its own. The libcurl transport was removed. You will still see "libcurl" in some file and variable names.

## Handshake

The client offers the `wisp+menura` subprotocol first. What happens next depends on the server.

`zeolite-server` only starts the Wisp version 2 handshake when the client offers a subprotocol spelled exactly `wisp`. Without it you get version 1: no extension exchange and no authentication.

The Menura extensions `0x48` (send data before the first flow-control grant) and `0x49` (hints) are requested by the client. `zeolite-server` implements neither, so with the bundled server you get plain Wisp behaviour.

Two things differ from the Wisp spec on a version 2 connection to this server. `CONNECT` carries a length byte before the hostname, and the server waits for the client to grant download credit. A stock Wisp version 2 client will not work with it.

## Password auth is broken

With a username and password set on the server:

1. The client adds `wisp` to its subprotocols, so the server starts version 2.
2. epoxy sends its own handshake message.
3. The auth shim sends a second one.
4. The server treats that as a protocol error and closes the connection.

Wrong or missing credentials are rejected properly. Correct ones fail too. The fix is on the [`fix/wisp-password-auth`](https://github.com/8w8s/Zeolite/tree/fix/wisp-password-auth) branch.

The client refuses to send credentials over plain `ws://` unless the server is on localhost.

## Retries

A failed request is retried at most once, and only when that is safe:

- never if you aborted it, or its body can only be read once
- always allowed if the request definitely never left
- otherwise only for GET, HEAD, OPTIONS, PUT, DELETE and TRACE

So a POST that may have reached the site is not sent again.

A request with no first byte after 30 seconds counts as stalled. Three stalls in a minute and, if the host app registered a fallback relay channel, requests try that first for the next minute. Up to 128 requests are dispatched at once; the rest queue for up to 10 seconds and then go anyway.
