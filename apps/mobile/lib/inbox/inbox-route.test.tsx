// @vitest-environment ctrl-dom

import type { CSSProperties, ReactNode } from "react";
import { act, createElement } from "react";
import type { Root } from "react-dom/client";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { inboxHeaderPaddingTop } from "../../components/inbox/inbox-styles";
import { PickChatPane } from "../../components/inbox/pick-chat-pane";
import { resetI18nForTests } from "../i18n/i18n";
import { useInboxHeader } from "./use-inbox-header";

type HeaderItem = {
  sharesBackground?: boolean;
  label: string;
  accessibilityLabel: string;
  onPress: () => void;
  menu?: { items: Array<{ onPress: () => void }> };
};
/** The header options these tests read back from the mocked navigation. */
type HeaderOptions = {
  headerShown?: boolean;
  headerTransparent?: boolean;
  headerStyle?: { backgroundColor: string };
  unstable_headerRightItems?: () => HeaderItem[];
};

const home = vi.hoisted(() => ({
  options: {} as HeaderOptions,
  setOptions: vi.fn(),
  push: vi.fn(),
  insets: { top: 20, bottom: 30, left: 0, right: 12 },
  inboxShown: true,
}));
const { styled } = vi.hoisted(() => ({
  styled:
    (tag: string) =>
    ({ children, style }: { children?: ReactNode; style?: CSSProperties | CSSProperties[] }) =>
      createElement(tag, { style: Object.assign({}, ...[style].flat()) }, children),
}));

vi.mock("react-native", () => ({
  Platform: { OS: "ios" },
  StyleSheet: { create: <T,>(styles: T) => styles },
  Text: styled("span"),
  View: styled("div"),
}));
vi.mock("expo-router", () => {
  const navigation = { setOptions: home.setOptions };
  const router = { push: home.push };
  return { useNavigation: () => navigation, useRouter: () => router };
});
vi.mock("react-native-safe-area-context", () => ({ useSafeAreaInsets: () => home.insets }));
vi.mock("../appearance/material-icons", () => ({ materialIcons: {} }));
vi.mock("../appearance/appearance", () => ({ mobileTokens: () => ({}) }));
vi.mock("../native/native", () => ({
  native: { page: "white", secondaryLabel: "gray" },
  useThemedStyles: (factory: () => unknown) => factory(),
}));
vi.mock("../layout/split-view", () => ({ useSplitView: () => ({ inboxShown: home.inboxShown }) }));
vi.mock("../../components/native/glass-surface", () => ({
  GlassSurface: styled("div"),
}));
vi.mock("../../components/thread/header/chat-route-header", () => ({
  ShowChatsButton: () => createElement("button", { type: "button", "aria-label": "Show chats" }),
}));

const toggleActivityMode = vi.fn();
const runCreateAction = vi.fn();

function Inbox({ embedded = false }: { embedded?: boolean }) {
  useInboxHeader({
    nativeHeader: !embedded,
    ready: true,
    hasSession: true,
    activityMode: false,
    toggleActivityMode,
    runCreateAction,
  });
  return <p>{embedded ? "Embedded inbox" : "Compact inbox"}</p>;
}

let root: Root;
let container: HTMLDivElement;

beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  home.options = { headerShown: false };
  home.setOptions.mockReset();
  home.setOptions.mockImplementation((next: HeaderOptions) => {
    home.options = { ...home.options, ...next };
  });
  home.push.mockReset();
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
});

afterEach(() => {
  act(() => root.unmount());
  container.remove();
  vi.unstubAllGlobals();
});

it.each([false, true])(
  "hides the index header on every unfold and restores compact controls (initial split: %s)",
  (initialSplit) => {
    for (const split of [initialSplit, false, true, false, true]) {
      // The index route shows the placeholder on a split window and the compact inbox otherwise;
      // the chat list beside the placeholder is embedded and has no navigation bar.
      act(() =>
        root.render(
          split ? (
            <>
              <Inbox embedded />
              <PickChatPane />
            </>
          ) : (
            <Inbox />
          ),
        ),
      );
      expect(home.options.headerShown).toBe(!split);
      if (!split) {
        expect(home.options.headerTransparent).toBe(true);
        expect(home.options.headerStyle).toEqual({ backgroundColor: "transparent" });
        const right = home.options.unstable_headerRightItems?.() ?? [];
        expect(right.map((item) => item.accessibilityLabel)).toEqual([
          "Activity",
          "Search",
          "Create",
        ]);
        // Activity and search share a capsule; create has its own glass.
        expect(right.map((item) => item.sharesBackground)).toEqual([undefined, undefined, false]);
      }
    }
  },
);

it("leaves the navigation bar alone from the embedded inbox", () => {
  act(() => root.render(<Inbox embedded />));
  expect(container.textContent).toBe("Embedded inbox");
  expect(home.setOptions).not.toHaveBeenCalled();
});

it("wires the compact header items to their actions", () => {
  act(() => root.render(<Inbox />));
  const [activity, search, create] = home.options.unstable_headerRightItems?.() ?? [];
  search?.onPress();
  activity?.onPress();
  for (const item of create?.menu?.items ?? []) item.onPress();
  expect(home.push.mock.calls).toEqual([["/search"]]);
  expect(toggleActivityMode).toHaveBeenCalledOnce();
  expect(runCreateAction.mock.calls).toEqual([["bot"], ["group"], ["section"], ["space"]]);
});

it("shows a translated, safe-area-centred placeholder only in the split pane", () => {
  resetI18nForTests("nl");
  act(() => root.render(<PickChatPane />));
  expect(container.textContent).toBe("Kies een chat");
  resetI18nForTests();
  const pane = container.firstElementChild as HTMLElement;
  expect(pane.style.alignItems).toBe("center");
  expect(pane.style.justifyContent).toBe("center");
  expect(pane.style.paddingTop).toBe("20px");
  expect(pane.style.paddingBottom).toBe("30px");
  expect(pane.style.paddingRight).toBe("12px");
  expect(container.querySelector("span")!.style.color).toBe("gray");
});

it("offers to show the hidden chat list from the empty pane and respects expanded top insets", () => {
  act(() => root.render(<PickChatPane />));
  expect(container.querySelector('[aria-label="Show chats"]')).toBeNull();
  home.inboxShown = false;
  home.insets = { top: 59, bottom: 30, left: 0, right: 12 };
  act(() => root.render(<PickChatPane />));
  const button = container.querySelector('[aria-label="Show chats"]');
  expect(button).not.toBeNull();
  expect((button!.parentElement as HTMLElement).style.top).toBe("61px");
  home.inboxShown = true;
  home.insets = { top: 20, bottom: 30, left: 0, right: 12 };
});

it("aligns the embedded iOS sidebar header with the native navigation bar", () => {
  expect(inboxHeaderPaddingTop(24, true, true)).toBe(26);
  expect(inboxHeaderPaddingTop(59, true, true)).toBe(26);
  expect(inboxHeaderPaddingTop(0, true, true)).toBe(2);
  expect(inboxHeaderPaddingTop(24, true, false)).toBe(32);
  expect(inboxHeaderPaddingTop(24, false, true)).toBe(32);
});
