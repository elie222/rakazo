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

const away = (id: string, status: string, updatedAt = new Date(now).toISOString(), extra = {}) => ({
  id,
  name: `Away ${id}`,
  status,
  updatedAt,
  unread: false,
  ...extra,
});
const elsewhere = (...bots: ReturnType<typeof away>[]) => [
  { id: "open", name: "Open", bots: [away("same", "running")] },
  { id: "other", name: "Other", bots },
];

const notch = (
  active: RunActivityRow[],
  bots: { id: string; unread: boolean; snoozedUntil?: string }[] = [],
  spaces: ReturnType<typeof elsewhere> = [],
) =>
  notchState({
    active,
    bots,
    groups: [],
    spaceId: "open",
    spaces,
    now,
    waitingLine: "Needs you",
    lineOf: (row) => row.promptSnippet,
  });

it("lists the chats that need the user before the ones at work", () => {
  const state = notch([run("writer", "running"), run("editor", "waiting_input")]);
  expect(state).toEqual({
    count: 2,
    waiting: 1,
    more: 0,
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

it("gives a working group one row, titled with the group and led by the bot", () => {
  expect(notch([run("writer", "running", "launch")]).rows).toEqual([
    {
      chatKey: "group:launch",
      title: "Group launch",
      line: "Bot writer: Prompt of writer",
      status: "working",
    },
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
  expect(notch([])).toEqual({ count: 0, waiting: 0, more: 0, rows: [] });
});

it("lists other Spaces' chats with the Space name, and never the open Space twice", () => {
  const state = notch([], [], elsewhere(away("a", "running"), away("b", "waiting_input")));
  expect(state.rows).toEqual([
    {
      chatKey: "bot:b",
      title: "Away b",
      line: "Needs you",
      status: "waiting",
      spaceName: "Other",
    },
    { chatKey: "bot:a", title: "Away a", line: "Other", status: "working", spaceName: "Other" },
  ]);
  expect(state.rows.some((row) => row.chatKey === "bot:same")).toBe(false);
});

it("leaves out snoozed and idle chats in other Spaces", () => {
  const snoozedUntil = new Date(now + 60_000).toISOString();
  const state = notch(
    [],
    [],
    elsewhere(away("nap", "running", undefined, { snoozedUntil }), away("idle", "idle")),
  );
  expect(state).toEqual({ count: 0, waiting: 0, more: 0, rows: [] });
});

it("orders Needs you first, then the newest work across Spaces", () => {
  const older = new Date(now - 5000).toISOString();
  const newer = new Date(now - 1000).toISOString();
  const state = notch(
    [run("mine", "running", null, older)],
    [],
    elsewhere(away("fresh", "running", newer), away("ask", "waiting_takeover", older)),
  );
  expect(state.rows.map((row) => row.chatKey)).toEqual(["bot:ask", "bot:fresh", "bot:mine"]);
});

it("shows six rows, says how many more, and counts every chat", () => {
  const bots = Array.from({ length: 8 }, (_, index) =>
    away(`b${index}`, index === 7 ? "waiting_input" : "running"),
  );
  const state = notch([], [], elsewhere(...bots));
  expect(state.rows).toHaveLength(6);
  expect(state).toMatchObject({ count: 8, waiting: 1, more: 2 });
  expect(state.rows[0]?.status).toBe("waiting");
});
