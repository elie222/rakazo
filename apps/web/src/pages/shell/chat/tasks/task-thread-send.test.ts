import { describe, expect, it, vi } from "vitest";

vi.mock("../../../../lib/composer/prepare-image", () => ({
  prepareImage: async (file: File) => file,
}));
const uploadArtifactFile = vi.hoisted(() => vi.fn(async () => ({ id: "artifact-1" })));
vi.mock("../../../../lib/pages/artifact-open", () => ({ uploadArtifactFile }));

import type { ThreadMessage } from "@rakazo/contracts";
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

describe("sendTaskMessage", () => {
  it("uploads the files first and sends them with the reply to the card", async () => {
    const send = vi.fn(async () => ({ ok: true }));
    const rpc = { threads: { send } } as unknown as RpcClient;
    await sendTaskMessage(
      rpc,
      { groupId: "g" },
      {
        text: "Here's the receipt",
        files: [new File(["abc"], "receipt.pdf", { type: "application/pdf" })],
        task: { messageId: "card-1" },
        clientNonce: "draft-1",
      },
      "space-1",
    );
    expect(uploadArtifactFile).toHaveBeenCalledExactlyOnceWith(
      { groupId: "g" },
      expect.any(File),
      expect.objectContaining({ name: "receipt.pdf", mimeType: "application/pdf" }),
      "space-1",
    );
    expect(send).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({
        groupId: "g",
        text: "Here's the receipt",
        artifactIds: ["artifact-1"],
        replyToMessageId: "card-1",
        imageHandling: "confirm",
        clientNonce: "draft-1",
      }),
    );
  });

  it("answers the task's open question rather than its card", async () => {
    const send = vi.fn(async (_input: object) => ({ ok: true }));
    const rpc = { threads: { send } } as unknown as RpcClient;
    const ask = { id: "question-1" } as ThreadMessage;
    await sendTaskMessage(
      rpc,
      { botId: "b" },
      { text: "Window, please", files: [], task: { messageId: "card-1", ask }, clientNonce: "d" },
      null,
    );
    expect(send.mock.calls[0]?.[0]).toMatchObject({ replyToMessageId: "question-1" });
  });

  it("sends words alone without asking for an upload", async () => {
    uploadArtifactFile.mockClear();
    const send = vi.fn(async (_input: object) => ({ ok: true }));
    const rpc = { threads: { send } } as unknown as RpcClient;
    await sendTaskMessage(
      rpc,
      { botId: "b" },
      { text: "Book it", files: [], task: {}, clientNonce: "draft-2" },
      null,
    );
    expect(uploadArtifactFile).not.toHaveBeenCalled();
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
    uploadArtifactFile.mockClear();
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
        { text: "Here", files: [file], task: {}, clientNonce: "draft-3" },
        null,
      ),
    ).rejects.toThrow("offline");
    await sendTaskMessage(
      rpc,
      { botId: "b" },
      { text: "Here", files: [file], task: {}, clientNonce: "draft-3" },
      null,
    );
    const nonces = uploadArtifactFile.mock.calls.map((call) => (call as unknown[])[2]);
    expect(nonces).toHaveLength(2);
    expect(nonces[0]).toEqual(nonces[1]);
    expect(send).toHaveBeenLastCalledWith(expect.objectContaining({ artifactIds: ["artifact-1"] }));
  });
});
