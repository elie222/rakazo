// @vitest-environment ctrl-dom
import { deferred } from "@rakazo/core/test-async";
import { act, createElement } from "react";
import type { Root } from "react-dom/client";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { rpc } from "../api/api";
import { usePagedPages } from "./use-paged-pages";

vi.mock("../api/api", () => ({ rpc: vi.fn() }));
vi.mock("../api/session", () => ({ registerSessionDiskCache: () => undefined }));

const page = (id: string) => ({ id, title: id, pinned: false });
let hook: ReturnType<typeof usePagedPages>;
function Probe() {
  hook = usePagedPages({ botId: "b1" });
  return null;
}
const items = () => (hook.listed.status === "ready" ? hook.listed.items.map((p) => p.id) : []);

let root: Root;
beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  root = createRoot(document.createElement("div"));
});
afterEach(() => {
  act(() => root.unmount());
  vi.unstubAllGlobals();
});

it("runs one Show more at a time, drops a page that started before a reload, and lists each page once", async () => {
  const read = vi.mocked(rpc);
  read.mockResolvedValueOnce({
    items: ["a", "b", "c", "d", "e"].map(page),
    nextCursor: "c1",
  } as never);
  await act(async () => root.render(createElement(Probe)));
  expect(items()).toEqual(["a", "b", "c", "d", "e"]);

  // A double tap asks once.
  const more = deferred<unknown>();
  read.mockReturnValueOnce(more.promise as never);
  await act(async () => {
    void hook.showMore();
    void hook.showMore();
  });
  expect(read).toHaveBeenCalledTimes(2);
  // The list moved under it (a page was updated), so the next page repeats one.
  await act(async () => more.resolve({ items: [page("e"), page("f")], nextCursor: "c2" }));
  expect(items()).toEqual(["a", "b", "c", "d", "e", "f"]);

  // A pin reloads the list while another Show more is out: its late answer is dropped.
  const late = deferred<unknown>();
  read.mockReturnValueOnce(late.promise as never);
  await act(async () => void hook.showMore());
  read.mockResolvedValueOnce({ items: [page("f"), page("a")], nextCursor: null } as never);
  await act(async () => hook.refresh());
  await act(async () => late.resolve({ items: [page("old")], nextCursor: null }));
  expect(items()).toEqual(["f", "a"]);
});

it("ignores a refresh retained by a pending change to another bot's pages", async () => {
  const read = vi.mocked(rpc);
  read.mockReset();
  read.mockResolvedValueOnce({ items: [page("a")], nextCursor: null } as never);
  read.mockResolvedValueOnce({ items: [page("b")], nextCursor: null } as never);
  read.mockResolvedValueOnce({ items: [page("a")], nextCursor: null } as never);
  function List({ botId }: { botId: string }) {
    hook = usePagedPages({ botId });
    return null;
  }
  await act(async () => root.render(createElement(List, { botId: "b1" })));
  const change = deferred();
  const done = change.promise.then(hook.refresh);
  await act(async () => root.render(createElement(List, { botId: "b2" })));
  expect(items()).toEqual(["b"]);
  await act(async () => {
    change.resolve();
    await done;
  });
  expect(items()).toEqual(["b"]);
  expect(read).toHaveBeenCalledTimes(2);
});

it("waits for the refreshed cursor before reading another page", async () => {
  const read = vi.mocked(rpc);
  read.mockReset();
  read.mockResolvedValue({ items: [page("unexpected")], nextCursor: null } as never);
  read.mockResolvedValueOnce({ items: [page("a")], nextCursor: "old" } as never);
  await act(async () => root.render(createElement(Probe)));
  const staleShowMore = hook.showMore;

  const refreshing = deferred<unknown>();
  read.mockReturnValueOnce(refreshing.promise as never);
  await act(async () => hook.refresh());
  await act(async () => hook.showMore());
  expect(read).toHaveBeenCalledTimes(2);
  expect(items()).toEqual(["a"]);

  await act(async () => refreshing.resolve({ items: [page("b")], nextCursor: "fresh" }));
  await act(async () => staleShowMore());
  expect(read).toHaveBeenCalledTimes(2);

  read.mockResolvedValueOnce({ items: [page("c")], nextCursor: null } as never);
  await act(async () => hook.showMore());
  expect(read).toHaveBeenLastCalledWith("pages/list", { botId: "b1", limit: 5, cursor: "fresh" });
  expect(items()).toEqual(["b", "c"]);
});

it("drops a Show more failure that started before a reload", async () => {
  const read = vi.mocked(rpc);
  read.mockReset();
  read.mockResolvedValueOnce({ items: [page("a")], nextCursor: "c1" } as never);
  await act(async () => root.render(createElement(Probe)));
  const late = deferred<unknown>();
  read.mockReturnValueOnce(late.promise as never);
  await act(async () => void hook.showMore());
  read.mockResolvedValueOnce({ items: [page("b")], nextCursor: "c2" } as never);
  await act(async () => hook.refresh());
  await act(async () => late.reject(new Error("offline")));
  expect(hook.listed).toMatchObject({ status: "ready", paginationFailed: false });
  expect(items()).toEqual(["b"]);
});

it("reports a Show more failure until a retry succeeds or the list is read again", async () => {
  const read = vi.mocked(rpc);
  read.mockReset();
  read.mockResolvedValueOnce({ items: [page("a")], nextCursor: "c1" } as never);
  await act(async () => root.render(createElement(Probe)));
  read.mockRejectedValueOnce(new Error("offline"));
  await act(async () => hook.showMore());
  expect(hook.listed).toMatchObject({ status: "ready", paginationFailed: true });
  read.mockResolvedValueOnce({ items: [page("b")], nextCursor: "c2" } as never);
  await act(async () => hook.showMore());
  expect(read).toHaveBeenLastCalledWith("pages/list", { botId: "b1", limit: 5, cursor: "c1" });
  expect(hook.listed).toMatchObject({ status: "ready", paginationFailed: false });
  expect(items()).toEqual(["a", "b"]);

  read.mockRejectedValueOnce(new Error("offline"));
  await act(async () => hook.showMore());
  read.mockResolvedValueOnce({ items: [page("a")], nextCursor: "c1" } as never);
  await act(async () => hook.refresh());
  expect(hook.listed).toMatchObject({ status: "ready", paginationFailed: false });
});

it("keeps the pages shown when the list comes back on screen, newest first", async () => {
  const read = vi.mocked(rpc);
  read.mockReset();
  read.mockResolvedValueOnce({
    items: ["a", "b", "c", "d", "e"].map(page),
    nextCursor: "c1",
  } as never);
  await act(async () => root.render(createElement(Probe)));
  read.mockResolvedValueOnce({ items: ["f", "g", "h"].map(page), nextCursor: "c2" } as never);
  await act(async () => hook.showMore());
  expect(items()).toEqual(["a", "b", "c", "d", "e", "f", "g", "h"]);

  // Back from a page: as many as were shown are read again, with a new page on top.
  read.mockResolvedValueOnce({
    items: ["new", "a", "b", "c", "d", "e", "f", "g"].map(page),
    nextCursor: "c3",
  } as never);
  await act(async () => hook.refresh());
  expect(read).toHaveBeenLastCalledWith("pages/list", { botId: "b1", limit: 8 });
  expect(items()).toEqual(["new", "a", "b", "c", "d", "e", "f", "g"]);
  read.mockResolvedValueOnce({ items: [page("h")], nextCursor: null } as never);
  await act(async () => hook.showMore());
  expect(read).toHaveBeenLastCalledWith("pages/list", { botId: "b1", limit: 5, cursor: "c3" });
  expect(items()).toEqual(["new", "a", "b", "c", "d", "e", "f", "g", "h"]);
});

it("reads five at first and never more than the server lists at once", async () => {
  const read = vi.mocked(rpc);
  read.mockReset();
  const many = Array.from({ length: 70 }, (_, index) => page(`p${index}`));
  read.mockResolvedValue({ items: many, nextCursor: "c1" } as never);
  await act(async () => root.render(createElement(Probe)));
  expect(read).toHaveBeenLastCalledWith("pages/list", { botId: "b1", limit: 5 });
  await act(async () => hook.refresh());
  expect(read).toHaveBeenLastCalledWith("pages/list", { botId: "b1", limit: 60 });
  read.mockReset();
});

it("starts from five again when the screen moves to another bot or a group", async () => {
  const read = vi.mocked(rpc);
  read.mockReset();
  read.mockResolvedValue({
    items: Array.from({ length: 8 }, (_, i) => page(`p${i}`)),
    nextCursor: "c",
  } as never);
  function Owner({ owner }: { owner: { botId?: string; groupId?: string } }) {
    hook = usePagedPages(owner);
    return null;
  }
  await act(async () => root.render(createElement(Owner, { owner: { botId: "b1" } })));
  await act(async () => hook.refresh());
  expect(read).toHaveBeenLastCalledWith("pages/list", { botId: "b1", limit: 8 });
  await act(async () => root.render(createElement(Owner, { owner: { botId: "b2" } })));
  expect(read).toHaveBeenLastCalledWith("pages/list", { botId: "b2", limit: 5 });
  await act(async () => root.render(createElement(Owner, { owner: { groupId: "g1" } })));
  expect(read).toHaveBeenLastCalledWith("pages/list", { groupId: "g1", limit: 5 });
  read.mockReset();
});

it("hides the previous owner's pages while the next list is loading", async () => {
  const read = vi.mocked(rpc);
  read.mockReset();
  read.mockResolvedValueOnce({ items: [page("a")], nextCursor: null } as never);
  const next = deferred<unknown>();
  read.mockReturnValueOnce(next.promise as never);
  function List({ group }: { group: boolean }) {
    hook = usePagedPages(group ? { groupId: "g1" } : { botId: "b1" });
    return null;
  }
  await act(async () => root.render(createElement(List, { group: false })));
  expect(items()).toEqual(["a"]);
  await act(async () => root.render(createElement(List, { group: true })));
  expect(hook.listed.status).toBe("loading");
  await act(async () => next.resolve({ items: [page("b")], nextCursor: null }));
  expect(items()).toEqual(["b"]);
});
