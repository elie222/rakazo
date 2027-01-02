// @vitest-environment ctrl-dom
import type { SearchHit } from "@rakazo/contracts";
import { SEARCH_HITS_MAX } from "@rakazo/contracts";
import { act } from "react";
import type { Root } from "react-dom/client";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { useThreadFind, useThreadFindOpen } from "./thread-find";

const searchState = vi.hoisted(() => ({
  hits: [] as SearchHit[],
  loading: false,
  error: null as string | null,
  retry: vi.fn(),
}));

vi.mock("../search/use-search", () => ({
  useSearch: () => searchState,
}));

let container: HTMLDivElement;
let root: Root;

beforeEach(() => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  searchState.hits = [];
  searchState.loading = false;
  searchState.error = null;
  searchState.retry.mockClear();
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
});

afterEach(async () => {
  await act(async () => root.unmount());
  container.remove();
});

it("jumps to the newest match first, wraps around on step, and marks a capped list with +", async () => {
  const jump = vi.fn(async () => {});
  let latest!: ReturnType<typeof useThreadFind>;
  function Harness() {
    latest = useThreadFind({ botId: "bot-1" }, jump);
    return null;
  }

  searchState.hits = [
    { kind: "message", botId: "bot-1", title: "Bot", snippet: "one", messageId: "m-new" },
    { kind: "message", botId: "bot-1", title: "Bot", snippet: "two", messageId: "m-old" },
  ];
  await act(async () => root.render(<Harness />));
  await act(async () => latest.setQuery("match"));

  expect(jump).toHaveBeenCalledWith("m-new");
  expect(latest.position).toBe("1/2");

  await act(async () => latest.step(1));
  expect(jump).toHaveBeenLastCalledWith("m-old");
  expect(latest.position).toBe("2/2");

  await act(async () => latest.step(1));
  expect(jump).toHaveBeenLastCalledWith("m-new");
  expect(latest.position).toBe("1/2");

  searchState.hits = Array.from({ length: SEARCH_HITS_MAX }, (_, i) => ({
    kind: "message" as const,
    botId: "bot-1",
    title: "Bot",
    snippet: `hit ${i}`,
    messageId: `m-${i}`,
  }));
  await act(async () => root.render(<Harness />));
  expect(latest.position).toBe(`1/${SEARCH_HITS_MAX}+`);
});

it("surfaces jump errors and closes when the chat or thread changes", async () => {
  const jump = vi.fn(async () => {
    throw new Error("Message gone");
  });
  let find!: ReturnType<typeof useThreadFind>;
  let openState!: ReturnType<typeof useThreadFindOpen>;
  function Harness({
    threadKey,
    threadId,
    unavailable,
  }: {
    threadKey: string;
    threadId?: string;
    unavailable: boolean;
  }) {
    find = useThreadFind({ botId: "bot-1" }, jump);
    openState = useThreadFindOpen(threadKey, threadId, unavailable);
    return null;
  }

  searchState.hits = [
    { kind: "message", botId: "bot-1", title: "Bot", snippet: "one", messageId: "m-1" },
  ];
  await act(async () =>
    root.render(<Harness threadKey="bot-1" threadId={undefined} unavailable={false} />),
  );
  expect(find.jumpError).toBe("Message gone");

  await act(async () => openState.open());
  expect(openState.isOpen).toBe(true);

  // Initial threadId arriving does not close Find.
  await act(async () =>
    root.render(<Harness threadKey="bot-1" threadId="t-1" unavailable={false} />),
  );
  expect(openState.isOpen).toBe(true);

  // Switching to a different threadId closes Find.
  await act(async () =>
    root.render(<Harness threadKey="bot-1" threadId="t-2" unavailable={false} />),
  );
  expect(openState.isOpen).toBe(false);
});
