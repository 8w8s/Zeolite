# Fingerprinting resistance

One internally-consistent config object, a `FingerprintProfile`, drives every spoofed surface. The engine never invents values and never randomizes per session: two sessions with the same profile look identical to each other on purpose. A profile that contradicts itself is refused, not silently merged.

## Enabling it

Post a control message to the service worker (same channel as `zl:config`):

```js
navigator.serviceWorker.controller.postMessage({
  type: "zl:fingerprint",
  profile: { /* partial or full profile, see below */ },
});
```

Pass `profile: null` to drop back to fully native surfaces. The reply arrives on the MessageChannel port as `{ ok: true, profile }` or `{ ok: false, error }` with the reason a profile was rejected. Like the adblock and tracing toggles, the fingerprint resets to native on service-worker restart: the host re-sends it after boot.

## Profile fields

All fields are optional except `userAgent`; everything omitted stays native except what can be derived from the UA (`platform`).

- `userAgent`: required, must be a full browser UA string.
- `matchUserAgent`: boolean, defaults to `true`. The chosen UA owns document and worker UA/appVersion/platform/userAgentData and upstream UA/Client Hints. Set `false` to retain native identity while independent profile controls (languages, timezone, canvas) remain enabled. This does not change TLS.
- `platform`: derived from the UA when omitted (`Win32` for Windows NT, `MacIntel` for Mac, `Linux armv8l` for Android). An explicit value that contradicts the UA is rejected.
- `languages`: array shown as `navigator.language` / `languages` and sent upstream as `Accept-Language`.
- `utcOffsetMin`: minutes ahead of UTC (for example, 120 for UTC+2). Patches `Date.prototype.getTimezoneOffset`, local Date getters, and `Date.toString` / `toTimeString` zone text as a fixed offset while `toJSON` stays UTC ISO. When `timezoneName` is not set, the Intl default zone is derived from this offset as a canonical IANA `Etc/GMT` zone (note IANA's inverted sign: UTC+5 is `Etc/GMT-5`), or an offset string like `+05:30` for non-whole-hour offsets.
- `timezoneName`: IANA zone name patched into `Intl.DateTimeFormat`. When the name is an `Etc/GMT` zone, it is checked against `utcOffsetMin`; a contradiction keeps the explicit name and records `timezoneInconsistent: true` on the resolved profile. Non-Etc names are not verified without a tz database and always win over the derived one.
- `hardwareConcurrency`, `deviceMemoryGB`: navigator surfaces.
- `screen`: `{ width, height, availWidth, availHeight, colorDepth, pixelDepth }` for `window.screen`.
- `webglVendor`, `webglRenderer`: the `UNMASKED_VENDOR` / `UNMASKED_RENDERER` strings; set both or neither.
- `canvasSeed`: deterministic seed for canvas perturbation.
- `engines`: optional engine binding listing which transport engines (`"libcurl"`, `"epoxy"`) the profile is valid for. Applying a profile while the live engine is not in the list is refused with that reason.

The default profile (used when the host asks for the default rather than supplying one) is a coherent Chrome-on-Windows desktop.

## What is spoofed and where

The service worker compiles the profile into an init script once and prepends it to the `window.__ZL` init chunk at the start of every rewritten HTML document. Engine-initiated upstream requests carry the profile `User-Agent` and `Accept-Language`, so the document surface and wire surface agree. UA data is patched on the browser's existing `NavigatorUAData` object in documents and workers; the API is not created in browsers without it.

The same profile is also compiled into a worker-context init script prepended to every proxied dedicated, shared, and module worker script, covering `WorkerNavigator`, timezone and Intl patches, WebGL `UNMASKED_*`, and deterministic `OffscreenCanvas` 2D perturbation seeded identically to the document pass.

## Honest limits

- UA-data patches do not recreate every native property descriptor or hide the physical browser engine. Unsupported high-entropy fields stay absent.
- No per-session randomization by design: the default profile is a fixed fingerprint shared by every default-configured session.
- The timezone contract is a self-consistent fixed offset expressed through real IANA `Etc/GMT` zones (or Intl offset strings for half-hour offsets). `Etc/GMT` zones never observe DST.
- Canvas perturbation is a small deterministic pixel nudge seeded by `canvasSeed`, not a full noise engine; paths like `captureStream` are not covered.
- WebGL spoofing covers `UNMASKED_VENDOR` and `UNMASKED_RENDERER` only; shader timing and driver quirks stay native.
- The complete list of controlled surfaces lives in [Fingerprint Surfaces](fingerprint-surfaces.md).

## Transport engine binding

The TLS handshake fingerprint is a property of the transport engine, not a profile field: `libcurl` terminates TLS through libcurl.js (mbedTLS), while `epoxy` uses rustls and hyper. A `FingerprintProfile` never rewrites JA3/JA4, ALPN, or HTTP/2 SETTINGS. Switching engines via `zl:transport` or `ZL_TRANSPORT` changes the direct transport's handshake fingerprint. A policy route served through an embedder relay uses that embedder's independent TLS/HTTP2 client.

## Detectability surfaces

- `navigator.serviceWorker`: a proxied page sees the engine's controlling worker.
- `AudioContext`: profiles may enable `audioNoise` (default off) for deterministic frequency-read noise seeded from `canvasSeed`.
- `WebGL`: `UNMASKED_VENDOR` and `UNMASKED_RENDERER` come from the profile.
- Timing: proxying adds network latency; the engine documents rather than smooths it.
