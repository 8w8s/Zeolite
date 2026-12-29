# Security

Full notes: https://8w8s.github.io/Zeolite/docs/security/

- Proxied sites run on the origin that serves the engine. Separation of cookies, storage and `postMessage` is done in software. Don't serve anything sensitive from that origin.
- The relay refuses loopback, private and link-local destinations. The `ZL_TEST_*` variables turn that off and are for tests only.
- The relay has no TLS. Terminate it at a reverse proxy.
- The relay has no authentication by default. Set `ZL_WISP_USER` and `ZL_WISP_PASSWORD`, or put authentication in front of it.
