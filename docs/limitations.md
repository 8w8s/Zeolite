# Limitations

## Bugs you will hit on main

**Password auth does not work.** Set `ZL_WISP_USER` and `ZL_WISP_PASSWORD`, give the client the right credentials, and every request still fails. A fix is on the [`fix/wisp-password-auth`](https://github.com/8w8s/Zeolite/tree/fix/wisp-password-auth) branch and is not merged yet. Details in [transport](transport.md).

## Built into the design

- **One origin for everything.** Sites are separated in software. A script that gets out of the shim can reach your app's storage, including the cookie jar.
- **`window.location` can't be overridden.** Browsers forbid it. Zeolite rewrites scripts to read a virtual one, so a read it did not rewrite sees your origin.
- **Sites can tell.** Some check their environment closely enough to notice.
- **Server IP ranges get blocked.** A relay in a datacenter will be refused by sites that reject datacenter addresses.
- **No general bot-check bypass.** Some challenges pass, others don't. This is not a CAPTCHA solver.

## Partial features

- Service workers registered by a proxied site run in a guest harness. `clients.openWindow` rejects, and several cache and fetch options are refused.
- SameSite cookies are not enforced unless you turn the approximation on.
- WebRTC is removed from proxied pages unless a TURN relay is configured, because a direct connection would expose the user's address.
- Subresource integrity is only checked on bodies up to 4 MiB.

## Not tested

Nobody has verified Firefox or Safari for this documentation. The checks behind these pages used Chromium.
