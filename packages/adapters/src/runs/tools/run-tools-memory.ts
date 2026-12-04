import { MemoryRevisionConflictError } from "@rakazo/adapter-kit";
import {
  HistoryReadInputSchema,
  HistorySearchInputSchema,
  isDeletableMemoryDocument,
  MEMORY_INDEX_PATH,
} from "@rakazo/contracts";
import { botAudience, readHistory, searchHistory } from "@rakazo/db";
import { redactConnectorPayload } from "../../integrations/connector-safety.js";
import { stampMemoryEntry, userMemoryDate } from "../../memory/memory-expiry.js";
import { reportRecallFailure } from "../../memory/memory-failures.js";
import { editMemory } from "../../memory/memory-tools.js";
import { chatSharedWithChosenPeople, chatSpeakers } from "../../messaging/chat-speakers.js";
import { MAX_RECALLED_MEMORIES } from "../../runtime/context/history-compaction.prompt.js";
import { RememberInputSchema } from "../../tools/builtin-conversation.tool-definition.js";
import type { RunContext } from "../assembly/run-context.js";
import { markReadOutsideContent } from "../assembly/run-context.js";
import { argsError } from "../turn/tool-args.js";
import type { ToolCall, ToolHandlers } from "./run-tool-gate.js";

/** Cross-chat history requires a surviving direct human request in this app thread. */
export function historyMyChatsAllowed(
  run: { trigger: string; threadId: string },
  source: { role: string; threadId: string } | null,
  external: boolean,
): boolean {
  return (
    !external &&
    (run.trigger === "user" || run.trigger === "follow_up") &&
    source?.role === "user" &&
    source.threadId === run.threadId
  );
}

/**
 * Models often fill optional fields they do not use with "" or null (botId: "", linkedRunId: "").
 * No history field means anything when blank, so a blank field counts as not given.
 */
export function withoutBlankFields(args: Record<string, unknown>): Record<string, unknown> {
  return Object.fromEntries(
    Object.entries(args).filter(
      ([, value]) => value !== null && !(typeof value === "string" && !value.trim()),
    ),
  );
}

async function currentChatAudience(
  prisma: RunContext["deps"]["prisma"],
  botId: string,
  conversationThreadId: string,
): Promise<string[] | undefined> {
  const speakers = await chatSpeakers(prisma, botId, conversationThreadId);
  const audiences = await Promise.all(speakers.map((speaker) => botAudience(prisma, speaker)));
  const selected = audiences.filter((audience): audience is string[] => audience !== undefined);
  if (!selected.length) return undefined;
  return selected[0]!.filter((userId) =>
    selected.slice(1).every((audience) => audience.includes(userId)),
  );
}

async function readHistoryTool(ctx: RunContext, call: ToolCall) {
  const { deps, run } = ctx;
  const { name, args } = call;
  const conversationThreadId = ctx.source?.conversationThreadId ?? run.threadId;
  const crossChat =
    name === "search_history"
      ? args.scope === "my_chats"
      : typeof args.threadId === "string" && args.threadId !== conversationThreadId;
  // Channel or webhook text claimed mid-turn revokes the grant for the rest of the run.
  const allowMyChats =
    crossChat && ctx.source.myChatsAllowed && !(await ctx.trust.receivedOutsideMessage());
  const scope = {
    spaceId: run.spaceId,
    threadId: conversationThreadId,
    botId: run.botId,
    viewerUserId: run.userId,
    readerAudience: crossChat
      ? await currentChatAudience(deps.prisma, run.botId, conversationThreadId)
      : undefined,
    channelId: ctx.source.channelId,
    searchBeforeSeq: ctx.source.historySearchBeforeSeq,
    allowMyChats,
    searchAt: run.createdAt,
    ...(run.trigger === "routine" ? { ownerOnly: run.userId } : {}),
  };
  const given = withoutBlankFields(args);
  let response: Awaited<ReturnType<typeof searchHistory | typeof readHistory>>;
  if (name === "search_history") {
    const parsed = HistorySearchInputSchema.safeParse(given);
    if (!parsed.success) return call.finish({ error: argsError(parsed.error) });
    response = await searchHistory(deps.prisma, scope, parsed.data);
  } else {
    const parsed = HistoryReadInputSchema.safeParse(given);
    if (!parsed.success) return call.finish({ error: argsError(parsed.error) });
    response = await readHistory(deps.prisma, scope, parsed.data);
  }
  const redacted = redactConnectorPayload(response, ctx.secrets);
  // Redaction can expand short synthetic credentials; never let Pi clip the JSON.
  if (Buffer.byteLength(JSON.stringify(redacted), "utf8") > 11_000) {
    return call.finish({
      untrusted: true,
      error:
        "Redacted history exceeds the response budget. Retry with limit 1 or a narrower linked run.",
    });
  }
  // Files the bot can now see are copied before its next computer tool.
  ctx.computer.copyEarlierFiles(
    response.messages.flatMap((message) =>
      (message.attachments ?? []).map((file) => ({
        kind: "file" as const,
        artifactId: file.artifactId,
        name: file.name,
        mimeType: file.mimeType,
        size: file.size,
      })),
    ),
  );
  return call.finish(redacted);
}

/**
 * Re-evaluate whether this chat is restricted to chosen people before calling a semantic memory
 * provider, so a bot narrowed mid-run cannot read or write Space-wide shared memory.
 */
async function currentMemoryScope(ctx: RunContext) {
  const scope = ctx.memory.scope!;
  if (scope === "isolated") return scope;
  if (
    ctx.bot &&
    (await chatSharedWithChosenPeople(ctx.deps.prisma, ctx.bot.id, ctx.thread?.groupId))
  ) {
    return "isolated" as const;
  }
  return scope;
}

/** Memory documents, semantic memory and thread history. */
export const memoryTools: ToolHandlers = {
  async remember(ctx, call) {
    const { deps, runId, bot, thread, context, run } = ctx;
    const { args } = call;
    const parsed = RememberInputSchema.safeParse(args);
    if (!parsed.success) return call.finish({ error: argsError(parsed.error) });
    const today = await userMemoryDate(deps.prisma, run.userId, deps.now?.() ?? new Date());
    const operations = parsed.data.operations.map((operation) =>
      operation.action !== "remove" && operation.content?.trim()
        ? { ...operation, content: stampMemoryEntry(operation.content, today, operation.until) }
        : operation,
    );
    if (
      parsed.data.shared &&
      bot &&
      (await chatSharedWithChosenPeople(deps.prisma, bot.id, thread?.groupId))
    ) {
      return call.finish({
        error:
          "This bot is shared with only chosen people, so it can't write to shared memory. Save to this bot's own memory instead.",
      });
    }
    const owner = parsed.data.shared
      ? { scope: "user" as const }
      : { scope: "bot" as const, botId: bot.id };
    // A save may edit any document the memory already has, such as an imported one. A path it
    // does not have means the index: a save never creates a document, so models cannot
    // invent file names to get past the size cap.
    const requested = parsed.data.path?.trim() || MEMORY_INDEX_PATH;
    const read = (path: string) => deps.memory.read({ ...owner, path }, context);
    // A concurrent save changes the revision, so re-read and apply the edit again.
    for (let attempt = 1; ; attempt += 1) {
      let snapshot = await read(requested);
      if (!snapshot.documents[0] && requested !== MEMORY_INDEX_PATH)
        snapshot = await read(MEMORY_INDEX_PATH);
      const existing = snapshot.documents[0];
      const path = existing?.path ?? MEMORY_INDEX_PATH;
      const edit = editMemory(existing?.content ?? "", operations);
      if ("error" in edit) return call.finish(edit);
      const { content, alreadySaved } = edit;
      // Without this, a model reads the unchanged add as a new copy and deletes the original.
      const result = alreadySaved
        ? {
            ok: true,
            alreadySaved,
            note: "Memory already had these entries, so they were not added again. Keep the existing entries.",
          }
        : { ok: true };
      if (content === (existing?.content ?? "")) return call.finish(result);
      try {
        await deps.memory.commit(
          {
            ...owner,
            path,
            content,
            expectedRevision: existing?.revision ?? 0,
            sourceRunId: runId,
            sourceThreadId: thread.id,
          },
          context,
        );
        return call.finish(result);
      } catch (error) {
        if (!(error instanceof MemoryRevisionConflictError) || attempt >= 3) throw error;
      }
    }
  },
  async delete_shared_memory(ctx, call) {
    const { deps, context, bot, thread } = ctx;
    if (bot && (await chatSharedWithChosenPeople(deps.prisma, bot.id, thread?.groupId))) {
      return call.finish({
        error: "This bot is shared with only chosen people, so it can't change shared memory.",
      });
    }
    const path = String(call.args.path ?? "").trim();
    if (!path) return call.finish({ error: "path is required" });
    if (!isDeletableMemoryDocument(path)) {
      return call.finish({ error: `${path} cannot be deleted; edit its content instead.` });
    }
    const doc = (await deps.memory.read({ scope: "user", path }, context)).documents[0];
    if (!doc) return call.finish({ error: `No shared memory document named ${path}.` });
    // The id pins the document just read, so a newer one saved at the same path stays.
    const { removed } = await deps.memory.remove(
      { id: doc.id, scope: "user", path: doc.path },
      context,
    );
    if (!removed) return call.finish({ error: `${path} was already deleted.` });
    return call.finish({ ok: true, path: doc.path });
  },
  async recall_memory(ctx, call) {
    const { bot, thread, context } = ctx;
    const { args } = call;
    const scope = await currentMemoryScope(ctx);
    const response = await ctx.memory.semantic!.recall(
      {
        query: String(args.query ?? ""),
        scope,
        botId: bot.id,
        ...(thread.historyCompactedUpToSeq == null
          ? {}
          : { historyGeneration: thread.historyCompactionGeneration }),
        limit: MAX_RECALLED_MEMORIES,
      },
      context,
    );
    if (!response.ok) reportRecallFailure(response);
    // All recalled knowledge is derived data; an omitted provider marker cannot certify it.
    if (response.ok && response.value.length > 0) {
      await markReadOutsideContent(ctx, response.value);
    }
    return response;
  },
  async reflect_memory(ctx, call) {
    const { bot, context } = ctx;
    const { args } = call;
    if (!ctx.memory.semantic?.reflect) {
      return { error: "This memory provider cannot answer questions from memory." };
    }
    const scope = await currentMemoryScope(ctx);
    const response = await ctx.memory.semantic.reflect(
      { query: String(args.query ?? ""), botId: bot.id, scope },
      context,
    );
    if (!response.ok) return response;
    const text = response.value.trim();
    // Reflection is provider-generated prose; it cannot attest that its answer is clean.
    if (text) await markReadOutsideContent(ctx, text);
    return { ok: true, value: text || "No relevant memories." };
  },
  search_history: readHistoryTool,
  read_history: readHistoryTool,
  async save_memory(ctx, call) {
    const { bot, context } = ctx;
    const { args } = call;
    const scope = await currentMemoryScope(ctx);
    return call.finish(
      await ctx.memory.semantic!.save(
        {
          content: String(args.content ?? ""),
          scope,
          botId: bot.id,
          source: { kind: "durable" },
        },
        context,
      ),
    );
  },
  async forget_memory(ctx, call) {
    const { bot, context } = ctx;
    const { args } = call;
    if (!ctx.memory.semantic?.forget) {
      return call.finish({
        error: "This memory provider does not support forgetting individual facts.",
      });
    }
    const scope = await currentMemoryScope(ctx);
    return call.finish(
      await ctx.memory.semantic.forget(
        {
          id: String(args.id ?? ""),
          scope,
          botId: bot.id,
          ...(typeof args.entity === "string" && args.entity.trim()
            ? { entity: args.entity.trim() }
            : {}),
          ...(typeof args.reason === "string" && args.reason.trim()
            ? { reason: args.reason.trim() }
            : {}),
        },
        context,
      ),
    );
  },
};
