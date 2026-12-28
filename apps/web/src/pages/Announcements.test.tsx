// @vitest-environment jsdom

import type { AnnouncementFeed } from "@rakazo/contracts";
import { flush } from "@rakazo/core/test-async";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import type { ReactNode } from "react";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { MemoryRouter } from "react-router-dom";
import { afterEach, beforeEach, expect, it, vi } from "vitest";

const api = vi.hoisted(() => ({
  announcements: {
    list: vi.fn(),
    markRead: vi.fn(),
    create: vi.fn(),
    update: vi.fn(),
    remove: vi.fn(),
  },
  notifications: { subscribe: vi.fn() },
  me: vi.fn(),
}));
vi.mock("../lib/query/rpc", () => ({
  rpc: api,
  rpcForSpace: () => api,
  createSpaceRpc: () => api,
  selectedSpaceId: () => null,
}));
vi.mock("../components/WindowChrome", () => ({ WindowChrome: () => null }));
vi.mock("@rakazo/chat-ui/web", () => ({
  ChatMarkdown: ({ children }: { children?: ReactNode }) => <div>{children}</div>,
}));

import { AnnouncementsPage } from "./Announcements";

const feed = (overrides: Partial<AnnouncementFeed> = {}): AnnouncementFeed => ({
  items: [
    {
      id: "ann-1",
      title: "Maintenance",
      body: "Tonight at 22:00.",
      pinned: true,
      authorName: "Admin",
      createdAt: "2026-12-01T10:00:00.000Z",
      updatedAt: "2026-12-01T10:00:00.000Z",
      unread: true,
    },
  ],
  unreadCount: 1,
  canManage: false,
  ...overrides,
});

let client: QueryClient;
let container: HTMLDivElement;
let root: ReturnType<typeof createRoot>;

beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  api.announcements.list.mockReset().mockResolvedValue(feed());
  api.announcements.markRead.mockReset().mockImplementation(async () => {
    api.announcements.list.mockResolvedValue(
      feed({ unreadCount: 0, items: [{ ...feed().items[0]!, unread: false }] }),
    );
    return { ok: true };
  });
  api.notifications.subscribe.mockReset().mockResolvedValue({
    [Symbol.asyncIterator]: () => ({ next: () => new Promise(() => {}) }),
  });
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
});

afterEach(() => {
  act(() => root.unmount());
  container.remove();
  vi.unstubAllGlobals();
});

async function renderPage() {
  await act(async () => {
    root.render(
      <QueryClientProvider client={client}>
        <MemoryRouter>
          <AnnouncementsPage />
        </MemoryRouter>
      </QueryClientProvider>,
    );
    await flush();
  });
}

it("shows the feed and marks it read for a member", async () => {
  await renderPage();
  await act(async () => {
    await flush();
  });
  expect(container.textContent).toContain("Maintenance");
  expect(container.textContent).toContain("Tonight at 22:00.");
  expect(container.textContent).not.toContain("New announcement");
  expect(api.announcements.markRead).toHaveBeenCalled();
});

it("shows an empty state and the publish action for an admin", async () => {
  api.announcements.list.mockResolvedValue(feed({ items: [], unreadCount: 0, canManage: true }));
  await renderPage();
  await act(async () => {
    await flush();
  });
  expect(container.textContent).toContain("No announcements yet");
  expect(container.textContent).toContain("New announcement");
  expect(api.announcements.markRead).not.toHaveBeenCalled();
});
