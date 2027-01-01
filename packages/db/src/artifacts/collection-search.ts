import type {
  CollectionField,
  CollectionRecord,
  CollectionRecordCursor,
  CollectionRecordPage,
} from "@rakazo/contracts";
import { matchesSearchQuery } from "@rakazo/core";
import type { Prisma } from "../generated/prisma/client.js";

const MAX_RECORD_SEARCH_SCAN = 2000;
const RECORD_SEARCH_BATCH_SIZE = 200;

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

export const recordCursor = ({ id, updatedAt }: CollectionRecord): CollectionRecordCursor => ({
  id,
  updatedAt,
});

/** Compares values, not the cursor's row, which may have been changed or archived since. */
export function recordsAfter({
  id,
  updatedAt,
}: CollectionRecordCursor): Prisma.CollectionRecordWhereInput {
  const at = new Date(updatedAt);
  // The first condition repeats the bound outside the OR, where the index can use it.
  return { updatedAt: { lte: at }, OR: [{ updatedAt: { lt: at } }, { id: { lt: id } }] };
}

/** Reads on from `cursor` until `limit` records match, none are left, or the scan is used up. */
export async function scanRecords(
  readAfter: (
    cursor: CollectionRecordCursor | undefined,
    take: number,
  ) => Promise<CollectionRecord[]>,
  matches: (record: CollectionRecord) => boolean,
  limit: number,
  cursor?: CollectionRecordCursor,
): Promise<CollectionRecordPage> {
  const items: CollectionRecord[] = [];
  let scanned = 0;

  while (scanned < MAX_RECORD_SEARCH_SCAN) {
    const batchSize = Math.min(RECORD_SEARCH_BATCH_SIZE, MAX_RECORD_SEARCH_SCAN - scanned);
    const records = await readAfter(cursor, batchSize);
    for (const record of records) {
      if (!matches(record)) continue;
      items.push(record);
      // Stops here rather than reading on to learn whether another match exists.
      if (items.length === limit) return { items, nextCursor: recordCursor(record) };
    }
    if (records.length < batchSize) return { items, nextCursor: null };
    scanned += records.length;
    cursor = recordCursor(records[records.length - 1]!);
  }
  return { items, nextCursor: cursor ?? null };
}
