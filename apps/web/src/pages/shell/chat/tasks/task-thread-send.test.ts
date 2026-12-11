import { describe, expect, it, vi } from "vitest";
import { groupTaskBots, sendTaskMessage, taskTarget } from "./task-thread-send";

describe("task-thread-send", () => {
  it("targets the group thread in groups and the bot thread in 1:1 chats", () => {
    expect(taskTarget({ groupId: "g-1" }, { botId: "b-1" })).toEqual({ groupId: "g-1" });
    expect(taskTarget({ botId: "b-1" }, { botId: "b-1" })).toEqual({ botId: "b-1" });
  });

  it("uploads with stable per-file nonces and forwards taskReply, expectedThreadId, and expectedUserId", async () => {
    const send = vi.fn(async () => ({ taskId: "t", runId: "r", seq: 1 }));
    const upload = vi.fn(async (_target: unknown, _file: File, _nonce: string) => ({
      id: "art-1",
    }));
    const file = new File(["img"], "shot.png", { type: "image/png" });
    const task = { botId: "bot-1", messageId: "card-1", threadId: "thread-1" };

    await sendTaskMessage(
      { threads: { send } } as never,
      { botId: "bot-1" },
      task,
      "check this",
      [file],
      "send-1",
      upload,
      undefined,
      "user-1",
    );

    expect(send).toHaveBeenCalledWith({
      botId: "bot-1",
      replyToMessageId: "card-1",
      taskReply: true,
      text: "check this",
      artifactIds: ["art-1"],
      imageHandling: "confirm",
      clientNonce: "send-1",
      expectedThreadId: "thread-1",
      expectedUserId: "user-1",
    });

    // Retrying with "file" reuses the exact same upload nonce for the same File object.
    await sendTaskMessage(
      { threads: { send } } as never,
      { botId: "bot-1" },
      task,
      "check this",
      [file],
      "send-2",
      upload,
      "file",
      "user-1",
    );
    expect(upload.mock.calls[0]?.[2]).toBe(upload.mock.calls[1]?.[2]);
    expect(send).toHaveBeenLastCalledWith(expect.objectContaining({ imageHandling: "file" }));
  });

  it("omits expectedThreadId in group chats and lists removed owners as removed", async () => {
    const send = vi.fn(async () => ({ taskId: "t", runId: "r", seq: 1 }));
    await sendTaskMessage(
      { threads: { send } } as never,
      { groupId: "group-1" },
      { botId: "bot-1", messageId: "card-1", threadId: "thread-g" },
      "hi",
      [],
      "send-g",
      vi.fn(),
      undefined,
      "user-1",
    );
    expect(send).toHaveBeenCalledWith({
      groupId: "group-1",
      replyToMessageId: "card-1",
      taskReply: true,
      text: "hi",
      clientNonce: "send-g",
      expectedUserId: "user-1",
    });

    const bots = groupTaskBots(
      {
        id: "group-1",
        members: [{ botId: "bot-1", name: "Alpha", color: "#111" }],
      } as never,
      ["bot-1", "bot-2"],
      [{ id: "bot-2", name: "Beta", color: "#222" }] as never,
    );
    expect(bots).toEqual([
      { id: "bot-1", name: "Alpha", color: "#111", avatarSet: undefined },
      { id: "bot-2", name: "Beta", color: "#222", avatarSet: undefined, removed: true },
    ]);
  });
});
