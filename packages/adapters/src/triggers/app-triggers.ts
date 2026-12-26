import { createHmac, randomBytes, timingSafeEqual } from "node:crypto";
import type {
  AdapterContext,
  AppTriggerDescriptor,
  AppTriggerProvider,
  NormalizedAppTriggerEvent,
} from "@rakazo/adapter-kit";
import type { AppTriggerRoutineSubscription } from "@rakazo/contracts";
import {
  AppTriggerConfigSchema,
  appTriggerConfigHash,
  RoutineSubscriptionsSchema,
} from "@rakazo/contracts";
import { ClientError } from "@rakazo/core";
import type { Prisma, PrismaClient } from "@rakazo/db";
import { readJsonColumn, runAsSystem, runAsTenant } from "@rakazo/db";
import { bestEffort, getLogger } from "@rakazo/logging";
import type { AppTriggerRegistry } from "../providers/triggers/configured.js";
import { EncryptedSecretStore } from "../secrets/secrets.js";

const OAUTH_STATE_TTL_MS = 15 * 60 * 1000;
const RENEW_BEFORE_MS = 24 * 60 * 60 * 1000;

function secretContext(spaceId: string, userId: string): AdapterContext {
  return {
    operationId: `app-trigger:${spaceId}:${userId}`,
    traceId: `app-trigger:${spaceId}:${userId}`,
    spaceId,
    userId,
    signal: new AbortController().signal,
  };
}

function isGreaterCursor(next: string, current: string | null): boolean {
  if (!current) return true;
  if (/^\d+$/.test(next) && /^\d+$/.test(current)) {
    return BigInt(next) > BigInt(current);
  }
  return next !== current;
}

export class AppTriggerService {
  private readonly encryption: EncryptedSecretStore;
  private readonly oauthStateKey: Buffer;

  constructor(
    private readonly prisma: PrismaClient,
    private readonly registry: AppTriggerRegistry,
    private readonly options: {
      encryptionKey: string;
      apiOrigin: string;
      now?: () => number;
    },
  ) {
    this.encryption = new EncryptedSecretStore(options.encryptionKey);
    this.oauthStateKey = createHmac("sha256", options.encryptionKey)
      .update("rakazo:app-trigger-oauth-state:v1")
      .digest();
  }

  private now(): number {
    return this.options.now ? this.options.now() : Date.now();
  }

  webhookUrl(providerId: string): string {
    return new URL(
      `/api/v1/triggers/webhook/${encodeURIComponent(providerId)}`,
      this.options.apiOrigin,
    ).toString();
  }

  oauthCallbackUrl(providerId: string): string {
    return new URL(
      `/api/v1/triggers/oauth/${encodeURIComponent(providerId)}/callback`,
      this.options.apiOrigin,
    ).toString();
  }

  listProviders() {
    return this.registry.list().map((provider) => ({
      ...provider.describe(),
      triggers: provider.listTriggers(),
    }));
  }

  getProvider(providerId: string): AppTriggerProvider | undefined {
    return this.registry.get(providerId);
  }

  /**
   * Discover static and dynamic trigger definitions for one provider/app or a single trigger slug.
   * Works identically across fixed-schema providers (Gmail, GitHub) and catalog providers
   * (Composio, Pipedream).
   */
  async discoverTriggers(
    actor: { spaceId: string; userId: string },
    input: { provider?: string; app?: string; event?: string },
  ): Promise<Array<AppTriggerDescriptor & { provider: string }>> {
    const appFilter = input.app?.trim().toLowerCase() || undefined;
    const eventFilter = input.event?.trim() || undefined;
    const providers = input.provider?.trim()
      ? [this.registry.get(input.provider.trim())].filter((p): p is AppTriggerProvider =>
          Boolean(p),
        )
      : this.registry.list();

    const results: Array<AppTriggerDescriptor & { provider: string }> = [];
    for (const provider of providers) {
      const providerId = provider.describe().id;
      if (eventFilter) {
        const staticMatch = provider
          .listTriggers()
          .find(
            (t) =>
              t.event.toLowerCase() === eventFilter.toLowerCase() &&
              (!appFilter || t.app.toLowerCase() === appFilter),
          );
        if (staticMatch) {
          results.push({ ...staticMatch, provider: providerId });
          continue;
        }
        if (provider.getTriggerType) {
          const dynamicMatch = await bestEffort(
            `get trigger type (${providerId}:${eventFilter})`,
            provider.getTriggerType(eventFilter),
          );
          if (dynamicMatch && (!appFilter || dynamicMatch.app.toLowerCase() === appFilter)) {
            results.push({ ...dynamicMatch, provider: providerId });
          }
        }
        continue;
      }

      const seen = new Set<string>();
      for (const t of provider.listTriggers()) {
        if (appFilter && t.app.toLowerCase() !== appFilter) continue;
        seen.add(t.event);
        results.push({ ...t, provider: providerId });
      }
      if (provider.listTriggerTypes) {
        const dynamicList = await bestEffort(
          `list trigger types (${providerId}:${appFilter ?? "all"})`,
          provider.listTriggerTypes({ app: appFilter, userId: actor.userId }),
        );
        for (const t of dynamicList ?? []) {
          if (appFilter && t.app.toLowerCase() !== appFilter) continue;
          if (seen.has(t.event)) continue;
          seen.add(t.event);
          results.push({ ...t, provider: providerId });
        }
      }
    }
    return results;
  }

  async listAccounts(actor: { spaceId: string; userId: string }) {
    for (const provider of this.registry.list()) {
      if (!provider.listConnectedAccounts) continue;
      const providerId = provider.describe().id;
      const discovered = await bestEffort(
        `sync connected trigger accounts (${providerId})`,
        provider.listConnectedAccounts({ spaceId: actor.spaceId, userId: actor.userId }),
      );
      if (!discovered) continue;
      for (const account of discovered) {
        const ciphertext = await this.sealCredentials(
          actor.spaceId,
          actor.userId,
          account.credentials ?? {},
        );
        await this.prisma.externalTriggerAccount.upsert({
          where: {
            spaceId_userId_provider_app_externalAccountId: {
              spaceId: actor.spaceId,
              userId: actor.userId,
              provider: providerId,
              app: account.app,
              externalAccountId: account.externalAccountId,
            },
          },
          create: {
            spaceId: actor.spaceId,
            userId: actor.userId,
            provider: providerId,
            app: account.app,
            externalAccountId: account.externalAccountId,
            label: account.label,
            credentialsCiphertext: ciphertext,
          },
          update: {
            label: account.label,
            credentialsCiphertext: ciphertext,
          },
        });
      }
    }
    return this.prisma.externalTriggerAccount.findMany({
      where: { spaceId: actor.spaceId, userId: actor.userId },
      orderBy: [{ createdAt: "asc" }],
      select: {
        id: true,
        provider: true,
        app: true,
        externalAccountId: true,
        label: true,
        createdAt: true,
      },
    });
  }

  private signOAuthState(payload: {
    spaceId: string;
    userId: string;
    provider: string;
    exp: number;
  }): string {
    const encoded = Buffer.from(
      JSON.stringify({ ...payload, nonce: randomBytes(12).toString("base64url") }),
      "utf8",
    ).toString("base64url");
    const sig = createHmac("sha256", this.oauthStateKey).update(encoded).digest("base64url");
    return `${encoded}.${sig}`;
  }

  private verifyOAuthState(
    state: string,
  ): { spaceId: string; userId: string; provider: string; exp: number } | null {
    const parts = state.split(".");
    if (parts.length !== 2 || !parts[0] || !parts[1]) return null;
    const [encoded, sig] = parts;
    const expected = createHmac("sha256", this.oauthStateKey).update(encoded).digest("base64url");
    const sigBuf = Buffer.from(sig, "utf8");
    const expBuf = Buffer.from(expected, "utf8");
    if (sigBuf.length !== expBuf.length || !timingSafeEqual(sigBuf, expBuf)) return null;
    try {
      const parsed = JSON.parse(Buffer.from(encoded, "base64url").toString("utf8")) as Record<
        string,
        unknown
      >;
      if (
        typeof parsed.spaceId !== "string" ||
        !parsed.spaceId ||
        typeof parsed.userId !== "string" ||
        !parsed.userId ||
        typeof parsed.provider !== "string" ||
        !parsed.provider ||
        typeof parsed.exp !== "number" ||
        parsed.exp < this.now()
      ) {
        return null;
      }
      return {
        spaceId: parsed.spaceId,
        userId: parsed.userId,
        provider: parsed.provider,
        exp: parsed.exp,
      };
    } catch {
      return null;
    }
  }

  async beginOAuth(
    actor: { spaceId: string; userId: string },
    input: { provider: string; redirectUri: string },
  ): Promise<{ authorizationUrl: string; state: string }> {
    const provider = this.registry.get(input.provider);
    if (!provider?.buildOAuthUrl) {
      throw new ClientError("NOT_FOUND", `Trigger provider "${input.provider}" is not available.`);
    }
    const state = this.signOAuthState({
      spaceId: actor.spaceId,
      userId: actor.userId,
      provider: input.provider,
      exp: this.now() + OAUTH_STATE_TTL_MS,
    });
    return {
      authorizationUrl: provider.buildOAuthUrl({ state, redirectUri: input.redirectUri }),
      state,
    };
  }

  async completeOAuth(
    actor: { spaceId: string; userId: string },
    input: {
      provider: string;
      state: string;
      code: string;
      redirectUri: string;
      installationId?: string;
    },
  ) {
    const provider = this.registry.get(input.provider);
    if (!provider?.exchangeOAuthCode) {
      throw new ClientError("NOT_FOUND", `Trigger provider "${input.provider}" is not available.`);
    }
    const verified = this.verifyOAuthState(input.state);
    if (
      !verified ||
      verified.spaceId !== actor.spaceId ||
      verified.userId !== actor.userId ||
      verified.provider !== input.provider
    ) {
      throw new ClientError("BAD_REQUEST", "Invalid or expired authorization state.");
    }
    const exchanged = await provider.exchangeOAuthCode({
      code: input.code,
      redirectUri: input.redirectUri,
      ...(input.installationId ? { installationId: input.installationId } : {}),
    });
    const app = provider.describe().capabilities.apps[0] ?? input.provider;
    const ciphertext = await this.sealCredentials(
      actor.spaceId,
      actor.userId,
      exchanged.credentials,
    );
    return this.prisma.externalTriggerAccount.upsert({
      where: {
        spaceId_userId_provider_app_externalAccountId: {
          spaceId: actor.spaceId,
          userId: actor.userId,
          provider: input.provider,
          app,
          externalAccountId: exchanged.externalAccountId,
        },
      },
      create: {
        spaceId: actor.spaceId,
        userId: actor.userId,
        provider: input.provider,
        app,
        externalAccountId: exchanged.externalAccountId,
        label: exchanged.label,
        credentialsCiphertext: ciphertext,
      },
      update: {
        label: exchanged.label,
        credentialsCiphertext: ciphertext,
      },
      select: {
        id: true,
        provider: true,
        app: true,
        externalAccountId: true,
        label: true,
      },
    });
  }

  /**
   * Complete an OAuth callback initiated from a browser redirect where the chosen Space header is
   * absent. Resolves the initiating Space from the signed state and verifies Space membership.
   */
  async completeOAuthFromBrowser(
    userId: string,
    input: {
      provider: string;
      state: string;
      code: string;
      redirectUri: string;
      installationId?: string;
    },
  ) {
    const verified = this.verifyOAuthState(input.state);
    if (!verified || verified.userId !== userId || verified.provider !== input.provider) {
      throw new ClientError("BAD_REQUEST", "Invalid or expired authorization state.");
    }
    const membership = await runAsSystem("app trigger browser oauth membership", () =>
      this.prisma.spaceMember.findFirst({
        where: { spaceId: verified.spaceId, userId },
        select: { id: true },
      }),
    );
    if (!membership) {
      throw new ClientError("FORBIDDEN", "You no longer have access to this Space.");
    }
    const actor = { spaceId: verified.spaceId, userId };
    return runAsTenant(actor, () => this.completeOAuth(actor, input));
  }

  async disconnectAccount(actor: { spaceId: string; userId: string }, accountId: string) {
    const account = await this.prisma.externalTriggerAccount.findFirst({
      where: { id: accountId, spaceId: actor.spaceId, userId: actor.userId },
      include: { triggers: true },
    });
    if (!account) throw new ClientError("NOT_FOUND", "Connected trigger account not found.");
    for (const trigger of account.triggers) {
      await this.unsubscribeIfLastGlobal(
        { ...trigger, account: { externalAccountId: account.externalAccountId } },
        account.credentialsCiphertext,
      );
    }
    await this.prisma.externalTriggerAccount.delete({ where: { id: account.id } });
  }

  /**
   * Reconcile upstream push subscriptions for one owner in a Space against their active routines.
   * Must be called outside any Prisma transaction (performs provider HTTP calls).
   */
  async reconcileForOwner(spaceId: string, userId: string): Promise<void> {
    const [routines, existingTriggers, accounts] = await Promise.all([
      this.prisma.routine.findMany({
        where: { spaceId, userId, active: true, bot: { archivedAt: null } },
        select: { subscriptions: true },
      }),
      this.prisma.externalTrigger.findMany({
        where: { spaceId, userId },
        include: { account: true },
      }),
      this.prisma.externalTriggerAccount.findMany({
        where: { spaceId, userId },
      }),
    ]);

    const accountById = new Map(accounts.map((a) => [a.id, a]));
    const wanted = new Map<string, { sub: AppTriggerRoutineSubscription; configHash: string }>();
    for (const routine of routines) {
      const parsed = RoutineSubscriptionsSchema.safeParse(routine.subscriptions);
      if (!parsed.success) continue;
      for (const sub of parsed.data) {
        if (sub.kind !== "app") continue;
        const configHash = appTriggerConfigHash(sub.config);
        const key = `${sub.provider}:${sub.app}:${sub.event}:${sub.accountId}:${configHash}`;
        if (!wanted.has(key)) wanted.set(key, { sub, configHash });
      }
    }

    const existingByKey = new Map(
      existingTriggers.map((t) => [
        `${t.provider}:${t.app}:${t.event}:${t.accountId}:${t.configHash}`,
        t,
      ]),
    );

    // Subscribe newly needed triggers
    for (const [key, { sub, configHash }] of wanted) {
      if (existingByKey.has(key)) continue;
      const provider = this.registry.get(sub.provider);
      const account = accountById.get(sub.accountId);
      if (!provider || !account) continue;
      const credentials = await this.unsealCredentials(
        spaceId,
        userId,
        account.credentialsCiphertext,
      );
      const created = await provider.subscribe({
        accountId: account.id,
        externalAccountId: account.externalAccountId,
        app: sub.app,
        event: sub.event,
        ...(sub.config ? { config: sub.config } : {}),
        credentials,
        webhookUrl: this.webhookUrl(sub.provider),
      });
      await this.prisma.externalTrigger.upsert({
        where: {
          spaceId_userId_provider_app_event_accountId_configHash: {
            spaceId,
            userId,
            provider: sub.provider,
            app: sub.app,
            event: sub.event,
            accountId: account.id,
            configHash,
          },
        },
        create: {
          spaceId,
          userId,
          provider: sub.provider,
          app: sub.app,
          event: sub.event,
          accountId: account.id,
          configHash,
          ...(sub.config ? { config: sub.config as Prisma.InputJsonValue } : {}),
          externalId: created.externalId,
          cursor: created.cursor ?? null,
          expiresAt: created.expiresAt ?? null,
          status: "active",
          lastError: null,
        },
        update: {
          ...(sub.config ? { config: sub.config as Prisma.InputJsonValue } : {}),
          externalId: created.externalId,
          ...(created.cursor ? { cursor: created.cursor } : {}),
          expiresAt: created.expiresAt ?? null,
          status: "active",
          lastError: null,
        },
      });
    }

    // Unsubscribe triggers no longer referenced by any active routine
    for (const [key, trigger] of existingByKey) {
      if (wanted.has(key)) continue;
      await this.unsubscribeIfLastGlobal(trigger, trigger.account.credentialsCiphertext);
      await bestEffort(
        "delete unreferenced external trigger",
        this.prisma.externalTrigger.delete({ where: { id: trigger.id } }),
      );
    }
  }

  /**
   * Renew expiring upstream subscriptions (e.g. Gmail's 7-day watch). Run from the worker's
   * reconciliation leadership loop.
   */
  async renewExpiringTriggers(): Promise<number> {
    const cutoff = new Date(this.now() + RENEW_BEFORE_MS);
    const expiring = await runAsSystem("app trigger renewal", () =>
      this.prisma.externalTrigger.findMany({
        where: { status: "active", expiresAt: { not: null, lte: cutoff } },
        include: { account: true },
        take: 100,
      }),
    );
    let renewed = 0;
    for (const trigger of expiring) {
      const provider = this.registry.get(trigger.provider);
      if (!provider?.renew) continue;
      try {
        const credentials = await this.unsealCredentials(
          trigger.spaceId,
          trigger.userId,
          trigger.account.credentialsCiphertext,
        );
        const result = await provider.renew({
          externalId: trigger.externalId,
          externalAccountId: trigger.account.externalAccountId,
          app: trigger.app,
          event: trigger.event,
          credentials,
          webhookUrl: this.webhookUrl(trigger.provider),
        });
        // Never overwrite `cursor` during renewal — a delayed push for a message that arrived
        // before renewal still needs to read history from the last delivered cursor.
        await runAsSystem("app trigger renewal update", () =>
          this.prisma.externalTrigger.update({
            where: { id: trigger.id },
            data: {
              expiresAt: result.expiresAt ?? trigger.expiresAt,
              lastError: null,
            },
          }),
        );
        renewed += 1;
      } catch (error) {
        getLogger().warn("app trigger renewal failed", {
          triggerId: trigger.id,
          provider: trigger.provider,
          error: error instanceof Error ? error.message : String(error),
        });
      }
    }
    return renewed;
  }

  /**
   * Verify and process an inbound provider webhook, invoking `deliver` for each normalized event
   * and advancing trigger cursors monotonically only after delivery completes.
   */
  async handleWebhook(
    providerId: string,
    rawBody: string,
    headers: Headers,
    deliver: (event: NormalizedAppTriggerEvent) => Promise<void>,
  ): Promise<"not_found" | "unauthorized" | "ignored" | "ok"> {
    const provider = this.registry.get(providerId);
    if (!provider) return "not_found";

    const outcome = await runAsSystem("app trigger webhook", () =>
      provider.verifyAndParseWebhook({
        rawBody,
        headers,
        loadAccounts: async (externalAccountId) => {
          const triggers = await this.prisma.externalTrigger.findMany({
            where: {
              provider: providerId,
              status: "active",
              account: { externalAccountId },
            },
            include: { account: true },
          });
          return Promise.all(
            triggers.map(async (t) => ({
              accountId: t.accountId,
              spaceId: t.spaceId,
              userId: t.userId,
              externalAccountId: t.account.externalAccountId,
              credentials: await this.unsealCredentials(
                t.spaceId,
                t.userId,
                t.account.credentialsCiphertext,
              ),
              cursor: t.cursor,
              externalTriggerId: t.externalId,
              configHash: t.configHash,
              config: readJsonColumn(
                AppTriggerConfigSchema.nullable(),
                t.config ?? null,
                { table: "external_triggers", column: "config", id: t.id },
                { fallback: null },
              ),
            })),
          );
        },
        saveCredentials: async (accountId, credentials) => {
          const existing = await this.prisma.externalTriggerAccount.findUnique({
            where: { id: accountId },
            select: { spaceId: true, userId: true },
          });
          if (!existing) return;
          const ciphertext = await this.sealCredentials(
            existing.spaceId,
            existing.userId,
            credentials,
          );
          await this.prisma.externalTriggerAccount.update({
            where: { id: accountId },
            data: { credentialsCiphertext: ciphertext },
          });
        },
      }),
    );

    if (outcome.kind === "unauthorized") return "unauthorized";
    if (outcome.kind === "ignored") return "ignored";

    for (const event of outcome.events) {
      await deliver(event);
    }

    if (outcome.cursorUpdates?.length) {
      await runAsSystem("app trigger cursor update", async () => {
        for (const update of outcome.cursorUpdates ?? []) {
          const rows = await this.prisma.externalTrigger.findMany({
            where: { provider: providerId, accountId: update.accountId, status: "active" },
            select: { id: true, cursor: true },
          });
          for (const row of rows) {
            if (!isGreaterCursor(update.cursor, row.cursor)) continue;
            await this.prisma.externalTrigger.update({
              where: { id: row.id },
              data: { cursor: update.cursor },
            });
          }
        }
      });
    }

    return "ok";
  }

  /**
   * Recover any active app-triggered routines whose initial upstream subscribe failed transiently.
   */
  async reconcileMissingTriggers(): Promise<void> {
    const owners = await runAsSystem("app trigger missing scan", () =>
      this.prisma.routine.findMany({
        where: {
          active: true,
          bot: { archivedAt: null },
          subscriptions: { array_contains: [{ kind: "app" }] },
        },
        select: { spaceId: true, userId: true },
        distinct: ["spaceId", "userId"],
        take: 100,
      }),
    );
    for (const owner of owners) {
      await bestEffort(
        "reconcile app triggers for owner",
        runAsSystem("app trigger reconcile", () =>
          this.reconcileForOwner(owner.spaceId, owner.userId),
        ),
      );
    }
  }

  /**
   * Unsubscribe upstream triggers before deleting a user account, Space, or Space membership so
   * ON DELETE CASCADE does not leave orphaned upstream watches.
   */
  async disconnectTriggersForScope(scope: { spaceId?: string; userId?: string }): Promise<void> {
    if (!scope.spaceId && !scope.userId) return;
    await runAsSystem("app trigger teardown", async () => {
      const triggers = await this.prisma.externalTrigger.findMany({
        where: {
          ...(scope.spaceId ? { spaceId: scope.spaceId } : {}),
          ...(scope.userId ? { userId: scope.userId } : {}),
        },
        include: { account: true },
      });
      const excludeIds = triggers.map((t) => t.id);
      const stoppedExternalIds = new Set<string>();
      for (const trigger of triggers) {
        const key = `${trigger.provider}:${trigger.app}:${trigger.event}:${trigger.externalId}`;
        if (!stoppedExternalIds.has(key)) {
          await this.unsubscribeIfLastGlobal(
            trigger,
            trigger.account.credentialsCiphertext,
            excludeIds,
          );
          stoppedExternalIds.add(key);
        }
        await this.prisma.externalTrigger.delete({ where: { id: trigger.id } });
      }
      await this.prisma.externalTriggerAccount.deleteMany({
        where: {
          ...(scope.spaceId ? { spaceId: scope.spaceId } : {}),
          ...(scope.userId ? { userId: scope.userId } : {}),
        },
      });
    });
  }

  private async unsubscribeIfLastGlobal(
    trigger: {
      id: string;
      spaceId: string;
      userId: string;
      provider: string;
      app: string;
      event: string;
      externalId: string;
      account: { externalAccountId: string };
    },
    credentialsCiphertext: string,
    excludeIds: readonly string[] = [trigger.id],
  ): Promise<void> {
    const provider = this.registry.get(trigger.provider);
    if (!provider) return;
    // Only stop the upstream watch (e.g. Gmail's mailbox-global watch) when no other Space/user
    // outside the current teardown scope still holds an active trigger for the same externalId.
    const otherActive = await runAsSystem("app trigger refcount", () =>
      this.prisma.externalTrigger.count({
        where: {
          provider: trigger.provider,
          app: trigger.app,
          event: trigger.event,
          externalId: trigger.externalId,
          status: "active",
          id: { notIn: [...excludeIds] },
        },
      }),
    );
    if (otherActive > 0) return;
    const credentials = await this.unsealCredentials(
      trigger.spaceId,
      trigger.userId,
      credentialsCiphertext,
    );
    await provider.unsubscribe({
      externalId: trigger.externalId,
      externalAccountId: trigger.account.externalAccountId,
      app: trigger.app,
      event: trigger.event,
      credentials,
    });
  }

  private async sealCredentials(
    spaceId: string,
    userId: string,
    credentials: Record<string, unknown>,
  ): Promise<string> {
    const sealed = await this.encryption.put(
      JSON.stringify(credentials),
      secretContext(spaceId, userId),
      { recordId: `app-trigger:${spaceId}:${userId}` },
    );
    return sealed.ciphertext;
  }

  private async unsealCredentials(
    spaceId: string,
    userId: string,
    ciphertext: string,
  ): Promise<Record<string, unknown>> {
    const raw = await this.encryption.load(ciphertext, {
      recordId: `app-trigger:${spaceId}:${userId}`,
      signal: secretContext(spaceId, userId).signal,
    });
    const parsed: unknown = JSON.parse(raw);
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      throw new Error("Stored trigger credentials are invalid.");
    }
    return parsed as Record<string, unknown>;
  }
}
