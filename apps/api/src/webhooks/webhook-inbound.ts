import type { JobPublisher, SecretStore } from "@rakazo/adapter-kit";
import { SecretStoreUnavailableError } from "@rakazo/adapter-kit";
import type { InboundSource } from "@rakazo/adapters";
import {
  inboundDeliveryClientNonce,
  isLinkedChat,
  isOwnerChat,
  isPermanentDecryptFailure,
  linkedChatThread,
  matchesSecretRef,
  OwnerChatMovedError,
  ownerChatThreadId,
  wakeRun,
} from "@rakazo/adapters";
import type { MessageBlock, RoutineEmailSenders } from "@rakazo/contracts";
import type { RoutineEvent } from "@rakazo/core";
import {
  groupByRoutineModel,
  INBOUND_ROUTINE_MAX,
  inboundRoutineBlock,
  jsonEventField,
} from "@rakazo/core";
import type { Prisma, PrismaClient, SendUserMessageInput } from "@rakazo/db";
import {
  accountDeactivated,
  ChatMovedError,
  isPrivateBot,
  SpaceDeletionInProgressError,
  spacePaused,
} from "@rakazo/db";
import type { Context } from "hono";
import { readBoundedBytes } from "../http/http-body.js";

export const WEBHOOK_MAX_BODY_BYTES = 64 * 1024;
export const WEBHOOK_SECRET_KIND = "webhook";

type WebhookEvents = {
  sendUserMessage(input: SendUserMessageInput & { trigger: "webhook" }): Promise<{
    messageId: string;
    runId: string | null;
    seq: number;
    additionalRunIds?: string[];
  }>;
};

export type WebhookDeps = {
  prisma: PrismaClient;
  secrets: SecretStore;
  events: WebhookEvents;
  jobs: Pick<JobPublisher, "enqueue">;
};

type WebhookTarget = {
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
    for (const [botId, entry] of cache)
      if (matchesSecretRef(ref, entry.ciphertext)) cache.delete(botId);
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
async function webhookDeliveryResponse(
  c: Context,
  delivery: ReturnType<typeof deliverWebhookEvent>,
): Promise<Response> {
  try {
    return c.json(await delivery);
  } catch (error) {
    if (error instanceof SpaceDeletionInProgressError)
      return c.json({ error: "Space deletion in progress" }, 409);
    throw error;
  }
}

/**
 * Shared ingress pipeline for bot webhooks: validates credential presence, enforces the body
 * size cap before target lookup, verifies authentication without revealing active bot ids, drops
 * deliveries for paused Spaces, loads active routines, and answers with standard delivery codes.
 */
export async function handleBotWebhookDelivery<Auth>(
  c: Context,
  deps: WebhookDeps,
  secretCache: WebhookSecretCache,
  options: {
    maxBodyBytes: number;
    routineKind: "webhook" | "git";
    hasCredentials: () => boolean;
    verify: (secret: string, raw: Uint8Array) => Auth | null;
    prepare: (
      raw: Uint8Array,
      candidates: Awaited<ReturnType<typeof findInboundRoutines>>,
      auth: Auth,
    ) => Parameters<typeof deliverWebhookEvent>[2] | null;
  },
): Promise<Response> {
  const unauthorized = () => c.json({ error: "Unauthorized" }, 401);

  if (!options.hasCredentials()) return unauthorized();

  // Reject oversized bodies before target lookup so size limits do not reveal active bots.
  // It runs before authentication, so it must not allocate from an unauthenticated length.
  const raw = await readBoundedBytes(c.req.raw, options.maxBodyBytes, undefined, {
    preallocateFromContentLength: false,
  });
  if (raw === null) {
    return c.json({ error: "Payload too large" }, 413);
  }

  const botId = c.req.param("botId");
  if (!botId) return unauthorized();

  let target: Awaited<ReturnType<typeof loadWebhookTarget>>;
  try {
    target = await loadWebhookTarget(deps, secretCache, botId);
  } catch (error) {
    if (error instanceof SecretStoreUnavailableError) {
      return c.json({ error: "Service unavailable" }, 503);
    }
    throw error;
  }
  // Same 401 for missing bot, missing secret, and a bad key or signature so bot ids are not enumerable.
  if (!target) return unauthorized();
  const auth = options.verify(target.expected, raw);
  if (auth === null) return unauthorized();

  // A paused Space drops deliveries: accepted, so the sender does not retry them later.
  if (await spacePaused(deps.prisma, target.bot.spaceId)) {
    return c.json({ ok: true, ignored: true });
  }

  const candidates = await findInboundRoutines(deps.prisma, target, { kind: options.routineKind });
  if (candidates.length === 0) {
    return c.json({ ok: true, ignored: true });
  }

  const delivery = options.prepare(raw, candidates, auth);
  if (!delivery) {
    return c.json({ ok: true, ignored: true });
  }

  return webhookDeliveryResponse(c, deliverWebhookEvent(deps, target, delivery));
}

/** A delivery acts as the target user, so only their routines may run with it. */
export function findInboundRoutines(
  prisma: Pick<PrismaClient, "routine">,
  { bot, threadId }: InboundTarget,
  source:
    | { kind: "webhook" | "git" }
    | { kind: "chat"; provider: string }
    | { kind: "email"; senders: RoutineEmailSenders[] },
) {
  const filter =
    source.kind === "email"
      ? {
          AND: [
            {
              OR: source.senders.map((senders) => ({
                subscriptions: { array_contains: [{ kind: "email", senders }] },
              })),
            },
          ],
        }
      : { subscriptions: { array_contains: [source] } };
  return prisma.routine.findMany({
    where: {
      ...filter,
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
      subscriptions: true,
      memberUserId: true,
    },
    orderBy: { updatedAt: "desc" },
  });
}

export function inboundRoutineOwnerWhere(
  userId: string,
  threadId: string,
): Prisma.RoutineWhereInput {
  return {
    userId,
    OR: [
      { memberUserId: null },
      {
        memberUserId: userId,
        bot: {
          conversationMode: "private",
          memberThreads: { some: { id: threadId, memberUserId: userId } },
        },
      },
    ],
  };
}

export async function deliverWebhookEvent(
  deps: Pick<WebhookDeps, "events" | "jobs"> & Partial<Pick<WebhookDeps, "prisma">>,
  target: InboundTarget,
  input: {
    prompt: string;
    attachmentBlocks?: Extract<MessageBlock, { kind: "file" | "image" }>[];
    routines: Array<{
      memberUserId: string | null;
      name: string;
      prompt: string;
      modelProvider: string | null;
      modelId: string | null;
      thinkingLevel: string | null;
    }>;
    source: InboundSource;
    idempotencyKey?: string;
    /** Messaging wakes share the live chat thread; keep a separate webhook run. */
    allowParallelRun?: boolean;
    /** Claims what the wake answers in the transaction that starts its run. */
    claim?: SendUserMessageInput["claim"];
    /** The target is the owner's own chat, checked again as the delivery commits. */
    ownerChat?: boolean;
  },
) {
  const owner = { botId: target.bot.id, spaceId: target.bot.spaceId, userId: target.bot.userId };
  const send = async (threadId: string, memberUserId?: string | null) => {
    const routines = input.routines.filter(
      (routine) =>
        routine.memberUserId == null ||
        (routine.memberUserId === memberUserId && memberUserId === owner.userId),
    );
    if (input.routines.length && !routines.length) return null;
    const groups = routines.length ? groupByRoutineModel(routines) : [[]];
    // Chat includes every match for a selected model, but each distinct model starts a run.
    if (input.source === "messaging") groups.splice(INBOUND_ROUTINE_MAX);
    const turns = groups.map(
      (group): Pick<SendUserMessageInput, "blocks" | "prompt" | "modelPin"> => {
        const first = group[0];
        const prompt = first
          ? [
              ...group.map(inboundRoutineBlock),
              "",
              input.source === "github"
                ? "Inbound GitHub event metadata:"
                : input.source === "messaging"
                  ? "Inbound messaging event:"
                  : input.source === "email"
                    ? "Inbound email:"
                    : input.source === "app_trigger"
                      ? "Inbound app event:"
                      : "Inbound webhook payload:",
              input.prompt,
            ].join("\n")
          : input.prompt;
        return {
          blocks: [
            { kind: "delivery" },
            { kind: "text", text: prompt },
            ...(input.attachmentBlocks ?? []),
          ],
          prompt,
          ...(first?.modelProvider && first.modelId
            ? {
                modelPin: {
                  modelProvider: first.modelProvider,
                  modelId: first.modelId,
                  thinkingLevel: first.thinkingLevel ?? null,
                },
              }
            : {}),
        };
      },
    );
    const clientNonce = input.idempotencyKey
      ? inboundDeliveryClientNonce(input.source, target.bot.id, input.idempotencyKey)
      : undefined;
    const privateOnly = routines.some((routine) => routine.memberUserId != null);
    const claim: SendUserMessageInput["claim"] =
      input.ownerChat || privateOnly
        ? async (tx, sent) => {
            const matches = input.ownerChat ? isOwnerChat : isLinkedChat;
            if (!(await matches(tx, { ...owner, threadId, privateOnly })))
              throw new OwnerChatMovedError();
            return input.claim ? input.claim(tx, sent) : true;
          }
        : input.claim;
    return deps.events.sendUserMessage({
      ...owner,
      threadId,
      trigger: "webhook",
      clientNonce,
      ...turns[0]!,
      ...(turns.length > 1 ? { additionalDeliveries: turns.slice(1) } : {}),
      ...(input.allowParallelRun ? { allowParallelRun: true } : {}),
      ...(claim ? { claim } : {}),
    });
  };
  // A retry after a mode switch reaches the owner's other chat, where its nonce is new.
  if (input.idempotencyKey && deps.prisma) {
    const landed = await deps.prisma.message.findFirst({
      where: {
        clientNonce: inboundDeliveryClientNonce(input.source, owner.botId, input.idempotencyKey),
        NOT: { threadId: target.threadId },
        thread: {
          OR: [{ botId: owner.botId }, { memberBotId: owner.botId, memberUserId: owner.userId }],
        },
      },
      select: { id: true },
    });
    if (landed) return { ok: true as const, ignored: true as const };
  }
  // A mode switch committed after the target was read moves the owner's chat: deliver once more
  // to where it is now, and fail if it moved again so the sender retries.
  const sent = await send(target.threadId, target.memberUserId).catch(async (error: unknown) => {
    const movedError = error instanceof OwnerChatMovedError || error instanceof ChatMovedError;
    if (!movedError || !deps.prisma) throw error;
    // Files were stored for the old chat's audience, so they never follow it to another chat.
    if (input.attachmentBlocks?.length) throw error;
    const moved = await linkedChatThread(deps.prisma, owner);
    if (!moved || moved.id === target.threadId) throw error;
    return send(moved.id, moved.memberUserId);
  });

  if (!sent) return { ok: true as const, ignored: true as const };
  if (sent.runId) {
    // A retry can be scheduled between replay lookup and enqueue.
    await Promise.all(
      [sent.runId, ...(sent.additionalRunIds ?? [])].map((id) =>
        wakeRun(deps.jobs, id, { keepExisting: true }),
      ),
    );
  }

  return { ok: true as const, messageId: sent.messageId, runId: sent.runId, seq: sent.seq };
}
