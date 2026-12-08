import { runContinueJob } from "@rakazo/adapter-kit";
import { IsolationError, PrivateChatComputerOffError } from "@rakazo/db";
import { createLogger, createTestSink, installLogger } from "@rakazo/logging";
import { afterEach, expect, it, vi } from "vitest";
import type { TaughtSkillsDeps } from "./taught-skills.js";
import { createTaughtSkillsService } from "./taught-skills.js";

afterEach(() => {
  installLogger(createLogger({ service: "test", level: "off", sinks: [] }));
});

const actor = {
  spaceId: "space-1",
  userId: "user-1",
  email: "user@rakazo.test",
  isDeploymentOwner: false,
};

it.each([
  ["an archived bot", { archivedAt: new Date() }, IsolationError],
  // Its shared chat is hidden and its computer is off in members' private chats.
  ["a private bot", { archivedAt: null, conversationMode: "private" }, PrivateChatComputerOffError],
])("refuses a skill test run on %s without creating a task or run", async (_, state, refusal) => {
  const savedSkill = {
    id: "skill-1",
    botId: "bot-1",
    status: "saved",
    name: "File expenses",
    goal: "File expenses",
    playbook: null,
  };
  const task = vi.fn(async () => ({ id: "task-1" }));
  const run = vi.fn(async () => ({ id: "run-1" }));
  const enqueue = vi.fn();
  const prisma = {
    taughtSkill: { findFirst: vi.fn(async () => savedSkill) },
    bot: {
      findUnique: vi.fn(async () => ({
        id: "bot-1",
        thread: { id: "thread-1" },
        ...state,
      })),
    },
    task: { create: task },
    run: { create: run },
  };
  const skills = createTaughtSkillsService({
    prisma,
    jobs: { enqueue },
  } as unknown as TaughtSkillsDeps);

  await expect(skills.testRun(actor, "skill-1")).rejects.toThrow(refusal);

  expect(task).not.toHaveBeenCalled();
  expect(run).not.toHaveBeenCalled();
  expect(enqueue).not.toHaveBeenCalled();
});

it.each([
  ["a member", "member", false],
  ["a Space owner", "owner", true],
])(
  "lets %s change a private bot's saved skill only as its setup's editor",
  async (_, role, allowed) => {
    const savedSkill = {
      id: "skill-1",
      botId: "bot-1",
      userId: "creator",
      status: "saved",
      name: "File expenses",
      goal: "File expenses",
      playbook: null,
    };
    const update = vi.fn();
    const remove = vi.fn();
    const prisma = {
      taughtSkill: { findFirst: vi.fn(async () => savedSkill), update, delete: remove },
      bot: { findFirst: vi.fn(async () => ({ userId: "creator", conversationMode: "private" })) },
      spaceMember: { findUnique: vi.fn(async () => ({ role })) },
    };
    const skills = createTaughtSkillsService({ prisma } as unknown as TaughtSkillsDeps);
    const attempts = [
      () => skills.updateDraft(actor, "skill-1", { playbook: { steps: [] } as never }),
      () => skills.save(actor, "skill-1"),
      () => skills.remove(actor, "skill-1"),
    ];

    for (const attempt of attempts) {
      const outcome = attempt();
      if (allowed) await outcome.catch(() => undefined);
      else await expect(outcome).rejects.toMatchObject({ code: "FORBIDDEN" });
    }

    expect(update).toHaveBeenCalledTimes(allowed ? 2 : 0);
    expect(remove).toHaveBeenCalledTimes(allowed ? 1 : 0);
  },
);

it.each([
  ["an archived bot", { archivedAt: new Date() }, IsolationError],
  ["a private bot", { archivedAt: null, conversationMode: "private" }, PrivateChatComputerOffError],
])(
  "refuses to teach %s before cancelling runs or touching its computer",
  async (_, state, refusal) => {
    const cancel = vi.fn();
    const prisma = {
      bot: {
        findFirst: vi.fn(async () => ({
          id: "bot-1",
          spaceId: "space-1",
          thread: { id: "thread-1" },
          computer: { id: "computer-1", state: "running", providerRef: "ref-1" },
          ...state,
        })),
      },
      taughtSkill: { findFirst: vi.fn(async () => null) },
      run: { findFirst: vi.fn(async () => null), updateManyAndReturn: cancel },
    };
    const skills = createTaughtSkillsService({ prisma } as unknown as TaughtSkillsDeps);

    await expect(skills.start(actor, "bot-1", "File expenses")).rejects.toThrow(refusal);
    expect(cancel).not.toHaveBeenCalled();
  },
);

it("starts a skill test run even when waking it fails", async () => {
  const sink = createTestSink();
  installLogger(createLogger({ service: "test", sinks: [sink] }));
  const runs: Array<Record<string, unknown>> = [];
  const prisma = {
    taughtSkill: {
      findFirst: vi.fn(async () => ({
        id: "skill-1",
        botId: "bot-1",
        status: "saved",
        name: "File expenses",
        goal: "File expenses",
        playbook: null,
      })),
    },
    bot: { findUnique: vi.fn(async () => ({ id: "bot-1", thread: { id: "thread-1" } })) },
    task: { create: vi.fn(async () => ({ id: "task-1" })) },
    run: {
      create: vi.fn(async ({ data }: { data: Record<string, unknown> }) => {
        runs.push(data);
        return { id: "run-1" };
      }),
    },
  };
  const enqueue = vi.fn(async () => {
    throw new Error("queue unavailable");
  });
  const skills = createTaughtSkillsService({
    prisma,
    jobs: { enqueue },
  } as unknown as TaughtSkillsDeps);

  await expect(skills.testRun(actor, "skill-1")).resolves.toEqual({ runId: "run-1" });

  expect(runs).toEqual([
    expect.objectContaining({ taskId: "task-1", status: "queued", trigger: "skill" }),
  ]);
  expect(enqueue).toHaveBeenCalledExactlyOnceWith(runContinueJob("run-1"));
  expect(sink.events).toEqual([
    expect.objectContaining({ level: "error", message: "run wake failed", "run.id": "run-1" }),
  ]);
});

it("treats a blank or whitespace-only skill name as no name", async () => {
  const draft = {
    id: "skill-1",
    botId: "bot-1",
    userId: "user-1",
    status: "draft",
    name: "",
    goal: "  File expenses  ",
    playbook: null,
    recording: null,
    startedAt: null,
    expiresAt: null,
    stoppedAt: null,
    createdAt: new Date(),
    updatedAt: new Date(),
  };
  let skill = draft;
  const update = vi.fn(async ({ data }: { data: Record<string, unknown> }) => {
    skill = { ...skill, ...data };
    return skill;
  });
  const prisma = {
    taughtSkill: { findFirst: vi.fn(async () => skill), update },
    // No bot thread, so there is no draft card or saved event to update.
    bot: {
      findUnique: vi.fn(async () => null),
      findFirst: vi.fn(async () => ({ userId: "user-1", conversationMode: "shared" })),
    },
  };
  const skills = createTaughtSkillsService({ prisma } as unknown as TaughtSkillsDeps);

  await expect(skills.save(actor, "skill-1", "   ")).resolves.toMatchObject({
    name: "File expenses",
  });
  await expect(skills.save(actor, "skill-1", "")).resolves.toMatchObject({
    name: "File expenses",
  });
  const playbook = {
    whenToUse: "",
    inputs: [],
    steps: [],
    howToCheck: "",
    whatToReturn: "",
    approvalBoundaries: "",
    failureHandling: "",
  };
  await expect(
    skills.updateDraft(actor, "skill-1", { name: " \t", playbook }),
  ).resolves.toMatchObject({ name: "File expenses" });
  await expect(skills.save(actor, "skill-1", "  Expense report  ")).resolves.toMatchObject({
    name: "Expense report",
  });
  expect(skill.name).toBe("Expense report");
});
