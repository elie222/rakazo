import type { CollectionField, CollectionRecord } from "@rakazo/contracts";
import {
  collectionBoard,
  collectionRecordTitleSource,
  formatFieldValue,
} from "@rakazo/core/record-format";
import { wallClock, zonedDateTime } from "@rakazo/core/routine-presets";
import type { Sources } from "../../app.contract.d.ts";
import { Refusal, reply, rpc } from "../api/client.ts";

function valuesFor(fields: CollectionField[], record?: CollectionRecord) {
  return fields.map(({ id, type }) => {
    const value = record?.values[id];
    const selected = Array.isArray(value) ? value.map(String) : [];
    let text = Array.isArray(value) ? selected.join(", ") : String(value ?? "");
    if (type === "date" && text) {
      const zone = Intl.DateTimeFormat().resolvedOptions().timeZone;
      const date = zonedDateTime(text, zone);
      text = date ? wallClock(date, zone).slice(0, 10) : "";
    }
    return { id, text, selected, changed: false };
  });
}

export const listSources: Pick<
  Sources,
  "recordContext" | "listRecords" | "saveListRecord" | "archiveListRecord"
> = {
  recordContext: async ([space, collectionId, recordId], store) => {
    if (!recordId) return { links: [], activities: [] };
    const input = { collectionId, recordId };
    const [links, activities] = await Promise.all([
      rpc(store, "collections/records/relations", input, { space }),
      rpc(store, "collections/records/activities", input, { space }),
    ]);
    return {
      links: links.map((link) => ({
        key: `${link.direction}:${link.fieldId}:${link.recordId}`,
        collection: link.collectionId,
        record: link.recordId,
        title: link.title,
        list: link.collectionName,
      })),
      activities: activities.slice(0, 10).map(({ id, kind, occurredAt }) => ({
        id,
        kind,
        date: new Date(occurredAt).toLocaleDateString(),
      })),
    };
  },
  listRecords: async ([space, collectionId, recordId, query], store) => {
    const [list, records] = await Promise.all([
      rpc(store, "collections/get", { collectionId }, { space }),
      rpc(
        store,
        "collections/records/list",
        recordId
          ? { collectionId, recordId, limit: 500 }
          : { collectionId, query: query.trim() || undefined },
        { space },
      ),
    ]);
    const fields = list.fields.filter((field) => field.type !== "relation");
    const { groupField, summaryField, options, columnKeyOf } = collectionBoard(
      fields,
      list.views?.find((view) => view.type === "board")?.groupByFieldId,
    );
    const active = records.filter(
      (record) => !record.archivedAt && (!recordId || record.id === recordId),
    );
    const columns = new Map<
      string,
      { id: string; label: string; cards: { id: string; title: string; summary: string }[] }
    >();
    for (const { id, label } of options) columns.set(id, { id, label, cards: [] });
    const items = active.map((record) => {
      const source = collectionRecordTitleSource(fields, record);
      const title = source?.title ?? "Untitled";
      if (groupField) {
        const id = columnKeyOf(record);
        let column = columns.get(id);
        if (!column) {
          column = { id, label: "Unassigned", cards: [] };
          columns.set(id, column);
        }
        const summary =
          summaryField && summaryField.id !== source?.fieldId
            ? formatFieldValue(summaryField, record.values[summaryField.id], "Yes", "No")
            : "";
        column.cards.push({ id: record.id, title, summary });
      }
      return {
        id: record.id,
        title,
        body: fields
          .flatMap((field) => {
            if (field.id === source?.fieldId) return [];
            const value = formatFieldValue(field, record.values[field.id], "Yes", "No");
            return value ? [`${field.name}: ${value}`] : [];
          })
          .join("\n"),
        values: valuesFor(fields, record),
      };
    });
    return {
      group: groupField?.id ?? "",
      columns: Array.from(columns.values()).filter((lane) => !query || lane.cards.length > 0),
      items,
      title: list.name ?? "",
      version: list.updatedAt ?? "",
      canAdd: list.fields.length < 60,
      writable: !list.archivedAt && list.kind !== "calendar",
      blank: valuesFor(fields),
      fields: fields.map((field) => ({
        id: field.id,
        label: field.name,
        kind: field.type,
        required: field.required === true,
        options: (field.options ?? []).map(({ id, label }) => ({ key: id, label })),
      })),
    };
  },
  saveListRecord: ([space, collectionId, recordId, fields, draft], store) =>
    reply(async () => {
      // Send only fields the user edited. Unrelated data and relations remain server-owned.
      const values = Object.fromEntries(
        draft
          .filter((v) => v.changed)
          .map(({ id, text, selected }) => {
            const field = fields.find((f) => f.id === id);
            if (!field) throw new Refusal("This list changed. Reopen the record.");
            if (field.kind === "boolean") return [id, text === "true"];
            if (field.kind === "number" && text.trim()) {
              const value = Number(text);
              if (!Number.isFinite(value)) throw new Refusal(`Enter a number for ${field.label}.`);
              return [id, value];
            }
            if (field.kind === "multi_select")
              return [
                id,
                field.options.length
                  ? selected
                  : text
                      .split(",")
                      .map((item) => item.trim())
                      .filter(Boolean),
              ];
            return [id, text === "" ? null : text];
          }),
      );
      await rpc(
        store,
        "collections/records/save",
        {
          collectionId,
          ...(recordId ? { recordId } : {}),
          values,
        },
        { space },
      );
    }),
  archiveListRecord: ([space, collectionId, recordId], store) =>
    reply(async () => {
      await rpc(
        store,
        "collections/records/archive",
        { collectionId, recordId, archived: true },
        { space },
      );
    }),
};
