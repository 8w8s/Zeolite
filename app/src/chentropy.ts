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
let platformBuild: string | null = null;
let probed = false;
let pending: Promise<string | null> | null = null;

const BUILD = /^\d+\.\d+\.\d+\.\d+$/;
const PLATFORM_BUILD = /^\d+(?:\.\d+){1,3}$/;

/** The cached build, or null while unknown. Never guesses. */
export function physicalFullVersion(): string | null {
  return fullVersion;
}

/**
 * The client's own platform build.
 *
 * ChromeOS reports this only through high entropy values: the user agent
 * carries a frozen token that names no shipped image, so whatever answers
 * `sec-ch-ua-platform-version` has to come from here. Null until read, and
 * null on a platform that does not publish one.
 */
export function physicalPlatformVersion(): string | null {
  return platformBuild;
}

/** Read the client's own build once. Safe to call on every request. */
export function primePhysicalFullVersion(): Promise<string | null> {
  if (fullVersion !== null) return Promise.resolve(fullVersion);
  if (probed) return Promise.resolve(null);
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
      if (!uad || typeof read !== "function") {
        probed = true;
        return null;
      }
      const values = await read.call(uad, ["uaFullVersion", "platformVersion"]);
      const value = values ? values.uaFullVersion : undefined;
      if (typeof value === "string" && BUILD.test(value)) fullVersion = value;
      const build = values ? values.platformVersion : undefined;
      if (typeof build === "string" && PLATFORM_BUILD.test(build)) platformBuild = build;
      probed = true;
      return fullVersion;
    } catch {
      pending = null;
      return null;
    }
  })();
  pending.then((v) => {
    if (v === null) pending = null;
  });
  return pending;
}

export function resetPhysicalFullVersion(): void {
  fullVersion = null;
  platformBuild = null;
  probed = false;
  pending = null;
}
