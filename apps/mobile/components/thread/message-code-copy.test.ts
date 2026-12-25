import type { ComponentProps } from "react";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { MessageActionProps } from "./message-bubble";

const mocks = vi.hoisted(() => ({
  setStringAsync: vi.fn(async (_text: string) => true),
  // Markdown extraction itself is covered by chat-ui's native parser tests.
  markdownCodeBlocks: vi.fn((_markdown: string): string[] => []),
  actionProps: undefined as MessageActionProps | undefined,
}));

vi.mock("react-native", () => ({
  ActionSheetIOS: {},
  Alert: { alert: vi.fn() },
  Platform: { OS: "ios", select: (options: { ios?: unknown }) => options.ios },
  Text: "span",
  View: "div",
  useWindowDimensions: () => ({ width: 390, height: 844 }),
}));
vi.mock("react-native-gesture-handler", () => {
  const pan = () => {
    const chain: Record<string, () => unknown> = {};
    for (const method of [
      "enabled",
      "maxPointers",
      "failOffsetY",
      "activeOffsetX",
      "failOffsetX",
      "onBegin",
      "onStart",
      "onUpdate",
      "onFinalize",
    ]) {
      chain[method] = () => chain;
    }
    return chain;
  };
  return {
    Gesture: { Pan: pan },
    GestureDetector: ({ children }: { children: unknown }) => children,
  };
});
vi.mock("react-native-reanimated", () => ({
  default: { Text: "span", View: "div" },
  cancelAnimation: vi.fn(),
  useSharedValue: (value: number) => ({ value }),
  useAnimatedStyle: (style: () => unknown) => style(),
  useReducedMotion: () => true,
  withSpring: (value: number) => value,
  withTiming: (value: number) => value,
  ZoomIn: {},
}));
vi.mock("react-native-worklets", () => ({ scheduleOnRN: vi.fn() }));
vi.mock("../../lib/native/haptics", () => ({ hapticSelection: vi.fn() }));
vi.mock("expo-clipboard", () => ({ setStringAsync: mocks.setStringAsync }));
vi.mock("@rakazo/chat-ui/native", () => ({ markdownCodeBlocks: mocks.markdownCodeBlocks }));
vi.mock("../../lib/notifications/live-notifications", () => ({ resumeLiveNotifications: vi.fn() }));
vi.mock("../../lib/api/network-cache", () => ({ clearNetworkCache: vi.fn() }));
vi.mock("../../lib/native/native", () => ({
  useMobileTokens: () => ({}),
  useResolvedAppearance: () => "light",
}));
vi.mock("../../lib/messages/message-action-sheet", () => ({ presentMessageActionSheet: vi.fn() }));
vi.mock("../messages/message-action-menu", () => ({ presentMessageMenu: vi.fn() }));
vi.mock("../messages/message-context-menu", () => ({
  MessageContextMenu: ({ children }: { children: unknown }) => children,
}));
vi.mock("../bots/bot-avatar", () => ({ BotAvatar: () => null }));
vi.mock("../native/native-symbol", () => ({ NativeSymbol: () => null }));
vi.mock("./reply-line", () => ({ ReplyLine: () => null }));
vi.mock("./time-separator", () => ({ TimeSeparator: () => null }));
vi.mock("./unread-divider", () => ({ UnreadDivider: () => null }));
// Capture the accessibility actions MessageRow hands its bubble.
vi.mock("./message-bubble", () => ({
  MessageBubble: ({ actionProps }: { actionProps: MessageActionProps }) => {
    mocks.actionProps = actionProps;
    return null;
  },
}));

import { MessageRow } from "./message-row";

type RowProps = ComponentProps<typeof MessageRow>;

function messageMenu(role: "bot" | "user", blocks: string[], markedUnread = false) {
  const text = blocks.map((code) => `\`\`\`\n${code}\n\`\`\``).join("\n\n");
  mocks.markdownCodeBlocks.mockReturnValue(blocks);
  mocks.actionProps = undefined;
  const props = {
    message: {
      id: "message-1",
      role,
      createdAt: "2026-01-01T00:00:00.000Z",
      blocks: [{ kind: "text", text }],
    },
    actions: {},
    bubbleBotId: "bot-1",
    showBotSenderName: false,
    bots: [],
    readOnly: false,
    onCall: false,
    canAnswer: false,
    canDismiss: false,
    highlighted: false,
    separator: false,
    headerAdjacent: false,
    unreadDivider: false,
    markedUnread,
    replyAuthor: "",
    waitingForUser: false,
    inGroup: false,
    columnWidth: 400,
    enableJump: false,
    index: 0,
  } as unknown as RowProps;
  renderToStaticMarkup(createElement(MessageRow, props));
  const actionProps = mocks.actionProps as MessageActionProps | undefined;
  if (!actionProps?.accessibilityActions || !actionProps.onAccessibilityAction) {
    throw new Error("MessageRow did not pass accessibility actions to its bubble");
  }
  const { accessibilityActions, onAccessibilityAction } = actionProps;
  return {
    accessibilityActions,
    run: (actionName: string) =>
      onAccessibilityAction({ nativeEvent: { actionName } } as Parameters<
        typeof onAccessibilityAction
      >[0]),
    text,
  };
}

beforeEach(() => {
  mocks.setStringAsync.mockClear();
  mocks.markdownCodeBlocks.mockClear();
});

describe("MessageRow code copy accessibility action", () => {
  it("offers Copy code for a bot reply with one block and dispatches its exact text", () => {
    const code = "const a = 1;\n\n  return a;";
    const menu = messageMenu("bot", [code]);
    expect(mocks.markdownCodeBlocks).toHaveBeenCalledWith(menu.text);
    expect(menu.accessibilityActions).toContainEqual({ name: "copyCode", label: "Copy code" });
    menu.run("copyCode");
    expect(mocks.setStringAsync).toHaveBeenCalledExactlyOnceWith(code);
  });

  it.each([
    ["bot", ["first", "second"]],
    ["bot", []],
    ["user", ["first"]],
  ] as const)("omits Copy code for %s with %j", (role, blocks) => {
    const menu = messageMenu(role, [...blocks]);
    expect(menu.accessibilityActions.some((action) => action.name === "copyCode")).toBe(false);
    menu.run("copyCode");
    expect(mocks.setStringAsync).not.toHaveBeenCalled();
    if (role === "user") expect(mocks.markdownCodeBlocks).not.toHaveBeenCalled();
  });
});

it("hides the completed unread action while preserving code copy", () => {
  const available = messageMenu("bot", ["example"]);
  expect(available.accessibilityActions).toContainEqual({
    name: "unread",
    label: "Mark as unread",
  });
  const completed = messageMenu("bot", ["example"], true);
  expect(completed.accessibilityActions.some((action) => action.name === "unread")).toBe(false);
  expect(completed.accessibilityActions).toContainEqual({ name: "copyCode", label: "Copy code" });
});
