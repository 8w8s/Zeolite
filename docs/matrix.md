# Support matrix

Checked against `main` at commit 4bef63c, with the password auth row updated after its fix was merged. "Supported" means the code is there and does the job. It does not mean it has been tried on every site or every browser.

For the relay and transport rows, `node suite/capabilities.mjs` passed 14 of 14 and a Chromium run carried a 20 MB body. The page-level rows come from reading the source and its tests; the end-to-end browser suite was not run for this page.

## Relay and transport

| Feature | Status | Notes |
|---|---|---|
| HTTP and HTTPS through the relay | supported | TLS ends in the browser |
| TCP streams with private address blocking | supported | See [security](security.md) |
| Password auth between the bundled client and server | supported | See [transport](transport.md) |
| Ed25519 key auth | partial | Server only. The bundled client cannot sign |
| Menura extensions 0x48 and 0x49 | partial | The client asks, `zeolite-server` does not offer them |
| WebSockets from proxied pages | supported | |
| WebRTC | partial | Removed from pages unless you configure a TURN relay |

## Pages

| Feature | Status | Notes |
|---|---|---|
| HTML, CSS and JavaScript rewriting | supported | Scripts that can't be rewritten safely are left alone |
| Virtual `location` | partial | Native `window.location` can't be replaced |
| Per-site cookie jars | supported | |
| SameSite enforcement | partial | Off by default, approximate when on |
| localStorage, IndexedDB and Cache API separation | partial | Name prefixing inside one origin |
| Dedicated and shared workers | supported | |
| Service workers from proxied sites | partial | Runs in a limited guest harness |
| Ad and tracker blocking | supported | |
| Downloads | supported | Resume only up to 64 MiB |
| Session export and import | supported | Encrypted with a passphrase |
| Fingerprint profiles | partial | Changes what scripts read, not how the browser behaves |
| WebExtensions | partial | A subset of the Firefox-style APIs |
| Passkeys and WebAuthn | not supported | Do not rely on it |
