// @vitest-environment jsdom

import { notifyManager } from "@tanstack/react-query";
import type { ReactNode } from "react";
import { act, createElement } from "react";
import type { Root } from "react-dom/client";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { queryClient } from "../../lib/query/query";
import { MemorySuggestions } from "./memory-suggestions";

const { rpc } = vi.hoisted(() => ({ rpc: vi.fn() }));
vi.mock("../../lib/api/api", () => ({
  rpc,
  currentApiBase: () => "http://api.test",
  selectedSpaceId: () => "space-1",
  captureApiRequestContext: async () => ({
    apiBase: "http://api.test",
    sessionGeneration: 1,
    headers: { "x-rakazo-space-id": "space-1" },
  }),
}));
vi.mock("../../lib/api/session", () => ({ currentSessionGeneration: () => 1 }));
vi.mock("../../lib/platform/app-foreground", () => ({ useAppForeground: () => true }));
vi.mock("expo-router", () => ({ useFocusEffect: () => {} }));
vi.mock("../../lib/native/native", () => ({ native: {}, useMobileTokens: () => ({}) }));
vi.mock("../../lib/api/user-error", () => ({ errorText: (error: Error) => error.message }));
vi.mock("../native/native-symbol", () => ({ NativeSymbol: () => null }));
vi.mock("../native/native-action-button", () => ({
  NativeActionButton: ({ label, onPress }: { label: string; onPress: () => void }) =>
    createElement("button", { type: "button", onClick: onPress }, label),
}));
vi.mock("../settings/settings-group", () => ({
  SettingsGroup: ({ label, children }: { label: string; children?: ReactNode }) =>
    createElement("section", null, label, children),
  SettingsRow: ({ title }: { title: string }) => createElement("p", null, title),
}));
vi.mock("../ui/menu-picker", () => ({
  MenuPickerMenu: ({
    choices,
    onChange,
    children,
  }: {
    choices: Array<{ key: string; label: string }>;
    onChange: (key: string) => void;
    children: ReactNode;
  }) =>
    createElement(
      "div",
      null,
      children,
      choices.map((choice) =>
        createElement(
          "button",
          { key: choice.key, type: "button", onClick: () => onChange(choice.key) },
          choice.label,
        ),
      ),
    ),
}));
vi.mock("react-native", () => {
  const view = ({ children }: { children?: ReactNode }) => createElement("div", null, children);
  return {
    Text: view,
    View: view,
    Platform: { OS: "android" },
    Alert: {},
    Modal: view,
    Pressable: view,
    TextInput: ({
      value,
      onChangeText,
    }: {
      value: string;
      onChangeText: (value: string) => void;
    }) =>
      createElement("input", {
        value,
        onChange: (event: { target: { value: string } }) => onChangeText(event.target.value),
      }),
  };
});

notifyManager.setScheduler((callback) => callback());

let container: HTMLDivElement;
let root: Root;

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
  await act(async () => root.render(createElement(MemorySuggestions, { botId: "bot-a" })));
}

function button(label: string) {
  return [...container.querySelectorAll("button")].find(
    (candidate) => candidate.textContent === label,
  )!;
}

function reviews() {
  return rpc.mock.calls
    .filter(([method]) => method === "memory/reviewSuggestion")
    .map(([, input]) => input);
}

describe("memory suggestions", () => {
  it.each([true, false])("shows nothing without suggestions (reviewer: %s)", async (canReview) => {
    serve(canReview, []);
    await render();
    expect(container.textContent).toBe("");
  });

  it("shows a member their own pending suggestion without actions", async () => {
    serve(false, [{ ...suggestion, mine: true }]);
    await render();
    expect(container.textContent).toContain("Suggestions");
    expect(container.textContent).toContain("Invoices go out on Fridays");
    expect(container.querySelector("button")).toBeNull();
  });

  it.each([
    ["Approve", "approve"],
    ["Decline", "reject"],
  ] as const)("sends %s for a reviewer and drops the row", async (label, decision) => {
    serve(true);
    await render();
    await act(async () => button(label).click());
    expect(reviews()).toEqual([{ suggestionId: "suggestion-a", decision }]);
    expect(container.textContent).not.toContain("Invoices go out on Fridays");
  });

  it("approves a reviewer's edit in place of the suggestion", async () => {
    serve(true);
    await render();
    await act(async () => button("Edit").click());
    const input = container.querySelector<HTMLInputElement>("input")!;
    expect(input.value).toBe("Invoices go out on Fridays");
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(
        input,
        "Invoices go out on Thursdays",
      );
      input.dispatchEvent(new Event("input", { bubbles: true }));
    });
    await act(async () => button("Save").click());
    expect(reviews()).toEqual([
      {
        suggestionId: "suggestion-a",
        decision: "approve",
        content: "Invoices go out on Thursdays",
      },
    ]);
  });

  it("keeps the suggestion and shows why a review failed", async () => {
    rpc.mockImplementation(async (method: string) => {
      if (method === "memory/reviewSuggestion") throw new Error("Already reviewed");
      return { canReview: true, suggestions: [suggestion] };
    });
    await render();
    await act(async () => button("Approve").click());
    expect(container.textContent).toContain("Already reviewed");
    expect(container.textContent).toContain("Invoices go out on Fridays");
  });
});
