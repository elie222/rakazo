// @vitest-environment jsdom

import type { ThreadMessage } from "@rakazo/contracts";
import type { ReactNode } from "react";
import { flushSync } from "react-dom";
import { createRoot } from "react-dom/client";
import { describe, expect, it, vi } from "vitest";

vi.mock("@lingui/react/macro", () => ({
  Trans: ({ children }: { children: ReactNode }) => children,
  useLingui: () => ({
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
  TaskThreadsContext,
  TaskThreadsPanel,
  taskStatusLine,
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

const message = (id: string, block: HelperBlock): ThreadMessage => ({
  id,
  threadId: "thread-1",
  seq: 1,
  role: "bot",
  blocks: [block],
  botId: "bot-1",
  createdAt: "2027-03-02T09:00:00.000Z",
});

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
  it("keeps each helper's latest card, newest first, and the saved message to stop it by", () => {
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
    expect(tasks.map((task) => [task.agentId, task.state])).toEqual([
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
});

describe("taskStatusLine", () => {
  it("shows the latest progress while working and the result's first line after", () => {
    expect(taskStatusLine(helper())).toBe("Checking the connection");
    expect(
      taskStatusLine(
        helper({ status: "completed", result: "**Casa do Largo** fits best\n\n- Other" }),
      ),
    ).toBe("Casa do Largo fits best");
    expect(taskStatusLine(helper({ progress: undefined }))).toBe("Find flights to Lisbon");
  });
});

describe("task thread row", () => {
  it("replaces the helper card in a chat that shows task threads and opens its task", () => {
    const open = vi.fn();
    const view = mount(
      <TaskThreadsContext value={{ selectedId: null, open }}>
        <SubagentCard block={helper()} />
      </TaskThreadsContext>,
    );
    expect(view.get("subagent-card")).toBeNull();
    const row = view.get("task-thread-row");
    expect(row?.textContent).toContain("Flights");
    expect(view.get("task-thread-status")?.textContent).toBe("Checking the connection");
    expect(view.get("task-thread-state")?.textContent).toBe("Working");
    flushSync(() => row?.click());
    expect(open).toHaveBeenCalledExactlyOnceWith("agent-1");
    expect(row?.getAttribute("aria-pressed")).toBe("false");
    view.rerender(
      <TaskThreadsContext value={{ selectedId: "agent-1", open }}>
        <SubagentCard block={helper()} />
      </TaskThreadsContext>,
    );
    expect(view.get("task-thread-row")?.getAttribute("aria-pressed")).toBe("true");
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
  const tasks: TaskThread[] = collectTaskThreads([
    message("msg-1", helper()),
    message(
      "msg-2",
      helper({ agentId: "agent-2", name: "Hotel", status: "completed", result: "Casa do Largo" }),
    ),
  ]);

  it("lists the chat's tasks by state and opens one", () => {
    const onSelect = vi.fn();
    const view = mount(<TaskThreadsPanel tasks={tasks} selectedId={null} onSelect={onSelect} />);
    const headings = [...view.container.querySelectorAll("h3")].map((h) => h.textContent);
    expect(headings).toEqual(["Working", "Done"]);
    const items = view.container.querySelectorAll<HTMLButtonElement>(
      '[data-testid="task-thread-list-item"]',
    );
    expect([...items].map((item) => item.textContent)).toEqual([
      "FlightsChecking the connection",
      "HotelCasa do Largo",
    ]);
    flushSync(() => items[1]?.click());
    expect(onSelect).toHaveBeenCalledExactlyOnceWith("agent-2");
    view.unmount();
  });

  it("shows a task's brief and result, goes back, and stops a working one once", async () => {
    const onSelect = vi.fn();
    let finish = () => {};
    const onStop = vi.fn(() => new Promise<void>((resolve) => (finish = resolve)));
    const view = mount(
      <TaskThreadsPanel tasks={tasks} selectedId="agent-1" onSelect={onSelect} onStop={onStop} />,
    );
    expect(view.get("task-thread-detail")?.textContent).toContain("Find flights to Lisbon");
    expect(view.get("task-thread-body")?.textContent).toBe(
      "Compared 14 fares\nChecking the connection",
    );
    const stop = view.container.querySelector<HTMLButtonElement>(
      'button[aria-label="Stop Flights"]',
    );
    flushSync(() => stop?.click());
    expect(onStop).toHaveBeenCalledExactlyOnceWith(
      tasks.find((task) => task.agentId === "agent-1"),
    );
    expect(stop?.disabled).toBe(true);
    finish();
    const back = [...view.container.querySelectorAll("button")].find(
      (b) => b.textContent === "All tasks",
    );
    flushSync(() => back?.click());
    expect(onSelect).toHaveBeenCalledExactlyOnceWith(null);
    view.rerender(
      <TaskThreadsPanel tasks={tasks} selectedId="agent-2" onSelect={onSelect} onStop={onStop} />,
    );
    expect(view.get("task-thread-body")?.textContent).toBe("Casa do Largo");
    expect(view.container.querySelector('button[aria-label^="Stop"]')).toBeNull();
    view.unmount();
  });

  it("says what shows up here when the chat has no helpers", () => {
    const view = mount(<TaskThreadsPanel tasks={[]} selectedId={null} onSelect={() => {}} />);
    expect(view.get("task-threads-panel")?.textContent).toContain("shows up here");
    view.unmount();
  });
});
