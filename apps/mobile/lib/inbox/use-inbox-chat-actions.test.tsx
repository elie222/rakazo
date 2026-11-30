// @vitest-environment jsdom

import type { Deferred } from "@rakazo/core/test-async";
import { deferred } from "@rakazo/core/test-async";
import { useEffect } from "react";
import type { Root } from "react-dom/client";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { captureApiRequestContext, rpc } from "../api/api";
import type { MobileBot, MobileBotSection, MobileGroup, MobileSpace } from "../api/mobile-types";
import { alertGroupNotDeleted, confirmDeleteBot, confirmDeleteGroup } from "../bots/bot-lifecycle";
import {
  afterChatNotifyChange,
  dismissThreadNotifications,
} from "../notifications/live-notifications";
import { removeFromSearchInbox } from "../search/search-inbox";
import { notifyArchivedChatsChanged } from "./archived/archived-chats";
import type { InboxRowAction } from "./inbox-swipe";
import { applyUnreadOverrides, withoutArchiving } from "./inbox-swipe";
import { promptSectionName } from "./sections/section-name-prompt";
import { useInboxChatActions } from "./use-inbox-chat-actions";

const session = vi.hoisted(() => ({
  space: "space-a",
  generation: 1,
  focused: true,
  alert: vi.fn(),
  route: {} as { name?: string; params?: { groupId?: string; botId?: string } },
  dismissAll: vi.fn(),
  replace: vi.fn(),
}));

vi.mock("expo-router", () => ({
  useNavigationContainerRef: () => ({ getCurrentRoute: () => session.route }),
  useRouter: () => ({ dismissAll: session.dismissAll, replace: session.replace }),
  useFocusEffect: (effect: () => () => void) =>
    useEffect(() => (session.focused ? effect() : undefined), [effect]),
}));
vi.mock("react-native", () => ({ Alert: { alert: session.alert } }));
vi.mock("../api/api", () => ({
  captureApiRequestContext: vi.fn(async (spaceId = session.space) => ({
    apiBase: "",
    headers: { authorization: "Bearer token", "x-rakazo-space-id": spaceId },
    sessionGeneration: session.generation,
  })),
  currentApiBase: () => "",
  rpc: vi.fn(),
  selectedSpaceId: () => session.space,
}));
vi.mock("./archived/archived-chats", () => ({ notifyArchivedChatsChanged: vi.fn() }));
vi.mock("../bots/bot-lifecycle", () => ({
  confirmDeleteBot: vi.fn(),
  confirmDeleteGroup: vi.fn(),
  deleteGroup: (groupId: string, send: (proc: string, input: unknown) => Promise<unknown>) =>
    send("groups/remove", { groupId }),
  alertGroupNotDeleted: vi.fn(),
}));
vi.mock("./sections/confirm-delete-section", () => ({ confirmDeleteSection: vi.fn() }));
vi.mock("../notifications/live-notifications", () => ({
  afterChatNotifyChange: vi.fn(async () => {}),
  dismissThreadNotifications: vi.fn(async () => {}),
}));
vi.mock("../search/search-inbox", () => ({ removeFromSearchInbox: vi.fn() }));
vi.mock("./sections/section-name-prompt", () => ({ promptSectionName: vi.fn() }));
vi.mock("../api/session", () => ({
  loadSessionToken: async () => null,
  currentSessionGeneration: () => session.generation,
}));
vi.mock("../api/user-error", () => ({
  errorText: (_error: unknown, fallback: string) => fallback,
}));

type Actions = ReturnType<typeof useInboxChatActions>;
type Chat = { id: string; name?: string; spaceId?: string; threadId?: string };

let root: Root | undefined;
const sent = (call: unknown[]) => call.slice(0, 2);

beforeEach(() => {
  session.route = {};
  session.focused = true;
  session.space = "space-a";
  session.generation = 1;
  vi.clearAllMocks();
});

afterEach(() => {
  root?.unmount();
  root = undefined;
});

async function handlers(
  respond: (procedure: string, input: unknown, options?: unknown) => Promise<unknown>,
  confirmationActive?: boolean,
) {
  vi.mocked(rpc).mockImplementation(respond as typeof rpc);
  const lists = {
    sections: [{ id: "s1" }, { id: "s2" }, { id: "s3" }] as MobileBotSection[],
    bots: [{ id: "b1", unread: false }] as MobileBot[],
    groups: [{ id: "g1", unread: true }] as MobileGroup[],
    spaces: [
      { id: "space-a", bots: [{ id: "b1" }], groups: [{ id: "g1" }] },
      { id: "space-b", bots: [{ id: "x" }], groups: [{ id: "x" }] },
    ] as MobileSpace[],
  };
  const update =
    <K extends keyof typeof lists>(key: K) =>
    (next: (typeof lists)[K] | ((current: (typeof lists)[K]) => (typeof lists)[K])) => {
      lists[key] = typeof next === "function" ? next(lists[key]) : next;
    };
  const sectionSaves = { current: new Set<string>() };
  const sectionTruth = { current: { confirmed: new Map<string, MobileBotSection[]>(), moves: 0 } };
  const loadBots = vi.fn<() => Promise<unknown>>(async () => {});
  let actions: Actions | undefined;
  function Harness() {
    actions = useInboxChatActions({
      confirmationActive,
      loadBots,
      setBots: update("bots"),
      setGroups: update("groups"),
      setSpaces: update("spaces"),
      botSections: lists.sections,
      setBotSections: update("sections"),
      sectionSaves,
      sectionTruth,
    });
    return null;
  }
  const container = document.createElement("div");
  root = createRoot(container);
  root.render(<Harness />);
  await vi.waitFor(() => expect(actions).toBeDefined());
  const current = () => actions!;
  return {
    loadBots,
    sectionSaves,
    state: Object.defineProperties(lists, {
      // The hook's own state, as last rendered.
      overrides: { get: () => current().unreadOverrides },
      archiving: { get: () => current().archiving },
    }) as typeof lists & {
      overrides: ReadonlyMap<string, boolean>;
      archiving: ReadonlySet<string>;
    },
    runRowAction: (kind: "bot" | "group", chat: Chat, action: InboxRowAction) =>
      current().runRowAction(kind, chat as MobileBot, action),
    moveSection: (...args: Parameters<Actions["moveSection"]>) => current().moveSection(...args),
    editSectionFromMenu: (...args: Parameters<Actions["editSectionFromMenu"]>) =>
      current().editSectionFromMenu(...args),
    promptRenameSection: (...args: Parameters<Actions["promptRenameSection"]>) =>
      current().promptRenameSection(...args),
    updateChat: (
      kind: "bot" | "group",
      chat: Chat,
      change: { pinned?: boolean; notifyOnFinish?: boolean },
    ) => current().updateChat(kind, chat as MobileBot, change),
  };
}

it("reports a saved bot mute even when its inbox row has no thread id", async () => {
  const actions = await handlers(async () => undefined);
  await actions.updateChat("bot", { id: "b1", spaceId: "space-a" }, { notifyOnFinish: false });
  expect(afterChatNotifyChange).toHaveBeenCalledExactlyOnceWith("", null, "space-a", {
    botId: "b1",
    threadId: undefined,
    notify: false,
  });
});

it("does not report a bot mute when the server save fails", async () => {
  const actions = await handlers(async () => {
    throw new Error("offline");
  });
  await expect(
    actions.updateChat("bot", { id: "b1", spaceId: "space-a" }, { notifyOnFinish: false }),
  ).rejects.toThrow("offline");
  expect(afterChatNotifyChange).not.toHaveBeenCalled();
});

it("sends overlapping read changes for one chat in order and keeps the newest on screen", async () => {
  const pending: Array<() => void> = [];
  const h = await handlers(() => new Promise<void>((resolve) => pending.push(resolve)));
  const first = h.runRowAction("bot", { id: "b1" }, "unread");
  const second = h.runRowAction("bot", { id: "b1" }, "read");
  await second;
  // The second change waits for the first instead of racing it.
  await vi.waitFor(() => expect(rpc).toHaveBeenCalledTimes(1));
  expect(sent(vi.mocked(rpc).mock.calls[0]!)).toEqual(["threads/markUnread", { botId: "b1" }]);
  await vi.waitFor(() => expect(h.state.overrides.get("bot:b1")).toBe(false));
  pending.shift()!();
  await vi.waitFor(() => expect(rpc).toHaveBeenCalledTimes(2));
  expect(sent(vi.mocked(rpc).mock.calls[1]!)).toEqual(["threads/markRead", { botId: "b1" }]);
  // The first request finishing must not clear the newer choice.
  expect(h.state.overrides.get("bot:b1")).toBe(false);
  pending.shift()!();
  await first;
  expect(h.state.bots[0]!.unread).toBe(false);
  await vi.waitFor(() => expect(h.state.overrides.size).toBe(0));
});

it("clears a chat's delivered notifications when it is marked read, not unread", async () => {
  const h = await handlers(async () => undefined);
  await h.runRowAction("bot", { id: "b1", threadId: "thread-b1" }, "read");
  await h.runRowAction("bot", { id: "b2" }, "read");
  await h.runRowAction("group", { id: "g1" }, "read");
  await h.runRowAction("bot", { id: "b1" }, "unread");
  expect(vi.mocked(dismissThreadNotifications).mock.calls).toEqual([
    [{ threadId: "thread-b1" }],
    [{ botId: "b2" }],
    [{ groupId: "g1" }],
  ]);
});

it("drops a change that is undone before its turn", async () => {
  const pending: Array<() => void> = [];
  const h = await handlers(() => new Promise<void>((resolve) => pending.push(resolve)));
  const first = h.runRowAction("group", { id: "g1" }, "read");
  void h.runRowAction("group", { id: "g1" }, "unread");
  void h.runRowAction("group", { id: "g1" }, "read");
  await vi.waitFor(() => expect(pending).toHaveLength(1));
  pending.shift()!();
  await first;
  expect(vi.mocked(rpc).mock.calls.map(sent)).toEqual([["threads/markRead", { groupId: "g1" }]]);
  expect(h.state.groups[0]!.unread).toBe(false);
  await vi.waitFor(() => expect(h.state.overrides.size).toBe(0));
});

it("sends a queued change in the Space it was swiped in after a Space switch", async () => {
  const pending: Array<() => void> = [];
  const h = await handlers(() => new Promise<void>((resolve) => pending.push(resolve)));
  const first = h.runRowAction("bot", { id: "b1" }, "unread");
  void h.runRowAction("bot", { id: "b1" }, "read");
  await vi.waitFor(() => expect(pending).toHaveLength(1));
  session.space = "space-b";
  pending.shift()!();
  await vi.waitFor(() => expect(pending).toHaveLength(1));
  const spaces = vi
    .mocked(rpc)
    .mock.calls.map(
      (call) =>
        (call[2] as { requestContext: { headers: Record<string, string> } }).requestContext.headers[
          "x-rakazo-space-id"
        ],
    );
  expect(spaces).toEqual(["space-a", "space-a"]);
  pending.shift()!();
  await first;
});

it("drops queued changes quietly once the session changes", async () => {
  const pending: Array<() => void> = [];
  const h = await handlers(() => new Promise<void>((resolve) => pending.push(resolve)));
  const first = h.runRowAction("bot", { id: "b1" }, "unread");
  void h.runRowAction("bot", { id: "b1" }, "read");
  await vi.waitFor(() => expect(pending).toHaveLength(1));
  session.generation = 2;
  pending.shift()!();
  await first;
  expect(rpc).toHaveBeenCalledTimes(1);
  await vi.waitFor(() => expect(h.state.overrides.size).toBe(0));
  expect(session.alert).not.toHaveBeenCalled();
});

it("marks unread optimistically, keeps it through the request, then refreshes", async () => {
  let finish!: Deferred;
  const h = await handlers(() => {
    finish = deferred();
    return finish.promise;
  });
  const pending = h.runRowAction("bot", { id: "b1" }, "unread");
  await vi.waitFor(() => expect(rpc).toHaveBeenCalledTimes(1));
  expect(sent(vi.mocked(rpc).mock.calls[0]!)).toEqual(["threads/markUnread", { botId: "b1" }]);
  await vi.waitFor(() => expect(h.state.overrides.get("bot:b1")).toBe(true));
  // A poll landing now still shows the stale server value underneath the override.
  expect(applyUnreadOverrides("bot", h.state.bots, h.state.overrides)[0]!.unread).toBe(true);
  finish.resolve();
  await pending;
  expect(h.state.bots[0]!.unread).toBe(true);
  expect(h.loadBots).toHaveBeenCalledTimes(1);
  await vi.waitFor(() => expect(h.state.overrides.size).toBe(0));
  expect(session.alert).not.toHaveBeenCalled();
});

it("rolls a failed read change back and uses the native alert", async () => {
  const h = await handlers(async () => {
    throw new Error("offline");
  });
  await h.runRowAction("group", { id: "g1" }, "read");
  expect(sent(vi.mocked(rpc).mock.calls[0]!)).toEqual(["threads/markRead", { groupId: "g1" }]);
  await vi.waitFor(() => expect(h.state.overrides.size).toBe(0));
  expect(h.state.groups[0]!.unread).toBe(true);
  expect(session.alert).toHaveBeenCalledWith("Could not update chat", "Try again.");
});

it.each([
  ["bot", "archive", "bots/archive", { botId: "x" }],
  ["group", "archive", "groups/archive", { groupId: "x" }],
  ["bot", "pin", "bots/update", { botId: "x", pinned: true }],
  ["group", "unpin", "groups/update", { groupId: "x", pinned: false }],
] as const)("%s %s calls %s and refreshes the inbox", async (kind, action, procedure, input) => {
  const h = await handlers(async () => ({ ok: true }));
  await h.runRowAction(kind, { id: "x" }, action);
  expect(vi.mocked(rpc).mock.calls).toEqual([[procedure, input]]);
  expect(h.loadBots).toHaveBeenCalledTimes(1);
});

it("bot delete asks with the chat's own confirmation and refreshes once deleted", async () => {
  const h = await handlers(async () => ({ ok: true }));
  await h.runRowAction("bot", { id: "x", name: "Ada" }, "delete");
  // Nothing is removed until the alert is confirmed.
  expect(rpc).not.toHaveBeenCalled();
  expect(h.loadBots).not.toHaveBeenCalled();
  expect(vi.mocked(confirmDeleteBot).mock.calls[0]![0]).toEqual({ id: "x", name: "Ada" });
  // A chat in the selected space is deleted with the session's own space.
  expect(vi.mocked(confirmDeleteBot).mock.calls[0]![3]).toMatchObject({
    headers: { "x-rakazo-space-id": "space-a" },
  });
  vi.mocked(confirmDeleteBot).mock.calls[0]![1]!([]);
  expect(h.loadBots).toHaveBeenCalledTimes(1);
});

it("group delete asks with the chat's own confirmation and refreshes once deleted", async () => {
  const h = await handlers(async () => ({ ok: true }));
  await h.runRowAction("group", { id: "x", name: "Ada" }, "delete");
  // Nothing is removed until the alert is confirmed.
  expect(rpc).not.toHaveBeenCalled();
  expect(h.loadBots).not.toHaveBeenCalled();
  expect(vi.mocked(confirmDeleteGroup).mock.calls[0]![0]).toMatchObject({ name: "Ada" });
  vi.mocked(confirmDeleteGroup).mock.calls[0]![1]!();
  // A chat in the selected space is deleted with the session's own space.
  await vi.waitFor(() => expect(h.loadBots).toHaveBeenCalledTimes(1));
  expect(vi.mocked(rpc).mock.calls).toEqual([
    [
      "groups/remove",
      { groupId: "x" },
      {
        requestContext: expect.objectContaining({
          headers: expect.objectContaining({ "x-rakazo-space-id": "space-a" }),
        }),
      },
    ],
  ]);
  expect(notifyArchivedChatsChanged).toHaveBeenCalledOnce();
});

it("sends each confirmed group delete and reports a failure", async () => {
  const removal = deferred<unknown>();
  const h = await handlers(() => removal.promise);
  await h.runRowAction("group", { id: "x", name: "Ada" }, "delete");
  await h.runRowAction("group", { id: "y", name: "Bo" }, "delete");
  const [first, second] = vi.mocked(confirmDeleteGroup).mock.calls;
  first![1]!();
  second![1]!();
  await vi.waitFor(() => expect(rpc).toHaveBeenCalledTimes(2));
  expect(vi.mocked(rpc).mock.calls.map(([, body]) => body)).toEqual([
    { groupId: "x" },
    { groupId: "y" },
  ]);
  removal.reject(new Error("offline"));
  await vi.waitFor(() => expect(alertGroupNotDeleted).toHaveBeenCalledTimes(2));
  expect(h.loadBots).not.toHaveBeenCalled();
});

it("bot delete from another space targets that space", async () => {
  const h = await handlers(async () => ({ ok: true }));
  await h.runRowAction("bot", { id: "x", name: "Ada", spaceId: "space-b" }, "delete");
  expect(vi.mocked(confirmDeleteBot).mock.calls[0]![3]).toMatchObject({
    headers: { "x-rakazo-space-id": "space-b" },
  });
});

it("group delete from another space targets that space", async () => {
  const h = await handlers(async () => ({ ok: true }));
  await h.runRowAction("group", { id: "x", name: "Ada", spaceId: "space-b" }, "delete");
  vi.mocked(confirmDeleteGroup).mock.calls[0]![1]!();
  await vi.waitFor(() => expect(h.loadBots).toHaveBeenCalledTimes(1));
  expect(vi.mocked(rpc).mock.calls[0]![2]).toMatchObject({
    requestContext: { headers: { "x-rakazo-space-id": "space-b" } },
  });
});

it("drops a delete from another space when the session changes before it asks", async () => {
  const h = await handlers(async () => ({ ok: true }));
  vi.mocked(captureApiRequestContext).mockRejectedValueOnce(new Error("session changed"));
  await expect(
    h.runRowAction("bot", { id: "x", name: "Ada", spaceId: "space-b" }, "delete"),
  ).resolves.toBeUndefined();
  expect(confirmDeleteBot).not.toHaveBeenCalled();
});

it("creates and renames a section from the row menu in the chat's own space", async () => {
  const h = await handlers(async () => ({ ok: true }));
  const chat = { id: "x", name: "Ada", spaceId: "space-b", sectionId: "s-b" } as MobileBot;
  const sections = [{ id: "s-b", name: "Work", position: 0, createdAt: "", updatedAt: "" }];
  h.editSectionFromMenu("bot", chat, "rename", sections);
  h.editSectionFromMenu("bot", chat, "create", sections);
  const prompts = vi.mocked(promptSectionName).mock.calls.map(([options]) => options);
  expect(prompts.map((options) => options.defaultValue)).toEqual(["Work", undefined]);
  for (const options of prompts) options.onSubmit("Home");
  await vi.waitFor(() => expect(rpc).toHaveBeenCalledTimes(2));
  expect(
    vi.mocked(rpc).mock.calls.map(([procedure, input, options]) => [procedure, input, options]),
  ).toEqual([
    [
      "botSections/update",
      { sectionId: "s-b", name: "Home" },
      expect.objectContaining({
        requestContext: expect.objectContaining({
          headers: expect.objectContaining({ "x-rakazo-space-id": "space-b" }),
        }),
      }),
    ],
    [
      "botSections/create",
      { botId: "x", name: "Home" },
      expect.objectContaining({
        requestContext: expect.objectContaining({
          headers: expect.objectContaining({ "x-rakazo-space-id": "space-b" }),
        }),
      }),
    ],
  ]);
});

it("renames a section from its heading with the name prompt and reloads the inbox", async () => {
  const h = await handlers(async () => ({ ok: true }));
  h.promptRenameSection({ id: "s1", name: "Work" });
  const options = vi.mocked(promptSectionName).mock.calls.at(-1)![0];
  expect(options).toMatchObject({ title: "Rename section", defaultValue: "Work" });
  options.onSubmit("Home");
  await vi.waitFor(() => expect(h.loadBots).toHaveBeenCalledTimes(1));
  expect(vi.mocked(rpc).mock.calls.at(-1)!.slice(0, 2)).toEqual([
    "botSections/update",
    { sectionId: "s1", name: "Home" },
  ]);
});

it("tells the user when a heading rename is refused", async () => {
  const h = await handlers(async () => {
    throw new Error("refused");
  });
  h.promptRenameSection({ id: "s1", name: "Work" });
  vi.mocked(promptSectionName).mock.calls.at(-1)![0].onSubmit("Home");
  await vi.waitFor(() =>
    expect(session.alert).toHaveBeenCalledWith("Could not rename section", "Try again."),
  );
  expect(h.loadBots).not.toHaveBeenCalled();
});

it("hides an archived chat at the tap and keeps it hidden from a reload until it settles", async () => {
  let finish!: Deferred<unknown>;
  const h = await handlers(() => {
    finish = deferred<unknown>();
    return finish.promise;
  });
  const reload = deferred();
  h.loadBots.mockImplementation(async () => {
    await reload.promise;
    h.state.bots = h.state.bots.filter((bot) => bot.id !== "b1");
  });
  h.state.bots = [
    { id: "b0", unread: false },
    ...h.state.bots,
    { id: "b2", unread: false },
  ] as MobileBot[];
  const polledBots = [...h.state.bots];
  const pending = h.runRowAction("bot", { id: "b1" }, "archive");
  await vi.waitFor(() => expect(h.state.archiving).toEqual(new Set(["bot:b1"])));
  // A poll that still lists the chat doesn't bring the row back while the archive runs.
  expect(withoutArchiving("bot", h.state.bots, h.state.archiving).map((bot) => bot.id)).toEqual([
    "b0",
    "b2",
  ]);
  await vi.waitFor(() => expect(rpc).toHaveBeenCalledTimes(1));
  finish.resolve({ ok: true });
  await vi.waitFor(() => expect(h.loadBots).toHaveBeenCalledTimes(1));
  expect(h.state.bots.map((bot) => bot.id)).toEqual(["b0", "b2"]);
  // A poll replaces the stored list while the post-archive reload is still pending.
  h.state.bots = polledBots;
  expect(h.state.archiving).toEqual(new Set(["bot:b1"]));
  expect(withoutArchiving("bot", h.state.bots, h.state.archiving).map((bot) => bot.id)).toEqual([
    "b0",
    "b2",
  ]);
  reload.resolve();
  await pending;
  expect(h.state.bots.map((bot) => bot.id)).toEqual(["b0", "b2"]);
  expect(h.state.spaces[0]!.bots).toEqual([]);
  expect(h.loadBots).toHaveBeenCalledTimes(1);
  expect(notifyArchivedChatsChanged).toHaveBeenCalledTimes(1);
  await vi.waitFor(() => expect(h.state.archiving.size).toBe(0));
  expect(session.alert).not.toHaveBeenCalled();
});

it("keeps an archived chat gone when the reload after the archive fails", async () => {
  const h = await handlers(async () => ({ ok: true }));
  // loadBots reports a failed load by resolving false and leaves the list as it was.
  h.loadBots.mockImplementation(async () => false);
  await h.runRowAction("group", { id: "g1" }, "archive");
  expect(h.state.groups).toEqual([]);
  await vi.waitFor(() => expect(h.state.archiving.size).toBe(0));
});

it("puts a chat back in its place when the archive fails", async () => {
  const h = await handlers(async () => {
    throw new Error("offline");
  });
  h.state.bots = [
    { id: "b0", unread: false },
    ...h.state.bots,
    { id: "b2", unread: false },
  ] as MobileBot[];
  await h.runRowAction("bot", { id: "b1" }, "archive");
  await vi.waitFor(() => expect(h.state.archiving.size).toBe(0));
  expect(withoutArchiving("bot", h.state.bots, h.state.archiving).map((bot) => bot.id)).toEqual([
    "b0",
    "b1",
    "b2",
  ]);
  expect(notifyArchivedChatsChanged).not.toHaveBeenCalled();
  expect(session.alert).toHaveBeenCalledWith("Could not archive bot", "Try again.");
  expect(h.loadBots).toHaveBeenCalledTimes(1);
});

it("archives a chat from another space in that space", async () => {
  const h = await handlers(async () => ({ ok: true }));
  await h.runRowAction("group", { id: "x", spaceId: "space-b" }, "archive");
  expect(vi.mocked(rpc).mock.calls[0]?.[2]).toMatchObject({
    requestContext: { headers: { "x-rakazo-space-id": "space-b" } },
  });
});

it("marks a chat from another space read in that space", async () => {
  const h = await handlers(async () => ({ ok: true }));
  await h.runRowAction("bot", { id: "x", spaceId: "space-b" }, "read");
  expect(vi.mocked(rpc).mock.calls[0]?.[2]).toMatchObject({
    requestContext: { headers: { "x-rakazo-space-id": "space-b" } },
  });
});

it("updates a chat from another space in that space without switching", async () => {
  const h = await handlers(async () => ({ ok: true }));
  await h.updateChat("bot", { id: "x", spaceId: "space-b" }, { pinned: false });
  expect(vi.mocked(rpc).mock.calls).toEqual([
    [
      "bots/update",
      { botId: "x", pinned: false },
      {
        requestContext: {
          apiBase: "",
          headers: { authorization: "Bearer token", "x-rakazo-space-id": "space-b" },
          sessionGeneration: 1,
        },
        skipSpaceAuthRecovery: true,
      },
    ],
  ]);
  expect(h.loadBots).toHaveBeenCalledTimes(1);
});

it("names the archive failure for bots", async () => {
  const h = await handlers(async () => {
    throw new Error("nope");
  });
  await h.runRowAction("bot", { id: "x" }, "archive");
  await h.runRowAction("group", { id: "x" }, "pin");
  expect(session.alert.mock.calls.map(([title]) => title)).toEqual([
    "Could not archive bot",
    "Could not update chat",
  ]);
  expect(notifyArchivedChatsChanged).not.toHaveBeenCalled();
  expect(removeFromSearchInbox).not.toHaveBeenCalled();
});

it.each(["bot", "group"] as const)(
  "updates the archived count once a %s is archived",
  async (kind) => {
    const h = await handlers(async () => ({ ok: true }));
    await h.runRowAction(kind, { id: "x" }, "archive");
    // Search stops offering it at once, before the inbox reloads.
    expect(removeFromSearchInbox).toHaveBeenCalledWith("x");
    expect(notifyArchivedChatsChanged).toHaveBeenCalledOnce();
    await h.runRowAction(kind, { id: "x" }, "pin");
    expect(notifyArchivedChatsChanged).toHaveBeenCalledOnce();
  },
);

it("guards inbox deletion until dismissed and invalidates it on unmount", async () => {
  const h = await handlers(async () => []);
  await h.runRowAction("bot", { id: "x", name: "Ada" }, "delete");
  await h.runRowAction("bot", { id: "x", name: "Ada" }, "delete");
  expect(confirmDeleteBot).toHaveBeenCalledTimes(1);
  const first = vi.mocked(confirmDeleteBot).mock.calls[0]!;
  expect(first[2]!()).toBe(true);
  first[4]!();
  await h.runRowAction("bot", { id: "x", name: "Ada" }, "delete");
  expect(confirmDeleteBot).toHaveBeenCalledTimes(2);
  const second = vi.mocked(confirmDeleteBot).mock.calls[1]!;
  root!.unmount();
  root = undefined;
  expect(second[2]!()).toBe(false);
});

it("allows delete in a visible embedded inbox without route focus", async () => {
  session.focused = false;
  const h = await handlers(async () => [], true);
  await h.runRowAction("bot", { id: "x", name: "Ada" }, "delete");
  expect(confirmDeleteBot).toHaveBeenCalledOnce();
  expect(vi.mocked(confirmDeleteBot).mock.calls[0]![2]!()).toBe(true);
});

it("leaves a dissolved group open beside the inbox after bot deletion", async () => {
  const h = await handlers(async () => []);
  session.route = { name: "group-thread", params: { groupId: "group-removed" } };
  await h.runRowAction("bot", { id: "x", name: "Ada" }, "delete");
  vi.mocked(confirmDeleteBot).mock.calls[0]![1]!(["group-removed"]);
  expect(session.dismissAll).toHaveBeenCalledOnce();
  expect(session.replace).toHaveBeenCalledWith("/");
});

it.each([true, false])(
  "checks the live group after a concurrent deletion (exists=%s)",
  async (exists) => {
    const h = await handlers(async () => (exists ? [{ id: "group-current" }] : []));
    session.route = { name: "group-thread", params: { groupId: "group-current" } };
    await h.runRowAction("bot", { id: "x", name: "Ada" }, "delete");
    vi.mocked(confirmDeleteBot).mock.calls[0]![1]!([], {
      apiBase: "",
      headers: { "x-rakazo-space-id": "space-a" },
      sessionGeneration: 1,
    });
    await Promise.resolve();
    await Promise.resolve();
    expect(session.replace).toHaveBeenCalledTimes(exists ? 0 : 1);
  },
);

it("preserves another Space's open group after concurrent deletion", async () => {
  const h = await handlers(async () => []);
  session.route = { name: "group-thread", params: { groupId: "other-group" } };
  await h.runRowAction("bot", { id: "x", name: "Ada" }, "delete");
  session.space = "space-b";
  vi.mocked(confirmDeleteBot).mock.calls[0]![1]!([], {
    apiBase: "",
    headers: { "x-rakazo-space-id": "space-a" },
    sessionGeneration: 1,
  });
  await Promise.resolve();
  expect(session.replace).not.toHaveBeenCalled();
});

it("preserves an archived group after concurrent deletion", async () => {
  const h = await handlers(async (procedure) =>
    procedure === "groups/listArchived" ? [{ id: "archived-group" }] : [],
  );
  session.route = { name: "group-thread", params: { groupId: "archived-group" } };
  await h.runRowAction("bot", { id: "x", name: "Ada" }, "delete");
  vi.mocked(confirmDeleteBot).mock.calls[0]![1]!([], {
    apiBase: "",
    headers: { "x-rakazo-space-id": "space-a" },
    sessionGeneration: 1,
  });
  await Promise.resolve();
  await Promise.resolve();
  await Promise.resolve();
  expect(session.replace).not.toHaveBeenCalled();
});

it("moves a section at once and saves the whole new order", async () => {
  const h = await handlers(async () => ({ ok: true }));
  const moving = h.moveSection("s2", -1);
  expect(h.state.sections.map((section) => section.id)).toEqual(["s2", "s1", "s3"]);
  await moving;
  expect(vi.mocked(rpc).mock.calls.map(sent)).toEqual([
    ["botSections/reorder", { sectionIds: ["s2", "s1", "s3"] }],
  ]);
  expect(h.loadBots).toHaveBeenCalledTimes(1);
});

it("sends quick moves one at a time, newest order last, even when the first answer is slow", async () => {
  const first = deferred<unknown>();
  const h = await handlers(async (_procedure, input) => {
    const ids = (input as { sectionIds: string[] }).sectionIds;
    return ids.join() === "s2,s1,s3" ? first.promise : { ok: true };
  });
  const moves = [h.moveSection("s1", 1), h.moveSection("s1", 1)];
  expect(h.state.sections.map((section) => section.id)).toEqual(["s2", "s3", "s1"]);
  await Promise.resolve();
  // The second save waits for the first, so the first cannot land after it.
  expect(vi.mocked(rpc).mock.calls.map(sent)).toEqual([
    ["botSections/reorder", { sectionIds: ["s2", "s1", "s3"] }],
  ]);
  first.resolve({ ok: true });
  await Promise.all(moves);
  expect(vi.mocked(rpc).mock.calls.map(sent)).toEqual([
    ["botSections/reorder", { sectionIds: ["s2", "s1", "s3"] }],
    ["botSections/reorder", { sectionIds: ["s2", "s3", "s1"] }],
  ]);
  expect(h.loadBots).toHaveBeenCalledTimes(1);
});

it("puts the order back and says so when the move is refused", async () => {
  const h = await handlers(async () => {
    throw new Error("offline");
  });
  await h.moveSection("s1", 1);
  expect(session.alert).toHaveBeenCalledWith("Could not move section", "Try again.");
  expect(h.loadBots).toHaveBeenCalledTimes(1);
});

it("does not move a section past either end", async () => {
  const h = await handlers(async () => ({ ok: true }));
  await h.moveSection("s1", -1);
  await h.moveSection("s3", 1);
  await h.moveSection("missing", 1);
  expect(rpc).not.toHaveBeenCalled();
  expect(h.state.sections.map((section) => section.id)).toEqual(["s1", "s2", "s3"]);
});

/** Answers section saves like the server, and notes the space each one was sent to. */
function sectionServer(slow?: ReturnType<typeof deferred<unknown>>) {
  const saves: Array<{ ids: string[]; space: string }> = [];
  const respond = async (_procedure: string, input: unknown, options?: unknown) => {
    const ids = (input as { sectionIds: string[] }).sectionIds;
    const headers = (options as { requestContext?: { headers: Record<string, string> } })
      ?.requestContext?.headers;
    saves.push({ ids, space: headers?.["x-rakazo-space-id"] ?? session.space });
    return ids.join() === "s2,s1,s3" && slow ? slow.promise : {};
  };
  return { saves, respond };
}

it("sends a queued order to the space it was made in, also after a switch", async () => {
  const first = deferred<unknown>();
  const server = sectionServer(first);
  const h = await handlers(server.respond);
  const moves = [h.moveSection("s1", 1, "space-a"), h.moveSection("s1", 1, "space-a")];
  session.space = "space-b";
  first.resolve({});
  await Promise.all(moves);
  expect(server.saves).toEqual([
    { ids: ["s2", "s1", "s3"], space: "space-a" },
    { ids: ["s2", "s3", "s1"], space: "space-a" },
  ]);
});

it("keeps each space's newest order when moves in two spaces are queued", async () => {
  const first = deferred<unknown>();
  const server = sectionServer(first);
  const h = await handlers(server.respond);
  const moves = [h.moveSection("s1", 1, "space-a"), h.moveSection("s1", 1, "space-a")];
  session.space = "space-b";
  moves.push(h.moveSection("s3", -1, "space-b"));
  first.resolve({});
  await Promise.all(moves);
  expect(server.saves.map((save) => save.space)).toEqual(["space-a", "space-a", "space-b"]);
});

it("marks a space's section order as being saved until its last save is done", async () => {
  const first = deferred<unknown>();
  const h = await handlers(sectionServer(first).respond);
  const seen: string[][] = [];
  h.loadBots.mockImplementation(async () => {
    seen.push([...h.sectionSaves.current]);
  });
  const moves = [h.moveSection("s1", 1, "space-a"), h.moveSection("s1", 1, "space-a")];
  expect([...h.sectionSaves.current]).toEqual(["space-a"]);
  first.resolve({});
  await Promise.all(moves);
  // The reload that follows is not held back, and nothing else read the roster before it.
  expect(seen).toEqual([[]]);
  expect(h.loadBots).toHaveBeenCalledTimes(1);
});

it("puts the confirmed order back when a move is refused and the reload fails too", async () => {
  const h = await handlers(async () => {
    throw new Error("offline");
  });
  h.loadBots.mockRejectedValue(new Error("offline"));
  await h.moveSection("s1", 1, "space-a");
  expect(h.state.sections.map((section) => section.id)).toEqual(["s1", "s2", "s3"]);
  // The next move builds on the confirmed order, not on the refused one.
  await h.moveSection("s3", -1, "space-a");
  expect(vi.mocked(rpc).mock.calls.map(sent)[1]).toEqual([
    "botSections/reorder",
    { sectionIds: ["s1", "s3", "s2"] },
  ]);
});

it("keeps a newer move when the one before it is refused, and saves it", async () => {
  const first = deferred<unknown>();
  const server = sectionServer();
  const h = await handlers(async (procedure, input, options) => {
    const ids = (input as { sectionIds: string[] }).sectionIds.join();
    if (ids === "s2,s1,s3") return first.promise;
    return server.respond(procedure, input, options);
  });
  const moves = [h.moveSection("s1", 1, "space-a"), h.moveSection("s1", 1, "space-a")];
  first.reject(new Error("refused"));
  await Promise.all(moves);
  expect(server.saves.map((save) => save.ids)).toEqual([["s2", "s3", "s1"]]);
  expect(h.state.sections.map((section) => section.id)).toEqual(["s2", "s3", "s1"]);
});
