export const BRIDGE_SOURCE = `(function (cfg, auth) {
  "use strict";
  var origin = location.origin;
  var csListeners = [];
  function ctl() {
    return navigator.serviceWorker && navigator.serviceWorker.controller;
  }
  function chan(req) {
    return new Promise(function (resolve, reject) {
      var c = ctl();
      if (!c) {
        reject(new Error("zeolite: page not controlled by the engine service worker"));
        return;
      }
      var mc = new MessageChannel();
      var done = false;
      function cleanup() {
        clearTimeout(t);
        mc.port1.onmessage = null;
        try { mc.port1.close(); } catch (e) {}
      }
      var t = setTimeout(function () {
        if (done) return;
        done = true;
        cleanup();
        reject(new Error("zeolite: extension message timed out"));
      }, 30000);
      mc.port1.onmessage = function (ev) {
        if (done) return;
        done = true;
        cleanup();
        var d = ev.data || {};
        if (d.ok) resolve(d.response);
        else reject(new Error(d.error || "zeolite: extension messaging failed"));
      };
      c.postMessage({ type: "zl:ext", extId: cfg.ext, auth: auth, msg: req }, [mc.port2]);
    });
  }
  function withCb(p, cb) {
    if (typeof cb === "function") {
      p.then(function (r) { cb(r); }, function () { cb(undefined); });
    }
    return p;
  }
  function storageArea(name) {
    return {
      get: function (keys, cb) {
        if (typeof keys === "function") { cb = keys; keys = null; }
        return withCb(chan({ __zlStorage: name, op: "get", keys: keys }), cb);
      },
      set: function (items, cb) { return withCb(chan({ __zlStorage: name, op: "set", items: items }), cb); },
      remove: function (keys, cb) { return withCb(chan({ __zlStorage: name, op: "remove", keys: keys }), cb); },
      clear: function (cb) { return withCb(chan({ __zlStorage: name, op: "clear" }), cb); },
    };
  }
  /* First reply wins: later sendResponse calls are dropped, matching
     the engine-side resolveTabMessage semantics. */
  function replyOnce(nonce) {
    var done = false;
    return function (response) {
      if (done) return;
      done = true;
      var c = ctl();
      if (c) c.postMessage({ type: "zl:ext", extId: cfg.ext, auth: auth, msg: { __zlTabReply: nonce, response: response } });
    };
  }
  function apiObject() {
    function getURL(p) {
      var s = typeof p === "string" ? p : "";
      return origin + "/zl-ext/" + cfg.ext + (s.charAt(0) === "/" ? s : "/" + s);
    }
    return {
      runtime: {
        id: cfg.ext,
        lastError: null,
        getURL: getURL,
        sendMessage: function (m, cb) { return withCb(chan(m), cb); },
        onMessage: {
          addListener: function (l) {
            if (csListeners.length >= 32) {
              throw new Error("zeolite: too many content-script message listeners");
            }
            csListeners.push(l);
          },
          removeListener: function (l) {
            var i = csListeners.indexOf(l);
            if (i !== -1) csListeners.splice(i, 1);
          },
          hasListener: function (l) { return csListeners.indexOf(l) !== -1; },
        },
        connect: function () {
          throw new Error("zeolite: runtime.connect from content scripts is not supported yet");
        },
      },
      extension: {
        getURL: getURL,
        inIncognitoContext: false,
        lastError: null,
      },
  /* session mounts alongside local; the SW-side gate refuses
     ops while the extension's session access level is the Firefox
     default (trusted contexts only), and setAccessLevel opens it.
     The area object exists either way so the error is honest - the
     gate is the boundary, not feature detection. */
      storage: {
        local: storageArea("local"),
        sync: storageArea("sync"),
        session: storageArea("session"),
        onChanged: {
          addListener: function () {},
          removeListener: function () {},
          hasListener: function () { return false; },
        },
      },
      i18n: {
        getMessage: function () { return ""; },
        getUILanguage: function () {
          return (typeof navigator === "object" && navigator && navigator.language) || "en";
        },
      },
    };
  }
  /* tabs.sendMessage delivery: verify the message is from the
     controlling service worker, addressed to this extension, and
     addressed to THIS page (destination match), then hand it to the
     content-script listeners. No listener answers honestly with
     __zlTabError instead of a silent drop. */
  if (navigator.serviceWorker) {
    navigator.serviceWorker.addEventListener("message", function (ev) {
      var c = ctl();
      if (!c || ev.source !== c) return;
      var m = ev.data;
      if (!m || m.type !== "zl:tabMessage" || m.extId !== cfg.ext || !m.payload) return;
      var dest = (window.__ZL && window.__ZL.dest) || document.baseURI;
      if (m.dest !== dest) return;
      var nonce = m.payload.nonce;
      if (csListeners.length === 0) {
        c.postMessage({ type: "zl:ext", extId: cfg.ext, auth: auth, msg: { __zlTabError: nonce, error: "zeolite: could not establish connection. Receiving end does not exist" } });
        return;
      }
      var send = replyOnce(nonce);
      for (var i = 0; i < csListeners.length; i++) {
        var keepOpen;
        try {
          keepOpen = csListeners[i](m.payload.msg, { id: cfg.ext, url: dest }, send);
        } catch (e) {
          console.error("[zeolite cs " + cfg.ext + "]", e);
          continue;
        }
        if (keepOpen && typeof keepOpen.then === "function") {
          keepOpen.then(function (r) { send(r); }, function () { send(undefined); });
        } else if (keepOpen !== true) {
          send(undefined);
        }
      }
    });
  }
  /* webNavigation.onDOMContentLoaded: the page-world bridge is the
     only honest DOM-readiness signal the engine has; pages without a
     bridge (no matching content scripts) report nothing (see
     ./compat). */
  (function () {
    var report = function () {
      var c = ctl();
      if (!c) return;
      c.postMessage({ type: "zl:ext", extId: cfg.ext, auth: auth, msg: { __zlDomLoaded: (window.__ZL && window.__ZL.dest) || document.baseURI } });
    };
    if (document.readyState !== "loading") report();
    else document.addEventListener("DOMContentLoaded", report);
  })();
  function loadCss(href) {
    var l = document.createElement("link");
    l.rel = "stylesheet";
    l.href = origin + href;
    (document.head || document.documentElement).appendChild(l);
  }
  function runScripts(urls, i) {
    if (i >= urls.length) return;
    fetch(origin + urls[i], { credentials: "omit" })
      .then(function (r) {
        if (!r.ok) throw new Error("content script fetch failed: " + urls[i]);
        return r.text();
      })
      .then(function (code) {
        try {
          var browser = apiObject();
          new Function("browser", "chrome", '"use strict";\\n' + code).call(window, browser, browser);
        } catch (e) {
          console.error("[zeolite cs " + cfg.ext + "]", e);
        }
        runScripts(urls, i + 1);
      })
      .catch(function (e) {
        console.error("[zeolite cs " + cfg.ext + "]", e);
        runScripts(urls, i + 1);
      });
  }
  function start() {
    for (var i = 0; i < (cfg.css || []).length; i++) loadCss(cfg.css[i]);
    var js = cfg.js || [];
    if (cfg.runAt === "document_start") {
      runScripts(js, 0);
      return;
    }
    if (cfg.runAt === "document_end") {
      if (document.readyState !== "loading") runScripts(js, 0);
      else document.addEventListener("DOMContentLoaded", function () { runScripts(js, 0); });
      return;
    }
    var idle = window.requestIdleCallback || function (f) { setTimeout(f, 1); };
    if (document.readyState === "complete") idle(function () { runScripts(js, 0); });
    else window.addEventListener("load", function () { idle(function () { runScripts(js, 0); }); });
  }
  start();
}`;
