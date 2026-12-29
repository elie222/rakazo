// @vitest-environment ctrl-dom

import { notifyManager } from "@tanstack/react-query";
import { act, createElement } from "react";
import type { Root } from "react-dom/client";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { queryClient } from "../query/query";
import { useMemorySuggestions } from "./memory-suggestions";

const { rpc } = vi.hoisted(() => ({ rpc: vi.fn() }));
vi.mock("../api/api", () => ({
  rpc,
  currentApiBase: () => "http://api.test",
  selectedSpaceId: () => "space-1",
  captureApiRequestContext: async () => ({
    apiBase: "http://api.test",
    sessionGeneration: 1,
    headers: { "x-rakazo-space-id": "space-1" },
  }),
}));
vi.mock("../api/session", () => ({ currentSessionGeneration: () => 1 }));
vi.mock("../platform/app-foreground", () => ({ useAppForeground: () => true }));

notifyManager.setScheduler((callback) => callback());

let container: HTMLDivElement;
let root: Root;
let state: ReturnType<typeof useMemorySuggestions>;

function Probe() {
  state = useMemorySuggestions("bot-a");
  return null;
}

beforeEach(() => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
  rpc.mockReset();
  queryClient.clear();
});

afterEach(() => {
  act(() => root.unmount());
  container.remove();
});

const suggestion = {
  id: "suggestion-a",
  botId: "bot-a",
  content: "Invoices go out on Fridays",
  mine: false,
  createdAt: "2026-12-01T00:00:00.000Z",
};

function serve(canReview: boolean, suggestions = [suggestion]) {
  rpc.mockImplementation(async (method: string) => {
    if (method === "memory/suggestions") return { canReview, suggestions };
    if (method === "memory/reviewSuggestion") return { ok: true };
    return [];
  });
}

async function render() {
  await act(async () => root.render(createElement(Probe)));
}

function reviews() {
  return rpc.mock.calls
    .filter(([method]) => method === "memory/reviewSuggestion")
    .map(([, input]) => input);
}

describe("memory suggestions", () => {
  it("shows a member their own pending suggestion without review rights", async () => {
    serve(false, [{ ...suggestion, mine: true }]);
    await render();
    expect(state.canReview).toBe(false);
    expect(state.suggestions.map((item) => item.content)).toEqual(["Invoices go out on Fridays"]);
  });

  it.each(["approve", "reject"] as const)("sends %s and drops the row", async (decision) => {
    serve(true);
    await render();
    await act(async () => state.review({ suggestionId: "suggestion-a", decision }));
    expect(reviews()).toEqual([{ suggestionId: "suggestion-a", decision }]);
    expect(state.suggestions).toEqual([]);
  });

  it("approves a reviewer's edit in place of the suggestion", async () => {
    serve(true);
    await render();
    await act(async () =>
      state.review({
        suggestionId: "suggestion-a",
        decision: "approve",
        content: "Invoices go out on Thursdays",
      }),
    );
    expect(reviews()).toEqual([
      {
        suggestionId: "suggestion-a",
        decision: "approve",
        content: "Invoices go out on Thursdays",
      },
    ]);
  });

  it("keeps the suggestion and reports why a review failed", async () => {
    rpc.mockImplementation(async (method: string) => {
      if (method === "memory/reviewSuggestion") throw new Error("Already reviewed");
      return { canReview: true, suggestions: [suggestion] };
    });
    await render();
    await act(async () => state.review({ suggestionId: "suggestion-a", decision: "approve" }));
    expect(state.failure?.message).toBe("Already reviewed");
    expect(state.suggestions).toHaveLength(1);
  });

  it("stays quiet when reading suggestions cannot reach the server", async () => {
    rpc.mockRejectedValue(new TypeError("Network request failed"));
    await render();
    expect(state.failure).toBeNull();
    expect(state.suggestions).toEqual([]);
  });
});
