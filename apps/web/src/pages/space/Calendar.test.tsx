// @vitest-environment ctrl-dom

import { i18n } from "@lingui/core";
import type { CalendarEntry, CreateCalendarEntryInput } from "@rakazo/contracts";
import { deferred, flush } from "@rakazo/core/test-async";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { MemoryRouter } from "react-router-dom";
import { afterEach, describe, expect, it, vi } from "vitest";

const api = vi.hoisted(() => ({
  notifications: { subscribe: vi.fn() },
  bots: { list: vi.fn() },
  calendar: { range: vi.fn(), createEntry: vi.fn(), updateEntry: vi.fn(), deleteEntry: vi.fn() },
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
i18n.loadAndActivate({ locale: "en", messages: {} });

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

async function mount(client = new QueryClient()) {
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
      <QueryClientProvider client={client}>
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
    await fill("cal-edit-end", "2026-06-04");
    const update = deferred<void>();
    api.calendar.updateEntry.mockReturnValue(update.promise);
    await act(async () => input("cal-edit-title").form!.requestSubmit());
    await act(flush);
    expect(api.calendar.updateEntry).toHaveBeenLastCalledWith({
      recordId: "1",
      startsAt: new Date(2026, 5, 1).toISOString(),
      endsAt: new Date(2026, 5, 5).toISOString(),
      allDay: true,
    });
    expect(input("cal-edit-title").matches(":disabled")).toBe(true);
    await act(async () => update.resolve());
  } finally {
    unmount();
  }
});

it("starts each new event without the times of the one before", async () => {
  vi.useFakeTimers({ toFake: ["Date"], now: new Date(2026, 5, 10, 9) });
  api.calendar.range.mockResolvedValue([]);
  const create = deferred<void>();
  api.calendar.createEntry.mockReset().mockResolvedValue({}).mockReturnValueOnce(create.promise);
  const unmount = await mount();
  try {
    await click("New");
    await fill("cal-new-title", "Offsite");
    await fill("cal-new-end", "2026-06-12T17:00");
    await act(async () => input("cal-new-title").form!.requestSubmit());
    await act(flush);
    expect(input("cal-new-title").matches(":disabled")).toBe(true);
    await act(async () => create.resolve());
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

it("names weekdays in the app's language and statuses by their label", async () => {
  vi.useFakeTimers({ toFake: ["Date"], now: new Date(2026, 5, 10, 9) });
  i18n.loadAndActivate({ locale: "es", messages: {} });
  api.calendar.range.mockResolvedValue([
    {
      id: "rec:1",
      source: "collection",
      title: "Offsite",
      startsAt: new Date(2026, 5, 10).toISOString(),
      endsAt: null,
      allDay: true,
      status: "planned",
      notes: null,
      editable: false,
      collectionId: null,
      recordId: "1",
      routineId: null,
      botId: null,
      meetingSessionId: null,
    },
  ]);
  const unmount = await mount();
  try {
    await click("Offsite");
    const text = document.body.textContent ?? "";
    expect(text).toContain(["dom", "lun", "mar", "mié", "jue", "vie", "sáb"].join(""));
    // Tests render English copy, so this checks the status label instead of the raw value.
    expect(text).toContain("Planned");
    expect(text).not.toMatch(/\bplanned\b/);
  } finally {
    unmount();
    i18n.loadAndActivate({ locale: "en", messages: {} });
  }
});

it("opens every entry of a busy day from its overflow count", async () => {
  vi.useFakeTimers({ toFake: ["Date"], now: new Date(2026, 5, 10, 9) });
  const entry = (id: number, title: string, startsAt: Date): CalendarEntry => ({
    id: `rec:${id}`,
    source: "collection",
    title,
    startsAt: startsAt.toISOString(),
    endsAt: null,
    allDay: false,
    status: "planned",
    notes: null,
    editable: true,
    collectionId: null,
    recordId: String(id),
    routineId: null,
    botId: null,
    meetingSessionId: null,
  });
  api.calendar.range.mockResolvedValue([
    entry(0, "Earlier", new Date(2026, 5, 11, 9)),
    ...[1, 2, 3, 4, 5, 6, 7].map((n) => entry(n, `Task ${n}`, new Date(2026, 5, 17, 8 + n))),
  ]);
  const unmount = await mount();
  try {
    await vi.waitFor(() => expect(buttons("Task 4")).toHaveLength(1));
    expect(buttons("Task 5")).toHaveLength(0);
    expect(buttons("+3")[0]?.getAttribute("aria-label")).toContain("June 17");
    await click("+3");
    const rows = () =>
      [...document.querySelectorAll("main button")].map(
        (row) => row.textContent?.match(/Earlier|Task \d/)?.[0],
      );
    await vi.waitFor(() => expect(rows()).toEqual([1, 2, 3, 4, 5, 6, 7].map((n) => `Task ${n}`)));
    expect(document.activeElement?.textContent).toBe("Wednesday, Jun 17");
    await click("Month");
    await click("Agenda");
    await vi.waitFor(() => expect(rows()).toHaveLength(7));
    expect(document.activeElement).toBe(document.body);
    await act(async () =>
      [...document.querySelectorAll<HTMLButtonElement>("main button")].at(-1)!.click(),
    );
    expect(document.querySelector('[role="dialog"]')?.textContent).toContain("Task 7");
  } finally {
    unmount();
  }
});

async function openEntry() {
  vi.useFakeTimers({ toFake: ["Date"], now: new Date(2026, 5, 10, 9) });
  const entry: CalendarEntry = {
    id: "rec:1",
    source: "collection",
    title: "Workshop",
    startsAt: new Date(2026, 5, 10, 10).toISOString(),
    endsAt: new Date(2026, 5, 10, 11).toISOString(),
    allDay: false,
    status: "planned",
    notes: "Agenda",
    editable: true,
    collectionId: null,
    recordId: "1",
    routineId: null,
    botId: null,
    meetingSessionId: null,
  };
  api.calendar.range.mockResolvedValue([
    entry,
    { ...entry, id: "rec:2", recordId: "2", title: "Lunch" },
  ]);
  const client = new QueryClient();
  const unmount = await mount(client);
  await click("Workshop");
  return { unmount, entry, client };
}

it("discards cancelled changes before editing the same entry again", async () => {
  const { unmount } = await openEntry();
  try {
    await click("Edit");
    await fill("cal-edit-title", "Discard");
    await act(async () => input("cal-edit-allday").click());
    await click("Cancel");
    await click("Edit");
    expect(input("cal-edit-title").value).toBe("Workshop");
    expect(input("cal-edit-end").value).toBe("2026-06-10T11:00");
  } finally {
    unmount();
  }
});

it("opens the latest version after a range refresh while reading details", async () => {
  const { unmount, entry, client } = await openEntry();
  try {
    api.calendar.range.mockResolvedValue([{ ...entry, title: "Revised", notes: "Updated" }]);
    await act(async () => client.refetchQueries());
    await vi.waitFor(() => expect(buttons("Revised")).toHaveLength(1));
    await click("Edit");
    expect(input("cal-edit-title").value).toBe("Revised");
    expect(input("cal-edit-notes").value).toBe("Updated");
  } finally {
    unmount();
  }
});

it("keeps local changes during refresh and reads refreshed data after Cancel", async () => {
  const { unmount, entry, client } = await openEntry();
  try {
    await click("Edit");
    await fill("cal-edit-title", "Draft");
    api.calendar.range.mockResolvedValue([{ ...entry, title: "Remote" }]);
    await act(async () => client.refetchQueries());
    await vi.waitFor(() => expect(buttons("Remote")).toHaveLength(1));
    expect(input("cal-edit-title").value).toBe("Draft");
    await click("Cancel");
    await click("Edit");
    expect(input("cal-edit-title").value).toBe("Remote");
  } finally {
    unmount();
  }
});

it("saves only the title over an entry that changed elsewhere while editing", async () => {
  const { unmount, entry, client } = await openEntry();
  api.calendar.updateEntry.mockReset().mockResolvedValue({});
  try {
    await click("Edit");
    api.calendar.range.mockResolvedValue([{ ...entry, status: "done", notes: "Moved" }]);
    await act(async () => client.refetchQueries());
    await act(flush);
    await fill("cal-edit-title", "Revised");
    await click("Save");
    expect(api.calendar.updateEntry).toHaveBeenCalledWith({ recordId: "1", title: "Revised" });
  } finally {
    unmount();
  }
});

it("keeps a pending edit recoverable through a close attempt and failed save", async () => {
  const { unmount } = await openEntry();
  const update = deferred<void>();
  api.calendar.updateEntry.mockReset().mockReturnValueOnce(update.promise).mockResolvedValue({});
  try {
    await click("Edit");
    await fill("cal-edit-title", "Revised");
    await click("Save");
    await click("Close");
    await act(async () => update.reject(new Error("Offline")));
    expect(input("cal-edit-title")?.value).toBe("Revised");
    await click("Save");
    expect(api.calendar.updateEntry).toHaveBeenCalledTimes(2);
    expect(input("cal-edit-title")).toBeNull();
  } finally {
    unmount();
  }
});

it("keeps a pending creation recoverable after dismissal and failure", async () => {
  api.calendar.range.mockResolvedValue([]);
  const create = deferred<void>();
  api.calendar.createEntry.mockReset().mockReturnValueOnce(create.promise).mockResolvedValue({});
  const unmount = await mount();
  try {
    await click("New");
    await fill("cal-new-title", "Workshop");
    await click("Save");
    await click("Close");
    await act(async () => create.reject(new Error("Offline")));
    expect(input("cal-new-title")?.value).toBe("Workshop");
    await click("Save");
    expect(api.calendar.createEntry).toHaveBeenCalledTimes(2);
    await vi.waitFor(() => expect(input("cal-new-title")).toBeNull());
  } finally {
    unmount();
  }
});

it("prevents an update while deletion is pending and allows retry after failure", async () => {
  const { unmount } = await openEntry();
  const removal = deferred<void>();
  api.calendar.deleteEntry.mockReturnValueOnce(removal.promise).mockResolvedValue({});
  try {
    await click("Edit");
    await click("Delete");
    const confirm = () =>
      document.querySelector<HTMLButtonElement>('[data-slot="alert-dialog-action"]')!;
    await act(async () => confirm().click());
    const cancel = document.querySelector<HTMLButtonElement>('[data-slot="alert-dialog-cancel"]')!;
    await act(async () => cancel.click());
    expect(confirm()).toBeTruthy();
    await act(async () => removal.reject(new Error("Offline")));
    await act(async () => confirm().click());
    expect(input("cal-edit-title")).toBeNull();
  } finally {
    unmount();
  }
});

describe("when an entry starts and ends", () => {
  /** The details line and the agenda rows of one entry, as read on screen. */
  async function readEntry(startsAt: Date, endsAt: Date, allDay = false) {
    vi.useFakeTimers({ toFake: ["Date"], now: startsAt });
    api.calendar.range.mockResolvedValue([
      {
        id: "rec:1",
        source: "collection",
        title: "Offsite",
        startsAt: startsAt.toISOString(),
        endsAt: endsAt.toISOString(),
        allDay,
        status: null,
        notes: null,
        editable: false,
        collectionId: null,
        recordId: "1",
        routineId: null,
        botId: null,
        meetingSessionId: null,
      } satisfies CalendarEntry,
    ]);
    const unmount = await mount();
    const visible = (root: Element) =>
      [...root.querySelectorAll("*")]
        .filter((node) => !node.childElementCount && node.textContent)
        .map((node) => node.textContent!.replace(/\s/g, " "));
    try {
      await click("Agenda");
      const rows = () => [...document.querySelectorAll<HTMLButtonElement>("section button")];
      await vi.waitFor(async () => {
        await act(flush);
        expect(rows()).not.toHaveLength(0);
      });
      const agenda = rows().map(visible);
      await act(async () => rows()[0]!.click());
      return { agenda, details: visible(document.querySelector('[role="dialog"]')!) };
    } finally {
      unmount();
    }
  }

  it("names both days of a timed entry that covers several", async () => {
    const span = "Dec 15, 9:00 AM - Dec 17, 5:00 PM";
    expect(await readEntry(new Date(2026, 11, 15, 9), new Date(2026, 11, 17, 17))).toEqual({
      agenda: [
        ["Offsite", "Entry", span],
        ["Offsite", "Entry", span],
        ["Offsite", "Entry", span],
      ],
      details: ["Offsite", "Tue, Dec 15, 2026, 9:00 AM - Thu, Dec 17, 2026, 5:00 PM", "Close"],
    });
  });

  it("names the last day an all-day entry covers, not the midnight after it", async () => {
    expect(await readEntry(new Date(2026, 11, 21), new Date(2026, 11, 24), true)).toEqual({
      agenda: Array(3).fill(["Offsite", "Entry", "All day"]),
      details: ["Offsite", "Mon, Dec 21, 2026 - Wed, Dec 23, 2026", "All day", "Close"],
    });
  });

  it("names both days of an overnight entry", async () => {
    const span = "Dec 15, 10:00 PM - Dec 16, 2:00 AM";
    expect(await readEntry(new Date(2026, 11, 15, 22), new Date(2026, 11, 16, 2))).toEqual({
      agenda: [
        ["Offsite", "Entry", span],
        ["Offsite", "Entry", span],
      ],
      details: ["Offsite", "Tue, Dec 15, 2026, 10:00 PM - Wed, Dec 16, 2026, 2:00 AM", "Close"],
    });
  });

  it("keeps an entry that ends at midnight the same night on one day", async () => {
    const times = "8:00 PM - 12:00 AM";
    expect(await readEntry(new Date(2026, 11, 15, 20), new Date(2026, 11, 16))).toEqual({
      agenda: [["Offsite", "Entry", times]],
      details: ["Offsite", "Tue, Dec 15, 2026", times, "Close"],
    });
  });
});
