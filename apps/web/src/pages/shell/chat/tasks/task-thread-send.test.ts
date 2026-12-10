import { describe, expect, it, vi } from "vitest";
import type { RpcClient } from "../../../../lib/query/rpc";
import { groupTaskBots, sendTaskMessage, taskTarget } from "./task-thread-send";

const member = (botId: string, name: string) => ({ botId, name, color: "blue" });

describe("groupTaskBots", () => {
  it("lists a group's members, then bots that ran tasks there and have left, as removed", () => {
    const bots = groupTaskBots(
      { members: [member("a", "Chief"), member("b", "Scout")] },
      ["a", undefined, "c", "d", "c"],
      [{ id: "c", name: "Atlas", color: "orange" }],
    );
    expect(bots.map((bot) => [bot.id, bot.name, Boolean(bot.removed)])).toEqual([
      ["a", "Chief", false],
      ["b", "Scout", false],
      ["c", "Atlas", true],
      ["d", "", true],
    ]);
  });

  it("marks nothing outside a group", () => {
    expect(groupTaskBots(null, ["a"], [])).toEqual([]);
  });
});

const upload = vi.fn(async (_file: File, _clientNonce: string) => ({ id: "artifact-1" }));

describe("sendTaskMessage", () => {
  it("uploads the files first and sends them with the reply to the card", async () => {
    upload.mockClear();
    const send = vi.fn(async (_input: object) => ({ ok: true }));
    const rpc = { threads: { send } } as unknown as RpcClient;
    const file = new File(["abc"], "receipt.pdf", { type: "application/pdf" });
    await sendTaskMessage(
      rpc,
      { groupId: "g" },
      {
        text: "Here's the receipt",
        files: [file],
        replyToMessageId: "card-1",
        clientNonce: "draft-1",
        expectedThreadId: "thread-1",
        expectedUserId: "user-1",
      },
      upload,
    );
    expect(upload).toHaveBeenCalledExactlyOnceWith(file, expect.any(String));
    expect(send).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({
        groupId: "g",
        text: "Here's the receipt",
        artifactIds: ["artifact-1"],
        replyToMessageId: "card-1",
        // The server, not the reply's wording, picks who reads it: the card's bot or its helper.
        taskReply: true,
        imageHandling: "confirm",
        clientNonce: "draft-1",
        expectedThreadId: "thread-1",
        // A send that waited on uploads goes out as the account that wrote it, or not at all.
        expectedUserId: "user-1",
      }),
    );
    expect(send.mock.calls[0]?.[0]).not.toHaveProperty("mentions");
  });

  it("sends words alone without asking for an upload", async () => {
    upload.mockClear();
    const send = vi.fn(async (_input: object) => ({ ok: true }));
    const rpc = { threads: { send } } as unknown as RpcClient;
    await sendTaskMessage(
      rpc,
      { botId: "b" },
      { text: "Book it", files: [], replyToMessageId: "card-1", clientNonce: "draft-2" },
      upload,
    );
    expect(upload).not.toHaveBeenCalled();
    expect(send.mock.calls[0]?.[0]).not.toHaveProperty("artifactIds");
  });
});

describe("taskTarget", () => {
  it("sends a group's tasks to the group and a bot's tasks to its bot", () => {
    expect(taskTarget({ groupId: "g" }, { botId: "b" })).toEqual({ groupId: "g" });
    expect(taskTarget({ botId: "open" }, { botId: "b" })).toEqual({ botId: "b" });
    expect(taskTarget({ botId: "open" }, {})).toEqual({ botId: "open" });
    expect(taskTarget(undefined, {})).toBeUndefined();
  });
});

describe("sendTaskMessage retries", () => {
  it("asks for the same upload again when a reply is retried, so the server returns the artifact it made", async () => {
    upload.mockClear();
    const send = vi
      .fn()
      .mockRejectedValueOnce(new Error("offline"))
      .mockResolvedValueOnce({ ok: true });
    const rpc = { threads: { send } } as unknown as RpcClient;
    const file = new File(["abc"], "receipt.pdf", { type: "application/pdf" });
    await expect(
      sendTaskMessage(
        rpc,
        { botId: "b" },
        { text: "Here", files: [file], replyToMessageId: "card-1", clientNonce: "draft-3" },
        upload,
      ),
    ).rejects.toThrow("offline");
    await sendTaskMessage(
      rpc,
      { botId: "b" },
      { text: "Here", files: [file], replyToMessageId: "card-1", clientNonce: "draft-3" },
      upload,
    );
    const nonces = upload.mock.calls.map((call) => call[1]);
    expect(nonces).toHaveLength(2);
    expect(nonces[0]).toEqual(nonces[1]);
    expect(send).toHaveBeenLastCalledWith(expect.objectContaining({ artifactIds: ["artifact-1"] }));
  });
});
