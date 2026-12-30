import type { MessageBlock } from "@rakazo/contracts";

/** Remove the quota wait overlay without changing the unfinished reply. */
export function clearQuotaWaitActivity(blocks: MessageBlock[]): MessageBlock[] {
  const hasQuotaWait = blocks.some(
    (block) =>
      block.kind === "progress" && block.activity === true && block.quotaRetryAt !== undefined,
  );
  if (!hasQuotaWait) return blocks;
  return blocks.filter(
    (block) =>
      !(block.kind === "progress" && block.activity === true && block.quotaRetryAt !== undefined),
  );
}

/**
 * Whether a live message is writing reply text right now: its newest block is the bot's
 * own narration, with no tool waiting to run. Tool status lines don't count.
 */
export function liveMessageComposing(blocks: readonly MessageBlock[]): boolean {
  const tail = blocks.at(-1);
  return (
    tail?.kind === "progress" &&
    !tail.activity &&
    !tail.pendingToolNames?.length &&
    tail.text.trim().length > 0
  );
}

export function isComposingProgress(message: { id: string; blocks: readonly MessageBlock[] }) {
  return message.id.startsWith("progress:") && liveMessageComposing(message.blocks);
}

export const MODEL_RETRY_ACTIVITY = "Retrying the model request…";

/** A retry stays visible across concurrent runs. Otherwise only the newest run supplies activity. */
export function liveActivityLine(
  messages: readonly { id: string; blocks: readonly MessageBlock[] }[],
) {
  let newest: MessageBlock | undefined;
  for (let i = messages.length - 1; i >= 0; i--) {
    const message = messages[i];
    if (!message?.id.startsWith("progress:")) continue;
    const tail = message.blocks.at(-1);
    if (
      tail?.kind === "progress" &&
      tail.activity &&
      (tail.modelRetry || tail.quotaRetryAt !== undefined)
    )
      return tail;
    newest ??= tail;
  }
  return newest?.kind === "progress" && newest.activity ? newest : undefined;
}
