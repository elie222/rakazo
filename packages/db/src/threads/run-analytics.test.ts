import { expect, it, vi } from "vitest";
import type { PrismaClient } from "../database/client.js";
import { captureRunAnalytics } from "./run-analytics.js";

it("separates proactive replies and silent completions from ordinary routine runs without exposing the nonce", async () => {
  const analytics = { capture: vi.fn(), setPersonProperties: vi.fn(), flush: vi.fn() };
  const createdAt = new Date(0);
  const run = {
    trigger: "routine",
    userId: "owner",
    createdAt,
    clientNonce: "strategic-initiative:personal:private-bot:42",
  };
  const prisma = { run: { findUnique: async () => run } } as unknown as PrismaClient;
  for (const posted of [false, true]) {
    await captureRunAnalytics(prisma, analytics, "check", "run.completed", posted);
    expect(analytics.capture).toHaveBeenLastCalledWith(
      "owner",
      { name: "run_completed", trigger: "routine", proactive: true, posted },
      { id: "check", at: createdAt },
    );
  }
  run.clientNonce = "strategic-initiative:private-bot:42";
  await captureRunAnalytics(prisma, analytics, "ordinary", "run.completed", true);
  expect(analytics.capture).toHaveBeenLastCalledWith(
    "owner",
    { name: "run_completed", trigger: "routine" },
    { id: "ordinary", at: createdAt },
  );
});
