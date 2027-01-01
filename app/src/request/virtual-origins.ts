import { b64uDecodeText, b64uEncode, decodeExpiredNavHandle, decodeLegacyRoute, decodeNavHandle, decodeNavHandlePath, decodePath, decodeQueryHandle, isEnginePath, NAVH, NAVQ_PARAM, queryHandleToken, recoverPath, currentPrefix } from "../codec";
import { NAV, NAVP } from "../nav-constants";
import { httpExemptHas, isHttpsUpgrade } from "../swstate";

export type CaptchaProvider = "recaptcha" | "turnstile" | "hcaptcha";

export function httpProceedHref(url: URL): string | null {
  if (!isHttpsUpgrade()) return null;
  let orig: string | null = null;
  try {
    if (url.pathname.startsWith(NAVH + "/")) {
      const t = url.pathname.slice(NAVH.length + 1).split(/[?#]/)[0];
      orig = decodeNavHandle(t.split("/")[0]);
    } else if (isEnginePath(url.pathname)) {
      orig = decodePath(url.pathname);
      if (!orig) orig = recoverPath(url.pathname);
    }
  } catch {
    orig = null;
  }
  if (!orig || !orig.startsWith("http://")) return null;
  if (httpExemptHas(orig)) return null;
  const sep = url.search ? "&" : "?";
  return url.pathname + url.search + sep + "zlHttpOk=1";
}

export function navhTailDest(
  tail: string,
  contextUrl: string | null,
  tokenShaped: boolean,
  tokenDest: (token: string) => string | null,
): string | null {
  const pageBase = (u: string | null): string | null => {
    if (!u) return null;
    try {
      const p = new URL(u);
      return p.origin + p.pathname;
    } catch {
      return null;
    }
  };
  const resolved = (base: string): string | null => {
    try {
      return new URL(tail, base).href;
    } catch {
      return null;
    }
  };
  const slash = tail.indexOf("/");
  if (slash >= 0) {
    const head = tail.slice(0, slash);
    const tokenBase = pageBase(tokenDest(head));
    if (tokenBase || tokenShaped) {

      if (!tokenBase && contextUrl) {
        try {
          const cu = new URL(contextUrl);

          const cp = cu.pathname.startsWith("/") ? cu.pathname.slice(1) : cu.pathname;
          const abs = tail.slice(slash + 1);
          if (cp !== "" && (abs === cp || abs.startsWith(cp + "/"))) {
            return new URL(abs, cu.origin + "/").href;
          }
        } catch {
        }
      }

      let base = tokenBase;
      if (!base && contextUrl) {
        try {
          base = new URL(contextUrl).origin + "/";
        } catch {
          base = null;
        }
      }
      if (!base) return null;
      if (!base.endsWith("/")) base += "/";
      try {
        return new URL(tail.slice(slash + 1), base).href;
      } catch {
        return null;
      }
    }

    return contextUrl ? resolved(contextUrl) : null;
  }

  if (contextUrl && !tokenShaped) return resolved(contextUrl);
  return null;
}

export function derefSelfRoute(target: string, engineOrigin: string): string {
  const p = currentPrefix();
  if (
    !target.includes(NAVH + "/") &&
    !target.includes(p) &&
    !target.includes("/zl/")
  )
    return target;
  let u: URL;
  try {
    u = new URL(target);
  } catch {
    return target;
  }
  if (!/^https?:$/.test(u.protocol)) return target;

  let glued = false;
  if ((u.host === "http" || u.host === "https") && u.pathname.startsWith("//")) {
    try {
      u = new URL(u.host + ":" + u.pathname + u.search);
      glued = true;
    } catch {
      return target;
    }
    if (!/^https?:$/.test(u.protocol)) return target;
  }
  if (!glued && u.origin === engineOrigin) return target;
  if (
    !u.pathname.startsWith(NAVH + "/") &&
    !u.pathname.startsWith(p) &&
    !u.pathname.startsWith("/zl/")
  )
    return target;
  let decoded: string | null = null;
  if (u.pathname.startsWith(NAVH + "/")) {
    decoded = decodeNavHandlePath(u.pathname.slice(NAVH.length + 1).split(/[?#]/)[0]);
  } else {
    decoded = decodePath(u.pathname);
    if (!decoded) decoded = recoverPath(u.pathname);
  }
  if (!decoded) return target;
  let du: URL;
  try {
    du = new URL(decoded);
  } catch {
    return target;
  }

  return du.origin + du.pathname + (u.search || du.search);
}


function isEngineOriginValue(v: string, engineOrigin: string): boolean {
  return v === engineOrigin || v === engineOrigin + ":443" || v === engineOrigin + ":80";
}

let cachedEngineOrigin = "";
let cachedEngineHostname = "";
let cachedEngineHost = "";
function isEngineHostValue(v: string, engineOrigin: string, withHostPorts = true): boolean {
  if (!engineOrigin) return false;
  if (engineOrigin !== cachedEngineOrigin) {
    try {
      const eo = new URL(engineOrigin);
      cachedEngineOrigin = engineOrigin;
      cachedEngineHostname = eo.hostname;
      cachedEngineHost = eo.host;
    } catch {
      return false;
    }
  }
  if (isEngineOriginValue(v, engineOrigin)) return true;
  if (v === cachedEngineHostname || v === cachedEngineHost) return true;
  return withHostPorts && (v === cachedEngineHost + ":443" || v === cachedEngineHost + ":80");
}

export function virtualRecaptchaCo(target: string, referrer: string, engineOrigin: string, initiator?: string): string {
  if (!target.includes("/recaptcha/")) return target;
  let u: URL;
  try {
    u = new URL(target);
  } catch {
    return target;
  }
  if (!/^https?:$/.test(u.protocol)) return target;
  if (u.host !== "www.google.com" && u.host !== "www.recaptcha.net") return target;
  if (!u.pathname.startsWith("/recaptcha/")) return target;
  const m = /([?&])co=([^&]*)/.exec(u.search);
  if (!m || !m[2]) return target;
  let dec: string;
  try {
    dec = atob(percentDecode(m[2]).replace(/\./g, "="));
  } catch {
    return target;
  }
  
  if (!isEngineOriginValue(dec, engineOrigin))
    return target;
  const home = referrerOrigin(referrer, initiator);
  if (!home) return target;
  let vu: URL;
  try {
    vu = new URL(home);
  } catch {
    return target;
  }
  const port = vu.port ? "" : vu.protocol === "https:" ? ":443" : ":80";
  let co: string;
  try {
    co = btoa(vu.origin + port).replace(/=+$/, (p) => ".".repeat(p.length));
  } catch {
    return target;
  }
  return u.href.replace(m[0], () => m[1] + "co=" + co);
}

export function virtualOgsOrigin(target: string, referrer: string, engineOrigin: string, initiator?: string): string {
  if (!target.includes("ogs.google.com/widget/")) return target;
  let u: URL;
  try {
    u = new URL(target);
  } catch {
    return target;
  }
  if (!/^https?:$/.test(u.protocol)) return target;
  if (u.host !== "ogs.google.com") return target;
  if (!u.pathname.startsWith("/widget/")) return target;
  const m = /([?&])origin=([^&]*)/.exec(u.search);
  if (!m || !m[2]) return target;
  let dec: string;
  try {
    dec = decodeURIComponent(m[2]);
  } catch {
    return target;
  }
  
  if (!isEngineOriginValue(dec, engineOrigin))
    return target;

  let parent: string | null = referrerOrigin(referrer, initiator);
  
  if (parent && isEngineOriginValue(parent, engineOrigin))
    parent = null;

  if (!parent) {
    const tok = queryHandleToken(u.search);
    const decoded = tok === null ? null : decodeNavHandle(tok) ?? decodeNavHandle(tok, { expired: true });
    if (decoded !== null) {
      try {
        parent = new URL(decoded).origin;
      } catch {
        parent = null;
      }
    }
  }
  if (!parent) return target;

  const wHead = NAVQ_PARAM + "=";
  const wRaw = u.search === "" ? "" : u.search.slice(1);
  const wKept = wRaw.split("&").filter((part) => {
    if (!part.startsWith(wHead)) return true;
    const v = part.slice(wHead.length);
    return decodeNavHandle(v) === null && decodeExpiredNavHandle(v) === null;
  });
  const wSearch = (wKept.length > 0 ? "?" : "") + wKept.join("&");
  const m2 = wSearch.match(/([?&])origin=([^&]*)/);
  if (!m2) return target;
  const patchedSearch = wSearch.replace(m2[0], () => m2[1] + "origin=" + encodeURIComponent(parent));
  return u.origin + u.pathname + patchedSearch + u.hash;
}

export function virtualTelegramOrigin(target: string, referrer: string, engineOrigin: string, initiator?: string): string {
  if (!target.includes("?") || !/oauth\.telegram\.org/i.test(target)) return target;
  let u: URL;
  try {
    u = new URL(target);
  } catch {
    return target;
  }
  if (!/^https?:$/.test(u.protocol)) return target;
  if (u.host !== "oauth.telegram.org") return target;
  if (u.pathname !== "/auth") return target;
  const m = /([?&])origin=([^&]*)/.exec(u.search);
  if (!m || !m[2]) return target;
  let dec: string;
  try {
    dec = decodeURIComponent(m[2]);
  } catch {
    return target;
  }
  
  if (!isEngineOriginValue(dec, engineOrigin))
    return target;

  const parent = referrerOrigin(referrer, initiator);
  if (!parent) return target;
  return u.href.replace(m[0], () => m[1] + "origin=" + encodeURIComponent(parent));
}

export function virtualPersonaIframeOrigin(target: string, referrer: string, engineOrigin: string, initiator?: string): string {
  if (!target.includes("?") || !/bridge\.withpersona\.com/i.test(target)) return target;
  let u: URL;
  try {
    u = new URL(target);
  } catch {
    return target;
  }
  if (!/^https?:$/.test(u.protocol)) return target;
  if (u.host !== "bridge.withpersona.com") return target;
  if (u.pathname !== "/widget") return target;
  const m = /([?&])iframe-origin=([^&]*)/.exec(u.search);
  if (!m || !m[2]) return target;
  let dec: string;
  try {
    dec = decodeURIComponent(m[2]);
  } catch {
    return target;
  }
  
  if (!isEngineOriginValue(dec, engineOrigin))
    return target;

  const parent = referrerOrigin(referrer, initiator);
  if (!parent) return target;
  return u.href.replace(m[0], () => m[1] + "iframe-origin=" + encodeURIComponent(parent));
}

const BARE_HOST_KEYS = new Set(["host", "parent", "site", "embed_domain", "origin", "domain", "ss_domain", "parentorigin", "iframe-origin", "backlink"]);

export function virtualNavQueryEngineOrigins(target: string, referrer: string, engineOrigin: string, initiator?: string): string {
  if (!target.includes("?")) return target;
  let u: URL;
  try {
    u = new URL(target);
  } catch {
    return target;
  }
  if (!/^https?:$/.test(u.protocol)) return target;
  if (!u.search) return target;

  const home = referrerOrigin(referrer, initiator);
  if (!home || isEngineOriginValue(home, engineOrigin))
    return target;

  const heads = [engineOrigin, engineOrigin + ":443", engineOrigin + ":80"];
  const prefix = currentPrefix();
  const eu = new URL(engineOrigin);
  const hu = new URL(home);
  const changed = u.search.slice(1).split("&").map((part) => {
    const eq = part.indexOf("=");
    if (eq < 1) return part;
    const key = part.slice(0, eq);
    if (key === NAVQ_PARAM) return part;
    const dec = percentDecode(part.slice(eq + 1));
    const head = heads.find((h) => dec.startsWith(h) && (dec.length === h.length || dec[h.length] === "/" || dec[h.length] === "?"));
    if (!head) {
      if (!BARE_HOST_KEYS.has(key.toLowerCase())) return part;
      if (dec === eu.host) return key + "=" + encodeURIComponent(hu.host);
      if (dec === eu.hostname) return key + "=" + encodeURIComponent(hu.hostname);
      return part;
    }
    const tail = dec.slice(head.length);

    if (
      tail.startsWith(NAVH + "/") ||
      tail.startsWith(prefix) ||
      tail.startsWith("/zl/") ||
      tail.startsWith(NAVP) ||
      tail.startsWith(NAV)
    )
      return part;
    return key + "=" + encodeURIComponent(home + tail);
  });
  const search = changed.join("&");
  const rebuilt = u.origin + u.pathname + (search ? "?" + search : "") + u.hash;
  return rebuilt === u.href ? target : rebuilt;
}

export function virtualGsiOrigin(target: string, referrer: string, engineOrigin: string, initiator?: string): string {
  if (!target.includes("?") || !/accounts\.google\.com/i.test(target)) return target;
  let u: URL;
  try {
    u = new URL(target);
  } catch {
    return target;
  }
  if (!/^https?:$/.test(u.protocol) || u.host !== "accounts.google.com") return target;
  if (!u.pathname.startsWith("/gsi/") || !u.search) return target;
  let parent: string | null | undefined;
  const fixed = u.search.replace(/([?&])(origin|ss_domain)=([^&]*)/g, (full, sep: string, key: string, raw: string) => {
    let value: string;
    try {
      value = decodeURIComponent(raw);
    } catch {
      return full;
    }
    if (!isEngineOriginValue(value, engineOrigin))
      return full;
    if (parent === undefined) parent = referrerOrigin(referrer, initiator);
    if (!parent) return full;
    return sep + key + "=" + encodeURIComponent(parent);
  });
  return fixed === u.search ? target : u.href.replace(u.search, () => fixed);
}

export function virtualGoogleFrameOrigin(target: string, referrer: string, engineOrigin: string, initiator?: string): string {
  if (!target.includes("?") || !/(?:pay|accounts|ogs)\.google\.com/i.test(target)) return target;
  let u: URL;
  try {
    u = new URL(target);
  } catch {
    return target;
  }
  if (!/^https?:$/.test(u.protocol)) return target;
  const payframe = u.host === "pay.google.com" && u.pathname.startsWith("/gp/p/ui/payframe");
  const iframerpc = u.host === "accounts.google.com" && u.pathname === "/o/oauth2/iframerpc";
  const rotate = u.host === "accounts.google.com" && u.pathname === "/RotateCookiesPage";
  const ogsWidget = u.host === "ogs.google.com" && /\/widget\//.test(u.pathname);
  if ((!payframe && !iframerpc && !rotate && !ogsWidget) || !u.search) return target;
  let parent: string | null | undefined;
  const fixed = u.search.replace(/([?&])(origin|parent)=([^&]*)/g, (full, sep: string, key: string, raw: string) => {
    let value: string;
    try {
      value = decodeURIComponent(raw);
    } catch {
      return full;
    }
    if (!isEngineOriginValue(value, engineOrigin))
      return full;
    if (parent === undefined) parent = referrerOrigin(referrer, initiator);
    if (!parent) return full;
    return sep + key + "=" + encodeURIComponent(parent);
  });
  return fixed === u.search ? target : u.href.replace(u.search, () => fixed);
}

export function virtualHcaptchaHost(target: string, referrer: string, engineOrigin: string, initiator?: string): string {
  if (!target.includes("?") || !/hcaptcha\.com/i.test(target)) return target;
  let u: URL;
  try {
    u = new URL(target);
  } catch {
    return target;
  }
  if (!/^https?:$/.test(u.protocol)) return target;
  if (u.host !== "newassets.hcaptcha.com" && u.host !== "api.hcaptcha.com")
    return target;
  if (u.host === "newassets.hcaptcha.com" && !u.pathname.startsWith("/captcha/"))
    return target;
  if (
    u.host === "api.hcaptcha.com" &&
    !u.pathname.startsWith("/checksiteconfig") &&
    !u.pathname.startsWith("/getcaptcha")
  )
    return target;
  const m = /([?&])host=([^&]*)/.exec(u.search);
  if (!m || !m[2]) return target;
  let dec: string;
  try {
    dec = decodeURIComponent(m[2]);
  } catch {
    return target;
  }
  
  if (!isEngineHostValue(dec, engineOrigin)) return target;
  
  const parent = referrerOrigin(referrer, initiator);
  if (!parent) return target;
  let vu: URL;
  try {
    vu = new URL(parent);
  } catch {
    return target;
  }
  return u.href.replace(m[0], () => m[1] + "host=" + encodeURIComponent(vu.hostname));
}

export function virtualTwitchParent(target: string, referrer: string, engineOrigin: string, initiator?: string): string {
  if (!target.includes("?") || !/twitch\.tv/i.test(target)) return target;
  let u: URL;
  try {
    u = new URL(target);
  } catch {
    return target;
  }
  if (!/^https?:$/.test(u.protocol)) return target;
  const player = u.host === "player.twitch.tv" && u.pathname === "/";
  const embed = u.host === "embed.twitch.tv" && u.pathname.startsWith("/embed/");
  if (!player && !embed) return target;
  let home: string | null | undefined;
  const fixed = u.search.replace(/([?&])parent=([^&]*)/g, (full, sep: string, raw: string) => {
    let value: string;
    try {
      value = decodeURIComponent(raw);
    } catch {
      return full;
    }
    if (!isEngineHostValue(value, engineOrigin)) return full;
    if (home === undefined) home = referrerOrigin(referrer, initiator);
    if (!home) return full;
    let vu: URL;
    try {
      vu = new URL(home);
    } catch {
      return full;
    }
    return sep + "parent=" + encodeURIComponent(vu.hostname);
  });
  return fixed === u.search ? target : u.href.replace(u.search, () => fixed);
}

export function virtualNeverminedParentOrigin(target: string, referrer: string, engineOrigin: string, initiator?: string): string {
  if (!target.includes("?") || !/embed\.nevermined\.app/i.test(target)) return target;
  let u: URL;
  try {
    u = new URL(target);
  } catch {
    return target;
  }
  if (!/^https?:$/.test(u.protocol)) return target;
  if (u.host !== "embed.nevermined.app") return target;
  if (!/^\/(?:checkout\/(?:order|plan)\/|cards\/(?:setup|enroll|delegate)(?:[/?]|$))/.test(u.pathname)) return target;
  let home: string | null | undefined;
  const fixed = u.search.replace(/([?&])parentOrigin=([^&]*)/g, (full, sep: string, raw: string) => {
    let value: string;
    try {
      value = decodeURIComponent(raw);
    } catch {
      return full;
    }
    if (!isEngineHostValue(value, engineOrigin)) return full;
    if (home === undefined) home = referrerOrigin(referrer, initiator);
    if (!home) return full;
    return sep + "parentOrigin=" + encodeURIComponent(home);
  });
  return fixed === u.search ? target : u.href.replace(u.search, () => fixed);
}

export function virtualYouTubeEmbedDomain(target: string, referrer: string, engineOrigin: string, initiator?: string): string {
  if (!target.includes("?") || !/(?:youtube\.com|calendly\.com)/i.test(target)) return target;
  let u: URL;
  try {
    u = new URL(target);
  } catch {
    return target;
  }
  if (!/^https?:$/.test(u.protocol)) return target;
  if (!(u.host === "www.youtube.com" && u.pathname === "/live_chat") && u.host !== "calendly.com") return target;
  let home: string | null | undefined;
  const fixed = u.search.replace(/([?&])embed_domain=([^&]*)/g, (full, sep: string, raw: string) => {
    let value: string;
    try {
      value = decodeURIComponent(raw);
    } catch {
      return full;
    }
    if (!isEngineHostValue(value, engineOrigin)) return full;
    if (home === undefined) home = referrerOrigin(referrer, initiator);
    if (!home) return full;
    let vu: URL;
    try {
      vu = new URL(home);
    } catch {
      return full;
    }
    return sep + "embed_domain=" + encodeURIComponent(vu.hostname);
  });
  return fixed === u.search ? target : u.href.replace(u.search, () => fixed);
}

function isMicrosoftLoginHost(host: string): boolean {
  return (
    host === "login.microsoftonline.com" ||
    host === "login.microsoft.com" ||
    host === "login.live.com"
  );
}

function isMicrosoftAuthorizePath(pathname: string): boolean {
  return (
    (pathname.includes("/oauth2/") && pathname.endsWith("/authorize")) ||
    pathname.endsWith("/oauth20_authorize.srf")
  );
}

export function virtualAuthorizeRedirect(target: string, referrer: string, engineOrigin: string, initiator?: string, rootHome?: string | null): string {
  if (!target.includes("?") || !/login\.(?:microsoftonline|microsoft|live)\.com/i.test(target)) return target;
  let u: URL;
  try {
    u = new URL(target);
  } catch {
    return target;
  }
  if (!/^https?:$/.test(u.protocol)) return target;
  if (!isMicrosoftLoginHost(u.host)) return target;
  if (!isMicrosoftAuthorizePath(u.pathname)) return target;
  let eo: URL;
  try {
    eo = new URL(engineOrigin);
  } catch {
    return target;
  }
  const ri = /([?&])redirect_uri=([^&]*)/.exec(u.search);
  const st = /([?&])state=([^&]*)/.exec(u.search);
  if ((!ri || !ri[2]) && (!st || !st[2])) return target;

  let pageBase: string | null = null;
  const parent = referrerOrigin(referrer, initiator);
  if (parent) {
    try {
      const pu = new URL(parent);
      if (isMicrosoftLoginHost(pu.host)) {
        if (rootHome && /^https?:\/\//i.test(rootHome)) {
          try {
            const ru = new URL(rootHome);
            if (!isMicrosoftLoginHost(ru.host)) pageBase = ru.origin;
          } catch {
          }
        }
      } else {
        pageBase = pu.origin;
      }
    } catch {
    }
  }
  let out = u.href;
  let changed = false;

  if (ri && ri[2] && pageBase) {
    let dec: string | null = null;
    try {
      dec = decodeURIComponent(ri[2]);
    } catch {
      dec = null;
    }
    if (dec) {
      try {
        const du = new URL(dec);
        if (du.origin === eo.origin) {
          out = out.replace(
            ri[0],
            ri[1] + "redirect_uri=" + encodeURIComponent(pageBase + du.pathname + (du.search || "")),
          );
          changed = true;
        }
      } catch {
      }
    }
  }

  if (st && st[2] && pageBase) {
    let dec: string | null = null;
    try {
      dec = decodeURIComponent(st[2]);
    } catch {
      dec = null;
    }
    if (dec) {
      const parts = dec.split("|");
      const tail = parts[parts.length - 1].replace(/=+$/, "");
      const text = b64uDecodeText(tail);
      if (text) {
        try {
          const tu = new URL(text);
          if (tu.origin === eo.origin) {
            const rebuilt = pageBase + tu.pathname + (tu.search || "");
            const enc = b64uEncode(new TextEncoder().encode(rebuilt));
            const newState = (parts.length > 1 ? parts.slice(0, -1).join("|") + "|" : "") + enc;
            out = out.replace(st[0], () => st[1] + "state=" + encodeURIComponent(newState));
            changed = true;
          }
        } catch {
        }
      }
    }
  }
  return changed ? out : target;
}

export function virtualAuthorizeTokenBody(body: string, referrer: string, engineOrigin: string, initiator?: string, rootHome?: string | null): string {
  const m = /(^|&)redirect_uri=([^&]*)/.exec(body);
  if (!m || !m[2]) return body;
  let dec: string;
  try {
    dec = decodeURIComponent(m[2].replace(/\+/g, "%20"));
  } catch {
    return body;
  }
  let du: URL;
  let eo: URL;
  try {
    du = new URL(dec);
    eo = new URL(engineOrigin);
  } catch {
    return body;
  }
  if (du.origin !== eo.origin) return body;
  const parent = referrerOrigin(referrer, initiator);
  if (!parent) return body;

  let pu: URL;
  try {
    pu = new URL(parent);
  } catch {
    return body;
  }
  if (isMicrosoftLoginHost(pu.host)) {
    if (!rootHome || !/^https?:\/\//i.test(rootHome)) return body;
    let ru: URL;
    try {
      ru = new URL(rootHome);
    } catch {
      return body;
    }
    if (isMicrosoftLoginHost(ru.host)) return body;
    const fixedRoot = encodeURIComponent(ru.origin + du.pathname + (du.search || ""));
    return body.slice(0, m.index) + m[1] + "redirect_uri=" + fixedRoot + body.slice(m.index + m[0].length);
  }
  const fixed = encodeURIComponent(parent + du.pathname + (du.search || ""));
  return body.slice(0, m.index) + m[1] + "redirect_uri=" + fixed + body.slice(m.index + m[0].length);
}

export function dedupeMsAuthorizeIframeRequestId(target: string): string {
  if (!target.includes("iframe-request-id=")) return target;
  let u: URL;
  try {
    u = new URL(target);
  } catch {
    return target;
  }
  if (!/^https?:$/.test(u.protocol)) return target;
  if (!isMicrosoftLoginHost(u.host)) return target;
  if (!isMicrosoftAuthorizePath(u.pathname)) return target;

  const si = target.indexOf("?");
  if (si < 0) return target;
  const tail = target.slice(si);
  if (!tail.startsWith(u.search)) return target;

  const q = u.search.slice(1);
  const re = /(^|&)iframe-request-id=[^&]*/g;
  const hits: Array<{ index: number; len: number }> = [];
  let m: RegExpExecArray | null;
  while ((m = re.exec(q)) !== null) hits.push({ index: m.index, len: m[0].length });
  if (hits.length < 2) return target;
  let kept = "";
  let pos = 0;
  for (let i = 0; i < hits.length - 1; i++) {
    kept += q.slice(pos, hits[i].index);
    pos = hits[i].index + hits[i].len;
    if (hits[i].index === 0 && q[pos] === "&") pos++;
  }
  kept += q.slice(pos);
  return target.slice(0, si) + "?" + kept + tail.slice(u.search.length);
}

export function isAuthorizeTokenEndpoint(target: string): boolean {
  if (!/login\.(?:microsoftonline|microsoft|live)\.com/i.test(target)) return false;
  let u: URL;
  try {
    u = new URL(target);
  } catch {
    return false;
  }
  if (!/^https?:$/.test(u.protocol)) return false;
  if (!isMicrosoftLoginHost(u.host)) return false;
  return (
    (u.pathname.includes("/oauth2/") && u.pathname.endsWith("/token")) ||
    u.pathname.endsWith("/oauth20_token.srf")
  );
}

const PAGE_PARAM_RE = new Map<string, RegExp>();
function pageParamRe(key: string): RegExp {
  let re = PAGE_PARAM_RE.get(key);
  if (!re) {
    re = new RegExp("([?&])" + key + "=([^&]*)");
    if (PAGE_PARAM_RE.size >= 256) PAGE_PARAM_RE.clear(); PAGE_PARAM_RE.set(key, re);
  }
  return re;
}

function rewritePageParams(
  href: string,
  keys: string[],
  same: (origin: string) => boolean,
  value: (du: URL) => string,
): string | null {
  let out = href;
  const search = new URL(href).search;
  let replaced = false;
  for (const key of keys) {
    const m = pageParamRe(key).exec(search);
    if (!m || !m[2]) continue;
    let dec: string;
    try {
      dec = decodeURIComponent(m[2]);
    } catch {
      continue;
    }
    let du: URL;
    try {
      du = new URL(dec);
    } catch {
      continue;
    }
    if (!/^https?:$/.test(du.protocol)) continue;
    if (!same(du.origin)) continue;
    out = out.replace(m[0], () => m[1] + key + "=" + encodeURIComponent(value(du)));
    replaced = true;
  }
  return replaced ? out : null;
}

export function virtualDisqusPageUrl(target: string, referrer: string, engineOrigin: string, initiator?: string): string {
  if (!target.includes("?") || !/disqus\.com/i.test(target)) return target;
  let u: URL;
  try {
    u = new URL(target);
  } catch {
    return target;
  }
  if (!/^https?:$/.test(u.protocol)) return target;
  if (u.host !== "disqus.com") return target;
  if (!u.pathname.startsWith("/embed/comments/")) return target;
  let eo: URL;
  try {
    eo = new URL(engineOrigin);
  } catch {
    return target;
  }

  const page = referrerPageUrl(referrer, initiator);
  if (!page) return target;
  return rewritePageParams(u.href, ["t_u", "t_i"], (o) => o === eo.origin, () => page) ?? u.href;
}

export function virtualDiscourseEmbed(target: string, referrer: string, engineOrigin: string, initiator?: string): string {
  if (!target.includes("?") || (!target.includes("/embed/comments") && !target.includes("/embed/status"))) return target;
  let u: URL;
  try {
    u = new URL(target);
  } catch {
    return target;
  }
  if (u.protocol !== "https:" && u.protocol !== "http:") return target;
  if (u.pathname !== "/embed/comments" && u.pathname !== "/embed/status") return target;
  let eo: URL;
  try {
    eo = new URL(engineOrigin);
  } catch {
    return target;
  }

  const page = referrerPageUrl(referrer, initiator);
  if (!page) return target;
  return rewritePageParams(u.href, ["embed_url"], (o) => o === eo.origin, () => page) ?? target;
}

export function virtualGiscusOrigin(target: string, referrer: string, engineOrigin: string, initiator?: string): string {
  if (!target.includes("?") || !/giscus\.app/i.test(target)) return target;
  let u: URL;
  try {
    u = new URL(target);
  } catch {
    return target;
  }
  if (!/^https?:$/.test(u.protocol)) return target;
  if (u.host !== "giscus.app") return target;

  if (!u.pathname.endsWith("/widget")) return target;
  let eo: URL;
  try {
    eo = new URL(engineOrigin);
  } catch {
    return target;
  }

  const page = referrerPageUrl(referrer, initiator);
  if (!page) return target;
  return rewritePageParams(u.href, ["origin", "backLink", "term"], (o) => o === eo.origin, (du) => page + (du.hash || "")) ?? u.href;
}

export function virtualUtterancesOrigin(target: string, referrer: string, engineOrigin: string, initiator?: string): string {
  if (!target.includes("?") || !/utteranc\.es/i.test(target)) return target;
  let u: URL;
  try {
    u = new URL(target);
  } catch {
    return target;
  }
  if (!/^https?:$/.test(u.protocol)) return target;
  if (u.host !== "utteranc.es") return target;

  if (u.pathname !== "/utterances.html") return target;
  let eo: URL;
  try {
    eo = new URL(engineOrigin);
  } catch {
    return target;
  }

  const page = referrerPageUrl(referrer, initiator);
  if (!page) return target;
  return rewritePageParams(u.href, ["origin"], (o) => o === eo.origin, () => page) ?? target;
}

export function virtualCaptchafoxSite(target: string, referrer: string, engineOrigin: string, initiator?: string): string {
  if (!target.includes("?") || !/api\.captchafox\.com/i.test(target)) return target;
  let u: URL;
  try {
    u = new URL(target);
  } catch {
    return target;
  }
  if (!/^https?:$/.test(u.protocol)) return target;
  if (u.host !== "api.captchafox.com") return target;
  if (!/^\/captcha\/[^/]+\/config$/.test(u.pathname)) return target;
  const page = referrerPageUrl(referrer, initiator);
  if (!page) return target;
  return rewritePageParams(u.href, ["site"], (o) => isEngineOriginValue(o, engineOrigin), () => page) ?? target;
}

export function isCaptchafoxChallengeUrl(target: string): boolean {
  if (!/api\.captchafox\.com/i.test(target)) return false;
  let u: URL;
  try {
    u = new URL(target);
  } catch {
    return false;
  }
  if (!/^https?:$/.test(u.protocol)) return false;
  if (u.host !== "api.captchafox.com") return false;
  return /^\/captcha\/[^/]+\/challenge$/.test(u.pathname);
}

export function virtualCaptchafoxChallengeBody(body: string, referrer: string, engineOrigin: string, initiator?: string): string {
  try {
    new URL(engineOrigin);
  } catch {
    return body;
  }

  const parent = referrerPageUrl(referrer, initiator);
  if (!parent) return body;
  let vu: URL;
  try {
    vu = new URL(parent);
  } catch {
    return body;
  }
  const isEngine = (v: string): boolean => isEngineHostValue(v, engineOrigin, false);
  if (body.replace(/^\s+/, "").startsWith("{")) {
    let obj: unknown;
    try {
      obj = JSON.parse(body);
    } catch {
      return body;
    }
    if (typeof obj !== "object" || obj === null) return body;
    const rec = obj as Record<string, unknown>;
    let touched = false;
    for (const key of ["host", "hostname"]) {
      if (typeof rec[key] === "string" && isEngine(rec[key] as string)) {
        rec[key] = vu.hostname;
        touched = true;
      }
    }
    return touched ? JSON.stringify(obj) : body;
  }
  const m = /(^|&)host=([^&]*)/.exec(body);
  if (!m || !m[2]) return body;
  let dec: string;
  try {
    dec = decodeURIComponent(m[2].replace(/\+/g, "%20"));
  } catch {
    return body;
  }
  if (!isEngine(dec)) return body;
  const fixed = encodeURIComponent(vu.hostname);
  return body.slice(0, m.index) + m[1] + "host=" + fixed + body.slice(m.index + m[0].length);
}

export function virtualVkWidgetUrl(target: string, referrer: string, engineOrigin: string, initiator?: string): string {
  if (!target.includes("?") || !/vk\.com/i.test(target)) return target;
  let u: URL;
  try {
    u = new URL(target);
  } catch {
    return target;
  }
  if (!/^https?:$/.test(u.protocol)) return target;
  if (u.host === "vk.com") {
    if (!/^\/(al_)?widget_[a-z]+\.php$/.test(u.pathname)) return target;
    const m = /([?&])url=([^&]*)/.exec(u.search);
    if (!m || !m[2]) return target;
    let dec: string;
    try {
      dec = decodeURIComponent(m[2]);
    } catch {
      return target;
    }
    let du: URL;
    try {
      du = new URL(dec);
    } catch {
      return target;
    }
    if (!/^https?:$/.test(du.protocol)) return target;
    
    if (!isEngineOriginValue(du.origin, engineOrigin))
      return target;

    const page = referrerPageUrl(referrer, initiator);
    if (!page) return target;
    return u.href.replace(m[0], () => m[1] + "url=" + encodeURIComponent(page));
  }
  if (u.host === "login.vk.com") {
    if (u.searchParams.get("act") !== "openapi") return target;
    const m = /([?&])location=([^&]*)/.exec(u.search);
    if (!m || !m[2]) return target;
    let dec: string;
    try {
      dec = decodeURIComponent(m[2]);
    } catch {
      return target;
    }
    
    if (!isEngineHostValue(dec, engineOrigin, false)) return target;
    const parent = referrerPageUrl(referrer, initiator);
    if (!parent) return target;
    let vu: URL;
    try {
      vu = new URL(parent);
    } catch {
      return target;
    }
    return u.href.replace(m[0], () => m[1] + "location=" + encodeURIComponent(vu.hostname));
  }
  return target;
}

export function virtualYandexCaptchaUrl(target: string, referrer: string, engineOrigin: string, initiator?: string): string {
  if (!target.includes("?") || !/(?:captcha-api\.yandex\.ru|smartcaptcha\.yandexcloud\.net)/i.test(target)) return target;
  let u: URL;
  try {
    u = new URL(target);
  } catch {
    return target;
  }
  if (!/^https?:$/.test(u.protocol)) return target;
  if (u.host !== "captcha-api.yandex.ru" && u.host !== "smartcaptcha.yandexcloud.net")
    return target;

  if (
    !/^\/(checkbox|advanced|backend)\.[^/]+\.html$/.test(u.pathname) &&
    !u.pathname.startsWith("/challenge-")
  )
    return target;
  let fixed = u.href;
  let changed = false;

  const hm = /([?&])host=([^&]*)/.exec(u.search);
  if (hm && hm[2]) {
    let hdec = "";
    try {
      hdec = decodeURIComponent(hm[2]);
    } catch {
      hdec = "";
    }
    if (hdec && isEngineHostValue(hdec, engineOrigin)) {
      const parent = referrerOrigin(referrer, initiator);
      if (parent) {
        try {
          fixed = fixed.replace(hm[0], () => hm[1] + "host=" + encodeURIComponent(new URL(parent).host));
          changed = true;
        } catch {
        }
      }
    }
  }

  const am = /([?&])href=([^&]*)/.exec(u.search);
  if (am && am[2]) {
    let adec = "";
    try {
      adec = decodeURIComponent(am[2]);
    } catch {
      adec = "";
    }
    let au: URL | null = null;
    if (adec) {
      try {
        au = new URL(adec);
      } catch {
        au = null;
      }
    }
    if (
      au &&
      /^https?:$/.test(au.protocol) &&
      isEngineOriginValue(au.origin, engineOrigin)
    ) {
      const page = referrerPageUrl(referrer, initiator);
      if (page) {
        fixed = fixed.replace(am[0], () => am[1] + "href=" + encodeURIComponent(page));
        changed = true;
      }
    }
  }
  return changed ? fixed : target;
}

export function virtualHcaptchaFrameFragment(target: string, engineOrigin: string, initiator?: string): string {
  if (!initiator || !target.includes("newassets.hcaptcha.com")) return target;
  let u: URL;
  let parentUrl: URL;
  try {
    u = new URL(target);
    parentUrl = new URL(initiator);
  } catch {
    return target;
  }
  if (!/^https?:$/.test(u.protocol) || u.host !== "newassets.hcaptcha.com") return target;
  if (!/^https?:$/.test(parentUrl.protocol)) return target;
  if (!u.pathname.startsWith("/captcha/") || !u.pathname.endsWith("/hcaptcha.html")) return target;
  const cut = target.indexOf("#");
  if (cut < 0) return target;
  let fragment = target.slice(cut);
  let changed = false;

  const hm = /([#&])host=([^&]*)/.exec(fragment);
  if (hm && hm[2]) {
    let decHost = "";
    try { decHost = decodeURIComponent(hm[2]); } catch { decHost = ""; }
    if (decHost && isEngineHostValue(decHost, engineOrigin)) {
      fragment = fragment.replace(hm[0], () => hm[1] + "host=" + encodeURIComponent(parentUrl.hostname));
      changed = true;
    }
  }

  const om = /([#&])origin=([^&]*)/.exec(fragment);
  if (om && om[2]) {
    let decOrigin = "";
    try { decOrigin = decodeURIComponent(om[2]); } catch { decOrigin = ""; }
    if (decOrigin && decOrigin === engineOrigin) {
      fragment = fragment.replace(om[0], () => om[1] + "origin=" + encodeURIComponent(parentUrl.origin));
      changed = true;
    }
  }

  return changed ? target.slice(0, cut) + fragment : target;
}

export function isChallengeFrameUrl(target: string): boolean {
  if (!target.includes("recaptcha") && !target.includes("challenges.cloudflare.com") && !target.includes("hcaptcha.com")) return false;
  let u: URL;
  try {
    u = new URL(target);
  } catch {
    return false;
  }
  if (u.protocol !== "https:" && u.protocol !== "http:") return false;
  const h = u.hostname;
  if (h === "www.google.com" || h === "www.recaptcha.net" || h === "recaptcha.net") {
    return u.pathname.startsWith("/recaptcha/");
  }
  return (
    h === "challenges.cloudflare.com" || h === "hcaptcha.com" || h === "newassets.hcaptcha.com"
  );
}

export function challengeHostHint(target: string): CaptchaProvider | null {
  if (!target.includes("recaptcha") && !target.includes("challenges.cloudflare.com") && !target.includes("hcaptcha.com")) return null;
  let u: URL;
  try {
    u = new URL(target);
  } catch {
    return null;
  }
  if (u.protocol !== "https:" && u.protocol !== "http:") return null;
  const h = u.hostname;
  if (h === "www.google.com" || h === "www.recaptcha.net" || h === "recaptcha.net" || h === "www.gstatic.com") {
    return u.pathname.startsWith("/recaptcha/") ? "recaptcha" : null;
  }
  if (h === "challenges.cloudflare.com") return "turnstile";
  if (h === "hcaptcha.com" || h === "newassets.hcaptcha.com") return "hcaptcha";
  return null;
}

export function isCaptchaVerifyUrl(target: string): boolean {
  if (!target.includes("/userverify") && !target.includes("/checkcaptcha")) return false;
  let u: URL;
  try {
    u = new URL(target);
  } catch {
    return false;
  }
  const h = u.hostname;
  const p = u.pathname;
  if (h === "www.google.com" || h === "www.recaptcha.net" || h === "recaptcha.net") {
    return p.startsWith("/recaptcha/api2/userverify") || p.startsWith("/recaptcha/api/userverify");
  }
  return h === "hcaptcha.com" && p.startsWith("/checkcaptcha");
}


function decodeReferrerDest(refU: URL, withSearch = false): string | null {
  let ref = decodePath(refU.pathname);
  if (!ref && refU.pathname.startsWith(NAVH + "/")) {
    const nd =
      decodeNavHandlePath(refU.pathname.slice(NAVH.length + 1)) ??
      decodeNavHandlePath(refU.pathname.slice(NAVH.length + 1), { expired: true });
    if (nd) ref = withSearch ? nd + (refU.search || "") : nd;
  }
  if (!ref && queryHandleToken(refU.search) !== null) {
    ref =
      decodeQueryHandle(refU)?.destination ??
      decodeQueryHandle(refU, { expired: true })?.destination ??
      null;
  }
  if (!ref) {
    ref = decodeLegacyRoute(refU.pathname);
  }
  return ref;
}

export function referrerOrigin(referrer: string, initiator?: string): string | null {

  if (initiator) {
    try {
      const u = new URL(initiator);
      if (u.protocol === "https:" || u.protocol === "http:") return u.origin;
    } catch {  }
  }
  if (!referrer) return null;
  try {
    const ref = decodeReferrerDest(new URL(referrer, "https://zl.invalid/"));
    return ref ? new URL(ref).origin : null;
  } catch {
    return null;
  }
}

export function referrerPageUrl(referrer: string, initiator?: string): string | null {
  if (initiator) {
    try {
      const u = new URL(initiator);
      if (u.protocol === "https:" || u.protocol === "http:") return u.href;
    } catch {  }
  }
  if (!referrer) return null;
  try {
    return decodeReferrerDest(new URL(referrer, "https://zl.invalid/"), true);
  } catch {
    return null;
  }
}

function percentDecode(s: string): string {
  try {
    return decodeURIComponent(s.replace(/%(?![0-9A-Fa-f]{2})/g, "%25"));
  } catch {
    return s;
  }
}

