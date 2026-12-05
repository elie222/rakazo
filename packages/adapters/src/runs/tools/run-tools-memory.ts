import { MemoryRevisionConflictError } from "@rakazo/adapter-kit";
import {
  HistoryReadInputSchema,
  HistorySearchInputSchema,
  isDeletableMemoryDocument,
  isSharedProjectPagePath,
  MEMORY_INDEX_PATH,
  memoryMaxBytes,
  SHARED_MEMORY_MAX_DOCUMENTS,
} from "@rakazo/contracts";
import { botMemoryMaxBytes } from "@rakazo/core/node/bot-memory-limit";
import { readHistory, searchHistory } from "@rakazo/db";
import { redactConnectorPayload } from "../../integrations/connector-safety.js";
import { stampMemoryEntry, userMemoryDate } from "../../memory/memory-expiry.js";
import { reportRecallFailure } from "../../memory/memory-failures.js";
import { editMemory } from "../../memory/memory-tools.js";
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

async function readHistoryTool(ctx: RunContext, call: ToolCall) {
  const { deps, run } = ctx;
  const { name, args } = call;
  const crossChat =
    name === "search_history"
      ? args.scope === "my_chats"
      : typeof args.threadId === "string" &&
        args.threadId !== (ctx.source.conversationThreadId ?? run.threadId);
  // Channel or webhook text claimed mid-turn revokes the grant for the rest of the run.
  const allowMyChats =
    crossChat && ctx.source.myChatsAllowed && !(await ctx.trust.receivedOutsideMessage());
  const scope = {
    spaceId: run.spaceId,
    threadId: ctx.source.conversationThreadId ?? run.threadId,
    botId: run.botId,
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
    const owner = parsed.data.shared
      ? { scope: "user" as const }
      : { scope: "bot" as const, botId: bot.id };
    // A save may edit any document the memory already has, such as an imported one. A path it
    // does not have means the index, so models cannot invent file names to get past the size
    // cap. The one exception is a shared project page, and only up to a fixed number of pages.
    const requested = parsed.data.path?.trim() || MEMORY_INDEX_PATH;
    const startsProjectPage = owner.scope === "user" && isSharedProjectPagePath(requested);
    const read = (path: string) => deps.memory.read({ ...owner, path }, context);
    // A concurrent save changes the revision, so re-read and apply the edit again.
    for (let attempt = 1; ; attempt += 1) {
      let snapshot = await read(requested);
      let path = requested;
      if (!snapshot.documents[0] && requested !== MEMORY_INDEX_PATH) {
        if (startsProjectPage) {
          const pages = (await deps.memory.read(owner, context)).documents.length;
          if (pages >= SHARED_MEMORY_MAX_DOCUMENTS)
            return call.finish({
              error: `Shared memory already has ${pages} documents, the most a bot may start, so ${requested} was not created and nothing was saved. Add to an existing page, or ask the user to delete one.`,
            });
        } else {
          snapshot = await read(MEMORY_INDEX_PATH);
          path = MEMORY_INDEX_PATH;
        }
      }
      const existing = snapshot.documents[0];
      path = existing?.path ?? path;
      const edit = editMemory(
        existing?.content ?? "",
        operations,
        memoryMaxBytes(owner.scope, path, botMemoryMaxBytes()),
      );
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
    const { deps, context } = ctx;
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
    const response = await ctx.memory.semantic!.recall(
      {
        query: String(args.query ?? ""),
        scope: ctx.memory.scope!,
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
    const response = await ctx.memory.semantic.reflect(
      { query: String(args.query ?? ""), botId: bot.id, scope: ctx.memory.scope! },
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
    return call.finish(
      await ctx.memory.semantic!.save(
        {
          content: String(args.content ?? ""),
          scope: ctx.memory.scope!,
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
    return call.finish(
      await ctx.memory.semantic.forget(
        {
          id: String(args.id ?? ""),
          scope: ctx.memory.scope!,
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
