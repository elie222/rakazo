import { describe, expect, it, vi } from "vitest";

vi.mock("../../../lib/composer/prepare-image", () => ({
  prepareImage: async (file: File) => file,
}));
vi.mock("../../../lib/composer/pending-attachments", () => ({
  readFileAsBase64: async () => "QUJD",
}));

import type { RpcClient } from "../../../lib/query/rpc";
import { groupTaskBots, sendTaskMessage } from "./task-thread-send";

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
    const create = vi.fn(async () => ({ id: "artifact-1" }));
    const send = vi.fn(async () => ({ ok: true }));
    const rpc = { artifacts: { create }, threads: { send } } as unknown as RpcClient;
    await sendTaskMessage(
      rpc,
      { groupId: "g" },
      {
        text: "Here's the receipt",
        files: [new File(["abc"], "receipt.pdf", { type: "application/pdf" })],
        replyToMessageId: "card-1",
      },
    );
    expect(create).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ groupId: "g", name: "receipt.pdf", contentBase64: "QUJD" }),
    );
    expect(send).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({
        groupId: "g",
        text: "Here's the receipt",
        artifactIds: ["artifact-1"],
        replyToMessageId: "card-1",
      }),
    );
  });

  it("sends words alone without asking for an upload", async () => {
    const create = vi.fn();
    const send = vi.fn(async (_input: object) => ({ ok: true }));
    const rpc = { artifacts: { create }, threads: { send } } as unknown as RpcClient;
    await sendTaskMessage(rpc, { botId: "b" }, { text: "Book it", files: [] });
    expect(create).not.toHaveBeenCalled();
    expect(send.mock.calls[0]?.[0]).not.toHaveProperty("artifactIds");
  });
});
