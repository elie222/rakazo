import { randomUUID } from "node:crypto";
import type {
  ConnectedConnector,
  InboxRequest,
  ManagedConnectorProvider,
  PersonalAgenda,
  PersonalInbox,
} from "@rakazo/adapter-kit";
import { createAdapterContext } from "@rakazo/adapter-kit";
import type { PersonalOption } from "@rakazo/contracts";
import type { Prisma, PrismaClient } from "@rakazo/db";
import { allowedConnections } from "@rakazo/db";
import { connectedContext } from "../integrations/connection-context.js";
import { prepareManagedConnectorForTransaction } from "../integrations/integration-provider-settings.js";
import type { ExecutorDeps } from "../runs/executor/executor-deps.js";
import { inboundDeliveryClientNonce } from "../webhooks/inbound-delivery.js";
import type { InboxReview } from "./review.js";
import type { Binding, Managed, Owner } from "./state.js";
import { fingerprint, SourceUnavailable } from "./state.js";

type Scope = Owner & { botId: string };
type Db = Prisma.TransactionClient;
type PersonalConnection = {
  connector: ManagedConnectorProvider;
  connection: ConnectedConnector;
  revision: string;
};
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
    const allowed = await allowedConnections(db, spaceId, rows);
    if (!allowed.length) return [];
    // Recheck the deployment configuration under the source lock without loading secrets there.
    const configs = await db.integrationProviderConfig.findMany({
      where: { id: { in: allowed.map((row) => row.connectorId) } },
      select: { id: true, updatedAt: true },
    });
    return allowed.flatMap((row) => {
      const connection = connectedContext([row]).connectedConnections?.[0];
      const connector = this.registry.managed(row.connectorId);
      if (!connector || !connection) return [];
      const revision = fingerprint([
        connection.id,
        connection.connectorId,
        configs.find((c) => c.id === row.connectorId)?.updatedAt,
        connection.externalId,
        connection.providerRef,
        row.createdAt,
        row.secretId,
        row.metadata,
      ]);
      return [{ connector, connection, revision }];
    });
  }
  async valid(db: Db, scope: Scope, binding: Binding) {
    if (binding.kind === "calendar") return true;
    if (binding.kind === "bot") return binding.address === (await this.address(db, scope));
    const [entry] = await this.personal(db, scope, binding.managed.connectionId);
    return entry?.revision === binding.managed.revision;
  }
  private async read(
    scope: Scope,
    { connector, connection }: PersonalConnection,
    signal: AbortSignal,
    authorize: () => Promise<void>,
    allowInbox: boolean,
  ) {
    const { provider, recheck } = await prepareManagedConnectorForTransaction(connector);
    const reader = provider?.personalReader;
    const kind = reader?.kind(connection);
    if (!reader || !kind || (!allowInbox && kind === "inbox")) return;
    return reader.open(
      connection,
      { ...createAdapterContext(scope, scope.botId, randomUUID()), signal },
      async () => {
        await authorize();
        if (recheck && !(await recheck(this.db))) throw new SourceUnavailable();
      },
    );
  }
  private async open(
    scope: Scope,
    managed: Managed,
    signal: AbortSignal,
    authorize: () => Promise<void>,
  ) {
    const [entry] = await this.personal(this.db, scope, managed.connectionId);
    if (!entry || entry.revision !== managed.revision) throw new SourceUnavailable();
    const opened = await this.read(scope, entry, signal, authorize, true);
    if (!opened || opened.identity !== managed.identity) throw new SourceUnavailable();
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
  async available(
    scope: Scope,
    authorize: (connectionId: string) => Promise<void>,
    onError: (connectionId: string, error: unknown) => Promise<void>,
    selected?: string,
  ) {
    const options: { option: PersonalOption; binding: Binding; cursor?: string }[] = [];
    const { consent } = await this.review.recipient(scope).catch(() => ({ consent: undefined }));
    const address = await this.address(this.db, scope);
    if (consent && address) {
      options.push({
        option: { kind: "bot", id: fingerprint(["bot", address]), name: address, consent },
        binding: { kind: "bot", address, name: address, consent: consent.key, since: Date.now() },
      });
    }
    for (const entry of await this.personal(this.db, scope)) {
      try {
        const { connection, revision } = entry;
        // Activation should open only the selected account. The full option ID still
        // has to match the verified identity, connection revision and collection.
        const prefix = fingerprint(connection.id);
        if (selected && !selected.startsWith(prefix)) continue;
        await authorize(connection.id);
        const account = await this.read(
          scope,
          entry,
          AbortSignal.timeout(12000),
          async () => {
            await authorize(connection.id);
            const [current] = await this.personal(this.db, scope, connection.id);
            if (current?.revision !== revision) throw new SourceUnavailable();
          },
          !!consent,
        );
        if (!account) continue;
        const managed = { identity: account.identity, revision, connectionId: connection.id };
        if ("busy" in account) {
          for (const calendar of account.collections) {
            const name = `${calendar.name} · ${account.identity}`;
            options.push({
              option: { kind: "agenda", id: prefix + fingerprint([managed, calendar.id]), name },
              binding: { kind: "agenda", managed, name, calendarId: calendar.id },
            });
          }
        } else if (consent) {
          await account.verifyAccess();
          await account.changes(account.cursor);
          const name = account.identity;
          options.push({
            option: { kind: "inbox", id: prefix + fingerprint(managed), name, consent },
            binding: { kind: "inbox", managed, name, consent: consent.key, since: Date.now() },
            cursor: account.cursor,
          });
        }
      } catch (error) {
        await onError(entry.connection.id, error);
      }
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
