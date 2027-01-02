# Zeolite compat scoreboard

Generated: 2027-01-02T13:36:49.057Z
Engine: http://localhost:6002 - wisp v2.1 transport, raw HTTP/1.1 on port 80

| site | status | ttfb direct | ttfb proxy | ratio | status d/p | cat | notes |
| --- | --- | --- | --- | --- | --- | --- | --- |
| youtube | PASS | 170ms | 117ms | 0.69x | 301/301 | - |  |
| reddit | PASS | 80ms | 22ms | 0.28x | 301/301 | - |  |
| wikipedia | PASS | 92ms | 52ms | 0.57x | 301/301 | - |  |
| github | PASS | 6ms | 8ms | 1.33x | 301/301 | - |  |
| discord | PASS | 63ms | 22ms | 0.35x | 301/301 | - |  |
| google-home | PASS | 63ms | 55ms | 0.87x | 200/200 | - |  |
| google-search | PASS | 905ms | 1585ms | 1.75x | 200/200 | - |  |
| google-consent | PASS | 110ms | 72ms | 0.65x | 404/404 | - |  |

## consent.google.com redirect chain (, report-only)

- consent.google.com/: status 404, set-cookie x1

Report-only since 2.5 Iodide: failures open issues, they never gate
(flaky external targets must not break CI).
