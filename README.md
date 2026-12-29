# Zeolite

```
  _____              ___ __
/__  /  ___  ____  / (_) /____
  / /  / _ \/ __ \/ / / __/ _ \
 / /__/  __/ /_/ / / / /_/  __/
/____/\___/\____/_/_/\__/\___/
```

A proxy engine you embed in a browser app. A service worker intercepts each request, Rust/WASM rewriters keep pages working on your origin, and a small relay server carries the traffic.

> Experimental. APIs and wire formats can change.

**Docs: https://8w8s.github.io/Zeolite/**

## Know this first

- Password auth between the bundled client and `zeolite-server` is broken on `main`. Keep the relay private or put auth in front of it.
- Proxied sites share your origin. They are separated in software, not sandboxed.
- This is not a CAPTCHA solver or a general bot-check bypass.

## Quick start

`npm run build` needs the WASM packages and the epoxy binary first. The [integration guide](https://8w8s.github.io/Zeolite/docs/integration-guide/) has the full commands. After that:

```bash
cd app && npm install && npm run build
cd .. && cargo run --release -p zeolite-server -- --port 6002 --static app/dist
```

Open `http://localhost:6002/?url=https://example.com`.

## License

AGPL-3.0-only.
