// @vitest-environment jsdom

import { i18n } from "@lingui/core";
import { flush } from "@rakazo/core/test-async";
import { useQuery } from "@tanstack/react-query";
import type { ReactNode } from "react";
import { act } from "react";
import type { Root } from "react-dom/client";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import McpOAuthClientsScreen from "../../app/(settings)/mcp-oauth-clients";
import { rpc } from "../api/api";
import { queryClient } from "../query/query";

const alert = vi.hoisted(() => vi.fn());
const navigation = vi.hoisted(() => ({ options: {} as Record<string, unknown> }));

vi.mock("../api/api", () => ({
  rpc: vi.fn(),
  currentApiBase: () => "https://app.example.test",
  selectedSpaceId: () => "space-1",
  captureApiRequestContext: async (spaceId: string | null = "space-1") => ({
    apiBase: "https://app.example.test",
    sessionGeneration: 1,
    headers: spaceId ? { "x-rakazo-space-id": spaceId } : {},
  }),
}));
vi.mock("../api/session", () => ({ currentSessionGeneration: () => 1 }));
vi.mock("../appearance/appearance", () => ({ mobileTokens: () => ({}) }));
vi.mock("../layout/side-insets", () => ({ useSideInsets: () => ({}) }));
vi.mock("../native/announce", () => ({ announceToScreenReader: vi.fn() }));
vi.mock("../native/native", () => ({
  native: {},
  useMobileTokens: () => ({}),
  useResolvedAppearance: () => "light",
  useThemedStyles: (factory: () => unknown) => factory(),
}));
vi.mock("../api/user-error", () => ({
  errorText: (_: unknown, fallback = "Something went wrong. Try again.") => fallback,
}));
vi.mock("../native/native-controls", () => ({ iosAtLeast: () => false }));
vi.mock("../query/screen-query", async () => {
  const { queryClient } = await import("../query/query");
  return {
    useScreenQuery: (read: Parameters<typeof useQuery>[0], options?: { enabled?: boolean }) =>
      useQuery({ ...read, enabled: options?.enabled }, queryClient),
  };
});
vi.mock("expo-router", () => ({
  useNavigation: () => ({
    setOptions: (options: Record<string, unknown>) => Object.assign(navigation.options, options),
  }),
}));
vi.mock("../../components/native/native-action-button", () => ({
  NativeActionButton: ({
    label,
    onPress,
    disabled,
  }: {
    label: string;
    onPress: () => void;
    disabled?: boolean;
  }) => (
    <button type="button" disabled={disabled} onClick={onPress}>
      {label}
    </button>
  ),
}));
vi.mock("../../components/settings/settings-group", () => ({
  SettingsFooter: ({ children }: { children: string }) => <p>{children}</p>,
  SettingsGroup: ({ children }: { children?: ReactNode }) => <section>{children}</section>,
  SettingsInputRow: ({
    accessibilityLabel,
    value,
    onChangeText,
  }: {
    accessibilityLabel?: string;
    value?: string;
    onChangeText?: (text: string) => void;
  }) => (
    <input
      aria-label={accessibilityLabel}
      value={value ?? ""}
      onChange={(event) => onChangeText?.(event.target.value)}
    />
  ),
  SettingsSwitch: ({
    label,
    value,
    onChange,
  }: {
    label: string;
    value: boolean;
    onChange: (value: boolean) => void;
  }) => (
    <input
      type="checkbox"
      aria-label={label}
      checked={value}
      onChange={(event) => onChange(event.target.checked)}
    />
  ),
  SettingsRow: ({
    title,
    value,
    onPress,
  }: {
    title: string;
    value?: string;
    onPress?: () => void;
  }) => (
    <button type="button" onClick={onPress}>
      {value === undefined ? title : `${title}: ${value}`}
    </button>
  ),
}));
vi.mock("react-native", () => {
  const View = ({ children }: { children?: ReactNode }) => <div>{children}</div>;
  return {
    View,
    ScrollView: View,
    Text: View,
    ActivityIndicator: () => <span role="status" />,
    Alert: { alert },
    StyleSheet: { create: (styles: unknown) => styles },
  };
});

let container: HTMLDivElement;
let root: Root;

beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  i18n.load("en", {});
  i18n.activate("en");
  queryClient.clear();
  vi.mocked(rpc).mockImplementation((async (path: string) => {
    if (path === "mcp/oauthClients/list")
      return [
        {
          id: "client-1",
          name: "Google (Personal)",
          clientId: "cid-1",
          hasSecret: true,
          authorizationServer: "https://accounts.example.test/",
          serverCount: 2,
          createdAt: "2026-11-01T00:00:00.000Z",
          updatedAt: "2026-11-01T00:00:00.000Z",
        },
      ];
    return { ok: true };
  }) as never);
  container = document.createElement("div");
  root = createRoot(container);
});

afterEach(async () => {
  await act(async () => root.unmount());
  navigation.options = {};
  vi.clearAllMocks();
  vi.unstubAllGlobals();
});

async function render() {
  await act(async () => root.render(<McpOAuthClientsScreen />));
  await act(flush);
}

async function tap(text: string) {
  const button = [...container.querySelectorAll("button")].find(
    (item) => item.textContent === text,
  );
  await act(async () => button?.click());
}

async function type(label: string, text: string) {
  const input = container.querySelector(`input[aria-label="${label}"]`) as HTMLInputElement;
  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")?.set?.call(input, text);
    input.dispatchEvent(new Event("input", { bubbles: true }));
  });
}

async function save() {
  const headerRight = navigation.options.headerRight as () => ReactNode;
  const header = container.appendChild(document.createElement("header"));
  const headerRoot = createRoot(header);
  await act(async () => headerRoot.render(headerRight()));
  const button = header.querySelector("button") as HTMLButtonElement;
  const enabled = !button.disabled;
  await act(async () => button.click());
  await act(async () => headerRoot.unmount());
  await act(flush);
  return enabled;
}

it("renames a saved OAuth client and confirms deletion with linked server count", async () => {
  await render();
  expect(container.textContent).toContain("Google (Personal): 2 servers");

  await tap("Google (Personal): 2 servers");
  expect(await save()).toBe(false);
  await type("Credential name", "Google (Main)");
  expect(await save()).toBe(true);
  expect(vi.mocked(rpc)).toHaveBeenCalledWith(
    "mcp/oauthClients/update",
    {
      id: "client-1",
      name: "Google (Main)",
    },
    expect.any(Object),
  );

  await tap("Google (Personal): 2 servers");
  await tap("Delete");
  expect(alert).toHaveBeenCalledWith(
    "Delete Google (Personal)?",
    "Used by 2 servers. Their OAuth sign-ins will be cleared.",
    expect.any(Array),
  );
  const buttons = alert.mock.calls[0]?.[2] as Array<{ text: string; onPress?: () => void }>;
  await act(async () => buttons.find((b) => b.text === "Delete")?.onPress?.());
  await act(flush);
  expect(vi.mocked(rpc)).toHaveBeenCalledWith(
    "mcp/oauthClients/remove",
    { id: "client-1" },
    expect.any(Object),
  );
});
