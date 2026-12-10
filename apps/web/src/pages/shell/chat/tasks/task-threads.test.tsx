// @vitest-environment jsdom

import type { ThreadMessage } from "@rakazo/contracts";
import { deferred } from "@rakazo/core/test-async";
import { toast } from "@rakazo/ui-web";
import type { ReactNode } from "react";
import { act } from "react";
import { flushSync } from "react-dom";
import { createRoot } from "react-dom/client";
import { beforeEach, describe, expect, it, vi } from "vitest";

let toastError: ReturnType<typeof vi.spyOn>;
beforeEach(() => {
  toastError = vi.spyOn(toast, "error").mockImplementation(() => "");
});

import type { TaskThread } from "@rakazo/core";
import {
  chatTaskLayout,
  collectTaskThreads,
  needsYouCount,
  taskDisplayState,
  taskSteps,
  withoutTaskMessages,
} from "@rakazo/core";
import { SubagentCard } from "../../../../components/messages/SubagentCard";
import type { TaskBot } from "./task-model";
import { TaskThreadsContext, useResolvedTasks } from "./task-model";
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
  runId?: string,
): ThreadMessage => ({
  id,
  threadId: "thread-1",
  seq: 1,
  role: "bot",
  blocks: [block],
  botId: "bot-1",
  ...(runId ? { runId } : {}),
  createdAt,
});

const said = (
  id: string,
  role: "user" | "bot",
  text: string,
  createdAt: string,
  replyToMessageId?: string,
  runId?: string,
): ThreadMessage => ({
  id,
  threadId: "thread-1",
  seq: 1,
  role,
  blocks: [{ kind: "text", text }],
  botId: role === "bot" ? "bot-1" : undefined,
  ...(replyToMessageId ? { replyToMessageId } : {}),
  ...(runId ? { runId } : {}),
  createdAt,
});

/** Each list row's task name and state, in order. */
const listed = (container: HTMLElement) =>
  [...container.querySelectorAll<HTMLElement>('[data-testid="task-thread-list-item"]')].map(
    (item) => [item.querySelector("[dir]")?.textContent, item.dataset.state],
  );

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

  it("times a result by when the task ended, and binds it to its thread", () => {
    const ended = "2027-03-02T09:40:00.000Z";
    const [settledInPlace] = collectTaskThreads([
      message("m1", helper({ status: "completed", result: "Done", settledAt: ended })),
    ]);
    // The card keeps the time it was posted; the time it ended is what the task is sorted by.
    expect(settledInPlace?.settledAt).toBe(ended);
    expect(settledInPlace?.updatedAt).toBe(ended);
    const [unknown] = collectTaskThreads([
      message("m1", helper({ status: "completed", result: "Done" })),
    ]);
    expect(unknown?.settledAt).toBeUndefined();
    const [later] = collectTaskThreads([
      message("m1", helper(), "2027-03-02T09:00:00.000Z"),
      message("m2", helper({ status: "completed", result: "Done" }), "2027-03-02T09:30:00.000Z"),
    ]);
    expect(later?.settledAt).toBe("2027-03-02T09:30:00.000Z");
    expect(later?.threadId).toBe("thread-1");
  });

  it("leaves out a live card's id, which the server cannot stop by", () => {
    const [task] = collectTaskThreads([message("subagent:live", helper())]);
    expect(task?.messageId).toBeUndefined();
  });

  it("starts a thread at the user's message and gathers the replies to its card", () => {
    const ask = said("ask", "user", "Plan Lisbon", "2027-03-02T09:00:00.000Z", undefined, "turn");
    const messages = [
      ask,
      message("msg-1", helper(), "2027-03-02T09:01:00.000Z", "turn"),
      message(
        "msg-2",
        helper({ agentId: "agent-2", name: "Hotel" }),
        "2027-03-02T09:01:00.000Z",
        "turn",
      ),
      said("r1", "user", "Mornings only", "2027-03-02T09:20:00.000Z", "msg-1"),
      said("a1", "bot", "Got it", "2027-03-02T09:20:30.000Z"),
      said("other", "user", "Unrelated", "2027-03-02T09:21:00.000Z"),
      said("a2", "bot", "Sure", "2027-03-02T09:21:30.000Z"),
    ];
    const tasks = collectTaskThreads(messages);
    // The helper with the latest activity comes first.
    expect(tasks.map((task) => task.agentId)).toEqual(["agent-1", "agent-2"]);
    expect(tasks[0]?.root?.id).toBe("ask");
    expect(tasks[0]?.replies.map((reply) => reply.id)).toEqual(["r1"]);
    expect(tasks[0]?.updatedAt).toBe("2027-03-02T09:20:00.000Z");
  });

  it("starts a background helper's thread at the request its card names, not the latest message", () => {
    const tasks = collectTaskThreads([
      said("ask", "user", "Plan Lisbon", "2027-03-02T09:00:00.000Z", undefined, "turn"),
      // Written while the bot was still on it, before the helper started.
      said("aside", "user", "Also, hotels", "2027-03-02T09:00:30.000Z"),
      message("card", helper({ runId: "helper-run", requestMessageId: "ask" })),
    ]);
    expect(tasks[0]?.root?.id).toBe("ask");
    // A card with no link to the turn that made it starts from no message, rather than a guess.
    const [unlinked] = collectTaskThreads([
      said("aside", "user", "Also, hotels", "2027-03-02T09:00:30.000Z"),
      message("card", helper()),
    ]);
    expect(unlinked?.root).toBeUndefined();
  });

  it("keeps what a finished helper made with its task", () => {
    const file = {
      kind: "file" as const,
      artifactId: "f1",
      name: "fares.pdf",
      mimeType: "application/pdf",
      size: 3,
    };
    const [task] = collectTaskThreads([
      message("card", helper({ status: "completed", result: "Done", outputMessageId: "made" })),
      { ...said("made", "bot", "", "2027-03-02T09:30:00.000Z"), blocks: [file] },
    ]);
    expect(task?.outputs).toEqual([file]);
  });
});

describe("taskSteps", () => {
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
    expect(taskDisplayState(task, none)).toBe("review");
    expect(taskDisplayState(task, new Set(["agent-1"]))).toBe("done");
  });
});

function ResolvedTab({ expose }: { expose: (toggle: (agentId: string) => void) => void }) {
  expose(useResolvedTasks()[1]);
  return null;
}

describe("useResolvedTasks", () => {
  it("keeps a task another open tab marked done", () => {
    localStorage.removeItem("rakazo:resolved-tasks");
    let first: ((agentId: string) => void) | undefined;
    let second: ((agentId: string) => void) | undefined;
    const tabs = mount(
      <>
        <ResolvedTab
          expose={(toggle) => {
            first = toggle;
          }}
        />
        <ResolvedTab
          expose={(toggle) => {
            second = toggle;
          }}
        />
      </>,
    );
    flushSync(() => first?.("agent-1"));
    flushSync(() => second?.("agent-2"));
    expect(JSON.parse(localStorage.getItem("rakazo:resolved-tasks") ?? "[]")).toEqual([
      "agent-1",
      "agent-2",
    ]);
    tabs.unmount();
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
    expect(row?.textContent).toContain("Flights");
    expect(view.get("task-thread-state")?.dataset.state).toBe("working");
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
    expect(view.get("task-thread-state")?.dataset.state).toBe("review");
    // The result itself stays in the task's thread, off the chat line.
    expect(view.get("task-thread")?.textContent).not.toContain("Casa do Largo");
    view.rerender(
      <TaskThreadsContext
        value={{ selectedId: null, open: () => {}, resolved: new Set(["agent-1"]) }}
      >
        <SubagentCard block={done} />
      </TaskThreadsContext>,
    );
    expect(view.get("task-thread-state")?.dataset.state).toBe("done");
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
    expect(view.container.querySelector('[role="tab"]')).toBeNull();
    expect(listed(view.container)).toEqual([
      ["Hotel", "review"],
      ["Flights", "working"],
      ["Old", "working"],
    ]);
    expect(view.get("task-group-needs-you")).not.toBeNull();
    expect(view.get("task-group-running")).not.toBeNull();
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
    expect(view.get("task-thread-state")?.dataset.state).toBe("working");
    const steps = view.get("task-thread-steps")?.textContent;
    expect(steps).toContain("Compared 14 fares");
    expect(steps).toContain("Checking the connection");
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
      undefined,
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
    expect(steps?.querySelector("button")?.getAttribute("aria-expanded")).toBe("false");
    expect(steps?.querySelector("[inert]")).not.toBeNull();
    const resolve = view.get("task-thread-resolve");
    expect(resolve?.getAttribute("aria-pressed")).toBe("false");
    expect(view.get("task-thread-brief")?.textContent).toContain("Find flights to Lisbon");
    flushSync(() => resolve?.click());
    expect(onToggleResolved).toHaveBeenCalledExactlyOnceWith("agent-2");
    // Without a way to send, the reply box stays shut.
    expect(view.container.querySelector("textarea")?.disabled).toBe(true);
    view.unmount();
  });

  it("explains the empty panel when the chat has no helpers", () => {
    const view = mount(<TaskThreadsPanel {...panel} tasks={[]} selectedId={null} />);
    expect(view.get("task-threads-empty")).not.toBeNull();
    view.unmount();
  });

  it("folds a search's finished matches when asked, and opens them again", () => {
    const many = Array.from({ length: 7 }, (_, index) =>
      message(
        `m${index}`,
        helper({ agentId: `a${index}`, name: `Fares ${index}`, status: "completed", result: "Ok" }),
      ),
    );
    const view = mount(
      <TaskThreadsPanel
        {...panel}
        tasks={collectTaskThreads(many)}
        selectedId={null}
        resolved={new Set(["a0", "a1"])}
        now={now}
      />,
    );
    flushSync(() =>
      view.container.querySelector<HTMLButtonElement>('button[aria-label="Search tasks"]')?.click(),
    );
    const search = view.container.querySelector<HTMLInputElement>(
      'input[aria-label="Search tasks"]',
    );
    if (!search) throw new Error("no search");
    const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")?.set;
    flushSync(() => {
      setter?.call(search, "fares");
      search.dispatchEvent(new Event("input", { bubbles: true }));
    });
    const finished = () => view.get("task-group-finished");
    const shownDone = () => listed(view.container).filter(([, state]) => state === "done");
    // A search opens the finished group on its matches.
    expect(finished()?.getAttribute("aria-expanded")).toBe("true");
    expect(shownDone()).toHaveLength(2);
    flushSync(() => finished()?.click());
    expect(finished()?.getAttribute("aria-expanded")).toBe("false");
    expect(shownDone()).toHaveLength(0);
    flushSync(() => finished()?.click());
    expect(shownDone()).toHaveLength(2);
    view.unmount();
  });

  it("shows a background helper with no steps as working, then the files it made", () => {
    const running = collectTaskThreads([message("m", helper({ progress: undefined }))]);
    const view = mount(<TaskThreadsPanel {...panel} tasks={running} selectedId="agent-1" />);
    // It reports no steps, so the thread shows it at work rather than an empty checklist.
    expect(view.get("task-thread-steps")).toBeNull();
    expect(view.container.querySelector('[role="status"]')).not.toBeNull();
    view.unmount();
    const done = collectTaskThreads([
      message(
        "m",
        helper({
          progress: undefined,
          // Its files came back to the chat without a written result.
          status: "completed",
          settledAt: "2027-03-02T09:45:00.000Z",
          outputMessageId: "made",
        }),
      ),
      {
        ...said("made", "bot", "", "2027-03-02T09:45:00.000Z"),
        blocks: [
          {
            kind: "file",
            artifactId: "f1",
            name: "fares.pdf",
            mimeType: "application/pdf",
            size: 3,
          },
        ],
      },
    ]);
    const after = mount(
      <TaskThreadsPanel
        {...panel}
        tasks={done}
        selectedId="agent-1"
        artifactTarget={{ botId: "bot-1" }}
      />,
    );
    expect(after.get("task-thread-steps")).toBeNull();
    const files = [
      ...after.container.querySelectorAll('[data-testid="task-thread-outputs"] button'),
    ].map((row) => row.textContent);
    expect(files).toEqual(["fares.pdf"]);
    after.unmount();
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
const user = (id: string, text: string, runId?: string): ThreadMessage => ({
  id,
  threadId: "thread-g",
  seq: at,
  role: "user",
  blocks: [{ kind: "text", text }],
  ...(runId ? { runId } : {}),
  createdAt: tick(),
});
const words = (text: string) => [{ kind: "text" as const, text }];
const card = (bot: TaskBot, id: string, agentId: string, overrides: Partial<HelperBlock> = {}) =>
  from(bot, undefined, [helper({ agentId, name: agentId, ...overrides })], id);

describe("task threads with several bots", () => {
  it("keeps each task with the bot that started it and the user message it serves", () => {
    const tasks = collectTaskThreads([
      user("ask", "@Chief book flights, @Scout find dinner", "r1"),
      from(chief, "r1", words("On flights")),
      card(chief, "c-flights", "flights", { requestMessageId: "ask" }),
      user("other", "@Scout also the museum", "r2"),
      from(scout, "r2", words("On dinner")),
      card(scout, "c-dinner", "dinner", { requestMessageId: "other" }),
    ]);
    const byId = new Map(tasks.map((task) => [task.agentId, task]));
    expect(byId.get("flights")?.botId).toBe("chief");
    expect(byId.get("flights")?.root?.id).toBe("ask");
    // Scout's task serves the second message, Chief's the first.
    expect(byId.get("dinner")?.botId).toBe("scout");
    expect(byId.get("dinner")?.root?.id).toBe("other");
  });

  it("gives a task started by a later run, like a routine, no user message to start from", () => {
    const tasks = collectTaskThreads([
      user("ask", "Morning"),
      from(chief, "r1", words("Good morning")),
      from(chief, "routine", words("Your daily check")),
      card(chief, "c-check", "check"),
    ]);
    expect(tasks[0]?.root).toBeUndefined();
  });

  it("gives each helper the question its own run asked, and none of anyone else's", () => {
    const ask = (bot: TaskBot, runId: string, text: string) =>
      from(bot, runId, [{ kind: "ask", text, status: "pending" }]);
    const tasks = collectTaskThreads([
      user("ask", "Plan Lisbon"),
      card(chief, "c-1", "one", { runId: "helper-1" }),
      card(chief, "c-2", "two", { runId: "helper-2" }),
      ask(chief, "helper-2", "Window seat?"),
      ask(chief, "helper-1", "Morning flight?"),
      // A routine of the same bot asks too; no helper's thread takes it.
      ask(chief, "routine", "Daily check?"),
    ]);
    const byId = new Map(tasks.map((task) => [task.agentId, task]));
    const question = (agentId: string) =>
      byId.get(agentId)?.ask?.blocks.find((block) => block.kind === "ask")?.text;
    expect(question("one")).toBe("Morning flight?");
    expect(question("two")).toBe("Window seat?");
    expect(taskDisplayState(byId.get("two") as TaskThread, none)).toBe("input");
    const alone = collectTaskThreads([
      card(chief, "c-3", "three", { runId: "helper-3" }),
      ask(chief, "routine", "Daily check?"),
    ]);
    expect(alone[0]?.ask).toBeUndefined();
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
  const tasks = collectTaskThreads([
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
  ]);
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
    // The first option shows every bot's tasks; the rest are the bots, by name.
    const choose = async (pick: (options: HTMLElement[]) => HTMLElement | undefined) => {
      await act(async () => filter?.click());
      const option = pick([...document.querySelectorAll<HTMLElement>('[role="option"]')]);
      await act(async () => option?.click());
    };
    await choose((options) => options.find((entry) => entry.textContent === "Scout"));
    expect(names()).toEqual(["Dinner"]);
    await choose((options) => options[0]);
    // A task marked done is folded away under a count until it is asked for.
    expect(names()).toHaveLength(3);
    const finished = view.get("task-group-finished");
    expect(finished?.dataset.count).toBe("1");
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

  it("keeps the bot filter when a thread is opened and closed", async () => {
    const list = (selectedId: string | null) => (
      <TaskThreadsPanel
        {...panel}
        tasks={tasks}
        selectedId={selectedId}
        members={members}
        now={now}
      />
    );
    const view = mount(list(null));
    const filter = view.get("task-bot-filter");
    await act(async () => filter?.click());
    const option = [...document.querySelectorAll<HTMLElement>('[role="option"]')].find(
      (entry) => entry.textContent === "Scout",
    );
    await act(async () => option?.click());
    view.rerender(list("dinner"));
    view.rerender(list(null));
    const shown = [
      ...view.container.querySelectorAll('[data-testid="task-thread-list-item"]'),
    ].filter((item) => !item.closest("[hidden]"));
    expect(shown).toHaveLength(1);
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
    expect(view.container.querySelector("textarea")?.disabled).toBe(true);
    view.unmount();
  });

  const waitingOn = (block: ThreadMessage["blocks"][number]) =>
    collectTaskThreads([
      card(scout, "c-dinner", "dinner", { runId: "helper-run" }),
      from(scout, "helper-run", [block], "q"),
    ]);

  it("takes the answer to a helper's question in the thread, and points to it in the chat", () => {
    const onShowInChat = vi.fn();
    const view = mount(
      <TaskThreadsPanel
        {...panel}
        tasks={waitingOn({ kind: "ask", text: "Counter seat ok?", status: "pending" })}
        selectedId="dinner"
        members={members}
        onReply={async () => {}}
        onShowInChat={onShowInChat}
      />,
    );
    expect(view.get("task-thread-state")?.dataset.state).toBe("input");
    expect(view.get("task-thread-ask")?.textContent).toContain("Counter seat ok?");
    // A reply here answers the helper and resumes it.
    expect(view.get("task-thread-reply")?.querySelector("textarea")?.disabled).toBe(false);
    const answer = view.get("task-thread-ask")?.querySelector("button");
    flushSync(() => answer?.click());
    expect(onShowInChat).toHaveBeenCalledExactlyOnceWith("q");
    view.unmount();
  });

  it("leaves a request for approval to its card in the chat", () => {
    const view = mount(
      <TaskThreadsPanel
        {...panel}
        tasks={waitingOn({
          kind: "ask",
          text: "Book this fare?",
          status: "pending",
          approvalEffectId: "effect-1",
          actions: [
            { id: "approve", label: "Approve" },
            { id: "deny", label: "Deny" },
          ],
        })}
        selectedId="dinner"
        members={members}
        onReply={async () => {}}
        onShowInChat={() => {}}
      />,
    );
    expect(view.get("task-thread-ask")).not.toBeNull();
    expect(view.get("task-thread-reply")).toBeNull();
    view.unmount();
  });
});

describe("chat layout", () => {
  const start = said("ask", "user", "Plan Lisbon", "2027-03-02T08:59:00.000Z");
  // Each card names the request it serves, as a background helper's card does.
  const serving = (requestMessageId: string, overrides: Partial<HelperBlock>) =>
    helper({ requestMessageId, ...overrides });
  const messages = [
    said("old", "user", "Weather?", "2027-03-02T08:00:00.000Z"),
    message(
      "msg-w",
      serving("old", { agentId: "w", name: "Weather", status: "failed", result: "stopped" }),
      "2027-03-02T08:01:00.000Z",
    ),
    start,
    message("msg-a", serving("ask", { agentId: "a", name: "Flights" })),
    message(
      "msg-b",
      serving("ask", { agentId: "b", name: "Hotel", status: "completed", result: "Casa" }),
    ),
    message(
      "msg-c",
      serving("ask", { agentId: "c", name: "Dinner", status: "completed", result: "Ok" }),
    ),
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
    const stopped = serving("ask", {
      agentId: "a",
      name: "Flights",
      status: "failed",
      result: "stopped",
    });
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
    expect(view.get("task-cluster-state")?.dataset.waiting).toBe("2");
    expect(toggle?.getAttribute("aria-expanded")).toBe("false");
    expect(view.get("task-thread-row")).toBeNull();
    flushSync(() => toggle?.click());
    expect(
      [...view.container.querySelectorAll<HTMLElement>('[data-testid="task-thread-row"]')].map(
        (row) => [
          row.querySelector("[dir]")?.textContent,
          row.querySelector<HTMLElement>('[data-testid="task-thread-state"]')?.dataset.state,
        ],
      ),
    ).toEqual([
      ["Flights", "working"],
      ["Hotel", "review"],
      ["Dinner", "review"],
    ]);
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

  it("keeps a later card that came with the bot's own steps in the chat, where those steps show", () => {
    const withSteps: ThreadMessage = {
      ...finished,
      blocks: [{ kind: "steps", steps: [{ label: "Shell", count: 2 }] }, ...finished.blocks],
    };
    const messages = [running, withSteps];
    expect(chatTaskLayout(messages, collectTaskThreads(messages)).hidden.size).toBe(0);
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
    expect(view.get("task-thread-state")?.dataset.state).toBe("review");
    view.unmount();
  });

  it("names another member who replied and not the reader", () => {
    const reply = (id: string, author: { id: string; name: string }) => ({
      ...said(id, "user", `message ${id}`, "2027-03-02T09:01:00.000Z", "msg-1"),
      author,
    });
    const view = mount(
      <TaskThreadsPanel
        {...panel}
        tasks={collectTaskThreads([
          running,
          reply("r1", { id: "u1", name: "Riya" }),
          reply("r2", { id: "u2", name: "Sam" }),
        ])}
        selectedId="a"
        meId="u1"
      />,
    );
    const text = view.container.textContent ?? "";
    expect(text).toContain("Sam");
    expect(text).not.toMatch(/Riya/);
    view.unmount();
  });

  it("shows the files a reader attached", () => {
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
    ];
    const view = mount(
      <TaskThreadsPanel
        {...panel}
        tasks={collectTaskThreads(messages)}
        selectedId="a"
        artifactTarget={{ botId: "bot-1" }}
      />,
    );
    const rows = [
      ...view.container.querySelectorAll<HTMLButtonElement>(
        '[data-testid="task-thread-outputs"] button',
      ),
    ];
    expect(rows.map((row) => row.textContent)).toEqual(["receipt.pdf"]);
    view.unmount();
  });

  it("lets a failed task be marked done, which takes it out of what needs the reader", () => {
    const failed = collectTaskThreads([
      message("msg-f", helper({ agentId: "f", status: "failed", result: "Out of credit" })),
    ]);
    expect(needsYouCount(failed, none)).toBe(1);
    expect(needsYouCount(failed, new Set(["f"]))).toBe(0);
    const view = mount(<TaskThreadsPanel {...panel} tasks={failed} selectedId="f" />);
    expect(view.get("task-thread-resolve")?.getAttribute("aria-pressed")).toBe("false");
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
    flushSync(() =>
      document.querySelector<HTMLElement>('[data-testid="task-thread-stop"]')?.click(),
    );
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
    expect(toggle?.getAttribute("aria-pressed")).toBe("true");
    flushSync(() => toggle?.click());
    expect(onToggleResolved).toHaveBeenCalledExactlyOnceWith("a");
    view.unmount();
  });

  it("offers Show in chat only for a row the chat draws", async () => {
    const stopped = message(
      "msg-s",
      helper({ agentId: "s", status: "failed", result: "stopped" }),
      "2027-03-02T09:00:00.000Z",
    );
    const tasks = collectTaskThreads([stopped]);
    const menu = async (hidden: string[]) => {
      const view = mount(
        <TaskThreadsContext
          value={{
            selectedId: "s",
            open: () => {},
            resolved: none,
            layout: { hidden: new Set(hidden), lead: new Map(), clusters: new Map() },
          }}
        >
          <TaskThreadsPanel {...panel} tasks={tasks} selectedId="s" onShowInChat={() => {}} />
        </TaskThreadsContext>,
      );
      await act(async () =>
        view.container.querySelector<HTMLButtonElement>('button[aria-label="More"]')?.click(),
      );
      const offered = Boolean(document.querySelector('[data-testid="task-thread-show-in-chat"]'));
      view.unmount();
      return offered;
    };
    expect(await menu([])).toBe(true);
    // A stopped task's card has left the chat; going to it would only open this task again.
    expect(await menu(["msg-s"])).toBe(false);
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

  it("takes hidden task messages out of folded groups as well as the chat", () => {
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

  it("does not bring back a reply that was sent after its thread closed", async () => {
    const sent = deferred<void>();
    const tasks = collectTaskThreads([running]);
    const open = () =>
      mount(
        <TaskThreadsPanel {...panel} tasks={tasks} selectedId="a" onReply={() => sent.promise} />,
      );
    const first = open();
    const field = first.container.querySelector("textarea");
    if (!field) throw new Error("no reply box");
    type(field, "Mornings only");
    flushSync(() =>
      first.container.querySelector<HTMLButtonElement>('button[aria-label="Send"]')?.click(),
    );
    first.unmount();
    await act(async () => sent.resolve());
    const again = open();
    expect(again.container.querySelector("textarea")?.value).toBe("");
    again.unmount();
  });
});
