import { expect, it, vi } from "vitest";
import type { ScheduleToolDeps } from "../schedule-tools.js";
import {
  createScheduleFromTool,
  listSchedulesFromTool,
  scheduleCreateFields,
  updateScheduleFromTool,
} from "../schedule-tools.js";

const scope = { spaceId: "space", userId: "owner", botId: "bot", threadId: "thread" };

function fixture() {
  const credential = {
    id: "connection",
    provider: "openai-compatible",
    label: "Server",
    secretId: "secret",
    userPreferences: [],
    createdAt: new Date(0),
    updatedAt: new Date(0),
  };
  const secret = { id: "secret", ciphertext: "fixture" };
  const rows: Record<string, unknown>[] = [];
  const updateMany = vi.fn(async ({ data }: { data: object }) => {
    Object.assign(rows[0]!, data);
    return { count: 1 };
  });
  const deps = {
    prisma: {
      bot: { findFirst: async () => ({ id: scope.botId, userId: scope.userId, computer: null }) },
      routine: {
        findMany: async () => rows,
        findFirst: async () => ({ ...rows[0] }),
        create: async ({ data }: { data: object }) => {
          const row = { id: "routine", ...data };
          rows.push(row);
          return row;
        },
        updateMany,
      },
      spacePolicy: { findUnique: async () => null },
      userModelCredential: { findMany: async () => [credential] },
      userModelPreference: { findMany: async () => [], findFirst: async () => null },
      secret: { findMany: async () => [secret], findFirst: async () => secret },
      space: { findFirst: async () => null },
      connection: { findMany: async () => [] },
    },
    secretStore: {
      load: async () =>
        JSON.stringify({
          kind: "openai_compatible",
          baseUrl: "https://models.example.test/v1",
          enabledModelIds: ["small", "large"],
          listedModels: {
            small: { reasoning: true, thinkingLevels: ["off", "low"] },
            large: { reasoning: true, thinkingLevels: ["high"] },
          },
        }),
    },
    events: { append: async () => undefined },
    jobs: { enqueue: async () => undefined },
  } as unknown as ScheduleToolDeps;
  const create = (args: Record<string, unknown>) =>
    createScheduleFromTool(deps, {
      ...scope,
      ...scheduleCreateFields({
        name: "Report",
        prompt: "Check",
        timezone: "UTC",
        cron: "0 8 * * *",
        model: "openai-compatible/small",
        thinkingLevel: "off",
        ...args,
      }),
    });
  const update = (args: Record<string, unknown>, preview = false) =>
    updateScheduleFromTool(
      deps,
      { ...scope, routineId: "routine", schedule: {}, ...args },
      { preview },
    );
  return { deps, rows, create, update, updateMany };
}

it("applies the serving connection's levels to schedules and watches and reports both fields", async () => {
  for (const timing of [{}, { cron: undefined, watch: { kind: "tool", tool: "brain_changed" } }]) {
    const { deps, create, rows } = fixture();
    expect(await create(timing)).toMatchObject({ ok: true });
    expect(rows[0]).toMatchObject({
      modelProvider: "openai-compatible",
      modelId: "small",
      thinkingLevel: "off",
    });
    expect((await listSchedulesFromTool(deps, scope)).routines[0]).toMatchObject({
      model: { provider: "openai-compatible", id: "small" },
      thinkingLevel: "off",
    });
  }
});

it("previews and fences a model edit, resets effort on switch and supports both resets", async () => {
  const { create, update, updateMany, rows } = fixture();
  await create({});
  const preview = await update({ model: "large" }, true);
  expect(preview).toMatchObject({
    changes: { thinkingLevel: { before: "off", after: null }, model: { after: { id: "large" } } },
  });
  expect(updateMany).not.toHaveBeenCalled();
  expect(await update({ model: "large" })).toEqual(preview);
  expect(updateMany).toHaveBeenCalledWith(
    expect.objectContaining({
      where: expect.objectContaining({
        modelProvider: "openai-compatible",
        modelId: "small",
        thinkingLevel: "off",
      }),
    }),
  );
  expect(await update({ thinkingLevel: "high" })).toMatchObject({ ok: true });
  expect(rows[0]).toMatchObject({ modelId: "large", thinkingLevel: "high" });
  await update({ thinkingLevel: "default" });
  expect(rows[0]).toMatchObject({ modelId: "large", thinkingLevel: null });
  expect(await update({ model: "default" })).not.toHaveProperty("changes.thinkingLevel");
  expect(rows[0]).toMatchObject({ modelProvider: null, modelId: null, thinkingLevel: null });
  expect(await update({ thinkingLevel: "low" })).toHaveProperty("error");
});

it("refuses unconnected models, unsupported levels, another member's edits and Space locks before writing", async () => {
  const { deps, create, update, rows, updateMany } = fixture();
  expect(await create({ model: "openai-compatible/missing" })).toHaveProperty("error");
  expect(await create({ thinkingLevel: "high" })).toHaveProperty("error");
  expect(rows).toHaveLength(0);
  await create({});
  expect(await update({ thinkingLevel: "high" })).toHaveProperty("error");
  expect(await update({ userId: "other", model: "default" })).toHaveProperty("error");
  expect(await update({ userId: "other", thinkingLevel: "default" })).toHaveProperty("error");
  Object.assign(deps.prisma.bot, {
    findFirst: async () => ({ id: scope.botId, userId: "other", spaceRole: "user" }),
  });
  expect(await update({ model: "default" })).toHaveProperty("error");
  Object.assign(deps.prisma.bot, {
    findFirst: async () => ({ id: scope.botId, userId: scope.userId }),
  });
  Object.assign(deps.prisma.spacePolicy, {
    findUnique: async () => ({ modelProvider: "example", modelId: "fixed" }),
  });
  expect(await update({ model: "large" })).toHaveProperty("error");
  expect(updateMany).not.toHaveBeenCalled();
});

it("resolves schedules on a signed-in deployment CLI only while it belongs to one account", async () => {
  vi.stubEnv("PI_DEFAULT_PROVIDER", "claude-code");
  vi.stubEnv("PI_DEFAULT_MODEL", "fixture-cli");
  vi.stubEnv("PI_DEFAULT_CREDENTIALS", "host");
  const { deps, create, rows, update } = fixture();
  deps.billingEnabled = false;
  deps.deploymentModelConfigured = true;
  const count = vi.fn(async () => 1);
  Object.assign(deps.prisma, { user: { count } });
  const model = "claude-code/fixture-cli";
  expect(await create({ model, thinkingLevel: undefined })).toMatchObject({ ok: true });
  expect(rows[0]).toMatchObject({ modelProvider: "claude-code", modelId: "fixture-cli" });
  count.mockResolvedValue(2);
  expect(await update({ model })).toHaveProperty("error");
});
