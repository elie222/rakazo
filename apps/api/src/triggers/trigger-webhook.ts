import type { AppTriggerRuntimeEnv } from "@rakazo/adapters";
import {
  AppTriggerService,
  configuredAppTriggerRegistry,
  formatAppTriggerPrompt,
  linkedChatThread,
} from "@rakazo/adapters";
import type { Actor } from "@rakazo/contracts";
import { RoutineSubscriptionsSchema } from "@rakazo/contracts";
import { ClientError, routinesMatchingAppTrigger } from "@rakazo/core";
import type { PrismaClient } from "@rakazo/db";
import {
  accountDeactivated,
  runAsTenant,
  SpaceDeletionInProgressError,
  spacePaused,
} from "@rakazo/db";
import type { Hono } from "hono";
import { z } from "zod";
import { clientErrorStatus } from "../client-error-status.js";
import { readBoundedBody } from "../http/http-body.js";
import type { WebhookDeps } from "../webhooks/webhook-inbound.js";
import { deliverWebhookEvent, WEBHOOK_MAX_BODY_BYTES } from "../webhooks/webhook-inbound.js";

type AppTriggerWebhookDeps = Pick<WebhookDeps, "prisma" | "events" | "jobs"> & {
  appTriggers: AppTriggerService;
  authenticate?: (request: Request) => Promise<Actor | null>;
};

const OAuthCompleteBodySchema = z.object({
  state: z.string().trim().min(1).max(512),
  code: z.string().trim().min(1).max(8192),
  installationId: z.string().trim().min(1).max(64).optional(),
});

export function createAppTriggerService(
  prisma: PrismaClient,
  env: AppTriggerRuntimeEnv & { webOrigin: string },
): AppTriggerService {
  const apiOrigin = process.env.API_URL?.trim() || env.webOrigin;
  const registry = configuredAppTriggerRegistry(
    {
      ...process.env,
      API_URL: apiOrigin,
    },
    env,
  );
  return new AppTriggerService(prisma, registry, {
    encryptionKey: env.encryptionKey,
    apiOrigin,
  });
}

export function mountAppTriggerWebhookRoutes(app: Hono, deps: AppTriggerWebhookDeps) {
  app.post("/api/v1/triggers/webhook/:provider", async (c) => {
    const provider = c.req.param("provider")?.trim();
    if (!provider) return c.json({ error: "Not found" }, 404);
    const body = await readBoundedBody(c.req.raw, WEBHOOK_MAX_BODY_BYTES);
    if (body === null) return c.json({ error: "Payload too large" }, 413);

    try {
      const outcome = await deps.appTriggers.handleWebhook(
        provider,
        body,
        c.req.raw.headers,
        async (event) => {
          if (await accountDeactivated(deps.prisma, event.userId)) return;
          if (await spacePaused(deps.prisma, event.spaceId)) return;

          const rows = await deps.prisma.routine.findMany({
            where: {
              spaceId: event.spaceId,
              userId: event.userId,
              active: true,
              bot: { userId: event.userId, archivedAt: null },
              subscriptions: { array_contains: [{ kind: "app" }] },
            },
            orderBy: [{ createdAt: "desc" }, { id: "desc" }],
            select: {
              id: true,
              botId: true,
              memberUserId: true,
              name: true,
              prompt: true,
              subscriptions: true,
              modelProvider: true,
              modelId: true,
              thinkingLevel: true,
            },
          });
          if (rows.length === 0) return;

          const byBot = new Map<string, typeof rows>();
          for (const row of rows) {
            const list = byBot.get(row.botId) ?? [];
            list.push(row);
            byBot.set(row.botId, list);
          }

          const prompt = formatAppTriggerPrompt(event);
          const routineEvent = {
            text: event.summaryText,
            field: (name: string) => event.fields[name],
          };

          for (const [botId, botRoutines] of byBot) {
            const parsed = botRoutines.flatMap((row) => {
              const subs = RoutineSubscriptionsSchema.safeParse(row.subscriptions);
              return subs.success ? [{ ...row, subscriptions: subs.data }] : [];
            });
            const matched = routinesMatchingAppTrigger(
              parsed,
              {
                provider: event.provider,
                app: event.app,
                event: event.event,
                accountId: event.accountId,
                ...(event.configHash !== undefined ? { configHash: event.configHash } : {}),
              },
              routineEvent,
            );
            if (matched.length === 0) continue;

            const owner = { botId, spaceId: event.spaceId, userId: event.userId };
            const chat = await linkedChatThread(deps.prisma, owner);
            if (!chat) continue;

            await deliverWebhookEvent(
              deps,
              {
                bot: { id: botId, spaceId: event.spaceId, userId: event.userId },
                threadId: chat.id,
                memberUserId: chat.memberUserId,
              },
              {
                prompt,
                routines: matched,
                source: "app_trigger",
                idempotencyKey: event.idempotencyKey,
                ownerChat: true,
              },
            );
          }
        },
      );

      if (outcome === "not_found") return c.json({ error: "Not found" }, 404);
      if (outcome === "unauthorized") return c.json({ error: "Unauthorized" }, 401);
      return c.json({ ok: true });
    } catch (error) {
      if (error instanceof SpaceDeletionInProgressError) {
        return c.json({ error: "Space deletion in progress" }, 409);
      }
      throw error;
    }
  });

  const { authenticate } = deps;
  if (!authenticate) return;

  app.get("/api/v1/triggers/providers", async (c) => {
    const actor = await authenticate(c.req.raw);
    if (!actor) return c.json({ error: "Unauthorized" }, 401);
    return c.json({ providers: deps.appTriggers.listProviders() });
  });

  app.get("/api/v1/triggers/types", async (c) => {
    const actor = await authenticate(c.req.raw);
    if (!actor) return c.json({ error: "Unauthorized" }, 401);
    const provider = c.req.query("provider")?.trim() || undefined;
    const appSlug = c.req.query("app")?.trim().toLowerCase() || undefined;
    const event = c.req.query("event")?.trim() || undefined;
    const triggers = await deps.appTriggers.discoverTriggers(actor, {
      provider,
      app: appSlug,
      event,
    });
    return c.json({ triggers });
  });

  app.get("/api/v1/triggers/accounts", async (c) => {
    const actor = await authenticate(c.req.raw);
    if (!actor) return c.json({ error: "Unauthorized" }, 401);
    const accounts = await runAsTenant(actor, () => deps.appTriggers.listAccounts(actor));
    return c.json({ accounts });
  });

  app.post("/api/v1/triggers/oauth/:provider/begin", async (c) => {
    c.header("Cache-Control", "no-store");
    const actor = await authenticate(c.req.raw);
    if (!actor) return c.json({ error: "Unauthorized" }, 401);
    const provider = c.req.param("provider")?.trim();
    if (!provider) return c.json({ error: "Not found" }, 404);
    try {
      const result = await runAsTenant(actor, () =>
        deps.appTriggers.beginOAuth(actor, {
          provider,
          redirectUri: deps.appTriggers.oauthCallbackUrl(provider),
        }),
      );
      return c.json(result);
    } catch (error) {
      if (error instanceof ClientError) {
        return c.json({ error: error.message }, clientErrorStatus(error.kind));
      }
      throw error;
    }
  });

  app.get("/api/v1/triggers/oauth/:provider/callback", async (c) => {
    c.header("Cache-Control", "no-store");
    c.header("Referrer-Policy", "no-referrer");
    const actor = await authenticate(c.req.raw);
    if (!actor) {
      return c.text("Sign in to Rakazo in this browser, then connect the account again.", 401);
    }
    const provider = c.req.param("provider")?.trim();
    const { state, code, installation_id: installationId, error } = c.req.query();
    if (
      !provider ||
      !state ||
      state.length > 512 ||
      (code && code.length > 8192) ||
      (installationId && installationId.length > 64)
    ) {
      return c.text("Invalid trigger authorization.", 400);
    }
    if (error || !code) return c.redirect("/app?triggerError=denied", 303);
    try {
      await deps.appTriggers.completeOAuthFromBrowser(actor.userId, {
        provider,
        state,
        code,
        redirectUri: deps.appTriggers.oauthCallbackUrl(provider),
        ...(installationId ? { installationId } : {}),
      });
      return c.html(
        `<!doctype html><html><body><script>if(window.opener){window.opener.postMessage({type:"rakazo:app-trigger-connected"},window.location.origin);window.close();}else{window.location.replace("/app?triggerConnected=1");}</script></body></html>`,
      );
    } catch (cause) {
      if (cause instanceof ClientError) {
        return c.text(cause.message, clientErrorStatus(cause.kind));
      }
      throw cause;
    }
  });

  app.post("/api/v1/triggers/oauth/:provider/complete", async (c) => {
    c.header("Cache-Control", "no-store");
    const actor = await authenticate(c.req.raw);
    if (!actor) return c.json({ error: "Unauthorized" }, 401);
    const provider = c.req.param("provider")?.trim();
    if (!provider) return c.json({ error: "Not found" }, 404);
    const raw = await readBoundedBody(c.req.raw, 16 * 1024);
    if (raw === null) return c.json({ error: "Payload too large" }, 413);
    let parsedJson: unknown;
    try {
      parsedJson = JSON.parse(raw);
    } catch {
      return c.json({ error: "Invalid JSON body" }, 400);
    }
    const parsed = OAuthCompleteBodySchema.safeParse(parsedJson);
    if (!parsed.success) return c.json({ error: "Invalid authorization payload" }, 400);
    try {
      const account = await runAsTenant(actor, () =>
        deps.appTriggers.completeOAuth(actor, {
          provider,
          state: parsed.data.state,
          code: parsed.data.code,
          redirectUri: deps.appTriggers.oauthCallbackUrl(provider),
          ...(parsed.data.installationId ? { installationId: parsed.data.installationId } : {}),
        }),
      );
      return c.json({ account });
    } catch (cause) {
      if (cause instanceof ClientError) {
        return c.json({ error: cause.message }, clientErrorStatus(cause.kind));
      }
      throw cause;
    }
  });

  app.delete("/api/v1/triggers/accounts/:accountId", async (c) => {
    const actor = await authenticate(c.req.raw);
    if (!actor) return c.json({ error: "Unauthorized" }, 401);
    const accountId = c.req.param("accountId")?.trim();
    if (!accountId) return c.json({ error: "Not found" }, 404);
    try {
      await runAsTenant(actor, () => deps.appTriggers.disconnectAccount(actor, accountId));
      return c.json({ ok: true });
    } catch (cause) {
      if (cause instanceof ClientError) {
        return c.json({ error: cause.message }, clientErrorStatus(cause.kind));
      }
      throw cause;
    }
  });
}
