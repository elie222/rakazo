import type { MailProvider } from "@rakazo/adapter-kit";
import {
  BotMailProvider,
  connectImapAccount,
  disconnectImapAccount,
  ImapMailProvider,
  listImapAccounts,
} from "@rakazo/adapters";
import { ClientError } from "@rakazo/core";
import { bestEffort } from "@rakazo/logging";
import type { RouterContext } from "./context.js";

export function mailRoutes(ctx: RouterContext) {
  const { deps, mailEnabled } = ctx;
  const bot: MailProvider = new BotMailProvider({
    prisma: deps.prisma,
    email: deps.botEmail,
    inboundEmailDomain: deps.env?.inboundEmailDomain,
  });

  const imapDeps = { prisma: deps.prisma, secrets: deps.secrets };
  const imap = new ImapMailProvider(imapDeps);
  const provider = (mailboxId?: string): MailProvider =>
    mailboxId?.startsWith("imap-") ? imap : bot;
  const scope = ({ userId, spaceId }: { userId: string; spaceId: string }) => ({ userId, spaceId });
  const publishMailChange = (spaceId: string) =>
    deps.events.publishSpaceChange
      ? bestEffort("publish mail space change", deps.events.publishSpaceChange(spaceId, "mail"))
      : Promise.resolve();

  return {
    mail: {
      externalAccounts: {
        list: mailEnabled.mail.externalAccounts.list.handler(({ context }) =>
          listImapAccounts(imapDeps, scope(context.actor)),
        ),
        connect: mailEnabled.mail.externalAccounts.connect.handler(async ({ context, input }) => {
          const account = await connectImapAccount(imapDeps, scope(context.actor), input);
          await publishMailChange(context.actor.spaceId);
          if (deps.events.publishSpaceChange)
            await bestEffort(
              "publish vault change",
              deps.events.publishSpaceChange(context.actor.spaceId, "vault"),
            );
          return account;
        }),
        disconnect: mailEnabled.mail.externalAccounts.disconnect.handler(
          async ({ context, input }) => {
            await disconnectImapAccount(imapDeps, scope(context.actor), input.id);
            await publishMailChange(context.actor.spaceId);
            if (deps.events.publishSpaceChange)
              await bestEffort(
                "publish vault change",
                deps.events.publishSpaceChange(context.actor.spaceId, "vault"),
              );
            return { ok: true as const };
          },
        ),
      },
      mailboxes: mailEnabled.mail.mailboxes.handler(async ({ context }) => [
        ...(await bot.listMailboxes(context.actor)),
        ...(await imap.listMailboxes(scope(context.actor))),
      ]),
      threads: mailEnabled.mail.threads.handler(async ({ context, input }) => {
        const threads = await provider(input.mailboxId).listThreads(scope(context.actor), {
          mailboxId: input.mailboxId,
          folder: input.folder,
          labelId: input.labelId,
          search: input.search,
          limit: input.limit,
        });
        return { threads };
      }),
      thread: mailEnabled.mail.thread.handler(async ({ context, input }) => {
        const detail = await provider(input.mailboxId).getThread(
          scope(context.actor),
          input.mailboxId,
          input.threadId,
        );
        if (!detail) throw new ClientError("NOT_FOUND", "Thread not found");
        return detail;
      }),
      setThreadState: mailEnabled.mail.setThreadState.handler(async ({ context, input }) => {
        const result = await provider(input.mailboxId).setThreadState(scope(context.actor), input);
        await publishMailChange(context.actor.spaceId);
        return result;
      }),
      send: mailEnabled.mail.send.handler(async ({ context, input }) => {
        const result = await provider(input.mailboxId).send(scope(context.actor), input);
        await publishMailChange(context.actor.spaceId);
        return result;
      }),
      labels: {
        list: mailEnabled.mail.labels.list.handler(({ context, input }) =>
          provider(input.mailboxId).listLabels(scope(context.actor), input.mailboxId),
        ),
        create: mailEnabled.mail.labels.create.handler(async ({ context, input }) => {
          const created = await provider(input.mailboxId).createLabel(scope(context.actor), input);
          await publishMailChange(context.actor.spaceId);
          return created;
        }),
        delete: mailEnabled.mail.labels.delete.handler(async ({ context, input }) => {
          await provider(input.mailboxId).deleteLabel(scope(context.actor), input);
          await publishMailChange(context.actor.spaceId);
          return { ok: true as const };
        }),
        setOnThread: mailEnabled.mail.labels.setOnThread.handler(async ({ context, input }) => {
          const labels = await provider(input.mailboxId).setThreadLabels(
            scope(context.actor),
            input,
          );
          await publishMailChange(context.actor.spaceId);
          return labels;
        }),
      },
    },
  };
}
