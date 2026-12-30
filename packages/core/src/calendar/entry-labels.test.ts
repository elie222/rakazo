import { expect, it } from "vitest";
import { formatEntryDetails, formatEntryTime } from "./entry-labels.js";

const workshop = {
  startsAt: new Date(2026, 11, 29, 9).toISOString(),
  endsAt: new Date(2026, 11, 31, 17).toISOString(),
  allDay: false,
};

it("wraps a list row only between the two ends", () => {
  expect(formatEntryTime(workshop, "All day", "en-US").split(" ")).toHaveLength(3);
});

it("lets details wrap between words, so large text never splits one", () => {
  expect(formatEntryDetails(workshop, "All day", "en-US").join()).not.toContain("\u00a0");
});
