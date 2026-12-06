// @vitest-environment jsdom

import type { MemorySuggestion, MemorySuggestionList } from "@rakazo/contracts";
import { flush } from "@rakazo/core/test-async";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import type { ComponentProps, ReactNode } from "react";
import { act } from "react";
import type { Root } from "react-dom/client";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";

const memoryApi = vi.hoisted(() => ({
  list: vi.fn(async () => []),
  budget: vi.fn(),
  suggestions: vi.fn(),
  reviewSuggestion: vi.fn(async () => ({ ok: true as const })),
}));
vi.mock("../../../lib/query/rpc", () => {
  const client = { memory: memoryApi };
  return {
    rpc: client,
    rpcForSpace: () => client,
    createSpaceRpc: () => client,
    selectedSpaceId: () => null,
  };
});
vi.mock("@lingui/react/macro", () => {
  const t = (parts: TemplateStringsArray, ...values: unknown[]) => String.raw(parts, ...values);
  return { useLingui: () => ({ t }), Trans: ({ children }: { children: ReactNode }) => children };
});
vi.mock("@rakazo/ui-web", () => ({
  Button: ({
    variant: _variant,
    size: _size,
    ...props
  }: ComponentProps<"button"> & { variant?: string; size?: string }) => (
    <button type="button" {...props} />
  ),
  SectionHeading: ({
    variant: _variant,
    ...props
  }: ComponentProps<"h3"> & { variant?: string }) => <h3 {...props} />,
  Textarea: (props: ComponentProps<"textarea">) => <textarea {...props} />,
}));

import { MemorySuggestionsSection } from "./memory-suggestions-section";

function suggestion(id: string, content: string, mine = false): MemorySuggestion {
  return { id, botId: "bot-fixture", content, mine, createdAt: "2026-01-01T00:00:00.000Z" };
}

let queryClient: QueryClient;
let container: HTMLDivElement;
let root: Root;

beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
});

afterEach(async () => {
  await act(async () => root.unmount());
  container.remove();
  queryClient.clear();
  memoryApi.suggestions.mockReset();
  memoryApi.reviewSuggestion.mockClear();
  vi.unstubAllGlobals();
});

async function mount(list: MemorySuggestionList) {
  memoryApi.suggestions.mockResolvedValue(list);
  await act(async () =>
    root.render(
      <QueryClientProvider client={queryClient}>
        <MemorySuggestionsSection botId="bot-fixture" />
      </QueryClientProvider>,
    ),
  );
  await act(flush);
}

function button(name: string) {
  const found = container.querySelector<HTMLButtonElement>(`button[aria-label="${name}"]`);
  if (found) return found;
  const byText = [...container.querySelectorAll("button")].find(
    (entry) => entry.textContent === name,
  );
  if (!byText) throw new Error(`Missing button: ${name}`);
  return byText;
}

it("stays hidden when nothing is pending", async () => {
  await mount({ canReview: true, suggestions: [] });
  expect(memoryApi.suggestions).toHaveBeenCalledWith({ botId: "bot-fixture" }, expect.anything());
  expect(container.textContent).toBe("");
});

it("shows a member their own pending suggestion without review actions", async () => {
  await mount({
    canReview: false,
    suggestions: [suggestion("suggestion-own", "Invoices go out on Fridays", true)],
  });
  expect(container.querySelector("h3")?.textContent).toBe("Suggestions");
  expect(container.textContent).toContain("Invoices go out on Fridays");
  expect(container.querySelectorAll("button")).toHaveLength(0);
});

it("approves and declines a suggestion as written", async () => {
  const remaining = suggestion("suggestion-b", "Reply in English");
  await mount({
    canReview: true,
    suggestions: [suggestion("suggestion-a", "Use metric units"), remaining],
  });
  memoryApi.suggestions.mockResolvedValue({ canReview: true, suggestions: [remaining] });
  const rows = container.querySelectorAll('[data-testid="memory-suggestion"]');
  await act(async () =>
    rows[0]?.querySelector<HTMLButtonElement>('[aria-label="Approve"]')?.click(),
  );
  await act(flush);
  expect(memoryApi.reviewSuggestion).toHaveBeenLastCalledWith({
    suggestionId: "suggestion-a",
    decision: "approve",
  });
  expect(container.textContent).not.toContain("Use metric units");
  expect(container.textContent).toContain("Reply in English");

  await act(async () => button("Decline").click());
  await act(flush);
  expect(memoryApi.reviewSuggestion).toHaveBeenLastCalledWith({
    suggestionId: "suggestion-b",
    decision: "reject",
  });
});

it("approves a reviewer's edit in place of what the bot wrote", async () => {
  await mount({
    canReview: true,
    suggestions: [suggestion("suggestion-a", "Use metric units")],
  });
  await act(async () => button("Edit").click());
  const field = container.querySelector("textarea");
  expect(field?.value).toBe("Use metric units");
  await act(async () => {
    if (!field) return;
    const setValue = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")?.set;
    setValue?.call(field, "  Use metric units, except for altitude  ");
    field.dispatchEvent(new Event("input", { bubbles: true }));
  });
  await act(async () => button("Approve").click());
  await act(flush);
  expect(memoryApi.reviewSuggestion).toHaveBeenCalledWith({
    suggestionId: "suggestion-a",
    decision: "approve",
    content: "Use metric units, except for altitude",
  });
});
