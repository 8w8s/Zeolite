import { ZeoliteEngine } from "./engine";

const status = document.getElementById("zl-status")!;
const frame = document.getElementById("zl-frame") as HTMLIFrameElement;

const params = new URLSearchParams(location.search);
const target = params.get("url");
const turnUrl = params.get("turn");
const turnRelay = turnUrl
  ? {
      urls: turnUrl,
      ...(params.get("turnUser") ? { username: params.get("turnUser")! } : {}),
      ...(params.get("turnPass") ? { credential: params.get("turnPass")! } : {}),
    }
  : undefined;

const BOOT_KEY = "zl:boot-reload";

let rewriteWorkers: Worker[] = [];
let rewritePoolCtl: ServiceWorker | null = null;
let rewritePoolId = "";

function stopRewriteWorkerPool(): void {
  if (rewritePoolCtl && rewritePoolId) {
    try { rewritePoolCtl.postMessage({ type: "zl:rwPoolRegister", close: true, owner: rewritePoolId }); } catch {}
  }
  for (const w of rewriteWorkers) {
    try { w.terminate(); } catch {}
  }
  rewriteWorkers = [];
  rewritePoolCtl = null;
  rewritePoolId = "";
}

function startRewriteWorkerPool(): void {
  const ctl = navigator.serviceWorker?.controller;
  if (!ctl || typeof Worker !== "function" || typeof MessageChannel !== "function") return;
  if (ctl === rewritePoolCtl && rewriteWorkers.length > 0) return;
  stopRewriteWorkerPool();
  rewritePoolCtl = ctl;
  const owner = Date.now().toString(36) + "-" + Math.random().toString(36).slice(2);
  rewritePoolId = owner;
  const cores = typeof navigator.hardwareConcurrency === "number" && navigator.hardwareConcurrency > 0
    ? navigator.hardwareConcurrency
    : 4;
  const count = Math.min(Math.max(cores - 1, 2), 6);
  const wasmUrl = new URL("rewriter_wasm_bg.wasm", location.href).href;
  const workerUrl = new URL("rewrite-worker.js", location.href).href;
  const moduleP: Promise<WebAssembly.Module | undefined> =
    typeof WebAssembly.compileStreaming === "function"
      ? WebAssembly.compileStreaming(fetch(wasmUrl)).catch(() => undefined)
      : Promise.resolve(undefined);

  const pending: Worker[] = [];
  for (let i = 0; i < count; i++) {
    try {
      const worker = new Worker(workerUrl, { type: "module" });
      const ch = new MessageChannel();
      rewriteWorkers.push(worker);
      pending.push(worker);
      worker.postMessage({ type: "zl:port", waitForModule: true }, [ch.port1]);
      ctl.postMessage({ type: "zl:rwPoolRegister", owner }, [ch.port2]);
    } catch {
      break;
    }
  }
  void moduleP.then((wasmModule) => {
    for (const worker of pending) {
      try {
        worker.postMessage({ type: "zl:wasm", ...(wasmModule ? { wasmModule } : {}) });
      } catch {
        try { worker.terminate(); } catch {}
      }
    }
  });
}

window.addEventListener("pagehide", stopRewriteWorkerPool);
navigator.serviceWorker?.addEventListener("controllerchange", () => {
  if (target) startRewriteWorkerPool();
});

if (!target) {
  status.textContent = "Zeolite engine. Append ?url=<target> to embed.";
} else {
  void (async () => {
    status.textContent = "Starting engine...";
    const engine = new ZeoliteEngine();
    let controlled = false;
    try {
      controlled = await engine.init(turnRelay ? { turnRelay } : {});
    } catch (err) {
      status.textContent = "Service worker registration failed: " + String(err);
      return;
    }
    if (!controlled) {
      let store: Storage | null = null;
      try {
        store = sessionStorage;
      } catch {

      }
      if (!store) {
        status.textContent =
          "This page cannot be controlled in this context. Open it in a normal tab.";
        return;
      }
      if (store.getItem(BOOT_KEY) === "1") {
        status.textContent =
          "The engine could not take control of this page. Reload to retry.";
        return;
      }
      store.setItem(BOOT_KEY, "1");

      location.reload();
      return;
    }
    try {
      sessionStorage.removeItem(BOOT_KEY);
    } catch {
    }
    startRewriteWorkerPool();
    // Rehydrate persisted per-site toggles into the fresh SW.
    try {
      const disabled = JSON.parse(localStorage.getItem("zl:disabled-sites") ?? "[]") as string[];
      for (const site of disabled) await engine.setSiteRoute(site, false);
    } catch {  }
    status.style.display = "none";
    frame.style.display = "block";

    try {
      const route = await engine.navigateOpaque(target);
      frame.src = route;
    } catch (err) {
      frame.style.display = "none";
      status.style.display = "block";
      status.textContent = "Opaque navigation failed: " + String(err);
    }
  })();
}
