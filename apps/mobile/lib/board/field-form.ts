import { t } from "@lingui/core/macro";
import type {
  CreateTicketFieldInput,
  TicketField,
  TicketFieldType,
  TicketFieldValue,
  UpdateTicketFieldInput,
} from "@rakazo/contracts";

/** What the field screen edits. Choices keep their empty rows, which saving drops. */
export type FieldForm = {
  name: string;
  type: TicketFieldType;
  required: boolean;
  choices: string[];
};

export type FieldShape = Pick<TicketField, "name" | "type" | "choices">;

/** A write to the board's fields, with the field it leaves behind, which a default value must fit. */
export type FieldSave = { field: FieldShape } & (
  | { create: CreateTicketFieldInput }
  | { update: UpdateTicketFieldInput }
);

export function fieldTypeLabel(type: TicketFieldType): string {
  switch (type) {
    case "text":
      return t`Text`;
    case "number":
      return t`Number`;
    case "date":
      return t`Date`;
  }
}

export function fieldFormOf(field?: TicketField): FieldForm {
  return field
    ? { name: field.name, type: field.type, required: field.required, choices: field.choices }
    : { name: "", type: "text", required: false, choices: [] };
}

function distinctChoices(choices: readonly string[]): string[] {
  return [...new Set(choices.map((choice) => choice.trim()).filter(Boolean))];
}

/** The write that gives the board the edited field, or null when there is nothing to change. */
export function fieldSave(form: FieldForm, existing?: TicketField): FieldSave | null {
  const name = form.name.trim();
  const choices = form.type === "text" ? distinctChoices(form.choices) : [];
  const field = { name, type: form.type, choices };
  if (!existing) {
    return {
      field,
      create: {
        name,
        type: form.type,
        required: form.required,
        ...(choices.length ? { choices } : {}),
      },
    };
  }
  const update: UpdateTicketFieldInput = {
    id: existing.id,
    ...(name !== existing.name ? { name } : {}),
    ...(form.required !== existing.required ? { required: form.required } : {}),
    ...(JSON.stringify(choices) !== JSON.stringify(existing.choices) ? { choices } : {}),
  };
  return Object.keys(update).length > 1 ? { field, update } : null;
}

/** The same write, giving the tickets that lack a value for the field this one. */
export function withDefaultValue(input: FieldSave, defaultValue: TicketFieldValue): FieldSave {
  return "create" in input
    ? { ...input, create: { ...input.create, defaultValue } }
    : { ...input, update: { ...input.update, defaultValue } };
}

/** A starting point for the value that tickets without one get when a field becomes required. */
export function fieldDefaultSuggestion(field: FieldShape, today: string): string {
  if (field.type === "date") return today;
  return field.choices[0] ?? "";
}
