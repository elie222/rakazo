import { createHash, randomUUID } from "node:crypto";
import type {
  Actor,
  NativeDeviceOperation as Operation,
  NativeCalendarRequest as Request,
  CalendarResponse as Response,
} from "@rakazo/contracts";
import {
  CalendarResponse,
  CalendarResults,
  calendarOperationSource,
  isCalendarOperation,
  MAC_DEVICE_PREFIX,
  MacMessagesResults,
  MailResults,
  NATIVE_CALENDAR_WINDOW_MS,
  NATIVE_DEVICE_START_WINDOW_MS,
  NATIVE_DEVICE_WRITES,
  NativeDeviceOperation,
  NativeDeviceResults,
  NotesResults,
  nativeDeviceApp,
  PhoneAlarmResults,
} from "@rakazo/contracts";
import { deadlineSignal, sanitizeJsonValue } from "@rakazo/core";
import type { SealedBoxKey } from "@rakazo/core/node/sealed-box";
import { createSealedBoxKey, sealTo } from "@rakazo/core/node/sealed-box";
import type { NativeCalendarRequest, PrismaClient, RunLease, ThreadEvents } from "@rakazo/db";
import {
  assertRunCanWriteHistory,
  JsonColumnMismatchError,
  Prisma,
  readJsonColumn,
  reportJsonColumnOnce,
  runAsSystem,
} from "@rakazo/db";
import { bestEffort } from "@rakazo/logging";
import { calendarWriteKey } from "./calendar-write-key.js";

type Store = Pick<PrismaClient, "run" | "nativeCalendarRequest">;
type Session = Pick<Actor, "spaceId" | "userId"> & { sessionId: string };
type Device = Session & { deviceDigest: string };

export const nativeCalendarDeviceDigest = (key: string) =>
  (key.startsWith(MAC_DEVICE_PREFIX) ? MAC_DEVICE_PREFIX : "") +
  createHash("sha256").update(key).digest("hex");

type RequestId = Pick<Request, "id" | "runId" | "threadId"> & { attemptId?: string };

// After the client starts, reserve the helper's full runtime and a result round trip.
const COMPLETION_MS = 90_000 + 10_000;

export async function pruneExpiredNativeCalendarRequests(store: Store, now: Date) {
  // A running or resumable turn still needs its write record to prevent another save.
  const { count } = await runAsSystem("prune finished phone calendar requests", () =>
    store.nativeCalendarRequest.deleteMany({
      where: {
        expiresAt: { lte: now },
        run: { status: { in: ["completed", "failed", "cancelled"] } },
      },
      limit: 1_000,
    }),
  );
  return count;
}

export function nativeCalendarScope({ spaceId, userId, sessionId }: Session) {
  return `native-calendar:${createHash("sha256")
    .update(JSON.stringify([spaceId, userId, sessionId]))
    .digest("hex")}`;
}

/** One-to-one chats in a shared Space are readable by other members. */
function privateDeviceRun(userId: string): Prisma.RunWhereInput {
  return {
    userId,
    status: "running",
    leaseOwner: { not: null },
    leaseExpiresAt: { gt: new Date() },
    OR: [
      { trigger: "user", thread: { botId: { not: null } } },
      {
        trigger: { in: ["user", "follow_up"] },
        sourceMessage: {
          role: "user",
          authorUserId: userId,
          nativeCalendarDeviceDigest: { startsWith: MAC_DEVICE_PREFIX },
        },
      },
    ],
    routineId: null,
    delegatedFromRunId: null,
    thread: {
      userId,
      OR: [
        { botId: { not: null }, bot: { userId, archivedAt: null } },
        { botId: null, memberUserId: userId, memberBot: { userId, archivedAt: null } },
      ],
      helperBotId: null,
      groupId: null,
      externalConversationId: null,
      space: {
        deletingAt: null,
        memberships: { some: { userId }, every: { userId } },
        organization: { members: { every: { userId } } },
      },
    },
  };
}

export async function macAppsAvailable(
  store: Pick<Store, "run">,
  run: { id: string; userId: string },
  digest?: string | null,
) {
  return digest?.startsWith(MAC_DEVICE_PREFIX) ? isPrivateDeviceRun(store, run) : false;
}

export async function phoneAlarmsAvailable(
  store: Pick<Store, "run">,
  run: { id: string; userId: string },
  digest?: string | null,
) {
  return digest && !digest.startsWith(MAC_DEVICE_PREFIX) ? isPrivateDeviceRun(store, run) : false;
}

async function isPrivateDeviceRun(store: Pick<Store, "run">, run: { id: string; userId: string }) {
  return Boolean(
    await store.run.findFirst({
      where: { id: run.id, ...privateDeviceRun(run.userId) },
      select: { id: true },
    }),
  );
}

function originatingRun(session: Device, threadId?: string): Prisma.RunWhereInput {
  const { sessionId, userId, deviceDigest } = session;
  return {
    ...privateDeviceRun(userId),
    sourceMessage: {
      threadId,
      role: "user",
      authorUserId: userId,
      nativeCalendarSessionId: sessionId,
      nativeCalendarDeviceDigest: deviceDigest,
    },
  };
}

// A follow-up from another device blocks new actions and reads, but cannot undo a claimed write.
function ownSource(session: Device, threadId?: string): Prisma.RunWhereInput {
  const { sessionId, deviceDigest } = session;
  return {
    ...originatingRun(session, threadId),
    steeringMessages: {
      none: {
        message: {
          OR: [
            { nativeCalendarSessionId: null },
            { nativeCalendarSessionId: { not: sessionId } },
            { nativeCalendarDeviceDigest: null },
            { nativeCalendarDeviceDigest: { not: deviceDigest } },
          ],
        },
      },
    },
  };
}

function requestWhere(
  session: Device,
  request: RequestId,
  source = ownSource,
): Prisma.NativeCalendarRequestWhereInput {
  return {
    ...session,
    id: request.id,
    runId: request.runId,
    expiresAt: { gt: new Date() },
    run: { ...source(session, request.threadId), threadId: request.threadId },
  };
}

function requestDto(row: NativeCalendarRequest, threadId: string): Request {
  return {
    id: row.id,
    runId: row.runId,
    threadId,
    remainingMs: Math.min(
      NATIVE_CALENDAR_WINDOW_MS,
      Math.max(0, row.expiresAt.getTime() - Date.now()),
    ),
    operation: readJsonColumn(
      NativeDeviceOperation,
      row.operation,
      {
        table: "native_calendar_requests",
        column: "operation",
        id: row.id,
      },
      "reject",
    ),
  };
}

export async function pendingNativeCalendar(store: Store, session: Device, botId: string) {
  const rows = await store.nativeCalendarRequest.findMany({
    where: {
      ...session,
      status: "pending",
      expiresAt: { gt: new Date() },
      run: { ...ownSource(session), botId },
    },
    include: { run: { select: { threadId: true } } },
    orderBy: { expiresAt: "asc" },
    take: 8,
  });
  return rows.flatMap((row) => {
    try {
      return [requestDto(row, row.run.threadId)];
    } catch (error) {
      if (!(error instanceof JsonColumnMismatchError)) throw error;
      reportJsonColumnOnce("Invalid native calendar request", error.row);
      return [];
    }
  });
}

export async function claimNativeCalendar(store: Store, session: Device, request: RequestId) {
  const pending = { ...requestWhere(session, request), status: "pending" };
  const row = await store.nativeCalendarRequest.findFirst({ where: pending });
  const { attemptId } = request;
  if (row) {
    const payload = requestDto(row, request.threadId);
    const expiresAt = new Date(Date.now() + NATIVE_DEVICE_START_WINDOW_MS + COMPLETION_MS);
    const claimed = await store.nativeCalendarRequest.updateMany({
      where: { ...requestWhere(session, request), status: "pending" },
      // The encrypted result slot holds the attempt until its terminal receipt replaces it.
      data: { status: "claimed", ...(attemptId && { result: { attemptId }, expiresAt }) },
    });
    if (claimed.count) {
      if (attemptId)
        payload.remainingMs = Math.max(0, expiresAt.getTime() - Date.now() - COMPLETION_MS);
      return payload;
    }
  }
  if (!attemptId) return null;
  const existing = await store.nativeCalendarRequest.findFirst({
    where: { ...requestWhere(session, request), status: "claimed" },
  });
  if (!existing || !sameAttempt(existing, attemptId)) return null;
  const remainingMs = existing.expiresAt.getTime() - Date.now() - COMPLETION_MS;
  return remainingMs > 0 ? { ...requestDto(existing, request.threadId), remainingMs } : null;
}

function sameAttempt(row: NativeCalendarRequest, attemptId?: string) {
  const marker = row.result;
  if (marker === null) return !attemptId;
  return (
    !!attemptId &&
    typeof marker === "object" &&
    "attemptId" in marker &&
    marker.attemptId === attemptId
  );
}

export async function finishNativeCalendar(
  deps: { prisma: Store; events: ThreadEvents },
  session: Device,
  request: RequestId,
  response: Response,
) {
  const where = { ...requestWhere(session, request, originatingRun), status: "claimed" };
  const row = await deps.prisma.nativeCalendarRequest.findFirst({ where });
  if (!row || !sameAttempt(row, request.attemptId)) return false;
  const operation = requestDto(row, request.threadId).operation;
  const write = NATIVE_DEVICE_WRITES.has(operation.action);
  let accepted = true;
  if (response.status === "uncertain" && !write) response = { status: "unavailable" };
  let sealed: string | undefined;
  if (response.status === "ok") {
    const parsed = NativeDeviceResults[operation.action].safeParse(
      sanitizeJsonValue(response.data),
    );
    if (!parsed.success || !matchesNativeTarget(operation, parsed.data)) {
      // The claimed device finished. Discard the payload, but never repeat a possible write.
      accepted = false;
      response = { status: write ? "uncertain" : "unavailable" };
    } else {
      response = { status: "ok", data: parsed.data };
      if (operation.action === "get_current_location")
        sealed = sealTo(row.id, JSON.stringify(response));
    }
  }
  const updated = await deps.prisma.nativeCalendarRequest.updateMany({
    where: write ? where : { ...requestWhere(session, request), status: "claimed" },
    data: {
      status: "finished",
      operation: Prisma.DbNull,
      result: sealed ?? (response as Prisma.InputJsonValue),
    },
  });
  if (!updated.count) return false;
  await deps.events.publishSpaceChange?.(nativeCalendarScope(session), "nativeCalendar");
  return accepted;
}

function matchesNativeTarget(operation: Operation, data: unknown) {
  switch (operation.action) {
    case "create_calendar_event": {
      const result = CalendarResults.create_calendar_event.parse(data);
      const { calendar } = operation.input;
      return (
        result.calendar.source === calendar.source &&
        result.calendar.accountId === calendar.accountId &&
        result.calendar.calendarId === calendar.calendarId
      );
    }
    case "create_reminder":
    case "complete_reminder": {
      const result = CalendarResults[operation.action].parse(data);
      const { list } = operation.input;
      return (
        result.list.accountId === list.accountId &&
        result.list.listId === list.listId &&
        (operation.action !== "complete_reminder" || result.id === operation.input.reminderId)
      );
    }
    case "list_calendar_events": {
      const { calendar } = operation.input;
      const { events } = CalendarResults.list_calendar_events.parse(data);
      return events.every(
        ({ calendar: item }) =>
          item.source === calendar.source &&
          item.accountId === calendar.accountId &&
          item.calendarId === calendar.calendarId,
      );
    }
    case "list_calendars": {
      const { accountId } = operation.input;
      return CalendarResults.list_calendars
        .parse(data)
        .calendars.every(
          (calendar) =>
            calendar.source === "device" && (!accountId || calendar.accountId === accountId),
        );
    }
    case "read_note":
      return NotesResults.read_note.parse(data).id === operation.input.noteId;
    case "read_mac_mail": {
      const { messageId, mailbox, account, copyId } = MailResults.read_mac_mail.parse(data);
      return (
        messageId === operation.input.messageId &&
        (!operation.input.copyId || copyId === operation.input.copyId) &&
        mailbox === (operation.input.mailbox ?? "inbox") &&
        (!operation.input.account || account === operation.input.account)
      );
    }
    case "search_notes":
    case "create_note":
    case "search_contacts":
    case "search_mac_mail":
    case "draft_mac_mail":
    case "get_current_location":
    case "set_alarm":
    case "start_timer":
    case "list_alarms":
      return true;
    case "cancel_alarm":
      return PhoneAlarmResults.cancel_alarm.parse(data).id === operation.input.id;
    case "read_mac_messages": {
      const { chat } = operation.input;
      const { messages } = MacMessagesResults.read_mac_messages.parse(data);
      return !chat || messages.every((message) => message.chat.id === chat);
    }
    case "send_mac_message":
      return MacMessagesResults.send_mac_message.parse(data).chat === operation.input.chat;
    case "list_reminders": {
      const { list } = operation.input;
      const { lists, reminders } = CalendarResults.list_reminders.parse(data);
      return list
        ? lists.length === 1 &&
            lists[0]?.accountId === list.accountId &&
            lists[0]?.listId === list.listId
        : !reminders;
    }
  }
}

export async function requestNativeCalendar(
  { prisma, events }: { prisma: PrismaClient; events: ThreadEvents },
  run: { id: string; userId: string; spaceId: string; threadId: string },
  lease: RunLease,
  operation: Operation,
  parent: AbortSignal,
  /** The call's own effect key, for a write that may rightly repeat within a run. */
  writeKey?: string,
): Promise<Response> {
  if (isCalendarOperation(operation) && calendarOperationSource(operation) !== "device")
    return { status: "unavailable" };
  const { id: runId, userId, spaceId, threadId } = run;
  const owner = await prisma.run.findFirst({
    where: {
      ...privateDeviceRun(userId),
      id: runId,
      spaceId,
      threadId,
      sourceMessage: {
        threadId,
        role: "user",
        authorUserId: userId,
        nativeCalendarSessionId: { not: null },
      },
    },
    select: {
      sourceMessage: {
        select: {
          nativeCalendarSessionId: true,
          nativeCalendarDeviceDigest: true,
        },
      },
    },
  });
  const sessionId = owner?.sourceMessage?.nativeCalendarSessionId;
  const deviceDigest = owner?.sourceMessage?.nativeCalendarDeviceDigest;
  const app = nativeDeviceApp(operation);
  const mac = Boolean(deviceDigest?.startsWith(MAC_DEVICE_PREFIX));
  if (app && mac === (app === "alarms")) return { status: "unsupported" };
  if (!sessionId || !deviceDigest || !events.publishSpaceChange || !events.followSpaceChanges)
    return { status: "unavailable" };
  const live = await runAsSystem("verify the originating calendar session", () =>
    prisma.session.findFirst({
      where: { id: sessionId, userId, expiresAt: { gt: new Date() } },
      select: { id: true },
    }),
  );
  if (!live) return { status: "unavailable" };
  const session = { spaceId, userId, sessionId, deviceDigest };
  const write = NATIVE_DEVICE_WRITES.has(operation.action);
  // Only this waiting turn can open the fix, even if it dies before deleting the row.
  const locationKey =
    operation.action === "get_current_location" ? createSealedBoxKey() : undefined;
  const id = write
    ? (writeKey ?? calendarWriteKey(runId, operation))
    : (locationKey?.publicKey ?? randomUUID());
  const row = await prisma.$transaction(async (tx) => {
    await assertRunCanWriteHistory(tx, runId, { lease });
    if (
      !(await tx.run.findFirst({
        where: { ...ownSource(session, threadId), id: runId },
        select: { id: true },
      }))
    )
      return null;
    const existing = await tx.nativeCalendarRequest.findUnique({ where: { id } });
    if (existing) {
      return existing.sessionId === sessionId && existing.deviceDigest === deviceDigest
        ? existing
        : null;
    }
    await tx.nativeCalendarRequest.createMany({
      skipDuplicates: true,
      data: {
        ...session,
        id,
        runId,
        operation,
        status: "pending",
        expiresAt: new Date(Date.now() + NATIVE_CALENDAR_WINDOW_MS),
      },
    });
    return tx.nativeCalendarRequest.findFirst({ where: { id, sessionId, deviceDigest } });
  });
  if (!row) return { status: "unavailable" };
  try {
    const terminal = readResult(row, locationKey);
    if (terminal) return terminal;
    const scope = nativeCalendarScope(session);
    if (row.status === "pending" && row.expiresAt.getTime() > Date.now())
      await events.publishSpaceChange(scope, "nativeCalendar");
    return await waitForDevice(prisma, events, row, parent, write, locationKey);
  } finally {
    // A read's answer, such as the device's location, is for the run that asked and no later one.
    if (!write)
      await bestEffort(
        "delete a read device request",
        prisma.nativeCalendarRequest.deleteMany({ where: { id } }),
      );
  }
}

async function waitForDevice(
  prisma: Store,
  events: ThreadEvents,
  row: NativeCalendarRequest,
  parent: AbortSignal,
  write: boolean,
  locationKey?: SealedBoxKey,
): Promise<Response> {
  if (!events.followSpaceChanges)
    return { status: write && row.status === "claimed" ? "uncertain" : "unavailable" };
  const { id } = row;
  const scope = nativeCalendarScope(row);
  let until = row.expiresAt.getTime();
  // A claim made just before the original deadline gets its own completion window.
  for (;;) {
    if (until > Date.now()) {
      const signal = deadlineSignal(Math.max(1, until - Date.now()), parent);
      try {
        for await (const change of events.followSpaceChanges(scope, signal)) {
          if (change !== "nativeCalendar") continue;
          const current = await prisma.nativeCalendarRequest.findUnique({ where: { id } });
          if (!current) return { status: "unavailable" };
          const result = readResult(current, locationKey);
          if (result) return result;
        }
      } catch (error) {
        if (!signal.aborted) throw error;
      }
    }
    parent.throwIfAborted();
    const final = await prisma.nativeCalendarRequest.findUnique({ where: { id } });
    if (!final) return { status: "unavailable" };
    if (final.status !== "claimed" || final.expiresAt.getTime() <= until)
      return (
        readResult(final, locationKey) ?? {
          status: write && final.status === "claimed" ? "uncertain" : "expired",
        }
      );
    until = final.expiresAt.getTime();
  }
}

function readResult(current: NativeCalendarRequest, key?: SealedBoxKey): Response | undefined {
  if (key && current.status === "finished" && typeof current.result === "string") {
    const plaintext = key.open(current.result);
    return plaintext ? CalendarResponse.parse(JSON.parse(plaintext)) : { status: "unavailable" };
  }
  return current.status === "finished" && current.result
    ? readJsonColumn(
        CalendarResponse,
        current.result,
        { table: "native_calendar_requests", column: "result", id: current.id },
        "reject",
      )
    : undefined;
}

/** Recovery must never enqueue another write, even if the device already disconnected. */
export async function nativeWriteReceipt(
  { prisma, events }: { prisma: Store; events: ThreadEvents },
  run: { id: string; spaceId: string; userId: string; threadId: string },
  id: string,
  parent: AbortSignal,
) {
  const row = await prisma.nativeCalendarRequest.findFirst({
    where: {
      id,
      runId: run.id,
      spaceId: run.spaceId,
      userId: run.userId,
      status: { in: ["claimed", "finished"] },
    },
  });
  if (!row) return;
  const owner = await prisma.run.findFirst({
    where: {
      id: run.id,
      spaceId: run.spaceId,
      threadId: run.threadId,
      ...originatingRun(row, run.threadId),
    },
    select: { id: true },
  });
  if (!owner) return;
  return row.status === "claimed"
    ? waitForDevice(prisma, events, row, parent, true)
    : readResult(row);
}
