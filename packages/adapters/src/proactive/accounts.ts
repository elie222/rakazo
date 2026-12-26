import { randomUUID } from "node:crypto";
import type { InboxRequest, PersonalAgenda, PersonalInbox } from "@rakazo/adapter-kit";
import { createAdapterContext } from "@rakazo/adapter-kit";
import type { PersonalOption } from "@rakazo/contracts";
import type { Prisma, PrismaClient } from "@rakazo/db";
import { allowedConnections } from "@rakazo/db";
import { connectedContext } from "../integrations/connection-context.js";
import type { ExecutorDeps } from "../runs/executor/executor-deps.js";
import { inboundDeliveryClientNonce } from "../webhooks/inbound-delivery.js";
import type { InboxReview } from "./review.js";
import type { Binding, Managed, Owner } from "./state.js";
import { fingerprint, SourceUnavailable } from "./state.js";

type Scope = Owner & { botId: string };
type Db = Prisma.TransactionClient;
export class Accounts {
  constructor(
    private readonly db: PrismaClient,
    private readonly registry: NonNullable<ExecutorDeps["connectors"]>,
    readonly review: InboxReview,
    private readonly domain?: string,
  ) {}
  private async personal(db: Db, { spaceId, userId }: Owner, connectionId?: string) {
    const rows = await db.connection.findMany({
      where: {
        spaceId,
        userId,
        organizationId: null,
        id: connectionId,
        status: "connected",
        providerRef: { not: null },
      },
    });
    return (await allowedConnections(db, spaceId, rows)).flatMap((row) => {
      const connection = connectedContext([row]).connectedConnections?.[0];
      const reader = this.registry.managed(row.connectorId)?.personalReader;
      if (!reader || !connection || !reader.kind(connection)) return [];
      const revision = fingerprint([
        connection.id,
        connection.connectorId,
        connection.externalId,
        connection.providerRef,
        row.createdAt,
        row.secretId,
        row.metadata,
      ]);
      return [{ reader, connection, revision }];
    });
  }
  async valid(db: Db, scope: Scope, binding: Binding) {
    if (binding.kind === "calendar") return true;
    if (binding.kind === "bot") return binding.address === (await this.address(db, scope));
    const [entry] = await this.personal(db, scope, binding.managed.connectionId);
    return entry?.revision === binding.managed.revision;
  }
  async open(scope: Scope, managed: Managed, signal: AbortSignal, authorize: () => Promise<void>) {
    const [entry] = await this.personal(this.db, scope, managed.connectionId);
    if (!entry || entry.revision !== managed.revision) throw new SourceUnavailable();
    const opened = await entry.reader.open(
      entry.connection,
      { ...createAdapterContext(scope, scope.botId, randomUUID()), signal },
      async () => {
        await authorize();
        const [current] = await this.personal(this.db, scope, managed.connectionId);
        if (current?.revision !== managed.revision) throw new SourceUnavailable();
      },
    );
    if (opened.identity !== managed.identity) throw new SourceUnavailable();
    return opened;
  }
  private async address(db: Db, scope: Scope) {
    if (!this.domain) return;
    const address = await db.botEmailAddress.findUnique({
      where: { botId: scope.botId },
      select: { name: true },
    });
    return address ? `${address.name}@${this.domain}` : undefined;
  }
  async available(scope: Scope, authorize: () => Promise<void>) {
    const options: { option: PersonalOption; binding: Binding; cursor?: string }[] = [];
    const { consent } = await this.review.recipient(scope).catch(() => ({ consent: undefined }));
    const address = await this.address(this.db, scope);
    if (consent && address) {
      options.push({
        option: { kind: "bot", id: fingerprint(["bot", address]), name: address, consent },
        binding: { kind: "bot", address, name: address, consent: consent.key, since: Date.now() },
      });
    }
    for (const { reader, connection, revision } of await this.personal(this.db, scope)) {
      if (!consent && reader.kind(connection) === "inbox") continue;
      try {
        const account = await reader.open(
          connection,
          {
            ...createAdapterContext(scope, scope.botId, randomUUID()),
            signal: AbortSignal.timeout(12000),
          },
          authorize,
        );
        const managed = { identity: account.identity, revision, connectionId: connection.id };
        if ("busy" in account) {
          for (const calendar of account.collections) {
            const name = `${calendar.name} · ${account.identity}`;
            options.push({
              option: { kind: "agenda", id: fingerprint([managed, calendar.id]), name },
              binding: { kind: "agenda", managed, name, calendarId: calendar.id },
            });
          }
        } else if (consent) {
          await account.verifyAccess();
          await account.changes(account.cursor);
          const name = account.identity;
          options.push({
            option: { kind: "inbox", id: fingerprint(managed), name, consent },
            binding: { kind: "inbox", managed, name, consent: consent.key, since: Date.now() },
            cursor: account.cursor,
          });
        }
      } catch {}
    }
    return options;
  }
  async busy(
    scope: Scope,
    managed: Managed,
    signal: AbortSignal,
    authorize: () => Promise<void>,
  ): Promise<PersonalAgenda> {
    const account = await this.open(scope, managed, signal, authorize);
    if (!("busy" in account)) throw new Error("Not a calendar");
    return account;
  }
  async inbox(
    scope: Scope,
    managed: Managed,
    signal: AbortSignal,
    authorize: () => Promise<void>,
  ): Promise<PersonalInbox> {
    const account = await this.open(scope, managed, signal, authorize);
    if (!("latest" in account)) throw new Error("Not a mailbox");
    return account;
  }
  async delivered({ spaceId, userId, botId }: Scope, inbox: PersonalInbox, messageId: string) {
    const provider = inbox.deliveryProvider;
    const accounts = await this.db.externalTriggerAccount.findMany({
      where: { spaceId, userId, provider, externalAccountId: inbox.identity },
      select: { id: true },
    });
    if (!accounts.length) return false;
    const nonces = accounts.map(({ id }) =>
      inboundDeliveryClientNonce("app_trigger", botId, inbox.deliveryKey(id, messageId)),
    );
    const message = await this.db.message.findFirst({
      where: {
        clientNonce: { in: nonces },
        thread: { spaceId, OR: [{ botId }, { memberBotId: botId, memberUserId: userId }] },
      },
      select: { id: true },
    });
    return !!message;
  }
  async botRequest({ spaceId, botId }: Scope, thread: string): Promise<InboxRequest | null> {
    const row = await this.db.botEmailMessage.findFirst({
      where: { spaceId, botId, threadId: thread },
      orderBy: { receivedAt: "desc" },
      select: {
        id: true,
        sent: true,
        verified: true,
        handledRunId: true,
        replyState: true,
        archivedAt: true,
        text: true,
        fromAddress: true,
        subject: true,
        receivedAt: true,
      },
    });
    if (
      !row ||
      row.sent ||
      !row.verified ||
      row.handledRunId ||
      row.archivedAt ||
      row.replyState !== "candidate"
    )
      return null;
    return {
      id: row.id,
      thread,
      text: row.text,
      sender: row.fromAddress.slice(0, 320),
      subject: row.subject.slice(0, 200),
      received: row.receivedAt.getTime(),
    };
  }
}
