type TransportMode = "NativeTransit" | "RewriteFallback" | "Blocked";

type FallbackReason =
  | "DOCUMENT_REWRITE_REQUIRED"
  | "CSS_URL_REWRITE_REQUIRED"
  | "JS_LITERAL_REWRITE_REQUIRED"
  | "XML_DOCUMENT_REWRITE_REQUIRED"
  | "UNSUPPORTED_PROTOCOL"
  | "POLICY_REWRITE";

type NativeReason = "NON_DOCUMENT_RESOURCE" | "POLICY_NATIVE" | "CDN_CGI_NATIVE" | "CF_CHALLENGE_VERBATIM" | "CHALLENGE_SUBRESOURCE_NATIVE" | "ADAPTIVE_NATIVE";
type BlockReason = "BLOCKED_RULES" | "BLOCKED_INTERCEPT" | "BLOCKED_WEBREQUEST" | "BLOCKED_CSP"
  | "BLOCKED_DNR";
type TransitReason = FallbackReason | NativeReason | BlockReason;

interface OriginContext {
  scheme: string;
  host: string;
  port: number | null;
}

export function originOf(url: string): OriginContext | null {
  try {
    const u = new URL(url);
    return {
      scheme: u.protocol.replace(":", ""),
      host: u.hostname,
      port: u.port ? Number(u.port) : null,
    };
  } catch {
    return null;
  }
}

export type TransitDecision =
  | { mode: "NativeTransit"; reason: NativeReason; ruleId?: string }
  | { mode: "RewriteFallback"; reason: FallbackReason; ruleId?: string }
  | { mode: "Blocked"; reason: BlockReason };

export function reasonOf(dec: TransitDecision): string | undefined {

  return dec.mode === "NativeTransit" && dec.reason === "NON_DOCUMENT_RESOURCE" ? undefined : dec.reason;
}

export const DOC_DESTS: ReadonlySet<string> = new Set([
  "document",
  "iframe",
  "object",
  "frame",
  "embed",
  "fencedframe",
  "xslt",
]);

export function docKind(contentType: string): "html" | "css" | "none" {
  const essence = contentType.split(";")[0].trim().toLowerCase();
  if (essence === "text/html" || essence === "application/xhtml+xml") return "html";
  if (essence === "text/css") return "css";
  return "none";
}

export function jsBody(contentType: string): boolean {
  const essence = contentType.split(";")[0].trim().toLowerCase();
  return essence.includes("javascript") || essence.includes("ecmascript");
}

export function scriptBody(contentType: string, dest: string): boolean {
  if (jsBody(contentType)) return true;
  if (dest.toLowerCase() !== "script") return false;
  const essence = contentType.split(";")[0].trim().toLowerCase();
  return essence === "" || essence === "text/plain" || essence === "application/octet-stream" || essence === "binary/octet-stream" || essence === "application/unknown";
}

export const JS_TRANSFORM_DESTS: ReadonlySet<string> = new Set([
  "script",
  "",
  "worker",
  "sharedworker",
]);

export function rewriteRequiredDest(dest: string): boolean {
  const d = dest.toLowerCase();
  return DOC_DESTS.has(d) || d === "style" || d === "script" || d === "worker" || d === "sharedworker";
}

export function sniffsAsHtml(head: Uint8Array): boolean {
  let s = "";
  for (let i = 0; i < head.length && i < 512; i++) s += String.fromCharCode(head[i]);
  return /<!doctype\s+html|<\/?(?:html|head|body|script|iframe|table|h[1-6]|title|meta)\b/i.test(s);
}

export function isCdnCgiUrl(target: string): boolean {
  if (!target.includes("/cdn-cgi/")) return false;
  try {
    const u = new URL(target);
    if (u.protocol !== "https:" && u.protocol !== "http:") return false;
    return u.pathname.startsWith("/cdn-cgi/");
  } catch {
    return false;
  }
}

export function isChallengeMitigated(h: { get(name: string): string | null }): boolean {

  return (
    (h.get("cf-mitigated") ?? "").trim().toLowerCase() === "challenge" &&
    (h.get("cf-ray") ?? "").trim() !== ""
  );
}

export const CHALLENGE_ZONE_PATCH_CAP = 1024 * 1024;

export function relabelChallengeZone(html: string): string {
  return html
    .replace(/\b(cZone\s*:\s*)'[^']*'/g, "$1location.hostname")
    .replace(/\b(cZone\s*:\s*)"[^"]*"/g, "$1location.hostname");
}

export function challengeZoneLabelScript(zoneHost: string): string {
  return [
    "(function(){",
    "var h=" + JSON.stringify(zoneHost) + ";",
    "function fix(n){",
    "if(n.nodeType!==3){return;}",
    "var t=n.nodeValue.replace(/^\\s+|\\s+$/g,\"\");",
    "if(t===location.hostname){n.nodeValue=h;}",
    "}",
    "function walk(r){",
    "var w=document.createTreeWalker(r,NodeFilter.SHOW_TEXT,null,false);",
    "while(w.nextNode()){fix(w.currentNode);}",
    "}",
    "try{walk(document);}catch(e){}",
    "if(window.MutationObserver){",
    "var o=new MutationObserver(function(ms){",
    "for(var i=0;i<ms.length;i++){",
    "var m=ms[i];",
    "if(m.type===\"characterData\"){fix(m.target);continue;}",
    "for(var j=0;j<m.addedNodes.length;j++){",
    "var n=m.addedNodes[j];",
    "if(n.nodeType===3){fix(n);}",
    "else if(n.nodeType===1){try{walk(n);}catch(e){}}",
    "}",
    "}",
    "});",
    "o.observe(document.documentElement||document,{childList:true,subtree:true,characterData:true});",
    "}",
    "})();",
  ].join("");
}

export const CHALLENGE_FIREWALL_SCRIPT = [
  "(function(){",
  "var RE=/^(?:zl|zeolite)-/;",
  "function own(n){return typeof n===\"string\"&&RE.test(n);}",
  "function rejp(){return Promise.reject(new Error(\"blocked\"));}",
  "try{",
  "var I=window.indexedDB;",
  "if(I){",
  "var F={",
  "open:function(n){if(own(n))throw new Error(\"blocked\");return I.open.apply(I,arguments);},",
  "deleteDatabase:function(n){if(own(n))throw new Error(\"blocked\");return I.deleteDatabase.apply(I,arguments);},",
  "databases:I.databases?function(){return I.databases().then(function(ds){return (ds||[]).filter(function(d){return !own(d&&d.name);});});}:undefined,",
  "cmp:function(a,b){return I.cmp(a,b);},",
  "};",
  "Object.defineProperty(window,\"indexedDB\",{value:F,configurable:true});",
  "}",
  "}catch(e){}",
  "try{",
  "var C=window.caches;",
  "if(C){",
  "var W={",
  "open:function(n){return own(n)?rejp():C.open.apply(C,arguments);},",
  "has:function(n){return own(n)?Promise.resolve(false):C.has.apply(C,arguments);},",
  "delete:function(n){return own(n)?Promise.resolve(false):C.delete.apply(C,arguments);},",
  "keys:function(){return C.keys().then(function(ks){return ks.filter(function(n){return !own(n);});});},",
  "match:function(r,o){return (o&&own(o.cacheName))?Promise.resolve(undefined):C.match.apply(C,arguments);},",
  "};",
  "Object.defineProperty(window,\"caches\",{value:W,configurable:true});",
  "}",
  "}catch(e){}",
  "try{Object.defineProperty(window,Symbol.for(\"__zlVerbatim\"),{value:1,configurable:true});}catch(e){}",
  "})();",
].join("");

const HEAD_OPEN_RE = /<head(?=[\s/>])/i;
const HTML_OPEN_RE = /<html(?=[\s/>])/i;

function openTagEnd(html: string, re: RegExp): number {
  const m = re.exec(html);
  if (!m) return -1;
  const gt = html.indexOf(">", m.index);
  return gt < 0 ? -1 : gt + 1;
}

function spliceTag(html: string, tag: string): string {
  for (const re of [HEAD_OPEN_RE, HTML_OPEN_RE]) {
    const end = openTagEnd(html, re);
    if (end >= 0) return html.slice(0, end) + tag + html.slice(end);
  }
  const dt = html.match(/^\s*<!doctype[^>]*>/i);
  return dt ? dt[0] + tag + html.slice(dt[0].length) : tag + html;
}

export function challengeBridgeScript(): string {
  return [
    "(function(){try{",
    "var OTS=Function.prototype.toString,NM=new WeakMap();",
    "var ts=function toString(){var s=NM.get(this);return s!==undefined?s:OTS.call(this);};",
    "NM.set(ts,'function toString() { [native code] }');",
    "function nat(fn,name){NM.set(fn,'function '+name+'() { [native code] }');return fn;}",
    "try{Object.defineProperty(Function.prototype,'toString',{value:ts,writable:true,configurable:true});}catch(_){}",
    "var CF='https://challenges.cloudflare.com',EO=location.origin,iframes=new WeakSet(),cws=new WeakMap(),pxs=new WeakMap();",
    "var sw=navigator&&navigator.serviceWorker,ctl=sw&&sw.controller;",
    "function b64u(s){var b='',a=new TextEncoder().encode(s);for(var i=0;i<a.length;i++)b+=String.fromCharCode(a[i]);return btoa(b).replace(/\\+/g,'-').replace(/\\//g,'_').replace(/=+$/,'');}",
    "function isCf(v){if(typeof v!=='string')return null;var s=v.trim();return(s.indexOf(CF+'/')===0||s===CF)?s:null;}",
    "function navFb(s){var c=s.indexOf('#'),body=c<0?s:s.slice(0,c),tail=c<0?'':s.slice(c);return '/__zl_nav__/'+b64u(body)+tail;}",
    "function mintCf(dest,apply){var fb=navFb(dest),c=sw&&sw.controller||ctl;if(!c){apply(fb);return;}var ch=new MessageChannel(),done=false;",
    "var fin=function(r){if(done)return;done=true;try{ch.port1.close();}catch(_){}apply(typeof r==='string'&&r?r:fb);};",
    "var tm=setTimeout(function(){fin(null);},4000);ch.port1.onmessage=function(ev){clearTimeout(tm);fin(ev.data&&ev.data.route);};",
    "try{c.postMessage({type:'zl:mint',dest:dest,nav:true},[ch.port2]);}catch(_){clearTimeout(tm);fin(null);}}",
    "function wrapCw(cw){if(!cw||typeof cw!=='object')return cw;var hit=pxs.get(cw);if(hit)return hit;var np=cw.postMessage;if(typeof np!=='function')return cw;",
    "var pm=nat(function postMessage(m,t,tr){var to=t===CF?EO:t;if(t&&typeof t==='object'&&!Array.isArray(t)&&t.targetOrigin===CF)to=Object.assign({},t,{targetOrigin:EO});return arguments.length>=3?np.call(cw,m,to,tr):np.call(cw,m,to);},'postMessage');",
    "var px=new Proxy(cw,{get:function(t,p){if(p==='postMessage')return pm;var v=Reflect.get(t,p,t);return typeof v==='function'?v.bind(t):v;}});",
    "pxs.set(cw,px);cws.set(cw,px);return px;}",
    "var IP=HTMLIFrameElement.prototype,sd=Object.getOwnPropertyDescriptor(IP,'src'),cd=Object.getOwnPropertyDescriptor(IP,'contentWindow'),osa=IP.setAttribute,rawMap=new WeakMap();",
    "if(sd&&sd.set&&sd.get){Object.defineProperty(IP,'src',{configurable:true,enumerable:sd.enumerable,get:nat(function(){return rawMap.get(this)||sd.get.call(this);},'get src'),set:nat(function(v){var s=isCf(String(v));if(s){var el=this;iframes.add(el);rawMap.set(el,s);sd.set.call(el,'');mintCf(s,function(r){if(rawMap.get(el)===s){sd.set.call(el,r);var cw=cd&&cd.get&&cd.get.call(el);if(cw)wrapCw(cw);}});return;}rawMap.delete(this);iframes.delete(this);return sd.set.call(this,v);},'set src')});}",
    "if(typeof osa==='function'){IP.setAttribute=nat(function(n,v){if(String(n).toLowerCase()==='src'){var s=isCf(String(v));if(s){var el=this;iframes.add(el);rawMap.set(el,s);osa.call(el,n,'');mintCf(s,function(r){if(rawMap.get(el)===s){osa.call(el,n,r);var cw=cd&&cd.get&&cd.get.call(el);if(cw)wrapCw(cw);}});return;}rawMap.delete(this);iframes.delete(this);}return osa.call(this,n,v);},'setAttribute');}",
    "if(cd&&cd.get){Object.defineProperty(IP,'contentWindow',{configurable:true,enumerable:cd.enumerable,get:nat(function(){var cw=cd.get.call(this);return iframes.has(this)?wrapCw(cw):cw;},'get contentWindow')});}",
    "var oAdd=window.addEventListener.bind(window),oRem=window.removeEventListener.bind(window),fwd=new WeakMap();",
    "function relabel(e){if(!e||e.origin!==EO)return e;var s=e.source,px=s&&typeof s==='object'?cws.get(s):null;if(!px&&s&&s!==window){try{var h=s.location&&s.location.href;if(typeof h==='string'&&(h.indexOf('/cdn-cgi/challenge-platform/')>=0||h.indexOf('/__zl_nav__/')>=0))px=wrapCw(s);}catch(_){}}if(!px)return e;try{Object.defineProperty(e,'origin',{get:nat(function(){return CF;},'get origin'),configurable:true});Object.defineProperty(e,'source',{get:nat(function(){return px;},'get source'),configurable:true});}catch(_){}return e;}",
    "window.addEventListener=nat(function addEventListener(t,l,o){if(t==='message'&&l){var w=fwd.get(l);if(!w){w=function(e){var r=relabel(e);return typeof l==='function'?l.call(this,r):l.handleEvent(r);};fwd.set(l,w);}return oAdd(t,w,o);}return oAdd(t,l,o);},'addEventListener');",
    "window.removeEventListener=nat(function removeEventListener(t,l,o){return oRem(t,t==='message'&&l&&fwd.get(l)||l,o);},'removeEventListener');",
    "if(ctl){var cur='',last=0,ch=new MessageChannel();ch.port1.onmessage=function(ev){if(ev.data&&typeof ev.data.cookie==='string')cur=ev.data.cookie;};try{ctl.postMessage({type:'zl:docCookie'},[ch.port2]);}catch(_){}",
    "var sy=function(s){try{ch.port1.postMessage({set:s});}catch(_){}};",
    "try{Object.defineProperty(document,'cookie',{configurable:true,get:nat(function(){var n=Date.now();if(n-last>50){last=n;sy();}return cur;},'get cookie'),set:nat(function(v){var raw=String(v),p=raw.split(';')[0],eq=p.indexOf('=');if(eq===0)return;var nm=(eq>0?p.slice(0,eq):p).trim();if(!nm)return;var vl=eq>0?p.slice(eq+1).trim():'';var kp=(cur?cur.split('; '):[]).filter(function(x){var i=x.indexOf('=');return(i<0?x:x.slice(0,i))!==nm;});var ma=/(?:^|;)\\s*max-age\\s*=\\s*([^;]+)/i.exec(raw),ex=/(?:^|;)\\s*expires\\s*=\\s*([^;]+)/i.exec(raw);var dead=(ma&&Number(ma[1].trim())<=0)||(!ma&&ex&&Date.parse(ex[1].trim())<=Date.now());if(!dead)kp.push(nm+'='+vl);cur=kp.join('; ');sy(raw);},'set cookie')});sy();}catch(_){}}",
    "if(ctl&&window.parent&&window.parent!==window&&window.parent===window.top){var ech=new MessageChannel();ech.port1.onmessage=function(ev){var d=ev.data;if(d&&d.ok===true&&typeof d.origin==='string'&&typeof d.url==='string'){try{window.parent.postMessage({zl:'nav',data:{url:d.url,title:document.title||'',clientId:typeof d.clientId==='string'?d.clientId:''}},d.origin);}catch(_){}}try{ech.port1.close();}catch(_){}};try{ctl.postMessage({type:'zl:getEmbedder'},[ech.port2]);}catch(_){}}",
    "}catch(_){}})();",
  ].join("");
}

export function spliceChallengeFirewall(html: string, zoneHost?: string, cspHeader?: string | null): string {
  const nonce = cspHeader !== undefined ? extractCspNonce(html, cspHeader) : null;
  const open = nonce ? `<script nonce="${nonce}">` : "<script>";
  const tag =
    open + CHALLENGE_FIREWALL_SCRIPT + "</script>" +
    (zoneHost ? open + challengeZoneLabelScript(zoneHost) + "</script>" + open + challengeBridgeScript() + "</script>" : "");
  return spliceTag(html, tag);
}

export function extractCspNonce(html: string, cspHeader?: string | null): string | null {
  const hm = /'nonce-([A-Za-z0-9+/=_-]+)'/.exec(cspHeader ?? "");
  if (hm) return hm[1];
  const mm = /<meta\b[^>]*content-security-policy[^>]*>/i.exec(html);
  if (mm) {
    const mn = /nonce-([A-Za-z0-9+/=_-]+)/.exec(mm[0]);
    if (mn) return mn[1];
  }
  const sm = /<script\b[^>]*\bnonce=(?:"([A-Za-z0-9+/=_-]+)"|'([A-Za-z0-9+/=_-]+)')/i.exec(html);
  return sm ? (sm[1] ?? sm[2] ?? null) : null;
}

function challengeWorkerFpHook(fpWrk: string): string {
  return `\ntry {
  var zlN = typeof zlNat === "function" ? zlNat : function (f) { return f; };
  var zlWfp = ${JSON.stringify(fpWrk + "\n")};
  var zlU = globalThis.URL;
  var zlB = globalThis.Blob;
  var zlBlobs = new Map();
  if (zlU && typeof zlU.createObjectURL === "function" && zlB) {
    var zlOrigCreate = zlU.createObjectURL;
    var zlOrigRevoke = zlU.revokeObjectURL;
    zlU.createObjectURL = zlN(function (obj) {
      if (obj instanceof zlB) {
        if (/javascript/i.test(obj.type)) {
          return zlOrigCreate.call(this, new zlB([zlWfp, obj], { type: obj.type }));
        }
        var u = zlOrigCreate.call(this, obj);
        if (!obj.type) {
          if (zlBlobs.size >= 32) zlBlobs.clear();
          zlBlobs.set(u, obj);
        }
        return u;
      }
      return zlOrigCreate.apply(this, arguments);
    }, "createObjectURL");
    if (typeof zlOrigRevoke === "function") {
      zlU.revokeObjectURL = zlN(function (u) {
        zlBlobs.delete(String(u));
        return zlOrigRevoke.apply(this, arguments);
      }, "revokeObjectURL");
    }
    var zlOrigWorker = globalThis.Worker;
    if (typeof zlOrigWorker === "function") {
      var zlWrapW = zlN(class Worker extends zlOrigWorker {
        constructor(u, opts) {
          var su = String(u);
          var raw = zlBlobs.get(su);
          if (raw) {
            var tt = globalThis.trustedTypes;
            var hasDefault = !!(tt && tt.defaultPolicy && typeof tt.defaultPolicy.createScriptURL === "function");
            if (typeof u === "string" || hasDefault) {
              try {
                var nu = zlOrigCreate.call(zlU, new zlB([zlWfp, raw], { type: "text/javascript" }));
                var pass = hasDefault ? tt.defaultPolicy.createScriptURL(nu) : nu;
                super(pass, opts);
                return;
              } catch (e) {}
            }
          }
          super(u, opts);
        }
      }, "Worker");
      try { Object.defineProperty(globalThis, "Worker", { value: zlWrapW, writable: true, configurable: true }); } catch (e) {}
    }
  }
} catch (e) {}`;
}


function challengeWsScript(docReferrer?: string | null): string {
  let refOrigin = "";
  if (docReferrer && docReferrer.length > 0) {
    try {
      const ru = new URL(docReferrer);
      if (ru.protocol === "https:" || ru.protocol === "http:") refOrigin = ru.origin;
    } catch {
    }
  }
  const refLine =
    docReferrer && docReferrer.length > 0
      ? `try{var refG=nat(function referrer(){return ${JSON.stringify(docReferrer)};},'get referrer');Object.defineProperty(Document.prototype,'referrer',{get:refG,enumerable:true,configurable:true});}catch(_){}`
      : "";
  const msgOriginLine =
    refOrigin
      ? `try{var RO=${JSON.stringify(refOrigin)},EO=location.origin;if(RO&&EO&&RO!==EO){var oA=window.addEventListener.bind(window),oR=window.removeEventListener.bind(window),fm=new WeakMap();function rl(e){if(e&&e.origin===EO&&e.source===window.parent){try{Object.defineProperty(e,'origin',{get:nat(function(){return RO;},'get origin'),configurable:true});}catch(_){}}return e;}window.addEventListener=nat(function addEventListener(t,l,o){if(t==='message'&&l){var w=fm.get(l);if(!w){w=function(e){var r=rl(e);return typeof l==='function'?l.call(this,r):l.handleEvent(r);};fm.set(l,w);}return oA(t,w,o);}return oA(t,l,o);},'addEventListener');window.removeEventListener=nat(function removeEventListener(t,l,o){return oR(t,t==='message'&&l&&fm.get(l)||l,o);},'removeEventListener');}}catch(_){}`
      : "";
  return [
    "(function(){try{",
    "var OTS=Function.prototype.toString,NM=new WeakMap();",
    "var ts=function toString(){var s=NM.get(this);return s!==undefined?s:OTS.call(this);};",
    "NM.set(ts,'function toString() { [native code] }');",
    "function nat(fn,name){NM.set(fn,'function '+name+'() { [native code] }');return fn;}",
    "try{Object.defineProperty(Function.prototype,'toString',{value:ts,writable:true,configurable:true});}catch(_){}",
    refLine,
    msgOriginLine,
    "var OWS=globalThis.WebSocket;if(!OWS)return;",
    "var nav=globalThis.navigator,sw=nav&&nav.serviceWorker;",
    "var W=nat(new Proxy(OWS,{construct:function(_t,args){",
    "var url=args[0],protocols=args[1];",
    "var ctl=sw&&sw.controller;if(!ctl)return new OWS(url,protocols);",
    "var base=(globalThis.document&&document.baseURI)||(globalThis.location&&location.href);",
    "var u=new URL(url,base);",
    "if(u.protocol==='http:')u.protocol='ws:';else if(u.protocol==='https:')u.protocol='wss:';",
    "if(!/^wss?:$/.test(u.protocol))return new OWS(url,protocols);",
    "if(u.href.indexOf('#')>=0)throw new DOMException(url,'SyntaxError');",
    "var pl=protocols==null?[]:typeof protocols==='string'?[protocols]:Array.from(protocols);",
    "var es=new EventTarget();Object.setPrototypeOf(es,OWS.prototype);",
    "['onopen','onmessage','onerror','onclose'].forEach(function(h){Object.defineProperty(es,h,{writable:true,enumerable:true,configurable:true,value:null});});",
    "var st=0,bt='blob',pr='',buf=0,done=false,ch=new MessageChannel(),q=Promise.resolve();",
    "var fire=function(e){es.dispatchEvent(e);var h=es['on'+e.type];try{if(h)h.call(es,e);}catch(_){}};",
    "var disp=function(e){q=q.then(function(){fire(e);});};",
    "var fin=function(code,clean){if(done)return;done=true;st=3;disp(new CloseEvent('close',{code:code,wasClean:clean}));q=q.then(function(){try{ch.port1.close();}catch(_){}});};",
    "ch.port1.onmessage=function(ev){var m=ev.data||{};if(m.ev==='open'){if(st>=2)return;st=1;pr=m.protocol||'';disp(new Event('open'));}",
    "else if(m.ev==='message'){if(st>=3)return;q=q.then(function(){var d=m.data;if(bt==='arraybuffer'&&d instanceof Blob)return d.arrayBuffer().then(function(ab){fire(new MessageEvent('message',{data:ab,origin:u.origin}));});fire(new MessageEvent('message',{data:d,origin:u.origin}));});}",
    "else if(m.ev==='drain'){if(typeof m.bytes==='number'&&m.bytes>=0)buf=Math.max(0,buf-m.bytes);}",
    "else if(m.ev==='error'||m.ok===false){if(done)return;disp(new Event('error'));fin(1006,false);}",
    "else if(m.ev==='close'){fin(m.code||1006,m.clean===true);}};",
    "ctl.postMessage({type:'zl:wsOpen',url:u.href,protocols:pl},[ch.port2]);",
    "Object.defineProperties(es,{readyState:{get:function(){return st;}},url:{value:u.href},protocol:{get:function(){return pr;}},extensions:{get:function(){return '';}},",
    "binaryType:{get:function(){return bt;},set:function(v){if(v==='blob'||v==='arraybuffer')bt=v;}},",
    "bufferedAmount:{get:function(){return buf;}},",
    "close:{value:function(code,reason){if(st>=2)return;st=2;ch.port1.postMessage({op:'close',code:code==null?1000:code,reason:reason||''});}},",
    "send:{value:function(data){if(st===0)throw new DOMException('State','InvalidStateError');var n=typeof data==='string'?new TextEncoder().encode(data).byteLength:(data&&(data.byteLength!=null?data.byteLength:data.size))||0;if(st>=2){buf+=n;return;}ch.port1.postMessage({op:'send',data:data});buf+=n;}}});",
    "return es;}}),'WebSocket');",
    "try{Object.defineProperty(globalThis,'WebSocket',{value:W,writable:true,configurable:true});}catch(_){globalThis.WebSocket=W;}",
    "}catch(_){}})();",
  ].join("");
}

export function spliceChallengeWs(html: string, cspHeader?: string | null, docReferrer?: string | null): string {
  const nonce = extractCspNonce(html, cspHeader);
  const open = nonce ? `<script nonce="${nonce}">` : "<script>";
  const safeBody = challengeWsScript(docReferrer).replace(/<\/script/gi, "<\\/script");
  return spliceTag(html, open + safeBody + "</script>");
}

export function spliceChallengeFingerprint(
  html: string,
  fpDoc: string,
  fpWrk?: string | null,
  cspHeader?: string | null,
): string {
  if (!fpDoc) return html;
  const nonce = extractCspNonce(html, cspHeader);
  let body = fpDoc;
  if (fpWrk) {
    const hook = challengeWorkerFpHook(fpWrk);
    const tail = body.lastIndexOf("})();");
    body = tail >= 0 ? body.slice(0, tail) + hook + "\n})();" : body + hook;
  }
  const safeBody = body.replace(/<\/script/gi, "<\\/script");
  const open = nonce ? `<script nonce="${nonce}">` : "<script>";
  return spliceTag(html, open + safeBody + "</script>");
}

export function decideTransport(target: string, dest: string): TransitDecision {
  const o = originOf(target);
  if (!o || (o.scheme !== "http" && o.scheme !== "https")) {
    return { mode: "RewriteFallback", reason: "UNSUPPORTED_PROTOCOL" };
  }
  if (DOC_DESTS.has(dest.toLowerCase())) {
    return { mode: "RewriteFallback", reason: "DOCUMENT_REWRITE_REQUIRED" };
  }
  return { mode: "NativeTransit", reason: "NON_DOCUMENT_RESOURCE" };
}

export function refineWithContent(
  dec: TransitDecision,
  contentType: string,
  dest = "",
): TransitDecision {

  if (dec.mode !== "NativeTransit") return dec;
  const kind = docKind(contentType);
  if (kind === "html" && DOC_DESTS.has(dest.toLowerCase())) {
    return { mode: "RewriteFallback", reason: "DOCUMENT_REWRITE_REQUIRED" };
  }
  if (kind === "css") {
    return { mode: "RewriteFallback", reason: "CSS_URL_REWRITE_REQUIRED" };
  }

  const d = dest.toLowerCase();
  if (scriptBody(contentType, d) && JS_TRANSFORM_DESTS.has(d)) {
    return { mode: "RewriteFallback", reason: "JS_LITERAL_REWRITE_REQUIRED" };
  }
  const ct = contentType.toLowerCase();
  const docDest = DOC_DESTS.has(dest.toLowerCase());
  if (docDest && ct.includes("xml")) {
    return { mode: "RewriteFallback", reason: "XML_DOCUMENT_REWRITE_REQUIRED" };
  }

  if (docDest && ct === "") {
    return { mode: "RewriteFallback", reason: "DOCUMENT_REWRITE_REQUIRED" };
  }
  return dec;
}

type RewriteStrategy = "native" | "light" | "full" | "required" | "blocked";
type AdaptiveEvidence =
  | "default"
  | "request-destination"
  | "response-content-type"
  | "manual-policy"
  | "challenge-namespace"
  | "adaptive-evidence";

interface AdaptiveTransitPlan {
  decision: TransitDecision;
  strategy: RewriteStrategy;
  evidence: AdaptiveEvidence;
}

interface BehaviorOverride {
  id: string;
  route: string;
}

interface PlanTransitOptions {
  verbatimChallenge?: boolean;
  adaptiveNative?: boolean;
}

export function planResponseTransit(
  initial: TransitDecision,
  contentType: string,
  dest: string,
  target: string,
  override: BehaviorOverride | null = null,
  respHeaders?: { get(name: string): string | null },
  rewriteChallenge = false,
  opts?: PlanTransitOptions,
): AdaptiveTransitPlan {

  const destLower = dest.toLowerCase();
  const destKey = destLower === "empty" ? "" : destLower;
  let decision = refineWithContent(initial, contentType, destKey);
  let evidence: AdaptiveEvidence = initial.mode === "RewriteFallback" && initial.reason === "POLICY_REWRITE"
    ? "manual-policy"
    : DOC_DESTS.has(destKey) ? "request-destination"
    : decision.mode === "RewriteFallback" ? "response-content-type"
    : "default";

  if (
    decision.mode === "RewriteFallback" &&
    decision.reason === "JS_LITERAL_REWRITE_REQUIRED" &&
    (destKey === "script" || destKey === "")
  ) {
    if (override?.route === "native") {
      decision = { mode: "NativeTransit", reason: "POLICY_NATIVE", ruleId: override.id };
      evidence = "manual-policy";
    } else if (opts?.verbatimChallenge) {
      decision = { mode: "NativeTransit", reason: "CHALLENGE_SUBRESOURCE_NATIVE" };
      evidence = "challenge-namespace";
    } else if (opts?.adaptiveNative) {
      decision = { mode: "NativeTransit", reason: "ADAPTIVE_NATIVE" };
      evidence = "adaptive-evidence";
    }
  }

  if (!rewriteChallenge && decision.mode === "RewriteFallback" && isCdnCgiUrl(target)) {
    decision = { mode: "NativeTransit", reason: "CDN_CGI_NATIVE" };
    evidence = "challenge-namespace";
  }

  if (!rewriteChallenge && decision.mode === "RewriteFallback" && respHeaders && isChallengeMitigated(respHeaders)) {
    decision = { mode: "NativeTransit", reason: "CF_CHALLENGE_VERBATIM" };
    evidence = "challenge-namespace";
  }

  const strategy: RewriteStrategy =
    decision.mode === "Blocked" ? "blocked"
    : decision.mode === "NativeTransit" ? "native"
    : decision.reason === "JS_LITERAL_REWRITE_REQUIRED" || decision.reason === "POLICY_REWRITE"
      ? "full"
      : "required";

  return { decision, strategy, evidence };
}

interface FallbackEvent {
  ts: number;
  url: string;
  reason: FallbackReason;
  ruleId?: string;
  traceId?: string;
}

const epoch = Date.now();

const FALLBACK_LIMIT = 64;
let nativeCount = 0;
let fallbackCount = 0;
let relayCount = 0;
let wispCount = 0;
const fallbacks: FallbackEvent[] = [];

export function transitRecord(traceId: string, url: string, dec: TransitDecision): void {
  if (dec.mode === "NativeTransit") {
    nativeCount++;
    return;
  }

  if (dec.mode === "Blocked") return;
  fallbackCount++;
  fallbacks.push({ ts: Date.now(), url, reason: dec.reason, traceId, ruleId: dec.ruleId });
  if (fallbacks.length > FALLBACK_LIMIT) fallbacks.shift();
}

export function relayRecord(): void {
  relayCount++;
}

export function wispRecord(): void {
  wispCount++;
}

export function transitStats(): {
  native: number;
  fallback: number;
  relay: number;
  wisp: number;
  fallbacks: FallbackEvent[];
  epoch: number;
} {
  return { native: nativeCount, fallback: fallbackCount, relay: relayCount, wisp: wispCount, fallbacks: [...fallbacks], epoch };
}

export function transitResetForTests(): void {
  nativeCount = 0;
  fallbackCount = 0;
  relayCount = 0;
  wispCount = 0;
  fallbacks.length = 0;
}

interface JsServeOutcome {
  specifierChanged: boolean;
  literalChanged: boolean;
  literalSkipped: boolean;
  provenUnchanged: boolean;
}

export function planJsServeOutcome(
  raw: string,
  afterSpecifiers: string,
  afterLiterals: string | null,
): JsServeOutcome {
  const specifierChanged = afterSpecifiers !== raw;
  const literalSkipped = afterLiterals === null;
  const literalChanged = !literalSkipped && afterLiterals !== afterSpecifiers;
  return {
    specifierChanged,
    literalChanged,
    literalSkipped,
    provenUnchanged: !specifierChanged && !literalChanged && !literalSkipped,
  };
}

/**
 * decide whether a redirect on a document navigation is handed back to
 * the browser instead of being followed inside the engine.
 *
 * Following it here costs a full document GET whose bytes the same-origin
 * re-anchor path then throws away, so a redirected navigation reaches the
 * origin twice with the same one-time handle (measured on accounts.google.com:
 * the sign-in document at seq 80 and again at seq 81, and _/bscframe twice per
 * load). Handing the hop to the browser keeps the request count at one GET per
 * hop, which is what a real browser does.
 *
 * Only the shape the re-anchor block already serves qualifies; every other
 * redirect keeps the in-engine hop loop untouched.
 */
export function deferredDocumentHop(
  mode: string,
  method: string,
  destination: string,
  status: number,
  from: string,
  to: string,
): boolean {
  if (mode !== "navigate") return false;
  if (method !== "GET" && method !== "HEAD") return false;
  if (!DOC_DESTS.has(destination)) return false;
  if (status !== 301 && status !== 302 && status !== 303 && status !== 307 && status !== 308) return false;
  let f: URL;
  let t: URL;
  try {
    f = new URL(from);
    t = new URL(to);
  } catch {
    return false;
  }
  const web = (u: URL): boolean => u.protocol === "http:" || u.protocol === "https:";
  if (!web(f) || !web(t)) return false;
  if (f.origin !== t.origin) {
    // Permanent apex <-> www canonical redirects (e.g. perplexity.ai -> www.perplexity.ai)
    // must re-anchor the browser route before the page boots, otherwise relative POSTs
    // inherit the stale pre-redirect origin and get 301-downgraded to GET (405).
    const isApexWww = f.protocol === t.protocol && (f.hostname === "www." + t.hostname || t.hostname === "www." + f.hostname);
    return (status === 301 || status === 308) && isApexWww;
  }
  return f.pathname !== t.pathname;
}
