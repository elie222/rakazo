// @vitest-environment jsdom
import type { Deferred } from "@rakazo/core/test-async";
import { deferred } from "@rakazo/core/test-async";
import type { ReactNode } from "react";
import { act, useEffect } from "react";
import type { Root } from "react-dom/client";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import SearchSheet from "../../app/search";
import { selectSpace } from "../api/api-server";
import type { InboxSpace } from "../inbox/inbox-spaces";
import type * as Search from "./search";

const state = vi.hoisted(() => ({
  search: vi.fn(),
  replace: vi.fn(),
  back: vi.fn(),
  lifecycle: new Map<string, () => void>(),
  transitionStart: undefined as undefined | ((event: { data: { closing: boolean } }) => void),
  selectSpace: vi.fn(),
  selectionSeq: 0,
  spaceId: "space-a" as string | null,
  persistedSpaceId: "space-a",
  generation: 1,
  apiBase: "https://example.test",
  dismiss: vi.fn(),
  alert: vi.fn(),
  announce: vi.fn(),
  platform: {
    OS: "ios",
    select: <T,>(values: { ios?: T; android?: T; default?: T }) =>
      (state.platform.OS === "ios" ? values.ios : values.android) ?? values.default,
  },
}));
const bot = {
  id: "bot-a",
  name: "Scout",
  title: "Research",
  preview: "Latest reply",
  spaceId: "space-a",
  color: "gray",
  status: "idle",
};
const group = {
  id: "group-a",
  name: "Team",
  preview: "Team reply",
  spaceId: "space-b",
  members: [],
};
// An archived bot sits in the roster while its read-only chat opens; search must skip it.
const archived = { ...bot, id: "bot-archived", name: "Old helper", archivedAt: "2026-01-02" };
const spaces = [
  { id: "space-a", bots: [bot, archived], groups: [group] },
] as unknown as InboxSpace[];
const message = {
  kind: "message" as const,
  botId: "bot-a",
  botName: "Scout",
  title: "Found note",
  snippet: "A **matching** line",
  messageId: "message-a",
};
const navigation = {
  addListener: (_event: string, listener: typeof state.transitionStart) => {
    state.transitionStart = listener;
    return () => {
      if (state.transitionStart === listener) state.transitionStart = undefined;
    };
  },
};
vi.mock("expo-router", () => ({
  useRouter: () => state,
  useNavigation: () => navigation,
  useFocusEffect: (effect: () => () => void) =>
    useEffect(() => {
      const cleanup = effect();
      state.lifecycle.set("blur", cleanup);
      return cleanup;
    }, [effect]),
}));
vi.mock("../api/api-server", () => ({
  selectSpace: (id: string) => {
    state.selectionSeq++;
    return state.selectSpace(id);
  },
}));
vi.mock("../api/api", () => ({
  spaceSelectionSeq: () => state.selectionSeq,
  selectedSpaceId: () => state.spaceId,
  currentApiBase: () => state.apiBase,
  captureApiRequestContext: async () => ({ apiBase: state.apiBase, headers: {} }),
  rpc: async () => ({ organizations: [] }),
}));
vi.mock("../api/session", () => ({
  currentSessionGeneration: () => state.generation,
  currentSessionAccountGeneration: () => state.generation,
}));
vi.mock("./search", async (importOriginal) => ({
  ...(await importOriginal<typeof Search>()),
  querySpaceSearch: state.search,
}));
vi.mock("./search-inbox", () => ({
  getSearchInbox: () => spaces,
  subscribeSearchInbox: () => () => {},
}));
vi.mock("../appearance/appearance", () => ({
  mobileTokens: () => ({}),
  resolveMobileAppearance: () => "dark",
}));
vi.mock("../native/native", () => ({
  native: {},
  useMobileTokens: () => ({}),
  useThemedStyles: (factory: () => unknown) => factory(),
}));
vi.mock("react-native-keyboard-controller", () => ({
  KeyboardController: { dismiss: state.dismiss },
}));
vi.mock("react-native-safe-area-context", () => ({
  useSafeAreaInsets: () => ({ top: 0, bottom: 0, left: 0, right: 0 }),
}));
vi.mock("../../components/bots/bot-avatar", () => ({ BotAvatar: () => <span>bot avatar</span> }));
vi.mock("../../components/bots/group-avatar", () => ({
  GroupAvatar: () => <span>group avatar</span>,
}));
vi.mock("../../components/native/native-symbol", () => ({ NativeSymbol: () => null }));
vi.mock("../../components/native/native-action-button", () => ({
  NativeActionButton: ({ label, onPress }: { label: string; onPress: () => void }) => (
    <button type="button" onClick={onPress}>
      {label}
    </button>
  ),
}));
vi.mock("../../components/native/glass-icon-button", () => ({
  GlassIconButton: ({ testID, onPress }: { testID: string; onPress: () => void }) => (
    <button type="button" data-testid={testID} onClick={onPress}>
      Close
    </button>
  ),
}));
vi.mock("../../components/ui/filter-chips", () => ({
  FilterChips: ({
    options,
    onChange,
  }: {
    options: { value: string; label: string }[];
    onChange: (value: string) => void;
  }) =>
    options.map(({ value, label }) => (
      <button key={value} type="button" aria-label={label} onClick={() => onChange(value)} />
    )),
}));
vi.mock("react-native", () => ({
  AccessibilityInfo: { announceForAccessibility: state.announce },
  Platform: state.platform,
  Alert: { alert: state.alert },
  StyleSheet: { create: (styles: unknown) => styles },
  useWindowDimensions: () => ({ width: 390 }),
  View: ({ children }: { children: ReactNode }) => <div>{children}</div>,
  Text: ({ children, accessibilityRole }: { children: ReactNode; accessibilityRole?: string }) => (
    <span role={accessibilityRole}>{children}</span>
  ),
  TextInput: ({
    ref,
    value,
    onChangeText,
    testID,
    ...props
  }: {
    ref: React.Ref<HTMLInputElement>;
    value: string;
    onChangeText: (text: string) => void;
    testID: string;
  }) => (
    <input
      ref={ref}
      data-testid={testID}
      value={value}
      onInput={(event) => onChangeText(event.currentTarget.value)}
      data-keyboard={JSON.stringify(props)}
    />
  ),
  Pressable: ({
    children,
    onPress,
    accessibilityLabel,
  }: {
    children: ReactNode;
    onPress: () => void;
    accessibilityLabel: string;
  }) => (
    <button type="button" aria-label={accessibilityLabel} onClick={onPress}>
      {children}
    </button>
  ),
  FlatList: ({
    data,
    renderItem,
    ListEmptyComponent,
    ListFooterComponent,
  }: {
    data: { key: string }[];
    renderItem: (info: { item: unknown }) => ReactNode;
    ListEmptyComponent: ReactNode;
    ListFooterComponent?: ReactNode;
  }) => (
    <div>
      {data.length
        ? data.map((item) => <div key={item.key}>{renderItem({ item })}</div>)
        : ListEmptyComponent}
      {ListFooterComponent}
    </div>
  ),
}));
let root: Root;
let container: HTMLDivElement;
beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.useFakeTimers();
  vi.clearAllMocks();
  state.lifecycle.clear();
  state.platform.OS = "ios";
  state.search.mockResolvedValue([]);
  state.spaceId = "space-a";
  state.selectionSeq = 0;
  state.persistedSpaceId = "space-a";
  state.generation = 1;
  state.apiBase = "https://example.test";
  state.selectSpace.mockImplementation(async (id: string) => {
    state.spaceId = id || null;
    state.persistedSpaceId = id;
    return true;
  });
  state.dismiss.mockResolvedValue(undefined);
  container = document.createElement("div");
  root = createRoot(container);
  act(() => root.render(<SearchSheet />));
});
afterEach(() => {
  act(() => root.unmount());
  vi.useRealTimers();
  vi.unstubAllGlobals();
});
/** A button by its label; a result row's label starts with its title and kind, then the preview. */
function row(label: string) {
  return container.querySelector<HTMLButtonElement>(
    `button[aria-label="${label}"], button[aria-label^="${label}, "]`,
  )!;
}
async function type(text: string) {
  await act(async () => {
    const field = container.querySelector("input")!;
    field.value = text;
    field.dispatchEvent(new Event("input", { bubbles: true }));
  });
}
it("renders inbox chats before typing and closes with the close button", async () => {
  expect(row("Scout, Bot").textContent).toContain("Latest reply");
  expect(row("Team, Group").textContent).toContain("Team reply");
  expect(state.search).not.toHaveBeenCalled();
  await act(async () =>
    container.querySelector<HTMLButtonElement>('[data-testid="search-sheet-close"]')!.click(),
  );
  expect(state.back).toHaveBeenCalledOnce();
});
it("leaves out an archived bot that is only in the roster while its chat opens", () => {
  expect(row("Old helper, Bot")).toBeNull();
});
it("debounces typing, renders server hits and preserves the message jump destination", async () => {
  state.search.mockResolvedValue([message, message]);
  await type("matching");
  expect(container.textContent).toContain("Searching…");
  await act(async () => vi.advanceTimersByTime(199));
  expect(state.search).not.toHaveBeenCalled();
  await act(async () => vi.advanceTimersByTime(1));
  expect(state.search).toHaveBeenCalledWith("matching", expect.any(AbortSignal), {});
  expect(container.querySelectorAll('button[aria-label^="Found note, Message, "]')).toHaveLength(1);
  expect(row("Found note, Message").textContent).toContain("Scout: A matching line");
  await act(async () => row("Found note, Message").click());
  expect(state.selectSpace).toHaveBeenCalledWith("space-a");
  expect(state.dismiss).toHaveBeenCalledOnce();
  expect(state.replace).toHaveBeenCalledWith({
    pathname: "/thread",
    params: { botId: "bot-a", name: "Scout", messageId: "message-a" },
  });
  expect(state.dismiss.mock.invocationCallOrder[0]).toBeLessThan(
    state.replace.mock.invocationCallOrder[0]!,
  );
});
it("keeps local name matching and does not duplicate conversation hits", async () => {
  state.search.mockResolvedValue([{ ...message, kind: "conversation", title: "Scout" }]);
  await type("Scout");
  await act(async () => vi.advanceTimersByTime(200));
  expect(container.querySelectorAll('button[aria-label^="Scout, Bot, "]')).toHaveLength(1);
  expect(row("Team, Group")).toBeNull();
});
it("opens a group after switching spaces and keeps the sheet on switch failure", async () => {
  state.selectSpace.mockResolvedValueOnce(false);
  await act(async () => row("Team, Group").click());
  expect(state.alert).toHaveBeenCalled();
  expect(state.replace).not.toHaveBeenCalled();
  await act(async () => row("Team, Group").click());
  expect(state.selectSpace).toHaveBeenCalledWith("space-b");
  expect(state.replace).toHaveBeenCalledWith({
    pathname: "/group-thread",
    params: { groupId: "group-a", name: "Team" },
  });
});
it("ignores stale server responses and restores chats when cleared", async () => {
  let held!: Deferred<(typeof message)[]>;
  state.search.mockImplementationOnce(() => {
    held = deferred<(typeof message)[]>();
    return held.promise;
  });
  await type("first");
  await act(async () => vi.advanceTimersByTime(200));
  await type("second");
  await act(async () => vi.advanceTimersByTime(200));
  expect(container.textContent).toContain("No results");
  expect(state.announce).toHaveBeenCalledExactlyOnceWith("No results");
  await act(async () => held.resolve([message]));
  expect(row("Found note, Message")).toBeNull();
  await type("");
  expect(row("Scout, Bot")).not.toBeNull();
});
it("announces No results once when a finished query has no rows", async () => {
  await type("nothing");
  await act(async () => vi.advanceTimersByTime(200));
  expect(container.textContent).toContain("No results");
  expect(state.announce).toHaveBeenCalledExactlyOnceWith("No results");
});

it("says nothing while the query is still searching", async () => {
  const held = deferred<(typeof message)[]>();
  state.search.mockImplementationOnce(() => held.promise);
  await type("nothing");
  await act(async () => vi.advanceTimersByTime(200));
  expect(container.textContent).toContain("Searching…");
  expect(state.announce).not.toHaveBeenCalled();
  await act(async () => held.resolve([]));
  expect(state.announce).toHaveBeenCalledExactlyOnceWith("No results");
});

it("does not announce a failed search, which has its own alert", async () => {
  state.search.mockRejectedValueOnce(new Error("Search is unavailable right now"));
  await type("nothing");
  await act(async () => vi.advanceTimersByTime(200));
  expect(container.querySelector('[role="alert"]')?.textContent).toBe(
    "Search is unavailable right now",
  );
  expect(state.announce).not.toHaveBeenCalled();
});

it("does not announce when the query is cleared mid-search", async () => {
  const held = deferred<(typeof message)[]>();
  state.search.mockImplementationOnce(() => held.promise);
  await type("nothing");
  await act(async () => vi.advanceTimersByTime(200));
  await type("");
  await act(async () => held.resolve([]));
  expect(container.textContent).not.toContain("No results");
  expect(state.announce).not.toHaveBeenCalled();
});

it("does not announce a query typed after clearing until its own search finishes", async () => {
  await type("nothing");
  await act(async () => vi.advanceTimersByTime(200));
  await type("");
  await type("nothing else");
  expect(state.announce).toHaveBeenCalledOnce();
  await act(async () => vi.advanceTimersByTime(200));
  expect(state.announce).toHaveBeenCalledTimes(2);
  expect(state.announce).toHaveBeenLastCalledWith("No results");
});

it("says the search failed instead of no results, ignoring superseded and cleared requests", async () => {
  const pending: {
    resolve: (hits: (typeof message)[]) => void;
    reject: (error: unknown) => void;
  }[] = [];
  state.search.mockImplementation(
    () =>
      new Promise((resolve, reject) => {
        pending.push({ resolve, reject });
      }),
  );
  async function search(text: string) {
    await type(text);
    await act(async () => vi.advanceTimersByTime(200));
  }
  await search("first");
  await act(async () => pending[0]!.reject(new Error("Search is unavailable right now")));
  expect(container.querySelector('[role="alert"]')?.textContent).toBe(
    "Search is unavailable right now",
  );
  expect(container.textContent).not.toContain("No results");

  await act(async () =>
    [...container.querySelectorAll("button")].find((b) => b.textContent === "Try again")!.click(),
  );
  expect(container.textContent).toBe("CloseSearching…");
  await act(async () => vi.advanceTimersByTime(200));
  expect(state.search).toHaveBeenLastCalledWith("first", expect.any(AbortSignal), {});
  await act(async () => pending[1]!.resolve([]));
  expect(container.textContent).toBe("CloseNo results");
  expect(state.announce).toHaveBeenCalledExactlyOnceWith("No results");

  await search("Scout");
  expect(container.textContent).not.toContain("Search is unavailable right now");
  await act(async () => pending[2]!.reject(new Error("Search is unavailable right now")));
  expect(row("Scout, Bot")).not.toBeNull();
  expect(container.querySelector('[role="alert"]')?.textContent).toBe(
    "Search is unavailable right now",
  );

  await search("third");
  await search("fourth");
  await act(async () => pending[3]!.reject(new Error("Search is unavailable right now")));
  expect(container.textContent).toBe("CloseSearching…");
  await act(async () => pending[4]!.resolve([message]));
  expect(row("Found note, Message")).not.toBeNull();
  expect(container.textContent).not.toContain("Search is unavailable right now");

  await search("fifth");
  await type("");
  await act(async () => pending[5]!.reject(new Error("Search is unavailable right now")));
  expect(row("Scout, Bot")).not.toBeNull();
  expect(container.textContent).not.toContain("Search is unavailable right now");
  expect(state.search).toHaveBeenCalledTimes(6);
});
it("retries focus after the sheet attaches and keeps the native search keyboard options", () => {
  const field = container.querySelector("input")!;
  const focus = vi.spyOn(field, "focus");
  act(() => vi.advanceTimersByTime(350));
  expect(focus).toHaveBeenCalledOnce();
  expect(JSON.parse(field.dataset.keyboard!)).toMatchObject({
    autoFocus: true,
    autoCorrect: false,
    autoCapitalize: "none",
    returnKeyType: "search",
    keyboardAppearance: "dark",
    clearButtonMode: "while-editing",
    placeholder: "Search",
  });
});

it("opens an inbox bot with the home thread destination", async () => {
  await act(async () => row("Scout, Bot").click());
  expect(state.selectSpace).toHaveBeenCalledWith("space-a");
  expect(state.replace).toHaveBeenCalledWith({
    pathname: "/thread",
    params: { botId: "bot-a", name: "Scout" },
  });
});

it("clears the Android field and restores inbox chats", async () => {
  state.platform.OS = "android";
  await type("no match");
  await act(async () => row("Clear").click());
  expect(container.querySelector("input")!.value).toBe("");
  expect(row("Scout, Bot")).not.toBeNull();
});

it.each(["space switch", "keyboard dismiss"] as const)(
  "cancels navigation when closed during a pending %s",
  async (stage) => {
    const pending = deferred();
    if (stage === "space switch") {
      state.selectSpace.mockImplementationOnce(async (id: string) => {
        state.spaceId = id;
        await pending.promise;
        state.persistedSpaceId = id;
        return true;
      });
    } else {
      state.dismiss.mockReturnValueOnce(pending.promise);
    }
    const focus = vi.spyOn(container.querySelector("input")!, "focus");
    await act(async () => row("Team, Group").click());
    await act(async () => row("Scout, Bot").click());
    expect(state.selectSpace).toHaveBeenCalledOnce();
    await act(async () =>
      container.querySelector<HTMLButtonElement>('[data-testid="search-sheet-close"]')!.click(),
    );
    await act(async () => pending.resolve());
    act(() => vi.advanceTimersByTime(350));
    expect(focus).not.toHaveBeenCalled();
    expect(state.replace).not.toHaveBeenCalled();
    expect(state.spaceId).toBe("space-a");
    expect(state.persistedSpaceId).toBe("space-a");
    if (stage === "space switch") expect(state.dismiss).not.toHaveBeenCalled();
  },
);

it.each(
  ["blur", "unmount"].flatMap((event) =>
    ["space switch", "keyboard dismiss"].map((stage) => ({ event, stage })),
  ),
)("cancels pending $stage on $event and restores the space", async ({ event, stage }) => {
  const pending = deferred();
  if (stage === "space switch") {
    state.selectSpace.mockImplementationOnce(async (id: string) => {
      state.spaceId = id;
      await pending.promise;
      state.persistedSpaceId = id;
      return true;
    });
  } else {
    state.dismiss.mockReturnValueOnce(pending.promise);
  }
  await act(async () => row("Team, Group").click());
  act(() => {
    if (event === "unmount") root.unmount();
    else state.lifecycle.get(event)!();
  });
  await act(async () => pending.resolve());
  expect(state.replace).not.toHaveBeenCalled();
  expect(state.spaceId).toBe("space-a");
  expect(state.persistedSpaceId).toBe("space-a");
});

it.each(["space switch", "keyboard dismiss"])(
  "cancels a pending %s as soon as a native dismissal starts",
  async (stage) => {
    const pending = deferred();
    if (stage === "space switch") {
      state.selectSpace.mockImplementationOnce(async (id: string) => {
        state.spaceId = id;
        await pending.promise;
        state.persistedSpaceId = id;
        return true;
      });
    } else {
      state.dismiss.mockReturnValueOnce(pending.promise);
    }
    await act(async () => row("Team, Group").click());
    // The sheet is still focused: blur only follows once the dismissal animation ends.
    act(() => state.transitionStart?.({ data: { closing: true } }));
    await act(async () => pending.resolve());
    expect(state.replace).not.toHaveBeenCalled();
    expect(state.spaceId).toBe("space-a");
    expect(state.persistedSpaceId).toBe("space-a");
  },
);

it("keeps a reopened tap when the cancelled tap restores its space during lookup", async () => {
  const keyboard = deferred();
  state.dismiss.mockReturnValueOnce(keyboard.promise);
  await act(async () => row("Team, Group").click());
  expect(state.dismiss).toHaveBeenCalledOnce();
  act(() => state.transitionStart?.({ data: { closing: true } }));
  act(() => state.transitionStart?.({ data: { closing: false } }));
  await act(async () => {
    row("Scout, Bot").click();
    keyboard.resolve();
  });
  expect(state.replace).toHaveBeenCalledWith({
    pathname: "/thread",
    params: { botId: "bot-a", name: "Scout" },
  });
});

it("opens results again after an abandoned dismissal gesture", async () => {
  act(() => state.transitionStart?.({ data: { closing: true } }));
  act(() => state.transitionStart?.({ data: { closing: false } }));
  await act(async () => row("Team, Group").click());
  expect(state.replace).toHaveBeenCalledOnce();
});

it("keeps the selected space when successful navigation removes the sheet", async () => {
  state.replace.mockImplementationOnce(() => state.lifecycle.get("blur")!());
  await act(async () => row("Team, Group").click());
  expect(state.replace).toHaveBeenCalledOnce();
  expect(state.spaceId).toBe("space-b");
  expect(state.persistedSpaceId).toBe("space-b");
});

it.each(["space-c", "space-b"])(
  "does not restore over a newer pending selection of %s after closing during keyboard dismissal",
  async (nextSpace) => {
    const dismiss = deferred();
    state.dismiss.mockReturnValueOnce(dismiss.promise);
    await act(async () => row("Team, Group").click());
    expect(state.spaceId).toBe("space-b");
    await act(async () =>
      container.querySelector<HTMLButtonElement>('[data-testid="search-sheet-close"]')!.click(),
    );

    let finishCleanup!: Deferred;
    state.selectSpace.mockImplementationOnce(async (id: string) => {
      finishCleanup = deferred();
      await finishCleanup.promise;
      state.spaceId = id;
      state.persistedSpaceId = id;
      return true;
    });
    const homeSelection = selectSpace(nextSpace);
    // Home has started selecting, but storage cleanup still leaves B in memory.
    expect(state.spaceId).toBe("space-b");
    await act(async () => dismiss.resolve());
    expect(state.selectSpace.mock.calls).toEqual([["space-b"], [nextSpace]]);
    expect(state.replace).not.toHaveBeenCalled();
    await act(async () => {
      finishCleanup.resolve();
      expect(await homeSelection).toBe(true);
    });
    expect(state.spaceId).toBe(nextSpace);
    expect(state.persistedSpaceId).toBe(nextSpace);
    expect(state.alert).not.toHaveBeenCalled();
  },
);

it.each(
  ["space switch", "keyboard dismiss"].flatMap((stage) =>
    ["space-c", "space-b"].map((nextSpace) => ({ stage, nextSpace })),
  ),
)(
  "skips stale navigation after a newer pending $nextSpace selection during $stage",
  async ({ stage, nextSpace }) => {
    const pending = deferred();
    if (stage === "space switch") {
      state.selectSpace.mockImplementationOnce(async (id: string) => {
        state.spaceId = id;
        await pending.promise;
        state.persistedSpaceId = id;
        return true;
      });
    } else {
      state.dismiss.mockReturnValueOnce(pending.promise);
    }
    await act(async () => row("Team, Group").click());

    let finishCleanup!: Deferred;
    state.selectSpace.mockImplementationOnce(async (id: string) => {
      finishCleanup = deferred();
      await finishCleanup.promise;
      state.spaceId = id;
      state.persistedSpaceId = id;
      return true;
    });
    const homeSelection = selectSpace(nextSpace);
    // The newer request owns the selection even while B remains active.
    expect(state.spaceId).toBe("space-b");
    await act(async () => pending.resolve());
    expect(state.replace).not.toHaveBeenCalled();
    expect(state.selectSpace.mock.calls).toEqual([["space-b"], [nextSpace]]);
    expect(state.alert).not.toHaveBeenCalled();
    if (stage === "space switch") expect(state.dismiss).not.toHaveBeenCalled();
    await act(async () => {
      finishCleanup.resolve();
      expect(await homeSelection).toBe(true);
    });
    expect(state.spaceId).toBe(nextSpace);
    expect(state.persistedSpaceId).toBe(nextSpace);

    // The focused sheet must allow another row tap after aborting the stale open.
    await act(async () => row("Team, Group").click());
    expect(state.replace).toHaveBeenCalledOnce();
    expect(state.selectSpace.mock.calls).toEqual([["space-b"], [nextSpace], ["space-b"]]);
  },
);

it.each(["session", "server", "selection"])(
  "does not restore a cancelled attempt over a newer %s",
  async (changed) => {
    const held = deferred();
    state.dismiss.mockReturnValueOnce(held.promise);
    await act(async () => row("Team, Group").click());
    act(() => state.lifecycle.get("blur")!());
    if (changed === "session") state.generation++;
    else if (changed === "server") state.apiBase = "https://other.example.test";
    else state.spaceId = "space-c";
    await act(async () => held.resolve());
    expect(state.replace).not.toHaveBeenCalled();
    expect(state.selectSpace).toHaveBeenCalledOnce();
  },
);

it("drops a server hit missing from the inbox when another space wins during dismissal", async () => {
  state.search.mockResolvedValue([{ ...message, botId: "bot-outside-roster" }]);
  await type("matching");
  await act(async () => vi.advanceTimersByTime(200));
  const held = deferred();
  state.dismiss.mockReturnValueOnce(held.promise);
  await act(async () => row("Found note, Message").click());
  expect(state.dismiss).toHaveBeenCalledOnce();
  await act(async () => {
    await selectSpace("space-b");
    held.resolve();
  });
  expect(state.replace).not.toHaveBeenCalled();
});

it("returns to the original space when a reopened tap supersedes a pending restoration and closes", async () => {
  const first = deferred();
  const second = deferred();
  const restoration = deferred<boolean>();
  state.dismiss.mockReturnValueOnce(first.promise).mockReturnValueOnce(second.promise);
  await act(async () => row("Team, Group").click());
  act(() => state.transitionStart?.({ data: { closing: true } }));
  act(() => state.transitionStart?.({ data: { closing: false } }));

  // Storage cleanup delays the first restoration before it can update the selected space.
  state.selectSpace.mockReturnValueOnce(restoration.promise);
  await act(async () => {
    row("Scout, Bot").click();
    first.resolve();
  });
  expect(state.dismiss).toHaveBeenCalledTimes(2);
  act(() => state.transitionStart?.({ data: { closing: true } }));
  await act(async () => {
    second.resolve();
    restoration.resolve(false);
  });
  expect(state.replace).not.toHaveBeenCalled();
  expect(state.spaceId).toBe("space-a");
  expect(state.persistedSpaceId).toBe("space-a");
});

it("searches again for the picked kind, and says No results only once something was typed", async () => {
  await act(async () => row("Files").click());
  expect(container.textContent).toBe("Close");
  await act(async () => row("Bots").click());
  expect(row("Scout, Bot")).not.toBeNull();
  expect(container.textContent).not.toContain("Team");

  await act(async () => row("Files").click());
  await type("matching");
  await act(async () => vi.advanceTimersByTime(200));
  expect(container.textContent).toContain("No results");

  state.search.mockResolvedValue([message]);
  await act(async () => row("Messages").click());
  await act(async () => vi.advanceTimersByTime(200));
  expect(state.search).toHaveBeenLastCalledWith("matching", expect.any(AbortSignal), {
    kind: "message",
  });
  expect(row("Found note, Message")).not.toBeNull();
});
