import { spawn, execFileSync } from "node:child_process";
import { createHash, X509Certificate } from "node:crypto";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { zstdCompressSync } from "node:zlib";
import { chromium } from "playwright";

const ENGINE_PORT = 6063;
const ENGINE = "http://127.0.0.1:" + ENGINE_PORT;
const PAYLOAD = "zeolite zstd payload with repeatable bytes ".repeat(8);
const STREAM_TEXT = "zeolite-stream";
const COMPRESSED = zstdCompressSync(Buffer.from(PAYLOAD));
const WASM_BYTES = [
  0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00,
  0x01, 0x05, 0x01, 0x60, 0x00, 0x01, 0x7f,
  0x03, 0x02, 0x01, 0x00,
  0x07, 0x0a, 0x01, 0x06, 0x61, 0x6e, 0x73, 0x77, 0x65, 0x72, 0x00, 0x00,
  0x0a, 0x06, 0x01, 0x04, 0x00, 0x41, 0x2a, 0x0b,
];
const WORKER_SOURCE = `
self.onmessage = async (event) => {
  const data = event.data;
  try {
    if (data.op === "module" || data.op === "moduleClone") {
      const instance = await WebAssembly.instantiate(data.module);
      postMessage({ op: data.op, answer: instance.exports.answer() });
    } else if (data.op === "stream") {
      const text = await new Response(data.stream).text();
      postMessage({ op: data.op, text });
    } else if (data.op === "sab") {
      const view = new Int32Array(data.sab);
      const before = Atomics.load(view, 0);
      Atomics.add(view, 0, 1);
      postMessage({ op: data.op, before, after: Atomics.load(view, 0) });
    }
  } catch (error) {
    postMessage({ op: data.op, error: String(error) });
  }
};
`;

const results = [];
const matrix = {
  schemaVersion: 1,
  chromium: null,
  engine: null,
  fixture: null,
  contexts: {
    serviceWorker: {},
    guestHost: { before: null, after: null },
    dedicatedWorker: {},
  },
  transfers: {},
  checks: results,
};

let browser = null;
let context = null;
let page = null;
let serviceWorker = null;
let dedicatedWorker = null;
let engineProc = null;
let engineErr = [];
let httpServer = null;
let webTransportProc = null;
let webTransportErr = [];
let webTransportServer = null;
let httpOrigin = "";
let webTransportUrl = "";
let certificateHash = "";
let tempDir = "";

function assert(condition, message) {
  if (!condition) throw new Error(message);
}

function eq(actual, expected, message) {
  if (actual !== expected) {
    throw new Error(message + " (got " + JSON.stringify(actual) + ", want " + JSON.stringify(expected) + ")");
  }
}

async function check(name, fn) {
  try {
    const detail = await fn();
    results.push({ name, ok: true });
    console.log("[PASS] " + name + (detail ? " | " + detail : ""));
  } catch (error) {
    results.push({ name, ok: false, error: String(error?.message ?? error) });
    console.log("[FAIL] " + name + " | " + String(error?.message ?? error));
  }
}

async function withTimeout(label, promise, timeoutMs = 20000) {
  let timer;
  const timeout = new Promise((_, reject) => {
    timer = setTimeout(() => reject(new Error(label + " timed out")), timeoutMs);
  });
  try {
    return await Promise.race([promise, timeout]);
  } finally {
    clearTimeout(timer);
  }
}

async function waitFor(label, timeoutMs, fn) {
  const end = Date.now() + timeoutMs;
  let last = "";
  while (Date.now() < end) {
    try {
      const value = await fn();
      if (value) return value;
    } catch (error) {
      last = String(error?.message ?? error);
    }
    await sleep(200);
  }
  throw new Error("timeout waiting for " + label + (last ? "; last error: " + last : ""));
}

async function probeIsolation(arg) {
  const out = {
    context: arg.context,
    userAgent: navigator.userAgent,
    origin: globalThis.location?.origin ?? null,
    secureContext: globalThis.isSecureContext === true,
    crossOriginIsolated: globalThis.crossOriginIsolated === true,
    sharedArrayBufferConstructor: typeof SharedArrayBuffer,
  };
  try {
    const sab = new SharedArrayBuffer(4);
    const view = new Int32Array(sab);
    Atomics.store(view, 0, 41);
    Atomics.add(view, 0, 1);
    out.sharedArrayBuffer = { allocated: true, value: Atomics.load(view, 0) };
  } catch (error) {
    out.sharedArrayBuffer = { allocated: false, error: String(error) };
  }
  return out;
}

async function probeTransport(arg) {
  const out = {
    context: arg.context,
    httpZstd: {},
    explicitZstd: { constructorType: typeof DecompressionStream },
    webTransport: { constructorType: typeof WebTransport, attempted: false },
  };
  try {
    const response = await fetch(arg.httpOrigin + "/zstd/raw", { cache: "no-store" });
    const bytes = new Uint8Array(await response.arrayBuffer());
    const exactCompressed = bytes.length === arg.compressed.length && bytes.every((value, index) => value === arg.compressed[index]);
    out.httpZstd.raw = { status: response.status, byteLength: bytes.length, exactCompressed };
  } catch (error) {
    out.httpZstd.raw = { error: String(error), exactCompressed: false };
  }
  try {
    const response = await fetch(arg.httpOrigin + "/zstd/encoded", { cache: "no-store" });
    const bytes = new Uint8Array(await response.arrayBuffer());
    const text = new TextDecoder().decode(bytes);
    const exactText = text === arg.payload;
    const exactCompressed = bytes.length === arg.compressed.length && bytes.every((value, index) => value === arg.compressed[index]);
    out.httpZstd.contentEncoded = {
      status: response.status,
      byteLength: bytes.length,
      contentEncoding: response.headers.get("content-encoding"),
      exactText,
      exactCompressed,
      supported: exactText,
      verification: exactText ? "decoded" : exactCompressed ? "compressed" : "unexpected",
    };
  } catch (error) {
    out.httpZstd.contentEncoded = { error: String(error), supported: false, verification: "error" };
  }
  try {
    const bytes = new Uint8Array(arg.compressed);
    const stream = new Blob(bytes).stream().pipeThrough(new DecompressionStream("zstd"));
    const text = await new Response(stream).text();
    const exactText = text === arg.payload;
    out.explicitZstd = {
      ...out.explicitZstd,
      exactText,
      supported: exactText,
      verification: exactText ? "decoded" : "mismatch",
    };
  } catch (error) {
    out.explicitZstd = { ...out.explicitZstd, error: String(error), supported: false, verification: "error" };
  }
  if (out.webTransport.constructorType !== "function") {
    out.webTransport.ready = "not-attempted";
    out.webTransport.verdict = "unavailable";
    return out;
  }
  let transport = null;
  try {
    const raw = Uint8Array.from(atob(arg.certificateHash), (char) => char.charCodeAt(0));
    transport = new WebTransport(arg.webTransportUrl, {
      serverCertificateHashes: [{ algorithm: "sha-256", value: raw.buffer }],
    });
  } catch (error) {
    out.webTransport.constructorError = String(error);
  }
  if (transport) {
    transport.closed.catch(() => {});
    out.webTransport.attempted = true;
    out.webTransport.ready = "pending";
    let timer;
    const timeout = new Promise((resolve) => {
      timer = setTimeout(() => resolve("timeout"), 5000);
    });
    const ready = transport.ready.then(
      () => "fulfilled",
      (error) => {
        out.webTransport.error = String(error);
        return "rejected";
      },
    );
    out.webTransport.ready = await Promise.race([ready, timeout]);
    clearTimeout(timer);
    try { transport.close(); } catch {}
  }
  out.webTransport.verdict = out.webTransport.ready === "fulfilled" ? "proven" : "not-proven";
  return out;
}

function transportArg(label) {
  return {
    context: label,
    httpOrigin,
    payload: PAYLOAD,
    compressed: Array.from(COMPRESSED),
    webTransportUrl,
    certificateHash,
  };
}

async function runTransportProbe(label, target) {
  return await withTimeout(
    label + " transport probe",
    target.evaluate(probeTransport, transportArg(label)),
    20000,
  );
}

async function hostControl(message) {
  return await withTimeout(
    "host control",
    page.evaluate((data) => new Promise((resolve) => {
      const controller = navigator.serviceWorker.controller;
      if (!controller) {
        resolve({ ok: false, error: "no controller" });
        return;
      }
      const channel = new MessageChannel();
      const timer = setTimeout(() => {
        channel.port1.close();
        channel.port2.close();
        resolve({ ok: false, error: "timeout" });
      }, 8000);
      channel.port1.onmessage = (event) => {
        clearTimeout(timer);
        channel.port1.close();
        channel.port2.close();
        resolve(event.data);
      };
      controller.postMessage(data, [channel.port2]);
    }), message),
    12000,
  );
}

async function waitGuestHost() {
  await waitFor("guest host ready", 20000, async () => {
    const status = await page.evaluate(() => document.getElementById("status")?.textContent ?? "");
    return status === "guest host ready" ? status : null;
  });
}

async function findServiceWorker() {
  return await waitFor("Zeolite service worker", 20000, () => {
    const worker = context.serviceWorkers().find((candidate) => {
      try { return new URL(candidate.url()).pathname === "/sw.js"; } catch { return false; }
    });
    return worker ?? null;
  });
}

async function startHttpFixture() {
  httpServer = createServer((req, res) => {
    const path = (req.url ?? "").split("?")[0];
    res.setHeader("access-control-allow-origin", "*");
    res.setHeader("cache-control", "no-store");
    if (path === "/zstd/raw") {
      res.writeHead(200, { "content-type": "application/octet-stream", "content-length": COMPRESSED.length });
      res.end(COMPRESSED);
    } else if (path === "/zstd/encoded") {
      res.writeHead(200, {
        "content-type": "text/plain; charset=utf-8",
        "content-encoding": "zstd",
        "content-length": COMPRESSED.length,
      });
      res.end(COMPRESSED);
    } else {
      res.writeHead(404, { "content-type": "text/plain" });
      res.end("not found");
    }
  });
  await new Promise((resolve) => httpServer.listen(0, "127.0.0.1", resolve));
  httpOrigin = "http://127.0.0.1:" + httpServer.address().port;
}

async function startWebTransportFixture() {
  tempDir = mkdtempSync(join(tmpdir(), "zl-capability-"));
  const keyPath = join(tempDir, "key.pem");
  const certPath = join(tempDir, "cert.pem");
  execFileSync("openssl", [
    "req", "-x509", "-newkey", "ec", "-pkeyopt", "ec_paramgen_curve:P-256",
    "-nodes", "-days", "1", "-subj", "/CN=localhost",
    "-addext", "subjectAltName=DNS:localhost,IP:127.0.0.1",
    "-keyout", keyPath, "-out", certPath,
  ], { stdio: "ignore" });
  const cert = readFileSync(certPath);
  certificateHash = createHash("sha256").update(new X509Certificate(cert).raw).digest("base64");
  webTransportProc = spawn(process.env.ZL_PYTHON || "python3", [
    resolve("suite/e2e/webtransport_server.py"), certPath, keyPath,
  ], { stdio: ["ignore", "pipe", "pipe"] });
  webTransportProc.stderr.on("data", (chunk) => webTransportErr.push(String(chunk)));
  let stdout = "";
  await new Promise((resolvePromise, reject) => {
    const timer = setTimeout(() => {
      reject(new Error("WebTransport fixture timeout: " + webTransportErr.join("")));
    }, 20000);
    const fail = (error) => {
      clearTimeout(timer);
      reject(error instanceof Error ? error : new Error(String(error)));
    };
    const inspect = () => {
      const line = stdout.split("\n").find((candidate) => candidate.startsWith("PORT "));
      if (!line) return;
      const parts = line.split(" ");
      const port = Number(parts[1]);
      if (!Number.isInteger(port) || port <= 0 || !parts[2]) {
        fail(new Error("invalid WebTransport fixture response: " + line));
        return;
      }
      webTransportServer = { implementation: "aioquic", version: parts[2], port };
      webTransportUrl = "https://127.0.0.1:" + port + "/socket";
      clearTimeout(timer);
      resolvePromise();
    };
    webTransportProc.stdout.on("data", (chunk) => {
      stdout += String(chunk);
      inspect();
    });
    webTransportProc.on("error", fail);
    webTransportProc.on("exit", (code) => {
      fail(new Error("WebTransport fixture exited " + code + ": " + webTransportErr.join("")));
    });
  });
}

async function startEngine() {
  const bin = resolve("target/release/zeolite-server");
  assert(existsSync(bin), "zeolite-server not built: " + bin);
  engineProc = spawn(bin, ["--port", String(ENGINE_PORT), "--static", resolve("app/dist")], {
    env: { ...process.env, ZL_TEST_ALLOW_PRIVATE_DESTS: "1", ZL_TEST_EGRESS: "1" },
    stdio: ["ignore", "pipe", "pipe"],
  });
  engineProc.stdout.on("data", (chunk) => engineErr.push(String(chunk)));
  engineProc.stderr.on("data", (chunk) => engineErr.push(String(chunk)));
  await waitFor("engine on " + ENGINE, 60000, async () => {
    try {
      const response = await fetch(ENGINE + "/sw.js");
      return response.status === 200;
    } catch {
      return false;
    }
  });
}

async function stopServer(server) {
  if (!server) return;
  server.closeAllConnections();
  await new Promise((resolve) => server.close(resolve));
}

async function main() {
  const module = new WebAssembly.Module(new Uint8Array(WASM_BYTES));
  const instance = await WebAssembly.instantiate(module);
  eq(WASM_BYTES.length, 39, "WASM fixture length");
  eq(instance.exports.answer(), 42, "WASM fixture answer");
  try {
    await startHttpFixture();
    await startWebTransportFixture();
    await startEngine();
    browser = await chromium.launch({ args: ["--disable-dev-shm-usage"] });
    context = await browser.newContext({ ignoreHTTPSErrors: true });
    context.setDefaultTimeout(15000);
    page = await context.newPage();
    matrix.chromium = { version: browser.version(), userAgent: "" };

    await check("real Zeolite service worker controls the guest host", async () => {
      await page.goto(ENGINE + "/guest-host.html");
      await page.evaluate(async () => {
        await navigator.serviceWorker.register("/sw.js", { scope: "/", type: "module" });
        await navigator.serviceWorker.ready;
      });
      await page.reload();
      await waitGuestHost();
      serviceWorker = await findServiceWorker();
      const controller = await page.evaluate(() => navigator.serviceWorker.controller?.scriptURL ?? "");
      eq(new URL(controller).pathname, "/sw.js", "controller script");
      matrix.engine = { origin: ENGINE, serviceWorkerUrl: serviceWorker.url(), controller };
      matrix.chromium.userAgent = await page.evaluate(() => navigator.userAgent);
      matrix.contexts.guestHost.before = {
        isolation: await page.evaluate(probeIsolation, { context: "guestHostBefore" }),
      };
      return browser.version();
    });

    await check("host COI config is directly verified after reload", async () => {
      const ack = await hostControl({ type: "zl:config", coi: true });
      assert(ack?.ok === true, "zl:config rejected: " + JSON.stringify(ack));
      const reloadResponse = await page.reload();
      const reload = {
        url: reloadResponse?.url() ?? "",
        status: reloadResponse?.status() ?? 0,
        headers: reloadResponse?.headers() ?? {},
      };
      await waitGuestHost();
      const fetched = await page.evaluate(async () => {
        const response = await fetch("/guest-host.html", { cache: "no-store" });
        return {
          url: response.url,
          status: response.status,
          headers: Object.fromEntries(response.headers.entries()),
        };
      });
      const isolation = await page.evaluate(probeIsolation, { context: "guestHostAfter" });
      matrix.contexts.guestHost.after = { isolation, reload, fetched };
      eq(reload.status, 200, "guest host reload status");
      eq(fetched.status, 200, "guest host fetch status");
      eq(reload.headers["cross-origin-opener-policy"], "same-origin", "reload COOP");
      eq(reload.headers["cross-origin-embedder-policy"], "credentialless", "reload COEP");
      eq(reload.headers["cross-origin-resource-policy"], "cross-origin", "reload CORP");
      eq(fetched.headers["cross-origin-opener-policy"], "same-origin", "fetch COOP");
      eq(fetched.headers["cross-origin-embedder-policy"], "credentialless", "fetch COEP");
      eq(fetched.headers["cross-origin-resource-policy"], "cross-origin", "fetch CORP");
      assert(isolation.crossOriginIsolated, "guest host is not cross-origin isolated");
      assert(isolation.sharedArrayBuffer?.allocated === true, "SAB allocation failed: " + JSON.stringify(isolation.sharedArrayBuffer));
      eq(isolation.sharedArrayBuffer.value, 42, "SAB atomic result");
      return "crossOriginIsolated=true SAB=42";
    });

    await check("service worker context is measured directly", async () => {
      serviceWorker = await findServiceWorker();
      matrix.contexts.serviceWorker.isolation = await withTimeout(
        "service worker isolation",
        serviceWorker.evaluate(probeIsolation, { context: "serviceWorker" }),
      );
      matrix.contexts.serviceWorker.transport = await runTransportProbe("serviceWorker", serviceWorker);
      return "crossOriginIsolated=" + matrix.contexts.serviceWorker.isolation.crossOriginIsolated;
    });

    await check("guest host transport is measured directly", async () => {
      matrix.contexts.guestHost.after.transport = await runTransportProbe("guestHost", page);
      return matrix.contexts.guestHost.after.transport.httpZstd.contentEncoded?.verification ?? "error";
    });

    await check("dedicated worker is created from the guest host", async () => {
      const before = page.workers().length;
      await page.evaluate((source) => {
        const worker = new Worker(URL.createObjectURL(new Blob([source], { type: "text/javascript" })));
        const pending = new Map();
        worker.onmessage = (event) => {
          const waiter = pending.get(event.data.op);
          if (!waiter) return;
          pending.delete(event.data.op);
          clearTimeout(waiter.timer);
          waiter.resolve(event.data);
        };
        globalThis.__capWorker = worker;
        globalThis.__capAsk = (op, data, transfer = []) => new Promise((resolve, reject) => {
          const timer = setTimeout(() => {
            pending.delete(op);
            reject(new Error(op + " receipt timeout"));
          }, 5000);
          pending.set(op, { resolve, timer });
          try {
            worker.postMessage(data, transfer);
          } catch (error) {
            clearTimeout(timer);
            pending.delete(op);
            reject(error);
          }
        });
      }, WORKER_SOURCE);
      dedicatedWorker = await waitFor("dedicated worker", 10000, () => {
        const workers = page.workers();
        return workers.length > before ? workers[workers.length - 1] : null;
      });
      return dedicatedWorker.url().slice(0, 60);
    });

    await check("dedicated worker context is measured directly", async () => {
      assert(dedicatedWorker, "no dedicated worker");
      matrix.contexts.dedicatedWorker.isolation = await withTimeout(
        "dedicated worker isolation",
        dedicatedWorker.evaluate(probeIsolation, { context: "dedicatedWorker" }),
      );
      matrix.contexts.dedicatedWorker.transport = await runTransportProbe("dedicatedWorker", dedicatedWorker);
      return "crossOriginIsolated=" + matrix.contexts.dedicatedWorker.isolation.crossOriginIsolated;
    });

    await check("module and stream payloads have receipt checks", async () => {
      matrix.transfers = await page.evaluate(async ({ wasmBytes }) => {
        const out = {};
        const ask = globalThis.__capAsk;
        const module = await WebAssembly.compile(new Uint8Array(wasmBytes));
        const sender = await WebAssembly.instantiate(module);
        out.moduleTransfer = { senderAnswer: sender.exports.answer() };
        try {
          out.moduleTransfer.receipt = await ask("module", { op: "module", module }, [module]);
        } catch (error) {
          out.moduleTransfer.error = String(error);
          out.moduleTransfer.errorName = error?.name ?? "";
        }
        const clone = await WebAssembly.compile(new Uint8Array(wasmBytes));
        const cloneSender = await WebAssembly.instantiate(clone);
        out.moduleClone = { senderAnswer: cloneSender.exports.answer() };
        try {
          out.moduleClone.receipt = await ask("moduleClone", { op: "moduleClone", module: clone });
        } catch (error) {
          out.moduleClone.error = String(error);
          out.moduleClone.errorName = error?.name ?? "";
        }
        const encoder = new TextEncoder();
        const stream = new ReadableStream({
          start(controller) {
            controller.enqueue(encoder.encode("zeolite-"));
            controller.enqueue(encoder.encode("stream"));
            controller.close();
          },
        });
        out.streamTransfer = {};
        try {
          out.streamTransfer.receipt = await ask("stream", { op: "stream", stream }, [stream]);
          try {
            out.streamTransfer.senderRead = { text: await new Response(stream).text() };
          } catch (error) {
            out.streamTransfer.senderRead = { error: String(error) };
          }
        } catch (error) {
          out.streamTransfer.error = String(error);
          out.streamTransfer.errorName = error?.name ?? "";
        }
        out.sharedArrayBuffer = { sameAgentCluster: {} };
        try {
          const sab = new SharedArrayBuffer(4);
          const view = new Int32Array(sab);
          Atomics.store(view, 0, 41);
          const receipt = await ask("sab", { op: "sab", sab });
          out.sharedArrayBuffer.sameAgentCluster = { receipt, senderAfter: Atomics.load(view, 0) };
        } catch (error) {
          out.sharedArrayBuffer.sameAgentCluster = { error: String(error), errorName: error?.name ?? "" };
        }
        return out;
      }, { wasmBytes: WASM_BYTES });
      const moduleTransfer = matrix.transfers.moduleTransfer;
      eq(moduleTransfer.senderAnswer, 42, "module transfer sender answer");
      assert(
        moduleTransfer.receipt?.answer === 42 || moduleTransfer.errorName === "DataCloneError",
        "unexpected module transfer result: " + JSON.stringify(moduleTransfer),
      );
      eq(matrix.transfers.moduleClone.senderAnswer, 42, "module clone sender answer");
      eq(matrix.transfers.moduleClone.receipt?.answer, 42, "module clone receipt answer");
      eq(matrix.transfers.streamTransfer.receipt?.text, STREAM_TEXT, "stream receipt text");
      assert(
        matrix.transfers.streamTransfer.senderRead?.text !== STREAM_TEXT,
        "sender retained the transferred stream payload",
      );
      return "moduleTransfer=" + (moduleTransfer.receipt ? "received" : moduleTransfer.errorName) + " stream=received";
    });

    await check("SAB sharing stays within the same agent cluster", async () => {
      const same = matrix.transfers.sharedArrayBuffer?.sameAgentCluster;
      eq(same?.receipt?.before, 41, "same-cluster SAB before");
      eq(same?.receipt?.after, 42, "same-cluster SAB after");
      eq(same?.senderAfter, 42, "same-cluster sender value");
      serviceWorker = await findServiceWorker();
      await serviceWorker.evaluate(() => {
        const scope = globalThis;
        if (scope.__capabilitySabListener) return;
        scope.__capabilitySabListener = true;
        self.addEventListener("message", (event) => {
          const data = event.data;
          if (data?.type !== "zl:capabilityProbe") return;
          const reply = (row) => event.source?.postMessage(row);
          if (data.op === "plain") {
            reply({ capabilityProbe: "plain", seq: data.seq });
            return;
          }
          if (data.op !== "sab") return;
          const row = {
            capabilityProbe: "sab",
            seq: data.seq,
            crossOriginIsolated: globalThis.crossOriginIsolated === true,
            sharedArrayBufferConstructor: typeof SharedArrayBuffer,
            atomicsConstructor: typeof Atomics,
          };
          try {
            const view = new Int32Array(data.sab);
            row.before = Atomics.load(view, 0);
            Atomics.add(view, 0, 1);
            row.after = Atomics.load(view, 0);
            row.byteLength = data.sab.byteLength;
          } catch (error) {
            row.error = String(error);
          }
          reply(row);
        });
      });
      const cross = await page.evaluate(async () => {
        const controller = navigator.serviceWorker.controller;
        if (!controller) return { error: "no controller" };
        let sabReceipt = null;
        let sabSendError = null;
        const sab = new SharedArrayBuffer(4);
        const view = new Int32Array(sab);
        Atomics.store(view, 0, 41);
        const started = performance.now();
        const plain = await new Promise((resolve) => {
          const timer = setTimeout(() => {
            cleanup();
            resolve({ timeout: true, windowMs: 5000 });
          }, 5000);
          const cleanup = () => {
            clearTimeout(timer);
            navigator.serviceWorker.removeEventListener("message", listener);
          };
          const listener = (event) => {
            const data = event.data;
            if (data?.seq === 1 && data?.capabilityProbe === "sab") {
              sabReceipt = data;
              return;
            }
            if (data?.seq === 2 && data?.capabilityProbe === "plain") {
              cleanup();
              resolve(data);
            }
          };
          navigator.serviceWorker.addEventListener("message", listener);
          const send = (op, seq, withSab) => {
            const message = { type: "zl:capabilityProbe", op, seq };
            if (withSab) message.sab = sab;
            try {
              controller.postMessage(message);
              return null;
            } catch (error) {
              return { error: String(error), errorName: error?.name ?? "" };
            }
          };
          sabSendError = send("sab", 1, true);
          const plainSendError = send("plain", 2, false);
          if (plainSendError) {
            cleanup();
            resolve(plainSendError);
          }
        });
        const receipt = sabReceipt ?? sabSendError ?? { notObservedBeforePlainControl: true };
        return {
          receipt,
          plain,
          senderAfter: Atomics.load(view, 0),
          controlRoundTripMs: performance.now() - started,
        };
      });
      matrix.transfers.sharedArrayBuffer.crossAgentCluster = cross;
      eq(cross.plain?.capabilityProbe, "plain", "plain control receipt");
      eq(cross.plain?.seq, 2, "plain control sequence");
      const receipt = cross.receipt;
      const shared = cross.senderAfter !== 41 || receipt?.capabilityProbe === "sab";
      assert(!shared, "cross-agent SAB shared: " + JSON.stringify(cross));
      const failed = receipt?.errorName === "DataCloneError" || receipt?.notObservedBeforePlainControl === true || typeof receipt?.error === "string";
      assert(failed, "inconclusive cross-agent SAB result: " + JSON.stringify(cross));
      cross.dataCloneError = receipt?.errorName === "DataCloneError";
      cross.delivery = receipt?.notObservedBeforePlainControl === true ? "not-observed" : "failed";
      const detail = cross.dataCloneError ? "DataCloneError" : cross.delivery;
      return "sameCluster=42 crossAgent=" + detail;
    });

    await check("matrix records transport proof without constructor claims", async () => {
      assert(matrix.chromium?.version, "missing Chromium version");
      assert(webTransportServer?.implementation === "aioquic" && webTransportServer.version, "missing HTTP/3 fixture identity");
      const rows = [
        matrix.contexts.serviceWorker,
        matrix.contexts.guestHost.after,
        matrix.contexts.dedicatedWorker,
      ];
      for (const row of rows) {
        assert(row?.isolation && row?.transport, "incomplete context row: " + JSON.stringify(row));
        assert(row.isolation.userAgent.includes(matrix.chromium.version), "Chromium version missing from context row");
        const transport = row.transport;
        assert(transport.httpZstd.raw?.exactCompressed === true, "raw zstd bytes changed: " + JSON.stringify(transport.httpZstd.raw));
        assert(transport.httpZstd.contentEncoded, "missing HTTP content decoding row");
        assert(transport.explicitZstd, "missing explicit zstd row");
        assert(transport.explicitZstd.supported !== true || transport.explicitZstd.exactText === true, "explicit zstd claim lacks a round trip");
        assert(transport.httpZstd.contentEncoded.supported !== true || transport.httpZstd.contentEncoded.exactText === true, "HTTP zstd claim lacks decoded bytes");
        const web = transport.webTransport;
        assert(web.verdict !== "proven" || web.ready === "fulfilled", "WebTransport proof lacks ready fulfillment");
        if (web.constructorType === "function" && !web.constructorError) {
          assert(web.attempted === true, "WebTransport ready was not attempted");
          assert(["fulfilled", "rejected", "timeout"].includes(web.ready), "WebTransport ready did not settle");
        }
      }
      return "HTTP zstd, explicit zstd and WebTransport stay separate";
    });
  } catch (error) {
    results.push({ name: "harness", ok: false, error: String(error?.stack ?? error) });
    console.log("[FAIL] harness | " + String(error?.stack ?? error));
    if (engineErr.length) console.log("ENGINE TAIL " + engineErr.slice(-12).join(""));
    if (webTransportErr.length) console.log("WEBTRANSPORT TAIL " + webTransportErr.slice(-12).join(""));
  } finally {
    await browser?.close().catch(() => {});
    engineProc?.kill("SIGTERM");
    webTransportProc?.kill("SIGTERM");
    await stopServer(httpServer);
    if (tempDir) rmSync(tempDir, { recursive: true, force: true });
    matrix.fixture = { httpOrigin, webTransportUrl, webTransportServer };
    if (webTransportErr.length) matrix.fixture.webTransportErrors = webTransportErr;
    const passed = results.filter((result) => result.ok).length;
    writeFileSync(resolve("suite/chromium-capability-matrix.json"), JSON.stringify(matrix, null, 2) + String.fromCharCode(10));
    console.log(JSON.stringify(matrix, null, 2));
    console.log("CAPABILITY MATRIX " + passed + "/" + results.length + " checks passed");
    if (passed !== results.length || results.length === 0) process.exitCode = 1;
  }
}

await main();
