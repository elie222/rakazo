import type { AppTriggerService } from "@rakazo/adapters";
import { storedRoutinesStartedBy } from "@rakazo/adapters";
import type { Actor } from "@rakazo/contracts";
import { INBOUND_ROUTINE_MAX } from "@rakazo/core";
import { hasValidBearerToken } from "@rakazo/core/node/secrets-guard";
import type { Hono } from "hono";
import { formatWebhookPrompt } from "../messaging/inbound-delivery.prompt.js";
import { mountAppTriggerWebhookRoutes } from "../triggers/trigger-webhook.js";
import { mountGithubWebhookRoute } from "./github-webhook.js";
import type { WebhookDeps, WebhookSecretCache } from "./webhook-inbound.js";
import {
  handleBotWebhookDelivery,
  parseWebhookPayload,
  WEBHOOK_MAX_BODY_BYTES,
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
  GITHUB_WEBHOOK_MAX_BODY_BYTES,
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

    return handleBotWebhookDelivery(c, deps, secretCache, {
      maxBodyBytes: WEBHOOK_MAX_BODY_BYTES,
      routineKind: "webhook",
      hasCredentials: () => /^Bearer .+/i.test(authorization ?? "") || hasWebhookSignature(signed),
      verify: (expected, bytes) => {
        const hasKey = hasValidBearerToken(authorization, expected);
        if (!hasKey && !hasValidWebhookSignature(signed, expected, bytes)) return null;
        return { hasKey };
      },
      prepare: (bytes, candidates, { hasKey }) => {
        const raw = new TextDecoder().decode(bytes);
        const contentType = c.req.header("content-type");
        const payload = parseWebhookPayload(raw, contentType);
        // Narrowed before the cap, so routines this delivery does not start never crowd out one it does.
        const webhookRoutines = storedRoutinesStartedBy(
          candidates,
          "webhook",
          webhookRoutineEvent(raw, contentType, payload),
          INBOUND_ROUTINE_MAX,
        );
        if (webhookRoutines.length === 0) return null;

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

        return {
          prompt: formatWebhookPrompt(payload),
          routines: webhookRoutines,
          source: "webhook",
          idempotencyKey,
          ownerChat: true,
        };
      },
    });
  });

  mountGithubWebhookRoute(app, deps, secretCache);
}
