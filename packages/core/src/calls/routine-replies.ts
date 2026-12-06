import type { MessageBlock } from "@rakazo/contracts";
import { speechFromBlocks } from "./speech-text.js";

type RunEvent = { type: string; runId?: string; payload?: Record<string, unknown> };
type ReplyMessage = {
  id: string;
  role: string;
  runId?: string;
  blocks: readonly MessageBlock[];
};

export type RoutineReply = { messageId: string; text: string };

/**
 * Picks out, from a live thread feed, the finished replies of webhook runs. A call speaks its own
 * replies from its message group; these arrive from outside it. Each reply is returned once.
 */
export function createRoutineReplyWatch() {
  const webhookRuns = new Set<string>();
  const running = new Set<string>();
  /** Completed runs whose reply has not reached the thread yet. */
  const completed = new Set<string>();
  return {
    /** Runs already working when the feed was first read. */
    seed(runs: readonly { id: string; trigger?: string }[]): void {
      for (const run of runs) {
        if (run.trigger !== "webhook") continue;
        webhookRuns.add(run.id);
        running.add(run.id);
      }
    },
    /**
     * The thread without what webhook runs wrote. A call's own replies are found by their place
     * in its run of messages, which a routine reply landing in between would otherwise end.
     */
    without<T extends { runId?: string }>(messages: T[]): T[] {
      return messages.filter((message) => !message.runId || !webhookRuns.has(message.runId));
    },
    /** `messages` is the thread after `event` has been applied. */
    take(event: RunEvent, messages: readonly ReplyMessage[]): RoutineReply[] {
      const { runId } = event;
      if (runId) {
        if (event.type === "run.started" && event.payload?.trigger === "webhook") {
          webhookRuns.add(runId);
          running.add(runId);
        } else if (event.type === "run.completed") {
          if (running.delete(runId)) completed.add(runId);
        } else if (event.type === "run.failed" || event.type === "run.cancelled") {
          running.delete(runId);
        }
      }
      const replies: RoutineReply[] = [];
      for (const id of completed) {
        const message = messages.findLast(
          (candidate) =>
            candidate.runId === id &&
            candidate.role === "bot" &&
            !candidate.id.startsWith("progress:") &&
            !candidate.id.startsWith("subagent:"),
        );
        if (!message) continue;
        completed.delete(id);
        const text = speechFromBlocks([...message.blocks]).trim();
        if (text) replies.push({ messageId: message.id, text });
      }
      return replies;
    },
  };
}
