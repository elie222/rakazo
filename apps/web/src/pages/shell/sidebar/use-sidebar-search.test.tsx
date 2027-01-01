// @vitest-environment ctrl-dom
import { i18n } from "@lingui/core";
import type { SearchHit } from "@rakazo/contracts";
import { SEARCH_QUERY_MAX_LENGTH } from "@rakazo/contracts";
import { act } from "react";
import type { Root } from "react-dom/client";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { ACTIVITY_MODE_KEY } from "../../../lib/preferences/activity-mode";
import type { SidebarSearch } from "./use-sidebar-search";
import { useSidebarSearch } from "./use-sidebar-search";

type Request = {
  q: string;
  signal: AbortSignal;
  resolve: (hits: SearchHit[]) => void;
  reject: (error: unknown) => void;
};

const hit = (title: string): SearchHit => ({
  kind: "conversation",
  botId: "bot-1",
  title,
  snippet: "",
});

let requests: Request[];
let root: Root;
let latest: SidebarSearch;

const rpc = {
  search: {
    query: ({ q }: { q: string }, { signal }: { signal: AbortSignal }) =>
      new Promise<{ hits: SearchHit[] }>((resolve, reject) => {
        requests.push({ q, signal, resolve: (hits) => resolve({ hits }), reject });
      }),
  },
} as unknown as Parameters<typeof useSidebarSearch>[0]["rpc"];

function Harness() {
  latest = useSidebarSearch({ rpc, navigate: vi.fn(), setMobileSidebarOpen: vi.fn() });
  return null;
}

async function search(text: string) {
  await act(async () => latest.setQuery(text));
  await act(async () => vi.advanceTimersByTime(200));
}

beforeEach(async () => {
  i18n.load("en", {});
  i18n.activate("en");
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.useFakeTimers();
  requests = [];
  root = createRoot(document.createElement("div"));
  await act(async () => root.render(<Harness />));
});

afterEach(async () => {
  await act(async () => root.unmount());
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

it("cancels a superseded search and ignores whatever it returns", async () => {
  await search("first");
  expect(requests[0]!.signal.aborted).toBe(false);

  await search("second");
  expect(requests.map((request) => request.q)).toEqual(["first", "second"]);
  expect(requests[0]!.signal.aborted).toBe(true);
  expect(requests[1]!.signal.aborted).toBe(false);

  await act(async () => requests[0]!.resolve([hit("Stale")]));
  expect(latest.searchHits).toEqual([]);
  expect(latest.searchLoading).toBe(true);

  await act(async () => requests[1]!.resolve([hit("Fresh")]));
  expect(latest.searchHits).toEqual([hit("Fresh")]);
  expect(latest.searchLoading).toBe(false);
  expect(latest.searchError).toBeNull();
});

it("does not report the cancelled request's rejection as a search error", async () => {
  await search("first");
  await search("second");
  await act(async () => requests[0]!.reject(requests[0]!.signal.reason));
  expect(latest.searchError).toBeNull();
  expect(latest.searchLoading).toBe(true);

  await act(async () => requests[1]!.resolve([hit("Fresh")]));
  expect(latest.searchHits).toEqual([hit("Fresh")]);
  expect(latest.searchLoading).toBe(false);
  expect(latest.searchError).toBeNull();
});

it("cancels the running search when the box is cleared or the sidebar unmounts", async () => {
  await search("first");
  await act(async () => latest.setQuery(""));
  expect(requests[0]!.signal.aborted).toBe(true);
  expect(latest.searchLoading).toBe(false);

  await search("second");
  await act(async () => root.render(null));
  expect(requests[1]!.signal.aborted).toBe(true);
});

it("hides settled results immediately while typing and does not revive them upon returning", async () => {
  await search("invoice");
  await act(async () => requests[0]!.resolve([hit("Invoice")]));
  expect(latest.searchHits).toEqual([hit("Invoice")]);

  await act(async () => latest.setQuery("calendar"));
  expect(requests).toHaveLength(1);
  expect(latest.searchHits).toEqual([]);
  expect(latest.searchLoading).toBe(true);

  await act(async () => latest.setQuery("invoice"));
  expect(latest.searchHits).toEqual([]);
  expect(latest.searchLoading).toBe(true);
  await act(async () => vi.advanceTimersByTime(200));
  await act(async () => requests[1]!.resolve([hit("Updated invoice")]));
  expect(latest.searchHits).toEqual([hit("Updated invoice")]);
  expect(latest.searchLoading).toBe(false);
});

it("hides an old error during debounce and preserves results on whitespace-only edits", async () => {
  await search("invoice");
  await act(async () => requests[0]!.reject(new Error("unavailable")));
  expect(latest.searchError).not.toBeNull();

  await act(async () => latest.setQuery("calendar"));
  expect(latest.searchError).toBeNull();
  await act(async () => vi.advanceTimersByTime(200));
  await act(async () => requests[1]!.resolve([hit("Calendar")]));
  await act(async () => latest.setQuery(" calendar "));
  expect(latest.searchHits).toEqual([hit("Calendar")]);
  expect(latest.searchLoading).toBe(false);
});

it("sends at most the search query limit and searches the first part of a longer query", async () => {
  const long = `${"a".repeat(SEARCH_QUERY_MAX_LENGTH)}tail`;
  await search(long);
  expect(requests[0]!.q).toBe("a".repeat(SEARCH_QUERY_MAX_LENGTH));
  expect(latest.searchError).toBeNull();
});

it("sends a short query unchanged", async () => {
  await search("  quarterly plan  ");
  expect(requests[0]!.q).toBe("quarterly plan");
});

it.each(["result", "error"])(
  "ignores a late %s even when two long queries send the same prefix",
  async (settlement) => {
    const prefix = "a".repeat(SEARCH_QUERY_MAX_LENGTH);
    const first = `${prefix}first`;
    const second = `${prefix}second`;
    await search(first);

    await act(async () => latest.setQuery(second));
    expect(latest.query).toBe(second);
    expect(latest.searchLoading).toBe(true);
    expect(requests[0]!.signal.aborted).toBe(true);
    await act(async () => vi.advanceTimersByTime(200));
    expect(requests.map((request) => request.q)).toEqual([prefix, prefix]);

    await act(async () => {
      if (settlement === "result") requests[0]!.resolve([hit("Stale")]);
      else requests[0]!.reject(new Error("late failure"));
    });
    expect(latest.searchHits).toEqual([]);
    expect(latest.searchError).toBeNull();
    expect(latest.searchLoading).toBe(true);

    await act(async () => requests[1]!.resolve([hit("Fresh")]));
    await search(`  ${second}  `);
    expect(requests).toHaveLength(2);
    expect(latest.searchHits).toEqual([hit("Fresh")]);
    expect(latest.searchLoading).toBe(false);
  },
);

it("does not restart a closed search when another tab switches Activity on and off", async () => {
  async function switchTabMode(active: boolean) {
    await act(async () => {
      if (active) localStorage.setItem(ACTIVITY_MODE_KEY, "1");
      else localStorage.removeItem(ACTIVITY_MODE_KEY);
      window.dispatchEvent(
        new StorageEvent("storage", { key: ACTIVITY_MODE_KEY, storageArea: localStorage }),
      );
    });
  }

  await act(async () => latest.setSearchOpen(true));
  await search("invoice");
  await switchTabMode(true);
  expect(latest.activityMode).toBe(true);
  expect(requests[0]!.signal.aborted).toBe(true);
  await act(async () => {
    latest.setActivityFilters({ ...latest.activityFilters, query: "" });
    latest.setSearchOpen(false);
  });
  await switchTabMode(false);
  await act(async () => vi.advanceTimersByTime(200));
  expect(requests).toHaveLength(1);
  expect(latest.query).toBe("");
  expect(latest.showSpaceSearch).toBe(false);
});
