import type { JobPublisher, SecretStore } from "@rakazo/adapter-kit";
import { SecretStoreUnavailableError } from "@rakazo/adapter-kit";
import type { InboundSource, RoutineEventJudge } from "@rakazo/adapters";
import {
  inboundDeliveryClientNonce,
  inboundRoutineModelPin,
  isLinkedChat,
  isOwnerChat,
  isPermanentDecryptFailure,
  linkedChatThread,
  OwnerChatMovedError,
  ownerChatThreadId,
  wakeRun,
} from "@rakazo/adapters";
import type { MessageBlock, RoutineEmailSenders } from "@rakazo/contracts";
import type { RoutineEvent } from "@rakazo/core";
import { inboundRoutineBlock, jsonEventField } from "@rakazo/core";
import type { Prisma, PrismaClient, SendUserMessageInput, ThreadEvents } from "@rakazo/db";
import {
  accountDeactivated,
  ChatMovedError,
  isPrivateBot,
  SpaceDeletionInProgressError,
} from "@rakazo/db";
import type { Context } from "hono";

export const WEBHOOK_MAX_BODY_BYTES = 64 * 1024;
export const WEBHOOK_SECRET_KIND = "webhook";

type WebhookEvents = Partial<Pick<ThreadEvents, "publishSpaceChange">> & {
  sendUserMessage(input: {
    spaceId: string;
    threadId: string;
    botId: string;
    userId: string;
    blocks: MessageBlock[];
    prompt: string;
    trigger: "webhook";
    clientNonce?: string;
    allowParallelRun?: boolean;
    modelPin?: {
      modelProvider: string;
      modelId: string;
      thinkingLevel: string | null;
    };
  }): Promise<{ messageId: string; runId: string | null; seq: number }>;
};

export type WebhookDeps = {
  prisma: PrismaClient;
  secrets: SecretStore;
  events: WebhookEvents;
  jobs: Pick<JobPublisher, "enqueue">;
  eventJudge?: RoutineEventJudge;
  /** Has shutdown wait for work a handler leaves for after its answer. */
  trackWork?: (work: Promise<unknown>) => void;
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

/** A delivery's fields as they mean, a form's decoded, for a check of what the event is. */
export function readableWebhookPayload(
  raw: string,
  contentType: string | undefined,
  payload: Record<string, unknown>,
): Record<string, unknown> {
  const form = formBody(raw, contentType);
  if (!form) return payload;
  return Object.fromEntries(
    [...new Set(form.keys())].map((key) => {
      const values = form.getAll(key);
      return [key, values.length > 1 ? values : values[0]];
    }),
  );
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

export function inboundOwner({ bot }: Pick<InboundTarget, "bot">) {
  return { botId: bot.id, spaceId: bot.spaceId, userId: bot.userId };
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
    /** Said to the run between its routines and the event. */
    note?: string;
    idempotencyKey?: string;
    /** Messaging wakes share the live chat thread; keep a separate webhook run. */
    allowParallelRun?: boolean;
    /** Claims what the wake answers in the transaction that starts its run. */
    claim?: SendUserMessageInput["claim"];
    /** The target is the owner's own chat, checked again as the delivery commits. */
    ownerChat?: boolean;
  },
) {
  const owner = inboundOwner(target);
  const send = async (threadId: string, memberUserId?: string | null) => {
    const routines = input.routines.filter(
      (routine) =>
        routine.memberUserId == null ||
        (routine.memberUserId === memberUserId && memberUserId === owner.userId),
    );
    if (input.routines.length && !routines.length) return null;
    const promptText =
      routines.length > 0
        ? [
            ...routines.map(inboundRoutineBlock),
            "",
            ...(input.note ? [input.note, ""] : []),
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

    const clientNonce = input.idempotencyKey
      ? inboundDeliveryClientNonce(input.source, target.bot.id, input.idempotencyKey)
      : undefined;
    const pin = inboundRoutineModelPin(routines);

    const message: Omit<Parameters<WebhookEvents["sendUserMessage"]>[0], "threadId"> = {
      spaceId: target.bot.spaceId,
      botId: target.bot.id,
      userId: target.bot.userId,
      blocks: [
        { kind: "delivery" },
        { kind: "text", text: promptText },
        ...(input.attachmentBlocks ?? []),
      ],
      prompt: promptText,
      trigger: "webhook",
      clientNonce,
      ...(input.allowParallelRun ? { allowParallelRun: true } : {}),
      ...(pin.modelProvider && pin.modelId
        ? {
            modelPin: {
              modelProvider: pin.modelProvider,
              modelId: pin.modelId,
              thinkingLevel: pin.thinkingLevel ?? null,
            },
          }
        : {}),
    };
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
    return deps.events.sendUserMessage({ ...message, threadId, ...(claim ? { claim } : {}) });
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
    await wakeRun(deps.jobs, sent.runId);
  }

  return { ok: true as const, messageId: sent.messageId, runId: sent.runId, seq: sent.seq };
}
