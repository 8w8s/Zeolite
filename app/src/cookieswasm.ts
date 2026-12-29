import * as cookiesWasm from "./cookies_wasm/cookies_wasm.js";
import { fetchWithPrecache } from "./engine-precache";

export interface CookiesWasmCore {
  getPublicSuffix?(input: string, allowPrivate: boolean): string | undefined;
  getDomain?(input: string, allowPrivate: boolean): string | undefined;
  parseCookieDate?(s: string): number | undefined;
  domainMatch?(host: string, domain: string): boolean;
  pathMatch?(reqPath: string, cookiePath: string): boolean;

  storeBatch(ns: string, bucket: string, originUrl: string, headersJson: string, fromScript: boolean, now: number): string;

  matchRequest(ns: string, requestUrl: string, now: number): string;
  matchRequestHeader?(ns: string, requestUrl: string, now: number, sameSiteMode: number): string;
  matchDocument(ns: string, pageUrl: string, now: number): string;
  matchDocumentHeader?(ns: string, pageUrl: string, now: number): string;
  sweep(ns: string, now: number): string;
  removeIdentities(ns: string, idsJson: string): number;
  exportNs(ns: string): string;
  exportAll(): string;

  replaceNs(ns: string, entriesJson: string): number;
  mergeNs(ns: string, entriesJson: string, rule: string): string;
  clearNs(ns: string): string;

  clearBucket(ns: string, bucket: string): number;

  clearScoped(ns: string, host: string): string;
  clearAll(): void;
  default(path?: unknown): Promise<unknown>;
}

let glueInit: Promise<CookiesWasmCore> | null = null;

export function initCookiesWasmGlue(): Promise<CookiesWasmCore> {
  if (!glueInit) {
    glueInit = (async () => {
      const mod = cookiesWasm as unknown as CookiesWasmCore;
      await mod.default({ module_or_path: await fetchWithPrecache(new URL("cookies_wasm_bg.wasm", self.location.href)) });
      return mod;
    })().catch((err) => {
      glueInit = null;
      throw err;
    });
  }
  return glueInit;
}
