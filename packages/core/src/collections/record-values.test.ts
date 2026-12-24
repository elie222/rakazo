import type { CollectionField } from "@rakazo/contracts";
import { describe, expect, it } from "vitest";
import { parseRecordValues } from "./record-values.js";

const fields: CollectionField[] = [
  { id: "title", name: "Title", type: "text", required: true },
  { id: "amount", name: "Amount", type: "number" },
  { id: "spent", name: "Spent on", type: "date" },
  {
    id: "stage",
    name: "Stage",
    type: "select",
    options: [
      { id: "won", label: "Closed won" },
      { id: "open", label: "Open" },
    ],
  },
  { id: "tags", name: "Tags", type: "multi_select" },
  { id: "paid", name: "Paid", type: "boolean" },
  { id: "contact", name: "Contact", type: "relation" },
];
const parse = (values: Record<string, unknown>, creating = false) =>
  parseRecordValues(fields, values, { creating });

describe("parseRecordValues", () => {
  it("stores numbers as numbers, choices as option ids and links apart", () => {
    expect(
      parse({
        title: "Lunch",
        amount: " 12.50 ",
        spent: "2026-03-01",
        stage: "closed WON",
        tags: ["a", "a", "b"],
        paid: "false",
        contact: "record-1",
      }),
    ).toEqual({
      values: {
        title: "Lunch",
        amount: 12.5,
        spent: "2026-03-01",
        stage: "won",
        tags: ["a", "b"],
        paid: false,
      },
      relations: { contact: ["record-1"] },
    });
  });

  it("clears a field with an empty value, but never a required one", () => {
    expect(parse({ amount: "", spent: null, contact: [] })).toEqual({
      values: { amount: null, spent: null },
      relations: { contact: [] },
    });
    expect(() => parse({ title: "  " })).toThrow('"Title" is required');
  });

  it("asks for missing required fields only when creating", () => {
    expect(() => parse({ amount: 1 }, true)).toThrow('"Title" is required');
    expect(parse({ amount: 1 }).values).toEqual({ amount: 1 });
  });

  it("saves a required switch nobody touched as off, only when creating", () => {
    const paid: CollectionField = { id: "paid", name: "Paid", type: "boolean", required: true };
    expect(parseRecordValues([paid], {}, { creating: true }).values).toEqual({ paid: false });
    expect(parseRecordValues([paid], {}, { creating: false }).values).toEqual({});
  });

  it.each([
    [{ amount: "twelve" }, "must be a number"],
    [{ amount: Number.POSITIVE_INFINITY }, "must be a number"],
    [{ spent: "2026-02-31" }, "must be a date"],
    [{ stage: "lost" }, "must be one of: Closed won, Open"],
    [{ paid: "maybe" }, "must be true or false"],
    [{ nope: 1 }, 'no field "nope"'],
  ])("refuses %j", (values, message) => {
    expect(() => parse(values)).toThrow(message);
  });
});
