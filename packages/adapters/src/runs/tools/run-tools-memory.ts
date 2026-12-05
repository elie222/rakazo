import { MemoryRevisionConflictError } from "@rakazo/adapter-kit";
import {
  HistoryReadInputSchema,
  HistorySearchInputSchema,
  isDeletableMemoryDocument,
  MEMORY_INDEX_PATH,
} from "@rakazo/contracts";
import { readHistory, searchHistory } from "@rakazo/db";
import { bestEffort } from "@rakazo/logging";
import type { MemoryOperation } from "@rakazo/memory";
import { importanceToLabel } from "@rakazo/memory";
import { redactConnectorPayload } from "../../integrations/connector-safety.js";
import { resolveMemoryEntryStore } from "../../memory/memory-context.js";
import { latestEndedDate, stampMemoryEntry, userMemoryDate } from "../../memory/memory-expiry.js";
import { reportRecallFailure } from "../../memory/memory-failures.js";
import { editMemory } from "../../memory/memory-tools.js";
import { MAX_RECALLED_MEMORIES } from "../../runtime/context/history-compaction.prompt.js";
import {
  REMEMBER_ALREADY_SAVED_NOTE,
  RememberInputSchema,
} from "../../tools/builtin-conversation.tool-definition.js";
import { SearchMemoryInputSchema } from "../../tools/builtin-memory.tool-definition.js";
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

function normalizeRememberArgs(args: Record<string, unknown>): Record<string, unknown> {
  const dropBlankOptional = (obj: Record<string, unknown>, keys: readonly string[]) => {
    const copy: Record<string, unknown> = { ...obj };
    for (const key of keys) {
      const value = copy[key];
      if (value === null || (typeof value === "string" && !value.trim())) {
        delete copy[key];
      }
    }
    return copy;
  };
  const top = dropBlankOptional(args, ["path"]);
  if (Array.isArray(top.operations)) {
    top.operations = top.operations.map((op) =>
      op && typeof op === "object" && !Array.isArray(op)
        ? dropBlankOptional(op as Record<string, unknown>, [
            "id",
            "old_text",
            "topic",
            "kind",
            "importance",
            "until",
          ])
        : op,
    );
  }
  return top;
}

function toMemoryOperations(
  operations: ReadonlyArray<
    | {
        action: "add";
        content: string;
        topic?: string;
        kind?: "profile" | "log";
        importance?: "critical" | "normal" | "low";
        until?: string;
      }
    | {
        action: "replace";
        id?: string;
        old_text?: string;
        content: string;
        topic?: string;
        kind?: "profile" | "log";
        importance?: "critical" | "normal" | "low";
        until?: string;
      }
    | { action: "remove"; id?: string; old_text?: string }
  >,
): MemoryOperation[] {
  return operations.map((operation) => {
    if (operation.action === "remove") {
      return {
        action: "remove",
        ...(operation.id ? { id: operation.id } : {}),
        ...(operation.old_text ? { old_text: operation.old_text } : {}),
      };
    }
    if (operation.action === "replace") {
      return {
        action: "replace",
        ...(operation.id ? { id: operation.id } : {}),
        ...(operation.old_text ? { old_text: operation.old_text } : {}),
        content: operation.content,
        ...(operation.topic ? { topic: operation.topic } : {}),
        ...(operation.kind ? { kind: operation.kind } : {}),
        ...(operation.importance ? { importance: operation.importance } : {}),
        ...(operation.until ? { until: operation.until } : {}),
      };
    }
    return {
      action: "add",
      content: operation.content,
      ...(operation.topic ? { topic: operation.topic } : {}),
      ...(operation.kind ? { kind: operation.kind } : {}),
      ...(operation.importance ? { importance: operation.importance } : {}),
      ...(operation.until ? { until: operation.until } : {}),
    };
  });
}

function formatMemoryArchivedTag(expiresAt: string | null, endsWhen: string | null): string {
  if (expiresAt) return `[archived, ended ${expiresAt}]`;
  if (endsWhen) return `[archived, ended when ${endsWhen}]`;
  return "[archived]";
}

/** Memory documents, semantic memory and thread history. */
export const memoryTools: ToolHandlers = {
  async remember(ctx, call) {
    const { deps, runId, bot, thread, context, run } = ctx;
    const parsed = RememberInputSchema.safeParse(normalizeRememberArgs(call.args));
    if (!parsed.success) return call.finish({ error: argsError(parsed.error) });
    const now = deps.now?.() ?? new Date();
    const today = await userMemoryDate(deps.prisma, run.userId, now);
    const memoryEntries = resolveMemoryEntryStore(deps);
    if (memoryEntries) {
      ctx.state.seenMemoryEntryIds ??= new Set();
      const result = await memoryEntries.applyOperations({
        spaceId: run.spaceId,
        userId: run.userId,
        botId: bot.id,
        scope: parsed.data.shared ? "user" : "bot",
        documentPath: parsed.data.path?.trim() || MEMORY_INDEX_PATH,
        operations: toMemoryOperations(parsed.data.operations),
        today,
        endedBefore: latestEndedDate(now),
        now,
        seenEntryIds: ctx.state.seenMemoryEntryIds,
        sourceRunId: runId,
        sourceThreadId: thread.id,
      });
      if (!result.ok) {
        return call.finish({
          error: result.error,
          ...(result.closestEntries?.length ? { entries: result.closestEntries } : {}),
        });
      }
      for (const id of result.addedSeenEntryIds) {
        ctx.state.seenMemoryEntryIds.add(id);
      }
      const created = result.created.map((entry) => ({
        id: entry.shortId,
        topic: entry.topic,
        kind: entry.kind,
        tier: entry.tier,
        content: entry.content,
      }));
      const replaced = result.replaced.map(({ previous, current }) => ({
        previousId: previous.shortId,
        id: current.shortId,
      }));
      const removed = result.removed.map((entry) => entry.shortId);
      const demotedToCold = result.demoted.map((entry) => entry.shortId);
      const alreadySavedNote =
        result.alreadySaved && result.alreadySaved.length > 0
          ? {
              alreadySaved: result.alreadySaved,
              note: REMEMBER_ALREADY_SAVED_NOTE,
            }
          : undefined;
      return call.finish({
        ok: true,
        ...(created.length ? { created } : {}),
        ...(replaced.length ? { replaced } : {}),
        ...(removed.length ? { removed } : {}),
        ...(demotedToCold.length ? { demotedToCold } : {}),
        ...alreadySavedNote,
      });
    }

    const operations = parsed.data.operations.map((operation) =>
      operation.action !== "remove" && operation.content?.trim()
        ? { ...operation, content: stampMemoryEntry(operation.content, today, operation.until) }
        : operation,
    );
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
            note: REMEMBER_ALREADY_SAVED_NOTE,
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
  async search_memory(ctx, call) {
    const { deps, bot, context, run } = ctx;
    const parsed = SearchMemoryInputSchema.safeParse(withoutBlankFields(call.args));
    if (!parsed.success) return call.finish({ error: argsError(parsed.error) });
    const memoryEntries = resolveMemoryEntryStore(deps);
    if (!memoryEntries) {
      if (parsed.data.query) {
        const limit = parsed.data.limit ?? 20;
        const requestedScope = parsed.data.scope ?? "all";
        let rawHits: Awaited<ReturnType<typeof deps.memory.search>>;
        if (requestedScope === "bot") {
          rawHits = await deps.memory.search(
            { query: parsed.data.query, scope: "bot", botId: bot.id },
            context,
          );
        } else if (requestedScope === "shared") {
          rawHits = await deps.memory.search({ query: parsed.data.query, scope: "user" }, context);
        } else {
          const [botHits, sharedHits] = await Promise.all([
            deps.memory.search({ query: parsed.data.query, scope: "bot", botId: bot.id }, context),
            deps.memory.search({ query: parsed.data.query, scope: "user" }, context),
          ]);
          rawHits = [...botHits, ...sharedHits];
        }
        const fallbackPayload = {
          hits: rawHits.slice(0, limit),
          coldTopics: [],
          totalColdCount: 0,
        };
        const finalFallback = ctx.secrets?.length
          ? redactConnectorPayload(fallbackPayload, ctx.secrets)
          : fallbackPayload;
        return call.finish(finalFallback);
      }
      return call.finish({ hits: [], coldTopics: [], totalColdCount: 0 });
    }

    const response = await memoryEntries.searchEntries({
      spaceId: run.spaceId,
      botId: bot.id,
      query: parsed.data.query,
      topic: parsed.data.topic,
      scope: parsed.data.scope ?? "all",
      limit: parsed.data.limit,
    });

    const payload = {
      hits: response.hits.map((hit) => ({
        id: hit.entry.shortId,
        scope: hit.entry.scope === "user" ? ("shared" as const) : ("bot" as const),
        topic: hit.entry.topic,
        tier: hit.entry.tier,
        kind: hit.entry.kind,
        importance: importanceToLabel(hit.entry.importance),
        content: hit.entry.content,
        ...(hit.entry.savedDate ? { savedDate: hit.entry.savedDate } : {}),
        ...(hit.expiresAt ? { expiresAt: hit.expiresAt } : {}),
        ...(hit.endsWhen ? { endsWhen: hit.endsWhen } : {}),
        ...(hit.archived ? { status: formatMemoryArchivedTag(hit.expiresAt, hit.endsWhen) } : {}),
      })),
      coldTopics: response.coldTopics,
      totalColdCount: response.totalColdCount,
    };
    const finalPayload = (
      ctx.secrets?.length ? redactConnectorPayload(payload, ctx.secrets) : payload
    ) as typeof payload;

    ctx.state.seenMemoryEntryIds ??= new Set();
    const visibleHitIds: string[] = [];
    for (const [index, hit] of response.hits.entries()) {
      // Do not mark hits as seen when redaction hid or masked part of their content from the bot.
      if (finalPayload.hits[index]?.content !== hit.entry.content) continue;
      ctx.state.seenMemoryEntryIds.add(hit.entry.id);
      visibleHitIds.push(hit.entry.id);
    }
    if (visibleHitIds.length > 0) {
      void bestEffort(
        "record memory hits",
        memoryEntries.recordHits(visibleHitIds, deps.now?.() ?? new Date()),
      );
    }

    return call.finish(finalPayload);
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
    const memoryEntries = resolveMemoryEntryStore(deps);
    const { removed } = memoryEntries
      ? await memoryEntries.removeDocumentWithEntries({
          id: doc.id,
          spaceId: context.spaceId,
          scope: "user",
          botId: null,
          documentPath: doc.path,
        })
      : await deps.memory.remove({ id: doc.id, scope: "user", path: doc.path }, context);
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
