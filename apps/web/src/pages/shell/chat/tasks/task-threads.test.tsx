// @vitest-environment jsdom

import type { ThreadMessage } from "@rakazo/contracts";
import type { ReactNode } from "react";
import { act } from "react";
import { flushSync } from "react-dom";
import { createRoot } from "react-dom/client";
import { describe, expect, it, vi } from "vitest";

vi.mock("@lingui/react/macro", () => ({
  Trans: ({ children }: { children: ReactNode }) => children,
  Plural: ({ value, one, other }: { value: number; one: string; other: string }) =>
    (value === 1 ? one : other).replace("#", String(value)),
  useLingui: () => ({
    i18n: { locale: "en" },
    t: (strings: TemplateStringsArray, ...values: unknown[]) =>
      strings.reduce(
        (text, part, i) => text + part + (i < values.length ? String(values[i]) : ""),
        "",
      ),
  }),
}));
const toastError = vi.hoisted(() => vi.fn());
vi.mock("@rakazo/ui-web", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@rakazo/ui-web")>()),
  toast: { error: toastError },
}));
vi.mock("@rakazo/chat-ui/web", () => ({
  ChatMarkdown: ({ children }: { children: string }) => <p>{children}</p>,
}));

import { SubagentCard } from "../../../../components/messages/SubagentCard";
import { PagesProvider } from "../../../../lib/pages/pages";
import type { TaskBot, TaskThread } from "./task-model";
import {
  chatTaskLayout,
  collectTaskThreads,
  displayState,
  needsYouCount,
  TaskThreadsContext,
  taskStatusLine,
  taskSteps,
  taskThreadReplyIds,
  withoutTaskMessages,
} from "./task-model";
import { TaskThreadsPanel } from "./task-threads-panel";

type HelperBlock = Extract<ThreadMessage["blocks"][number], { kind: "subagent" }>;

// Bot faces read the reader's motion setting, which jsdom does not have.
window.matchMedia ??= ((query: string) =>
  ({
    matches: false,
    media: query,
    addEventListener: () => {},
    removeEventListener: () => {},
  }) as unknown as MediaQueryList) as typeof window.matchMedia;

const helper = (overrides: Partial<HelperBlock> = {}): HelperBlock => ({
  kind: "subagent",
  agentId: "agent-1",
  name: "Flights",
  task: "Find flights to Lisbon",
  status: "running",
  progress: "Compared 14 fares\nChecking the connection",
  ...overrides,
});

const message = (
  id: string,
  block: HelperBlock,
  createdAt = "2027-03-02T09:00:00.000Z",
): ThreadMessage => ({
  id,
  threadId: "thread-1",
  seq: 1,
  role: "bot",
  blocks: [block],
  botId: "bot-1",
  createdAt,
});

const said = (
  id: string,
  role: "user" | "bot",
  text: string,
  createdAt: string,
  replyToMessageId?: string,
): ThreadMessage => ({
  id,
  threadId: "thread-1",
  seq: 1,
  role,
  blocks: [{ kind: "text", text }],
  botId: role === "bot" ? "bot-1" : undefined,
  ...(replyToMessageId ? { replyToMessageId } : {}),
  createdAt,
});

const none: ReadonlySet<string> = new Set();
const panel = {
  onSelect: () => {},
  onClose: () => {},
  resolved: none,
  onToggleResolved: () => {},
};

function type(field: HTMLTextAreaElement, value: string) {
  const setter = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")?.set;
  flushSync(() => {
    setter?.call(field, value);
    field.dispatchEvent(new Event("input", { bubbles: true }));
  });
}

function mount(node: ReactNode) {
  const container = document.createElement("div");
  document.body.append(container);
  const root = createRoot(container);
  flushSync(() => root.render(node));
  return {
    container,
    get: (id: string) => container.querySelector<HTMLElement>(`[data-testid="${id}"]`),
    rerender: (next: ReactNode) => flushSync(() => root.render(next)),
    unmount: () => {
      root.unmount();
      container.remove();
    },
  };
}

describe("collectTaskThreads", () => {
  it("keeps each helper's latest card and the saved message to stop it by", () => {
    const tasks = collectTaskThreads([
      message("subagent:live", helper()),
      message(
        "msg-2",
        helper({ agentId: "agent-2", name: "Hotel", status: "completed", result: "Casa" }),
      ),
      message("msg-3", helper({ progress: "Found a fare" })),
      message(
        "msg-4",
        helper({ agentId: "agent-3", name: "Weather", status: "failed", result: "stopped" }),
      ),
    ]);
    expect(tasks.map((task) => [task.agentId, task.run])).toEqual([
      ["agent-3", "stopped"],
      ["agent-1", "working"],
      ["agent-2", "done"],
    ]);
    expect(tasks[1]?.messageId).toBe("msg-3");
    expect(tasks[1]?.botId).toBe("bot-1");
  });

  it("leaves out a live card's id, which the server cannot stop by", () => {
    const [task] = collectTaskThreads([message("subagent:live", helper())]);
    expect(task?.messageId).toBeUndefined();
  });

  it("starts a thread at the user's message and gathers the replies to its card", () => {
    const ask = said("ask", "user", "Plan Lisbon", "2027-03-02T09:00:00.000Z");
    const messages = [
      ask,
      message("msg-1", helper(), "2027-03-02T09:01:00.000Z"),
      message("msg-2", helper({ agentId: "agent-2", name: "Hotel" }), "2027-03-02T09:01:00.000Z"),
      said("r1", "user", "Mornings only", "2027-03-02T09:20:00.000Z", "msg-1"),
      said("a1", "bot", "Got it", "2027-03-02T09:20:30.000Z"),
      said("other", "user", "Unrelated", "2027-03-02T09:21:00.000Z"),
      said("a2", "bot", "Sure", "2027-03-02T09:21:30.000Z"),
    ];
    const tasks = collectTaskThreads(messages);
    // The helper with the latest activity comes first.
    expect(tasks.map((task) => task.agentId)).toEqual(["agent-1", "agent-2"]);
    expect(tasks[0]?.root?.id).toBe("ask");
    expect(tasks[0]?.replies.map((reply) => reply.id)).toEqual(["r1", "a1"]);
    expect(tasks[0]?.updatedAt).toBe("2027-03-02T09:20:30.000Z");
    expect([...taskThreadReplyIds(tasks)]).toEqual(["r1", "a1"]);
  });
});

describe("taskStatusLine and taskSteps", () => {
  it("shows the latest progress while working and the result's first line after", () => {
    expect(taskStatusLine(helper())).toBe("Checking the connection");
    expect(
      taskStatusLine(
        helper({ status: "completed", result: "**Casa do Largo** fits best\n\n- Other" }),
      ),
    ).toBe("Casa do Largo fits best");
    expect(taskStatusLine(helper({ progress: undefined }))).toBe("Find flights to Lisbon");
  });

  it("marks every progress line done except the one under way", () => {
    expect(taskSteps(helper())).toEqual([
      { text: "Compared 14 fares", state: "done" },
      { text: "Checking the connection", state: "current" },
    ]);
    expect(taskSteps(helper({ status: "completed" })).map((step) => step.state)).toEqual([
      "done",
      "done",
    ]);
  });

  it("reads a finished task as ready for review until it is resolved", () => {
    const [task] = collectTaskThreads([
      message("m", helper({ status: "completed", result: "Ok" })),
    ]);
    if (!task) throw new Error("no task");
    expect(displayState(task, none)).toBe("review");
    expect(displayState(task, new Set(["agent-1"]))).toBe("done");
  });
});

describe("task thread row", () => {
  it("replaces the helper card with a line that opens its thread", () => {
    const open = vi.fn();
    const view = mount(
      <TaskThreadsContext value={{ selectedId: null, open, resolved: none }}>
        <SubagentCard block={helper()} />
      </TaskThreadsContext>,
    );
    expect(view.get("subagent-card")).toBeNull();
    const row = view.get("task-thread-row");
    expect(row?.textContent).toBe("FlightsWorking");
    flushSync(() => row?.click());
    expect(open).toHaveBeenCalledExactlyOnceWith("agent-1");
    expect(row?.getAttribute("aria-pressed")).toBe("false");
    view.rerender(
      <TaskThreadsContext value={{ selectedId: "agent-1", open, resolved: none }}>
        <SubagentCard block={helper()} />
      </TaskThreadsContext>,
    );
    expect(view.get("task-thread-row")?.getAttribute("aria-pressed")).toBe("true");
    view.unmount();
  });

  it("keeps a finished result in its thread and reads ready for review until it is resolved", () => {
    const done = helper({ status: "completed", result: "Casa do Largo fits\n\nMore detail" });
    const view = mount(
      <TaskThreadsContext value={{ selectedId: null, open: () => {}, resolved: none }}>
        <SubagentCard block={done} />
      </TaskThreadsContext>,
    );
    expect(view.get("task-thread-state")?.textContent).toBe("Ready for review");
    expect(view.get("task-thread")?.textContent).toBe("FlightsReady for review");
    view.rerender(
      <TaskThreadsContext
        value={{ selectedId: null, open: () => {}, resolved: new Set(["agent-1"]) }}
      >
        <SubagentCard block={done} />
      </TaskThreadsContext>,
    );
    expect(view.get("task-thread")?.textContent).toBe("FlightsDone");
    view.unmount();
  });

  it("keeps the folding card outside such a chat", () => {
    const view = mount(<SubagentCard block={helper({ agentId: "outside" })} />);
    expect(view.get("subagent-card")).not.toBeNull();
    expect(view.get("task-thread-row")).toBeNull();
    view.unmount();
  });
});

describe("TaskThreadsPanel", () => {
  const now = new Date("2027-03-02T10:00:00.000Z");
  const tasks: TaskThread[] = collectTaskThreads([
    said("ask", "user", "Plan Lisbon", "2027-03-02T09:00:00.000Z"),
    message("msg-1", helper(), "2027-03-02T09:59:40.000Z"),
    message(
      "msg-2",
      helper({
        agentId: "agent-2",
        name: "Hotel",
        status: "completed",
        progress: "Searched\nCompared",
        result: "Casa do Largo",
      }),
      "2027-03-02T09:55:00.000Z",
    ),
    message("msg-3", helper({ agentId: "agent-3", name: "Old" }), "2027-02-20T09:00:00.000Z"),
  ]);

  it("groups what needs you, what is running and what is finished, with the finished folded", () => {
    const onSelect = vi.fn();
    const view = mount(
      <TaskThreadsPanel {...panel} tasks={tasks} selectedId={null} onSelect={onSelect} now={now} />,
    );
    const items = () =>
      [
        ...view.container.querySelectorAll<HTMLButtonElement>(
          '[data-testid="task-thread-list-item"]',
        ),
      ].map((item) => item.textContent);
    expect(view.container.querySelector('[role="tab"]')).toBeNull();
    expect(items()).toEqual(["HotelReady", "FlightsWorkingnow", "OldWorking10d"]);
    expect(view.get("task-group-needs-you")?.textContent).toBe("Needs you");
    expect(view.get("task-group-running")?.textContent).toBe("In progress");
    // Search stays away until the list is long enough to need it.
    expect(view.container.querySelector('button[aria-label="Search tasks"]')).toBeNull();
    const flights = [
      ...view.container.querySelectorAll<HTMLButtonElement>(
        '[data-testid="task-thread-list-item"]',
      ),
    ].find((item) => item.dataset.state === "working");
    flushSync(() => flights?.click());
    expect(onSelect).toHaveBeenCalledExactlyOnceWith("agent-1");
    view.unmount();
  });

  it("opens a thread with its ask, steps and a reply box that sends to the card", async () => {
    const onSelect = vi.fn();
    const onReply = vi.fn(async () => {});
    const view = mount(
      <TaskThreadsPanel
        {...panel}
        tasks={tasks}
        selectedId="agent-1"
        onSelect={onSelect}
        onReply={onReply}
      />,
    );
    const detail = view.get("task-thread-detail");
    expect(detail?.textContent).toContain("Find flights to Lisbon");
    expect(view.get("task-thread-state")?.textContent).toBe("Working");
    expect(view.get("task-thread-steps")?.textContent).toBe(
      "1 of 2 steps doneCompared 14 faresChecking the connection",
    );
    // Marking done comes only once the work is finished.
    expect(view.get("task-thread-resolve")).toBeNull();
    const field = view.container.querySelector("textarea");
    if (!field) throw new Error("no reply box");
    type(field, "Mornings only");
    const send = view.container.querySelector<HTMLButtonElement>('button[aria-label="Send"]');
    flushSync(() => send?.click());
    await vi.waitFor(() => expect(field.value).toBe(""));
    expect(onReply).toHaveBeenCalledExactlyOnceWith(
      tasks.find((task) => task.agentId === "agent-1"),
      "Mornings only",
      [],
      expect.any(String),
    );
    const back = view.container.querySelector<HTMLButtonElement>('button[aria-label="All tasks"]');
    flushSync(() => back?.click());
    expect(onSelect).toHaveBeenCalledExactlyOnceWith(null);
    view.unmount();
  });

  it("keeps the words and tells the reader in a toast when a reply fails to send", async () => {
    toastError.mockClear();
    const onReply = vi.fn(async () => {
      throw new Error("offline");
    });
    const view = mount(
      <TaskThreadsPanel {...panel} tasks={tasks} selectedId="agent-1" onReply={onReply} />,
    );
    const field = view.container.querySelector("textarea");
    if (!field) throw new Error("no reply box");
    type(field, "Mornings only");
    const send = view.container.querySelector<HTMLButtonElement>('button[aria-label="Send"]');
    flushSync(() => send?.click());
    await vi.waitFor(() => expect(toastError).toHaveBeenCalledOnce());
    expect(field.value).toBe("Mornings only");
    view.unmount();
  });

  it("shows a finished thread's result and lets it be marked done", () => {
    const onToggleResolved = vi.fn();
    const view = mount(
      <TaskThreadsPanel
        {...panel}
        tasks={tasks}
        selectedId="agent-2"
        onToggleResolved={onToggleResolved}
      />,
    );
    expect(view.get("task-thread-body")?.textContent).toBe("Casa do Largo");
    // A finished thread folds its steps away, leaving the count.
    const steps = view.get("task-thread-steps");
    expect(steps?.querySelector("button")?.textContent).toBe("2 of 2 steps done");
    expect(steps?.querySelector("button")?.getAttribute("aria-expanded")).toBe("false");
    expect(steps?.querySelector("[inert]")).not.toBeNull();
    const resolve = view.get("task-thread-resolve");
    expect(resolve?.textContent).toBe("Mark done");
    expect(view.get("task-thread-brief")?.textContent).toBe("BriefFind flights to Lisbon");
    flushSync(() => resolve?.click());
    expect(onToggleResolved).toHaveBeenCalledExactlyOnceWith("agent-2");
    // Without a way to send, the reply box stays shut.
    expect(view.container.querySelector("textarea")?.disabled).toBe(true);
    view.unmount();
  });

  it("says what shows up here when the chat has no helpers", () => {
    const view = mount(<TaskThreadsPanel {...panel} tasks={[]} selectedId={null} />);
    expect(view.get("task-threads-panel")?.textContent).toContain("shows up here");
    view.unmount();
  });

  it("offers no way to add a task from the panel", () => {
    const view = mount(<TaskThreadsPanel {...panel} tasks={tasks} selectedId={null} />);
    expect(view.container.querySelector("textarea")).toBeNull();
    view.unmount();
  });
});

// A group chat with two bots: Chief and Scout. Each message says which bot wrote it and from
// which run, as the server stores them.
const chief: TaskBot = { id: "chief", name: "Chief", color: "blue" };
const scout: TaskBot = { id: "scout", name: "Scout", color: "green" };
const members = [chief, scout];
let at = 0;
const tick = () => new Date(Date.UTC(2027, 2, 2, 9, 0, at++)).toISOString();
const from = (
  bot: TaskBot,
  runId: string | undefined,
  blocks: ThreadMessage["blocks"],
  id = `m${at}`,
): ThreadMessage => ({
  id,
  threadId: "thread-g",
  seq: at,
  role: "bot",
  blocks,
  botId: bot.id,
  ...(runId ? { runId } : {}),
  createdAt: tick(),
});
const user = (id: string, text: string, replyToMessageId?: string): ThreadMessage => ({
  id,
  threadId: "thread-g",
  seq: at,
  role: "user",
  blocks: [{ kind: "text", text }],
  ...(replyToMessageId ? { replyToMessageId } : {}),
  createdAt: tick(),
});
const words = (text: string) => [{ kind: "text" as const, text }];
const card = (bot: TaskBot, id: string, agentId: string, overrides: Partial<HelperBlock> = {}) =>
  from(bot, undefined, [helper({ agentId, name: agentId, ...overrides })], id);
const replyIds = (task: TaskThread | undefined) => task?.replies.map((reply) => reply.id);

describe("task threads with several bots", () => {
  it("keeps each task with the bot that started it and its own user message", () => {
    const tasks = collectTaskThreads(
      [
        user("ask", "@Chief book flights, @Scout find dinner"),
        from(chief, "r1", words("On flights")),
        card(chief, "c-flights", "flights"),
        user("other", "@Scout also the museum"),
        from(scout, "r2", words("On dinner")),
        card(scout, "c-dinner", "dinner"),
      ],
      members,
    );
    const byId = new Map(tasks.map((task) => [task.agentId, task]));
    expect(byId.get("flights")?.botId).toBe("chief");
    expect(byId.get("flights")?.root?.id).toBe("ask");
    // The second message named only Scout, so Scout's task started from it, Chief's did not.
    expect(byId.get("dinner")?.botId).toBe("scout");
    expect(byId.get("dinner")?.root?.id).toBe("other");
  });

  it("takes a reply's answer from the task's own bot, not another bot speaking meanwhile", () => {
    const tasks = collectTaskThreads(
      [
        user("ask", "Plan Lisbon"),
        card(chief, "c-flights", "flights"),
        user("reply", "Mornings only", "c-flights"),
        from(scout, "r9", words("Unrelated news from Scout"), "scout-chat"),
        from(chief, "r2", words("Got it, mornings only"), "chief-answer"),
        from(
          chief,
          "r2",
          [
            {
              kind: "file",
              artifactId: "a1",
              mimeType: "application/pdf",
              name: "Fares.pdf",
              size: 10,
            },
          ],
          "chief-file",
        ),
        from(chief, "r3", words("A later chat message"), "chief-later"),
      ],
      members,
    );
    const flights = tasks.find((task) => task.agentId === "flights");
    expect(replyIds(flights)).toEqual(["reply", "chief-answer", "chief-file"]);
    expect(flights?.outputs.map((output) => output.kind)).toEqual(["file"]);
    expect(taskThreadReplyIds(tasks).has("scout-chat")).toBe(false);
    expect(taskThreadReplyIds(tasks).has("chief-later")).toBe(false);
  });

  it("brings another bot into a thread when the reply names it", () => {
    const tasks = collectTaskThreads(
      [
        user("ask", "Plan Lisbon"),
        card(chief, "c-hotel", "hotel", { status: "completed", result: "Casa do Largo" }),
        user("reply", "@Scout any dinner near it?", "c-hotel"),
        from(chief, "r5", words("Chief speaking in the chat"), "chief-chat"),
        from(scout, "r6", words("Taberna da Rua, four minutes away"), "scout-answer"),
      ],
      members,
    );
    expect(replyIds(tasks.find((task) => task.agentId === "hotel"))).toEqual([
      "reply",
      "scout-answer",
    ]);
  });

  it("follows a hand-off from the task's bot to the bot it hands to", () => {
    const tasks = collectTaskThreads(
      [
        user("ask", "Plan Lisbon"),
        card(chief, "c-hotel", "hotel", { status: "completed", result: "Casa do Largo" }),
        user("reply", "Find dinner nearby", "c-hotel"),
        from(
          chief,
          "r5",
          [
            {
              kind: "handoff",
              fromBotId: "chief",
              toBotId: "scout",
              text: "Dinner near Casa do Largo",
            },
          ],
          "handoff",
        ),
        from(scout, "r6", words("Taberna da Rua"), "scout-answer"),
      ],
      members,
    );
    expect(replyIds(tasks[0])).toEqual(["reply", "handoff", "scout-answer"]);
  });

  it("answers two open replies in order when two bots work at once", () => {
    const tasks = collectTaskThreads(
      [
        user("ask", "Plan Lisbon"),
        card(chief, "c-flights", "flights"),
        card(scout, "c-dinner", "dinner"),
        user("to-chief", "Mornings only", "c-flights"),
        user("to-scout", "Fish, please", "c-dinner"),
        from(scout, "rs", words("Fish it is"), "scout-answer"),
        from(chief, "rc", words("Mornings only"), "chief-answer"),
      ],
      members,
    );
    const byId = new Map(tasks.map((task) => [task.agentId, task]));
    expect(replyIds(byId.get("flights"))).toEqual(["to-chief", "chief-answer"]);
    expect(replyIds(byId.get("dinner"))).toEqual(["to-scout", "scout-answer"]);
  });

  it("gives a task started by a later run, like a routine, no user message to start from", () => {
    const tasks = collectTaskThreads(
      [
        user("ask", "Morning"),
        from(chief, "r1", words("Good morning")),
        from(chief, "routine", words("Your daily check")),
        card(chief, "c-check", "check"),
      ],
      members,
    );
    expect(tasks[0]?.root).toBeUndefined();
  });

  it("matches a helper's open question only to that bot's one working task", () => {
    const ask = (bot: TaskBot) =>
      from(bot, `helper-${bot.id}`, [{ kind: "ask", text: "Counter seat ok?", status: "pending" }]);
    const both = collectTaskThreads(
      [
        user("ask", "Plan Lisbon"),
        card(chief, "c-flights", "flights"),
        card(scout, "c-dinner", "dinner"),
        ask(scout),
      ],
      members,
    );
    const byId = new Map(both.map((task) => [task.agentId, task]));
    expect(byId.get("dinner")?.ask).toBeDefined();
    expect(byId.get("flights")?.ask).toBeUndefined();
    expect(displayState(byId.get("dinner") as TaskThread, none)).toBe("input");
    const crowded = collectTaskThreads([
      card(chief, "c-1", "one"),
      card(chief, "c-2", "two"),
      ask(chief),
    ]);
    expect(crowded.every((task) => !task.ask)).toBe(true);
  });
});

describe("task steps", () => {
  it("keeps a number that opens a line and drops list marks", () => {
    expect(
      taskSteps(
        helper({ progress: "1. Listed fares\n  14 fares across four airlines\n- Checking" }),
      ),
    ).toEqual([
      { text: "Listed fares", state: "done", note: "14 fares across four airlines" },
      { text: "Checking", state: "current" },
    ]);
  });

  it("reads an indented line as the step's note and leaves a stopped step undone", () => {
    expect(
      taskSteps(
        helper({
          status: "failed",
          result: "stopped",
          progress: "Searched\n  Three stood out\nBooking",
        }),
      ),
    ).toEqual([
      { text: "Searched", state: "done", note: "Three stood out" },
      { text: "Booking", state: "next" },
    ]);
  });
});

describe("TaskThreadsPanel with several bots", () => {
  const removed: TaskBot = { id: "atlas", name: "Atlas", color: "orange", removed: true };
  const tasks = collectTaskThreads(
    [
      user("ask", "Plan Lisbon"),
      card(chief, "c-flights", "flights", { name: "Flights" }),
      card(scout, "c-dinner", "dinner", { name: "Dinner" }),
      card(removed, "c-weather", "weather", {
        name: "Weather",
        status: "completed",
        result: "Mild",
      }),
      card(chief, "c-packing", "packing", {
        name: "Packing",
        status: "completed",
        result: "Layers",
      }),
    ],
    [...members, removed],
  );
  const now = new Date("2027-03-02T10:00:00.000Z");

  it("marks each task's bot and filters by bot", async () => {
    const view = mount(
      <TaskThreadsPanel
        {...panel}
        tasks={tasks}
        selectedId={null}
        members={[...members, removed]}
        resolved={new Set(["packing"])}
        now={now}
      />,
    );
    const names = () =>
      [
        ...view.container.querySelectorAll<HTMLButtonElement>(
          '[data-testid="task-thread-list-item"]',
        ),
      ].map((item) => item.querySelector("[dir]")?.textContent ?? item.textContent);
    const filter = view.get("task-bot-filter");
    expect(filter?.getAttribute("role")).toBe("combobox");
    expect(filter?.textContent).toContain("All bots");
    const choose = async (label: string) => {
      await act(async () => filter?.click());
      const option = [...document.querySelectorAll<HTMLElement>('[role="option"]')].find(
        (entry) => entry.textContent === label,
      );
      await act(async () => option?.click());
    };
    await choose("Scout");
    expect(names()).toEqual(["Dinner"]);
    await choose("All bots");
    // A task marked done is folded away under a count until it is asked for.
    expect(names()).toHaveLength(3);
    const finished = view.get("task-group-finished");
    expect(finished?.textContent).toBe("1 finished");
    expect(finished?.getAttribute("aria-expanded")).toBe("false");
    flushSync(() => finished?.click());
    expect(names()).toHaveLength(4);
    // Each row names its bot by a small avatar, a removed bot's included.
    const bots = [
      ...view.container.querySelectorAll<HTMLElement>('[data-testid="task-thread-bot"]'),
    ].map((bot) => bot.title);
    expect(bots).toEqual(["Atlas", "Scout", "Chief", "Chief"]);
    // A task marked done sorts last and reads as done.
    const items = view.container.querySelectorAll<HTMLElement>(
      '[data-testid="task-thread-list-item"]',
    );
    expect(items[items.length - 1]?.dataset.resolved).toBe("");
    expect(items[items.length - 1]?.textContent).toContain("Packing");
    view.unmount();
  });

  it("shows no bot marks or filter in a chat with one bot", () => {
    const view = mount(
      <TaskThreadsPanel {...panel} tasks={tasks} selectedId={null} now={now} members={[chief]} />,
    );
    expect(view.get("task-bot-filter")).toBeNull();
    expect(view.get("task-thread-bot")).toBeNull();
    view.unmount();
  });

  it("keeps a removed bot's task readable but takes no reply to it", () => {
    const view = mount(
      <TaskThreadsPanel
        {...panel}
        tasks={tasks}
        selectedId="weather"
        members={[...members, removed]}
        onReply={async () => {}}
      />,
    );
    expect(view.get("task-thread-body")?.textContent).toBe("Mild");
    expect(view.get("task-thread-bot")?.textContent).toBe("Atlas");
    const field = view.container.querySelector("textarea");
    expect(field?.disabled).toBe(true);
    expect(field?.placeholder).toBe("This bot isn't in this chat anymore");
    view.unmount();
  });

  it("points a task that waits on the user to its question in the chat", () => {
    const onShowInChat = vi.fn();
    const waiting = collectTaskThreads(
      [
        card(scout, "c-dinner", "dinner"),
        from(
          scout,
          "helper-run",
          [{ kind: "ask", text: "Counter seat ok?", status: "pending" }],
          "q",
        ),
      ],
      members,
    );
    const view = mount(
      <TaskThreadsPanel
        {...panel}
        tasks={waiting}
        selectedId="dinner"
        members={members}
        onShowInChat={onShowInChat}
      />,
    );
    expect(view.get("task-thread-state")?.textContent).toBe("Needs input");
    expect(view.get("task-thread-ask")?.textContent).toContain("Counter seat ok?");
    const answer = view.get("task-thread-ask")?.querySelector("button");
    flushSync(() => answer?.click());
    expect(onShowInChat).toHaveBeenCalledExactlyOnceWith("q");
    view.unmount();
  });
});

describe("chat layout", () => {
  const start = said("ask", "user", "Plan Lisbon", "2027-03-02T08:59:00.000Z");
  const messages = [
    said("old", "user", "Weather?", "2027-03-02T08:00:00.000Z"),
    message(
      "msg-w",
      helper({ agentId: "w", name: "Weather", status: "failed", result: "stopped" }),
      "2027-03-02T08:01:00.000Z",
    ),
    start,
    message("msg-a", helper({ agentId: "a", name: "Flights" })),
    message("msg-b", helper({ agentId: "b", name: "Hotel", status: "completed", result: "Casa" })),
    message("msg-c", helper({ agentId: "c", name: "Dinner", status: "completed", result: "Ok" })),
  ];
  const tasks = collectTaskThreads(messages);
  const layout = chatTaskLayout(messages, tasks);

  it("puts the tasks one message started on one line and leaves stopped ones out", () => {
    expect([...layout.hidden]).toEqual(["msg-w", "msg-b", "msg-c"]);
    expect(layout.clusters.get("a")?.map((task) => task.agentId)).toEqual(["a", "b", "c"]);
    expect(layout.lead.get("c")).toBe("a");
  });

  it("counts only what waits on the reader", () => {
    expect(needsYouCount(tasks, none)).toBe(2);
    expect(needsYouCount(tasks, new Set(["b", "c"]))).toBe(0);
  });

  it("keeps an opened line open when its first task is stopped", () => {
    const context = (current: typeof layout) => ({
      selectedId: null,
      open: () => {},
      resolved: none,
      layout: current,
    });
    const before = mount(
      <TaskThreadsContext value={context(layout)}>
        <SubagentCard block={helper({ agentId: "a", name: "Flights" })} />
      </TaskThreadsContext>,
    );
    const toggle = before.get("task-cluster-toggle");
    if (toggle?.getAttribute("aria-expanded") === "false") flushSync(() => toggle?.click());
    before.unmount();
    const stopped = helper({ agentId: "a", name: "Flights", status: "failed", result: "stopped" });
    const later = messages.map((item) => (item.id === "msg-a" ? message("msg-a", stopped) : item));
    const next = chatTaskLayout(later, collectTaskThreads(later));
    expect(next.lead.get("c")).toBe("b");
    const view = mount(
      <TaskThreadsContext value={context(next)}>
        <SubagentCard
          block={helper({ agentId: "b", name: "Hotel", status: "completed", result: "Casa" })}
        />
      </TaskThreadsContext>,
    );
    expect(view.get("task-cluster-toggle")?.getAttribute("aria-expanded")).toBe("true");
    // Fold it again so the next test starts from a closed line.
    flushSync(() => view.get("task-cluster-toggle")?.click());
    view.unmount();
  });

  it("shows one summary line that opens to each task", () => {
    const context = { selectedId: null, open: () => {}, resolved: none, layout };
    const view = mount(
      <TaskThreadsContext value={context}>
        <SubagentCard block={helper({ agentId: "a", name: "Flights" })} />
        <SubagentCard
          block={helper({ agentId: "w", name: "Weather", status: "failed", result: "stopped" })}
        />
      </TaskThreadsContext>,
    );
    const toggle = view.get("task-cluster-toggle");
    expect(toggle?.textContent).toBe("3 tasks2 need you");
    expect(toggle?.getAttribute("aria-expanded")).toBe("false");
    expect(view.get("task-thread-row")).toBeNull();
    flushSync(() => toggle?.click());
    expect(
      [...view.container.querySelectorAll('[data-testid="task-thread-row"]')].map(
        (row) => row.textContent,
      ),
    ).toEqual(["FlightsWorking", "HotelReady for review", "DinnerReady for review"]);
    // A curved line runs from the message to the summary, and from the summary to each task.
    expect(view.container.querySelectorAll('[data-testid="task-elbow"]')).toHaveLength(4);
    expect(view.container.textContent).not.toContain("Weather");
    view.unmount();
  });
});

describe("a task's cards and replies", () => {
  const running = message("msg-1", helper({ agentId: "a" }), "2027-03-02T09:00:00.000Z");
  const finished = message(
    "msg-2",
    helper({ agentId: "a", status: "completed", result: "Booked" }),
    "2027-03-02T09:05:00.000Z",
  );

  it("leaves its later cards out of the chat", () => {
    const messages = [running, finished];
    const layout = chatTaskLayout(messages, collectTaskThreads(messages));
    expect([...layout.hidden]).toEqual(["msg-2"]);
  });

  it("shows the latest state on the line, whichever card it sits on", () => {
    const tasks = collectTaskThreads([running, finished]);
    const context = {
      selectedId: null,
      open: () => {},
      resolved: none,
      tasks: new Map(tasks.map((task) => [task.agentId, task])),
    };
    const view = mount(
      <TaskThreadsContext value={context}>
        <SubagentCard block={helper({ agentId: "a" })} />
      </TaskThreadsContext>,
    );
    expect(view.get("task-thread-state")?.textContent).toBe("Ready for review");
    view.unmount();
  });

  it("does not take a later unrelated answer into the thread once the reply was answered elsewhere", () => {
    const answered = (
      id: string,
      runId: string,
      blocks: ThreadMessage["blocks"],
      createdAt: string,
    ) => ({
      ...said(id, "bot", "", createdAt),
      runId,
      blocks,
    });
    const tasks = collectTaskThreads([
      running,
      said("reply", "user", "Mornings only", "2027-03-02T09:01:00.000Z", "msg-1"),
      answered(
        "card-2",
        "run-1",
        [helper({ agentId: "b", name: "Hotel" })],
        "2027-03-02T09:02:00.000Z",
      ),
      said("later", "user", "What's the weather?", "2027-03-02T10:00:00.000Z"),
      answered("weather", "run-2", [{ kind: "text", text: "Sunny" }], "2027-03-02T10:01:00.000Z"),
    ]);
    expect(tasks.find((task) => task.agentId === "a")?.replies.map((reply) => reply.id)).toEqual([
      "reply",
    ]);
  });

  it("keeps a reply's answer that comes after a card from the same run", () => {
    const tasks = collectTaskThreads([
      running,
      said("reply", "user", "Mornings only", "2027-03-02T09:01:00.000Z", "msg-1"),
      {
        ...said("card-2", "bot", "", "2027-03-02T09:02:00.000Z"),
        runId: "run-1",
        blocks: [helper({ agentId: "b", name: "Hotel" })],
      },
      {
        ...said("answer", "bot", "Got it", "2027-03-02T09:03:00.000Z"),
        runId: "run-1",
      },
    ]);
    expect(tasks.find((task) => task.agentId === "a")?.replies.map((reply) => reply.id)).toEqual([
      "reply",
      "answer",
    ]);
  });

  it("shows the files a reader attached and opens a page a task made", () => {
    const open = vi.fn();
    const messages: ThreadMessage[] = [
      running,
      {
        ...said("reply", "user", "", "2027-03-02T09:01:00.000Z", "msg-1"),
        blocks: [
          {
            kind: "file",
            artifactId: "f1",
            name: "receipt.pdf",
            mimeType: "application/pdf",
            size: 3,
          },
        ],
      },
      {
        ...said("answer", "bot", "", "2027-03-02T09:02:00.000Z"),
        blocks: [{ kind: "page", pageId: "p1", version: 1, title: "Itinerary" }],
      },
    ];
    const view = mount(
      <PagesProvider value={{ open, session: {} as never }}>
        <TaskThreadsPanel
          {...panel}
          tasks={collectTaskThreads(messages)}
          selectedId="a"
          artifactTarget={{ botId: "bot-1" }}
        />
      </PagesProvider>,
    );
    const rows = [
      ...view.container.querySelectorAll<HTMLButtonElement>(
        '[data-testid="task-thread-outputs"] button',
      ),
    ];
    expect(rows.map((row) => row.textContent)).toEqual(["receipt.pdf", "Itinerary"]);
    flushSync(() => rows[1]?.click());
    expect(open).toHaveBeenCalledExactlyOnceWith("p1");
    view.unmount();
  });

  it("lets a failed task be marked done, which takes it out of what needs the reader", () => {
    const failed = collectTaskThreads([
      message("msg-f", helper({ agentId: "f", status: "failed", result: "Out of credit" })),
    ]);
    expect(needsYouCount(failed, none)).toBe(1);
    expect(needsYouCount(failed, new Set(["f"]))).toBe(0);
    const view = mount(<TaskThreadsPanel {...panel} tasks={failed} selectedId="f" />);
    expect(view.get("task-thread-resolve")?.textContent).toBe("Mark done");
    view.unmount();
  });

  it("tells the reader in a toast when stopping a task fails", async () => {
    toastError.mockClear();
    const onStop = vi.fn(async () => {
      throw new Error("offline");
    });
    const view = mount(
      <TaskThreadsPanel
        {...panel}
        tasks={collectTaskThreads([running])}
        selectedId="a"
        onStop={onStop}
      />,
    );
    flushSync(() =>
      view.container.querySelector<HTMLButtonElement>('button[aria-label="More"]')?.click(),
    );
    const stop = [...document.querySelectorAll<HTMLElement>('[role="menuitem"]')].find(
      (item) => item.textContent === "Stop task",
    );
    flushSync(() => stop?.click());
    await vi.waitFor(() => expect(toastError).toHaveBeenCalledOnce());
    view.unmount();
  });

  it("puts the way to reopen a done task where Mark done was", () => {
    const onToggleResolved = vi.fn();
    const view = mount(
      <TaskThreadsPanel
        {...panel}
        tasks={collectTaskThreads([finished])}
        selectedId="a"
        resolved={new Set(["a"])}
        onToggleResolved={onToggleResolved}
      />,
    );
    const toggle = view.get("task-thread-resolve");
    expect(toggle?.textContent).toBe("Reopen");
    flushSync(() => toggle?.click());
    expect(onToggleResolved).toHaveBeenCalledExactlyOnceWith("a");
    view.unmount();
  });

  it("shows why a failed task failed", () => {
    const failed = collectTaskThreads([
      message("msg-f", helper({ agentId: "f", status: "failed", result: "Out of credit" })),
    ]);
    const view = mount(<TaskThreadsPanel {...panel} tasks={failed} selectedId="f" />);
    expect(view.get("task-thread-body")?.textContent).toBe("Out of credit");
    view.unmount();
  });

  it("leaves a reply that carries a chart in the chat", () => {
    const tasks = collectTaskThreads([
      running,
      said("reply", "user", "Chart it", "2027-03-02T09:01:00.000Z", "msg-1"),
      {
        ...said("chart", "bot", "Here it is", "2027-03-02T09:02:00.000Z"),
        blocks: [
          { kind: "text", text: "Here it is" },
          { kind: "chart", name: "Fares", spec: {}, data: [] },
        ],
      },
    ]);
    expect(tasks.find((task) => task.agentId === "a")?.replies.map((reply) => reply.id)).toEqual([
      "reply",
    ]);
  });

  it("retries an unchanged draft under the same send name and a new draft under a new one", async () => {
    toastError.mockClear();
    const onReply = vi
      .fn()
      .mockRejectedValueOnce(new Error("offline"))
      .mockResolvedValue(undefined);
    const view = mount(
      <TaskThreadsPanel
        {...panel}
        tasks={collectTaskThreads([running])}
        selectedId="a"
        onReply={onReply}
      />,
    );
    const field = view.container.querySelector("textarea");
    if (!field) throw new Error("no reply box");
    const send = () =>
      flushSync(() =>
        view.container.querySelector<HTMLButtonElement>('button[aria-label="Send"]')?.click(),
      );
    type(field, "Mornings only");
    send();
    await vi.waitFor(() => expect(onReply).toHaveBeenCalledTimes(1));
    await vi.waitFor(() => expect(toastError).toHaveBeenCalled());
    await act(async () => {});
    send();
    await vi.waitFor(() => expect(field.value).toBe(""));
    type(field, "And evenings");
    send();
    await vi.waitFor(() => expect(onReply).toHaveBeenCalledTimes(3));
    const nonces = onReply.mock.calls.map((call) => call[3]);
    expect(nonces[1]).toBe(nonces[0]);
    expect(nonces[2]).not.toBe(nonces[0]);
    view.unmount();
  });

  it("takes a task's replies out of folded groups as well as the chat", () => {
    const chatOnly = said("keep", "bot", "Stays", "2027-03-02T09:03:00.000Z");
    const reply = said("reply", "user", "Mornings only", "2027-03-02T09:01:00.000Z", "msg-1");
    const transcript = {
      messages: [running, reply, chatOnly],
      folded: new Map([["marker", [reply, chatOnly]]]),
    };
    const shown = withoutTaskMessages(transcript, new Set(["reply"]));
    expect(shown.messages.map((item) => item.id)).toEqual(["msg-1", "keep"]);
    expect(shown.folded.get("marker")?.map((item) => item.id)).toEqual(["keep"]);
  });

  it("gives an edited draft its own send name after a failed send", async () => {
    toastError.mockClear();
    const onReply = vi
      .fn()
      .mockRejectedValueOnce(new Error("offline"))
      .mockResolvedValue(undefined);
    const view = mount(
      <TaskThreadsPanel
        {...panel}
        tasks={collectTaskThreads([running])}
        selectedId="a"
        onReply={onReply}
      />,
    );
    const field = view.container.querySelector("textarea");
    if (!field) throw new Error("no reply box");
    const send = () =>
      flushSync(() =>
        view.container.querySelector<HTMLButtonElement>('button[aria-label="Send"]')?.click(),
      );
    type(field, "Mornings only");
    send();
    await vi.waitFor(() => expect(toastError).toHaveBeenCalled());
    await act(async () => {});
    type(field, "Evenings only");
    send();
    await vi.waitFor(() => expect(onReply).toHaveBeenCalledTimes(2));
    expect(onReply.mock.calls[1]?.[3]).not.toBe(onReply.mock.calls[0]?.[3]);
    view.unmount();
  });

  it("keeps an unsent reply while another thread is open", () => {
    const tasks = collectTaskThreads([running]);
    const open = () =>
      mount(<TaskThreadsPanel {...panel} tasks={tasks} selectedId="a" onReply={async () => {}} />);
    const first = open();
    const field = first.container.querySelector("textarea");
    if (!field) throw new Error("no reply box");
    type(field, "Mornings only");
    first.unmount();
    const again = open();
    expect(again.container.querySelector("textarea")?.value).toBe("Mornings only");
    again.unmount();
  });

  it("shows what a handoff told the next bot", () => {
    const tasks = collectTaskThreads([
      running,
      said("reply", "user", "Over to Scout", "2027-03-02T09:01:00.000Z", "msg-1"),
      {
        ...said("hand", "bot", "", "2027-03-02T09:02:00.000Z"),
        blocks: [
          { kind: "handoff", fromBotId: "bot-1", toBotId: "bot-2", text: "Book the museum" },
        ],
      },
    ]);
    const view = mount(<TaskThreadsPanel {...panel} tasks={tasks} selectedId="a" />);
    expect(view.get("task-thread-detail")?.textContent).toContain("Book the museum");
    view.unmount();
  });

  it("does not let a helper's question take a reply's answer", () => {
    const tasks = collectTaskThreads([
      running,
      said("reply", "user", "Mornings only", "2027-03-02T09:01:00.000Z", "msg-1"),
      {
        ...said("ask", "bot", "", "2027-03-02T09:02:00.000Z"),
        runId: "helper-run",
        blocks: [{ kind: "ask", text: "Window seat?", status: "pending" }],
      },
      { ...said("answer", "bot", "Got it", "2027-03-02T09:03:00.000Z"), runId: "run-1" },
    ]);
    expect(tasks.find((task) => task.agentId === "a")?.replies.map((reply) => reply.id)).toEqual([
      "reply",
      "answer",
    ]);
  });
});
