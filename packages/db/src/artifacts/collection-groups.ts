import type { CollectionField } from "@rakazo/contracts";
import { localDayOfIso } from "@rakazo/core";

export function groupsOf(field: CollectionField, value: unknown): string[] {
  if (value === undefined || value === null || value === "") return ["(empty)"];
  if (Array.isArray(value) && value.length === 0) return ["(empty)"];
  if (field.type === "date") return [(localDayOfIso(String(value)) ?? String(value)).slice(0, 7)];
  const label = (item: unknown) =>
    field.options?.find((option) => option.id === item)?.label ?? String(item);
  return Array.isArray(value) ? [...new Set(value.map(label))] : [label(value)];
}
