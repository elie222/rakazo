// @vitest-environment jsdom

import type { ComponentProps, MouseEventHandler, ReactNode } from "react";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { MobileMessage } from "../../lib/api/mobile-types";
import { presentMessageMenu } from "../messages/message-action-menu";
import type { MessageRowActions } from "./message-row";
import { MessageRow } from "./message-row";

const platform = vi.hoisted(() => ({ OS: "ios" }));
// A context menu event stands in for a long press.
vi.mock("react-native", () => ({
  Platform: {
    get OS() {
      return platform.OS;
    },
    select: (options: { ios?: unknown }) => options.ios,
  },
  Pressable: ({
    children,
    onPress,
    onLongPress,
  }: {
    children?: ReactNode;
    onPress?: MouseEventHandler;
    onLongPress?: MouseEventHandler;
  }) => (
    <button type="button" onClick={onPress} onContextMenu={onLongPress}>
      {children}
    </button>
  ),
  Text: ({ children }: { children?: ReactNode }) => <span>{children}</span>,
  View: ({ children }: { children?: ReactNode }) => <div>{children}</div>,
}));
vi.mock("react-native-reanimated", () => ({
  default: { Text: "span" },
  useReducedMotion: () => true,
  ZoomIn: {},
}));
vi.mock("@lingui/react/macro", () => ({
  useLingui: () => ({
    t: (strings: TemplateStringsArray, ...values: unknown[]) =>
      String.raw({ raw: strings }, ...values),
  }),
}));
vi.mock("@rakazo/chat-ui/native", () => ({ markdownCodeBlocks: () => [] }));
vi.mock("expo-clipboard", () => ({ setStringAsync: vi.fn() }));
vi.mock("../../lib/native/native", () => ({
  useMobileTokens: () => ({}),
  useResolvedAppearance: () => "light",
}));
vi.mock("../../lib/i18n/i18n", () => ({ useUiLocale: () => "en" }));
vi.mock("../../lib/messages/message-action-sheet", () => ({ presentMessageActionSheet: vi.fn() }));
vi.mock("../messages/message-action-menu", () => ({ presentMessageMenu: vi.fn() }));
vi.mock("../messages/message-context-menu", () => ({
  MessageContextMenu: ({
    actions,
    children,
  }: {
    actions: Array<{ id: string }>;
    children?: ReactNode;
  }) => <section data-menu={actions.map((action) => action.id).join(",")}>{children}</section>,
}));
vi.mock("./message-bubble", () => ({ MessageBubble: () => <p data-bubble="" /> }));
vi.mock("../../lib/appearance/appearance", () => ({ mobileTokens: () => ({}) }));
vi.mock("../composer/reply-thumbnail", () => ({ ReplyThumbnail: () => null }));
vi.mock("../bots/bot-avatar", () => ({ BotAvatar: () => null }));
vi.mock("../native/native-symbol", () => ({ NativeSymbol: () => null }));
vi.mock("./time-separator", () => ({ TimeSeparator: () => null }));
vi.mock("./unread-divider", () => ({ UnreadDivider: () => null }));

let container: HTMLDivElement;
let root: ReturnType<typeof createRoot>;

beforeEach(() => {
  platform.OS = "ios";
  vi.mocked(presentMessageMenu).mockClear();
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
});

afterEach(() => {
  act(() => root.unmount());
  container.remove();
});

function renderRow(message: Partial<MobileMessage>, actions = {} as MessageRowActions) {
  const props = {
    message: {
      id: "m-1",
      seq: 2,
      role: "user",
      blocks: [],
      createdAt: new Date(0).toISOString(),
      ...message,
    } as MobileMessage,
    actions,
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
    markedUnread: false,
    replyAuthor: "Helper",
    waitingForUser: false,
    inGroup: false,
    columnWidth: 400,
    enableJump: false,
    index: 0,
    selecting: false,
    selected: false,
  } satisfies ComponentProps<typeof MessageRow>;
  act(() => root.render(<MessageRow {...props} />));
}

it("opens the message menu, not the source, on a long press of a quote-only reply's lines", () => {
  platform.OS = "android";
  const jump = vi.fn();
  renderRow(
    {
      replyToMessageId: "parent",
      replyQuote: "Selected excerpt",
      extraReplyQuotes: [{ messageId: "other", role: "bot", text: "Second excerpt" }],
    },
    { jump } as unknown as MessageRowActions,
  );
  const lines = container.querySelectorAll("section[data-menu] button");
  expect(lines).toHaveLength(2);
  for (const line of lines)
    act(() => line.dispatchEvent(new MouseEvent("contextmenu", { bubbles: true })));
  expect(presentMessageMenu).toHaveBeenCalledTimes(2);
  expect(jump).not.toHaveBeenCalled();
});
