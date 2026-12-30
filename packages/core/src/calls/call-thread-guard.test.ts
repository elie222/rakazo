import { CHAT_MOVED_ERROR_CODE } from "@rakazo/contracts";
import { expect, it, vi } from "vitest";
import { createCallThreadGuard } from "./call-thread-guard.js";

it("pins turns to the first chat learned from the feed and hangs up once the bot moves it", async () => {
  const onFeedLost = vi.fn();
  const guard = createCallThreadGuard({ onFeedLost });
  guard.recordThreadId("thread-private");

  const seen: Array<string | undefined> = [];
  await expect(
    guard.run(async (expectedThreadId) => {
      seen.push(expectedThreadId);
      throw Object.assign(new Error("This chat changed. Open it again to send."), {
        status: 409,
        code: CHAT_MOVED_ERROR_CODE,
      });
    }),
  ).rejects.toThrow("This chat changed");

  expect(seen).toEqual(["thread-private"]);
  expect(onFeedLost).toHaveBeenCalledOnce();
});

it("keeps the initial chat even if a later snapshot arrives for another thread", async () => {
  const onFeedLost = vi.fn();
  const guard = createCallThreadGuard({ threadId: "thread-private", onFeedLost });

  const first = await guard.run(async (expectedThreadId) => expectedThreadId);
  guard.recordThreadId("thread-shared");
  const second = await guard.run(async (expectedThreadId) => expectedThreadId);

  expect(first).toBe("thread-private");
  expect(second).toBe("thread-private");
  expect(onFeedLost).not.toHaveBeenCalled();
});
