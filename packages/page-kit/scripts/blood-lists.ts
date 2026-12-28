// Runs only in the host document, in WebKit's isolated client world.

import type {
  PageCollectionRead,
  PageCollectionWrite,
  PageRecord,
  ReadPageCollectionInput,
  WritePageCollectionInput,
} from "@rakazo/contracts";
import { PAGE_COLLECTIONS_MAX } from "@rakazo/contracts";
import {
  collectionRecordTitle,
  createPageLists,
  formatFieldValue,
  PAGE_LISTS_CHANGED,
  parseRecordValues,
} from "@rakazo/core";

type PageAppCollectionReadBody = Omit<ReadPageCollectionInput, "pageId">;
type PageAppCollectionWriteBody = Omit<WritePageCollectionInput, "pageId">;

type Snapshot = Pick<PageCollectionRead, "fields" | "can" | "name"> & {
  records: Map<string, PageRecord>;
  deleted: Map<string, PageRecord>;
};
const sources = new Map<string, Snapshot>();
declare const window: Window & {
  webkit: { messageHandlers: { lists: { postMessage: (data: string) => Promise<string> } } };
  listsChanged?: () => void;
};

async function send<T>(
  input: PageAppCollectionReadBody | PageAppCollectionWriteBody,
  summary?: string,
) {
  const reply = await window.webkit.messageHandlers.lists.postMessage(
    JSON.stringify({ input, summary }),
  );
  return JSON.parse(reply) as T;
}

async function read(input: PageAppCollectionReadBody) {
  const result = await send<PageCollectionRead>(input);
  const prior = sources.get(input.sourceId);
  if (!prior && sources.size >= PAGE_COLLECTIONS_MAX) throw new Error("List unavailable");
  const records = input.cursor && prior ? prior.records : new Map<string, PageRecord>();
  for (const record of result.records) records.set(record.id, record);
  sources.set(input.sourceId, {
    fields: result.fields,
    name: result.name,
    can: result.can,
    records,
    deleted: prior?.deleted ?? new Map(),
  });
  return result;
}

// The frame can propose a change, never the confirmation text. Quote each value on one line.
function label(value: string) {
  if (/[\p{Cf}\p{Zl}\p{Zp}]/u.test(value)) throw new Error("Invalid label");
  return JSON.stringify(value);
}

function recordLabel(list: Snapshot, id: string, deleted = false) {
  const record = (deleted ? list.deleted : list.records).get(id);
  const title = record && collectionRecordTitle(list.fields, record, "");
  if (!title) throw new Error("Open the list to edit this record");
  return label(title);
}

async function write(request: PageAppCollectionWriteBody) {
  // Review exactly what can cross the JSON transport.
  const input = JSON.parse(JSON.stringify(request)) as PageAppCollectionWriteBody;
  const list = sources.get(input.sourceId);
  const { change } = input;
  const operation = change.kind === "restore" ? "delete" : change.kind;
  if (!list?.can.includes(operation)) throw new Error("Not allowed");
  const lines = ["List " + label(list.name)];
  if (change.kind !== "create") {
    lines.push("Record " + recordLabel(list, change.recordId, change.kind === "restore"));
  }
  if ("values" in change) {
    const { values, relations } = parseRecordValues(list.fields, change.values, {
      creating: change.kind === "create",
    });
    for (const id of new Set([...Object.keys(change.values), ...Object.keys(values)])) {
      const field = list.fields.find((f) => f.id === id);
      if (!field) throw new Error("Unknown field");
      const prefix = label(field.name) + " → ";
      if (field.type === "relation") {
        const linked = field.source && sources.get(field.source);
        const ids = relations[id];
        if (!linked || !ids) throw new Error("Open the linked list first");
        lines.push(prefix + (ids.map((key) => recordLabel(linked, key)).join(", ") || "Clear"));
      } else {
        if (!Object.hasOwn(values, id)) throw new Error("Unsupported change");
        const text = formatFieldValue(field, values[id], "Yes", "No");
        lines.push(prefix + (text ? label(text) : "Clear"));
      }
    }
  }
  const result = await send<PageCollectionWrite>(input, lines.join("\n"));
  if (change.kind === "delete") {
    const record = list.records.get(change.recordId);
    if (record) list.deleted.set(record.id, record);
    list.records.delete(change.recordId);
  } else if (result.record) {
    list.records.set(result.record.id, result.record);
    list.deleted.delete(result.record.id);
  }
  return result;
}

const lists = createPageLists({ read, write });
const frame = () => document.querySelector("iframe")?.contentWindow;
window.listsChanged = () => frame()?.postMessage(PAGE_LISTS_CHANGED, "*");
window.addEventListener("message", (event) => {
  const page = frame();
  if (!page || event.source !== page || event.origin !== "null") return;
  lists.receive(event.data, navigator.userActivation.hasBeenActive, (reply) =>
    page.postMessage(reply, "*"),
  );
});
