import { MemoryRevisionConflictError } from "@rakazo/adapter-kit";
import {
  HistoryReadInputSchema,
  HistorySearchInputSchema,
  isDeletableMemoryDocument,
  MEMORY_ARCHIVE_PATH,
  MEMORY_INDEX_PATH,
  MEMORY_SUGGESTION_MAX_LENGTH,
} from "@rakazo/contracts";
import { escapePromptData, REDACTED_MARKER, redactedRanges, redactSecrets } from "@rakazo/core";
import { looksLikeCredential } from "@rakazo/core/credentials";
import {
  canManageBotConversationMode,
  createMemorySuggestion,
  isPrivateBot,
  isSpaceOwner,
  readHistory,
  searchHistory,
} from "@rakazo/db";

import { bestEffort } from "@rakazo/logging";
import { z } from "zod";
import { redactConnectorPayload } from "../../integrations/connector-safety.js";
import { readAgentMemory } from "../../memory/memory-context.js";
import { latestEndedDate, stampMemoryEntry, userMemoryDate } from "../../memory/memory-expiry.js";
import { reportRecallFailure } from "../../memory/memory-failures.js";
import { searchMemoryNotes } from "../../memory/memory-query.js";
import {
  TEAM_LEARNING_ALREADY_SUGGESTED_NOTE,
  TEAM_LEARNING_CONTAINS_CREDENTIALS,
  TEAM_LEARNING_CONTENT_REQUIRED,
  TEAM_LEARNING_OUTSIDE_PRIVATE_CHAT,
  TEAM_LEARNING_SUGGESTED_NOTE,
  TEAM_LEARNING_TOO_MANY_PENDING,
  teamLearningTooLong,
} from "../../memory/memory-suggestions.prompt.js";
import { droppedQuotes, editMemory, readMemoryArchiveEntries } from "../../memory/memory-tools.js";
import { shownRecalledMemory } from "../../memory/recalled-memory.js";
import { secretFinder, visibleCodeModeActivity } from "../../routines/script-source.js";
import { MAX_RECALLED_MEMORIES } from "../../runtime/context/history-compaction.prompt.js";
import { RememberInputSchema } from "../../tools/builtin-conversation.tool-definition.js";
import type { RunContext } from "../assembly/run-context.js";
import { recordOutsideText } from "../assembly/run-context.js";
import { notifyMemorySuggestion } from "../lifecycle/run-notifications.js";
import { argsError } from "../turn/tool-args.js";
import { indexSavedNotes, noteMatches } from "./note-index.js";
import type { ToolCall, ToolHandlers } from "./run-tool-gate.js";
import {
  ALREADY_SAVED_NOTE,
  ARCHIVE_EDIT_REFUSAL,
  DROPPED_WORDING_NOTE,
  PRIVATE_BOT_MEMORY_REFUSAL,
  PRIVATE_CHAT_SHARED_MEMORY_REFUSAL,
} from "./run-tools-memory.prompt.js";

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
  const { name } = call;
  const args = withoutBlankFields(call.args);
  if (name === "read_history" && args.scriptIndex !== undefined) {
    if (
      !ctx.source.myChatsAllowed ||
      (args.threadId !== undefined && args.threadId !== run.threadId) ||
      ctx.source.channelId ||
      (await ctx.trust.receivedOutsideMessage()) ||
      typeof args.messageId !== "string" ||
      typeof args.scriptIndex !== "number" ||
      !Number.isSafeInteger(args.scriptIndex) ||
      args.scriptIndex < 0
    )
      return call.finish({ available: false });
    const records = await visibleCodeModeActivity(deps.prisma, run, args.messageId, run.threadId);
    const entry = records[args.scriptIndex];
    // Only the values this run already hides, so asking tells the bot nothing about others.
    if (entry?.source && secretFinder(ctx.secrets)({ code: entry.source })) entry.source = null;
    if (!entry) return call.finish({ available: false, count: records.length });
    const offset =
      typeof args.sourceOffset === "number" && Number.isSafeInteger(args.sourceOffset)
        ? Math.max(0, args.sourceOffset)
        : 0;
    const source = entry.source?.slice(offset, offset + 3000) ?? null;
    return call.finish(
      redactConnectorPayload(
        {
          untrusted: true,
          codeModeInspection: true,
          ...entry,
          source,
          count: records.length,
          nextOffset: entry.source && offset + 3000 < entry.source.length ? offset + 3000 : null,
        },
        ctx.secrets,
      ),
    );
  }
  // A search in this chat uses the grant too, to offer continuing in the user's other chats.
  const usesGrant =
    name === "search_history" ||
    (typeof args.threadId === "string" &&
      args.threadId !== (ctx.source.conversationThreadId ?? run.threadId));
  // Channel or webhook text claimed mid-turn revokes the grant for the rest of the run.
  const allowMyChats =
    usesGrant && ctx.source.myChatsAllowed && !(await ctx.trust.receivedOutsideMessage());
  const scope = {
    spaceId: run.spaceId,
    threadId: ctx.source.conversationThreadId ?? run.threadId,
    botId: run.botId,
    channelId: ctx.source.channelId,
    searchBeforeSeq: ctx.source.historySearchBeforeSeq,
    allowMyChats,
    requesterUserId: run.userId,
    privateMemberUserId: ctx.privateMemberUserId ?? undefined,
    searchAt: run.createdAt,
    ...(run.trigger === "routine" ? { ownerOnly: run.userId } : {}),
  };
  let response: Awaited<ReturnType<typeof searchHistory | typeof readHistory>>;
  if (name === "search_history") {
    const parsed = HistorySearchInputSchema.safeParse(args);
    if (!parsed.success) return call.finish({ error: argsError(parsed.error) });
    response = await searchHistory(deps.prisma, scope, parsed.data);
  } else {
    const parsed = HistoryReadInputSchema.safeParse(args);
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
 * Lines with every stretch a protected value covers in the whole document replaced, as the
 * memory prompt hides it, so a value spanning lines is hidden on each line it touches.
 */
function hideLines(secrets: string[], lines: string[]): string[] {
  const starts: number[] = [];
  let offset = 0;
  for (const line of lines) {
    starts.push(offset);
    offset += line.length + 1;
  }
  const lineAt = (at: number) => {
    let low = 0;
    let high = starts.length - 1;
    while (low < high) {
      const mid = Math.ceil((low + high) / 2);
      if (starts[mid]! <= at) low = mid;
      else high = mid - 1;
    }
    return low;
  };
  const spans = new Map<number, Array<[number, number]>>();
  for (const [start, end] of redactedRanges(lines.join("\n"), secrets)) {
    for (let line = lineAt(start); line <= lineAt(end - 1); line += 1) {
      const from = Math.max(start - starts[line]!, 0);
      const to = Math.min(end - starts[line]!, lines[line]!.length);
      if (to <= from) continue;
      const covered = spans.get(line);
      if (covered) covered.push([from, to]);
      else spans.set(line, [[from, to]]);
    }
  }
  return lines.map((line, i) => {
    let shown = "";
    let at = 0;
    for (const [from, to] of spans.get(i) ?? []) {
      shown += `${line.slice(at, from)}${REDACTED_MARKER}`;
      at = to;
    }
    return shown + line.slice(at);
  });
}

/**
 * Hides memory lines an edit error lists. A line that held part of a value in the stored
 * document stays hidden after an earlier operation in the batch splits that value, since the
 * batch is not saved and the stored value is intact.
 */
function errorLines(ctx: RunContext, stored: string): (lines: string[]) => string[] {
  // editMemory drops the "\r" of each "\r\n", so a value is matched in that form too.
  const secrets = [
    ...ctx.secrets,
    ...ctx.secrets.map((secret) => secret.replace(/\r(?=\n|$)/g, "")),
  ];
  const storedLines = stored.replace(/\r\n/g, "\n").split("\n");
  return (lines) => {
    const shown = hideLines(secrets, lines);
    if (lines.join("\n") === storedLines.join("\n")) return shown;
    const storedShown = hideLines(secrets, storedLines);
    // A line every stored copy hid the same way keeps that form; copies hidden differently are
    // hidden whole, so none reveals what another hid.
    const hiddenBefore = new Map<string, string>();
    storedLines.forEach((line, i) => {
      if (storedShown[i] === line) return;
      const seen = hiddenBefore.get(line);
      hiddenBefore.set(
        line,
        seen === undefined || seen === storedShown[i] ? storedShown[i]! : REDACTED_MARKER,
      );
    });
    return shown.map((now, i) => {
      const before = hiddenBefore.get(lines[i]!);
      return before === undefined || before === now ? now : REDACTED_MARKER;
    });
  };
}

const ReadMemoryArchiveInputSchema = z.object({ query: z.string().max(500).optional() });

async function readMemoryArchive(ctx: RunContext, call: ToolCall) {
  const { deps, bot, context } = ctx;
  const parsed = ReadMemoryArchiveInputSchema.safeParse(withoutBlankFields(call.args));
  if (!parsed.success) return call.finish({ error: argsError(parsed.error) });
  const query = parsed.data.query?.trim();
  const member = ctx.privateMemberUserId;
  const [memberArchive, botArchive, sharedArchive] = await Promise.all([
    member
      ? deps.memory.read(
          { scope: "member", botId: bot.id, memberUserId: member, path: MEMORY_ARCHIVE_PATH },
          context,
        )
      : { documents: [] },
    deps.memory.read({ scope: "bot", botId: bot.id, path: MEMORY_ARCHIVE_PATH }, context),
    deps.memory.read({ scope: "user", path: MEMORY_ARCHIVE_PATH }, context),
  ]);
  // Redact complete documents before formatting/truncating so clipping cannot split a secret.
  const redactDoc = (content: string) => redactSecrets(content, ctx.secrets);
  const docs = [
    ...(memberArchive.documents[0]
      ? [{ scope: "member" as const, content: redactDoc(memberArchive.documents[0].content) }]
      : []),
    ...(botArchive.documents[0]
      ? [{ scope: "bot" as const, content: redactDoc(botArchive.documents[0].content) }]
      : []),
    ...(sharedArchive.documents[0]
      ? [{ scope: "user" as const, content: redactDoc(sharedArchive.documents[0].content) }]
      : []),
  ];
  let result = readMemoryArchiveEntries(docs, query);
  // Keep the serialized JSON (including escaping and envelope) within the runtime's response budget.
  for (
    let cap = 6_000;
    Buffer.byteLength(JSON.stringify(result), "utf8") > 10_000 && cap >= 1_000;
    cap = Math.floor(cap / 2)
  ) {
    result = readMemoryArchiveEntries(docs, query, cap);
  }
  return call.finish(redactConnectorPayload(result, ctx.secrets));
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
    const member = ctx.privateMemberUserId;
    // In a private chat, shared memory reaches every member: only a Space owner writes it there.
    if (
      parsed.data.shared &&
      member &&
      !(await isSpaceOwner(deps.prisma, { spaceId: run.spaceId, userId: member }))
    )
      return call.finish({ error: PRIVATE_CHAT_SHARED_MEMORY_REFUSAL });
    // A private bot's memory reaches every member's chat, so only those who edit it in settings write it.
    if (
      !parsed.data.shared &&
      !member &&
      isPrivateBot(bot) &&
      !(await canManageBotConversationMode(deps.prisma, run, bot))
    )
      return call.finish({ error: PRIVATE_BOT_MEMORY_REFUSAL });
    if (
      parsed.data.operations.some(
        (operation) =>
          operation.action !== "remove" &&
          [operation.content, operation.until].some(
            (value) =>
              value && (looksLikeCredential(value) || redactSecrets(value, ctx.secrets) !== value),
          ),
      )
    )
      return call.finish({ error: "Memory cannot store hidden values." });
    const owner = parsed.data.shared
      ? { scope: "user" as const }
      : member
        ? { scope: "member" as const, botId: bot.id, memberUserId: member }
        : { scope: "bot" as const, botId: bot.id };
    // A save may edit any document the memory already has, such as an imported one. A path it
    // does not have means the index: a save never creates a document, so models cannot
    // invent file names to get past the size cap.
    const requested = parsed.data.path?.trim() || MEMORY_INDEX_PATH;
    if (requested === MEMORY_ARCHIVE_PATH) return call.finish({ error: ARCHIVE_EDIT_REFUSAL });
    const read = (path: string) => deps.memory.read({ ...owner, path }, context);
    // A concurrent save changes the revision, so re-read and apply the edit again.
    for (let attempt = 1; ; attempt += 1) {
      let snapshot = await read(requested);
      if (!snapshot.documents[0] && requested !== MEMORY_INDEX_PATH)
        snapshot = await read(MEMORY_INDEX_PATH);
      const existing = snapshot.documents[0];
      const path = existing?.path ?? MEMORY_INDEX_PATH;
      const edit = editMemory(
        existing?.content ?? "",
        operations,
        undefined,
        errorLines(ctx, existing?.content ?? ""),
      );
      if ("error" in edit) return call.finish(edit);
      const { content, alreadySaved } = edit;
      // Compared after hiding protected values, as the memory prompt shows them, so no part of
      // one can come back as dropped wording.
      const hidden = (text: string) => redactSecrets(text, ctx.secrets);
      // Wording with a hidden value cannot be saved back as it was, so it is not offered.
      const dropped = droppedQuotes(hidden(existing?.content ?? ""), hidden(content)).filter(
        (quote) => !quote.includes(REDACTED_MARKER),
      );
      // Without this, a model reads the unchanged add as a new copy and deletes the original.
      const result = {
        ok: true,
        ...(alreadySaved && {
          alreadySaved,
          note: ALREADY_SAVED_NOTE,
        }),
        // Trimming a log can delete the only record of a choice still in effect.
        // Escaped as memory is in the prompt, so wording copied from here saves unchanged.
        ...(dropped.length > 0 && {
          dropped: dropped.map(escapePromptData),
          droppedNote: DROPPED_WORDING_NOTE,
        }),
      };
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
        await indexSavedNotes(ctx, existing?.content ?? "", content, operations);
        return call.finish(result);
      } catch (error) {
        if (!(error instanceof MemoryRevisionConflictError) || attempt >= 3) throw error;
      }
    }
  },
  async delete_shared_memory(ctx, call) {
    const { deps, context, run } = ctx;
    const path = String(call.args.path ?? "").trim();
    if (!path) return call.finish({ error: "path is required" });
    const member = ctx.privateMemberUserId;
    if (member && !(await isSpaceOwner(deps.prisma, { spaceId: run.spaceId, userId: member })))
      return call.finish({ error: PRIVATE_CHAT_SHARED_MEMORY_REFUSAL });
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
  /**
   * Shared memory stays closed to a private chat's member; general know-how they teach waits here
   * for the bot's creator or a Space owner to approve into the bot's memory.
   */
  async suggest_team_learning(ctx, call) {
    const { deps, runId, bot, thread, run } = ctx;
    const member = ctx.privateMemberUserId;
    if (!member) return call.finish({ error: TEAM_LEARNING_OUTSIDE_PRIVATE_CHAT });
    const content = typeof call.args.content === "string" ? call.args.content.trim() : "";
    if (!content) return call.finish({ error: TEAM_LEARNING_CONTENT_REQUIRED });
    if (content.length > MEMORY_SUGGESTION_MAX_LENGTH)
      return call.finish({ error: teamLearningTooLong(MEMORY_SUGGESTION_MAX_LENGTH) });
    // Reviewers read the draft before anyone approves it, so a protected value never goes in.
    if (looksLikeCredential(content) || redactSecrets(content, ctx.secrets) !== content)
      return call.finish({ error: TEAM_LEARNING_CONTAINS_CREDENTIALS });
    const { status } = await createMemorySuggestion(deps.prisma, {
      spaceId: run.spaceId,
      botId: bot.id,
      proposerUserId: member,
      content,
      sourceRunId: runId,
      sourceThreadId: thread.id,
    });
    if (status === "full") return call.finish({ error: TEAM_LEARNING_TOO_MANY_PENDING });
    if (status === "duplicate")
      return call.finish({ ok: true, note: TEAM_LEARNING_ALREADY_SUGGESTED_NOTE });
    void bestEffort(
      "notify reviewers of a memory suggestion",
      Promise.all([
        deps.events.publishSpaceChange?.(run.spaceId, "memory"),
        notifyMemorySuggestion(deps, {
          spaceId: run.spaceId,
          botId: bot.id,
          proposerUserId: member,
          content,
        }),
      ]),
    );
    return call.finish({ ok: true, note: TEAM_LEARNING_SUGGESTED_NOTE });
  },
  async recall_memory(ctx, call) {
    const { bot, thread, context } = ctx;
    const { args } = call;
    if (args.past === true) {
      if (!ctx.memory.native || ctx.tools.disabled.has("read_memory_archive"))
        return call.finish({ error: "Memory archive unavailable." });
      return readMemoryArchive(ctx, call);
    }
    const query = typeof args.query === "string" ? args.query.trim() : "";
    if (!query || query.length > 500)
      return call.finish({ error: "Use a search phrase of 1–500 characters." });
    // Read through the same member and expiry filters as the prompt, including edits in this turn.
    const local = ctx.memory.native
      ? await searchMemoryNotes(
          await readAgentMemory(
            ctx.deps.memory,
            bot.id,
            context,
            latestEndedDate(ctx.deps.now?.() ?? new Date()),
            ctx.privateMemberUserId ?? undefined,
          ),
          redactSecrets(query, ctx.secrets),
          (content) => redactSecrets(content, ctx.secrets),
          context,
          undefined,
          await noteMatches(ctx, redactSecrets(query, ctx.secrets)),
        )
      : [];
    if (local.length) recordOutsideText(ctx, local);
    if (!ctx.memory.semantic) return { ok: true, value: local };
    const response = await ctx.memory.semantic.recall(
      {
        query,
        scope: ctx.memory.scope!,
        botId: bot.id,
        ...(thread.historyCompactedUpToSeq == null
          ? {}
          : { historyGeneration: thread.historyCompactionGeneration }),
        limit: MAX_RECALLED_MEMORIES,
      },
      context,
    );
    if (!response.ok) {
      reportRecallFailure(response);
      return local.length ? { ok: true, value: local, partial: true } : response;
    }
    // Ids and entities stay as the provider gave them: forget_memory sends them back.
    const shown = response.value.map((recalled) => shownRecalledMemory(recalled, ctx.secrets));
    // All recalled knowledge is derived data; an omitted provider marker cannot certify it.
    if (shown.length > 0) recordOutsideText(ctx, shown);
    return { ...response, value: [...local, ...shown] };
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
    if (text) recordOutsideText(ctx, text);
    // Hidden before trimming, so a value with edge whitespace is still matched whole.
    const shown = redactSecrets(response.value, ctx.secrets).trim();
    return { ok: true, value: shown || "No relevant memories." };
  },
  search_history: readHistoryTool,
  read_history: readHistoryTool,
  async save_memory(ctx, call) {
    const { bot, context } = ctx;
    const { args } = call;
    const content = String(args.content ?? "");
    if (looksLikeCredential(content) || redactSecrets(content, ctx.secrets) !== content)
      return call.finish({ error: "Memory cannot store hidden values." });
    return call.finish(
      await ctx.memory.semantic!.save(
        {
          content,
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
