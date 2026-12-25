// @vitest-environment jsdom

import { buildComposerMentionOptions } from "@rakazo/core";
import { MAX_FONT_SCALE } from "@rakazo/ui-tokens";
import type { ComponentProps, ReactNode, Ref } from "react";
import { act, Children, createElement, createRef, isValidElement, useMemo } from "react";
import type { Root } from "react-dom/client";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { setComposerEnterToSendPreference } from "../../lib/composer/composer-enter-to-send-preference";
import { settleComposer } from "../../lib/thread/send/thread-feedback";
import { useThreadMentionCatalog } from "../../lib/thread/thread-mention-catalog";
import type { ThreadComposerHandle } from "./thread-composer";
import { ThreadComposer } from "./thread-composer";

const dimensions = vi.hoisted(() => ({ fontScale: 1 }));

const input = vi.hoisted(() => ({
  clear: vi.fn(),
  change: (_value: string) => {},
  key: (_event: { nativeEvent: { key: string } }) => {},
  select: (_event: { nativeEvent: { selection: { start: number; end: number } } }) => {},
  contentSize: (_event: { nativeEvent: { contentSize: { height: number } } }) => {},
  wrapperLayout: (_event: { nativeEvent: { layout: { height: number } } }) => {},
}));
const mentionApi = vi.hoisted(() => ({ rpc: vi.fn(), capture: vi.fn(), generation: 1 }));
vi.mock("../../lib/api/api", () => ({
  rpc: mentionApi.rpc,
  captureApiRequestContext: mentionApi.capture,
  currentApiBase: () => "https://api.test",
  selectedSpaceId: () => "space-a",
}));
const files = vi.hoisted(() => new Map<string, string>());
const disk = vi.hoisted(() => ({ writes: 0, full: false, moveFails: false }));
const appState = vi.hoisted(() => ({ listeners: new Set<(state: string) => void>() }));
vi.mock("expo-file-system", () => {
  const path = (parts: unknown[]) => parts.map(String).join("/");
  class Directory {
    readonly uri: string;
    constructor(...parts: unknown[]) {
      this.uri = path(parts);
    }
    create() {}
    toString() {
      return this.uri;
    }
  }
  class File {
    readonly uri: string;
    constructor(...parts: unknown[]) {
      this.uri = path(parts);
    }
    get exists() {
      return files.has(this.uri);
    }
    create() {
      files.set(this.uri, "");
    }
    writeSync(text: string) {
      disk.writes += 1;
      // A full disk leaves the file empty, as a failed native write would.
      if (disk.full) throw new Error("No space left on device");
      files.set(this.uri, text);
    }
    moveSync(destination: File) {
      // Native replacement removes the destination first; a crash can stop it right there.
      if (disk.moveFails) {
        files.delete(destination.uri);
        throw new Error("Move interrupted");
      }
      files.set(destination.uri, files.get(this.uri) ?? "");
      files.delete(this.uri);
    }
    textSync() {
      return files.get(this.uri) ?? "";
    }
    delete() {
      files.delete(this.uri);
    }
  }
  return { Directory, File, Paths: { cache: "cache" } };
});
vi.mock("../../lib/api/session", () => ({
  currentSessionGeneration: () => mentionApi.generation,
  subscribeSessionGeneration: () => () => {},
}));
function nativeText(node: ReactNode): string {
  if (typeof node === "string") return node;
  if (!isValidElement(node)) return "";
  return Children.toArray((node.props as { children?: ReactNode }).children)
    .map(nativeText)
    .join("");
}
vi.mock("react-native", () => {
  const Surface = ({
    children,
    testID,
    style,
  }: {
    children?: ReactNode;
    testID?: string;
    style?: object;
  }) =>
    createElement("div", { "data-testid": testID, "data-style": JSON.stringify(style) }, children);
  return {
    AppState: {
      addEventListener: (_type: string, listener: (state: string) => void) => {
        appState.listeners.add(listener);
        return { remove: () => appState.listeners.delete(listener) };
      },
    },
    useWindowDimensions: () => dimensions,
    View: Surface,
    ActivityIndicator: () => null,
    ScrollView: Surface,
    Text: Surface,
    Pressable: ({
      children,
      onPress,
      onLayout,
      accessibilityLabel,
      accessible,
      disabled,
      style,
    }: {
      children?: ReactNode;
      onPress: () => void;
      onLayout?: typeof input.wrapperLayout;
      accessibilityLabel?: string;
      accessible?: boolean;
      disabled?: boolean;
      style?: object;
    }) => {
      if (accessible === false && onLayout) input.wrapperLayout = onLayout;
      return createElement(
        "button",
        {
          type: "button",
          onClick: onPress,
          "aria-label": accessibilityLabel,
          "data-accessible": accessible,
          disabled,
          "data-style": JSON.stringify(style),
        },
        children,
      );
    },
    TextInput: ({
      ref,
      children,
      onChangeText,
      onKeyPress,
      onSelectionChange,
      onContentSizeChange,
      selection,
      style,
      scrollEnabled,
    }: {
      ref?: Ref<HTMLInputElement>;
      children?: ReactNode;
      onChangeText: typeof input.change;
      onKeyPress: typeof input.key;
      onSelectionChange?: typeof input.select;
      onContentSizeChange?: typeof input.contentSize;
      selection?: { start: number; end: number };
      style: object;
      scrollEnabled?: boolean;
    }) => {
      input.change = onChangeText;
      input.key = onKeyPress;
      input.select = onSelectionChange ?? (() => {});
      input.contentSize = onContentSizeChange ?? (() => {});
      const segments = Children.toArray(children).filter(isValidElement);
      return createElement("input", {
        // The native input's own clear(), which empties the field it shows.
        ref: (element: HTMLInputElement | null) => {
          if (element) Object.assign(element, { clear: input.clear });
          if (typeof ref === "function") ref(element);
          else if (ref) ref.current = element;
        },
        value: segments.map(nativeText).join(""),
        "data-mentions": JSON.stringify(
          segments.filter((segment) => (segment.props as { style?: object }).style).map(nativeText),
        ),
        "data-mention-colors": JSON.stringify(
          segments.map((segment) => (segment.props as { style?: { color?: string } }).style?.color),
        ),
        "data-mention-backgrounds": JSON.stringify(
          segments.map(
            (segment) =>
              (segment.props as { style?: { backgroundColor?: string } }).style?.backgroundColor,
          ),
        ),
        "data-mention-weights": JSON.stringify(
          segments.map(
            (segment) => (segment.props as { style?: { fontWeight?: string } }).style?.fontWeight,
          ),
        ),
        readOnly: true,
        "data-style": JSON.stringify(style),
        "data-scroll-enabled": scrollEnabled,
        "data-selection": JSON.stringify(selection),
      });
    },
  };
});
vi.mock("expo", () => ({
  requireOptionalNativeModule: () => ({}),
  requireNativeView:
    () =>
    ({
      children,
      enterEnabled,
      commandEnterEnabled,
      pickerOpen,
      onHardwareKey,
    }: {
      children: ReactNode;
      enterEnabled: boolean;
      commandEnterEnabled: boolean;
      pickerOpen: boolean;
      onHardwareKey: (event: { nativeEvent: { key: string } }) => void;
    }) =>
      createElement(
        "div",
        null,
        children,
        ["Enter", "CommandEnter", "ArrowDown", "Escape"].map((key) =>
          createElement("button", {
            key,
            type: "button",
            "aria-label": `Hardware ${key}`,
            disabled: !(key === "Enter"
              ? enterEnabled
              : key === "CommandEnter"
                ? commandEnterEnabled
                : pickerOpen),
            onClick: () => onHardwareKey({ nativeEvent: { key } }),
          }),
        ),
      ),
}));

vi.mock("@expo/ui/community/menu", () => ({
  MenuView: ({ children }: { children?: ReactNode }) => children,
}));
vi.mock("../native/glass-surface", () => ({
  GlassSurface: ({
    children,
    shape = "capsule",
    style,
  }: {
    children?: ReactNode;
    shape?: string;
    style?: object;
  }) =>
    createElement("div", { "data-glass": shape, "data-style": JSON.stringify(style) }, children),
}));
vi.mock("../native/native-symbol", () => ({ NativeSymbol: () => null }));
vi.mock("../integrations/connector-icon", () => ({ ConnectorIcon: () => null }));
vi.mock("../models/model-mark", () => ({ ModelMarkIcon: () => null }));
vi.mock("../bots/bot-avatar", () => ({
  BotAvatar: ({ identity, size }: { identity?: string; size?: number }) =>
    createElement("span", { "data-avatar": identity, "data-size": size }),
}));
vi.mock("../../lib/native/native", () => ({
  useMobileTokens: () => ({ link: "token-link" }),
  useResolvedAppearance: () => "light",
}));
const dictation = vi.hoisted(() => ({
  status: "idle",
  toggle: vi.fn(),
  cancel: vi.fn(),
  finish: vi.fn((_then: () => void) => {}),
  onLevel: vi.fn(() => () => {}),
  onWords: (_text: string, _final?: boolean) => {},
}));
vi.mock("../../lib/composer/composer-dictation", () => ({
  useComposerDictation: (opts: { onWords: (text: string, final?: boolean) => void }) => {
    dictation.onWords = opts.onWords;
    return dictation;
  },
}));

const skill = {
  id: "skill-1",
  name: "Writing",
  description: "Write",
  source: "user",
  readOnly: false,
} as const;
const bot = { kind: "bot", id: "bot-2", name: "Helper" } as const;
const props: Omit<ComponentProps<typeof ThreadComposer>, "ref"> = {
  agentSkills: [skill],
  composerMentionTargets: [bot],
  composerPrompt: "Message…",
  replyQuotes: [],
  attachmentIds: [],
  botId: "bot-1",
  onCall: false,
  sending: false,
  styles: { composerFill: {} },
  attachActions: [],
  attachFrom: vi.fn(),
  attachText: vi.fn(() => true),
  send: vi.fn(async () => {}),
  startVoiceCall: vi.fn(async () => {}),
  onSlashAction: vi.fn(),
};

describe("thread composer isolation", () => {
  let root: Root;
  let container: HTMLDivElement;
  let threadRenders: number;
  const composer = createRef<ThreadComposerHandle>();
  type HarnessProps = Partial<typeof props> & {
    threadKey?: string;
    userId?: string;
    apiBase?: string;
  };
  function ThreadHarness({
    threadKey = "bot-1",
    userId = "user-a",
    apiBase = "https://api.test",
    ...changes
  }: HarnessProps) {
    threadRenders += 1;
    const draftScope = useMemo(
      () => ({ apiBase, userId, threadKey: `bot:${threadKey}` }),
      [apiBase, userId, threadKey],
    );
    return (
      <ThreadComposer
        key={`${apiBase} ${userId} ${threadKey}`}
        ref={composer}
        {...props}
        draftScope={draftScope}
        {...changes}
      />
    );
  }
  const catalogBots = [{ id: "bot-1", name: "Bot" }];
  function MentionThreadHarness({ owner = "thread-a" }: { owner?: string }) {
    const catalog = useThreadMentionCatalog(owner, catalogBots);
    return (
      <ThreadComposer
        key={owner}
        ref={composer}
        {...props}
        onMentionRequested={catalog.onMentionRequested}
        composerMentionTargets={buildComposerMentionOptions({
          query: "",
          bots: [],
          groups: [],
          routines: catalog.routines,
          connectors: catalog.connectors,
        })}
      />
    );
  }
  function render(changes: HarnessProps = {}) {
    act(() => root.render(<ThreadHarness {...changes} />));
  }
  function type(value: string) {
    act(() => input.change(value));
  }
  /** A button by its label; `{name}` in it stands for any filled-in name. */
  function labelled(label: string) {
    const [before, after] = label.split("{name}");
    if (after === undefined) return `button[aria-label="${label}"]`;
    // An empty prefix or suffix matches nothing in CSS, so only a non-empty one is checked.
    return `button[aria-label]${before ? `[aria-label^="${before}"]` : ""}${after ? `[aria-label$="${after}"]` : ""}`;
  }
  function press(label: string) {
    const button = container.querySelector<HTMLButtonElement>(labelled(label))!;
    expect(button).not.toBeNull();
    act(() => button.click());
  }
  beforeEach(() => {
    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
    vi.clearAllMocks();
    dimensions.fontScale = 1;
    threadRenders = 0;
    files.clear();
    disk.writes = 0;
    disk.full = false;
    disk.moveFails = false;
    appState.listeners.clear();
    dictation.status = "idle";
    mentionApi.generation = 1;
    mentionApi.rpc.mockReset().mockResolvedValue([]);
    mentionApi.capture.mockReset().mockImplementation(async () => ({
      apiBase: "https://api.test",
      sessionGeneration: mentionApi.generation,
      headers: { authorization: "Bearer account-a", "x-rakazo-space-id": "space-a" },
    }));
    container = document.createElement("div");
    document.body.append(container);
    root = createRoot(container);
    render();
  });
  afterEach(() => {
    act(() => root.unmount());
    container.remove();
    vi.unstubAllGlobals();
  });

  function select(start: number, end = start) {
    act(() => input.select({ nativeEvent: { selection: { start, end } } }));
  }

  function field() {
    return container.querySelector("input")!;
  }

  it("tints a completed mention inline instead of drawing a chip beside the input", () => {
    type("ask @He");
    press("@{name}");
    type("ask @Helper now");
    expect(field().value).toBe("ask @Helper now");
    expect(JSON.parse(field().dataset.mentions!)).toEqual(["@Helper"]);
    expect(container.querySelector('[data-testid="mention-chip"]')).toBeNull();
    expect(container.querySelector('button[aria-label^="Remove mention "]')).toBeNull();
  });

  it("tints a mention in the link color without a background", () => {
    render({ composerMentionTargets: [{ ...bot, color: "#3366FF" }] });
    type("ask @He");
    press("@{name}");
    type("ask @Helper now");
    expect(JSON.parse(field().dataset.mentionColors!)).toEqual([null, "token-link", null]);
    expect(JSON.parse(field().dataset.mentionBackgrounds!)).toEqual([null, null, null]);
  });

  it("keeps a backspace at the end of a mention as a selection first, then removes it with its space", () => {
    type("ask @He");
    press("@{name}");
    type("ask @Helper now");
    select(11);
    type("ask @Helpe now");
    expect(field().value).toBe("ask @Helper now");
    expect(JSON.parse(field().dataset.mentionWeights!)).toEqual([null, "bold", null]);
    expect(composer.current!.snapshot().mentions).toEqual([bot]);
    select(11);
    type("ask @Helpe now");
    expect(field().value).toBe("ask now");
    expect(JSON.parse(field().dataset.selection!)).toEqual({ start: 4, end: 4 });
    expect(composer.current!.snapshot().mentions).toEqual([]);
  });

  it("needs two backspaces after picking a mention: select it, then remove it with its space", () => {
    type("ask @He");
    press("@{name}");
    expect(field().value).toBe("ask @Helper ");
    select(12);
    type("ask @Helper");
    expect(field().value).toBe("ask @Helper ");
    expect(JSON.parse(field().dataset.mentionWeights!)).toEqual([null, "bold", null]);
    expect(JSON.parse(field().dataset.selection!)).toEqual({ start: 12, end: 12 });
    select(12);
    expect(JSON.parse(field().dataset.mentionWeights!)).toEqual([null, "bold", null]);
    type("ask @Helpe");
    expect(field().value).toBe("ask ");
    expect(composer.current!.snapshot().mentions).toEqual([]);
  });

  it("keeps a mention coloured and apart from the next word when its space is backspaced mid-text", () => {
    type("ask @He");
    press("@{name}");
    type("ask @Helper now");
    select(12);
    type("ask @Helpernow");
    expect(field().value).toBe("ask @Helper now");
    expect(JSON.parse(field().dataset.mentionColors!)).toEqual([null, "token-link", null]);
    expect(JSON.parse(field().dataset.mentionWeights!)).toEqual([null, "bold", null]);
    select(12);
    type("ask @Helpernow");
    expect(field().value).toBe("ask now");
    expect(composer.current!.snapshot().mentions).toEqual([]);
  });

  it("deselects a selected mention when the caret moves or other text is typed", () => {
    type("ask @He");
    press("@{name}");
    type("ask @Helper now");
    select(11);
    type("ask @Helpe now");
    // The native input reports the caret it was put back at.
    select(11);
    expect(JSON.parse(field().dataset.mentionWeights!)).toEqual([null, "bold", null]);
    select(3);
    expect(JSON.parse(field().dataset.mentionWeights!)).toEqual([null, null, null]);
    select(11);
    type("ask @Helpe now");
    select(11);
    expect(JSON.parse(field().dataset.mentionWeights!)).toEqual([null, "bold", null]);
    type("ask @Helper! now");
    expect(JSON.parse(field().dataset.mentionWeights!).every((w: unknown) => !w)).toBe(true);
    expect(composer.current!.snapshot().mentions).toEqual([bot]);
  });

  function pickerRows() {
    return [...container.querySelectorAll<HTMLButtonElement>('button[aria-label^="@"]')];
  }
  /** The accessibilityRole the composer passed to a rendered button's Pressable. */
  function roleOf(button: HTMLElement) {
    // The mocked Pressable does not forward its role to the DOM, so read its React props.
    const fiberKey = Object.keys(button).find((key) => key.startsWith("__reactFiber$"));
    const fiber = (button as unknown as Record<string, { return: { memoizedProps: object } }>)[
      fiberKey!
    ]!;
    return (fiber.return.memoizedProps as { accessibilityRole?: string }).accessibilityRole;
  }

  it("lists one scrollable row per bot with its avatar and name", () => {
    const bots = ["Ada", "Ben", "Cleo", "Dan", "Eve", "Fay", "Gus"].map((name) => ({
      kind: "bot" as const,
      id: `bot-${name}`,
      name,
    }));
    render({ composerMentionTargets: bots });
    type("@");
    const rows = pickerRows();
    expect(rows.map((row) => row.textContent)).toEqual([
      "Ada",
      "Ben",
      "Cleo",
      "Dan",
      "Eve",
      "Fay",
      "Gus",
    ]);
    expect(rows[0]!.querySelector("[data-avatar]")!.getAttribute("data-avatar")).toBe("bot-Ada");
    expect(rows[0]!.querySelector("[data-avatar]")!.getAttribute("data-size")).toBe("24");
  });

  it("puts everyone first in a group and filters by the words of a name", () => {
    const everyone = {
      kind: "everyone",
      id: "everyone",
      name: "everyone",
      aliases: ["everyone", "all", "所有人"],
    } as const;
    const members = [
      { kind: "bot", id: "bot-a", name: "Research Bot" },
      { kind: "bot", id: "bot-b", name: "Chef" },
    ] as const;
    render({ composerMentionTargets: [everyone, ...members] });
    type("@");
    expect(pickerRows().map((row) => row.textContent)).toEqual([
      "everyone",
      "Research Bot",
      "Chef",
    ]);
    type("@bo");
    expect(pickerRows().map((row) => row.textContent)).toEqual(["Research Bot"]);
    type("@al");
    expect(pickerRows().map((row) => row.textContent)).toEqual(["everyone"]);
    type("@zzz");
    expect(container.querySelector('[data-testid="mention-picker"]')).toBeNull();
  });

  it("adds a page's reply on the same line as the draft, without sending it", () => {
    act(() => composer.current!.addReply("Pick B"));
    expect(composer.current!.snapshot().promptText).toBe("Pick B");
    type("then  ");
    act(() => composer.current!.addReply("Pick B"));
    expect(composer.current!.snapshot().promptText).toBe("then Pick B");
    expect(props.send).not.toHaveBeenCalled();
  });

  it("moves the caret after an added reply", () => {
    type("then");
    select(1);
    act(() => composer.current!.addReply("Pick B"));
    expect(JSON.parse(field().dataset.selection!)).toEqual({ start: 11, end: 11 });
  });

  it("says when the user deletes the last of its text", () => {
    const onEmptied = vi.fn();
    render({ onEmptied });
    act(() => composer.current!.addReply("Pick B"));
    onEmptied.mockClear();
    type("Pick");
    expect(onEmptied).not.toHaveBeenCalled();
    type("");
    expect(onEmptied).toHaveBeenCalledTimes(1);
  });

  it("keeps shared text when an earlier typing selection arrives late", () => {
    type("draft");
    act(() => composer.current!.insert("shared text"));
    expect(composer.current!.snapshot().promptText).toBe("draft\nshared text");
    select(5);
    expect(field().value).toBe("draftshared text");
    expect(composer.current!.snapshot().promptText).toBe("draft\nshared text");
    type("draft\nshared text!");
    select(18);
    expect(composer.current!.snapshot().promptText).toBe("draft\nshared text!");
  });

  it("appends repeated shares to an empty or settled draft", () => {
    act(() => composer.current!.insert("first"));
    select(5);
    act(() => composer.current!.insert("second"));
    select(12);
    expect(composer.current!.snapshot().promptText).toBe("first\nsecond");
    expect(props.send).not.toHaveBeenCalled();
  });

  it("keeps inserted text when backspacing into a mention afterwards", () => {
    type("ask @He");
    press("@{name}");
    act(() => composer.current!.insert("shared text"));
    select(11);
    type("ask @Helpe \nshared text");
    select(11);
    type("ask @Helpe \nshared text");
    expect(composer.current!.snapshot().promptText).toBe("ask \nshared text");
    expect(JSON.parse(field().dataset.selection!)).toEqual({ start: 4, end: 4 });
    expect(composer.current!.snapshot().mentions).toEqual([]);
  });

  it("keeps a selected bot at its inline position and continues typing after it", () => {
    type("i need u to message @He");
    press("@{name}");
    expect(container.querySelector("input")!.value).toBe("i need u to message @Helper ");
    expect(JSON.parse(container.querySelector("input")!.dataset.selection!)).toEqual({
      start: 28,
      end: 28,
    });
    type("i need u to message @Helper and do this");
    expect(composer.current!.snapshot().promptText).toBe("i need u to message @Helper and do this");
    expect(composer.current!.snapshot().mentions).toEqual([bot]);
  });

  it("replaces only the active query in existing text and keeps suffix whitespace", () => {
    type("i need u to message @He  and do this");
    select("i need u to message @He".length);
    press("@{name}");
    expect(container.querySelector("input")!.value).toBe(
      "i need u to message @Helper  and do this",
    );
    expect(JSON.parse(container.querySelector("input")!.dataset.selection!)).toEqual({
      start: 28,
      end: 28,
    });
    expect(composer.current!.snapshot().promptText).toBe(
      "i need u to message @Helper  and do this",
    );
  });

  it("replaces the full query when the caret is inside it and ignores a selected range", () => {
    type("before @Hel after");
    select(8, 11);
    expect(container.querySelector('[data-testid="mention-picker"]')).toBeNull();
    select(10);
    press("@{name}");
    expect(container.querySelector("input")!.value).toBe("before @Helper after");
    expect(JSON.parse(container.querySelector("input")!.dataset.selection!)).toEqual({
      start: 15,
      end: 15,
    });
  });

  it("replaces routing metadata when completing over an already selected token", () => {
    const other = { kind: "bot", id: "bot-3", name: "HelperOther" } as const;
    render({ composerMentionTargets: [bot, other] });
    type("before @He");
    press("@{name}");
    expect(composer.current!.snapshot().mentions).toEqual([bot]);
    select(10);
    const options = container.querySelectorAll<HTMLButtonElement>('button[aria-label^="@"]');
    expect(options).toHaveLength(2);
    act(() => options[1]!.click());
    expect(container.querySelector("input")!.value).toBe("before @HelperOther ");
    expect(composer.current!.snapshot().mentions).toEqual([other]);
  });

  function pickMentionAt(index: number) {
    const options = container.querySelectorAll<HTMLButtonElement>('button[aria-label^="@"]');
    expect(options.length).toBeGreaterThan(index);
    act(() => options[index]!.click());
  }

  it("replaces a selected group binding with a bot sharing its name at the same occurrence", () => {
    const group = { kind: "group", id: "group-1", name: "Helper" } as const;
    render({ composerMentionTargets: [group, bot] });
    type("before @He");
    pickMentionAt(0);
    expect(composer.current!.snapshot().mentions).toMatchObject([group]);
    select(10);
    pickMentionAt(1);
    expect(container.querySelector("input")!.value).toBe("before @Helper ");
    expect(composer.current!.snapshot().mentions).toEqual([bot]);
  });

  const bobBot = { kind: "bot", id: "bob-bot", name: "Bob" } as const;
  const bobGroup = { kind: "group", id: "bob-group", name: "Bob" } as const;

  function selectBothBobs(separator = "and ") {
    render({ composerMentionTargets: [bobBot, bobGroup] });
    type("@Bo");
    pickMentionAt(0);
    type(`@Bob ${separator}@Bo`);
    pickMentionAt(1);
    expect(composer.current!.snapshot().mentions).toMatchObject([bobBot, bobGroup]);
  }

  it("removes only the deleted group binding when a bot has the same name", () => {
    selectBothBobs();
    select(9, 13);
    type("@Bob and  ");
    select(9);
    expect(composer.current!.snapshot().mentions).toEqual([bobBot]);
  });

  it.each(["text-first", "selection-first"])(
    "retains the second identity when deleting an identical first token with %s events",
    (order) => {
      selectBothBobs("");
      select(0, 5);
      if (order === "selection-first") select(0);
      type("@Bob ");
      if (order === "text-first") select(0);
      expect(composer.current!.snapshot().mentions).toMatchObject([
        { ...bobGroup, ranges: [{ start: 0, end: 4 }] },
      ]);
    },
  );

  it("uses the latest native caret after a previous selection when deleting identical tokens", () => {
    selectBothBobs("");
    select(0, 5);
    select(10);
    type("@Bob ");
    select(5);
    expect(composer.current!.snapshot().mentions).toEqual([bobBot]);
  });

  it.each(["text-first", "selection-first"])(
    "backspacing into a same-name mention removes only that identity (%s events)",
    (order) => {
      for (const index of [0, 1]) {
        selectBothBobs();
        const end = index === 0 ? 4 : 13;
        select(end);
        if (order === "selection-first") select(end - 1);
        type(index === 0 ? "@Bo and @Bob " : "@Bob and @Bo ");
        // The first backspace only selects the mention; the second removes it.
        select(end);
        if (order === "selection-first") select(end - 1);
        type(index === 0 ? "@Bo and @Bob " : "@Bob and @Bo ");
        expect(field().value).toBe(index === 0 ? "and @Bob " : "@Bob and ");
        expect(JSON.parse(field().dataset.selection!)).toEqual({
          start: index === 0 ? 0 : 9,
          end: index === 0 ? 0 : 9,
        });
        expect(composer.current!.snapshot().mentions).toMatchObject(
          index === 0 ? [bobGroup] : [bobBot],
        );
      }
    },
  );

  it("widens a selection that cuts into a mention and keeps the caret where it started", () => {
    type("before @He");
    press("@{name}");
    type("before @Helper alpha omega");
    select(3, 10);
    type("beflper alpha omega");
    expect(field().value).toBe("bef alpha omega");
    expect(JSON.parse(field().dataset.selection!)).toEqual({ start: 3, end: 3 });
    expect(composer.current!.snapshot().mentions).toEqual([]);
  });

  it.each(["bot", "group"] as const)(
    "retires a shorter %s mention when replacing it with a multiword bot name",
    (kind) => {
      const shorter = { ...bot, kind };
      const longer = { kind: "bot", id: "bot-3", name: "Helper Smith" } as const;
      render({ composerMentionTargets: [shorter, longer] });
      type("before @He");
      pickMentionAt(0);
      select(10);
      pickMentionAt(1);
      expect(container.querySelector("input")!.value).toBe("before @Helper Smith ");
      expect(composer.current!.snapshot().mentions).toEqual([longer]);
    },
  );

  it("keeps a separate shorter mention when replacing another occurrence with a longer name", () => {
    const longer = { kind: "bot", id: "bot-3", name: "Helper Smith" } as const;
    render({ composerMentionTargets: [bot, longer] });
    type("@He");
    pickMentionAt(0);
    type("@Helper and @He");
    pickMentionAt(0);
    select("@Helper and @He".length);
    pickMentionAt(1);
    expect(container.querySelector("input")!.value).toBe("@Helper and @Helper Smith ");
    expect(composer.current!.snapshot().mentions).toEqual([bot, longer]);
    type("and @Helper Smith ");
    expect(composer.current!.snapshot().mentions).toEqual([longer]);
  });

  it("replaces the entire recognized multiword name when the caret is inside its first word", () => {
    const smith = { kind: "bot", id: "bot-3", name: "Helper Smith" } as const;
    const jones = { kind: "bot", id: "bot-4", name: "Helper Jones" } as const;
    render({ composerMentionTargets: [smith, jones] });
    type("before @He");
    pickMentionAt(0);
    select(10);
    pickMentionAt(1);
    expect(container.querySelector("input")!.value).toBe("before @Helper Jones ");
    expect(composer.current!.snapshot().mentions).toEqual([jones]);
  });

  it("backspacing into a shorter mention leaves a longer recognized name intact", () => {
    const longer = { kind: "bot", id: "bot-3", name: "Helper Smith" } as const;
    render({ composerMentionTargets: [bot, longer] });
    type("@He");
    pickMentionAt(0);
    type("@Helper and @He");
    pickMentionAt(1);
    select(7);
    type("@Helpe and @Helper Smith ");
    select(7);
    type("@Helpe and @Helper Smith ");
    expect(field().value).toBe("and @Helper Smith ");
    expect(composer.current!.snapshot().mentions).toEqual([longer]);
  });

  it.each(["text-first", "selection-first"])(
    "finds the query when native editing events arrive %s",
    (order) => {
      type("before  after");
      select(7);
      if (order === "selection-first") select(10);
      type("before @He after");
      if (order === "text-first") select(10);
      press("@{name}");
      expect(container.querySelector("input")!.value).toBe("before @Helper after");
      expect(composer.current!.snapshot().promptText).toBe("before @Helper after");
    },
  );

  it("leaves the native caret in control while editing repeated characters", () => {
    type("aaa");
    select(1);
    select(2);
    type("aaaa");
    expect(container.querySelector("input")!.dataset.selection).toBeUndefined();
    expect(container.querySelector("input")!.value).toBe("aaaa");
  });

  it("keeps the picker dismissed after restoring the completed caret before punctuation", () => {
    type("before @He, after");
    select(10);
    press("@{name}");
    expect(container.querySelector("input")!.value).toBe("before @Helper, after");
    select(14);
    expect(container.querySelector('[data-testid="mention-picker"]')).toBeNull();
    select(8);
    expect(container.querySelector('[data-testid="mention-picker"]')).not.toBeNull();
  });

  it("keeps repeated mentions in text and prunes metadata only after the final token is deleted", () => {
    type("first @He");
    press("@{name}");
    type("first @Helper then @He");
    press("@{name}");
    expect(container.querySelector("input")!.value).toBe("first @Helper then @Helper ");
    expect(composer.current!.snapshot().promptText).toBe("first @Helper then @Helper");
    expect(composer.current!.snapshot().mentions).toEqual([bot]);
    type("first then @Helper ");
    expect(composer.current!.snapshot().mentions).toEqual([bot]);
    type("first then done");
    expect(composer.current!.snapshot().mentions).toEqual([]);
  });

  it("removes one repeated mention token at a time without rewriting whitespace", () => {
    type("first @He");
    press("@{name}");
    type("first @Helper  then @He");
    press("@{name}");
    select(27);
    type("first @Helper  then @Helpe ");
    select(27);
    type("first @Helper  then @Helpe ");
    expect(field().value).toBe("first @Helper  then ");
    expect(composer.current!.snapshot().mentions).toEqual([bot]);
    select(20);
    select(13);
    type("first @Helpe  then ");
    select(13);
    type("first @Helpe  then ");
    expect(field().value).toBe("first  then ");
    expect(composer.current!.snapshot().mentions).toEqual([]);
  });

  it("removes the mention when its own @ is deleted after a selection-first event", () => {
    type("@ @He");
    press("@{name}");
    select(2);
    type("@@Helper ");
    select(2);
    select(1);
    type("@Helper ");
    expect(field().value).toBe("@ ");
    expect(JSON.parse(field().dataset.selection!)).toEqual({ start: 1, end: 1 });
    expect(composer.current!.snapshot().mentions).toEqual([]);
  });

  it("deletes a stray character beside a mention without taking the mention", () => {
    type("@ @He");
    press("@{name}");
    select(2);
    type("@@Helper ");
    expect(field().value).toBe("@@Helper ");
    select(1);
    type("@Helper ");
    select(0);
    expect(field().value).toBe("@Helper ");
    expect(composer.current!.snapshot().mentions).toEqual([bot]);
  });

  it("sends a draft on hardware Enter", () => {
    type("A message");

    press("Hardware Enter");

    expect(props.send).toHaveBeenCalledOnce();
  });

  it("consumes hardware Enter without changing an empty draft when Enter sends", () => {
    const enter = container.querySelector<HTMLButtonElement>('button[aria-label="Hardware Enter"]');
    expect(enter?.disabled).toBe(false);

    press("Hardware Enter");

    expect(composer.current!.snapshot().promptText).toBe("");
    expect(props.send).not.toHaveBeenCalled();
  });

  it("honors the hardware Enter toggle", async () => {
    await act(() => setComposerEnterToSendPreference(false));
    try {
      type("A message");

      press("Hardware Enter");

      expect(props.send).not.toHaveBeenCalled();
    } finally {
      await act(() => setComposerEnterToSendPreference(true));
    }
  });

  it("sends with Command+Enter when the Enter toggle is off", async () => {
    await act(() => setComposerEnterToSendPreference(false));
    try {
      type("A message");

      press("Hardware CommandEnter");

      expect(props.send).toHaveBeenCalledOnce();
    } finally {
      await act(() => setComposerEnterToSendPreference(true));
    }
  });

  it("inserts a newline on software Enter", () => {
    type("First line");
    act(() => input.key({ nativeEvent: { key: "Enter" } }));
    type("First line\nSecond line");

    expect(composer.current!.snapshot().promptText).toBe("First line\nSecond line");
    expect(props.send).not.toHaveBeenCalled();
  });

  it("sends on Command+Enter with a mention picker open", () => {
    type("Ask @He");

    press("Hardware CommandEnter");

    expect(props.send).toHaveBeenCalledOnce();
    expect(composer.current!.snapshot().mentions).toEqual([]);
  });

  it("completes a mention before a later Enter sends the draft", () => {
    type("Ask @He");
    press("Hardware Enter");
    expect(composer.current!.snapshot().mentions).toEqual([bot]);
    expect(props.send).not.toHaveBeenCalled();

    press("Hardware Enter");
    expect(props.send).toHaveBeenCalledOnce();
  });

  it("selects the highlighted skill even with Enter to send disabled", async () => {
    await act(() => setComposerEnterToSendPreference(false));
    try {
      const other = { ...skill, id: "skill-2", name: "Drawing" };
      render({ agentSkills: [other, skill] });
      type("/");
      press("Hardware ArrowDown");
      press("Hardware ArrowDown");

      press("Hardware Enter");

      expect(composer.current!.snapshot().skills).toEqual([skill]);
      expect(props.send).not.toHaveBeenCalled();
    } finally {
      await act(() => setComposerEnterToSendPreference(true));
    }
  });

  it("keeps the keyboard highlight when a delayed selection reports the same query", () => {
    const other = { ...skill, id: "skill-2", name: "Drawing" };
    render({ agentSkills: [other, skill] });
    type("/");
    press("Hardware ArrowDown");
    press("Hardware ArrowDown");

    select(1, 1);
    press("Hardware Enter");

    expect(composer.current!.snapshot().skills).toEqual([skill]);
  });

  it("dismisses the picker with Escape and keeps the draft", () => {
    type("Ask @He");

    press("Hardware Escape");

    expect(container.querySelector('[data-testid="mention-picker"]')).toBeNull();
    expect(composer.current!.snapshot().promptText).toBe("Ask @He");
  });

  it("types 20 characters without rendering the parent and sends the latest ref snapshot", () => {
    const mounted = threadRenders;
    const text = "abcdefghijklmnopqrst";
    for (let length = 1; length <= text.length; length += 1) type(text.slice(0, length));
    expect(threadRenders - mounted).toBe(0);
    expect(container.querySelector("input")!.value).toBe(text);
    expect(composer.current!.snapshot().promptText).toBe(text);
    press("Send");
    expect(props.send).toHaveBeenCalledOnce();
  });

  it("loads mention-only catalogs only after typing mention syntax and lets the user select loaded targets", async () => {
    mentionApi.rpc.mockImplementation(async (proc: string) =>
      proc === "routines/list"
        ? [{ id: "routine-1", botId: "bot-1", name: "Morning", crons: [] }]
        : [],
    );
    await act(async () => root.render(<MentionThreadHarness />));
    type("Ordinary text");
    type("mail@example.test");
    expect(mentionApi.rpc).not.toHaveBeenCalled();
    expect(mentionApi.capture).not.toHaveBeenCalled();
    expect(container.querySelector('[data-testid="mention-picker"]')).toBeNull();
    await act(async () => input.change("Hello @"));
    // Routine reads are batched a microtask later, so only the set of reads is stable.
    expect(mentionApi.rpc.mock.calls.map(([proc]) => proc).sort()).toEqual([
      "connections/catalog",
      "connections/list",
      "routines/list",
    ]);
    expect(container.querySelector('[data-testid="mention-picker"]')!.textContent).toContain(
      "Morning",
    );
    type("Hello @Mor");
    press("@{name}");
    expect(composer.current!.snapshot().mentions).toMatchObject([
      { kind: "routine", id: "routine-1", name: "Morning" },
    ]);
    expect(container.querySelector("input")!.value).toBe("Hello @Morning ");
    await act(async () => input.change("Again @"));
    expect(mentionApi.rpc).toHaveBeenCalledTimes(3);
  });

  it("continues an existing mention draft after the session is replaced", async () => {
    mentionApi.rpc.mockImplementation(async (proc: string) =>
      proc === "routines/list"
        ? [{ id: `routine-${mentionApi.generation}`, botId: "bot-1", name: "Morning", crons: [] }]
        : [],
    );
    await act(async () => root.render(<MentionThreadHarness />));
    await act(async () => input.change("@Mor"));
    mentionApi.generation = 2;
    await act(async () => root.render(<MentionThreadHarness />));
    expect(container.querySelector("input")!.value).toBe("@Mor");
    await act(async () => input.change("@Morn"));
    expect(mentionApi.rpc).toHaveBeenCalledTimes(6);
    press("@{name}");
    expect(composer.current!.snapshot().mentions).toMatchObject([{ id: "routine-2" }]);
  });

  it("preserves selected chips and the mention draft across a same-target session replacement", async () => {
    mentionApi.rpc.mockImplementation(async (proc: string) =>
      proc === "routines/list"
        ? [{ id: `routine-${mentionApi.generation}`, botId: "bot-1", name: "Morning", crons: [] }]
        : [],
    );
    await act(async () => root.render(<MentionThreadHarness />));
    await act(async () => input.change("@Mor"));
    press("@{name}");
    await act(async () => input.change("@Morning Keep @Mor"));
    mentionApi.generation = 2;
    await act(async () => root.render(<MentionThreadHarness />));

    expect(container.querySelector("input")!.value).toBe("@Morning Keep @Mor");
    expect(composer.current!.snapshot().mentions).toMatchObject([{ id: "routine-1" }]);
    expect(container.querySelector('[data-testid="mention-picker"]')).toBeNull();
    expect(mentionApi.rpc).toHaveBeenCalledTimes(3);

    await act(async () => input.change("@Morning Keep @Morn"));
    expect(mentionApi.rpc).toHaveBeenCalledTimes(6);
    press("@{name}");
    expect(composer.current!.snapshot().mentions).toMatchObject([
      { id: "routine-1" },
      { id: "routine-2" },
    ]);
    expect(container.querySelector("input")!.value).toBe("@Morning Keep @Morning ");
  });

  it("requires another mention edit after switching the composer target", async () => {
    await act(async () => root.render(<MentionThreadHarness />));
    await act(async () => input.change("@"));
    expect(mentionApi.rpc).toHaveBeenCalledTimes(3);
    mentionApi.rpc.mockClear();
    await act(async () => root.render(<MentionThreadHarness owner="thread-b" />));
    type("New thread");
    expect(mentionApi.rpc).not.toHaveBeenCalled();
    await act(async () => input.change("@"));
    expect(mentionApi.rpc).toHaveBeenCalledTimes(3);
  });

  it("preserves draft across reply, attachment, and sending updates and keeps it per conversation", () => {
    type("Draft");
    render({
      replyTargetId: "reply-1",
      replyQuotes: [{ messageId: "reply-1", text: "Quote" }],
      attachmentIds: ["attachment-1"],
      sending: true,
    });
    expect(composer.current!.snapshot()).toMatchObject({
      promptText: "Draft",
      replyTargetId: "reply-1",
      replyQuotes: [{ messageId: "reply-1", text: "Quote" }],
      attachmentIds: ["attachment-1"],
    });
    render({ threadKey: "bot-2" });
    expect(composer.current!.snapshot()).toMatchObject({
      promptText: "",
      mentions: [],
      skills: [],
    });
    expect(field().value).toBe("");
    render();
    expect(composer.current!.snapshot().promptText).toBe("Draft");
    expect(field().value).toBe("Draft");
  });

  it("restores a conversation's draft and its mentions when the user returns", () => {
    type("Hello @He");
    press("@{name}");
    render({ threadKey: "bot-2" });
    render();
    expect(field().value).toBe("Hello @Helper ");
    expect(composer.current!.snapshot().mentions).toEqual([bot]);
  });

  it("opens the picker for a new @ after a restored draft with mentions is deleted key by key", () => {
    type("Hello @He");
    press("@{name}");
    type("Hello @Helper and @He");
    press("@{name}");
    render({ threadKey: "bot-2" });
    render();
    expect(field().value).toBe("Hello @Helper and @Helper ");
    // The native input deletes one character per key and keeps showing the text the composer
    // gives back, such as a selected mention that is not deleted yet.
    let caret = field().value.length;
    for (let key = 0; key < 80 && field().value.length > 0; key += 1) {
      const shown = field().value;
      select(caret);
      type(shown.slice(0, caret - 1) + shown.slice(caret));
      const placed = field().dataset.selection;
      caret = placed ? (JSON.parse(placed) as { start: number }).start : caret - 1;
      select(caret);
    }
    expect(field().value).toBe("");
    expect(composer.current!.snapshot().mentions).toEqual([]);
    type("@");
    select(1);
    expect(pickerRows()).toHaveLength(1);
  });

  it("keeps the picker open when the native input reports the text it already shows", () => {
    type(" ");
    select(0);
    type("@ ");
    select(1);
    expect(pickerRows()).toHaveLength(1);
    // The caret sits before the space; a repeated report must not move the query to the end.
    type("@ ");
    expect(pickerRows()).toHaveLength(1);
    expect(field().value).toBe("@ ");
  });

  it("restores a draft after the app restarts", () => {
    type("Unsent");
    act(() => root.unmount());
    root = createRoot(container);
    render();
    expect(field().value).toBe("Unsent");
  });

  it("keeps drafts apart for other accounts and servers", () => {
    type("Account A");
    render({ userId: "user-b" });
    expect(field().value).toBe("");
    render({ apiBase: "https://other.test" });
    expect(field().value).toBe("");
    render();
    expect(field().value).toBe("Account A");
  });

  it("forgets the saved draft once a send resets the composer", () => {
    type("Sent");
    render({ threadKey: "bot-2" });
    render();
    expect(field().value).toBe("Sent");
    act(() => composer.current!.reset());
    render({ threadKey: "bot-2" });
    render();
    expect(field().value).toBe("");
  });

  it("keeps the saved copy on disk and restores the latest edits when a save fails", () => {
    type("Saved");
    render({ threadKey: "bot-2" });
    render();
    const saved = new Map(files);
    disk.full = true;
    type("Saved and more");
    render({ threadKey: "bot-2" });
    disk.full = false;
    render();
    expect(saved.size).toBeGreaterThan(0);
    for (const [path, contents] of saved) expect(files.get(path)).toBe(contents);
    expect(field().value).toBe("Saved and more");
  });

  it("keeps the new draft when replacing the saved one is interrupted", () => {
    type("First");
    render({ threadKey: "bot-2" });
    render();
    disk.moveFails = true;
    type("First and second");
    render({ threadKey: "bot-2" });
    disk.moveFails = false;
    render();
    expect(field().value).toBe("First and second");
  });

  it("forgets an interrupted replacement once the draft is sent", () => {
    type("Draft");
    disk.moveFails = true;
    render({ threadKey: "bot-2" });
    disk.moveFails = false;
    render();
    act(() => composer.current!.reset());
    render({ threadKey: "bot-2" });
    render();
    expect(field().value).toBe("");
  });

  it("keeps a recovered draft when the next save after a restart fails", () => {
    type("First");
    render({ threadKey: "bot-2" });
    render();
    disk.moveFails = true;
    type("Second");
    render({ threadKey: "bot-2" });
    disk.moveFails = false;
    act(() => root.unmount());
    root = createRoot(container);
    render();
    expect(field().value).toBe("Second");
    disk.full = true;
    render({ threadKey: "bot-2" });
    disk.full = false;
    render();
    expect(field().value).toBe("Second");
  });

  it("saves the draft once typing pauses, not on every keystroke", () => {
    vi.useFakeTimers();
    try {
      disk.writes = 0;
      for (const text of ["H", "He", "Hel", "Hell", "Hello"]) type(text);
      expect(disk.writes).toBe(0);
      act(() => vi.advanceTimersByTime(1000));
      expect(disk.writes).toBe(1);
      render({ threadKey: "bot-2" });
      render();
      expect(field().value).toBe("Hello");
    } finally {
      vi.useRealTimers();
    }
  });

  it("saves a pending draft when the app goes to the background", () => {
    vi.useFakeTimers();
    try {
      type("Backgrounded");
      act(() => {
        for (const listener of appState.listeners) listener("background");
      });
      expect(disk.writes).toBe(1);
      act(() => root.unmount());
      root = createRoot(container);
      render();
      expect(field().value).toBe("Backgrounded");
    } finally {
      vi.useRealTimers();
    }
  });

  it("retries a failed pause save when leaving the conversation", () => {
    vi.useFakeTimers();
    try {
      type("Base");
      act(() => vi.advanceTimersByTime(1000));
      type("Newest");
      disk.full = true;
      act(() => vi.advanceTimersByTime(1000));
      disk.full = false;
      render({ threadKey: "bot-2" });
      render();
      expect(field().value).toBe("Newest");
    } finally {
      vi.useRealTimers();
    }
  });

  it("does not bring back a sent draft from a save still waiting to run", () => {
    vi.useFakeTimers();
    try {
      type("Sent");
      act(() => composer.current!.reset());
      act(() => vi.advanceTimersByTime(1000));
      render({ threadKey: "bot-2" });
      render();
      expect(field().value).toBe("");
    } finally {
      vi.useRealTimers();
    }
  });

  it("empties the native field when a send resets the composer, so a tall draft shrinks back", () => {
    type("First line\nSecond line\nThird line\nFourth line");
    expect(input.clear).not.toHaveBeenCalled();
    act(() => composer.current!.reset());
    expect(input.clear).toHaveBeenCalledOnce();
    expect(field().value).toBe("");
  });

  it("keeps edits during send and clears an unchanged composition, including popovers", () => {
    type("Submitted");
    const submitted = composer.current!.snapshot();
    render({ sending: true });
    type("Dictated replacement @He");
    expect(container.querySelector('[data-testid="mention-picker"]')).not.toBeNull();
    expect(settleComposer(submitted, composer.current!.snapshot()).clearComposer).toBe(false);
    const current = composer.current!.snapshot();
    expect(settleComposer(current, composer.current!.snapshot()).clearComposer).toBe(true);
    act(() => composer.current!.reset());
    expect(composer.current!.snapshot().promptText).toBe("");
    expect(container.querySelector('[data-testid="mention-picker"]')).toBeNull();
  });

  it("selects mention and skill popovers, clears replaced mentions, and removes skills with backspace", () => {
    type("Hello @He");
    press("@{name}");
    expect(composer.current!.snapshot().mentions).toEqual([bot]);
    expect(container.querySelector("input")!.value).toBe("Hello @Helper ");
    expect(container.querySelector('[data-testid="mention-picker"]')).toBeNull();
    type("/Wri");
    press("Skill {name}");
    expect(composer.current!.snapshot().skills).toEqual([skill]);
    expect(container.querySelector("input")!.value).toBe("");
    expect(container.querySelector('[data-testid="slash-picker"]')).toBeNull();
    expect(composer.current!.snapshot().mentions).toEqual([]);
    expect(composer.current!.snapshot().skills).toEqual([skill]);
    act(() => input.key({ nativeEvent: { key: "Backspace" } }));
    expect(composer.current!.snapshot().skills).toEqual([]);
  });

  it("adds a skill for every slash pick and sends them all", () => {
    const other = { ...skill, id: "skill-2", name: "Drawing" };
    render({ agentSkills: [skill, other] });
    type("/Wri");
    press("Skill {name}");
    type("/");
    // The attached skill is not offered again, so the only skill row is the other one.
    expect(container.querySelectorAll(labelled("Skill {name}"))).toHaveLength(1);
    type("sketch it /Dr");
    press("Skill {name}");
    expect(composer.current!.snapshot()).toMatchObject({
      promptText: "/Writing\n/Drawing\nsketch it ",
      skills: [skill, other],
    });
    expect(container.querySelectorAll('[data-testid="skill-chip"]')).toHaveLength(2);

    act(() => input.change(""));
    act(() => input.key({ nativeEvent: { key: "Backspace" } }));
    expect(composer.current!.snapshot().skills).toEqual([skill]);
  });

  it("announces mention, skill, action and remove-skill rows as buttons", () => {
    type("@He");
    expect(pickerRows()).not.toHaveLength(0);
    for (const row of pickerRows()) expect(roleOf(row)).toBe("button");
    type("/Wri");
    const skillRow = container.querySelector<HTMLButtonElement>(
      'button[aria-label="Skill Writing"]',
    )!;
    expect(roleOf(skillRow)).toBe("button");
    type("/settings");
    const actionRow = container.querySelector<HTMLButtonElement>(
      'button[aria-label="Chat Settings"]',
    )!;
    expect(roleOf(actionRow)).toBe("button");
    type("/Wri");
    press("Skill {name}");
    const removeChip = container.querySelector<HTMLButtonElement>(
      'button[aria-label="Remove skill Writing"]',
    )!;
    expect(roleOf(removeChip)).toBe("button");
  });

  it("offers skills only mid-message and attaches a picked one without wiping the draft", () => {
    const picker = () => container.querySelector('[data-testid="slash-picker"]');
    type("Hello @He");
    press("@{name}");
    // Mid-message the menu offers skills only, and follows the caret.
    type("Hello @Helper /sett");
    expect(picker()).toBeNull();
    type("Hello @Helper /W");
    expect(picker()).not.toBeNull();
    select(5);
    expect(picker()).toBeNull();
    type("Hello @Helper ");
    type("Hello @Helper run /Wri now");
    select(22);
    press("Skill {name}");
    expect(field().value).toBe("Hello @Helper run now");
    expect(JSON.parse(field().dataset.mentions!)).toEqual(["@Helper"]);
    expect(JSON.parse(field().dataset.selection!)).toEqual({ start: 18, end: 18 });
    // A skill already on the message is not offered again.
    type("Hello @Helper run now /W");
    expect(picker()).toBeNull();
    type("Hello @Helper run now");
    expect(composer.current!.snapshot()).toMatchObject({
      promptText: "/Writing\nHello @Helper run now",
      mentions: [bot],
      skills: [skill],
    });
  });

  it("turns a skill picked at the start of a longer draft into the chip, keeping the rest", () => {
    type("Hello @He");
    press("@{name}");
    type("/Wri Hello @Helper ");
    select(4);
    press("Skill {name}");
    expect(composer.current!.snapshot()).toMatchObject({
      skills: [skill],
      promptText: "/Writing\nHello @Helper ",
      mentions: [bot],
    });
    expect(field().value).toBe("Hello @Helper ");
    expect(JSON.parse(field().dataset.mentions!)).toEqual(["@Helper"]);
  });

  it("takes the chip after a blank line and keeps the text after the caret", () => {
    type("\n/Wri，总结");
    select(5);
    press("Skill {name}");
    expect(composer.current!.snapshot()).toMatchObject({
      skills: [skill],
      promptText: "/Writing\n，总结",
    });
    expect(field().value).toBe("，总结");
  });

  it("clears a slash query before routing and uses the call control for an empty draft", () => {
    type("/settings");
    press("Chat Settings");
    expect(props.onSlashAction).toHaveBeenCalledWith("chat-settings");
    expect(container.querySelector("input")!.value).toBe("");
    expect(container.querySelector('[data-testid="slash-picker"]')).toBeNull();
    press("Call");
    expect(props.startVoiceCall).toHaveBeenCalledOnce();
  });

  it("adds dictated words after the draft, and drops them once the draft is edited", () => {
    type("Remind me");
    press("Dictate");
    expect(dictation.toggle).toHaveBeenCalledOnce();
    act(() => dictation.onWords("to buy"));
    act(() => dictation.onWords("to buy milk"));
    expect(container.querySelector("input")!.value).toBe("Remind me to buy milk");
    type("Remind me to buy milk!");
    act(() => dictation.onWords("to buy milk and eggs"));
    expect(container.querySelector("input")!.value).toBe("Remind me to buy milk!");
  });

  function sendButton() {
    return container.querySelector<HTMLButtonElement>('button[aria-label="Send"]')!;
  }

  it("shows how to stop or discard a dictation while it records", () => {
    dictation.status = "listening";
    render();
    expect(container.querySelector(labelled("Dictate"))).toBeNull();
    press("Stop dictating");
    expect(dictation.toggle).toHaveBeenCalledTimes(1);
  });

  it("sends a dictation once its words are in when Send is pressed while it records", () => {
    type("Please");
    press("Dictate");
    dictation.status = "listening";
    act(() => dictation.onWords("check"));
    act(() => sendButton().click());
    expect(props.send).not.toHaveBeenCalled();
    const then = dictation.finish.mock.calls[0]![0];
    expect(composer.current!.dictationPending).toBe(true);
    dictation.status = "transcribing";
    render();
    expect(composer.current!.dictationPending).toBe(true);
    act(() => {
      dictation.status = "idle";
      dictation.onWords("check the bank");
      then();
    });
    expect(composer.current!.dictationPending).toBe(false);
    expect(container.querySelector("input")!.value).toBe("Please check the bank");
    expect(props.send).toHaveBeenCalledTimes(1);
  });

  it("keeps Send disabled while a dictation is being transcribed", () => {
    dictation.status = "transcribing";
    type("Please check");
    const send = sendButton();
    expect(send.disabled).toBe(true);
    act(() => send.click());
    expect(props.send).not.toHaveBeenCalled();
    expect(dictation.finish).not.toHaveBeenCalled();
  });

  it("drops the words a discarded dictation added", () => {
    type("Note");
    press("Dictate");
    dictation.status = "listening";
    act(() => dictation.onWords("call the bank"));
    press("Cancel dictation");
    expect(dictation.cancel).toHaveBeenCalled();
    expect(container.querySelector("input")!.value).toBe("Note");
  });

  it("adds a provider's transcript after text typed while it recorded", () => {
    type("Note");
    press("Dictate");
    type("Note:");
    act(() => dictation.onWords("call the bank", true));
    expect(container.querySelector("input")!.value).toBe("Note: call the bank");
  });

  it("hides the mic while a call has the microphone", () => {
    render({ onCall: true });
    expect(container.querySelector('button[aria-label="Dictate"]')).toBeNull();
  });

  it("focuses the input when its padding wrapper is pressed without adding an accessibility stop", () => {
    const field = container.querySelector("input")!;
    const wrapper = field.parentElement!;
    expect(wrapper.dataset.accessible).toBe("false");
    expect(document.activeElement).not.toBe(field);
    act(() => wrapper.click());
    expect(document.activeElement).toBe(field);
  });

  it.each([1, 2, 3.2])(
    "keeps a padded scrolling viewport with room for scaled lines at font scale %s",
    (fontScale) => {
      dimensions.fontScale = fontScale;
      const textScale = Math.min(fontScale, MAX_FONT_SCALE);
      render();
      for (const draft of ["Hello", "Hello\nworld", "مرحبا\nبالعالم", "line\n".repeat(20)]) {
        type(draft);
        const field = container.querySelector("input")!;
        const fieldStyle = JSON.parse(field.dataset.style!);
        const wrapperStyle = JSON.parse(field.parentElement!.dataset.style!);
        // Padding belongs outside the native scroll viewport so it cannot scroll away.
        expect(wrapperStyle.paddingVertical).toBe(11);
        expect(fieldStyle.padding).toBe(0);
        expect(fieldStyle.paddingTop).toBeUndefined();
        expect(fieldStyle.paddingBottom).toBeUndefined();
        expect(field.dataset.scrollEnabled).toBe("true");
        expect(fieldStyle.minHeight).toBe(fieldStyle.lineHeight * textScale);
        expect(fieldStyle.maxHeight).toBe(5 * fieldStyle.lineHeight * textScale);
        expect(fieldStyle.height).toBeUndefined();
        expect(fieldStyle.writingDirection).toBe("auto");
      }
      act(() => composer.current!.reset());
      expect(container.querySelector("input")!.value).toBe("");
    },
  );

  it("insets the call and send pills equally from the capsule's bottom and trailing edges", () => {
    const style = (element: Element) => JSON.parse((element as HTMLElement).dataset.style!);
    for (const label of ["Call", "Send"]) {
      if (label === "Send") type("Hello");
      const button = container.querySelector(`button[aria-label="${label}"]`)!;
      const pill = style(button.querySelector("[data-glass]")!);
      const capsule = style(button.closest('[data-glass="roundedRectangle"]')!);
      const inset = (capsule.minHeight - pill.height) / 2;
      expect(style(button).marginBottom).toBe(inset);
      expect(capsule.paddingEnd).toBe(inset);
    }
  });

  it("keeps right-to-left text clear of the call and send buttons", () => {
    const style = (element: Element) => JSON.parse((element as HTMLElement).dataset.style!);
    // Right-to-left text runs up to the field's trailing edge, right next to the pill.
    for (const [label, draft] of [
      ["Call", ""],
      ["Send", "אבג"],
      ["Send", "مرحبا\nبالعالم"],
    ] as const) {
      type(draft);
      const button = container.querySelector(`button[aria-label="${label}"]`)!;
      // The text and the trailing buttons share a row that keeps space between them.
      expect(style(button.parentElement!).columnGap).toBeGreaterThan(0);
    }
  });

  function rows(count: number) {
    act(() => input.contentSize({ nativeEvent: { contentSize: { height: 22 * count } } }));
  }

  it("fills the screen from the third row and gives the same draft back", () => {
    type("ask @He");
    press("@{name}");
    rows(2);
    expect(container.querySelector('[aria-label="Expand"]')).toBeNull();
    rows(3);
    const mounted = field();
    press("Expand");
    expect(JSON.parse(field().dataset.style!).maxHeight).toBeUndefined();
    type("ask @Helper now");
    rows(1);
    press("Collapse");
    expect(field()).toBe(mounted);
    expect(field().value).toBe("ask @Helper now");
    expect(JSON.parse(field().dataset.mentions!)).toEqual(["@Helper"]);
  });

  it("closes the full screen on a send", () => {
    type("long");
    rows(3);
    press("Expand");
    act(() => composer.current!.reset());
    expect(container.querySelector('[aria-label="Collapse"]')).toBeNull();
  });

  const model = { label: "Model", onPress: vi.fn() };
  const sendMargin = () =>
    JSON.parse(container.querySelector<HTMLElement>('[aria-label="Send"]')!.dataset.style!)
      .marginBottom;

  it("shows the expand button only over text with the controls under it", () => {
    type("one\ntwo\nthree");
    rows(3);
    expect(sendMargin()).toBe(0);
    type("one");
    rows(1);
    expect(container.querySelector('[aria-label="Expand"]')).toBeNull();
  });

  it("goes back to one row when the size of a long paste is reported before it left", () => {
    render({ model });
    type("Hi");
    select(2);
    act(() => {
      input.change(`Hi${"x".repeat(10_001)}`);
      input.contentSize({ nativeEvent: { contentSize: { height: 22 * 250 } } });
    });
    rows(1);
    expect(field().value).toBe("Hi");
    expect(sendMargin()).toBe(6);
  });

  it("stays small when the size of a long paste is reported after it left", () => {
    type("Hi");
    select(2);
    type(`Hi${"x".repeat(10_001)}`);
    rows(250);
    expect(sendMargin()).toBe(6);
    expect(container.querySelector('[aria-label="Expand"]')).toBeNull();
  });

  it("attaches a long paste over selected text after the caret moved to its end", () => {
    const attachText = vi.fn(() => true);
    render({ attachText });
    type("keep this end");
    select(5, 9);
    select(9);
    const paste = "x".repeat(10_001);
    type(`keep ${paste} end`);
    expect(attachText).toHaveBeenCalledExactlyOnceWith(paste);
    expect(field().value).toBe("keep this end");
  });

  it.each([
    ["typing a letter", (draft: string) => `${draft}y`],
    ["Backspace", (draft: string) => draft.slice(0, -1)],
    ["autocorrect", (draft: string) => `${draft.slice(0, -2)}yz`],
  ])("keeps a long draft that was selected earlier in the box after %s", (_, edit) => {
    const attachText = vi.fn(() => true);
    render({ attachText });
    const draft = "x".repeat(12_000);
    type(draft.slice(6_000));
    type(draft);
    select(0, 12_000);
    select(12_000);
    type(edit(draft));
    expect(attachText).not.toHaveBeenCalled();
    expect(field().value).toBe(edit(draft));
  });

  it("attaches a paste over 10,000 characters and keeps the draft from before it", () => {
    const attachText = vi.fn(() => true);
    render({ attachText });
    type("ask @He");
    press("@{name}");
    type("ask @Helper Hello");
    select(12);
    const atLimit = "H".repeat(10_000);
    type(`ask @Helper ${atLimit}Hello`);
    expect(attachText).not.toHaveBeenCalled();
    type("ask @Helper Hello");
    select(12);
    // It starts with the letter that follows the caret, so comparing letters would shift it.
    const paste = `H${"x".repeat(10_000)}`;
    type(`ask @Helper ${paste}Hello`);
    expect(attachText).toHaveBeenCalledExactlyOnceWith(paste);
    expect(field().value).toBe("ask @Helper Hello");
    expect(JSON.parse(field().dataset.mentions!)).toEqual(["@Helper"]);
    expect(JSON.parse(field().dataset.style!).maxHeight).toBe(110);
  });

  it("attaches a second long paste after a late selection event from the first", () => {
    const attachText = vi.fn(() => true);
    render({ attachText });
    type("Hi");
    select(2);
    const paste = "x".repeat(10_001);
    type(`Hi${paste}`);
    select(10_003);
    type(`Hi${paste}`);
    expect(attachText).toHaveBeenCalledTimes(2);
    expect(field().value).toBe("Hi");
  });

  it.each([
    ["it cannot be attached", { attachText: () => false }],
    ["the chat is not known yet", { sending: true }],
  ])("leaves a long paste in the box when %s", (_, changes) => {
    render(changes);
    type("Hi");
    select(2);
    type(`Hi${"x".repeat(10_001)}`);
    expect(composer.current!.snapshot().promptText).toHaveLength(10_003);
  });

  it("collapses to a single row after reset even if stale multi-line layout events arrive", () => {
    const style = (element: Element) => JSON.parse((element as HTMLElement).dataset.style!);
    // Initial empty mount measures a natural single-line row.
    act(() => input.wrapperLayout({ nativeEvent: { layout: { height: 44 } } }));
    type("Line 1\nLine 2\nLine 3\nLine 4\nLine 5");
    act(() => input.contentSize({ nativeEvent: { contentSize: { height: 110 } } }));
    act(() => composer.current!.reset());
    // Stale native layout and content-size callbacks from the multi-line message just cleared.
    act(() => input.wrapperLayout({ nativeEvent: { layout: { height: 132 } } }));
    act(() => input.contentSize({ nativeEvent: { contentSize: { height: 110 } } }));

    const field = container.querySelector("input")!;
    const fieldStyle = style(field);
    expect(fieldStyle.maxHeight).toBe(fieldStyle.lineHeight);
    const callButton = container.querySelector('button[aria-label="Call"]')!;
    expect(style(callButton).marginBottom).toBe(6);
  });
});
