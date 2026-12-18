import type { JobPublisher, SecretStore } from "@rakazo/adapter-kit";
import { SecretStoreUnavailableError } from "@rakazo/adapter-kit";
import type { InboundEvents } from "@rakazo/adapters";
import {
  deliverInboundEvent,
  inboundRoutineOwnerWhere,
  isPermanentDecryptFailure,
  ownerChatThreadId,
} from "@rakazo/adapters";
import type { RoutineEmailSenders } from "@rakazo/contracts";
import type { RoutineEvent } from "@rakazo/core";
import { jsonEventField } from "@rakazo/core";
import type { PrismaClient } from "@rakazo/db";
import { accountDeactivated, isPrivateBot, SpaceDeletionInProgressError } from "@rakazo/db";
import type { Context } from "hono";

export const WEBHOOK_MAX_BODY_BYTES = 64 * 1024;
export const WEBHOOK_SECRET_KIND = "webhook";

export type WebhookEvents = InboundEvents;

export type WebhookDeps = {
  prisma: PrismaClient;
  secrets: SecretStore;
  events: WebhookEvents;
  jobs: Pick<JobPublisher, "enqueue">;
};

export type WebhookTarget = {
  bot: {
    id: string;
    spaceId: string;
    userId: string;
    webhookSecretId: string;
  };
  threadId: string;
  memberUserId: string | null;
  expected: string;
};

type InboundTarget = {
  bot: Pick<WebhookTarget["bot"], "id" | "spaceId" | "userId">;
  threadId: string;
  memberUserId?: string | null;
};

export function parseWebhookPayload(
  raw: string,
  contentType: string | undefined,
): Record<string, unknown> {
  const trimmed = raw.trim();
  if (!trimmed) return {};
  const looksJson =
    contentType?.includes("application/json") || trimmed.startsWith("{") || trimmed.startsWith("[");
  if (looksJson) {
    try {
      const parsed: unknown = JSON.parse(trimmed);
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
        return parsed as Record<string, unknown>;
      }
      return { data: parsed };
    } catch {
      return { text: trimmed };
    }
  }
  return { text: trimmed };
}

/**
 * What a routine's words are looked for in: the delivery as sent and as read, so a phrase matches
 * however the sender escaped, spaced or form-encoded it.
 */
export function webhookMatchText(
  raw: string,
  payload: Record<string, unknown>,
  form?: URLSearchParams,
): string {
  const read = form
    ? [...form].map(([key, value]) => `${key}=${value}`).join("\n")
    : JSON.stringify(payload);
  return `${raw}\n${read}`;
}

/** A form-encoded body's fields; none for one `parseWebhookPayload` reads as JSON whatever its label. */
function formBody(raw: string, contentType: string | undefined): URLSearchParams | undefined {
  const trimmed = raw.trim();
  return contentType?.split(";")[0]?.trim().toLowerCase() === "application/x-www-form-urlencoded" &&
    !trimmed.startsWith("{") &&
    !trimmed.startsWith("[")
    ? new URLSearchParams(raw)
    : undefined;
}

/**
 * A webhook delivery as a routine's condition reads it: its text as `webhookMatchText` gives it,
 * and its fields as dotted paths into the body or as form keys.
 */
export function webhookRoutineEvent(
  raw: string,
  contentType: string | undefined,
  payload: Record<string, unknown>,
): RoutineEvent {
  const form = formBody(raw, contentType);
  return {
    get text() {
      return webhookMatchText(raw, payload, form);
    },
    field: (name) => {
      if (form) return form.has(name) ? form.getAll(name) : undefined;
      return jsonEventField(payload, name);
    },
  };
}

const WEBHOOK_SECRET_CACHE_MAX = 1_000;

type WebhookSecretCacheEntry = {
  secretId: string;
  ciphertext: string;
  plaintext: Promise<string | null>;
  expires: number;
};

/** Webhook secrets by bot id; the decrypt promise is shared so concurrent misses decrypt once. */
export type WebhookSecretCache = Map<string, WebhookSecretCacheEntry>;

const subscribedWebhookCaches = new WeakMap<SecretStore, WeakSet<WebhookSecretCache>>();
function subscribeWebhookCache(secrets: SecretStore, cache: WebhookSecretCache): void {
  let caches = subscribedWebhookCaches.get(secrets);
  if (!caches) {
    caches = new WeakSet();
    subscribedWebhookCaches.set(secrets, caches);
  }
  if (caches.has(cache)) return;
  caches.add(cache);
  secrets.onChange?.((ref) => {
    for (const [botId, entry] of cache) if (entry.ciphertext === ref) cache.delete(botId);
  });
}

function touchWebhookSecret(
  cache: WebhookSecretCache,
  botId: string,
  entry: WebhookSecretCacheEntry,
) {
  // Re-insert so the least recently delivered bot is evicted first.
  cache.delete(botId);
  cache.set(botId, entry);
  if (cache.size <= WEBHOOK_SECRET_CACHE_MAX) return;
  const oldest = cache.keys().next().value;
  if (oldest !== undefined) cache.delete(oldest);
}

function decryptWebhookSecret(
  secrets: WebhookDeps["secrets"],
  cache: WebhookSecretCache,
  botId: string,
  secret: { id: string; ciphertext: string },
): WebhookSecretCacheEntry {
  const entry: WebhookSecretCacheEntry = {
    secretId: secret.id,
    ciphertext: secret.ciphertext,
    plaintext: Promise.resolve(null),
    expires: Date.now() + 30_000,
  };
  entry.plaintext = secrets.load(secret.ciphertext, secret.id).catch((error: unknown) => {
    // Auth and malformed ciphertext stay unusable. Anything else can clear, so retry it.
    if (
      (error instanceof SecretStoreUnavailableError || !isPermanentDecryptFailure(error)) &&
      cache.get(botId) === entry
    )
      cache.delete(botId);
    if (error instanceof SecretStoreUnavailableError) throw error;
    return null;
  });
  return entry;
}

// One decrypt per bot; v2 scrypt runs off the event loop.
function loadWebhookSecret(
  secrets: WebhookDeps["secrets"],
  cache: WebhookSecretCache,
  botId: string,
  secret: { id: string; ciphertext: string },
): Promise<string | null> {
  subscribeWebhookCache(secrets, cache);
  const cached = cache.get(botId);
  const entry =
    cached?.secretId === secret.id &&
    cached.ciphertext === secret.ciphertext &&
    cached.expires > Date.now()
      ? cached
      : decryptWebhookSecret(secrets, cache, botId, secret);
  touchWebhookSecret(cache, botId, entry);
  return entry.plaintext;
}

export async function loadWebhookTarget(
  deps: Pick<WebhookDeps, "prisma" | "secrets">,
  cache: WebhookSecretCache,
  botId: string,
): Promise<WebhookTarget | null> {
  const bot = await deps.prisma.bot.findUnique({
    where: { id: botId, archivedAt: null },
    select: {
      id: true,
      spaceId: true,
      userId: true,
      webhookSecretId: true,
      conversationMode: true,
      thread: { select: { id: true } },
    },
  });

  // A deactivated owner's bot takes no deliveries; callers see the usual unauthorized reply.
  if (!bot?.thread || !bot.webhookSecretId || (await accountDeactivated(deps.prisma, bot.userId))) {
    cache.delete(botId);
    return null;
  }

  const secret = await deps.prisma.secret.findUnique({
    where: { id: bot.webhookSecretId },
    select: { id: true, ciphertext: true, kind: true, userId: true, spaceId: true },
  });
  if (
    !secret ||
    secret.kind !== WEBHOOK_SECRET_KIND ||
    secret.userId !== bot.userId ||
    secret.spaceId !== bot.spaceId
  ) {
    cache.delete(botId);
    return null;
  }

  const expected = await loadWebhookSecret(deps.secrets, cache, botId, secret);
  if (expected === null) return null;

  const current = await deps.prisma.bot.findUnique({
    where: { id: botId, archivedAt: null },
    select: { webhookSecretId: true },
  });
  // Rotation can commit during decrypt; the row read above may already be revoked.
  if (current?.webhookSecretId !== secret.id) {
    const cached = cache.get(botId);
    if (cached?.secretId === secret.id) cache.delete(botId);
    return null;
  }

  // On a bot that gives each member a private chat, the owner's events reach their own one.
  const threadId = await ownerChatThreadId(deps.prisma, { ...bot, thread: bot.thread });
  return {
    bot: {
      id: bot.id,
      spaceId: bot.spaceId,
      userId: bot.userId,
      webhookSecretId: bot.webhookSecretId,
    },
    threadId,
    memberUserId: isPrivateBot(bot) ? bot.userId : null,
    expected,
  };
}

/**
 * Answers an authenticated delivery. A Space being deleted takes none: the sender gets a 409, not
 * a server error, so the request is not reported as a failure.
 */
export async function webhookDeliveryResponse(
  c: Context,
  delivery: ReturnType<typeof deliverInboundEvent>,
): Promise<Response> {
  try {
    return c.json(await delivery);
  } catch (error) {
    if (error instanceof SpaceDeletionInProgressError)
      return c.json({ error: "Space deletion in progress" }, 409);
    throw error;
  }
}

/** A delivery acts as the target user, so only their routines may run with it. */
export function findInboundRoutines(
  prisma: Pick<PrismaClient, "routine">,
  { bot, threadId }: InboundTarget,
  source:
    | { webhookEnabled: true }
    | { githubEnabled: true }
    | { emailSenders: { in: RoutineEmailSenders[] } }
    | { messageProvider: string },
) {
  return prisma.routine.findMany({
    where: {
      ...source,
      botId: bot.id,
      spaceId: bot.spaceId,
      ...inboundRoutineOwnerWhere(bot.userId, threadId),
      active: true,
    },
    select: {
      id: true,
      name: true,
      prompt: true,
      modelProvider: true,
      modelId: true,
      thinkingLevel: true,
      eventFilters: true,
      memberUserId: true,
    },
    orderBy: { updatedAt: "desc" },
  });
}

export { deliverInboundEvent as deliverWebhookEvent, inboundRoutineOwnerWhere };
