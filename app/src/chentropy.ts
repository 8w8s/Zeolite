/**
 * The build this client actually runs.
 *
 * Chrome freezes the user agent at the major version and pads the rest with
 * zeros, so `Chrome/158.0.0.0` is what every current desktop Chrome sends
 * while the browser really runs something like `158.0.8127.135`. The padded
 * token is not a build: no shipped Chrome runs `x.0.0.0`, and reporting it
 * puts the wire (`sec-ch-ua-full-version`) and the page
 * (`getHighEntropyValues`) on a version the client does not have.
 *
 * The only honest source is `navigator.userAgentData.getHighEntropyValues`,
 * which this realm can call because it is the browser. One read per session,
 * cached, null until it answers, and null forever on a runtime that does not
 * expose high entropy values.
 */

let fullVersion: string | null = null;
let pending: Promise<string | null> | null = null;

const BUILD = /^\d+\.\d+\.\d+\.\d+$/;

/** The cached build, or null while unknown. Never guesses. */
export function physicalFullVersion(): string | null {
  return fullVersion;
}

/** Read the client's own build once. Safe to call on every request. */
export function primePhysicalFullVersion(): Promise<string | null> {
  if (fullVersion !== null) return Promise.resolve(fullVersion);
  if (pending !== null) return pending;
  pending = (async () => {
    try {
      const nav = (globalThis as {
        navigator?: {
          userAgentData?: { getHighEntropyValues?: (hints: string[]) => Promise<Record<string, unknown>> };
        };
      }).navigator;
      const uad = nav?.userAgentData;
      const read = uad?.getHighEntropyValues;
      if (!uad || typeof read !== "function") return null;
      const values = await read.call(uad, ["uaFullVersion"]);
      const value = values ? values.uaFullVersion : undefined;
      if (typeof value === "string" && BUILD.test(value)) fullVersion = value;
      return fullVersion;
    } catch {
      return null;
    }
  })();
  return pending;
}

export function resetPhysicalFullVersion(): void {
  fullVersion = null;
  pending = null;
}
