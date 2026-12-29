// @vitest-environment ctrl-dom

import { i18n } from "@lingui/core";
import type { Artifact } from "@rakazo/contracts";
import { deferred, flush } from "@rakazo/core/test-async";
import type { ReactNode } from "react";
import { act, createElement, useEffect } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import ArtifactDetail from "../../app/artifact";
import { clearQueries } from "../query/query";
import { readArtifactDetail } from "./artifact-detail-file";
import { artifactContentRead } from "./artifact-detail-read";

i18n.loadAndActivate({ locale: "en", messages: {} });

const state = vi.hoisted(() => ({
  id: "a",
  focused: true,
  gallery: undefined as string | undefined,
  changeActive: undefined as ((id: string) => void) | undefined,
  refresh: undefined as (() => Promise<unknown>) | undefined,
  actions: [] as { text: string; onPress: () => void }[],
  setOptions: vi.fn(),
  back: vi.fn(),
  alert: vi.fn(),
  remove: vi.fn(),
  download: vi.fn(),
  getArtifact: vi.fn(),
  listVersions: vi.fn(),
  downloadBytes: vi.fn(),
  spaceId: "test-space",
  mimeType: "text/plain",
  fileUri: "file:///test",
  fileExists: true,
  fileSize: 4,
  tapCell: undefined as ((data: string) => void) | undefined,
  copy: vi.fn(),
  options: {} as { headerRight?: () => ReactNode; title?: string },
}));
vi.mock("expo", () => ({ requireOptionalNativeModule: () => null }));
vi.mock("expo-file-system", () => ({ FileMode: {} }));
vi.mock("expo-clipboard", () => ({ setStringAsync: state.copy }));
vi.mock("../inbox/activity", () => ({ formatActivityRelativeTime: () => "now" }));
vi.mock("../notifications/live-notifications", () => ({}));
vi.mock("expo-router", () => ({
  useLocalSearchParams: () => ({ artifactId: state.id, gallery: state.gallery }),
  useIsFocused: () => state.focused,
  useRouter: () => ({ back: state.back }),
  useNavigation: () => ({ setOptions: state.setOptions }),
  useFocusEffect: (effect: () => () => void) => {
    useEffect(() => (state.focused ? effect() : undefined), [effect, state.focused]);
  },
}));
vi.mock("../api/roster-signals", () => ({
  useSpaceChanges: (_kind: string, refresh: () => Promise<unknown>) => {
    state.refresh = refresh;
  },
}));
vi.mock("../api/api", () => ({
  currentApiBase: () => "https://fixture.example",
  selectedSpaceId: () => state.spaceId,
  captureApiRequestContext: async () => ({
    apiBase: "https://fixture.example",
    sessionGeneration: 0,
    headers: { "x-rakazo-space-id": "test-space" },
  }),
  rpc: (proc: string, input: { familyId?: string; artifactId?: string }) => {
    if (proc === "artifacts/listVersions") return state.listVersions(input.familyId);
    if (proc === "artifacts/remove") return state.remove(input.artifactId);
    if (proc === "artifacts/getById") return state.getArtifact(input.artifactId);
    throw new Error(`Unexpected RPC: ${proc}`);
  },
}));
vi.mock("../api/session", () => ({ currentSessionGeneration: () => 0 }));
vi.mock("../platform/app-foreground", () => ({ useAppForeground: () => true }));
vi.mock("../../components/native/native-action-button", () => ({
  NativeActionButton: ({ label, onPress }: { label: string; onPress: () => void }) =>
    createElement("button", { type: "button", "aria-label": label, onClick: onPress }, label),
}));
vi.mock("react-native", () => {
  const component = ({
    children,
    accessibilityLabel,
    onPress,
  }: {
    children?: ReactNode;
    accessibilityLabel?: string;
    onPress?: () => void;
  }) => createElement("div", { "aria-label": accessibilityLabel, onClick: onPress }, children);
  return {
    View: component,
    Text: component,
    ScrollView: component,
    Pressable: component,
    Image: component,
    FlatList: component,
    ActivityIndicator: () => null,
    Platform: {
      OS: "android",
      select: <T,>(values: { android?: T; default?: T }) => values.android ?? values.default,
    },
    StyleSheet: { create: (value: unknown) => value },
    Alert: { alert: state.alert },
    I18nManager: { isRTL: false },
  };
});
vi.mock("@rakazo/chat-ui/native", () => ({ ChatMarkdown: () => null }));
vi.mock("../../components/native/native-symbol", () => ({ NativeSymbol: () => null }));
vi.mock("../../components/media/pdf-preview", () => ({ PdfPreview: () => null }));
vi.mock("../../components/media/sandboxed-html-preview", () => ({
  SandboxedHtmlPreview: ({ onMessage }: { onMessage?: (data: string) => void }) => {
    state.tapCell = onMessage;
    return null;
  },
}));
vi.mock("../../components/media/video-preview", () => ({ VideoPreview: () => null }));
vi.mock("../../components/media/artifact-media-pager", () => ({
  ArtifactMediaPager: ({
    onActiveIdChange,
    children,
  }: {
    onActiveIdChange: (id: string) => void;
    children: ReactNode;
  }) => {
    state.changeActive = onActiveIdChange;
    return children;
  },
}));
vi.mock("./artifact-open", () => ({
  artifactDetailFile: () => ({
    create: () => {},
    writeSync: () => {},
    text: async () => "text",
    uri: state.fileUri,
    exists: state.fileExists,
    size: state.fileSize,
  }),
  shareLocalFile: vi.fn(),
}));
vi.mock("./artifact-bytes", () => ({ downloadArtifactBytes: state.downloadBytes }));
vi.mock("./artifact-download", () => ({ downloadArtifactToDevice: state.download }));
vi.mock("../layout/floating-header", () => ({ useFloatingHeaderInset: () => 0 }));
vi.mock("../layout/side-insets", () => ({ useSideInsets: () => ({}) }));
vi.mock("../native/native-controls", () => ({ iosAtLeast: () => false }));
vi.mock("../native/native", () => ({
  native: {},
  useMobileTokens: () => ({}),
  useResolvedAppearance: () => "light",
  useThemedStyles: () => ({}),
}));
vi.mock("../appearance/appearance", () => ({ mobileTokens: () => ({}) }));
vi.mock("../messages/message-action-sheet", () => ({
  presentMessageActionSheet: ({ actions }: { actions: typeof state.actions }) => {
    state.actions = actions;
  },
}));

let container: HTMLDivElement;
let root: ReturnType<typeof createRoot>;
let mounted: boolean;
beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  state.id = "a";
  state.focused = true;
  state.gallery = undefined;
  state.changeActive = undefined;
  state.refresh = undefined;
  state.actions = [];
  state.options = {};
  state.setOptions.mockImplementation((options: typeof state.options) => {
    state.options = options;
  });
  state.back.mockReset();
  state.alert.mockReset();
  state.remove.mockReset();
  state.download.mockReset();
  state.getArtifact.mockReset();
  state.downloadBytes.mockReset().mockResolvedValue(false);
  state.listVersions.mockReset().mockImplementation(async (id: string) => [{ id }]);
  state.getArtifact.mockImplementation(async (id: string) => ({
    id,
    name: id,
    mimeType: state.mimeType,
    contentBase64: "",
  }));
  state.spaceId = "test-space";
  state.mimeType = "text/plain";
  state.fileUri = "file:///test";
  state.fileExists = true;
  state.fileSize = 4;
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
  mounted = true;
});
afterEach(() => {
  if (mounted) act(() => root.unmount());
  clearQueries();
  container.remove();
  vi.unstubAllGlobals();
});
async function waitForTitle(title: string) {
  await vi.waitFor(async () => {
    await act(async () => flush());
    expect(state.options.title).toBe(title);
    expect(state.options.headerRight).toBeTypeOf("function");
  });
}
async function render(waitForReady = true) {
  await act(async () => root.render(<ArtifactDetail />));
  if (waitForReady) await waitForTitle(state.id);
}
async function openActions() {
  const node = document.createElement("div");
  const buttons = createRoot(node);
  act(() => buttons.render(state.options.headerRight?.()));
  act(() => node.querySelector<HTMLElement>('[aria-label="More"]')!.click());
  act(() => buttons.unmount());
  return state.actions;
}
async function pressHeader(label: string) {
  const actions = await openActions();
  await act(async () => actions.find((action) => action.text === label)!.onPress());
}
async function startDelete() {
  const pending = deferred();
  state.remove.mockReturnValue(pending.promise);
  await render();
  await pressHeader("Delete");
  await act(async () =>
    state.alert.mock
      .lastCall![2].find((button: { style: string }) => button.style === "destructive")
      .onPress(),
  );
  expect(state.remove).toHaveBeenCalledWith("a");
  state.alert.mockClear();
  return pending;
}
it("returns after deleting the focused artifact", async () => {
  const pending = await startDelete();
  await act(async () => pending.resolve());
  expect(state.back).toHaveBeenCalledOnce();
});
it.each(["blur", "target", "unmount", "refocus"])("does not navigate after %s", async (change) => {
  const pending = await startDelete();
  if (change === "unmount") {
    act(() => root.unmount());
    mounted = false;
  } else if (change === "target") {
    state.id = "b";
    await render();
  } else {
    state.focused = false;
    await render();
    if (change === "refocus") {
      state.focused = true;
      await render();
    }
  }
  await act(async () => pending.resolve());
  expect(state.back).not.toHaveBeenCalled();
});
it("reports a current deletion failure without navigating", async () => {
  const pending = await startDelete();
  await act(async () => pending.reject(new Error("offline")));
  expect(state.back).not.toHaveBeenCalled();
  expect(state.alert).toHaveBeenCalledOnce();
});
it("ignores a failure after leaving the artifact", async () => {
  const pending = await startDelete();
  state.focused = false;
  await render();
  await act(async () => pending.reject(new Error("offline")));
  expect(state.alert).not.toHaveBeenCalled();
});
it("offers Download for an image and saves its cached file", async () => {
  state.mimeType = "image/png";
  state.download.mockResolvedValue("saved");
  await render();
  await pressHeader("Download");
  expect(state.download).toHaveBeenCalledWith("file:///test", "image/png", "a");
  expect(state.alert).toHaveBeenCalledWith("Saved to Photos");
});
it("shows a tapped cell's whole value and copies it", async () => {
  state.mimeType = "text/tab-separated-values";
  state.copy.mockResolvedValue(true);
  await render();
  const value = 'He said "hi"\nand left';
  act(() => state.tapCell!(JSON.stringify(value)));
  const [, shown, buttons] = state.alert.mock.lastCall!;
  expect(shown).toBe(value);
  buttons.find((button: { text: string }) => button.text === "Copy cell").onPress();
  expect(state.copy).toHaveBeenCalledWith(value);
});
it("does not offer Download for a text artifact", async () => {
  await render();
  const actions = await openActions();
  expect(actions.map((action) => action.text)).toEqual(["Share", "Delete"]);
});
it("reloads a purged cached file before saving", async () => {
  state.mimeType = "image/png";
  state.fileUri = "file:///gone";
  state.fileExists = false;
  state.download.mockResolvedValue("saved");
  await render();
  state.fileUri = "file:///fresh";
  await pressHeader("Download");
  await vi.waitFor(() => expect(state.download).toHaveBeenCalled());
  expect(state.download).toHaveBeenCalledWith("file:///fresh", "image/png", "a");
});
it("keeps a save from reporting over the next artifact", async () => {
  state.mimeType = "image/png";
  const saving = deferred<"saved">();
  state.download.mockReturnValue(saving.promise);
  await render();
  await pressHeader("Download");
  state.id = "b";
  await render();
  await act(async () => saving.resolve("saved"));
  expect(state.alert).not.toHaveBeenCalled();
});
it("starts the next artifact's save and deduplicates a return to the first", async () => {
  state.mimeType = "image/png";
  state.gallery = JSON.stringify(
    ["a", "b"].map((id) => ({ id, name: id, mimeType: state.mimeType })),
  );
  const saving = deferred<"saved">();
  state.download.mockReturnValueOnce(saving.promise).mockResolvedValue("shared");
  await render();
  await pressHeader("Download");
  await act(async () => state.changeActive?.("b"));
  await waitForTitle("b");
  await pressHeader("Download");
  await act(async () => state.changeActive?.("a"));
  await waitForTitle("a");
  await pressHeader("Download");
  expect(state.download.mock.calls.map(([, , name]) => name)).toEqual(["a", "b"]);
  await act(async () => saving.resolve("saved"));
  expect(state.alert).not.toHaveBeenCalled();
});
it("does not load the artifact the route left", async () => {
  const slow = deferred<{ id: string; name: string; mimeType: string; contentBase64: string }>();
  state.getArtifact.mockImplementation((id: string) =>
    id === "a"
      ? slow.promise
      : Promise.resolve({ id, name: id, mimeType: state.mimeType, contentBase64: "" }),
  );
  await render(false);
  await vi.waitFor(async () => {
    await act(async () => flush());
    expect(state.getArtifact).toHaveBeenCalledWith("a");
  });
  state.id = "b";
  await render();
  expect(state.getArtifact.mock.calls.map(([id]) => id)).toEqual(["a", "b"]);
  await act(async () =>
    slow.resolve({ id: "a", name: "a", mimeType: state.mimeType, contentBase64: "" }),
  );
  expect(state.options.title).toBe("b");
});

it("loads the artifact again from Retry after its content fails", async () => {
  state.getArtifact.mockRejectedValueOnce(new Error("Offline"));
  await act(async () => root.render(createElement(ArtifactDetail)));
  const retry = await vi.waitFor(async () => {
    await act(async () => flush());
    const button = container.querySelector<HTMLButtonElement>('button[aria-label="Retry"]');
    expect(button).not.toBeNull();
    return button!;
  });
  await act(async () => retry.click());
  await vi.waitFor(async () => {
    await act(async () => flush());
    expect(state.options.title).toBe("a");
  });
  expect(container.querySelector('button[aria-label="Retry"]')).toBeNull();
});

it("offers no retry for an artifact that is gone", async () => {
  state.listVersions.mockRejectedValue(
    Object.assign(new Error("Artifact not found"), { status: 404, code: "NOT_FOUND" }),
  );
  await act(async () => root.render(createElement(ArtifactDetail)));
  await vi.waitFor(async () => {
    await act(async () => flush());
    expect(container.textContent).toContain("Artifact not found");
  });
  expect(container.querySelector('button[aria-label="Retry"]')).toBeNull();
});

it("keeps the preview after a failed focus refresh without re-downloading it", async () => {
  await render();
  state.focused = false;
  await render(false);
  const offline = deferred<never>();
  state.listVersions.mockReturnValueOnce(offline.promise);
  state.focused = true;
  await render(false);
  await vi.waitFor(() => expect(state.listVersions).toHaveBeenCalledTimes(2));
  await act(async () => {
    offline.reject(new Error("Offline"));
    await flush();
  });
  expect(state.options.title).toBe("a");
  expect(await openActions()).toHaveLength(2);
  expect(state.getArtifact).toHaveBeenCalledOnce();
});

it("hides a removed artifact and disables actions from a previously opened menu", async () => {
  state.mimeType = "image/png";
  await render();
  const actions = await openActions();
  state.listVersions.mockRejectedValueOnce(
    Object.assign(new Error("Artifact not found"), {
      status: 404,
      code: "NOT_FOUND",
    }),
  );
  await act(async () => {
    await state.refresh?.();
    await flush();
  });
  await vi.waitFor(async () => {
    await act(async () => flush());
    expect(container.textContent).toContain("Artifact not found");
    expect(state.options.headerRight).toBeUndefined();
  });
  await act(async () => actions.find((action) => action.text === "Download")!.onPress());
  expect(state.getArtifact).toHaveBeenCalledOnce();
  expect(state.download).not.toHaveBeenCalled();
});

it("streams a listed file instead of reading it through the RPC", async () => {
  state.listVersions.mockResolvedValue([{ id: "a", name: "a", mimeType: "application/pdf" }]);
  state.downloadBytes.mockResolvedValue(true);
  await render();
  expect(state.downloadBytes).toHaveBeenCalledOnce();
  expect(state.getArtifact).not.toHaveBeenCalled();
});

it("reads a listed file through the RPC when the server cannot stream it", async () => {
  state.listVersions.mockResolvedValue([{ id: "a", name: "a", mimeType: "application/pdf" }]);
  await render();
  expect(state.downloadBytes).toHaveBeenCalledOnce();
  expect(state.getArtifact).toHaveBeenCalledOnce();
});

it("does not stream a file for a Space that is no longer selected", async () => {
  const read = artifactContentRead("a");
  const request = { signal: new AbortController().signal } as Parameters<typeof read.queryFn>[0];
  const listed = { id: "a", mimeType: "application/pdf" } as Artifact;
  state.downloadBytes.mockImplementation(async (_context, _id, _file, { assertCurrent }) => {
    assertCurrent();
    state.spaceId = "other-space";
    assertCurrent();
    return true;
  });
  await expect(readArtifactDetail(read, request, listed)).rejects.toThrow("Something went wrong");
  expect(state.downloadBytes).toHaveBeenCalledOnce();
  await expect(readArtifactDetail(read, request, listed)).rejects.toThrow("Something went wrong");
  expect(state.downloadBytes).toHaveBeenCalledOnce();
});

it("says a page too large to preview can be shared instead", async () => {
  state.mimeType = "text/html";
  state.fileSize = 10 * 1024 * 1024 + 1;
  await render();
  expect(container.textContent).toContain("too large to preview");
});
