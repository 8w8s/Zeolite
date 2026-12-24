import "fake-indexeddb/auto";
import { expect, it } from "vitest";
import { locationTargetingEnabled } from "../swstate";

it("automatic location targeting defaults on", () => {
  expect(locationTargetingEnabled()).toBe(true);
});
