# NATIVE early data in the WISP transport

Status: plan, nothing implemented. Scope: the WISP stream layer that carries
page traffic, which is `app/src/wisp-auth.ts` plus the vendored client at
`vendor/libcurljs/client/wisp_client/wisp.js`.

## What happens today

- `installWispAuthSocket` (`app/src/wisp-auth.ts:264`) patches
  `globalThis.WebSocket`. When `transportProfile()` is `menura` and the URL is
  the primary relay, it appends `wisp+menura` to the offered subprotocols
  (`wisp-auth.ts:291`) and, when the relay's INFO frame arrives, records the
  advertised extension ids in `lastRelayExts` (`wisp-auth.ts:417`).
  `transportNegotiation()` (`wisp-auth.ts:99`) already hands
  `{ profile, extensions }` to the rest of the app, and `EXT_NATIVE = 0x48` is
  already a named constant (`wisp-auth.ts:26`).
- The vendored client opens its socket with no subprotocol list and inherits
  the patch. It keeps its own per stream credit: `WispStream.send`
  (`wisp.js:66`) emits DATA only while `buffer_size > 0`. Before the first
  CONTINUE, `buffer_size` is `null`, so every write lands in `send_buffer` and
  is flushed by `continue_received` (`wisp.js:81`).
- So a request costs two RTTs: CONNECT, wait for CONTINUE, then DATA. On a 40 ms
  path Menura's fetch bench measured 163 ms for a page and 202 ms for a p50
  object that way, against 121 ms and 161 ms when the client is allowed to
  write before CONTINUE (Menura `benchmarks.md`, early data run).
- The relay side already exists. A client that negotiated NATIVE may write on a
  stream before CONTINUE, the relay buffers at most 64 KiB of early payload per
  stream, anything above that closes the stream with 0x49 throttled, and a client
  without NATIVE that writes early is closed with 0x81 client error.

## The change

One gate, one budget, one fallback. All of it in the JS client.

1. Gate. Per connection, once: `const exts = transportNegotiation().extensions;`
   and `early = this.ws.protocol === "wisp+menura" && exts.includes(0x48);`.
   Recomputed on every reconnect, because a resume lands on a fresh socket. A
   relay that offers `wisp+menura` without advertising 0x48 keeps today's
   behaviour exactly.
2. Budget. Per stream, `early_credit = 16384` payload bytes, spent by what is
   actually written. 16 KiB covers a header block plus a small body chunk; the
   relay's own ceiling is 64 KiB, so one stream cannot reach it through this
   path even if a caller writes in a tight loop inside the same task.
3. `send()`. If `early && !this.first_continue && this.early_credit > 0`, build
   the DATA packet and `ws.send` it now, decrementing `early_credit` by the
   payload length. Anything past the credit still goes into `send_buffer` and is
   flushed by the normal grant loop, so the worst case is today's behaviour with
   a few packets already in flight.
4. First CONTINUE. `this.first_continue = true; this.early_credit = 0;
   this.buffer_size = advertised;` and then the existing drain of `send_buffer`.
   The advertised size is authoritative from that point on: the relay counts what
   it already holds, so no double spend is possible.
5. Ordering. CONNECT is always written before any DATA on a stream, in the same
   task, so the two packets leave in order on the same websocket. DATA for a
   stream the relay has not seen is a protocol error there, not something to
   probe.
6. Fallback. On CLOSE 0x49 or 0x81 while `early` is set, mark the connection
   `early_disabled = true` before the close is dispatched, so the rebuild that
   follows buffers again. One bad estimate costs one request, not the session,
   and the DIAG line has to say which close landed and that early data is off.

## Tests

- `app/src/__tests__`: a fake WebSocket that records frames.
  - extensions `[0x48]` and protocol `wisp+menura`: a write before CONTINUE
    produces CONNECT then DATA.
  - extensions `[]`: CONNECT only, byte identical to today.
  - a 0x49 close flips `early_disabled`, and the next stream on that connection
    buffers.
  - a 16 KiB + 1 byte write spends exactly 16384 early and leaves the rest in
    `send_buffer`.
- Live: point the debug menu at the deployed Menura relay at 40 ms RTT
  (`tc qdisc netem`), load a page, and check `menura_early_streams` moves on the
  relay metrics plus page TTFB and p50 object land near 121 ms and 161 ms.
- Regression: stock relay profile produces no DATA before CONTINUE, and the
  epoxy transport (rustls plus hyper, no WISP stream layer) is untouched.

## What this does not do

- No early data for the epoxy transport. It never speaks WISP packets; its
  equivalent is TLS 0-RTT, which is a different project with different risk.
- No change to resume, flow credit, UDP or the wasm crates. `crates/wisp-wasm`
  stays the packet codec; the early flag lives in the JS client so the vendored
  libcurl write path stays where it is.
- No new wire format. It uses NATIVE exactly as the relay already implements it,
  and a relay without it sees the same frames it sees today.

## Known risk

Early bytes are spent before the origin has answered anything, so a CONNECT that
the relay refuses still costs the request bytes, and a 0x49 means the estimate
was wrong on that path. Both are visible in the per session relay log and in
`menura_early_streams`, which is why the flag is per connection and not a build
time switch.
