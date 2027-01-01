// @vitest-environment ctrl-dom

import { i18n } from "@lingui/core";
import type { DashboardCardItem } from "@rakazo/contracts";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { MemoryRouter } from "react-router-dom";
import { expect, it, vi } from "vitest";

const api = vi.hoisted(() => ({
  notifications: { subscribe: vi.fn() },
  dashboard: { list: vi.fn(), dismiss: vi.fn() },
  threads: { messages: vi.fn() },
}));

vi.mock("../../lib/query/rpc", () => ({
  rpc: api,
  rpcForSpace: () => api,
  createSpaceRpc: () => api,
  selectedSpaceId: () => null,
}));
vi.mock("../../components/WindowChrome", () => ({ WindowChrome: () => null }));

import { DashboardPage } from "./Dashboard";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
i18n.loadAndActivate({ locale: "en", messages: {} });

const card = (botId: string, botName: string): DashboardCardItem => ({
  id: `${botId}-card`,
  messageId: `${botId}-message`,
  seq: 1,
  blockIndex: 0,
  threadId: `${botId}-thread`,
  botId,
  botName,
  botAvatarColor: "#F97316",
  groupId: null,
  groupName: null,
  runId: `${botId}-run`,
  runStatus: "waiting_input",
  trigger: null,
  createdAt: "2026-06-01T12:00:00.000Z",
  status: "pending",
  kind: "ask",
  title: "Proceed?",
  block: { kind: "ask", text: "Proceed?" },
  canAnswer: true,
});

const element = (selector: string, text: string) =>
  [...document.querySelectorAll<HTMLElement>(selector)].find(
    (entry) => entry.textContent?.trim() === text,
  );

async function click(selector: string, text: string) {
  await vi.waitFor(() => expect(element(selector, text)).toBeDefined());
  await act(async () => element(selector, text)!.click());
}

it("keeps naming the filtered bot after its last card is gone", async () => {
  let cards = [card("bot-ada", "Ada"), card("bot-grace", "Grace")];
  api.notifications.subscribe.mockReturnValue(
    (async function* () {
      await new Promise(() => {});
    })(),
  );
  api.threads.messages.mockResolvedValue({ messages: [], olderCursor: null });
  api.dashboard.list.mockImplementation(async ({ botId }: { botId?: string }) => ({
    items: cards.filter((item) => !botId || item.botId === botId),
    pendingCount: cards.length,
    bots: cards.map((item) => ({ id: item.botId, name: item.botName })),
  }));
  api.dashboard.dismiss.mockImplementation(async () => {
    cards = cards.filter((item) => item.botId !== "bot-ada");
  });
  const container = document.body.appendChild(document.createElement("div"));
  const root = createRoot(container);
  try {
    await act(async () =>
      root.render(
        <QueryClientProvider client={new QueryClient()}>
          <MemoryRouter>
            <DashboardPage />
          </MemoryRouter>
        </QueryClientProvider>,
      ),
    );
    const filter = () => document.querySelector<HTMLElement>('[role="combobox"]')!;

    await vi.waitFor(() => expect(filter()).not.toBeNull());
    await act(async () => filter().click());
    await click('[role="option"]', "Ada");
    await vi.waitFor(() => expect(document.body.textContent).not.toContain("Grace"));
    await click("button", "Dismiss");

    await vi.waitFor(() =>
      expect(document.body.textContent).toContain("No pending cards from this bot."),
    );
    expect(filter().textContent).toBe("Ada");
  } finally {
    act(() => root.unmount());
    container.remove();
  }
});
