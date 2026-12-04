// @vitest-environment jsdom

import type { ProviderSaveView } from "@rakazo/contracts";
import type { ReactNode } from "react";
import { act, createElement } from "react";
import type { Root } from "react-dom/client";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { resetI18nForTests } from "../../lib/i18n/i18n";
import ProviderSaveSheet from "./provider-save-sheet";

// The phone's sheet for a login sent to a provider, once it is saved.

const { element } = vi.hoisted(() => ({
  element:
    (tag: string) =>
    ({ children }: { children?: ReactNode }) =>
      createElement(tag, null, children),
}));

const saved: ProviderSaveView = {
  requestId: "req0000000000000000001",
  connectionId: "conn-a",
  title: "Example site",
  site: "https://example.test",
  state: "saved",
  code: "ab3k7qzp",
  expiresAt: null,
  login: "example-site",
};

vi.mock("../../lib/appearance/appearance", () => ({ mobileTokens: () => ({}) }));
vi.mock("../../lib/native/native", () => ({
  useThemedStyles: (factory: () => unknown) => factory(),
}));
vi.mock("../../lib/query/query", async () => {
  const { QueryClient: Client } = await import("@tanstack/react-query");
  return {
    queryClient: new Client({ defaultOptions: { queries: { retry: false } } }),
    targetRpcQuery: () => ({ queryKey: ["save"], queryFn: async () => saved }),
  };
});
vi.mock("react-native", () => ({
  Modal: element("div"),
  Platform: { OS: "ios" },
  ScrollView: element("div"),
  StyleSheet: { create: <T,>(styles: T) => styles },
  Text: element("span"),
  View: element("div"),
}));
vi.mock("react-native-safe-area-context", () => ({ useSafeAreaInsets: () => ({}) }));
vi.mock("../native/native-action-button", () => ({
  NativeActionButton: ({ label, onPress }: { label: string; onPress: () => void }) =>
    createElement("button", { type: "button", onClick: onPress }, label),
}));

let container: HTMLDivElement;
let root: Root;

beforeEach(() => {
  resetI18nForTests();
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
});
afterEach(() => {
  act(() => root.unmount());
  container.remove();
  vi.unstubAllGlobals();
});

it("opens the vault login a saved login became", async () => {
  const onOpenLogin = vi.fn();
  await act(async () =>
    root.render(
      createElement(ProviderSaveSheet, {
        target: {} as never,
        initial: saved,
        label: "Example provider",
        onClose: () => {},
        onOpenLogin,
      }),
    ),
  );
  const open = [...container.querySelectorAll("button")].find(
    (button) => button.textContent === "Open login",
  );
  await act(async () => open?.click());
  expect(onOpenLogin).toHaveBeenCalledWith("example-site");
});
