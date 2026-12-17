import { randomUUID } from "node:crypto";
import type { AgentRunRequest, AgentRuntime } from "@rakazo/adapter-kit";
import type { PrismaClient } from "@rakazo/db";
import {
  asSystem,
  createDb,
  provisionMessagingIdentity,
  runAsSystem,
  runAsTenant,
} from "@rakazo/db";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { createSideQuestions } from "./side-question.js";

const databaseUrl = process.env.DATABASE_URL;
const enabled = process.env.VERIFY_DATABASE === "1" && Boolean(databaseUrl);

describe.skipIf(!enabled)("side questions (PostgreSQL)", () => {
  let prisma: PrismaClient;
  let system: PrismaClient;
  let close: () => Promise<void>;
  let identity: Awaited<ReturnType<typeof provisionMessagingIdentity>>;

  beforeAll(() => {
    const db = createDb(databaseUrl!);
    prisma = db.prisma;
    system = asSystem(prisma);
    close = async () => {
      await prisma.$disconnect();
      await db.pool.end();
    };
  });

  afterAll(async () => {
    await close?.();
  });

  beforeEach(async () => {
    identity = await runAsSystem("test fixture", () =>
      provisionMessagingIdentity(prisma, { provider: "test", address: `btw-${randomUUID()}` }),
    );
  });

  afterEach(async () => {
    const { spaceId, userId } = identity;
    await system.messagingIdentity.deleteMany({ where: { userId } });
    await system.organization.deleteMany({ where: { id: spaceId } });
    await system.user.deleteMany({ where: { id: userId } });
  });

  it("answers from the chat's context and leaves the chat as it was", async () => {
    const { spaceId, userId, botId, threadId } = identity;
    await system.message.createMany({
      data: [
        { threadId, seq: 0, role: "user", blocks: [{ kind: "text", text: "Draft the SLA memo" }] },
        {
          threadId,
          seq: 1,
          role: "bot",
          botId,
          blocks: [{ kind: "text", text: "Here is the SLA memo draft." }],
        },
      ],
    });
    const before = await system.message.findMany({ where: { threadId }, orderBy: { seq: "asc" } });
    const eventsBefore = await system.event.count({ where: { threadId } });

    const requests: AgentRunRequest[] = [];
    const runtime = {
      describe: () => ({ capabilities: { scripted: false } }),
      run: vi.fn(async function* (request: AgentRunRequest) {
        requests.push(request);
        yield { type: "done" as const, text: "A service level agreement." };
      }),
    } as unknown as AgentRuntime;
    const ask = createSideQuestions({
      prisma,
      runtime,
      resolveModel: async () => ({ provider: "fixture-model", id: "text" }),
    });

    const answer = await runAsTenant({ spaceId, userId }, () =>
      ask(
        { userId, spaceId, email: "btw@example.test", isDeploymentOwner: false },
        { botId, threadId },
        {
          question: "What does SLA stand for?",
          turns: [{ question: "Who wrote it?", answer: "I did." }],
        },
      ),
    );

    expect(answer).toBe("A service level agreement.");
    expect(requests).toHaveLength(1);
    expect(requests[0]).toMatchObject({
      botId,
      prompt: "What does SLA stand for?",
      tools: [],
      history: [
        { role: "user", content: "Draft the SLA memo" },
        { role: "assistant", content: "Here is the SLA memo draft." },
        { role: "user", content: "Who wrote it?" },
        { role: "assistant", content: "I did." },
      ],
    });
    expect(requests[0]!.threadId).not.toBe(threadId);
    await expect(
      system.message.findMany({ where: { threadId }, orderBy: { seq: "asc" } }),
    ).resolves.toEqual(before);
    await expect(system.event.count({ where: { threadId } })).resolves.toBe(eventsBefore);
  });
});
