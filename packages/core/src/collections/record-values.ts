import type { CollectionField } from "@rakazo/contracts";
import { ClientError } from "../primitives/client-error.js";
import { localDayOfIso } from "../primitives/time.js";

const TEXT_MAX_LENGTH = 20_000;
const LIST_MAX_LENGTH = 100;
/** Calendar times are columns of a record, never values. */
const COLUMN_KEYS: ReadonlySet<string> = new Set(["startsAt", "endsAt", "allDay"]);

function refuse(field: CollectionField, expected: string): never {
  throw new ClientError("BAD_REQUEST", `"${field.name}" ${expected}`);
}

function textOf(field: CollectionField, value: unknown): string {
  if (typeof value === "number" || typeof value === "boolean") return String(value);
  if (typeof value !== "string") refuse(field, "must be text");
  if (value.length > TEXT_MAX_LENGTH)
    refuse(field, `must be at most ${TEXT_MAX_LENGTH} characters`);
  return value;
}

/** A choice as its option id; people and bots may also name it by its label. */
function optionOf(field: CollectionField, value: unknown): string {
  const text = textOf(field, value).trim();
  const options = field.options ?? [];
  if (options.length === 0) return text;
  const lower = text.toLowerCase();
  const option =
    options.find((candidate) => candidate.id === text) ??
    options.find((candidate) => candidate.label.trim().toLowerCase() === lower);
  if (!option) refuse(field, `must be one of: ${options.map(({ label }) => label).join(", ")}`);
  return option.id;
}

function listOf(field: CollectionField, value: unknown): unknown[] {
  const items = Array.isArray(value) ? value : [value];
  if (items.length > LIST_MAX_LENGTH) refuse(field, `takes at most ${LIST_MAX_LENGTH} items`);
  return items;
}

function parseValue(field: CollectionField, value: unknown): unknown {
  switch (field.type) {
    case "number": {
      const number = typeof value === "string" ? Number(value.trim()) : value;
      if (typeof number !== "number" || !Number.isFinite(number)) refuse(field, "must be a number");
      return number;
    }
    case "boolean":
      if (value === true || value === "true") return true;
      if (value === false || value === "false") return false;
      return refuse(field, "must be true or false");
    case "date": {
      const date = textOf(field, value).trim();
      if (!localDayOfIso(date)) refuse(field, "must be a date, as YYYY-MM-DD");
      return date;
    }
    case "select":
      return optionOf(field, value);
    case "multi_select":
      return [...new Set(listOf(field, value).map((item) => optionOf(field, item)))].filter(
        Boolean,
      );
    default:
      return textOf(field, value);
  }
}

const isEmpty = (value: unknown) =>
  value === undefined ||
  value === null ||
  (typeof value === "string" && value.trim() === "") ||
  (Array.isArray(value) && value.length === 0);

/**
 * The values a record write may store, checked against the list's fields: numbers as numbers,
 * choices as option ids. An empty value clears its field. Links to other records come back apart,
 * since they are stored as relations. Only the fields being written are checked, so a record with
 * an older odd value can still be edited.
 */
export function parseRecordValues(
  fields: readonly CollectionField[],
  values: Record<string, unknown>,
  { creating }: { creating: boolean },
): { values: Record<string, unknown>; relations: Record<string, string[]> } {
  const known = new Map(fields.map((field) => [field.id, field]));
  const parsed: [string, unknown][] = [];
  const relations: [string, string[]][] = [];
  for (const [id, value] of Object.entries(values)) {
    if (COLUMN_KEYS.has(id)) continue;
    const field = known.get(id);
    if (!field)
      throw new ClientError(
        "BAD_REQUEST",
        `This list has no field "${id.slice(0, 80)}". Its fields: ${fields.map((item) => item.id).join(", ")}`,
      );
    if (field.type === "relation") {
      relations.push([
        id,
        isEmpty(value) ? [] : listOf(field, value).map((item) => textOf(field, item)),
      ]);
    } else if (isEmpty(value)) {
      if (field.required) refuse(field, "is required");
      parsed.push([id, null]);
    } else parsed.push([id, parseValue(field, value)]);
  }
  if (creating)
    for (const field of fields) {
      if (!field.required || field.type === "relation" || !isEmpty(values[field.id])) continue;
      // A switch nobody touched shows as off, so it is saved as off.
      if (field.type === "boolean") parsed.push([field.id, false]);
      else refuse(field, "is required");
    }
  return { values: Object.fromEntries(parsed), relations: Object.fromEntries(relations) };
}
