// @vitest-environment jsdom

import type { CalendarEntry, CreateCalendarEntryInput } from "@rakazo/contracts";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { MemoryRouter } from "react-router-dom";
import { afterEach, expect, it, vi } from "vitest";

const api = vi.hoisted(() => ({
  notifications: { subscribe: vi.fn() },
  bots: { list: vi.fn() },
  calendar: { range: vi.fn(), createEntry: vi.fn(), updateEntry: vi.fn() },
}));

vi.mock("../../lib/query/rpc", () => ({
  rpc: api,
  rpcForSpace: () => api,
  createSpaceRpc: () => api,
  selectedSpaceId: () => null,
}));
vi.mock("../../lib/use-lab", () => ({ useWorkspaceApps: () => [] }));
vi.mock("../../components/WindowChrome", () => ({ WindowChrome: () => null }));

import { CalendarPage } from "./Calendar";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

afterEach(() => vi.useRealTimers());

const buttons = (text: string) =>
  [...document.querySelectorAll("button")].filter((button) => button.textContent?.trim() === text);

async function click(text: string) {
  await vi.waitFor(() => expect(buttons(text)).not.toHaveLength(0));
  await act(async () => buttons(text)[0]!.click());
}

const input = (id: string) => document.querySelector<HTMLInputElement>(`#${id}`)!;

async function fill(id: string, value: string) {
  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(
      input(id),
      value,
    );
    input(id).dispatchEvent(new Event("input", { bubbles: true }));
  });
}

async function mount() {
  api.notifications.subscribe.mockReturnValue(
    (async function* () {
      await new Promise(() => {});
    })(),
  );
  api.bots.list.mockResolvedValue([]);
  const container = document.body.appendChild(document.createElement("div"));
  const root = createRoot(container);
  await act(async () =>
    root.render(
      <QueryClientProvider client={new QueryClient()}>
        <MemoryRouter>
          <CalendarPage />
        </MemoryRouter>
      </QueryClientProvider>,
    ),
  );
  return () => {
    act(() => root.unmount());
    container.remove();
  };
}

it("keeps the last day of an all-day entry, on the calendar and when editing it", async () => {
  vi.useFakeTimers({ toFake: ["Date"], now: new Date(2026, 5, 1, 12) });
  const entries: CalendarEntry[] = [];
  api.calendar.range.mockImplementation(async () => [...entries]);
  api.calendar.createEntry.mockImplementation(async (created: CreateCalendarEntryInput) => {
    entries.push({
      id: "rec:1",
      source: "collection",
      title: created.title,
      startsAt: created.startsAt,
      endsAt: created.endsAt ?? null,
      allDay: created.allDay,
      status: "planned",
      notes: null,
      editable: true,
      collectionId: null,
      recordId: "1",
      routineId: null,
      botId: null,
      meetingSessionId: null,
    });
  });
  const unmount = await mount();
  try {
    await click("New");
    await fill("cal-new-title", "Offsite");
    await act(async () => input("cal-new-allday").click());
    await fill("cal-new-start", "2026-06-01");
    await fill("cal-new-end", "2026-06-03");
    await act(async () => input("cal-new-title").form!.requestSubmit());

    await vi.waitFor(() => expect(buttons("Offsite")).toHaveLength(3));
    await click("Offsite");
    await click("Edit");
    expect(input("cal-edit-end").value).toBe("2026-06-03");
  } finally {
    unmount();
  }
});

it("starts each new event without the times of the one before", async () => {
  vi.useFakeTimers({ toFake: ["Date"], now: new Date(2026, 5, 10, 9) });
  api.calendar.range.mockResolvedValue([]);
  api.calendar.createEntry.mockReset().mockResolvedValue({});
  const unmount = await mount();
  try {
    await click("New");
    await fill("cal-new-title", "Offsite");
    await fill("cal-new-end", "2026-06-12T17:00");
    await act(async () => input("cal-new-title").form!.requestSubmit());
    await vi.waitFor(() => expect(input("cal-new-title")).toBeNull());

    vi.setSystemTime(new Date(2026, 5, 10, 14));
    await click("New");
    await fill("cal-new-title", "Lunch");
    await act(async () => input("cal-new-title").form!.requestSubmit());
    expect(api.calendar.createEntry).toHaveBeenLastCalledWith(
      expect.objectContaining({
        title: "Lunch",
        startsAt: new Date(2026, 5, 10, 14).toISOString(),
        endsAt: null,
      }),
    );
  } finally {
    unmount();
  }
});
