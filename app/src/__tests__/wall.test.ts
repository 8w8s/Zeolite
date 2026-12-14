import { describe, expect, it } from "vitest";
import { wallFromPlayer, wallFromText, wallNote, wallSuppressesReload } from "../wall";

/* The exact refusal shape a walled /youtubei/v1/player answers with: no
   videoDetails, no streamingData, just the playability status and its screen. */
const REFUSAL = {
  responseContext: { serviceTrackingParams: [] },
  playabilityStatus: {
    status: "LOGIN_REQUIRED",
    reason: "Sign in to confirm you're not a bot",
    errorScreen: {
      playerErrorMessageRenderer: {
        subreason: { runs: [{ text: "This helps protect our community." }] },
      },
    },
  },
  trackingParams: "x",
};

describe("the player wall (#876)", () => {
  it("reads the refusal off the player response", () => {
    expect(wallFromPlayer(REFUSAL)).toEqual({
      kind: "player-bot",
      status: "LOGIN_REQUIRED",
      reason: "Sign in to confirm you're not a bot",
    });
  });

  it("keeps a sign-in the bot wording never mentions separate", () => {
    const age = { playabilityStatus: { status: "LOGIN_REQUIRED", reason: "This video is age-restricted" } };
    expect(wallFromPlayer(age)).toMatchObject({ kind: "player-gated" });
  });

  it("leaves a healthy page alone, because a wrong wall silences a rail a reload could fix", () => {
    expect(wallFromPlayer({ playabilityStatus: { status: "OK" } })).toBeNull();
    expect(wallFromPlayer({ playabilityStatus: { status: "ERROR", reason: "An error occurred" } })).toBeNull();
    expect(wallFromPlayer({})).toBeNull();
    expect(wallFromPlayer(null)).toBeNull();
    expect(wallFromPlayer(7)).toBeNull();
    expect(wallFromPlayer({ playabilityStatus: "LOGIN_REQUIRED" })).toBeNull();
  });

  it("reads a subreason that arrives as a plain string", () => {
    const wall = wallFromPlayer({
      playabilityStatus: {
        status: "LOGIN_REQUIRED",
        errorScreen: { playerErrorMessageRenderer: { subreason: "Sign in to confirm you are not a bot" } },
      },
    });
    expect(wall).toMatchObject({ kind: "player-bot" });
  });

  it("reads the wording off the error screen a soft nav leaves behind", () => {
    const screen = "Sign in to confirm you're not a bot\nThis helps protect our community.";
    expect(wallFromText(screen)).toMatchObject({ kind: "player-bot" });
    expect(wallFromText("Something went wrong")).toBeNull();
    expect(wallFromText("")).toBeNull();
    expect(wallFromText(undefined)).toBeNull();
    expect(wallFromText("not a bot " + "x".repeat(5_000))).toBeNull();
  });

  it("says what happened and stands the reload down", () => {
    const wall = wallFromPlayer(REFUSAL)!;
    expect(wallNote(wall)).toContain("not a bot");
    expect(wallSuppressesReload(wall)).toBe(true);
    expect(wallSuppressesReload(null)).toBe(false);
  });
});

