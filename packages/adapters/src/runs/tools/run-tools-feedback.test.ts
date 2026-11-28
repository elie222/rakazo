import type { MessageBlock } from "@rakazo/contracts";
import { sanitizeUtf16ForJson, toolRequiresApproval, toolResultTaintsRun } from "@rakazo/core";
import { describe, expect, it, vi } from "vitest";
import { selectBuiltinToolsForRun } from "./run-tool-selection.js";
import { FEEDBACK_REPORTS_PER_HOUR, feedbackTools } from "./run-tools-feedback.js";

type Report = Record<string, unknown> & { userId: string; createdAt: Date };

function fakeRun(existing: Report[] = [], trigger = "user") {
  const reports = [...existing];
  const messages: MessageBlock[][] = [];
  const steps: string[] = [];
  const txOptions: unknown[] = [];
  const notify = vi.fn(async () => {});
  const tx = {
    $executeRaw: vi.fn(async () => 1),
    $queryRaw: vi.fn(async (sql: TemplateStringsArray, ...values: unknown[]) => {
      if (sql.join("").includes("pg_advisory_xact_lock")) steps.push(`lock:${String(values[0])}`);
      return [];
    }),
    thread: {
      update: async () => {
        steps.push("thread");
        return { nextMessageSeq: 2, nextEventSeq: 2, spaceId: "space-1" };
      },
    },
    run: { findUnique: async () => ({ status: "running", firstResponseAt: new Date() }) },
    message: {
      create: async ({ data }: { data: { blocks: MessageBlock[] } }) => {
        messages.push(data.blocks);
        return { id: "message-1" };
      },
    },
    event: { create: async () => ({ seq: 1 }) },
    feedbackReport: {
      count: async ({ where }: { where: { userId: string; createdAt: { gte: Date } } }) => {
        steps.push("count");
        return reports.filter(
          (report) => report.userId === where.userId && report.createdAt >= where.createdAt.gte,
        ).length;
      },
      create: async ({ data }: { data: { userId: string; description: string } }) => {
        steps.push("create");
        const id = `report-${reports.length + 1}`;
        const description = sanitizeUtf16ForJson(data.description);
        reports.push({ ...data, id, description, createdAt: new Date() });
        return { id, description };
      },
    },
  };
  const ctx = {
    deps: {
      events: { notify },
      prisma: {
        $transaction: async (work: (client: typeof tx) => Promise<unknown>, options?: unknown) => {
          txOptions.push(options);
          return work(tx);
        },
      },
    },
    run: {
      id: "run-1",
      userId: "user-1",
      spaceId: "space-1",
      botId: "bot-1",
      threadId: "thread-1",
      trigger,
    },
    secrets: ["sk-test-secret"],
  };
  const call = (args: Record<string, unknown>) =>
    feedbackTools.feedback!(
      ctx as never,
      {
        name: "feedback",
        args,
        executionId: "call-1",
        finish: async (result: unknown) => result,
      } as never,
    );
  return { reports, call, messages, markUnread: tx.$executeRaw, steps, txOptions, notify };
}

describe("feedback", () => {
  it("saves the report with where it happened", async () => {
    const { reports, call } = fakeRun();
    await expect(
      call({ kind: "bug", description: "  The computer pane stayed blank.  " }),
    ).resolves.toEqual({ sent: true, id: "report-1" });
    expect(reports).toEqual([
      expect.objectContaining({
        userId: "user-1",
        spaceId: "space-1",
        botId: "bot-1",
        threadId: "thread-1",
        runId: "run-1",
        kind: "bug",
        description: "The computer pane stayed blank.",
      }),
    ]);
  });

  it("shows the exact stored description after redaction and database sanitization", async () => {
    const { reports, call, messages } = fakeRun();
    await call({ kind: "bug", description: "  The key sk-test-secret was rejected.\u0000  " });
    expect(reports[0]?.description).toBe("The key [redacted] was rejected.�");
    expect(messages).toEqual([
      [
        {
          kind: "feedback_receipt",
          reportKind: "bug",
          reportId: "report-1",
          description: reports[0]?.description,
        },
      ],
    ]);
  });

  it.each([
    { kind: "bug" },
    { kind: "bug", description: "   " },
    { kind: "praise", description: "Nice" },
    { kind: "bug", description: "x".repeat(2_001) },
    { kind: "bug", description: "Broken", email: "someone@example.test" },
  ])("rejects invalid input: %o", async (args) => {
    const { reports, call, messages } = fakeRun();
    await expect(call(args)).resolves.toHaveProperty("error");
    expect(reports).toHaveLength(0);
    expect(messages).toHaveLength(0);
  });

  it("limits how many reports one user sends in an hour", async () => {
    const recent = Array.from({ length: FEEDBACK_REPORTS_PER_HOUR }, () => ({
      userId: "user-1",
      createdAt: new Date(),
    }));
    const old = { userId: "user-1", createdAt: new Date(Date.now() - 2 * 60 * 60 * 1000) };
    const limited = fakeRun(recent);
    await expect(limited.call({ kind: "feedback", description: "More" })).resolves.toEqual({
      error: expect.stringContaining("Too many"),
    });
    const allowed = fakeRun([...recent.slice(1), old]);
    await expect(allowed.call({ kind: "feedback", description: "More" })).resolves.toMatchObject({
      sent: true,
    });
  });

  it("takes the per-user advisory lock before counting, creating, and locking the thread", async () => {
    const allowed = fakeRun();
    await expect(allowed.call({ kind: "bug", description: "Blank pane." })).resolves.toEqual({
      sent: true,
      id: "report-1",
    });
    expect(allowed.steps).toEqual([
      "lock:feedback-limit:user-1",
      "count",
      "create",
      "thread",
      "thread",
    ]);
    expect(allowed.txOptions).toEqual([
      expect.objectContaining({ isolationLevel: "ReadCommitted" }),
    ]);
    expect(allowed.notify).toHaveBeenCalledOnce();

    const full = Array.from({ length: FEEDBACK_REPORTS_PER_HOUR }, () => ({
      userId: "user-1",
      createdAt: new Date(),
    }));
    const limited = fakeRun(full);
    await expect(limited.call({ kind: "bug", description: "One too many." })).resolves.toEqual({
      error: "Too many reports in the last hour. Try again later.",
    });
    expect(limited.steps).toEqual(["lock:feedback-limit:user-1", "count"]);
    expect(limited.messages).toEqual([]);
    expect(limited.notify).not.toHaveBeenCalled();
  });

  it("asks for approval and does not taint the run", () => {
    expect(toolRequiresApproval("feedback", false)).toBe(true);
    expect(toolResultTaintsRun("feedback")).toBe(false);
  });

  it("stores background feedback without posting a hidden chat receipt", async () => {
    const { call, messages } = fakeRun([], "tickets");
    await expect(call({ kind: "bug", description: "The preview stayed blank." })).resolves.toEqual({
      sent: true,
      id: "report-1",
    });
    expect(messages).toEqual([]);
  });

  it("does not mark the chat unread for a peer-run receipt", async () => {
    const { call, messages, markUnread } = fakeRun([], "bot_message");
    await call({ kind: "bug", description: "The preview stayed blank." });
    expect(messages).toHaveLength(1);
    expect(markUnread).not.toHaveBeenCalled();
  });

  it("is offered only on runs the user started, routines included", () => {
    const offered = (trigger: string) =>
      selectBuiltinToolsForRun({
        graphicalToolsAllowed: false,
        groupId: null,
        trigger,
        semanticMemoryEnabled: false,
        messagingChannelRun: trigger === "messaging",
      }).some((tool) => tool.name === "feedback");
    expect(offered("user")).toBe(true);
    expect(offered("routine")).toBe(true);
    for (const trigger of ["webhook", "bot_message", "created"])
      expect(offered(trigger), trigger).toBe(false);
  });
});
