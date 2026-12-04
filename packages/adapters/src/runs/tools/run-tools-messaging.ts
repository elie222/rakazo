import { posix } from "node:path";
import { ATTACHMENT_MAX_COUNT } from "@rakazo/contracts";
import {
  BOT_MESSAGE_MAX_LENGTH,
  BOT_MESSAGE_TOO_LONG,
  isBackgroundRunTrigger,
  redactSecrets,
  resolveBotAddress,
} from "@rakazo/core";
import { botVisibleWhere, sameAudience, sameAudienceWhere } from "@rakazo/db";
import { bestEffort } from "@rakazo/logging";
import {
  connectAgent,
  messageConnectedAgent,
  respondAgentConnection,
} from "../../bots/agent-connections.js";
import { handoffToGroupBot } from "../../bots/group-handoff.js";
import { findPostableGroup, groupPostAudienceRefusal, postToGroup } from "../../bots/group-post.js";
import { endCallFromTool, requestUserCall } from "../../calls/call-request.js";
import {
  normalizeWorkspacePath,
  resolveBotWorkspacePath,
} from "../../computers/screens/computer-support.js";
import { AUDIENCE_REFUSAL, messageBot, unresolvedBotError } from "../../messaging/bot-messages.js";
import { chatSpeakers } from "../../messaging/chat-speakers.js";
import { startBackgroundHelper } from "../../tasks/background-helpers.js";
import type { RunContext } from "../assembly/run-context.js";
import {
  canPostLongTaskHeadsUp,
  canPostUnwatchedUpdate,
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
  const audienceThreadId = ctx.source?.conversationThreadId ?? ctx.run.threadId;
  if (!target) {
    if (recipient.groupId) return { error: "no bot found with that id or name. Nothing was sent." };
    const speakers = await chatSpeakers(ctx.deps.prisma, ctx.bot.id, audienceThreadId);
    const sameFilters = await Promise.all(
      speakers.map((speaker) => sameAudienceWhere(ctx.deps.prisma, speaker)),
    );
    const candidates = await ctx.deps.prisma.bot.findMany({
      where: {
        spaceId: ctx.run.spaceId,
        archivedAt: null,
        ...botVisibleWhere(ctx.run.userId),
        AND: sameFilters,
      },
      select: { id: true, name: true, thread: { select: { id: true } } },
    });
    return { error: `${unresolvedBotError(candidates, ctx.bot.id)}. Nothing was sent.` };
  }
  const speakers = await chatSpeakers(ctx.deps.prisma, ctx.bot.id, audienceThreadId);
  if (!(await sameAudience(ctx.deps.prisma, speakers, target.id))) {
    return { error: `${AUDIENCE_REFUSAL}. Nothing was sent.` };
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
  if (ctx.computer.available === false) {
    return { error: "no computer is configured for this bot. Nothing was sent." };
  }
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

/** Deletes newly created attachment copies when a send is refused or replayed. */
async function discardSavedCopies(ctx: RunContext, files: AttachmentBlock[]) {
  const ids = files.map((file) => file.artifactId).filter(Boolean);
  if (!ids.length) return;
  await bestEffort(
    "discard unused sent file copies",
    (async () => {
      const rows = await ctx.deps.prisma.artifact.findMany({
        where: { id: { in: ids }, spaceId: ctx.run.spaceId },
        select: { id: true, storageKey: true },
      });
      if (!rows.length) return;
      // Storage goes first: a record whose file could not be removed stays, so it can be found.
      const store = ctx.deps.artifacts;
      const removed = store
        ? await Promise.all(
            rows.map((row) =>
              bestEffort(
                "remove an unused sent file copy",
                store.remove(row.storageKey, ctx.context).then(() => row.id),
              ),
            ),
          )
        : rows.map((row) => row.id);
      const gone = removed.filter((id): id is string => id !== undefined);
      if (!gone.length) return;
      await ctx.deps.prisma.artifact.deleteMany({ where: { id: { in: gone } } });
    })(),
  );
}

/** The bot a message or handoff names, among bots the run's person sees or the group's members. */
async function findRecipient(
  ctx: RunContext,
  recipient: { botId?: string; name?: string; groupId?: string },
) {
  const { run, deps, bot } = ctx;
  const candidates = await deps.prisma.bot.findMany({
    where: {
      spaceId: run.spaceId,
      ...botVisibleWhere(run.userId),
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
  if (ctx.computer.available === false) {
    return { error: "no computer is configured for this bot. Nothing was sent." };
  }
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
      !canPostLongTaskHeadsUp(ctx) &&
      !canPostUnwatchedUpdate(ctx)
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
      {
        ...run,
        conversationThreadId: ctx.source?.conversationThreadId,
        sourceMessageId: run.sourceMessageId,
      },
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
    if (!sent.ok || ("replayed" in sent && sent.replayed)) {
      await discardSavedCopies(ctx, stored.files);
    }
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
    const result = await handoffToGroupBot(
      deps,
      { ...run, conversationThreadId: ctx.source?.conversationThreadId },
      groupId,
      {
        bot_id: stored.recipientId ?? (args.bot_id ? String(args.bot_id) : undefined),
        confirm_name: stored.recipientId
          ? undefined
          : args.confirm_name
            ? String(args.confirm_name)
            : undefined,
        message: delivered.message,
        deliveryKey: effectKey,
        files: stored.files,
      },
    );
    if ("error" in result || ("replayed" in result && result.replayed)) {
      await discardSavedCopies(ctx, stored.files);
    }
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
    const audienceRun = { ...run, conversationThreadId: ctx.source?.conversationThreadId };
    const postRefusal = await groupPostAudienceRefusal(deps.prisma, audienceRun, group.id);
    if (postRefusal) return call.finish({ error: `${postRefusal}. Nothing was posted.` });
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
    const result = await postToGroup(deps, audienceRun, group, {
      message: redactSecrets(String(args.message ?? ""), ctx.secrets),
      deliveryKey: effectKey,
      files,
    });
    if ("error" in result || ("replayed" in result && result.replayed)) {
      await discardSavedCopies(ctx, files);
    }
    if ("error" in result) return call.finish({ error: `${result.error}. Nothing was posted.` });
    return call.finish(result);
  },
};
