import type { ProductEvent } from "@rakazo/contracts";
import { ClientError } from "@rakazo/core";
import { deferred } from "@rakazo/core/test-async";
import type { PrismaClient } from "@rakazo/db";
import { afterEach, expect, it, vi } from "vitest";
import { liveVoiceTasks } from "./live-voice-tasks.js";

afterEach(() => vi.useRealTimers());

function fixture(continuation = false) {
  const controller = new AbortController();
  const approval = deferred<void>(),
    resume = deferred<void>(),
    finished = deferred<void>();
  const event = (type: ProductEvent["type"], runId = "run"): ProductEvent => ({
    id: "event",
    seq: 3,
    spaceId: "space",
    threadId: "thread",
    botId: "bot",
    createdAt: "",
    type,
    runId,
    payload: { activity: true, text: "private activity" },
  });
  const progress = vi.fn((_id: string, _status: string, silent: boolean) => {
    if (!silent) approval.resolve();
  });
  const toolResult = vi.fn();
  const send = vi.fn(async () => ({ runId: "run" }));
  const authorize = vi.fn(async () => {});
  const refused = vi.fn();
  const submit = liveVoiceTasks({
    prisma: {
      run: {
        findFirst: async ({ where }: { where: { id: { not: string } } }) =>
          continuation && where.id.not === "run" ? { id: "next" } : null,
      },
      event: { findFirst: async () => ({ seq: 2 }) },
      message: {
        findFirst: async () => ({ id: "reply", blocks: [{ kind: "text", text: "final answer" }] }),
      },
    } as unknown as PrismaClient,
    events: {
      async *follow(_thread, cursor) {
        try {
          if (cursor === 3) {
            yield event("run.failed", "next");
            return;
          }
          expect(cursor).toBe(2);
          yield event("run.completed", "other");
          vi.advanceTimersByTime(60_000);
          yield event("thread.progress");
          yield event("thread.progress");
          yield event("run.waiting_input");
          await resume.promise;
          yield event("run.completed");
        } finally {
          if (cursor === 2) finished.resolve();
        }
      },
    },
    signal: controller.signal,
    threadId: "thread",
    botId: "bot",
    send,
    authorize,
    refused,
    session: {
      appendAudio: () => true,
      instruct: vi.fn(),
      toolResult,
      progress,
      close: async () => {},
    },
  });
  return {
    controller,
    approval,
    resume,
    finished,
    progress,
    toolResult,
    send,
    authorize,
    refused,
    submit,
  };
}

it("tracks a long task through approval and redirects its one answer to the correction", async () => {
  vi.useFakeTimers();
  const f = fixture();
  await f.submit("first", "request");
  await f.approval.promise;
  expect(f.progress.mock.calls.map((c) => c[2])).toEqual([true, false]);
  expect(JSON.stringify(f.progress.mock.calls)).not.toContain("private activity");
  expect(f.toolResult).not.toHaveBeenCalled();
  await f.submit("first", "duplicate");
  await f.submit("second", "correction");
  expect(f.send).toHaveBeenCalledTimes(2);
  f.resume.resolve();
  await f.finished.promise;
  expect(f.toolResult.mock.calls).toEqual([
    ["first", expect.any(String), false],
    ["second", "final answer", true],
  ]);
  expect(f.refused).not.toHaveBeenCalled();
});

it("follows an unconsumed correction into its continuation and suppresses the stale answer", async () => {
  vi.useFakeTimers();
  const f = fixture(true);
  await f.submit("original", "request");
  await f.approval.promise;
  await f.submit("revised", "correction");
  f.resume.resolve();
  await f.finished.promise;
  expect(f.toolResult.mock.calls).toEqual([
    ["original", expect.any(String), false],
    ["revised", expect.not.stringContaining("final answer"), true],
  ]);
});

it("speaks the call conflict but keeps consent refusals on the signed-in client", async () => {
  const f = fixture();
  const conflict = new ClientError("CONFLICT", "No matching call task.", "LIVE_TASK_CONFLICT");
  f.send.mockRejectedValueOnce(conflict);
  await f.submit("first", "stop");
  expect(f.toolResult).toHaveBeenCalledWith("first", conflict.message, true);
  expect(f.refused).not.toHaveBeenCalled();
  const consent = new ClientError("FORBIDDEN", "Review data sharing.");
  f.authorize.mockRejectedValueOnce(consent);
  await f.submit("second", "retry");
  expect(f.refused).toHaveBeenCalledWith(consent);
  expect(f.toolResult).toHaveBeenCalledTimes(1);
  expect(f.send).toHaveBeenCalledTimes(1);
});

it("passes a refusal at final delivery to the caller alone", async () => {
  vi.useFakeTimers();
  const f = fixture();
  await f.submit("first", "request");
  await f.approval.promise;
  const error = new ClientError("FORBIDDEN", "Check the chat.");
  f.authorize.mockRejectedValueOnce(error);
  f.resume.resolve();
  await f.finished.promise;
  await vi.advanceTimersByTimeAsync(0);
  expect(f.refused).toHaveBeenCalledWith(error);
  expect(f.toolResult).not.toHaveBeenCalled();
});

it.each(["revoked", "ended"])("withholds a late result when access is %s", async (reason) => {
  vi.useFakeTimers();
  const f = fixture();
  await f.submit("first", "request");
  await f.approval.promise;
  if (reason === "ended") f.controller.abort();
  else f.authorize.mockRejectedValue(new Error("revoked"));
  f.resume.resolve();
  await f.finished.promise;
  await vi.advanceTimersByTimeAsync(0);
  expect(f.toolResult).not.toHaveBeenCalled();
  expect(f.refused).toHaveBeenCalledTimes(reason === "ended" ? 0 : 1);
});
