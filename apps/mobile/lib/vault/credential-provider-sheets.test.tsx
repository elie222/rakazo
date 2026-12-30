// @vitest-environment ctrl-dom

import type { CredentialProviderConnection, ProviderLogin } from "@rakazo/contracts";
import type { ReactNode } from "react";
import { act, createElement } from "react";
import type { Root } from "react-dom/client";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  ConnectionSheet,
  ConnectSheet,
  NewProviderLoginSheet,
  ProviderLoginSheet,
} from "../../components/vault/credential-provider-sheets";
import { queryClient } from "../query/query";

const state = vi.hoisted(() => ({
  rpc: vi.fn(),
  alert: vi.fn(),
  copy: vi.fn(async () => true),
  confirmIdentity: vi.fn(async () => true),
}));
const { element } = vi.hoisted(() => ({
  element:
    (tag: string) =>
    ({ children }: { children?: ReactNode }) =>
      createElement(tag, null, children),
}));

vi.mock("../api/api", () => ({
  rpc: state.rpc,
  currentApiBase: () => "https://api.example",
  selectedSpaceId: () => "space-a",
  captureApiRequestContext: async (spaceId?: string) => ({
    apiBase: "https://api.example",
    headers: { "x-rakazo-space-id": spaceId ?? "space-a" },
    sessionGeneration: 1,
  }),
}));
vi.mock("../api/session", () => ({ currentSessionGeneration: () => 1 }));
vi.mock("../appearance/appearance", () => ({ mobileTokens: () => ({}) }));
vi.mock("../native/native", () => ({
  native: {},
  useMobileTokens: () => ({}),
  useResolvedAppearance: () => "light",
  useThemedStyles: (factory: () => unknown) => factory(),
}));
vi.mock("../i18n/i18n", () => {
  const t = (text: string, values?: Record<string, string>) =>
    text.replace(/\{(\w+)\}/g, (_, key: string) => values?.[key] ?? key);
  return {
    t,
    useI18n: () => ({ t }),
    dateLocaleForUi: () => "en-US",
    getActiveUiLocale: () => "en",
  };
});
vi.mock("../api/user-error", () => ({
  errorText: (error: unknown, fallback: string) =>
    error instanceof Error && error.message ? error.message : fallback,
}));
vi.mock("react-native", () => ({
  Alert: { alert: state.alert },
  Modal: element("div"),
  Platform: { OS: "ios" },
  ScrollView: element("div"),
  StyleSheet: { create: <T,>(styles: T) => styles },
  Text: element("p"),
  View: element("div"),
}));
vi.mock("react-native-safe-area-context", () => ({
  useSafeAreaInsets: () => ({ top: 0, bottom: 0 }),
}));
vi.mock("expo-clipboard", () => ({ setStringAsync: state.copy }));
vi.mock("../../components/vault/confirm-identity", async () => {
  const { runWithIdentityConfirmation } = await import("@rakazo/contracts");
  return {
    useIdentityConfirmation: () => ({
      withIdentityConfirmation: <T,>(action: () => Promise<T>) =>
        runWithIdentityConfirmation(action, state.confirmIdentity),
      identityDialog: null,
    }),
  };
});
vi.mock("../../components/native/native-action-button", () => ({
  NativeActionButton: ({
    label,
    onPress,
    disabled,
  }: {
    label: string;
    onPress: () => void;
    disabled?: boolean;
  }) => createElement("button", { type: "button", onClick: onPress, disabled }, label),
}));
vi.mock("../../components/ui/menu-picker", () => ({
  MenuPicker: ({
    label,
    choices,
    value,
    onChange,
  }: {
    label: string;
    choices: { key: string; label: string }[];
    value: string;
    onChange: (key: string) => void;
  }) =>
    createElement(
      "select",
      {
        "aria-label": label,
        value,
        onChange: (event: { target: { value: string } }) => onChange(event.target.value),
      },
      choices.map((choice) =>
        createElement("option", { key: choice.key, value: choice.key }, choice.label),
      ),
    ),
}));
vi.mock("@expo/ui/community/menu", () => ({
  MenuView: ({
    actions,
    onPressAction,
    children,
  }: {
    actions: { id: string; title: string }[];
    onPressAction: (event: { nativeEvent: { event: string } }) => void;
    children: ReactNode;
  }) =>
    createElement(
      "menu",
      null,
      children,
      actions.map((action) =>
        createElement(
          "button",
          {
            key: action.id,
            type: "button",
            "data-menu-action": action.id,
            onClick: () => onPressAction({ nativeEvent: { event: action.id } }),
          },
          action.title,
        ),
      ),
    ),
}));
vi.mock("../../components/native/native-symbol", () => ({ NativeSymbol: () => null }));
vi.mock("../../components/settings/settings-group", () => ({
  SettingsGroup: element("section"),
  SettingsRow: ({
    title,
    value,
    detail,
    onPress,
  }: {
    title: string;
    value?: string;
    detail?: string;
    onPress?: () => void;
  }) =>
    createElement(
      "span",
      { role: "row", onClick: onPress },
      [title, value, detail].filter(Boolean).join(": "),
    ),
  SettingsInputRow: ({
    accessibilityLabel,
    value,
    onChangeText,
  }: {
    accessibilityLabel: string;
    value: string;
    onChangeText: (text: string) => void;
  }) =>
    createElement("input", {
      "aria-label": accessibilityLabel,
      value,
      onChange: (event: { target: { value: string } }) => onChangeText(event.target.value),
    }),
}));

const PAIRING = "ecp1.conn-a.user-1.FAKE-PAIRING-KEY-SENTINEL";
const stamp = "2026-01-01T00:00:00.000Z";
const fields = [
  { label: "username", hidden: false },
  { label: "password", hidden: true },
];
const connection = (change: Partial<CredentialProviderConnection> = {}) => ({
  id: "conn-a",
  label: "Keyring",
  origin: "http://gateway.example.test:8080",
  paired: true,
  allowed: true,
  createdAt: stamp,
  syncedAt: null,
  items: [
    {
      id: "a".repeat(26),
      title: "Bank",
      urls: ["https://bank.example.test/login", "https://app.bank.example.test"],
      fields,
      revision: 1,
    },
    {
      id: "b".repeat(26),
      title: "Plain",
      urls: ["http://plain.example.test"],
      fields,
      revision: 1,
    },
  ],
  ...change,
});
const login = (change: Partial<ProviderLogin> = {}): ProviderLogin => ({
  name: "bank",
  title: "Bank",
  note: "",
  site: "https://bank.example.test",
  connectionId: "conn-a",
  itemId: "a".repeat(26),
  fields,
  updatedAt: stamp,
  ...change,
});
const confirmationRequired = () =>
  Object.assign(new Error("Confirm it's you"), { code: "IDENTITY_CONFIRMATION_REQUIRED" });

let root: Root;
let container: HTMLDivElement;
const rows = () => [...container.querySelectorAll('[role="row"]')].map((node) => node.textContent);
const row = (text: string) =>
  [...container.querySelectorAll<HTMLElement>('[role="row"]')].find(
    (node) => node.textContent === text,
  )!;
const button = (label: string) =>
  [...container.querySelectorAll("button")].find((node) => node.textContent === label)!;
const control = <T extends HTMLElement>(label: string) =>
  container.querySelector<T>(`[aria-label="${label}"]`)!;
type AlertButton = { text: string; style?: string; onPress?: () => void };
const alertButton = (text: string) =>
  (state.alert.mock.lastCall![2] as AlertButton[]).find((entry) => entry.text === text)!;

async function render(node: ReactNode) {
  await act(async () => root.render(node));
}

async function press(target: HTMLElement | (() => void) | undefined) {
  await act(async () => {
    if (typeof target === "function") target();
    else target?.click();
  });
}

async function type(target: HTMLInputElement | HTMLSelectElement, value: string) {
  const prototype =
    target instanceof HTMLSelectElement ? HTMLSelectElement.prototype : HTMLInputElement.prototype;
  await act(async () => {
    Object.getOwnPropertyDescriptor(prototype, "value")?.set?.call(target, value);
    target.dispatchEvent(
      new Event(target instanceof HTMLSelectElement ? "change" : "input", { bubbles: true }),
    );
  });
}

beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  state.rpc.mockReset();
  state.alert.mockReset();
  state.copy.mockClear();
  state.confirmIdentity.mockReset().mockResolvedValue(true);
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
});
afterEach(() => {
  act(() => root.unmount());
  container.remove();
  vi.unstubAllGlobals();
  queryClient.clear();
});

/** A write the sheet sent, with the request context its save pinned. */
const sent = (procedure: string, input: unknown) =>
  vi.waitFor(() => expect(state.rpc).toHaveBeenCalledWith(procedure, input, expect.anything()));

describe("ConnectionSheet", () => {
  const sheet = (change: Partial<CredentialProviderConnection> = {}) => {
    const props = { onClose: vi.fn(), onChanged: vi.fn(), onDisconnected: vi.fn() };
    return {
      props,
      node: createElement(ConnectionSheet, { connection: connection(change), ...props }),
    };
  };

  it("shows the pairing string only in an alert, after the person confirms it's them", async () => {
    state.rpc.mockRejectedValueOnce(confirmationRequired()).mockResolvedValueOnce({
      pairing: PAIRING,
    });
    await render(sheet({ paired: false }).node);
    await press(row("Pair"));
    await vi.waitFor(() => expect(state.alert).toHaveBeenCalled());
    expect(state.confirmIdentity).toHaveBeenCalledTimes(1);
    expect(state.rpc).toHaveBeenLastCalledWith(
      "credentialProviders/createPairing",
      { connectionId: "conn-a" },
      expect.anything(),
    );
    const [title, message] = state.alert.mock.lastCall!;
    expect(title).toBe("Keyring");
    expect(message).toBe(
      `${PAIRING}\n\nPaste this into your provider's pairing command. It won't be shown again.`,
    );
    expect(message).not.toMatch(/sudo/);
    expect(container.querySelector("menu")).toBeNull();
    expect(container.textContent).not.toContain("SENTINEL");
    await press(alertButton("Copy").onPress);
    expect(state.copy).toHaveBeenCalledWith(PAIRING);
    // Done after pasting clears the copy from the clipboard, and says so.
    expect(state.alert.mock.lastCall![1]).toBe(
      "Paste this into your provider's pairing command. It won't be shown again.\n\nDone clears what you copied from the clipboard.",
    );
    expect(state.alert.mock.lastCall![1]).not.toContain("SENTINEL");
    await press(alertButton("Done").onPress);
    expect(state.copy).toHaveBeenLastCalledWith("");
  });

  it("offers Refresh items once paired, and pairing again only in its menu", async () => {
    state.rpc.mockResolvedValueOnce(connection({ syncedAt: stamp }));
    await render(sheet().node);
    expect(rows()).toEqual(["Refresh items", "Disconnect"]);
    expect(container.querySelector('[data-menu-action="pair"]')?.textContent).toBe("Pair");
    await press(row("Refresh items"));
    await sent("credentialProviders/sync", { connectionId: "conn-a" });
    state.rpc.mockResolvedValueOnce({ pairing: PAIRING });
    await vi.waitFor(() => expect(row("Refresh items")).toBeTruthy());
    await press(container.querySelector<HTMLElement>('[data-menu-action="pair"]')!);
    await sent("credentialProviders/createPairing", { connectionId: "conn-a" });
    await vi.waitFor(() => expect(state.alert.mock.lastCall?.[0]).toBe("Keyring"));
  });

  it("tells the vault its list changed once a refresh is saved", async () => {
    state.rpc.mockResolvedValueOnce(connection({ syncedAt: stamp }));
    const { node, props } = sheet();
    await render(node);
    await press(row("Refresh items"));
    await vi.waitFor(() => expect(props.onChanged).toHaveBeenCalled());
  });

  it("says the provider hasn't paired when a never-read provider doesn't answer", async () => {
    const failure = (code: string) =>
      Object.assign(new Error("The provider didn't answer. Check that it is running and paired."), {
        code,
      });
    state.rpc.mockRejectedValueOnce(failure("PROVIDER_UNREACHABLE"));
    await render(sheet().node);
    await press(row("Refresh items"));
    await vi.waitFor(() =>
      expect(container.textContent).toContain(
        "Your provider hasn't paired yet. Run the pairing command, then try again.",
      ),
    );
    // Once the provider has answered before, a failure says what the server said.
    state.rpc.mockRejectedValueOnce(failure("PROVIDER_UNREACHABLE"));
    await render(sheet({ syncedAt: stamp }).node);
    await press(row("Refresh items"));
    await vi.waitFor(() =>
      expect(container.textContent).toContain(
        "The provider didn't answer. Check that it is running and paired.",
      ),
    );
  });

  it("disconnects after an alert that mentions the provider's unpair command", async () => {
    state.rpc.mockResolvedValueOnce({ ok: true });
    const { node, props } = sheet();
    await render(node);
    await press(row("Disconnect"));
    expect(state.alert.mock.lastCall![0]).toBe("Disconnect Keyring?");
    expect(state.alert.mock.lastCall![1]).toBe(
      "Its logins stop filling. Also run your provider's unpair command.",
    );
    expect(state.rpc).not.toHaveBeenCalled();
    await press(alertButton("Disconnect").onPress);
    await sent("credentialProviders/disconnect", { connectionId: "conn-a" });
    await vi.waitFor(() => expect(props.onDisconnected).toHaveBeenCalled());
  });
});

describe("ConnectSheet", () => {
  it("connects a named provider at the one allowed address", async () => {
    state.rpc.mockResolvedValueOnce(connection({ paired: false }));
    const onConnected = vi.fn();
    await render(
      createElement(ConnectSheet, {
        origins: ["http://gateway.example.test:8080"],
        onClose: vi.fn(),
        onConnected,
      }),
    );
    expect(rows()).toEqual(["Address: http://gateway.example.test:8080"]);
    await type(control<HTMLInputElement>("Name"), " Keyring ");
    await press(button("Connect"));
    await sent("credentialProviders/connect", {
      label: "Keyring",
      origin: "http://gateway.example.test:8080",
    });
    await vi.waitFor(() => expect(onConnected).toHaveBeenCalled());
  });
});

describe("ProviderLoginSheet", () => {
  const props = () => ({ onClose: vi.fn(), onSaved: vi.fn() });
  const sheet = (callbacks: ReturnType<typeof props>, change: Partial<ProviderLogin> = {}) =>
    createElement(ProviderLoginSheet, {
      target: { scope: "account" },
      login: login(change),
      providerLabel: "Keyring",
      ...callbacks,
    });

  it("shows the site and which fields the bot can see, with no Show", async () => {
    await render(sheet(props()));
    expect(container.textContent).toContain("Login from Keyring");
    expect(rows()).toEqual([
      "Site: bank.example.test",
      "username: Visible to the bot",
      "password: Hidden from the bot",
      "Remove",
    ]);
    expect(button("Show")).toBeUndefined();
  });

  it("says why a change was not saved", async () => {
    state.rpc.mockRejectedValueOnce(new Error("Pick one of the item's sites."));
    await render(sheet(props()));
    await type(control<HTMLInputElement>("Title"), "Bank work");
    await press(button("Save"));
    await vi.waitFor(() =>
      expect(container.textContent).toContain("Pick one of the item's sites."),
    );
  });

  it("saves a new title and note, never a value", async () => {
    const callbacks = props();
    state.rpc.mockResolvedValueOnce(login({ title: "Bank work", note: "Work" }));
    await render(sheet(callbacks));
    expect(button("Save")).toBeUndefined();
    await type(control<HTMLInputElement>("Title"), "Bank work");
    await type(control<HTMLInputElement>("When to use"), "Work");
    await press(button("Save"));
    await sent("credentialProviders/saveLogin", {
      scope: "account",
      name: "bank",
      title: "Bank work",
      note: "Work",
    });
    await vi.waitFor(() => expect(callbacks.onSaved).toHaveBeenCalled());
  });

  it("removes it after the usual alert", async () => {
    const callbacks = props();
    state.rpc.mockResolvedValueOnce({ ok: true });
    await render(sheet(callbacks));
    await press(row("Remove"));
    expect(state.alert.mock.lastCall![0]).toBe("Remove Bank?");
    await press(alertButton("Remove").onPress);
    await sent("vault/remove", { scope: "account", name: "bank" });
    await vi.waitFor(() => expect(callbacks.onSaved).toHaveBeenCalled());
  });
});

describe("NewProviderLoginSheet", () => {
  it("saves one of the provider's items for one of its HTTPS sites", async () => {
    const onSaved = vi.fn();
    state.rpc.mockResolvedValueOnce(login({ name: "bank-2" }));
    await render(
      createElement(NewProviderLoginSheet, {
        target: { scope: "space", spaceId: "space-b" },
        connection: connection(),
        onClose: vi.fn(),
        onSaved,
      }),
    );
    expect(container.textContent).toContain("Login from Keyring");
    // Titled as the vault's own new login sheet is: the kind, Login.
    expect(container.textContent).toContain("LoginLogin from Keyring");
    // An item with no HTTPS site can't be offered.
    expect([...control("Item").querySelectorAll("option")].map((node) => node.textContent)).toEqual(
      ["Bank"],
    );
    await type(control<HTMLSelectElement>("Site"), "https://app.bank.example.test");
    await type(control<HTMLInputElement>("When to use"), "Work account");
    await press(button("Save"));
    await sent("credentialProviders/saveLogin", {
      scope: "space",
      connectionId: "conn-a",
      itemId: "a".repeat(26),
      site: "https://app.bank.example.test",
      title: "Bank",
      note: "Work account",
    });
    await vi.waitFor(() => expect(onSaved).toHaveBeenCalled());
  });

  it("refreshes a provider that has no items to offer yet", async () => {
    state.rpc.mockResolvedValueOnce(connection());
    await render(
      createElement(NewProviderLoginSheet, {
        target: { scope: "account" },
        connection: connection({ items: [] }),
        onClose: vi.fn(),
        onSaved: vi.fn(),
      }),
    );
    expect(container.textContent).toContain("No items yet.");
    expect(button("Save").disabled).toBe(true);
    await press(row("Refresh items"));
    await sent("credentialProviders/sync", { connectionId: "conn-a" });
  });
});
