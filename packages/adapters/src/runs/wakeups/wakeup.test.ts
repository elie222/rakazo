import { readFileSync } from "node:fs";
import path from "node:path";
import type { BackgroundJobHandlers, JobTransaction } from "@rakazo/adapter-kit";
import {
  messagingInboundSettleJob,
  messagingSendJob,
  messagingSendJobKey,
  RetryJobLaterError,
  routineWakeupJob,
} from "@rakazo/adapter-kit";
import type { Deferred } from "@rakazo/core/test-async";
import { deferred } from "@rakazo/core/test-async";
import type { PrismaClient } from "@rakazo/db";
import { createLogger, createTestSink, installLogger } from "@rakazo/logging";
import { afterEach, describe, expect, it, vi } from "vitest";
import { ABANDONED_SUSPEND_CLAIM_MS } from "../../computers/computer-idle.js";
import {
  createDeadJobPruner,
  DEAD_JOB_RETENTION_DAYS,
  InMemoryJobQueue,
  JOB_DRAIN_TIMEOUT_MS,
} from "./wakeup.js";

function handlers(): BackgroundJobHandlers {
  return {
    "run.continue": vi.fn(async () => undefined),
    "routine.wakeup": vi.fn(async () => undefined),
    "routine.retry": vi.fn(async () => undefined),
    "computer.update": vi.fn(async () => undefined),
    "computer.checkpoint": vi.fn(async () => undefined),
    "computer.sleep": vi.fn(async () => undefined),
    "task.callback": vi.fn(async () => undefined),
    "computer.control-expire": vi.fn(async () => undefined),
    "skill.teaching-expire": vi.fn(async () => undefined),
    "run.forget-secrets": vi.fn(async () => undefined),
    "approval.expire": vi.fn(async () => undefined),
    "device.invocation-expire": vi.fn(async () => undefined),
    "call.expire": vi.fn(async () => undefined),
    "phone_call.recover": vi.fn(async () => undefined),
    "phone_call.hangup": vi.fn(async () => undefined),
    "phone_call.wake": vi.fn(async () => undefined),
    "history.compact": vi.fn(async () => undefined),
    "memory.submit-turn": vi.fn(async () => undefined),
    "memory.retain-turn": vi.fn(async () => undefined),
    "memory.purge-history": vi.fn(async () => undefined),
    "messaging.send": vi.fn(async () => undefined),
    "messaging.inbound_settle": vi.fn(async () => undefined),
    "messaging.reply": vi.fn(async () => undefined),
    "messaging.deliver": vi.fn(async () => undefined),
    "messaging.progress": vi.fn(async () => undefined),
    "secret.cleanup": vi.fn(async () => undefined),
    "messaging.credential-cleanup": vi.fn(async () => undefined),
    "connection.cleanup": vi.fn(async () => undefined),
    "connection.hosted-sign-in-cleanup": vi.fn(async () => undefined),
    "connection.organization-cleanup": vi.fn(async () => undefined),
    "computer.machine-cleanup": vi.fn(async () => undefined),
    "computer.member-cleanup": vi.fn(async () => undefined),
    "dev-sandbox.cleanup": vi.fn(async () => undefined),
    "dev-sandbox.machine-delete": vi.fn(async () => undefined),
    "dev-sandbox.template-delete": vi.fn(async () => undefined),
    "team_chat.engage": vi.fn(async () => undefined),
    "team_chat.ambient": vi.fn(async () => undefined),
    "cloud_agent.poll": vi.fn(async () => undefined),
    "meeting.calendar-sync": vi.fn(async () => undefined),
    "cli.profile.cleanup": vi.fn(async () => undefined),
    "page.revise": vi.fn(async () => undefined),
    "page.app-unused": vi.fn(async () => undefined),
    "meeting.work": vi.fn(async () => undefined),
    "purchase.poll": vi.fn(async () => undefined),
    "media.poll": vi.fn(async () => undefined),
    "push.receipt": vi.fn(async () => undefined),
    "email.lifecycle": vi.fn(async () => undefined),
  };
}

const LAST_ATTEMPT = { number: 1, max: 1 };
const WHERE = { spaceId: "space-1", botId: "bot-1", receivedAt: 0 };

describe("InMemoryJobQueue", () => {
  it("waits for a named queue's running handler before starting its next job", async () => {
    vi.useFakeTimers();
    const queue = new InMemoryJobQueue();
    const gate = deferred();
    const send = vi.fn(async ({ outboundId }: { outboundId: string }) => {
      if (outboundId === "first") await gate.promise;
    });
    await queue.start({ ...handlers(), "messaging.send": send });
    try {
      for (const id of ["first", "second"]) {
        await queue.enqueue({ ...messagingSendJob(id, new Date()), queueName: "outbound" });
      }
      await vi.advanceTimersByTimeAsync(1);
      expect(send).toHaveBeenCalledTimes(1);
      gate.resolve();
      await queue.awaitIdle();
      expect(send.mock.calls.map(([job]) => job.outboundId)).toEqual(["first", "second"]);
    } finally {
      gate.resolve();
      await queue.close();
    }
  });

  it("starts overdue jobs in a named queue by deadline even if enqueued in reverse", async () => {
    vi.useFakeTimers();
    const queue = new InMemoryJobQueue();
    const target = handlers();
    await queue.start(target);
    const now = Date.now();
    for (const delay of [20, 10]) {
      await queue.enqueue({
        ...messagingSendJob(String(delay), new Date(now + delay)),
        queueName: "outbound",
      });
    }
    vi.setSystemTime(now + 30);
    await queue.awaitIdle();
    expect(vi.mocked(target["messaging.send"]).mock.calls.map(([job]) => job.outboundId)).toEqual([
      "10",
      "20",
    ]);
    await queue.close();
  });

  it("keeps a distant routine scheduled across the timer limit", async () => {
    vi.useFakeTimers();
    const queue = new InMemoryJobQueue();
    const target = handlers();
    await queue.start(target);
    const delay = 30 * 24 * 60 * 60 * 1000;
    await queue.enqueue(routineWakeupJob("routine", new Date(Date.now() + delay)));
    await vi.advanceTimersByTimeAsync(delay - 1);
    expect(target["routine.wakeup"]).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    expect(target["routine.wakeup"]).toHaveBeenCalledTimes(1);
    await queue.close();
  });

  afterEach(() => vi.useRealTimers());

  const cleanup = {
    name: "cli.profile.cleanup" as const,
    payload: { deletedUserId: "fixture" },
    replaceKey: "cli.owner.cleanup:fixture",
  };

  it("recovers a peer's committed cleanup after a failed scan without restarting", async () => {
    vi.useFakeTimers();
    const query = vi
      .fn()
      .mockResolvedValueOnce([{ installed: false }])
      .mockResolvedValueOnce([])
      .mockRejectedValueOnce(new Error("offline"))
      .mockResolvedValue([
        {
          key: cleanup.replaceKey,
          job: { payload: cleanup.payload, attempts: 0, maxAttempts: 25 },
        },
      ]);
    const db = {
      $queryRaw: query,
      $executeRaw: vi.fn().mockResolvedValue(1),
    } as unknown as PrismaClient;
    const queue = new InMemoryJobQueue(db);
    const target = handlers();
    await queue.start(target);
    await vi.advanceTimersByTimeAsync(120000);
    await queue.awaitIdle();
    expect(target["cli.profile.cleanup"]).toHaveBeenCalledOnce();
    await queue.close();
    expect(vi.getTimerCount()).toBe(0);
  });

  it("recovers a transactional cleanup on a Prisma-only restart and retries through an outage", async () => {
    vi.useFakeTimers();
    const query = vi
      .fn()
      .mockResolvedValueOnce([{ installed: false }])
      .mockResolvedValueOnce([]);
    const execute = vi
      .fn()
      .mockResolvedValueOnce(1)
      .mockRejectedValueOnce(new Error("offline"))
      .mockResolvedValue(1);
    const db = { $queryRaw: query, $executeRaw: execute } as unknown as PrismaClient;
    const tx = { $executeRawUnsafe: vi.fn() };
    const first = new InMemoryJobQueue(db);
    const target = handlers();
    await first.start(target);
    const availableAt = new Date(Date.now() + 60000);
    await first.enqueueIn(tx, { ...cleanup, availableAt });
    await first.close();
    expect(tx.$executeRawUnsafe).toHaveBeenCalledWith(
      expect.stringContaining("INSERT INTO cli_profile_cleanups"),
      cleanup.replaceKey,
      expect.any(String),
    );
    const job = JSON.parse(tx.$executeRawUnsafe.mock.calls[0]![2]);
    expect(job).toMatchObject({
      availableAt: availableAt.toISOString(),
      attempts: 0,
      maxAttempts: 25,
    });
    query
      .mockResolvedValueOnce([{ installed: false }])
      .mockResolvedValueOnce([{ key: cleanup.replaceKey, job }]);
    const second = new InMemoryJobQueue(db);
    const remove = vi
      .fn()
      .mockRejectedValueOnce(new RetryJobLaterError(60000, { held: true }))
      .mockResolvedValue(undefined);
    target["cli.profile.cleanup"] = remove;
    await second.start(target);
    await second.awaitIdle();
    expect(remove).not.toHaveBeenCalled();
    vi.setSystemTime(availableAt);
    await second.awaitIdle();
    expect(remove).toHaveBeenCalledOnce();
    expect(second.failureCounts()).toHaveLength(1);
    // The retry write failed. Only the persisted lease can be recovered.
    const leased = JSON.parse(execute.mock.calls[0]![1]);
    query.mockResolvedValue([{ key: cleanup.replaceKey, job: leased }]);
    vi.setSystemTime(new Date(leased.availableAt));
    await vi.advanceTimersByTimeAsync(60_000);
    await second.awaitIdle();
    expect(remove).toHaveBeenCalledTimes(2);
    expect(execute).toHaveBeenLastCalledWith(
      expect.arrayContaining([expect.stringContaining("DELETE FROM cli_profile_cleanups")]),
      cleanup.replaceKey,
      execute.mock.calls[2]![1],
    );
    await second.cancelIn(tx, cleanup.replaceKey);
    expect(tx.$executeRawUnsafe).toHaveBeenLastCalledWith(
      expect.stringContaining("DELETE FROM cli_profile_cleanups"),
      cleanup.replaceKey,
    );
    await second.close();
  });

  it("persists the remaining cleanup budget and deadline across restarts", async () => {
    vi.useFakeTimers();
    const update = vi.fn().mockResolvedValue(1);
    const row = {
      key: cleanup.replaceKey,
      payload: cleanup.payload,
      run_at: new Date(),
      attempts: 1,
      max_attempts: 3,
    };
    const target = handlers();
    target["cli.profile.cleanup"] = async () => {
      throw new RetryJobLaterError(60000);
    };
    for (const attempts of [2, 3]) {
      update.mockClear();
      const queue = new InMemoryJobQueue({
        $queryRaw: vi
          .fn()
          .mockResolvedValueOnce([{ installed: true }])
          .mockResolvedValueOnce([row])
          .mockResolvedValue([]),
        $executeRaw: update,
      } as unknown as PrismaClient);
      await queue.start(target);
      await queue.awaitIdle();
      const next = new Date(Date.now() + 60000);
      expect(update).toHaveBeenLastCalledWith(
        expect.anything(),
        attempts,
        next.toISOString(),
        row.key,
        JSON.stringify(row.payload),
        attempts - 1,
        update.mock.calls[0]?.at(2),
      );
      expect(queue.failureCounts()).toHaveLength(attempts === 3 ? 1 : 0);
      await queue.close();
      row.attempts = attempts;
      row.run_at = next;
      vi.setSystemTime(next);
    }
  });

  it("acknowledges only the original cleanup when its handler queues a replacement", async () => {
    const backups: string[] = [];
    const acknowledge = vi.fn().mockResolvedValue(1);
    const queue = new InMemoryJobQueue({
      $queryRaw: vi
        .fn()
        .mockResolvedValueOnce([{ installed: true }])
        .mockResolvedValue([]),
      $executeRawUnsafe: async (_sql: string, _name: string, payload: string) =>
        backups.push(payload),
      $executeRaw: acknowledge,
    } as unknown as PrismaClient);
    const target = handlers();
    target["cli.profile.cleanup"] = async () =>
      queue.enqueue({ ...cleanup, availableAt: new Date(Date.now() + 60000) });
    await queue.start(target);
    await queue.enqueue(cleanup);
    await queue.awaitIdle();
    expect(backups).toHaveLength(2);
    expect(backups[0]).not.toEqual(backups[1]);
    expect(acknowledge).toHaveBeenCalledWith(
      expect.anything(),
      cleanup.replaceKey,
      backups[0],
      0,
      expect.any(String),
    );
    await queue.close();
  });

  it("reports failed descendants after draining without exposing payloads or errors", async () => {
    const queue = new InMemoryJobQueue();
    const target = handlers();
    target["run.continue"] = async () => {
      await queue.enqueue({ name: "history.compact", payload: { threadId: "fixture-thread" } });
      await queue.enqueue({ name: "history.compact", payload: { threadId: "fixture-thread" } });
    };
    target["history.compact"] = async () => {
      throw new Error("fixture-private-error");
    };
    await queue.start(target);
    await queue.enqueue({ name: "run.continue", payload: { runId: "fixture-run" } });
    await queue.awaitIdle();
    const counts = queue.failureCounts();
    expect(counts).toEqual([{ name: "history.compact", count: 2 }]);
    expect(JSON.stringify(counts)).not.toContain("fixture-private");
    counts[0]!.count = 99;
    expect(queue.failureCounts()[0]!.count).toBe(2);
    await queue.close();
  });

  it("keeps a newer keyed job when the running one asks to wait", async () => {
    vi.useFakeTimers();
    const queue = new InMemoryJobQueue();
    const target = handlers();
    const replaceKey = "run:fixture";
    const replacement = { name: "run.continue", payload: { runId: "new" }, replaceKey } as const;
    vi.mocked(target["run.continue"]).mockImplementationOnce(async () => {
      await queue.enqueue({ ...replacement, availableAt: new Date(Date.now() + 2_000) });
      throw new RetryJobLaterError(1_000, { held: true });
    });
    await queue.start(target);
    await queue.enqueue({ ...replacement, payload: { runId: "old" } });
    await queue.awaitIdle();
    await vi.advanceTimersByTimeAsync(2_000);
    expect(target["run.continue"]).toHaveBeenCalledTimes(2);
    expect(target["run.continue"]).toHaveBeenLastCalledWith(
      replacement.payload,
      undefined,
      LAST_ATTEMPT,
    );
    expect(queue.failureCounts()).toEqual([]);
    await queue.close();
  });

  it("waits for due descendants without closing the queue or running future work", async () => {
    vi.useFakeTimers();
    const queue = new InMemoryJobQueue();
    const target = handlers();
    target["run.continue"] = vi.fn(async () => {
      await queue.enqueue({ name: "history.compact", payload: { threadId: "thread-1" } });
    });
    await queue.start(target);
    await queue.enqueue({ name: "run.continue", payload: { runId: "run-1" } });
    await queue.enqueue({
      name: "computer.sleep",
      payload: { computerId: "future" },
      availableAt: new Date(Date.now() + 1_000),
    });
    await queue.awaitIdle();
    expect(target["run.continue"]).toHaveBeenCalledTimes(1);
    expect(target["history.compact"]).toHaveBeenCalledTimes(1);
    expect(target["computer.sleep"]).not.toHaveBeenCalled();
    await queue.enqueue({ name: "run.continue", payload: { runId: "run-2" } });
    await queue.awaitIdle();
    expect(target["run.continue"]).toHaveBeenCalledTimes(2);
    await queue.close();
  });

  it("says when the last unfinished job of a named queue is due", async () => {
    vi.useFakeTimers();
    const queue = new InMemoryJobQueue();
    const target = handlers();
    const running = deferred();
    target["messaging.inbound_settle"] = vi.fn(() => running.promise);
    await queue.start(target);
    const settle = (handle: string, identityId: string, dueAt: Date) =>
      messagingInboundSettleJob(
        { provider: "chat", handle, identityId, ...WHERE, text: "", attachments: [] },
        dueAt,
      );
    const none = { until: null, own: false };
    expect(await queue.pendingUntil("messaging.inbound:identity-1")).toEqual(none);

    const later = new Date(Date.now() + 60_000);
    const first = settle("message-1", "identity-1", new Date(Date.now() + 1_000));
    await queue.enqueue(first);
    await queue.enqueue(settle("message-2", "identity-1", later));
    await queue.enqueue(settle("message-3", "identity-2", new Date(Date.now() + 120_000)));
    expect(await queue.pendingUntil("messaging.inbound:identity-1")).toEqual({
      until: later,
      own: false,
    });
    // With a job's key, the answer also says whether that job is queued.
    expect(await queue.pendingUntil("messaging.inbound:identity-1", first.replaceKey)).toEqual({
      until: null,
      own: true,
    });

    // A running job is still unfinished, and due now.
    await queue.cancel(settle("message-2", "identity-1", later).replaceKey!);
    await vi.advanceTimersByTimeAsync(1_000);
    expect(target["messaging.inbound_settle"]).toHaveBeenCalledOnce();
    expect(await queue.pendingUntil("messaging.inbound:identity-1")).toEqual({
      until: new Date(Date.now()),
      own: false,
    });

    running.resolve();
    await queue.awaitIdle();
    expect(await queue.pendingUntil("messaging.inbound:identity-1")).toEqual(none);
    await queue.close();
  });

  it("holds no named queue back with a job ended in a transaction", async () => {
    vi.useFakeTimers();
    const queue = new InMemoryJobQueue();
    await queue.start(handlers());
    const job = messagingInboundSettleJob(
      {
        provider: "chat",
        handle: "message-1",
        identityId: "identity-1",
        ...WHERE,
        text: "",
        attachments: [],
      },
      new Date(Date.now() + 60 * 60_000),
    );
    await queue.enqueue(job);
    // Not transactional, so the job stays queued, but the message it backed up has settled.
    await queue.cancelIn({} as JobTransaction, job.replaceKey!);
    expect(await queue.pendingUntil("messaging.inbound:identity-1")).toEqual({
      until: null,
      own: false,
    });
    // Written again under its key, it counts again.
    await queue.enqueue(job);
    expect((await queue.pendingUntil("messaging.inbound:identity-1")).until).toEqual(
      job.availableAt,
    );
    await queue.close();
  });

  it("makes the followers at the head of a named queue due now, in their order", async () => {
    vi.useFakeTimers();
    const queue = new InMemoryJobQueue();
    const target = handlers();
    await queue.start(target);
    const hour = 60 * 60_000;
    const settle = (handle: string, dueIn: number, follower: boolean) =>
      messagingInboundSettleJob(
        {
          provider: "chat",
          handle,
          identityId: "identity-1",
          spaceId: "space-1",
          botId: "bot-1",
          receivedAt: 0,
          text: "",
          attachments: [],
          ...(follower ? { follower: true } : {}),
        },
        new Date(Date.now() + dueIn),
      );
    const settling = settle("settling", hour, false);
    await queue.enqueue(settling);
    await queue.enqueue(settle("first", hour + 1, true));
    await queue.enqueue(settle("second", hour + 2, true));
    await queue.enqueue(settle("downloading", 2 * hour, false));
    await queue.enqueue(settle("behind", 2 * hour + 1, true));

    await queue.releaseFollowersIn(
      { $executeRawUnsafe: vi.fn() },
      "messaging.inbound:identity-1",
      settling.replaceKey,
    );
    await vi.advanceTimersByTimeAsync(1);
    const settled = () =>
      vi
        .mocked(target["messaging.inbound_settle"])
        .mock.calls.map(([payload]) => (payload as { handle: string }).handle);
    expect(settled()).toEqual(["first", "second"]);
    // The one still downloading elsewhere holds the follower behind it.
    await vi.advanceTimersByTimeAsync(hour);
    expect(settled()).toEqual(["first", "second", "settling"]);
    await queue.close();
  });

  it("releases the followers from inside the running job they waited for", async () => {
    vi.useFakeTimers();
    const queue = new InMemoryJobQueue();
    const target = handlers();
    const settle = (handle: string, dueIn: number, follower: boolean) =>
      messagingInboundSettleJob(
        {
          provider: "chat",
          handle,
          identityId: "identity-1",
          spaceId: "space-1",
          botId: "bot-1",
          receivedAt: 0,
          text: "",
          attachments: [],
          ...(follower ? { follower: true } : {}),
        },
        new Date(Date.now() + dueIn),
      );
    const settling = settle("settling", 1_000, false);
    target["messaging.inbound_settle"] = vi.fn(async ({ handle }) => {
      if (handle === "settling") {
        await queue.releaseFollowersIn(
          { $executeRawUnsafe: vi.fn() },
          "messaging.inbound:identity-1",
          settling.replaceKey,
        );
      }
    });
    await queue.start(target);
    await queue.enqueue(settling);
    await queue.enqueue(settle("behind", 60 * 60_000, true));

    await vi.advanceTimersByTimeAsync(1_000);
    await vi.advanceTimersByTimeAsync(1);
    expect(
      vi
        .mocked(target["messaging.inbound_settle"])
        .mock.calls.map(([payload]) => (payload as { handle: string }).handle),
    ).toEqual(["settling", "behind"]);
    await queue.close();
  });

  it("keeps a replaced job's place when named jobs share a deadline", async () => {
    vi.useFakeTimers();
    const queue = new InMemoryJobQueue();
    const target = handlers();
    await queue.start(target);
    const due = new Date(Date.now() + 10);
    for (const id of ["first", "second", "first"]) {
      await queue.enqueue({ ...messagingSendJob(id, due), queueName: "outbound" });
    }
    await vi.advanceTimersByTimeAsync(10);
    expect(vi.mocked(target["messaging.send"]).mock.calls.map(([job]) => job.outboundId)).toEqual([
      "first",
      "second",
    ]);
    await queue.close();
  });

  it("delivers delayed jobs", async () => {
    vi.useFakeTimers();
    const queue = new InMemoryJobQueue();
    const target = handlers();
    await queue.start(target);
    await queue.enqueue({
      name: "run.continue",
      payload: { runId: "run-1" },
      availableAt: new Date(Date.now() + 1_000),
    });

    await vi.advanceTimersByTimeAsync(999);
    expect(target["run.continue"]).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    expect(target["run.continue"]).toHaveBeenCalledWith(
      { runId: "run-1" },
      undefined,
      LAST_ATTEMPT,
    );
    await queue.close();
  });

  it("replaces and cancels keyed jobs", async () => {
    vi.useFakeTimers();
    const queue = new InMemoryJobQueue();
    const target = handlers();
    await queue.start(target);
    await queue.enqueue({
      name: "computer.sleep",
      payload: { computerId: "old" },
      availableAt: new Date(Date.now() + 1_000),
      replaceKey: "computer.sleep:1",
    });
    await queue.enqueue({
      name: "computer.sleep",
      payload: { computerId: "new" },
      availableAt: new Date(Date.now() + 1_000),
      replaceKey: "computer.sleep:1",
    });
    await vi.advanceTimersByTimeAsync(1_000);
    expect(target["computer.sleep"]).toHaveBeenCalledTimes(1);
    expect(target["computer.sleep"]).toHaveBeenCalledWith(
      { computerId: "new" },
      undefined,
      LAST_ATTEMPT,
    );

    await queue.enqueue({
      name: "computer.sleep",
      payload: { computerId: "cancelled" },
      availableAt: new Date(Date.now() + 1_000),
      replaceKey: "computer.sleep:2",
    });
    await queue.cancel("computer.sleep:2");
    await vi.advanceTimersByTimeAsync(1_000);
    expect(target["computer.sleep"]).toHaveBeenCalledTimes(1);
    await queue.close();
  });

  it("replaces concurrent jobs atomically and cancels the entire pending key", async () => {
    const queue = new InMemoryJobQueue();
    const target = handlers();
    await queue.start(target);
    const enqueue = (replaceKey: string, computerId: string) =>
      queue.enqueue({ name: "computer.sleep", payload: { computerId }, replaceKey });
    await Promise.all([
      enqueue("keep", "old"),
      enqueue("keep", "new"),
      enqueue("cancel", "first"),
      enqueue("cancel", "second"),
    ]);
    await queue.cancel("cancel");
    await queue.awaitIdle();
    expect(target["computer.sleep"]).toHaveBeenCalledExactlyOnceWith(
      { computerId: "new" },
      undefined,
      LAST_ATTEMPT,
    );
    await queue.close();
  });

  it("keeps a transaction's jobs through a cancel its transaction may roll back", async () => {
    vi.useFakeTimers();
    const queue = new InMemoryJobQueue();
    const target = handlers();
    const tx = { $executeRawUnsafe: vi.fn(async () => 0) };
    await queue.start(target);
    const dueAt = new Date(Date.now() + 1_000);
    await queue.enqueueIn(tx, messagingSendJob("kept", dueAt));
    await queue.cancelIn(tx, messagingSendJobKey("kept"));

    await vi.advanceTimersByTimeAsync(999);
    expect(target["messaging.send"]).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    // Its handler finds the message settled, or sends it if that transaction rolled back.
    expect(target["messaging.send"]).toHaveBeenCalledExactlyOnceWith(
      { outboundId: "kept" },
      undefined,
      LAST_ATTEMPT,
    );
    await queue.close();
  });

  it("leaves a keyed job in place when asked to keep the existing one", async () => {
    vi.useFakeTimers();
    const queue = new InMemoryJobQueue();
    const target = handlers();
    await queue.start(target);
    await queue.enqueue({
      name: "run.continue",
      payload: { runId: "backed-off" },
      availableAt: new Date(Date.now() + 5_000),
      replaceKey: "run:run-1",
    });
    await queue.enqueue({
      name: "run.continue",
      payload: { runId: "pulled-forward" },
      replaceKey: "run:run-1",
      keepExisting: true,
    });
    await vi.advanceTimersByTimeAsync(1_000);
    expect(target["run.continue"]).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(4_000);
    expect(target["run.continue"]).toHaveBeenCalledTimes(1);
    expect(target["run.continue"]).toHaveBeenCalledWith(
      { runId: "backed-off" },
      undefined,
      LAST_ATTEMPT,
    );
    await queue.close();
  });

  it("repairs a running occurrence only once its lock is stale", async () => {
    vi.useFakeTimers();
    const queue = new InMemoryJobQueue();
    const pending = deferred();
    const wake = vi.fn(() => pending.promise);
    await queue.start({ ...handlers(), "routine.wakeup": wake });
    const job = routineWakeupJob("running", new Date());
    try {
      await queue.enqueue(job);
      await vi.advanceTimersByTimeAsync(1);
      expect(wake).toHaveBeenCalledOnce();
      const repair = () =>
        queue.enqueue({
          ...job,
          keepExisting: true,
          replaceLockedBefore: new Date(Date.now() - 1000),
        });
      await repair();
      await vi.advanceTimersByTimeAsync(1);
      expect(wake).toHaveBeenCalledOnce();
      await vi.advanceTimersByTimeAsync(1000);
      await repair();
      await vi.advanceTimersByTimeAsync(1);
      expect(wake).toHaveBeenCalledTimes(2);
    } finally {
      pending.resolve();
      await queue.close();
    }
  });

  it("runs the repaired routine at its new time even when a later timer exists", async () => {
    vi.useFakeTimers();
    const queue = new InMemoryJobQueue();
    const target = handlers();
    await queue.start(target);
    const due = new Date(Date.now() + 1000);
    await queue.enqueue(routineWakeupJob("edited", new Date(Date.now() + 5000)));
    await queue.enqueue({ ...routineWakeupJob("edited", due), keepExisting: true });
    await vi.advanceTimersByTimeAsync(1000);
    expect(target["routine.wakeup"]).toHaveBeenCalledWith(
      { routineId: "edited", scheduledFor: due.toISOString() },
      undefined,
      LAST_ATTEMPT,
    );
    await vi.advanceTimersByTimeAsync(4000);
    expect(target["routine.wakeup"]).toHaveBeenCalledTimes(1);
    await queue.close();
  });

  it("keeps attempts and run_at when the keyed job is still in backoff", async () => {
    vi.useFakeTimers();
    const queue = new InMemoryJobQueue();
    const target = handlers();
    await queue.start(target);
    const runAt = new Date(Date.now() + 5_000);
    await queue.enqueue({
      name: "run.continue",
      payload: { runId: "backed-off" },
      availableAt: runAt,
      replaceKey: "run:run-1",
      maxAttempts: 3,
    });
    queue.recordFailedAttempt("run:run-1");
    await queue.enqueue({
      name: "run.continue",
      payload: { runId: "pulled-forward" },
      availableAt: new Date(Date.now() + 1_000),
      replaceKey: "run:run-1",
      keepExisting: true,
    });
    expect(queue.keyedJob("run:run-1")).toEqual({
      attempts: 1,
      maxAttempts: 3,
      availableAt: runAt,
    });
    await vi.advanceTimersByTimeAsync(1_000);
    expect(target["run.continue"]).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(4_000);
    expect(target["run.continue"]).toHaveBeenCalledTimes(1);
    expect(target["run.continue"]).toHaveBeenCalledWith(
      { runId: "backed-off" },
      undefined,
      LAST_ATTEMPT,
    );
    await queue.close();
  });

  it("keeps exhausted jobs out of named queue order and dispatch until replaced", async () => {
    vi.useFakeTimers();
    const queue = new InMemoryJobQueue();
    const target = handlers();
    await queue.start(target);
    const job = { ...messagingSendJob("spent", new Date()), queueName: "outbound", maxAttempts: 1 };
    await queue.enqueue(job);
    queue.recordFailedAttempt(messagingSendJobKey("spent"));
    const ahead = await queue.pendingUntil("outbound");
    await vi.advanceTimersByTimeAsync(1);
    expect(ahead.until).toBeNull();
    expect(target["messaging.send"]).not.toHaveBeenCalled();
    await queue.close();
  });

  it("re-enqueues an exhausted keyed job with fresh attempts", async () => {
    vi.useFakeTimers();
    const queue = new InMemoryJobQueue();
    const target = handlers();
    await queue.start(target);
    await queue.enqueue({
      name: "run.continue",
      payload: { runId: "exhausted" },
      availableAt: new Date(Date.now() + 60_000),
      replaceKey: "run:run-1",
      maxAttempts: 1,
    });
    queue.recordFailedAttempt("run:run-1");
    const revivedAt = new Date(Date.now() + 1_000);
    await queue.enqueue({
      name: "run.continue",
      payload: { runId: "revived" },
      availableAt: revivedAt,
      replaceKey: "run:run-1",
      keepExisting: true,
    });
    expect(queue.keyedJob("run:run-1")).toEqual({
      attempts: 0,
      maxAttempts: 25,
      availableAt: revivedAt,
    });
    await vi.advanceTimersByTimeAsync(1_000);
    expect(target["run.continue"]).toHaveBeenCalledTimes(1);
    expect(target["run.continue"]).toHaveBeenCalledWith(
      { runId: "revived" },
      undefined,
      LAST_ATTEMPT,
    );
    await queue.close();
  });

  it("enqueues a keepExisting job when none is queued for that key", async () => {
    vi.useFakeTimers();
    const queue = new InMemoryJobQueue();
    const target = handlers();
    await queue.start(target);
    const runAt = new Date(Date.now() + 1_000);
    await queue.enqueue({
      name: "run.continue",
      payload: { runId: "fresh" },
      availableAt: runAt,
      replaceKey: "run:missing",
      keepExisting: true,
    });
    expect(queue.keyedJob("run:missing")).toEqual({
      attempts: 0,
      maxAttempts: 25,
      availableAt: runAt,
    });
    await vi.advanceTimersByTimeAsync(1_000);
    expect(target["run.continue"]).toHaveBeenCalledTimes(1);
    expect(target["run.continue"]).toHaveBeenCalledWith(
      { runId: "fresh" },
      undefined,
      LAST_ATTEMPT,
    );
    await queue.close();
  });

  it.each([
    ["stop", "stop"],
    ["close", "close"],
    ["stop", "close"],
    ["close", "stop"],
  ] as const)("waits for an active handler before %s/%s", async (first, second) => {
    const queue = new InMemoryJobQueue();
    let releaseHandler: Deferred | undefined;
    let nestedEnqueueFailed = false;
    let delayedEnqueueFailed = false;
    let chainedEnqueueFailed = false;
    const started = deferred();
    const target = handlers();
    target["computer.sleep"] = vi.fn(async () => {
      try {
        await queue.enqueue({ name: "run.continue", payload: { runId: "chained-run" } });
      } catch {
        chainedEnqueueFailed = true;
      }
    });
    target["run.continue"] = vi.fn(async () => {
      started.resolve();
      releaseHandler = deferred();
      await releaseHandler.promise;
      try {
        await queue.enqueue({
          name: "computer.sleep",
          payload: { computerId: "computer-1" },
          replaceKey: "keep-during-close",
        });
        await queue.enqueue({
          name: "computer.sleep",
          payload: { computerId: "cancelled-computer" },
          replaceKey: "cancel-during-close",
        });
        await queue.cancel("cancel-during-close");
      } catch {
        nestedEnqueueFailed = true;
      }
      try {
        await queue.enqueue({
          name: "routine.wakeup",
          payload: { routineId: "routine-1", scheduledFor: "2099-01-01T00:00:00.000Z" },
          availableAt: new Date("2099-01-01T00:00:00.000Z"),
        });
      } catch {
        delayedEnqueueFailed = true;
      }
    });
    await queue.start(target);
    await queue.enqueue({ name: "run.continue", payload: { runId: "run-1" } });
    await started.promise;

    const closing = Promise.all([queue[first](), queue[second]()] as const);
    const closeState = await Promise.race([
      closing.then(() => "closed" as const),
      new Promise<"waiting">((resolve) => setTimeout(() => resolve("waiting"), 5)),
    ]);
    releaseHandler?.resolve();
    await closing;
    expect(closeState).toBe("waiting");
    expect(nestedEnqueueFailed).toBe(false);
    expect(delayedEnqueueFailed).toBe(false);
    expect(chainedEnqueueFailed).toBe(true);
    expect(target["computer.sleep"]).toHaveBeenCalledTimes(1);
    expect(target["run.continue"]).toHaveBeenCalledTimes(1);
    expect(target["routine.wakeup"]).not.toHaveBeenCalled();
    await queue.close();
  });

  it.each(["stop", "close"] as const)(
    "drains a keyed enqueue started just before %s",
    async (action) => {
      const queue = new InMemoryJobQueue();
      const target = handlers();
      await queue.start(target);
      const job = {
        name: "computer.sleep",
        payload: { computerId: "first" },
        replaceKey: "sleep",
      } as const;
      const first = queue.enqueue(job);
      const last = queue.enqueue({ ...job, payload: { computerId: "last" } });
      await Promise.all([first, last, queue[action]()]);
      expect(target["computer.sleep"]).toHaveBeenCalledExactlyOnceWith(
        { computerId: "last" },
        undefined,
        LAST_ATTEMPT,
      );
      await expect(queue.enqueue(job)).rejects.toThrow(action === "stop" ? "stopped" : "closed");
    },
  );

  it("drains an accepted immediate timer during close", async () => {
    const queue = new InMemoryJobQueue();
    const target = handlers();
    await queue.start(target);

    await queue.enqueue({ name: "computer.sleep", payload: { computerId: "computer-1" } });
    await queue.close();

    expect(target["computer.sleep"]).toHaveBeenCalledOnce();
  });

  it("rejects jobs after stop until the worker restarts", async () => {
    const queue = new InMemoryJobQueue();
    const target = handlers();
    await queue.start(target);
    await queue.stop();

    await expect(
      queue.enqueue({ name: "computer.sleep", payload: { computerId: "computer-1" } }),
    ).rejects.toThrow("Background job publisher is stopped");

    await queue.start(target);
    await queue.enqueue({ name: "computer.sleep", payload: { computerId: "computer-1" } });
    await queue.close();
    expect(target["computer.sleep"]).toHaveBeenCalledOnce();
  });

  it("unwraps correlation envelopes and restores request traces", async () => {
    const { createLogger, createTestSink, installLogger, runWithLogContext } = await import(
      "@rakazo/logging"
    );
    const sink = createTestSink();
    installLogger(createLogger({ service: "rakazo-worker", sinks: [sink] }));
    const queue = new InMemoryJobQueue();
    const target = handlers();
    await queue.start(target);
    await runWithLogContext(
      { "trace.id": "a".repeat(32), "span.id": "b".repeat(16), "request.id": "req-1" },
      async () => {
        await queue.enqueue({ name: "run.continue", payload: { runId: "run-traced" } });
      },
    );
    await queue.close();
    expect(target["run.continue"]).toHaveBeenCalledWith(
      { runId: "run-traced" },
      undefined,
      LAST_ATTEMPT,
    );
    expect(sink.events.some((event) => event.message === "job.completed")).toBe(true);
    expect(
      sink.events.some(
        (event) => event["trace.id"] === "a".repeat(32) && event["run.id"] === "run-traced",
      ),
    ).toBe(true);
  });

  it("keeps wrapped payloads readable by workers that do not unwrap envelopes", async () => {
    const { wrapJobPayload } = await import("@rakazo/logging");
    const { parseBackgroundJob } = await import("@rakazo/adapter-kit");
    const wrapped = wrapJobPayload(
      { runId: "run-rollback" },
      { jobId: "job-1", traceId: "a".repeat(32) },
    );
    expect(parseBackgroundJob("run.continue", wrapped)).toEqual({
      name: "run.continue",
      payload: { runId: "run-rollback" },
    });
  });
});

describe("createDeadJobPruner", () => {
  afterEach(() => {
    vi.restoreAllMocks();
    installLogger(createLogger({ service: "test", level: "off", sinks: [] }));
  });

  it("deletes old exhausted jobs in batches about once an hour and logs the count", async () => {
    const sink = createTestSink();
    installLogger(createLogger({ service: "test", sinks: [sink] }));
    let now = new Date("2026-01-01T00:00:00.000Z").getTime();
    vi.spyOn(Date, "now").mockImplementation(() => now);
    const query = vi
      .fn()
      // No abandoned seat updates or last attempts.
      .mockResolvedValueOnce({ rows: [] })
      .mockResolvedValueOnce({ rows: [] })
      .mockResolvedValueOnce({
        rows: [
          { identifier: "computer.sleep", removed: 600 },
          { identifier: "run.interactive", removed: 400 },
        ],
      })
      .mockResolvedValueOnce({
        rows: [
          { identifier: "run.continue", removed: 1 },
          { identifier: "computer.sleep", removed: 2 },
        ],
      })
      .mockResolvedValue({ rows: [] });
    const prune = createDeadJobPruner({ query } as never);

    await prune();
    await prune();

    // The second pass, within the hour, only looks for abandoned jobs.
    expect(query).toHaveBeenCalledTimes(6);
    const [sql, params] = query.mock.calls[2]!;
    expect(params).toEqual([
      DEAD_JOB_RETENTION_DAYS,
      1_000,
      "billing.sync-seats",
      "billing.sync-seats:",
    ]);
    // Only exhausted, unlocked rows, rechecked by the delete itself, and never retry notices.
    expect(sql).toContain("dead.attempts >= dead.max_attempts and dead.locked_at is null");
    expect(sql).toContain("jobs.attempts >= jobs.max_attempts and jobs.locked_at is null");
    expect(sql).toContain("tasks.identifier <> 'routine.retry'");
    expect(sink.events).toContainEqual(
      expect.objectContaining({
        message: "jobs.dead_pruned",
        "jobs.removed": 1_003,
        "jobs.removed_by_type": "computer.sleep=602,run.continue=401",
      }),
    );

    now += 60 * 60 * 1000;
    await prune();
    expect(query).toHaveBeenCalledTimes(9);
    expect(sink.events.filter((event) => event.message === "jobs.dead_pruned")).toHaveLength(1);
  });
});

describe("createDeadJobPruner when the abandoned-attempt scan fails", () => {
  it("still prunes old exhausted jobs", async () => {
    installLogger(createLogger({ service: "test", sinks: [createTestSink()] }));
    const query = vi
      .fn()
      .mockRejectedValueOnce(new Error("connection reset"))
      .mockResolvedValue({ rows: [] });
    await createDeadJobPruner({ query } as never)();
    expect(query).toHaveBeenCalledTimes(3);
    expect(String(query.mock.calls[2]![0])).toContain("delete from graphile_worker._private_jobs");
  });
});

describe("JOB_DRAIN_TIMEOUT_MS", () => {
  it("ends before the idle sweep would replace a sleep job that is still draining", () => {
    expect(JOB_DRAIN_TIMEOUT_MS).toBeLessThan(ABANDONED_SUSPEND_CLAIM_MS);
  });

  // Docker kills the worker once its stop_grace_period runs out, which would leave its jobs locked.
  it.each(["docker-compose.yml", "docker-compose.images.yml", "docker-compose.prod.yml"])(
    "ends before %s kills a stopping worker",
    (file) => {
      const compose = readFileSync(
        path.resolve(import.meta.dirname, "../../../../../infra/compose", file),
        "utf8",
      );
      const worker = compose.slice(compose.indexOf("\n  worker:\n") + 1);
      const block = worker.slice(0, worker.search(/\n {2}[a-z]/));
      const minutes = Number(/\n {4}stop_grace_period: (\d+)m\n/.exec(block)?.[1]);
      expect(minutes * 60_000).toBeGreaterThanOrEqual(JOB_DRAIN_TIMEOUT_MS + 5 * 60_000);
    },
  );
});
