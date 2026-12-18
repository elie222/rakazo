import { expect, it } from "vitest";
import { inboxFilterPicker, inboxView, unifiedInboxGroups } from "./inbox.js";

it("distinguishes identically named organizations and filters all their Spaces by membership", () => {
  const home = { id: "home", name: "Studio" };
  const work = { id: "work", name: "Studio" };
  const spaces = [
    { id: "one", name: "Studio", inboxOrganization: home },
    { id: "two", name: "Studio", inboxOrganization: work },
    { id: "three", name: "Projects", inboxOrganization: work },
    { id: "four", name: "Shared" },
  ];
  const all = inboxView(spaces, null);
  expect(all.labels.get("one")).not.toEqual(all.labels.get("two"));
  expect(all.labels.get("three")).toContain("Projects");
  expect(all.labels.get("four")).toBe("Shared");
  const collision = inboxView(
    [
      ...spaces,
      { id: "five", name: "Extra", inboxOrganization: { id: "extra", name: "Studio (1)" } },
    ],
    null,
  );
  expect(new Set(collision.options.map(({ label }) => label)).size).toBe(3);
  const filtered = inboxView(spaces, work.id);
  expect(filtered.spaces.map((space) => space.id)).toEqual(["two", "three"]);
  expect(filtered.labels.size).toBe(0);
  const remaining = [spaces[1]!, spaces[3]!];
  const single = inboxView(remaining, work.id);
  expect(single.selected).toBeUndefined();
  expect(single.spaces).toEqual(remaining);
  expect(inboxView([spaces[0]!], work.id).spaces).toEqual([spaces[0]]);
});

it("keeps guest pins separate and orders ordinary chats across Spaces", () => {
  const older = { pinned: false, updatedAt: "2026-01-01" };
  const newer = { pinned: false, updatedAt: "2026-01-02" };
  const pin = { ...older, pinned: true };
  const guest = { hasGuests: true, rows: [pin, newer], keepEmpty: false };
  const groups = unifiedInboxGroups(
    [{ rows: [older, pin], keepEmpty: false }, guest, { rows: [newer], keepEmpty: false }],
    (section) => section,
    (row) => row,
  );
  expect(groups).toEqual({ pinned: [pin], recent: [newer, older], separate: [guest] });
});

it("distinguishes the reset action from an organization whose ID is all", () => {
  const spaces = ["all", "other"].map((id) => ({
    id,
    name: id,
    inboxOrganization: { id, name: id },
  }));
  const selected = inboxFilterPicker(inboxView(spaces, "all"), "Everything");
  const reset = inboxFilterPicker(inboxView(spaces, null), "Everything");
  expect(selected.organizationId(selected.current.value)).toBe("all");
  expect(selected.organizationId(reset.current.value)).toBeNull();
  expect(reset.current.label).toBe("Everything");
});
