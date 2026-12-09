import { randomUUID } from "node:crypto";
import type { BackgroundJob } from "@rakazo/adapter-kit";
import type { PrismaClient } from "@rakazo/db";
import {
  appendEvent,
  asSystem,
  createDb,
  provisionMessagingIdentity,
  runAsSystem,
} from "@rakazo/db";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { McpEventClient, webhookSigningKey } from "../../mcp/events/event-client.js";
import { McpOAuthBroker } from "../../mcp/mcp-oauth.js";
import { acceptMcpEventDelivery } from "../../routines/routine-mcp-delivery.js";
import { PUSHED_RUN_GAP_MS } from "../../routines/routine-mcp-watch.js";
import { EncryptedSecretStore } from "../../secrets/secrets.js";
import { createRunExecutor } from "../executor/executor.js";

const url = process.env.DATABASE_URL;
const describePostgres = process.env.VERIFY_DATABASE === "1" && url ? describe : describe.skip;
const ORIGIN = "https://hooks.example.test";
const name = "message.received";

describePostgres("MCP event webhook delivery (PostgreSQL)", () => {
  let db: ReturnType<typeof createDb>;
  let system: PrismaClient;
  let identity: { userId: string; spaceId: string; botId: string; threadId: string };
  const address = `routine-webhook-${randomUUID()}@rakazo.test`;
  beforeAll(async () => {
    db = createDb(url!);
    system = asSystem(db.prisma);
    const provisioned = await runAsSystem("mcp webhook fixture", () =>
      provisionMessagingIdentity(db.prisma, { provider: "email", address }),
    );
    const { userId, spaceId, botId, threadId } = provisioned;
    identity = { userId, spaceId, botId, threadId };
  });
  afterAll(async () => {
    if (identity) {
      await system.messagingIdentity.deleteMany({ where: { address } });
      await system.organization.deleteMany({ where: { id: identity.spaceId } });
      await system.user.deleteMany({ where: { id: identity.userId } });
    }
    if (db) {
      await db.prisma.$disconnect();
      await db.pool.end();
    }
  });

  it("subscribes, runs once per pushed event, renews, and unsubscribes when the routine goes", async () => {
    const { spaceId, userId } = identity;
    const server = await system.mcpServer.create({
      data: {
        spaceId,
        userId,
        name: "Mail events",
        slug: `mail-events-${randomUUID()}`,
        endpoint: "https://mail.example.test/mcp",
        transport: "streamable_http",
        allBots: true,
      },
    });
    const args = { inbox: "team@example.test" };
    const watch = { kind: "mcp", mcpEvent: { serverId: server.id, name, arguments: args } };
    const routine = await system.routine.create({
      data: {
        ...identity,
        name: "Mail triage",
        prompt: "Triage new mail",
        crons: [],
        active: true,
        watch,
      },
    });
    const calls: Array<{ method: string; params: Record<string, unknown> }> = [];
    const secretStore = new EncryptedSecretStore("test-only-encryption-key");
    const mcpEvents = new McpEventClient(
      system,
      secretStore,
      new McpOAuthBroker(system, secretStore),
      {
        resolveHostname: async () => [{ address: "203.0.113.10", family: 4 }],
        fetch: async (_url, init) => {
          const { method, params } = JSON.parse(Buffer.from(init?.body as ArrayBuffer).toString());
          const response = (result: unknown) => Response.json({ jsonrpc: "2.0", id: 1, result });
          if (method === "server/discover") {
            return response({
              capabilities: { extensions: { "io.modelcontextprotocol/events": {} } },
            });
          }
          if (method === "events/list") {
            return response({
              resultType: "complete",
              events: [{ name, inputSchema: { type: "object" }, delivery: ["poll", "webhook"] }],
            });
          }
          calls.push({ method, params });
          if (method === "events/subscribe") {
            return response({
              id: "remote-subscription",
              refreshBefore: new Date(Date.now() + 72 * 60 * 60_000).toISOString(),
            });
          }
          expect(method).toBe("events/unsubscribe");
          return response({});
        },
      },
      false,
      ORIGIN,
    );
    const jobs: BackgroundJob[] = [];
    const jobPublisher = {
      enqueue: async (job: BackgroundJob) => {
        jobs.push(job);
      },
      cancel: async () => undefined,
    };
    const executor = createRunExecutor({
      prisma: system,
      mcpEvents,
      jobs: jobPublisher,
      events: {
        append: (input: Parameters<typeof appendEvent>[1]) => appendEvent(system, input),
        notify: async () => undefined,
      },
    } as unknown as Parameters<typeof createRunExecutor>[0]);
    const wake = async (at: Date) => {
      await system.routine.update({ where: { id: routine.id }, data: { nextRunAt: at } });
      await executor.wakeRoutine(routine.id, at.toISOString());
    };

    // Activation subscribes in webhook mode, which the event prefers over polling.
    await wake(new Date(Date.now() - 1_000));
    expect(calls.map(({ method }) => method)).toEqual(["events/subscribe"]);
    const subscription = await system.mcpEventSubscription.findFirstOrThrow({
      where: { routineId: routine.id },
      include: { secret: true },
    });
    const secret = await secretStore.load(subscription.secret.ciphertext, subscription.secretId);
    expect(webhookSigningKey(secret)?.byteLength).toBe(32);
    expect(calls[0]?.params).toMatchObject({
      name,
      arguments: args,
      cursor: null,
      delivery: {
        mode: "webhook",
        url: `${ORIGIN}/api/v1/mcp-events/${subscription.id}`,
        secret,
      },
    });
    expect(subscription).toMatchObject({ remoteId: "remote-subscription" });
    const armed = await system.routine.findUniqueOrThrow({ where: { id: routine.id } });
    expect(armed.watchState).toMatchObject({ outcome: "baseline", delivery: "webhook" });
    // The next check is the renewal, hours away rather than a poll interval.
    expect(armed.nextRunAt!.getTime()).toBeGreaterThan(Date.now() + 60 * 60_000);
    expect(await system.run.count({ where: { routineId: routine.id } })).toBe(0);

    const deps = { prisma: system, jobs: jobPublisher, mcpEvents };
    const delivery = {
      eventId: "evt-1",
      name,
      timestamp: "2026-12-08T09:00:00Z",
      data: { subject: "Invoice overdue" },
    };
    await expect(acceptMcpEventDelivery(deps, subscription, delivery)).resolves.toBe("accepted");
    await expect(acceptMcpEventDelivery(deps, subscription, delivery)).resolves.toBe("duplicate");
    const woken = await system.routine.findUniqueOrThrow({ where: { id: routine.id } });
    expect(jobs.at(-1)).toMatchObject({
      name: "routine.wakeup",
      payload: { routineId: routine.id, scheduledFor: woken.nextRunAt!.toISOString() },
    });

    await executor.wakeRoutine(routine.id, woken.nextRunAt!.toISOString());
    const runs = await system.run.findMany({
      where: { routineId: routine.id },
      include: { task: true },
    });
    expect(runs).toHaveLength(1);
    expect(runs[0]?.task.prompt).toContain("Invoice overdue");
    expect(runs[0]?.task.prompt).toContain("untrusted data");
    expect(await system.mcpEventDelivery.count({ where: { routineId: routine.id } })).toBe(0);
    // Reading a delivery between renewals asks the server nothing.
    expect(calls).toHaveLength(1);
    // A redelivery after the run is remembered as seen.
    await expect(acceptMcpEventDelivery(deps, subscription, delivery)).resolves.toBe("duplicate");
    // An event right after a run waits out the gap, so a burst becomes one run.
    const ran = await system.routine.findUniqueOrThrow({ where: { id: routine.id } });
    const next = { ...delivery, eventId: "evt-2" };
    await expect(acceptMcpEventDelivery(deps, subscription, next)).resolves.toBe("accepted");
    const gapped = await system.routine.findUniqueOrThrow({ where: { id: routine.id } });
    expect(gapped.nextRunAt!.getTime()).toBeGreaterThanOrEqual(
      ran.lastRunAt!.getTime() + PUSHED_RUN_GAP_MS,
    );

    // At its end, the subscription is renewed with the same address and secret.
    await system.mcpEventSubscription.update({
      where: { id: subscription.id },
      data: { refreshBefore: new Date(Date.now() - 1_000) },
    });
    await wake(new Date(Date.now() - 1_000));
    expect(calls.map(({ method }) => method)).toEqual(["events/subscribe", "events/subscribe"]);
    expect(calls[1]?.params).toMatchObject({ delivery: calls[0]?.params.delivery });

    // A deleted routine's subscription is unsubscribed and removed with its secret.
    await system.routine.delete({ where: { id: routine.id } });
    await expect(acceptMcpEventDelivery(deps, subscription, delivery)).resolves.toBe("ignored");
    await expect(mcpEvents.releaseStale(new Date())).resolves.toBeGreaterThanOrEqual(1);
    expect(calls.at(-1)).toMatchObject({
      method: "events/unsubscribe",
      params: {
        name,
        arguments: args,
        delivery: { url: `${ORIGIN}/api/v1/mcp-events/${subscription.id}` },
        id: "remote-subscription",
      },
    });
    expect(await system.mcpEventSubscription.count({ where: { id: subscription.id } })).toBe(0);
    expect(await system.secret.count({ where: { id: subscription.secretId } })).toBe(0);
  });

  it("polls when subscribing fails, tries pushing again after the back-off, and keeps one subscription", async () => {
    const { spaceId, userId } = identity;
    const server = await system.mcpServer.create({
      data: {
        spaceId,
        userId,
        name: "Flaky events",
        slug: `flaky-events-${randomUUID()}`,
        endpoint: "https://flaky.example.test/mcp",
        transport: "streamable_http",
        allBots: true,
      },
    });
    const watch = { kind: "mcp", mcpEvent: { serverId: server.id, name, arguments: {} } };
    const routine = await system.routine.create({
      data: { ...identity, name: "Flaky", prompt: "Handle it", crons: [], active: true, watch },
    });
    let refuse = true;
    const methods: string[] = [];
    const secretStore = new EncryptedSecretStore("test-only-encryption-key");
    const mcpEvents = new McpEventClient(
      system,
      secretStore,
      new McpOAuthBroker(system, secretStore),
      {
        resolveHostname: async () => [{ address: "203.0.113.10", family: 4 }],
        fetch: async (_url, init) => {
          const { method, params } = JSON.parse(Buffer.from(init?.body as ArrayBuffer).toString());
          methods.push(method);
          const response = (result: unknown) => Response.json({ jsonrpc: "2.0", id: 1, result });
          if (method === "server/discover") {
            return response({
              capabilities: { extensions: { "io.modelcontextprotocol/events": {} } },
            });
          }
          if (method === "events/list") {
            return response({
              resultType: "complete",
              events: [{ name, inputSchema: { type: "object" }, delivery: ["poll", "webhook"] }],
            });
          }
          if (method === "events/subscribe") {
            if (refuse) {
              return Response.json({
                jsonrpc: "2.0",
                id: 1,
                error: { code: -32602, message: "Verification failed" },
              });
            }
            return response({ id: "remote-2", refreshBefore: Date.now() + 72 * 60 * 60_000 });
          }
          return response({
            resultType: "complete",
            cursor: `cursor-${methods.length}`,
            hasMore: false,
            events:
              params.cursor === null
                ? []
                : [{ eventId: "polled", name, timestamp: "2026-12-08T09:00:00Z", data: {} }],
          });
        },
      },
      false,
      ORIGIN,
    );
    const scope = { ...identity, id: routine.id };
    const event = { serverId: server.id, name, arguments: {} };
    const now = new Date();
    await expect(mcpEvents.watch(scope, event, undefined, now)).resolves.toMatchObject({
      mode: "poll",
    });
    expect(methods.filter((method) => method === "server/discover")).toHaveLength(1);
    const backedOff = await system.mcpEventSubscription.findUniqueOrThrow({
      where: { routineId: routine.id },
    });
    expect(backedOff.retryAt!.getTime()).toBe(now.getTime() + 60 * 60_000);
    // During the back-off the event is polled without trying to subscribe.
    methods.length = 0;
    refuse = false;
    await mcpEvents.watch(scope, event, undefined, new Date(now.getTime() + 30 * 60_000));
    expect(methods).not.toContain("events/subscribe");
    // After it, push is tried again and takes over, with the same subscription.
    const later = new Date(now.getTime() + 61 * 60_000);
    await expect(mcpEvents.watch(scope, event, undefined, later)).resolves.toMatchObject({
      mode: "webhook",
    });
    expect(
      await system.mcpEventSubscription.findUniqueOrThrow({ where: { routineId: routine.id } }),
    ).toMatchObject({ id: backedOff.id, retryAt: null, remoteId: "remote-2" });

    // Two first checks at once make one subscription; the other check retries.
    await system.mcpEventSubscription.deleteMany({ where: { routineId: routine.id } });
    const both = await Promise.allSettled([
      mcpEvents.watch(scope, event, undefined),
      mcpEvents.watch(scope, event, undefined),
    ]);
    expect(both.some(({ status }) => status === "fulfilled")).toBe(true);
    expect(await system.mcpEventSubscription.count({ where: { routineId: routine.id } })).toBe(1);
  });

  it("watches a remote MCP app connected as a capability install, as AgentMail is", async () => {
    const { spaceId, userId } = identity;
    const secretStore = new EncryptedSecretStore("test-only-encryption-key");
    const apiKey = `am_test_${randomUUID()}`;
    const stored = await secretStore.put(apiKey, {
      operationId: "test",
      traceId: "test",
      spaceId,
      userId,
      signal: new AbortController().signal,
    });
    await system.secret.create({
      data: { id: stored.id, userId, spaceId, kind: "connector", ciphertext: stored.ciphertext },
    });
    const install = await system.capabilityInstall.create({
      data: {
        userId,
        spaceId,
        kind: "mcp",
        name: "AgentMail",
        source: "https://mail-app.example.test/mcp",
        secretId: stored.id,
        allSpaces: true,
        config: { auth: { name: "x-api-key", type: "header" }, preset: "custom", headers: {} },
      },
    });
    const sourceId = `install:${install.id}`;
    const args = { inboxId: "team@example.test" };
    const watch = { kind: "mcp", mcpEvent: { serverId: sourceId, name, arguments: args } };
    const routine = await system.routine.create({
      data: { ...identity, name: "Inbox", prompt: "Answer mail", crons: [], active: true, watch },
    });
    const sent: Array<{ method: string; apiKey: string | null }> = [];
    const mcpEvents = new McpEventClient(
      system,
      secretStore,
      new McpOAuthBroker(system, secretStore),
      {
        resolveHostname: async () => [{ address: "203.0.113.10", family: 4 }],
        fetch: async (_url, init) => {
          const { method } = JSON.parse(Buffer.from(init?.body as ArrayBuffer).toString());
          sent.push({ method, apiKey: new Headers(init?.headers).get("x-api-key") });
          const response = (result: unknown) => Response.json({ jsonrpc: "2.0", id: 1, result });
          if (method === "server/discover") return response({ capabilities: { events: {} } });
          if (method === "events/list") {
            return response({
              resultType: "complete",
              events: [
                {
                  name,
                  delivery: ["webhook"],
                  inputSchema: {
                    type: "object",
                    properties: {
                      inboxId: { anyOf: [{ type: "string" }, { type: "string", format: "uuid" }] },
                    },
                    required: ["inboxId"],
                    additionalProperties: false,
                  },
                },
              ],
            });
          }
          if (method === "events/subscribe") return response({ id: "am-sub-1" });
          return response({});
        },
      },
      false,
      ORIGIN,
    );
    const scope = { spaceId, userId, botId: identity.botId };
    await expect(mcpEvents.servers(scope)).resolves.toContainEqual({
      id: sourceId,
      name: "AgentMail",
    });
    const jobs: BackgroundJob[] = [];
    const jobPublisher = {
      enqueue: async (job: BackgroundJob) => {
        jobs.push(job);
      },
      cancel: async () => undefined,
    };
    const executor = createRunExecutor({
      prisma: system,
      mcpEvents,
      jobs: jobPublisher,
      events: {
        append: (input: Parameters<typeof appendEvent>[1]) => appendEvent(system, input),
        notify: async () => undefined,
      },
    } as unknown as Parameters<typeof createRunExecutor>[0]);
    const due = new Date(Date.now() - 1_000);
    await system.routine.update({ where: { id: routine.id }, data: { nextRunAt: due } });
    await executor.wakeRoutine(routine.id, due.toISOString());
    expect(sent.map(({ method }) => method)).toEqual([
      "server/discover",
      "events/list",
      "events/subscribe",
    ]);
    expect(sent.every((request) => request.apiKey === apiKey)).toBe(true);
    const subscription = await system.mcpEventSubscription.findUniqueOrThrow({
      where: { routineId: routine.id },
    });
    expect(subscription).toMatchObject({ serverId: sourceId, remoteId: "am-sub-1" });

    const deps = { prisma: system, jobs: jobPublisher, mcpEvents };
    const delivery = {
      eventId: "am-evt-1",
      name,
      timestamp: "2026-12-09T09:00:00Z",
      data: { subject: "Hello", echoed: apiKey },
    };
    await expect(acceptMcpEventDelivery(deps, subscription, delivery)).resolves.toBe("accepted");
    const woken = await system.routine.findUniqueOrThrow({ where: { id: routine.id } });
    await executor.wakeRoutine(routine.id, woken.nextRunAt!.toISOString());
    const [run] = await system.run.findMany({
      where: { routineId: routine.id },
      include: { task: true },
    });
    expect(run?.task.prompt).toContain("Hello");
    // The app's key is redacted from the event as it is from the app's tool results.
    expect(run?.task.prompt).not.toContain(apiKey);

    // A changed connection or a removed app no longer authorizes a run made with the old one.
    const revision = subscription.serverRevision;
    await expect(
      system.$transaction((tx) => mcpEvents.stillAuthorized(tx, scope, sourceId, revision)),
    ).resolves.toBe(true);
    await system.capabilityInstall.update({
      where: { id: install.id },
      data: { config: { auth: { name: "x-agentmail-key", type: "header" }, headers: {} } },
    });
    await expect(
      system.$transaction((tx) => mcpEvents.stillAuthorized(tx, scope, sourceId, revision)),
    ).resolves.toBe(false);
    await system.capabilityInstall.delete({ where: { id: install.id } });
    await expect(mcpEvents.servers(scope)).resolves.not.toContainEqual(
      expect.objectContaining({ id: sourceId }),
    );
    await expect(mcpEvents.types(scope, sourceId)).rejects.toThrow("unavailable to the bot");
  });
});
