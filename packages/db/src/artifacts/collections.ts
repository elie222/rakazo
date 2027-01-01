import type {
  Collection,
  CollectionField,
  CollectionRecord,
  CollectionRecordActivity,
  CollectionRecordCursor,
  CollectionRecordKeyInput,
  CollectionRecordKeyKind,
  CollectionRecordPage,
  CollectionRecordRelationLink,
  CollectionView,
  CreateCollectionInput,
  ListCollectionRecordsInput,
  PageCollectionRecordsInput,
  SaveCollectionRecordInput,
  UpdateCollectionInput,
} from "@rakazo/contracts";
import {
  CALENDAR_COLLECTION_KIND,
  CollectionFieldSchema,
  CollectionRecordKeyKindSchema,
  CollectionRecordValuesSchema,
  CollectionViewSchema,
  PageIconColorSchema,
} from "@rakazo/contracts";
import { ClientError, parseRecordValues } from "@rakazo/core";
import * as z from "zod";
import { readJsonColumn } from "../database/json-column.js";
import { isRecordNotFound, isUniqueViolation } from "../database/prisma-errors.js";
import { contentEncryptionOf } from "../encryption/content-encryption.js";
import type { Prisma, PrismaClient } from "../generated/prisma/client.js";
import { removeArchivedCollectionPins } from "../pages/sidebar-pins.js";
import type { ThreadEvents } from "../threads/events.js";
import {
  matchingChoices,
  recordCursor,
  recordMatchesQuery,
  recordsAfter,
  scanRecords,
} from "./collection-search.js";

const CollectionFieldsArraySchema = z.array(CollectionFieldSchema);
const CollectionViewsArraySchema = z.array(CollectionViewSchema);

export interface CollectionActor {
  spaceId: string;
  userId: string;
  botId?: string | null;
  spaceOnly?: boolean;
  privateWritesOnly?: boolean;
  /** Who made the change, when it is someone the list's owner shared a page with. */
  authorUserId?: string;
}

export { CALENDAR_COLLECTION_KIND };

export const DEFAULT_CALENDAR_FIELDS: CollectionField[] = [
  { id: "title", name: "Title", type: "text", primary: true, required: true },
  {
    id: "status",
    name: "Status",
    type: "select",
    options: [
      { id: "planned", label: "Planned" },
      { id: "done", label: "Done" },
      { id: "cancelled", label: "Cancelled" },
    ],
  },
  { id: "notes", name: "Notes", type: "text" },
];

export const DEFAULT_CALENDAR_VIEWS: CollectionView[] = [
  { id: "calendar", name: "Calendar", type: "calendar" },
  { id: "list", name: "List", type: "list" },
];

function toJsonInput(value: unknown): Prisma.InputJsonValue {
  return value as Prisma.InputJsonValue;
}

function normalizeCollectionRecordKey(kind: CollectionRecordKeyKind, raw: string): string {
  const trimmed = raw.trim();
  switch (kind) {
    case "email":
      return trimmed.toLowerCase();
    case "domain": {
      const lower = trimmed
        .toLowerCase()
        .replace(/^https?:\/\//, "")
        .replace(/^www\./, "");
      const slash = lower.indexOf("/");
      return slash === -1 ? lower : lower.slice(0, slash);
    }
    case "handle":
      return trimmed.toLowerCase().replace(/^@+/, "");
    case "phone":
      return trimmed.replace(/[\s().-]+/g, "");
    case "source":
      return trimmed;
  }
}

function collectionVisibilityWhere(actor: CollectionActor): Prisma.CollectionWhereInput {
  return {
    spaceId: actor.spaceId,
    ...(actor.spaceOnly
      ? { memberUserId: null }
      : { OR: [{ memberUserId: null }, { memberUserId: actor.userId }] }),
  };
}

function defaultViewsForFields(fields: readonly CollectionField[]): CollectionView[] {
  const views: CollectionView[] = [{ id: "table", name: "Table", type: "table" }];
  const selectField = fields.find((f) => f.type === "select");
  if (selectField) {
    views.push({ id: "board", name: "Board", type: "board", groupByFieldId: selectField.id });
  }
  views.push({ id: "list", name: "List", type: "list" });
  return views;
}

export function readCollectionFields(id: string, raw: unknown): CollectionField[] {
  return readJsonColumn(
    CollectionFieldsArraySchema,
    raw,
    { table: "collections", column: "fields", id },
    { fallback: [] },
  );
}

function readCollectionViews(id: string, raw: unknown): CollectionView[] {
  return readJsonColumn(
    CollectionViewsArraySchema,
    raw,
    { table: "collections", column: "views", id },
    { fallback: [] },
  );
}

export function readRecordValues(id: string, raw: unknown): Record<string, unknown> {
  return readJsonColumn(
    CollectionRecordValuesSchema,
    raw,
    { table: "collection_records", column: "values", id },
    { fallback: {} },
  );
}

export function recordDisplayTitle(
  fields: readonly CollectionField[],
  values: Record<string, unknown>,
): string {
  const primary = fields.find((f) => f.primary);
  const candidates = [
    primary ? values[primary.id] : undefined,
    values.title,
    values.name,
    ...fields.filter((f) => f.type === "text").map((f) => values[f.id]),
  ];
  for (const candidate of candidates) {
    if (typeof candidate === "string" && candidate.trim().length > 0) {
      return candidate.trim();
    }
  }
  return "Untitled";
}

function toCollectionDto(
  row: {
    id: string;
    spaceId: string;
    name: string;
    icon: string | null;
    iconColor: string | null;
    createdByBotId: string | null;
    createdByUserId: string | null;
    memberUserId: string | null;
    kind: string | null;
    fields: unknown;
    views: unknown;
    archivedAt: Date | null;
    createdAt: Date;
    updatedAt: Date;
    _count?: { records: number };
  },
  pinned?: boolean,
): Collection {
  return {
    id: row.id,
    spaceId: row.spaceId,
    name: row.name,
    icon: row.icon,
    iconColor: PageIconColorSchema.safeParse(row.iconColor).data ?? null,
    createdByBotId: row.createdByBotId,
    createdByUserId: row.createdByUserId,
    memberUserId: row.memberUserId,
    kind: row.kind,
    fields: readCollectionFields(row.id, row.fields),
    views: readCollectionViews(row.id, row.views),
    archivedAt: row.archivedAt ? row.archivedAt.toISOString() : null,
    createdAt: row.createdAt.toISOString(),
    updatedAt: row.updatedAt.toISOString(),
    ...(row._count ? { recordCount: row._count.records } : {}),
    ...(pinned !== undefined ? { pinned } : {}),
  };
}

function toCollectionRecordDto(row: {
  id: string;
  collectionId: string;
  spaceId: string;
  values: unknown;
  startsAt: Date | null;
  endsAt: Date | null;
  allDay: boolean;
  createdByBotId: string | null;
  createdByUserId: string | null;
  archivedAt: Date | null;
  createdAt: Date;
  updatedAt: Date;
  keys?: Array<{ kind: string; value: string }>;
}): CollectionRecord {
  const keys: CollectionRecordKeyInput[] = (row.keys ?? []).flatMap((k) => {
    const parsedKind = CollectionRecordKeyKindSchema.safeParse(k.kind);
    return parsedKind.success ? [{ kind: parsedKind.data, value: k.value }] : [];
  });
  return {
    id: row.id,
    collectionId: row.collectionId,
    spaceId: row.spaceId,
    values: readRecordValues(row.id, row.values),
    startsAt: row.startsAt ? row.startsAt.toISOString() : null,
    endsAt: row.endsAt ? row.endsAt.toISOString() : null,
    allDay: row.allDay,
    keys,
    createdByBotId: row.createdByBotId,
    createdByUserId: row.createdByUserId,
    archivedAt: row.archivedAt ? row.archivedAt.toISOString() : null,
    createdAt: row.createdAt.toISOString(),
    updatedAt: row.updatedAt.toISOString(),
  };
}

export async function requireVisibleCollection(
  prisma: PrismaClient,
  actor: CollectionActor,
  collectionId: string,
  options?: { allowArchived?: boolean; forWrite?: boolean },
) {
  const row = await prisma.collection.findFirst({
    where: {
      id: collectionId,
      ...collectionVisibilityWhere(actor),
    },
  });
  if (!row) throw new ClientError("NOT_FOUND", "Collection not found");
  if (!options?.allowArchived && row.archivedAt !== null) {
    throw new ClientError("BAD_REQUEST", "Collection is archived");
  }
  if (options?.forWrite && actor.privateWritesOnly && row.memberUserId === null) {
    throw new ClientError("FORBIDDEN", "Private chats can only modify private collections");
  }
  return row;
}

export async function listCollections(
  prisma: PrismaClient,
  actor: CollectionActor,
  options?: { includeArchived?: boolean },
): Promise<Collection[]> {
  const [rows, pins] = await Promise.all([
    prisma.collection.findMany({
      where: {
        ...collectionVisibilityWhere(actor),
        ...(options?.includeArchived ? {} : { archivedAt: null }),
      },
      include: {
        _count: {
          select: {
            records: { where: { archivedAt: null } },
          },
        },
      },
      orderBy: [{ updatedAt: "desc" }],
    }),
    actor.spaceOnly
      ? Promise.resolve([])
      : prisma.sidebarPin.findMany({
          where: {
            spaceId: actor.spaceId,
            userId: actor.userId,
            collectionId: { not: null },
          },
          select: { collectionId: true },
        }),
  ]);
  const pinnedIds = new Set(pins.map((p) => p.collectionId).filter((id): id is string => Boolean(id)));
  return rows.map((row) => toCollectionDto(row, pinnedIds.has(row.id)));
}

export async function getCollection(
  prisma: PrismaClient,
  actor: CollectionActor,
  collectionId: string,
): Promise<Collection> {
  const [row, pin] = await Promise.all([
    prisma.collection.findFirst({
      where: {
        id: collectionId,
        ...collectionVisibilityWhere(actor),
      },
      include: {
        _count: {
          select: {
            records: { where: { archivedAt: null } },
          },
        },
      },
    }),
    actor.spaceOnly
      ? Promise.resolve(null)
      : prisma.sidebarPin.findFirst({
          where: {
            spaceId: actor.spaceId,
            userId: actor.userId,
            collectionId,
          },
          select: { id: true },
        }),
  ]);
  if (!row) throw new ClientError("NOT_FOUND", "Collection not found");
  return toCollectionDto(row, Boolean(pin));
}

export async function createCollection(
  prisma: PrismaClient,
  actor: CollectionActor,
  input: CreateCollectionInput,
  events?: ThreadEvents,
): Promise<Collection> {
  const views = input.views && input.views.length > 0 ? input.views : defaultViewsForFields(input.fields);
  const memberUserId =
    (input.memberOnly || actor.privateWritesOnly) && !actor.spaceOnly ? actor.userId : null;
  try {
    const row = await prisma.collection.create({
      data: {
        spaceId: actor.spaceId,
        name: input.name,
        icon: input.icon ?? null,
        iconColor: input.iconColor ?? null,
        kind: input.kind ?? null,
        memberUserId,
        createdByBotId: actor.botId ?? null,
        createdByUserId: actor.botId ? null : actor.userId,
        fields: toJsonInput(input.fields),
        views: toJsonInput(views),
      },
      include: {
        _count: {
          select: { records: { where: { archivedAt: null } } },
        },
      },
    });
    await events?.publishSpaceChange?.(actor.spaceId, "collections");
    return toCollectionDto(row, false);
  } catch (error) {
    if (isUniqueViolation(error)) {
      throw new ClientError("CONFLICT", "A collection with this kind already exists");
    }
    throw error;
  }
}

export async function updateCollection(
  prisma: PrismaClient,
  actor: CollectionActor,
  input: UpdateCollectionInput,
  events?: ThreadEvents,
): Promise<Collection> {
  const current = await requireVisibleCollection(prisma, actor, input.collectionId, {
    forWrite: true,
  });
  const row = await prisma.collection
    .update({
      where: { id: input.collectionId, archivedAt: null, updatedAt: input.expectedUpdatedAt },
      data: {
        // A second write in this same millisecond must still see a different version.
        updatedAt: new Date(Math.max(Date.now(), current.updatedAt.getTime() + 1)),
        ...(input.name !== undefined ? { name: input.name } : {}),
        ...(input.icon !== undefined ? { icon: input.icon } : {}),
        ...(input.iconColor !== undefined ? { iconColor: input.iconColor } : {}),
        ...(input.fields !== undefined ? { fields: toJsonInput(input.fields) } : {}),
        ...(input.views !== undefined ? { views: toJsonInput(input.views) } : {}),
      },
      include: {
        _count: {
          select: { records: { where: { archivedAt: null } } },
        },
      },
    })
    .catch((error: unknown) => {
      if (isRecordNotFound(error))
        throw new ClientError("CONFLICT", "This list changed. Reload it before saving.");
      throw error;
    });
  await events?.publishSpaceChange?.(actor.spaceId, "collections");
  return toCollectionDto(row);
}

export async function archiveCollection(
  prisma: PrismaClient,
  actor: CollectionActor,
  collectionId: string,
  archived = true,
  events?: ThreadEvents,
): Promise<Collection> {
  const existing = await requireVisibleCollection(prisma, actor, collectionId, {
    allowArchived: true,
    forWrite: true,
  });
  if (archived && existing.kind === CALENDAR_COLLECTION_KIND) {
    throw new ClientError("BAD_REQUEST", "System calendar collection cannot be archived");
  }
  const row = await prisma.$transaction(async (tx) => {
    const updated = await tx.collection.update({
      where: { id: collectionId },
      data: { archivedAt: archived ? new Date() : null },
      include: {
        _count: {
          select: { records: { where: { archivedAt: null } } },
        },
      },
    });
    if (archived) await removeArchivedCollectionPins(tx, actor.spaceId, collectionId);
    return updated;
  });
  await events?.publishSpaceChange?.(actor.spaceId, "collections");
  if (archived) {
    await events?.publishSpaceChange?.(actor.spaceId, "pins");
  }
  return toCollectionDto(row);
}

export async function ensureSystemCollection(
  prisma: PrismaClient,
  actor: CollectionActor,
  options: {
    kind: string;
    name: string;
    icon?: string | null;
    memberUserId: string | null;
    fields: CollectionField[];
    views: CollectionView[];
  },
): Promise<Collection> {
  const existing = await prisma.collection.findFirst({
    where: {
      spaceId: actor.spaceId,
      kind: options.kind,
      memberUserId: options.memberUserId,
    },
  });
  if (existing) {
    if (existing.archivedAt) {
      const restored = await prisma.collection.update({
        where: { id: existing.id },
        data: { archivedAt: null },
      });
      return toCollectionDto(restored);
    }
    return toCollectionDto(existing);
  }
  try {
    const created = await prisma.collection.create({
      data: {
        spaceId: actor.spaceId,
        name: options.name,
        icon: options.icon ?? null,
        kind: options.kind,
        memberUserId: options.memberUserId,
        createdByBotId: actor.botId ?? null,
        createdByUserId: actor.botId ? null : actor.userId,
        fields: toJsonInput(options.fields),
        views: toJsonInput(options.views),
      },
    });
    return toCollectionDto(created);
  } catch (error) {
    if (!isUniqueViolation(error)) throw error;
    const raced = await prisma.collection.findFirstOrThrow({
      where: {
        spaceId: actor.spaceId,
        kind: options.kind,
        memberUserId: options.memberUserId,
      },
    });
    return toCollectionDto(raced);
  }
}

export async function listCollectionRecords(
  prisma: PrismaClient,
  actor: CollectionActor,
  input: ListCollectionRecordsInput,
): Promise<CollectionRecord[]> {
  const { searches, limit, scan } = await collectionRecordReader(prisma, actor, input);
  const pages = await Promise.all(searches.map((where) => scan(where)));
  if (pages.length === 1) return pages[0]!.items;
  return [
    ...new Map(pages.flatMap((page) => page.items).map((record) => [record.id, record])).values(),
  ]
    .sort((a, b) => b.updatedAt.localeCompare(a.updatedAt) || (a.id < b.id ? 1 : -1))
    .slice(0, limit);
}

export async function pageCollectionRecords(
  prisma: PrismaClient,
  actor: CollectionActor,
  input: PageCollectionRecordsInput,
): Promise<CollectionRecordPage> {
  const { baseWhere, searches, scan } = await collectionRecordReader(prisma, actor, input);
  // One scan for all searches keeps one order for the cursor, which also continues past the cap.
  return scan(searches.length === 1 ? searches[0]! : { ...baseWhere, OR: searches }, input.cursor);
}

async function collectionRecordReader(
  prisma: PrismaClient,
  actor: CollectionActor,
  input: PageCollectionRecordsInput,
) {
  const collection = await requireVisibleCollection(prisma, actor, input.collectionId);
  const limit = input.limit ?? (input.cursor ? 500 : 200);
  const rawQuery = input.query?.trim();
  const baseWhere: Prisma.CollectionRecordWhereInput = {
    spaceId: actor.spaceId,
    collectionId: input.collectionId,
    ...(input.recordId === undefined ? {} : { id: input.recordId }),
    ...(input.includeArchived ? {} : { archivedAt: null }),
  };
  const readAfter = async (
    where: Prisma.CollectionRecordWhereInput,
    cursor: CollectionRecordCursor | undefined,
    take: number,
  ) => {
    const rows = await prisma.collectionRecord.findMany({
      where: cursor ? { ...where, AND: recordsAfter(cursor) } : where,
      include: {
        keys: {
          select: { kind: true, value: true },
          orderBy: [{ kind: "asc" }, { value: "asc" }],
        },
      },
      orderBy: [{ updatedAt: "desc" }, { id: "desc" }],
      take,
    });
    return rows.map(toCollectionRecordDto);
  };

  if (!rawQuery) {
    const scan = async (
      where: Prisma.CollectionRecordWhereInput,
      cursor?: CollectionRecordCursor,
    ): Promise<CollectionRecordPage> => {
      const records = await readAfter(where, cursor, limit + 1);
      const items = records.slice(0, limit);
      return { items, nextCursor: records.length > limit ? recordCursor(items[limit - 1]!) : null };
    };
    return { baseWhere, searches: [baseWhere], limit, scan };
  }

  const choices = matchingChoices(readCollectionFields(collection.id, collection.fields), rawQuery);
  const encryption = contentEncryptionOf(prisma);
  /** Finds encrypted records by the text's tokens. Empty when the text is too short to have any. */
  const tokenFilters = async (text: string) => {
    const keyTokens = encryption
      ? await encryption.messageSearchTokens(actor.spaceId, text, "prefix")
      : [];
    return keyTokens
      .filter((tokens) => tokens.length > 0)
      .map((tokens) => ({ searchTokens: { hasEvery: tokens } }));
  };
  const textFilters = await tokenFilters(rawQuery);
  const searches: Prisma.CollectionRecordWhereInput[] = [
    textFilters.length > 0
      ? {
          ...baseWhere,
          OR: [
            ...textFilters,
            { keys: { some: { value: { contains: rawQuery, mode: "insensitive" } } } },
          ],
        }
      : baseWhere,
  ];
  if (textFilters.length > 0 && choices.length > 0) {
    // Records hold a choice's id. Finding those is a scan of its own, so that a short id, which
    // fits many records, cannot use up the scan for the text.
    const choiceFilters = await Promise.all(
      [...new Set(choices.map((choice) => choice.optionId))].map(tokenFilters),
    );
    searches.push(
      choiceFilters.some((filters) => filters.length === 0)
        ? baseWhere
        : { ...baseWhere, OR: choiceFilters.flat() },
    );
  }

  const scan = (where: Prisma.CollectionRecordWhereInput, after?: CollectionRecordCursor) =>
    scanRecords(
      (cursor, take) => readAfter(where, cursor, take),
      (record) => recordMatchesQuery(record, rawQuery, choices),
      limit,
      after,
    );
  return { baseWhere, searches, limit, scan };
}

export type CollectionRecordChange = {
  action: "created" | "updated";
  collectionId: string;
  collectionName: string;
  memberUserId: string | null;
  record: CollectionRecord;
  previousValues: Record<string, unknown> | null;
  fields: readonly CollectionField[];
};

export async function saveCollectionRecord(
  prisma: PrismaClient,
  actor: CollectionActor,
  input: SaveCollectionRecordInput,
  events?: ThreadEvents,
  /** The id a new record gets, so a repeated create finds the first one. */
  newRecordId?: string,
  onChange?: (change: CollectionRecordChange) => Promise<void> | void,
): Promise<CollectionRecord> {
  const collection = await requireVisibleCollection(prisma, actor, input.collectionId, {
    forWrite: true,
  });
  const fields = readCollectionFields(collection.id, collection.fields);
  const parsed = parseRecordValues(fields, input.values, { creating: false });
  const relations = { ...parsed.relations, ...input.relations };

  const normalizedKeys = (input.keys ?? []).map((k) => {
    const value = normalizeCollectionRecordKey(k.kind, k.value);
    if (!value) {
      throw new ClientError("BAD_REQUEST", `Invalid ${k.kind} key value`);
    }
    return { kind: k.kind, value };
  });
  const dedupedKeys = Array.from(
    new Map(normalizedKeys.map((k) => [`${k.kind}\0${k.value}`, k])).values(),
  );

  const saved = await prisma.$transaction(async (tx) => {
    let targetRecordId = input.recordId ?? null;
    let matchedByKey = false;

    if (!targetRecordId && dedupedKeys.length > 0) {
      const existingKey = await tx.collectionRecordKey.findFirst({
        where: {
          spaceId: actor.spaceId,
          collectionId: collection.id,
          OR: dedupedKeys.map((k) => ({ kind: k.kind, value: k.value })),
        },
        select: { recordId: true },
      });
      if (existingKey) {
        targetRecordId = existingKey.recordId;
        matchedByKey = true;
      }
    }

    let recordRow: {
      id: string;
      collectionId: string;
      spaceId: string;
      values: unknown;
      startsAt: Date | null;
      endsAt: Date | null;
      allDay: boolean;
      createdByBotId: string | null;
      createdByUserId: string | null;
      archivedAt: Date | null;
      createdAt: Date;
      updatedAt: Date;
    };

    let previousValues: Record<string, unknown> | null = null;

    if (targetRecordId) {
      await tx.$queryRaw`
        SELECT "id" FROM "collection_records"
        WHERE "id" = ${targetRecordId} AND "spaceId" = ${actor.spaceId} AND "collectionId" = ${collection.id}
        FOR UPDATE
      `;
      const existing = await tx.collectionRecord.findFirst({
        where: {
          id: targetRecordId,
          spaceId: actor.spaceId,
          collectionId: collection.id,
        },
      });
      if (!existing) throw new ClientError("NOT_FOUND", "Record not found");
      previousValues = readRecordValues(existing.id, existing.values);
      const nextStartsAt =
        input.startsAt !== undefined
          ? input.startsAt
            ? new Date(input.startsAt)
            : null
          : existing.startsAt;
      const nextEndsAt =
        input.endsAt !== undefined
          ? input.endsAt
            ? new Date(input.endsAt)
            : null
          : existing.endsAt;
      if (nextStartsAt && nextEndsAt && nextEndsAt.getTime() < nextStartsAt.getTime()) {
        throw new ClientError("BAD_REQUEST", "End date must not precede start date");
      }
      const mergedValues = {
        ...previousValues,
        ...parsed.values,
      };
      recordRow = await tx.collectionRecord.update({
        where: { id: existing.id },
        data: {
          values: mergedValues as Prisma.InputJsonValue,
          ...(input.startsAt !== undefined ? { startsAt: nextStartsAt } : {}),
          ...(input.endsAt !== undefined ? { endsAt: nextEndsAt } : {}),
          ...(input.allDay !== undefined ? { allDay: input.allDay } : {}),
          ...(matchedByKey || input.unarchive ? { archivedAt: null } : {}),
        },
      });
    } else {
      const created = parseRecordValues(fields, input.values, { creating: true });
      const nextStartsAt = input.startsAt ? new Date(input.startsAt) : null;
      const nextEndsAt = input.endsAt ? new Date(input.endsAt) : null;
      if (nextStartsAt && nextEndsAt && nextEndsAt.getTime() < nextStartsAt.getTime()) {
        throw new ClientError("BAD_REQUEST", "End date must not precede start date");
      }
      recordRow = await tx.collectionRecord.create({
        data: {
          ...(newRecordId ? { id: newRecordId } : {}),
          spaceId: actor.spaceId,
          collectionId: collection.id,
          values: created.values as Prisma.InputJsonValue,
          startsAt: nextStartsAt,
          endsAt: nextEndsAt,
          allDay: input.allDay ?? false,
          createdByBotId: actor.botId ?? null,
          createdByUserId: actor.botId ? null : (actor.authorUserId ?? actor.userId),
        },
      });
    }

    if (input.keys !== undefined) {
      let keysToInsert = dedupedKeys;
      if (input.recordId) {
        await tx.collectionRecordKey.deleteMany({
          where: { spaceId: actor.spaceId, recordId: recordRow.id },
        });
      } else if (matchedByKey && dedupedKeys.length > 0) {
        const existingKeys = await tx.collectionRecordKey.findMany({
          where: { spaceId: actor.spaceId, recordId: recordRow.id },
          select: { kind: true, value: true },
        });
        const existingSet = new Set(existingKeys.map((k) => `${k.kind}\0${k.value}`));
        keysToInsert = dedupedKeys.filter((k) => !existingSet.has(`${k.kind}\0${k.value}`));
      }
      if (keysToInsert.length > 0) {
        try {
          await tx.collectionRecordKey.createMany({
            data: keysToInsert.map((k) => ({
              spaceId: actor.spaceId,
              collectionId: collection.id,
              recordId: recordRow.id,
              kind: k.kind,
              value: k.value,
            })),
          });
        } catch (error) {
          if (isUniqueViolation(error)) {
            throw new ClientError("CONFLICT", "Another record already uses one of these keys");
          }
          throw error;
        }
      }
    }

    if (Object.keys(relations).length > 0) {
      const relationFields = new Map(
        fields.filter((f) => f.type === "relation").map((f) => [f.id, f]),
      );
      for (const [fieldId, targetIds] of Object.entries(relations)) {
        const field = relationFields.get(fieldId);
        if (!field) {
          throw new ClientError("BAD_REQUEST", `Unknown relation field "${fieldId}"`);
        }
        const uniqueTargets = [...new Set(targetIds)].filter((id) => id !== recordRow.id);
        if (uniqueTargets.length > 0) {
          const validTargets = await tx.collectionRecord.findMany({
            where: {
              id: { in: uniqueTargets },
              spaceId: actor.spaceId,
              archivedAt: null,
              ...(field.targetCollectionId ? { collectionId: field.targetCollectionId } : {}),
              collection: {
                ...collectionVisibilityWhere(actor),
                archivedAt: null,
              },
            },
            select: { id: true },
          });
          if (validTargets.length !== uniqueTargets.length) {
            throw new ClientError(
              "BAD_REQUEST",
              `One or more linked records for "${field.name}" are invalid`,
            );
          }
          await tx.collectionRecordRelation.deleteMany({
            where: { spaceId: actor.spaceId, fromRecordId: recordRow.id, fieldId },
          });
          await tx.collectionRecordRelation.createMany({
            data: validTargets.map((target) => ({
              spaceId: actor.spaceId,
              fromRecordId: recordRow.id,
              fieldId,
              toRecordId: target.id,
            })),
            skipDuplicates: true,
          });
        } else {
          await tx.collectionRecordRelation.deleteMany({
            where: { spaceId: actor.spaceId, fromRecordId: recordRow.id, fieldId },
          });
        }
      }
    }

    const keys = await tx.collectionRecordKey.findMany({
      where: { spaceId: actor.spaceId, recordId: recordRow.id },
      select: { kind: true, value: true },
      orderBy: [{ kind: "asc" }, { value: "asc" }],
    });

    return {
      record: toCollectionRecordDto({ ...recordRow, keys }),
      previousValues,
    };
  });

  await events?.publishSpaceChange?.(actor.spaceId, "collections");
  await onChange?.({
    action: saved.previousValues ? "updated" : "created",
    collectionId: collection.id,
    collectionName: collection.name,
    memberUserId: collection.memberUserId,
    record: saved.record,
    previousValues: saved.previousValues,
    fields,
  });
  return saved.record;
}

export async function archiveCollectionRecord(
  prisma: PrismaClient,
  actor: CollectionActor,
  collectionId: string,
  recordId: string,
  archived = true,
  events?: ThreadEvents,
): Promise<CollectionRecord> {
  await requireVisibleCollection(prisma, actor, collectionId, { forWrite: true });
  const existing = await prisma.collectionRecord.findFirst({
    where: { id: recordId, spaceId: actor.spaceId, collectionId },
    select: { id: true },
  });
  if (!existing) throw new ClientError("NOT_FOUND", "Record not found");

  const updated = await prisma.collectionRecord.update({
    where: { id: existing.id },
    data: { archivedAt: archived ? new Date() : null },
    include: {
      keys: { select: { kind: true, value: true }, orderBy: [{ kind: "asc" }, { value: "asc" }] },
    },
  });
  await events?.publishSpaceChange?.(actor.spaceId, "collections");
  return toCollectionRecordDto(updated);
}

export async function listCollectionRecordRelations(
  prisma: PrismaClient,
  actor: CollectionActor,
  collectionId: string,
  recordId: string,
  page?: { limit: number; offset: number },
): Promise<CollectionRecordRelationLink[]> {
  await requireVisibleCollection(prisma, actor, collectionId);
  const record = await prisma.collectionRecord.findFirst({
    where: { id: recordId, spaceId: actor.spaceId, collectionId },
    select: { id: true },
  });
  if (!record) throw new ClientError("NOT_FOUND", "Record not found");

  // Filter before pagination so hidden and archived records never occupy a slot.
  const visible = {
    spaceId: actor.spaceId,
    archivedAt: null,
    collection: { ...collectionVisibilityWhere(actor), archivedAt: null },
  };
  const select = {
    id: true,
    values: true,
    collection: { select: { id: true, name: true, fields: true } },
  } as const;
  const from = { spaceId: actor.spaceId, fromRecordId: record.id, toRecord: visible };
  // Pages cross from outgoing to incoming links in that order.
  const outgoingCount = page?.offset
    ? await prisma.collectionRecordRelation.count({ where: from })
    : 0;
  const [outgoing, incoming] = await Promise.all([
    prisma.collectionRecordRelation.findMany({
      where: from,
      orderBy: [{ fieldId: "asc" }, { toRecordId: "asc" }],
      skip: page?.offset,
      take: page?.limit,
      select: { fieldId: true, toRecord: { select } },
    }),
    prisma.collectionRecordRelation.findMany({
      where: { spaceId: actor.spaceId, toRecordId: record.id, fromRecord: visible },
      orderBy: [{ fromRecordId: "asc" }, { fieldId: "asc" }],
      skip: page ? Math.max(0, page.offset - outgoingCount) : undefined,
      take: page?.limit,
      select: { fieldId: true, fromRecord: { select } },
    }),
  ]);
  const links: CollectionRecordRelationLink[] = [];
  function append(
    fieldId: string,
    direction: "outgoing" | "incoming",
    target: (typeof outgoing)[number]["toRecord"],
  ) {
    const fields = readCollectionFields(target.collection.id, target.collection.fields);
    links.push({
      fieldId,
      direction,
      recordId: target.id,
      collectionId: target.collection.id,
      collectionName: target.collection.name,
      title: recordDisplayTitle(fields, readRecordValues(target.id, target.values)),
    });
  }
  for (const rel of outgoing) append(rel.fieldId, "outgoing", rel.toRecord);
  for (const rel of incoming) {
    if (page && links.length >= page.limit) break;
    append(rel.fieldId, "incoming", rel.fromRecord);
  }
  return links;
}

export async function listCollectionRecordActivities(
  prisma: PrismaClient,
  actor: CollectionActor,
  collectionId: string,
  recordId: string,
): Promise<CollectionRecordActivity[]> {
  await requireVisibleCollection(prisma, actor, collectionId);
  const record = await prisma.collectionRecord.findFirst({
    where: { id: recordId, spaceId: actor.spaceId, collectionId },
    select: { id: true },
  });
  if (!record) throw new ClientError("NOT_FOUND", "Record not found");

  const rows = await prisma.collectionRecordActivity.findMany({
    where: {
      spaceId: actor.spaceId,
      recordId: record.id,
      ...(actor.spaceOnly
        ? { memberUserId: null }
        : { OR: [{ memberUserId: null }, { memberUserId: actor.userId }] }),
    },
    orderBy: [{ occurredAt: "desc" }],
    take: 100,
  });

  return rows.map((row) => ({
    id: row.id,
    recordId: row.recordId,
    kind: row.kind,
    sourceId: row.sourceId,
    occurredAt: row.occurredAt.toISOString(),
    createdAt: row.createdAt.toISOString(),
  }));
}
