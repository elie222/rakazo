// @vitest-environment ctrl-dom

import type { ComponentProps, ReactNode } from "react";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { MobileSnapshot } from "../../lib/api/mobile-types";

vi.mock("../../lib/native/haptics", () => ({
  hapticImpact: vi.fn(),
  hapticSelection: vi.fn(),
  hapticSuccess: vi.fn(),
}));

const surfaces = vi.hoisted(() => [] as Record<string, unknown>[]);

vi.mock("react-native", () => ({
  Alert: { alert: vi.fn() },
  Appearance: { getColorScheme: () => "dark", addChangeListener: () => ({ remove() {} }) },
  Linking: { openURL: vi.fn() },
  Platform: { OS: "ios", select: (options: { ios?: unknown }) => options.ios },
  Pressable: ({ children, ...props }: { children?: unknown }) => {
    surfaces.push(props);
    return <button type="button">{children as never}</button>;
  },
  StyleSheet: { create: <T,>(styles: T) => styles },
  I18nManager: { isRTL: false },
  useWindowDimensions: () => ({ fontScale: 1 }),
  Text: ({ children }: { children?: ReactNode }) => <span>{children}</span>,
  TextInput: "input",
  View: ({ children }: { children?: ReactNode }) => <div>{children}</div>,
}));

vi.mock("react-native-reanimated", () => ({
  default: { View: "div" },
  useAnimatedStyle: (style: () => unknown) => style(),
  useReducedMotion: () => true,
  useSharedValue: (value: number) => ({ value }),
  withTiming: (value: number) => value,
}));

vi.mock("../../lib/notifications/live-notifications", () => ({ resumeLiveNotifications: vi.fn() }));
vi.mock("../../lib/api/network-cache", () => ({ clearNetworkCache: vi.fn() }));
vi.mock("../../lib/artifacts/artifact-open", () => ({ openMobileArtifact: vi.fn() }));
vi.mock("../../lib/native/native", () => ({ native: {}, useResolvedAppearance: () => "dark" }));

const markdown = vi.hoisted(() => vi.fn());
vi.mock("react-native-enriched-markdown", () => ({
  EnrichedMarkdownText: (props: { markdown: string }) => {
    markdown(props);
    return <span>{props.markdown}</span>;
  },
}));
vi.mock("../cards/ComputerCard", () => ({
  ComputerCard: ({ onOpen }: { onOpen: () => void }) => {
    onOpen();
    return null;
  },
}));
// Cards this file doesn't exercise; each has its own tests.
vi.mock("./ask-block", () => ({ AskBlock: () => null }));
vi.mock("../cards/AskActions", () => ({ AskActions: () => null }));
vi.mock("../cards/AppConnectCard", () => ({ AppConnectCard: () => null }));
vi.mock("../cards/PhoneCallCard", () => ({ PhoneCallCard: () => null }));
vi.mock("./routine-event-row", () => ({ RoutineEventRows: () => null }));
vi.mock("../media/audio-attachment", () => ({ AudioAttachment: () => null }));
vi.mock("../bots/bot-avatar", () => ({ BotAvatar: () => null }));
vi.mock("../cards/ChoiceCard", () => ({ ChoiceCard: () => null }));
vi.mock("../cards/ImportSetupCard", () => ({ ImportSetupCard: () => null }));
vi.mock("../media/inline-image-attachment", () => ({ InlineImageAttachment: () => null }));
vi.mock("../components/instruction-undo", () => ({ InstructionUndo: () => null }));
vi.mock("../cards/McpApprovalCard", () => ({ McpApprovalCard: () => null }));
vi.mock("../native/native-symbol", () => ({ NativeSymbol: () => null }));
vi.mock("../../lib/pages/page-card", () => ({ PageCard: () => null }));
vi.mock("./mcp-app-card", () => ({ McpAppCard: () => null }));
vi.mock("../messages/chart-card", () => ({ ChartCard: () => null }));

import { ArchivedReplyBots } from "../../lib/messages/message-mentions";
import { MessageBubble } from "./message-bubble";
import { QuoteLines } from "./reply-line";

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

type SurfaceProps = {
  accessible?: boolean;
  accessibilityActions?: { name: string; label?: string }[];
  onAccessibilityAction?: (event: { nativeEvent: { actionName: string } }) => void;
};

describe("bots named in a message", () => {
  let container: HTMLDivElement;
  const onOpenBot = vi.fn();
  const forwarded = vi.fn();
  const members = [
    { botId: "bot-ada", name: "Ada", color: "#112233" },
    { botId: "bot-ben", name: "Ben", color: "#445566" },
  ] as NonNullable<MobileSnapshot["members"]>;
  beforeEach(() => {
    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
    surfaces.length = 0;
    onOpenBot.mockClear();
    forwarded.mockClear();
    container = document.createElement("div");
    document.body.append(container);
  });
  afterEach(() => {
    container.remove();
    vi.unstubAllGlobals();
  });
  function surface(text: string, role: "user" | "bot" = "user", direct = false) {
    const root = createRoot(container);
    act(() =>
      root.render(
        <Bubble
          groupId={direct ? undefined : "group"}
          members={direct ? undefined : members}
          bots={members.map(({ botId, ...bot }) => ({ ...bot, id: botId })) as BubbleProps["bots"]}
          onOpenBot={onOpenBot}
          message={{ id: "message", role, blocks: [{ kind: "text", text }] }}
          actionProps={{
            accessibilityActions: [{ name: "reply", label: "Reply" }],
            onAccessibilityAction: forwarded,
          }}
        />,
      ),
    );
    act(() => root.unmount());
    return surfaces.find((props) => props.accessible) as SurfaceProps | undefined;
  }
  const action = (actionName: string) => ({ nativeEvent: { actionName } });

  it("opens a tagged bot from a direct reply's list, prose and VoiceOver actions", () => {
    const root = createRoot(container);
    const text = "- @Design Lead — layout\n\nAsk _@design lead_ and `@Lee`.";
    const bots = [
      { id: "design", name: "Design Lead", color: "#112233" },
      { id: "lee", name: "Lee", color: "#445566" },
    ] as BubbleProps["bots"];
    act(() =>
      root.render(
        <Bubble
          bots={bots}
          onOpenBot={onOpenBot}
          message={{ id: "message", role: "bot", blocks: [{ kind: "text", text }] }}
        />,
      ),
    );
    const { markdown: source, onLinkPress } = markdown.mock.lastCall![0];
    const tags = [...source.matchAll(/\[(@[^\]]+)\]\((rakazo-mention:[^)]+)\)/g)];
    expect(tags.map((tag) => tag[1])).toEqual(["@Design Lead", "@design lead"]);
    onLinkPress({ url: "rakazo-mention:lee" });
    expect(onOpenBot).not.toHaveBeenCalled();
    for (const tag of tags) onLinkPress({ url: tag[2] });
    const surface = surfaces.find((props) => props.accessible) as SurfaceProps;
    expect(surface.accessibilityActions).toEqual([
      { name: "open-bot:design", label: "Open Design Lead" },
    ]);
    surface.onAccessibilityAction!(action("open-bot:design"));
    expect(onOpenBot.mock.calls).toEqual(Array(3).fill(["design", "Design Lead"]));
    act(() => root.unmount());
  });

  it("keeps unknown, ambiguous and archived names, code and links out of navigation", () => {
    const root = createRoot(container);
    const text =
      "\\@Ada @Unknown @Lee West @Old @everyone `@Ada` [@Ada](page:notes) https://example.test/@Ada\n\n```\n@Ada\n```";
    const bots = [
      { id: "ada", name: "Ada" },
      { id: "lee", name: "Lee" },
      { id: "one", name: "Lee West" },
      { id: "other", name: "LEE WEST" },
      { id: "old", name: "Old", archivedAt: "2026-01-01" },
    ] as BubbleProps["bots"];
    act(() =>
      root.render(
        <Bubble
          bots={bots}
          message={{ id: "message", role: "bot", blocks: [{ kind: "text", text }] }}
        />,
      ),
    );
    expect(markdown.mock.lastCall![0].markdown).toBe(text);
    act(() => root.unmount());
  });

  it("does not open a shorter active name while archived names load or match", () => {
    const root = createRoot(container);
    const text = "Ask @Lee West.";
    const bots = [{ id: "lee", name: "Lee" }] as BubbleProps["bots"];
    for (const archived of [null, [{ name: "Lee West" }]]) {
      act(() =>
        root.render(
          <ArchivedReplyBots value={archived}>
            <Bubble
              bots={bots}
              message={{ id: "message", role: "bot", blocks: [{ kind: "text", text }] }}
            />
          </ArchivedReplyBots>,
        ),
      );
      expect(markdown.mock.lastCall![0].markdown).toBe(text);
    }
    act(() => root.unmount());
  });

  it("keeps message actions on each quote button without a separate caption", () => {
    const root = createRoot(container);
    const actions = [{ name: "reply", label: "Reply" }];
    act(() =>
      root.render(
        <QuoteLines
          quotes={[
            { messageId: "first", quote: "When?" },
            { messageId: "second", quote: "Where?" },
          ]}
          color="white"
          hasBody={false}
          onJump={vi.fn()}
          actionProps={{ accessibilityActions: actions, onAccessibilityAction: forwarded }}
        />,
      ),
    );
    const buttons = surfaces.filter((props) => props.accessibilityRole === "button");
    expect(buttons).toHaveLength(2);
    for (const button of buttons as SurfaceProps[]) {
      expect(button.accessible).not.toBe(false);
      expect(button.accessibilityActions).toEqual(actions);
      button.onAccessibilityAction?.(action("reply"));
    }
    expect(forwarded).toHaveBeenCalledTimes(2);
    act(() => root.unmount());
  });

  it("opens a bot named in a direct chat without treating the roster as a group", () => {
    const props = surface("ask @Ada and @everyone", "user", true);
    expect(props?.accessibilityActions).toEqual([
      { name: "reply", label: "Reply" },
      { name: "open-bot:bot-ada", label: "Open Ada" },
    ]);
    props?.onAccessibilityAction?.(action("open-bot:bot-ada"));
    expect(onOpenBot).toHaveBeenCalledWith("bot-ada", "Ada");
  });

  it("offers each named bot as an action of the message, next to the message's own", () => {
    const props = surface("@Ada and @Ben, then @Ada again");
    expect(props!.accessibilityActions).toEqual([
      { name: "reply", label: "Reply" },
      { name: "open-bot:bot-ada", label: "Open Ada" },
      { name: "open-bot:bot-ben", label: "Open Ben" },
    ]);
  });

  it("opens the bot from its action and passes the other actions on", () => {
    const props = surface("hi @Ben");
    props!.onAccessibilityAction!(action("open-bot:bot-ben"));
    expect(onOpenBot).toHaveBeenCalledWith("bot-ben", "Ben");
    expect(forwarded).not.toHaveBeenCalled();
    props!.onAccessibilityAction!(action("reply"));
    expect(forwarded).toHaveBeenCalledOnce();
    expect(onOpenBot).toHaveBeenCalledOnce();
  });

  it("names no bot from a page link's title", () => {
    expect(surface("[@Ada notes](page:pg_1) for @Ben")!.accessibilityActions).toEqual([
      { name: "reply", label: "Reply" },
      { name: "open-bot:bot-ben", label: "Open Ben" },
    ]);
  });

  it("adds nothing when no bot is named or the message is not the user's", () => {
    expect(surface("no names here")!.accessibilityActions).toEqual([
      { name: "reply", label: "Reply" },
    ]);
    surfaces.length = 0;
    // A reply's own tags can open bots, but the group's mention targets, like everyone, do not apply.
    expect(surface("@everyone replied", "bot")!.accessibilityActions).toEqual([
      { name: "reply", label: "Reply" },
    ]);
  });
});

describe("bot authors after leaving a group", () => {
  const bots = [
    { id: "departed", name: "Ada" },
    { id: "remaining", name: "Ben" },
  ] as BubbleProps["bots"];
  const members = [{ botId: "remaining", name: "Ben" }] as MobileSnapshot["members"];

  function textFor(message: BubbleProps["message"], overrides: Partial<BubbleProps> = {}) {
    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
    const container = document.createElement("div");
    const root = createRoot(container);
    act(() =>
      root.render(
        <Bubble
          groupId="group"
          botName="Project group"
          showBotSenderName
          bots={bots}
          members={members}
          message={message}
          {...overrides}
        />,
      ),
    );
    const text = container.textContent;
    act(() => root.unmount());
    vi.unstubAllGlobals();
    return text;
  }

  it.each([
    { blocks: [{ kind: "text", text: "Earlier reply" }] },
    {
      blocks: [
        {
          kind: "file",
          name: "notes.txt",
          artifactId: "artifact",
          mimeType: "text/plain",
          size: 5,
        },
      ],
    },
  ] satisfies { blocks: BubbleProps["message"]["blocks"] }[])(
    "keeps the departed author's name on %j",
    ({ blocks }) => {
      const text = textFor({ id: "message", role: "bot", botId: "departed", blocks });
      expect(text).toContain("Ada");
      expect(text).not.toContain("Project group");
    },
  );

  it("keeps both handoff names from the space roster", () => {
    const text = textFor(
      {
        id: "handoff",
        role: "bot",
        blocks: [{ kind: "handoff", fromBotId: "departed", toBotId: "remaining", text: "Review" }],
      },
      { members: [] },
    );
    expect(text).toContain("Ada messaged Ben");
  });

  it("prefers the current member's name to the roster", () => {
    expect(
      textFor(
        {
          id: "message",
          role: "bot",
          botId: "remaining",
          blocks: [{ kind: "text", text: "Reply" }],
        },
        { members: [{ botId: "remaining", name: "Updated Ben" }] as MobileSnapshot["members"] },
      ),
    ).toContain("Updated Ben");
  });

  it("does not add a sender header in a direct chat", () => {
    expect(
      textFor(
        {
          id: "message",
          role: "bot",
          botId: "departed",
          blocks: [{ kind: "text", text: "Reply" }],
        },
        { groupId: undefined, showBotSenderName: false },
      ),
    ).not.toContain("Ada");
  });
});
