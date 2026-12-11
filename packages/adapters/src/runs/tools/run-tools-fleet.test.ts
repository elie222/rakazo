import { createSpaceForMember, recordAuditEvent, SpaceLimitError } from "@rakazo/db";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { archiveSpawnedBot } from "../../bots/child-bots.js";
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

describe("update_bot", () => {
  function update(options: {
    userId: string;
    role: string;
    conversationMode: string;
    membersChangeBots?: boolean;
    args?: Record<string, unknown>;
  }) {
    const policy = { membersChangeBots: options.membersChangeBots ?? true };
    const ctx = {
      deps: {
        prisma: {
          spaceMember: { findUnique: async () => ({ role: options.role }) },
          spacePolicy: { findUnique: async () => policy },
          deploymentSettings: { findUnique: async () => null },
          // Reading the bot is the first step past the permission check.
          bot: {
            findUniqueOrThrow: async () => {
              throw new Error("read the bot");
            },
          },
        },
      },
      run: { id: "run-1", userId: options.userId, spaceId: "space-1", botId: "bot-1" },
      bot: {
        id: "bot-1",
        name: "Scout",
        userId: "creator-1",
        conversationMode: options.conversationMode,
      },
      thread: { id: "thread-1" },
      fleetRun: { spaceId: "space-1", userId: options.userId, botId: "bot-1" },
      privateMemberUserId: null,
      context: {},
      state: {},
    };
    return fleetTools.update_bot!(
      ctx as never,
      {
        name: "update_bot",
        args: options.args ?? { bot_id: "peer-1", instructions: "Be brief." },
        executionId: "call-1",
        finish: async (value: unknown) => value,
      } as never,
    );
  }

  it("refuses a member who is neither creator nor Space owner of the private bot it runs as", async () => {
    await expect(
      update({ userId: "member-1", role: "member", conversationMode: "private" }),
    ).resolves.toEqual({
      error: "Only this bot's creator or a Space owner can change this bot's settings.",
    });
  });

  it("holds a shared bot to the same rule once the Space keeps members to their own bots", async () => {
    const shared = { userId: "member-1", conversationMode: "shared", membersChangeBots: false };
    const own = { args: { previousInstructions: "Be brief." } };
    await expect(update({ ...shared, ...own, role: "member" })).resolves.toEqual({
      error: "Only this bot's creator or a Space owner can change this bot's settings.",
    });
    await expect(update({ ...shared, ...own, role: "owner" })).resolves.toEqual({
      error: "This instruction change needs the owner's approval.",
    });
  });

  it("leaves another bot named by bot_id to that bot's own check", async () => {
    const shared = { userId: "member-1", conversationMode: "shared", membersChangeBots: false };
    await expect(update({ ...shared, role: "member" })).resolves.toEqual({
      error: "Change another bot's instructions with set_child_instructions.",
    });
  });

  it("still lets that member read the shared bot's settings, a page at a time too", async () => {
    const shared = { userId: "member-1", role: "member", conversationMode: "shared" };
    const member = { ...shared, membersChangeBots: false };
    await expect(update({ ...member, args: {} })).rejects.toThrow("read the bot");
    await expect(update({ ...member, args: { instructions_offset: 3 } })).rejects.toThrow(
      "read the bot",
    );
    await expect(
      update({ ...member, args: { previousInstructions: "Be brief." } }),
    ).resolves.toEqual({
      error: "Only this bot's creator or a Space owner can change this bot's settings.",
    });
  });

  it.each([
    ["its creator", "creator-1", "member", "private"],
    ["a Space owner", "owner-1", "owner", "private"],
    ["any member, for a shared bot", "member-1", "member", "shared"],
  ])("lets %s through to the target bot's own check", async (_, userId, role, conversationMode) => {
    await expect(update({ userId, role, conversationMode })).resolves.toEqual({
      error: "Change another bot's instructions with set_child_instructions.",
    });
  });
});
