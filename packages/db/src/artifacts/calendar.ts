import type { CalendarRangeQuery, CalendarSource } from "@rakazo/adapter-kit";
import type {
  CalendarEntry,
  CalendarEntryStatus,
  CreateCalendarEntryInput,
  UpdateCalendarEntryInput,
} from "@rakazo/contracts";
import { CalendarEntryStatusSchema } from "@rakazo/contracts";
import { calendarOccurrences, ClientError } from "@rakazo/core";
import type { Prisma, PrismaClient } from "../generated/prisma/client.js";
import type { ThreadEvents } from "../threads/events.js";
import type { CollectionActor } from "./collections.js";
import {
  CALENDAR_COLLECTION_KIND,
  DEFAULT_CALENDAR_FIELDS,
  DEFAULT_CALENDAR_VIEWS,
  ensureSystemCollection,
  readCollectionFields,
  readRecordValues,
  recordDisplayTitle,
} from "./collections.js";

const MAX_CALENDAR_RANGE_MS = 186 * 24 * 60 * 60 * 1000;
const MAX_CALENDAR_ROUTINES = 200;
const MAX_ROUTINE_OCCURRENCES = 500;

function memberVisibilityFilter(actor: { userId: string; spaceOnly?: boolean }) {
  return actor.spaceOnly
    ? { memberUserId: null }
    : { OR: [{ memberUserId: null }, { memberUserId: actor.userId }] };
}

function parseEntryStatus(raw: unknown): CalendarEntryStatus | null {
  const parsed = CalendarEntryStatusSchema.safeParse(raw);
  return parsed.success ? parsed.data : null;
}

function recordToCalendarEntry(
  record: {
    id: string;
    collectionId: string;
    values: unknown;
    startsAt: Date;
    endsAt: Date | null;
    allDay: boolean;
  },
  collectionFields: unknown,
): CalendarEntry {
  const fields = readCollectionFields(record.collectionId, collectionFields);
  const values = readRecordValues(record.id, record.values);
  const status = parseEntryStatus(values.status);
  const notes = typeof values.notes === "string" && values.notes.trim() ? values.notes : null;
  return {
    id: `rec:${record.id}`,
    source: "collection",
    title: recordDisplayTitle(fields, values),
    startsAt: record.startsAt.toISOString(),
    endsAt: record.endsAt ? record.endsAt.toISOString() : null,
    allDay: record.allDay,
    status,
    notes,
    editable: true,
    collectionId: record.collectionId,
    recordId: record.id,
    routineId: null,
    botId: null,
    meetingSessionId: null,
  };
}

function createCollectionRecordsCalendarSource(prisma: PrismaClient): CalendarSource {
  return {
    id: "collection_records",
    async listEntries(query: CalendarRangeQuery): Promise<CalendarEntry[]> {
      const rows = await prisma.collectionRecord.findMany({
        where: {
          spaceId: query.spaceId,
          archivedAt: null,
          startsAt: { not: null, lt: query.to },
          OR: [
            { endsAt: { gte: query.from } },
            { endsAt: null, startsAt: { gte: query.from } },
          ],
          collection: {
            archivedAt: null,
            ...memberVisibilityFilter(query),
          },
        },
        include: {
          collection: {
            select: { id: true, fields: true },
          },
        },
        orderBy: [{ startsAt: "asc" }],
        take: 500,
      });

      const entries: CalendarEntry[] = [];
      for (const row of rows) {
        if (!row.startsAt) continue;
        const entry = recordToCalendarEntry(
          { ...row, startsAt: row.startsAt },
          row.collection.fields,
        );
        if (!query.includeCancelled && entry.status === "cancelled") continue;
        entries.push(entry);
      }
      return entries;
    },
  };
}

function createRoutinesCalendarSource(prisma: PrismaClient): CalendarSource {
  return {
    id: "routines",
    async listEntries(query: CalendarRangeQuery): Promise<CalendarEntry[]> {
      const routines = await prisma.routine.findMany({
        where: {
          spaceId: query.spaceId,
          active: true,
          crons: { isEmpty: false },
          ...memberVisibilityFilter(query),
        },
        take: MAX_CALENDAR_ROUTINES,
        select: {
          id: true,
          botId: true,
          name: true,
          crons: true,
          timezone: true,
          active: true,
          nextRunAt: true,
          endsAt: true,
        },
      });

      const entries: CalendarEntry[] = [];
      for (const routine of routines) {
        const remaining = MAX_ROUTINE_OCCURRENCES - entries.length;
        if (remaining <= 0) break;
        const occurrences = calendarOccurrences(routine, query.from, query.to, remaining);
        for (const occ of occurrences) {
          entries.push({
            id: `routine:${occ.routineId}:${occ.startsAt.toISOString()}`,
            source: "routine",
            title: occ.title,
            startsAt: occ.startsAt.toISOString(),
            endsAt: null,
            allDay: false,
            status: null,
            notes: null,
            editable: false,
            collectionId: null,
            recordId: null,
            routineId: occ.routineId,
            botId: occ.botId,
            meetingSessionId: null,
          });
        }
      }
      return entries;
    },
  };
}

function createMeetingsCalendarSource(prisma: PrismaClient): CalendarSource {
  return {
    id: "meetings",
    async listEntries(query: CalendarRangeQuery): Promise<CalendarEntry[]> {
      const [sessions, bookings] = await Promise.all([
        prisma.meetingSession.findMany({
          where: {
            spaceId: query.spaceId,
            userId: query.userId,
            scheduledFor: { gte: query.from, lt: query.to },
          },
          select: {
            id: true,
            botId: true,
            platform: true,
            status: true,
            scheduledFor: true,
            closedAt: true,
          },
          orderBy: [{ scheduledFor: "asc" }],
          take: 200,
        }),
        prisma.meetingCalendarBooking.findMany({
          where: {
            startsAt: { gte: query.from, lt: query.to },
            connection: {
              spaceId: query.spaceId,
              userId: query.userId,
            },
          },
          select: {
            connectionId: true,
            eventId: true,
            sessionId: true,
            startsAt: true,
          },
          orderBy: [{ startsAt: "asc" }],
          take: 200,
        }),
      ]);

      const entries: CalendarEntry[] = [];
      const seenSessionIds = new Set<string>();

      for (const session of sessions) {
        if (!session.scheduledFor) continue;
        seenSessionIds.add(session.id);
        entries.push({
          id: `meeting:${session.id}`,
          source: "meeting",
          title: `Meeting (${session.platform})`,
          startsAt: session.scheduledFor.toISOString(),
          endsAt: session.closedAt ? session.closedAt.toISOString() : null,
          allDay: false,
          status: session.status === "ended" || session.status === "closed" ? "done" : "planned",
          notes: null,
          editable: false,
          collectionId: null,
          recordId: null,
          routineId: null,
          botId: session.botId,
          meetingSessionId: session.id,
        });
      }

      for (const booking of bookings) {
        if (seenSessionIds.has(booking.sessionId)) continue;
        entries.push({
          id: `booking:${booking.connectionId}:${booking.eventId}`,
          source: "meeting_booking",
          title: "Scheduled meeting",
          startsAt: booking.startsAt.toISOString(),
          endsAt: null,
          allDay: false,
          status: "planned",
          notes: null,
          editable: false,
          collectionId: null,
          recordId: null,
          routineId: null,
          botId: null,
          meetingSessionId: booking.sessionId,
        });
      }

      return entries;
    },
  };
}

async function mergeCalendarSources(
  sources: readonly CalendarSource[],
  query: CalendarRangeQuery,
): Promise<CalendarEntry[]> {
  const results = await Promise.all(sources.map((source) => source.listEntries(query)));
  const merged = results.flat();
  merged.sort((a, b) => {
    const diff = new Date(a.startsAt).getTime() - new Date(b.startsAt).getTime();
    if (diff !== 0) return diff;
    if (a.allDay !== b.allDay) return a.allDay ? -1 : 1;
    return a.title.localeCompare(b.title);
  });
  return merged;
}

export async function listWorkspaceCalendarRange(
  prisma: PrismaClient,
  actor: CollectionActor,
  input: { from: Date; to: Date; includeCancelled?: boolean },
  extraSources: readonly CalendarSource[] = [],
): Promise<CalendarEntry[]> {
  const span = input.to.getTime() - input.from.getTime();
  if (span <= 0) {
    throw new ClientError("BAD_REQUEST", "Calendar range end must be after start");
  }
  if (span > MAX_CALENDAR_RANGE_MS) {
    throw new ClientError("BAD_REQUEST", "Calendar range must be at most 186 days");
  }
  const sources: CalendarSource[] = [
    createCollectionRecordsCalendarSource(prisma),
    createRoutinesCalendarSource(prisma),
    createMeetingsCalendarSource(prisma),
    ...extraSources,
  ];
  return mergeCalendarSources(sources, {
    spaceId: actor.spaceId,
    userId: actor.userId,
    spaceOnly: actor.spaceOnly,
    from: input.from,
    to: input.to,
    includeCancelled: input.includeCancelled,
  });
}

export async function createWorkspaceCalendarEntry(
  prisma: PrismaClient,
  actor: CollectionActor,
  input: CreateCalendarEntryInput,
  options?: { memberUserId?: string | null; events?: ThreadEvents },
): Promise<CalendarEntry> {
  const calendarCollection = await ensureSystemCollection(prisma, actor, {
    kind: CALENDAR_COLLECTION_KIND,
    name: "Calendar",
    icon: "calendar",
    memberUserId: options?.memberUserId ?? null,
    fields: DEFAULT_CALENDAR_FIELDS,
    views: DEFAULT_CALENDAR_VIEWS,
  });

  const startsAt = new Date(input.startsAt);
  const endsAt = input.endsAt ? new Date(input.endsAt) : null;
  if (endsAt && endsAt.getTime() < startsAt.getTime()) {
    throw new ClientError("BAD_REQUEST", "End time must be after start time");
  }

  const values: Record<string, unknown> = {
    title: input.title,
    status: input.status ?? "planned",
    ...(input.notes ? { notes: input.notes } : {}),
  };

  const row = await prisma.collectionRecord.create({
    data: {
      spaceId: actor.spaceId,
      collectionId: calendarCollection.id,
      values: values as Prisma.InputJsonValue,
      startsAt,
      endsAt,
      allDay: input.allDay ?? false,
      createdByBotId: actor.botId ?? null,
      createdByUserId: actor.botId ? null : actor.userId,
    },
  });

  await options?.events?.publishSpaceChange?.(actor.spaceId, "collections");
  return recordToCalendarEntry({ ...row, startsAt }, calendarCollection.fields);
}

export async function updateWorkspaceCalendarEntry(
  prisma: PrismaClient,
  actor: CollectionActor,
  input: UpdateCalendarEntryInput,
  events?: ThreadEvents,
): Promise<CalendarEntry> {
  const existing = await prisma.collectionRecord.findFirst({
    where: {
      id: input.recordId,
      spaceId: actor.spaceId,
      archivedAt: null,
      collection: {
        archivedAt: null,
        ...memberVisibilityFilter(actor),
      },
    },
    include: {
      collection: { select: { id: true, fields: true } },
    },
  });
  if (!existing) throw new ClientError("NOT_FOUND", "Calendar entry not found");

  const nextStartsAt = input.startsAt !== undefined ? new Date(input.startsAt) : existing.startsAt;
  const nextEndsAt =
    input.endsAt !== undefined ? (input.endsAt ? new Date(input.endsAt) : null) : existing.endsAt;
  if (!nextStartsAt) {
    throw new ClientError("BAD_REQUEST", "Calendar entry requires a start time");
  }
  if (nextEndsAt && nextEndsAt.getTime() < nextStartsAt.getTime()) {
    throw new ClientError("BAD_REQUEST", "End time must be after start time");
  }

  const currentValues = readRecordValues(existing.id, existing.values);
  const nextValues: Record<string, unknown> = {
    ...currentValues,
    ...(input.title !== undefined ? { title: input.title } : {}),
    ...(input.status !== undefined ? { status: input.status } : {}),
    ...(input.notes !== undefined ? { notes: input.notes } : {}),
  };

  const updated = await prisma.collectionRecord.update({
    where: { id: existing.id },
    data: {
      values: nextValues as Prisma.InputJsonValue,
      startsAt: nextStartsAt,
      endsAt: nextEndsAt,
      ...(input.allDay !== undefined ? { allDay: input.allDay } : {}),
    },
  });

  await events?.publishSpaceChange?.(actor.spaceId, "collections");
  return recordToCalendarEntry({ ...updated, startsAt: nextStartsAt }, existing.collection.fields);
}

export async function deleteWorkspaceCalendarEntry(
  prisma: PrismaClient,
  actor: CollectionActor,
  recordId: string,
  events?: ThreadEvents,
): Promise<{ ok: true }> {
  const existing = await prisma.collectionRecord.findFirst({
    where: {
      id: recordId,
      spaceId: actor.spaceId,
      archivedAt: null,
      collection: {
        archivedAt: null,
        ...memberVisibilityFilter(actor),
      },
    },
    select: { id: true },
  });
  if (!existing) throw new ClientError("NOT_FOUND", "Calendar entry not found");

  await prisma.collectionRecord.update({
    where: { id: existing.id },
    data: { archivedAt: new Date() },
  });
  await events?.publishSpaceChange?.(actor.spaceId, "collections");
  return { ok: true };
}
