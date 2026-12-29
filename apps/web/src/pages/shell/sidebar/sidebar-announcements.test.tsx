// @vitest-environment jsdom

import type { AnnouncementFeed } from "@rakazo/contracts";
import { flush } from "@rakazo/core/test-async";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import type { ReactNode } from "react";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";

const api = vi.hoisted(() => ({
  announcements: { list: vi.fn() },
}));
vi.mock("../../../lib/query/rpc", () => ({
  rpc: api,
  rpcForSpace: () => api,
  createSpaceRpc: () => api,
  selectedSpaceId: () => null,
}));
vi.mock("../../../components/IconTooltip", () => ({
  IconTooltip: ({ children }: { children: ReactNode }) => children,
}));

import { SidebarAnnouncements } from "./sidebar-announcements";

const empty: AnnouncementFeed = { items: [], unreadCount: 0, canManage: false };

let client: QueryClient;
let container: HTMLDivElement;
let root: ReturnType<typeof createRoot>;

beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  api.announcements.list.mockReset().mockResolvedValue(empty);
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
});

afterEach(() => {
  act(() => root.unmount());
  container.remove();
  vi.unstubAllGlobals();
});

async function renderSidebar() {
  await act(async () => {
    root.render(
      <QueryClientProvider client={client}>
        <SidebarAnnouncements onNavigate={() => undefined} onCloseMobileSidebar={() => undefined} />
      </QueryClientProvider>,
    );
    await flush();
  });
}

it("hides the entry for a member when the feed is empty", async () => {
  await renderSidebar();
  await act(async () => {
    await flush();
  });
  expect(container.querySelector("[data-testid=sidebar-announcements]")).toBeNull();
});

it("shows an unread mark when a notice is waiting", async () => {
  api.announcements.list.mockResolvedValue({
    items: [
      {
        id: "ann-1",
        title: "Maintenance",
        body: "Tonight.",
        pinned: false,
        authorName: "Admin",
        createdAt: "2026-12-01T10:00:00.000Z",
        updatedAt: "2026-12-01T10:00:00.000Z",
        unread: true,
      },
    ],
    unreadCount: 1,
    canManage: false,
  });
  await renderSidebar();
  await act(async () => {
    await flush();
  });
  expect(container.querySelector("[data-testid=sidebar-announcements]")).not.toBeNull();
  expect(container.querySelector("[data-testid=sidebar-announcements-unread]")).not.toBeNull();
});
