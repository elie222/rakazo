import { deferred } from "@autobots/core/test-async";
import { afterEach, describe, expect, it, vi } from "vitest";
import { askFirstBot, forgetFirstBotRequests } from "./first-bot";

afterEach(() => forgetFirstBotRequests());

describe("askFirstBot", () => {
  it("asks once per Space, and a load meanwhile joins the asking", async () => {
    const answer = deferred<{ botId: string | null }>();
    const request = vi.fn(() => answer.promise);
    const first = askFirstBot("space-1", request);
    const second = askFirstBot("space-1", request);
    answer.resolve({ botId: "chief" });
    await expect(first).resolves.toBe("chief");
    await expect(second).resolves.toBe("chief");
    await expect(askFirstBot("space-1", request)).resolves.toBe("chief");
    expect(request).toHaveBeenCalledOnce();
  });

  it("asks again after a failure that may pass, not after a refusal", async () => {
    const offline = new TypeError("Network request failed");
    const request = vi
      .fn<() => Promise<{ botId: string | null }>>()
      .mockRejectedValueOnce(offline)
      .mockResolvedValueOnce({ botId: null });
    await expect(askFirstBot("space-1", request)).resolves.toBeNull();
    await expect(askFirstBot("space-1", request)).resolves.toBeNull();
    await expect(askFirstBot("space-1", request)).resolves.toBeNull();
    expect(request).toHaveBeenCalledTimes(2);
  });
});
