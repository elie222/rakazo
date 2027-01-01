import type { Actor } from "@rakazo/contracts";
import { routineSkillSnapshot } from "@rakazo/core";
import type { PrismaClient } from "@rakazo/db";
import { describe, expect, it, vi } from "vitest";
import type { RouterContext } from "../routes/context.js";
import {
  findRoutineTestRun,
  manualRoutineInstructions,
  routineRunNowTarget,
  routineTestRunNonce,
} from "./routines.js";

const actor = { spaceId: "space-1", userId: "user-1", email: "a@example.test" } as Actor;

function setup(routine: { threadId: string | null }, groupThread: { id: string } | null) {
  const prisma = {
    routine: {
      findFirst: vi.fn(async () => ({
        id: "routine-1",
        botId: "bot-1",
        spaceId: "space-1",
        ...routine,
      })),
    },
    thread: { findFirst: vi.fn(async () => groupThread) },
  } as unknown as PrismaClient;
  const repos = {
    getBot: vi.fn(async () => ({ id: "bot-1", thread: { id: "bot-thread" } })),
  } as unknown as RouterContext["repos"];
  return { prisma, repos };
}

describe("routineRunNowTarget", () => {
  it("runs a group routine in its group chat", async () => {
    const { prisma, repos } = setup({ threadId: "group-thread" }, { id: "group-thread" });
    await expect(routineRunNowTarget(prisma, repos, actor, "routine-1")).resolves.toMatchObject({
      botId: "bot-1",
      threadId: "group-thread",
    });
  });

  it("falls back to the bot's chat when the group is archived or the bot left it", async () => {
    const { prisma, repos } = setup({ threadId: "group-thread" }, null);
    await expect(routineRunNowTarget(prisma, repos, actor, "routine-1")).resolves.toMatchObject({
      threadId: "bot-thread",
    });
  });

  it("keeps the bot's chat for a routine without a thread", async () => {
    const { prisma, repos } = setup({ threadId: null }, { id: "unused" });
    await expect(routineRunNowTarget(prisma, repos, actor, "routine-1")).resolves.toMatchObject({
      threadId: "bot-thread",
    });
    expect(prisma.thread.findFirst).not.toHaveBeenCalled();
  });
});

describe("findRoutineTestRun", () => {
  it("finds the original run by nonce wherever it went, scoped to the caller and routine", async () => {
    const findFirst = vi.fn(async () => ({ id: "run-1", thread: { groupId: null } }));
    const db = { run: { findFirst } } as unknown as Pick<PrismaClient, "run">;
    const nonce = routineTestRunNonce(actor, "n1");
    await expect(findRoutineTestRun(db, actor, "routine-1", nonce)).resolves.toEqual({
      id: "run-1",
      thread: { groupId: null },
    });
    expect(findFirst).toHaveBeenCalledWith({
      where: {
        spaceId: "space-1",
        userId: "user-1",
        routineId: "routine-1",
        clientNonce: nonce,
      },
      select: { id: true, thread: { select: { groupId: true } } },
    });
  });

  it("looks nothing up without a nonce", async () => {
    const findFirst = vi.fn();
    const db = { run: { findFirst } } as unknown as Pick<PrismaClient, "run">;
    await expect(findRoutineTestRun(db, actor, "routine-1", undefined)).resolves.toBeNull();
    expect(findFirst).not.toHaveBeenCalled();
  });
});

it("keeps confirmed user skills independent of routine edits and rechecks plugin bodies", () => {
  const skill = {
    name: "audit",
    source: "user" as const,
    description: "Review",
    content: "Inspect checksums",
    readOnly: false,
  };
  const plugin = { ...skill, source: "plugin" as const, name: "reports", content: "Read reports" };
  const shared = { ...plugin, organization: true, name: "team", content: "Read team updates" };
  const skills = [skill, plugin, shared];
  expect(routineSkillSnapshot("Run @team", skills)).toEqual({
    prompt: expect.stringContaining(shared.content),
    routinePromptPluginFree: true,
  });
  expect(routineSkillSnapshot("Run @audit", skills)).toEqual({
    prompt: expect.stringContaining(skill.content),
    routinePromptPluginFree: true,
  });
  expect(routineSkillSnapshot("Run @team and @reports", skills)).toEqual({
    prompt: expect.stringContaining(plugin.content),
    routinePromptPluginFree: false,
  });
});

it("manualRoutineInstructions respects per-bot skill scope", async () => {
  const prisma = {
    taughtSkill: { findMany: vi.fn(async () => []) },
  } as unknown as PrismaClient;
  const skills = [
    {
      id: "skill-a",
      name: "digest",
      source: "user" as const,
      description: "Digest",
      content: "Digest instructions",
      readOnly: false,
    },
    {
      id: "skill-b",
      name: "deploy",
      source: "user" as const,
      description: "Deploy",
      content: "Secret deploy instructions",
      readOnly: false,
    },
  ];
  const result = await manualRoutineInstructions(
    prisma,
    actor,
    {
      routine: { prompt: "Run @digest and @deploy" } as never,
      botId: "bot-1",
      threadId: "thread-1",
      privateBot: false,
      botSkillScope: { allSkills: false, allowedSkillIds: ["skill-a"] },
    },
    skills,
  );
  expect(result.prompt).toContain("Digest instructions");
  expect(result.prompt).not.toContain("Secret deploy instructions");
});
