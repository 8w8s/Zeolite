import { afterEach, describe, expect, it } from "vitest";
import requestSource from "../request.ts?raw";
import { clearHints, hintFromBody, registerHints } from "../wisp-hints";

const sent: Uint8Array[] = [];
const bytes = (text: string) => new TextEncoder().encode(text);

function arm(extensions: number[] = [0x49]): void {
  registerHints({ send: (frame: Uint8Array) => sent.push(frame) }, extensions);
}

afterEach(() => {
  clearHints();
  sent.length = 0;
});

describe("hints for a document", () => {
  it("scans a buffered body and names both hosts", () => {
    arm();
    const count = hintFromBody(
      { over: false, bytes: bytes('<img src="https://cdn.example/a.png"><script src="/x.js"></script>') },
      "https://site.example/page",
    );
    expect(count).toBe(2);
    expect(sent.length).toBe(1);
    expect(sent[0][0]).toBe(0x0e);
    expect(sent[0][5]).toBe(2);
  });

  it("scans the head parts of an over-cap body", () => {
    arm();
    const count = hintFromBody(
      {
        over: true,
        head: [bytes('<img src="https://one.example/a.png">'), bytes('<img src="https://two.example/b.png">')],
        rest: new ReadableStream<Uint8Array>(),
      },
      "https://site.example/page",
    );
    expect(count).toBe(2);
  });

  it("stays silent when the relay did not advertise 0x49", () => {
    arm([0x48]);
    expect(hintFromBody({ over: false, bytes: bytes('<img src="https://cdn.example/a.png">') }, "https://site.example/")).toBe(0);
    expect(sent.length).toBe(0);
  });

  it("is reached by documents that declare a content type", () => {
    const callAt = requestSource.indexOf("hintFromBody(bbD");
    const labeledAt = requestSource.indexOf('if (respCt !== "")');
    expect(callAt).toBeGreaterThan(-1);
    expect(labeledAt).toBeGreaterThan(-1);
    expect(callAt).toBeLessThan(labeledAt);
    expect(requestSource).not.toContain("hintFromDocument(sniffHead");
  });
});
