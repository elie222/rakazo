import type { RealtimeVoiceSession } from "@rakazo/adapter-kit";
import { ClientError, newClientId, realtimeHandoffClientNonce } from "@rakazo/core";
import type { PrismaClient, ThreadEvents } from "@rakazo/db";
import { storedMessageBlocks } from "@rakazo/db";
import { LIVE_VOICE_TOOL_REPLIES as replies } from "./live-voice.prompt.js";

export type LiveTaskInput = {
  botId: string;
  expectedThreadId: string;
  clientNonce: string;
  liveCallId: string;
  text: string;
};

/** One owner per authenticated connection. A caller-provided transcript id is never authority. */
export function liveVoiceTasks(options: {
  botId: string;
  threadId: string;
  prisma: PrismaClient;
  events: Pick<ThreadEvents, "follow">;
  signal: AbortSignal;
  session: RealtimeVoiceSession;
  authorize: () => Promise<void>;
  send: (input: LiveTaskInput) => Promise<{ runId: string }>;
  refused: (error?: ClientError) => void;
}) {
  const { botId, threadId, session, signal, prisma } = options;
  const liveCallId = newClientId();
  const seen = new Set<string>();
  const followers = new Map<string, { id: string; nonce: string }>();
  let chain = Promise.resolve();

  // Only the signed-in client receives access and consent errors.
  function refuse(error: unknown) {
    if (!signal.aborted) options.refused(error instanceof ClientError ? error : undefined);
  }

  async function authorize() {
    signal.throwIfAborted();
    await options.authorize();
    signal.throwIfAborted();
  }

  async function follow(runId: string, cursor: number) {
    let lastProgress = Date.now();
    for await (const event of options.events.follow(threadId, cursor, signal)) {
      if (signal.aborted) return;
      if (event.runId !== runId) continue;
      const waiting =
        event.type === "run.waiting_input" || event.type === "computer.takeover.requested";
      const progress =
        event.type === "thread.progress" &&
        event.payload.activity === true &&
        Date.now() - lastProgress >= 15_000;
      if (waiting || progress) {
        await authorize();
        const id = followers.get(runId)?.id;
        if (!id) return;
        lastProgress = Date.now();
        const status = waiting ? replies.needsApproval : replies.stillWorking;
        if (session.progress) session.progress(id, status, !waiting);
        else session.instruct(status, !waiting);
        continue;
      }
      if (
        event.type !== "run.completed" &&
        event.type !== "run.cancelled" &&
        event.type !== "run.failed"
      )
        continue;
      await chain;
      const current = followers.get(runId);
      if (!current || signal.aborted) return;
      // A late correction can become the source of a new run in the same
      // transaction as this terminal event. Follow that exact message only.
      if (event.type !== "run.cancelled") {
        const next = await prisma.run.findFirst({
          where: {
            threadId,
            botId,
            trigger: "follow_up",
            id: { not: runId },
            sourceMessage: { clientNonce: current.nonce },
          },
          select: { id: true },
        });
        if (next) {
          if (followers.has(next.id)) {
            if (!signal.aborted) session.toolResult(current.id, replies.updated, false);
            return;
          }
          followers.set(next.id, current);
          try {
            await follow(next.id, event.seq);
          } finally {
            followers.delete(next.id);
          }
          return;
        }
      }
      let answer: string;
      if (event.type === "run.completed") {
        const message = await prisma.message.findFirst({
          where: { threadId, runId, role: "bot" },
          orderBy: { seq: "desc" },
          select: { id: true, blocks: true },
        });
        const text = message
          ? storedMessageBlocks(message)
              .flatMap((block) => (block.kind === "text" ? [block.text.trim()] : []))
              .join("\n")
              .trim()
          : "";
        answer = text.length > 4000 ? replies.sentToChat : text || replies.done;
      } else answer = event.type === "run.cancelled" ? replies.stopped : replies.actionFailed;
      await authorize();
      session.toolResult(current.id, answer, true);
      return;
    }
  }
  // Serialize admission only. Audio and corrections keep flowing throughout a long run.
  return (id: string, text: string, withdrawn?: AbortSignal) => {
    if (signal.aborted || seen.has(id)) return chain;
    if (seen.size >= 1000) {
      options.refused();
      return chain;
    }
    seen.add(id);
    chain = chain
      .then(async () => {
        if (withdrawn?.aborted || signal.aborted) return;
        const cursor = await prisma.event.findFirst({
          where: { threadId },
          orderBy: { seq: "desc" },
          select: { seq: true },
        });
        await authorize();
        if (withdrawn?.aborted) return;
        const nonce = realtimeHandoffClientNonce(liveCallId);
        let sent: { runId: string };
        try {
          sent = await options.send({
            botId,
            expectedThreadId: threadId,
            liveCallId,
            text,
            clientNonce: nonce,
          });
        } catch (error) {
          if (signal.aborted) return;
          // This fixed conflict message is safe for the voice provider. A rejected
          // correction need not end the call or interrupt the original task.
          if (error instanceof ClientError) {
            if (error.code !== "LIVE_TASK_CONFLICT") throw error;
            session.toolResult(id, error.message, true);
          } else session.toolResult(id, replies.handoffFailed, true);
          return;
        }
        if (signal.aborted) return;
        const { runId } = sent;
        const previous = followers.get(runId);
        followers.set(runId, { id, nonce });
        if (previous) {
          session.toolResult(previous.id, replies.updated, false);
          return;
        }
        void follow(runId, cursor?.seq ?? 0)
          .catch(refuse)
          .finally(() => followers.delete(runId));
      })
      .catch(refuse);
    return chain;
  };
}
