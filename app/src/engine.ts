import { encodeDest, setScheme } from "./codec";
import type { TurnRelayConfig } from "./config";

export function swScriptUrl(pageSearch: string): string {
  const raw = new URLSearchParams(pageSearch).get("ttfb");
  if (raw === null || !/^\d+$/.test(raw)) return "/sw.js";
  return "/sw.js?ttfb=" + raw;
}

interface EngineConfig {
  wispUrl?: string;

  pathScheme?: "b64u";
  pathPrefix?: string;

  profile?: string;

  httpsUpgrade?: boolean;

  spoolUploads?: boolean;

  turnRelay?: TurnRelayConfig | null;
}

export class ZeoliteEngine {
  private config: Required<Pick<EngineConfig, "pathScheme" | "pathPrefix" | "profile">> & EngineConfig = {
    pathScheme: "b64u",
    pathPrefix: "/j/",
    profile: "default",
  };

  async init(config: EngineConfig = {}): Promise<boolean> {
    this.config = { ...this.config, ...config };

    setScheme(this.config.pathPrefix);

    const reg = navigator.serviceWorker.register(swScriptUrl(typeof location === "undefined" ? "" : location.search), { scope: "/", type: "module", updateViaCache: "none" });
    if (!navigator.serviceWorker.controller) {
      await reg;
      await navigator.serviceWorker.ready;
    } else {
      void reg.then((r) => r?.update?.().catch(() => {})).catch(() => {});
    }

    let tries = 0;
    while (!navigator.serviceWorker.controller && tries++ < 50) {
      await new Promise((r) => setTimeout(r, 100));
    }
    if (!navigator.serviceWorker.controller) {

      // fail visibly - init() reports the missing control honestly.
      return false;
    }

    const ack = await this.post({
      type: "zl:config",
      prefix: this.config.pathPrefix,
      httpsUpgrade: this.config.httpsUpgrade,

      ...(this.config.spoolUploads === undefined ? {} : { spoolUploads: this.config.spoolUploads }),
      ...(this.config.turnRelay === undefined ? {} : { turnRelay: this.config.turnRelay }),
    });
    return ack.ok === true;
  }

  navigate(target: string): string {
    return encodeDest(target);
  }

  async navigateOpaque(target: string): Promise<string> {
    const r = (await this.post({ type: "zl:mint", dest: target })) as {
      ok: boolean;
      route?: string;
      codec?: "keyed" | "legacy";
      error?: string;
    };
    if (!r.ok || typeof r.route !== "string") {
      throw new Error("zl:mint refused: " + (r.error ?? "no reply"));
    }
    return r.route;
  }

  async setSiteRoute(site: string, enabled: boolean): Promise<void> {

    const ack = await this.post({ type: "zl:siteRoute", site, enabled });
    if (!ack.ok) {
      throw new Error("engine rejected zl:siteRoute: " + (ack.error ?? "not acknowledged"));
    }

    const key = "zl:disabled-sites";
    try {
      const raw = JSON.parse(localStorage.getItem(key) ?? "[]");
      const cur = new Set<string>(Array.isArray(raw) ? raw.filter((x): x is string => typeof x === "string") : []);
      if (enabled) cur.delete(site);
      else cur.add(site);
      localStorage.setItem(key, JSON.stringify([...cur]));
    } catch {
    }
  }

  async teardown(): Promise<void> {
    const ctl = navigator.serviceWorker.controller;
    if (ctl) {
      await new Promise<void>((resolve) => {
        const ch = new MessageChannel();
        const done = () => { clearTimeout(t); ch.port1.onmessage = null; ch.port1.close(); resolve(); };
        const t = setTimeout(done, 3000);
        ch.port1.onmessage = done;
        ctl.postMessage({ type: "zl:teardown" }, [ch.port2]);
      });
    }
    try {
      localStorage.removeItem("zl:origins");
      localStorage.removeItem("zl:disabled-sites");
    } catch {
    }
  }

  private post(msg: unknown): Promise<{ ok: boolean; error?: string }> {
    const ctl = navigator.serviceWorker.controller;
    if (!ctl) return Promise.resolve({ ok: false, error: "no controller" });
    return new Promise((resolve) => {
      const ch = new MessageChannel();

      let settled = false;
      let timer: ReturnType<typeof setTimeout> | undefined;
      const settle = (v: { ok: boolean; error?: string }) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        ch.port1.close();
        resolve(v);
      };
      ch.port1.onmessage = (e) => settle(e.data as { ok: boolean; error?: string });
      ctl.postMessage(msg, [ch.port2]);
      timer = setTimeout(() => settle({ ok: false, error: "timeout" }), 5000);
    });
  }
}

export type { ZeoliteEngine as default };
