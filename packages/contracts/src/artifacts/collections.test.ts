import { expect, it } from "vitest";
import type { CollectionField, CollectionFieldDraft, CollectionView } from "./collections.js";
import {
  collectionFieldDrafts,
  collectionFieldsFromDrafts,
  collectionFieldsProblem,
  collectionOptionsFromLines,
  collectionViewsForFields,
  moveCollectionFieldDraft,
  newCollectionFieldId,
} from "./collections.js";

it("names a new field after its label without reusing an id", () => {
  expect(newCollectionFieldId("First name", ["title"])).toBe("first_name");
  expect(newCollectionFieldId("Email", ["email", "email_2"])).toBe("email_3");
  expect(newCollectionFieldId("電話", ["field"])).toBe("field_2");
  expect(newCollectionFieldId("__Lead -- score__", [])).toBe("lead_score");
  // Long runs of separators stay fast and never leave a trailing underscore.
  const long = newCollectionFieldId(`${"a".repeat(75)} b${"_".repeat(50_000)}`, []);
  expect(long).toBe("a".repeat(75));
});

it("keeps option ids through renames, removals and new lines", () => {
  const previous = [
    { id: "open", label: "Open", color: "blue" },
    { id: "in_progress", label: "In progress" },
    { id: "done", label: "Done" },
  ];
  expect(collectionOptionsFromLines("Open\nDoing\nDone\nLost\n\nlost", previous)).toEqual([
    { id: "open", label: "Open", color: "blue" },
    { id: "in_progress", label: "Doing" },
    { id: "done", label: "Done" },
    { id: "lost", label: "Lost" },
  ]);
  expect(collectionOptionsFromLines("Open\nDone", previous)).toEqual([
    { id: "open", label: "Open", color: "blue" },
    { id: "done", label: "Done" },
  ]);
  expect(collectionOptionsFromLines("Open\nNew\nIn progress", previous).map((o) => o.id)).toEqual([
    "open",
    "new",
    "in_progress",
  ]);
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
  expect(collectionFieldsProblem([title, notes])).toBeNull();
  expect(collectionFieldsProblem([])).toBe("empty");
  expect(collectionFieldsProblem([title, { ...notes, name: " " }])).toBe("unnamed");
  expect(collectionFieldsProblem([title, { ...notes, name: "title" }])).toBe("duplicateName");
  // A list a bot made may have no primary field; that is no reason to block an edit.
  expect(collectionFieldsProblem([notes])).toBeNull();
});

it("turns edited drafts back into fields, keeping existing ids", () => {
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
  ];
  const [title, status] = collectionFieldDrafts(original);
  if (!title || !status) throw new Error("expected two drafts");
  expect(status.options).toBe("Open\nDone");
  const edited: CollectionFieldDraft[] = [
    title,
    { ...status, field: { ...status.field, name: " Stage " }, options: "Lead\nDone\nLost" },
    // A new field named like a removed one still gets an id no field of this list had.
    { key: "new:1", field: { id: "", name: "Title", type: "text" }, options: "", added: true },
  ];
  expect(collectionFieldsFromDrafts(edited, original)).toEqual([
    original[0],
    {
      id: "status",
      name: "Stage",
      type: "select",
      options: [
        { id: "open", label: "Lead", color: "blue" },
        { id: "done", label: "Done" },
        { id: "lost", label: "Lost" },
      ],
    },
    { id: "title_2", name: "Title", type: "text" },
  ]);
});

it("moves a draft one place and ignores moves past either end", () => {
  expect(moveCollectionFieldDraft(["a", "b", "c"], 1, -1)).toEqual(["b", "a", "c"]);
  expect(moveCollectionFieldDraft(["a", "b", "c"], 1, 1)).toEqual(["a", "c", "b"]);
  expect(moveCollectionFieldDraft(["a", "b", "c"], 0, -1)).toEqual(["a", "b", "c"]);
  expect(moveCollectionFieldDraft(["a", "b", "c"], 2, 1)).toEqual(["a", "b", "c"]);
});
