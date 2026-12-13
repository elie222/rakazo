import type { Ticket, TicketField } from "@rakazo/contracts";
import { describe, expect, it } from "vitest";
import { fieldDraft, newTicketFieldValues, ticketFieldChanges } from "./ticket-field-edit";

const field = (
  id: string,
  type: TicketField["type"],
  extra: Partial<TicketField> = {},
): TicketField => ({
  id,
  boardId: "board-1",
  name: id,
  type,
  required: false,
  choices: [],
  ...extra,
});

const ticket = (fields: Ticket["fields"]) => ({ fields }) as Ticket;

describe("fieldDraft", () => {
  it("is the stored value as text, or empty without one", () => {
    expect(fieldDraft(ticket({ n: 4.5 }), field("n", "number"))).toBe("4.5");
    expect(fieldDraft(ticket({}), field("n", "number"))).toBe("");
  });
});

describe("ticketFieldChanges", () => {
  const fields = [field("note", "text"), field("size", "number"), field("due", "date")];

  it("sends only the fields whose value changed, as stored", () => {
    const result = ticketFieldChanges(fields, ticket({ note: "Same", size: 2 }), {
      note: " Same ",
      size: "3,5",
      due: "2026-06-03",
    });

    expect(result).toEqual({ fields: { size: 3.5, due: "2026-06-03" } });
  });

  it("clears an optional field that was emptied and ignores one that never had a value", () => {
    const result = ticketFieldChanges(fields, ticket({ note: "Old" }), { note: " ", size: "" });

    expect(result).toEqual({ fields: { note: null } });
  });

  it("leaves fields that were not edited alone, even a required one without a value", () => {
    const withRequired = [...fields, field("team", "text", { required: true })];

    expect(ticketFieldChanges(withRequired, ticket({}), { size: "2" })).toEqual({
      fields: { size: 2 },
    });
  });

  it("refuses to empty a required field", () => {
    const required = [field("note", "text", { required: true, name: "Note" })];

    expect(ticketFieldChanges(required, ticket({ note: "Old" }), { note: "" })).toEqual({
      error: "Note is required.",
    });
  });

  it("reports the contract's reason for a value the field cannot hold", () => {
    expect(ticketFieldChanges(fields, ticket({}), { size: "many" })).toEqual({
      error: "size must be a number.",
    });
    expect(ticketFieldChanges(fields, ticket({}), { due: "June" })).toEqual({
      error: "due must be a date as YYYY-MM-DD.",
    });
  });

  it("holds a choice field to its choices", () => {
    const choice = [field("size", "text", { choices: ["S", "L"] })];

    expect(ticketFieldChanges(choice, ticket({}), { size: "L" })).toEqual({
      fields: { size: "L" },
    });
    expect(ticketFieldChanges(choice, ticket({}), { size: "XL" })).toHaveProperty("error");
  });
});

describe("newTicketFieldValues", () => {
  it("keeps the values given and leaves empty optional fields out", () => {
    const fields = [field("note", "text"), field("size", "number")];

    expect(newTicketFieldValues(fields, { note: " ", size: "-2" })).toEqual({
      fields: { size: -2 },
    });
  });

  it("refuses to create without a required value", () => {
    const fields = [field("team", "text", { required: true, name: "Team" })];

    expect(newTicketFieldValues(fields, {})).toEqual({ error: "Team is required." });
  });
});
