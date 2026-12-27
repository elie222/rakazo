// @vitest-environment jsdom
import { deferred } from "@rakazo/core/test-async";
import type { ReactNode } from "react";
import { act, createElement, useLayoutEffect } from "react";
import { createRoot } from "react-dom/client";
import type { PressableProps } from "react-native";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import {
  imageArtifactPreview,
  peekImageArtifactPreview,
  subscribeImageArtifactPreview,
} from "../../lib/artifacts/artifact-open";
import { ThreadColumnLayoutContext } from "../../lib/thread/scroll/thread-column";
import { InlineImageAttachment } from "./inline-image-attachment";

const recordPressable = vi.hoisted(() => vi.fn<(props: PressableProps) => void>());
const recordFailure = vi.hoisted(() => vi.fn());

vi.mock("react-native", () => ({
  Pressable: (props: { children?: ReactNode }) => {
    recordPressable(props);
    return createElement("div", null, props.children);
  },
  View: ({ children }: { children?: ReactNode }) => createElement("div", null, children),
  Text: ({ children }: { children?: ReactNode }) => createElement("span", null, children),
  ActivityIndicator: ({ accessibilityLabel }: { accessibilityLabel: string }) =>
    createElement("span", { "aria-label": accessibilityLabel }),
  Image: ({ style }: { style?: unknown }) =>
    createElement("span", {
      "data-preview": "",
      "data-style": JSON.stringify(
        Array.isArray(style) ? Object.assign({}, ...style) : (style ?? {}),
      ),
    }),
  StyleSheet: { create: <T,>(styles: T) => styles },
  useWindowDimensions: () => ({ width: 390 }),
}));
vi.mock("../../lib/appearance/appearance", () => ({
  mobileTokens: () => ({ muted: "token-muted", mutedForeground: "token-muted-foreground" }),
}));
vi.mock("../../lib/artifacts/artifact-open", () => ({
  imageArtifactPreview: vi.fn(),
  peekImageArtifactPreview: vi.fn(() => undefined),
  subscribeImageArtifactPreview: vi.fn(() => () => undefined),
}));
vi.mock("../ui/load-failure", () => ({
  LoadFailure: (props: { message: string; onRetry: () => void; messageProps?: object }) => {
    recordFailure(props.messageProps);
    return createElement("button", { type: "button", onClick: props.onRetry }, props.message);
  },
}));

beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  recordPressable.mockClear();
  vi.mocked(imageArtifactPreview).mockReset();
  vi.mocked(peekImageArtifactPreview).mockReset();
  vi.mocked(subscribeImageArtifactPreview).mockClear();
});
afterEach(() => {
  vi.unstubAllGlobals();
});

it.each(["failed", "ready"] as const)(
  "names the %s image control without losing message actions",
  async (outcome) => {
    const preview = deferred<Awaited<ReturnType<typeof imageArtifactPreview>>>();
    vi.mocked(imageArtifactPreview).mockReturnValue(preview.promise);
    const name = "agenda-photo.png";
    const onOpen = vi.fn();
    const actions = {
      onLongPress: vi.fn(),
      accessibilityActions: [{ name: "copy", label: "Copy" }],
      onAccessibilityAction: vi.fn(),
    };
    const container = document.createElement("div");
    const root = createRoot(container);
    try {
      await act(async () =>
        root.render(
          <InlineImageAttachment
            threadTarget={{ botId: "bot-1" }}
            artifactId="image-1"
            name={name}
            mimeType="image/png"
            onOpen={onOpen}
            pressableProps={actions}
            labelColor="token-foreground"
          />,
        ),
      );

      const loading = recordPressable.mock.lastCall?.[0];
      expect(loading).toMatchObject(actions);
      expect(loading?.accessibilityRole).toBeUndefined();
      expect(loading?.accessibilityLabel).toBeUndefined();
      expect(loading?.onPress).toBeUndefined();
      expect(container.querySelector('[aria-label="Loading image…"]')).not.toBeNull();
      expect(container.textContent).not.toContain(name);

      await act(async () => {
        if (outcome === "failed") preview.reject(new Error("Preview unavailable"));
        else preview.resolve({ uri: "file:///mock-preview.png", size: { width: 50, height: 40 } });
      });

      const open = recordPressable.mock.lastCall?.[0];
      if (outcome === "failed") {
        // A screen reader reaches Retry only when the row is not one item to it.
        const { onLongPress, ...messageActions } = actions;
        expect(open).toMatchObject({ onLongPress, accessible: false, onPress: onOpen });
        expect(recordFailure).toHaveBeenLastCalledWith(messageActions);
      } else
        expect(open).toMatchObject({
          ...actions,
          accessibilityRole: "imagebutton",
          accessibilityLabel: `Open image ${name}`,
          onPress: onOpen,
        });
      expect(container.querySelector('[aria-label="Loading image…"]')).toBeNull();
      expect(container.textContent).not.toContain(name);
      if (outcome === "failed") {
        expect(container.textContent).toBe("Could not load image");
        const again = deferred<Awaited<ReturnType<typeof imageArtifactPreview>>>();
        vi.mocked(imageArtifactPreview).mockReturnValue(again.promise);
        await act(async () => container.querySelector("button")!.click());
        expect(imageArtifactPreview).toHaveBeenCalledTimes(2);
        expect(container.querySelector('[aria-label="Loading image…"]')).not.toBeNull();
        vi.mocked(peekImageArtifactPreview).mockReturnValue({
          uri: "file:///replacement.png",
          size: { width: 50, height: 40 },
        });
        await act(async () => vi.mocked(subscribeImageArtifactPreview).mock.lastCall?.[3]());
      }
      expect(container.querySelector("[data-preview]")).not.toBeNull();
    } finally {
      await act(async () => root.unmount());
    }
  },
);

it("hides a previous preview in the first commit for a different artifact", async () => {
  const pending = deferred<Awaited<ReturnType<typeof imageArtifactPreview>>>();
  vi.mocked(imageArtifactPreview)
    .mockResolvedValueOnce({ uri: "file:///first.png", size: { width: 50, height: 40 } })
    .mockReturnValueOnce(pending.promise);
  const container = document.createElement("div");
  const root = createRoot(container);
  const previewVisibleOnCommit = vi.fn();
  function Attachment({ artifactId }: { artifactId: string }) {
    useLayoutEffect(() => {
      previewVisibleOnCommit(container.querySelector("[data-preview]") !== null);
    }, [artifactId]);
    return (
      <InlineImageAttachment
        threadTarget={{ botId: "bot-1" }}
        artifactId={artifactId}
        name={`${artifactId}.png`}
        mimeType="image/png"
        onOpen={() => undefined}
        labelColor="token-foreground"
      />
    );
  }
  try {
    await act(async () => root.render(<Attachment artifactId="first" />));
    expect(container.querySelector("[data-preview]")).not.toBeNull();
    await act(async () => root.render(<Attachment artifactId="second" />));
    expect(previewVisibleOnCommit).toHaveBeenLastCalledWith(false);
  } finally {
    await act(async () => root.unmount());
  }
});

it("caps wide inline images to the thread column and bubble maxWidth", async () => {
  vi.mocked(imageArtifactPreview).mockResolvedValueOnce({
    uri: "file:///wide.png",
    size: { width: 1200, height: 600 },
  });
  const container = document.createElement("div");
  const root = createRoot(container);
  try {
    await act(async () =>
      root.render(
        <ThreadColumnLayoutContext.Provider
          value={{ columnWidth: 382, insets: { left: 0, right: 84 } }}
        >
          <InlineImageAttachment
            threadTarget={{ botId: "bot-1" }}
            artifactId="wide-1"
            name="wide.png"
            mimeType="image/png"
            maxWidth={307}
            onOpen={() => undefined}
          />
        </ThreadColumnLayoutContext.Provider>,
      ),
    );
    const preview = container.querySelector("[data-preview]");
    const style = JSON.parse(preview?.getAttribute("data-style") ?? "{}");
    // 382 * 0.68 = 260 (fits cleanly inside the 307pt bubble cap).
    expect(style).toMatchObject({ width: 260, height: 130 });
  } finally {
    await act(async () => root.unmount());
  }
});
