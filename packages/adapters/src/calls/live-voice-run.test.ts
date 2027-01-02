import type { Actor } from "@rakazo/contracts";
import { BACKGROUND_HELPER_TRIGGER } from "@rakazo/core";
import { deferred } from "@rakazo/core/test-async";
import type { PrismaClient } from "@rakazo/db";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { LiveVoiceNews } from "./live-voice-news.js";
import { LiveVoiceRuns } from "./live-voice-run.js";

beforeEach(() => vi.useFakeTimers());
afterEach(() => vi.useRealTimers());

it("announces long work once, and nothing after the call ends", async () => {
  const running = { id: "run", status: "running", trigger: "user", delegatedFromRunId: null };
  const prisma = {
    event: { findMany: async () => [] },
    run: {
      findMany: async ({ where }: { where: { id: { in?: string[] } } }) =>
        where.id.in ? [running] : [],
    },
    steeringMessage: { findMany: async () => [] },
  } as unknown as PrismaClient;
  let signal = () => {};
  const realtime = {
    subscribe: async (_topic: string, listener: () => void) => {
      signal = listener;
      return async () => {};
    },
  };
  const told: LiveVoiceNews[] = [];
  const callEnded = new AbortController();
  const runs = new LiveVoiceRuns(
    { prisma, realtime: realtime as never },
    { userId: "user", spaceId: "space" } as Actor,
    { threadId: "chat", botId: "bot", voiceCallId: "call" },
    (_callId, news) => told.push(news),
    () => {},
    callEnded.signal,
  );
  await runs.follow({ callId: "d1", text: "", messageId: "m1", runId: "run", joined: false });
  for (let minute = 0; minute < 3; minute += 1) {
    await vi.advanceTimersByTimeAsync(60_000);
    signal();
  }
  expect(told).toEqual([{ kind: "long" }]);
  expect(runs.working).toBe(true);

  await runs.follow({ callId: "d2", text: "", messageId: "m2", runId: "run", joined: true });
  callEnded.abort();
  await vi.advanceTimersByTimeAsync(60_000);
  expect(told).toEqual([{ kind: "long" }, { kind: "joined" }]);
  expect(runs.working).toBe(false);
});

it("does not rediscover a finished helper on a later parent update", async () => {
  const parent = { id: "parent", status: "running", trigger: "user", delegatedFromRunId: null };
  const child = {
    id: "helper",
    status: "completed",
    trigger: BACKGROUND_HELPER_TRIGGER,
    delegatedFromRunId: parent.id,
    botOutcomeReturnedAt: new Date(),
  };
  let discoveries = 0;
  const prisma = {
    event: { findMany: async () => [] },
    run: {
      findMany: async ({ where }: { where: { id: { in?: string[]; notIn?: string[] } } }) => {
        if (where.id.in) return [parent, child].filter((row) => where.id.in?.includes(row.id));
        if (where.id.notIn?.includes(child.id)) return [];
        discoveries++;
        return [child];
      },
    },
    steeringMessage: { findMany: async () => [] },
  } as unknown as PrismaClient;
  let signal = () => {};
  const ended = new AbortController();
  const runs = new LiveVoiceRuns(
    {
      prisma,
      realtime: {
        subscribe: async (_topic, listener) => {
          signal = () => listener("");
          return async () => {};
        },
      },
    },
    { userId: "user", spaceId: "space" } as Actor,
    { threadId: "chat", botId: "bot", voiceCallId: "call" },
    () => {},
    () => {},
    ended.signal,
  );
  await runs.follow({
    callId: "d",
    text: "Check",
    messageId: "m",
    runId: parent.id,
    joined: false,
  });
  await vi.advanceTimersByTimeAsync(0);
  expect(runs.working).toBe(true);
  signal();
  await vi.advanceTimersByTimeAsync(0);
  ended.abort();
  expect(discoveries).toBe(1);
});

it("reports a shared subscription failure only to the latest delegation for a run", async () => {
  const told: string[] = [];
  const runs = new LiveVoiceRuns(
    {
      prisma: {} as PrismaClient,
      realtime: {
        subscribe: async () => {
          throw new Error("offline");
        },
      },
    },
    { userId: "user", spaceId: "space" } as Actor,
    { threadId: "chat", botId: "bot", voiceCallId: "call" },
    (id, news) => told.push(`${id}:${news.kind}`),
    () => {},
    new AbortController().signal,
  );
  await Promise.all([
    runs.follow({ callId: "first", text: "one", messageId: "a", runId: "run", joined: false }),
    runs.follow({ callId: "next", text: "two", messageId: "b", runId: "run", joined: true }),
  ]);
  expect(told).toEqual(["first:joined", "next:unreachable"]);
  expect(runs.working).toBe(false);
});

it("ignores an end_call when the caller says more while it is being checked", async () => {
  const running = { id: "run", status: "running", trigger: "user", delegatedFromRunId: null };
  const effect = { seq: 5, runId: "run", payload: { tool: "end_call", callId: "call" } };
  const claim = { runId: "run", payload: { nextMessageSeq: 2 } };
  const checkStarted = deferred();
  const checkFinished = deferred();
  const prisma = {
    event: {
      findMany: async ({ where }: { where: { type: string; OR?: { seq: { gt: number } }[] } }) => {
        if (where.type === "run.steering.claimed") return [claim];
        return where.OR?.some(({ seq }) => seq.gt < effect.seq) ? [effect] : [];
      },
    },
    message: {
      findMany: async () => {
        checkStarted.resolve();
        await checkFinished.promise;
        return [{ id: "m1", seq: 1 }];
      },
    },
    run: {
      findMany: async ({ where }: { where: { id: { in?: string[] } } }) =>
        where.id.in ? [running] : [],
    },
    steeringMessage: { findMany: async () => [], findUnique: async () => null },
  } as unknown as PrismaClient;
  const end = vi.fn();
  const callEnded = new AbortController();
  const runs = new LiveVoiceRuns(
    { prisma, realtime: { subscribe: async () => async () => {} } },
    { userId: "user", spaceId: "space" } as Actor,
    { threadId: "chat", botId: "bot", voiceCallId: "call" },
    () => {},
    end,
    callEnded.signal,
  );
  await runs.follow({ callId: "d1", text: "Bye", messageId: "m1", runId: "run", joined: true });
  await checkStarted.promise;
  await runs.follow({ callId: "d2", text: "Wait", messageId: "m2", runId: "run", joined: true });
  checkFinished.resolve();
  await vi.advanceTimersByTimeAsync(0);
  expect(end).not.toHaveBeenCalled();
  expect(runs.working).toBe(true);
  callEnded.abort();
});
