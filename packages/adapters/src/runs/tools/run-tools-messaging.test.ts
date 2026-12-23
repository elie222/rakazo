import { beforeEach, describe, expect, it, vi } from "vitest";
import type { RunContext } from "../assembly/run-context.js";
import type { ToolCall } from "./run-tool-gate.js";

const mocks = vi.hoisted(() => ({
  messageBot: vi.fn(async (..._args: unknown[]) => ({
    ok: true as const,
    botId: "bot-servo",
    name: "Servo",
    delivered: "deploy this",
    note: "Sent",
  })),
  handoffToGroupBot: vi.fn(async (..._args: unknown[]) => ({ ok: true as const })),
  findPostableGroup: vi.fn(
    async (..._args: unknown[]): Promise<{ error: string } | { id: string; name: string }> => ({
      id: "group-launch",
      name: "Launch",
    }),
  ),
  postToGroup: vi.fn(async (..._args: unknown[]) => ({
    ok: true as const,
    group: "Launch",
    messageId: "message-1",
    note: "Posted in Launch. It started no member.",
  })),
  readWorkspaceFile: vi.fn(async (..._args: unknown[]) => ({
    bytes: new Uint8Array([1]),
  })) as ReturnType<typeof vi.fn>,
  saveWorkspaceFile: vi.fn(async (..._args: unknown[]) => ({
    artifactId: "artifact-zip",
    block: {
      kind: "file" as const,
      artifactId: "artifact-zip",
      name: "site.zip",
      mimeType: "application/zip",
      size: 19_000,
    },
  })),
}));
vi.mock(import("../../messaging/bot-messages.js"), async (importOriginal) => ({
  ...(await importOriginal()),
  messageBot: mocks.messageBot,
}));
vi.mock("../../bots/group-handoff.js", () => ({ handoffToGroupBot: mocks.handoffToGroupBot }));
vi.mock("../../bots/group-post.js", () => ({
  findPostableGroup: mocks.findPostableGroup,
  postToGroup: mocks.postToGroup,
}));
vi.mock("./run-tools-files.js", () => ({
  FILE_NOT_READABLE: "file not found or unreadable",
  FILE_TOO_LARGE: "file is too large to attach",
  readWorkspaceFile: mocks.readWorkspaceFile,
  saveWorkspaceFile: mocks.saveWorkspaceFile,
}));

const { messagingTools } = await import("./run-tools-messaging.js");

function callWith(name: string, args: Record<string, unknown>) {
  return {
    name,
    args: { bot_id: "bot-servo", message: "deploy this", ...args },
    executionId: "exec-1",
    effectKey: "effect-1",
    finish: async (result: unknown) => result,
  } as unknown as ToolCall;
}

function context(servoComputerId: string) {
  const listFiles = vi.fn(async (_computer: unknown, path: string) =>
    path === "bots/bot-coder" ? [{ path: "bots/bot-coder/site", kind: "directory" }] : [],
  );
  const findMany = vi.fn(async (..._args: unknown[]) => [
    {
      id: "bot-coder",
      name: "Coder",
      computerId: "computer-team",
      computerSwitching: false,
      thread: { id: "thread-coder" },
    },
    {
      id: "bot-servo",
      name: "Servo",
      computerId: servoComputerId,
      computerSwitching: false,
      thread: { id: "thread-servo" },
    },
  ]);
  const ctx = {
    deps: { prisma: { bot: { findMany } }, sandbox: { listFiles } },
    run: { id: "run-1", spaceId: "space-1", userId: "user-1", threadId: "thread-1" },
    bot: { id: "bot-coder", name: "Coder", computerId: "computer-team", computerSwitching: false },
    thread: { id: "thread-1", groupId: "group-1" },
    computer: { mode: "team", get: vi.fn(async () => ({ id: "computer-team" })) },
    context: {},
    secrets: [],
    state: {
      reply: { messageSegments: [], currentTextSegment: "", narrationSoFar: "", workingNotes: [] },
    },
  } as unknown as RunContext;
  return { ctx, listFiles, findMany };
}

describe("sending files to another bot", () => {
  beforeEach(() => vi.clearAllMocks());

  it("refuses more files than one message can carry before reading any", async () => {
    const { ctx, listFiles } = context("computer-team");
    await expect(
      messagingTools.message_bot!(
        ctx,
        callWith("message_bot", { files: ["a", "b", "c", "d", "e"] }),
      ),
    ).resolves.toEqual({ error: "send at most 4 files; zip the rest into one file" });
    expect(listFiles).not.toHaveBeenCalled();
    expect(mocks.messageBot).not.toHaveBeenCalled();
  });

  it("refuses a files value that is not a list of paths", async () => {
    const { ctx } = context("computer-team");
    for (const files of ["site.zip", [""], [3]]) {
      await expect(
        messagingTools.message_bot!(ctx, callWith("message_bot", { files })),
      ).resolves.toEqual({ error: "files must be a list of file paths" });
    }
    expect(mocks.messageBot).not.toHaveBeenCalled();
  });

  it("passes paths on a shared computer instead of copying them", async () => {
    const { ctx, findMany } = context("computer-team");
    await messagingTools.message_bot!(ctx, callWith("message_bot", { files: ["site"] }));
    expect(findMany).toHaveBeenCalledTimes(1);
    expect(mocks.readWorkspaceFile).not.toHaveBeenCalled();
    expect(mocks.saveWorkspaceFile).not.toHaveBeenCalled();
    expect(mocks.messageBot).toHaveBeenCalledWith(
      expect.anything(),
      expect.anything(),
      expect.anything(),
      expect.objectContaining({
        message: "deploy this\n\nFiles on our shared computer:\n- bots/bot-coder/site",
        files: [],
        hasSharedFiles: true,
      }),
    );
  });

  it("hands off shared paths to a member of the group", async () => {
    const { ctx, findMany } = context("computer-team");
    await messagingTools.message_group!(ctx, callWith("message_group", { files: ["site"] }));
    expect(findMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: expect.objectContaining({ groupMembers: { some: { groupId: "group-1" } } }),
      }),
    );
    expect(mocks.handoffToGroupBot).toHaveBeenCalledWith(
      expect.anything(),
      expect.anything(),
      "group-1",
      expect.objectContaining({
        message: "deploy this\n\nFiles on our shared computer:\n- bots/bot-coder/site",
        files: [],
      }),
    );
  });

  it("refuses a shared path that does not exist", async () => {
    const { ctx } = context("computer-team");
    await expect(
      messagingTools.message_bot!(ctx, callWith("message_bot", { files: ["missing"] })),
    ).resolves.toEqual({ error: "missing: not found. Nothing was sent." });
    expect(mocks.messageBot).not.toHaveBeenCalled();
  });

  it("copies files for a bot with its own computer", async () => {
    const { ctx, listFiles } = context("computer-servo");
    await messagingTools.message_bot!(ctx, callWith("message_bot", { files: ["site.zip"] }));
    expect(listFiles).not.toHaveBeenCalled();
    // Filed under Servo's chat, where the copy is shown.
    expect(mocks.saveWorkspaceFile).toHaveBeenCalledWith(
      ctx,
      expect.anything(),
      "site.zip",
      expect.any(Uint8Array),
      { botId: "bot-servo" },
    );
    expect(mocks.messageBot).toHaveBeenCalledWith(
      expect.anything(),
      expect.anything(),
      expect.anything(),
      expect.objectContaining({
        message: "deploy this",
        files: [expect.objectContaining({ artifactId: "artifact-zip" })],
      }),
    );
  });

  it("asks for a zip when a copy cannot be made of a folder", async () => {
    const { ctx } = context("computer-servo");
    mocks.readWorkspaceFile.mockResolvedValueOnce({ error: "file not found or unreadable" });
    await expect(
      messagingTools.message_bot!(ctx, callWith("message_bot", { files: ["site"] })),
    ).resolves.toEqual({
      error: "site: file not found or unreadable; zip it and send the zip. Nothing was sent.",
    });
    expect(mocks.messageBot).not.toHaveBeenCalled();
  });

  it("saves nothing when any file cannot be read", async () => {
    const { ctx } = context("computer-servo");
    mocks.readWorkspaceFile
      .mockResolvedValueOnce({ bytes: new Uint8Array([1]) })
      .mockResolvedValueOnce({ error: "unsupported attachment type" });
    await expect(
      messagingTools.message_bot!(ctx, callWith("message_bot", { files: ["site.zip", "app.ts"] })),
    ).resolves.toEqual({
      error: "app.ts: unsupported attachment type; zip it and send the zip. Nothing was sent.",
    });
    expect(mocks.saveWorkspaceFile).not.toHaveBeenCalled();
    expect(mocks.messageBot).not.toHaveBeenCalled();
  });

  it("lists reachable bots without reading files when it cannot find the recipient", async () => {
    const { ctx, findMany } = context("computer-servo");
    await expect(
      messagingTools.message_bot!(
        ctx,
        callWith("message_bot", { bot_id: "bot-gone", files: ["site.zip"] }),
      ),
    ).resolves.toEqual({
      error:
        "no bot found with that id or name. Bots reachable from this space (use bot_id): Servo (bot-servo). Nothing was sent.",
    });
    expect(findMany).toHaveBeenCalledTimes(2);
    expect(findMany).toHaveBeenNthCalledWith(2, {
      where: { spaceId: "space-1", archivedAt: null },
      select: { id: true, name: true, thread: { select: { id: true } } },
    });
    expect(mocks.readWorkspaceFile).not.toHaveBeenCalled();
    expect(mocks.messageBot).not.toHaveBeenCalled();
  });

  it("files a handoff's copies under the group that shows them", async () => {
    const { ctx } = context("computer-servo");
    (ctx.thread as { groupId: string | null }).groupId = null;
    await messagingTools.message_group!(
      ctx,
      callWith("message_group", { group_id: "group-2", files: ["site.zip"] }),
    );
    expect(mocks.saveWorkspaceFile).toHaveBeenCalledWith(
      ctx,
      expect.anything(),
      "site.zip",
      expect.any(Uint8Array),
      { botId: "bot-coder", groupId: "group-2" },
    );
  });

  it("delivers to the bot the files were prepared for, by id", async () => {
    const { ctx } = context("computer-team");
    await messagingTools.message_bot!(
      ctx,
      callWith("message_bot", { bot_id: undefined, confirm_name: "servo", files: ["site"] }),
    );
    expect(mocks.messageBot).toHaveBeenCalledWith(
      expect.anything(),
      expect.anything(),
      expect.anything(),
      expect.objectContaining({ bot_id: "bot-servo", confirm_name: undefined }),
    );
  });

  it("refuses to share a path that holds a secret", async () => {
    const { ctx, listFiles } = context("computer-team");
    listFiles.mockResolvedValueOnce([
      { path: "bots/bot-coder/sk-live-1234567890", kind: "directory" },
    ]);
    (ctx as { secrets: string[] }).secrets = ["sk-live-1234567890"];
    await expect(
      messagingTools.message_bot!(ctx, callWith("message_bot", { files: ["sk-live-1234567890"] })),
    ).resolves.toEqual({
      error: "one of the paths can't be shared. Nothing was sent.",
    });
    expect(mocks.messageBot).not.toHaveBeenCalled();
  });

  it("sends an empty file list as a plain message without touching the computer", async () => {
    const { ctx, findMany } = context("computer-team");
    await messagingTools.message_bot!(ctx, callWith("message_bot", { files: [] }));
    expect(findMany).not.toHaveBeenCalled();
    expect(ctx.computer.get).not.toHaveBeenCalled();
    expect(mocks.messageBot).toHaveBeenCalledWith(
      expect.anything(),
      expect.anything(),
      expect.anything(),
      expect.objectContaining({ message: "deploy this", files: [] }),
    );
  });

  it("reports an unreachable computer instead of failing the call", async () => {
    const { ctx } = context("computer-team");
    vi.mocked(ctx.computer.get).mockRejectedValueOnce(new Error("boot failed"));
    await expect(
      messagingTools.message_bot!(ctx, callWith("message_bot", { files: ["site"] })),
    ).resolves.toEqual({ error: "could not reach your computer. Nothing was sent." });
    expect(mocks.messageBot).not.toHaveBeenCalled();
  });

  it("refuses file sharing without touching the computer when no computer is configured", async () => {
    const shared = context("computer-team");
    shared.ctx.computer.available = false;
    await expect(
      messagingTools.message_bot!(shared.ctx, callWith("message_bot", { files: ["site"] })),
    ).resolves.toEqual({ error: "no computer is configured for this bot. Nothing was sent." });
    expect(shared.ctx.computer.get).not.toHaveBeenCalled();

    const separate = context("computer-servo");
    separate.ctx.computer.available = false;
    for (const tool of ["message_bot", "message_group"] as const) {
      await expect(
        messagingTools[tool]!(separate.ctx, callWith(tool, { files: ["site.zip"] })),
      ).resolves.toEqual({ error: "no computer is configured for this bot. Nothing was sent." });
    }
    await expect(
      messagingTools.message_group!(
        separate.ctx,
        callWith("message_group", {
          bot_id: undefined,
          group_name: "Launch",
          files: ["site.zip"],
        }),
      ),
    ).resolves.toEqual({ error: "no computer is configured for this bot. Nothing was sent." });
    expect(separate.ctx.computer.get).not.toHaveBeenCalled();
    expect(mocks.readWorkspaceFile).not.toHaveBeenCalled();
    expect(mocks.messageBot).not.toHaveBeenCalled();
    expect(mocks.handoffToGroupBot).not.toHaveBeenCalled();
    expect(mocks.postToGroup).not.toHaveBeenCalled();
  });

  it("refuses a blank message even when shared paths would fill it", async () => {
    const { ctx, listFiles } = context("computer-team");
    for (const tool of ["message_bot", "message_group"] as const) {
      await expect(
        messagingTools[tool]!(ctx, callWith(tool, { message: "  ", files: ["site"] })),
      ).resolves.toEqual({ error: "message is required" });
    }
    expect(listFiles).not.toHaveBeenCalled();
    expect(mocks.messageBot).not.toHaveBeenCalled();
    expect(mocks.handoffToGroupBot).not.toHaveBeenCalled();
  });

  it("refuses an oversized message before copying any file", async () => {
    const { ctx } = context("computer-servo");
    for (const tool of ["message_bot", "message_group"] as const) {
      await expect(
        messagingTools[tool]!(
          ctx,
          callWith(tool, { message: "x".repeat(8_001), files: ["site.zip"] }),
        ),
      ).resolves.toEqual({
        error:
          "message exceeds the 8000 character limit. Nothing was sent. Save long content to a file and send it with files instead of splitting it across messages.",
      });
    }
    expect(mocks.readWorkspaceFile).not.toHaveBeenCalled();
    expect(mocks.saveWorkspaceFile).not.toHaveBeenCalled();
    expect(mocks.messageBot).not.toHaveBeenCalled();
    expect(mocks.handoffToGroupBot).not.toHaveBeenCalled();
  });

  it("refuses a message the shared file list would push over the limit", async () => {
    const { ctx } = context("computer-team");
    const list = "\n\nFiles on our shared computer:\n- bots/bot-coder/site";
    const room = 8_000 - list.length;
    await expect(
      messagingTools.message_bot!(
        ctx,
        callWith("message_bot", { message: "x".repeat(room + 1), files: ["site"] }),
      ),
    ).resolves.toEqual({
      error: `with the file list added, the message must stay under ${room} characters. Nothing was sent.`,
    });
    await messagingTools.message_bot!(
      ctx,
      callWith("message_bot", { message: "x".repeat(room), files: ["site"] }),
    );
    expect(mocks.messageBot).toHaveBeenCalledTimes(1);
  });

  it("names an unreadable computer as well as a wrong path when listing fails", async () => {
    const { ctx, listFiles } = context("computer-team");
    listFiles.mockRejectedValueOnce(new Error("timed out"));
    await expect(
      messagingTools.message_bot!(ctx, callWith("message_bot", { files: ["site"] })),
    ).resolves.toEqual({
      error: "site: not found, or your computer could not be read. Nothing was sent.",
    });
  });
});

describe("posting into a group from outside it", () => {
  beforeEach(() => vi.clearAllMocks());

  it("posts with copies filed under the group, keyed by the call's effect", async () => {
    const { ctx } = context("computer-team");
    await expect(
      messagingTools.message_group!(
        ctx,
        callWith("message_group", {
          bot_id: undefined,
          group_name: "Launch",
          files: ["site.zip"],
        }),
      ),
    ).resolves.toMatchObject({ ok: true, group: "Launch", messageId: "message-1" });
    expect(mocks.saveWorkspaceFile).toHaveBeenCalledWith(
      ctx,
      expect.anything(),
      "site.zip",
      expect.any(Uint8Array),
      { botId: "bot-coder", groupId: "group-launch" },
    );
    expect(mocks.postToGroup).toHaveBeenCalledWith(
      ctx.deps,
      ctx.run,
      { id: "group-launch", name: "Launch" },
      expect.objectContaining({
        message: "deploy this",
        deliveryKey: "effect-1",
        files: [expect.objectContaining({ artifactId: "artifact-zip" })],
      }),
    );
  });

  it("refuses a file whose path holds a secret", async () => {
    const { ctx } = context("computer-team");
    (ctx as { secrets: string[] }).secrets = ["tok-123456"];
    await expect(
      messagingTools.message_group!(
        ctx,
        callWith("message_group", {
          bot_id: undefined,
          group_name: "Launch",
          files: ["tok-123456.txt"],
        }),
      ),
    ).resolves.toEqual({ error: "one of the paths can't be shared. Nothing was posted." });
    expect(mocks.readWorkspaceFile).not.toHaveBeenCalled();
    expect(mocks.postToGroup).not.toHaveBeenCalled();
  });

  it("posts nothing to a group it can't post in", async () => {
    const { ctx } = context("computer-team");
    mocks.findPostableGroup.mockResolvedValueOnce({ error: "you are not a member of that group" });
    await expect(
      messagingTools.message_group!(
        ctx,
        callWith("message_group", {
          bot_id: undefined,
          group_name: "Other",
          files: ["site.zip"],
        }),
      ),
    ).resolves.toEqual({ error: "you are not a member of that group. Nothing was posted." });
    expect(mocks.readWorkspaceFile).not.toHaveBeenCalled();
    expect(mocks.postToGroup).not.toHaveBeenCalled();
  });

  it("refuses posting to the current group without a handoff recipient", async () => {
    const { ctx } = context("computer-team");
    await expect(
      messagingTools.message_group!(
        ctx,
        callWith("message_group", { bot_id: undefined, message: "already here" }),
      ),
    ).resolves.toEqual({
      error:
        "you are already in this group; reply here directly, or pass bot_id to hand off to a teammate. Nothing was posted.",
    });
    expect(mocks.postToGroup).not.toHaveBeenCalled();
    expect(mocks.handoffToGroupBot).not.toHaveBeenCalled();
  });

  it("resolves group_name when handing off from outside a group", async () => {
    const { ctx } = context("computer-team");
    (ctx.thread as { groupId: string | null }).groupId = null;
    (ctx.deps.prisma as unknown as Record<string, unknown>).chatGroup = {
      findMany: vi.fn(async () => [{ id: "group-launch" }]),
      findFirst: vi.fn(async () => null),
    };
    await messagingTools.message_group!(
      ctx,
      callWith("message_group", { group_name: "Launch", message: "Take over" }),
    );
    expect(mocks.handoffToGroupBot).toHaveBeenCalledWith(
      expect.anything(),
      expect.anything(),
      "group-launch",
      expect.objectContaining({ bot_id: "bot-servo", message: "Take over" }),
    );
  });

  it("refuses a same-group handoff on an unaddressed group turn while still allowing other groups", async () => {
    const { ctx } = context("computer-team");
    (ctx as { groupReplyOptional?: boolean }).groupReplyOptional = true;
    await expect(
      messagingTools.message_group!(ctx, callWith("message_group", { message: "Take over" })),
    ).resolves.toEqual({
      error:
        "every member of this group already received that message, so handing it off here is unnecessary. Nothing was sent.",
    });
    expect(mocks.handoffToGroupBot).not.toHaveBeenCalled();

    await expect(
      messagingTools.message_group!(
        ctx,
        callWith("message_group", { bot_id: undefined, group_name: "Launch", message: "FYI" }),
      ),
    ).resolves.toMatchObject({ ok: true, group: "Launch" });
    expect(mocks.postToGroup).toHaveBeenCalledTimes(1);
  });
});

describe("a member's private chat", () => {
  beforeEach(() => vi.clearAllMocks());

  it("sends nothing to a group, a group's bot or a connected agent", async () => {
    const { ctx } = context("computer-team");
    const privateCtx = { ...ctx, privateMemberUserId: "user-1" } as RunContext;
    for (const [name, args] of [
      ["message_group", { bot_id: undefined, group_id: "g" }],
      ["message_group", { group_id: "g" }],
      ["message_agent", { group_id: "g" }],
    ] as const) {
      const result = await messagingTools[name]!(privateCtx, callWith(name, { ...args }));
      expect(result).toEqual({ error: expect.stringContaining("Nothing was sent.") });
    }
    expect(mocks.postToGroup).not.toHaveBeenCalled();
    expect(mocks.handoffToGroupBot).not.toHaveBeenCalled();
    expect(mocks.findPostableGroup).not.toHaveBeenCalled();
  });
});
