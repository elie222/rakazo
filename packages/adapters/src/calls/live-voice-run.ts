import type { RealtimeFanout } from "@rakazo/adapter-kit";
import type { Actor, MessageBlock } from "@rakazo/contracts";
import type { Prisma, PrismaClient } from "@rakazo/db";
import { runAsTenant, storedMessageBlocks } from "@rakazo/db";
import { bestEffort } from "@rakazo/logging";

export type LiveVoiceRunOutcome =
  | { kind: "answer"; text: string }
  /** `runId` is the run that waits, which the message may have moved to. */
  | { kind: "needs_user"; runId: string }
  | { kind: "failed" | "timeout" | "aborted" | "unreachable" };

function blockText(blocks: Prisma.JsonValue): string {
  const parsed = storedMessageBlocks({ id: "", blocks }) as MessageBlock[];
  return parsed
    .flatMap((block) => (block.kind === "text" && block.text.trim() ? [block.text.trim()] : []))
    .join(" ");
}

/**
 * Waits for the run that answers a message. A message sent while the bot was busy joins that
 * run, and moves to a continuation when the run ends without reading it.
 */
export async function followLiveVoiceRun(
  deps: { prisma: PrismaClient; realtime: Pick<RealtimeFanout, "subscribe"> },
  actor: Actor,
  input: {
    threadId: string;
    botId: string;
    messageId: string;
    runId: string;
    timeoutMs: number;
    signal: AbortSignal;
    /** Waits on while the run is paused for an approval or answer, instead of returning. */
    pastNeedsUser?: boolean;
  },
): Promise<LiveVoiceRunOutcome> {
  if (input.signal.aborted) return { kind: "aborted" };
  const { prisma } = deps;
  let settled = false;
  let resolveOutcome!: (result: LiveVoiceRunOutcome) => void;
  const outcome = new Promise<LiveVoiceRunOutcome>((resolve) => {
    resolveOutcome = resolve;
  });
  const finish = (result: LiveVoiceRunOutcome) => {
    settled = true;
    resolveOutcome(result);
  };
  const onAbort = () => finish({ kind: "aborted" });
  input.signal.addEventListener("abort", onAbort, { once: true });
  const timer = setTimeout(() => finish({ kind: "timeout" }), input.timeoutMs);

  // Remembered, since a run that ends drops the record of the messages it has read.
  let followed = input.runId;
  const check = async (runId: string): Promise<void> => {
    const run = await prisma.run.findFirst({ where: { id: runId }, select: { status: true } });
    // Read after the run, so a run seen as ended has already passed on what it did not read.
    const joined = await prisma.steeringMessage.findUnique({
      where: { messageId_botId: { messageId: input.messageId, botId: input.botId } },
      select: { runId: true },
    });
    if (joined && joined.runId !== runId) {
      if (joined.runId) {
        followed = joined.runId;
        await check(followed);
      }
      return;
    }
    switch (run?.status) {
      case "waiting_input":
      case "waiting_takeover":
        if (!input.pastNeedsUser) finish({ kind: "needs_user", runId });
        return;
      case "failed":
      case "cancelled":
        finish({ kind: "failed" });
        return;
      case "completed": {
        const latest = await prisma.message.findFirst({
          where: { threadId: input.threadId, role: "bot", runId },
          orderBy: { createdAt: "desc" },
          select: { blocks: true },
        });
        finish({ kind: "answer", text: latest ? blockText(latest.blocks) : "" });
      }
    }
  };
  const checkSoon = () => {
    if (settled) return;
    void bestEffort(
      "live-voice.check-run",
      runAsTenant(actor, () => check(followed)),
    );
  };

  let unsubscribe: (() => Promise<void>) | undefined;
  try {
    unsubscribe = await deps.realtime.subscribe(`thread:${input.threadId}`, checkSoon);
    checkSoon();
  } catch {
    finish({ kind: "unreachable" });
  }
  const result = await outcome;
  clearTimeout(timer);
  input.signal.removeEventListener("abort", onAbort);
  if (unsubscribe) await bestEffort("live-voice.unsubscribe-thread", unsubscribe());
  return result;
}
