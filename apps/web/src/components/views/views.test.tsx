// @vitest-environment ctrl-dom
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
  vi.useRealTimers();
  host.remove();
});

describe("collection views", () => {
  it("keeps the first column aligned with its field when the primary changes", async () => {
    const count: CollectionField = { id: "count", name: "Count", type: "number" };
    const record = { ...records[0]!, startsAt: null, values: { title: "Sample", count: 0 } };
    const render = async (columns: CollectionField[]) => {
      await act(async () =>
        root.render(
          <I18nProvider i18n={i18n}>
            <CollectionTableView fields={columns} records={[record]} onSelectRecord={vi.fn()} />
          </I18nProvider>,
        ),
      );
      return Array.from(host.querySelectorAll("tbody td"), (cell) => cell.textContent);
    };
    const title: CollectionField = { id: "title", name: "Title", type: "text" };
    expect(await render([count, { ...title, primary: true }])).toEqual(["Sample", "0"]);
    expect(await render([count, title])).toEqual(["0", "Sample"]);
  });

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

  it("offers a focusable record action that follows the row across updates", async () => {
    const onSelect = vi.fn();
    const first = records[0]!;
    const other = { ...first, id: "rec-2", values: { title: "Other" } };
    const render = async (rows: CollectionRecord[]) =>
      act(async () =>
        root.render(
          <I18nProvider i18n={i18n}>
            <CollectionTableView fields={fields} records={rows} onSelectRecord={onSelect} />
          </I18nProvider>,
        ),
      );
    await render([first, other]);
    const action = host.querySelector("tbody button");
    expect(action).toBeInstanceOf(HTMLButtonElement);
    if (!(action instanceof HTMLButtonElement)) return;
    action.focus();
    const updated = { ...first, values: { title: "Revised" } };
    await render([other, updated]);
    expect(document.activeElement).toBe(action);
    expect(action.textContent).toBe("Revised");
    await act(async () => action.click());
    expect(onSelect).toHaveBeenCalledTimes(1);
    expect(onSelect).toHaveBeenCalledWith(updated);
  });

  it("plots a record on its date field when startsAt is unset", async () => {
    vi.useFakeTimers({ now: new Date(2026, 11, 15) });
    const dateFields: CollectionField[] = [
      { id: "title", name: "Title", type: "text", primary: true },
      { id: "due", name: "Due", type: "date" },
    ];
    const record: CollectionRecord = {
      ...records[0]!,
      startsAt: null,
      values: { title: "Ship calendar", due: "2026-12-26" },
    };
    await act(async () =>
      root.render(
        <I18nProvider i18n={i18n}>
          <CollectionCalendarView fields={dateFields} records={[record]} onSelectRecord={vi.fn()} />
        </I18nProvider>,
      ),
    );
    const cellOn = (day: string) =>
      Array.from(host.querySelectorAll("span")).find((span) => span.textContent === day)
        ?.parentElement?.parentElement;
    expect(cellOn("26")?.textContent).toContain("Ship calendar");
    expect(cellOn("25")?.textContent ?? "").not.toContain("Ship calendar");
  });

  it("names the calendar month and weekdays in the app's language", async () => {
    vi.useFakeTimers({ now: new Date(2024, 0, 15) });
    i18n.loadAndActivate({ locale: "es", messages: {} });
    await act(async () =>
      root.render(<CollectionCalendarView fields={fields} records={[]} onSelectRecord={vi.fn()} />),
    );
    expect(host.textContent).toContain("enero de 2024");
    expect(host.textContent).toContain(["dom", "lun", "mar", "mié", "jue", "vie", "sáb"].join(""));
  });

  it("links each column to its heading when option ids contain spaces", async () => {
    const status = { ...fields[1]!, options: [{ id: "in progress", label: "Working" }] };
    await act(async () =>
      root.render(<CollectionBoardView fields={[status]} records={[]} onSelectRecord={vi.fn()} />),
    );
    const ids = host.querySelector("section")!.getAttribute("aria-labelledby")!.split(/\s+/);
    expect(ids.map((id) => document.getElementById(id)?.textContent)).toEqual(["Working"]);
  });

  it("moves a record between columns on drag and drop", async () => {
    const onMove = vi.fn();
    const unassignedRecord: CollectionRecord = {
      ...records[0]!,
      id: "rec-2",
      values: { title: "Unassigned deal" },
    };

    await act(async () =>
      root.render(
        <I18nProvider i18n={i18n}>
          <CollectionBoardView
            fields={fields}
            records={[records[0]!, unassignedRecord]}
            groupByFieldId="status"
            onSelectRecord={vi.fn()}
            onMoveRecord={onMove}
          />
        </I18nProvider>,
      ),
    );

    const card = host.querySelector<HTMLButtonElement>(
      "[data-testid='collection-board-card-rec-1']",
    )!;
    const columns = Array.from(host.querySelectorAll("section"));
    const doneColumn = columns.find((col) => col.textContent?.includes("Done"))!;
    const unassignedColumn = columns.find((col) => col.textContent?.includes("Unassigned"))!;

    const store = new Map<string, string>();
    const dataTransfer = {
      effectAllowed: "none",
      dropEffect: "none",
      setData: (type: string, value: string) => store.set(type, value),
      getData: (type: string) => store.get(type) ?? "",
    };
    const makeDragEvent = (type: string) => {
      const event = new Event(type, { bubbles: true, cancelable: true });
      Object.defineProperty(event, "dataTransfer", { value: dataTransfer });
      return event;
    };

    await act(async () => {
      card.dispatchEvent(makeDragEvent("dragstart"));
    });
    await act(async () => {
      doneColumn.dispatchEvent(makeDragEvent("dragover"));
      doneColumn.dispatchEvent(makeDragEvent("drop"));
    });
    expect(onMove).toHaveBeenCalledWith("rec-1", "status", "done");

    await act(async () => {
      card.dispatchEvent(makeDragEvent("dragstart"));
    });
    await act(async () => {
      unassignedColumn.dispatchEvent(makeDragEvent("dragover"));
      unassignedColumn.dispatchEvent(makeDragEvent("drop"));
    });
    expect(onMove).toHaveBeenCalledWith("rec-1", "status", null);

    // Both fields group this card under the same option id.
    await act(async () => {
      card.dispatchEvent(makeDragEvent("dragstart"));
    });
    const stage = { ...fields[1]!, id: "stage", name: "Stage" };
    const updated = { ...records[0]!, values: { title: "Updated", status: "open", stage: "open" } };
    const onSelect = vi.fn();
    await act(async () =>
      root.render(
        <I18nProvider i18n={i18n}>
          <CollectionBoardView
            fields={[...fields, stage]}
            records={[updated, unassignedRecord]}
            groupByFieldId="stage"
            onSelectRecord={onSelect}
            onMoveRecord={onMove}
          />
        </I18nProvider>,
      ),
    );
    const target = host.querySelectorAll("section")[1]!;
    await act(async () => {
      target.dispatchEvent(makeDragEvent("dragover"));
      target.dispatchEvent(makeDragEvent("drop"));
    });
    expect(onMove).toHaveBeenCalledTimes(2);
    await act(async () => host.querySelector("button")!.click());
    expect(onSelect).toHaveBeenCalledWith(updated);
  });

  it("keeps a select option named __none__ distinct from unassigned records", async () => {
    const status = { ...fields[1]!, options: [{ id: "__none__", label: "Deferred" }] };
    const assigned = { ...records[0]!, values: { title: "Later", status: "__none__" } };
    const unset = { ...records[0]!, id: "rec-2", values: { title: "New" } };
    await act(async () =>
      root.render(
        <CollectionBoardView
          fields={[fields[0]!, status]}
          records={[assigned, unset]}
          onSelectRecord={vi.fn()}
        />,
      ),
    );
    expect(
      Array.from(host.querySelectorAll("section"), (section) =>
        Array.from(section.querySelectorAll("button"), (card) => card.textContent),
      ),
    ).toEqual([["Later"], ["New"]]);
  });
});
