import { spawn } from "node:child_process";
import { writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { resolve } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { gzipSync } from "node:zlib";
import { chromium } from "playwright";

const ENGINE = process.env.ZL_ENGINE ?? "http://127.0.0.1:6064";
const SERVER = resolve(process.env.ZL_SERVER ?? "target/release/zeolite-server");
const STATIC = resolve(process.env.ZL_STATIC ?? "app/dist");
const ARTIFACT = resolve("suite/chromium-cache-range.json");
const DATA_CACHES = ["zeolite-pages-v2", "zeolite-assets-v1"];
const PAYLOAD_TEXT = "0123456789abcdef".repeat(256);
const PAYLOAD = Buffer.from(PAYLOAD_TEXT);
const ENCODED_TEXT = "encoded-range:" + PAYLOAD_TEXT;
const REWRITE_TEXT = "import \"/range.bin\";\nconsole.log(\"range\");\n";
const ETAG = "\"zl-range-v1\"";
const LAST_MODIFIED = "Wed, 01 Jan 2025 00:00:00 GMT";
const BOUNDARY = "zl-range-boundary";
const HITS = [];
const RESULTS = [];
const ROUTES = new Map();
const CACHE_URLS = new Map();
const REPORT = {
  schemaVersion: 1,
  chromium: null,
  engine: ENGINE,
  origin: null,
  routes: {},
  cacheUrls: {},
  direct: {},
  checks: RESULTS,
  originHits: HITS,
  cacheEntries: [],
  cacheKeys: [],
  error: null,
};

function assert(condition, message) {
  if (!condition) throw new Error(message);
}

function equal(actual, expected, message) {
  assert(Object.is(actual, expected), message + ": expected " + String(expected) + ", got " + String(actual));
}

function bytesEqual(actual, expected, message) {
  const left = Buffer.isBuffer(actual) ? actual : Buffer.from(actual);
  const right = Buffer.isBuffer(expected) ? expected : Buffer.from(expected);
  assert(left.equals(right), message + ": expected " + right.length + " bytes, got " + left.length + " bytes");
}

async function check(name, fn) {
  try {
    const detail = await fn();
    RESULTS.push({ name, ok: true, detail: detail ?? null });
    console.log("PASS " + name);
  } catch (error) {
    RESULTS.push({ name, ok: false, error: String(error?.stack ?? error) });
    console.error("FAIL " + name + "\n" + String(error?.stack ?? error));
  }
}

async function waitFor(label, fn, timeout = 20000) {
  const deadline = Date.now() + timeout;
  let lastError = null;
  while (Date.now() < deadline) {
    try {
      const value = await fn();
      if (value) return value;
    } catch (error) {
      lastError = error;
    }
    await sleep(150);
  }
  throw new Error("Timed out waiting for " + label + (lastError ? ": " + String(lastError) : ""));
}

async function withTimeout(label, promise, timeout = 20000) {
  let timer;
  try {
    return await Promise.race([
      promise,
      new Promise((_, reject) => {
        timer = setTimeout(() => reject(new Error("Timed out: " + label)), timeout);
      }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}

function bodyOf(response) {
  return Buffer.from(response.body, "base64");
}

function hitCount(path) {
  return HITS.filter((hit) => hit.path === path).length;
}

function fullHeaders(body, contentType, extra = {}) {
  return {
    "content-type": contentType,
    "content-length": String(body.length),
    "cache-control": "public, max-age=31536000",
    "accept-ranges": "bytes",
    etag: ETAG,
    "last-modified": LAST_MODIFIED,
    ...extra,
  };
}

function sendFull(req, res, body, contentType, extra = {}) {
  res.writeHead(200, fullHeaders(body, contentType, extra));
  res.end(body);
}

function multiBody(body, contentType) {
  const parts = [
    { start: 0, end: 1 },
    { start: 5, end: 9 },
  ];
  const chunks = [];
  for (const part of parts) {
    chunks.push(Buffer.from(
      "--" + BOUNDARY + "\r\n" +
      "Content-Type: " + contentType + "\r\n" +
      "Content-Range: bytes " + part.start + "-" + part.end + "/" + body.length + "\r\n\r\n",
    ));
    chunks.push(body.subarray(part.start, part.end + 1));
    chunks.push(Buffer.from("\r\n"));
  }
  chunks.push(Buffer.from("--" + BOUNDARY + "--\r\n"));
  return Buffer.concat(chunks);
}

function sendRange(req, res, body, contentType, extra = {}) {
  const range = req.headers.range;
  if (!range) {
    sendFull(req, res, body, contentType, extra);
    return;
  }
  const ifRange = req.headers["if-range"];
  if (ifRange && ifRange !== ETAG && ifRange !== LAST_MODIFIED) {
    sendFull(req, res, body, contentType, { ...extra, "x-origin-if-range": "missed" });
    return;
  }
  if (range.includes(",")) {
    if (range !== "bytes=0-1,5-9") {
      res.writeHead(416, { "content-range": "bytes */" + body.length, "content-length": "0", "cache-control": "no-store" });
      res.end();
      return;
    }
    const multipart = multiBody(body, contentType);
    res.writeHead(206, {
      "content-type": "multipart/byteranges; boundary=" + BOUNDARY,
      "content-length": String(multipart.length),
      "cache-control": "no-store",
      etag: ETAG,
      "accept-ranges": "bytes",
      ...extra,
    });
    res.end(multipart);
    return;
  }
  const match = /^bytes=(\d*)-(\d*)$/.exec(range);
  if (!match) {
    res.writeHead(416, { "content-range": "bytes */" + body.length, "content-length": "0", "cache-control": "no-store" });
    res.end();
    return;
  }
  let start;
  let end;
  if (!match[1]) {
    const suffix = Number(match[2]);
    if (!suffix) {
      res.writeHead(416, { "content-range": "bytes */" + body.length, "content-length": "0", "cache-control": "no-store" });
      res.end();
      return;
    }
    start = Math.max(0, body.length - suffix);
    end = body.length - 1;
  } else {
    start = Number(match[1]);
    end = match[2] ? Number(match[2]) : body.length - 1;
  }
  if (start >= body.length || start > end) {
    res.writeHead(416, { "content-range": "bytes */" + body.length, "content-length": "0", "cache-control": "no-store" });
    res.end();
    return;
  }
  end = Math.min(end, body.length - 1);
  const slice = body.subarray(start, end + 1);
  res.writeHead(206, {
    ...fullHeaders(slice, contentType, extra),
    "cache-control": "no-store",
    "content-range": "bytes " + start + "-" + end + "/" + body.length,
    "x-origin-range": "hit",
  });
  res.end(slice);
}

async function startOrigin() {
  const server = createServer((req, res) => {
    const url = new URL(req.url, "http://127.0.0.1");
    HITS.push({
      path: url.pathname,
      range: req.headers.range ?? null,
      ifRange: req.headers["if-range"] ?? null,
      variant: req.headers["x-zl-range-variant"] ?? null,
    });
    res.setHeader("access-control-allow-origin", "*");
    if (url.pathname === "/range.html") {
      const body = Buffer.from("<!doctype html><title>range</title><p id=\"ready\">range-ready</p>");
      sendFull(req, res, body, "text/html", { "cache-control": "no-store" });
      return;
    }
    if (url.pathname === "/range.bin") {
      sendRange(req, res, PAYLOAD, "application/octet-stream");
      return;
    }
    if (url.pathname === "/vary.bin") {
      const variant = String(req.headers["x-zl-range-variant"] ?? "missing");
      const body = Buffer.from(variant + ":" + PAYLOAD_TEXT);
      sendRange(req, res, body, "application/octet-stream", { vary: "x-zl-range-variant" });
      return;
    }
    if (url.pathname === "/encoded.bin") {
      const body = gzipSync(Buffer.from(ENCODED_TEXT));
      sendFull(req, res, body, "application/octet-stream", {
        "content-encoding": "gzip",
        "x-origin-seen-range": req.headers.range ?? "no",
      });
      return;
    }
    if (url.pathname === "/rewrite.js") {
      sendRange(req, res, Buffer.from(REWRITE_TEXT), "application/javascript");
      return;
    }
    res.writeHead(404, { "content-length": "0" });
    res.end();
  });
  await new Promise((resolveListen, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", resolveListen);
  });
  const address = server.address();
  return { server, origin: "http://127.0.0.1:" + address.port };
}

async function directFetch(origin, path, headers = {}) {
  const response = await fetch(origin + path, { headers, cache: "no-store" });
  const body = Buffer.from(await response.arrayBuffer());
  return {
    status: response.status,
    headers: Object.fromEntries(response.headers.entries()),
    body: body.toString("base64"),
  };
}

async function fetchProbe(arg) {
  const response = await fetch(arg.url, { headers: arg.headers ?? {} });
  const bytes = new Uint8Array(await response.arrayBuffer());
  let binary = "";
  for (let offset = 0; offset < bytes.length; offset += 32768) {
    binary += String.fromCharCode(...bytes.subarray(offset, offset + 32768));
  }
  return {
    status: response.status,
    url: response.url,
    headers: Object.fromEntries(response.headers.entries()),
    body: btoa(binary),
  };
}

async function cacheProbe(arg) {
  const entries = [];
  const keys = [];
  const names = await caches.keys();
  for (const name of names) {
    if (!arg.cacheNames.includes(name)) continue;
    const cache = await caches.open(name);
    const requests = await cache.keys();
    for (const request of requests) {
      keys.push({ cache: name, url: request.url, method: request.method });
      if (!arg.urls.includes(request.url)) continue;
      const response = await cache.match(request);
      if (!response) continue;
      const bytes = new Uint8Array(await response.clone().arrayBuffer());
      let binary = "";
      for (let offset = 0; offset < bytes.length; offset += 32768) {
        binary += String.fromCharCode(...bytes.subarray(offset, offset + 32768));
      }
      entries.push({
        cache: name,
        url: request.url,
        method: request.method,
        variant: request.headers.get("x-zl-range-variant"),
        status: response.status,
        headers: Object.fromEntries(response.headers.entries()),
        body: btoa(binary),
      });
    }
  }
  return { entries, keys };
}

async function hostControl(page, type, payload = {}) {
  return withTimeout("host control " + type, page.evaluate(async (arg) => {
    const controller = navigator.serviceWorker.controller;
    if (!controller) throw new Error("Missing service worker controller");
    return new Promise((resolve, reject) => {
      const channel = new MessageChannel();
      const timer = setTimeout(() => reject(new Error("Control reply timed out")), 8000);
      channel.port1.onmessage = (event) => {
        clearTimeout(timer);
        if (event.data?.error) reject(new Error(event.data.error));
        else resolve(event.data);
      };
      controller.postMessage({ type: arg.type, ...arg.payload }, [channel.port2]);
    });
  }, { type, payload }), 12000);
}

async function stopProcess(child) {
  if (!child || child.exitCode !== null || child.signalCode !== null) return;
  const exited = new Promise((resolveExit) => child.once("exit", resolveExit));
  child.kill("SIGTERM");
  await Promise.race([exited, sleep(3000)]);
  if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
}

async function main() {
  let originHandle;
  let engine;
  let browser;
  let page;
  let worker;
  try {
    originHandle = await startOrigin();
    const origin = originHandle.origin;
    REPORT.origin = origin;

    const directSingle = await directFetch(origin, "/range.bin", { range: "bytes=10-19" });
    const directSuffix = await directFetch(origin, "/range.bin", { range: "bytes=-20" });
    const direct416 = await directFetch(origin, "/range.bin", { range: "bytes=999999-" });
    const directMismatch = await directFetch(origin, "/range.bin", { range: "bytes=0-9", "if-range": "\"zl-range-v2\"" });
    const directMulti = await directFetch(origin, "/range.bin", { range: "bytes=0-1,5-9" });
    const directEncoded = await directFetch(origin, "/encoded.bin", { range: "bytes=0-9" });
    const directRewrite = await directFetch(origin, "/rewrite.js", { range: "bytes=0-12" });
    Object.assign(REPORT.direct, {
      single: directSingle,
      suffix: directSuffix,
      unsatisfiable: direct416,
      ifRangeMismatch: directMismatch,
      multi: directMulti,
      encoded: directEncoded,
      rewrite: directRewrite,
    });
    equal(directSingle.status, 206, "Direct single range status");
    bytesEqual(bodyOf(directSingle), PAYLOAD.subarray(10, 20), "Direct single range body");
    equal(directSuffix.status, 206, "Direct suffix status");
    bytesEqual(bodyOf(directSuffix), PAYLOAD.subarray(-20), "Direct suffix body");
    equal(direct416.status, 416, "Direct unsatisfiable status");
    equal(directMismatch.status, 200, "Direct If-Range mismatch status");
    bytesEqual(bodyOf(directMismatch), PAYLOAD, "Direct If-Range mismatch body");
    equal(directMulti.status, 206, "Direct multi-range status");
    assert(directMulti.headers["content-type"].startsWith("multipart/byteranges"), "Direct multi-range content type");
    equal(directEncoded.status, 200, "Direct encoded range status");
    equal(bodyOf(directEncoded).toString(), ENCODED_TEXT, "Direct encoded range body");
    equal(directRewrite.status, 206, "Direct rewrite range status");
    bytesEqual(bodyOf(directRewrite), Buffer.from(REWRITE_TEXT).subarray(0, 13), "Direct rewrite range body");
    HITS.length = 0;

    engine = spawn(SERVER, ["--port", "6064", "--static", STATIC], {
      cwd: resolve("."),
      stdio: ["ignore", "pipe", "pipe"],
      env: { ...process.env, RUST_LOG: "info", ZL_TEST_ALLOW_PRIVATE_DESTS: "1", ZL_TEST_EGRESS: "1" },
    });
    let engineLog = "";
    engine.stdout.on("data", (chunk) => { engineLog += chunk.toString(); });
    engine.stderr.on("data", (chunk) => { engineLog += chunk.toString(); });
    engine.once("exit", (code, signal) => {
      if (code && !RESULTS.some((result) => !result.ok)) {
        REPORT.error = "Engine exited early: " + code + " " + signal + "\n" + engineLog.slice(-4000);
      }
    });
    await waitFor("engine readiness", async () => {
      if (engine.exitCode !== null) throw new Error("Engine exited: " + engineLog.slice(-4000));
      try {
        return (await fetch(ENGINE + "/guest-host.html")).ok;
      } catch {
        return false;
      }
    });

    browser = await chromium.launch({ headless: true, args: ["--no-sandbox", "--disable-dev-shm-usage"] });
    REPORT.chromium = browser.version();
    const context = await browser.newContext();
    page = await context.newPage();
    await page.goto(ENGINE + "/guest-host.html");
    await page.evaluate(async () => {
      await navigator.serviceWorker.register("/sw.js", { scope: "/", type: "module" });
      await navigator.serviceWorker.ready;
    });
    await page.reload();
    await waitFor("service worker control", () => page.evaluate(() => Boolean(
      navigator.serviceWorker.controller && document.querySelector("#status")?.textContent?.includes("ready"),
    )));
    worker = await waitFor("active service worker", () => context.serviceWorkers().find((item) => new URL(item.url()).pathname === "/sw.js"));

    async function route(path) {
      if (ROUTES.has(path)) return ROUTES.get(path);
      const handle = await hostControl(page, "zl:navHandle", { dest: origin + path });
      assert(handle?.ok === true && handle?.url, "Navigation handle refused for " + path + ": " + JSON.stringify(handle));
      const url = ENGINE + handle.url;
      ROUTES.set(path, url);
      REPORT.routes[path] = url;
      return url;
    }

    async function fetchRoute(path, headers = {}) {
      const url = await route(path);
      const response = await withTimeout("fetch " + path, page.evaluate(fetchProbe, { url, headers }));
      CACHE_URLS.set(path, response.url);
      REPORT.cacheUrls[path] = response.url;
      return response;
    }

    async function stored(paths) {
      const urls = [];
      for (const path of paths) {
        urls.push(await route(path));
        urls.push(ENGINE + path);
        const actual = CACHE_URLS.get(path);
        if (actual) urls.push(actual);
      }
      const result = await withTimeout("CacheStorage read", worker.evaluate(cacheProbe, { urls, cacheNames: DATA_CACHES }));
      REPORT.cacheKeys = result.keys;
      return result.entries;
    }

    async function waitStored(path, count = 1) {
      return waitFor("stored " + path, async () => {
        const entries = await stored([path]);
        return entries.length >= count ? entries : null;
      }, Number(process.env.ZL_STORAGE_TIMEOUT ?? 20000));
    }

    await check("full 200 response is stored before range reads", async () => {
      const response = await fetchRoute("/range.bin");
      equal(response.status, 200, "Warm status");
      bytesEqual(bodyOf(response), PAYLOAD, "Warm body");
      equal(hitCount("/range.bin"), 1, "Warm origin hits");
      const entries = await waitStored("/range.bin");
      equal(entries.length, 1, "Stored entry count");
      equal(entries[0].status, 200, "Stored status");
      bytesEqual(bodyOf(entries[0]), PAYLOAD, "Stored body");
      return { cache: entries[0].cache, bytes: PAYLOAD.length };
    });

    await check("single range is sliced from the stored 200", async () => {
      const response = await fetchRoute("/range.bin", { range: "bytes=10-19" });
      equal(response.status, directSingle.status, "Single range status");
      equal(response.headers["content-range"], directSingle.headers["content-range"], "Single content range");
      bytesEqual(bodyOf(response), bodyOf(directSingle), "Single range body");
      equal(hitCount("/range.bin"), 1, "Single range origin hits");
      const entries = await stored(["/range.bin"]);
      assert(entries.every((entry) => entry.status === 200), "A range response entered CacheStorage");
      return { status: response.status, originHits: hitCount("/range.bin") };
    });

    await check("suffix range is sliced from the stored 200", async () => {
      const response = await fetchRoute("/range.bin", { range: "bytes=-20" });
      equal(response.status, directSuffix.status, "Suffix status");
      equal(response.headers["content-range"], directSuffix.headers["content-range"], "Suffix content range");
      bytesEqual(bodyOf(response), bodyOf(directSuffix), "Suffix body");
      equal(hitCount("/range.bin"), 1, "Suffix origin hits");
      return { status: response.status, originHits: hitCount("/range.bin") };
    });

    await check("unsatisfiable ranges return 416 without an origin hit", async () => {
      const response = await fetchRoute("/range.bin", { range: "bytes=999999-" });
      equal(response.status, direct416.status, "Unsatisfiable status");
      equal(response.headers["content-range"], "bytes */" + PAYLOAD.length, "Unsatisfiable content range");
      equal(bodyOf(response).length, 0, "Unsatisfiable body length");
      const suffixZero = await fetchRoute("/range.bin", { range: "bytes=-0" });
      equal(suffixZero.status, 416, "Zero suffix status");
      equal(hitCount("/range.bin"), 1, "Unsatisfiable origin hits");
      return { status: response.status, zeroSuffixStatus: suffixZero.status };
    });

    await check("If-Range match uses cache and mismatch reaches origin", async () => {
      const matching = await fetchRoute("/range.bin", { range: "bytes=0-9", "if-range": ETAG });
      equal(matching.status, 206, "Matching If-Range status");
      bytesEqual(bodyOf(matching), PAYLOAD.subarray(0, 10), "Matching If-Range body");
      equal(hitCount("/range.bin"), 1, "Matching If-Range origin hits");
      const mismatching = await fetchRoute("/range.bin", { range: "bytes=0-9", "if-range": "\"zl-range-v2\"" });
      equal(mismatching.status, directMismatch.status, "Mismatching If-Range status");
      equal(mismatching.headers["x-origin-if-range"], "missed", "Origin If-Range marker");
      bytesEqual(bodyOf(mismatching), bodyOf(directMismatch), "Mismatching If-Range body");
      equal(hitCount("/range.bin"), 2, "Mismatching If-Range origin hits");
      return { matchStatus: matching.status, mismatchStatus: mismatching.status };
    });

    await check("Vary variants select the stored 200 and bypass mismatches", async () => {
      const warmA = await fetchRoute("/vary.bin", { "x-zl-range-variant": "A" });
      equal(warmA.status, 200, "Variant A warm status");
      equal(bodyOf(warmA).toString(), "A:" + PAYLOAD_TEXT, "Variant A warm body");
      const entriesA = await waitStored("/vary.bin");
      equal(entriesA.length, 1, "Variant A stored entry count");
      equal(entriesA[0].variant, "A", "Variant A stored key");
      equal(entriesA[0].status, 200, "Variant A stored status");
      const cachedA = await fetchRoute("/vary.bin", { "x-zl-range-variant": "A", range: "bytes=0-4" });
      equal(cachedA.status, 206, "Variant A cache range status");
      equal(bodyOf(cachedA).toString(), "A:012", "Variant A cache range body");
      equal(hitCount("/vary.bin"), 1, "Variant A cache origin hits");

      const warmB = await fetchRoute("/vary.bin", { "x-zl-range-variant": "B" });
      equal(warmB.status, 200, "Variant B warm status");
      equal(bodyOf(warmB).toString(), "B:" + PAYLOAD_TEXT, "Variant B warm body");
      equal(hitCount("/vary.bin"), 2, "Variant B warm origin hits");
      const entriesB = await waitFor("stored variant B", async () => {
        const entries = await stored(["/vary.bin"]);
        return entries.length === 1 && entries[0].variant === "B" ? entries : null;
      }, Number(process.env.ZL_STORAGE_TIMEOUT ?? 20000));
      equal(entriesB[0].status, 200, "Variant B stored status");
      const cachedB = await fetchRoute("/vary.bin", { "x-zl-range-variant": "B", range: "bytes=0-4" });
      equal(cachedB.status, 206, "Variant B cache range status");
      equal(bodyOf(cachedB).toString(), "B:012", "Variant B cache range body");
      equal(hitCount("/vary.bin"), 2, "Variant B cache origin hits");

      const mismatchA = await fetchRoute("/vary.bin", { "x-zl-range-variant": "A", range: "bytes=0-4" });
      equal(mismatchA.status, 206, "Variant A origin range status");
      equal(bodyOf(mismatchA).toString(), "A:012", "Variant A origin range body");
      equal(mismatchA.headers["x-origin-range"], "hit", "Variant A origin marker");
      equal(hitCount("/vary.bin"), 3, "Variant A origin hits");
      await sleep(500);
      const finalEntries = await stored(["/vary.bin"]);
      equal(finalEntries.length, 1, "Variant A range changed stored entry count");
      equal(finalEntries[0].variant, "B", "Variant A range replaced variant B");
      equal(finalEntries[0].status, 200, "Variant A range stored a 206");
      const cachedBAgain = await fetchRoute("/vary.bin", { "x-zl-range-variant": "B", range: "bytes=0-4" });
      equal(cachedBAgain.status, 206, "Variant B final cache status");
      equal(bodyOf(cachedBAgain).toString(), "B:012", "Variant B final cache body");
      equal(hitCount("/vary.bin"), 3, "Variant B final origin hits");
      return { storedVariant: finalEntries[0].variant, originHits: hitCount("/vary.bin") };
    });

    await check("encoded response bypasses cache range slicing", async () => {
      const warm = await fetchRoute("/encoded.bin");
      equal(warm.status, 200, "Encoded warm status");
      equal(bodyOf(warm).toString(), ENCODED_TEXT, "Encoded warm body");
      equal(hitCount("/encoded.bin"), 1, "Encoded warm origin hits");
      assert(!("x-zl-content-encoding" in warm.headers), "Encoded warm response leaked the internal marker");
      const entries = await waitStored("/encoded.bin");
      equal(entries.length, 1, "Encoded stored entry count");
      equal(entries[0].status, 200, "Encoded stored status");
      const cached = await fetchRoute("/encoded.bin");
      equal(cached.status, 200, "Encoded cached status");
      equal(bodyOf(cached).toString(), ENCODED_TEXT, "Encoded cached body");
      equal(hitCount("/encoded.bin"), 1, "Encoded cached origin hits");
      assert(!("x-zl-content-encoding" in cached.headers), "Encoded cached response leaked the internal marker");
      const response = await fetchRoute("/encoded.bin", { range: "bytes=0-9" });
      const observation = {
        warmHeaders: warm.headers,
        cachedHeaders: cached.headers,
        responseHeaders: response.headers,
        storedHeaders: entries[0].headers,
        originHits: hitCount("/encoded.bin"),
      };
      equal(response.status, directEncoded.status, "Encoded range status " + JSON.stringify(observation));
      equal(response.headers["x-origin-seen-range"], "bytes=0-9", "Encoded origin range marker");
      equal(bodyOf(response).toString(), bodyOf(directEncoded).toString(), "Encoded range body");
      equal(hitCount("/encoded.bin"), 2, "Encoded bypass origin hits");
      assert(!("x-zl-content-encoding" in response.headers), "Encoded range response leaked the internal marker");
      return { status: response.status, cachedStatus: cached.status, originHits: hitCount("/encoded.bin") };
    });

    await check("rewritten response bypasses cache range slicing", async () => {
      const warm = await fetchRoute("/rewrite.js");
      equal(warm.status, 200, "Rewrite warm status");
      equal(hitCount("/rewrite.js"), 1, "Rewrite warm origin hits");
      const entries = await waitStored("/rewrite.js");
      equal(entries.length, 1, "Rewrite stored entry count");
      equal(entries[0].status, 200, "Rewrite stored status");
      assert(!bodyOf(entries[0]).equals(Buffer.from(REWRITE_TEXT)), "Fixture was not rewritten");
      const response = await fetchRoute("/rewrite.js", { range: "bytes=0-12" });
      equal(response.status, directRewrite.status, "Rewrite range status");
      equal(response.headers["content-range"], directRewrite.headers["content-range"], "Rewrite content range");
      equal(response.headers["x-origin-range"], "hit", "Rewrite origin marker");
      bytesEqual(bodyOf(response), bodyOf(directRewrite), "Rewrite range body");
      equal(hitCount("/rewrite.js"), 2, "Rewrite bypass origin hits");
      return { status: response.status, originHits: hitCount("/rewrite.js") };
    });

    await check("multi-range bypass matches the direct origin response", async () => {
      const before = hitCount("/range.bin");
      const response = await fetchRoute("/range.bin", { range: "bytes=0-1,5-9" });
      equal(response.status, directMulti.status, "Multi-range status");
      equal(response.headers["content-type"], directMulti.headers["content-type"], "Multi-range content type");
      bytesEqual(bodyOf(response), bodyOf(directMulti), "Multi-range body");
      equal(hitCount("/range.bin"), before + 1, "Multi-range origin hits");
      await sleep(500);
      const entries = await stored(["/range.bin"]);
      assert(entries.every((entry) => entry.status === 200), "Multi-range response entered CacheStorage");
      return { status: response.status, originHits: hitCount("/range.bin") };
    });

    await check("CacheStorage contains no 206 for any probe route", async () => {
      await sleep(500);
      const entries = await stored([...ROUTES.keys()]);
      REPORT.cacheEntries = entries.map((entry) => ({
        cache: entry.cache,
        url: entry.url,
        variant: entry.variant,
        status: entry.status,
        bytes: bodyOf(entry).length,
      }));
      assert(entries.length >= 4, "Expected stored probe entries, got " + entries.length);
      assert(entries.every((entry) => entry.status === 200), "CacheStorage contains a non-200 response");
      return { entries: entries.length, statuses: [...new Set(entries.map((entry) => entry.status))] };
    });
  } catch (error) {
    REPORT.error = String(error?.stack ?? error);
    console.error(REPORT.error);
  } finally {
    if (browser) await browser.close().catch(() => {});
    await stopProcess(engine);
    if (originHandle) {
      originHandle.server.closeAllConnections();
      await new Promise((resolveClose) => originHandle.server.close(resolveClose));
    }
    const passed = RESULTS.filter((result) => result.ok).length;
    REPORT.passed = passed;
    REPORT.total = RESULTS.length;
    writeFileSync(ARTIFACT, JSON.stringify(REPORT, null, 2) + "\n");
    console.log("CACHE RANGE " + passed + "/" + RESULTS.length + " checks passed");
    if (REPORT.error || passed !== RESULTS.length || RESULTS.length === 0) process.exitCode = 1;
  }
}

main();
