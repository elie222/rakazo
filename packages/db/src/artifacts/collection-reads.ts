import type { CollectionField } from "@rakazo/contracts";
import { ClientError, localDayOfIso } from "@rakazo/core";
import type { Prisma, PrismaClient } from "../generated/prisma/client.js";
import type { CollectionActor } from "./collections.js";
import { readCollectionFields, readRecordValues, requireVisibleCollection } from "./collections.js";

const PAGE_SIZE = 500;
/** More groups than anyone reads; the rest is counted, not listed. */
const MAX_GROUPS = 100;

type CollectionRow = Awaited<ReturnType<typeof requireVisibleCollection>>;

export type CollectionPageRecord = {
  id: string;
  /** Values by field id, with links to other records as their ids. */
  values: Record<string, unknown>;
  createdAt: string;
  updatedAt: string;
};

function afterCursor(cursor: string): Prisma.CollectionRecordWhereInput {
  const split = cursor.indexOf("_");
  const createdAt = new Date(cursor.slice(0, split));
  if (split < 0 || Number.isNaN(createdAt.getTime()))
    throw new ClientError("BAD_REQUEST", "Invalid list cursor");
  return {
    OR: [{ createdAt: { lt: createdAt } }, { createdAt, id: { lt: cursor.slice(split + 1) } }],
  };
}

async function pageOf(
  prisma: PrismaClient,
  collection: CollectionRow,
  where: Prisma.CollectionRecordWhereInput = {},
  limit = PAGE_SIZE,
) {
  const rows = await prisma.collectionRecord.findMany({
    where: {
      spaceId: collection.spaceId,
      collectionId: collection.id,
      archivedAt: null,
      ...where,
    },
    select: {
      id: true,
      values: true,
      createdAt: true,
      updatedAt: true,
      outgoingRelations: {
        // A deleted record is no longer linked to, as in the list's own view.
        where: { toRecord: { archivedAt: null } },
        select: { fieldId: true, toRecordId: true },
      },
    },
    orderBy: [{ createdAt: "desc" }, { id: "desc" }],
    take: limit + 1,
  });
  const shown = rows.slice(0, limit);
  const last = shown.at(-1);
  return {
    records: shown.map((row): CollectionPageRecord => {
      const values = readRecordValues(row.id, row.values);
      for (const { fieldId, toRecordId } of row.outgoingRelations) {
        const linked = values[fieldId];
        values[fieldId] = Array.isArray(linked) ? [...linked, toRecordId] : [toRecordId];
      }
      return {
        id: row.id,
        values,
        createdAt: row.createdAt.toISOString(),
        updatedAt: row.updatedAt.toISOString(),
      };
    }),
    nextCursor: rows.length > limit && last ? `${last.createdAt.toISOString()}_${last.id}` : null,
  };
}

/** One batch of a list's records, newest first, with the fields it had when read. */
export async function readCollectionPage(
  prisma: PrismaClient,
  actor: CollectionActor,
  collectionId: string,
  cursor?: string,
) {
  const collection = await requireVisibleCollection(prisma, actor, collectionId);
  return {
    name: collection.name,
    fields: readCollectionFields(collection.id, collection.fields),
    ...(await pageOf(prisma, collection, cursor ? afterCursor(cursor) : {})),
  };
}

/** One record as a page reads it. */
export async function readCollectionPageRecord(
  prisma: PrismaClient,
  actor: CollectionActor,
  collectionId: string,
  recordId: string,
): Promise<CollectionPageRecord | null> {
  const collection = await requireVisibleCollection(prisma, actor, collectionId);
  return (await pageOf(prisma, collection, { id: recordId }, 1)).records[0] ?? null;
}

export type CollectionSummaryInput = {
  numberField?: string;
  groupBy?: string;
  dateField?: string;
  from?: string;
  to?: string;
};

type Tally = { count: number; numbers: number; sum: number; min: number; max: number };
const emptyTally = (): Tally => ({
  count: 0,
  numbers: 0,
  sum: 0,
  min: Number.POSITIVE_INFINITY,
  max: Number.NEGATIVE_INFINITY,
});

/** Adding cents as floats drifts, so sums drop the digits past any real precision. */
const rounded = (value: number) => Number(value.toPrecision(12));

function tallied({ count, numbers, sum, min, max }: Tally, withNumbers: boolean) {
  if (!withNumbers) return { count };
  if (!numbers) return { count, sum: 0 };
  return { count, sum: rounded(sum), average: rounded(sum / numbers), min, max };
}

function groupsOf(field: CollectionField, value: unknown): string[] {
  if (value === undefined || value === null || value === "") return ["(empty)"];
  if (field.type === "date") return [(localDayOfIso(String(value)) ?? String(value)).slice(0, 7)];
  const label = (item: unknown) =>
    field.options?.find((option) => option.id === item)?.label ?? String(item);
  return Array.isArray(value) ? value.map(label) : [label(value)];
}

/**
 * Totals over every record of a list, counted here rather than by the model from the rows it can
 * see. Values may be encrypted at rest, so they are read in batches instead of summed in SQL.
 */
export async function summarizeCollection(
  prisma: PrismaClient,
  actor: CollectionActor,
  collectionId: string,
  input: CollectionSummaryInput,
) {
  const collection = await requireVisibleCollection(prisma, actor, collectionId);
  const fields = readCollectionFields(collection.id, collection.fields);
  const field = (id: string | undefined, type?: CollectionField["type"]) => {
    if (id === undefined) return undefined;
    const found = fields.find((candidate) => candidate.id === id);
    if (!found || (type && found.type !== type))
      throw new ClientError("BAD_REQUEST", `This list has no ${type ?? ""} field "${id}"`);
    return found;
  };
  const number = field(input.numberField, "number");
  const group = field(input.groupBy);
  const date = field(input.dateField, "date");
  if ((input.from || input.to) && !date)
    throw new ClientError("BAD_REQUEST", "from and to need date_field");
  const total = emptyTally();
  const groups = new Map<string, Tally>();
  const add = (tally: Tally, value: unknown) => {
    tally.count += 1;
    if (typeof value !== "number") return;
    tally.numbers += 1;
    tally.sum += value;
    tally.min = Math.min(tally.min, value);
    tally.max = Math.max(tally.max, value);
  };
  for (let cursor: string | null | undefined; cursor !== null; ) {
    const page = await pageOf(prisma, collection, cursor ? afterCursor(cursor) : {});
    cursor = page.nextCursor;
    for (const { values } of page.records) {
      if (date && (input.from || input.to)) {
        const day = localDayOfIso(String(values[date.id] ?? ""));
        if (!day || (input.from && day < input.from) || (input.to && day > input.to)) continue;
      }
      const value = number ? values[number.id] : undefined;
      add(total, value);
      if (!group) continue;
      for (const key of groupsOf(group, values[group.id])) {
        const tally = groups.get(key) ?? emptyTally();
        groups.set(key, tally);
        add(tally, value);
      }
    }
  }
  const sorted = [...groups].sort(([a, x], [b, y]) =>
    group?.type === "date" ? b.localeCompare(a) : number ? y.sum - x.sum : y.count - x.count,
  );
  return {
    ...tallied(total, number !== undefined),
    ...(group
      ? {
          groups: sorted
            .slice(0, MAX_GROUPS)
            .map(([key, tally]) => ({ group: key, ...tallied(tally, number !== undefined) })),
          ...(sorted.length > MAX_GROUPS ? { moreGroups: sorted.length - MAX_GROUPS } : {}),
        }
      : {}),
  };
}
