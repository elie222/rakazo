import type { AdapterContext, SecretStore } from "@rakazo/adapter-kit";
import { ClientError, retry } from "@rakazo/core";
import type { PrismaClient } from "@rakazo/db";
import { Prisma, withTransactionRetry } from "@rakazo/db";
import { getLogger } from "@rakazo/logging";
import { credentialDigest } from "../secrets/credential-digest.js";
import { matchesSecretRef } from "../secrets/secret-changes.js";
import type { SecretCleanup, SecretCleanupDeps } from "../secrets/secret-cleanup.js";
import {
  cleanUpUnsavedSecret,
  finishSecretCleanup,
  recordSecretCleanup,
  savedSecretIn,
} from "../secrets/secret-cleanup.js";
import type { MessagingPlatform } from "./chat-sdk-surface.js";
import { deploymentMessagingCodecs } from "./deployment-messaging-codecs.js";
import type { MessagingMountContext } from "./messaging-platform-descriptor.js";

/** Non-secret operational summary of a deployment-owned messaging connection. */
interface DeploymentMessagingSummary {
  provider: string;
  configured: boolean;
  enabled: boolean;
  address?: string | undefined;
  details?: Record<string, unknown> | undefined;
}

interface DeploymentMessagingConfig {
  provider: string;
  enabled: boolean;
}

/** Codec describing one deployment-configurable messaging provider stored in IntegrationProviderConfig. */
export interface DeploymentMessagingProviderCodec<
  TConfig extends DeploymentMessagingConfig = DeploymentMessagingConfig,
> {
  readonly provider: string;
  parse(raw: unknown): TConfig;
  mount(config: TConfig, context: MessagingMountContext): MessagingPlatform;
  summarize(config: TConfig): Omit<DeploymentMessagingSummary, "configured">;
}

/** Row key in `integration_provider_configs` for one deployment-owned messaging connection. */
export function deploymentMessagingRowId(provider: string): string {
  return `messaging-${provider}`;
}

/** Secret store record id matching `IntegrationProviderConfig` cleanup and migration rules. */
export function deploymentMessagingRecordId(provider: string): string {
  return `integration-provider:${deploymentMessagingRowId(provider)}`;
}

export function registeredDeploymentMessagingCodecs(): readonly DeploymentMessagingProviderCodec[] {
  return deploymentMessagingCodecs;
}

export type LoadedDeploymentMessaging<
  TConfig extends DeploymentMessagingConfig = DeploymentMessagingConfig,
> =
  | { state: "absent" }
  | {
      state: "paused";
      ciphertext: string;
      digest: string;
      config: TConfig;
      summary: DeploymentMessagingSummary;
    }
  | {
      state: "enabled";
      ciphertext: string;
      digest: string;
      config: TConfig;
      summary: DeploymentMessagingSummary;
    };

/** Sentinel thrown inside `save()` when a concurrent write moved the ciphertext under `setEnabled()`. */
class ConcurrentConfigChangeError extends Error {}

/**
 * Resolves deployment-owned messaging connections stored encrypted in `integration_provider_configs`.
 * Both API and worker read through this class so pause, re-enable and credential rotations apply
 * consistently across processes without leaking secrets into logs or read DTOs.
 */
export class DeploymentMessagingSettings {
  private readonly codecs: Map<string, DeploymentMessagingProviderCodec>;
  private readonly cache = new Map<
    string,
    { ciphertext: string; digest: string; config: DeploymentMessagingConfig }
  >();

  constructor(
    private readonly prisma: Pick<PrismaClient, "integrationProviderConfig" | "$transaction">,
    private readonly secrets: SecretStore,
    codecs: readonly DeploymentMessagingProviderCodec[] = registeredDeploymentMessagingCodecs(),
  ) {
    this.codecs = new Map(codecs.map((codec) => [codec.provider, codec]));
    this.secrets.onChange?.((ref) => {
      for (const [provider, entry] of this.cache) {
        if (matchesSecretRef(ref, entry.ciphertext)) this.cache.delete(provider);
      }
    });
  }

  has(provider: string): boolean {
    return this.codecs.has(provider);
  }

  providers(): string[] {
    return [...this.codecs.keys()];
  }

  codec(provider: string): DeploymentMessagingProviderCodec | undefined {
    return this.codecs.get(provider);
  }

  async load(provider: string): Promise<LoadedDeploymentMessaging> {
    const codec = this.codecs.get(provider);
    if (!codec) return { state: "absent" };
    const rowId = deploymentMessagingRowId(provider);
    const row = await this.prisma.integrationProviderConfig.findUnique({ where: { id: rowId } });
    if (!row) {
      this.cache.delete(provider);
      return { state: "absent" };
    }
    const cached = this.cache.get(provider);
    if (cached && cached.ciphertext === row.ciphertext) {
      const summary: DeploymentMessagingSummary = {
        ...codec.summarize(cached.config),
        configured: true,
      };
      return cached.config.enabled
        ? {
            state: "enabled",
            ciphertext: row.ciphertext,
            digest: cached.digest,
            config: cached.config,
            summary,
          }
        : {
            state: "paused",
            ciphertext: row.ciphertext,
            digest: cached.digest,
            config: cached.config,
            summary,
          };
    }
    let invalidated = false;
    const unsubscribe =
      this.secrets.onChange?.((ref) => {
        if (matchesSecretRef(ref, row.ciphertext)) invalidated = true;
      }) ?? (() => {});
    try {
      const plaintext = await this.secrets.load(
        row.ciphertext,
        deploymentMessagingRecordId(provider),
      );
      if (invalidated) return await this.load(provider);
      const digest = credentialDigest(plaintext);
      let config: DeploymentMessagingConfig;
      try {
        config = codec.parse(JSON.parse(plaintext));
      } catch (error) {
        getLogger().warn("deployment messaging configuration unreadable", {
          provider,
          reason: error instanceof Error ? error.name : typeof error,
        });
        return { state: "absent" };
      }
      if (config.provider !== provider) {
        getLogger().warn("deployment messaging configuration provider mismatch", { provider });
        return { state: "absent" };
      }
      this.cache.set(provider, { ciphertext: row.ciphertext, digest, config });
      const summary: DeploymentMessagingSummary = {
        ...codec.summarize(config),
        configured: true,
      };
      return config.enabled
        ? { state: "enabled", ciphertext: row.ciphertext, digest, config, summary }
        : { state: "paused", ciphertext: row.ciphertext, digest, config, summary };
    } finally {
      unsubscribe();
    }
  }

  async loadAll(): Promise<Map<string, LoadedDeploymentMessaging>> {
    const entries = await Promise.all(
      this.providers().map(async (provider) => {
        try {
          return [provider, await this.load(provider)] as const;
        } catch (error) {
          getLogger().warn("deployment messaging configuration load failed", {
            provider,
            reason: error instanceof Error ? error.name : typeof error,
          });
          return [provider, { state: "absent" as const }] as const;
        }
      }),
    );
    return new Map(entries);
  }

  async listSummaries(): Promise<DeploymentMessagingSummary[]> {
    const loaded = await this.loadAll();
    return this.providers().map((provider) => {
      const entry = loaded.get(provider);
      if (!entry || entry.state === "absent") {
        return { provider, configured: false, enabled: false };
      }
      return entry.summary;
    });
  }

  async save(
    provider: string,
    submitted: unknown,
    context: AdapterContext,
    jobs: SecretCleanupDeps["jobs"],
    options: { expectedCiphertext?: string } = {},
  ): Promise<DeploymentMessagingSummary> {
    const codec = this.codecs.get(provider);
    if (!codec) throw new ClientError("BAD_REQUEST", `Unknown messaging provider: ${provider}`);
    let config: DeploymentMessagingConfig;
    try {
      config = codec.parse(submitted);
    } catch (error) {
      // Never repeat submitted credentials in error messages.
      throw new ClientError(
        "BAD_REQUEST",
        error instanceof ClientError
          ? error.message
          : `Invalid configuration for messaging provider ${provider}`,
      );
    }
    if (config.provider !== provider) {
      throw new ClientError("BAD_REQUEST", `Configuration provider must be ${provider}`);
    }
    const rowId = deploymentMessagingRowId(provider);
    const recordId = deploymentMessagingRecordId(provider);
    const stored = await this.secrets.put(JSON.stringify(config), context, { recordId });
    const cleanup = (ref: string): SecretCleanup => ({ kind: "secret_tables", recordId, ref });
    const dropped = await withTransactionRetry(() =>
      this.prisma.$transaction(
        async (tx) => {
          const current = await tx.integrationProviderConfig.findUnique({ where: { id: rowId } });
          if (
            options.expectedCiphertext !== undefined &&
            current?.ciphertext !== options.expectedCiphertext
          ) {
            throw new ConcurrentConfigChangeError();
          }
          await tx.integrationProviderConfig.upsert({
            where: { id: rowId },
            create: { id: rowId, ciphertext: stored.ciphertext },
            update: { ciphertext: stored.ciphertext },
          });
          await savedSecretIn({ secrets: this.secrets, jobs }, tx, stored.ciphertext);
          const old =
            current && current.ciphertext !== stored.ciphertext
              ? cleanup(current.ciphertext)
              : undefined;
          if (old) {
            await recordSecretCleanup({ secrets: this.secrets, jobs }, tx, old);
          }
          return old;
        },
        { isolationLevel: Prisma.TransactionIsolationLevel.Serializable },
      ),
    ).catch(async (error: unknown) => {
      await cleanUpUnsavedSecret(
        { prisma: this.prisma as PrismaClient, secrets: this.secrets, jobs },
        cleanup(stored.ciphertext),
      );
      throw error;
    });
    this.cache.delete(provider);
    if (dropped) {
      await finishSecretCleanup(
        { prisma: this.prisma as PrismaClient, secrets: this.secrets, jobs },
        dropped,
      );
    }
    return { ...codec.summarize(config), configured: true };
  }

  async setEnabled(
    provider: string,
    enabled: boolean,
    context: AdapterContext,
    jobs: SecretCleanupDeps["jobs"],
  ): Promise<{ changed: boolean; summary: DeploymentMessagingSummary }> {
    try {
      return await retry(
        async () => {
          const current = await this.load(provider);
          if (current.state === "absent") {
            throw new ClientError("NOT_FOUND", `Messaging provider ${provider} is not configured`);
          }
          if (current.config.enabled === enabled) {
            return { changed: false, summary: current.summary };
          }
          const summary = await this.save(provider, { ...current.config, enabled }, context, jobs, {
            expectedCiphertext: current.ciphertext,
          });
          return { changed: true, summary };
        },
        {
          attempts: 3,
          delayMs: () => 0,
          retryable: (error) => {
            if (error instanceof ConcurrentConfigChangeError) {
              this.cache.delete(provider);
              return true;
            }
            return false;
          },
          signal: context.signal,
        },
      );
    } catch (error) {
      if (error instanceof ConcurrentConfigChangeError) {
        throw new ClientError(
          "CONFLICT",
          `Messaging provider ${provider} changed concurrently; retry the command`,
        );
      }
      throw error;
    }
  }

  async remove(provider: string, jobs: SecretCleanupDeps["jobs"]): Promise<boolean> {
    if (!this.codecs.has(provider)) {
      throw new ClientError("BAD_REQUEST", `Unknown messaging provider: ${provider}`);
    }
    const rowId = deploymentMessagingRowId(provider);
    const recordId = deploymentMessagingRecordId(provider);
    const dropped = await withTransactionRetry(() =>
      this.prisma.$transaction(
        async (tx) => {
          const current = await tx.integrationProviderConfig.findUnique({ where: { id: rowId } });
          if (!current) return undefined;
          await tx.integrationProviderConfig.delete({ where: { id: rowId } });
          const cleanup: SecretCleanup = {
            kind: "secret_tables",
            recordId,
            ref: current.ciphertext,
          };
          await recordSecretCleanup({ secrets: this.secrets, jobs }, tx, cleanup);
          return cleanup;
        },
        { isolationLevel: Prisma.TransactionIsolationLevel.Serializable },
      ),
    );
    this.cache.delete(provider);
    if (!dropped) return false;
    await finishSecretCleanup(
      { prisma: this.prisma as PrismaClient, secrets: this.secrets, jobs },
      dropped,
    );
    return true;
  }
}
