import { deferred, flush } from "@rakazo/core/test-async";
import { beforeEach, expect, it, vi } from "vitest";
import type { InboxItem } from "./inbox-spaces";

const state = vi.hoisted(() => ({
  saved: new Map<string, unknown>(),
  space: "space-a",
  scope: true,
  rpc: vi.fn(),
  readSavedThread: vi.fn(),
}));
vi.mock("../api/api", () => ({ selectedSpaceId: () => state.space }));
vi.mock("./chat-rpc", () => ({
  chatRpc: (spaceId: string | undefined, path: string, input: object) =>
    state.rpc(path, input, spaceId),
}));
vi.mock("../api/verified-scope", () => ({
  isVerifiedScopeCurrent: (scope: { selectionId: string }) => scope.selectionId === state.space,
}));
vi.mock("./saved-chats", () => ({
  currentSavedChatsScope: () => null,
  savedChatsScope: async () =>
    state.scope ? { namespace: state.space, selectionId: state.space, spaceId: state.space } : null,
  savedChatTarget: ({ botId, groupId }: { botId?: string; groupId?: string }) =>
    groupId ? `group:${groupId}` : `bot:${botId}`,
  readSavedThread: (scope: { spaceId: string }, target: string) => {
    state.readSavedThread(scope.spaceId, target);
    return state.saved.get(`${scope.spaceId}/${target}`) ?? null;
  },
  writeSavedThread: (scope: { spaceId: string }, target: string, snapshot: unknown) => {
    state.saved.set(`${scope.spaceId}/${target}`, snapshot);
  },
}));

const { inboxChats, preloadChats: preload } = await import("./preload-chats");
const { notifyConversationCleared } = await import("../thread/conversation-cleared");

function preloadChats(
  chats: (({ botId: string; groupId?: undefined } | { groupId: string; botId?: undefined }) & {
    spaceId?: string;
    revision?: string;
    updatedAt?: string;
  })[],
) {
  return preload(chats.map((chat) => ({ revision: "v1", ...chat })));
}
const snapshotOf = (input: { botId?: string; groupId?: string }) => ({ fetched: input });

beforeEach(() => {
  state.saved.clear();
  state.scope = true;
  state.space = `space-${Math.random()}`;
  state.rpc.mockReset();
  state.rpc.mockImplementation(async (_path: string, input: object) => snapshotOf(input));
  state.readSavedThread.mockReset();
});

it("refreshes all chats including previously cached ones, one request at a time", async () => {
  state.saved.set(`${state.space}/bot:b2`, { kept: true });
  const chats = Array.from({ length: 7 }, (_, index) => ({
    botId: `b${index + 1}`,
  }));
  const first = deferred<unknown>();
  state.rpc.mockImplementationOnce(() => first.promise);
  const pass = preloadChats(chats);
  await vi.waitFor(() => expect(state.rpc).toHaveBeenCalledTimes(1));
  first.resolve(snapshotOf({ botId: "b1" }));
  await pass;

  expect(state.rpc.mock.calls.map(([, input]) => input)).toEqual(chats);
  expect(state.saved.get(`${state.space}/bot:b2`)).toEqual(snapshotOf({ botId: "b2" }));
  expect(state.saved.get(`${state.space}/bot:b1`)).toEqual(snapshotOf({ botId: "b1" }));
});

it("asks for each chat once per Space, and again after a failed request", async () => {
  state.rpc.mockRejectedValueOnce(new TypeError("Network request failed"));
  await preloadChats([{ botId: "b1" }, { groupId: "g1" }]);
  // The pass stops at the first failure.
  expect(state.rpc).toHaveBeenCalledTimes(1);

  await preloadChats([{ botId: "b1" }, { groupId: "g1" }]);
  await preloadChats([{ botId: "b1" }, { groupId: "g1" }]);
  expect(state.rpc.mock.calls.map(([, input]) => input)).toEqual([
    { botId: "b1" },
    { botId: "b1" },
    { groupId: "g1" },
  ]);
});

it("keeps the copy the chat screen saved while the request was out", async () => {
  const answer = deferred<unknown>();
  state.rpc.mockImplementationOnce(() => answer.promise);
  const pass = preloadChats([{ botId: "b1" }]);
  await vi.waitFor(() => expect(state.rpc).toHaveBeenCalled());
  state.saved.set(`${state.space}/bot:b1`, { opened: true });
  answer.resolve(snapshotOf({ botId: "b1" }));
  await pass;
  expect(state.saved.get(`${state.space}/bot:b1`)).toEqual({ opened: true });
});

it("does nothing without a saved-chat scope", async () => {
  state.scope = false;
  await preloadChats([{ botId: "b1" }]);
  expect(state.rpc).not.toHaveBeenCalled();
});

it("lists every Space's chats in inbox order, pinned ones first", () => {
  const items = [
    { type: "pinned", chats: [{ kind: "group", group: { id: "g1", spaceId: "s1" } }] },
    { type: "heading", key: "h", title: "Bots" },
    { type: "bot", bot: { id: "b1" } },
    { type: "bot", bot: { id: "b2", spaceId: "s2" } },
    { type: "group", group: { id: "g2", spaceId: "s2" } },
  ] as unknown as InboxItem[];
  expect(inboxChats(items).map(({ revision: _revision, ...target }) => target)).toEqual([
    { groupId: "g1", spaceId: "s1" },
    { botId: "b1", spaceId: undefined },
    { botId: "b2", spaceId: "s2" },
    { groupId: "g2", spaceId: "s2" },
  ]);
});

it("saves another Space's chat under that Space, asking that Space for it", async () => {
  await preloadChats([{ botId: "b1" }, { botId: "b2", spaceId: "space-other" }]);
  expect(state.rpc.mock.calls).toEqual([
    ["threads/get", { botId: "b1" }, undefined],
    ["threads/get", { botId: "b2" }, "space-other"],
  ]);
  expect(state.saved.get(`${state.space}/bot:b1`)).toEqual(snapshotOf({ botId: "b1" }));
  expect(state.saved.get("space-other/bot:b2")).toEqual(snapshotOf({ botId: "b2" }));
  expect(state.saved.has(`${state.space}/bot:b2`)).toBe(false);
});

it("refreshes another Space's saved chat once per revision", async () => {
  state.saved.set("space-other/bot:b2", { kept: true });
  await preloadChats([{ botId: "b2", spaceId: "space-other" }]);
  await preloadChats([{ botId: "b2", spaceId: "space-other" }]);
  expect(state.rpc).toHaveBeenCalledTimes(1);
});

it("stops when the Space changes, and never asks for one Space's chats in another", async () => {
  const answer = deferred<unknown>();
  state.rpc.mockImplementationOnce(() => answer.promise);
  const first = state.space;
  const pass = preloadChats([{ botId: "b1" }, { botId: "b2" }]);
  await vi.waitFor(() => expect(state.rpc).toHaveBeenCalledTimes(1));
  state.space = "space-other";
  // Queued while the first pass is out, under the Space it was listed in.
  const queued = preloadChats([{ botId: "b3" }]);
  state.space = "space-new";
  answer.resolve(snapshotOf({ botId: "b1" }));
  await pass;
  await queued;
  expect(state.rpc).toHaveBeenCalledTimes(1);
  expect(state.saved.has(`${first}/bot:b2`)).toBe(false);
});

it("does not save a chat that was cleared while its request was out", async () => {
  const answer = deferred<unknown>();
  state.rpc.mockImplementationOnce(() => answer.promise);
  const pass = preloadChats([{ botId: "b1" }]);
  await vi.waitFor(() => expect(state.rpc).toHaveBeenCalled());
  notifyConversationCleared("b1");
  answer.resolve(snapshotOf({ botId: "b1" }));
  await pass;
  expect(state.saved.has(`${state.space}/bot:b1`)).toBe(false);
});

it("passes on a refusal, so it is reported", async () => {
  state.rpc.mockRejectedValueOnce(Object.assign(new Error("Forbidden"), { status: 403 }));
  await expect(preloadChats([{ botId: "b1" }])).rejects.toThrow("Forbidden");
  await preloadChats([{ botId: "b1" }]);
  expect(state.rpc).toHaveBeenCalledTimes(1);
});
it("refreshes only changed conversations, including changes while fetching", async () => {
  const rows = (preview: string) =>
    inboxChats([
      { type: "bot", bot: { id: "b", updatedAt: "1", preview: "same" } },
      { type: "group", group: { id: "g", updatedAt: "1", preview } },
    ] as unknown as InboxItem[]);
  const answer = deferred<unknown>();
  state.rpc.mockImplementationOnce(() => answer.promise);
  const first = preload(rows("old"));
  await vi.waitFor(() => expect(state.rpc).toHaveBeenCalledTimes(1));
  const second = preload(rows("new"));
  answer.resolve(snapshotOf({ botId: "b" }));
  await Promise.all([first, second]);
  await preload(rows("new"));
  await preload(rows("latest"));
  expect(state.rpc.mock.calls.map(([, input]) => input)).toEqual([
    { botId: "b" },
    { groupId: "g" },
    { groupId: "g" },
  ]);
});
it("keeps unchanged chats when another Space is selected, but not one that changed who sees it", async () => {
  // Only the selected Space's bots list their thread ID.
  const rows = (bot: object) =>
    inboxChats([
      { type: "bot", bot: { id: "b", updatedAt: "1", preview: "same", ...bot } },
    ] as unknown as InboxItem[]);
  await preload(rows({ conversationMode: "shared", threadId: "shared-chat" }));
  await preload(rows({ conversationMode: "shared" }));
  expect(state.rpc).toHaveBeenCalledTimes(1);
  await preload(rows({ conversationMode: "private" }));
  expect(state.rpc).toHaveBeenCalledTimes(2);
});
it("never replaces a newer saved message with a stale response", async () => {
  const key = `${state.space}/bot:b`;
  state.saved.set(key, { threadId: "t", cursor: 9 });
  state.rpc.mockResolvedValueOnce({ threadId: "t", cursor: 8 });
  await preloadChats([{ botId: "b" }]);
  expect(state.saved.get(key)).toEqual({ threadId: "t", cursor: 9 });
});
it("prioritizes new replies over untouched chats on a cold start", async () => {
  await preloadChats([{ botId: "active" }]);
  await preloadChats([{ botId: "cold" }, { botId: "active", revision: "reply" }]);
  expect(state.rpc.mock.calls.map(([, input]) => input.botId)).toEqual([
    "active",
    "active",
    "cold",
  ]);
});

it("reports a failed fetch even when a newer inbox replaces the remaining queue", async () => {
  const started = deferred<void>();
  const answer = deferred<unknown>();
  state.rpc.mockImplementationOnce(() => {
    started.resolve();
    return answer.promise;
  });
  const first = preloadChats([{ botId: "gone" }, { botId: "stale" }]);
  await started.promise;
  const next = preloadChats([{ botId: "new" }]);
  const error = Object.assign(new Error("Gone"), { status: 410 });
  answer.reject(error);
  await expect(first).rejects.toBe(error);
  await next;
  expect(state.rpc.mock.calls.map(([, input]) => input.botId)).toEqual(["gone", "new"]);
});

it("caps cold preloads to the 8 most recently updated chats and still fetches later updates", async () => {
  const chats = Array.from({ length: 12 }, (_, index) => ({
    botId: `b${index + 1}`,
    updatedAt: `2026-01-${String(index + 1).padStart(2, "0")}T00:00:00.000Z`,
    revision: "v1",
  }));
  await preload(chats);
  expect(state.rpc.mock.calls.map(([, input]) => input.botId)).toEqual([
    "b12",
    "b11",
    "b10",
    "b9",
    "b8",
    "b7",
    "b6",
    "b5",
  ]);
  // An unchanged inbox does not trickle-fetch the remaining cold chats.
  await preload(chats);
  expect(state.rpc).toHaveBeenCalledTimes(8);
  // Once an older skipped chat receives a new revision, it is preloaded.
  await preload(chats.map((chat) => (chat.botId === "b2" ? { ...chat, revision: "v2" } : chat)));
  expect(state.rpc.mock.calls.slice(8).map(([, input]) => input.botId)).toEqual(["b2"]);
});

it("defers preloading until InteractionManager finishes active interactions", async () => {
  const pending: Array<() => void> = [];
  const pass = preload([{ botId: "b1", revision: "v1" }], (task) => {
    pending.push(task);
  });
  await flush();
  expect(state.rpc).not.toHaveBeenCalled();
  while (pending.length > 0) {
    pending.shift()!();
    await flush();
  }
  await pass;
  expect(state.rpc).toHaveBeenCalledTimes(1);
});

it("reuses the in-memory watermark to skip the pre-RPC saved-thread read on warm refreshes", async () => {
  state.rpc.mockResolvedValueOnce({ threadId: "t1", cursor: 1 });
  await preloadChats([{ botId: "b1", revision: "v1" }]);
  expect(state.readSavedThread).toHaveBeenCalledTimes(2);

  state.readSavedThread.mockClear();
  state.rpc.mockResolvedValueOnce({ threadId: "t1", cursor: 2 });
  await preloadChats([{ botId: "b1", revision: "v2" }]);
  expect(state.readSavedThread).toHaveBeenCalledTimes(1);
  expect(state.saved.get(`${state.space}/bot:b1`)).toEqual({ threadId: "t1", cursor: 2 });
});
