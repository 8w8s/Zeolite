import { describe, expect, it } from "vitest";
import { isConnectClassError } from "../libcurl-transport-vendored";

// The exact text the wisp server sent when x.com's upstream sockets collapsed during a
// page load: seven requests died at once, five of them chunk GETs, and the page never got
// them back. The classifier did not recognise this family, so the one-shot retry never ran.
const XCOM_BURST =
  "TransportDeliveryError: Hyper client: hyper_util::client::legacy::Error(SendRequest, " +
  'hyper::Error(Io, Custom { kind: BrokenPipe, error: "stream closed because of a broken pipe" })) ' +
  "(client error (connection error))";

describe("connect-class classification", () => {
  it("classifies a server-reported broken pipe as a connection failure", () => {
    expect(isConnectClassError(new Error(XCOM_BURST))).toBe(true);
  });

  it("classifies a refused, reset or unresolvable upstream the same way", () => {
    for (const text of [
      "Hyper client: Connection refused (os error 111)",
      "Hyper client: Connection reset by peer (os error 104)",
      "Hyper client: dns error: failed to lookup address information: Name or service not known",
    ]) {
      expect(isConnectClassError(new Error(text))).toBe(true);
    }
  });

  it("keeps the wire-level wisp failures it always covered", () => {
    expect(isConnectClassError(new Error("Wisp WebSocket failed to connect: websocket did not open"))).toBe(true);
  });

  it("leaves an ordinary engine error alone", () => {
    expect(isConnectClassError(new Error("zeolite: undecodable legacy route"))).toBe(false);
    expect(isConnectClassError(new Error("zeolite: transport seam missing"))).toBe(false);
  });

  it("leaves a page abort alone", () => {
    const abort = new Error("The operation was aborted.");
    abort.name = "AbortError";
    expect(isConnectClassError(abort)).toBe(false);
  });
});
