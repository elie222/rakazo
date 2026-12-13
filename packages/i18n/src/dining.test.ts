import { describe, expect, it } from "vitest";
import { bookTableText, diningSlotLabel } from "./dining.js";

describe("dining times", () => {
  it("shows the time alone on the asked day and the day with it otherwise", () => {
    expect(diningSlotLabel({ date: "2026-12-18", time: "19:15" }, "2026-12-18", "en")).toBe(
      "19:15",
    );
    expect(diningSlotLabel({ date: "2026-12-19", time: "09:00" }, "2026-12-18", "en")).toBe(
      "Sat, Dec 19 09:00",
    );
  });

  it("asks the bot to book in an ordinary sentence", () => {
    const slot = { date: "2026-12-18", time: "19:15" };
    expect(bookTableText({ venue: "Lantern Room", partySize: 4, slot }, "en")).toMatch(
      /^Book Lantern Room, Fri, Dec 18 19:15, table for 4$/,
    );
  });
});
