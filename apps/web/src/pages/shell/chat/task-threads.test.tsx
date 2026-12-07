// @vitest-environment jsdom

import type { ThreadMessage } from "@rakazo/contracts";
import type { ReactNode } from "react";
import { flushSync } from "react-dom";
import { createRoot } from "react-dom/client";
import { describe, expect, it, vi } from "vitest";

vi.mock("@lingui/react/macro", () => ({
  Trans: ({ children }: { children: ReactNode }) => children,
  useLingui: () => ({
    i18n: { locale: "en" },
    t: (strings: TemplateStringsArray, ...values: unknown[]) =>
      strings.reduce(
        (text, part, i) => text + part + (i < values.length ? String(values[i]) : ""),
        "",
      ),
  }),
}));
vi.mock("@rakazo/chat-ui/web", () => ({
  ChatMarkdown: ({ children }: { children: string }) => <p>{children}</p>,
}));

import { SubagentCard } from "../../../components/messages/SubagentCard";
import type { TaskThread } from "./task-threads";
import {
  collectTaskThreads,
  displayState,
  TaskThreadsContext,
  TaskThreadsPanel,
  taskStatusLine,
  taskSteps,
  taskThreadReplyIds,
} from "./task-threads";

type HelperBlock = Extract<ThreadMessage["blocks"][number], { kind: "subagent" }>;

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
    expect(row?.textContent).toBe("Flights· Working");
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

  it("shows a finished result's opening as the thread's reply until it is resolved", () => {
    const done = helper({ status: "completed", result: "Casa do Largo fits\n\nMore detail" });
    const view = mount(
      <TaskThreadsContext value={{ selectedId: null, open: () => {}, resolved: none }}>
        <SubagentCard block={done} />
      </TaskThreadsContext>,
    );
    expect(view.get("task-thread-state")?.textContent).toBe("Ready for review");
    expect(view.get("task-thread")?.textContent).toContain("Casa do Largo fits");
    expect(view.get("task-thread")?.textContent).not.toContain("More detail");
    view.rerender(
      <TaskThreadsContext
        value={{ selectedId: null, open: () => {}, resolved: new Set(["agent-1"]) }}
      >
        <SubagentCard block={done} />
      </TaskThreadsContext>,
    );
    expect(view.get("task-thread")?.textContent).toBe("Flights· Done");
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

  it("lists today's threads with their state and time, and all of them on the other tab", () => {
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
    expect(items()).toEqual([
      "FlightsnowWorking · Checking the connection",
      "Hotel5mReady for review · Casa do Largo",
    ]);
    const all = [...view.container.querySelectorAll<HTMLButtonElement>('[role="tab"]')].find(
      (tab) => tab.textContent === "All",
    );
    flushSync(() => all?.click());
    expect(items()).toHaveLength(3);
    const first = view.container.querySelector<HTMLButtonElement>(
      '[data-testid="task-thread-list-item"]',
    );
    flushSync(() => first?.click());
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
    expect(detail?.textContent).toContain("Plan Lisbon");
    expect(view.get("task-thread-steps")?.textContent).toBe(
      "1 of 2 steps doneCompared 14 faresChecking the connection",
    );
    expect(view.get("task-thread-resolve")?.hasAttribute("disabled")).toBe(true);
    const field = view.container.querySelector("textarea");
    if (!field) throw new Error("no reply box");
    type(field, "Mornings only");
    const send = view.container.querySelector<HTMLButtonElement>('button[aria-label="Send"]');
    flushSync(() => send?.click());
    await vi.waitFor(() => expect(field.value).toBe(""));
    expect(onReply).toHaveBeenCalledExactlyOnceWith(
      tasks.find((task) => task.agentId === "agent-1"),
      "Mornings only",
    );
    const back = view.container.querySelector<HTMLButtonElement>('button[aria-label="All tasks"]');
    flushSync(() => back?.click());
    expect(onSelect).toHaveBeenCalledExactlyOnceWith(null);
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
    expect(view.get("task-thread-steps")?.textContent).toBe("2 of 2 steps done");
    const resolve = view.get("task-thread-resolve");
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
});
