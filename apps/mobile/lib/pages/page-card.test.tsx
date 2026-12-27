// @vitest-environment jsdom
import type { ReactNode, Ref } from "react";
import { act, createElement, useEffect } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vitest";
import {
  ThreadMediaViewportContext,
  threadMediaViewport,
} from "../thread/scroll/thread-media-viewport";

const host = vi.hoisted(() => ({
  detail: null as unknown,
  runtimeFails: false,
  pressed: [] as unknown[],
  press: undefined as (() => void) | undefined,
  post: undefined as ((message: string) => void) | undefined,
}));

vi.mock("react-native", () => ({
  Pressable: ({
    children,
    onPress,
    onLayout,
    disabled,
  }: {
    children?: ReactNode;
    onPress?: () => void;
    onLayout?: (event: { nativeEvent: { layout: { width: number } } }) => void;
    disabled?: boolean;
  }) => {
    host.press = disabled ? undefined : onPress;
    useEffect(() => onLayout?.({ nativeEvent: { layout: { width: 320 } } }), [onLayout]);
    return createElement("div", {}, children);
  },
  Text: ({ children }: { children?: ReactNode }) => createElement("p", {}, children),
  View: ({ children, ref }: { children?: ReactNode; ref?: Ref<HTMLDivElement> }) =>
    createElement("div", { ref }, children),
  StyleSheet: { create: (styles: unknown) => styles },
}));
vi.mock("react-native-svg", () => ({
  default: () => null,
  Defs: () => null,
  LinearGradient: () => null,
  Rect: () => null,
  Stop: () => null,
}));
vi.mock("expo-router", () => ({
  useRouter: () => ({ push: (href: unknown) => host.pressed.push(href) }),
}));
vi.mock("@rakazo/chat-ui/native", () => ({ PageIcon: () => null }));
vi.mock("../../components/media/sandboxed-html-preview", () => ({
  SandboxedHtmlPreview: ({ onMessage }: { onMessage: (message: string) => void }) => {
    host.post = onMessage;
    return createElement("iframe");
  },
}));
vi.mock("../api/api", () => ({ currentApiBase: () => "https://app.example", rpc: vi.fn() }));
vi.mock("../api/session", () => ({ registerSessionDiskCache: () => undefined }));
vi.mock("./page-runtime", () => ({ loadPageRuntime: async () => "" }));
vi.mock("../native/native", () => ({
  useMobileTokens: () => ({}),
  useResolvedAppearance: () => "light",
}));
vi.mock("./page-card-detail", () => ({ usePageCardDetail: () => host.detail }));
vi.mock("./pages", async (original) => ({
  ...(await original<typeof import("./pages")>()),
  pageDocument: async () => {
    if (host.runtimeFails) throw new Error("Page runtime returned 503");
    return "<p>page</p>";
  },
}));

const { PageCard } = await import("./page-card");

async function card() {
  const container = document.createElement("div");
  const root = createRoot(container);
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  await act(async () =>
    root.render(
      createElement(PageCard, {
        block: { kind: "page", pageId: "page-1", version: 1, title: "Plan" },
        messageId: "m1",
      }),
    ),
  );
  return { container, unmount: () => act(() => root.unmount()) };
}

it("says a preview could not load instead of showing a blank card, and still opens the page", async () => {
  host.detail = { id: "page-1", title: "Plan", code: "code", currentVersion: 1 };
  host.runtimeFails = true;
  const failed = await card();
  expect(failed.container.textContent).toContain("This page couldn't load");
  host.press?.();
  expect(host.pressed).toEqual([{ pathname: "/page", params: { pageId: "page-1" } }]);
  failed.unmount();

  // A page whose details could not be read says the same.
  host.detail = "failed";
  const unread = await card();
  expect(unread.container.textContent).toContain("This page couldn't load");
  unread.unmount();

  host.detail = { id: "page-1", title: "Plan", code: "code", currentVersion: 1 };
  host.runtimeFails = false;
  const shown = await card();
  expect(shown.container.textContent).not.toContain("couldn't load");
  shown.unmount();
});

it("drops a shown preview when a refresh of the page fails", async () => {
  host.runtimeFails = false;
  host.detail = { id: "page-1", title: "Plan", code: "code", currentVersion: 1 };
  const container = document.createElement("div");
  const root = createRoot(container);
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const render = () =>
    act(async () =>
      root.render(
        createElement(PageCard, {
          block: { kind: "page", pageId: "page-1", version: 1, title: "Plan" },
          messageId: "m1",
        }),
      ),
    );
  await render();
  expect(container.querySelector("iframe")).not.toBeNull();

  host.detail = "failed";
  await render();
  expect(container.querySelector("iframe")).toBeNull();
  expect(container.textContent).toContain("This page couldn't load");

  // A newer version whose preview cannot build drops the older one too.
  host.detail = { id: "page-1", title: "Plan", code: "code", currentVersion: 1 };
  await render();
  expect(container.querySelector("iframe")).not.toBeNull();
  host.runtimeFails = true;
  host.detail = { id: "page-1", title: "Plan", code: "code-2", currentVersion: 2 };
  await render();
  expect(container.querySelector("iframe")).toBeNull();
  expect(container.textContent).toContain("This page couldn't load");
  act(() => root.unmount());
});

it("shows the Specific people audience on a Page card", async () => {
  host.runtimeFails = false;
  host.detail = {
    id: "page-1",
    title: "Plan",
    code: "code",
    currentVersion: 1,
    visibility: "people",
  };
  const shown = await card();
  expect(shown.container.textContent).toContain("Specific people");
  await shown.unmount();
});

it("says a Page card is shared with the whole Space", async () => {
  host.runtimeFails = false;
  host.detail = {
    id: "page-1",
    title: "Plan",
    code: "code",
    currentVersion: 1,
    visibility: "people",
    spaceWide: true,
  };
  const shown = await card();
  expect(shown.container.textContent).toContain("Everyone in this Space");
  await shown.unmount();
});

it("stops a WebGL preview while it is out of the chat's view, and keeps an ordinary one", async () => {
  host.runtimeFails = false;
  host.detail = { id: "page-1", title: "Plan", code: "code", currentVersion: 1 };
  let top = 900;
  const bounds = vi
    .spyOn(HTMLElement.prototype, "getBoundingClientRect")
    .mockImplementation(() => new DOMRect(0, top, 320, 180));
  const viewport = threadMediaViewport(() => ({
    getBoundingClientRect: () => new DOMRect(0, 100, 320, 500),
  }));
  const container = document.createElement("div");
  const root = createRoot(container);
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const scrollTo = async (next: number) => {
    top = next;
    await act(async () => viewport.refresh());
  };
  const running = () => container.querySelector("iframe") !== null;
  try {
    await act(async () =>
      root.render(
        createElement(
          ThreadMediaViewportContext,
          { value: viewport },
          createElement(PageCard, {
            block: { kind: "page", pageId: "page-1", version: 1, title: "Plan" },
            messageId: "m1",
          }),
        ),
      ),
    );
    await scrollTo(900);
    expect(running()).toBe(true);

    // It starts drawing below the view, so it stops without waiting for a scroll.
    await act(async () => host.post?.(JSON.stringify({ type: "rakazo-page:webgl" })));
    expect(running()).toBe(false);

    await scrollTo(200);
    expect(running()).toBe(true);

    // The browser gave the drawing up: it starts afresh, once.
    const shown = () => container.querySelector("iframe");
    const lose = () =>
      act(async () => host.post?.(JSON.stringify({ type: "rakazo-page:webgl-lost" })));
    const first = shown();
    await lose();
    const second = shown();
    expect(second).not.toBeNull();
    expect(second).not.toBe(first);
    await lose();
    expect(shown()).toBe(second);

    await scrollTo(-400);
    expect(running()).toBe(false);
  } finally {
    act(() => root.unmount());
    bounds.mockRestore();
  }
});
