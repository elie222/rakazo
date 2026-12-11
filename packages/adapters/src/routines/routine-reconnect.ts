import type { BackgroundJobPayloads } from "@rakazo/adapter-kit";
import { routineHoldAlertJob, routineHoldAlertJobKey } from "@rakazo/adapter-kit";
import {
  anySignal,
  deadlineSignal,
  displayName,
  isOneShotRoutineCrons,
  withAbort,
} from "@rakazo/core";
import { JsonColumnMismatchError, Prisma, readJsonColumn, reportJsonColumnOnce } from "@rakazo/db";
import { bestEffort, getLogger } from "@rakazo/logging";
import { z } from "zod";
import { appSignIn } from "../integrations/connect-app.js";
import { connectedContextFor } from "../integrations/connection-context.js";
import type { ExecutorDeps } from "../runs/executor/executor-deps.js";
import { notifyRun } from "../runs/lifecycle/run-notifications.js";

const CHECK_TIMEOUT_MS = 60_000;
/** A hold's alert is tried directly; its backup job delivers it if that attempt fails. */
const HOLD_ALERT_BACKUP_MS = 60_000;

type RoutineReconnectDeps = Pick<
  ExecutorDeps,
  "prisma" | "events" | "notifications" | "messagingDelivery" | "connectors" | "jobs"
>;

type RoutineAlertDeps = Pick<
  ExecutorDeps,
  "prisma" | "events" | "notifications" | "messagingDelivery"
>;

const ReconnectAppSchema = z
  .object({ connectorId: z.string(), provider: z.string(), since: z.string() })
  .nullable();

type ReconnectHold = z.infer<typeof ReconnectAppSchema>;

/** A hold's owner alerts, recorded with the hold so a failed delivery is tried again. */
type RoutineHoldAlert = BackgroundJobPayloads["routine.hold-alert"];

/** A group's sign-in could not be checked at all, unlike one that has expired. */
class SignInUnchecked extends Error {}

/** The stored hold, `"unreadable"` when its value fails validation, or null when there is none. */
function storedReconnectHold(row: {
  id: string;
  reconnectApp: unknown;
}): ReconnectHold | "unreadable" | null {
  if (row.reconnectApp == null) return null;
  try {
    return readJsonColumn(
      ReconnectAppSchema,
      row.reconnectApp,
      { table: "routines", column: "reconnectApp", id: row.id },
      "reject",
    );
  } catch (error) {
    if (!(error instanceof JsonColumnMismatchError)) throw error;
    reportJsonColumnOnce(
      "A routine's app sign-in hold cannot be read; it stays on hold",
      error.row,
    );
    return "unreadable";
  }
}

/**
 * The owner's run of a scheduled or watching routine showed the card for an app they signed in
 * to before, so the routine's occurrences wait for it. The owner hears once, when the hold starts.
 * A card for an organization's shared sign-in never holds: only its admins can reconnect it.
 */
export async function holdRoutineForApp(
  deps: RoutineReconnectDeps,
  run: { routineId: string; userId: string; spaceId: string; botId: string; threadId: string },
  app: { connectorId: string; slug: string; name: string; organizationConnectionId?: string },
): Promise<void> {
  if (app.organizationConnectionId) return;
  const { routineId, userId, spaceId, botId, threadId } = run;
  const since = new Date().toISOString();
  const alert: RoutineHoldAlert = { routineId, appName: app.name, threadId, since };
  const held = await deps.prisma.$transaction(async (tx) => {
    const [routine] = await tx.$queryRaw<
      { crons: string[] }[]
    >`SELECT crons FROM routines WHERE id = ${routineId} FOR UPDATE`;
    if (!routine || isOneShotRoutineCrons(routine.crons)) return false;
    const [claimed] = await tx.routine.updateManyAndReturn({
      where: {
        id: routineId,
        userId,
        spaceId,
        botId,
        active: true,
        nextRunAt: { not: null },
        reconnectApp: { equals: Prisma.DbNull },
        // A sign-in that still stands as connected, or errored after receiving a providerRef,
        // once worked. A row the owner removed is revoked (deliberate), and an error row without
        // a ref is an abandoned first sign-in, so neither holds.
        space: {
          connections: {
            some: {
              userId,
              organizationId: null,
              connectorId: app.connectorId,
              provider: { equals: app.slug, mode: "insensitive" },
              OR: [{ status: "connected" }, { status: "error", providerRef: { not: null } }],
            },
          },
        },
      },
      data: {
        reconnectApp: {
          connectorId: app.connectorId,
          provider: app.slug,
          since,
        },
      },
      select: { id: true },
    });
    if (!claimed) return false;
    // Recorded with the hold, so the alert survives a delivery that fails or a process that stops.
    await deps.jobs.enqueueIn(
      tx,
      routineHoldAlertJob(alert, new Date(Date.now() + HOLD_ALERT_BACKUP_MS)),
    );
    return true;
  });
  if (!held) return;
  // A failed delivery leaves the recorded backup job to try again.
  await bestEffort(
    "deliver routine hold alert",
    (async () => {
      await deliverRoutineHoldAlert(deps, alert, { retryOnFailure: true });
      await deps.jobs.cancel(routineHoldAlertJobKey(alert));
    })(),
  );
}

/**
 * Tells the owner that an expired app sign-in holds the routine. The linked-chat note is keyed
 * to the hold, so retrying the alert never repeats it.
 */
export async function deliverRoutineHoldAlert(
  deps: RoutineAlertDeps,
  alert: RoutineHoldAlert,
  options: { retryOnFailure?: boolean } = {},
): Promise<void> {
  const routine = await deps.prisma.routine.findUnique({
    where: { id: alert.routineId },
    select: {
      id: true,
      name: true,
      userId: true,
      spaceId: true,
      botId: true,
      reconnectApp: true,
      bot: { select: { name: true } },
    },
  });
  if (!routine) return;
  const hold = storedReconnectHold(routine);
  // The hold ended, or a newer one replaced it, so this alert has nothing to announce.
  if (hold === null || (hold !== "unreadable" && hold.since !== alert.since)) return;
  await notifyRun(
    deps,
    {
      spaceId: routine.spaceId,
      userId: routine.userId,
      botId: routine.botId,
      threadId: alert.threadId,
      trigger: "routine",
      routineId: alert.routineId,
    },
    {
      kind: "help",
      title: `${displayName(routine.bot.name, "Bot")} needs you to reconnect ${alert.appName}`,
      body: `The ${routine.name} routine is on hold until you sign in again.`,
      botId: routine.botId,
      threadId: alert.threadId,
    },
    { ...options, routineSetting: true },
  );
  await deps.messagingDelivery?.notifyOwner({
    botId: routine.botId,
    userId: routine.userId,
    idempotencyKey: `routine-hold:${alert.routineId}:${alert.since}`,
    text: (url) =>
      `${alert.appName} needs you to sign in again, so the ${routine.name} routine is on hold. Reconnect ${alert.appName} in the app${url ? `: ${url}` : "."}`,
  });
}

/** Whether a routine on hold still waits: until the app works for the owner again. */
export async function routineWaitsForApp(
  deps: RoutineReconnectDeps,
  routine: { id: string; spaceId: string; userId: string; botId: string; reconnectApp: unknown },
): Promise<boolean> {
  const hold = storedReconnectHold(routine);
  if (hold === null) return false;
  // A hold nobody can read cannot be checked either, so the routine keeps waiting rather than
  // running against a sign-in this code cannot name.
  if (hold === "unreadable") return true;
  const signal = deadlineSignal(CHECK_TIMEOUT_MS);
  try {
    const providers = deps.connectors?.managedProviders?.() ?? [];
    const operationId = `routine-reconnect:${routine.id}:${Date.now()}`;
    const works = await withAbort(
      (async () => {
        const base = {
          operationId,
          traceId: operationId,
          spaceId: routine.spaceId,
          userId: routine.userId,
          botId: routine.botId,
          signal,
        };
        const { connectedConnections = [] } = await connectedContextFor(deps.prisma, routine);
        // Only sign-ins the owner's runs in this Space can use count. Each provider checks its own,
        // personal and each organization's apart, so one stale row cannot hide a working one.
        const groups = new Map<string, typeof connectedConnections>();
        for (const row of connectedConnections) {
          if (row.externalId.toLowerCase() !== hold.provider.toLowerCase()) continue;
          const key = `${row.connectorId}:${row.organizationId ?? ""}`;
          groups.set(key, [...(groups.get(key) ?? []), row]);
        }
        // Once one group confirms, the others stop.
        const settled = new AbortController();
        const confirmations = [...groups.values()].map(async (rows) => {
          const { connectorId, organizationId } = rows[0]!;
          const provider = providers.find((item) => item.describe().id === connectorId);
          const context = {
            ...base,
            signal: anySignal([signal, settled.signal]),
            connectedConnections: rows,
            ...(organizationId ? { organizationId } : {}),
          };
          if (!provider)
            throw new SignInUnchecked(`No connector can check the ${connectorId} sign-in.`);
          const signIn = await appSignIn([provider], context, hold.provider);
          if (signIn?.works === true) return;
          // A catalogue that still lists it as connected while its check fails is the expired
          // sign-in this hold is for; anything else means the check itself could not run.
          if (signIn?.works === false) throw new Error("Not confirmed.");
          throw new SignInUnchecked(`The ${connectorId} sign-in could not be checked.`);
        });
        const confirmed = await Promise.any(confirmations).then(
          () => true,
          (error: AggregateError) => {
            // An expired sign-in is the expected reason a routine keeps waiting. A check that
            // never ran is not, so an outage does not read like one more expired sign-in.
            const unchecked = error.errors.find(
              (reason: unknown) => reason instanceof SignInUnchecked,
            );
            if (unchecked)
              getLogger().warn("routine.reconnect_unchecked", {
                "routine.id": routine.id,
                error: unchecked,
              });
            return false;
          },
        );
        settled.abort();
        return confirmed;
      })(),
      signal,
    );
    if (!works) return true;
  } catch (error) {
    getLogger().warn("routine.reconnect_check_failed", { "routine.id": routine.id, error });
    return true;
  }
  const cleared = await deps.prisma.routine.updateMany({
    where: { id: routine.id, reconnectApp: { equals: hold } },
    data: { reconnectApp: Prisma.DbNull },
  });
  if (cleared.count) return false;
  const current = await deps.prisma.routine.findUnique({
    where: { id: routine.id },
    select: { reconnectApp: true },
  });
  return current?.reconnectApp != null;
}
