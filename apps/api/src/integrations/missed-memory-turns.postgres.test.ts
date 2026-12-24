import type { SemanticMemoryResponse } from "@rakazo/adapter-kit";
import { conversationDelivery } from "@rakazo/adapters";
import type { Actor } from "@rakazo/contracts";
import {
  createDb,
  createRepos,
  provisionMessagingIdentity,
  runAsSystem,
  runAsTenant,
} from "@rakazo/db";
import { describe, expect, it, vi } from "vitest";
import type { RouterDeps } from "../router.js";
import { resolveThreadTarget } from "../threads/thread-target.js";
import { missedMemoryTurns, resendMissedTurns } from "./missed-memory-turns.js";

const enabled = process.env.VERIFY_DATABASE === "1" && Boolean(process.env.DATABASE_URL);

describe.skipIf(!enabled)("missed memory delivery (PostgreSQL)", () => {
  it("binds consent to the repaired connection and atomically claims each refused turn once", async () => {
    const { prisma, pool } = createDb(process.env.DATABASE_URL!);
    const identity = await runAsSystem("test fixture", () =>
      provisionMessagingIdentity(prisma, { provider: "fixture", address: crypto.randomUUID() }),
    );
    const actor: Actor = { ...identity, email: "owner@example.test", isDeploymentOwner: false };
    try {
      await runAsTenant(actor, async () => {
        const { spaceId, userId } = actor;
        const bot = await createRepos(prisma).createBot(actor, {
          name: "Test",
          description: "",
          instructions: "",
          notifyOnFinish: false,
        });
        const botId = bot.id;
        const { threadId } = await resolveThreadTarget(prisma, actor, { botId });
        const scope = { spaceId, userId, threadId, botId };
        const task = await prisma.task.create({
          data: { ...scope, prompt: "test", status: "completed" },
        });
        const source = await prisma.message.create({
          data: { threadId, role: "user", seq: 1, blocks: [{ kind: "text", text: "fixture" }] },
        });
        const run = await prisma.run.create({
          data: {
            ...scope,
            taskId: task.id,
            status: "completed",
            trigger: "user",
            sourceMessageId: source.id,
          },
        });
        await prisma.message.create({
          data: {
            threadId,
            role: "bot",
            runId: run.id,
            seq: 2,
            blocks: [{ kind: "text", text: "reply" }],
          },
        });
        const retainConversation = vi.fn(
          async (): Promise<SemanticMemoryResponse<{ pending?: string }>> => ({
            ok: false,
            error: "expired",
            accountRefused: true,
          }),
        );
        const provider = {
          connectionIdentity: "old",
          conversationStorage: "session",
          retainConversation,
        };
        const retry = { accountOwner: userId, destination: "original" };
        const enqueueIn = vi.fn(async () => {});
        const jobs = { enqueueIn, enqueue: vi.fn(async () => {}), cancel: vi.fn(async () => {}) };
        const deps = {
          prisma,
          jobs,
          events: {},
          memoryProviders: { resolve: async () => ({ provider, defaultScope: "isolated", retry }) },
        } as unknown as RouterDeps;
        const preview = () => missedMemoryTurns(deps, actor, "account");
        const send = (token: string) => resendMissedTurns(deps, actor, { scope: "account", token });
        const original = conversationDelivery(deps, spaceId, {
          runId: run.id,
          target: {
            connectionIdentity: "old",
            storage: "session",
            scope: "isolated",
            generation: 0,
          },
        });
        original.start();
        await vi.waitFor(() => expect(jobs.cancel).toHaveBeenCalledOnce());
        expect(retainConversation).toHaveBeenCalledOnce();
        expect(jobs.enqueue).toHaveBeenCalledTimes(1); // cleanup guard only
        const first = await preview();
        expect(first?.count).toBe(1);
        provider.connectionIdentity = "repaired";
        await expect(send(first!.token)).rejects.toThrow(/changed/);
        retry.destination = "other";
        expect(await preview()).toBeUndefined();
        retry.destination = "original";
        const second = await preview();
        enqueueIn.mockRejectedValueOnce(new Error("job refused"));
        await expect(send(second!.token)).rejects.toThrow("job refused");
        expect(await preview()).toEqual(second);
        const results = await Promise.allSettled([send(second!.token), send(second!.token)]);
        expect(results.filter((result) => result.status === "fulfilled")).toHaveLength(1);
        await vi.waitFor(() => expect(jobs.cancel).toHaveBeenCalledTimes(2));
        expect(retainConversation).toHaveBeenCalledTimes(2);
        // A second refusal needs fresh consent and disappears with the chat.
        const refusedAgain = await preview();
        expect(refusedAgain).toBeDefined();
        expect(refusedAgain?.token).not.toBe(second!.token);
        await prisma.message.delete({ where: { id: source.id } });
        expect(await preview()).toBeUndefined();
      });
    } finally {
      await runAsSystem("clean test fixture", async () => {
        await prisma.space.delete({ where: { id: actor.spaceId } });
        await prisma.user.delete({ where: { id: actor.userId } });
      });
      await pool.end();
    }
  });
});
