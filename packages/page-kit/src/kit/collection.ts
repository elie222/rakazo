import type {
  PageCollectionChange,
  PageCollectionField,
  PageCollectionOperation,
  PageCollectionRead,
  PageCollectionWrite,
  PageRecord,
} from "@rakazo/contracts";
import { PAGE_COLLECTION_RECORDS_MAX } from "@rakazo/contracts";
import { createListeners } from "@rakazo/core";
import { localDayOfIso } from "@rakazo/core/time";
import { useCallback, useSyncExternalStore } from "react";
import { hostMessage } from "./host-messages.js";
import type { Words } from "./labels.js";
import { useWords } from "./labels.js";

const LIST_MESSAGE = "rakazo-page:list";
const ANSWER_MESSAGE = "rakazo-page:list-answer";
const CHANGED_MESSAGE = "rakazo-page:lists-changed";

type Values = Record<string, unknown>;
type Status = "loading" | "ready" | "error" | "unavailable";
type State = {
  name: string;
  fields: PageCollectionField[];
  records: PageRecord[];
  can: PageCollectionOperation[];
  status: Status;
  error?: string;
  /** The list holds more than a page loads. */
  truncated: boolean;
};
type Store = State & {
  id: string;
  /** Set again whenever this list, or one it links to, changes. */
  snapshot: object;
  loading: boolean;
  again: boolean;
  /** Counts this page's own changes, so a read that began before one never undoes it. */
  changes: number;
};

const stores = new Map<string, Store>();
const listeners = createListeners();

// Unique to this document, so an answer meant for the page before a reload settles nothing here.
const DOCUMENT_KEY = Math.random().toString(36).slice(2, 10);
let requests = 0;

/** Only hosts that serve a page's lists mark the document. */
function listsAvailable(): boolean {
  return typeof document !== "undefined" && document.documentElement.hasAttribute("data-lists");
}

function call<T>(source: string, action: { read: { cursor?: string } } | { change: object }) {
  requests += 1;
  const id = `list-${DOCUMENT_KEY}-${requests}`;
  return new Promise<T>((resolve, reject) => {
    function answer(event: MessageEvent) {
      const data = hostMessage(event);
      if (data?.type !== ANSWER_MESSAGE || data.id !== id) return;
      window.removeEventListener("message", answer);
      if (data.ok === true) resolve(data.result as T);
      else reject(new Error(typeof data.error === "string" ? data.error : "failed"));
    }
    window.addEventListener("message", answer);
    window.parent?.postMessage({ type: LIST_MESSAGE, id, source, ...action }, "*");
  });
}

function notifyAll() {
  listeners.emit();
}

function commit(store: Store, patch: Partial<State>) {
  Object.assign(store, patch);
  for (const other of stores.values())
    if (other === store || other.fields.some((field) => field.source === store.id))
      other.snapshot = {};
  notifyAll();
}

async function readAll(source: string): Promise<Partial<State>> {
  const records = new Map<string, PageRecord>();
  let cursor: string | null = null;
  let page: PageCollectionRead;
  do {
    page = await call<PageCollectionRead>(source, { read: cursor === null ? {} : { cursor } });
    for (const record of page.records) records.set(record.id, record);
    cursor = page.nextCursor;
  } while (cursor !== null && records.size < PAGE_COLLECTION_RECORDS_MAX);
  return {
    name: page.name,
    fields: page.fields,
    can: page.can,
    records: [...records.values()],
    truncated: cursor !== null,
    status: "ready",
    error: undefined,
  };
}

async function load(store: Store): Promise<void> {
  if (!listsAvailable()) return;
  if (store.loading) {
    store.again = true;
    return;
  }
  store.loading = true;
  do {
    store.again = false;
    const before = store.changes;
    try {
      const next = await readAll(store.id);
      if (store.changes !== before) {
        store.again = true;
        continue;
      }
      // Lists this one links to are needed to name the linked records.
      for (const field of next.fields ?? []) if (field.source) ensure(field.source);
      commit(store, next);
    } catch (error) {
      const message = error instanceof Error ? error.message : "failed";
      // Records already on screen stay there when a later read fails.
      commit(store, {
        error: message,
        status: store.status === "loading" ? "error" : store.status,
      });
    }
  } while (store.again);
  store.loading = false;
}

function storeOf(id: string): Store {
  const known = stores.get(id);
  if (known) return known;
  const declared = (globalThis as { __rakazoPageSources?: Record<string, unknown> })
    .__rakazoPageSources;
  const entry = declared && Object.hasOwn(declared, id) ? declared[id] : undefined;
  if (!entry || (entry as { collection?: unknown }).collection !== true)
    throw new Error(`useCollection("${id}"): this page declares no list with that id.`);
  const store: Store = {
    id,
    name: "",
    fields: [],
    records: [],
    can: [],
    status: listsAvailable() ? "loading" : "unavailable",
    truncated: false,
    snapshot: {},
    loading: false,
    again: false,
    changes: 0,
  };
  stores.set(id, store);
  return store;
}

function ensure(id: string) {
  const store = storeOf(id);
  if (store.status === "loading" && !store.loading) void load(store);
}

function onMessage(event: MessageEvent) {
  if (hostMessage(event)?.type !== CHANGED_MESSAGE) return;
  for (const store of stores.values()) void load(store);
}

function subscribe(listener: () => void) {
  if (listeners.size === 0) {
    window.addEventListener("message", onMessage);
    // A change signal may have arrived while no part of the page was listening.
    for (const store of stores.values())
      if (store.loading || store.status === "ready" || store.status === "error") void load(store);
  }
  const unsubscribe = listeners.subscribe(listener);
  return () => {
    unsubscribe();
    if (listeners.size === 0) window.removeEventListener("message", onMessage);
  };
}

const rejected = new WeakMap<PageRecord, PageRecord>();

/** Shows an edit at once, before the server has it; returns how to take it back. */
function preview(store: Store, { recordId, values }: { recordId: string; values: Values }) {
  const old = store.records.find((item) => item.id === recordId);
  if (!old) return undefined;
  const shown = { ...old, values: { ...old.values, ...values } };
  // A form gives a number as typed; the page's own sums expect a number.
  for (const { id, type } of store.fields) {
    const typed = shown.values[id];
    if (type === "number" && typeof typed === "string")
      shown.values[id] = typed.trim() ? Number(typed) : null;
  }
  const swap = (from: PageRecord, to: PageRecord) =>
    commit(store, { records: store.records.map((item) => (item === from ? to : item)) });
  swap(old, shown);
  return () => {
    // A later edit may still hold this preview as its rollback target.
    rejected.set(shown, old);
    let previous = old;
    while (rejected.has(previous)) previous = rejected.get(previous)!;
    swap(shown, previous);
  };
}

async function change(store: Store, wanted: PageCollectionChange): Promise<PageRecord | null> {
  if (!listsAvailable()) throw new Error("This list can't be changed from here.");
  const undoPreview = wanted.kind === "update" ? preview(store, wanted) : undefined;
  const { record } = await call<PageCollectionWrite>(store.id, { change: wanted }).catch(
    (error: unknown) => {
      undoPreview?.();
      throw error;
    },
  );
  store.changes += 1;
  const id = record?.id ?? ("recordId" in wanted ? wanted.recordId : undefined);
  const known = store.records.some((item) => item.id === id);
  const records = !record
    ? store.records.filter((item) => item.id !== id)
    : known
      ? store.records.map((item) => (item.id === id ? record : item))
      : [record, ...store.records].sort((a, b) => {
          // Match the list cursor order, including restored records and late create replies.
          if (a.createdAt !== b.createdAt) return a.createdAt > b.createdAt ? -1 : 1;
          return a.id > b.id ? -1 : a.id < b.id ? 1 : 0;
        });
  commit(store, { records });
  return record;
}

/** The last deleted record, while it can still be brought back. */
export type Undo = { restore: () => Promise<unknown>; dismiss: () => void };
let undo: Undo | null = null;

function setUndo(next: Undo | null) {
  undo = next;
  notifyAll();
}

export function useUndo(): Undo | null {
  return useSyncExternalStore(
    subscribe,
    () => undo,
    () => undo,
  );
}

const idsOf = (value: unknown): string[] =>
  Array.isArray(value) ? value.filter((id): id is string => typeof id === "string") : [];

/** The field that names a record: the primary one, else the first with text. */
export function titleField(
  fields: readonly PageCollectionField[],
): PageCollectionField | undefined {
  return (
    fields.find((field) => field.primary) ??
    fields.find((field) => field.type === "text") ??
    fields[0]
  );
}

/** The reader's local day of a stored date, as in the app: a timestamp's own, a plain date as written. */
export const dayText = (value: unknown): string => localDayOfIso(String(value)) ?? String(value);

const DAY = /^(\d{4})-(\d{2})-(\d{2})/;

/** One value as a reader sees it: labels for choices, titles for links, local dates and numbers. */
function valueText(field: PageCollectionField, value: unknown, words: Words): string {
  if (value === undefined || value === null || value === "") return "";
  const label = (id: unknown) =>
    field.options?.find((option) => option.id === id)?.label ?? String(id);
  switch (field.type) {
    case "number":
      return typeof value === "number" ? words.number(value) : String(value);
    case "date": {
      const day = DAY.exec(dayText(value));
      if (!day) return String(value);
      const time = Date.UTC(Number(day[1]), Number(day[2]) - 1, Number(day[3]));
      const thisYear = new Date(time).getUTCFullYear() === new Date().getFullYear();
      return words.date(time, {
        month: "short",
        day: "numeric",
        year: thisYear ? undefined : "numeric",
        timeZone: "UTC",
      });
    }
    case "select":
      return label(value);
    case "multi_select":
      return (Array.isArray(value) ? value : [value]).map(label).join(", ");
    case "relation": {
      const linked = field.source ? stores.get(field.source) : undefined;
      return idsOf(value)
        .flatMap((id) => {
          const record = linked?.records.find((item) => item.id === id);
          return record && linked ? [recordTitle(linked.fields, record, words)] : [];
        })
        .join(", ");
    }
    default:
      return Array.isArray(value) || typeof value === "object" ? "" : String(value);
  }
}

function recordTitle(
  fields: readonly PageCollectionField[],
  record: PageRecord,
  words: Words,
): string {
  const field = titleField(fields);
  // A link never names a record, so two lists linked both ways cannot name each other forever.
  if (!field || field.type === "relation") return "";
  return valueText(field, record.values[field.id], words);
}

export type PageCollection = Omit<State, "can"> & {
  id: string;
  canCreate: boolean;
  canUpdate: boolean;
  canDelete: boolean;
  /** A field's value as text: the option's label, the linked records' titles, a local date. */
  text: (record: PageRecord, fieldId: string) => string;
  title: (record: PageRecord) => string;
  create: (values: Values) => Promise<PageRecord>;
  update: (recordId: string, values: Values) => Promise<PageRecord>;
  remove: (recordId: string) => Promise<void>;
  refresh: () => void;
};

const made = new WeakMap<object, Map<Words, PageCollection>>();

function viewOf(store: Store, words: Words): PageCollection {
  let views = made.get(store.snapshot);
  if (!views) {
    views = new Map();
    made.set(store.snapshot, views);
  }
  const cached = views.get(words);
  if (cached) return cached;
  const { can, id, name, fields, records, status, error, truncated } = store;
  const view: PageCollection = {
    id,
    name,
    fields,
    records,
    status,
    error,
    truncated,
    canCreate: can.includes("create"),
    canUpdate: can.includes("update"),
    canDelete: can.includes("delete"),
    text: (record, fieldId) => {
      const field = fields.find((item) => item.id === fieldId);
      return field && record?.values ? valueText(field, record.values[fieldId], words) : "";
    },
    title: (record) => (record?.values ? recordTitle(fields, record, words) : ""),
    create: async (values) => {
      const clientNonce = `${DOCUMENT_KEY}-${requests}-${Date.now()}`;
      return (await change(store, { kind: "create", clientNonce, values }))!;
    },
    update: async (recordId, values) =>
      (await change(store, { kind: "update", recordId, values }))!,
    remove: async (recordId) => {
      await change(store, { kind: "delete", recordId });
      const own: Undo = {
        restore: async () => {
          await change(store, { kind: "restore", recordId });
          own.dismiss();
        },
        dismiss: () => {
          if (undo === own) setUndo(null);
        },
      };
      setUndo(own);
    },
    refresh: () => void load(store),
  };
  views.set(words, view);
  return view;
}

/**
 * A list this page is connected to, by the id it is declared under: every record, kept up to date
 * while the page is open, and what this reader may change. Changes are saved to the list itself.
 */
export function useCollection(id: string): PageCollection {
  const store = storeOf(id);
  const words = useWords();
  const read = () => viewOf(store, words);
  const follow = useCallback(
    (listener: () => void) => {
      const stop = subscribe(listener);
      ensure(id);
      return stop;
    },
    [id],
  );
  return useSyncExternalStore(follow, read, read);
}

/** The list a linked field leads to, when the page declares it too. */
export function useLinkedCollection(field: PageCollectionField): PageCollection | null {
  const store = field.source ? storeOf(field.source) : null;
  const words = useWords();
  const read = () => (store ? viewOf(store, words) : null);
  return useSyncExternalStore(subscribe, read, read);
}
