import { describe, expect, it } from "vitest";
import transportSource from "../transport.ts?raw";
import wsRelaySource from "../ws-relay.ts?raw";
import wsBootstrapSource from "../bootstrap/ws.ts?raw";
import transformSource from "../transform.ts?raw";

describe("client, transport, and transform audit fixes", () => {
  it("passes profile to configureTransportNegotiation in setTransport", () => {
    expect(transportSource).toContain("configureTransportNegotiation(profile)");
  });

  it("passes clean flag on ws-relay close and avoids closing open ws on error", () => {
    expect(wsRelaySource).toContain('c.onclose(code, msg.reason ?? "", msg.clean ?? code === 1000)');
    expect(wsBootstrapSource).toContain("if (wsState === 0) finish(1006, false);");
    expect(wsBootstrapSource).toContain("if (wsState >= 2) return;");
  });

  it("guards mapScan?.feed(rest) inside the non-empty rest branch", () => {
    expect(transformSource).toContain("if (rest) { sriScan?.feed(rest); mapScan?.feed(rest); }");
  });
});
