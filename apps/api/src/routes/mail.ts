import type { MailProvider } from "@rakazo/adapter-kit";
import { BotMailProvider, wakeRun } from "@rakazo/adapters";
import type { Actor, MailApprovalItemDto } from "@rakazo/contracts";
import { ClientError, isRecord } from "@rakazo/core";
import type { PrismaClient } from "@rakazo/db";
import { bestEffort } from "@rakazo/logging";
import type { RouterContext } from "./context.js";

function toStringArray(value: unknown): string[] {
  if (typeof value === "string") return value.trim() ? [value.trim()] : [];
  if (Array.isArray(value)) {
    return value.filter((item): item is string => typeof item === "string" && item.trim() !== "");
  }
  return [];
}

function findPendingAskMessageId(
  messages: ReadonlyArray<{ id: string; blocks: unknown }>,
  effectId: string,
): string | null {
  for (const message of messages) {
    if (!Array.isArray(message.blocks)) continue;
    for (const block of message.blocks) {
      if (
        isRecord(block) &&
        block.kind === "ask" &&
        block.status === "pending" &&
        block.approvalEffectId === effectId
      ) {
        return message.id;
      }
    }
  }
  return null;
}

async function listPendingMailApprovals(
  prisma: PrismaClient,
  actor: Actor,
  mailboxId?: string,
): Promise<MailApprovalItemDto[]> {
  const effects = await prisma.externalEffect.findMany({
    where: {
      spaceId: actor.spaceId,
      status: "intended",
      kind: { endsWith: "send_email" },
      run: {
        userId: actor.userId,
        status: "waiting_for_input",
        ...(mailboxId ? { botId: mailboxId } : {}),
      },
    },
    orderBy: { createdAt: "desc" },
    take: 50,
    select: {
      id: true,
      runId: true,
      request: true,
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
  if (effects.length === 0) return [];

  const threadIds = [...new Set(effects.map((e) => e.run.threadId))];
  const messages = await prisma.message.findMany({
    where: { threadId: { in: threadIds } },
    orderBy: { createdAt: "desc" },
    take: 100,
    select: { id: true, threadId: true, blocks: true },
  });
  const messagesByThread = new Map<string, Array<{ id: string; blocks: unknown }>>();
  for (const msg of messages) {
    const list = messagesByThread.get(msg.threadId);
    if (list) list.push(msg);
    else messagesByThread.set(msg.threadId, [msg]);
  }

  return effects.map((effect) => {
    const req = isRecord(effect.request) ? effect.request : {};
    const to = toStringArray(req.to);
    const cc = toStringArray(req.cc);
    const subject = typeof req.subject === "string" ? req.subject : "";
    const text =
      typeof req.text === "string" ? req.text : typeof req.body === "string" ? req.body : "";
    const inReplyTo = typeof req.inReplyTo === "string" ? req.inReplyTo : undefined;
    const threadMessages = messagesByThread.get(effect.run.threadId) ?? [];

    return {
      effectId: effect.id,
      runId: effect.runId,
      threadId: effect.run.threadId,
      messageId: findPendingAskMessageId(threadMessages, effect.id),
      mailboxId: effect.run.botId,
      botName: effect.run.bot.name,
      botColor: effect.run.bot.color,
      botAvatarSet: effect.run.bot.avatarSet,
      to,
      cc,
      subject,
      text,
      ...(inReplyTo ? { inReplyToMessageId: inReplyTo } : {}),
      createdAt: effect.createdAt.toISOString(),
    };
  });
}

export function mailRoutes(ctx: RouterContext) {
  const { deps, authed } = ctx;
  const provider: MailProvider = new BotMailProvider({
    prisma: deps.prisma,
    email: deps.email,
    inboundEmailDomain: deps.env.inboundEmailDomain,
  });

  const publishMailChange = (spaceId: string) =>
    deps.events.publishSpaceChange
      ? bestEffort("publish mail space change", deps.events.publishSpaceChange(spaceId, "mail"))
      : Promise.resolve();

  return {
    mail: {
      mailboxes: authed.mail.mailboxes.handler(({ context }) =>
        provider.listMailboxes(context.actor),
      ),
      threads: authed.mail.threads.handler(async ({ context, input }) => {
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
      thread: authed.mail.thread.handler(async ({ context, input }) => {
        const detail = await provider.getThread(context.actor, input.mailboxId, input.threadId);
        if (!detail) throw new ClientError("NOT_FOUND", "Thread not found");
        return detail;
      }),
      setThreadState: authed.mail.setThreadState.handler(async ({ context, input }) => {
        const result = await provider.setThreadState(context.actor, input);
        await publishMailChange(context.actor.spaceId);
        return result;
      }),
      send: authed.mail.send.handler(async ({ context, input }) => {
        const result = await provider.send(context.actor, input);
        await publishMailChange(context.actor.spaceId);
        return result;
      }),
      labels: {
        list: authed.mail.labels.list.handler(({ context, input }) =>
          provider.listLabels(context.actor, input.mailboxId),
        ),
        create: authed.mail.labels.create.handler(async ({ context, input }) => {
          const created = await provider.createLabel(context.actor, input);
          await publishMailChange(context.actor.spaceId);
          return created;
        }),
        delete: authed.mail.labels.delete.handler(async ({ context, input }) => {
          await provider.deleteLabel(context.actor, input);
          await publishMailChange(context.actor.spaceId);
          return { ok: true as const };
        }),
        setOnThread: authed.mail.labels.setOnThread.handler(async ({ context, input }) => {
          const labels = await provider.setThreadLabels(context.actor, input);
          await publishMailChange(context.actor.spaceId);
          return labels;
        }),
      },
      respondApproval: authed.mail.respondApproval.handler(async ({ context, input }) => {
        // Verify the run belongs to the actor before answering.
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
