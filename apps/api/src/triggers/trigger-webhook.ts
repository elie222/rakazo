import {
  AppTriggerService,
  configuredAppTriggerRegistry,
  formatAppTriggerPrompt,
  linkedChatThread,
} from "@rakazo/adapters";
import { RoutineSubscriptionsSchema } from "@rakazo/contracts";
import { routinesMatchingAppTrigger } from "@rakazo/core";
import type { PrismaClient } from "@rakazo/db";
import { accountDeactivated, SpaceDeletionInProgressError, spacePaused } from "@rakazo/db";
import type { Hono } from "hono";
import { readBoundedBody } from "../http/http-body.js";
import type { WebhookDeps } from "../webhooks/webhook-inbound.js";
import { deliverWebhookEvent, WEBHOOK_MAX_BODY_BYTES } from "../webhooks/webhook-inbound.js";

type AppTriggerWebhookDeps = Pick<WebhookDeps, "prisma" | "events" | "jobs"> & {
  appTriggers: AppTriggerService;
};

export function createAppTriggerService(
  prisma: PrismaClient,
  env: { encryptionKey: string; webOrigin: string },
): AppTriggerService {
  const apiOrigin = process.env.API_ORIGIN?.trim() || env.webOrigin;
  const registry = configuredAppTriggerRegistry({ ...process.env, API_ORIGIN: apiOrigin });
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
}
