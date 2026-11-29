import type { ThreadMessage } from "@rakazo/contracts";
import { expect, it, vi } from "vitest";

vi.mock("../api/api", () => ({ rpc: vi.fn() }));
vi.mock("expo-router", () => ({ useFocusEffect: vi.fn() }));
vi.mock("./inbox-spaces", () => ({ inboxSignal: () => ({ unread: 0, attention: 0 }) }));

const { decisionChatIds, openDecision, withDecisionAttention } = await import("./open-decisions");

const message = (seq: number, runId: string, blocks: unknown[]) =>
  ({ id: `m${seq}`, seq, runId, blocks }) as Pick<ThreadMessage, "id" | "seq" | "runId" | "blocks">;
const ask = (text: string, status = "pending") => ({ kind: "ask", text, status });
const waiting = { runId: "run-1", status: "waiting_input" as const };

it("is the pending question that ends the chat, from the waiting run", () => {
  expect(
    openDecision(waiting, [
      message(1, "run-0", [{ kind: "text", text: "Earlier" }]),
      message(2, "run-1", [ask("Send the NDA for signing?")]),
    ]),
  ).toEqual({ messageId: "m2", text: "Send the NDA for signing?" });
});

it("is gone once the chat moved on, even while the run is still marked waiting", () => {
  expect(
    openDecision(waiting, [
      message(2, "run-1", [ask("OK to deploy the launch changes?")]),
      message(3, "run-2", [{ kind: "text", text: "Merged and live." }]),
    ]),
  ).toBeNull();
});

it("is never a failed or finished run, whatever its last card says", () => {
  const messages = [message(2, "run-1", [ask("Send it?")])];
  expect(openDecision({ runId: "run-1", status: "failed" }, messages)).toBeNull();
  expect(openDecision({ runId: "run-1", status: "completed" }, messages)).toBeNull();
});

it("leaves out answered questions and forms that expired", () => {
  expect(openDecision(waiting, [message(2, "run-1", [ask("Send it?", "answered")])])).toBeNull();
  const form = {
    kind: "tool_question",
    status: "pending",
    expiresAt: "2026-01-01T00:00:00.000Z",
    question: { source: "Calendar", message: "Pick a time", fields: [] },
  };
  expect(
    openDecision(waiting, [message(2, "run-1", [form])], Date.parse("2026-01-02T00:00:00.000Z")),
  ).toBeNull();
});

it("marks only chats with an open decision as needing attention in the jump pills", () => {
  const chatIds = decisionChatIds({
    decisions: [
      { run: { botId: "b1" }, messageId: "m1", text: "Q" },
      { run: { botId: "b2", groupId: "g1" }, messageId: "m2", text: "Q" },
    ],
    settled: new Set(),
    unreadable: new Set(),
    checking: false,
  } as never);
  const stale = { unread: 0, attention: 1 };
  const bot = (id: string) => ({ type: "bot", bot: { id } }) as never;
  const group = (id: string) => ({ type: "group", group: { id } }) as never;
  expect(withDecisionAttention(bot("b1"), { unread: 0, attention: 0 }, chatIds).attention).toBe(1);
  expect(withDecisionAttention(bot("b3"), stale, chatIds).attention).toBe(0);
  // b2 asks in the group, not in its own chat.
  expect(withDecisionAttention(bot("b2"), stale, chatIds).attention).toBe(0);
  expect(withDecisionAttention(group("g1"), { unread: 0, attention: 0 }, chatIds).attention).toBe(
    1,
  );
  const pinned = {
    type: "pinned",
    chats: [
      { kind: "bot", bot: { id: "b1" } },
      { kind: "bot", bot: { id: "b3" } },
      { kind: "group", group: { id: "g1" } },
    ],
  } as never;
  expect(withDecisionAttention(pinned, { unread: 2, attention: 2 }, chatIds)).toEqual({
    unread: 2,
    attention: 2,
  });
  // Before the check is complete, the row keeps its own signal.
  expect(withDecisionAttention(bot("b3"), stale, null)).toBe(stale);
});

it("finds a tool's pending question while its run keeps running, but not a bot's ask", () => {
  const running = { runId: "run-1", status: "running" as const };
  const question = {
    kind: "tool_question",
    status: "pending",
    expiresAt: new Date(Date.now() + 60_000).toISOString(),
    question: { message: "Allow the upload?" },
  };
  expect(openDecision(running, [message(1, "run-1", [question])])).toEqual({
    messageId: "m1",
    text: "Allow the upload?",
    expiresAt: question.expiresAt,
  });
  expect(openDecision(running, [message(1, "run-1", [ask("Which file?")])])).toBeNull();
});

it("shows Needs you or the task field only once every chat was read", async () => {
  const { inboxTopState } = await import("./open-decisions");
  const check = (over: object) =>
    ({
      decisions: [],
      settled: new Set(),
      unreadable: new Set(),
      checking: false,
      ...over,
    }) as never;
  const on = { shown: true, canGiveTask: true };
  expect(inboxTopState(null, on)).toEqual({ showNeedsYou: false, showGiveTask: false });
  expect(inboxTopState(check({ checking: true }), on).showGiveTask).toBe(false);
  expect(inboxTopState(check({ unreadable: new Set(["r"]) }), on).showGiveTask).toBe(false);
  expect(inboxTopState(check({}), on)).toEqual({ showNeedsYou: false, showGiveTask: true });
  expect(inboxTopState(check({ decisions: [{}] }), on)).toEqual({
    showNeedsYou: true,
    showGiveTask: false,
  });
});
