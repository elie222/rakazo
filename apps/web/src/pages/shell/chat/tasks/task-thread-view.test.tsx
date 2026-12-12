// @vitest-environment jsdom
import { collectTaskThreads } from "@rakazo/core";
import { deferred } from "@rakazo/core/test-async";
import { act } from "react";
import { afterEach, expect, it, vi } from "vitest";
import { createQueryRoot } from "../../../../lib/query/query-root.test-support";
import { TaskThreadView } from "./task-thread-view";

afterEach(() => vi.unstubAllGlobals());

it("offers Stop again when the request finishes but the card still shows working", async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.stubGlobal("matchMedia", () => ({
    matches: false,
    addEventListener() {},
    removeEventListener() {},
  }));
  const [task] = collectTaskThreads([
    {
      id: "card-1",
      threadId: "thread-1",
      seq: 1,
      role: "bot",
      blocks: [
        { kind: "subagent", agentId: "call-1", name: "Scan", task: "Scan", status: "running" },
      ],
      createdAt: "2026-01-01T00:00:00Z",
    },
  ]);
  const pending = deferred<void>();
  const onStop = vi.fn(() => pending.promise);
  const container = document.createElement("div");
  document.body.append(container);
  const root = createQueryRoot(container);
  try {
    await act(async () =>
      root.render(
        <TaskThreadView
          task={task!}
          tasks={[task!]}
          selectedId={task!.id}
          resolved={new Set()}
          onStop={onStop}
          onClose={() => {}}
          onSelect={() => {}}
          onToggleResolved={() => {}}
        />,
      ),
    );
    const more = container.querySelector<HTMLButtonElement>('button[aria-label="More"]')!;
    const open = async () => {
      await act(async () => more.click());
      return document.querySelector<HTMLElement>('[data-testid="task-thread-stop"]')!;
    };
    const stop = await open();
    await act(async () => stop.click());
    expect(onStop).toHaveBeenCalledOnce();
    const retry = await open();
    expect(retry.getAttribute("aria-disabled")).toBe("true");
    await act(async () => pending.resolve());
    expect(retry.getAttribute("aria-disabled")).not.toBe("true");
    await act(async () => retry.click());
    expect(onStop).toHaveBeenCalledTimes(2);
  } finally {
    act(() => root.unmount());
    container.remove();
  }
});
