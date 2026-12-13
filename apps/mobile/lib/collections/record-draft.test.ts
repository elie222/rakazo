import type { CollectionField } from "@rakazo/contracts";
import { describe, expect, it } from "vitest";
import {
  buildRecordSubmitValues,
  createRecordDraft,
  isRecordDraftValid,
  recordFormSections,
  toggleMultiSelectOption,
  updateRecordDraft,
} from "./record-draft";

const fields: CollectionField[] = [
  { id: "title", name: "Title", type: "text", primary: true, required: true },
  { id: "amount", name: "Amount", type: "number" },
  { id: "due", name: "Due", type: "date", required: true },
  {
    id: "tags",
    name: "Tags",
    type: "multi_select",
    options: [
      { id: "vip,gold", label: "VIP" },
      { id: "enterprise", label: "Enterprise" },
    ],
  },
];

describe("record draft", () => {
  it("submits only modified fields when editing an existing record", () => {
    const initial = createRecordDraft(fields, {
      title: "Acme",
      amount: 100,
      due: "2026-06-01T00:00:00.000Z",
    });
    const edited = updateRecordDraft(initial, "title", "Acme Corp");
    expect(buildRecordSubmitValues(fields, edited, true)).toEqual({ title: "Acme Corp" });
  });

  it("keeps intermediate decimal text editable and parses numeric values on submit", () => {
    let draft = createRecordDraft(fields, { title: "Deal", due: "2026-06-01" });
    draft = updateRecordDraft(draft, "amount", "1.");
    expect(draft.values.amount).toBe("1.");
    expect(isRecordDraftValid(fields, draft)).toBe(true);
    draft = updateRecordDraft(draft, "amount", "1.25");
    expect(buildRecordSubmitValues(fields, draft, true)).toEqual({ amount: 1.25 });

    const invalid = updateRecordDraft(draft, "amount", "1.2.3");
    expect(isRecordDraftValid(fields, invalid)).toBe(false);
  });

  it("requires an explicit date value instead of passing an unset fallback", () => {
    const draft = updateRecordDraft(createRecordDraft(fields), "title", "Lead");
    expect(isRecordDraftValid(fields, draft)).toBe(false);

    const withDate = updateRecordDraft(draft, "due", "2026-06-01");
    expect(isRecordDraftValid(fields, withDate)).toBe(true);
    expect(buildRecordSubmitValues(fields, withDate, false)).toEqual({
      title: "Lead",
      due: "2026-06-01",
    });
  });

  it("toggles multi-select option IDs without splitting IDs that contain commas", () => {
    const added = toggleMultiSelectOption([], "vip,gold");
    expect(added).toEqual(["vip,gold"]);
    const both = toggleMultiSelectOption(added, "enterprise");
    expect(both).toEqual(["vip,gold", "enterprise"]);
    expect(toggleMultiSelectOption(both, "vip,gold")).toEqual(["enterprise"]);
  });

  it("clears numbers to null, preserves free-form commas while typing, and rejects impossible dates or prototype keys", () => {
    const customFields: CollectionField[] = [
      { id: "toString", name: "Label", type: "text", required: true },
      { id: "amount", name: "Amount", type: "number" },
      { id: "due", name: "Due", type: "date" },
      { id: "labels", name: "Labels", type: "multi_select" },
    ];
    let draft = createRecordDraft(customFields, { amount: 42, labels: ["one"] });
    expect(isRecordDraftValid(customFields, draft)).toBe(false);

    draft = updateRecordDraft(draft, "toString", "ok");
    draft = updateRecordDraft(draft, "due", "2026-02-31");
    expect(isRecordDraftValid(customFields, draft)).toBe(false);

    draft = updateRecordDraft(draft, "due", "2026-02-28");
    draft = updateRecordDraft(draft, "amount", "");
    draft = updateRecordDraft(draft, "labels", "one, ");
    expect(draft.values.labels).toBe("one, ");
    expect(isRecordDraftValid(customFields, draft)).toBe(true);
    expect(buildRecordSubmitValues(customFields, draft, true)).toEqual({
      toString: "ok",
      amount: null,
      due: "2026-02-28",
      labels: ["one"],
    });
  });

  it("supports decimal commas, prototype field IDs, and excludes reserved calendar column fields", () => {
    const specialFields: CollectionField[] = [
      { id: "__proto__", name: "Proto", type: "text" },
      { id: "price", name: "Price", type: "number" },
      { id: "startsAt", name: "Starts", type: "date" },
    ];
    let draft = createRecordDraft(specialFields);
    draft = updateRecordDraft(draft, "__proto__", "safe");
    draft = updateRecordDraft(draft, "price", "1,5");
    draft = updateRecordDraft(draft, "startsAt", "2026-06-01");
    expect(isRecordDraftValid(specialFields, draft)).toBe(true);
    const payload = buildRecordSubmitValues(specialFields, draft, true);
    expect(Object.hasOwn(payload, "__proto__")).toBe(true);
    expect(Object.getOwnPropertyDescriptor(payload, "__proto__")?.value).toBe("safe");
    expect(payload.price).toBe(1.5);
    expect(Object.hasOwn(payload, "startsAt")).toBe(false);
  });

  it("keeps the list's field order when splitting the form into groups", () => {
    const ordered: CollectionField[] = [
      { id: "title", name: "Title", type: "text", primary: true },
      { id: "tags", name: "Tags", type: "multi_select", options: [{ id: "a", label: "A" }] },
      { id: "amount", name: "Amount", type: "number" },
      { id: "notes", name: "Notes", type: "multi_select" },
      { id: "company", name: "Company", type: "relation" },
      { id: "stage", name: "Stage", type: "multi_select", options: [{ id: "b", label: "B" }] },
    ];
    expect(
      recordFormSections(ordered).map((section) =>
        section.kind === "fields"
          ? section.fields.map((field) => field.id)
          : `choices:${section.field.id}`,
      ),
    ).toEqual([["title"], "choices:tags", ["amount", "notes"], "choices:stage"]);
  });
});
