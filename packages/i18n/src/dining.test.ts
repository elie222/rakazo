import { describe, expect, it } from "vitest";
import { bookTableText, diningSlotLabel } from "./dining.js";

describe("dining times", () => {
  it("keeps the restaurant's wall time even during a device DST gap", () => {
    const slot = { date: "2027-03-14", time: "02:30" };
    expect(diningSlotLabel(slot, slot.date, "en")).toBe("02:30");
    expect(bookTableText({ venue: { name: "Lantern" }, partySize: 2, slot }, "en")).toContain(
      "02:30",
    );
  });

  it("distinguishes same-name venues by address or booking page", () => {
    const input = { partySize: 2, slot: { date: "2027-03-14", time: "19:00" } };
    const name = "Lantern";
    expect(bookTableText({ ...input, venue: { name, address: "12 Main St" } }, "en")).toContain(
      "12 Main St",
    );
    expect(
      bookTableText({ ...input, venue: { name, url: "https://example.test/east" } }, "en"),
    ).toContain("https://example.test/east");
  });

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
    expect(bookTableText({ venue: { name: "Lantern Room" }, partySize: 4, slot }, "en")).toMatch(
      /^Book Lantern Room, Fri, Dec 18 19:15, table for 4$/,
    );
  });
});
