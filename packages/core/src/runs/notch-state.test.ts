import type { RunActivityRow, RunStatus } from "@rakazo/contracts";
import { expect, it } from "vitest";
import { notchState } from "./notch-state.js";
import { STUCK_WORK_NOTIFY_AFTER_MS } from "./stuck-work.js";

const now = Date.now();
const run = (
  botId: string,
  status: RunStatus,
  groupId: string | null = null,
  updatedAt = new Date(now).toISOString(),
) =>
  ({
    botId,
    botName: `Bot ${botId}`,
    groupId,
    groupName: groupId && `Group ${groupId}`,
    status,
    updatedAt,
    promptSnippet: `Prompt of ${botId}`,
  }) as RunActivityRow;

const notch = (
  active: RunActivityRow[],
  bots: { id: string; unread: boolean; snoozedUntil?: string }[] = [],
) =>
  notchState({
    active,
    bots,
    groups: [],
    now,
    waitingLine: "Needs you",
    lineOf: (row) => row.promptSnippet,
  });

it("lists the chats that need the user before the ones at work", () => {
  const state = notch([run("writer", "running"), run("editor", "waiting_input")]);
  expect(state).toEqual({
    count: 2,
    waiting: 1,
    rows: [
      { chatKey: "bot:editor", title: "Bot editor", line: "Needs you", status: "waiting" },
      { chatKey: "bot:writer", title: "Bot writer", line: "Prompt of writer", status: "working" },
    ],
  });
});

it("shows a chat once, named after its group, with the question winning over live work", () => {
  const state = notch([
    run("writer", "running", "launch"),
    run("editor", "waiting_takeover", "launch"),
  ]);
  expect(state.rows).toEqual([
    { chatKey: "group:launch", title: "Group launch", line: "Needs you", status: "waiting" },
  ]);
});

it("leaves out snoozed chats, and shows a long-forgotten queue as work", () => {
  const old = new Date(now - STUCK_WORK_NOTIFY_AFTER_MS).toISOString();
  const state = notch(
    [run("quiet", "running"), run("stale", "queued", null, old)],
    [{ id: "quiet", unread: false, snoozedUntil: new Date(now + 60_000).toISOString() }],
  );
  expect(state.rows.map((row) => [row.chatKey, row.status])).toEqual([["bot:stale", "working"]]);
  expect(state.waiting).toBe(0);
});

it("is empty when nothing is active", () => {
  expect(notch([])).toEqual({ count: 0, waiting: 0, rows: [] });
});
