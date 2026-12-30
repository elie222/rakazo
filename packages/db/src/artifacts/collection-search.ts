import type { CollectionField, CollectionRecord } from "@rakazo/contracts";
import { matchesSearchQuery } from "@rakazo/core";

/** The choices a query names by label; a record stores only their ids. */
export function matchingChoices(fields: readonly CollectionField[], query: string) {
  return fields.flatMap((field) =>
    field.type === "select" || field.type === "multi_select"
      ? (field.options ?? [])
          .filter((option) => matchesSearchQuery(query, option.label))
          .map((option) => ({ fieldId: field.id, optionId: option.id }))
      : [],
  );
}

export function recordMatchesQuery(
  record: CollectionRecord,
  query: string,
  choices: ReturnType<typeof matchingChoices>,
): boolean {
  const values = Object.values(record.values)
    .flat()
    .filter((value) => typeof value === "string");
  return (
    matchesSearchQuery(query, ...values, ...record.keys.map((key) => key.value)) ||
    choices.some(({ fieldId, optionId }) => [record.values[fieldId]].flat().includes(optionId))
  );
}
