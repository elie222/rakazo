import type { RealtimeFanout } from "@rakazo/adapter-kit";
import type { Actor } from "@rakazo/contracts";
import { speechFromBlocks } from "@rakazo/core";
import type { PrismaClient } from "@rakazo/db";
import { runAsTenant, storedMessageBlocks } from "@rakazo/db";
import { bestEffort } from "@rakazo/logging";

export type QueuedVoiceRunOutcome =
  | { kind: "answer"; text: string }
  | { kind: "needs_user" | "failed" | "timeout" | "aborted" | "unreachable" };

const BOT_HANDOFF_TIMEOUT_MS = 45_000;

/**
 * Waits for the run that answers a message. A message sent while the bot was busy joins that
 * run, and moves to a continuation when the run ends without reading it.
 */
export async function followQueuedVoiceRun(
  deps: { prisma: PrismaClient; realtime: Pick<RealtimeFanout, "subscribe"> },
  actor: Actor,
  input: {
    threadId: string;
    botId: string;
    messageId: string;
    runId: string;
    signal: AbortSignal;
    /** Waits on while the run is paused for an approval or answer, instead of returning. */
    pastNeedsUser?: boolean;
  },
): Promise<QueuedVoiceRunOutcome> {
  if (input.signal.aborted) return { kind: "aborted" };
  const { prisma } = deps;
  let settled = false;
  let resolveOutcome!: (result: QueuedVoiceRunOutcome) => void;
  const outcome = new Promise<QueuedVoiceRunOutcome>((resolve) => {
    resolveOutcome = resolve;
  });
  const finish = (result: QueuedVoiceRunOutcome) => {
    settled = true;
    resolveOutcome(result);
  };
  const onAbort = () => finish({ kind: "aborted" });
  input.signal.addEventListener("abort", onAbort, { once: true });
  const timer = setTimeout(() => finish({ kind: "timeout" }), BOT_HANDOFF_TIMEOUT_MS);

  let runId = input.runId;
  let changed = false;
  const check = async () => {
    const run = await prisma.run.findFirst({
      where: { id: runId },
      select: { status: true, createdAt: true },
    });
    // Read after the run, so a run seen as ended has already passed on what it did not read.
    const joined = await prisma.steeringMessage.findUnique({
      where: { messageId_botId: { messageId: input.messageId, botId: input.botId } },
      select: { runId: true },
    });
    if (joined?.runId === null) return;
    let owner = joined?.runId;
    // Any handoff can finish between notifications. Only follow newer owners, since an earlier
    // run may also have used this message as its source before handing it on.
    if (!joined) {
      const continuation = await prisma.run.findFirst({
        where: {
          threadId: input.threadId,
          botId: input.botId,
          sourceMessageId: input.messageId,
          ...(run ? { createdAt: { gt: run.createdAt } } : {}),
        },
        orderBy: { createdAt: "desc" },
        select: { id: true },
      });
      owner = continuation?.id;
    }
    if (owner && owner !== runId) {
      runId = owner;
      changed = true;
      return;
    }
    switch (run?.status) {
      case "waiting_input":
      case "waiting_takeover":
        if (!input.pastNeedsUser) finish({ kind: "needs_user" });
        return;
      case "failed":
      case "cancelled":
        finish({ kind: "failed" });
        return;
      case "completed": {
        const latest = await prisma.message.findFirst({
          where: { threadId: input.threadId, role: "bot", runId },
          orderBy: { createdAt: "desc" },
          select: { id: true, blocks: true },
        });
        finish({
          kind: "answer",
          text: latest ? speechFromBlocks(storedMessageBlocks(latest)) : "",
        });
      }
    }
  };
  // A check for the old run must not race a notification that moves the message.
  let checking = false;
  const checkSoon = async () => {
    changed = true;
    if (checking) return;
    checking = true;
    while (changed && !settled) {
      changed = false;
      await bestEffort("live-voice.check-run", runAsTenant(actor, check));
    }
    checking = false;
  };

  let unsubscribe: (() => Promise<void>) | undefined;
  try {
    unsubscribe = await deps.realtime.subscribe(`thread:${input.threadId}`, checkSoon);
    void checkSoon();
  } catch {
    finish({ kind: "unreachable" });
  }
  const result = await outcome;
  clearTimeout(timer);
  input.signal.removeEventListener("abort", onAbort);
  if (unsubscribe) await bestEffort("live-voice.unsubscribe-thread", unsubscribe());
  return result;
}
