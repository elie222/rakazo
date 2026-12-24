import { ACTIVE_RUN_STATUSES } from "@rakazo/core";
import type { Prisma } from "@rakazo/db";

/**
 * Loads active runs for a bot thread and fetches routine `inChat` flags only when at least one
 * active run actually references a routine, avoiding Prisma's `routines WHERE id IN (NULL)` query.
 */
export async function loadActiveRunsForDispatch(
  tx: Prisma.TransactionClient,
  threadId: string,
  botId: string,
) {
  const rows = await tx.run.findMany({
    where: { threadId, botId, status: { in: [...ACTIVE_RUN_STATUSES] } },
    select: {
      id: true,
      taskId: true,
      status: true,
      trigger: true,
      userId: true,
      modelProvider: true,
      modelId: true,
      modelPinned: true,
      thinkingLevel: true,
      routineId: true,
    },
  });
  const routineIds = [
    ...new Set(
      rows
        .filter((row) => !("routine" in row && row.routine !== undefined))
        .map((row) => row.routineId)
        .filter((id): id is string => typeof id === "string" && id.length > 0),
    ),
  ];
  const routineInChat = routineIds.length
    ? new Map(
        (
          await tx.routine.findMany({
            where: { id: { in: routineIds } },
            select: { id: true, inChat: true },
          })
        ).map((row) => [row.id, { inChat: row.inChat }]),
      )
    : undefined;
  return rows.map(({ routineId, ...row }) => ({
    ...row,
    routine:
      "routine" in row && row.routine !== undefined
        ? (row as { routine: { inChat: boolean } | null }).routine
        : routineId
          ? (routineInChat?.get(routineId) ?? null)
          : null,
  }));
}
