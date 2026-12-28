# Versioning

Zeolite versions use the format `MAJOR.MINOR "Substance"`, such as **3.4 Ferrierite** or **3.0 Diamond**.

- The numeric portion follows semver: `MAJOR` breaks compatibility and `MINOR` adds capability. In Cargo, the version is `MAJOR.MINOR.PATCH`, where the patch digit identifies artifact pin bumps without changing the substance name.
- Every `MINOR` release gets a real chemical or mineral substance name, and names are never reused.
- The 1.x line used `-ide` compounds (Nitride through Fullerene), 2.x used Graphene through Iodide, 3.0 used Diamond, and 3.1 onward draws from the zeolite mineral family (Natrolite, Ferrierite, Analcime, Chabazite, Clinoptilolite, Erionite, Faujasite, Mordenite, Heulandite).
- The substance name is part of the public version string: it is printed by `zeolite-server` at startup, exposed as `zeolite_rewriter::VERSION`, exported by the service worker as `ZEOLITE_VERSION`, and returned in `zl:getNetLog`, `zl:ping`, Zeolite Doctor KDL, and `zl:engineUpdate`.
- CI builds stamp `VITE_ZEOLITE_BUILD_ID` onto `ZEOLITE_VERSION` (for example, `3.4.2 Ferrierite (build <id>)`). Local and test builds omit the build stamp; it never gates compatibility.

## Current release line

Current release: **3.4.2 Ferrierite** (Cargo `3.4.2`).

The public 3.x API surface is frozen around:
- The `zl:` service worker control plane
- The `ZeoliteEngine` host adapter
- The `zeolite-rewriter` WASM interface
- The route codec schemes (`b64u` and `mirror`)

## Patch policy

Every host `dist` pin bump increments the patch digit of the current version. When a release completes a new minor milestone, the minor digit increments and receives the next mineral substance name.
