import { describe, expect, it } from "vitest";
import { resolveCharset } from "../headers";

const bytes = (s: string) => new TextEncoder().encode(s);

describe("HTML charset prescan", () => {
  it("ignores a commented-out meta charset", () => {
    const head = bytes('<!doctype html><!-- <meta charset="windows-1251"> --><meta charset="utf-8">');
    expect(resolveCharset("text/html", head, true).toLowerCase()).toBe("utf-8");
  });
  it("ignores an unterminated comment and keeps a plain meta", () => {
    expect(resolveCharset("text/html", bytes('<meta charset="koi8-r"><!-- tail'), true).toLowerCase()).toBe("koi8-r");
  });
  it("still reads the http-equiv form", () => {
    const head = bytes('<meta http-equiv="Content-Type" content="text/html; charset=windows-1252">');
    expect(resolveCharset("text/html", head, true).toLowerCase()).toBe("windows-1252");
  });
});
