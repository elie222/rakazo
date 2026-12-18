import { FIRST_BOT_SPAWN_KEY } from "@rakazo/contracts";
import { describe, expect, it } from "vitest";
import { firstBotEarlyTurn, firstRoutineOfferOpen } from "./first-routine-offer.js";

const now = new Date("2026-12-18T12:00:00Z");
const turn = {
  bot: { id: "bot-1", spawnKey: FIRST_BOT_SPAWN_KEY, createdAt: new Date("2026-12-17T12:00:00Z") },
  userId: "user-1",
  trigger: "user",
  ownerStartedRun: true,
};

function deps(variant: string, routine: { id: string } | null = null) {
  return {
    prisma: { routine: { findFirst: async () => routine } } as never,
    experiments: { variant: () => variant } as never,
    now: () => now,
  };
}

describe("firstRoutineOfferOpen", () => {
  it("offers only on the first bot's own turns in the offer variant until it has a routine", async () => {
    expect(await firstRoutineOfferOpen(deps("offer"), turn)).toBe(true);
    expect(await firstRoutineOfferOpen(deps("control"), turn)).toBe(false);
    // Routines made in the same window count alike in both arms.
    expect(await firstBotEarlyTurn(deps("control"), turn)).toBe(true);
    expect(await firstRoutineOfferOpen(deps("offer", { id: "routine-1" }), turn)).toBe(false);
    for (const other of [
      { ...turn, bot: { ...turn.bot, spawnKey: null } },
      { ...turn, trigger: "routine" },
      { ...turn, ownerStartedRun: false },
      { ...turn, bot: { ...turn.bot, createdAt: new Date("2026-12-14T12:00:00Z") } },
    ]) {
      expect(await firstRoutineOfferOpen(deps("offer"), other)).toBe(false);
    }
  });
});
