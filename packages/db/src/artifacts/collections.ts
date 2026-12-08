import type {
  Collection,
  CollectionField,
  CollectionRecord,
  CollectionRecordActivity,
  CollectionRecordKeyInput,
  CollectionRecordKeyKind,
  CollectionRecordRelationLink,
  CollectionView,
  CreateCollectionInput,
  ListCollectionRecordsInput,
  SaveCollectionRecordInput,
  UpdateCollectionInput,
} from "@rakazo/contracts";
import {
  CollectionFieldSchema,
  CollectionRecordKeyKindSchema,
  CollectionRecordValuesSchema,
  CollectionViewSchema,
  PageIconColorSchema,
} from "@rakazo/contracts";
import { ClientError } from "@rakazo/core";
import * as z from "zod";
import { readJsonColumn } from "../database/json-column.js";
import { isUniqueViolation } from "../database/prisma-errors.js";
import type { Prisma, PrismaClient } from "../generated/prisma/client.js";
import type { ThreadEvents } from "../threads/events.js";

const CollectionFieldsArraySchema = z.array(CollectionFieldSchema);
const CollectionViewsArraySchema = z.array(CollectionViewSchema);

export interface CollectionActor {
  spaceId: string;
  userId: string;
  botId?: string | null;
  spaceOnly?: boolean;
}

export const CALENDAR_COLLECTION_KIND = "calendar";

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
    case "domain":
      return trimmed
        .toLowerCase()
        .replace(/^https?:\/\//, "")
        .replace(/^www\./, "")
        .replace(/\/.*$/, "");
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

function stripDisallowedRecordValues(
  fields: readonly CollectionField[],
  values: Record<string, unknown>,
): Record<string, unknown> {
  const relationFieldIds = new Set(fields.filter((f) => f.type === "relation").map((f) => f.id));
  const out: Record<string, unknown> = {};
  for (const [key, val] of Object.entries(values)) {
    // Calendar timestamps live only on CollectionRecord columns; relations live only in CollectionRecordRelation.
    if (key === "startsAt" || key === "endsAt" || key === "allDay") continue;
    if (relationFieldIds.has(key)) continue;
    out[key] = val;
  }
  return out;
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

async function requireVisibleCollection(
  prisma: PrismaClient,
  actor: CollectionActor,
  collectionId: string,
) {
  const row = await prisma.collection.findFirst({
    where: {
      id: collectionId,
      ...collectionVisibilityWhere(actor),
    },
  });
  if (!row) throw new ClientError("NOT_FOUND", "Collection not found");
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
    prisma.sidebarPin.findMany({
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
    prisma.sidebarPin.findFirst({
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
  const memberUserId = input.memberOnly && !actor.spaceOnly ? actor.userId : null;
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
  await requireVisibleCollection(prisma, actor, input.collectionId);
  const row = await prisma.collection.update({
    where: { id: input.collectionId },
    data: {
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
  await requireVisibleCollection(prisma, actor, collectionId);
  const row = await prisma.collection.update({
    where: { id: collectionId },
    data: { archivedAt: archived ? new Date() : null },
    include: {
      _count: {
        select: { records: { where: { archivedAt: null } } },
      },
    },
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
  await requireVisibleCollection(prisma, actor, input.collectionId);
  const rows = await prisma.collectionRecord.findMany({
    where: {
      spaceId: actor.spaceId,
      collectionId: input.collectionId,
      ...(input.includeArchived ? {} : { archivedAt: null }),
    },
    include: {
      keys: {
        select: { kind: true, value: true },
        orderBy: [{ kind: "asc" }, { value: "asc" }],
      },
    },
    orderBy: [{ updatedAt: "desc" }],
    take: input.limit ?? 200,
  });

  const records = rows.map(toCollectionRecordDto);
  const query = input.query?.trim().toLowerCase();
  if (!query) return records;

  return records.filter((record) => {
    for (const val of Object.values(record.values)) {
      if (typeof val === "string" && val.toLowerCase().includes(query)) return true;
      if (Array.isArray(val) && val.some((item) => typeof item === "string" && item.toLowerCase().includes(query))) {
        return true;
      }
    }
    return record.keys.some((k) => k.value.toLowerCase().includes(query));
  });
}

export async function saveCollectionRecord(
  prisma: PrismaClient,
  actor: CollectionActor,
  input: SaveCollectionRecordInput,
  events?: ThreadEvents,
): Promise<CollectionRecord> {
  const collection = await requireVisibleCollection(prisma, actor, input.collectionId);
  const fields = readCollectionFields(collection.id, collection.fields);
  const sanitizedValues = stripDisallowedRecordValues(fields, input.values);

  const normalizedKeys = (input.keys ?? []).map((k) => ({
    kind: k.kind,
    value: normalizeCollectionRecordKey(k.kind, k.value),
  }));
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

    if (targetRecordId) {
      const existing = await tx.collectionRecord.findFirst({
        where: {
          id: targetRecordId,
          spaceId: actor.spaceId,
          collectionId: collection.id,
        },
      });
      if (!existing) throw new ClientError("NOT_FOUND", "Record not found");
      const mergedValues = {
        ...readRecordValues(existing.id, existing.values),
        ...sanitizedValues,
      };
      recordRow = await tx.collectionRecord.update({
        where: { id: existing.id },
        data: {
          values: mergedValues as Prisma.InputJsonValue,
          ...(input.startsAt !== undefined
            ? { startsAt: input.startsAt ? new Date(input.startsAt) : null }
            : {}),
          ...(input.endsAt !== undefined
            ? { endsAt: input.endsAt ? new Date(input.endsAt) : null }
            : {}),
          ...(input.allDay !== undefined ? { allDay: input.allDay } : {}),
          ...(matchedByKey || input.unarchive ? { archivedAt: null } : {}),
        },
      });
    } else {
      recordRow = await tx.collectionRecord.create({
        data: {
          spaceId: actor.spaceId,
          collectionId: collection.id,
          values: sanitizedValues as Prisma.InputJsonValue,
          startsAt: input.startsAt ? new Date(input.startsAt) : null,
          endsAt: input.endsAt ? new Date(input.endsAt) : null,
          allDay: input.allDay ?? false,
          createdByBotId: actor.botId ?? null,
          createdByUserId: actor.botId ? null : actor.userId,
        },
      });
    }

    if (input.keys !== undefined) {
      await tx.collectionRecordKey.deleteMany({
        where: { spaceId: actor.spaceId, recordId: recordRow.id },
      });
      if (dedupedKeys.length > 0) {
        try {
          await tx.collectionRecordKey.createMany({
            data: dedupedKeys.map((k) => ({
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

    if (input.relations !== undefined) {
      for (const [fieldId, targetIds] of Object.entries(input.relations)) {
        const uniqueTargets = [...new Set(targetIds)].filter((id) => id !== recordRow.id);
        await tx.collectionRecordRelation.deleteMany({
          where: { spaceId: actor.spaceId, fromRecordId: recordRow.id, fieldId },
        });
        if (uniqueTargets.length > 0) {
          const validTargets = await tx.collectionRecord.findMany({
            where: {
              id: { in: uniqueTargets },
              spaceId: actor.spaceId,
              collection: collectionVisibilityWhere(actor),
            },
            select: { id: true },
          });
          if (validTargets.length > 0) {
            await tx.collectionRecordRelation.createMany({
              data: validTargets.map((target) => ({
                spaceId: actor.spaceId,
                fromRecordId: recordRow.id,
                fieldId,
                toRecordId: target.id,
              })),
              skipDuplicates: true,
            });
          }
        }
      }
    }

    const keys = await tx.collectionRecordKey.findMany({
      where: { spaceId: actor.spaceId, recordId: recordRow.id },
      select: { kind: true, value: true },
      orderBy: [{ kind: "asc" }, { value: "asc" }],
    });

    return toCollectionRecordDto({ ...recordRow, keys });
  });

  await events?.publishSpaceChange?.(actor.spaceId, "collections");
  return saved;
}

export async function archiveCollectionRecord(
  prisma: PrismaClient,
  actor: CollectionActor,
  collectionId: string,
  recordId: string,
  archived = true,
  events?: ThreadEvents,
): Promise<CollectionRecord> {
  await requireVisibleCollection(prisma, actor, collectionId);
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
): Promise<CollectionRecordRelationLink[]> {
  await requireVisibleCollection(prisma, actor, collectionId);
  const record = await prisma.collectionRecord.findFirst({
    where: { id: recordId, spaceId: actor.spaceId, collectionId },
    select: { id: true },
  });
  if (!record) throw new ClientError("NOT_FOUND", "Record not found");

  const [outgoing, incoming] = await Promise.all([
    prisma.collectionRecordRelation.findMany({
      where: { spaceId: actor.spaceId, fromRecordId: record.id },
      include: {
        toRecord: {
          include: {
            collection: {
              select: {
                id: true,
                name: true,
                fields: true,
                archivedAt: true,
                memberUserId: true,
              },
            },
          },
        },
      },
    }),
    prisma.collectionRecordRelation.findMany({
      where: { spaceId: actor.spaceId, toRecordId: record.id },
      include: {
        fromRecord: {
          include: {
            collection: {
              select: {
                id: true,
                name: true,
                fields: true,
                archivedAt: true,
                memberUserId: true,
              },
            },
          },
        },
      },
    }),
  ]);

  const links: CollectionRecordRelationLink[] = [];
  for (const rel of outgoing) {
    const target = rel.toRecord;
    if (
      target.archivedAt ||
      target.collection.archivedAt ||
      (target.collection.memberUserId !== null &&
        (actor.spaceOnly || target.collection.memberUserId !== actor.userId))
    ) {
      continue;
    }
    const targetFields = readCollectionFields(target.collection.id, target.collection.fields);
    links.push({
      fieldId: rel.fieldId,
      direction: "outgoing",
      recordId: target.id,
      collectionId: target.collection.id,
      collectionName: target.collection.name,
      title: recordDisplayTitle(targetFields, readRecordValues(target.id, target.values)),
    });
  }
  for (const rel of incoming) {
    const source = rel.fromRecord;
    if (
      source.archivedAt ||
      source.collection.archivedAt ||
      (source.collection.memberUserId !== null &&
        (actor.spaceOnly || source.collection.memberUserId !== actor.userId))
    ) {
      continue;
    }
    const sourceFields = readCollectionFields(source.collection.id, source.collection.fields);
    links.push({
      fieldId: rel.fieldId,
      direction: "incoming",
      recordId: source.id,
      collectionId: source.collection.id,
      collectionName: source.collection.name,
      title: recordDisplayTitle(sourceFields, readRecordValues(source.id, source.values)),
    });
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
