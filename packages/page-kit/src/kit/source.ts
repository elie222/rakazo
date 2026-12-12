import { pageLiveRefreshSeconds } from "@rakazo/contracts";
import { useEffect, useSyncExternalStore } from "react";
import { hostMessage } from "./host-messages.js";

const FETCH_MESSAGE = "rakazo-page:source-fetch";
const ANSWER_MESSAGE = "rakazo-page:source";
const KNOWN_ERRORS: ReadonlySet<string> = new Set([
  "not_connected",
  "forbidden",
  "too_large",
  "rate_limited",
  "failed",
]);

type SourceRecord = {
  value: unknown;
  asOf?: string;
  /** True once a live value has arrived; the value stays on screen while later refreshes fail. */
  fresh: boolean;
  updating: boolean;
  error?: string;
  status: "snapshot" | "loading" | "live" | "error";
  refresh: () => void;
};
type SourceState = Omit<SourceRecord, "refresh">;

type Entry = {
  id: string;
  live: boolean;
  declaredSeconds?: number;
  optionSeconds?: number;
  state: SourceState;
  record: SourceRecord;
  listeners: Set<() => void>;
  inFlight: boolean;
  /** When a reading last arrived, or 0 before the first request. */
  lastAt: number;
  subscribe: (listener: () => void) => () => void;
  refresh: () => void;
};

const entries = new Map<string, Entry>();

/** Only hosts that fetch live values for the page mark the document. */
function liveAvailable(): boolean {
  return typeof document !== "undefined" && document.documentElement.hasAttribute("data-live");
}

function commit(entry: Entry, patch: Partial<SourceState>) {
  entry.state = { ...entry.state, ...patch };
  if (!entry.state.error) delete entry.state.error;
  entry.record = { ...entry.state, refresh: entry.refresh };
  for (const listener of entry.listeners) listener();
}

function hidden() {
  return typeof document !== "undefined" && document.hidden;
}

/**
 * The host answers the page's requests and also pushes a reading when the server signals that the
 * source is due. Nothing here times a refresh: automatic refresh belongs to the server's signal.
 */
function settle(entry: Entry, data: Record<string, unknown>) {
  entry.inFlight = false;
  entry.lastAt = Date.now();
  if (data.ok === true && "value" in data) {
    commit(entry, {
      value: data.value,
      asOf: typeof data.asOf === "string" ? data.asOf : new Date().toISOString(),
      fresh: true,
      updating: false,
      status: "live",
      error: undefined,
    });
  } else {
    const error =
      typeof data.error === "string" && KNOWN_ERRORS.has(data.error) ? data.error : "failed";
    commit(entry, { updating: false, status: "error", error });
  }
}

/** Asks the host for a fresh value. The message names only the source; the host knows the rest. */
function fetchNow(entry: Entry) {
  if (!entry.live || entry.inFlight || !liveAvailable()) return;
  entry.inFlight = true;
  entry.lastAt = Date.now();
  commit(entry, {
    updating: true,
    status: entry.state.status === "snapshot" ? "loading" : entry.state.status,
  });
  window.parent?.postMessage({ type: FETCH_MESSAGE, id: entry.id }, "*");
}

/** Coming back to a page that missed signals while hidden: read again if a reading is due. */
function catchUp(entry: Entry) {
  if (entry.inFlight || hidden()) return;
  const seconds = pageLiveRefreshSeconds(entry.optionSeconds ?? entry.declaredSeconds);
  if (entry.lastAt === 0 || (seconds !== undefined && Date.now() - entry.lastAt >= seconds * 1000))
    fetchNow(entry);
}

function entryFor(id: string): Entry {
  const known = entries.get(id);
  if (known) return known;
  const declared = (globalThis as { __rakazoPageSources?: Record<string, unknown> })
    .__rakazoPageSources;
  if (!declared || !Object.hasOwn(declared, id)) {
    throw new Error(`useSource("${id}"): this page declares no source with that id.`);
  }
  const record = declared[id] as {
    value?: unknown;
    snapshot?: unknown;
    asOf?: string;
    live?: { refreshSeconds?: unknown };
  } | null;
  const object = record && typeof record === "object" ? record : null;
  const seconds = object?.live?.refreshSeconds;
  const state: SourceState = {
    value: object ? (object.value ?? object.snapshot) : record,
    asOf: object?.asOf,
    fresh: false,
    updating: false,
    status: "snapshot",
  };
  const entry: Entry = {
    id,
    live: Boolean(object?.live) && liveAvailable(),
    declaredSeconds: typeof seconds === "number" ? seconds : undefined,
    state,
    record: { ...state, refresh: () => {} },
    listeners: new Set(),
    inFlight: false,
    lastAt: 0,
    subscribe(listener) {
      entry.listeners.add(listener);
      if (entry.listeners.size === 1) {
        window.addEventListener("message", onAnswer);
        document.addEventListener("visibilitychange", onVisibility);
        catchUp(entry);
      }
      return () => {
        entry.listeners.delete(listener);
        if (entry.listeners.size > 0) return;
        document.removeEventListener("visibilitychange", onVisibility);
        // Keep listening until an in-flight read settles so its reply updates the entry and clears inFlight.
        if (!entry.inFlight) window.removeEventListener("message", onAnswer);
      };
    },
    refresh() {
      fetchNow(entry);
    },
  };
  function onAnswer(event: MessageEvent) {
    const data = hostMessage(event);
    if (!entry.live || data?.type !== ANSWER_MESSAGE || data.id !== entry.id) return;
    settle(entry, data);
    if (entry.listeners.size === 0) window.removeEventListener("message", onAnswer);
  }
  function onVisibility() {
    catchUp(entry);
  }
  entry.record = { ...state, refresh: entry.refresh };
  entries.set(id, entry);
  return entry;
}

/**
 * A data source the page declares, as {value, asOf, fresh, updating, error?, status, refresh}.
 * It starts as the declared snapshot. Where the host can fetch it live, the host reads it for the
 * person viewing the page and the value is replaced. The host refreshes it when the server signals
 * that the declared `refreshSeconds` have passed; the page times nothing, and catches up when it
 * returns to view. A failed refresh keeps the last good value.
 */
export function useSource(id: string, options?: { refreshSeconds?: number }): SourceRecord {
  const entry = entryFor(id);
  const seconds = options?.refreshSeconds;
  useEffect(() => {
    entry.optionSeconds = typeof seconds === "number" ? seconds : undefined;
  }, [entry, seconds]);
  return useSyncExternalStore(
    entry.subscribe,
    () => entry.record,
    () => entry.record,
  );
}
