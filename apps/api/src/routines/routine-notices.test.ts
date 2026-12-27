import { createRouterClient } from "@orpc/server";
import { serializeModelSecret } from "@rakazo/adapters";
import { currentDbContext } from "@rakazo/db";
import { beforeEach, describe, expect, it, vi } from "vitest";

const adapters = vi.hoisted(() => ({
  postRoutineNotice: vi.fn(async (_deps: unknown, _input: Record<string, unknown>) => true),
}));
vi.mock("@rakazo/adapters", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@rakazo/adapters")>()),
  ...adapters,
}));

import type { RouterDeps } from "../router.js";
import { createRouter } from "../router-test-support.js";

const actor = { userId: "user-1", spaceId: "space-1" };
const routine = {
  id: "routine-1",
  botId: "bot-1",
  spaceId: "space-1",
  userId: "user-1",
  threadId: null,
  memberUserId: null,
  name: "Morning joke",
  prompt: "SECRET PROMPT",
  crons: ["0 9 * * *"],
  timezone: "UTC",
  active: true,
  notify: false,
  subscriptions: [] as { kind: string }[],
  messageProvider: null,
  emailSenders: null,
  watch: null,
  modelProvider: null,
  modelId: null,
  thinkingLevel: null,
  lastRunAt: null,
  nextRunAt: new Date("2030-01-01T09:00:00Z"),
  createdAt: new Date("2026-09-01T00:00:00.000Z"),
  updatedAt: new Date("2026-09-01T00:00:00.000Z"),
};

function client(
  saved: Record<string, unknown> = routine,
  mainModel = () => "other",
  lockedProvider: string | null = null,
  initiallyLocked = false,
) {
  const write = vi.fn(async ({ data }: { data: Record<string, unknown> }) => ({
    ...saved,
    ...Object.fromEntries(Object.entries(data).filter(([, value]) => value !== undefined)),
  }));
  return createRouterClient(
    createRouter({
      prisma: {
        $transaction: (work: (tx: unknown) => Promise<unknown>) =>
          work({
            $queryRaw: async () => [{ modelProvider: lockedProvider }],
            spacePolicy: { findUnique: async () => null },
            routine: { create: write, update: write },
          }),
        bot: {
          findFirst: vi.fn(async () => ({
            id: "bot-1",
            userId: actor.userId,
            thread: { id: "bot-thread" },
            computer: null,
          })),
        },
        routine: {
          findFirst: vi.fn(async () => saved),
          create: write,
          update: write,
          delete: vi.fn(async () => saved),
          count: vi.fn(async () => 0),
        },
        spacePolicy: {
          findUnique: async () =>
            initiallyLocked ? { modelProvider: "regular", modelId: "chosen" } : null,
        },
        spaceMember: {
          findMany: vi.fn(async () => [
            { userId: "user-1", member: { user: { name: "Riley", email: "riley@example.test" } } },
          ]),
        },
        userModelCredential: {
          findMany: async () => [
            {
              id: "connection",
              userId: actor.userId,
              provider: "antigravity-cli",
              secretId: "secret",
            },
          ],
        },
        secret: { findFirst: async () => ({ id: "secret", ciphertext: "fixture" }) },
        userModelPreference: {
          findMany: vi.fn(async () => []),
          findFirst: async () => ({
            isDefault: true,
            modelId: "sample",
            credential: { provider: mainModel() },
          }),
        },
      },
      secrets: {
        load: async () =>
          serializeModelSecret({ kind: "cli", profileId: "fixture", enabledModelIds: ["sample"] }),
      },
      billing: { modelCreditsEnabled: false },
      env: { sandboxProvider: "fake" },
      events: { append: vi.fn(async () => undefined) },
      jobs: { enqueue: vi.fn(async () => undefined), cancel: vi.fn(async () => undefined) },
    } as unknown as RouterDeps),
    { context: { actor } as never },
  );
}

const lastNotice = () => adapters.postRoutineNotice.mock.calls.at(-1)![1];

beforeEach(() => vi.clearAllMocks());

describe("routine rows from the routines API", () => {
  it("create leaves a created row in the bot's chat, with the name only", async () => {
    await client().routines.create({
      botId: "bot-1",
      name: "Morning joke",
      prompt: "SECRET PROMPT",
      crons: ["0 9 * * *"],
    });
    expect(lastNotice()).toEqual({
      spaceId: "space-1",
      threadId: null,
      memberUserId: null,
      userId: "user-1",
      botId: "bot-1",
      change: "created",
      name: "Morning joke",
      routine: { webhookEnabled: false, githubEnabled: false, active: expect.any(Boolean) },
    });
    expect(JSON.stringify(adapters.postRoutineNotice.mock.calls)).not.toContain("SECRET PROMPT");
  });

  it.skipIf(process.platform !== "linux").each(["create", "update"])(
    "rejects an unoffered personal model on routine %s",
    async (action) => {
      vi.stubEnv("RAKAZO_CLI_PROFILE_ROOT", "/fixture");
      try {
        const model = { modelProvider: "antigravity-cli", modelId: "not-offered" };
        const api = client().routines;
        const save =
          action === "create"
            ? api.create({
                botId: routine.botId,
                name: routine.name,
                prompt: routine.prompt,
                crons: routine.crons,
                ...model,
              })
            : api.update({ routineId: routine.id, ...model });
        await expect(save).rejects.toThrow("Connect that model provider first");
        expect(adapters.postRoutineNotice).not.toHaveBeenCalled();
      } finally {
        vi.unstubAllEnvs();
      }
    },
  );

  it.skipIf(process.platform !== "linux")(
    "rechecks the bot at the write when its model changed during resume",
    async () => {
      vi.stubEnv("RAKAZO_CLI_PROFILE_ROOT", "/fixture");
      try {
        const saved = { ...routine, active: false, subscriptions: [{ kind: "webhook" }] };
        await expect(
          client(saved, () => "other", "antigravity-cli").routines.update({
            routineId: saved.id,
            active: true,
          }),
        ).rejects.toThrow("Choose a different model");
        expect(adapters.postRoutineNotice).not.toHaveBeenCalled();
      } finally {
        vi.unstubAllEnvs();
      }
    },
  );

  it.skipIf(process.platform !== "linux")(
    "checks the routine owner's settings when another member resumes it",
    async () => {
      vi.stubEnv("RAKAZO_CLI_PROFILE_ROOT", "/fixture");
      try {
        const saved = {
          ...routine,
          userId: "owner",
          active: false,
          subscriptions: [{ kind: "webhook" }],
        };
        const resume = (provider: string) =>
          client(saved, () => {
            expect(currentDbContext()).toEqual({
              kind: "tenant",
              spaceId: saved.spaceId,
              userId: saved.userId,
            });
            return provider;
          }).routines.update({ routineId: saved.id, active: true });
        await expect(resume("antigravity-cli")).rejects.toThrow("Choose a different model");
        await expect(resume("other")).resolves.toMatchObject({ active: true });
      } finally {
        vi.unstubAllEnvs();
      }
    },
  );

  it.skipIf(process.platform !== "linux").each(["create", "resume"])(
    "rejects an explicit personal trigger if the Space unlocks before %s",
    async (action) => {
      vi.stubEnv("RAKAZO_CLI_PROFILE_ROOT", "/fixture");
      try {
        const model = { modelProvider: "antigravity-cli", modelId: "sample" };
        const saved = { ...routine, ...model, active: false, subscriptions: [{ kind: "webhook" }] };
        const api = client(saved, () => "other", null, true);
        const save =
          action === "create"
            ? api.routines.create({
                botId: saved.botId,
                name: saved.name,
                prompt: saved.prompt,
                crons: saved.crons,
                active: true,
                webhookEnabled: true,
                ...model,
              })
            : api.routines.update({ routineId: saved.id, active: true });
        await expect(save).rejects.toThrow("Choose a different model");
        expect(adapters.postRoutineNotice).not.toHaveBeenCalled();
      } finally {
        vi.unstubAllEnvs();
      }
    },
  );

  it("passes the saved routine's state, which decides whether its row offers the key", async () => {
    await client({ ...routine, subscriptions: [{ kind: "webhook" }] }).routines.update({
      routineId: "routine-1",
      name: "Deploy hook",
    });
    expect(lastNotice()).toMatchObject({
      change: "updated",
      routine: { webhookEnabled: true, active: true },
    });
    await client({
      ...routine,
      subscriptions: [{ kind: "webhook" }],
      active: false,
    }).routines.update({
      routineId: "routine-1",
      name: "Deploy hook",
    });
    expect(lastNotice()).toMatchObject({ routine: { webhookEnabled: true, active: false } });
    await client({ ...routine, subscriptions: [{ kind: "git" }] }).routines.update({
      routineId: "routine-1",
      name: "CI hook",
    });
    expect(lastNotice()).toMatchObject({
      change: "updated",
      routine: { webhookEnabled: false, githubEnabled: true, active: true },
    });
  });

  it("a routine saved in a group posts to that group's chat", async () => {
    await client({ ...routine, threadId: "group-thread" }).routines.update({
      routineId: "routine-1",
      name: "Renamed",
    });
    expect(lastNotice()).toMatchObject({ threadId: "group-thread", change: "updated" });
  });

  it("update reads a switch as disabled or enabled, and an edit as updated", async () => {
    await client().routines.update({ routineId: "routine-1", active: false });
    expect(lastNotice()).toMatchObject({ change: "disabled", name: "Morning joke" });
    await client({ ...routine, active: false }).routines.update({
      routineId: "routine-1",
      active: true,
    });
    expect(lastNotice()).toMatchObject({ change: "enabled" });
    await client().routines.update({ routineId: "routine-1", prompt: "SECRET PROMPT 2" });
    expect(lastNotice()).toMatchObject({ change: "updated" });
    expect(JSON.stringify(adapters.postRoutineNotice.mock.calls)).not.toContain("SECRET PROMPT");
  });

  it("a save that changes nothing leaves no row", async () => {
    await client().routines.update({ routineId: "routine-1", name: "Morning joke", active: true });
    expect(adapters.postRoutineNotice).not.toHaveBeenCalled();
  });

  it("remove leaves a deleted row with the name only", async () => {
    await expect(client().routines.remove({ routineId: "routine-1" })).resolves.toEqual({
      ok: true,
    });
    expect(lastNotice()).toMatchObject({
      change: "deleted",
      name: "Morning joke",
      botId: "bot-1",
      threadId: null,
    });
  });
});
