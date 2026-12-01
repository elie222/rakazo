import { describe, expect, it } from "vitest";
import { SEARCH_QUERY_MAX_LENGTH } from "./search.js";
import { threadsRpc } from "./threads-rpc.js";

describe("account notification output", () => {
  const alert = {
    kind: "completion",
    title: "Ready",
    body: "",
    spaceId: "space",
    botId: "bot",
    threadId: "thread",
  };
  async function readFrames(...frames: unknown[]) {
    const output = threadsRpc.notifications.subscribe["~orpc"].outputSchema!;
    const result = await output["~standard"].validate(
      (async function* () {
        yield* frames;
      })(),
    );
    if (result.issues) throw new Error("Expected a notification iterator");
    const received = [];
    for await (const frame of result.value) received.push(frame);
    return received;
  }

  it("preserves legacy frames around a bare Android wake", async () => {
    const frames = [{ type: "alert", alert }, { type: "androidWork" }, { type: "nativeCalendar" }];
    await expect(readFrames(...frames)).resolves.toEqual(frames);
    await expect(readFrames({ type: "roster", future: true })).resolves.toEqual([
      { type: "roster" },
    ]);
  });

  it.each([{ alert }, { arguments: {} }, { deviceId: "phone" }, { alert: undefined }])(
    "rejects extra fields on a private wake (%j)",
    async (extra) => {
      await expect(readFrames({ type: "androidWork", ...extra })).rejects.toThrow();
    },
  );
});

describe("space search input", () => {
  const input = threadsRpc.search.query["~orpc"].inputSchema!;

  it("accepts a query up to the shared length limit and rejects one longer", () => {
    expect(SEARCH_QUERY_MAX_LENGTH).toBe(200);
    expect(input.safeParse({ q: "a".repeat(SEARCH_QUERY_MAX_LENGTH) }).success).toBe(true);
    expect(input.safeParse({ q: "a".repeat(SEARCH_QUERY_MAX_LENGTH + 1) }).success).toBe(false);
  });
});
