import { randomUUID } from "node:crypto";
import type { AgentRunRequest, BackgroundJobPayloads, MemoryCheckInput } from "@rakazo/adapter-kit";
import type { MessageBlock } from "@rakazo/contracts";
import { deadlineSignal, redactSecrets, sliceWellFormed } from "@rakazo/core";
import { bestEffort } from "@rakazo/logging";
import type { RunContext } from "../runs/assembly/run-context.js";
import { messageBlocksText } from "../runs/assembly/run-replies.prompt.js";
import { formatRecalledMemory } from "../runtime/context/history-compaction.prompt.js";
import { warnMemoryAccountRefused } from "./memory-failures.js";
import type { MemoryProviderResolver } from "./memory-provider-factory.js";

type Check = BackgroundJobPayloads["memory.clear-check"];

export async function clearWorkCheck(resolver: MemoryProviderResolver, payload: Check) {
  const { spaceId, userId, botId, connectionIdentity, id } = payload;
  const current = await resolver.resolve(spaceId, { retryOnFailure: true });
  const provider = current?.provider;
  if (provider?.connectionIdentity !== connectionIdentity || !provider.clearWorkCheck) return;
  const result = await provider.clearWorkCheck(id, botId, {
    spaceId,
    userId,
    botId,
    operationId: id,
    traceId: id,
    signal: deadlineSignal(10_000),
  });
  if (!result.ok && result.accountRefused) return warnMemoryAccountRefused("recall", result.error);
  if (!result.ok) throw new Error(result.error);
}

/** Only an owner's direct chat can start a check. No assembled prompt, attachment or tool output. */
export function liveMemory(
  ctx: RunContext,
  message: { id: string; role: string; blocks: MessageBlock[] } | undefined,
): AgentRunRequest["liveMemory"] {
  const { run, thread, deps, memory, secrets } = ctx;
  const { spaceId, userId, botId } = run;
  const provider = memory.semantic;
  const connectionIdentity = provider?.connectionIdentity;
  if (
    !provider?.checkWork ||
    !provider.clearWorkCheck ||
    !connectionIdentity ||
    run.trigger !== "user" ||
    userId !== ctx.bot.userId ||
    thread.groupId ||
    thread.botId !== botId ||
    ctx.privateMemberUserId ||
    ctx.source.messagingChannelRun ||
    !message ||
    message.role !== "user" ||
    message.id !== run.sourceMessageId
  )
    return;

  const source = message.blocks;
  const checkWork = provider.checkWork.bind(provider);
  const id = randomUUID();
  const payload = { spaceId, userId, botId, id, connectionIdentity };
  const replaceKey = `memory.clear-check:${id}`;
  const stop = new AbortController();
  let active: AbortSignal | undefined;
  let checking = false;
  let reads = 0;
  let note: string | undefined;
  let opened = false;

  async function current() {
    const [configured, sameChat] = await Promise.all([
      deps.memoryProviders.resolve(spaceId),
      deps.prisma.thread.findFirst({
        where: {
          id: thread.id,
          spaceId,
          botId,
          historyCompactionGeneration: thread.historyCompactionGeneration,
        },
        select: { id: true },
      }),
    ]);
    return (
      sameChat &&
      configured?.provider.checkWork &&
      configured.provider.connectionIdentity === connectionIdentity
    );
  }

  async function check(tools: { name: string; failed: boolean }[], signal: AbortSignal) {
    checking = true;
    try {
      let input: MemoryCheckInput | undefined;
      if (!opened) {
        const request = sliceWellFormed(
          redactSecrets(messageBlocksText(source), secrets).trim(),
          2000,
        );
        if (!request) return;
        // A crash or an ambiguous write must leave a durable delete, without copying chat data.
        await deps.jobs.enqueue({
          name: "memory.clear-check",
          payload,
          replaceKey,
          maxAttempts: 12,
          availableAt: new Date(Date.now() + 60_000),
        });
        if (signal.aborted || !(await current()) || signal.aborted)
          return deps.jobs.cancel(replaceKey);
        input = {
          request,
          tools: tools.slice(0, 8).map(({ name, failed }) => ({
            name: sliceWellFormed(redactSecrets(name, secrets), 128),
            failed,
          })),
        };
      }
      const result = await checkWork(id, botId, input, { ...ctx.context, signal });
      if (!result.ok || !result.value) {
        if (!result.ok && result.accountRefused) warnMemoryAccountRefused("recall", result.error);
        // An unsupported or refused opening created nothing. An ambiguous write still needs cleanup.
        if (!opened && (result.ok || result.accountRefused)) await deps.jobs.cancel(replaceKey);
        return;
      }
      if (signal.aborted) return;
      opened = true;
      if (result.value.note?.trim()) {
        if ((await current()) && !signal.aborted) note = result.value.note;
      } else if (result.value.checking && reads++ < 4) {
        checking = false;
      }
    } finally {
      if (checking) stop.abort();
    }
  }

  return {
    afterTools(tools, signal) {
      if (!opened && !tools.length) return;
      if (stop.signal.aborted || checking || signal.aborted) return;
      if (!active) {
        active = deadlineSignal(30_000, AbortSignal.any([signal, stop.signal]));
        active.addEventListener(
          "abort",
          () => {
            if (!opened) return;
            void bestEffort(
              "memory.clear-check",
              clearWorkCheck(deps.memoryProviders, payload).then(() =>
                deps.jobs.cancel(replaceKey),
              ),
            );
          },
          { once: true },
        );
      }
      if (!active.aborted) void bestEffort("live memory", check(tools, active));
    },
    take() {
      if (!note) return;
      const memory = sliceWellFormed(redactSecrets(note, secrets), 800);
      note = undefined;
      return formatRecalledMemory([{ memory }]);
    },
    close() {
      note = undefined;
      stop.abort();
    },
  };
}
