import { expect, it } from "vitest";
import type { CollectionField, CollectionFieldDraft, CollectionView } from "./collections.js";
import {
  COLLECTION_FIELDS_MAX,
  collectionFieldDrafts,
  collectionFieldsFromDrafts,
  collectionFieldsProblem,
  collectionRetiredOptionIds,
  collectionViewsForFields,
  moveCollectionFieldDraft,
  newCollectionId,
} from "./collections.js";

const suffixes = (...values: string[]) => {
  let at = 0;
  return () => values[at++] ?? `s${at}`;
};

it("names a new id after its label, with a suffix no taken id has", () => {
  expect(newCollectionId("First name", [], "field", suffixes("ab12"))).toBe("first_name_ab12");
  expect(newCollectionId("Email", ["email_aaaa"], "field", suffixes("aaaa", "bbbb"))).toBe(
    "email_bbbb",
  );
  expect(newCollectionId("電話", [], "field", suffixes("c3d4"))).toBe("field_c3d4");
  expect(newCollectionId("__Lead -- score__", [], "field", suffixes("x"))).toBe("lead_score_x");
  // A name like a built-in property still gets a suffix, so a record's plain object never
  // reports an inherited value for it.
  expect(newCollectionId("constructor", [], "field")).toMatch(/^constructor_[a-z0-9]{4}$/);
  // Long runs of separators stay fast and never leave a trailing underscore.
  const long = newCollectionId(`${"a".repeat(70)} b${"_".repeat(50_000)}`, [], "field", () => "s");
  expect(long).toMatch(/^a+_s$/);
  expect(long.length).toBeLessThanOrEqual(80);
});

it("drops view references to fields that are gone", () => {
  const fields: CollectionField[] = [{ id: "title", name: "Title", type: "text", primary: true }];
  const views: CollectionView[] = [
    {
      id: "board",
      name: "Board",
      type: "board",
      groupByFieldId: "status",
      sortByFieldId: "title",
      sortDirection: "desc",
      visibleFieldIds: ["title", "status"],
    },
    { id: "table", name: "Table", type: "table", sortByFieldId: "status", sortDirection: "asc" },
  ];
  expect(collectionViewsForFields(views, fields)).toEqual([
    {
      id: "board",
      name: "Board",
      type: "board",
      sortByFieldId: "title",
      sortDirection: "desc",
      visibleFieldIds: ["title"],
    },
    { id: "table", name: "Table", type: "table" },
  ]);
});

it("explains why a field list cannot be saved", () => {
  const title: CollectionField = { id: "title", name: "Title", type: "text", primary: true };
  const notes: CollectionField = { id: "notes", name: "Notes", type: "text" };
  const stage: CollectionField = {
    id: "stage",
    name: "Stage",
    type: "select",
    options: [{ id: "lead", label: "Lead" }],
  };
  expect(collectionFieldsProblem([title, notes, stage])).toBeNull();
  expect(collectionFieldsProblem([])).toBe("empty");
  expect(collectionFieldsProblem([title, { ...notes, name: " " }])).toBe("unnamed");
  expect(collectionFieldsProblem([title, { ...notes, name: "title" }])).toBe("duplicateName");
  const withChoices = (labels: string[]) => ({
    ...stage,
    options: labels.map((label, i) => ({ id: `o${i}`, label })),
  });
  expect(collectionFieldsProblem([withChoices(["Lead", " "])])).toBe("unnamedChoice");
  expect(collectionFieldsProblem([withChoices(["Lead", "lead "])])).toBe("duplicateChoice");
  expect(
    collectionFieldsProblem([withChoices(Array.from({ length: 51 }, (_, i) => `c${i}`))]),
  ).toBe("tooManyChoices");
  const many = Array.from({ length: COLLECTION_FIELDS_MAX + 1 }, (_, i) => ({
    ...notes,
    id: `f${i}`,
    name: `F${i}`,
  }));
  expect(collectionFieldsProblem(many)).toBe("tooMany");
  // A list a bot made may have no primary field; that is no reason to block an edit.
  expect(collectionFieldsProblem([notes])).toBeNull();
});

it("keeps ids of fields and choices that stay, and gives new ones fresh ids", () => {
  const original: CollectionField[] = [
    { id: "title", name: "Title", type: "text", primary: true },
    {
      id: "status",
      name: "Status",
      type: "select",
      options: [
        { id: "open", label: "Open", color: "blue" },
        { id: "done", label: "Done" },
      ],
    },
    { id: "email", name: "Email", type: "email" },
  ];
  const [title, status] = collectionFieldDrafts(original);
  if (!title || !status) throw new Error("expected drafts");
  const [open] = status.options;
  if (!open) throw new Error("expected a choice");
  const edited: CollectionFieldDraft[] = [
    title,
    {
      ...status,
      field: { ...status.field, name: " Stage " },
      // "Open" renamed, "Done" removed, and a new "Done" added: the new one must not take over
      // the records that chose the old one.
      options: [
        { ...open, label: "Lead " },
        { key: "new:1", label: "Done" },
      ],
    },
    // A new field named like the removed Email field must not pick up its retained values.
    { key: "new:2", field: { id: "", name: "Email", type: "text" }, options: [], added: true },
  ];
  expect(collectionFieldsFromDrafts(edited, original, suffixes("k7p2", "m4q9"))).toEqual([
    original[0],
    {
      id: "status",
      name: "Stage",
      type: "select",
      options: [
        { id: "open", label: "Lead", color: "blue" },
        { id: "done_k7p2", label: "Done" },
      ],
    },
    { id: "email_m4q9", name: "Email", type: "text" },
  ]);
});

it("keys drafts apart from the ids they hold", () => {
  const drafts = collectionFieldDrafts([
    { id: "new:1", name: "Odd", type: "select", options: [{ id: "new:1", label: "Odd" }] },
  ]);
  expect(drafts[0]?.key).toBe("field:new:1");
  expect(drafts[0]?.options[0]?.key).toBe("option:new:1");
});

it("moves an item one place and ignores moves past either end", () => {
  expect(moveCollectionFieldDraft(["a", "b", "c"], 1, -1)).toEqual(["b", "a", "c"]);
  expect(moveCollectionFieldDraft(["a", "b", "c"], 1, 1)).toEqual(["a", "c", "b"]);
  expect(moveCollectionFieldDraft(["a", "b", "c"], 0, -1)).toEqual(["a", "b", "c"]);
  expect(moveCollectionFieldDraft(["a", "b", "c"], 2, 1)).toEqual(["a", "b", "c"]);
});

it("finds choices a record holds that the field no longer offers", () => {
  const field: CollectionField = {
    id: "tags",
    name: "Tags",
    type: "multi_select",
    options: [{ id: "vip", label: "VIP" }],
  };
  expect(collectionRetiredOptionIds(field, ["vip", "old"])).toEqual(["old"]);
  expect(collectionRetiredOptionIds({ ...field, type: "select" }, "gone")).toEqual(["gone"]);
  expect(collectionRetiredOptionIds(field, undefined)).toEqual([]);
});
