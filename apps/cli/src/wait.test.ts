import type { PublicTask } from "@autobots/contracts";
import { describe, expect, it, vi } from "vitest";
import { ApiError } from "./client.js";
import { waitFor } from "./wait.js";

const working = { id: "task_1", status: "working", updated_at: "1" } as PublicTask;
const completed = { ...working, status: "completed", updated_at: "2" } as PublicTask;

/** A server that refuses the first `drops` connections. */
function restarting(drops: number) {
  let calls = 0;
  return {
    async *followTask() {
      calls += 1;
      if (calls <= drops) throw new TypeError("fetch failed");
      yield completed;
    },
  };
}

describe("waitFor", () => {
  it("waits longer after each refused connection and follows the task to its end", async () => {
    const delay = vi.fn(async () => {});
    await expect(waitFor(restarting(5), working, delay)).resolves.toBe(completed);
    expect(delay.mock.calls).toEqual([[1_000], [2_000], [4_000], [8_000], [16_000]]);
  });

  it("gives up when the server stays unreachable", async () => {
    const delay = vi.fn(async () => {});
    await expect(waitFor(restarting(6), working, delay)).rejects.toThrow("Lost the connection");
  });

  it("retries transient HTTP ApiErrors such as 502, 503, and 429 before completing", async () => {
    const errors = [
      new ApiError(502, "Bad Gateway"),
      new ApiError(503, "Service Unavailable"),
      new ApiError(429, "Too Many Requests"),
    ];
    let calls = 0;
    const client = {
      async *followTask() {
        const failure = errors[calls];
        calls += 1;
        if (failure) throw failure;
        yield completed;
      },
    };
    const delay = vi.fn(async () => {});
    await expect(waitFor(client, working, delay)).resolves.toBe(completed);
    expect(delay.mock.calls).toEqual([[1_000], [2_000], [4_000]]);
  });

  it("rethrows non-retryable client ApiErrors immediately", async () => {
    const delay = vi.fn(async () => {});
    const client = {
      async *followTask(): AsyncGenerator<PublicTask> {
        if (working.status === "working") throw new ApiError(404, "Not found");
        yield completed;
      },
    };
    await expect(waitFor(client, working, delay)).rejects.toThrow("Not found");
    expect(delay).not.toHaveBeenCalled();
  });
});
