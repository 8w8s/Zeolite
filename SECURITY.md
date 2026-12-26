# Zeolite Security & Limitations

## Isolation Model
- Zeolite rewrites HTML, CSS, JS, and HTTP headers so proxied sites execute inside the host origin's Service Worker sandbox.
- All proxied sites share the host origin's browser storage partition; Zeolite enforces logical per-virtual-origin isolation for cookies, storage, and `postMessage` origins in software.
- Deploy the content/proxy origin on a separate origin from any privileged shell UI (`ZL_CONTENT_ORIGIN` / `ZL_SPLIT_SHELL_ORIGIN`) so proxied scripts cannot reach shell cookies or APIs.

## Trusted Egress
- `crates/zeolite-server` validates resolved TCP/UDP destinations against private/loopback/link-local CIDR blocks to prevent SSRF (`connect_validated`, `udp_dest_validated`).
- Sensitive paths are denied at the router layer (`deny_sensitive`).

## Known Limitations
- Same-origin browser isolation cannot match native multi-process site isolation for arbitrary untrusted scripts.
- Sites relying on hardware-bound WebAuthn/passkeys, strict `Cross-Origin-Opener-Policy` popups, or native browser extensions outside the implemented WebExtension subset may have partial compatibility.
