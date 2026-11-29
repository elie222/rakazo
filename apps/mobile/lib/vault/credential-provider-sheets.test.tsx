// @vitest-environment jsdom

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

vi.mock("../appearance/appearance", () => ({ mobileTokens: () => ({}) }));
vi.mock("../native/native", () => ({
  native: {},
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
  SettingsSwitch: ({
    label,
    detail,
    value,
    onChange,
  }: {
    label: string;
    detail?: string;
    value: boolean;
    onChange: (value: boolean) => void;
  }) =>
    createElement("button", {
      type: "button",
      role: "switch",
      "aria-label": label,
      "data-detail": detail,
      "aria-checked": value,
      onClick: () => onChange(!value),
    }),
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
  origin: "http://gateway.example.test:18184",
  strict: true,
  paired: true,
  allowed: true,
  createdAt: stamp,
  syncedAt: null,
  items: [
    {
      id: "a".repeat(26),
      title: "Tavor",
      urls: ["https://tavor.example.test/login", "https://app.tavor.example.test"],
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
  name: "tavor",
  title: "Tavor",
  note: "",
  site: "https://tavor.example.test",
  connectionId: "conn-a",
  itemId: "a".repeat(26),
  fields,
  fillWithoutAsking: false,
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
});

describe("ConnectionSheet", () => {
  const sheet = (change: Partial<CredentialProviderConnection> = {}) => {
    const props = {
      onChange: vi.fn(),
      onClose: vi.fn(),
      onDisconnected: vi.fn(),
      reload: vi.fn(),
    };
    return {
      props,
      node: createElement(ConnectionSheet, {
        rpc: state.rpc as never,
        connection: connection(change),
        ...props,
      }),
    };
  };

  it("shows the pairing string only in an alert, after the person confirms it's them", async () => {
    state.rpc.mockRejectedValueOnce(confirmationRequired()).mockResolvedValueOnce({
      pairing: PAIRING,
    });
    const { node, props } = sheet({ paired: false });
    await render(node);
    await press(row("Pair"));
    expect(state.confirmIdentity).toHaveBeenCalledTimes(1);
    expect(state.rpc).toHaveBeenLastCalledWith("credentialProviders/createPairing", {
      connectionId: "conn-a",
    });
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
    expect(props.reload).toHaveBeenCalled();
  });

  it("offers Refresh items once paired, and pairing again only in its menu", async () => {
    const synced = connection({ syncedAt: stamp });
    state.rpc.mockResolvedValueOnce(synced);
    const { node, props } = sheet();
    await render(node);
    expect(rows()).toEqual(["Refresh items", "Disconnect"]);
    expect(container.querySelector('[data-menu-action="pair"]')?.textContent).toBe("Pair");
    await press(row("Refresh items"));
    expect(state.rpc).toHaveBeenCalledWith("credentialProviders/sync", { connectionId: "conn-a" });
    expect(props.onChange).toHaveBeenCalledWith(synced);
    state.rpc.mockResolvedValueOnce({ pairing: PAIRING });
    await press(container.querySelector<HTMLElement>('[data-menu-action="pair"]')!);
    expect(state.rpc).toHaveBeenLastCalledWith("credentialProviders/createPairing", {
      connectionId: "conn-a",
    });
    expect(state.alert.mock.lastCall![0]).toBe("Keyring");
  });

  it("says the provider hasn't paired when a never-read provider doesn't answer", async () => {
    const failure = (code: string) =>
      Object.assign(new Error("The provider didn't answer. Check that it is running and paired."), {
        code,
      });
    state.rpc.mockRejectedValueOnce(failure("BAD_GATEWAY"));
    await render(sheet().node);
    await press(row("Refresh items"));
    expect(container.textContent).toContain(
      "Your provider hasn't paired yet. Run the pairing command, then try again.",
    );
    // Once the provider has answered before, a failure says what the server said.
    state.rpc.mockRejectedValueOnce(failure("BAD_GATEWAY"));
    await render(sheet({ syncedAt: stamp }).node);
    await press(row("Refresh items"));
    expect(container.textContent).toContain(
      "The provider didn't answer. Check that it is running and paired.",
    );
  });

  it("asks the person to confirm it's them only to turn strict fills off", async () => {
    state.rpc
      .mockRejectedValueOnce(confirmationRequired())
      .mockResolvedValueOnce(connection({ strict: false }));
    const { node, props } = sheet();
    await render(node);
    await press(control("Only fill on login bots"));
    expect(state.confirmIdentity).toHaveBeenCalledTimes(1);
    expect(state.rpc).toHaveBeenLastCalledWith("credentialProviders/setStrict", {
      connectionId: "conn-a",
      strict: false,
    });
    expect(props.onChange).toHaveBeenCalledWith(connection({ strict: false }));

    state.rpc.mockResolvedValueOnce(connection({ strict: true }));
    await render(sheet({ strict: false }).node);
    await press(control("Only fill on login bots"));
    expect(state.confirmIdentity).toHaveBeenCalledTimes(1);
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
    expect(state.rpc).toHaveBeenCalledWith("credentialProviders/disconnect", {
      connectionId: "conn-a",
    });
    expect(props.onDisconnected).toHaveBeenCalled();
  });
});

describe("ConnectSheet", () => {
  it("connects a named provider at the one allowed address", async () => {
    const added = connection({ paired: false });
    state.rpc.mockResolvedValueOnce(added);
    const onConnected = vi.fn();
    await render(
      createElement(ConnectSheet, {
        rpc: state.rpc as never,
        origins: ["http://gateway.example.test:18184"],
        onClose: vi.fn(),
        onConnected,
      }),
    );
    expect(rows()).toEqual(["Address: http://gateway.example.test:18184"]);
    await type(control<HTMLInputElement>("Name"), " Keyring ");
    await press(button("Connect"));
    expect(state.rpc).toHaveBeenCalledWith("credentialProviders/connect", {
      label: "Keyring",
      origin: "http://gateway.example.test:18184",
    });
    expect(onConnected).toHaveBeenCalledWith(added);
  });
});

describe("ProviderLoginSheet", () => {
  const props = () => ({ onClose: vi.fn(), onSaved: vi.fn(), onRemoved: vi.fn() });
  const sheet = (callbacks: ReturnType<typeof props>, change: Partial<ProviderLogin> = {}) =>
    createElement(ProviderLoginSheet, {
      rpc: state.rpc as never,
      scope: "account",
      login: login(change),
      providerLabel: "Keyring",
      ...callbacks,
    });

  it("shows the site and which fields the bot can see, with no Show", async () => {
    await render(sheet(props()));
    expect(container.textContent).toContain("Login from Keyring");
    expect(rows()).toEqual([
      "Site: tavor.example.test",
      "username: Visible to the bot",
      "password: Hidden from the bot",
      "Remove",
    ]);
    expect(button("Show")).toBeUndefined();
    expect(control("Fill without asking").dataset.detail).toBe("Login bots only, no approval card");
  });

  it("turns Fill without asking on only after the person confirms it's them", async () => {
    const callbacks = props();
    state.rpc
      .mockRejectedValueOnce(confirmationRequired())
      .mockResolvedValueOnce(login({ fillWithoutAsking: true }));
    await render(sheet(callbacks));
    await press(control("Fill without asking"));
    expect(state.confirmIdentity).toHaveBeenCalledTimes(1);
    expect(state.rpc).toHaveBeenLastCalledWith("credentialProviders/saveLogin", {
      scope: "account",
      name: "tavor",
      fillWithoutAsking: true,
    });
    expect(callbacks.onSaved).toHaveBeenCalledWith(login({ fillWithoutAsking: true }));
  });

  it("says why Fill without asking was refused", async () => {
    state.rpc.mockRejectedValueOnce(new Error("Make a bot a login bot first."));
    await render(sheet(props()));
    await press(control("Fill without asking"));
    expect(container.textContent).toContain("Make a bot a login bot first.");
  });

  it("saves a new title and note, never a value", async () => {
    const callbacks = props();
    state.rpc.mockResolvedValueOnce(login({ title: "Tavor work", note: "Work" }));
    await render(sheet(callbacks));
    expect(button("Save")).toBeUndefined();
    await type(control<HTMLInputElement>("Title"), "Tavor work");
    await type(control<HTMLInputElement>("When to use"), "Work");
    await press(button("Save"));
    expect(state.rpc).toHaveBeenCalledWith("credentialProviders/saveLogin", {
      scope: "account",
      name: "tavor",
      title: "Tavor work",
      note: "Work",
    });
    expect(callbacks.onSaved).toHaveBeenCalled();
    expect(callbacks.onClose).toHaveBeenCalled();
  });

  it("removes it after the usual alert", async () => {
    const callbacks = props();
    state.rpc.mockResolvedValueOnce({ ok: true });
    await render(sheet(callbacks));
    await press(row("Remove"));
    expect(state.alert.mock.lastCall![0]).toBe("Remove Tavor?");
    await press(alertButton("Remove").onPress);
    expect(state.rpc).toHaveBeenCalledWith("vault/remove", { scope: "account", name: "tavor" });
    expect(callbacks.onRemoved).toHaveBeenCalled();
  });
});

describe("NewProviderLoginSheet", () => {
  it("saves one of the provider's items for one of its HTTPS sites", async () => {
    const onSaved = vi.fn();
    state.rpc.mockResolvedValueOnce(login({ name: "tavor-2" }));
    await render(
      createElement(NewProviderLoginSheet, {
        rpc: state.rpc as never,
        scope: "space",
        connection: connection(),
        onConnection: vi.fn(),
        onClose: vi.fn(),
        onSaved,
      }),
    );
    expect(container.textContent).toContain("Login from Keyring");
    // Titled as the vault's own new login sheet is: the kind, Login.
    expect(container.textContent).toContain("LoginLogin from Keyring");
    // An item with no HTTPS site can't be offered.
    expect([...control("Item").querySelectorAll("option")].map((node) => node.textContent)).toEqual(
      ["Tavor"],
    );
    await type(control<HTMLSelectElement>("Site"), "https://app.tavor.example.test");
    await type(control<HTMLInputElement>("When to use"), "Work account");
    await press(button("Save"));
    expect(state.rpc).toHaveBeenCalledWith("credentialProviders/saveLogin", {
      scope: "space",
      connectionId: "conn-a",
      itemId: "a".repeat(26),
      site: "https://app.tavor.example.test",
      title: "Tavor",
      note: "Work account",
    });
    expect(onSaved).toHaveBeenCalled();
  });

  it("refreshes a provider that has no items to offer yet", async () => {
    const onConnection = vi.fn();
    state.rpc.mockResolvedValueOnce(connection());
    await render(
      createElement(NewProviderLoginSheet, {
        rpc: state.rpc as never,
        scope: "account",
        connection: connection({ items: [] }),
        onConnection,
        onClose: vi.fn(),
        onSaved: vi.fn(),
      }),
    );
    expect(container.textContent).toContain("No items yet.");
    expect(button("Save").disabled).toBe(true);
    await press(row("Refresh items"));
    expect(state.rpc).toHaveBeenCalledWith("credentialProviders/sync", { connectionId: "conn-a" });
    expect(onConnection).toHaveBeenCalledWith(connection());
  });
});
