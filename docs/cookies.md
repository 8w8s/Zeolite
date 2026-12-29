# Cookies and storage

## Cookies

The browser's own cookie store is not used for proxied sites. The service worker keeps a jar, parses `Set-Cookie` from responses, and builds the `Cookie` header for each request. `document.cookie` in a proxied page reads and writes that jar. The jar is saved in IndexedDB on the engine's origin. It is not encrypted there.

Profiles give you separate jars, so the same site can be signed in twice. Use `zl:jarProfile` to switch, `zl:getJars` to list and `zl:clearJar` to delete.

SameSite is not enforced by default. `zl:sameSite` with `approx` turns on an approximation.

## localStorage, IndexedDB and Cache API

All proxied sites share one real origin, so Zeolite adds a per-site prefix to storage keys, database names and cache names. A site sees only its own.

That is separation, not a sandbox. Code that reaches the real objects can read everything.

## Moving a session

`zl:exportSession` takes a passphrase of at least 8 characters and returns a blob encrypted with AES-256-GCM, the key derived with PBKDF2-SHA256 at 120,000 iterations. `zl:importSession` reads it back. A short passphrase is still a short passphrase: treat the blob like a password file.
