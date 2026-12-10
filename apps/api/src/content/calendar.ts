import type { CalendarSource } from "@rakazo/adapter-kit";
import type {
  Actor,
  CalendarEntry,
  CalendarRangeInput,
  CreateCalendarEntryInput,
  UpdateCalendarEntryInput,
} from "@rakazo/contracts";
import { ClientError } from "@rakazo/core";
import type { PrismaClient, ThreadEvents } from "@rakazo/db";
import {
  createWorkspaceCalendarEntry,
  deleteWorkspaceCalendarEntry,
  listWorkspaceCalendarRange,
  updateWorkspaceCalendarEntry,
} from "@rakazo/db";

async function requireSpaceMembership(prisma: PrismaClient, actor: Actor) {
  const member = await prisma.spaceMember.findUnique({
    where: { spaceId_userId: { spaceId: actor.spaceId, userId: actor.userId } },
    select: { userId: true },
  });
  if (!member) throw new ClientError("FORBIDDEN", "Not a member of this Space");
}

export async function listCalendarRange(
  prisma: PrismaClient,
  actor: Actor,
  input: CalendarRangeInput,
  extraSources: readonly CalendarSource[] = [],
): Promise<CalendarEntry[]> {
  await requireSpaceMembership(prisma, actor);
  return listWorkspaceCalendarRange(
    prisma,
    actor,
    {
      from: new Date(input.from),
      to: new Date(input.to),
      includeCancelled: input.includeCancelled,
    },
    extraSources,
  );
}

export async function createCalendarEntry(
  prisma: PrismaClient,
  actor: Actor,
  input: CreateCalendarEntryInput,
  events?: ThreadEvents,
): Promise<CalendarEntry> {
  await requireSpaceMembership(prisma, actor);
  return createWorkspaceCalendarEntry(prisma, actor, input, { events });
}

export async function updateCalendarEntry(
  prisma: PrismaClient,
  actor: Actor,
  input: UpdateCalendarEntryInput,
  events?: ThreadEvents,
): Promise<CalendarEntry> {
  await requireSpaceMembership(prisma, actor);
  return updateWorkspaceCalendarEntry(prisma, actor, input, events);
}

export async function deleteCalendarEntry(
  prisma: PrismaClient,
  actor: Actor,
  recordId: string,
  events?: ThreadEvents,
): Promise<{ ok: true }> {
  await requireSpaceMembership(prisma, actor);
  return deleteWorkspaceCalendarEntry(prisma, actor, recordId, events);
}
