import type { LabFeature } from "@rakazo/contracts";
import { hasLab, resolveLabs } from "@rakazo/contracts";
import type { Prisma } from "../database/client.js";
import { spaceIsShared } from "../spaces/space-members.js";
import { CODE_CARD_OPEN_MS, FILL_TO_CODE_CARD_MS, startedByPerson } from "./texted-codes.js";

/**
 * A code card follows a complete saved-login fill and the person's relay is on (paired, and texted
 * codes on in Labs): keep the bot's computer for the run while the card is open, so none of the
 * bot's other runs can use the page between the login and the code. Called in the pause
 * transaction, just after its leases expired; the rows still naming this run are the computers it
 * last held, which no other run took since. The fence moves on, so the paused attempt's own release
 * leaves the hold, and the run takes the lease back when it resumes. An ignored card keeps the
 * bot's computer work waiting until it closes.
 */
export async function holdComputerForCodeCard(
  tx: Pick<
    Prisma.TransactionClient,
    | "textedCodeRelay"
    | "user"
    | "runLoginFill"
    | "computerExecutionLease"
    | "run"
    | "message"
    | "spaceMember"
    | "thread"
  >,
  run: { id: string; userId: string },
  origin: string,
  options: { now?: Date; deploymentLabs?: readonly LabFeature[] } = {},
): Promise<void> {
  const now = options.now ?? new Date();
  // Only a card a relay may fill keeps the computer: in a run the person started, in a Space of
  // their own, as the delivery gates require.
  const relay = await tx.textedCodeRelay.findUnique({
    where: { userId: run.userId },
    select: { revokedAt: true },
  });
  if (!relay || relay.revokedAt) return;
  const user = await tx.user.findUnique({ where: { id: run.userId }, select: { labs: true } });
  if (!hasLab(resolveLabs(user?.labs, options.deploymentLabs), "texted_codes")) return;
  const started = await tx.run.findUnique({
    where: { id: run.id },
    select: { trigger: true, userId: true, sourceMessageId: true, spaceId: true, threadId: true },
  });
  if (!started || !(await startedByPerson(tx, started))) return;
  if (await spaceIsShared(tx, started.spaceId)) return;
  const fill = await tx.runLoginFill.findFirst({
    where: {
      runId: run.id,
      origin,
      complete: true,
      consumedAt: null,
      filledAt: { gte: new Date(now.getTime() - FILL_TO_CODE_CARD_MS) },
    },
    select: { id: true },
  });
  if (!fill) return;
  await tx.computerExecutionLease.updateMany({
    where: { runId: run.id },
    data: { expiresAt: new Date(now.getTime() + CODE_CARD_OPEN_MS), fence: { increment: 1 } },
  });
}
