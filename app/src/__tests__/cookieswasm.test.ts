import { describe, expect, it } from "vitest";
import { initCookiesWasmGlue } from "../cookieswasm";

describe("cookies wasm loader fail-safe contract", () => {
  it("rejects when the wasm cannot initialize", async () => {
    await expect(initCookiesWasmGlue()).rejects.toBeTruthy();
  });
});
