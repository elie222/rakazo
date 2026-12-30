import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createRouterClient } from "@orpc/server";
import type { ConnectorProvider } from "@rakazo/adapter-kit";
import {
  createConnectorRuntime,
  createConnectorStack,
  createRunRuntime,
  EncryptedSecretStore,
  FakeSandboxProvider,
  InMemoryJobQueue,
  LocalAgentHomeStore,
  LocalArtifactStore,
  PiAgentRuntime,
  runRuntimeEnvFromProcess,
  SpaceMemoryProviderResolver,
} from "@rakazo/adapters";
import { asSystem, bootstrapUserSpace, createDb, createThreadEvents } from "@rakazo/db";
import { MarkdownMemoryStore } from "@rakazo/memory";
import { describe, expect, it, vi } from "vitest";
import type { RouterDeps } from "../router.js";
import { createRouter } from "../router.js";

const runtimeUrl = process.env.DATABASE_URL;
const migrationUrl = process.env.DATABASE_MIGRATION_URL;
const enabled =
  process.env.VERIFY_DATABASE === "1" && runtimeUrl && migrationUrl && runtimeUrl !== migrationUrl;

describe.skipIf(!enabled)("private Muse turns (PostgreSQL)", () => {
  it("persists the direct reply and withholds a reply after access is revoked", async () => {
    const owner = createDb(migrationUrl!);
    const app = createDb(runtimeUrl!);
    const system = asSystem(owner.prisma);
    const { prisma } = app;
    const jobs = new InMemoryJobQueue();
    const enqueue = vi.spyOn(jobs, "enqueue");
    const userId = randomUUID();
    const email = `${userId}@rakazo.test`;

    try {
      await system.user.create({ data: { id: userId, name: "Owner", email } });
      const { spaceId } = await bootstrapUserSpace(system, { id: userId });
      const scope = { spaceId, userId };
      const { id: botId } = await system.bot.create({
        data: {
          ...scope,
          name: "Muse",
          color: "blue",
          conversationMode: "private",
          instructions: "Private bot instructions",
          thread: { create: scope },
        },
      });
      const secret = await system.secret.create({
        data: { ...scope, kind: "mcp", ciphertext: "fixture" },
      });
      const server = await system.mcpServer.create({
        data: {
          ...scope,
          name: "Muse",
          slug: "muse",
          secretId: secret.id,
          transport: "streamable_http",
          endpoint: "http://127.0.0.1:3001/rakazo/assistant/direct",
        },
      });
      const assignment = await system.botMcpServer.create({
        data: {
          ...scope,
          botId,
          serverId: server.id,
          allowAllTools: false,
          allowedTools: ["assistant_chat"],
        },
      });
      const firstText = "Where is the delivery?";
      const secondText = "Can you check again?";
      const firstReply = "It arrives on Tuesday.";
      const execute = vi
        .fn<ConnectorProvider["execute"]>()
        .mockImplementation(async function* (call) {
          const revoke = call.args.text === secondText;
          if (revoke) {
            await system.botMcpServer.update({
              where: { id: assignment.id },
              data: { allowedTools: [] },
            });
          }
          yield {
            type: "result",
            data: {
              content: [{ type: "text", text: revoke ? "It arrives on Friday." : firstReply }],
            },
          };
        });
      const connector: ConnectorProvider = {
        describe: () => ({
          id: "mcp",
          adapterVersion: "1",
          contractVersion: "1",
          capabilities: { discover: false, oauth: false, secretsBrokered: false },
        }),
        discoverTools: async () => [],
        execute,
      };
      const events = createThreadEvents(prisma);
      const dataDir = join(tmpdir(), `muse-fixture-${userId}`);
      const encryptionKey = "0".repeat(64);
      const env = runRuntimeEnvFromProcess({ DATA_DIR: dataDir, ENCRYPTION_KEY: encryptionKey });
      const secretStore = new EncryptedSecretStore(encryptionKey);
      const sandbox = new FakeSandboxProvider();
      const runtime = new PiAgentRuntime({
        modelFetch: async () => {
          throw new Error("The fixture cannot call a model");
        },
      });
      const modelRun = vi.spyOn(runtime, "run");
      const connectorRuntime = createConnectorRuntime(env, {
        prisma,
        events,
        jobs,
        secrets: secretStore,
      });
      const { jobHandlers } = createRunRuntime(
        env,
        { ...connectorRuntime, stack: createConnectorStack(undefined, [connector]) },
        {
          prisma,
          events,
          jobs,
          runtime,
          pageRevisionRuntime: runtime,
          sandbox,
          home: new LocalAgentHomeStore(dataDir),
          artifacts: new LocalArtifactStore(dataDir),
          memory: new MarkdownMemoryStore(prisma),
          memoryProviders: new SpaceMemoryProviderResolver(
            prisma,
            secretStore,
            env.mcpAllowPrivateEndpoint,
          ),
          secretStore,
        },
      );
      const api = createRouterClient(
        createRouter({
          prisma,
          events,
          jobs,
          sandbox,
          env: { ...env, localAssistantChat: true },
        } as unknown as RouterDeps),
        { context: { actor: { ...scope, email, isDeploymentOwner: false } } },
      );
      const expectedExternalChat = { id: server.id, revision: server.revision };
      await api.bots.update({
        botId,
        externalChatId: expectedExternalChat.id,
        externalChatRevision: expectedExternalChat.revision,
      });
      const send = async (text: string) => {
        const { runId } = await api.threads.send({
          botId,
          text,
          expectedExternalChat,
          clientNonce: randomUUID(),
        });
        assert(runId);
        expect(enqueue).toHaveBeenCalledWith(
          expect.objectContaining({
            name: "run.continue",
            payload: { runId },
          }),
        );
        await jobHandlers["run.continue"]({ runId });
        return system.run.findUniqueOrThrow({ where: { id: runId } });
      };

      const completed = await send(firstText);
      expect(completed).toMatchObject({ status: "completed" });
      const started = await system.event.findMany({
        where: { threadId: completed.threadId, runId: completed.id, type: "run.started" },
      });
      expect(started.map(({ payload }) => payload)).toEqual([
        expect.objectContaining({ userId, trigger: "user" }),
      ]);
      const failed = await send(secondText);
      expect(failed).toMatchObject({ status: "failed" });
      const { messages } = await api.threads.messages({ botId });
      expect(
        await system.message.count({ where: { threadId: completed.threadId, externalChat: true } }),
      ).toBe(3);
      expect(messages.filter(({ role }) => role === "bot").map(({ blocks }) => blocks)).toEqual([
        [{ kind: "text", text: firstReply }],
      ]);
      expect(messages.map(({ externalChat }) => externalChat)).toEqual([true, true, true]);
      const createdEvents = await system.event.findMany({
        where: { threadId: completed.threadId, type: "thread.message.created" },
        orderBy: { seq: "asc" },
      });
      expect(createdEvents.map(({ payload }) => payload)).toEqual(
        messages.map(({ id, role }) =>
          expect.objectContaining({ messageId: id, role, externalChat: true }),
        ),
      );
      expect(execute.mock.calls.map(([call]) => ({ args: call.args, route: call.route }))).toEqual(
        [firstText, secondText].map((text) => ({
          args: { text },
          route: {
            connectorId: "mcp",
            resourceId: server.id,
            resourceRevision: server.revision,
            toolName: "assistant_chat",
          },
        })),
      );
      await expect(api.threads.retry({ botId, runId: failed.id })).rejects.toMatchObject({
        code: "CONFLICT",
      });
      const unsent = await send("Retry after restoring access");
      expect(unsent.status).toBe("failed");
      expect(execute).toHaveBeenCalledTimes(2);
      await system.botMcpServer.update({
        where: { id: assignment.id },
        data: { allowedTools: ["assistant_chat"] },
      });
      const retry = await api.threads.retry({ botId, runId: unsent.id });
      await jobHandlers["run.continue"](retry);
      expect(await system.run.findUnique({ where: { id: retry.runId } })).toMatchObject({
        status: "completed",
        sourceMessageId: unsent.sourceMessageId,
      });
      expect(execute).toHaveBeenCalledTimes(3);
      expect(modelRun).not.toHaveBeenCalled();
      await api.bots.update({ botId, externalChatId: null });
      const reloaded = await api.threads.get({ botId });
      expect(reloaded.messages).toContainEqual(
        expect.objectContaining({
          id: messages.find(({ role }) => role === "bot")?.id,
          externalChat: true,
          blocks: [{ kind: "text", text: firstReply }],
        }),
      );
    } finally {
      await jobs.close();
      try {
        await system.organization.deleteMany({ where: { members: { some: { userId } } } });
        await system.user.deleteMany({ where: { id: userId } });
      } finally {
        await Promise.all([owner.prisma.$disconnect(), app.prisma.$disconnect()]);
        await Promise.all([owner.pool.end(), app.pool.end()]);
      }
    }
  }, 15_000);
});
