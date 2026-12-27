import type { AgentRunRequest, LiveMemoryBatch, LiveMemoryNote } from "@rakazo/adapter-kit";
import type { MessageBlock } from "@rakazo/contracts";
import { deadlineSignal, redactSecrets, sliceWellFormed } from "@rakazo/core";
import { bestEffort } from "@rakazo/logging";
import { redactKeptToolText } from "../integrations/connector-safety.js";
import type { RunContext } from "../runs/assembly/run-context.js";
import { messageBlocksText } from "../runs/assembly/run-replies.prompt.js";
import { isSecretTool } from "../runs/turn/tool-completion-audit.js";
import {
  formatRecalledMemory,
  MAX_RECALLED_MEMORIES,
} from "../runtime/context/history-compaction.prompt.js";
import { warnMemoryAccountRefused } from "./memory-failures.js";
import { shownRecalledMemory } from "./recalled-memory.js";

/** Only observe the owner's message, never the assembled prompt, steering or attachments. */
export function liveMemory(
  ctx: Pick<RunContext, "deps" | "run" | "secrets" | "context" | "thread" | "bot"> & {
    memory: Pick<RunContext["memory"], "semantic">;
  },
  message: { id: string; role: string; blocks: MessageBlock[]; createdAt?: Date } | undefined,
  speaker?: string,
): AgentRunRequest["liveMemory"] {
  const { run, thread, deps, secrets } = ctx;
  const { spaceId, userId, botId } = run;
  const provider = ctx.memory.semantic;
  const live = provider?.live;
  const identity = provider?.connectionIdentity;
  if (
    !live ||
    !identity ||
    !provider.retainConversation ||
    run.trigger !== "user" ||
    userId !== ctx.bot.userId ||
    thread.groupId ||
    thread.botId !== botId ||
    thread.externalConversationId ||
    message?.role !== "user" ||
    message.id !== run.sourceMessageId
  )
    return;

  const content = sliceWellFormed(
    redactSecrets(messageBlocksText(message.blocks).trim(), secrets),
    8000,
  );
  if (!content) return;
  const target = { threadId: thread.id, generation: thread.historyCompactionGeneration, botId };
  const stop = new AbortController();
  const ready = new Map<number, LiveMemoryNote>();
  const signal = AbortSignal.any([ctx.context.signal, stop.signal]);
  let remaining = 32;
  let delivered = 0;
  let acknowledged = 0;
  let pending = Promise.resolve();

  const { append, toolExcerpts } = live;
  async function current() {
    const [configured, sameChat] = await Promise.all([
      deps.memoryProviders.resolve(spaceId),
      deps.prisma.thread.findFirst({
        where: { id: thread.id, spaceId, botId, historyCompactionGeneration: target.generation },
        select: { id: true },
      }),
    ]);
    return (
      sameChat &&
      configured &&
      configured.provider.connectionIdentity === identity &&
      configured.provider.live?.toolExcerpts === toolExcerpts
    );
  }

  // Coalesce batches while the server is busy. Neither a slow observer nor a failed one
  // can hold up the next model call. The normal committed turn still owns turn_end.
  const queued: LiveMemoryBatch["tools"] = [];
  function send(prompt?: LiveMemoryBatch["prompt"]) {
    pending = pending
      .then(async () => {
        if (signal.aborted || (!prompt && !queued.length)) return;
        if (!(await current()) || signal.aborted) return stop.abort();
        const ack = delivered;
        const response = await append(
          {
            ...target,
            prompt,
            tools: queued.splice(0),
            acknowledged: ack || undefined,
          },
          { ...ctx.context, signal },
        );
        if (!response.ok) {
          if (response.accountRefused) warnMemoryAccountRefused("recall", response.error);
          return stop.abort();
        }
        acknowledged = ack;
        if (response.value.length && !(await current())) return stop.abort();
        for (const note of response.value) {
          if (note.sequence > delivered && ready.size < MAX_RECALLED_MEMORIES)
            ready.set(note.sequence, note);
        }
      })
      .catch(() => stop.abort());
  }

  send({
    messageId: message.id,
    role: "user",
    content,
    speaker: speaker && redactSecrets(speaker, secrets),
    timestamp: (message.createdAt ?? run.createdAt).toISOString(),
  });
  return {
    afterTools(tools) {
      if (signal.aborted || !remaining) return;
      for (const tool of tools) {
        if (isSecretTool(tool.name)) continue;
        queued.push({
          id: tool.id,
          name: sliceWellFormed(redactSecrets(tool.name, secrets), 128),
          failed: tool.failed,
          ...(toolExcerpts && {
            excerpt: sliceWellFormed(redactKeptToolText(tool.text(), secrets), 1200),
          }),
        });
        remaining--;
        if (remaining === 0) break;
      }
      if (queued.length) send();
    },
    take() {
      if (signal.aborted || !ready.size) return;
      const notes = [...ready.values()];
      ready.clear();
      delivered = Math.max(...notes.map((note) => note.sequence));
      return formatRecalledMemory(
        notes.map((note) => {
          const shown = shownRecalledMemory(note, secrets);
          return { ...shown, memory: sliceWellFormed(shown.memory, 800) };
        }),
      );
    },
    close() {
      // Only acknowledge notes actually put into the model context. Later ones stay
      // available on the next turn, even if a different process runs it.
      if (!signal.aborted && delivered > acknowledged) {
        void bestEffort(
          "acknowledge live memory",
          current().then((active) => {
            if (!active || ctx.context.signal.aborted) return;
            return append(
              { ...target, tools: [], acknowledged: delivered },
              { ...ctx.context, signal: deadlineSignal(5000, ctx.context.signal) },
            );
          }),
        );
      }
      stop.abort();
    },
  };
}
