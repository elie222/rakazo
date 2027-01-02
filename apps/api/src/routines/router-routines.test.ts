import { createRouterClient } from "@orpc/server";
import type { Actor } from "@rakazo/contracts";
import { Prisma } from "@rakazo/db";
import { describe, expect, it, vi } from "vitest";
import type { RouterDeps } from "../router.js";
import { appHandler, createRouter, handle } from "../router-test-support.js";

describe("routine live Codex model validation", () => {
  it.each(["create", "update"] as const)(
    "saves a listed live-only model on %s and rejects an unlisted id",
    async (operation) => {
      const actor = { userId: "user-1", spaceId: "space-1", email: "user@rakazo.test" };
      const modelId = "gpt-6-luna-latest";
      const stamp = new Date("2026-01-01T00:00:00Z");
      const row = {
        id: "routine-1",
        botId: "bot-1",
        userId: "user-1",
        name: "Check",
        prompt: "Check changes",
        crons: ["0 9 * * *"],
        timezone: "UTC",
        active: false,
        notify: false,
        subscriptions: [] as { kind: string }[],
        messageProvider: null,
        emailSenders: null,
        watch: null,
        modelProvider: null,
        modelId: null,
        thinkingLevel: null,
        lastRunAt: null,
        nextRunAt: null,
        createdAt: stamp,
      };
      const save = vi.fn(async ({ data }: { data: Record<string, unknown> }) => ({
        ...row,
        ...Object.fromEntries(Object.entries(data).filter(([, value]) => value !== undefined)),
      }));
      const read = vi.fn(async () => [
        {
          slug: modelId,
          reasoningEfforts: [],
          supportsImages: true,
          supportsFastTier: false,
        },
      ]);
      const client = createRouterClient(
        createRouter({
          prisma: {
            spaceMember: {
              findMany: vi.fn(async () => [
                {
                  userId: "user-1",
                  member: { user: { name: "Riley", email: "riley@example.test" } },
                },
              ]),
            },
            bot: { findFirst: vi.fn(async () => ({ id: "bot-1", computer: null })) },
            routine: {
              findFirst: vi.fn(async () => row),
              create: save,
              update: save,
              count: vi.fn(async () => 0),
            },
            run: { updateManyAndReturn: vi.fn(async () => []) },
            userModelPreference: { findMany: vi.fn(async () => []) },
            userModelCredential: {
              findMany: vi.fn(async () => [
                {
                  id: "credential-1",
                  provider: "openai-codex",
                  secretId: "secret-1",
                  updatedAt: stamp,
                  createdAt: stamp,
                },
              ]),
            },
            secret: {
              findFirst: vi.fn(async () => ({ id: "secret-1", ciphertext: "fake-cipher" })),
            },
          },
          secrets: {
            load: vi.fn(async () =>
              JSON.stringify({
                type: "oauth",
                access: "fake-access",
                refresh: "fake-refresh",
                expires: Date.now() + 60_000,
                accountId: "acct-test",
              }),
            ),
          },
          jobs: { cancel: vi.fn(async () => undefined) },
          codexCatalog: { read },
          env: { sandboxProvider: "fake" },
        } as unknown as RouterDeps),
        { context: { actor } as never },
      );
      const call = (id: string) =>
        operation === "create"
          ? client.routines.create({
              botId: "bot-1",
              name: "Check",
              prompt: "Check changes",
              crons: ["0 9 * * *"],
              active: false,
              modelProvider: "openai-codex",
              modelId: id,
            })
          : client.routines.update({
              routineId: "routine-1",
              modelProvider: "openai-codex",
              modelId: id,
            });

      await expect(call(modelId)).resolves.toMatchObject({
        modelProvider: "openai-codex",
        modelId,
      });
      expect(read).toHaveBeenCalledWith(
        actor.userId,
        expect.objectContaining({ accountId: "acct-test" }),
        undefined,
      );
      expect(save).toHaveBeenCalledOnce();
      await expect(call("gpt-6-luna-unlisted")).rejects.toMatchObject({
        code: "BAD_REQUEST",
        message: "Unknown model for that provider",
      });
      expect(save).toHaveBeenCalledOnce();
    },
  );
});

describe("routines.list", () => {
  const actor = { userId: "user-1", spaceId: "space-1" };
  const row = (id: string, userId: string) => ({
    id,
    botId: "bot-1",
    spaceId: "space-1",
    userId,
    name: id,
    prompt: "Check changes",
    crons: ["0 9 * * *"],
    timezone: "UTC",
    active: true,
    notify: false,
    subscriptions: [] as { kind: string }[],
    messageProvider: null,
    emailSenders: null,
    modelProvider: null,
    modelId: null,
    thinkingLevel: null,
    watch: null,
    watchState: null,
    lastRunAt: null,
    nextRunAt: null,
    createdAt: new Date("2026-09-01T00:00:00.000Z"),
  });
  const list = async (rows: ReturnType<typeof row>[], names: Record<string, string>) => {
    const findOwners = vi.fn(async ({ where }: { where: { userId: { in: string[] } } }) =>
      where.userId.in
        .filter((userId) => userId in names)
        .map((userId) => ({
          userId,
          member: { user: { name: names[userId], email: `${userId}@example.test` } },
        })),
    );
    const client = createRouterClient(
      createRouter({
        prisma: {
          bot: { findFirst: vi.fn(async () => ({ id: "bot-1", thread: null, computer: null })) },
          routine: { findMany: vi.fn(async () => rows) },
          spaceMember: { findMany: findOwners },
        },
        env: { sandboxProvider: "fake" },
      } as unknown as RouterDeps),
      { context: { actor } as never },
    );
    return { routines: await client.routines.list({ botId: "bot-1" }), findOwners };
  };

  it("lets only a routine's owner change it", async () => {
    const { routines } = await list([row("mine", "user-1"), row("theirs", "user-2")], {
      "user-1": "Riley",
      "user-2": "Dana",
    });
    expect(routines.map(({ id, editable }) => ({ id, editable }))).toEqual([
      { id: "mine", editable: true },
      { id: "theirs", editable: false },
    ]);
    expect(routines[0]).not.toHaveProperty("userId");
  });

  it("says whose accounts each routine runs with, by name and never by id", async () => {
    const { routines, findOwners } = await list(
      [row("mine", "user-1"), row("theirs", "user-2"), row("also-theirs", "user-2")],
      { "user-1": "Riley", "user-2": "Dana" },
    );
    expect(routines.map(({ id, runsAs }) => ({ id, runsAs }))).toEqual([
      { id: "mine", runsAs: { name: "Riley", isViewer: true } },
      { id: "theirs", runsAs: { name: "Dana", isViewer: false } },
      { id: "also-theirs", runsAs: { name: "Dana", isViewer: false } },
    ]);
    expect(JSON.stringify(routines)).not.toContain("user-2");
    // One read of the owners, in the viewer's Space, however many routines there are.
    expect(findOwners).toHaveBeenCalledExactlyOnceWith({
      where: { spaceId: "space-1", userId: { in: ["user-1", "user-2"] } },
      select: {
        userId: true,
        member: { select: { user: { select: { name: true, email: true } } } },
      },
    });
  });

  it("leaves it unnamed when the owner left the Space, and hides an opaque account name", async () => {
    const { routines } = await list(
      [row("gone", "user-9"), row("opaque", "user-2"), row("blank", "user-3")],
      { "user-2": "c4kd9x2m1p0q8r7s6t5u4v3w2", "user-3": "  " },
    );
    expect(routines.map(({ id, runsAs }) => ({ id, runsAs }))).toEqual([
      { id: "gone", runsAs: null },
      { id: "opaque", runsAs: { name: "Member", isViewer: false } },
      { id: "blank", runsAs: { name: "Member", isViewer: false } },
    ]);
  });

  it("never shows an account's email address as its name", async () => {
    for (const name of ["user-2@example.test", "Dana <USER-2@example.test>"]) {
      const { routines } = await list([row("theirs", "user-2")], { "user-2": name });
      expect(routines[0]?.runsAs).toEqual({ name: "Member", isViewer: false });
      expect(JSON.stringify(routines).toLowerCase()).not.toContain("example.test");
    }
  });

  it("answers a new routine with who it runs as", async () => {
    const created = row("new", "user-1");
    const client = createRouterClient(
      createRouter({
        prisma: {
          bot: { findFirst: vi.fn(async () => ({ id: "bot-1", thread: null, computer: null })) },
          routine: { create: vi.fn(async () => created), count: vi.fn(async () => 0) },
          spaceMember: {
            findMany: vi.fn(async () => [
              { userId: "user-1", member: { user: { name: "Riley", email: "r@example.test" } } },
            ]),
          },
        },
        jobs: { enqueue: vi.fn(async () => undefined) },
        env: { sandboxProvider: "fake" },
      } as unknown as RouterDeps),
      { context: { actor } as never },
    );
    const saved = await client.routines.create({
      botId: "bot-1",
      name: "new",
      prompt: "p",
      crons: ["0 9 * * *"],
    });
    expect(saved.runsAs).toEqual({ name: "Riley", isViewer: true });
  });

  it("reads nothing for a bot without routines", async () => {
    const { routines, findOwners } = await list([], {});
    expect(routines).toEqual([]);
    expect(findOwners).not.toHaveBeenCalled();
  });
});

describe("routines.update", () => {
  const actor = {
    spaceId: "space-1",
    userId: "user-1",
    email: "user@rakazo.test",
    isDeploymentOwner: true,
  } satisfies Actor;
  const routine = {
    id: "routine-1",
    botId: "bot-1",
    spaceId: "space-1",
    userId: "user-1",
    name: "Later",
    prompt: "say done",
    crons: ["@once"],
    timezone: "UTC",
    active: false,
    notify: false,
    subscriptions: [] as { kind: string }[],
    messageProvider: null,
    emailSenders: null,
    watch: null,
    modelProvider: null,
    modelId: null,
    thinkingLevel: null,
    lastRunAt: null,
    nextRunAt: null,
    createdAt: new Date("2026-09-01T00:00:00.000Z"),
  };

  function fixture(
    botArchived: boolean,
    archivedBeforeWrite = false,
    model: Record<string, unknown> = {},
  ) {
    const savedRoutine: Record<string, unknown> = { ...routine, ...model };
    const update = vi.fn(
      async (args: { where: Record<string, unknown>; data: Record<string, unknown> }) => {
        if (archivedBeforeWrite) throw Object.assign(new Error("not found"), { code: "P2025" });
        return {
          ...savedRoutine,
          ...Object.fromEntries(
            Object.entries(args.data).filter(([, value]) => value !== undefined),
          ),
        };
      },
    );
    const enqueue = vi.fn(async () => undefined);
    const cancel = vi.fn(async () => undefined);
    const prisma = {
      space: { findFirst: async () => null, findUnique: async () => null },
      connection: { findMany: async () => [] },
      spacePolicy: { findUnique: async () => null },
      spaceMember: {
        findMany: vi.fn(async () => [
          { userId: "user-1", member: { user: { name: "Riley", email: "riley@example.test" } } },
        ]),
      },
      secret: { findFirst: vi.fn(async () => null) },
      userModelPreference: {
        findMany: vi.fn(async () => []),
        findFirst: vi.fn(async () => ({ id: "preference-1" })),
      },
      userModelCredential: {
        findMany: vi.fn(async () => [
          {
            id: "credential-1",
            provider: "openai-compatible",
            apiKey: "fake-key",
            userId: actor.userId,
          },
        ]),
      },
      routine: {
        findFirst: vi.fn(async (args: { where: { bot?: { archivedAt: null } } }) =>
          botArchived && args.where.bot?.archivedAt === null ? null : savedRoutine,
        ),
        update,
        count: vi.fn(async () => 0),
      },
      bot: {
        findFirst: vi.fn(async () =>
          botArchived ? null : { id: "bot-1", thread: { id: "thread-1" }, computer: null },
        ),
      },
    };
    const handler = appHandler({
      connectors: {
        discoverTools: async () => [
          {
            name: "list_items",
            readOnly: true,
            route: { connectorId: "installed", resourceId: "first", toolName: "list_items" },
          },
        ],
      },
      prisma,
      env: { sandboxProvider: "fake" },
      events: { append: vi.fn(async () => undefined) },
      jobs: { enqueue, cancel },
    } as unknown as RouterDeps);
    const call = (patch: Record<string, unknown> = {}) =>
      handle(
        handler,
        new Request("http://127.0.0.1/rpc/routines/update", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({
            json: {
              routineId: "routine-1",
              active: true,
              runAt: new Date(Date.now() + 60_000).toISOString(),
              ...patch,
            },
          }),
        }),
        { prefix: "/rpc", context: { actor } },
      );
    return { update, enqueue, cancel, call, findFirst: prisma.routine.findFirst };
  }

  it("refuses to re-arm a routine on an archived bot without writing", async () => {
    const { update, enqueue, call } = fixture(true);
    const response = await call();
    expect(response.status).toBe(404);
    expect(update).not.toHaveBeenCalled();
    expect(enqueue).not.toHaveBeenCalled();
  });

  it("re-arms a routine on an active bot", async () => {
    const { update, enqueue, call } = fixture(false);
    const response = await call();
    expect(response.status).toBe(200);
    expect(update).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { id: "routine-1", bot: { archivedAt: null }, nextRunAt: null, active: false },
        data: expect.objectContaining({ active: true }),
      }),
    );
    expect(enqueue).toHaveBeenCalledOnce();
  });

  it("does not re-arm when the bot is archived between the read and the write", async () => {
    const { enqueue, call, findFirst } = fixture(false, true);
    findFirst.mockResolvedValueOnce(routine).mockResolvedValueOnce(null);
    const response = await call();
    expect(response.status).toBe(404);
    expect(enqueue).not.toHaveBeenCalled();
  });

  it("refuses another member's change to what a routine does", async () => {
    const { call, update } = fixture(false, false, { userId: "user-2" });
    expect((await call({ name: "Renamed", active: undefined, runAt: undefined })).status).toBe(403);
    expect(update).not.toHaveBeenCalled();
  });

  it("lets another member turn a routine off without taking it over", async () => {
    const { call, update } = fixture(false, false, { userId: "user-2" });
    const response = await call({ active: false, runAt: undefined });
    expect(response.status).toBe(200);
    const data = update.mock.calls[0]![0].data;
    expect(data).not.toHaveProperty("userId");
    expect(data).not.toHaveProperty("watchState");
    expect(data.active).toBe(false);
  });

  it("keeps each trigger's condition until that trigger goes, and refuses one without it", async () => {
    const limited = {
      crons: ["0 9 * * *"],
      active: true,
      nextRunAt: new Date(Date.now() + 60_000),
      subscriptions: [
        { kind: "webhook", contains: ["invoice"] },
        { kind: "git", contains: ["release"] },
      ],
    };
    const edit = { active: undefined, runAt: undefined };
    const renamed = fixture(false, false, limited);
    expect((await renamed.call({ ...edit, name: "Renamed" })).status).toBe(200);
    expect(renamed.update.mock.calls[0]![0].data.eventFilters).toBeUndefined();

    const unhooked = fixture(false, false, limited);
    expect((await unhooked.call({ ...edit, webhookEnabled: false })).status).toBe(200);
    expect(unhooked.update.mock.calls[0]![0].data.subscriptions).toEqual([
      { kind: "git", contains: ["release"] },
    ]);
    const refused = fixture(false, false, limited);
    const email = { email: { contains: ["invoice"] } };
    expect((await refused.call({ ...edit, eventFilters: email })).status).toBe(400);
    expect(refused.update).not.toHaveBeenCalled();
  });

  it("preserves app and Space events on a legacy edit and honors an explicit replacement", async () => {
    const app = {
      kind: "app",
      provider: "example",
      app: "calendar",
      event: "created",
      accountId: "account",
      config: { folder: "team" },
    };
    const topic = { kind: "event", topic: "build", contains: ["deploy"] };
    const saved = { crons: ["0 9 * * *"], subscriptions: [{ kind: "webhook" }, topic, app] };
    const legacy = fixture(false, false, saved);
    const edit = { active: undefined, runAt: undefined, webhookEnabled: false };
    expect((await legacy.call(edit)).status).toBe(200);
    expect(legacy.update.mock.calls[0]![0].data.subscriptions).toEqual([topic, app]);
    const stale = fixture(false, false, saved);
    expect(
      (
        await stale.call({
          ...edit,
          subscriptions: [],
          expectedSubscriptions: [{ kind: "webhook" }, topic],
        })
      ).status,
    ).toBe(409);
    expect(stale.update).not.toHaveBeenCalled();
    const replacement = fixture(false, false, saved);
    expect(
      (await replacement.call({ ...edit, subscriptions: [], webhookEnabled: true })).status,
    ).toBe(200);
    expect(replacement.update.mock.calls[0]![0].data.subscriptions).toEqual([]);
    expect(replacement.update.mock.calls[0]![0].where.subscriptions).toEqual({
      equals: saved.subscriptions,
    });
  });

  it("pauses, renames or clears a change trigger whose settings no longer read", async () => {
    // The watch tick pauses such a routine; the owner must still be able to edit or fix it.
    const broken = {
      crons: [],
      active: true,
      nextRunAt: new Date(Date.now() + 60_000),
      subscriptions: [{ kind: "webhook", contains: ["deploy"] }],
      watch: { kind: "teleport", filter: { contains: ["refund"] } },
    };
    const edit = { active: undefined, runAt: undefined };
    for (const patch of [{ active: false }, { name: "Renamed" }]) {
      const { call, update } = fixture(false, false, broken);
      expect((await call({ ...edit, ...patch })).status).toBe(200);
      const data = update.mock.calls[0]![0].data;
      expect(data).not.toHaveProperty("watch");
      expect(data.eventFilters).toBeUndefined();
      if ("name" in patch) expect(data).not.toHaveProperty("nextRunAt");
    }

    const cleared = fixture(false, false, broken);
    expect((await cleared.call({ ...edit, watch: null })).status).toBe(200);
    expect(cleared.update.mock.calls[0]![0].data.watch).toEqual(Prisma.DbNull);
    // Turned back on after the watch tick paused it, it checks again so the tick can report it.
    const resumed = fixture(false, false, { ...broken, active: false, nextRunAt: null });
    expect((await resumed.call({ runAt: undefined })).status).toBe(200);
    expect(resumed.update.mock.calls[0]![0].data.nextRunAt).toBeInstanceOf(Date);

    const ending = fixture(false, false, {
      ...broken,
      subscriptions: [],
      endsAt: new Date(Date.now() + 86_400_000),
    });
    expect((await ending.call({ ...edit, name: "Renamed" })).status).toBe(200);

    const scheduled = fixture(false, false, broken);
    expect((await scheduled.call({ ...edit, crons: ["0 9 * * *"] })).status).toBe(400);
    expect(scheduled.update).not.toHaveBeenCalled();
  });

  it("keeps its watch baseline when the owner edits it", async () => {
    const { call, update } = fixture(false);
    expect((await call({ name: "Renamed" })).status).toBe(200);
    expect(update.mock.calls[0]![0].data).not.toHaveProperty("watchState");
  });

  it("keeps a restock watch's last stock until it watches another page or variant", async () => {
    const restock = {
      kind: "restock",
      url: "https://shop.example.com/boots",
      variant: "Blue / M",
      everyMinutes: 30,
      loud: false,
    };
    const watching = {
      crons: [],
      active: true,
      nextRunAt: new Date(Date.now() + 60_000),
      watch: restock,
      watchState: { restock: { lastKnownAvailability: "unavailable" } },
    };
    const edit = { active: undefined, runAt: undefined };
    const saved = async (watch: Record<string, unknown>) => {
      const { call, update } = fixture(false, false, watching);
      expect((await call({ ...edit, watch: { ...restock, ...watch } })).status).toBe(200);
      return update.mock.calls[0]![0].data;
    };
    expect(await saved({ everyMinutes: 60 })).not.toHaveProperty("watchState");
    expect(await saved({ loud: true })).not.toHaveProperty("watchState");
    expect((await saved({ url: "https://shop.example.com/hats" })).watchState).toBe(Prisma.DbNull);
    expect((await saved({ variant: "Red / L" })).watchState).toBe(Prisma.DbNull);
  });

  it("binds a replacement tool before the first scheduled check", async () => {
    const { call, update } = fixture(false, false, {
      crons: [],
      watch: { kind: "tool", tool: "list_old", installId: "old" },
    });
    const watch = { kind: "tool", tool: "list_items", everyMinutes: 30 };
    expect((await call({ runAt: undefined, watch })).status).toBe(200);
    expect(update.mock.calls[0]![0].data.watch).toMatchObject({ installId: "first" });
  });

  it("re-arms a watch when its condition changes without clearing the last reading", async () => {
    const nextRunAt = new Date(Date.now() + 60_000);
    const { call, update } = fixture(false, false, {
      crons: [],
      active: true,
      nextRunAt,
      watch: {
        kind: "tool",
        tool: "list_items",
        track: ["id", "status"],
        filter: { contains: ["invoice"] },
      },
    });
    expect(
      (await call({ runAt: undefined, eventFilters: { watch: { contains: ["refund"] } } })).status,
    ).toBe(200);
    const [{ where, data }] = update.mock.calls[0]!;
    expect(where.nextRunAt).toEqual(nextRunAt);
    expect(data.nextRunAt).toBeInstanceOf(Date);
    expect(data.nextRunAt).not.toEqual(nextRunAt);
    expect(data).not.toHaveProperty("watchState");
    expect(data.watch).toMatchObject({ filter: { contains: ["refund"] } });
  });

  it("treats a nested watch filter edit as a recheck without losing the cursor", async () => {
    const watch = {
      kind: "mcp",
      mcpEvent: { serverId: "server", name: "build" },
      everyMinutes: 15,
      loud: false,
    };
    const { call, update } = fixture(false, false, {
      crons: [],
      watch,
      active: true,
      nextRunAt: new Date(Date.now() + 60_000),
    });
    const filter = { contains: ["failed"] };
    expect((await call({ runAt: undefined, watch: { ...watch, filter } })).status).toBe(200);
    const data = update.mock.calls[0]![0].data;
    expect(data.watch).toMatchObject({ filter });
    expect(data.nextRunAt).toBeInstanceOf(Date);
    expect(data).not.toHaveProperty("watchState");
    expect(data).not.toHaveProperty("subscriptions");
  });

  const ownModel = {
    modelProvider: "openai-compatible",
    modelId: "old-model",
    thinkingLevel: "high",
  };

  it("leaves model columns out of unrelated updates", async () => {
    const { call, update } = fixture(false, false, ownModel);
    expect((await call({ name: "Renamed", active: undefined, runAt: undefined })).status).toBe(200);
    expect(update).toHaveBeenCalledWith(
      expect.objectContaining({ where: { id: "routine-1", bot: { archivedAt: null } } }),
    );
    const data = update.mock.calls[0]![0].data;
    for (const column of ["modelProvider", "modelId", "thinkingLevel"])
      expect(data).not.toHaveProperty(column);
  });

  it.each(["modelProvider", "modelId", "thinkingLevel"])(
    "rejects a partial model patch when %s changes before the write",
    async (column) => {
      const { call, update, enqueue } = fixture(false, false, ownModel);
      update.mockImplementationOnce(async (args) => {
        const current: Record<string, unknown> = { ...ownModel, [column]: "concurrent-choice" };
        expect(args.where).toMatchObject(ownModel);
        if (args.where[column] !== current[column]) {
          throw Object.assign(new Error("not found"), { code: "P2025" });
        }
        throw new Error("Concurrent model change was not guarded");
      });
      expect((await call({ thinkingLevel: "low" })).status).toBe(409);
      expect(enqueue).not.toHaveBeenCalled();
    },
  );

  it("returns not found if a model update races with a parent archive", async () => {
    const { call, findFirst } = fixture(false, true, ownModel);
    findFirst.mockResolvedValueOnce({ ...routine, ...ownModel }).mockResolvedValueOnce(null);
    expect((await call({ thinkingLevel: "low" })).status).toBe(404);
  });

  it("merges a model-id-only patch with the saved provider and clears old thinking", async () => {
    const { call, update } = fixture(false, false, ownModel);
    expect((await call({ modelId: "new-model" })).status).toBe(200);
    expect(update.mock.calls[0]![0].data).toMatchObject({
      modelProvider: "openai-compatible",
      modelId: "new-model",
      thinkingLevel: null,
    });
  });

  it("merges a provider-only patch with the saved model and clears old thinking", async () => {
    const { call, update } = fixture(false, false, { ...ownModel, modelProvider: "openrouter" });
    expect((await call({ modelProvider: "openai-compatible" })).status).toBe(200);
    expect(update.mock.calls[0]![0].data).toMatchObject({
      modelProvider: "openai-compatible",
      modelId: "old-model",
      thinkingLevel: null,
    });
  });

  it("keeps thinking when the saved Azure provider alias is canonicalized", async () => {
    const { call, update } = fixture(false, false, {
      modelProvider: "azure-openai-responses",
      modelId: "gpt-4o",
      thinkingLevel: "high",
    });
    expect((await call({ modelProvider: "azure", modelId: "gpt-4o" })).status).toBe(200);
    expect(update.mock.calls[0]![0].data).toMatchObject({
      modelProvider: "azure",
      modelId: "gpt-4o",
      thinkingLevel: "high",
    });
  });

  it("keeps an explicitly supplied thinking level when changing models", async () => {
    const { call, update } = fixture(false, false, ownModel);
    expect((await call({ modelId: "new-model", thinkingLevel: "low" })).status).toBe(200);
    expect(update.mock.calls[0]![0].data).toMatchObject({ thinkingLevel: "low" });
  });

  it("rejects a partial patch whose resulting model is incomplete", async () => {
    const { call, update } = fixture(false, false, ownModel);
    expect((await call({ modelId: null })).status).toBe(400);
    expect(update).not.toHaveBeenCalled();
  });

  it("rejects thinking without a resulting model", async () => {
    const { call, update } = fixture(false);
    expect((await call({ thinkingLevel: "high" })).status).toBe(400);
    expect(update).not.toHaveBeenCalled();
  });

  const recurring = {
    crons: ["0 9 * * *"],
    active: true,
    nextRunAt: new Date("2026-09-02T09:00:00.000Z"),
  };

  it("renames a routine on its last run without resuming its schedule", async () => {
    const { call, update } = fixture(false, false, {
      ...recurring,
      nextRunAt: null,
      endsAt: new Date(Date.now() + 60 * 60_000),
    });
    expect((await call({ name: "Renamed", runAt: undefined })).status).toBe(200);
    expect(update.mock.calls[0]![0].data).not.toHaveProperty("nextRunAt");
  });

  it("resumes a routine on its last run when its end is removed", async () => {
    const { call, update, enqueue } = fixture(false, false, {
      ...recurring,
      nextRunAt: null,
      endsAt: new Date(Date.now() + 60 * 60_000),
    });
    expect((await call({ endsAt: null, runAt: undefined })).status).toBe(200);
    expect(update.mock.calls[0]![0].data).toMatchObject({
      endsAt: null,
      nextRunAt: expect.any(Date),
    });
    expect(enqueue).toHaveBeenCalledOnce();
  });

  it("leaves the schedule alone when an edit does not change it", async () => {
    const { call, update, enqueue } = fixture(false, false, recurring);
    expect((await call({ name: "Renamed", runAt: undefined })).status).toBe(200);
    expect(update.mock.calls[0]![0].data).not.toHaveProperty("nextRunAt");
    expect(update.mock.calls[0]![0].where).not.toHaveProperty("nextRunAt");
    expect(enqueue).not.toHaveBeenCalled();
  });

  it("saves an end and refuses one that leaves the routine no run", async () => {
    const { call, update } = fixture(false, false, recurring);
    const endsAt = "2031-01-01T00:00:00.000Z";
    expect((await call({ endsAt, runAt: undefined })).status).toBe(200);
    expect(update.mock.calls[0]![0].data).toMatchObject({ endsAt: new Date(endsAt) });
    const refused = await call({ endsAt: "2026-01-01T00:00:00.000Z", runAt: undefined });
    expect(refused.status).toBe(400);
    expect(update).toHaveBeenCalledTimes(1);
  });

  it("keeps a schedule that a concurrent enable armed while renaming", async () => {
    const armedAt = new Date("2026-09-02T09:00:00.000Z");
    const { call, update, enqueue, cancel } = fixture(false, false, {
      crons: ["0 9 * * *"],
    });
    // The enable commits between the read and the write, so the row the
    // update returns already carries the schedule it armed. The rename must
    // keep that schedule instead of cancelling the armed wakeup.
    update.mockImplementationOnce(
      async (args: { where: Record<string, unknown>; data: Record<string, unknown> }) => ({
        ...routine,
        crons: ["0 9 * * *"],
        active: true,
        nextRunAt: armedAt,
        ...Object.fromEntries(Object.entries(args.data).filter(([, value]) => value !== undefined)),
      }),
    );
    const response = await call({ name: "Renamed", active: undefined, runAt: undefined });
    expect(response.status).toBe(200);
    expect(update.mock.calls[0]![0].data).not.toHaveProperty("nextRunAt");
    expect(update.mock.calls[0]![0].where).not.toHaveProperty("nextRunAt");
    expect(cancel).not.toHaveBeenCalled();
    expect(enqueue).toHaveBeenCalledTimes(1);
    expect(enqueue).toHaveBeenCalledWith({
      name: "routine.wakeup",
      payload: { routineId: "routine-1", scheduledFor: armedAt.toISOString() },
      availableAt: armedAt,
      replaceKey: "routine:routine-1",
    });
    await expect(response.json()).resolves.toMatchObject({
      json: { name: "Renamed", active: true, nextRunAt: armedAt.toISOString() },
    });
  });

  it("rejects a schedule change when an enable landed after the read", async () => {
    // The editor omits an unchanged on/off; the new schedule was computed for a paused routine.
    const { call, update, enqueue } = fixture(false, false, { crons: ["0 9 * * *"] });
    update.mockImplementationOnce(async (args) => {
      expect(args.where).toMatchObject({ active: false });
      throw Object.assign(new Error("not found"), { code: "P2025" });
    });
    expect(
      (await call({ crons: ["0 10 * * *"], active: undefined, runAt: undefined })).status,
    ).toBe(409);
    expect(enqueue).not.toHaveBeenCalled();
  });

  it("rejects an explicit on/off when a disable landed after the read", async () => {
    // The editor sends `active` with every save. A disable that commits between the read and
    // the write must not be undone by a rename that still says "on".
    const { call, update, enqueue, cancel } = fixture(false, false, recurring);
    update.mockImplementationOnce(async (args) => {
      expect(args.where).toMatchObject({ active: true });
      throw Object.assign(new Error("not found"), { code: "P2025" });
    });
    expect((await call({ name: "Renamed", active: true, runAt: undefined })).status).toBe(409);
    expect(enqueue).not.toHaveBeenCalled();
    expect(cancel).not.toHaveBeenCalled();
  });

  it("rejects a schedule change when the routine fired after the read", async () => {
    const { call, update, enqueue } = fixture(false, false, recurring);
    update.mockImplementationOnce(async (args) => {
      expect(args.where).toMatchObject({ nextRunAt: recurring.nextRunAt });
      throw Object.assign(new Error("not found"), { code: "P2025" });
    });
    expect((await call({ crons: ["0 10 * * *"], runAt: undefined })).status).toBe(409);
    expect(enqueue).not.toHaveBeenCalled();
  });
});

describe("routines.remove", () => {
  function fixture() {
    const routine = { id: "routine-1", botId: "bot-1", spaceId: "space-1", userId: "user-a" };
    const remove = vi.fn(async () => routine);
    const cancel = vi.fn(async () => undefined);
    const router = createRouter({
      prisma: {
        bot: {
          findFirst: vi.fn(async ({ where }: { where: { id?: string; spaceId?: string } }) =>
            where.id === routine.botId && where.spaceId === routine.spaceId
              ? {
                  id: routine.botId,
                  userId: routine.userId,
                  conversationMode: "shared",
                  access: "space",
                  spaceRole: "editor",
                }
              : null,
          ),
        },
        routine: {
          findFirst: vi.fn(async ({ where }: { where: Record<string, unknown> }) =>
            Object.entries(where).every(
              ([key, value]) =>
                // The visibility filter is checked against real rows in the Postgres suites.
                key === "AND" || routine[key as keyof typeof routine] === value,
            )
              ? routine
              : null,
          ),
          delete: remove,
        },
      },
      env: { sandboxProvider: "fake" },
      jobs: { cancel },
    } as unknown as RouterDeps);
    const as = (userId: string, spaceId = "space-1") =>
      createRouterClient(router, {
        context: { actor: { spaceId, userId } } as never,
      });
    return { as, remove, cancel };
  }

  it("lets another Space member delete a routine, but nobody outside the Space", async () => {
    const { as, remove, cancel } = fixture();
    await expect(
      as("user-c", "space-2").routines.remove({ routineId: "routine-1" }),
    ).rejects.toThrow();
    expect(remove).not.toHaveBeenCalled();
    await expect(as("user-b").routines.remove({ routineId: "routine-1" })).resolves.toEqual({
      ok: true,
    });
    expect(cancel).toHaveBeenCalledOnce();
  });

  it("deletes the owner's routine", async () => {
    const { as, remove, cancel } = fixture();
    await expect(as("user-a").routines.remove({ routineId: "routine-1" })).resolves.toEqual({
      ok: true,
    });
    expect(remove).toHaveBeenCalledWith({ where: { id: "routine-1" } });
    expect(cancel).toHaveBeenCalledOnce();
  });
});

describe("routine watch creation boundaries", () => {
  const actor = {
    spaceId: "space-1",
    userId: "user-1",
    email: "user@rakazo.test",
    isDeploymentOwner: true,
  } satisfies Actor;

  function fixture() {
    const create = vi.fn();
    const update = vi.fn();
    const findBot = vi.fn(async () => ({ id: "bot-1", computer: { scope: "team" } }));
    const findRoutine = vi.fn(async () => ({
      id: "routine-1",
      botId: "bot-1",
      userId: "user-1",
      crons: [],
      subscriptions: [],
      watch: null,
    }));
    const deps = {
      prisma: {
        bot: { findFirst: findBot },
        routine: { findFirst: findRoutine, create, update },
      },
      env: { sandboxProvider: "fake" },
    } as unknown as RouterDeps;
    const client = createRouterClient(createRouter(deps), { context: { actor } as never });
    const handler = appHandler(deps);
    /** What the app answers, for the create and then the update of a routine with this watch. */
    const answers = async (watch: Record<string, unknown>) => {
      const calls = [
        ["create", { botId: "bot-1", name: "Check", prompt: "Check changes", watch }],
        ["update", { routineId: "routine-1", watch }],
      ] as const;
      const responses = [];
      for (const [procedure, json] of calls) {
        const response = await handle(
          handler,
          new Request(`http://127.0.0.1/rpc/routines/${procedure}`, {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: JSON.stringify({ json }),
          }),
          { prefix: "/rpc", context: { actor } },
        );
        responses.push({ status: response.status, body: await response.text() });
      }
      return responses;
    };
    return { client, create, update, findBot, findRoutine, answers };
  }

  it("rejects team file escapes on create and update before writing", async () => {
    const { client, create, update } = fixture();
    const watch = { kind: "files" as const, paths: ["/etc"], everyMinutes: 5, loud: false };
    await expect(
      client.routines.create({ botId: "bot-1", name: "Check", prompt: "Check changes", watch }),
    ).rejects.toMatchObject({
      code: "BAD_REQUEST",
      message: expect.stringContaining("inside the bot's folder"),
    });
    await expect(client.routines.update({ routineId: "routine-1", watch })).rejects.toMatchObject({
      code: "BAD_REQUEST",
      message: expect.stringContaining("inside the bot's folder"),
    });
    expect(create).not.toHaveBeenCalled();
    expect(update).not.toHaveBeenCalled();
  });

  it("answers a watched path outside the bot's folder as the caller's to fix", async () => {
    const { answers, create, update } = fixture();
    const watch = { kind: "files", paths: ["/etc"], everyMinutes: 5, loud: false };
    for (const { status, body } of await answers(watch)) {
      expect(status).toBe(400);
      expect(JSON.parse(body).json).toMatchObject({
        code: "BAD_REQUEST",
        message: "The watched path must stay inside the bot's folder.",
      });
    }
    expect(create).not.toHaveBeenCalled();
    expect(update).not.toHaveBeenCalled();
  });

  it("reports a failure to check the watch as a server fault, without its message", async () => {
    const { answers, create, update, findBot } = fixture();
    findBot.mockResolvedValue({ id: "bot-1", computer: { scope: "mainframe" } });
    const watch = { kind: "files", paths: ["notes"], everyMinutes: 5, loud: false };
    for (const { status, body } of await answers(watch)) {
      expect(status).toBe(500);
      expect(body).not.toContain("mainframe");
    }
    expect(create).not.toHaveBeenCalled();
    expect(update).not.toHaveBeenCalled();
  });

  it("uses the space boundary before creating or changing a command watch", async () => {
    const { client, create, update, findBot, findRoutine } = fixture();
    findBot.mockResolvedValueOnce(null as never);
    const watch = {
      kind: "command" as const,
      command: "echo changed",
      everyMinutes: 5,
      loud: false,
    };
    await expect(
      client.routines.create({ botId: "bot-1", name: "Check", prompt: "Check changes", watch }),
    ).rejects.toBeDefined();
    expect(findBot).toHaveBeenCalledWith(
      expect.objectContaining({
        where: expect.objectContaining({ spaceId: actor.spaceId }),
      }),
    );
    findRoutine.mockResolvedValueOnce(null as never);
    await expect(client.routines.update({ routineId: "routine-1", watch })).rejects.toMatchObject({
      code: "NOT_FOUND",
    });
    expect(findRoutine).toHaveBeenCalledWith(
      expect.objectContaining({
        where: expect.objectContaining({ spaceId: actor.spaceId }),
      }),
    );
    expect(create).not.toHaveBeenCalled();
    expect(update).not.toHaveBeenCalled();
  });
});

describe("creator-only inbound event triggers", () => {
  function fixture(botOwner: string, caller: string, routineOwner = caller) {
    const saved = (data: Record<string, unknown>) => ({
      id: "routine-1",
      spaceId: "space-1",
      botId: "bot-1",
      userId: routineOwner,
      name: "Inbound",
      prompt: "Handle event.",
      crons: [],
      timezone: "UTC",
      active: true,
      notify: false,
      subscriptions: [] as { kind: string }[],
      messageProvider: null,
      emailSenders: null,
      watch: null,
      nextRunAt: null,
      lastRunAt: null,
      endsAt: null,
      maxRuns: null,
      runsCompleted: 0,
      modelProvider: null,
      modelId: null,
      thinkingLevel: null,
      threadId: null,
      createdAt: new Date("2026-01-01T00:00:00Z"),
      updatedAt: new Date("2026-01-01T00:00:00Z"),
      ...Object.fromEntries(Object.entries(data).filter(([, value]) => value !== undefined)),
    });
    const create = vi.fn(async ({ data }: { data: Record<string, unknown> }) => saved(data));
    const update = vi.fn(async ({ data }: { data: Record<string, unknown> }) => saved(data));
    const existing = saved({ crons: ["0 9 * * *"] });
    const deps = {
      prisma: {
        spaceMember: { findMany: vi.fn(async () => []) },
        spacePolicy: { findUnique: async () => null },
        bot: {
          findFirst: vi.fn(async () => ({
            id: "bot-1",
            spaceId: "space-1",
            userId: botOwner,
            archivedAt: null,
            thread: { id: "thread-1" },
          })),
        },
        botEmailAddress: {
          findUnique: vi.fn(async () => ({ name: "scout" })),
        },
        routine: {
          findFirst: vi.fn(async () => existing),
          create,
          update,
          count: vi.fn(async () => 0),
        },
        run: { updateManyAndReturn: vi.fn(async () => []) },
      },
      env: { sandboxProvider: "fake", inboundEmailDomain: "bots.rakazo.test" },
      events: { append: vi.fn(async () => undefined) },
      jobs: { enqueue: vi.fn(), cancel: vi.fn() },
    } as unknown as RouterDeps;
    const actor = {
      spaceId: "space-1",
      userId: caller,
      email: `${caller}@rakazo.test`,
      isDeploymentOwner: false,
    } satisfies Actor;
    const client = createRouterClient(createRouter(deps), { context: { actor } as never });
    return { client, create, update, existing, deps };
  }

  it.skipIf(process.platform !== "linux").each(["create", "update"] as const)(
    "rejects a stale personal model on timer %s",
    async (operation) => {
      const { client, create, update, existing, deps } = fixture("owner", "owner");
      const model = { modelProvider: "antigravity-cli", modelId: "personal" };
      const login = {
        id: "login",
        userId: "owner",
        provider: model.modelProvider,
        secretId: "secret",
      };
      const secret = { kind: "cli", profileId: "profile", enabledModelIds: [model.modelId] };
      const tx = {
        routine: deps.prisma.routine,
        $executeRaw: vi.fn(async () => (operation === "create" ? 0 : 1)),
        $queryRaw: vi.fn(async () => (operation === "update" ? [] : [{ id: login.secretId }])),
      };
      Object.assign(deps.prisma, {
        deploymentSettings: { findUnique: async () => null },
        userModelPreference: { findMany: async () => [] },
        userModelCredential: { findMany: async () => [login] },
        secret: { findFirst: async () => ({ ciphertext: "fixture" }) },
        $transaction: (write: (client: typeof tx) => Promise<unknown>) => write(tx),
      });
      Object.assign(deps, { secrets: { load: async () => JSON.stringify(secret) } });
      vi.stubEnv("RAKAZO_CLI_PROFILE_ROOT", "/fixture");
      try {
        const save =
          operation === "create"
            ? client.routines.create({
                botId: existing.botId,
                name: "Timer",
                prompt: "Check",
                crons: existing.crons,
                ...model,
              })
            : client.routines.update({ routineId: existing.id, ...model });
        await expect(save).rejects.toMatchObject({ code: "CONFLICT" });
        expect(tx.$executeRaw).toHaveBeenCalledWith(
          expect.anything(),
          login.id,
          login.userId,
          login.secretId,
        );
        expect(create).not.toHaveBeenCalled();
        expect(update).not.toHaveBeenCalled();
      } finally {
        vi.unstubAllEnvs();
      }
    },
  );

  it.skipIf(process.platform !== "linux")(
    "rejects a personal model and a webhook whichever is added last",
    async () => {
      const { client, update, existing } = fixture("owner", "owner");
      const model = { modelProvider: "antigravity-cli", modelId: "personal" };
      vi.stubEnv("RAKAZO_CLI_PROFILE_ROOT", "/fixture");
      try {
        Object.assign(existing, { crons: [], subscriptions: [{ kind: "webhook" }] });
        await expect(client.routines.update({ routineId: existing.id, ...model })).rejects.toThrow(
          "Choose a different model",
        );
        Object.assign(existing, { crons: ["0 9 * * *"], subscriptions: [], ...model });
        await expect(
          client.routines.update({ routineId: existing.id, webhookEnabled: true }),
        ).rejects.toThrow("Choose a different model");
        expect(update).not.toHaveBeenCalled();
      } finally {
        vi.unstubAllEnvs();
      }
    },
  );

  function personalBotFixture() {
    const result = fixture("owner", "owner");
    Object.assign(result.deps.prisma.bot, {
      findFirst: async () => ({
        id: "bot-1",
        spaceId: "space-1",
        userId: "owner",
        archivedAt: null,
        modelProvider: "antigravity-cli",
        modelId: "personal",
        thread: { id: "thread-1" },
      }),
    });
    return result;
  }

  it
    .skipIf(process.platform !== "linux")
    .each([
      { kind: "webhook" },
      { kind: "git" },
      { kind: "email", senders: "owner" },
      { kind: "chat", provider: "slack" },
      { kind: "event", topic: "record.created" },
      { kind: "app", provider: "fake", app: "mail", event: "message.received", accountId: "acc-1" },
    ] as const)(
    "rejects a personal model for a canonical $kind subscription",
    async (subscription) => {
      const { client, create, update, existing, deps } = personalBotFixture();
      Object.assign(deps.prisma, {
        externalTriggerAccount: {
          findMany: async () => [{ id: "acc-1", provider: "fake", app: "mail" }],
        },
      });
      const subscriptions = [subscription];
      vi.stubEnv("RAKAZO_CLI_PROFILE_ROOT", "/fixture");
      try {
        await expect(
          client.routines.create({
            botId: "bot-1",
            name: "Inbound",
            prompt: "Handle event.",
            active: true,
            subscriptions,
          }),
        ).rejects.toThrow("Choose a different model");
        await expect(
          client.routines.update({ routineId: existing.id, subscriptions }),
        ).rejects.toThrow("Choose a different model");
        expect(create).not.toHaveBeenCalled();
        expect(update).not.toHaveBeenCalled();
      } finally {
        vi.unstubAllEnvs();
      }
    },
  );

  it.skipIf(process.platform !== "linux")(
    "creates a paused webhook inheriting a personal model but rejects activation",
    async () => {
      const { client, create, update, existing } = personalBotFixture();
      vi.stubEnv("RAKAZO_CLI_PROFILE_ROOT", "/fixture");
      try {
        const input = {
          botId: "bot-1",
          name: "Inbound",
          prompt: "Handle event.",
          webhookEnabled: true,
        };
        const row = await client.routines.create({ ...input, active: false });
        expect(row).toMatchObject({ active: false, webhookEnabled: true });
        Object.assign(existing, { active: false, subscriptions: [{ kind: "webhook" }], crons: [] });
        await expect(client.routines.update({ routineId: row.id, active: true })).rejects.toThrow(
          "Choose a different model",
        );
        await expect(client.routines.create({ ...input, active: true })).rejects.toThrow(
          "Choose a different model",
        );
        expect(create).toHaveBeenCalledOnce();
        expect(update).not.toHaveBeenCalled();
      } finally {
        vi.unstubAllEnvs();
      }
    },
  );

  it.skipIf(process.platform !== "linux")(
    "can edit a paused webhook on a personal model but cannot resume it",
    async () => {
      const { client, update, existing } = fixture("owner", "owner");
      Object.assign(existing, {
        active: false,
        subscriptions: [{ kind: "webhook" }],
        modelProvider: "antigravity-cli",
        modelId: "personal",
      });
      vi.stubEnv("RAKAZO_CLI_PROFILE_ROOT", "/fixture");
      try {
        const edit = { routineId: existing.id, name: "Renamed", webhookEnabled: true };
        await client.routines.update(edit);
        expect(update).toHaveBeenCalledOnce();
        await expect(client.routines.update({ ...edit, active: true })).rejects.toThrow(
          "Choose a different model",
        );
        expect(update).toHaveBeenCalledOnce();
      } finally {
        vi.unstubAllEnvs();
      }
    },
  );

  it.each([
    ["webhook", { webhookEnabled: true }],
    ["GitHub", { githubEnabled: true }],
    ["email", { emailSenders: "owner" as const }],
  ])(
    "refuses a non-creator enabling a %s trigger on create and update",
    async (_label, triggerPatch) => {
      const member = fixture("user-1", "user-2");
      await expect(
        member.client.routines.create({
          botId: "bot-1",
          name: "Inbound",
          prompt: "Handle event.",
          crons: [],
          timezone: "UTC",
          ...triggerPatch,
        }),
      ).rejects.toMatchObject({ code: "FORBIDDEN" });
      await expect(
        member.client.routines.update({ routineId: "routine-1", ...triggerPatch }),
      ).rejects.toMatchObject({ code: "FORBIDDEN" });
      expect(member.create).not.toHaveBeenCalled();
      expect(member.update).not.toHaveBeenCalled();

      const creator = fixture("user-1", "user-1");
      await creator.client.routines.create({
        botId: "bot-1",
        name: "Inbound",
        prompt: "Handle event.",
        crons: [],
        timezone: "UTC",
        ...triggerPatch,
      });
      await creator.client.routines.update({ routineId: "routine-1", ...triggerPatch });
      expect(creator.create).toHaveBeenCalledOnce();
      expect(creator.update).toHaveBeenCalledOnce();
    },
  );

  it("reports canUseInboundTriggers from bot ownership independently of routine editability", async () => {
    const legacyMemberRow = {
      id: "routine-legacy",
      spaceId: "space-1",
      botId: "bot-1",
      userId: "user-2",
      threadId: null,
      name: "Legacy GitHub",
      prompt: "Handle push.",
      crons: [],
      timezone: "UTC",
      active: true,
      notify: true,
      inChat: false,
      subscriptions: [{ kind: "git" }],
      messageProvider: null,
      emailSenders: null,
      modelProvider: null,
      modelId: null,
      thinkingLevel: null,
      watch: null,
      watchState: null,
      lastRunAt: null,
      nextRunAt: null,
      endsAt: null,
      computerPromptHash: null,
      createdAt: new Date("2026-11-01T00:00:00.000Z"),
    };
    const makeListClient = (caller: string) =>
      createRouterClient(
        createRouter({
          prisma: {
            spaceMember: { findMany: vi.fn(async () => []) },
            bot: {
              findFirst: vi.fn(async () => ({
                id: "bot-1",
                spaceId: "space-1",
                userId: "user-1",
                archivedAt: null,
                thread: { id: "thread-1" },
              })),
            },
            routine: {
              findMany: vi.fn(async () => [legacyMemberRow]),
            },
          },
          env: { sandboxProvider: "fake" },
        } as unknown as RouterDeps),
        {
          context: {
            actor: {
              spaceId: "space-1",
              userId: caller,
              email: `${caller}@rakazo.test`,
              isDeploymentOwner: false,
            } satisfies Actor,
          } as never,
        },
      );

    const [asCreator] = await makeListClient("user-1").routines.list({ botId: "bot-1" });
    expect(asCreator).toMatchObject({ editable: false, canUseInboundTriggers: true });

    const [asMember] = await makeListClient("user-2").routines.list({ botId: "bot-1" });
    expect(asMember).toMatchObject({ editable: true, canUseInboundTriggers: false });
  });
});
