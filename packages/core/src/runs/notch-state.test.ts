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
  threadStatus: status,
  updatedAt,
  unread: false,
  ...extra,
});
const elsewhere = (...bots: ReturnType<typeof away>[]) => [
  { id: "open", name: "Open", bots: [away("same", "running")] },
  { id: "other", name: "Other", bots },
];

const avatarOf = (id: string) => ({ id, color: "#FF781C", pose: "idle" });

/** The words of each row, without its avatar and times. */
const brief = (rows: ReturnType<typeof notchState>["state"]["rows"]) =>
  rows.map(({ avatar: _a, members: _m, since: _s, prompt: _p, spaceId: _i, ...text }) => text);

const compose = (
  active: RunActivityRow[],
  bots: { id: string; unread: boolean; snoozedUntil?: string }[] = [],
  spaces: ReturnType<typeof elsewhere> = [],
  extra: Partial<Parameters<typeof notchState>[0]> = {},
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
    avatarOf,
    ...extra,
  });
const notch = (...args: Parameters<typeof compose>) => compose(...args).state;
const waitingIn = (...args: Parameters<typeof compose>) => compose(...args).waiting;

it("tells each row its Space, the open one's included", () => {
  const state = notch([run("writer", "running")], [], elsewhere());
  expect(state.rows.map((row) => [row.chatKey, row.spaceId])).toEqual(
    expect.arrayContaining([["bot:writer", "open"]]),
  );
});

it("lists the chats that need the user before the ones at work", () => {
  const state = notch([run("writer", "running"), run("editor", "waiting_input")]);
  expect({ ...state, rows: brief(state.rows) }).toEqual({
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
  expect(brief(state.rows)).toEqual([
    { chatKey: "group:launch", title: "Group launch", line: "Needs you", status: "waiting" },
  ]);
});

it("gives a working group one row, titled with the group and led by the bot", () => {
  expect(brief(notch([run("writer", "running", "launch")]).rows)).toEqual([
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
  expect(brief(state.rows)).toEqual([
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

it("orders Needs you first, then the open Space's newest work, then the other Spaces'", () => {
  const older = new Date(now - 5000).toISOString();
  const newer = new Date(now - 1000).toISOString();
  const state = notch(
    [run("mine", "running", null, older)],
    [],
    elsewhere(away("fresh", "running", newer), away("ask", "waiting_takeover", older)),
  );
  // A bot's update time elsewhere is not when its work began: those rows keep the sidebar's order.
  expect(state.rows.map((row) => row.chatKey)).toEqual(["bot:ask", "bot:mine", "bot:fresh"]);
});

it("shows eight rows, says how many more, and counts every chat", () => {
  const bots = Array.from({ length: 10 }, (_, index) =>
    away(`b${index}`, index === 9 ? "waiting_input" : "running"),
  );
  const state = notch([], [], elsewhere(...bots));
  expect(state.rows).toHaveLength(8);
  expect(state).toMatchObject({ count: 10, waiting: 1, more: 2 });
  expect(state.rows[0]?.status).toBe("waiting");
});

it("gives each row its bot's avatar, a group's members, its request and when it began", () => {
  const groups = [
    { id: "launch", unread: false, members: ["a", "b", "c", "d"].map((botId) => ({ botId })) },
  ];
  const [row] = notch([run("writer", "running", "launch")], [], [], { groups }).rows;
  expect(row).toMatchObject({
    avatar: avatarOf("writer"),
    members: ["a", "b", "c"].map(avatarOf),
    prompt: "Bot writer: Prompt of writer",
    since: new Date(now).toISOString(),
  });
});

it("alerts only the chat that began to need the user since the last state", () => {
  const before = waitingIn([
    run("ask", "waiting_input"),
    run("writer", "running"),
    run("done", "running"),
  ]);
  const after = [run("ask", "waiting_input"), run("writer", "waiting_input")];
  expect(notch(after, [], [], { previous: before }).alert).toBe("bot:writer");
  // Nothing is new for the first state, for a chat that already waited, or for one that finished.
  expect(notch(after).alert).toBeUndefined();
  expect(notch(after, [], [], { previous: waitingIn(after) }).alert).toBeUndefined();
  expect(notch([run("ask", "waiting_input")], [], [], { previous: before }).alert).toBeUndefined();
});

it("remembers the chats waiting past the eighth row, and alerts only a chat it shows", () => {
  const asks = (count: number) =>
    Array.from({ length: count }, (_, index) => away(`w${index}`, "waiting_input"));
  // Nine wait: the ninth is not shown. When the first stops, it moves up but is not new.
  const before = waitingIn([], [], elsewhere(...asks(9)));
  expect(before.size).toBe(9);
  const fewer = elsewhere(...asks(9).slice(1));
  expect(notch([], [], fewer, { previous: before }).alert).toBeUndefined();
  // A newly waiting chat past the eighth row is not alerted, since the Notch could not open it.
  const more = elsewhere(...asks(8), away("late", "waiting_input"));
  expect(
    notch([], [], more, { previous: waitingIn([], [], elsewhere(...asks(8))) }).alert,
  ).toBeUndefined();
});

it("cuts a long group prompt so the desktop app accepts the row", () => {
  const long = { ...run("a", "running", "g1"), promptSnippet: "x".repeat(400) };
  const [row] = notch([long]).rows;
  expect(row?.prompt).toHaveLength(160);
  expect(row?.line).toBe(row?.prompt);
});

it("leaves out a bot in another Space whose work is in a group, not in its own chat", () => {
  const state = notch(
    [],
    [],
    elsewhere(away("grouped", "waiting_input", undefined, { threadStatus: "idle" })),
  );
  expect(state.rows).toEqual([]);
});

it("asks for the avatars of the rows shown, not of every chat at work", () => {
  const asked: string[] = [];
  const bots = Array.from({ length: 12 }, (_, index) => away(`b${index}`, "running"));
  notch([], [], elsewhere(...bots), {
    avatarOf: (id) => {
      asked.push(id);
      return avatarOf(id);
    },
  });
  expect(asked).toHaveLength(8);
});
