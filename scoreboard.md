# Zeolite compat scoreboard

Generated: 2026-12-26T11:43:00.569Z
Engine: http://localhost:6002 - wisp v2.1 transport, raw HTTP/1.1 on port 80

| site | status | ttfb direct | ttfb proxy | ratio | status d/p | cat | notes |
| --- | --- | --- | --- | --- | --- | --- | --- |
| youtube | PASS | 102ms | 83ms | 0.81x | 301/301 | - |  |
| reddit | PASS | 53ms | 73ms | 1.38x | 301/301 | - |  |
| wikipedia | PASS | 45ms | 75ms | 1.67x | 301/301 | - |  |
| github | PASS | 57ms | 78ms | 1.37x | 301/301 | - |  |
| discord | PASS | 34ms | 58ms | 1.71x | 301/301 | - |  |
| google-home | PASS | 61ms | 90ms | 1.48x | 200/200 | - |  |
| google-search | PASS | 1814ms | 682ms | 0.38x | 200/200 | - |  |
| google-consent | PASS | 104ms | 55ms | 0.53x | 404/404 | - |  |

## consent.google.com redirect chain (, report-only)

- consent.google.com/: status 404, set-cookie x1

Report-only since 2.5 Iodide: failures open issues, they never gate
(flaky external targets must not break CI).
