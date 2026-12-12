// @vitest-environment jsdom
import type { ThreadMessage } from "@rakazo/contracts";
import { chatTaskLayout, collectTaskThreads } from "@rakazo/core";
import { deferred, flush } from "@rakazo/core/test-async";
import { act } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createQueryRoot } from "../../../../lib/query/query-root.test-support";
import { appendTaskDraftText, clearTaskDraft } from "./task-drafts";
import { hiddenTaskFor, TaskThreadsContext, useResolvedTasks } from "./task-model";
import { ReplyBox } from "./task-reply-box";
import { TaskThreadRow } from "./task-rows";
import { TaskThreadsPanel } from "./task-threads-panel";

let container: HTMLDivElement;
let root: ReturnType<typeof createQueryRoot>;

beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.stubGlobal("matchMedia", () => ({
    matches: false,
    media: "",
    addEventListener: () => undefined,
    removeEventListener: () => undefined,
  }));
  localStorage.clear();
  container = document.createElement("div");
  document.body.append(container);
  root = createQueryRoot(container);
});

afterEach(() => {
  act(() => root.unmount());
  container.remove();
  vi.unstubAllGlobals();
});

function msg(
  id: string,
  role: "user" | "bot",
  blocks: ThreadMessage["blocks"],
  extra: Partial<ThreadMessage> = {},
): ThreadMessage {
  return {
    id,
    threadId: "thread-1",
    seq: Number(id.replace(/\D/g, "")) || 1,
    role,
    blocks,
    createdAt: "2026-12-10T10:00:00.000Z",
    ...extra,
  };
}

describe("TaskThreadsPanel and TaskThreadRow", () => {
  it("inserts a result between steering and a later reply", () => {
    const tasks = collectTaskThreads([
      msg("card", "bot", [
        {
          kind: "subagent",
          agentId: "a",
          name: "Scout",
          task: "Research",
          status: "completed",
          result: "Finished research",
          completedAt: "2026-12-10T10:02:00Z",
        },
      ]),
      msg("before", "user", [{ kind: "text", text: "Steer first" }], { replyToMessageId: "card" }),
      msg("after", "user", [{ kind: "text", text: "Follow up" }], {
        replyToMessageId: "card",
        createdAt: "2026-12-10T10:03:00Z",
      }),
    ]);
    act(() =>
      root.render(
        <TaskThreadsPanel
          tasks={tasks}
          selectedId={tasks[0]!.id}
          onSelect={vi.fn()}
          onClose={vi.fn()}
          resolved={new Set()}
          onToggleResolved={vi.fn()}
        />,
      ),
    );
    expect(container.querySelector('[data-testid="task-thread-detail"]')?.textContent).toMatch(
      /Steer first.*Finished research.*Follow up/s,
    );
  });

  it("shows question detail and sends the chosen ID to the helper", async () => {
    const tasks = collectTaskThreads([
      msg("card", "bot", [
        {
          kind: "subagent",
          runId: "helper",
          agentId: "a",
          name: "Scout",
          task: "Research",
          status: "running",
        },
      ]),
      msg(
        "ask",
        "bot",
        [
          {
            kind: "ask",
            text: "Which venue?",
            detail: "Only two are open",
            status: "pending",
            actions: [
              { id: "p1", label: "The park" },
              { id: "p2", label: "The theatre" },
            ],
          },
        ],
        { runId: "helper" },
      ),
    ]);
    const onReply = vi.fn(async () => {});
    act(() =>
      root.render(
        <TaskThreadsPanel
          tasks={tasks}
          selectedId={tasks[0]!.id}
          onSelect={vi.fn()}
          onClose={vi.fn()}
          resolved={new Set()}
          onToggleResolved={vi.fn()}
          onReply={onReply}
        />,
      ),
    );
    const ask = container.querySelector('[data-testid="task-thread-ask"]')!;
    expect(ask.textContent).toContain("Only two are open");
    const option = [...ask.querySelectorAll("button")].find((button) =>
      button.textContent?.includes("The theatre"),
    );
    await act(async () => option!.click());
    expect(onReply).toHaveBeenCalledWith(tasks[0], "p2", [], expect.any(String));
  });

  it("groups tasks, toggles Mark done / Reopen on failed tasks, and keeps filters across detail return", () => {
    const messages = [
      msg("m1", "user", [{ kind: "text", text: "Run tasks" }], { runId: "r1" }),
      msg(
        "m2",
        "bot",
        [
          {
            kind: "subagent",
            agentId: "a1",
            name: "Alpha task",
            task: "Check alpha",
            status: "failed",
            result: "Timed out",
            requestMessageId: "m1",
            completedAt: "2026-12-10T10:05:00.000Z",
          },
        ],
        { botId: "b1" },
      ),
      msg(
        "m3",
        "bot",
        [
          {
            kind: "subagent",
            agentId: "a2",
            name: "Beta task",
            task: "Check beta",
            status: "running",
            requestMessageId: "m1",
          },
        ],
        { botId: "b2" },
      ),
      msg("m4", "user", [{ kind: "text", text: "What happened?" }], { replyToMessageId: "m2" }),
      msg("m5", "bot", [{ kind: "text", text: "The **server** timed out." }], {
        botId: "b1",
        replyToMessageId: "m4",
      }),
    ];
    const tasks = collectTaskThreads(messages);
    let selected: string | null = null;
    const resolved = new Set<string>();
    const rerender = () =>
      act(() =>
        root.render(
          <TaskThreadsPanel
            tasks={tasks}
            selectedId={selected}
            onSelect={(id) => {
              selected = id;
              rerender();
            }}
            onClose={() => undefined}
            resolved={new Set(resolved)}
            onToggleResolved={(id) => {
              if (resolved.has(id)) resolved.delete(id);
              else resolved.add(id);
              rerender();
            }}
            members={[
              { id: "b1", name: "Scout", color: "#111" },
              { id: "b2", name: "Planner", color: "#222" },
            ]}
          />,
        ),
      );

    rerender();
    expect(container.querySelector('[data-testid="task-group-needs-you"]')).not.toBeNull();
    expect(container.querySelector('[data-testid="task-group-running"]')).not.toBeNull();

    // Open failed task, verify failure details, and Mark done / Reopen toggle.
    const items = [
      ...container.querySelectorAll<HTMLButtonElement>('[data-testid="task-thread-list-item"]'),
    ];
    act(() => items[0]!.click());
    expect(container.querySelector('[data-testid="task-thread-body"]')?.textContent).toContain(
      "Timed out",
    );
    const detail = container.querySelector('[data-testid="task-thread-detail"]')!;
    expect(detail.textContent).toContain("What happened?");
    expect(detail.querySelector("strong")?.textContent).toBe("server");
    const resolveBtn = container.querySelector<HTMLButtonElement>(
      '[data-testid="task-thread-resolve"]',
    )!;
    expect(resolveBtn.getAttribute("aria-pressed")).toBe("false");
    act(() => resolveBtn.click());
    expect(
      container
        .querySelector<HTMLButtonElement>('[data-testid="task-thread-resolve"]')
        ?.getAttribute("aria-pressed"),
    ).toBe("true");
  });

  it("clusters tasks under one starting message and resolves hidden cards for navigation", () => {
    const messages = [
      msg("m1", "user", [{ kind: "text", text: "Check both" }], { runId: "r1" }),
      msg("m2", "bot", [
        {
          kind: "subagent",
          agentId: "a1",
          name: "First",
          task: "1",
          status: "running",
          requestMessageId: "m1",
        },
      ]),
      msg("m3", "bot", [
        {
          kind: "subagent",
          agentId: "a1",
          name: "Second",
          task: "2",
          status: "running",
          requestMessageId: "m1",
        },
      ]),
    ];
    const tasks = collectTaskThreads(messages);
    const layout = chatTaskLayout(messages, tasks);
    const open = vi.fn();
    const ctx = {
      open,
      selectedId: null,
      resolved: new Set<string>(),
      tasks: new Map(tasks.map((t) => [t.id, t])),
      layout,
    };

    expect(hiddenTaskFor(ctx, "m3")).toBe(tasks[1]);
    expect(hiddenTaskFor(ctx, "m2")).toBe(tasks[0]);

    act(() =>
      root.render(
        <TaskThreadsContext value={ctx}>
          <TaskThreadRow tasks={layout.byRequest.get("m1")!} />
        </TaskThreadsContext>,
      ),
    );
    const toggle = container.querySelector<HTMLButtonElement>(
      '[data-testid="task-cluster-toggle"]',
    )!;
    expect(toggle).not.toBeNull();
    act(() => toggle.click());
    const rows = [
      ...container.querySelectorAll<HTMLButtonElement>('[data-testid="task-thread-row"]'),
    ];
    expect(rows).toHaveLength(2);
    act(() => rows[1]!.click());
    expect(open).toHaveBeenCalledWith(tasks[1]!.id);
  });
});

describe("useResolvedTasks multi-tab and multi-account safety", () => {
  it("merges per-task toggles without clobbering another tab and isolates accounts", () => {
    let toggleA!: (id: string) => void;
    let resolvedA: ReadonlySet<string> = new Set();
    let resolvedB: ReadonlySet<string> = new Set();

    function Probe({
      userId,
      onUpdate,
    }: {
      userId: string;
      onUpdate: (r: ReadonlySet<string>, t: (id: string) => void) => void;
    }) {
      const [r, t] = useResolvedTasks(userId, "space-1");
      onUpdate(r, t);
      return null;
    }

    act(() =>
      root.render(
        <>
          <Probe
            userId="user-a"
            onUpdate={(r, t) => {
              resolvedA = r;
              toggleA = t;
            }}
          />
          <Probe
            userId="user-b"
            onUpdate={(r) => {
              resolvedB = r;
            }}
          />
        </>,
      ),
    );

    // Simulate another tab for user-a marking task-1 done directly in localStorage.
    localStorage.setItem("rakazo:resolved-tasks:user-a:space-1", JSON.stringify(["task-1"]));
    act(() => toggleA("task-2"));

    expect([...resolvedA].sort()).toEqual(["task-1", "task-2"]);
    expect([...resolvedB]).toEqual([]);
  });
});

describe("ReplyBox draft store guarantees", () => {
  it("isolates drafts across chats, preserves words transcribed after unmount, and clears sent drafts after remount", async () => {
    const keyChatA = "user-1\nthread-a\ncall-1";
    const keyChatB = "user-1\nthread-b\ncall-1";
    clearTaskDraft(keyChatA);
    clearTaskDraft(keyChatB);

    const sendDeferred = deferred<void>();
    const onSend = vi.fn(() => sendDeferred.promise);

    const mountBox = (draftKey: string) =>
      act(() => root.render(<ReplyBox draftKey={draftKey} placeholder="Reply" onSend={onSend} />));

    mountBox(keyChatA);
    const inputA = container.querySelector<HTMLInputElement>("input[type='text']")!;
    act(() => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(
        inputA,
        "secret for A",
      );
      inputA.dispatchEvent(new Event("input", { bubbles: true }));
    });

    // Switching to another chat with the exact same agentId must NOT see chat A's draft.
    mountBox(keyChatB);
    expect(container.querySelector<HTMLInputElement>("input[type='text']")!.value).toBe("");

    // Returning to chat A restores its draft; starting a send, unmounting, remounting, and finishing clears it.
    mountBox(keyChatA);
    expect(container.querySelector<HTMLInputElement>("input[type='text']")!.value).toBe(
      "secret for A",
    );
    act(() => {
      container
        .querySelector("form")!
        .dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }));
    });
    expect(onSend).toHaveBeenCalledOnce();

    // Unmount and remount while send is still in flight.
    act(() => root.render(null));
    mountBox(keyChatA);
    expect(container.querySelector<HTMLInputElement>("input[type='text']")!.disabled).toBe(true);

    // Completing the send clears the remounted box.
    await act(async () => {
      sendDeferred.resolve();
      await flush();
    });
    expect(container.querySelector<HTMLInputElement>("input[type='text']")!.value).toBe("");

    // Unmount, then simulate late dictation landing in the draft store; remount shows those words.
    act(() => root.render(null));
    appendTaskDraftText(keyChatA, "dictated while away");
    mountBox(keyChatA);
    expect(container.querySelector<HTMLInputElement>("input[type='text']")!.value).toBe(
      "dictated while away",
    );
    act(() => clearTaskDraft(keyChatA));
  });

  it("offers Send as file when the server returns an image confirmation refusal", async () => {
    const key = "user-1\nthread-img\ncall-img";
    clearTaskDraft(key);
    const onSend = vi
      .fn()
      .mockRejectedValueOnce(
        Object.assign(new Error("Text-only model"), {
          status: 409,
          data: { reason: "model_image_input_unsupported" },
        }),
      )
      .mockResolvedValueOnce(undefined);

    act(() => root.render(<ReplyBox draftKey={key} placeholder="Reply" onSend={onSend} />));
    const input = container.querySelector<HTMLInputElement>("input[type='text']")!;
    act(() => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(
        input,
        "look",
      );
      input.dispatchEvent(new Event("input", { bubbles: true }));
    });
    await act(async () => {
      container
        .querySelector("form")!
        .dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }));
      await flush();
    });

    const refusal = container.querySelector('[data-testid="task-reply-image-refusal"]');
    expect(refusal?.textContent).toContain("Text-only model");
    const fallback = refusal!.querySelector("button")!;
    await act(async () => {
      fallback.click();
      await flush();
    });
    expect(onSend).toHaveBeenLastCalledWith("look", [], expect.any(String), "file");
    clearTaskDraft(key);
  });
});
