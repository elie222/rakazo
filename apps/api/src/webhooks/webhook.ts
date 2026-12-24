import { SecretStoreUnavailableError } from "@rakazo/adapter-kit";
import type { AppTriggerService } from "@rakazo/adapters";
import {
  routinesFittingEvent,
  splitDescribedRoutines,
  storedRoutinesStartedBy,
} from "@rakazo/adapters";
import type { Actor } from "@rakazo/contracts";
import { INBOUND_ROUTINE_MAX } from "@rakazo/core";
import { hasValidBearerToken } from "@rakazo/core/node/secrets-guard";
import { spacePaused } from "@rakazo/db";
import { bestEffort } from "@rakazo/logging";
import type { Hono } from "hono";
import { readBoundedBytes } from "../http/http-body.js";
import { formatWebhookPrompt } from "../messaging/inbound-delivery.prompt.js";
import { mountAppTriggerWebhookRoutes } from "../triggers/trigger-webhook.js";
import { mountGithubWebhookRoute } from "./github-webhook.js";
import type { WebhookDeps, WebhookSecretCache } from "./webhook-inbound.js";
import {
  deliverWebhookEvent,
  findInboundRoutines,
  inboundOwner,
  loadWebhookTarget,
  parseWebhookPayload,
  readableWebhookPayload,
  WEBHOOK_MAX_BODY_BYTES,
  webhookDeliveryResponse,
  webhookRoutineEvent,
} from "./webhook-inbound.js";
import { hasValidWebhookSignature, hasWebhookSignature } from "./webhook-signature.js";

export {
  formatUntrustedDeliveryPayload,
  formatWebhookPrompt,
} from "../messaging/inbound-delivery.prompt.js";
export { createAppTriggerService } from "../triggers/trigger-webhook.js";
export {
  formatGithubEventPrompt,
  hasValidGithubSignature,
} from "./github-webhook.js";
export {
  WEBHOOK_MAX_BODY_BYTES,
  WEBHOOK_SECRET_KIND,
  type WebhookDeps,
} from "./webhook-inbound.js";

export function mountWebhookHttpRoutes(
  app: Hono,
  deps: WebhookDeps & { appTriggers?: AppTriggerService },
  authenticate?: (request: Request) => Promise<Actor | null>,
) {
  const secretCache: WebhookSecretCache = new Map();
  if (deps.appTriggers) {
    mountAppTriggerWebhookRoutes(app, { ...deps, appTriggers: deps.appTriggers, authenticate });
  }

  app.post("/api/v1/bots/:botId/webhook", async (c) => {
    const unauthorized = () => c.json({ error: "Unauthorized" }, 401);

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
    const authorization = c.req.header("authorization");
    if (!/^Bearer .+/i.test(authorization ?? "") && !hasWebhookSignature(signed))
      return unauthorized();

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
    const hasKey = hasValidBearerToken(authorization, target.expected);
    if (!hasKey && !hasValidWebhookSignature(signed, target.expected, bytes)) {
      return unauthorized();
    }
    // A paused Space drops deliveries: accepted, so the sender does not retry them later.
    if (await spacePaused(deps.prisma, target.bot.spaceId)) {
      return c.json({ ok: true, ignored: true });
    }
    const raw = new TextDecoder().decode(bytes);

    const candidates = await findInboundRoutines(deps.prisma, target, { webhookEnabled: true });
    if (candidates.length === 0) {
      return c.json({ ok: true, ignored: true });
    }

    const contentType = c.req.header("content-type");
    const payload = parseWebhookPayload(raw, contentType);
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

    // Narrowed before the cap, so routines this delivery does not start never crowd out one it does.
    const matched = storedRoutinesStartedBy(
      candidates,
      "webhook",
      webhookRoutineEvent(raw, contentType, payload),
    );
    if (matched.length === 0) {
      return c.json({ ok: true, ignored: true });
    }
    const { plain, described } = splitDescribedRoutines(matched, "webhook");
    const delivery = {
      prompt: formatWebhookPrompt(payload),
      source: "webhook" as const,
      ownerChat: true,
    };
    const startFitting = async () => {
      const fitting = await routinesFittingEvent(
        deps,
        inboundOwner(target),
        described,
        {
          source: "webhook",
          key: idempotencyKey,
          payload: readableWebhookPayload(raw, contentType, payload),
        },
        INBOUND_ROUTINE_MAX,
      );
      return fitting.routines.length
        ? deliverWebhookEvent(deps, target, { ...delivery, ...fitting })
        : { ok: true as const, ignored: true as const };
    };
    if (!plain.length) return webhookDeliveryResponse(c, startFitting());

    const response = await webhookDeliveryResponse(
      c,
      deliverWebhookEvent(deps, target, {
        ...delivery,
        routines: plain.slice(0, INBOUND_ROUTINE_MAX),
        idempotencyKey,
      }),
    );
    // Routines without a description already started: a sender kept waiting for the others' check
    // could send the event again and start them twice.
    if (response.ok && described.length) {
      const work = bestEffort("start described routines", startFitting());
      deps.trackWork?.(work);
    }
    return response;
  });

  mountGithubWebhookRoute(app, deps, secretCache);
}
