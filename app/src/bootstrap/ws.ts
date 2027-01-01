import { swc } from "./siteid";
import { validateWsClose } from "../ws-close";
import { wsPayload } from "../ws-payload";
import { NativeURL } from "./anchorshim";
import { markNative, nativeFn, nativeGetter, nativeSetter } from "./native";

function wsProtocolsList(protocols: unknown): string[] {
  let list: unknown[];
  if (protocols === undefined || protocols === null) list = [];
  else if (typeof protocols === "string") list = [protocols];
  else if (Array.isArray(protocols)) list = protocols;
  else if (typeof (protocols as unknown as { [Symbol.iterator]?: unknown })[Symbol.iterator] === "function")
    list = Array.from(protocols as unknown as Iterable<unknown>);
  else list = [protocols];
  const seen = new Set<string>();
  const out: string[] = [];
  for (const tok of list) {
    const s = String(tok);
    if (!/^[!#$%&'*+\-.^_`|~0-9A-Za-z]+$/.test(s) || seen.has(s))
      throw new DOMException("subprotocol", "SyntaxError");
    seen.add(s);
    out.push(s);
  }
  return out;
}

export function applyWs(w: Record<string, unknown>): void {

{
  const OWS = w.WebSocket as
    | (new (u: string, p?: string | string[]) => WebSocket)
    | undefined;
  if (OWS) {
    const wsHandlers = new WeakMap<object, Record<string, unknown>>();
    for (const h of ["onopen", "onmessage", "onerror", "onclose"] as const) {
      const desc = Object.getOwnPropertyDescriptor(OWS.prototype, h);
      if (desc?.configurable !== false) {
        Object.defineProperty(OWS.prototype, h, {
          configurable: true,
          enumerable: desc?.enumerable ?? true,
          get: (nativeGetter(h, function (this: object) {
            const bag = wsHandlers.get(this);
            if (bag) return bag[h] ?? null;
            return desc?.get ? desc.get.call(this) : null;
          }) ?? undefined),
          set: (nativeSetter(h, function (this: object, v: unknown) {
            const bag = wsHandlers.get(this);
            if (bag) {
              bag[h] = typeof v === "function" ? v : null;
              return;
            }
            if (desc?.set) desc.set.call(this, v);
          }) ?? undefined),
        });
      }
    }
    const LJWS = function (this: unknown, url: string, protocols?: string | string[]) {
      let u: URL;

      const base =
        (w.document as { baseURI?: string } | undefined)?.baseURI ||
        (w.location as { href?: string } | undefined)?.href;
      try {
        u = new NativeURL(url, base);
      } catch {
        throw new DOMException(url, "SyntaxError");
      }

      if (u.protocol === "http:") u.protocol = "ws:";
      else if (u.protocol === "https:") u.protocol = "wss:";
      if (!/^wss?:$/.test(u.protocol)) {
        return new OWS(url, protocols);
      }
      if (u.href.includes("#")) {
        throw new DOMException(url, "SyntaxError");
      }

      const protoList = wsProtocolsList(protocols);
      const es = new EventTarget() as unknown as WebSocket;

      const ntProto = (new.target as { prototype?: object } | undefined)?.prototype;
      Object.setPrototypeOf(es, ntProto && typeof ntProto === "object" ? ntProto : OWS.prototype);
      const bag: Record<string, unknown> = { onopen: null, onmessage: null, onerror: null, onclose: null };
      wsHandlers.set(es, bag);
      let wsState = 0;
      let binType: "blob" | "arraybuffer" = "blob";
      let proto = "";
      let bufferedBytes = 0;
      const ch = new MessageChannel();
      let q = Promise.resolve();

const fire = (e: Event) => {
  es.dispatchEvent(e);
  const h = bag["on" + e.type] as ((ev: Event) => void) | null | undefined;
  try {
    if (h) h.call(es, e);
  } catch {  }
};
const disp = (e: Event) => {
  q = q.then(() => {
    fire(e);
  }).catch(() => {});
};
      let done = false;
      /* terminal transition: state, exactly one close event, then the port goes */
      const finish = (code: number, clean: boolean, reason = "") => {
        if (done) return;
        done = true;
        if (wsState < 2) wsState = 2;
        q = q.then(() => {
          wsState = 3;
          fire(new CloseEvent("close", { code, wasClean: clean, reason }));
        }).catch(() => {}).then(() => {
          try {
            ch.port1.close();
          } catch {  }
        });
      };
      ch.port1.onmessage = (ev) => {

        const m = ev.data as {
          ev: string;
          data?: unknown;
          code?: number;
          clean?: boolean;
          reason?: string;
          protocol?: string;
          bytes?: number;
        };

        if (m.ev === "open") {
          if (wsState >= 2) return;
          wsState = 1;
          proto = m.protocol ?? "";
          disp(new Event("open"));
        } else if (m.ev === "message") {
          if (wsState >= 2) return;
          q = q.then(async () => {
            if (wsState >= 2) return;
            let data: unknown = m.data;
            if (binType === "arraybuffer" && data instanceof Blob) {
              data = await data.arrayBuffer();
            } else if (binType === "blob" && (data instanceof ArrayBuffer || ArrayBuffer.isView(data))) {
              const bytes =
                data instanceof ArrayBuffer
                  ? data
                  : new Uint8Array(data.buffer, data.byteOffset, data.byteLength).slice();
              data = new Blob([bytes]);
            }
            if (wsState >= 2) return;
            fire(new MessageEvent("message", { data, origin: u.origin }));
          }).catch(() => {});
        } else if (m.ev === "drain") {

          if (typeof m.bytes === "number" && Number.isSafeInteger(m.bytes) && m.bytes >= 0)
            bufferedBytes = Math.max(0, bufferedBytes - m.bytes);
        } else if (m.ev === "error") {
          /* the bridge reports a failed open without a close, so the page
             still owes listeners an error and then a 1006 close */
          if (done) return;
          disp(new Event("error"));
          if (wsState === 0) finish(1006, false);
        } else if (m.ev === "close") {
          finish(m.code ?? 1006, m.clean === true, typeof m.reason === "string" ? m.reason : "");
        } else if ((m as { ok?: unknown }).ok === false) {
          if (done) return;
          disp(new Event("error"));
          finish(1006, false);
        }
      };
      const ctl = swc();
      if (!ctl) {
        disp(new Event("error"));
        finish(1006, false);
      } else {
        ctl.postMessage(
          {
            type: "zl:wsOpen",

            url: u.href,
            protocols: protoList,
          },
          [ch.port2],
        );
      }

      const getProto = () => proto;
      const getExt = () => "";
      const getBin = () => binType;
      const setBin = (v: string) => {
        if (v === "blob" || v === "arraybuffer") binType = v;
      };
      const getBuf = () => bufferedBytes;
      const closeFn = nativeFn(function (code?: number, reason?: string) {
        const normalized = validateWsClose(code, reason);
        if (wsState >= 2) return;
        wsState = 2;
        ch.port1.postMessage({ op: "close", code: normalized.code, reason: normalized.reason });
      }, "close", 0);
      const sendFn = nativeFn(function (data: unknown) {
        const payload = wsPayload(data);
        if (wsState === 0) throw new DOMException("State", "InvalidStateError");
        if (wsState >= 2) { bufferedBytes += payload.bytes; return; }
        ch.port1.postMessage({ op: "send", data: payload.data });
        bufferedBytes += payload.bytes;
      }, "send", 1);
      Object.defineProperties(es, {
        readyState: { get: nativeGetter("readyState", () => wsState) ?? (() => wsState) },
        url: { value: u.href },
        protocol: { get: nativeGetter("protocol", getProto) ?? getProto },

        extensions: { get: nativeGetter("extensions", getExt) ?? getExt },
        binaryType: {
          get: nativeGetter("binaryType", getBin) ?? getBin,
          set: nativeSetter("binaryType", setBin) ?? setBin,
        },
        close: {
          value: closeFn,
        },
        send: {
          value: sendFn,
        },

        bufferedAmount: { get: nativeGetter("bufferedAmount", getBuf) ?? getBuf },
      });
      return es;
    } as unknown as new (u: string, p?: string | string[]) => WebSocket;
    Object.assign(LJWS as unknown as Record<string, unknown>, { CONNECTING: 0, OPEN: 1, CLOSING: 2, CLOSED: 3, prototype: OWS.prototype });
    Object.setPrototypeOf(LJWS, OWS);
    (w as { WebSocket?: unknown }).WebSocket = markNative(LJWS, "WebSocket");
  }
}

}
