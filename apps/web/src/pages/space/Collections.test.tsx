// @vitest-environment ctrl-dom

import { i18n } from "@lingui/core";
import type { Collection } from "@rakazo/contracts";
import { deferred, flush } from "@rakazo/core/test-async";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { MemoryRouter, Route, Routes, useLocation, useNavigate } from "react-router-dom";
import { beforeEach, expect, it, onTestFinished, vi } from "vitest";

const api = vi.hoisted(() => ({
  notifications: { subscribe: vi.fn() },
  bots: { list: vi.fn() },
  pins: { pin: vi.fn(), unpin: vi.fn() },
  collections: {
    list: vi.fn(),
    create: vi.fn(),
    archive: vi.fn(),
    records: {
      list: vi.fn(),
      save: vi.fn(),
      archive: vi.fn(),
      relations: vi.fn(),
      activities: vi.fn(),
    },
  },
}));

vi.mock("../../lib/query/rpc", () => ({
  rpc: api,
  rpcForSpace: () => api,
  createSpaceRpc: () => api,
  selectedSpaceId: () => null,
}));
vi.mock("../../components/WindowChrome", () => ({ WindowChrome: () => null }));

import { CollectionsPage } from "./Collections";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
i18n.loadAndActivate({ locale: "en", messages: {} });

const collection: Collection = {
  id: "col-1",
  spaceId: "space-1",
  name: "Deals",
  icon: null,
  iconColor: null,
  createdByBotId: null,
  createdByUserId: "user-1",
  memberUserId: null,
  kind: null,
  fields: [
    { id: "title", name: "Title", type: "text" as const, primary: true, required: true },
    {
      id: "status",
      name: "Status",
      type: "select" as const,
      options: [{ id: "open", label: "Open" }],
    },
  ],
  views: [{ id: "board", name: "Board", type: "board" as const, groupByFieldId: "status" }],
  archivedAt: null,
  createdAt: "2026-01-01T00:00:00.000Z",
  updatedAt: "2026-01-01T00:00:00.000Z",
  recordCount: 1,
  pinned: false,
};

const secondCollection = {
  ...collection,
  id: "col-2",
  name: "Contacts",
};

const calendarCollection = {
  ...collection,
  id: "col-cal",
  name: "Calendar",
  kind: "calendar",
};

const record = {
  id: "rec-1",
  collectionId: "col-1",
  spaceId: "space-1",
  values: { title: "Follow up with Acme", status: "open" },
  startsAt: null,
  endsAt: null,
  allDay: false,
  keys: [],
  createdByBotId: null,
  createdByUserId: "user-1",
  archivedAt: null,
  createdAt: "2026-01-01T00:00:00.000Z",
  updatedAt: "2026-01-01T00:00:00.000Z",
};

function mount(initialEntry = "/app/collections/col-1") {
  const container = document.createElement("div");
  document.body.appendChild(container);
  const queryClient = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  });
  let currentPath = initialEntry;
  let back = () => {};
  let goTo: (to: string) => void = () => {};
  function RouterProbe() {
    const location = useLocation();
    const navigate = useNavigate();
    currentPath = location.pathname;
    back = () => void navigate(-1);
    goTo = (to) => navigate(to);
    return null;
  }
  const root = createRoot(container);
  act(() => {
    root.render(
      <QueryClientProvider client={queryClient}>
        <MemoryRouter initialEntries={[initialEntry]}>
          <RouterProbe />
          <Routes>
            <Route path="/app/collections" element={<CollectionsPage />} />
            <Route path="/app/collections/:collectionId" element={<CollectionsPage />} />
          </Routes>
        </MemoryRouter>
      </QueryClientProvider>,
    );
  });
  const unmount = () => {
    act(() => root.unmount());
    container.remove();
  };
  // A test that fails early must not leave its page behind for the next test to find.
  onTestFinished(unmount);
  return {
    container,
    back: () => act(back),
    pathname: () => currentPath,
    navigate: (to: string) => act(() => goTo(to)),
    unmount,
  };
}

async function openListMenu(container: HTMLElement) {
  let trigger: HTMLButtonElement | null = null;
  await act(async () => {
    await vi.waitFor(() => {
      trigger = container.querySelector(
        'button[aria-label="List options"]',
      ) as HTMLButtonElement | null;
      expect(trigger).toBeTruthy();
    });
  });
  act(() => trigger!.click());
}

async function waitForElement<T extends Element>(find: () => T | null | undefined): Promise<T> {
  return act(() =>
    vi.waitFor(() => {
      const element = find();
      expect(element).toBeTruthy();
      return element!;
    }),
  );
}

beforeEach(() => {
  vi.clearAllMocks();
  window.localStorage.clear();
  api.notifications.subscribe.mockReturnValue(
    (async function* () {
      await new Promise(() => {});
    })(),
  );
  api.bots.list.mockResolvedValue([]);
  api.collections.list.mockResolvedValue([collection]);
  api.collections.records.list.mockResolvedValue([record]);
  api.collections.records.relations.mockResolvedValue([]);
  api.collections.records.activities.mockResolvedValue([]);
  api.collections.archive.mockResolvedValue({
    ...collection,
    archivedAt: "2026-01-02T00:00:00.000Z",
  });
  api.collections.records.archive.mockResolvedValue({
    ...record,
    archivedAt: "2026-01-02T00:00:00.000Z",
  });
});

it("opens the first list directly on /app/collections and switches via the header menu", async () => {
  api.collections.list.mockResolvedValue([collection, secondCollection]);
  const view = mount("/app/collections");
  await act(async () => {
    await vi.waitFor(() => {
      expect(view.container.textContent).toContain("Follow up with Acme");
    });
  });

  const switcher = view.container.querySelector(
    'h2 button[aria-label="List: Deals"]',
  ) as HTMLButtonElement | null;
  expect(switcher?.textContent).toContain("Deals");

  act(() => switcher!.click());

  const contactsItem = Array.from(document.body.querySelectorAll('[role="menuitemradio"]')).find(
    (el) => el.textContent?.includes("Contacts"),
  ) as HTMLElement | undefined;
  expect(contactsItem).toBeTruthy();

  await act(async () => {
    contactsItem!.click();
    await flush();
  });

  expect(view.pathname()).toBe("/app/collections/col-2");

  // Navigating back to /app/collections with the same cached list keeps the newly selected list.
  view.navigate("/app/collections");
  await act(async () => {
    await vi.waitFor(() => {
      const afterBackSwitcher = view.container.querySelector(
        'h2 button[aria-label="List: Contacts"]',
      );
      expect(afterBackSwitcher?.textContent).toContain("Contacts");
    });
  });
  view.unmount();

  const revisited = mount("/app/collections");
  await act(async () => {
    await vi.waitFor(() => {
      const revisitedSwitcher = revisited.container.querySelector(
        'h2 button[aria-label="List: Contacts"]',
      );
      expect(revisitedSwitcher?.textContent).toContain("Contacts");
    });
  });
  revisited.unmount();
});

it("deletes a list after confirmation and redirects to the lists index", async () => {
  const view = mount();
  await act(flush);

  await openListMenu(view.container);
  const deleteItem = Array.from(document.body.querySelectorAll('[role="menuitem"]')).find((el) =>
    el.textContent?.includes("Delete list"),
  ) as HTMLElement | undefined;
  expect(deleteItem).toBeTruthy();

  act(() => deleteItem!.click());

  const dialog = document.body.querySelector('[role="alertdialog"]');
  expect(dialog?.textContent).toContain("Delete list?");

  api.collections.list.mockResolvedValue([]);
  const confirm = Array.from(dialog!.querySelectorAll("button")).find(
    (el) => el.textContent?.trim() === "Delete",
  );
  await act(async () => {
    confirm!.click();
    await flush();
  });

  expect(api.collections.archive).toHaveBeenCalledWith({
    collectionId: "col-1",
    archived: true,
  });
  expect(view.pathname()).toBe("/app/collections");
  await act(() => vi.waitFor(() => expect(view.container.textContent).toContain("No lists yet")));
  view.unmount();
});

it("does not redirect away when the user switches lists while a delete is in flight", async () => {
  api.collections.list.mockResolvedValue([collection, secondCollection]);
  const pendingArchive = deferred<typeof collection>();
  api.collections.archive.mockReturnValue(pendingArchive.promise);

  const view = mount("/app/collections/col-1");
  await act(flush);

  await openListMenu(view.container);
  const deleteItem = Array.from(document.body.querySelectorAll('[role="menuitem"]')).find((el) =>
    el.textContent?.includes("Delete list"),
  ) as HTMLElement | undefined;
  act(() => deleteItem!.click());

  const dialog = document.body.querySelector('[role="alertdialog"]');
  const confirm = Array.from(dialog!.querySelectorAll("button")).find(
    (el) => el.textContent?.trim() === "Delete",
  );
  act(() => confirm!.click());

  view.navigate("/app/collections/col-2");
  api.collections.list.mockResolvedValue([secondCollection]);
  await act(async () => {
    pendingArchive.resolve({ ...collection, archivedAt: "2026-01-02T00:00:00.000Z" });
    await flush();
  });

  expect(view.pathname()).toBe("/app/collections/col-2");
  view.unmount();
});

it("omits Delete list from the menu for the system Calendar collection", async () => {
  api.collections.list.mockResolvedValue([calendarCollection]);
  const view = mount("/app/collections/col-cal");
  await act(flush);
  await act(flush);

  await openListMenu(view.container);
  const menuItems = Array.from(document.body.querySelectorAll('[role="menuitem"]')).map(
    (el) => el.textContent?.trim() ?? "",
  );
  expect(menuItems).toContain("Pin to sidebar");
  expect(menuItems.some((label) => label.includes("Delete list"))).toBe(false);
  view.unmount();
});

it("closes the linked record when Back returns to the plain list URL", async () => {
  const view = mount();
  try {
    await waitForElement(() =>
      view.container.querySelector("[data-testid='collection-board-card-rec-1']"),
    );
    view.navigate("/app/collections/col-1?record=rec-1");
    await waitForElement(() => document.querySelector("[role=dialog]"));
    view.back();
    await act(async () => {
      await vi.waitFor(() => expect(document.querySelector("[role=dialog]")).toBeNull());
    });
  } finally {
    view.unmount();
  }
});

it("deletes a record from the record detail sheet after confirmation", async () => {
  const view = mount();
  const card = await waitForElement(() =>
    Array.from(view.container.querySelectorAll("button")).find((el) =>
      el.textContent?.includes("Follow up with Acme"),
    ),
  );

  await act(async () => {
    card.click();
    await flush();
  });

  const deleteButton = document.body.querySelector(
    'button[aria-label="Delete record"]',
  ) as HTMLButtonElement | null;
  expect(deleteButton).toBeTruthy();

  act(() => deleteButton!.click());

  const dialog = document.body.querySelector('[role="alertdialog"]');
  expect(dialog?.textContent).toContain("Delete record?");

  api.collections.records.list.mockResolvedValue([]);
  const confirm = Array.from(dialog!.querySelectorAll("button")).find(
    (el) => el.textContent?.trim() === "Delete",
  );
  await act(async () => {
    confirm!.click();
    await flush();
  });

  expect(api.collections.records.archive).toHaveBeenCalledWith({
    collectionId: "col-1",
    recordId: "rec-1",
    archived: true,
  });
  expect(document.body.querySelector('[data-slot="sheet-content"]')).toBeNull();
  view.unmount();
});

it("keeps commas and spaces while a list without set options is typed", async () => {
  const tagged = {
    ...collection,
    fields: [...collection.fields, { id: "tags", name: "Tags", type: "multi_select" as const }],
  };
  api.collections.list.mockResolvedValue([tagged]);
  const saving = deferred<typeof record>();
  api.collections.records.save.mockReturnValue(saving.promise);
  const view = mount();
  const card = await waitForElement(() =>
    Array.from(view.container.querySelectorAll("button")).find((el) =>
      el.textContent?.includes("Follow up with Acme"),
    ),
  );
  await act(async () => {
    card.click();
    await flush();
  });
  const edit = await waitForElement(() =>
    Array.from(document.body.querySelectorAll("button")).find(
      (el) => el.textContent?.trim() === "Edit",
    ),
  );
  act(() => edit.click());

  const input = await waitForElement(() =>
    document.body.querySelector<HTMLInputElement>("#rec-field-tags"),
  );
  const setValue = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!;
  for (const key of "Key account, EU") {
    act(() => {
      setValue.call(input, input.value + key);
      input.dispatchEvent(new Event("input", { bubbles: true }));
    });
  }
  expect(input.value).toBe("Key account, EU");

  await act(async () => {
    input.form!.requestSubmit();
    await flush();
  });
  expect(api.collections.records.save).toHaveBeenCalledWith(
    expect.objectContaining({ values: { tags: ["Key account", "EU"] } }),
  );
  expect(input.matches(":disabled")).toBe(true);
  await act(async () => {
    saving.resolve(record);
    await flush();
  });
  view.unmount();
});

it("keeps a decimal as typed in a number field and saves it", async () => {
  api.collections.list.mockResolvedValue([
    {
      ...collection,
      fields: [...collection.fields, { id: "amount", name: "Amount", type: "number" as const }],
    },
  ]);
  api.collections.records.save.mockResolvedValue(record);
  const view = mount();
  const card = await waitForElement(() =>
    Array.from(view.container.querySelectorAll("button")).find((el) =>
      el.textContent?.includes("Follow up with Acme"),
    ),
  );
  act(() => card.click());
  const edit = await waitForElement(() =>
    Array.from(document.body.querySelectorAll("button")).find(
      (el) => el.textContent?.trim() === "Edit",
    ),
  );
  act(() => edit.click());

  const input = await waitForElement(() =>
    document.body.querySelector<HTMLInputElement>("#rec-field-amount"),
  );
  const setValue = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!;
  const type = (value: string) =>
    act(() => {
      setValue.call(input, value);
      input.dispatchEvent(new Event("input", { bubbles: true }));
    });
  // A test DOM drops a trailing dot, so typing starts at "1.0".
  type("1.0");
  type(`${input.value}5`);
  expect(input.value).toBe("1.05");

  await act(async () => {
    input.form!.requestSubmit();
    await flush();
  });
  expect(api.collections.records.save).toHaveBeenCalledWith(
    expect.objectContaining({ values: { amount: "1.05" } }),
  );
  view.unmount();
});

it("starts a new record empty after another list's record was cancelled", async () => {
  api.collections.list.mockResolvedValue([
    {
      ...collection,
      fields: [...collection.fields, { id: "amount", name: "Amount", type: "text" }],
    },
    secondCollection,
  ]);
  const saving = deferred<typeof record>();
  api.collections.records.save.mockReturnValue(saving.promise);
  const view = mount();
  const press = async (label: string) => {
    const button = await waitForElement(() =>
      Array.from(document.body.querySelectorAll("button")).find(
        (el) => el.textContent?.trim() === label,
      ),
    );
    await act(async () => {
      button.click();
      await flush();
    });
  };
  const field = (id: string) =>
    waitForElement(() => document.body.querySelector<HTMLInputElement>(`#rec-field-${id}`));
  const type = async (id: string, value: string) => {
    const input = await field(id);
    act(() => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(input, value);
      input.dispatchEvent(new Event("input", { bubbles: true }));
    });
  };

  await press("New record");
  await type("title", "Acme");
  await type("amount", "500");
  await press("Cancel");
  view.navigate("/app/collections/col-2");
  await act(flush);
  await press("New record");
  expect((await field("title")).value).toBe("");

  await type("title", "Jane");
  await press("Save");
  expect((await field("title")).matches(":disabled")).toBe(true);
  await act(async () => saving.resolve(record));
  expect(api.collections.records.save).toHaveBeenCalledWith({
    collectionId: "col-2",
    values: { title: "Jane" },
  });
  view.unmount();
});

it("shows a date saved with a time in the record edit form as the viewer's day", async () => {
  vi.stubEnv("TZ", "Asia/Tokyo");
  api.collections.list.mockResolvedValue([
    {
      ...collection,
      fields: [...collection.fields, { id: "due", name: "Due", type: "date" as const }],
    },
  ]);
  api.collections.records.list.mockResolvedValue([
    { ...record, values: { ...record.values, due: "2026-12-01T20:00:00.000Z" } },
  ]);
  const view = mount();
  const card = await waitForElement(() =>
    Array.from(view.container.querySelectorAll("button")).find((el) =>
      el.textContent?.includes("Follow up with Acme"),
    ),
  );
  act(() => card.click());
  const edit = await waitForElement(() =>
    Array.from(document.body.querySelectorAll("button")).find(
      (el) => el.textContent?.trim() === "Edit",
    ),
  );
  act(() => edit.click());

  const due = await waitForElement(() =>
    document.body.querySelector<HTMLInputElement>("#rec-field-due"),
  );
  expect(due.value).toBe("2026-12-02");
  view.unmount();
  vi.unstubAllEnvs();
});

it("shows an all-day record's days instead of a time", async () => {
  api.collections.records.list.mockResolvedValue([
    {
      ...record,
      startsAt: new Date(2026, 11, 24).toISOString(),
      // All-day ends are exclusive: midnight after the last day.
      endsAt: new Date(2026, 11, 27).toISOString(),
      allDay: true,
    },
  ]);
  const view = mount();
  const card = await waitForElement(() =>
    view.container.querySelector<HTMLButtonElement>("[data-testid='collection-board-card-rec-1']"),
  );
  act(() => card.click());

  const sheet = await waitForElement(() => document.querySelector("[role=dialog]"));
  expect(sheet.textContent).toContain("Thu, Dec 24, 2026 - Sat, Dec 26, 2026");
  expect(sheet.textContent).toContain("All day");
  expect(sheet.textContent).not.toContain("12:00");
});

it("shows an open record's dates in the app's language", async () => {
  const locale = i18n.locale;
  onTestFinished(() => i18n.activate(locale));
  i18n.loadAndActivate({ locale: "de", messages: {} });
  api.collections.list.mockResolvedValue([
    {
      ...collection,
      fields: [...collection.fields, { id: "due", name: "Due", type: "date" as const }],
    },
  ]);
  api.collections.records.list.mockResolvedValue([
    {
      ...record,
      values: { ...record.values, due: "2026-12-26" },
      startsAt: new Date(2026, 1, 3).toISOString(),
      endsAt: new Date(2026, 1, 6).toISOString(),
      allDay: true,
    },
  ]);
  api.collections.records.activities.mockResolvedValue([
    { id: "activity-1", kind: "created", occurredAt: new Date(2026, 3, 9, 12).toISOString() },
  ]);
  const view = mount();
  const card = await waitForElement(() =>
    Array.from(view.container.querySelectorAll("button")).find((el) =>
      el.textContent?.includes("Follow up with Acme"),
    ),
  );
  act(() => card.click());
  const sheet = await waitForElement(() =>
    Array.from(document.body.querySelectorAll('[data-slot="sheet-content"]')).find((el) =>
      el.textContent?.includes("created"),
    ),
  );
  expect(sheet.textContent).toContain("26. Dez. 2026");
  expect(sheet.textContent).toContain("Di., 3. Feb. 2026 - Do., 5. Feb. 2026");
  expect(sheet.textContent).toContain("9.4.2026");
});

it("holds the list name while creation is pending", async () => {
  api.collections.list.mockResolvedValue([]);
  const creating = deferred<typeof collection>();
  api.collections.create.mockReturnValue(creating.promise);
  const view = mount();
  try {
    const add = await waitForElement(() =>
      Array.from(view.container.querySelectorAll("button")).find(
        (button) => button.textContent?.trim() === "New list",
      ),
    );
    act(() => add.click());
    const name = await waitForElement(() =>
      document.querySelector<HTMLInputElement>("#col-new-name"),
    );
    act(() => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(
        name,
        "Deals",
      );
      name.dispatchEvent(new Event("input", { bubbles: true }));
    });
    await act(async () => {
      name.form!.requestSubmit();
      await flush();
    });
    expect(name.matches(":disabled")).toBe(true);
    await act(async () => creating.resolve(collection));
  } finally {
    view.unmount();
  }
});

it("opens a linked record outside the current list search", async () => {
  const other = { ...record, id: "rec-2", values: { title: "Other", status: "open" } };
  api.collections.list.mockResolvedValue([
    {
      ...collection,
      fields: [...collection.fields, { id: "related", name: "Related", type: "relation" }],
    },
  ]);
  api.collections.records.list.mockImplementation(async ({ query }) =>
    query ? [record] : [record, other],
  );
  api.collections.records.relations.mockResolvedValue([
    {
      direction: "outgoing",
      fieldId: "related",
      collectionId: collection.id,
      collectionName: collection.name,
      recordId: other.id,
      title: other.values.title,
    },
  ]);
  const view = mount();
  try {
    const search = await waitForElement(() =>
      view.container.querySelector<HTMLInputElement>('input[placeholder="Search records"]'),
    );
    act(() => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(
        search,
        "Acme",
      );
      search.dispatchEvent(new Event("input", { bubbles: true }));
    });
    await act(async () => {
      await vi.waitFor(() =>
        expect(api.collections.records.list.mock.lastCall?.[0].query).toBe("Acme"),
      );
    });
    const card = await waitForElement(() =>
      view.container.querySelector<HTMLButtonElement>(
        "[data-testid='collection-board-card-rec-1']",
      ),
    );
    act(() => card.click());
    const link = await waitForElement(() =>
      Array.from(document.querySelectorAll("button")).find((el) => el.textContent === "OtherDeals"),
    );
    act(() => link.click());
    await waitForElement(() =>
      Array.from(document.querySelectorAll("dd")).find((el) => el.textContent === "Other"),
    );
  } finally {
    view.unmount();
  }
});

it("keeps an opened record on screen when the search it was opened during leaves it out", async () => {
  const found = deferred<(typeof record)[]>();
  api.collections.records.list.mockImplementation(({ query }) =>
    query ? found.promise : Promise.resolve([record]),
  );
  const view = mount();
  const search = await waitForElement(() =>
    view.container.querySelector<HTMLInputElement>('input[placeholder="Search records"]'),
  );
  const card = () =>
    view.container.querySelector<HTMLButtonElement>("[data-testid='collection-board-card-rec-1']");
  await waitForElement(card);
  act(() => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(search, "Zed");
    search.dispatchEvent(new Event("input", { bubbles: true }));
  });
  await act(() =>
    vi.waitFor(() => expect(api.collections.records.list.mock.lastCall?.[0].query).toBe("Zed")),
  );
  act(() => card()!.click());
  const title = () =>
    Array.from(document.querySelectorAll("dd")).find(
      (el) => el.textContent === "Follow up with Acme",
    );
  await waitForElement(title);
  await act(async () => {
    found.resolve([]);
    await flush();
  });
  await act(() => vi.waitFor(() => expect(card()).toBeNull()));
  expect(title()).toBeTruthy();
});
