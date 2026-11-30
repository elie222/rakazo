import {
  anySignal,
  deadlineSignal,
  displayName,
  isOneShotRoutineCrons,
  withAbort,
} from "@rakazo/core";
import { Prisma, readJsonColumn } from "@rakazo/db";
import { bestEffort, getLogger } from "@rakazo/logging";
import { z } from "zod";
import { appSignIn } from "../integrations/connect-app.js";
import { ownerConnectionContext } from "../integrations/connection-context.js";
import type { ExecutorDeps } from "../runs/executor/executor-deps.js";
import { notifyRun } from "../runs/lifecycle/run-notifications.js";

const CHECK_TIMEOUT_MS = 60_000;

export type RoutineReconnectDeps = Pick<
  ExecutorDeps,
  "prisma" | "events" | "notifications" | "messagingDelivery" | "connectors"
>;

const ReconnectAppSchema = z
  .object({ connectorId: z.string(), provider: z.string(), since: z.string() })
  .nullable();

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
  const held = await deps.prisma.$transaction(async (tx) => {
    const [routine] = await tx.$queryRaw<
      { crons: string[] }[]
    >`SELECT crons FROM routines WHERE id = ${routineId} FOR UPDATE`;
    if (!routine || isOneShotRoutineCrons(routine.crons)) return;
    const [claimed] = await tx.routine.updateManyAndReturn({
      where: {
        id: routineId,
        userId,
        spaceId,
        botId,
        active: true,
        nextRunAt: { not: null },
        reconnectApp: { equals: Prisma.DbNull },
        // Sync may have revoked this row. Only a personal sign-in that once worked counts.
        space: {
          connections: {
            some: {
              userId,
              organizationId: null,
              connectorId: app.connectorId,
              provider: { equals: app.slug, mode: "insensitive" },
              signedInAt: { not: null },
            },
          },
        },
      },
      data: {
        reconnectApp: {
          connectorId: app.connectorId,
          provider: app.slug,
          since: new Date().toISOString(),
        },
      },
      select: { name: true, updatedAt: true, bot: { select: { name: true } } },
    });
    return claimed;
  });
  if (!held) return;
  await bestEffort(
    "routine hold notification",
    notifyRun(
      deps,
      { ...run, trigger: "routine" },
      {
        kind: "help",
        title: `${displayName(held.bot.name, "Bot")} needs you to reconnect ${app.name}`,
        body: `The ${held.name} routine is on hold until you sign in again.`,
        botId,
        threadId,
      },
    ),
  );
  await bestEffort(
    "routine hold chat app note",
    deps.messagingDelivery?.notifyOwner({
      botId,
      userId,
      idempotencyKey: `routine-hold:${routineId}:${held.updatedAt.toISOString()}`,
      text: (url) =>
        `${app.name} needs you to sign in again, so the ${held.name} routine is on hold. Reconnect ${app.name} in the app${url ? `: ${url}` : "."}`,
    }),
  );
}

/** Whether a routine on hold still waits: until the app works for the owner again. */
export async function routineWaitsForApp(
  deps: RoutineReconnectDeps,
  routine: { id: string; spaceId: string; userId: string; botId: string; reconnectApp: unknown },
): Promise<boolean> {
  if (routine.reconnectApp == null) return false;
  const hold = readJsonColumn(
    ReconnectAppSchema,
    routine.reconnectApp,
    { table: "routines", column: "reconnectApp", id: routine.id },
    { fallback: null },
  );
  if (!hold) return false;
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
        const { connectedConnections = [] } = await ownerConnectionContext(deps.prisma, routine);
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
          if (!provider || (await appSignIn([provider], context, hold.provider))?.works !== true)
            throw new Error("Not confirmed.");
        });
        const confirmed = await Promise.any(confirmations).then(
          () => true,
          () => false,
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
