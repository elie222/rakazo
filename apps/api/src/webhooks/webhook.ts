import { SecretStoreUnavailableError } from "@rakazo/adapter-kit";
import { storedRoutinesStartedBy } from "@rakazo/adapters";
import { INBOUND_ROUTINE_MAX } from "@rakazo/core";
import { hasValidBearerToken } from "@rakazo/core/node/secrets-guard";
import { spacePaused } from "@rakazo/db";
import type { Context, Hono } from "hono";
import { readBoundedBytes } from "../http/http-body.js";
import { throttleKey, windowCounter } from "../http/window-counter.js";
import { formatWebhookPrompt } from "../messaging/inbound-delivery.prompt.js";
import { mountGithubWebhookRoute } from "./github-webhook.js";
import type { WebhookDeps, WebhookSecretCache } from "./webhook-inbound.js";
import {
  deliverWebhookEvent,
  inboundRoutineOwnerWhere,
  loadWebhookTarget,
  parseWebhookPayload,
  WEBHOOK_MAX_BODY_BYTES,
  webhookDeliveryResponse,
  webhookRoutineEvent,
} from "./webhook-inbound.js";
import { hasValidWebhookSignature } from "./webhook-signature.js";

export {
  formatUntrustedDeliveryPayload,
  formatWebhookPrompt,
} from "../messaging/inbound-delivery.prompt.js";
export {
  formatGithubEventPrompt,
  githubEventName,
  hasValidGithubSignature,
} from "./github-webhook.js";
export {
  WEBHOOK_MAX_BODY_BYTES,
  WEBHOOK_SECRET_KIND,
  type WebhookDeps,
  type WebhookEvents,
  type WebhookTarget,
} from "./webhook-inbound.js";

const MINUTE_MS = 60_000;
/**
 * A sender's own retries and bursts are normal; a loop pointed at the decrypt path is not. The
 * per-bot secret cache already bounds one bot's decrypt, so this bounds the requests themselves.
 */
const WEBHOOK_REQUESTS_PER_ADDRESS_PER_MINUTE = 600;

export function mountWebhookHttpRoutes(
  app: Hono,
  deps: WebhookDeps,
  clientIp: (c: Context) => string | undefined,
) {
  const secretCache: WebhookSecretCache = new Map();
  const requests = windowCounter(MINUTE_MS);
  const throttled = (c: Context) =>
    requests(throttleKey(clientIp(c))) > WEBHOOK_REQUESTS_PER_ADDRESS_PER_MINUTE;

  app.post("/api/v1/bots/:botId/webhook", async (c) => {
    const unauthorized = () => c.json({ error: "Unauthorized" }, 401);
    // Counted before the body is read, so an unauthenticated caller cannot force work per request.
    if (throttled(c)) return c.json({ error: "Too many requests" }, 429, { "retry-after": "60" });

    // Reject oversized bodies before target lookup so size limits do not reveal active bots.
    const bytes = await readBoundedBytes(c.req.raw, WEBHOOK_MAX_BODY_BYTES, undefined, {
      preallocateFromContentLength: false,
    });
    if (bytes === null) {
      return c.json({ error: "Payload too large" }, 413);
    }

    let target: Awaited<ReturnType<typeof loadWebhookTarget>>;
    try {
      target = await loadWebhookTarget(deps, secretCache, c.req.param("botId"));
    } catch (error) {
      if (error instanceof SecretStoreUnavailableError) {
        return c.json({ error: "Service unavailable" }, 503);
      }
      throw error;
    }

    // Same 401 for missing bot, missing secret, and a bad key or signature so bot ids are not enumerable.
    if (!target) return unauthorized();
    // A sender that cannot set a header signs the delivery with the key instead of sending it.
    const signed =
      c.req.header("webhook-signature") !== undefined
        ? {
            id: c.req.header("webhook-id"),
            timestamp: c.req.header("webhook-timestamp"),
            signature: c.req.header("webhook-signature"),
          }
        : {
            id: c.req.header("svix-id"),
            timestamp: c.req.header("svix-timestamp"),
            signature: c.req.header("svix-signature"),
          };
    const hasKey = hasValidBearerToken(c.req.header("authorization"), target.expected);
    if (!hasKey && !hasValidWebhookSignature(signed, target.expected, bytes)) {
      return unauthorized();
    }
    // A paused Space drops deliveries: accepted, so the sender does not retry them later.
    if (await spacePaused(deps.prisma, target.bot.spaceId)) {
      return c.json({ ok: true, ignored: true });
    }
    const raw = new TextDecoder().decode(bytes);

    const candidates = await deps.prisma.routine.findMany({
      where: {
        botId: target.bot.id,
        spaceId: target.bot.spaceId,
        // The delivery runs as the bot's creator, so only their own routines may ride on it.
        ...inboundRoutineOwnerWhere(target.bot.userId, target.threadId),
        active: true,
        webhookEnabled: true,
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
    if (candidates.length === 0) {
      return c.json({ ok: true, ignored: true });
    }

    const contentType = c.req.header("content-type");
    const payload = parseWebhookPayload(raw, contentType);
    // Narrowed before the cap, so routines this delivery does not start never crowd out one it does.
    const webhookRoutines = storedRoutinesStartedBy(
      candidates,
      "webhook",
      webhookRoutineEvent(raw, contentType, payload),
      INBOUND_ROUTINE_MAX,
    );
    if (webhookRoutines.length === 0) {
      return c.json({ ok: true, ignored: true });
    }
    const eventPrompt = formatWebhookPrompt(payload);

    // A payload id often names the resource, not the delivery, so only byte-identical retries collapse.
    // A signed delivery is deduplicated on the id its signature covers, never on a header a replay could change.
    const idempotencyKey =
      (hasKey ? undefined : signed.id) ||
      c.req.header("idempotency-key")?.trim() ||
      c.req.header("x-idempotency-key")?.trim() ||
      c.req.header("webhook-id")?.trim() ||
      c.req.header("svix-id")?.trim() ||
      (typeof payload.id === "string" || typeof payload.event_id === "string" ? raw : "") ||
      undefined;

    return webhookDeliveryResponse(
      c,
      deliverWebhookEvent(deps, target, {
        prompt: eventPrompt,
        routines: webhookRoutines,
        source: "webhook",
        idempotencyKey,
        ownerChat: true,
      }),
    );
  });

  mountGithubWebhookRoute(app, deps, secretCache, throttled);
}
