import { CALL_CLIENT_NONCE_PREFIX, callIdFromClientNonce, sliceWellFormed } from "@autobots/core";
import { changeMessageBlocks, isUniqueViolation } from "@autobots/db";
import { publishMessage } from "../runs/assembly/run-messages.js";
import type { ExecutorDeps } from "../runs/executor/executor-deps.js";

/** end_call: titles the call's chat marker and records that the call ended. */
export async function endCallFromTool(
  deps: ExecutorDeps,
  run: { id: string; spaceId: string; threadId: string; botId: string; trigger: string },
  threadId: string,
  botId: string,
  args: Record<string, unknown>,
  callClientNonceForRun: string | null | undefined,
  callEndRun: boolean,
) {
  const callId = callIdFromClientNonce(callClientNonceForRun);
  const title = sliceWellFormed(String(args.title ?? "").trim(), 40);
  const farewell = sliceWellFormed(String(args.farewell ?? "").trim(), 160);
  // The client may have hung up first and already closed the card: title that
  // marker instead of leaving a second one behind. The marker's deterministic
  // nonce is the idempotency key, so a resumed run cannot double-publish.
  const nonce = callId ? `${CALL_CLIENT_NONCE_PREFIX}${callId}:marker` : undefined;
  const findMarker = async () =>
    nonce
      ? await deps.prisma.message.findUnique({
          where: { threadId_clientNonce: { threadId: threadId, clientNonce: nonce } },
          select: { id: true, blocks: true },
        })
      : null;
  let existing = await findMarker();
  let markerId = "";
  let changed = true;
  if (!existing) {
    try {
      const marker = await publishMessage(
        deps,
        run,
        "bot",
        [{ kind: "voice_call", ...(callId ? { callId } : {}), title, farewell }],
        true,
        nonce,
      );
      markerId = marker?.id ?? "";
    } catch (error) {
      if (!isUniqueViolation(error)) throw error;
      existing = await findMarker();
    }
  }
  if (existing) {
    const next = changeMessageBlocks(existing, (block) => {
      if (block.kind !== "voice_call" || block.callId !== callId) return block;
      const titled = { ...block, title, ...(farewell ? { farewell } : {}) };
      return JSON.stringify(titled) === JSON.stringify(block) ? block : titled;
    });
    changed = next !== null;
    if (next) {
      const { blocks } = next;
      await deps.prisma.message.update({
        where: { id: existing.id },
        data: { blocks: next.stored },
      });
      await deps.events.append({
        spaceId: run.spaceId,
        threadId: threadId,
        botId,
        runId: run.id,
        type: "thread.message.updated",
        payload: { messageId: existing.id, role: "bot", blocks, callId },
      });
    }
    markerId = existing.id;
  }
  if (changed) {
    await deps.events.append({
      spaceId: run.spaceId,
      threadId: threadId,
      botId,
      runId: run.id,
      type: "thread.call.ended",
      payload: {
        botId,
        threadId: threadId,
        runId: run.id,
        callId,
        title,
        farewell,
        messageId: markerId,
      },
    });
  }
  return {
    ok: callEndRun
      ? "The call is already closed and now carries your title. The user is reading, not listening: finish any remaining work as a normal chat reply with full formatting."
      : "Call ended and your farewell was spoken. The user is now reading, not listening: finish any remaining work as a normal chat reply with full formatting.",
  };
}
