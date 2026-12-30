// @vitest-environment ctrl-dom

import type { ScratchpadItem } from "@rakazo/contracts";
import { deferred, flush } from "@rakazo/core/test-async";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act } from "react";
import type { Root } from "react-dom/client";
import { createRoot } from "react-dom/client";
import { afterEach, expect, it, vi } from "vitest";

const rpcMock = vi.hoisted(() => ({
  scratchpad: { list: vi.fn(), create: vi.fn(), remove: vi.fn(), update: vi.fn() },
}));
vi.mock("../../lib/query/rpc", () => ({
  rpc: rpcMock,
  rpcForSpace: () => rpcMock,
  createSpaceRpc: () => rpcMock,
  selectedSpaceId: () => null,
}));

import { openWorkFoldedPreference } from "../../lib/preferences/open-work-folded-pref";
import { rpc } from "../../lib/query/rpc";
import { ScratchpadSection } from "./ScratchpadSection";

let queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });

afterEach(() => {
  queryClient.clear();
  queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  rpcMock.scratchpad.list.mockReset().mockResolvedValue([]);
  rpcMock.scratchpad.create.mockReset();
  rpcMock.scratchpad.remove.mockReset();
  openWorkFoldedPreference.set(false);
  localStorage.clear();
});

async function mount(root: Root, botId: string) {
  await act(async () =>
    root.render(
      <QueryClientProvider client={queryClient}>
        <ScratchpadSection botId={botId} conversationMode="shared" />
      </QueryClientProvider>,
    ),
  );
  await act(flush);
}

function workItem(id: string, title: string): ScratchpadItem {
  return {
    id,
    botId: "bot-fixture",
    title,
    notes: "",
    status: "open",
    createdAt: "",
    updatedAt: "",
  };
}

it("hides the entire empty section", async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const container = document.createElement("div");
  document.body.append(container);
  const root = createRoot(container);
  try {
    await mount(root, "bot-fixture");
    expect(container.querySelector('[data-testid="bot-scratchpad"]')).toBeNull();
  } finally {
    await act(async () => root.unmount());
    container.remove();
    vi.unstubAllGlobals();
  }
});

it("keeps parked work behind Show more, without status chrome, and removes a wrapped item", async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const title =
    "Review the proposed settings and document the remaining decisions before the next design review";
  const item = {
    id: "work-fixture",
    botId: "bot-fixture",
    title,
    notes: "Compare both themes",
    status: "parked" as const,
    createdAt: "",
    updatedAt: "",
  };
  vi.mocked(rpc.scratchpad.list).mockResolvedValueOnce([item]).mockResolvedValueOnce([]);
  vi.mocked(rpc.scratchpad.remove).mockResolvedValue({ ok: true });
  const container = document.createElement("div");
  document.body.append(container);
  const root = createRoot(container);
  try {
    await mount(root, "bot-fixture");
    expect(container.textContent).not.toContain(title);
    await act(async () =>
      [...container.querySelectorAll("button")]
        .find((node) => node.textContent === "Show more")!
        .click(),
    );
    expect(container.querySelector('[aria-label="New open-work item"]')).toBeNull();
    await act(async () =>
      container.querySelector<HTMLButtonElement>('[aria-label="Add open work"]')!.click(),
    );
    expect(container.querySelector('[aria-label="New open-work item"]')).not.toBeNull();
    expect(container.textContent).toContain(title);
    const toggle = [...container.querySelectorAll("button")].find(
      (button) => button.textContent === title,
    )!;
    expect(toggle.getAttribute("aria-expanded")).toBe("false");
    await act(async () => toggle.click());
    expect(toggle.getAttribute("aria-expanded")).toBe("true");
    expect(container.textContent).toContain("Compare both themes");
    expect(container.textContent).not.toContain("parked");
    expect(container.querySelector('[aria-label="Park"]')).toBeNull();
    expect(container.querySelector('[aria-label="Reopen"]')).not.toBeNull();
    expect(container.querySelector('[aria-label="Complete"]')).not.toBeNull();
    const remove = container.querySelector<HTMLButtonElement>('[aria-label="Remove"]')!;
    expect(remove).not.toBeNull();
    await act(async () => remove.click());
    expect(rpc.scratchpad.remove).toHaveBeenCalledWith({ itemId: item.id });
    await act(flush);
    expect(container.textContent).not.toContain(title);
  } finally {
    await act(async () => root.unmount());
    container.remove();
    vi.unstubAllGlobals();
  }
});

it("reopens a parked item from behind Show more", async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const parked = { ...workItem("parked", "Old idea"), status: "parked" as const };
  rpcMock.scratchpad.list.mockResolvedValue([parked, workItem("a", "First")]);
  rpcMock.scratchpad.update.mockReset().mockResolvedValue({ ...parked, status: "open" });
  const host = document.createElement("div");
  const root = createRoot(host);
  try {
    await mount(root, "bot-fixture");
    expect(host.querySelector('[aria-label="Reopen"]')).toBeNull();
    await act(async () =>
      [...host.querySelectorAll("button")]
        .find((node) => node.textContent === "Show more")!
        .click(),
    );
    rpcMock.scratchpad.list.mockResolvedValue([
      { ...parked, status: "open" },
      workItem("a", "First"),
    ]);
    await act(async () => host.querySelector<HTMLButtonElement>('[aria-label="Reopen"]')!.click());
    await act(flush);
    expect(rpcMock.scratchpad.update).toHaveBeenCalledExactlyOnceWith({
      itemId: "parked",
      status: "open",
    });
    expect(host.querySelector('[aria-label="Reopen"]')).toBeNull();
    expect(host.textContent).toContain("Old idea");
  } finally {
    await act(async () => root.unmount());
    vi.unstubAllGlobals();
  }
});

it("shows only the first five items until Show more", async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.mocked(rpc.scratchpad.list).mockResolvedValueOnce(
    Array.from({ length: 7 }, (_, i) => ({
      id: `item-${i}`,
      botId: "fixture",
      title: `Task ${i}`,
      notes: "",
      status: "open",
      createdAt: "",
      updatedAt: "",
    })),
  );
  const host = document.createElement("div");
  const root = createRoot(host);
  try {
    await mount(root, "fixture");
    expect(host.querySelectorAll('[role="checkbox"]')).toHaveLength(5);
    expect(host.textContent).not.toContain("Task 6");
    await act(async () =>
      [...host.querySelectorAll("button")]
        .find((node) => node.textContent === "Show more")!
        .click(),
    );
    expect(host.querySelectorAll('[role="checkbox"]')).toHaveLength(7);
    expect(host.textContent).toContain("Task 6");
  } finally {
    await act(async () => root.unmount());
    vi.unstubAllGlobals();
  }
});

it("reopens on the cached list and refreshes it in the background", async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  rpcMock.scratchpad.list.mockResolvedValueOnce([workItem("a", "Cached task")]);
  const host = document.createElement("div");
  let root = createRoot(host);
  try {
    await mount(root, "bot-fixture");
    await act(async () => root.unmount());

    const resolveRead = deferred<ScratchpadItem[]>();
    rpcMock.scratchpad.list.mockImplementationOnce(() => resolveRead.promise);
    root = createRoot(host);
    await mount(root, "bot-fixture");
    expect(host.textContent).toContain("Cached task");
    expect(rpcMock.scratchpad.list).toHaveBeenCalledTimes(2);
    await act(async () => resolveRead.resolve([workItem("b", "Fresh task")]));
    await vi.waitFor(() => expect(host.textContent).toContain("Fresh task"));
    expect(host.textContent).not.toContain("Cached task");
  } finally {
    await act(async () => root.unmount());
    vi.unstubAllGlobals();
  }
});

it("keeps an added item when an older background read lands after it", async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const existing = workItem("a", "Existing task");
  const added = workItem("b", "Added task");
  rpcMock.scratchpad.list.mockResolvedValueOnce([existing]);
  const host = document.createElement("div");
  document.body.append(host);
  let root = createRoot(host);
  try {
    await mount(root, "bot-fixture");
    await act(async () => root.unmount());

    const resolveOlderRead = deferred<ScratchpadItem[]>();
    rpcMock.scratchpad.list
      .mockImplementationOnce(() => resolveOlderRead.promise)
      .mockResolvedValueOnce([added, existing]);
    rpcMock.scratchpad.create.mockResolvedValue(added);
    root = createRoot(host);
    await mount(root, "bot-fixture");
    await act(async () =>
      host.querySelector<HTMLButtonElement>('[aria-label="Add open work"]')!.click(),
    );
    const input = host.querySelector<HTMLInputElement>('[aria-label="New open-work item"]')!;
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")?.set?.call(
        input,
        added.title,
      );
      input.dispatchEvent(new Event("input", { bubbles: true }));
    });
    await act(async () => input.form!.requestSubmit());
    await act(flush);
    expect(host.textContent).toContain("Added task");
    await act(async () => {
      resolveOlderRead.resolve([existing]);
      await flush();
    });
    expect(host.textContent).toContain("Added task");
  } finally {
    await act(async () => root.unmount());
    host.remove();
    vi.unstubAllGlobals();
  }
});

it.each(["remove", "complete"])("keeps the draft after the last item is %s", async (action) => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const existing = workItem("a", "Existing task");
  const added = workItem("b", "New draft");
  rpcMock.scratchpad.list
    .mockResolvedValueOnce([existing])
    .mockResolvedValueOnce([])
    .mockResolvedValueOnce([added]);
  rpcMock.scratchpad.remove.mockResolvedValue({ ok: true });
  rpcMock.scratchpad.update.mockResolvedValue({ ...existing, status: "done" });
  rpcMock.scratchpad.create.mockResolvedValue(added);
  const host = document.createElement("div");
  document.body.append(host);
  const root = createRoot(host);
  try {
    await mount(root, "bot-fixture");
    await act(async () =>
      host.querySelector<HTMLButtonElement>('[aria-label="Add open work"]')!.click(),
    );
    const input = host.querySelector<HTMLInputElement>('[aria-label="New open-work item"]')!;
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(
        input,
        added.title,
      );
      input.dispatchEvent(new Event("input", { bubbles: true }));
    });
    await act(async () =>
      host
        .querySelector<HTMLButtonElement>(
          action === "remove" ? '[aria-label="Remove"]' : '[aria-label="Complete"]',
        )!
        .click(),
    );
    await act(flush);
    expect(host.querySelector<HTMLInputElement>('[aria-label="New open-work item"]')?.value).toBe(
      added.title,
    );
    const toggleDraft = () =>
      host.querySelector<HTMLButtonElement>('[aria-label="Add open work"]')!.click();
    await act(async () => toggleDraft());
    expect(host.querySelector<HTMLInputElement>('[aria-label="New open-work item"]')).toBeNull();
    expect(host.querySelector('[aria-label="Add open work"]')).not.toBeNull();
    await act(async () => toggleDraft());
    const reopened = host.querySelector<HTMLInputElement>('[aria-label="New open-work item"]')!;
    expect(reopened.value).toBe(added.title);
    await act(async () => reopened.form!.requestSubmit());
    await act(flush);
    expect(rpcMock.scratchpad.create).toHaveBeenCalledWith({
      botId: "bot-fixture",
      title: added.title,
      conversationMode: "shared",
    });
    expect(host.textContent).toContain(added.title);
  } finally {
    await act(async () => root.unmount());
    host.remove();
    vi.unstubAllGlobals();
  }
});

function openWorkToggle(host: HTMLElement) {
  const toggle = [...host.querySelectorAll<HTMLButtonElement>("button[aria-expanded]")].find(
    (node) => node.textContent?.startsWith("Open work"),
  )!;
  const list = host.querySelector<HTMLElement>(
    `#${CSS.escape(toggle.getAttribute("aria-controls")!)}`,
  )!;
  return { toggle, list };
}

it("folds open work behind its heading with a count of the unparked items, and keeps the choice", async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  rpcMock.scratchpad.list.mockResolvedValue([
    workItem("a", "Reconcile the invoices"),
    workItem("b", "Draft the weekly summary"),
    { ...workItem("c", "Plan the offsite"), status: "parked" as const },
  ]);
  const host = document.createElement("div");
  document.body.append(host);
  const root = createRoot(host);
  try {
    await mount(root, "bot-fixture");
    const { toggle, list } = openWorkToggle(host);
    expect(list.hidden).toBe(false);
    await act(async () => toggle.click());
    expect(toggle.getAttribute("aria-expanded")).toBe("false");
    expect(list.hidden).toBe(true);
    expect(toggle.textContent).toBe("Open work2");
    expect(localStorage.getItem("rakazo.openWorkFolded")).toBe("folded");
  } finally {
    await act(async () => root.unmount());
    host.remove();
    vi.unstubAllGlobals();
  }
});

it("opens folded open work when adding an item", async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  openWorkFoldedPreference.set(true);
  rpcMock.scratchpad.list.mockResolvedValue([workItem("a", "Reconcile the invoices")]);
  const host = document.createElement("div");
  document.body.append(host);
  const root = createRoot(host);
  try {
    await mount(root, "bot-fixture");
    expect(openWorkToggle(host).toggle.getAttribute("aria-expanded")).toBe("false");
    await act(async () =>
      host.querySelector<HTMLButtonElement>('[aria-label="Add open work"]')!.click(),
    );
    const { toggle, list } = openWorkToggle(host);
    expect(toggle.getAttribute("aria-expanded")).toBe("true");
    expect(list.hidden).toBe(false);
    expect(host.querySelector('[aria-label="New open-work item"]')).not.toBeNull();
  } finally {
    await act(async () => root.unmount());
    host.remove();
    vi.unstubAllGlobals();
  }
});

it("keeps the next draft typed while a creation is pending", async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const existing = workItem("a", "Existing task");
  const added = workItem("b", "First draft");
  const creation = deferred<ScratchpadItem>();
  rpcMock.scratchpad.list.mockResolvedValueOnce([existing]).mockResolvedValue([added, existing]);
  rpcMock.scratchpad.create.mockReturnValueOnce(creation.promise);
  const host = document.createElement("div");
  document.body.append(host);
  const root = createRoot(host);
  try {
    await mount(root, "bot-fixture");
    await act(async () =>
      host.querySelector<HTMLButtonElement>('[aria-label="Add open work"]')!.click(),
    );
    const input = host.querySelector<HTMLInputElement>('[aria-label="New open-work item"]')!;
    function typeDraft(value: string) {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(input, value);
      input.dispatchEvent(new Event("input", { bubbles: true }));
    }
    await act(async () => typeDraft(added.title));
    await act(async () => input.form!.requestSubmit());
    await act(async () => typeDraft("Next draft"));
    await act(async () => creation.resolve(added));
    await act(flush);
    expect(host.textContent).toContain(added.title);
    expect(host.querySelector<HTMLInputElement>('[aria-label="New open-work item"]')?.value).toBe(
      "Next draft",
    );
  } finally {
    await act(async () => root.unmount());
    host.remove();
    vi.unstubAllGlobals();
  }
});
