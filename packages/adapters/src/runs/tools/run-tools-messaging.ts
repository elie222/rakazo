import { posix } from "node:path";
import type { ResultCardItem } from "@rakazo/contracts";
import { ATTACHMENT_MAX_COUNT, MessageReactionSchema } from "@rakazo/contracts";
import {
  BOT_MESSAGE_MAX_LENGTH,
  BOT_MESSAGE_TOO_LONG,
  isBackgroundRunTrigger,
  messageReaction,
  redactSecrets,
  resolveBotAddress,
} from "@rakazo/core";
import { normalizedHttpUrl } from "@rakazo/core/egress";
import { storedMessageBlocks } from "@rakazo/db";
import {
  connectAgent,
  messageConnectedAgent,
  respondAgentConnection,
} from "../../bots/agent-connections.js";
import { handoffToGroupBot } from "../../bots/group-handoff.js";
import { findPostableGroup, postToGroup } from "../../bots/group-post.js";
import { endCallFromTool, requestUserCall } from "../../calls/call-request.js";
import {
  normalizeWorkspacePath,
  resolveBotWorkspacePath,
} from "../../computers/screens/computer-support.js";
import { messageBot, unresolvedBotError } from "../../messaging/bot-messages.js";
import { startBackgroundHelper } from "../../tasks/background-helpers.js";
import type { RunContext } from "../assembly/run-context.js";
import { publishMessage, sanitizeCardUrl } from "../assembly/run-messages.js";
import {
  canPostLongTaskHeadsUp,
  canPublishDurableProgress,
  flushProgress,
  publishInterimMessage,
  publishMidTurnNarration,
  showNarrationStatus,
} from "../lifecycle/run-progress.js";
import {
  clampUserProgressMessage,
  isProgressMessageTruncated,
  messageUserMaxLength,
} from "../lifecycle/user-progress.js";
import type { ToolCall, ToolHandlers } from "./run-tool-gate.js";
import type { AttachmentBlock } from "./run-tools-files.js";
import { readWorkspaceFile, saveWorkspaceFile } from "./run-tools-files.js";

const ZIP_HELPS = new Set(["file not found or unreadable", "unsupported attachment type"]);

/** `recipientId` is the bot the files were prepared for; delivery must go to that same bot. */
type SentFiles = { files: AttachmentBlock[]; sharedPaths: string[]; recipientId?: string };

/**
 * Files a bot passes by path to another bot. A recipient on the same computer reads them
 * where they are. One elsewhere, or one that cannot be told apart, gets saved copies, filed
 * under the chat that shows them: its own, or the group's for a handoff.
 */
async function prepareSentFiles(
  ctx: RunContext,
  call: ToolCall,
  recipient: { botId?: string; name?: string; groupId?: string },
): Promise<{ error: string } | SentFiles> {
  const paths = filePaths(call);
  if ("error" in paths) return paths;
  if (!paths.length) return { files: [], sharedPaths: [] };
  const target = await findRecipient(ctx, recipient);
  if (!target) {
    if (recipient.groupId) return { error: "no bot found with that id or name. Nothing was sent." };
    const candidates = await ctx.deps.prisma.bot.findMany({
      where: { spaceId: ctx.run.spaceId, archivedAt: null },
      select: { id: true, name: true, thread: { select: { id: true } } },
    });
    return { error: `${unresolvedBotError(candidates, ctx.bot.id)}. Nothing was sent.` };
  }
  const { bot } = ctx;
  if (
    bot.computerId &&
    !bot.computerSwitching &&
    !target.computerSwitching &&
    target.computerId === bot.computerId
  )
    return withRecipient(await sharedFiles(ctx, call, paths), target.id);
  const owner = recipient.groupId
    ? { botId: bot.id, groupId: recipient.groupId }
    : { botId: target.id };
  const copies = await savedCopies(ctx, call, paths, owner);
  if ("error" in copies) return copies;
  return { files: copies, sharedPaths: [], recipientId: target.id };
}

/** The `files` argument as distinct paths, or why it can't be used. */
function filePaths(call: ToolCall): { error: string } | string[] {
  const raw = call.args.files;
  if (raw === undefined || raw === null) return [];
  if (!Array.isArray(raw) || raw.some((path) => typeof path !== "string" || !path.trim())) {
    return { error: "files must be a list of file paths" };
  }
  const paths = [...new Set(raw.map((path: string) => path.trim()))];
  if (paths.length > ATTACHMENT_MAX_COUNT) {
    return { error: `send at most ${ATTACHMENT_MAX_COUNT} files; zip the rest into one file` };
  }
  return paths;
}

/** Saved copies of the files, all read before any is saved so a bad path leaves nothing behind. */
async function savedCopies(
  ctx: RunContext,
  call: ToolCall,
  paths: string[],
  owner: { botId: string; groupId?: string },
): Promise<{ error: string } | AttachmentBlock[]> {
  const read: Array<{ path: string; bytes: Uint8Array }> = [];
  for (const path of paths) {
    const file = await readWorkspaceFile(ctx, call, path);
    if ("error" in file) {
      // A saved copy travels alone, so a folder or raw source file has to be zipped.
      const hint = ZIP_HELPS.has(file.error) ? "; zip it and send the zip" : "";
      return { error: `${path}: ${file.error}${hint}. Nothing was sent.` };
    }
    read.push({ path, bytes: file.bytes });
  }
  const files: AttachmentBlock[] = [];
  for (const file of read) {
    try {
      files.push((await saveWorkspaceFile(ctx, call, file.path, file.bytes, owner)).block);
    } catch (error) {
      const reason = error instanceof Error ? error.message : "could not save the file";
      return { error: `${file.path}: ${reason}. Nothing was sent.` };
    }
  }
  return files;
}

function withRecipient(prepared: { error: string } | SentFiles, recipientId: string) {
  return "error" in prepared ? prepared : { ...prepared, recipientId };
}

/** The bot a message or handoff names, among the sender's bots or the group's members. */
async function findRecipient(
  ctx: RunContext,
  recipient: { botId?: string; name?: string; groupId?: string },
) {
  const { run, deps, bot } = ctx;
  const candidates = await deps.prisma.bot.findMany({
    where: {
      spaceId: run.spaceId,
      userId: run.userId,
      archivedAt: null,
      ...(recipient.groupId ? { groupMembers: { some: { groupId: recipient.groupId } } } : {}),
    },
    select: { id: true, name: true, computerId: true, computerSwitching: true },
  });
  const target = resolveBotAddress(candidates, recipient);
  return target && target.id !== bot.id ? target : undefined;
}

/** Paths on the shared computer, checked to exist, as any bot on it can address them. */
async function sharedFiles(
  ctx: RunContext,
  call: ToolCall,
  paths: string[],
): Promise<{ error: string } | SentFiles> {
  let computer: Awaited<ReturnType<typeof ctx.computer.get>>;
  try {
    computer = await ctx.computer.get("tool", call.name);
  } catch {
    return { error: "could not reach your computer. Nothing was sent." };
  }
  const sharedPaths: string[] = [];
  for (const path of paths) {
    let stored: string;
    try {
      stored = normalizeWorkspacePath(resolveBotWorkspacePath(ctx.computer.mode, ctx.bot.id, path));
    } catch {
      return { error: `${path}: path is outside the computer. Nothing was sent.` };
    }
    const parent = posix.dirname(stored);
    // A folder that does not exist fails to list on real computers too, so a listing error
    // cannot be told apart from a wrong path; the error names both.
    const entries = await ctx.deps.sandbox
      .listFiles(computer, parent === "." ? "" : parent, ctx.context)
      .catch(() => undefined);
    if (!entries) {
      return {
        error: `${path}: not found, or your computer could not be read. Nothing was sent.`,
      };
    }
    if (!stored || !entries.some((entry) => normalizeWorkspacePath(entry.path) === stored)) {
      return { error: `${path}: not found. Nothing was sent.` };
    }
    // A path is shown verbatim, so one that holds a secret is refused rather than shown redacted.
    if (redactSecrets(stored, ctx.secrets) !== stored) {
      return { error: "one of the paths can't be shared. Nothing was sent." };
    }
    sharedPaths.push(stored);
  }
  return { files: [], sharedPaths };
}

/**
 * Checked before any file is read or copied: shared paths are added to the message, so a blank
 * one must be caught first, and an oversized one would leave copies behind for nothing.
 */
function messageError(ctx: RunContext, message: unknown): string | undefined {
  const text = redactSecrets(String(message ?? ""), ctx.secrets).trim();
  if (!text) return "message is required";
  if (text.length > BOT_MESSAGE_MAX_LENGTH) return BOT_MESSAGE_TOO_LONG;
}

/**
 * The message as delivered: shared paths are listed where the recipient reads its task. The list
 * counts toward the message limit, so a message it would push over is refused with the room left.
 */
function deliveredMessage(
  ctx: RunContext,
  message: unknown,
  sharedPaths: string[],
): { error: string } | { message: string } {
  const text = redactSecrets(String(message ?? ""), ctx.secrets);
  if (!sharedPaths.length) return { message: text };
  const list = `\n\nFiles on our shared computer:\n${sharedPaths.map((path) => `- ${path}`).join("\n")}`;
  const room = BOT_MESSAGE_MAX_LENGTH - list.length;
  if (text.trim().length > room) {
    return {
      error: `with the file list added, the message must stay under ${Math.max(room, 0)} characters. Nothing was sent.`,
    };
  }
  return { message: `${text.trim()}${list}` };
}

/** Messages to the user, other bots and connected agents, and calls. */
export const messagingTools: ToolHandlers = {
  async call_user(ctx, call) {
    const { deps, run, thread } = ctx;
    const { args } = call;
    if (
      ctx.source.messagingChannelRun ||
      thread.groupId ||
      ctx.source.voiceCall ||
      isBackgroundRunTrigger(run.trigger)
    ) {
      return call.finish({ error: "Calls require a one-to-one chat." });
    }
    return call.finish(
      await requestUserCall(deps, run, {
        reason: String(args.reason ?? ""),
        opening: String(args.opening ?? ""),
      }),
    );
  },
  async end_call(ctx, call) {
    const { deps, run, bot, thread } = ctx;
    const { args } = call;
    return call.finish(
      await endCallFromTool(
        deps,
        run,
        thread.id,
        bot.id,
        args,
        ctx.source.callClientNonce,
        ctx.source.callEndRun,
      ),
    );
  },
  async request_takeover() {
    return { ok: true };
  },
  async run_subagent(ctx, call) {
    const { args } = call;
    return call.finish(
      await startBackgroundHelper(ctx, {
        name:
          String(args.name ?? "helper")
            .trim()
            .slice(0, 80) || "helper",
        task: redactSecrets(String(args.task ?? "").trim(), ctx.secrets),
        instructions: redactSecrets(String(args.instructions ?? "").trim(), ctx.secrets),
        modelProvider: String(args.model_provider ?? "").trim(),
        modelId: String(args.model_id ?? "").trim(),
        executionId: call.executionId,
        effectKey: call.effectKey,
      }),
    );
  },
  async message_user(ctx, call) {
    const { args } = call;
    const { reply } = ctx.state;
    const rawMessage = redactSecrets(String(args.message ?? ""), ctx.secrets);
    const maxLength = messageUserMaxLength();
    const text = clampUserProgressMessage(rawMessage, maxLength);
    if (!text) return call.finish({ error: "message is required" });
    const truncated = isProgressMessageTruncated(rawMessage, maxLength);
    await flushProgress(ctx);
    // Text written before an answer to the person's mid-task message doesn't use up the
    // allowance meant for that answer.
    const answering = reply.steeringReplyPending;
    reply.steeringReplyPending = false;
    await showNarrationStatus(ctx, await publishMidTurnNarration(ctx));
    // A mid-task message handled meanwhile may have granted a new allowance; keep it.
    reply.steeringReplyPending ||= answering;
    const result = truncated
      ? {
          ok: true,
          truncated: true,
          note: `This progress update was cut off at ${maxLength} characters and the user only saw the truncated version above — it did NOT deliver your full content. message_user is for short interim beats only, never the final answer. Put your complete answer in your normal final reply instead of relying on this truncated update.`,
        }
      : { ok: true };
    // The person already has this text, unless it answers a message they just sent.
    const repeat = !reply.steeringReplyPending && reply.midTurnUserTexts.at(-1) === text;
    // An update that can't be a chat message yet is shown as the working line, so the bot has
    // nothing to resend. As the bot's latest word, it becomes the reply if the bot writes none.
    if (
      !repeat &&
      ctx.replyMode === "chat" &&
      !canPublishDurableProgress(reply) &&
      !canPostLongTaskHeadsUp(ctx)
    ) {
      reply.workingNotes.length = 0;
      reply.lastDiscardedMidTurnNarration = text;
      await showNarrationStatus(ctx, text);
      return call.finish(result);
    }
    if (!repeat) await publishInterimMessage(ctx, text, true);
    // The person already has this message; notes written before it are no longer a missing answer.
    if (ctx.replyMode === "messages") {
      reply.workingNotes.length = 0;
      reply.lastDiscardedMidTurnNarration = "";
    }
    return call.finish(result);
  },
  async react(ctx, call) {
    const { deps, run, thread } = ctx;
    const { reply } = ctx.state;
    const parsedEmoji = MessageReactionSchema.safeParse(
      typeof call.args.emoji === "string" ? call.args.emoji.trim() : "",
    );
    if (!parsedEmoji.success) {
      return call.finish({ error: "emoji must be one of the supported reaction emojis" });
    }
    const requestedId =
      typeof call.args.message_id === "string" ? call.args.message_id.trim() : undefined;
    const resolveTargetRow = (row: {
      id: string;
      role: string;
      blocks: unknown;
      replyToMessageId: string | null;
    }) => {
      if (row.role !== "user" && row.role !== "bot") return { id: row.id, wasReaction: false };
      const blocks = storedMessageBlocks(row);
      const isReaction = Boolean(
        messageReaction({ role: row.role, blocks, replyToMessageId: row.replyToMessageId }),
      );
      return {
        id: isReaction ? (row.replyToMessageId ?? undefined) : row.id,
        wasReaction: isReaction,
      };
    };
    let targetId: string | undefined;
    if (requestedId) {
      const target = await deps.prisma.message.findFirst({
        where: { id: requestedId, threadId: thread.id },
        select: { id: true, role: true, blocks: true, replyToMessageId: true },
      });
      if (!target) return call.finish({ error: "Message not found in this thread" });
      targetId = resolveTargetRow(target).id;
    } else if (run.sourceMessageId) {
      const source = await deps.prisma.message.findFirst({
        where: { id: run.sourceMessageId, threadId: thread.id },
        select: { id: true, role: true, blocks: true, replyToMessageId: true },
      });
      if (source) {
        const resolved = resolveTargetRow(source);
        if (resolved.wasReaction && resolved.id) {
          // A user reaction wakes the bot whose message they reacted to; avoid reacting to own message.
          const parent = await deps.prisma.message.findFirst({
            where: { id: resolved.id, threadId: thread.id },
            select: { role: true },
          });
          if (parent?.role === "bot") {
            return call.finish({ error: "Cannot react to your own message" });
          }
        }
        targetId = resolved.id;
      } else {
        targetId = run.sourceMessageId;
      }
    } else {
      const latest = await deps.prisma.message.findFirst({
        where: { threadId: thread.id, role: "user" },
        orderBy: { seq: "desc" },
        select: { id: true, role: true, blocks: true, replyToMessageId: true },
      });
      if (latest) {
        const resolved = resolveTargetRow(latest);
        targetId = resolved.id;
      }
    }
    if (!targetId) return call.finish({ error: "No message available to react to" });
    await publishMessage(
      deps,
      run,
      "bot",
      [{ kind: "text", text: parsedEmoji.data }],
      false,
      `bot-react:${call.effectKey}`,
      undefined,
      targetId,
    );
    reply.publishedMidTurnUserMessage = true;
    return call.finish({ ok: true, emoji: parsedEmoji.data, messageId: targetId });
  },
  async show_status(ctx, call) {
    const { deps, run } = ctx;
    const rawLines = Array.isArray(call.args.lines) ? call.args.lines : [];
    const lines = rawLines
      .slice(0, 8)
      .map((entry) => {
        if (!entry || typeof entry !== "object") return null;
        const row = entry as Record<string, unknown>;
        const k = redactSecrets(String(row.key ?? "").trim(), ctx.secrets).slice(0, 80);
        const v = redactSecrets(String(row.value ?? "").trim(), ctx.secrets).slice(0, 200);
        return k && v ? { k, v } : null;
      })
      .filter((line): line is { k: string; v: string } => Boolean(line));
    if (lines.length === 0) {
      return call.finish({ error: "Provide at least one { key, value } line" });
    }
    await publishMessage(
      deps,
      run,
      "bot",
      [{ kind: "card", lines }],
      true,
      `status-card:${call.effectKey}`,
    );
    ctx.state.reply.publishedMidTurnUserMessage = true;
    return call.finish({ ok: true, count: lines.length });
  },
  async show_cards(ctx, call) {
    const { deps, run } = ctx;
    const rawItems = Array.isArray(call.args.items) ? call.args.items : [];
    const items: ResultCardItem[] = [];
    for (const entry of rawItems.slice(0, 12)) {
      if (!entry || typeof entry !== "object") continue;
      const row = entry as Record<string, unknown>;
      const title = redactSecrets(String(row.title ?? "").trim(), ctx.secrets).slice(0, 160);
      if (!title) continue;
      const subtitle =
        typeof row.subtitle === "string" && row.subtitle.trim()
          ? redactSecrets(row.subtitle.trim(), ctx.secrets).slice(0, 240)
          : undefined;
      const price =
        typeof row.price === "string" && row.price.trim()
          ? redactSecrets(row.price.trim(), ctx.secrets).slice(0, 60)
          : undefined;
      const rating =
        typeof row.rating === "string" && row.rating.trim()
          ? redactSecrets(row.rating.trim(), ctx.secrets).slice(0, 40)
          : undefined;
      const meta =
        typeof row.meta === "string" && row.meta.trim()
          ? redactSecrets(row.meta.trim(), ctx.secrets).slice(0, 160)
          : undefined;
      const url =
        typeof row.url === "string"
          ? sanitizeCardUrl(normalizedHttpUrl(row.url) ?? undefined, ctx.secrets)
          : undefined;
      const imageUrl =
        typeof row.imageUrl === "string"
          ? sanitizeCardUrl(normalizedHttpUrl(row.imageUrl) ?? undefined, ctx.secrets)
          : undefined;
      const badges = Array.isArray(row.badges)
        ? row.badges
            .slice(0, 4)
            .map((b) => redactSecrets(String(b ?? "").trim(), ctx.secrets).slice(0, 40))
            .filter(Boolean)
        : undefined;
      items.push({
        title,
        ...(subtitle ? { subtitle } : {}),
        ...(imageUrl ? { imageUrl } : {}),
        ...(price ? { price } : {}),
        ...(rating ? { rating } : {}),
        ...(url ? { url } : {}),
        ...(badges && badges.length > 0 ? { badges } : {}),
        ...(meta ? { meta } : {}),
      });
    }
    if (items.length === 0) {
      return call.finish({ error: "Provide at least one card item with a title" });
    }
    const title =
      typeof call.args.title === "string" && call.args.title.trim()
        ? redactSecrets(call.args.title.trim(), ctx.secrets).slice(0, 120)
        : undefined;
    await publishMessage(
      deps,
      run,
      "bot",
      [{ kind: "result_cards", ...(title ? { title } : {}), items }],
      true,
      `result-cards:${call.effectKey}`,
    );
    ctx.state.reply.publishedMidTurnUserMessage = true;
    return call.finish({ ok: true, count: items.length });
  },
  async message_bot(ctx, call) {
    const { deps, run, bot } = ctx;
    const { args, effectKey } = call;
    const invalid = messageError(ctx, args.message);
    if (invalid) return call.finish({ error: invalid });
    const stored = await prepareSentFiles(ctx, call, {
      botId: args.bot_id ? String(args.bot_id) : undefined,
      name: args.confirm_name ? String(args.confirm_name) : undefined,
    });
    if ("error" in stored) return call.finish({ error: stored.error });
    const delivered = deliveredMessage(ctx, args.message, stored.sharedPaths);
    if ("error" in delivered) return call.finish({ error: delivered.error });
    const sent = await messageBot(
      deps,
      { ...run, sourceMessageId: run.sourceMessageId },
      { id: bot.id, name: bot.name },
      {
        bot_id: stored.recipientId ?? (args.bot_id ? String(args.bot_id) : undefined),
        confirm_name: stored.recipientId
          ? undefined
          : args.confirm_name
            ? String(args.confirm_name)
            : undefined,
        message: delivered.message,
        intent: args.intent as "request" | "result" | "question" | "status" | "fyi" | undefined,
        deliveryKey: effectKey,
        files: stored.files,
      },
    );
    if (!sent.ok) return call.finish({ error: sent.error });
    return call.finish({
      ok: true,
      botId: sent.botId,
      name: sent.name,
      note: sent.note,
    });
  },
  async connect_agent(ctx, call) {
    const { deps, run, bot } = ctx;
    const { args } = call;
    const result = await connectAgent(
      deps,
      { ...run, sourceMessageId: run.sourceMessageId },
      { id: bot.id, name: bot.name },
      { address: args.address ? String(args.address) : undefined },
    );
    if (!result.ok) return call.finish({ error: result.error });
    return call.finish(result);
  },
  async respond_agent_connection(ctx, call) {
    const { deps, run, bot } = ctx;
    const { args } = call;
    const result = await respondAgentConnection(
      deps,
      { ...run, sourceMessageId: run.sourceMessageId },
      { id: bot.id, name: bot.name },
      {
        accept: Boolean(args.accept),
        connectionId: String(args.connection_id ?? ""),
        connectionVersion: Number(args.connection_version ?? 0),
      },
    );
    if (!result.ok) return call.finish({ error: result.error });
    return call.finish(result);
  },
  async message_agent(ctx, call) {
    const { deps, run, bot } = ctx;
    const { args, effectKey } = call;
    const result = await messageConnectedAgent(
      deps,
      { ...run, sourceMessageId: run.sourceMessageId },
      { id: bot.id, name: bot.name },
      {
        address: args.address ? String(args.address) : undefined,
        message: redactSecrets(String(args.message ?? ""), ctx.secrets),
        deliveryKey: effectKey,
      },
    );
    if (!result.ok) return call.finish({ error: result.error });
    return call.finish(result);
  },
  async handoff_to_bot(ctx, call) {
    const { deps, run, thread } = ctx;
    const { args, effectKey } = call;
    const groupId = args.group_id ? String(args.group_id).trim() : thread.groupId;
    if (!groupId) return call.finish({ error: "group_id is required outside a group chat" });
    const invalid = messageError(ctx, args.message);
    if (invalid) return call.finish({ error: invalid });
    const stored = await prepareSentFiles(ctx, call, {
      botId: args.bot_id ? String(args.bot_id) : undefined,
      name: args.confirm_name ? String(args.confirm_name) : undefined,
      groupId,
    });
    if ("error" in stored) return call.finish({ error: stored.error });
    const delivered = deliveredMessage(ctx, args.message, stored.sharedPaths);
    if ("error" in delivered) return call.finish({ error: delivered.error });
    const result = await handoffToGroupBot(deps, run, groupId, {
      bot_id: stored.recipientId ?? (args.bot_id ? String(args.bot_id) : undefined),
      confirm_name: stored.recipientId
        ? undefined
        : args.confirm_name
          ? String(args.confirm_name)
          : undefined,
      message: delivered.message,
      deliveryKey: effectKey,
      files: stored.files,
    });
    if ("ok" in result && result.ok && thread.groupId) ctx.state.handedOff = true;
    return call.finish(result);
  },
  async post_to_group(ctx, call) {
    const { deps, run } = ctx;
    const { args, effectKey } = call;
    const invalid = messageError(ctx, args.message);
    if (invalid) return call.finish({ error: invalid });
    const group = await findPostableGroup(deps.prisma, run, {
      groupId: args.group_id ? String(args.group_id).trim() : undefined,
      groupName: args.group_name ? String(args.group_name).trim() : undefined,
    });
    if ("error" in group) return call.finish({ error: `${group.error}. Nothing was posted.` });
    const paths = filePaths(call);
    if ("error" in paths) return call.finish({ error: paths.error });
    // A copy keeps its file name, which every member sees, so one holding a secret is refused.
    if (paths.some((path) => redactSecrets(path, ctx.secrets) !== path)) {
      return call.finish({ error: "one of the paths can't be shared. Nothing was posted." });
    }
    // Copies filed under the group, so everyone in it can open them.
    const files = paths.length
      ? await savedCopies(ctx, call, paths, { botId: ctx.bot.id, groupId: group.id })
      : [];
    if ("error" in files) return call.finish({ error: files.error });
    const result = await postToGroup(deps, run, group, {
      message: redactSecrets(String(args.message ?? ""), ctx.secrets),
      deliveryKey: effectKey,
      files,
    });
    if ("error" in result) return call.finish({ error: `${result.error}. Nothing was posted.` });
    return call.finish(result);
  },
};
