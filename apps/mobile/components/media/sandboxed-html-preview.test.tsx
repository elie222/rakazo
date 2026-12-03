// @vitest-environment jsdom
import type { ReactNode } from "react";
import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vitest";

const webView = vi.hoisted(() => vi.fn());
vi.mock("react-native", () => ({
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

it("scrolls the document with the normal iOS deceleration", () => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  const root = createRoot(document.createElement("div"));
  act(() => root.render(createElement(SandboxedHtmlPreview, { html: "<p>hi</p>" })));
  expect(webView.mock.calls[0]?.[0]).toMatchObject({ decelerationRate: "normal" });
  act(() => root.unmount());
});
