import type { OAuthCredential } from "@earendil-works/pi-ai";
import type { SecretStore } from "@rakazo/adapter-kit";
import type { PlanLimits, PlanLimitsStatus, PlanLimitWindow } from "@rakazo/contracts";
import type { PrismaClient } from "@rakazo/db";
import { readModelCredential } from "../models/model-credential-read.js";
import {
  modelProviderAllowed,
  modelProviderAllowlist,
} from "../models/model-provider-allowlist.js";
import { modelProviderDefinition, modelProviders } from "../models/model-provider-registry.js";
import { parseModelSecret } from "../models/model-secret.js";
import { ANTIGRAVITY_CLI_PROVIDER_ID } from "../providers/agent-cli/antigravity/provider-id.js";
import type {
  AntigravityPlanLimitsReading,
  AntigravityUsageLoader,
} from "./antigravity-plan-limits.js";
import { AntigravityPlanLimitsReader } from "./antigravity-plan-limits.js";

export {
  type PlanLimitsProvider,
  parseChatGptPlanLimits,
  parseClaudePlanLimits,
} from "./plan-limits-providers.js";

/** A fresh reading is reused this long, and a failure or explicit refresh is not retried sooner. */
const FRESH_MS = 60_000;
const FAILURE_RETRY_MS = 15_000;
/** Older readings are dropped rather than shown as current. */
const STALE_MS = 30 * 60_000;
const MAX_ENTRIES = 512;

export const PLAN_LIMIT_PROVIDERS = [
  ...Object.keys(modelProviders).filter((id) => Boolean(modelProviderDefinition(id)?.planLimits)),
  ANTIGRAVITY_CLI_PROVIDER_ID,
];

type PlanLimitsReading = {
  status: PlanLimitsStatus;
  fetchedAt: string | null;
  windows: PlanLimitWindow[];
};

type Entry = {
  windows: PlanLimitWindow[];
  readAt: number;
  retryAt: number;
  refreshAt: number;
  /** True once a refresh attempt failed, so a still-recent reading does not report "ok" during cooldown. */
  stale: boolean;
};

/**
 * Reads subscription allowances with the member's own sign-in. Readings are cached per
 * connection so opening a menu never fans out to providers, and a failed read keeps
 * showing the last good one as stale for a while before reporting unavailable.
 */
export class PlanLimitsReader {
  private readonly cache = new Map<string, Entry>();
  private readonly pending = new Map<string, Promise<PlanLimitsReading>>();
  private readonly antigravity: AntigravityPlanLimitsReader;

  constructor(
    private readonly fetchImpl: typeof fetch = fetch,
    private readonly now: () => number = Date.now,
    antigravity?: AntigravityUsageLoader | AntigravityPlanLimitsReader,
  ) {
    this.antigravity =
      antigravity instanceof AntigravityPlanLimitsReader
        ? antigravity
        : antigravity
          ? new AntigravityPlanLimitsReader(antigravity, now, () => true)
          : new AntigravityPlanLimitsReader(undefined, now);
  }

  async readAntigravitySnapshot(
    key: string,
    opts?: { refresh?: boolean },
  ): Promise<AntigravityPlanLimitsReading | null> {
    return this.antigravity.readSnapshot(key, opts);
  }

  /** Null when the provider has no readable allowance or it could not be read lately. */
  async read(
    key: string,
    provider: string,
    credential: OAuthCredential | null,
    opts?: { refresh?: boolean },
  ): Promise<PlanLimitWindow[] | null> {
    const reading = await this.readSnapshot(key, provider, credential, opts);
    return reading && reading.windows.length ? reading.windows : null;
  }

  /**
   * Freshness-aware reading for an eligible provider, or null when the provider declares no
   * subscription allowance reader.
   */
  async readSnapshot(
    key: string,
    provider: string,
    credential: OAuthCredential | null,
    opts?: { refresh?: boolean },
  ): Promise<PlanLimitsReading | null> {
    const reader = modelProviderDefinition(provider)?.planLimits;
    if (!reader) return null;
    const now = this.now();
    const cached = this.cache.get(key);
    const expired = !credential || credential.expires <= now;
    // An expired token reads nothing; the caller has a refresh started.
    if (expired) {
      return cached
        ? this.snapshot(cached, now)
        : { status: "unavailable", fetchedAt: null, windows: [] };
    }
    if (cached) {
      const waitUntil = opts?.refresh ? cached.refreshAt : cached.retryAt;
      if (waitUntil > now) return this.snapshot(cached, now);
    }
    const inFlight = this.pending.get(key);
    if (inFlight) return inFlight;
    const task = reader
      .read(credential, this.fetchImpl, now)
      .then(
        (windows): PlanLimitsReading => {
          const at = this.now();
          if (windows.length) {
            this.store(key, {
              windows,
              readAt: at,
              retryAt: at + FRESH_MS,
              refreshAt: at + FAILURE_RETRY_MS,
              stale: false,
            });
            return { status: "ok", fetchedAt: new Date(at).toISOString(), windows };
          }
          this.store(key, {
            windows: [],
            readAt: 0,
            retryAt: at + FAILURE_RETRY_MS,
            refreshAt: at + FAILURE_RETRY_MS,
            stale: true,
          });
          return { status: "unavailable", fetchedAt: null, windows: [] };
        },
        (): PlanLimitsReading => {
          // Provider errors can carry account details; keep only the last good reading as stale.
          const at = this.now();
          const previous = this.cache.get(key);
          if (previous && previous.windows.length && at - previous.readAt < STALE_MS) {
            this.store(key, {
              ...previous,
              retryAt: at + FAILURE_RETRY_MS,
              refreshAt: at + FAILURE_RETRY_MS,
              stale: true,
            });
            return {
              status: "stale",
              fetchedAt: new Date(previous.readAt).toISOString(),
              windows: previous.windows,
            };
          }
          this.store(key, {
            windows: [],
            readAt: 0,
            retryAt: at + FAILURE_RETRY_MS,
            refreshAt: at + FAILURE_RETRY_MS,
            stale: true,
          });
          return { status: "unavailable", fetchedAt: null, windows: [] };
        },
      )
      .finally(() => this.pending.delete(key));
    this.pending.set(key, task);
    return task;
  }

  private snapshot(entry: Entry, now: number): PlanLimitsReading {
    if (!entry.windows.length || entry.readAt <= 0 || now - entry.readAt >= STALE_MS) {
      return { status: "unavailable", fetchedAt: null, windows: [] };
    }
    return {
      status: entry.stale || now - entry.readAt >= FRESH_MS ? "stale" : "ok",
      fetchedAt: new Date(entry.readAt).toISOString(),
      windows: entry.windows,
    };
  }

  private store(key: string, entry: Entry) {
    this.cache.delete(key);
    if (this.cache.size >= MAX_ENTRIES) {
      const oldest = this.cache.keys().next().value;
      if (oldest !== undefined) this.cache.delete(oldest);
    }
    this.cache.set(key, entry);
  }
}

export const planLimitsReader = new PlanLimitsReader();

/** Allowances for each of the member's eligible subscription sign-ins. */
export async function readMemberPlanLimits(
  prisma: Pick<PrismaClient, "userModelCredential" | "secret">,
  secretStore: Pick<SecretStore, "load">,
  userId: string,
  reader: PlanLimitsReader,
  onExpiredToken: (secretId: string, provider: string) => void,
  opts?: { refresh?: boolean; credentialId?: string; includeUnavailable?: boolean },
): Promise<PlanLimits[]> {
  const rows = await prisma.userModelCredential.findMany({
    where: {
      userId,
      provider: {
        in: PLAN_LIMIT_PROVIDERS.filter((provider) =>
          modelProviderAllowed(modelProviderAllowlist(), provider),
        ),
      },
    },
    select: { id: true, provider: true, label: true, secretId: true },
    orderBy: { createdAt: "asc" },
  });
  if (!rows.length) return [];
  const secrets = await prisma.secret.findMany({
    where: { id: { in: rows.map((row) => row.secretId) }, userId, spaceId: null },
    select: { id: true, ciphertext: true },
  });
  const ciphertexts = new Map(secrets.map((secret) => [secret.id, secret.ciphertext]));
  const plans = await Promise.all(
    rows.map(async (row): Promise<PlanLimits[]> => {
      const ciphertext = ciphertexts.get(row.secretId);
      if (!ciphertext) return [];
      let stored: ReturnType<typeof parseModelSecret>;
      try {
        stored = parseModelSecret(
          await readModelCredential(secretStore, ciphertext, row.secretId, "selection"),
        );
      } catch {
        return [];
      }
      if (row.provider === ANTIGRAVITY_CLI_PROVIDER_ID) {
        if (stored.kind !== "cli") return [];
        const refreshThis = Boolean(
          opts?.refresh &&
            (!opts.credentialId ||
              opts.credentialId === row.id ||
              opts.credentialId.startsWith(`${row.id}:`)),
        );
        const reading = await reader.readAntigravitySnapshot(
          `${userId}:${row.secretId}`,
          refreshThis ? { refresh: true } : undefined,
        );
        if (!reading) return [];
        if (!reading.groups.length) {
          if (!opts?.includeUnavailable) return [];
          return [
            {
              credentialId: row.id,
              name: "Antigravity",
              label: row.label,
              status: reading.status,
              fetchedAt: reading.fetchedAt,
              windows: [],
            },
          ];
        }
        return reading.groups.map((group) => ({
          credentialId: `${row.id}:${group.slug}`,
          name: "Antigravity",
          label: group.label,
          status: reading.status,
          fetchedAt: reading.fetchedAt,
          windows: group.windows,
        }));
      }
      // An API key has no subscription allowance to read.
      if (stored.kind !== "oauth" || stored.reconnectRequired) return [];
      const credential: OAuthCredential = stored.credential;
      if (credential.expires <= Date.now()) onExpiredToken(row.secretId, row.provider);
      // A new sign-in gets a new secret, so its readings never mix with the old account's.
      const reading = await reader.readSnapshot(
        `${userId}:${row.secretId}`,
        row.provider,
        credential,
        opts?.refresh && (!opts.credentialId || opts.credentialId === row.id)
          ? { refresh: true }
          : undefined,
      );
      if (!reading) return [];
      if (!reading.windows.length && !opts?.includeUnavailable) return [];
      const name = modelProviderDefinition(row.provider)?.planLimits?.name ?? row.label;
      return [
        {
          credentialId: row.id,
          name,
          label: row.label,
          status: reading.status,
          fetchedAt: reading.fetchedAt,
          windows: reading.windows,
        },
      ];
    }),
  );
  return plans.flat();
}
