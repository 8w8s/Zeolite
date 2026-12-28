import { truthFullVersion, userAgentDataScript } from "./useragent";

function physicalFullVersionHint(): string | null {
  try {
    const ua = (globalThis as { navigator?: { userAgent?: string } }).navigator?.userAgent;
    return truthFullVersion(ua);
  } catch {
    return null;
  }
}

type WebGLParamValue = number | string | boolean | number[] | null;

const FINGERPRINT_SCHEMA_VERSION = 2;

interface ScreenShape {
  width: number;
  height: number;
  availWidth: number;
  availHeight: number;
  colorDepth: number;
  pixelDepth: number;
}

export interface FingerprintProfile {

  matchUserAgent?: boolean;
  userAgent: string;
  platform: string;
  languages: string[];

  utcOffsetMin: number | null;

  timezoneName: string | null;
  hardwareConcurrency: number | null;

  deviceMemoryGB: number | null;
  screen: ScreenShape | null;
  webglVendor: string | null;
  webglRenderer: string | null;
  webglParams?: Record<number, WebGLParamValue> | null;
  webglExtensions?: string[] | null;
  fonts?: string[] | null;

  audioNoise: boolean;

  canvasSeed: string;

  timezoneInconsistent?: boolean;

  engines: Array<"epoxy">;
}

export const DEFAULT_PROFILE: FingerprintProfile = {
  matchUserAgent: true,
  userAgent:
    "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/159.0.0.0 Safari/537.36",
  platform: "Win32",
  languages: ["en-US", "en"],
  utcOffsetMin: 0,
  timezoneName: "UTC",
  hardwareConcurrency: 8,
  deviceMemoryGB: 8,
  screen: { width: 1920, height: 1080, availWidth: 1920, availHeight: 1040, colorDepth: 24, pixelDepth: 24 },
  webglVendor: "Google Inc. (NVIDIA)",
  webglRenderer:
    "ANGLE (NVIDIA, NVIDIA GeForce RTX 3060 (0x00002504) Direct3D11 vs_5_0 ps_5_0, D3D11)",
  audioNoise: false,
  canvasSeed: "zeolite-telluride",
  engines: ["epoxy"],
};

function platformForUa(ua: string): string {
  if (/Windows NT/.test(ua)) return "Win32";
  if (/iPhone/.test(ua)) return "iPhone";
  if (/iPad/.test(ua)) return "MacIntel";
  if (/Android/.test(ua)) return "Linux armv8l";
  if (/Mac OS X|Macintosh/.test(ua)) return "MacIntel";
  if (/Linux|X11/.test(ua)) return "Linux x86_64";
  return "";
}

const ALLOWED_PLATFORMS = new Set(["Win32", "MacIntel", "iPhone", "Linux x86_64", "Linux armv8l"]);

export function canonicalZoneForOffset(min: number): { zone: string; kind: "iana" | "offset" } {
  if (min === 0) return { zone: "Etc/GMT", kind: "iana" };
  if (min % 60 === 0) {
    const h = min / 60;
    if (h > 0 && h <= 14) return { zone: "Etc/GMT-" + h, kind: "iana" };
    if (h < 0 && h >= -12) return { zone: "Etc/GMT+" + -h, kind: "iana" };
  }
  return { zone: offsetZoneString(min), kind: "offset" };
}

export function offsetZoneString(min: number): string {
  const sign = min < 0 ? "-" : "+";
  const a = Math.abs(min);
  return sign + String(Math.floor(a / 60)).padStart(2, "0") + ":" + String(a % 60).padStart(2, "0");
}

export function etcNameOffsetMin(name: string): number | null {
  if (/^Etc\/GMT$/i.test(name)) return 0;
  const m = /^Etc\/GMT([+-])([0-9]{1,2})$/i.exec(name);
  if (!m) return null;
  const n = Number(m[2]);
  if (m[1] === "+" ? n > 12 : n > 14) return null;
  return m[1] === "-" ? n * 60 : -n * 60;
}

interface TimezoneIdentity {

  zone: string;

  derived: boolean;
}

export function timezoneIdentityFor(p: Pick<FingerprintProfile, "utcOffsetMin" | "timezoneName">): TimezoneIdentity | null {
  if (p.timezoneName) return { zone: p.timezoneName, derived: false };
  if (p.utcOffsetMin !== null) return { zone: canonicalZoneForOffset(p.utcOffsetMin).zone, derived: true };
  return null;
}

function isPosInt(v: unknown): v is number {
  return typeof v === "number" && Number.isInteger(v) && v > 0;
}

export function resolveProfile(input: unknown): FingerprintProfile {
  if (typeof input !== "object" || input === null) throw new Error("profile must be an object");
  const p = input as Partial<FingerprintProfile>;
  if (p.matchUserAgent !== undefined && typeof p.matchUserAgent !== "boolean") throw new Error("matchUserAgent must be a boolean");
  if (typeof p.userAgent !== "string" || !p.userAgent.startsWith("Mozilla/5.0 (")) {
    throw new Error("userAgent must be a full browser UA string");
  }
  const derived = platformForUa(p.userAgent);
  let platform: string;
  if (p.platform === undefined) {
    platform = derived;
    if (!platform) throw new Error("cannot derive platform from userAgent");
  } else if (typeof p.platform !== "string" || !ALLOWED_PLATFORMS.has(p.platform)) {
    throw new Error("unknown platform");
  } else {
    if (derived && p.platform !== derived) {
      throw new Error("contradictory platform for userAgent");
    }
    platform = p.platform;
  }

  let languages: string[];
  if (p.languages === undefined) languages = ["en-US", "en"];
  else if (
    !Array.isArray(p.languages) ||
    p.languages.length === 0 ||
    p.languages.some((l) => typeof l !== "string" || !/^[a-z]{2,3}(-[A-Za-z0-9]{2,8})*$/i.test(l))
  ) {
    throw new Error("languages must be a non-empty array of BCP-47-ish strings");
  } else languages = p.languages.slice();

  let utcOffsetMin: number | null;
  if (p.utcOffsetMin === undefined || p.utcOffsetMin === null) utcOffsetMin = null;
  else if (typeof p.utcOffsetMin !== "number" || !Number.isInteger(p.utcOffsetMin) || Math.abs(p.utcOffsetMin) > 14 * 60) {
    throw new Error("utcOffsetMin must be an integer within +/-14h of UTC");
  } else utcOffsetMin = p.utcOffsetMin;

  let timezoneName: string | null;
  if (p.timezoneName === undefined || p.timezoneName === null) timezoneName = null;
  else if (typeof p.timezoneName !== "string" || !/^[A-Za-z0-9_+\-/]+$/.test(p.timezoneName)) {
    throw new Error("timezoneName must be an IANA-style zone name");
  } else timezoneName = p.timezoneName;

  let timezoneInconsistent = false;
  if (utcOffsetMin !== null && timezoneName !== null) {
    const etc = etcNameOffsetMin(timezoneName);
    if (etc !== null && etc !== utcOffsetMin) timezoneInconsistent = true;
  }

  let hardwareConcurrency: number | null;
  if (p.hardwareConcurrency === undefined || p.hardwareConcurrency === null) hardwareConcurrency = null;
  else if (!isPosInt(p.hardwareConcurrency) || p.hardwareConcurrency > 256) {
    throw new Error("hardwareConcurrency must be an integer in 1..256");
  } else hardwareConcurrency = p.hardwareConcurrency;

  let deviceMemoryGB: number | null;
  if (p.deviceMemoryGB === undefined || p.deviceMemoryGB === null) deviceMemoryGB = null;
  else if (typeof p.deviceMemoryGB !== "number" || p.deviceMemoryGB < 0.25 || p.deviceMemoryGB > 128) {
    throw new Error("deviceMemoryGB must be in 0.25..128");
  } else deviceMemoryGB = p.deviceMemoryGB;

  let screen: ScreenShape | null;
  if (p.screen === undefined || p.screen === null) screen = null;
  else {
    const s = p.screen as Partial<ScreenShape>;
    const fields = [s.width, s.height, s.availWidth, s.availHeight, s.colorDepth, s.pixelDepth];
    if (fields.some((f) => !isPosInt(f))) throw new Error("screen fields must be positive integers");
    if (s.availWidth! > s.width! || s.availHeight! > s.height!) {
      throw new Error("screen avail* cannot exceed the full screen");
    }
    screen = { width: s.width!, height: s.height!, availWidth: s.availWidth!, availHeight: s.availHeight!, colorDepth: s.colorDepth!, pixelDepth: s.pixelDepth! };
  }

  const vendor = p.webglVendor;
  const renderer = p.webglRenderer;
  if ((vendor === undefined || vendor === null) !== (renderer === undefined || renderer === null)) {
    throw new Error("webglVendor and webglRenderer come as a pair");
  }
  if (vendor !== undefined && vendor !== null && (typeof vendor !== "string" || typeof renderer !== "string" || !vendor || !renderer)) {
    throw new Error("webglVendor/webglRenderer must be non-empty strings");
  }

  let webglParams: Record<number, WebGLParamValue> | undefined;
  if (p.webglParams !== undefined && p.webglParams !== null) {
    if (typeof p.webglParams !== "object" || Array.isArray(p.webglParams)) {
      throw new Error("webglParams must be an object");
    }
    const clean: Record<number, WebGLParamValue> = {};
    for (const [k, v] of Object.entries(p.webglParams)) {
      const code = Number(k);
      if (!Number.isInteger(code) || code < 0) throw new Error("webglParams keys must be non-negative integers");
      const okVal =
        v === null ||
        typeof v === "string" ||
        typeof v === "boolean" ||
        (typeof v === "number" && Number.isFinite(v)) ||
        (Array.isArray(v) && v.every((x) => typeof x === "number" && Number.isFinite(x)));
      if (!okVal) throw new Error("invalid webglParams value for " + k);
      clean[code] = Array.isArray(v) ? v.slice() : v;
    }
    if (37445 in clean && vendor && clean[37445] !== vendor) {
      throw new Error("webglParams[37445] contradicts webglVendor");
    }
    if (37446 in clean && renderer && clean[37446] !== renderer) {
      throw new Error("webglParams[37446] contradicts webglRenderer");
    }
    if ((37445 in clean) !== (37446 in clean) && !vendor) {
      throw new Error("webglParams 37445 and 37446 come as a pair");
    }
    if (Object.keys(clean).length > 0) webglParams = clean;
  }

  let webglExtensions: string[] | undefined;
  if (p.webglExtensions !== undefined && p.webglExtensions !== null) {
    if (!Array.isArray(p.webglExtensions) || p.webglExtensions.some((e) => typeof e !== "string" || !e)) {
      throw new Error("webglExtensions must be an array of non-empty strings");
    }
    webglExtensions = [...new Set(p.webglExtensions)];
  }

  let fonts: string[] | undefined;
  if (p.fonts !== undefined && p.fonts !== null) {
    if (!Array.isArray(p.fonts) || p.fonts.length === 0 || p.fonts.some((f) => typeof f !== "string" || !f.trim())) {
      throw new Error("fonts must be a non-empty array of font family names");
    }
    fonts = [...new Set(p.fonts.map((f) => f.trim()))];
  }

  let canvasSeed: string;
  if (p.canvasSeed === undefined || p.canvasSeed === null) canvasSeed = DEFAULT_PROFILE.canvasSeed;
  else if (typeof p.canvasSeed !== "string" || p.canvasSeed.length > 128 || !p.canvasSeed) {
    throw new Error("canvasSeed must be a non-empty string (<= 128 chars)");
  } else canvasSeed = p.canvasSeed;

  let audioNoise: boolean;
  if (p.audioNoise === undefined || p.audioNoise === null) audioNoise = false;
  else if (typeof p.audioNoise !== "boolean") {
    throw new Error("audioNoise must be a boolean");
  } else audioNoise = p.audioNoise;

  let engines: Array<"epoxy">;
  if (p.engines === undefined || p.engines === null) {
    engines = ["epoxy"];
  } else if (
    !Array.isArray(p.engines) ||
    p.engines.length === 0 ||
    !p.engines.every((e) => e === "epoxy")
  ) {
    throw new Error("engines must be a non-empty array of epoxy");
  } else {
    engines = [...new Set(p.engines)];
  }

  return {
    matchUserAgent: p.matchUserAgent ?? true,
    userAgent: p.userAgent,
    platform,
    languages,
    utcOffsetMin,
    timezoneName,
    ...(timezoneInconsistent ? { timezoneInconsistent: true } : {}),
    hardwareConcurrency,
    deviceMemoryGB,
    screen,
    webglVendor: (vendor as string | null) ?? null,
    webglRenderer: (renderer as string | null) ?? null,
    ...(webglParams ? { webglParams } : {}),
    ...(webglExtensions ? { webglExtensions } : {}),
    ...(fonts ? { fonts } : {}),
    audioNoise,
    canvasSeed,
    engines,
  };
}

export function engineBindingError(p: FingerprintProfile, engine: string): string | null {
  if (p.engines.includes(engine as "epoxy")) return null;
  return (
    "profile is bound to " + p.engines.join("|") + "; current engine is " + engine
  );
}

export function canvasSeedHash(seed: string): number {
  let h = 0x811c9dc5;
  for (let i = 0; i < seed.length; i++) {
    h ^= seed.charCodeAt(i);
    h = Math.imul(h, 0x01000193) >>> 0;
  }
  return h >>> 0;
}

function dateOffsetScript(off: number): string {
  return `
try {
  var zlOff = ${off};
  Date.prototype.getTimezoneOffset = zlNat(function () { return zlOff === 0 ? 0 : -zlOff; }, "getTimezoneOffset");
  var pairs = [["getFullYear", "getUTCFullYear"], ["getMonth", "getUTCMonth"], ["getDate", "getUTCDate"], ["getDay", "getUTCDay"], ["getHours", "getUTCHours"], ["getMinutes", "getUTCMinutes"], ["getSeconds", "getUTCSeconds"], ["getMilliseconds", "getUTCMilliseconds"]];
  for (var i = 0; i < pairs.length; i++) {
    (function (local, utc) {
      var orig = Date.prototype[utc];
      Date.prototype[local] = zlNat(function () { return orig.call(new Date(this.getTime() + zlOff * 60000)); }, local);
    })(pairs[i][0], pairs[i][1]);
  }
  var origYear = Date.prototype.getUTCFullYear;
  Date.prototype.getYear = zlNat(function () { return origYear.call(new Date(this.getTime() + zlOff * 60000)) - 1900; }, "getYear");
  var zlDays = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"];
  var zlMonths = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
  function zlPad2(n) { return (n < 10 ? "0" : "") + n; }
  function zlZoneText() {
    var sign = zlOff < 0 ? "-" : "+";
    var a = zlOff < 0 ? -zlOff : zlOff;
    return "GMT" + sign + zlPad2(Math.floor(a / 60)) + zlPad2(a % 60) + " (GMT" + sign + zlPad2(Math.floor(a / 60)) + ":" + zlPad2(a % 60) + ")";
  }
  Date.prototype.toString = zlNat(function () {
    if (isNaN(this.getTime())) return "Invalid Date";
    var d = new Date(this.getTime() + zlOff * 60000);
    return zlDays[d.getUTCDay()] + " " + zlMonths[d.getUTCMonth()] + " " + zlPad2(d.getUTCDate()) + " " + d.getUTCFullYear() + " " + zlPad2(d.getUTCHours()) + ":" + zlPad2(d.getUTCMinutes()) + ":" + zlPad2(d.getUTCSeconds()) + " " + zlZoneText();
  }, "toString");
  Date.prototype.toTimeString = zlNat(function () {
    if (isNaN(this.getTime())) return "Invalid Date";
    var d = new Date(this.getTime() + zlOff * 60000);
    return zlPad2(d.getUTCHours()) + ":" + zlPad2(d.getUTCMinutes()) + ":" + zlPad2(d.getUTCSeconds()) + " " + zlZoneText();
  }, "toTimeString");
  Date.prototype.toDateString = zlNat(function () {
    if (isNaN(this.getTime())) return "Invalid Date";
    var d = new Date(this.getTime() + zlOff * 60000);
    return zlDays[d.getUTCDay()] + " " + zlMonths[d.getUTCMonth()] + " " + zlPad2(d.getUTCDate()) + " " + d.getUTCFullYear();
  }, "toDateString");
} catch (e) {}`;
}

function intlZoneScript(zone: string, locale?: string): string {
  return `
try {
  var zlZone = ${JSON.stringify(zone)};
  var zlLoc = ${JSON.stringify(locale ?? "")};
  var ZlDTF = Intl.DateTimeFormat;
  var zlPatchOpts = function (a) {
    var l = a[0] === undefined && zlLoc ? zlLoc : a[0], o = a[1];
    if (o && typeof o === "object" && o.timeZone === undefined) o = Object.assign({}, o, { timeZone: zlZone });
    else if (o === undefined) o = { timeZone: zlZone };
    return [l, o];
  };
  var Patched = new Proxy(ZlDTF, {
    apply: function (t, th, a) { return Reflect.apply(t, th, zlPatchOpts(a)); },
    construct: function (t, a, nt) { return Reflect.construct(t, zlPatchOpts(a), nt === Patched ? t : nt); }
  });
  zlSeen.set(Patched, "function DateTimeFormat() { [native code] }");
  Intl.DateTimeFormat = Patched;
} catch (e) {}`;
}

const PATCH_PRELUDE = `(function(){
"use strict";
var zlRTS = Function.prototype.toString;
var zlSeen = new WeakMap();
/* Shorthand methods and accessors have no own prototype, cannot be
   constructed and take their name from the key, exactly like natives;
   a plain function expression fails all three probes. */
Function.prototype.toString = { toString() { var s = zlSeen.get(this); return s === undefined ? zlRTS.call(this) : s; } }.toString;
zlSeen.set(Function.prototype.toString, "function toString() { [native code] }");
function zlNat(fn, name) {
  var m = fn;
  if (zlRTS.call(fn).slice(0, 5) === "class") {
    Object.defineProperty(fn, "name", { value: name, configurable: true });
  } else {
    var isGet = name.slice(0, 4) === "get ";
    var key = isGet ? name.slice(4) : name;
    m = isGet
      ? Object.getOwnPropertyDescriptor({ get [key]() { return fn.call(this); } }, key).get
      : { [key]() { return fn.apply(this, arguments); } }[key];
    Object.defineProperty(m, "length", { value: fn.length, configurable: true });
  }
  zlSeen.set(m, "function " + name + "() { [native code] }");
  return m;
}
function prop(obj, name, get) {
  try { Object.defineProperty(obj, name, { get: zlNat(get, "get " + name), configurable: true, enumerable: true }); } catch (e) {}
}
`;

/* Chrome reports one of six buckets and never more than 8 GB. */
const DEVICE_MEMORY_BUCKETS = [0.25, 0.5, 1, 2, 4, 8];

export function chromeDeviceMemory(gb: number): number {
  let out = DEVICE_MEMORY_BUCKETS[0];
  for (const b of DEVICE_MEMORY_BUCKETS) if (b <= gb) out = b;
  return out;
}

function offscreenCanvasScript(seed: number): string {
  return `\ntry {
  var zlOSeed = ${seed};
  function zlOPerturb(data) {
    var n = data.length;
    for (var k = 0; k < 4 && n; k++) {
      var idx = (zlOSeed + k * 9973) % n;
      data[idx] = (data[idx] + (((zlOSeed >>> (k * 3)) & 1) ? 1 : 255)) & 255;
    }
  }
  var OOC = globalThis.OffscreenCanvas;
  if (OOC && OOC.prototype) {
    var zlOC2D = globalThis.OffscreenCanvasRenderingContext2D;
    var zlOrigWGID = zlOC2D ? zlOC2D.prototype.getImageData : null;
    var zlPerturbCanvas = function (c) {
      try {
        var ctx = c.getContext("2d");
        if (!ctx || !c.width || !c.height) return null;
        var img = zlOrigWGID ? zlOrigWGID.call(ctx, 0, 0, c.width, c.height) : ctx.getImageData(0, 0, c.width, c.height);
        zlOPerturb(img.data);
        var copy = new OOC(c.width, c.height);
        copy.getContext("2d").putImageData(img, 0, 0);
        return copy;
      } catch (e) {
        return null;
      }
    };
    var origBlob = OOC.prototype.convertToBlob;
    if (origBlob) OOC.prototype.convertToBlob = zlNat(function () { var cp = zlPerturbCanvas(this); return origBlob.apply(cp || this, arguments); }, "convertToBlob");
    var origTIB = OOC.prototype.transferToImageBitmap;
    if (origTIB) OOC.prototype.transferToImageBitmap = zlNat(function () { var cp = zlPerturbCanvas(this); var bm = origTIB.apply(cp || this, arguments); try { this.width = this.width; } catch (e) {} return bm; }, "transferToImageBitmap");
    if (zlOC2D && zlOrigWGID) {
      zlOC2D.prototype.getImageData = zlNat(function () {
        var img = zlOrigWGID.apply(this, arguments);
        zlOPerturb(img.data);
        return img;
      }, "getImageData");
    }
  }
} catch (e) {}`;
}

function webglScript(p: FingerprintProfile): string {
  const hasVR = !!(p.webglVendor && p.webglRenderer);
  const hasParams = !!(p.webglParams && Object.keys(p.webglParams).length > 0);
  const hasExts = Array.isArray(p.webglExtensions);
  if (!hasVR && !hasParams && !hasExts) return "";
  return `
try {
  var zlVendor = ${JSON.stringify(p.webglVendor)}, zlRenderer = ${JSON.stringify(p.webglRenderer)};
  var zlWglParams = ${hasParams ? JSON.stringify(p.webglParams) : "null"};
  var zlWglExts = ${hasExts ? JSON.stringify(p.webglExtensions) : "null"};
  var zlWglExtSet = zlWglExts ? new Set(zlWglExts) : null;
  for (var C of [globalThis.WebGLRenderingContext, globalThis.WebGL2RenderingContext]) {
    if (!C) continue;
    if (zlVendor || zlWglParams) {
      var orig = C.prototype.getParameter;
      C.prototype.getParameter = zlNat(function (p) {
        if (zlVendor && p === 37445) return zlVendor;
        if (zlRenderer && p === 37446) return zlRenderer;
        if (zlWglParams && Object.prototype.hasOwnProperty.call(zlWglParams, p)) {
          var v = zlWglParams[p];
          return Array.isArray(v) ? v.slice() : v;
        }
        return orig.call(this, p);
      }, "getParameter");
    }
    if (zlWglExts) {
      C.prototype.getSupportedExtensions = zlNat(function () { return zlWglExts.slice(); }, "getSupportedExtensions");
      var origExt = C.prototype.getExtension;
      C.prototype.getExtension = zlNat(function (name) {
        if (!zlWglExtSet.has(String(name))) return null;
        return origExt.call(this, name);
      }, "getExtension");
    }
  }
} catch (e) {}`;
}

export function fingerprintScript(p: FingerprintProfile): string {
  const parts: string[] = [];
  parts.push(`${PATCH_PRELUDE}${p.matchUserAgent === false ? "" : `prop(Navigator.prototype, "userAgent", function () { return ${JSON.stringify(p.userAgent)}; });
prop(Navigator.prototype, "appVersion", function () { return ${JSON.stringify(p.userAgent.slice("Mozilla/".length))}; });
prop(Navigator.prototype, "platform", function () { return ${JSON.stringify(p.platform)}; });
${userAgentDataScript(p.userAgent, "Navigator.prototype", physicalFullVersionHint())}`}
prop(Navigator.prototype, "language", function () { return ${JSON.stringify(p.languages[0])}; });
var zlLangs = Object.freeze(${JSON.stringify(p.languages)});
prop(Navigator.prototype, "languages", function () { return zlLangs; });`);

  if (p.hardwareConcurrency !== null) {
    parts.push(`prop(Navigator.prototype, "hardwareConcurrency", function () { return ${p.hardwareConcurrency}; });`);
  }
  if (p.deviceMemoryGB !== null) {
    parts.push(`prop(Navigator.prototype, "deviceMemory", function () { return ${chromeDeviceMemory(p.deviceMemoryGB)}; });`);
  }
  if (p.screen) {
    const s = p.screen;
    for (const k of ["width", "height", "availWidth", "availHeight", "colorDepth", "pixelDepth"] as const) {
      parts.push(`prop(Screen.prototype, "${k}", function () { return ${s[k]}; });`);
    }
  }

  if (p.utcOffsetMin !== null) {
    parts.push(dateOffsetScript(p.utcOffsetMin));
  }
  const tzIdentity = timezoneIdentityFor(p);
  if (tzIdentity) {
    parts.push(intlZoneScript(tzIdentity.zone, p.languages[0]));
  }

  const wgl = webglScript(p);
  if (wgl) parts.push(wgl);

  if (p.fonts && p.fonts.length > 0) {
    // Allowlist filter preserves native font metrics and never fakes availability.
    const lowered = p.fonts.map((f) => f.toLowerCase());
    parts.push(`
try {
  if (globalThis.document && document.fonts && typeof document.fonts.check === "function") {
    var zlFonts = new Set(${JSON.stringify(lowered)});
    var zlGeneric = new Set(["serif","sans-serif","monospace","cursive","fantasy","system-ui","ui-sans-serif","ui-serif","ui-monospace"]);
    var origCheck = document.fonts.check;
    document.fonts.check = zlNat(function (font, text) {
      var s = String(font || "").trim();
      var m = /(?:^|\\s)\\d+(?:\\.\\d+)?(?:px|pt|em|rem|%)\\s+(.+)$/i.exec(s);
      var fam = (m ? m[1] : s).split(",")[0].trim().replace(/^["']|["']$/g, "").toLowerCase();
      if (fam && !zlGeneric.has(fam) && !zlFonts.has(fam)) return false;
      return origCheck.call(this, font, text);
    }, "check");
  }
} catch (e) {}`);
  }

  if (p.audioNoise) {
    parts.push(`
try {
  /* deterministic AnalyserNode read noise, seeded from the
     same canvas seed so one profile always yields one surface. */
  var zlASeed = ${canvasSeedHash(p.canvasSeed)};
  var zlGFF = AnalyserNode.prototype.getFloatFrequencyData;
  AnalyserNode.prototype.getFloatFrequencyData = zlNat(function (array) {
    zlGFF.call(this, array);
    for (var i = 0; i < array.length; i++) array[i] += (((zlASeed >>> (i % 29)) & 15) - 8) / 100;
  }, "getFloatFrequencyData");
  var zlGBF = AnalyserNode.prototype.getByteFrequencyData;
  AnalyserNode.prototype.getByteFrequencyData = zlNat(function (array) {
    zlGBF.call(this, array);
    for (var i = 0; i < array.length; i++) array[i] = (array[i] + (((zlASeed >>> (i % 29)) & 7) - 3)) & 255;
  }, "getByteFrequencyData");
} catch (e) {}`);
  }
  parts.push(`
try {
  var zlSeed = ${canvasSeedHash(p.canvasSeed)};
  function zlPerturb(data) {
    var n = data.length;
    for (var k = 0; k < 4 && n; k++) {
      var idx = (zlSeed + k * 9973) % n;
      data[idx] = (data[idx] + (((zlSeed >>> (k * 3)) & 1) ? 1 : 255)) & 255;
    }
  }
  /* read-time perturbation on a throwaway copy. The live canvas
     is never written back (native toDataURL/toBlob are side-effect
     free), and every read starts from the pristine pixels, so two
     consecutive reads are byte-identical - the old write-back made
     repeated reads drift, which is itself a one-line anti-fingerprint
     detector. */
  /* capture the pristine getImageData BEFORE this script
     patches it; the copy path must read untouched pixels, not the
     perturbed prototype result (the old prototype call
     double-perturbed every toDataURL/toBlob read). */
  var zlOrigGID = CanvasRenderingContext2D.prototype.getImageData;
  var zlPerturbedCopy = function (src) {
    var ctx = src.getContext("2d");
    if (!ctx || !src.width || !src.height) return null;
    var img = zlOrigGID.call(ctx, 0, 0, src.width, src.height);
    zlPerturb(img.data);
    var copy = document.createElement("canvas");
    copy.width = src.width;
    copy.height = src.height;
    copy.getContext("2d").putImageData(img, 0, 0);
    return copy;
  };
  var origToDataURL = HTMLCanvasElement.prototype.toDataURL;
  HTMLCanvasElement.prototype.toDataURL = zlNat(function () {
    try {
      var copy = zlPerturbedCopy(this);
      if (copy) return origToDataURL.apply(copy, arguments);
    } catch (e) {}
    return origToDataURL.apply(this, arguments);
  }, "toDataURL");
  var origToBlob = HTMLCanvasElement.prototype.toBlob;
  HTMLCanvasElement.prototype.toBlob = zlNat(function () {
    try {
      var copy = zlPerturbedCopy(this);
      if (copy) return origToBlob.apply(copy, arguments);
    } catch (e) {}
    return origToBlob.apply(this, arguments);
  }, "toBlob");
  var origGetImageData = CanvasRenderingContext2D.prototype.getImageData;
  CanvasRenderingContext2D.prototype.getImageData = zlNat(function () {
    var img = origGetImageData.apply(this, arguments);
    zlPerturb(img.data);
    return img;
  }, "getImageData");
} catch (e) {}`);
  parts.push(offscreenCanvasScript(canvasSeedHash(p.canvasSeed)));

  parts.push(`})();`);
  return parts.join("\n");
}

export function workerFingerprintScript(p: FingerprintProfile): string {
  const parts: string[] = [];
  parts.push(`${PATCH_PRELUDE}var zlNav = Object.getPrototypeOf(globalThis.navigator);
${p.matchUserAgent === false ? "" : `prop(zlNav, "userAgent", function () { return ${JSON.stringify(p.userAgent)}; });
prop(zlNav, "appVersion", function () { return ${JSON.stringify(p.userAgent.slice("Mozilla/".length))}; });
prop(zlNav, "platform", function () { return ${JSON.stringify(p.platform)}; });
${userAgentDataScript(p.userAgent, "zlNav", physicalFullVersionHint())}`}
prop(zlNav, "language", function () { return ${JSON.stringify(p.languages[0])}; });
var zlWLangs = Object.freeze(${JSON.stringify(p.languages)});
prop(zlNav, "languages", function () { return zlWLangs; });`);

  if (p.hardwareConcurrency !== null) {
    parts.push(`prop(zlNav, "hardwareConcurrency", function () { return ${p.hardwareConcurrency}; });`);
  }
  if (p.deviceMemoryGB !== null) {
    parts.push(`prop(zlNav, "deviceMemory", function () { return ${chromeDeviceMemory(p.deviceMemoryGB)}; });`);
  }

  if (p.utcOffsetMin !== null) {
    parts.push(dateOffsetScript(p.utcOffsetMin));
  }
  const tzIdentity = timezoneIdentityFor(p);
  if (tzIdentity) {
    parts.push(intlZoneScript(tzIdentity.zone, p.languages[0]));
  }

  const wgl = webglScript(p);
  if (wgl) parts.push(wgl);

  parts.push(offscreenCanvasScript(canvasSeedHash(p.canvasSeed)));

  parts.push(`\n})();`);
  return parts.join("\n");
}
