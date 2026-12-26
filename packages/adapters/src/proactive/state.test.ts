import { expect, it } from "vitest";
import { excerpt, suggestions } from "./review.js";
import { conflicts } from "./state.js";

const hour = 3600000;
const early = { id: "planning", version: "1", title: "Planning", start: -hour, end: hour };
const late = { id: "review", version: "1", title: "Review", start: hour / 2, end: 2 * hour };

it("baselines existing conflicts, keeps only future overlaps and ignores cosmetic revisions", () => {
  const baseline = conflicts("cal", null, [late, early], 0);
  expect(baseline.items).toEqual([]);
  const cosmetic = conflicts(
    "cal",
    baseline,
    [early, { ...late, title: "Review 2", version: "2" }],
    0,
  );
  expect(cosmetic.items).toEqual([]);
  const moved = { ...late, start: hour / 3 };
  const fresh = conflicts("cal", cosmetic, [moved, early], 0);
  expect(fresh.items).toMatchObject([
    { title: "Planning", details: "Review", expiresAt: hour / 3, overlapEnd: hour },
  ]);
  expect(conflicts("cal", fresh, [early, moved], 1).items).toEqual(fresh.items);
  expect(conflicts("cal", fresh, [early, moved], hour / 3).items).toEqual([]);
  const dismissed = { ...fresh, items: [] };
  expect(conflicts("cal", dismissed, [moved, early], 0).items).toEqual([]);
  expect(conflicts("cal", fresh, [early, { ...moved, start: hour }], 0).items).toEqual([]);
  const boundary = { ...moved, start: 48 * hour, end: 49 * hour };
  expect(conflicts("cal", fresh, [{ ...early, end: 49 * hour }, boundary], 0).items).toEqual([]);
  expect(conflicts("cal", fresh, [{ ...early, end: 49 * hour }, boundary], 1).items).toHaveLength(
    1,
  );
});

it("keeps literal evidence for the right message and rejects unsafe or fabricated drafts", () => {
  const text = excerpt("Pode confirmar a quantidade? https://example.invalid/x\n> secret history");
  expect(text).toBe("Pode confirmar a quantidade?");
  const batch = [
    { thread: "one", id: "m1", text, received: 1 },
    { thread: "two", id: "m2", text: "Please confirm by noon", received: 1 },
  ];
  const decision = {
    index: 0,
    quote: text,
    reason: "Quantidade pendente",
    draft: "Vou confirmar a quantidade.",
  };
  const parse = (change: object) =>
    suggestions(JSON.stringify([{ ...decision, ...change }]), batch, "inbox", 10);
  expect(parse({})).toMatchObject([{ details: text, draft: decision.draft, thread: "one" }]);
  expect(parse({ index: 1 })).toEqual([]);
  const draft = "I can confirm the $1500 budget by December 28, 2026.";
  expect(parse({ draft, reason: "Confirm cross-functional-alignment" })).toMatchObject([{ draft }]);
  expect(parse({ send: true })).toEqual([]);
  expect(suggestions("invalid", batch, "inbox", 10)).toEqual([]);
  expect(suggestions(JSON.stringify([decision]), batch, "inbox", 49 * hour)).toEqual([]);
});
