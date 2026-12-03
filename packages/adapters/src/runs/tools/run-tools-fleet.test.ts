import { createSpaceForMember, recordAuditEvent, SpaceLimitError } from "@rakazo/db";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { archiveSpawnedBot, spawnBot } from "../../bots/child-bots.js";
import { PINNED_PROVIDER_NOT_CONNECTED } from "../../models/model-selection.js";
import { publishMessage } from "../assembly/run-messages.js";
import { fleetTools } from "./run-tools-fleet.js";
import { SELF_ARCHIVED_NOTE } from "./run-tools-fleet.prompt.js";

// Creating a Space needs its tables; what this file checks is what the tool reports about it.
vi.mock("@rakazo/db", async (importOriginal) => ({
  ...(await importOriginal<object>()),
  createSpaceForMember: vi.fn(async (_prisma: unknown, input: { name: string }) => ({
    id: "space-2",
    name: input.name,
  })),
  recordAuditEvent: vi.fn(async () => undefined),
}));

function fakeRun() {
  const publishRosterChange = vi.fn(async () => undefined);
  const ctx = {
    deps: { prisma: {}, events: { publishRosterChange } },
    run: {
      id: "run-1",
      userId: "user-1",
      spaceId: "space-1",
      botId: "bot-1",
      threadId: "thread-1",
    },
    bot: { id: "bot-1", name: "Helper" },
  };
  const call = (args: Record<string, unknown>) =>
    fleetTools.create_space!(
      ctx as never,
      {
        name: "create_space",
        args,
        executionId: "call-1",
        finish: async (result: unknown) => result,
      } as never,
    );
  return { publishRosterChange, call };
}

vi.mock("../../bots/child-bots.js", async (importOriginal) => ({
  ...(await importOriginal<object>()),
  archiveSpawnedBot: vi.fn(),
  spawnBot: vi.fn(),
}));
vi.mock("../assembly/run-messages.js", async (importOriginal) => ({
  ...(await importOriginal<object>()),
  publishMessage: vi.fn(async () => undefined),
}));

beforeEach(() => {
  vi.mocked(recordAuditEvent).mockClear();
});

describe("create_space", () => {
  it("records the creation and tells the member's apps to re-read their Space list", async () => {
    const { publishRosterChange, call } = fakeRun();
    await expect(call({ name: "Support" })).resolves.toEqual({
      ok: true,
      spaceId: "space-2",
      name: "Support",
    });
    expect(recordAuditEvent).toHaveBeenCalledExactlyOnceWith({
      action: "space.created",
      actor: { type: "bot", id: "bot-1", label: "Helper" },
      spaceId: "space-2",
      target: { type: "space", id: "space-2", label: "Support" },
      runId: "run-1",
      threadId: "thread-1",
    });
    expect(publishRosterChange).toHaveBeenCalledExactlyOnceWith({ userIds: ["user-1"] });
  });

  it("records nothing when the Space is refused", async () => {
    const { publishRosterChange, call } = fakeRun();
    vi.mocked(createSpaceForMember).mockRejectedValueOnce(new SpaceLimitError());
    await expect(call({ name: "Support" })).resolves.toHaveProperty("error");
    expect(recordAuditEvent).not.toHaveBeenCalled();
    expect(publishRosterChange).not.toHaveBeenCalled();
  });
});

describe("archive_bot", () => {
  function archive(botId: string) {
    vi.mocked(archiveSpawnedBot).mockResolvedValueOnce({ ok: true, botId, name: "Scout" });
    const append = vi.fn(async () => undefined);
    const ctx = {
      deps: { prisma: {}, events: { append } },
      run: { id: "run-1", userId: "user-1", spaceId: "space-1", botId: "bot-1" },
      bot: { id: "bot-1", name: "Scout" },
      thread: { id: "thread-1" },
      context: {},
      state: {} as { selfArchived?: true },
    };
    const result = fleetTools.archive_bot!(
      ctx as never,
      {
        name: "archive_bot",
        args: { confirm_name: "Scout" },
        executionId: "call-1",
        finish: async (value: unknown) => value,
        persistEffectResult: async () => true,
      } as never,
    );
    return { result, append, state: ctx.state };
  }

  it("archives the asking bot itself and tells it to finish its reply", async () => {
    const { result, state } = archive("bot-1");
    await expect(result).resolves.toEqual({
      ok: true,
      botId: "bot-1",
      name: "Scout",
      note: SELF_ARCHIVED_NOTE,
    });
    expect(archiveSpawnedBot).toHaveBeenLastCalledWith(
      expect.anything(),
      expect.objectContaining({ spawnedByBotId: "bot-1", runId: "run-1" }),
      expect.anything(),
    );
    expect(publishMessage).toHaveBeenCalled();
    expect(state.selfArchived).toBe(true);
  });

  it("reports another bot's archive without the note", async () => {
    const { result, state } = archive("peer-1");
    await expect(result).resolves.toEqual({
      ok: true,
      botId: "peer-1",
      name: "Scout",
    });
    expect(state.selfArchived).toBeUndefined();
  });
});

describe("spawn_bot", () => {
  // The member's connected model keys; the model checks read only these rows.
  function spawn(
    args: Record<string, unknown>,
    providers: string[] = [],
    existing: { id: string } | null = null,
    creatorProvider = "opencode-go",
  ) {
    vi.mocked(spawnBot).mockReset();
    vi.mocked(spawnBot).mockResolvedValue({
      ok: true,
      botId: "bot-2",
      name: "Scout",
      threadId: "thread-2",
    });
    const credentials = providers.map((provider) => ({
      id: `credential-${provider}`,
      userId: "user-1",
      provider,
      label: provider,
      secretId: `secret-${provider}`,
      createdAt: new Date(0),
      updatedAt: new Date(0),
      defaultModel: null,
      thinkingLevel: null,
      userPreferences: [],
    }));
    const secrets = credentials.map((row) => ({ id: row.secretId, ciphertext: row.secretId }));
    const prisma = {
      bot: { findUnique: vi.fn(async () => existing) },
      userModelCredential: {
        findMany: vi.fn(async () => credentials),
        findFirst: vi.fn(async () => credentials[0] ?? null),
      },
      userModelPreference: {
        findMany: vi.fn(async () => []),
        findFirst: vi.fn(async () => null),
      },
      secret: {
        findMany: vi.fn(async () => secrets),
        findFirst: vi.fn(async () => secrets[0] ?? null),
      },
    };
    const ctx = {
      deps: {
        prisma,
        events: { append: vi.fn(async () => undefined) },
        secretStore: { load: vi.fn(async () => "fake-api-key") },
        billingEnabled: false,
      },
      run: { id: "run-1", userId: "user-1", spaceId: "space-1" },
      runId: "run-1",
      bot: { id: "bot-1", name: "Helper", spaceId: "space-1", modelProvider: creatorProvider },
      thread: { id: "thread-1" },
    };
    return fleetTools.spawn_bot!(
      ctx as never,
      {
        name: "spawn_bot",
        args: { name: "Scout", ...args },
        effectKey: "effect-1",
        finish: async (result: unknown) => result,
        persistEffectResult: async () => true,
      } as never,
    );
  }

  it("leaves the model out so the new bot inherits its creator's", async () => {
    await expect(spawn({})).resolves.toMatchObject({ ok: true, botId: "bot-2" });
    expect(vi.mocked(spawnBot).mock.lastCall?.[1].model).toBeUndefined();
  });

  it("starts the new bot on a model connected in this Space", async () => {
    await expect(
      spawn({ model: "claude-haiku-5-5", provider: "opencode-go" }, ["opencode-go"]),
    ).resolves.toMatchObject({ ok: true, botId: "bot-2" });
    expect(vi.mocked(spawnBot).mock.lastCall?.[1].model).toEqual({
      provider: "opencode-go",
      id: "claude-haiku-5-5",
    });
  });

  it("creates nothing when the model is not connected in this Space", async () => {
    await expect(spawn({ model: "claude-haiku-5-5", provider: "opencode-go" })).resolves.toEqual({
      error: PINNED_PROVIDER_NOT_CONNECTED,
    });
    expect(spawnBot).not.toHaveBeenCalled();
  });

  it("settles a name two connected providers offer on the creator's provider", async () => {
    await expect(
      spawn({ model: "claude-haiku-5-5" }, ["opencode-go", "anthropic"], null, "anthropic"),
    ).resolves.toMatchObject({ ok: true, botId: "bot-2" });
    expect(vi.mocked(spawnBot).mock.lastCall?.[1].model).toEqual({
      provider: "anthropic",
      id: "claude-haiku-5-5",
    });
  });

  it("refuses a provider without a model instead of ignoring it", async () => {
    await expect(spawn({ provider: "opencode-go" }, ["opencode-go"])).resolves.toHaveProperty(
      "error",
    );
    expect(spawnBot).not.toHaveBeenCalled();
  });

  it("returns a retried spawn's bot even after its model was disconnected", async () => {
    await expect(
      spawn({ model: "claude-haiku-5-5", provider: "opencode-go" }, [], { id: "bot-2" }),
    ).resolves.toMatchObject({ ok: true, botId: "bot-2" });
    expect(spawnBot).toHaveBeenCalledOnce();
  });
});
