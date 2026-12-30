import type { NavigationState } from "expo-router/react-navigation";
import { deleteItemAsync } from "expo-secure-store";
import { beforeEach, expect, it, vi } from "vitest";

const { space } = vi.hoisted(() => ({ space: { id: "space-a" as string | null } }));
vi.mock("expo-router/react-navigation", () => ({
  CommonActions: { reset: (payload: unknown) => ({ type: "RESET", payload }) },
}));
vi.mock("../api/api", () => ({ selectedSpaceId: () => space.id }));

type Routes = { name: string; params?: object }[];
const inbox = { name: "index" };
const bot = { name: "thread", params: { botId: "bot-2", name: "Writer" } };

/** Expo Router keeps the app's stack inside its own root navigator. */
function rootWithChatStack(routes: Routes): NavigationState {
  const navigator = { stale: false, type: "stack", routeKeySeq: 1 } as const;
  const stack: NavigationState = {
    ...navigator,
    key: "app-stack",
    index: routes.length - 1,
    routeNames: ["index", "thread", "group-thread", "(settings)", "share"],
    routes: routes.map((route, index) => ({ ...route, key: `${route.name}-${index}` })),
  };
  return {
    ...navigator,
    key: "expo-root",
    index: 0,
    routeNames: ["__root"],
    routes: [{ name: "__root", key: "root-slot", state: stack }],
  };
}

/** One app process: its own module state over the storage the last one left. */
async function launch(initial: Routes) {
  vi.resetModules();
  const { loadOpenChat, restoreOpenChat, forgetOpenChat } = await import("./open-chat");
  const { restoredChatMissing } = await import("./restored-chat");
  await loadOpenChat();
  let routes = initial;
  let changed = () => {};
  const go = async (next: Routes) => {
    routes = next;
    changed();
    await vi.dynamicImportSettled();
  };
  restoreOpenChat({
    getRootState: () => rootWithChatStack(routes),
    addListener: ((_: string, listener: () => void) => {
      changed = listener;
      return () => {};
    }) as never,
    dispatch: ((action: { target: string; payload: { routes: Routes } }) => {
      expect(action.target).toBe("app-stack");
      void go(action.payload.routes);
    }) as never,
  });
  await vi.dynamicImportSettled();
  return {
    go,
    forgetOpenChat,
    restoredChatMissing,
    shown: () => routes.map(({ name, params }) => [name, params]),
  };
}

beforeEach(() => {
  void deleteItemAsync("rakazo.open_chat");
  space.id = "space-a";
});

it("reopens the chat that was open, with the list under it", async () => {
  const first = await launch([inbox]);
  await first.go([inbox, bot, { name: "(settings)" }]);
  const next = await launch([inbox]);
  expect(next.shown()).toEqual([
    ["index", undefined],
    ["thread", { ...bot.params, spaceId: "space-a" }],
  ]);
});

it("opens the list after the chat was closed or the account signed out", async () => {
  const first = await launch([inbox]);
  await first.go([inbox, bot]);
  await first.go([inbox]);
  expect((await launch([inbox])).shown()).toHaveLength(1);
  await first.go([inbox, bot]);
  await first.forgetOpenChat();
  expect((await launch([inbox])).shown()).toHaveLength(1);
});

it("keeps what a link opened, and skips a chat from another Space", async () => {
  await (await launch([inbox])).go([inbox, bot]);
  space.id = "space-b";
  expect((await launch([inbox])).shown()).toHaveLength(1);
  space.id = "space-a";
  await (await launch([inbox])).go([inbox, bot]);
  const share = [inbox, { name: "share" }];
  expect((await launch(share)).shown().at(-1)?.[0]).toBe("share");
});

it("returns to the list when the restored chat is gone, but leaves other chats open", async () => {
  await (await launch([inbox])).go([inbox, bot]);
  const next = await launch([inbox]);
  next.restoredChatMissing("bot-1");
  expect(next.shown()).toHaveLength(2);
  next.restoredChatMissing("bot-2");
  await vi.dynamicImportSettled();
  expect(next.shown()).toEqual([["index", undefined]]);
  await next.go([inbox, bot]);
  next.restoredChatMissing("bot-2");
  expect(next.shown()).toHaveLength(2);
  await next.go([inbox]);
  expect((await launch([inbox])).shown()).toHaveLength(1);
});

it("reopens a side chat over the chat it belongs to", async () => {
  const side = { name: "thread", params: { botId: "bot-2", sideThreadId: "side-1" } };
  await (await launch([inbox])).go([inbox, bot, side]);
  const next = await launch([inbox]);
  expect(next.shown()).toEqual([
    ["index", undefined],
    ["thread", { botId: "bot-2", spaceId: "space-a" }],
    ["thread", { botId: "bot-2", spaceId: "space-a", sideThreadId: "side-1" }],
  ]);
  await next.go([inbox, bot]);
  expect((await launch([inbox])).shown()).toHaveLength(2);
});

it("drops a restored side chat that is gone, and both once the bot is", async () => {
  const side = { name: "thread", params: { botId: "bot-2", sideThreadId: "side-1" } };
  await (await launch([inbox])).go([inbox, bot, side]);
  const sideGone = await launch([inbox]);
  sideGone.restoredChatMissing("side-1");
  expect(sideGone.shown()).toHaveLength(2);
  sideGone.restoredChatMissing("bot-2");
  expect(sideGone.shown()).toHaveLength(1);

  await sideGone.go([inbox, bot, side]);
  const botGone = await launch([inbox]);
  botGone.restoredChatMissing("bot-2");
  expect(botGone.shown()).toHaveLength(1);

  await botGone.go([inbox, bot]);
  const busy = await launch([inbox]);
  await busy.go([inbox, bot, { name: "bot-settings", params: { botId: "bot-2" } }]);
  busy.restoredChatMissing("bot-2");
  expect(busy.shown()).toHaveLength(3);
});

it("leaves a manually reopened chat alone when a missing result arrives late", async () => {
  await (await launch([inbox])).go([inbox, bot]);
  const next = await launch([inbox]);
  await next.go([inbox]);
  await next.go([inbox, bot]);
  next.restoredChatMissing("bot-2");
  expect(next.shown()).toHaveLength(2);
});

it.each(["side-1", "bot-2"])(
  "keeps a reopened side chat when the restored stack reports %s missing",
  async (missing) => {
    const side = { name: "thread", params: { botId: "bot-2", sideThreadId: "side-1" } };
    await (await launch([inbox])).go([inbox, bot, side]);
    const next = await launch([inbox]);
    await next.go([inbox, bot]);
    await next.go([inbox, bot, side]);
    next.restoredChatMissing(missing);
    expect(next.shown()).toHaveLength(3);
  },
);
