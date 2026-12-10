// @vitest-environment jsdom
import { i18n } from "@lingui/core";
import { I18nProvider } from "@lingui/react";
import type { CollectionField, CollectionRecord } from "@rakazo/contracts";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { CollectionBoardView } from "./board-view";
import { CollectionCalendarView } from "./calendar-view";
import { CollectionListView } from "./list-view";
import { CollectionTableView } from "./table-view";

const fields: CollectionField[] = [
  { id: "title", name: "Title", type: "text", primary: true },
  {
    id: "status",
    name: "Status",
    type: "select",
    options: [
      { id: "open", label: "Open" },
      { id: "done", label: "Done" },
    ],
  },
];

const records: CollectionRecord[] = [
  {
    id: "rec-1",
    collectionId: "col-1",
    spaceId: "space-1",
    values: { title: "Prepare launch", status: "open" },
    startsAt: new Date().toISOString(),
    endsAt: null,
    allDay: false,
    keys: [],
    createdByBotId: null,
    createdByUserId: "user-1",
    archivedAt: null,
    createdAt: new Date().toISOString(),
    updatedAt: new Date().toISOString(),
  },
];

let host: HTMLDivElement;
let root: ReturnType<typeof createRoot>;

beforeEach(() => {
  i18n.load("en", {});
  i18n.activate("en");
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
});

afterEach(async () => {
  await act(async () => root.unmount());
  host.remove();
});

describe("collection views", () => {
  it("renders table, board, list, and calendar views and selects records", async () => {
    const onSelect = vi.fn();

    await act(async () =>
      root.render(
        <I18nProvider i18n={i18n}>
          <CollectionTableView fields={fields} records={records} onSelectRecord={onSelect} />
        </I18nProvider>,
      ),
    );
    expect(host.textContent).toContain("Prepare launch");
    expect(host.textContent).toContain("Open");

    await act(async () =>
      root.render(
        <I18nProvider i18n={i18n}>
          <CollectionBoardView
            fields={fields}
            records={records}
            groupByFieldId="status"
            onSelectRecord={onSelect}
          />
        </I18nProvider>,
      ),
    );
    expect(host.textContent).toContain("Prepare launch");
    expect(host.textContent).toContain("Open");
    expect(host.textContent).toContain("Done");

    await act(async () =>
      root.render(
        <I18nProvider i18n={i18n}>
          <CollectionListView fields={fields} records={records} onSelectRecord={onSelect} />
        </I18nProvider>,
      ),
    );
    expect(host.textContent).toContain("Prepare launch");
    const button = host.querySelector("button");
    await act(async () => button?.click());
    expect(onSelect).toHaveBeenCalledWith(records[0]);

    await act(async () =>
      root.render(
        <I18nProvider i18n={i18n}>
          <CollectionCalendarView fields={fields} records={records} onSelectRecord={onSelect} />
        </I18nProvider>,
      ),
    );
    expect(host.textContent).toContain("Prepare launch");
  });
});
