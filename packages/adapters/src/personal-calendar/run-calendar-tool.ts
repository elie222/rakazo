import type { ConnectedCalendarOperation } from "@rakazo/adapter-kit";
import type { CalendarResponse } from "@rakazo/contracts";
import { CalendarOperation, CalendarResults, calendarOperationSource } from "@rakazo/contracts";
import { connectionIn } from "@rakazo/db";
import { connectedContext } from "../integrations/connection-context.js";
import type { RunContext } from "../runs/assembly/run-context.js";
import type { ToolHandler } from "../runs/tools/run-tool-gate.js";
import { userTimeZone } from "../tools/schedule/schedule-timezone.js";
import { calendarOutcome } from "./calendar.prompt.js";
import { calendarTimesIn } from "./calendar-local-times.js";
import { calendarWriteKey } from "./calendar-write-key.js";
import { requestNativeCalendar } from "./native-calendar.js";

async function connectedCalendar(
  ctx: RunContext,
  operation: ConnectedCalendarOperation,
): Promise<CalendarResponse> {
  const { run, thread, bot, deps } = ctx;
  const eligible =
    ctx.source.ownerStartedRun && (run.trigger !== "routine" || Boolean(run.routineId));
  if (
    !eligible ||
    run.userId !== bot.userId ||
    thread.groupId ||
    thread.externalConversationId ||
    (await ctx.trust.receivedOutsideMessage())
  )
    return { status: "unavailable" };

  const input = operation.input;
  const accountId = "calendar" in input ? input.calendar.accountId : input.accountId;
  const authorizedIds = ctx.context.connectedConnections?.map(({ id }) => id) ?? [];
  if (!authorizedIds.length || (accountId && !authorizedIds.includes(accountId)))
    return { status: "unavailable" };
  const rows = await deps.prisma.connection.findMany({
    where: {
      id: { in: accountId ? [accountId] : authorizedIds },
      ...connectionIn(run),
      status: "connected",
    },
    orderBy: { id: "asc" },
  });
  const accounts = connectedContext(rows).connectedConnections ?? [];
  const providers = accounts.flatMap((connection) => {
    const provider = deps.connectors?.managed(connection.connectorId)?.calendarProvider;
    return provider?.supportsCalendar(connection) ? [{ connection, provider }] : [];
  });
  if (operation.action !== "list_calendars" || accountId) {
    const selected = providers[0];
    if (!selected) return { status: "unavailable" };
    return selected.provider.calendar(
      selected.connection,
      operation,
      calendarWriteKey(run.id, operation),
      ctx.context,
    );
  }
  // Discovery returns account-level outcomes so an unavailable connection cannot
  // silently hide the fact that part of the list could not be read.
  const results = await Promise.all(
    providers.map(async ({ connection, provider }) => ({
      accountId: connection.id,
      accountName: connection.displayName,
      response: await provider.calendar(connection, operation, run.id, ctx.context),
    })),
  );
  const calendars = results.flatMap(({ response }) =>
    response.status === "ok" ? CalendarResults.list_calendars.parse(response.data).calendars : [],
  );
  const truncated =
    calendars.length > 200 ||
    results.some(
      ({ response }) =>
        response.status === "ok" && CalendarResults.list_calendars.parse(response.data).truncated,
    );
  return {
    status: "ok",
    data: {
      calendars: calendars.slice(0, 200),
      accounts: results.map(({ accountId, accountName, response }) => ({
        accountId,
        accountName,
        status: response.status,
        ...(response.status !== "ok" && response.detail && { error: response.detail }),
      })),
      truncated,
    },
  };
}

const unavailable: CalendarResponse = { status: "unavailable" };

export const calendarTool: ToolHandler = async (ctx, call) => {
  const parsed = CalendarOperation.safeParse({ action: call.name, input: call.args });
  if (!parsed.success)
    return call.finish({ error: parsed.error.issues[0]?.message ?? "Invalid calendar request." });
  const operation = parsed.data;
  const finish = async (result: CalendarResponse) => {
    if (
      result.status === "ok" &&
      (operation.action === "list_calendar_events" || operation.action === "list_reminders")
    ) {
      const zone = await userTimeZone(ctx.deps.prisma, ctx.run.userId);
      return call.finish({ ...result, data: calendarTimesIn(operation.action, result.data, zone) });
    }
    return call.finish(calendarOutcome(result));
  };
  if (calendarOperationSource(operation) === "device") {
    if (await ctx.trust.receivedOutsideMessage()) return call.finish(calendarOutcome(unavailable));
    return finish(
      await requestNativeCalendar(
        ctx.deps,
        ctx.run,
        { owner: ctx.workerId, fence: ctx.fence },
        operation,
        ctx.context.signal,
        call.effectKey,
      ),
    );
  }
  if (
    operation.action === "list_calendars" ||
    operation.action === "list_calendar_events" ||
    operation.action === "create_calendar_event"
  )
    return finish(await connectedCalendar(ctx, operation));
  return call.finish(calendarOutcome(unavailable));
};
