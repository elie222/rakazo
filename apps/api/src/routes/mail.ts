import type { MailProvider } from "@rakazo/adapter-kit";
import { BotMailProvider, wakeRun } from "@rakazo/adapters";
import type { Actor, MailApprovalItemDto } from "@rakazo/contracts";
import { ClientError, isRecord } from "@rakazo/core";
import type { PrismaClient } from "@rakazo/db";
import { bestEffort } from "@rakazo/logging";
import type { RouterContext } from "./context.js";

function isMailSendEffectKind(kind: string): boolean {
  return kind === "send_email" || kind.endsWith("_send_email");
}

function splitRecipients(value: unknown): string[] {
  if (typeof value === "string") {
    return value
      .split(",")
      .map((entry) => entry.trim())
      .filter(Boolean);
  }
  if (Array.isArray(value)) {
    return value.filter((item): item is string => typeof item === "string" && item.trim() !== "");
  }
  return [];
}

function deriveReplySubject(originalSubject: string): string {
  const trimmed = originalSubject.trim();
  if (!trimmed) return "";
  return /^re:/i.test(trimmed) ? trimmed : `Re: ${trimmed}`;
}

function parseDetailFields(detail: string): {
  to: string[];
  cc: string[];
  subject: string;
  text: string;
  inReplyToMessageId?: string;
} {
  const lines = detail.split(/\r?\n/);
  let to: string[] = [];
  let cc: string[] = [];
  let subject = "";
  let inReplyToMessageId: string | undefined;
  let bodyLines: string[] | null = null;
  let matchedAnyField = false;

  const fieldRe = /^(To|Cc|Subject|In reply to|Text|Body):\s*(.*)$/i;

  for (const line of lines) {
    const match = fieldRe.exec(line);
    if (match) {
      const key = match[1]!.toLowerCase();
      const value = match[2]!.trim();
      matchedAnyField = true;
      if (key === "to") {
        bodyLines = null;
        to = splitRecipients(value);
      } else if (key === "cc") {
        bodyLines = null;
        cc = splitRecipients(value);
      } else if (key === "subject") {
        bodyLines = null;
        subject = value;
      } else if (key === "in reply to") {
        bodyLines = null;
        inReplyToMessageId = value || undefined;
      } else if (key === "text" || key === "body") {
        bodyLines = [match[2]!];
      }
      continue;
    }
    if (bodyLines !== null) {
      bodyLines.push(line);
    }
  }

  return {
    to,
    cc,
    subject,
    text: bodyLines ? bodyLines.join("\n").trim() : matchedAnyField ? "" : detail.trim(),
    ...(inReplyToMessageId ? { inReplyToMessageId } : {}),
  };
}

function extractApprovalPreview(block: Record<string, unknown>): {
  to: string[];
  cc: string[];
  subject: string;
  text: string;
  inReplyToMessageId?: string;
} {
  if (isRecord(block.outgoingDraft) && isRecord(block.outgoingDraft.values)) {
    const values = block.outgoingDraft.values;
    return {
      to: splitRecipients(values.to),
      cc: splitRecipients(values.cc),
      subject: typeof values.subject === "string" ? values.subject : "",
      text: typeof values.body === "string" ? values.body : "",
    };
  }
  if (typeof block.detail === "string" && block.detail.trim()) {
    return parseDetailFields(block.detail);
  }
  return {
    to: [],
    cc: [],
    subject: "",
    text: typeof block.text === "string" ? block.text : "",
  };
}

function findPendingAsk(
  messages: ReadonlyArray<{ id: string; blocks: unknown }>,
  effectId: string,
): { messageId: string; block: Record<string, unknown> } | null {
  for (const message of messages) {
    if (!Array.isArray(message.blocks)) continue;
    for (const block of message.blocks) {
      if (
        isRecord(block) &&
        block.kind === "ask" &&
        block.status === "pending" &&
        block.approvalEffectId === effectId
      ) {
        return { messageId: message.id, block };
      }
    }
  }
  return null;
}

function findPendingAskEffectId(blocks: unknown): string | null {
  if (!Array.isArray(blocks)) return null;
  for (const block of blocks) {
    if (
      isRecord(block) &&
      block.kind === "ask" &&
      block.status === "pending" &&
      typeof block.approvalEffectId === "string" &&
      block.approvalEffectId.length > 0
    ) {
      return block.approvalEffectId;
    }
  }
  return null;
}

async function listPendingMailApprovals(
  prisma: PrismaClient,
  actor: Actor,
  mailboxId?: string,
): Promise<MailApprovalItemDto[]> {
  const rawEffects = await prisma.externalEffect.findMany({
    where: {
      spaceId: actor.spaceId,
      status: "intended",
      kind: { endsWith: "send_email" },
      run: {
        userId: actor.userId,
        status: "waiting_input",
        ...(mailboxId ? { botId: mailboxId } : {}),
      },
    },
    orderBy: { createdAt: "desc" },
    take: 50,
    select: {
      id: true,
      kind: true,
      runId: true,
      createdAt: true,
      run: {
        select: {
          botId: true,
          threadId: true,
          bot: {
            select: {
              id: true,
              name: true,
              color: true,
              avatarSet: true,
            },
          },
        },
      },
    },
  });
  const effects = rawEffects.filter((effect) => isMailSendEffectKind(effect.kind));
  if (effects.length === 0) return [];

  const threadIds = [...new Set(effects.map((e) => e.run.threadId))];
  const runIds = [...new Set(effects.map((e) => e.runId))];
  const messages = await prisma.message.findMany({
    where: {
      threadId: { in: threadIds },
      runId: { in: runIds },
      role: "bot",
    },
    orderBy: { createdAt: "desc" },
    select: { id: true, threadId: true, runId: true, blocks: true },
  });
  const messagesByRun = new Map<string, Array<{ id: string; blocks: unknown }>>();
  for (const msg of messages) {
    if (!msg.runId) continue;
    const key = `${msg.threadId}:${msg.runId}`;
    const list = messagesByRun.get(key);
    if (list) list.push(msg);
    else messagesByRun.set(key, [msg]);
  }

  const matched = effects.map((effect) => {
    const runMessages = messagesByRun.get(`${effect.run.threadId}:${effect.runId}`) ?? [];
    const ask = findPendingAsk(runMessages, effect.id);
    const preview = ask
      ? extractApprovalPreview(ask.block)
      : { to: [], cc: [], subject: "", text: "" };
    return { effect, ask, preview };
  });

  const missingSubjectReplyIds = [
    ...new Set(
      matched
        .filter((entry) => !entry.preview.subject && entry.preview.inReplyToMessageId)
        .map((entry) => entry.preview.inReplyToMessageId!),
    ),
  ];
  const replySubjectByKey = new Map<string, string>();
  if (missingSubjectReplyIds.length > 0) {
    const originals = await prisma.botEmailMessage.findMany({
      where: {
        spaceId: actor.spaceId,
        botId: { in: [...new Set(effects.map((e) => e.run.botId))] },
        id: { in: missingSubjectReplyIds },
      },
      select: { id: true, botId: true, subject: true },
    });
    for (const orig of originals) {
      const derived = deriveReplySubject(orig.subject);
      if (derived) replySubjectByKey.set(`${orig.botId}:${orig.id}`, derived);
    }
  }

  return matched.map(({ effect, ask, preview }) => {
    const subject =
      preview.subject ||
      (preview.inReplyToMessageId
        ? (replySubjectByKey.get(`${effect.run.botId}:${preview.inReplyToMessageId}`) ?? "")
        : "");

    return {
      effectId: effect.id,
      runId: effect.runId,
      threadId: effect.run.threadId,
      messageId: ask?.messageId ?? null,
      mailboxId: effect.run.botId,
      botName: effect.run.bot.name,
      botColor: effect.run.bot.color,
      botAvatarSet: effect.run.bot.avatarSet,
      to: preview.to,
      cc: preview.cc,
      subject,
      text: preview.text,
      ...(preview.inReplyToMessageId ? { inReplyToMessageId: preview.inReplyToMessageId } : {}),
      createdAt: effect.createdAt.toISOString(),
    };
  });
}

export function mailRoutes(ctx: RouterContext) {
  const { deps, mailEnabled } = ctx;
  const provider: MailProvider = new BotMailProvider({
    prisma: deps.prisma,
    email: deps.email,
    inboundEmailDomain: deps.env?.inboundEmailDomain,
  });

  const publishMailChange = (spaceId: string) =>
    deps.events.publishSpaceChange
      ? bestEffort("publish mail space change", deps.events.publishSpaceChange(spaceId, "mail"))
      : Promise.resolve();

  return {
    mail: {
      mailboxes: mailEnabled.mail.mailboxes.handler(({ context }) =>
        provider.listMailboxes(context.actor),
      ),
      threads: mailEnabled.mail.threads.handler(async ({ context, input }) => {
        if (input.folder === "needs_approval") {
          const approvals = await listPendingMailApprovals(
            deps.prisma,
            context.actor,
            input.mailboxId,
          );
          return { threads: [], approvals };
        }
        const [threads, approvals] = await Promise.all([
          provider.listThreads(context.actor, {
            mailboxId: input.mailboxId,
            folder: input.folder,
            labelId: input.labelId,
            search: input.search,
            limit: input.limit,
          }),
          input.folder === "inbox" && !input.search && !input.labelId
            ? listPendingMailApprovals(deps.prisma, context.actor, input.mailboxId)
            : Promise.resolve([]),
        ]);
        return { threads, approvals };
      }),
      thread: mailEnabled.mail.thread.handler(async ({ context, input }) => {
        const detail = await provider.getThread(context.actor, input.mailboxId, input.threadId);
        if (!detail) throw new ClientError("NOT_FOUND", "Thread not found");
        return detail;
      }),
      setThreadState: mailEnabled.mail.setThreadState.handler(async ({ context, input }) => {
        const result = await provider.setThreadState(context.actor, input);
        await publishMailChange(context.actor.spaceId);
        return result;
      }),
      send: mailEnabled.mail.send.handler(async ({ context, input }) => {
        const result = await provider.send(context.actor, input);
        await publishMailChange(context.actor.spaceId);
        return result;
      }),
      labels: {
        list: mailEnabled.mail.labels.list.handler(({ context, input }) =>
          provider.listLabels(context.actor, input.mailboxId),
        ),
        create: mailEnabled.mail.labels.create.handler(async ({ context, input }) => {
          const created = await provider.createLabel(context.actor, input);
          await publishMailChange(context.actor.spaceId);
          return created;
        }),
        delete: mailEnabled.mail.labels.delete.handler(async ({ context, input }) => {
          await provider.deleteLabel(context.actor, input);
          await publishMailChange(context.actor.spaceId);
          return { ok: true as const };
        }),
        setOnThread: mailEnabled.mail.labels.setOnThread.handler(async ({ context, input }) => {
          const labels = await provider.setThreadLabels(context.actor, input);
          await publishMailChange(context.actor.spaceId);
          return labels;
        }),
      },
      respondApproval: mailEnabled.mail.respondApproval.handler(async ({ context, input }) => {
        // Verify the run belongs to the actor and the pending card is a mail-send approval.
        const run = await deps.prisma.run.findFirst({
          where: {
            id: input.runId,
            spaceId: context.actor.spaceId,
            userId: context.actor.userId,
            threadId: input.threadId,
          },
          select: { id: true },
        });
        if (!run) throw new ClientError("NOT_FOUND", "Approval request not found");

        const message = await deps.prisma.message.findFirst({
          where: {
            id: input.messageId,
            threadId: input.threadId,
            runId: input.runId,
            role: "bot",
          },
          select: { id: true, blocks: true },
        });
        if (!message) throw new ClientError("NOT_FOUND", "Approval request not found");

        const approvalEffectId = findPendingAskEffectId(message.blocks);
        if (!approvalEffectId) {
          throw new ClientError("CONFLICT", "This approval request is no longer pending");
        }

        const effect = await deps.prisma.externalEffect.findFirst({
          where: {
            id: approvalEffectId,
            spaceId: context.actor.spaceId,
            runId: input.runId,
          },
          select: { id: true, kind: true, status: true },
        });
        if (!effect || !isMailSendEffectKind(effect.kind)) {
          throw new ClientError("BAD_REQUEST", "This approval request is not an email send action");
        }
        if (effect.status !== "intended") {
          throw new ClientError("CONFLICT", "This approval request is no longer pending");
        }

        const answered = await deps.events.answerRunInput({
          spaceId: context.actor.spaceId,
          threadId: input.threadId,
          runId: input.runId,
          messageId: input.messageId,
          answeredByUserId: context.actor.userId,
          answer: input.decision,
        });
        if (!answered) {
          throw new ClientError("CONFLICT", "This approval request is no longer pending");
        }
        await wakeRun(deps.jobs, input.runId);
        await publishMailChange(context.actor.spaceId);
        return { ok: true as const };
      }),
    },
  };
}
