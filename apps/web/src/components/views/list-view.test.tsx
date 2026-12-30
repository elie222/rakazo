import type { CollectionRecord } from "@rakazo/contracts";
import { renderToStaticMarkup } from "react-dom/server";
import { expect, it } from "vitest";
import { CollectionListView } from "./list-view.js";

it("shows a fallback title once while preserving a separate field with the same value", () => {
  const record: CollectionRecord = {
    id: "a",
    collectionId: "collection",
    spaceId: "space",
    values: { name: "Sample" },
    startsAt: null,
    endsAt: null,
    allDay: false,
    keys: [],
    createdByBotId: null,
    createdByUserId: null,
    archivedAt: null,
    createdAt: "2026-01-01T00:00:00Z",
    updatedAt: "2026-01-01T00:00:00Z",
  };
  const render = (row: CollectionRecord) =>
    renderToStaticMarkup(
      <CollectionListView
        fields={[
          { id: "title", name: "Title", type: "text", primary: true },
          { id: "name", name: "Name", type: "text" },
        ]}
        records={[row]}
        onSelectRecord={() => {}}
      />,
    );
  expect(render(record).match(/Sample/g)).toHaveLength(1);
  expect(
    render({ ...record, values: { title: "Sample", name: "Sample" } }).match(/Sample/g),
  ).toHaveLength(2);
});
