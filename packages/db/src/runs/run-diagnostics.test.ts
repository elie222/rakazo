import { expect, it } from "vitest";
import { readRunDiagnostics } from "./run-diagnostics.js";

const scope = { userId: "owner", spaceId: "space", threadId: "chat" };

it("separates server wait from tool time without leaking stored text into public reports", async () => {
  const run = {
    id: "private-run",
    status: "failed",
    trigger: "user",
    error: "private-provider-message",
    modelProvider: "private-host",
    sourceMessage: { createdAt: new Date(0) },
    createdAt: new Date(1000),
    startedAt: new Date(2000),
    firstResponseAt: new Date(300000),
    completedAt: new Date(305000),
    _count: { attempts: 2 },
  };
  const events = [
    { name: "shell", durationMs: 2000, outcome: "succeeded", executionId: "private-id" },
    { name: "private-connector", durationMs: 280000, outcome: "error", error: "private-error" },
  ].map((payload) => ({ id: "private-event", payload }));
  const db = {
    run: { findFirst: async () => run },
    event: { findMany: async () => events },
    usageRecord: { aggregate: async () => ({ _sum: { totalTokens: 114 } }) },
  };
  const report = await readRunDiagnostics(db as never, scope);
  expect(report).toContain("First response: 5m 00s");
  expect(report).toContain("Waiting to start: 1s");
  expect(report).toContain("Start to first response: 4m 58s");
  expect(report).toContain("other · 4m 40s · error\nshell · 2s · succeeded");
  expect(report).not.toContain("private");
});

it("does not substitute the latest run for a missing or out-of-chat message", async () => {
  const db = { message: { findFirst: async () => null } };
  expect(await readRunDiagnostics(db as never, scope, { messageId: "missing" })).toBeNull();
});
