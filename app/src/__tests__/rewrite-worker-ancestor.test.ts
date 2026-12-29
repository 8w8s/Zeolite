import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const ENGINE = "https://engine.example";
const SITE = "https://site.example";

const workerState = vi.hoisted(() => ({
  ancestor: [] as boolean[],
  meta: [] as Array<string | null>,
  posted: [] as Array<Record<string, unknown>>,
}));

vi.mock("../rewriter_wasm/rewriter_wasm.js", () => ({
  default: async () => {},
  setImportMetaDest(dest: string | null) {
    workerState.meta.push(dest);
  },
  JsRewriter: class {
    private ancestor = false;
    set_location_policy(_mode: string, _cap: number): void {}
    set_frame_globals(_on: boolean): void {}
    set_ancestor_strings(on: boolean): void {
      this.ancestor = on;
      workerState.ancestor.push(on);
    }
    rewrite_script(source: string): string {
      return this.ancestor ? '__zlAncStr("topTitle")' : source;
    }
    take_location_events(): string {
      return "";
    }
    free(): void {}
  },
}));

vi.mock("../engine-precache", () => ({
  fetchWithPrecache: async () => new Response(null),
}));

type SelfStub = {
  location: { href: string };
  postMessage: (message: unknown) => void;
  onmessage?: (event: { data: unknown }) => void;
};

const selfStub: SelfStub = {
  location: { href: ENGINE + "/rewrite-worker.js" },
  postMessage: (message: unknown) => {
    if (message && typeof message === "object") {
      workerState.posted.push(message as Record<string, unknown>);
    }
  },
};

async function flush(): Promise<void> {
  for (let i = 0; i < 20; i++) await Promise.resolve();
}

function job(id: number, ancestorStrings?: boolean): Record<string, unknown> {
  return {
    id,
    js: "top.document.title",
    origin: ENGINE,
    base: "https://cdn.example/ancestor.js",
    prefix: "/j/",
    scheme: "b64u",
    flags: {
      locationMode: "hybrid",
      locationMaxBytes: 65536,
      frameGlobals: true,
      ...(ancestorStrings === undefined ? {} : { ancestorStrings }),
      originPinningSkip: false,
      literalUnescape: false,
      evalRewrite: false,
      literalSplitOff: false,
      antiframeComputed: false,
      metaDest: SITE,
    },
  };
}

async function send(data: Record<string, unknown>): Promise<Record<string, unknown>> {
  if (!selfStub.onmessage) throw new Error("worker handler missing");
  selfStub.onmessage({ data });
  await flush();
  const result = workerState.posted.find((message) => message.id === data.id);
  if (!result) throw new Error("worker result missing");
  return result;
}

describe("rewrite worker ancestor mode", () => {
  beforeEach(async () => {
    vi.resetModules();
    workerState.ancestor = [];
    workerState.meta = [];
    workerState.posted = [];
    selfStub.onmessage = undefined;
    vi.stubGlobal("self", selfStub);
    await import("../rewrite-worker");
    await flush();
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("arms the ancestor setter for an approved job", async () => {
    const result = await send(job(1, true));
    expect(workerState.ancestor).toEqual([true]);
    expect(result).toMatchObject({ id: 1, out: '__zlAncStr("topTitle")' });
    expect(workerState.meta).toEqual([SITE, null]);
  });

  it("leaves the ancestor setter absent for an ordinary job", async () => {
    const result = await send(job(2));
    expect(workerState.ancestor).toEqual([]);
    expect(result).toMatchObject({ id: 2, unchanged: true });
    expect(workerState.meta).toEqual([SITE, null]);
  });
});
