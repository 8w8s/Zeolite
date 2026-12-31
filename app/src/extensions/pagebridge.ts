export const PAGE_BRIDGE_SOURCE = `(function () {
  "use strict";
  var cfg = ZL_PAGE_CFG;
  function ctl() {
    return navigator.serviceWorker && navigator.serviceWorker.controller;
  }
  function call(path, args) {
    return new Promise(function (resolve, reject) {
      var c = ctl();
      if (!c) {
        reject(new Error("zeolite: page not controlled by the engine service worker"));
        return;
      }
      var mc = new MessageChannel();
      var done = false;
      var t = setTimeout(function () {
        finish(new Error("zeolite: extension page call timed out"));
      }, 30000);
      function finish(err, data) {
        if (done) return;
        done = true;
        clearTimeout(t);
        mc.port1.onmessage = null;
        try { mc.port1.close(); } catch (ignored) {}
        if (err) reject(err);
        else if (data && data.ok) resolve(data.response);
        else reject(new Error((data && data.error) || "zeolite: extension page call failed"));
      }
      mc.port1.onmessage = function (ev) {
        finish(null, ev.data || {});
      };
      try {
        c.postMessage({ type: "zl:extPage", extId: cfg.ext, msg: { path: path, args: args } }, [mc.port2]);
      } catch (err) {
        var cloned = null;
        try {
          cloned = JSON.parse(JSON.stringify(args));
        } catch (ignored) {}
        if (cloned !== null) {
          try {
            c.postMessage({ type: "zl:extPage", extId: cfg.ext, msg: { path: path, args: cloned } }, [mc.port2]);
            return;
          } catch (err2) {
            err = err2;
          }
        }
        finish(err);
        try { mc.port2.close(); } catch (ignored) {}
      }
    });
  }
  /* One line per page in the worker log, with the first boot error
     riding along: a dead popup explains itself without devtools. */
  function bootReport(err) {
    try {
      var c0 = ctl();
      if (!c0) return;
      var href = typeof location === "object" && location ? String(location.href) : "";
      c0.postMessage({ type: "zl:extPage", extId: cfg.ext, msg: { boot: 1, href: href, err: err || "" } });
    } catch (ignored) {}
  }
  bootReport("");
  var browser = {};
  /* Constants land before any call stub, so a page reading
     chrome.runtime.lastError or an enum sees the engine value. */
  if (cfg.consts) {
    for (var ck in cfg.consts) {
      if (!Object.prototype.hasOwnProperty.call(cfg.consts, ck)) continue;
      var csegs = ck.split(".");
      var cnode = browser;
      for (var ci = 0; ci < csegs.length - 1; ci++) {
        if (!cnode[csegs[ci]] || typeof cnode[csegs[ci]] !== "object") cnode[csegs[ci]] = {};
        cnode = cnode[csegs[ci]];
      }
      cnode[csegs[csegs.length - 1]] = cfg.consts[ck];
    }
  }
  for (var i = 0; i < cfg.calls.length; i++) {
    (function (dotted) {
      var segs = dotted.split(".");
      var node = browser;
      for (var j = 0; j < segs.length - 1; j++) {
        if (!node[segs[j]]) node[segs[j]] = {};
        node = node[segs[j]];
      }
      node[segs[segs.length - 1]] = function () {
        var args = Array.prototype.slice.call(arguments);
        /* Chrome callback shape. A trailing function argument
           is the callback: it is resolved with the call outcome
           (undefined on failure) while the promise return is kept
           for promise-style callers. */
        var cb = null;
        if (args.length > 0 && typeof args[args.length - 1] === "function") {
          cb = args.pop();
        }
        var p = call(segs, args);
        if (cb) {
          p.then(
            function (r) { cb(r); },
            function () { cb(undefined); }
          );
        }
        return p;
      };
    })(cfg.calls[i]);
  }
  browser.runtime = browser.runtime || {};
  browser.runtime.id = cfg.ext;
  /* synchronous getManifest (Chrome parity): the manifest is
     embedded in ZL_PAGE_CFG by the SW; pages read its fields during
     boot, so the promise-shaped materialized call must be
     overridden. */
  browser.runtime.getManifest = function () {
    return cfg.manifest;
  };
  /* HTML pages are served ROOTED at the origin root so the
     page's location.pathname matches real extension origins (page
     boot dispatch chains key on it). Navigating there is granted via
     the page's registered client id or a host-minted page token.
     Every other resource keeps the /zl-ext/ package base, which is
     also the <base href> injected into rooted pages, so both forms
     resolve to the same asset route. */
  browser.runtime.getURL = function (p) {
    var s = typeof p === "string" ? p : "";
    var norm = s.charAt(0) === "/" ? s : "/" + s;
    var orig = typeof location === "object" && location && location.origin && location.origin !== "null" ? location.origin : "";
    var dot = norm.lastIndexOf(".");
    if (dot !== -1) {
      var ext = norm.slice(dot + 1).toLowerCase();
      if (ext === "html" || ext === "htm") {
        return orig + norm + (norm.indexOf("?") === -1 ? "?" : "&") + "zlExt=" + cfg.ext;
      }
    }
    return orig + cfg.base + norm;
  };
  for (var n = 0; cfg.ns && n < cfg.ns.length; n++) {
    if (!browser[cfg.ns[n]]) browser[cfg.ns[n]] = {};
  }
  if (browser.extension && browser.extension.inIncognitoContext === undefined) {
    browser.extension.inIncognitoContext = false;
  }
  /* a devtools page client learns its inspected tab id from the
     served config; the SW-side calls verify the binding independently. */
  if (cfg.devtoolsTabId !== undefined) {
    browser.devtools = browser.devtools || {};
    browser.devtools.inspectedWindow = browser.devtools.inspectedWindow || {};
    browser.devtools.inspectedWindow.tabId = cfg.devtoolsTabId;
  }
  /* chrome.i18n in the page world. The SW embeds the package
     resolved _locales in ZL_PAGE_CFG; getMessage expands $NAME$
     placeholders first (their content may itself carry $n), then
     maps $1..$9 onto the substitutions; a missing name answers ""
     like Chrome. getAcceptLanguages keeps its callback/promise dual
     shape through chromeApi. */
  if (cfg.i18n) {
    var msgs = cfg.i18n.messages || {};
    var RTL = { ar: 1, he: 1, fa: 1, ur: 1, ps: 1, yi: 1, ckb: 1, sd: 1, ug: 1 };
    browser.i18n = browser.i18n || {};
    browser.i18n.getMessage = function (name, subs) {
      if (typeof name !== "string") return "";
      if (name === "@@extension_id") return cfg.ext;
      if (name === "@@ui_locale") return cfg.i18n.locale;
      var rtl = !!RTL[String(cfg.i18n.locale || "en").split(/[-_]/)[0].toLowerCase()];
      if (name === "@@bidi_dir") return rtl ? "rtl" : "ltr";
      if (name === "@@bidi_reversed_dir") return rtl ? "ltr" : "rtl";
      if (name === "@@bidi_start_edge") return rtl ? "right" : "left";
      if (name === "@@bidi_end_edge") return rtl ? "left" : "right";
      var e = msgs[name.toLowerCase()];
      if (!e || typeof e.message !== "string") return "";
      var arr = Array.isArray(subs)
        ? subs.map(String)
        : subs === undefined || subs === null
          ? []
          : [String(subs)];
      var out = "";
      var m = e.message;
      for (var i = 0; i < m.length; i++) {
        if (m.charAt(i) !== "$") { out += m.charAt(i); continue; }
        var j = m.indexOf("$", i + 1);
        if (j === -1) { out += "$"; continue; }
        var inner = m.slice(i + 1, j);
        var ph = e.placeholders && e.placeholders[inner.toLowerCase()];
        if (/^[A-Za-z0-9_@]+$/.test(inner) && ph !== undefined) {
          out += ph;
          i = j;
        } else {
          out += "$";
        }
      }
      var fin = "";
      for (var k = 0; k < out.length; k++) {
        if (out.charAt(k) !== "$") { fin += out.charAt(k); continue; }
        var inner2 = out.slice(k + 1, k + 2);
        if (/^[1-9]$/.test(inner2)) {
          var idx = Number(inner2) - 1;
          if (idx < arr.length) { fin += arr[idx]; k += 1; continue; }
        }
        fin += "$";
      }
      return fin;
    };
    browser.i18n.getUILanguage = function () { return cfg.i18n.locale; };
    browser.i18n.getAcceptLanguages = function (cb) {
      var p = Promise.resolve(
        navigator.languages && navigator.languages.length
          ? Array.prototype.slice.call(navigator.languages)
          : [cfg.i18n.locale],
      );
      if (typeof cb === "function") {
        p.then(function (r) { cb(r); }, function () { cb(undefined); });
      }
      return p;
    };
  }
  /* events reach the page over one long-lived port. The page names
     the event it listens to and the engine subscribes then, so a page that
     touches no listener costs nothing and background hooks stay off. */
  var ZL_EV_PORT = null;
  var ZL_EV_QUEUE = [];
  function evSend(msg) {
    if (ZL_EV_PORT) {
      try { ZL_EV_PORT.postMessage(msg); return; } catch (ignored) {}
    }
    ZL_EV_QUEUE.push(msg);
  }
  function evDispatch(key, args) {
    if (!browser.__zlEvents || !browser.__zlEvents[key]) return;
    var ls = browser.__zlEvents[key];
    for (var i = 0; i < ls.length; i++) {
      try { ls[i].apply(null, args); } catch (ignored) {}
    }
  }
  function evOpen() {
    var c = ctl();
    if (!c) return false;
    var mc = new MessageChannel();
    mc.port1.onmessage = function (ev) {
      var d = ev.data || {};
      if (typeof d.ev !== "string") return;
      evDispatch(d.ev, Array.isArray(d.args) ? d.args : []);
    };
    if (mc.port1.start) mc.port1.start();
    try {
      c.postMessage({ type: "zl:extPage", extId: cfg.ext, msg: { events: 1 } }, [mc.port2]);
    } catch (ignored) {
      try { mc.port1.close(); } catch (ignored2) {}
      return false;
    }
    ZL_EV_PORT = mc.port1;
    var q = ZL_EV_QUEUE;
    ZL_EV_QUEUE = [];
    for (var j = 0; j < q.length; j++) {
      try { ZL_EV_PORT.postMessage(q[j]); } catch (ignored) {}
    }
    return true;
  }
  var ZL_EV_TRIES = 0;
  (function evBoot() {
    if (evOpen()) return;
    if (ZL_EV_TRIES++ > 20) return;
    if (typeof setTimeout === "function") setTimeout(evBoot, 50);
  })();
  if (window && typeof window.addEventListener === "function") {
    window.addEventListener("pagehide", function () {
      try { if (ZL_EV_PORT) ZL_EV_PORT.postMessage({ t: "bye" }); } catch (ignored) {}
    });
  }
  /* an MV3 bundle reads chrome.tabs and chrome.runtime.onMessage
     at module scope, so a missing namespace is a blank page. Every
     engine namespace answers from here; the events below ride the page
     event channel, subscribed on first listener. */
  var ZL_EVENT_NAMES = {
    runtime: ["onMessage", "onConnect", "onInstalled", "onStartup", "onSuspend"],
    tabs: ["onCreated", "onUpdated", "onActivated", "onRemoved"],
    storage: ["onChanged"]
  };
  var ZL_EVENT_STUBS = {};
  browser.__zlEvents = {};
  function zlEventFor(key) {
    if (ZL_EVENT_STUBS[key]) return ZL_EVENT_STUBS[key];
    var ls = [];
    var subbed = false;
    browser.__zlEvents[key] = ls;
    ZL_EVENT_STUBS[key] = {
      addListener: function (l) {
        if (!subbed) { subbed = true; evSend({ t: "sub", ev: key }); }
        if (ls.indexOf(l) === -1) ls.push(l);
      },
      removeListener: function (l) { var i = ls.indexOf(l); if (i !== -1) ls.splice(i, 1); },
      hasListener: function (l) { return ls.indexOf(l) !== -1; },
      hasListeners: function () { return ls.length > 0; }
    };
    return ZL_EVENT_STUBS[key];
  }
  for (var ens in ZL_EVENT_NAMES) {
    if (!Object.prototype.hasOwnProperty.call(ZL_EVENT_NAMES, ens)) continue;
    if (!browser[ens]) browser[ens] = {};
    for (var eni = 0; eni < ZL_EVENT_NAMES[ens].length; eni++) {
      var evn = ZL_EVENT_NAMES[ens][eni];
      if (!browser[ens][evn]) browser[ens][evn] = zlEventFor(ens + "." + evn);
    }
  }
  function zlCallPath(path, args) {
    var list = Array.prototype.slice.call(args);
    var cb = null;
    if (list.length > 0 && typeof list[list.length - 1] === "function") cb = list.pop();
    var p = call(path, list);
    if (cb) {
      p.then(function (r) { cb(r); }, function () { cb(undefined); });
    }
    return p;
  }
  function zlNode(path) {
    var last = path[path.length - 1];
    if (last.length > 2 && last.slice(0, 2) === "on") return zlEventFor(path.join("."));
    var fn = function () { return zlCallPath(path, arguments); };
    if (typeof Proxy !== "function") return fn;
    return new Proxy(fn, {
      get: function (t, key) {
        if (typeof key !== "string" || key === "then" || key === "toJSON") return undefined;
        if (key in t) return t[key];
        return zlNode(path.concat(key));
      }
    });
  }
  var ZL_LIVE_NS = null;
  if (Array.isArray(cfg.liveNs)) {
    ZL_LIVE_NS = Object.create(null);
    for (var li = 0; li < cfg.liveNs.length; li++) ZL_LIVE_NS[cfg.liveNs[li]] = true;
    if (cfg.devtoolsTabId !== undefined) ZL_LIVE_NS.devtools = true;
  }
  var ZL_WRAPS = typeof WeakMap === "function" ? new WeakMap() : null;
  function zlWrap(path, obj) {
    if (typeof Proxy !== "function") return obj;
    if (ZL_WRAPS && ZL_WRAPS.has(obj)) return ZL_WRAPS.get(obj);
    var wrapped = new Proxy(obj, {
      get: function (t, key) {
        if (typeof key !== "string" || key === "then" || key === "toJSON") return undefined;
        if (Object.prototype.hasOwnProperty.call(t, key)) {
          var own = t[key];
          return own && typeof own === "object" ? zlWrap(path.concat(key), own) : own;
        }
        if (key in Object.prototype) return t[key];
        if (path.length === 0 && ZL_LIVE_NS !== null && !ZL_LIVE_NS[key]) {
          return undefined;
        }
        var made = zlNode(path.concat(key));
        t[key] = made;
        return made;
      }
    });
    if (ZL_WRAPS) ZL_WRAPS.set(obj, wrapped);
    return wrapped;
  }
  /* runtime.connect from the page world. The stub transfers
     one end of a MessageChannel to the SW, which pairs it with the
     extension's real port: background onConnect listeners receive
     the far end, so TM-class options pages that drive their
     background over a port boot instead of dying. */
  browser.runtime.connect = function (a, b) {
    var info = typeof a === "string" ? { name: a } : a && typeof a === "object" ? a : {};
    if (typeof b === "string") info.name = b;
    var nm = typeof info.name === "string" ? info.name : "";
    var c = ctl();
    if (!c) throw new Error("zeolite: page not controlled by the engine service worker");
    var mc = new MessageChannel();
    var ml = [];
    var dl = [];
    function evt(ls) {
      return {
        addListener: function (l) { ls.push(l); },
        removeListener: function (l) { var i = ls.indexOf(l); if (i >= 0) ls.splice(i, 1); },
        hasListener: function (l) { return ls.indexOf(l) >= 0; },
      };
    }
    c.postMessage({ type: "zl:extPage", extId: cfg.ext, msg: { port: "connect", name: nm } }, [mc.port2]);
    mc.port1.onmessage = function (ev2) {
      var d = ev2.data || {};
      var i;
      if (d.t === "m") {
        for (i = 0; i < ml.length; i++) {
          try { ml[i](d.msg); } catch (e2) {}
        }
      } else if (d.t === "d" || d.t === "err") {
        for (i = 0; i < dl.length; i++) {
          try { dl[i](); } catch (e3) {}
        }
        mc.port1.close();
      }
    };
    return {
      name: nm,
      postMessage: function (m) {
        try {
          mc.port1.postMessage({ t: "p", msg: m });
        } catch (err) {
          mc.port1.postMessage({ t: "p", msg: JSON.parse(JSON.stringify(m)) });
        }
      },
      disconnect: function () { mc.port1.postMessage({ t: "d" }); mc.port1.close(); },
      onMessage: evt(ml),
      onDisconnect: evt(dl),
    };
  };
  /* Fragment-link guard. the injected <base> re-roots every
     relative URL onto the package route /zl-ext/<id>/, so a
     fragment-only href ("#"), a same-document no-op on a real
     extension origin, instead resolves to the package root and pulls
     the tab onto an origin response the engine never sees. Restore
     the real-origin semantics: when the resolved target is not this
     document, replay the fragment against the document itself. The
     sandbox-driven suites run this source without a DOM, so the
     guard installs only when a document is present. */
  if (
    typeof document === "object" &&
    document &&
    typeof document.addEventListener === "function"
  ) {
    /* On rooted extension pages (not under /zl-ext/), drop the injected
       <base href="/zl-ext/..."> once the static document has parsed so
       fragment-only location.replace("#pane") stays on this document
       instead of navigating to /zl-ext/<id>/#pane and looping. */
    function dropRootedBase() {
      try {
        if (typeof location !== "object" || !location || !cfg.base) return;
        if (String(location.pathname || "").indexOf("/zl-ext/") === 0) return;
        var b = document.querySelector && document.querySelector("base[href]");
        if (b && String(b.getAttribute("href") || "").indexOf(cfg.base) === 0) b.remove();
      } catch (ignored) {}
    }
    if (document.readyState !== "loading") dropRootedBase();
    else document.addEventListener("DOMContentLoaded", dropRootedBase, { once: true });
    document.addEventListener(
      "click",
      function (ev) {
        if (ev.defaultPrevented) return;
        var t = ev.target;
        var a = t && t.closest ? t.closest("a[href]") : null;
        if (!a) return;
        var href = a.getAttribute("href") || "";
        if (href.charAt(0) !== "#") return;
        var res = null;
        try {
          res = new URL(href, document.baseURI);
        } catch (e) {
          return;
        }
        var doc = null;
        try {
          doc = new URL(location.href);
        } catch (e) {
          return;
        }
        if (res.origin !== doc.origin) return;
        /* Same document: the browser's own same-document navigation
           is already correct (the un-rooted /zl-ext/ page case). */
        if (res.pathname === doc.pathname && res.search === doc.search) return;
        ev.preventDefault();
        try {
          location.hash = href === "#" ? "" : href.slice(1);
        } catch (e2) {
          /* An unsettable hash still must not leave the page. */
        }
        window.scrollTo(0, 0);
      },
      true
    );
  }
  /* keep the first boot error on the frame window; the host card
     shows it, so a dead popup explains itself without devtools. The
     sandbox suites evaluate this source against a stub window. */
  if (window && typeof window.addEventListener === "function") {
    window.__zlPageErr = null;
    /* Capture phase: a failed script or link fires on the element and
       never reaches a bubble listener, which is how a 404 reads blank. */
    window.addEventListener("error", function (e) {
      if (window.__zlPageErr) return;
      var t = e && e.target;
      var src = t && t !== window ? String(t.src || t.href || "") : "";
      if (src) {
        window.__zlPageErr = "failed to load " + src;
        bootReport(window.__zlPageErr);
        return;
      }
      var origin = typeof location !== "undefined" && location ? String(location.origin || "") : "";
      var file = String((e && e.filename) || "");
      var where = origin ? file.replace(origin, "") : file;
      window.__zlPageErr = ((e && e.message) || "script error") + (where ? " @ " + where + ":" + ((e && e.lineno) || 0) : "");
      bootReport(window.__zlPageErr);
    }, true);
    window.addEventListener("unhandledrejection", function (e) {
      var r = e && e.reason;
      if (!window.__zlPageErr) window.__zlPageErr = String((r && (r.message || r)) || "unhandled rejection");
      bootReport(window.__zlPageErr);
    });
  }
  var zlRoot = zlWrap([], browser);
  window.browser = zlRoot;
  window.chrome = zlRoot;
})();
`;
