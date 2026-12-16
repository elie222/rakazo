import type { Actor } from "@rakazo/contracts";
import type { PrismaClient } from "@rakazo/db";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { LiveVoiceNews } from "./live-voice-news.js";
import { LiveVoiceRuns } from "./live-voice-run.js";

beforeEach(() => vi.useFakeTimers());
afterEach(() => vi.useRealTimers());

it("announces long work once, and nothing after the call ends", async () => {
  const running = { id: "run", status: "running", trigger: "user", delegatedFromRunId: null };
  const prisma = {
    message: { findUnique: async () => null },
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
