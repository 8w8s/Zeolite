import "fake-indexeddb/auto";
import { describe, expect, it } from "vitest";
import { extensions } from "../manager";
import { dispatchExtControl } from "../control";
import { mimeForPath } from "../serve";

const enc = new TextEncoder();

async function installWithIcon(): Promise<string> {
  await extensions.startup();
  const manifest = {
    manifest_version: 2,
    name: "IconExt",
    version: "1.0",
    permissions: [] as string[],
    icons: { "16": "icon16.png", "48": "icon48.png" },
  };
  const files = new Map<string, Uint8Array>([
    ["manifest.json", enc.encode(JSON.stringify(manifest))],
    ["icon16.png", enc.encode("PNG16")],
    ["icon48.png", enc.encode("PNG48-LONGER")],
  ]);
  const { id } = await extensions.installFiles(files);
  return id;
}

function mkCtx() {
  const replies: unknown[] = [];
  const pending: Promise<unknown>[] = [];
  const e = {
    source: { id: "c1", url: "https://sw.example/" },
    ports: [],
    waitUntil(p: Promise<unknown>) {
      pending.push(p);
    },
  } as unknown as ExtendableMessageEvent;
  return { e, replies, pending, reply: (v: unknown) => replies.push(v) };
}

describe("zl:extIcon control message", () => {
  it("returns base64 of the largest icon with its mime", async () => {
    const id = await installWithIcon();
    const { e, replies, pending, reply } = mkCtx();
    await dispatchExtControl({ type: "zl:extIcon", extId: id } as never, { e, reply });
    await Promise.all(pending.splice(0));
    const rep = replies.pop() as { ok: boolean; b64?: string; mime?: string };
    expect(rep.ok).toBe(true);
    expect(rep.mime).toBe("image/png");
    expect(atob(rep.b64 ?? "")).toBe("PNG48-LONGER");
  });

  it("rejects unknown extensions and icon-less packages", async () => {
    const { e, replies, pending, reply } = mkCtx();
    await dispatchExtControl({ type: "zl:extIcon", extId: "f".repeat(32) } as never, { e, reply });
    await Promise.all(pending.splice(0));
    expect((replies.pop() as { ok: boolean }).ok).toBe(false);

    await extensions.startup();
    const files = new Map<string, Uint8Array>([
      [
        "manifest.json",
        enc.encode(
          JSON.stringify({ manifest_version: 2, name: "NoIcon", version: "1.0", permissions: [] }),
        ),
      ],
    ]);
    const { id } = await extensions.installFiles(files);
    await dispatchExtControl({ type: "zl:extIcon", extId: id } as never, { e, reply });
    await Promise.all(pending.splice(0));
    const rep = replies.pop() as { ok: boolean; error?: string };
    expect(rep.ok).toBe(false);
    expect(rep.error).toBe("no icon");
  });

  it("mimeForPath maps common asset extensions", () => {
    expect(mimeForPath("/a/b/ICON.PNG")).toBe("image/png");
    expect(mimeForPath("/x.svg")).toBe("image/svg+xml");
    expect(mimeForPath("/x.bin")).toBe("application/octet-stream");
  });
});
