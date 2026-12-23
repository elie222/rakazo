import type { JobPublisher } from "@rakazo/adapter-kit";
import type { LabFeature } from "@rakazo/contracts";
import {
  BOARD_SUGGESTION_INTERVAL_MS,
  BOARD_SUGGESTION_NONCE,
  hasLab,
  resolveLabs,
} from "@rakazo/contracts";
import type { PrismaClient } from "@rakazo/db";
import { ensureMemberThread, memberHasModelAccess, runAsSystem } from "@rakazo/db";
import { bestEffort } from "@rakazo/logging";
import { modelCreditBillingEnabled } from "../runs/turn/run-model.js";
import { wakeRun } from "../runs/wakeups/wake-run.js";
import { suggestionRunNonce } from "./board-suggestions.js";
import { BOARD_SUGGESTION_PROMPT } from "./board-suggestions.prompt.js";

type Deps = {
  prisma: PrismaClient;
  jobs: JobPublisher;
  billingEnabled?: boolean;
  deploymentLabs?: readonly LabFeature[];
  enabled?: boolean;
  notifyBoard?: (spaceId: string) => Promise<void>;
};

export function createBoardSuggestionReconciler(deps: Deps) {
  let lastScan = 0;
  let sweeping = false;
  return async () => {
    const now = new Date();
    if (!deps.enabled || sweeping || now.getTime() - lastScan < 60_000) return;
    sweeping = true;
    try {
      await runAsSystem("reconcile opted-in private Board suggestions", () =>
        sweepBoardSuggestions(deps, now),
      );
      lastScan = now.getTime();
    } finally {
      sweeping = false;
    }
  };
}

export async function sweepBoardSuggestions(deps: Deps, now: Date) {
  const expired = await deps.prisma.boardSuggestion.findMany({
    where: { expiresAt: { lte: now } },
    select: { spaceId: true },
    distinct: ["spaceId"],
  });
  await deps.prisma.boardSuggestion.deleteMany({ where: { expiresAt: { lte: now } } });
  const unsnoozed = await deps.prisma.boardSuggestion.updateManyAndReturn({
    where: { snoozedUntil: { lte: now }, status: "pending" },
    data: { snoozedUntil: null },
    select: { spaceId: true },
  });
  for (const spaceId of new Set([...expired, ...unsnoozed].map((row) => row.spaceId))) {
    if (deps.notifyBoard) await bestEffort("refresh suggestion inbox", deps.notifyBoard(spaceId));
  }
  const plans = await deps.prisma.boardSuggestionPlan.findMany({
    where: {
      enabled: true,
      nextScanAt: { lte: now },
      bot: { archivedAt: null, conversationMode: "private" },
      member: { space: { deletingAt: null, pausedAt: null } },
    },
    orderBy: [{ nextScanAt: "asc" }, { id: "asc" }],
    take: 100,
  });
  const billingEnabled = await modelCreditBillingEnabled(deps);
  for (const plan of plans) {
    await bestEffort(
      "queue private Board suggestion check",
      (async () => {
        const user = await deps.prisma.user.findUnique({
          where: { id: plan.userId },
          select: { labs: true },
        });
        if (
          !hasLab(resolveLabs(user?.labs, deps.deploymentLabs), "board") ||
          (billingEnabled && !(await memberHasModelAccess(deps.prisma, plan)))
        ) {
          await deps.prisma.boardSuggestionPlan.updateMany({
            where: { id: plan.id, updatedAt: plan.updatedAt },
            data: { nextScanAt: new Date(now.getTime() + BOARD_SUGGESTION_INTERVAL_MS) },
          });
          return;
        }
        const runId = await deps.prisma.$transaction(async (tx) => {
          const locked = await tx.$queryRaw<
            Array<{ id: string }>
          >`SELECT id FROM board_suggestion_plans WHERE id = ${plan.id} AND enabled AND "nextScanAt" <= ${now} FOR UPDATE`;
          if (!locked.length) return null;
          const current = await tx.boardSuggestionPlan.findUniqueOrThrow({
            where: { id: plan.id },
          });
          // A change of plan or access after the sweep must never queue another member's work.
          const bot = await tx.bot.findFirst({
            where: {
              id: current.botId,
              spaceId: current.spaceId,
              userId: current.userId,
              conversationMode: "private",
              archivedAt: null,
              space: {
                deletingAt: null,
                pausedAt: null,
                memberships: { some: { userId: current.userId } },
              },
            },
            select: { id: true },
          });
          if (!bot) return null;
          const recent = await tx.run.findFirst({
            where: {
              spaceId: current.spaceId,
              userId: current.userId,
              clientNonce: { startsWith: `${BOARD_SUGGESTION_NONCE}:${current.id}:` },
              createdAt: { gt: new Date(now.getTime() - BOARD_SUGGESTION_INTERVAL_MS) },
            },
            select: { createdAt: true },
          });
          const nextScanAt = new Date(
            (recent?.createdAt ?? now).getTime() + BOARD_SUGGESTION_INTERVAL_MS,
          );
          const claimed = await tx.boardSuggestionPlan.update({
            where: { id: current.id },
            data: { nextScanAt },
          });
          if (recent) return null;
          const scope = { spaceId: current.spaceId, userId: current.userId, botId: bot.id };
          const threadId = await ensureMemberThread(tx, scope);
          const task = await tx.task.create({
            data: { ...scope, threadId, prompt: BOARD_SUGGESTION_PROMPT, status: "queued" },
            select: { id: true },
          });
          const run = await tx.run.create({
            data: {
              ...scope,
              threadId,
              taskId: task.id,
              trigger: "routine",
              status: "queued",
              clientNonce: suggestionRunNonce(claimed),
            },
            select: { id: true },
          });
          return run.id;
        });
        if (runId) await wakeRun(deps.jobs, runId);
      })(),
    );
  }
}
