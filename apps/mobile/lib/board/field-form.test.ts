import type { TicketField } from "@rakazo/contracts";
import { describe, expect, it } from "vitest";
import { fieldDefaultSuggestion, fieldFormOf, fieldSave, withDefaultValue } from "./field-form";

const existing: TicketField = {
  id: "field-1",
  boardId: "board-1",
  name: "Project",
  type: "text",
  required: false,
  choices: ["Apollo", "Gemini"],
};

describe("fieldSave", () => {
  it("creates a field with the trimmed name and its distinct, non-empty choices", () => {
    const form = {
      ...fieldFormOf(),
      name: " Size ",
      required: true,
      choices: ["S", " ", "L", "S", ""],
    };

    expect(fieldSave(form)).toEqual({
      field: { name: "Size", type: "text", choices: ["S", "L"] },
      create: { name: "Size", type: "text", required: true, choices: ["S", "L"] },
    });
  });

  it("leaves choices out of a number or date field", () => {
    const form = { ...fieldFormOf(), name: "Due", type: "date" as const, choices: ["x"] };

    expect(fieldSave(form)).toMatchObject({
      create: { name: "Due", type: "date", required: false },
    });
    expect(fieldSave(form)).not.toHaveProperty("create.choices");
  });

  it("updates only what changed", () => {
    const form = { ...fieldFormOf(existing), name: "Initiative", required: true };

    expect(fieldSave(form, existing)).toMatchObject({
      update: { id: "field-1", name: "Initiative", required: true },
    });
    expect(fieldSave({ ...fieldFormOf(existing), choices: ["Apollo"] }, existing)).toMatchObject({
      update: { id: "field-1", choices: ["Apollo"] },
    });
    expect(fieldSave(form, existing)).not.toHaveProperty("update.choices");
  });

  it("makes a field free text by emptying its choices", () => {
    expect(fieldSave({ ...fieldFormOf(existing), choices: [""] }, existing)).toMatchObject({
      update: { id: "field-1", choices: [] },
    });
  });

  it("has nothing to save when nothing changed", () => {
    expect(fieldSave(fieldFormOf(existing), existing)).toBeNull();
  });
});

describe("withDefaultValue", () => {
  it("gives the same write a default for the tickets that lack a value", () => {
    const input = fieldSave({ ...fieldFormOf(existing), required: true }, existing)!;

    expect(withDefaultValue(input, "Apollo")).toMatchObject({
      update: { id: "field-1", required: true, defaultValue: "Apollo" },
      field: { name: "Project", type: "text", choices: ["Apollo", "Gemini"] },
    });
  });
});

describe("fieldDefaultSuggestion", () => {
  it("suggests today for a date, the first choice for a choice, and nothing otherwise", () => {
    expect(fieldDefaultSuggestion({ name: "D", type: "date", choices: [] }, "2026-12-04")).toBe(
      "2026-12-04",
    );
    expect(
      fieldDefaultSuggestion({ name: "T", type: "text", choices: ["A", "B"] }, "2026-12-04"),
    ).toBe("A");
    expect(fieldDefaultSuggestion({ name: "N", type: "number", choices: [] }, "2026-12-04")).toBe(
      "",
    );
  });
});
