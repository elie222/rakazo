import { beforeEach, expect, it, vi } from "vitest";
import type { ChatSplit } from "./chat-route-header";
import { chatRouteHeader } from "./chat-route-header";
import { threadHeaderRight } from "./thread-header-right";

const push = vi.hoisted(() => vi.fn());
const setInboxHidden = vi.hoisted(() => vi.fn());
vi.mock("react-native", () => ({
  Platform: { OS: "ios" },
  Pressable: () => null,
  View: () => null,
}));
vi.mock("../../../lib/appearance/appearance", () => ({
  mobileTokens: () => ({ foreground: "#000" }),
}));
vi.mock("../../../lib/native/native-controls", () => ({ iosAtLeast: () => true }));
vi.mock("../../../lib/layout/split-view", () => ({ setInboxHidden }));
vi.mock("../../../lib/thread/scroll/thread-edges", () => ({
  threadEdgeOptions: () => ({ headerTransparent: true }),
}));
vi.mock("../../native/native-symbol", () => ({ NativeSymbol: () => null }));
vi.mock("@expo/ui/community/menu", () => ({ MenuView: () => null }));
vi.mock("../../../lib/native/native", () => ({ useResolvedAppearance: () => "light" }));
vi.mock("./chat-header-title", () => ({ ChatHeaderTitle: () => null }));
vi.mock("../../native/sheet-header", () => ({
  trailingHeaderOptions: (label: string) => ({
    unstable_headerRightItems: () => [{ type: "button", label }],
  }),
}));

beforeEach(() => {
  push.mockClear();
  setInboxHidden.mockClear();
});
const alone: ChatSplit = { split: false, inboxHidden: false };
const header = (params: object, split = alone, canInvite = false) =>
  chatRouteHeader({ key: "thread-1", params }, split, { push } as never, canInvite);
const rightItems = (options: ReturnType<typeof chatRouteHeader>) =>
  options.unstable_headerRightItems?.({ tintColor: undefined } as never) ?? [];
const leftItems = (options: ReturnType<typeof chatRouteHeader>) =>
  options.unstable_headerLeftItems?.({ tintColor: undefined } as never) ?? [];

it("puts the invite first in the only menu beside the centered bot title", () => {
  const options = header({ botId: "bot-1", name: "Helper" }, alone, true);
  expect(options.headerTitle).toBeTypeOf("function");
  expect(options.headerTitleAlign).toBe("center");
  expect(options.headerTransparent).toBe(true);
  const items = rightItems(options);
  expect(items).toHaveLength(1);
  const [menu] = items;
  if (menu?.type !== "menu") throw new Error("Expected chat menu");
  const invite = menu.menu.items[0];
  expect(invite).toMatchObject({ label: "Invite a friend", icon: { name: "gift" } });
  (invite as { onPress: () => void }).onPress();
  expect(push).toHaveBeenCalledWith("/invite");
  expect(options.headerRight).toBeTypeOf("function");
  expect(options.headerBackVisible).toBe(true);
});

it("declares a bot chat's … menu, which leads with the bot's profile", () => {
  const options = header({ botId: "bot-1", threadId: "displayed", name: "Helper" });
  const [menu] = rightItems(options) as {
    type: string;
    menu: { items: { label: string; onPress: () => void }[] };
  }[];
  expect(menu?.type).toBe("menu");
  expect(menu?.menu.items.map((item) => item.label)).toEqual([
    "View profile",
    "Record in-person meeting",
  ]);
  menu?.menu.items[1]?.onPress();
  expect(push).toHaveBeenCalledWith({
    pathname: "/meetings",
    params: { botId: "bot-1", threadId: "displayed", record: "1" },
  });
  menu?.menu.items[0]?.onPress();
  expect(push).toHaveBeenCalledWith({
    pathname: "/bot-profile",
    params: { botId: "bot-1", name: "Helper" },
  });
});

it("declares a group chat's … menu, which includes Group settings", () => {
  const options = header({ groupId: "group-1" });
  expect(options.headerTitle).toBeTypeOf("function");
  const [menu] = rightItems(options) as {
    type: string;
    menu: { items: { label: string; onPress: () => void }[] };
  }[];
  expect(menu?.type).toBe("menu");
  expect(menu?.menu.items.map((item) => item.label)).toEqual(["Group settings"]);
  menu?.menu.items[0]?.onPress();
  expect(push).toHaveBeenCalledWith({
    pathname: "/group-settings",
    params: { groupId: "group-1" },
  });
});

it("includes Find in chat in a group chat's … menu when provided", () => {
  const onFind = vi.fn();
  const [menu] = rightItems(
    threadHeaderRight({
      readOnly: false,
      inGroup: true,
      color: "foreground",
      onGroupSettings: vi.fn(),
      onFind,
    }),
  ) as {
    type: string;
    menu: { items: { label: string; onPress: () => void }[] };
  }[];
  expect(menu?.type).toBe("menu");
  expect(menu?.menu.items.map((item) => item.label)).toEqual(["Find in chat", "Group settings"]);
  menu?.menu.items[0]?.onPress();
  expect(onFind).toHaveBeenCalledOnce();
});

it("declares an archived chat's Restore button in place of the menu", () => {
  const options = header({ botId: "bot-1", readOnly: "1" }, alone, true);
  expect(options.headerTitle).toBeTypeOf("function");
  expect(rightItems(options)).toEqual([{ type: "button", label: "Restore" }]);
});

it("beside the chat list, leaves hiding it to the list and declares Show chats once hidden", () => {
  const options = header({ botId: "bot-1" }, { split: true, inboxHidden: false });
  expect(options.headerBackVisible).toBe(false);
  expect(leftItems(options)).toEqual([]);
  const hidden = header({ botId: "bot-1" }, { split: true, inboxHidden: true });
  expect(hidden.headerBackVisible).toBe(false);
  const [item] = leftItems(hidden);
  expect(item).toMatchObject({ type: "button", label: "Show chats" });
  (item as { onPress: () => void }).onPress();
  expect(setInboxHidden).toHaveBeenCalledWith(false);
});

it("folded like a book beside the chat list, declares neither a back nor a sidebar button", () => {
  const options = header({ botId: "bot-1" }, { split: true, inboxHidden: true, foldActive: true });
  expect(options.headerBackVisible).toBe(false);
  expect(options.headerLeft).toBeUndefined();
  expect(leftItems(options)).toEqual([]);
  expect(header({ botId: "bot-1" }).headerBackVisible).toBe(true);
});

it("keeps the archived chat's Restore action beside its pins", () => {
  const showPins = vi.fn();
  const actions = rightItems(
    threadHeaderRight({
      readOnly: true,
      inGroup: false,
      color: "foreground",
      onGroupSettings: vi.fn(),
      onShowPins: showPins,
      restore: { onPress: vi.fn() },
    }),
  );
  expect(actions).toMatchObject([{ label: "Restore" }, { label: "Pinned messages" }]);
  (actions[1] as { onPress: () => void }).onPress();
  expect(showPins).toHaveBeenCalledOnce();
});
