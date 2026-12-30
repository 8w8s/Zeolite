export const REQUEST_INITIATOR_HEADER = "x-zl-i";
import { DOC_DESTS } from "../transit";

export function requestInitiator(req: Request): string {
  const marked = req.headers.get(REQUEST_INITIATOR_HEADER);
  if (marked === "fetch") return "FETCH";
  if (marked === "xhr") return "XHR";
  if (marked === "beacon") return "SEND_BEACON";
  if (marked === "worker") return "WORKER_FETCH";
  if (req.mode === "navigate") return "NAVIGATION";
  if ((req.headers.get("accept") ?? "").toLowerCase().includes("text/event-stream")) return "EVENTSOURCE";
  if (req.destination) return "RESOURCE";
  return "UNKNOWN";
}

export function extensionRequestHeaders(headers: Headers): Record<string, string> {
  const out: Record<string, string> = {};
  headers.forEach((value, name) => {
    if (name.toLowerCase() !== REQUEST_INITIATOR_HEADER) out[name] = value;
  });
  return out;
}

export function reqDest(req: Request): string {
  if (req.destination) return req.destination;
  return (req.headers.get("sec-fetch-dest") ?? "").toLowerCase() || "empty";
}

export function classifyRtype(destHeader: string, contentType: string): string {
  const d = destHeader.toLowerCase();
  const ct = contentType.toLowerCase();
  if (DOC_DESTS.has(d)) return "DOCUMENT";
  if (d === "style" || ct.includes("text/css")) return "STYLE";
  if (d === "script" || /javascript|ecmascript/.test(ct)) return "SCRIPT";
  if (d === "image" || ct.startsWith("image/")) return "IMAGE";
  if (d === "font" || /font|woff|ttf|otf/.test(ct)) return "FONT";
  if (d === "audio" || d === "video" || ct.startsWith("audio/") || ct.startsWith("video/"))
    return "MEDIA";
  if (d === "worker" || d === "sharedworker" || d === "serviceworker") return "WORKER";
  if (d === "manifest" || ct.includes("manifest")) return "MANIFEST";
  if (d === "websocket") return "WEBSOCKET";
  if (d === "eventsource" || ct.includes("event-stream")) return "EVENTSOURCE";
  if (ct.includes("wasm")) return "WASM";
  if (d === "empty") return "FETCH";
  return "OTHER";
}


export function isErrorBeaconUrl(url: string): boolean {
  if (!url.includes("/jserror") && !url.includes("/gen_204")) return false;
  let u: URL;
  try {
    u = new URL(url);
  } catch {
    return false;
  }
  if (u.pathname === "/jserror" || u.pathname.endsWith("/jserror")) return true;
  if (u.pathname === "/gen_204" || u.pathname.endsWith("/gen_204")) {
    for (const [k, v] of u.searchParams) {
      if (k === "err" && v !== "") return true;
    }
  }
  return false;
}

export function zlBwTokenParse(search: string): { s: string; b: string } | null {
  let raw: string | null = null;
  try {
    raw = new URLSearchParams(search).get("c");
  } catch {
    return null;
  }
  if (!raw) return null;
  try {
    const t = JSON.parse(raw) as { s?: unknown; b?: unknown };
    if (typeof t.s !== "string" || typeof t.b !== "string" || !t.s || !t.b) return null;
    return { s: t.s, b: t.b };
  } catch {
    return null;
  }
}

export function zlBwHead(prefix: string, site: string, base: string): string {
  return (
    "self.__ZL_PREFIX__=" + JSON.stringify(prefix) + ";\n" +
    "self.__ZL_SITE__=" + JSON.stringify(site) + ";\n" +
    "self.__ZL_WORKER_BASE__=" + JSON.stringify(base) + ";\n"
  );
}

interface ZlStreamGuards {
  upstream: TransformStream<Uint8Array, Uint8Array>;
  downstream: TransformStream<Uint8Array, Uint8Array>;
}

export function zlStreamGuards(
  maxBytes: number,
  firstOutputMs?: number,
): ZlStreamGuards {
  let seen = 0;
  let firstOutput = false;
  let timer: ReturnType<typeof setTimeout> | null = null;
  let downstreamController: TransformStreamDefaultController<Uint8Array> | null =
    null;
  const kill = (message: string): void => {
    if (timer !== null) {
      clearTimeout(timer);
      timer = null;
    }
    try {
      downstreamController?.error(new Error(message));
    } catch {
    }
  };
  const upstream = new TransformStream<Uint8Array, Uint8Array>({
    transform(chunk, controller) {
      seen += chunk.byteLength;
      if (seen > maxBytes) {
        kill("zl: stream transform over the declared maxInputBytes");
        controller.error(
          new Error("zl: body over the declared transform cap"),
        );
        return;
      }
      if (timer === null && !firstOutput && firstOutputMs !== undefined) {
        timer = setTimeout(
          () => kill("zl: stream transform missed the first-output deadline"),
          firstOutputMs,
        );
      }
      controller.enqueue(chunk);
    },
  });
  const downstream = new TransformStream<Uint8Array, Uint8Array>({
    start(controller) {
      downstreamController = controller;
    },
    transform(chunk, controller) {
      if (!firstOutput) {
        firstOutput = true;
        if (timer !== null) {
          clearTimeout(timer);
          timer = null;
        }
      }
      controller.enqueue(chunk);
    },
    flush() {
      if (timer !== null) {
        clearTimeout(timer);
        timer = null;
      }
    },
  });
  return { upstream, downstream };
}


export function mergeRouteSearch(dest: string, search: string): string {
  if (!search) return dest;
  if (!search.startsWith("?")) search = "?" + search;
  const qi = dest.indexOf("?");
  if (qi < 0) return dest + search;
  const inner = dest.slice(qi + 1);
  if (!inner) return dest.slice(0, qi) + search;
  const innerP = new URLSearchParams(inner);
  const outer = new URLSearchParams(search);
  let conflict = false;
  for (const k of outer.keys()) {
    if (innerP.has(k)) {
      conflict = true;
      break;
    }
  }
  if (!conflict) return dest + "&" + search.slice(1);
  for (const [k, v] of outer) innerP.set(k, v);
  return dest.slice(0, qi) + "?" + innerP.toString();
}

