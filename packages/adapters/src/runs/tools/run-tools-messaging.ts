import { posix } from "node:path";
import { ATTACHMENT_MAX_COUNT } from "@rakazo/contracts";
import {
  BOT_MESSAGE_MAX_LENGTH,
  BOT_MESSAGE_TOO_LONG,
  displayName,
  isQuietPeerUpdate,
  redactSecrets,
  resolveBotAddress,
} from "@rakazo/core";
import { isPrivateBot } from "@rakazo/db";
import { bestEffort } from "@rakazo/logging";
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
import { emitSpaceEvent } from "../../events/space-events.js";
import { messageBot, unresolvedBotError } from "../../messaging/bot-messages.js";
import { stopTeammateJob } from "../../messaging/stop-teammate.js";
import { startBackgroundHelper } from "../../tasks/background-helpers.js";
import { stopBackgroundHelper } from "../../tasks/running-helpers.js";
import type { RunContext } from "../assembly/run-context.js";
import { conversationBusinessChat } from "../assembly/run-context.js";
import { completionNotificationPreview, notifyRun } from "../lifecycle/run-notifications.js";
import {
  canPostLongTaskHeadsUp,
  canPostUnwatchedUpdate,
  canPublishDurableProgress,
  flushProgress,
  publishInterimMessage,
  publishMidTurnNarration,
  publishNarrationBeforeAsk,
  showNarrationStatus,
} from "../lifecycle/run-progress.js";
import {
  clampUserProgressMessage,
  isProgressMessageTruncated,
  messageUserMaxLength,
} from "../lifecycle/user-progress.js";
import type { ToolCall, ToolHandlers } from "./run-tool-gate.js";
import type { AttachmentBlock } from "./run-tools-files.js";
import {
  FILE_NOT_READABLE,
  FILE_TOO_LARGE,
  readWorkspaceFile,
  saveWorkspaceFile,
} from "./run-tools-files.js";

/**
 * A teammate's update ends without a completion notification, so the run's first message to the
 * user sends it.
 */
async function postUserMessage(ctx: RunContext, text: string) {
  const { deps, run, bot } = ctx;
  const peer = ctx.source.peerMessage;
  const notifies =
    run.trigger === "bot_message" &&
    isQuietPeerUpdate(peer?.intent, peer?.repliesToRequest === true) &&
    ctx.state.reply.midTurnProgressCount === 0;
  const message = await publishInterimMessage(ctx, text, true);
  if (!notifies || !message) return;
  // Not awaited: a phone push first waits to see whether the user reads the message in the app.
  void bestEffort(
    "message_user notification",
    notifyRun(deps, run, {
      kind: "completion",
      title: displayName(bot.name, "Bot"),
      body: completionNotificationPreview(text),
      messageId: message.id,
      botId: bot.id,
      threadId: message.threadId,
      runId: run.id,
    }),
  );
}

const ZIP_HELPS = [FILE_NOT_READABLE, FILE_TOO_LARGE, "unsupported attachment type"];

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
  const paths = await filePaths(ctx, call);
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
  // Only a member's own private chat can message a private bot, and it has no files to send.
  if (!recipient.groupId && isPrivateBot(target)) {
    return {
      error: `${target.name} keeps a private chat with each member, so only a member's own private chat can message it. Nothing was sent.`,
    };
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

/**
 * The `files` argument as distinct paths, or why it can't be used. Others can open what it hands
 * on, so a Business chat hands on none.
 */
async function filePaths(ctx: RunContext, call: ToolCall): Promise<{ error: string } | string[]> {
  const raw = call.args.files;
  if (raw === undefined || raw === null) return [];
  if (!Array.isArray(raw) || raw.some((path) => typeof path !== "string" || !path.trim())) {
    return { error: "files must be a list of file paths" };
  }
  const paths = [...new Set(raw.map((path: string) => path.trim()))];
  if (paths.length > ATTACHMENT_MAX_COUNT) {
    return { error: `send at most ${ATTACHMENT_MAX_COUNT} files; zip the rest into one file` };
  }
  if (paths.length && (await conversationBusinessChat(ctx))) return { error: BUSINESS_FILES_STAY };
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
      const hint = ZIP_HELPS.some((error) => file.error.startsWith(error))
        ? "; zip it and send the zip"
        : "";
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
    select: {
      id: true,
      name: true,
      conversationMode: true,
      computerId: true,
      computerSwitching: true,
    },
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

const PRIVATE_CHAT_STAYS =
  "This is a member's private chat, so nothing from it goes to a group, another bot in a group, or a connected agent. Nothing was sent.";

const BUSINESS_FILES_STAY =
  "This is a private customer chat, so its files can't go to a group or another bot. Nothing was sent. Send the text without files.";

/** Messages to the user, other bots and connected agents, and calls. */
export const messagingTools: ToolHandlers = {
  async call_user(ctx, call) {
    const { deps, run, thread } = ctx;
    const { args } = call;
    if (
      ctx.source.messagingChannelRun ||
      thread.groupId ||
      ctx.source.voiceCall ||
      !ctx.source.ownerStartedRun
    ) {
      return call.finish({
        error: "Calls require a user-initiated chat or routine in a one-to-one conversation.",
      });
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
      await endCallFromTool(deps, run, thread.id, bot.id, args, ctx.source.callClientNonce),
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
        thinkingLevel: String(args.thinking_level ?? "").trim(),
        executionId: call.executionId,
        effectKey: call.effectKey,
      }),
    );
  },
  async stop_subagent(ctx, call) {
    return call.finish(await stopBackgroundHelper(ctx, String(call.args.id ?? "").trim()));
  },
  async stop_teammate(ctx, call) {
    const result = await stopTeammateJob(
      ctx.deps,
      {
        spaceId: ctx.run.spaceId,
        threadId: ctx.run.threadId,
        userId: ctx.run.userId,
        sourceMessageId: ctx.run.sourceMessageId,
      },
      { id: ctx.bot.id, name: ctx.bot.name },
      {
        bot_id: call.args.bot_id ? String(call.args.bot_id) : undefined,
        confirm_name: call.args.confirm_name ? String(call.args.confirm_name) : undefined,
      },
    );
    if (!result.ok) return call.finish({ error: result.error });
    return call.finish(result);
  },
  async message_user(ctx, call) {
    const { args } = call;
    const { reply } = ctx.state;
    const rawMessage = redactSecrets(String(args.message ?? ""), ctx.secrets);
    // A teammate gets this turn's reply, so a message is the only way to give the user a full answer.
    const maxLength =
      ctx.run.trigger === "bot_message" ? BOT_MESSAGE_MAX_LENGTH : messageUserMaxLength();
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
      return call.finish({ ...result, posted: false, reason: "working_status_only" });
    }
    if (!repeat) await postUserMessage(ctx, text);
    // The person already has this message; notes written before it are no longer a missing answer.
    if (ctx.replyMode === "messages") {
      reply.workingNotes.length = 0;
      reply.lastDiscardedMidTurnNarration = "";
    }
    return call.finish(
      repeat ? { ...result, posted: false, reason: "already_posted" } : { ...result, posted: true },
    );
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
        hasSharedFiles: stored.sharedPaths.length > 0,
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
  async emit_event(ctx, call) {
    const { deps, run, bot } = ctx;
    const result = await emitSpaceEvent(
      deps,
      {
        spaceId: run.spaceId,
        botId: bot.id,
        botName: bot.name,
        userId: run.userId,
        sourceMessageId: run.sourceMessageId,
      },
      {
        topic: call.args.topic,
        data: call.args.data,
        deliveryKey: call.effectKey,
        secrets: ctx.secrets,
      },
    );
    if (!result.ok) return call.finish({ error: result.error });
    return call.finish(result);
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
    if (ctx.privateMemberUserId) return call.finish({ error: PRIVATE_CHAT_STAYS });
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
  async message_group(ctx, call) {
    if (ctx.privateMemberUserId) return call.finish({ error: PRIVATE_CHAT_STAYS });
    const { deps, run, thread } = ctx;
    const { args, effectKey } = call;
    const botId = args.bot_id ? String(args.bot_id).trim() : undefined;
    const confirmName = args.confirm_name ? String(args.confirm_name).trim() : undefined;
    const groupIdArg = args.group_id ? String(args.group_id).trim() : undefined;
    const groupNameArg = args.group_name ? String(args.group_name).trim() : undefined;

    if (botId || confirmName) {
      if (groupIdArg && groupNameArg) {
        return call.finish({ error: "pass group_id or group_name, not both" });
      }
      let groupId = groupIdArg;
      if (!groupId && groupNameArg) {
        const joined = await deps.prisma.chatGroup.findMany({
          where: {
            spaceId: run.spaceId,
            archivedAt: null,
            thread: { isNot: null },
            name: groupNameArg,
            members: { some: { botId: run.botId, bot: { archivedAt: null } } },
          },
          select: { id: true },
          take: 2,
        });
        if (joined.length > 1) {
          return call.finish({
            error: `more than one of your groups is named "${groupNameArg}"; pass group_id`,
          });
        }
        if (!joined.length) {
          const exists = await deps.prisma.chatGroup.findFirst({
            where: {
              spaceId: run.spaceId,
              archivedAt: null,
              thread: { isNot: null },
              name: groupNameArg,
            },
            select: { id: true },
          });
          return call.finish({
            error: exists
              ? "you are not a member of that group"
              : `no group named "${groupNameArg}"`,
          });
        }
        groupId = joined[0]!.id;
      }
      groupId ??= thread.groupId ?? undefined;
      if (!groupId) {
        return call.finish({ error: "group_id or group_name is required outside a group chat" });
      }
      const invalid = messageError(ctx, args.message);
      if (invalid) return call.finish({ error: invalid });
      const stored = await prepareSentFiles(ctx, call, {
        botId,
        name: confirmName,
        groupId,
      });
      if ("error" in stored) return call.finish({ error: stored.error });
      const delivered = deliveredMessage(ctx, args.message, stored.sharedPaths);
      if ("error" in delivered) return call.finish({ error: delivered.error });
      // A handoff in its own group ends the turn with no reply, so the stage's result is posted
      // first, where the next member reads it.
      if (groupId === thread.groupId) await publishNarrationBeforeAsk(ctx);
      const result = await handoffToGroupBot(deps, run, groupId, {
        bot_id: stored.recipientId ?? botId,
        confirm_name: stored.recipientId ? undefined : confirmName,
        message: delivered.message,
        deliveryKey: effectKey,
        files: stored.files,
      });
      if ("ok" in result && result.ok && groupId === thread.groupId) ctx.state.handedOff = true;
      return call.finish(result);
    }

    if (thread.groupId && !groupIdArg && !groupNameArg) {
      return call.finish({
        error:
          "you are already in this group; reply here directly, or pass bot_id to hand off to a teammate. Nothing was posted.",
      });
    }
    const invalid = messageError(ctx, args.message);
    if (invalid) return call.finish({ error: invalid });
    const group = await findPostableGroup(deps.prisma, run, {
      groupId: groupIdArg,
      groupName: groupNameArg,
    });
    if ("error" in group) return call.finish({ error: `${group.error}. Nothing was posted.` });
    const paths = await filePaths(ctx, call);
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
