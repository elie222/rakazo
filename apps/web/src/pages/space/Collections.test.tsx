// @vitest-environment jsdom

import { flush } from "@rakazo/core/test-async";
import type * as UiWeb from "@rakazo/ui-web";
import { toast } from "@rakazo/ui-web";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import type { ComponentProps } from "react";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { MemoryRouter, Route, Routes } from "react-router-dom";
import { beforeEach, expect, it, vi } from "vitest";

const api = vi.hoisted(() => ({
  notifications: { subscribe: vi.fn() },
  pins: { pin: vi.fn(), unpin: vi.fn() },
  collections: {
    list: vi.fn(),
    archive: vi.fn(),
    records: { list: vi.fn() },
  },
}));
vi.mock("../../lib/query/rpc", () => ({
  rpc: api,
  rpcForSpace: () => api,
  createSpaceRpc: () => api,
  selectedSpaceId: () => null,
}));
vi.mock("../../components/WindowChrome", () => ({ WindowChrome: () => null }));
vi.mock("@rakazo/ui-web", async (importOriginal) => {
  const actual = await importOriginal<typeof UiWeb>();
  return {
    ...actual,
    Button: (props: ComponentProps<"button">) => <button {...props} />,
    toast: { success: vi.fn(), error: vi.fn() },
  };
});

import { CollectionsPage } from "./Collections";

async function settle() {
  await act(async () => {
    await flush();
  });
}

function collection(id: string, name: string) {
  const now = new Date().toISOString();
  return {
    id,
    spaceId: "space-1",
    name,
    icon: null,
    iconColor: null,
    createdByBotId: null,
    createdByUserId: "user-1",
    memberUserId: null,
    kind: null,
    fields: [{ id: "title", name: "Title", type: "text", primary: true }],
    views: [{ id: "table", name: "Table", type: "table" }],
    archivedAt: null,
    createdAt: now,
    updatedAt: now,
    recordCount: 0,
    pinned: false,
  };
}

let client: QueryClient;
beforeEach(() => {
  vi.spyOn(Math, "random").mockReturnValue(0);
  client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  api.notifications.subscribe.mockReset().mockResolvedValue({
    [Symbol.asyncIterator]: () => ({ next: () => new Promise(() => {}) }),
  });
  vi.mocked(toast.success).mockReset();
});

it("archives the open list, returns to CRM, and undoes from the toast", async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const friends = collection("col-1", "Friends");
  let archived = false;
  api.collections.list.mockReset().mockImplementation(async () => (archived ? [] : [friends]));
  api.collections.records.list.mockReset().mockResolvedValue([]);
  api.collections.archive.mockReset().mockImplementation(async (input: { archived: boolean }) => {
    archived = input.archived;
    return { ...friends, archivedAt: archived ? new Date().toISOString() : null };
  });

  const container = document.createElement("div");
  document.body.append(container);
  const root = createRoot(container);
  await act(async () =>
    root.render(
      <QueryClientProvider client={client}>
        <MemoryRouter initialEntries={["/app/collections/col-1"]}>
          <Routes>
            <Route path="/app/collections" element={<CollectionsPage />} />
            <Route path="/app/collections/:collectionId" element={<CollectionsPage />} />
          </Routes>
        </MemoryRouter>
      </QueryClientProvider>,
    ),
  );
  await settle();
  try {
    expect(container.querySelector("h2")?.textContent).toBe("Friends");

    const archive = container.querySelector<HTMLButtonElement>('[aria-label="Archive list"]')!;
    await act(async () => archive.click());
    await settle();

    expect(api.collections.archive).toHaveBeenCalledWith({
      collectionId: "col-1",
      archived: true,
    });
    expect(container.querySelector("h2")?.textContent).toBe("CRM");
    expect(container.textContent).toContain("No CRM lists yet");

    const [message, options] = vi.mocked(toast.success).mock.calls.at(-1)!;
    expect(message).toBe("Archived");
    const action = (options as { action: { label: string; onClick: () => void } }).action;
    expect(action.label).toBe("Undo");

    await act(async () => action.onClick());
    await settle();

    expect(api.collections.archive).toHaveBeenLastCalledWith({
      collectionId: "col-1",
      archived: false,
    });
    expect(container.textContent).toContain("Friends");
  } finally {
    await act(async () => root.unmount());
    container.remove();
    vi.unstubAllGlobals();
  }
});
