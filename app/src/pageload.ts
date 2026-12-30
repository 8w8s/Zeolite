import { b64uEncode, keyedSiteToken } from "./codec";
import { turnRelayConfig, type TurnRelayConfig } from "./config";
import { fnv1a, pageOrigin } from "./bootstrap/siteid";
import type { SiteRule } from "./siteconfig";

export function siteToken(dest: string): string {
  const origin = pageOrigin(dest) || "unknown";
  return keyedSiteToken(origin) ?? fnv1a(origin);
}

export function vPath(dest: string): string {
  try {
    const u = new URL(dest);
    if (u.protocol !== "http:" && u.protocol !== "https:") return "";
    return u.pathname + u.search + u.hash;
  } catch {
    return "";
  }
}

export const SPA404_WATCHER =
  "(function(){if(window.top!==window)return;function q(){try{var m=/\\b404\\b|\\bnot found\\b/i;" +
  'var t=document.title||"";var h=document.querySelector("h1,h2");' +
  'if(m.test(t)||(h&&m.test(h.textContent||"")))' +
  '(globalThis.__zlSwCtl||navigator.serviceWorker.controller).postMessage({type:"zl:spa404"})}catch(e){}}' +
  "function s(){setTimeout(q,800);setTimeout(q,2500)}" +
  'if(document.readyState==="complete")s();else addEventListener("load",s)})();';

export const BLOCKED_NOTICE_WATCHER =
  "(function(){try{" +
  "var seen=new Set();" +
  "var ns=navigator.serviceWorker;if(ns&&ns.addEventListener)ns.addEventListener(\"message\",function(e){" +
  "var d=e&&e.data?e.data:null;if(!d||d.type!==\"zl:blockedNotice\")return;" +
  "var u=String(d.dest||\"\");if(!u||seen.has(u))return;" +
  "if(seen.size>=64){var f=seen.values().next().value;if(f!==undefined)seen.delete(f)}" +
  "seen.add(u);" +
  "var by=String(d.by||\"engine\");" +
  "console.warn(\"[zeolite] blocked by \"+by+\": \"+u+\" (retry storms expected)\");" +
  "});}catch(e){}})();";

export const ANCHOR_DL_WATCHER =
  '(function(){function h(ev){try{var t=(ev.composedPath?ev.composedPath()[0]:ev.target);' +
  'while(t&&t.nodeName!=="A"&&t.nodeName!=="AREA")t=t.parentElement;if(!t)return;' +
  'var d=t.getAttribute("download");if(d===null)return;' +
  'var u=new URL(t.getAttribute("href")||"",document.baseURI);' +
  'if(u.origin!==location.origin)return;' +
  '(globalThis.__zlSwCtl||navigator.serviceWorker.controller).postMessage({type:"zl:dlIntent",url:u.href,filename:String(d).slice(0,512)})' +
  '}catch(e){}}' +
  'document.addEventListener("click",h,true)})();';

/* the sign-in document reports what its own JavaScript can see. An
   export carries the request headers but never navigator, screen or client
   hints, so a document whose identity contradicts its own headers reads as
   clean on the wire and is still refused. One control message per document,
   no reply, no engine state. The message carries two snapshots: the
   document as served, and, as `now`, the identity it ends up claiming once
   the fingerprint script spliced in behind it has run. */
const ENV_PROBE_HOST = "accounts.google.com";

export const ENV_PROBE_JS =
  "(function(w){" +
  "try{" +
  "var n=w.navigator||{},s=w.screen||{},l=w.location||{},d=w.document||{};" +
  "var snap=function(){" +
  "var q={st:1,ua:String(n.userAgent||''),plat:String(n.platform||''),wd:n.webdriver===true," +
  "lang:String(n.language||''),langs:Array.isArray(n.languages)?n.languages.join(','):''," +
  "hc:Number(n.hardwareConcurrency||0),dm:Number(n.deviceMemory||0)," +
  "scr:Number(s.width||0)+'x'+Number(s.height||0)+'@'+Number(s.colorDepth||0)," +
  "avail:Number(s.availWidth||0)+'x'+Number(s.availHeight||0),dpr:Number(w.devicePixelRatio||0)," +
  "tzo:String(new Date().getTimezoneOffset())," +
  "plug:Number((n.plugins&&n.plugins.length)||0),mime:Number((n.mimeTypes&&n.mimeTypes.length)||0)," +
  "pdf:n.pdfViewerEnabled===true,ck:n.cookieEnabled===true,coi:w.crossOriginIsolated===true," +
  "chrome:typeof w.chrome==='object'&&w.chrome!==null,zl:typeof w.__ZL==='object'&&w.__ZL!==null,vo:String(w.__zlVO||'')," +
  "org:String(l.origin||''),host:String(l.host||''),worg:String(w.origin||'')," +
  "zlOrg:String((w.__zl&&w.__zl.origin)||''),zlHost:String((w.__zl&&w.__zl.host)||'')," +
  "hasSeed:!!(w.__ZL&&w.__ZL.voSeed),ref:String(d.referrer||'')};" +
  "try{var tz=new Intl.DateTimeFormat().resolvedOptions().timeZone;if(tz)q.tzn=String(tz);}catch(e){}" +
  "try{var u=n.userAgentData;if(u&&u.brands){q.br=u.brands.map(function(b){return b.brand+'/'+b.version;}).join(',');q.uap=String(u.platform||'');q.mob=u.mobile===true;}}catch(e){}" +
  "return q;};" +
  "var p=snap();" +
  "var sent=false,known=null,wired=false;" +
  "var ctl=function(){try{var sw=n.serviceWorker;return (sw&&sw.controller)||known||null;}catch(e){return known;}};" +
  "var send=function(){if(sent)return;var c=ctl();if(!c||typeof c.postMessage!=='function')return;sent=true;try{p.now=snap();}catch(e){}try{c.postMessage({type:'zl:envProbe',env:p});}catch(e){}};" +
  "var watch=function(){if(wired)return;wired=true;try{var sw=n.serviceWorker;if(!sw)return;" +
  "if(sw.ready&&typeof sw.ready.then==='function'){try{sw.ready.then(function(r){try{if(r&&r.active)known=r.active;}catch(e){}send();},function(){});}catch(e){}}" +
  "if(typeof sw.addEventListener==='function'){try{sw.addEventListener('controllerchange',function(){try{if(sw.controller)known=sw.controller;}catch(e){}send();});}catch(e){}}" +
  "}catch(e){}};" +
  "watch();" +
  "if(typeof w.setTimeout==='function')w.setTimeout(function(){send();watch();},1200);" +
  "try{" +
  "var uad=n.userAgentData;" +
  "if(uad&&typeof uad.getHighEntropyValues==='function'){" +
  "uad.getHighEntropyValues(['platformVersion','architecture','bitness','model','uaFullVersion','wow64']).then(function(hv){if(hv&&typeof hv==='object')p.he=hv;send();},function(){send();});" +
  "}else{send();}" +
  "}catch(e){send();}" +
  "}catch(e){}" +
  "})(window);";

export function bscframeDoc(dest: string): boolean {
  try {
    return new URL(dest).pathname === "/_/bscframe";
  } catch {
    return false;
  }
}

export function ancestorStringsEnabled(
  rule: SiteRule,
  pageBase: string | undefined | null,
  frame: boolean,
  locOrigin: "native" | "virtual",
  evalSentinel: boolean,
): boolean {
  if (!frame || locOrigin !== "virtual" || evalSentinel || !pageBase) return false;
  try {
    const url = new URL(pageBase);
    if (url.protocol !== "http:" && url.protocol !== "https:") return false;
    return !(rule.evalRewrite === "on" && bscframeDoc(pageBase));
  } catch {
    return false;
  }
}

function safeJsonForScript(v: unknown): string {
  return JSON.stringify(v).replace(/</g, "\\u003c").replace(/\u2028/g, "\\u2028").replace(/\u2029/g, "\\u2029");
}

export function initScript(dest: string, fpScript: string | null, locationOrigin: "native" | "virtual" = "native", evalShim: "on" | "off" = "off", evalProxy: "on" | "off" = "off", queryRoutesOn = false, evalShimRenamer: "on" | "off" = "off", evalRewrite: "on" | "off" = "off", evalSentinel: "on" | "off" = "off", perfStack: "on" | "off" = "off", ancPath = "", rawFrame: "on" | "off" = "off", top: { js: string; url: string; origin: string } | null = null, noEval: "on" | "off" = "off"): string {
  const virtualPath = vPath(dest);
  let hash = "";
  try {
    hash = new URL(dest).hash;
  } catch {
  }

  let envProbe = false;
  try {
    envProbe = new URL(dest).host === ENV_PROBE_HOST;
  } catch {
  }

  const fragmentFix = hash
    ? `<script>(function(h){try{if(location.hash!==h){history.replaceState(history.state,"",location.pathname+location.search+h);var scroll=function(){var id=h.slice(1);try{id=decodeURIComponent(id)}catch(e){}var target=document.getElementById(id);if(!target){var named=document.getElementsByName(id);target=named&&named[0]}if(target&&typeof target.scrollIntoView==="function")target.scrollIntoView()};if(document.readyState==="loading")document.addEventListener("DOMContentLoaded",scroll,{once:true});else scroll()}}catch(e){}})(${safeJsonForScript(hash)});</script>`
    : "";

  const init: { site: string; vpath: string; voSeed?: string; locationOrigin?: "virtual"; evalShim?: "on"; evalProxy?: "on"; queryRoutes?: "on"; evalShimRenamer?: "on"; evalRewrite?: "on"; evalSentinel?: "on"; perfStack?: "on"; ancPath?: string; rawFrame?: "on"; noEval?: "on"; turn?: TurnRelayConfig } = {
    site: siteToken(dest),
    vpath: virtualPath,
  };
  const turn = turnRelayConfig();
  if (turn) init.turn = turn;

  if (queryRoutesOn) init.queryRoutes = "on";
  if (locationOrigin === "virtual") {
    init.locationOrigin = "virtual";
    try {
      const o = new URL(dest).origin;
      if (o && o !== "null") init.voSeed = "/j/" + b64uEncode(new TextEncoder().encode(o));
    } catch {
    }
  }

  if (evalShim === "on") init.evalShim = "on";

  if (evalProxy === "on") init.evalProxy = "on";

  if (evalShimRenamer === "on") init.evalShimRenamer = "on";

  if (evalRewrite === "on") init.evalRewrite = "on";
  if (evalSentinel === "on") init.evalSentinel = "on";

  if (perfStack === "on") init.perfStack = "on";

  if (rawFrame === "on") init.rawFrame = "on";
  if (noEval === "on") init.noEval = "on";

  if ((evalProxy === "on" || evalSentinel === "on") && ancPath.startsWith("/")) {
    try {

      const u = new URL(ancPath.slice(0, 4096), "https://zl-anc.invalid");
      init.ancPath = u.pathname + u.search + u.hash;
    } catch {

    }
  }
  const topScript = top
    ? `<script>(function(){var o=${safeJsonForScript(top.origin)},u=${safeJsonForScript(top.url)};` +
      `try{var d=Object.getOwnPropertyDescriptor(Location.prototype,"href"),s=d&&d.set;` +
      `window.__zlTopExit=function(){try{if(s){s.call(location,o+"/?zlTopClear=1")}else{location.replace(o+"/?zlTopClear=1")}}catch(e){}};` +
      `window.__zlTopUrl=u}catch(e){}` +
      `try{${top.js}}catch(e){}` +
      `})();</script>`
    : "";
  const turnScript = turn
    ? `<script>(function(t){try{var P=window.RTCPeerConnection;if(typeof P!=="function")return;var s=[t],m=function(c){return Object.assign({},c,{iceServers:s,iceTransportPolicy:"relay"})};var W=new Proxy(P,{construct:function(fn,a,nt){var p=Reflect.construct(fn,[m(a[0])],nt),sc=p.setConfiguration;if(sc)p.setConfiguration=function(c){return sc.call(p,m(c))};return p}});window.RTCPeerConnection=window.webkitRTCPeerConnection=W}catch(e){}})(${safeJsonForScript(turn)});</script>`
    : "";
  return (
    topScript +
    `<script>window.__ZL=${safeJsonForScript(init)};</script>` +
    turnScript +
    fragmentFix +
    `<script>${SPA404_WATCHER}</script>` +
    `<script>${BLOCKED_NOTICE_WATCHER}</script>` +
    `<script>${ANCHOR_DL_WATCHER}</script>` +
    (envProbe ? `<script>${ENV_PROBE_JS}</script>` : "") +
    (fpScript ? `<script>${fpScript}</script>` : "")
  );
}

export function initSplicePoint(head: string, eos = false): number | null {
  let i = head.startsWith("\uFEFF") ? 1 : 0;
  for (;;) {
    while (i < head.length && /\s/.test(head[i])) i++;
    if (head.startsWith("<!--", i)) {
      const end = head.indexOf("-->", i + 4);
      if (end === -1) return eos ? 0 : null;
      i = end + 3;
      continue;
    }
    if (head.startsWith("<?", i)) {

      const gt = head.indexOf(">", i + 2);
      if (gt === -1) return eos ? 0 : null;
      i = gt + 1;
      continue;
    }

    if (/^<!doctype/i.test(head.slice(i))) {
      const gt = head.indexOf(">", i);
      if (gt === -1) return eos ? 0 : null;
      return gt + 1;
    }

    const rem = head.slice(i);
    if (!eos && (rem === "<" || rem === "<!" || rem === "<!-")) return null;
    const m = /^<![a-z]*/i.exec(rem);
    if (m && "<!doctype".startsWith(m[0].toLowerCase())) return eos ? 0 : null;
    if (i >= head.length) return eos ? 0 : null;
    return 0;
  }
}
