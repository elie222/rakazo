// @vitest-environment ctrl-dom
import type { ReactNode } from "react";
import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import { Platform } from "react-native";
import { beforeEach, expect, it, vi } from "vitest";

const webView = vi.hoisted(() => vi.fn());
vi.mock("react-native", () => ({
  Platform: {
    get OS() {
      return "ios";
    },
  },
  View: ({ children }: { children?: ReactNode }) => children,
  StyleSheet: { create: <T,>(styles: T) => styles },
}));
vi.mock("react-native-webview", () => ({
  WebView: (props: object) => {
    webView(props);
    return null;
  },
}));

import { SandboxedHtmlPreview } from "./sandboxed-html-preview";

beforeEach(() => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  webView.mockClear();
});

it("scrolls the document with the normal iOS deceleration", () => {
  const root = createRoot(document.createElement("div"));
  act(() => root.render(createElement(SandboxedHtmlPreview, { html: "<p>hi</p>" })));
  expect(webView.mock.calls[0]?.[0]).toMatchObject({ decelerationRate: "normal" });
  act(() => root.unmount());
});

it("omits the iOS scroll rate when mounting an MCP app on Android", () => {
  const platform = vi.spyOn(Platform, "OS", "get").mockReturnValue("android");
  const root = createRoot(document.createElement("div"));
  try {
    act(() =>
      root.render(
        createElement(SandboxedHtmlPreview, { html: "<p>Search results</p>", appShell: true }),
      ),
    );
    expect(webView.mock.lastCall?.[0]).toMatchObject({ decelerationRate: undefined });
  } finally {
    act(() => root.unmount());
    platform.mockRestore();
  }
});

it("never navigates the WebView to a link in the document", () => {
  const root = createRoot(document.createElement("div"));
  act(() => root.render(createElement(SandboxedHtmlPreview, { html: "<p>hi</p>" })));
  const { onShouldStartLoadWithRequest: allows } = webView.mock.lastCall![0] as {
    onShouldStartLoadWithRequest: (request: { url: string }) => boolean;
  };
  expect(allows({ url: "about:blank" })).toBe(true);
  for (const url of ["https://example.com/product?offerId=1", "about:srcdoc", "file:///etc/hosts"])
    expect(allows({ url })).toBe(false);
  act(() => root.unmount());
});
