// @vitest-environment ctrl-dom
import { deferred } from "@rakazo/core/test-async";
import { act, startTransition, use } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { PageStateSave } from "./page-state";
import { pageStateRetryable, usePageStateQueue, withSavedValues } from "./page-state";

beforeEach(() => vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true));
afterEach(() => vi.unstubAllGlobals());

function mountQueue() {
  const sent: PageStateSave[] = [];
  let queue!: ReturnType<typeof usePageStateQueue>;
  function Queue({ id }: { id: string }) {
    queue = usePageStateQueue(id, (save) => sent.push(save));
    return null;
  }
  const root = createRoot(document.createElement("div"));
  const show = (id: string) => act(() => root.render(<Queue id={id} />));
  return {
    sent,
    show,
    get queue() {
      return queue;
    },
    unmount: () => act(() => root.unmount()),
  };
}

it("saves a page's changes one request at a time, retrying a failure and dropping a refusal", () => {
  const fixture = mountQueue();
  fixture.show("page-1");
  const { queue, sent } = fixture;
  queue.save({ a: 1 });
  queue.save({ b: 2 });
  expect(sent).toEqual([{ pageId: "page-1", values: { a: 1 } }]);
  queue.failed(sent[0]!, new Error("offline"));
  queue.save({ c: 3 });
  expect(sent[1]).toEqual({ pageId: "page-1", values: { a: 1, b: 2, c: 3 } });
  queue.save({ d: 4 });
  queue.failed(sent[1]!, Object.assign(new Error("too much"), { code: "PAGE_STATE_LIMIT" }));
  expect(sent[2]).toEqual({ pageId: "page-1", values: { d: 4 } });
  queue.saved();
  queue.retry();
  expect(sent).toHaveLength(3);
  expect(pageStateRetryable(new Error("offline"))).toBe(true);
  expect(pageStateRetryable({ code: "PAGE_STATE_LIMIT" })).toBe(false);
  fixture.unmount();
});

it("adds saved values to a page read that carries the reader's values, and only to one", () => {
  const read = { code: "x", readerState: { a: 1, b: 2 } };
  expect(withSavedValues(read, { b: 3 })).toEqual({
    code: "x",
    readerState: { a: 1, b: 3 },
  });
  const older: { code: string; readerState?: { b: number } } = {
    code: "old version",
  };
  expect(withSavedValues(older, { b: 3 })).toEqual({ code: "old version" });
});

it.each(["saved", "offline"])(
  "keeps edits for both pages when a previous request finishes %s",
  (result) => {
    const fixture = mountQueue();
    const { show, sent } = fixture;
    show("a");
    fixture.queue.save({ first: 1 });
    fixture.queue.save({ next: 2 });
    show("b");
    fixture.queue.save({ other: 3 });
    if (result === "saved") fixture.queue.saved();
    else fixture.queue.failed(sent[0]!, new Error("offline"));
    expect(sent[1]).toEqual({ pageId: "b", values: { other: 3 } });
    fixture.queue.saved();
    show("a");
    expect(sent[2]).toEqual({
      pageId: "a",
      values: result === "saved" ? { next: 2 } : { first: 1, next: 2 },
    });
    fixture.unmount();
  },
);

it("drains the visible page through its own saver while navigation suspends", async () => {
  const pending = deferred();
  const sent: { from: string; save: PageStateSave }[] = [];
  let visible!: ReturnType<typeof usePageStateQueue>;
  function Queue({ id }: { id: string }) {
    const queue = usePageStateQueue(id, (save) => sent.push({ from: id, save }));
    if (id === "b") use(pending.promise);
    visible = queue;
    return id;
  }
  const container = document.createElement("div");
  const root = createRoot(container);
  try {
    act(() => root.render(<Queue id="a" />));
    visible.save({ count: 1 });
    visible.save({ count: 2 });
    await act(async () => startTransition(() => root.render(<Queue id="b" />)));
    expect(container.textContent).toBe("a");
    visible.saved();
    expect(sent[1]).toEqual({ from: "a", save: { pageId: "a", values: { count: 2 } } });
  } finally {
    act(() => root.unmount());
  }
});
