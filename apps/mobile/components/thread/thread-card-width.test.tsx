// @vitest-environment ctrl-dom

import { i18n } from "@lingui/core";
import type { MessageBlock } from "@rakazo/contracts";
import { separateAskAnswers } from "@rakazo/core";
import type { ComponentProps, ReactNode, Ref } from "react";
import { act, createContext } from "react";
import type { Root } from "react-dom/client";
import { createRoot } from "react-dom/client";
import { Linking } from "react-native";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type * as Api from "../../lib/api/api";
import type { MobileMessage } from "../../lib/api/mobile-types";

vi.mock("react-native", async () => {
  const { createElement, useImperativeHandle } = await import("react");
  const flatten = (style: unknown): Record<string, unknown> =>
    Array.isArray(style)
      ? Object.assign({}, ...style.map(flatten))
      : ((style as Record<string, unknown>) ?? {});
  const element =
    (tag: string) =>
    ({
      children,
      style,
      onLayout,
      onPress,
      onLongPress,
      numberOfLines,
      disabled,
      accessibilityActions,
      onAccessibilityAction,
      accessibilityState,
      accessibilityRole,
      accessibilityLabel,
      ref,
    }: {
      children?: ReactNode;
      style?: unknown;
      onLayout?: () => void;
      onPress?: () => void;
      onLongPress?: () => void;
      numberOfLines?: number;
      disabled?: boolean;
      accessibilityActions?: readonly { name: string }[];
      onAccessibilityAction?: (event: { nativeEvent: { actionName: string } }) => void;
      accessibilityState?: { expanded?: boolean; selected?: boolean };
      accessibilityRole?: string;
      accessibilityLabel?: string;
      ref?: Ref<unknown>;
    }) => {
      useImperativeHandle(ref, () => ({
        measureInWindow: (done: (...values: number[]) => void) => done(20, 100, 307, 200),
      }));
      return createElement(
        tag,
        {
          "data-style": JSON.stringify(flatten(style)),
          "data-has-layout": onLayout ? "true" : undefined,
          onDoubleClick: onLayout,
          "data-number-of-lines": numberOfLines,
          "aria-expanded": accessibilityState?.expanded,
          "aria-pressed": accessibilityState?.selected || undefined,
          disabled,
          "data-actions": accessibilityActions?.map((action) => action.name).join(" "),
          role: accessibilityRole,
          "aria-label": accessibilityLabel,
          onClick: onPress,
          // A View has no press handlers, so a long press on one does nothing.
          onContextMenu: tag === "div" ? undefined : onLongPress,
          // Stands in for an assistive-technology action: the key names the action.
          onKeyDown:
            onAccessibilityAction &&
            ((event: KeyboardEvent) =>
              onAccessibilityAction({ nativeEvent: { actionName: event.key } })),
        },
        children,
      );
    };
  return {
    ActivityIndicator: () => createElement("span", { role: "progressbar" }),
    Alert: { alert: vi.fn() },
    I18nManager: { isRTL: false },
    Image: ({ source, onError }: { source: { uri: string }; onError?: () => void }) =>
      createElement("img", { src: source.uri, onError }),
    ScrollView: ({
      children,
      horizontal,
      snapToInterval,
      decelerationRate,
      showsHorizontalScrollIndicator,
      style,
      contentContainerStyle,
    }: {
      children?: ReactNode;
      horizontal?: boolean;
      snapToInterval?: number;
      decelerationRate?: string;
      showsHorizontalScrollIndicator?: boolean;
      style?: unknown;
      contentContainerStyle?: unknown;
    }) =>
      createElement(
        "section",
        {
          "data-snap": JSON.stringify({
            horizontal,
            snapToInterval,
            decelerationRate,
            showsHorizontalScrollIndicator,
          }),
          "data-style": JSON.stringify(flatten(style)),
          "data-content-style": JSON.stringify(flatten(contentContainerStyle)),
        },
        children,
      ),
    Appearance: { getColorScheme: () => "light", addChangeListener: () => ({ remove() {} }) },
    Linking: { openURL: vi.fn().mockResolvedValue(undefined) },
    Platform: { OS: "ios", select: (options: { ios?: unknown }) => options.ios },
    Pressable: element("button"),
    StyleSheet: { create: <T,>(styles: T) => styles },
    Text: element("span"),
    TextInput: element("input"),
    View: element("div"),
    useWindowDimensions: () => ({ width: 393, height: 852, scale: 1, fontScale: 1 }),
  };
});

vi.mock("react-native-reanimated", async () => {
  const { View } = await import("react-native");
  return {
    default: { View },
    useAnimatedStyle: (style: () => unknown) => style(),
    useReducedMotion: () => true,
    useSharedValue: (value: number) => ({ value }),
    withTiming: (value: number) => value,
  };
});

vi.mock("../../lib/notifications/live-notifications", () => ({ resumeLiveNotifications: vi.fn() }));
vi.mock("../../lib/api/network-cache", () => ({ clearNetworkCache: vi.fn() }));
vi.mock("../../lib/artifacts/artifact-open", () => ({
  openMobileArtifact: vi.fn(),
  textMobileArtifact: async () => "<p>Example app</p>",
}));

const appWebView = vi.hoisted(() =>
  vi.fn(
    (_props: {
      onMessage: (event: { nativeEvent: { data: string } }) => void;
      onRenderProcessGone?: () => void;
    }) => null,
  ),
);
vi.mock("react-native-webview", () => ({ WebView: appWebView }));

vi.mock("../../lib/native/native", () => ({
  native: { fill: "fill", fillPressed: "fill-pressed" },
  useMobileTokens: () => ({}),
  useResolvedAppearance: () => "light",
}));

const linkConfirm = vi.hoisted(() => vi.fn());
const loadedImages = vi.hoisted(() => new Set<string>());

vi.mock("@rakazo/chat-ui/native", () => ({
  LinkFaviconsPausedContext: createContext(false),
  MarkdownLongPressContext: createContext(undefined),
  ChatMarkdown: ({ children }: { children: string }) => <p>{children}</p>,
  withBlockMentions: <T,>(blocks: T) => blocks,
  useNativeLinkConfirm: () => linkConfirm,
  useLinkFavicon: () => ({ icon: null, unusable: () => undefined }),
  // Most cases read as someone who turned on loading web images.
  RemoteImagesContext: createContext(true),
  remoteImageRenders: (href: string, loadRemote: boolean) => loadRemote || loadedImages.has(href),
  markRemoteImageLoaded: (href: string) => loadedImages.add(href),
}));

vi.mock("../messages/message-caption", () => ({
  MessageCaption: ({ text }: { text: string }) => <span>{text}</span>,
}));
vi.mock("../bots/bot-avatar", () => ({ BotAvatar: () => <i /> }));
vi.mock("../native/native-symbol", () => ({
  NativeSymbol: ({ ios }: { ios: string }) => <i data-symbol={ios} />,
}));
vi.mock("../native/native-action-button", () => ({
  NativeActionButton: ({
    label,
    onPress,
    disabled,
    selected,
  }: {
    label: string;
    onPress?: () => void;
    disabled?: boolean;
    selected?: boolean;
  }) => (
    <button
      type="button"
      onClick={onPress}
      disabled={disabled}
      aria-pressed={selected || undefined}
    >
      {label}
    </button>
  ),
}));
// Cards this file doesn't exercise; each has its own tests.
vi.mock("./ask-block", () => ({ AskBlock: () => null }));
vi.mock("../cards/AppConnectCard", () => ({ AppConnectCard: () => null }));
vi.mock("expo-clipboard", () => ({ setStringAsync: vi.fn() }));
vi.mock("../integrations/plugin-icon", () => ({ PluginIcon: () => null }));
vi.mock("../cards/PhoneCallCard", () => ({ PhoneCallCard: () => null }));
vi.mock("./routine-event-row", () => ({ RoutineEventRows: () => null }));
vi.mock("../media/audio-attachment", () => ({ AudioAttachment: () => null }));
vi.mock("../cards/ChoiceCard", () => ({ ChoiceCard: () => null }));
vi.mock("../cards/ImportSetupCard", () => ({ ImportSetupCard: () => null }));
vi.mock("../cards/ComputerCard", () => ({ ComputerCard: () => null }));
vi.mock("../../lib/pages/page-card", () => ({ PageCard: () => null }));
vi.mock("../media/inline-image-attachment", () => ({
  InlineImageAttachment: ({ name, onOpen }: { name: string; onOpen: () => void }) => (
    <button type="button" aria-label={name} onClick={onOpen} />
  ),
}));
vi.mock("../media/image-attachment-deck", () => ({
  ImageAttachmentDeck: ({
    images,
    onOpen,
  }: {
    images: { artifactId: string; name: string; mimeType: string }[];
    onOpen: (image: unknown, images: unknown[]) => void;
  }) => {
    const gallery = images.map(({ artifactId, name, mimeType }) => ({
      artifactId,
      name,
      mimeType,
    }));
    return (
      <button
        type="button"
        aria-label={images.map((image) => image.name).join(" ")}
        onClick={() => onOpen(gallery[0], gallery)}
      />
    );
  },
}));
vi.mock("../cards/change-undo", () => ({
  ChangeUndo: () => null,
  isUndoableChange: () => false,
}));

vi.mock("../../lib/api/api", async (original) => ({
  ...(await original<typeof Api>()),
  rpc: vi.fn(async () => ({ ok: true })),
}));

import { RemoteImagesContext } from "@rakazo/chat-ui/native";
import { SplitReplyBubblesContext } from "@rakazo/chat-ui/reply-bubbles";
import { rpc } from "../../lib/api/api";
import { ComposerOfferContext, subscribeComposerOffer } from "../../lib/composer/composer-offer";
import { ThreadColumnLayoutContext } from "../../lib/thread/scroll/thread-column";
import { ThreadReadOnlyContext } from "../../lib/thread/thread-read-only";
import { McpApprovalCard } from "../cards/McpApprovalCard";
import { MessageBubble } from "./message-bubble";

type BubbleProps = ComponentProps<typeof MessageBubble>;

function Bubble(props: Partial<BubbleProps> & Pick<BubbleProps, "message">) {
  return (
    <MessageBubble
      botId="bot-1"
      bots={[]}
      showBotSenderName={false}
      canAnswer={false}
      canDismiss={false}
      onAnswer={async () => undefined}
      onOpenBot={() => undefined}
      onOpenComputer={() => undefined}
      onPreviewFile={() => undefined}
      onPreviewImage={() => undefined}
      onOpenPeerChat={() => undefined}
      actionProps={{}}
      {...props}
    />
  );
}

const longQuestion =
  "Should I move the weekly planning notes into the shared folder and tell everyone on the project where to find them from now on?";

type CardStyle = { width?: unknown; maxWidth?: unknown };

function styleOf(element: Element | null | undefined): CardStyle {
  if (!element) throw new Error("missing card");
  return JSON.parse(element.getAttribute("data-style") ?? "{}");
}

describe("thread cards", () => {
  let container: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
    container = document.createElement("div");
    root = createRoot(container);
  });

  afterEach(() => {
    act(() => root.unmount());
    vi.unstubAllGlobals();
  });

  const helper = (agentId = "agent-1"): MessageBlock => ({
    kind: "subagent",
    agentId,
    name: agentId,
    status: "completed",
    task: "Check the plan",
  });
  const child: MessageBlock = {
    kind: "child_bot",
    botId: "child-1",
    name: "Planner",
    status: "created",
  };
  const cloud: MessageBlock = {
    kind: "cloud_agent",
    agentId: "cloud-1",
    url: "https://example.test/task",
    title: "Remote task",
    status: "finished",
  };
  const text = (value: string): MessageBlock => ({ kind: "text", text: value });

  const offered = vi.fn();
  function renderBlocks(blocks: MessageBlock[], overrides = {}, role: "bot" | "user" = "bot") {
    act(() =>
      root.render(
        <ComposerOfferContext value={offered}>
          <Bubble
            botId="bot-1"
            bots={[]}
            message={{ id: "message-1", role, blocks }}
            canAnswer={false}
            actionProps={{}}
            {...overrides}
          />
        </ComposerOfferContext>,
      ),
    );
  }

  it.each(["user", "bot"] as const)(
    "keeps %s image attachments outside the caption and file bubbles",
    (role) => {
      const onPreviewImage = vi.fn();
      renderBlocks(
        [
          text("Pictures"),
          { kind: "image", artifactId: "image-1", name: "photo.png", mimeType: "image/png" },
          { kind: "image", artifactId: "image-2", name: "screenshot.png", mimeType: "image/png" },
          {
            kind: "file",
            artifactId: "file-1",
            name: "notes.txt",
            mimeType: "text/plain",
            size: 10,
          },
        ],
        { onPreviewImage },
        role,
      );
      const outer = container.firstElementChild!;
      const deck = container.querySelector<HTMLButtonElement>(
        'button[aria-label="photo.png screenshot.png"]',
      )!;
      for (const frame of [deck.parentElement, outer]) {
        const style = styleOf(frame);
        expect(style).not.toHaveProperty("backgroundColor");
        expect(style).not.toHaveProperty("borderWidth");
        expect(style).not.toHaveProperty("paddingHorizontal");
        expect(style).not.toHaveProperty("paddingVertical");
      }
      expect(styleOf(outer.firstElementChild)).toMatchObject({
        borderRadius: 20,
        paddingHorizontal: 14,
        paddingVertical: 12,
      });
      expect(styleOf(outer.lastElementChild)).toMatchObject({
        borderRadius: 20,
        paddingHorizontal: 14,
        paddingVertical: 12,
      });
      act(() => deck.click());
      expect(onPreviewImage).toHaveBeenCalledWith(
        { artifactId: "image-1", name: "photo.png", mimeType: "image/png" },
        [
          { artifactId: "image-1", name: "photo.png", mimeType: "image/png" },
          { artifactId: "image-2", name: "screenshot.png", mimeType: "image/png" },
        ],
      );
    },
  );

  it("splits the bot caption without duplicating its quote or intercepting attachment taps", () => {
    const onPreviewFile = vi.fn();
    const onPreviewImage = vi.fn();
    const blocks: MessageBlock[] = [
      text("First\n\nSecond"),
      { kind: "image", artifactId: "photo", name: "photo.png", mimeType: "image/png" },
      { kind: "file", artifactId: "notes", name: "notes.txt", mimeType: "text/plain", size: 12 },
    ];
    act(() =>
      root.render(
        <SplitReplyBubblesContext value={true}>
          <Bubble
            message={{ id: "reply", role: "bot", blocks }}
            quoteLines={<aside>Quote</aside>}
            actionProps={{ accessibilityActions: [{ name: "reply" }] }}
            onPreviewImage={onPreviewImage}
            onPreviewFile={onPreviewFile}
          />
        </SplitReplyBubblesContext>,
      ),
    );
    const captions = container.querySelectorAll('div[data-actions="reply"]');
    expect([...captions].map((caption) => caption.textContent?.trim())).toEqual([
      "First",
      "Second",
    ]);
    expect(container.querySelectorAll("aside")).toHaveLength(1);
    act(() =>
      container.querySelector<HTMLButtonElement>('button[aria-label="photo.png"]')!.click(),
    );
    expect(onPreviewImage).toHaveBeenCalledWith(expect.objectContaining({ artifactId: "photo" }));
    const file = [...container.querySelectorAll("button")].find((button) =>
      button.textContent?.includes("notes.txt"),
    );
    act(() => file!.click());
    expect(onPreviewFile).toHaveBeenCalledWith("notes");
  });

  it.each([
    [
      "helper then text",
      [helper(), text("Ship Flow B")],
      ["agent-1CompletedCheck the plan", "Ship Flow B"],
    ],
    ["text around a child", [text("Before"), child, text("After")], ["Before", "Planner", "After"]],
    ["cloud then text", [cloud, text("Cloud result")], ["Remote taskfinished", "Cloud result"]],
    [
      "two helpers",
      [helper(), helper("agent-2")],
      ["agent-1CompletedCheck the plan", "agent-2CompletedCheck the plan"],
    ],
  ])("renders %s in block order", (_, blocks, expected) => {
    renderBlocks(blocks as MessageBlock[]);
    expect([...container.firstElementChild!.children].map((piece) => piece.textContent)).toEqual(
      expected,
    );
    expect(styleOf(container.firstElementChild)).toMatchObject({ gap: 8, width: "100%" });
  });

  it("keeps text around an MCP app card when its Android renderer exits", async () => {
    await act(async () => {
      root.render(
        <Bubble
          message={{
            id: "message-1",
            role: "bot",
            blocks: [
              text("Before the app"),
              {
                kind: "app",
                artifactId: "app-1",
                server: "Example app",
                tool: "search",
                toolArguments: {},
                toolResult: {},
              },
              text("After the app"),
            ],
          }}
        />,
      );
    });

    const renderer = appWebView.mock.lastCall?.[0];
    expect(renderer).toBeDefined();
    act(() =>
      renderer?.onMessage({
        nativeEvent: {
          data: JSON.stringify({
            type: "rakazo-app:view",
            message: { jsonrpc: "2.0", id: 1, method: "ui/initialize" },
          }),
        },
      }),
    );
    act(() => renderer?.onRenderProcessGone?.());

    expect([...container.firstElementChild!.children].map((piece) => piece.textContent)).toEqual([
      "Before the app",
      "After the app",
    ]);
  });

  it("draws a chart between its text, grows to fit it, and names it once its viewer keeps exiting", async () => {
    i18n.load("en", {});
    i18n.activate("en");
    vi.stubGlobal(
      "fetch",
      vi.fn(async (url: string) => new Response(`/* ${new URL(url).pathname} */`)),
    );
    await act(async () =>
      renderBlocks([
        text("Before"),
        {
          kind: "chart",
          name: "plot-1.png",
          spec: { title: "Sales by brand" },
          data: [{ brand: "A", sales: 3 }],
        },
        text("After"),
      ]),
    );
    const pieces = () =>
      [...container.firstElementChild!.children].map((piece) => piece.textContent);
    const viewer = () =>
      appWebView.mock.lastCall?.[0] as unknown as {
        source: { html: string };
        onMessage: (event: { nativeEvent: { data: string } }) => void;
        onRenderProcessGone: () => void;
      };
    await vi.waitFor(() =>
      expect(viewer()?.source.html).toContain("/* /api/v1/assets/chart-runtime.js */"),
    );
    expect(viewer().source.html).toContain('"brand":"A"');
    expect(pieces()).toEqual(["Before", "", "After"]);

    const report = (height: unknown) =>
      act(() =>
        viewer().onMessage({
          nativeEvent: { data: JSON.stringify({ type: "rakazo-chart:height", height }) },
        }),
      );
    const chart = () => styleOf(container.querySelector('[aria-label="Sales by brand"]'));
    report(588);
    expect(chart()).toMatchObject({ height: 588 });
    report("tall");
    expect(chart()).toMatchObject({ height: 588 });
    report(1e9);
    expect(chart()).toMatchObject({ height: 1280 });

    act(() => viewer().onRenderProcessGone());
    act(() => viewer().onRenderProcessGone());
    expect(pieces()).toEqual(["Before", "", "After"]);
    act(() => viewer().onRenderProcessGone());
    expect(pieces()).toEqual(["Before", "Sales by brandCould not render chart", "After"]);
  });

  it("folds an MCP app card away while its app reports no height", async () => {
    await act(async () => {
      root.render(
        <Bubble
          message={{
            id: "message-1",
            role: "bot",
            blocks: [
              text("Before the app"),
              {
                kind: "app",
                artifactId: "app-1",
                server: "Example app",
                tool: "search",
                toolArguments: {},
                toolResult: {},
              },
            ],
          }}
        />,
      );
    });

    const renderer = appWebView.mock.lastCall?.[0];
    const send = (message: object) =>
      act(() =>
        renderer?.onMessage({
          nativeEvent: {
            data: JSON.stringify({
              type: "rakazo-app:view",
              message: { jsonrpc: "2.0", ...message },
            }),
          },
        }),
      );
    const card = () => styleOf(container.firstElementChild?.children[1]);
    send({ id: 1, method: "ui/initialize" });

    send({ method: "ui/notifications/size-changed", params: { height: 0 } });
    expect(card()).toMatchObject({ height: 0, overflow: "hidden" });

    send({ method: "ui/notifications/size-changed", params: { height: 240 } });
    expect(card()).not.toHaveProperty("height");
  });

  it.each([helper(), cloud])("preserves a lone $kind card's width and padding", (block) => {
    renderBlocks([block]);
    expect(container.children).toHaveLength(1);
    expect(styleOf(container.firstElementChild)).toMatchObject({
      width: "100%",
      borderRadius: 18,
    });
    if (block.kind === "subagent") {
      expect(styleOf(container.querySelector("button[aria-expanded]"))).toMatchObject({
        paddingHorizontal: 16,
        paddingTop: 14,
        paddingBottom: 14,
        minHeight: 44,
      });
      expect(container.querySelector("[data-symbol='chevron.down']")).not.toBeNull();
      expect(container.querySelector("button[aria-expanded]")?.getAttribute("aria-expanded")).toBe(
        "false",
      );
    } else {
      expect(styleOf(container.firstElementChild)).toMatchObject({
        paddingHorizontal: 16,
        paddingVertical: 14,
      });
    }
  });

  it.each([
    ["no longer in the roster", child, []],
    ["deleted", { ...child, status: "deleted" }, [{ id: "child-1", name: "Planner" }]],
  ])("keeps a child bot's name without a link when it is %s", (_, block, bots) => {
    const onOpenBot = vi.fn();
    renderBlocks([block as MessageBlock], { bots, onOpenBot });
    const row = container.firstElementChild as HTMLElement;
    expect(row.textContent).toContain("Planner");
    expect(row.querySelector('[role="link"]')).toBeNull();
    act(() => {
      for (const span of row.querySelectorAll("span")) span.click();
    });
    expect(onOpenBot).not.toHaveBeenCalled();
  });

  it("keeps child navigation and long-press actions on each card and text piece", () => {
    const onOpenBot = vi.fn();
    const onLongPress = vi.fn();
    renderBlocks([helper(), child, text("After")], {
      bots: [{ id: "child-1", name: "Planner", color: "orange" }],
      onOpenBot,
      actionProps: { onLongPress },
    });
    const cards = [...container.firstElementChild!.children] as HTMLElement[];
    expect(cards).toHaveLength(3);
    act(() => cards[1]!.querySelector<HTMLElement>('[role="link"]')!.click());
    expect(onOpenBot).toHaveBeenCalledWith("child-1", "Planner");
    act(() =>
      cards.forEach((card) => {
        const target = card.tagName === "DIV" ? card.querySelector("button")! : card;
        target.dispatchEvent(new MouseEvent("contextmenu", { bubbles: true }));
      }),
    );
    expect(onLongPress).toHaveBeenCalledTimes(3);
  });

  it("keeps contiguous text in the normal bubble and leaves text-only messages unchanged", () => {
    renderBlocks([helper(), text("First"), text("Second")]);
    expect([...container.firstElementChild!.children].map((piece) => piece.textContent)).toEqual([
      "agent-1CompletedCheck the plan",
      "First\nSecond",
    ]);
    renderBlocks([text("First"), text("Second")]);
    expect(container.children).toHaveLength(1);
    expect(container.textContent).toBe("First\nSecond");
    expect(container.querySelectorAll("button")).toHaveLength(1);
  });

  it("swipes the product cards one at a time without a scroll bar", () => {
    renderBlocks([
      {
        kind: "products",
        items: [{ title: "Kettle", images: ["https://img.example.test/k.png"] }],
      },
    ]);
    // A 393pt screen: cards are 60% of it, 236pt, with a 12pt gap.
    expect(JSON.parse(container.querySelector("section")!.getAttribute("data-snap")!)).toEqual({
      horizontal: true,
      snapToInterval: 248,
      decelerationRate: "fast",
      showsHorizontalScrollIndicator: false,
    });
  });

  it("sizes product cards to the chat column and stops their bleed before a side rail", () => {
    act(() =>
      root.render(
        <ThreadColumnLayoutContext.Provider
          value={{ columnWidth: 382, insets: { left: 0, right: 40 } }}
        >
          <ComposerOfferContext value={offered}>
            <Bubble
              botId="bot-1"
              bots={[]}
              message={{
                id: "message-1",
                role: "bot",
                blocks: [
                  {
                    kind: "products",
                    items: [{ title: "Kettle", images: ["https://img.example.test/k.png"] }],
                  },
                ],
              }}
              canAnswer={false}
              actionProps={{}}
            />
          </ComposerOfferContext>
        </ThreadColumnLayoutContext.Provider>,
      ),
    );
    const frame = container.querySelector<HTMLElement>('[data-has-layout="true"]')!;
    act(() => frame.dispatchEvent(new MouseEvent("dblclick", { bubbles: true })));
    // 382pt column -> 229pt card + 12pt gap = 241pt snap.
    expect(JSON.parse(container.querySelector("section")!.getAttribute("data-snap")!)).toEqual({
      horizontal: true,
      snapToInterval: 241,
      decelerationRate: "fast",
      showsHorizontalScrollIndicator: false,
    });
    // Window width 393, rail inset 40 -> rightSafeEdge 353; measured x=20, w=307 -> bleed 26 (not 66 into the rail).
    expect(styleOf(container.querySelector("section"))).toMatchObject({ marginEnd: -26 });
    expect(
      JSON.parse(container.querySelector("section")!.getAttribute("data-content-style") ?? "{}"),
    ).toMatchObject({ paddingEnd: 26 });
  });

  it("shows every detail on a product card, including a zero rating", () => {
    i18n.load("en", {});
    i18n.activate("en");
    renderBlocks([
      {
        kind: "products",
        items: [
          {
            title: "Kettle",
            href: "https://www.shop.example.test/kettle",
            images: ["https://img.example.test/k.png"],
            price: "$32",
            badge: "Top rated",
            rating: 0,
            reviews: 0,
          },
        ],
      },
    ]);
    const card = container.querySelector('[role="link"]')!;
    for (const detail of ["Kettle", "Top rated", "★ 0", "(0)", "$32", "shop.example.test"])
      expect(card.textContent).toContain(detail);
    expect(card.querySelector('[aria-label="Rated 0 out of 5"]')).not.toBeNull();
    expect(card.querySelector('[aria-label="0 reviews"]')).not.toBeNull();
  });

  it("opens a hotel booking draft in the chat without following the link", () => {
    i18n.load("en", {});
    i18n.activate("en");
    offered.mockClear();
    renderBlocks([
      {
        kind: "products",
        items: [
          {
            title: "Park Hotel",
            isHotel: true,
            href: "https://stay.example.test/park",
            images: [],
            variant: "May 12–15, two guests",
          },
        ],
      },
    ]);
    const book = [...container.querySelectorAll("button")].find(
      (button) => button.textContent === "Book",
    );
    act(() => book!.click());
    expect(offered).toHaveBeenCalledExactlyOnceWith(
      expect.stringContaining("May 12–15, two guests"),
    );
    expect(linkConfirm).not.toHaveBeenCalled();
  });

  const soldOut: MessageBlock = {
    kind: "products",
    items: [
      {
        title: "Kettle",
        href: "https://shop.example.test/kettle#top",
        images: ["https://img.example.test/k.png"],
        inStock: false,
        variant: "Matte black",
      },
    ],
  };

  it("offers a sold-out item's restock watch to the composer, outside its link", () => {
    i18n.load("en", {});
    i18n.activate("en");
    offered.mockClear();
    renderBlocks([soldOut]);
    const card = container.querySelector('[role="link"]')!;
    expect(card.textContent).toContain("Out of stock");
    expect(card.textContent).toContain("Matte black");
    const watch = [...container.querySelectorAll("button")].find(
      (button) => button.textContent === "Notify me",
    );
    expect(watch?.closest('[role="link"]')).toBeNull();
    act(() => watch!.click());
    expect(offered).toHaveBeenCalledExactlyOnceWith(
      'Notify me when "Kettle" (Matte black) is back in stock: https://shop.example.test/kettle',
    );
    expect(linkConfirm).not.toHaveBeenCalled();
  });

  it("keeps a side chat offer out of the same bot's main draft", () => {
    i18n.load("en", {});
    i18n.activate("en");
    const main = vi.fn();
    const side = vi.fn();
    const stop = subscribeComposerOffer("bot-1", main);
    try {
      act(() =>
        root.render(
          <ComposerOfferContext value={side}>
            <Bubble message={{ id: "message-1", role: "bot", blocks: [soldOut] }} />
          </ComposerOfferContext>,
        ),
      );
      const watch = [...container.querySelectorAll("button")].find(
        (button) => button.textContent === "Notify me",
      );
      act(() => watch!.click());
      expect(main).not.toHaveBeenCalled();
      expect(side).toHaveBeenCalledExactlyOnceWith(expect.stringContaining("Kettle"));
    } finally {
      stop();
    }
  });

  it("offers no restock watch in a chat the reader cannot write in", () => {
    act(() =>
      root.render(
        <ComposerOfferContext value={offered}>
          <ThreadReadOnlyContext.Provider value={true}>
            <Bubble message={{ id: "message-1", role: "bot", blocks: [soldOut] }} />
          </ThreadReadOnlyContext.Provider>
        </ComposerOfferContext>,
      ),
    );
    expect(container.textContent).toContain("Out of stock");
    expect(container.textContent).not.toContain("Notify me");
  });

  it("tries the next photo when one fails, then the store's letter", () => {
    renderBlocks([
      {
        kind: "products",
        items: [
          {
            title: "Kettle",
            store: "Shop",
            images: ["https://img.example.test/a.png", "https://img.example.test/b.png"],
          },
        ],
      },
    ]);
    const photo = () => container.querySelector("img");
    act(() => photo()!.dispatchEvent(new Event("error")));
    expect(photo()?.getAttribute("src")).toBe("https://img.example.test/b.png");
    act(() => photo()!.dispatchEvent(new Event("error")));
    expect(photo()).toBeNull();
    expect(container.querySelector("section")?.textContent).toMatch(/^SKettle/);
  });

  it("holds every product photo, a store's own host included, until Show photos", () => {
    i18n.load("en", {});
    i18n.activate("en");
    const shop = "https://m.media-amazon.com/images/I/flask.jpg";
    const held = ["https://img.example.test/held-a.png", "https://img.example.test/held-b.png"];
    const blocks: MessageBlock[] = [
      {
        kind: "products",
        items: [
          { title: "Kettle", images: [held[0]!] },
          { title: "Mug", images: [held[1]!] },
          { title: "Flask", images: [shop] },
        ],
      },
    ];
    act(() =>
      root.render(
        <RemoteImagesContext.Provider value={false}>
          <Bubble message={{ id: "message-1", role: "bot", blocks }} />
        </RemoteImagesContext.Provider>,
      ),
    );
    const photos = () => [...container.querySelectorAll("img")].map((image) => image.src);
    expect(photos()).toEqual([]);
    expect(container.querySelector("section")?.textContent).toMatch(/^K/);
    const show = [...container.querySelectorAll("button")].filter(
      (button) => button.textContent === "Show photos",
    );
    expect(show).toHaveLength(1);
    act(() => show[0]!.click());
    expect(photos()).toEqual([...held, shop]);
    expect(container.textContent).not.toContain("Show photos");

    // Photos the reader already chose stay loaded; when one fails, the card's next photo waits.
    const backups: MessageBlock = {
      kind: "products",
      items: [{ title: "Pot", images: [shop, "https://img.example.test/held-c.png"] }],
    };
    act(() =>
      root.render(
        <RemoteImagesContext.Provider value={false}>
          <Bubble message={{ id: "message-2", role: "bot", blocks: [backups] }} />
        </RemoteImagesContext.Provider>,
      ),
    );
    expect(photos()).toEqual([shop]);
    act(() => container.querySelector("img")!.dispatchEvent(new Event("error")));
    expect(photos()).toEqual([]);
    const backup = [...container.querySelectorAll("button")].find(
      (button) => button.textContent === "Show photos",
    );
    act(() => backup!.click());
    expect(photos()).toEqual(["https://img.example.test/held-c.png"]);
    // Once every photo has failed, nothing is left to show.
    act(() => container.querySelector("img")!.dispatchEvent(new Event("error")));
    expect(photos()).toEqual([]);
    expect(container.textContent).not.toContain("Show photos");
  });

  it("counts a single review in the singular", () => {
    i18n.load("en", {});
    i18n.activate("en");
    renderBlocks([
      {
        kind: "products",
        items: [{ title: "Kettle", images: ["https://img.example.test/k.png"], reviews: 1 }],
      },
    ]);
    expect(container.querySelector('[aria-label="1 review"]')).not.toBeNull();
  });

  it("offers the message actions on each product without hiding its link", () => {
    const onLongPress = vi.fn();
    const onAccessibilityAction = vi.fn();
    renderBlocks(
      [
        {
          kind: "products",
          items: [
            { title: "Kettle", images: ["https://img.example.test/k.png"] },
            {
              title: "Mug",
              href: "https://shop.example.test/mug",
              images: ["https://img.example.test/m.png"],
            },
          ],
        },
      ],
      {
        actionProps: {
          onLongPress,
          accessibilityActions: [{ name: "reply", label: "Reply" }],
          onAccessibilityAction,
        },
      },
    );
    const products = [...container.querySelectorAll('[data-actions="reply"]')];
    expect(products.map((product) => [product.getAttribute("role"), product.textContent])).toEqual([
      [null, "Kettle"],
      ["link", "MugSshop.example.test"],
    ]);
    act(() => {
      for (const product of products)
        product.dispatchEvent(new MouseEvent("contextmenu", { bubbles: true }));
    });
    expect(onLongPress).toHaveBeenCalledTimes(2);
    act(() => {
      for (const product of products)
        product.dispatchEvent(new KeyboardEvent("keydown", { key: "reply", bubbles: true }));
    });
    expect(onAccessibilityAction.mock.calls).toEqual([
      [{ nativeEvent: { actionName: "reply" } }],
      [{ nativeEvent: { actionName: "reply" } }],
    ]);
  });

  it("confirms a product link before opening it, wherever the card is pressed", () => {
    const href = "https://shop.example.test/kettle";
    renderBlocks([
      {
        kind: "products",
        items: [
          { title: "Kettle", href, price: "$32", images: ["https://img.example.test/k.png"] },
        ],
      },
    ]);
    const price = [...container.querySelectorAll("span")].find(
      (span) => span.textContent === "$32",
    );
    act(() => price!.click());
    expect(linkConfirm).toHaveBeenCalledWith(href);
  });

  it("keeps cloud links accessible alongside text", () => {
    const onLongPress = vi.fn();
    renderBlocks([cloud, text("After")], { actionProps: { onLongPress } });
    const link = container.querySelector('[role="link"]');
    expect(link?.getAttribute("aria-label")).toBe("Remote task: finished");
    act(() => (link as HTMLElement).click());
    expect(linkConfirm).toHaveBeenCalledWith("https://example.test/task");
    expect(Linking.openURL).not.toHaveBeenCalled();
    act(() => link!.dispatchEvent(new MouseEvent("contextmenu", { bubbles: true })));
    expect(onLongPress).toHaveBeenCalledTimes(1);
  });

  it("opens helpers independently and keeps each header in view through the toggle callback", () => {
    const onLongPress = vi.fn();
    const measurements: number[][] = [];
    const onHelperToggle = vi.fn((measure, toggle, opening) => {
      measure((...values: number[]) => measurements.push(values));
      toggle();
      expect(typeof opening).toBe("boolean");
    });
    const blocks = [
      { ...helper("first"), result: "First report" },
      text("Between"),
      { ...helper("second"), result: "Second report" },
    ] as MessageBlock[];
    renderBlocks(blocks, { onHelperToggle, actionProps: { onLongPress } });
    const headers = () => [...container.querySelectorAll<HTMLElement>("button[aria-expanded]")];
    expect(headers()).toHaveLength(2);
    expect(container.querySelectorAll("[data-symbol='chevron.down']")).toHaveLength(2);
    act(() => headers()[0]!.click());
    expect(headers().map((header) => header.getAttribute("aria-expanded"))).toEqual([
      "true",
      "false",
    ]);
    expect(container.textContent).toContain("First report");
    expect(container.textContent).not.toContain("Second report");
    expect(onHelperToggle.mock.calls[0]![2]).toBe(true);
    expect(measurements).toEqual([[100, 300]]);
    act(() => headers()[1]!.click());
    expect(container.textContent).toContain("Second report");
    act(() => headers()[0]!.click());
    expect(headers().map((header) => header.getAttribute("aria-expanded"))).toEqual([
      "false",
      "true",
    ]);
    expect(onHelperToggle.mock.calls[2]![2]).toBe(false);
    act(() => container.querySelector("p")!.click());
    expect(headers()[1]!.getAttribute("aria-expanded")).toBe("true");
    act(() =>
      container.querySelector("p")!.dispatchEvent(new MouseEvent("contextmenu", { bubbles: true })),
    );
    expect(onLongPress).toHaveBeenCalledTimes(1);
    act(() => root.unmount());
    root = createRoot(container);
    renderBlocks(blocks);
    expect(headers().map((header) => header.getAttribute("aria-expanded"))).toEqual([
      "false",
      "true",
    ]);
  });

  function renderAsk(
    ask: Partial<Extract<MessageBlock, { kind: "ask" }>>,
    canAnswer: boolean,
    separateAnswer?: string,
  ) {
    const message = {
      id: "message-1",
      role: "bot",
      blocks: [
        {
          kind: "ask",
          text: longQuestion,
          status: "pending",
          answerMessageId: "reply",
          actions: [
            { id: "yes", label: "Yes" },
            { id: "no", label: "No" },
          ],
          ...ask,
        },
      ],
    } as MobileMessage;
    act(() =>
      root.render(
        <Bubble
          botId="bot-1"
          bots={[]}
          message={message}
          canAnswer={canAnswer}
          separateAnswers={separateAskAnswers([
            message,
            { id: "reply", role: "user", blocks: [{ kind: "text", text: separateAnswer ?? "" }] },
          ]).get(message.id)}
          onAnswer={async () => undefined}
          actionProps={{}}
        />,
      ),
    );
    const question = [...container.querySelectorAll("span")].find(
      (span) => span.textContent === longQuestion,
    );
    // The title sits in a row beside the approval menu; the card is that row's parent.
    return question?.parentElement?.parentElement;
  }

  it("keeps one sender, quote and long-press target as a streamed reply gains bubbles", () => {
    const onLongPress = vi.fn();
    function renderReply(body: string, split = true) {
      act(() =>
        root.render(
          <SplitReplyBubblesContext value={split}>
            <Bubble
              message={{
                id: "progress:run",
                role: "bot",
                blocks: [{ kind: "progress", text: body }],
              }}
              botName="Planner"
              showBotSenderName
              quoteLines={<aside>Quote</aside>}
              actionProps={{ onLongPress, accessibilityActions: [{ name: "reply" }] }}
            />
          </SplitReplyBubblesContext>,
        ),
      );
    }
    renderReply("First\n\nSecond");
    const first = container.querySelector('[data-actions="reply"]');
    renderReply("First\n\nSecond\n\nThird");
    const captions = [...container.querySelectorAll('[data-actions="reply"]')];
    expect(captions.map((p) => p.textContent?.trim())).toEqual(["First", "Second", "Third"]);
    expect(captions[0]).toBe(first);
    expect(container.textContent?.match(/Planner/g)).toHaveLength(1);
    expect(container.querySelectorAll("aside")).toHaveLength(1);
    expect(container.querySelectorAll("button")).toHaveLength(1);
    act(() => captions[2]!.dispatchEvent(new MouseEvent("contextmenu", { bubbles: true })));
    expect(onLongPress).toHaveBeenCalledOnce();
    renderReply("First\n\nSecond\n\nThird", false);
    expect(container.querySelectorAll('[data-actions="reply"]')).toHaveLength(1);
    expect(container.querySelector('[data-actions="reply"]')?.textContent).toBe(
      "First\n\nSecond\n\nThird",
    );
  });

  it.each([false, true])(
    "keeps text passive when surface gestures are enabled: %s",
    (surfaceGestures) => {
      act(() =>
        root.render(
          <Bubble
            botId="bot-1"
            bots={[]}
            message={{ id: "text-1", role: "bot", blocks: [{ kind: "text", text: "Hello" }] }}
            canAnswer={false}
            onAnswer={async () => undefined}
            actionProps={{}}
            surfaceGestures={surfaceGestures}
          />,
        ),
      );
      expect(container.textContent).toBe("Hello");
      expect(container.querySelectorAll("button").length).toBe(surfaceGestures ? 0 : 1);
    },
  );

  it("keeps a custom choice answer unless a separate user message displays it", () => {
    const ask = { status: "answered" as const, answer: "A different plan" };
    expect(renderAsk(ask, false)?.textContent).toContain("A different plan");
    expect(renderAsk(ask, false, "A different plan")?.textContent).not.toContain(
      "A different plan",
    );
  });

  it("keeps a selected choice summary even when the user message repeats its id", () => {
    const card = renderAsk({ status: "answered", answer: "yes" }, false, "yes");
    expect(card?.textContent).toContain("Yes");
    expect(card?.textContent).not.toContain("Answered:");
    const buttons = [...container.querySelectorAll("button")];
    expect(buttons).toHaveLength(1);
    expect(buttons[0]?.disabled).toBe(true);
    expect(buttons[0]?.getAttribute("aria-pressed")).toBe("true");
  });

  // The iOS message menu hosts each bubble without a definite width, so a percentage width
  // resolves against the card's own cap instead of the message column and overflows the screen.
  it.each([
    ["expired", {}, false],
    ["answered", { status: "answered" as const, answer: "yes" }, false],
    ["active", {}, true],
    [
      "approval",
      {
        actions: [
          { id: "allow", label: "Allow once" },
          { id: "deny", label: "Deny" },
        ],
      },
      true,
    ],
  ])("bounds a long %s question card by its cap, not a percentage width", (_, ask, canAnswer) => {
    const card = renderAsk(ask, canAnswer);
    expect(card?.textContent).toContain(longQuestion);
    expect(styleOf(card)).toMatchObject({ maxWidth: 576 });
    expect(styleOf(card).width).toBeUndefined();
  });

  it("only routes opted-in question details to Markdown", () => {
    const detail = "The **total** is set.";
    for (const detailMarkdown of [true, undefined] as const) {
      renderAsk({ detail, detailFormat: "text", detailMarkdown }, true);
      const lines = [...container.querySelectorAll("p")].map((line) => line.textContent);
      expect(lines.includes(detail)).toBe(Boolean(detailMarkdown));
      expect(container.textContent).toContain(detail);
    }
  });

  it.each([
    ["an unmarked", undefined, undefined, 17],
    ["a text", "text" as const, undefined, 17],
    ["a code", "code" as const, "Menlo", 14],
    ["an unmarked approval", undefined, "Menlo", 14, "effect-1"],
    ["a text approval", "text" as const, undefined, 17, "effect-1"],
  ])(
    "sets %s question detail in its font",
    (_, detailFormat, fontFamily, fontSize, effectId?: string) => {
      const detail = "Tap one option, or reply in your own words.";
      renderAsk({ detail, detailFormat, approvalEffectId: effectId }, true);
      const line = [...container.querySelectorAll("span")].find(
        (span) => span.textContent === detail,
      );
      const style: { fontFamily?: string; fontSize?: number } = JSON.parse(
        line?.getAttribute("data-style") ?? "{}",
      );
      expect(style.fontFamily).toBe(fontFamily);
      expect(style.fontSize).toBe(fontSize);
    },
  );

  it("opens the previous instructions on a routine approval", () => {
    i18n.load("en", {});
    i18n.activate("en");
    const card = renderAsk(
      {
        approvalEffectId: "effect-1",
        routineUpdate: {
          changes: [{ field: "prompt", before: "Order ten", after: "Order five" }],
        },
        actions: [
          { id: "allow", label: "Allow once" },
          { id: "deny", label: "Deny" },
        ],
      },
      true,
    );
    const previous = [...card!.querySelectorAll("button")].find(
      (button) => button.textContent === "Previous instructions",
    );
    expect(card?.textContent).toContain("Order five");
    expect(card?.textContent).not.toContain("Order ten");
    act(() => previous!.click());
    expect(card?.textContent).toContain("Order ten");
  });

  it("bounds the MCP approval card the same way", () => {
    act(() =>
      root.render(
        <McpApprovalCard
          botId="bot-1"
          block={{
            kind: "mcp_approval",
            serverId: "server-1",
            name: "Example notes",
            transport: "streamable_http",
            endpoint: "https://mcp.example.test/a/very/long/endpoint/path/for/the/notes/server",
            needsOAuth: false,
            status: "pending",
          }}
        />,
      ),
    );
    const card = container.firstElementChild;
    expect(card?.textContent).toContain("Example notes");
    expect(styleOf(card)).toMatchObject({ maxWidth: 576 });
    expect(styleOf(card).width).toBeUndefined();
  });

  it("labels a running helper", () => {
    const message = {
      id: "running-message",
      role: "bot",
      blocks: [
        {
          kind: "subagent",
          agentId: "running-helper",
          name: "writer",
          task: longQuestion,
          status: "running",
        },
      ],
    } as MobileMessage;
    act(() => root.render(<Bubble botId="bot-1" bots={[]} message={message} actionProps={{}} />));
    expect(container.textContent).toContain("Running");
  });

  it("stops a background helper from its saved card, and shows it as stopped", async () => {
    const helper = (id: string, status: "running" | "failed", result?: string) =>
      ({
        id,
        role: "bot",
        botId: "bot-1",
        blocks: [{ kind: "subagent", agentId: id, name: "scout", task: "venues", status, result }],
      }) as MobileMessage;
    const stopButton = () =>
      [...container.querySelectorAll("button")].find((node) => node.textContent === "Stop");
    const show = (message: MobileMessage) =>
      act(() =>
        root.render(
          <Bubble botId="bot-1" sideThreadId="side" bots={[]} message={message} actionProps={{}} />,
        ),
      );
    show(helper("subagent:live", "running"));
    expect(stopButton()).toBeUndefined();
    show(helper("card-1", "running"));
    act(() => stopButton()?.click());
    await vi.waitFor(() =>
      expect(rpc).toHaveBeenCalledExactlyOnceWith(
        "threads/stopHelper",
        { botId: "bot-1", sideThreadId: "side", messageId: "card-1" },
        expect.anything(),
      ),
    );
    show(helper("card-1", "failed", "stopped"));
    expect(container.textContent).toContain("Stopped");
    expect(container.textContent).not.toContain("Failed");
    expect(stopButton()).toBeUndefined();
  });

  it.each([
    {
      label: "Decline",
      procedure: "threads/answerToolQuestion",
      block: {
        kind: "tool_question",
        status: "pending",
        question: { source: "Calendar", message: "Add this event?", fields: [] },
      },
    },
    {
      label: "Discard",
      procedure: "threads/answer",
      block: {
        kind: "ask",
        text: "Send this email?",
        status: "pending",
        actions: [{ id: "allow", label: "Allow" }],
        outgoingDraft: {
          source: "Gmail",
          values: { kind: "email", to: "ada@example.com", subject: "Notes", body: "Hello" },
          keys: { to: "to", subject: "subject", body: "body" },
        },
      },
    },
  ])("sends $label from a side chat's card to that chat", async ({ label, procedure, block }) => {
    const message = {
      id: "card-1",
      role: "bot",
      botId: "bot-1",
      runId: "run-1",
      blocks: [block],
    } as unknown as MobileMessage;
    act(() =>
      root.render(<Bubble sideThreadId="side" canAnswer message={message} actionProps={{}} />),
    );
    act(() =>
      [...container.querySelectorAll("button")].find((node) => node.textContent === label)?.click(),
    );
    await vi.waitFor(() =>
      expect(rpc).toHaveBeenCalledExactlyOnceWith(
        procedure,
        expect.objectContaining({ botId: "bot-1", sideThreadId: "side", messageId: "card-1" }),
        expect.anything(),
      ),
    );
  });

  it("folds a helper card to one line of the task until it is pressed, across its saved message", () => {
    const message = {
      id: "message-1",
      role: "bot",
      blocks: [
        {
          kind: "subagent",
          agentId: "agent-1",
          name: "writer",
          task: longQuestion,
          status: "completed",
          result: "A long report",
        },
      ],
    } as MobileMessage;
    const onLongPress = vi.fn();
    act(() =>
      root.render(
        <Bubble botId="bot-1" bots={[]} message={message} actionProps={{ onLongPress }} />,
      ),
    );
    const card = () => container.querySelector("button[aria-expanded]");
    expect(container.querySelector("[data-symbol='chevron.down']")).not.toBeNull();
    expect(container.textContent).toContain("Completed");
    act(() => card()?.dispatchEvent(new MouseEvent("contextmenu", { bubbles: true })));
    expect(onLongPress).toHaveBeenCalled();
    const task = () =>
      [...container.querySelectorAll("span")].find((span) => span.textContent === longQuestion);
    expect(card()?.getAttribute("aria-expanded")).toBe("false");
    expect(task()?.getAttribute("data-number-of-lines")).toBe("1");
    expect(container.textContent).not.toContain("A long report");

    act(() => (card() as HTMLElement).click());
    expect(card()?.getAttribute("aria-expanded")).toBe("true");
    expect(task()?.hasAttribute("data-number-of-lines")).toBe(false);
    expect(container.textContent).toContain("A long report");

    onLongPress.mockClear();
    act(() =>
      container.querySelector("p")?.dispatchEvent(new MouseEvent("contextmenu", { bubbles: true })),
    );
    expect(onLongPress).toHaveBeenCalledTimes(1);
    act(() => container.querySelector("p")?.click());
    expect(card()?.getAttribute("aria-expanded")).toBe("true");

    // The saved message replaces the live card under a new id; the card stays open.
    const saved = { ...message, id: "message-2" };
    act(() =>
      root.render(<Bubble key="saved" botId="bot-1" bots={[]} message={saved} actionProps={{}} />),
    );
    expect(card()?.getAttribute("aria-expanded")).toBe("true");

    act(() => (card() as HTMLElement).click());
    expect(card()?.getAttribute("aria-expanded")).toBe("false");
    expect(container.textContent).not.toContain("A long report");
  });
});
