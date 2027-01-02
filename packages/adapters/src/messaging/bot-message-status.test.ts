import { describe, expect, it, vi } from "vitest";
import { checkDelegatedRequestStatus, mapRunStatusToDelegatedState } from "./bot-message-status.js";

const caller = {
  spaceId: "space-1",
  userId: "user-1",
  threadId: "thread-lead",
  botId: "bot-lead",
};

describe("mapRunStatusToDelegatedState", () => {
  it("maps run statuses without leaking internal states", () => {
    expect(mapRunStatusToDelegatedState("queued")).toBe("queued");
    expect(mapRunStatusToDelegatedState("leased")).toBe("queued");
    expect(mapRunStatusToDelegatedState("running")).toBe("in_progress");
    expect(mapRunStatusToDelegatedState("waiting_input")).toBe("waiting_on_user");
    expect(mapRunStatusToDelegatedState("waiting_takeover")).toBe("waiting_on_user");
    expect(mapRunStatusToDelegatedState("completed")).toBe("completed");
    expect(mapRunStatusToDelegatedState("failed")).toBe("failed");
    expect(mapRunStatusToDelegatedState("cancelled")).toBe("cancelled");
    expect(mapRunStatusToDelegatedState(null)).toBe("delivered");
  });
});

describe("checkDelegatedRequestStatus", () => {
  it("returns not_found when the reference does not belong to the caller", async () => {
    const prisma = {
      message: {
        findFirst: vi.fn().mockResolvedValue(null),
        findMany: vi.fn(),
      },
      run: { findFirst: vi.fn() },
    };
    const result = await checkDelegatedRequestStatus(prisma as never, caller, "msg-unknown");
    expect(result).toEqual({ ok: false, error: "not_found" });
    expect(prisma.run.findFirst).not.toHaveBeenCalled();
  });

  it("does not count status updates as a final answer", async () => {
    const prisma = {
      message: {
        findFirst: vi.fn().mockResolvedValue({
          id: "msg-out-1",
          blocks: [
            {
              kind: "bot_message_sent",
              toBotId: "bot-worker",
              toBotName: "Worker",
              text: "Prepare report",
              intent: "request",
            },
          ],
        }),
        findMany: vi.fn().mockResolvedValue([
          {
            blocks: [
              {
                kind: "bot_message_received",
                fromBotId: "bot-worker",
                fromBotName: "Worker",
                text: "Still working on it",
                intent: "status",
              },
            ],
          },
        ]),
      },
      run: {
        findFirst: vi.fn().mockResolvedValue({ status: "running" }),
      },
    };

    const result = await checkDelegatedRequestStatus(prisma as never, caller, "msg-out-1");
    expect(result).toEqual({
      ok: true,
      requestRef: "msg-out-1",
      botId: "bot-worker",
      status: "in_progress",
      hasFinalAnswer: false,
    });
  });

  it("reports hasFinalAnswer true once a result reply arrives from the teammate", async () => {
    const prisma = {
      message: {
        findFirst: vi.fn().mockResolvedValue({
          id: "msg-out-2",
          blocks: [
            {
              kind: "bot_message_sent",
              toBotId: "bot-worker",
              toBotName: "Worker",
              text: "Prepare report",
              intent: "request",
            },
          ],
        }),
        findMany: vi.fn().mockResolvedValue([
          {
            blocks: [
              {
                kind: "bot_message_received",
                fromBotId: "bot-worker",
                fromBotName: "Worker",
                text: "Report ready",
                intent: "result",
              },
            ],
          },
        ]),
      },
      run: {
        findFirst: vi.fn().mockResolvedValue({ status: "completed" }),
      },
    };

    const result = await checkDelegatedRequestStatus(prisma as never, caller, "msg-out-2");
    expect(result).toEqual({
      ok: true,
      requestRef: "msg-out-2",
      botId: "bot-worker",
      status: "completed",
      hasFinalAnswer: true,
    });
  });
});
