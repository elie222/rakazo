// @vitest-environment ctrl-dom

import { deferred, flush } from "@rakazo/core/test-async";
import type { ReactNode } from "react";
import { act, createElement, useEffect, useState } from "react";
import type { Root } from "react-dom/client";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import Vault from "../../app/(settings)/vault";
import { queryClient } from "../query/query";

type Credential = {
  name: string;
  origin: string;
  auth: { type: string } | null;
  title: string;
  note: string;
  preview?: Record<string, unknown>;
  createdAt: string;
  updatedAt: string;
};
const state = vi.hoisted(() => ({
  rpc: vi.fn(),
  alert: vi.fn(),
  copy: vi.fn(async () => true),
  actionSheet: vi.fn(),
  confirmIdentity: vi.fn(async () => true),
  spaceId: undefined as string | undefined,
  focused: true,
  credentials: [] as Credential[],
  setOptions: vi.fn(),
  ios26: false,
}));
const { element } = vi.hoisted(() => ({
  element:
    (tag: string) =>
    ({ children }: { children?: ReactNode }) =>
      createElement(tag, null, children),
}));

// Settings → Vault with a credential provider: each test goes through one of the places
// app/(settings)/vault.tsx shows provider logins.
// The provider sheets are covered on their own; here they report what they were opened for.
vi.mock("../api/session", () => ({ currentSessionGeneration: () => 1 }));
vi.mock("../../components/native/native-action-button", () => ({
  NativeActionButton: () => null,
}));
vi.mock("./vault-import", () => ({ pickVaultCsv: vi.fn() }));
vi.mock("../../components/places/places-card", () => ({ PlacesCard: () => null }));
vi.mock("../../components/weather/weather-card", () => ({ WeatherCard: () => null }));
vi.mock("../../components/vault/vault-tile", () => ({
  VaultTile: ({ children }: { children: ReactNode }) => children,
}));
vi.mock("../../components/vault/credential-provider-sheets", () => ({
  ProviderLoginSheet: ({ login }: { login: { name: string } }) =>
    createElement("dialog", { open: true, "aria-label": `Provider login ${login.name}` }),
  NewProviderLoginSheet: ({ connection }: { connection?: { id: string } }) =>
    createElement("dialog", { open: true, "aria-label": `New provider login ${connection?.id}` }),
  ConnectionSheet: ({ connection }: { connection: { id: string } }) =>
    createElement("dialog", { open: true, "aria-label": `Provider ${connection.id}` }),
  ConnectSheet: () => createElement("dialog", { open: true, "aria-label": "Connect provider" }),
}));
vi.mock("../layout/side-insets", () => ({ useSideInsets: () => ({}) }));
vi.mock("../appearance/appearance", () => ({ mobileTokens: () => ({}) }));
vi.mock("../native/native", () => ({
  native: { tertiaryLabel: "tertiary-label" },
  useResolvedAppearance: () => "light",
  useThemedStyles: (factory: () => unknown) => factory(),
}));
vi.mock("../i18n/i18n", () => {
  const t = (text: string, values?: Record<string, string>) =>
    text.replace(/\{(\w+)\}/g, (_, key: string) => values?.[key] ?? key);
  return { t, useI18n: () => ({ t }) };
});
vi.mock("../api/user-error", () => ({ errorText: (_: unknown, fallback: string) => fallback }));
// The bots' addresses read on their own; this screen's tests cover the vault's items.
vi.mock("../../components/bots/bot-email", () => ({ BotEmailAddressesGroup: () => null }));
vi.mock("../api/api", () => ({
  rpc: state.rpc,
  currentApiBase: () => "https://app.example.test",
  selectedSpaceId: () => "space-selected",
  captureApiRequestContext: async (spaceId: string) => ({ headers: { space: spaceId } }),
}));
vi.mock("../platform/app-foreground", () => ({ useAppForeground: () => true }));
vi.mock("expo-router", () => ({
  // Focus effects run while `state.focused` holds and clean up once a render clears it.
  useFocusEffect: (effect: () => undefined | (() => void)) =>
    useEffect(() => (state.focused ? effect() : undefined), [effect, state.focused]),
  useLocalSearchParams: () => ({ spaceId: state.spaceId }),
  useNavigation: () => ({ setOptions: state.setOptions }),
}));
// Older iOS puts New above the list in a native menu; iOS 26 puts it in the header.
vi.mock("../native/native-controls", () => ({ iosAtLeast: () => state.ios26 }));
vi.mock("react-native", () => ({
  Alert: { alert: state.alert },
  Platform: { OS: "ios" },
  Pressable: element("span"),
  ScrollView: element("div"),
  StyleSheet: { create: <T,>(styles: T) => styles },
  Text: element("p"),
  View: element("div"),
}));
vi.mock("react-native-safe-area-context", () => ({ SafeAreaView: element("div") }));
vi.mock("expo-clipboard", () => ({ setStringAsync: state.copy }));
vi.mock("../messages/message-action-sheet", () => ({
  presentMessageActionSheet: state.actionSheet,
}));
// The real retry rule from contracts, with the device prompt replaced by `confirmIdentity`.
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
vi.mock("@expo/ui/community/menu", () => ({
  MenuView: ({
    actions,
    onPressAction,
    title,
    children,
  }: {
    actions: { id: string; title: string; attributes?: { destructive?: boolean } }[];
    onPressAction: (event: { nativeEvent: { event: string } }) => void;
    title: string;
    children: ReactNode;
  }) =>
    createElement(
      "div",
      { "aria-label": title },
      children,
      actions.map((action) =>
        createElement(
          "button",
          {
            key: action.id,
            type: "button",
            "data-destructive": action.attributes?.destructive === true,
            onClick: () => onPressAction({ nativeEvent: { event: action.id } }),
          },
          action.title,
        ),
      ),
    ),
}));
vi.mock("../../components/ui/load-failure", () => ({
  LoadFailure: ({ message, onRetry }: { message: string; onRetry: () => void }) =>
    createElement("button", { type: "button", onClick: onRetry }, `${message} Retry`),
}));
vi.mock("../../components/native/native-symbol", () => ({
  NativeSymbol: ({ ios, android, color }: { ios: string; android: string; color: string }) =>
    createElement("i", { "data-ios": ios, "data-android": android, "data-color": color }),
}));
vi.mock("../../components/ui/list-search-input", () => ({
  ListSearchInput: ({ query, setQuery }: { query: string; setQuery: (query: string) => void }) =>
    createElement("input", {
      "aria-label": "Search",
      value: query,
      onChange: (event: { target: { value: string } }) => setQuery(event.target.value),
    }),
}));
vi.mock("../../components/native/native-segmented-control", () => ({
  NativeSegmentedControl: ({
    options,
    onChange,
  }: {
    options: { value: string; label: string }[];
    onChange: (value: string) => void;
  }) =>
    createElement(
      "nav",
      null,
      options.map((option) =>
        createElement(
          "button",
          { key: option.value, type: "button", onClick: () => onChange(option.value) },
          option.label,
        ),
      ),
    ),
}));
vi.mock("../../components/settings/settings-group", () => ({
  SettingsGroup: element("section"),
  SettingsRow: ({
    title,
    detail,
    value,
    onPress,
  }: {
    title: string;
    detail?: string;
    value?: string;
    onPress?: () => void;
  }) =>
    createElement(
      "span",
      { role: "row", onClick: onPress },
      `${detail ? `${title}: ${detail}` : title}${value ? ` [${value}]` : ""}`,
    ),
}));
// The sheets are covered by their own components; here they report what they were opened for.
vi.mock("../../components/vault/vault-item-sheet", () => ({
  VaultItemSheet: ({
    item,
    billingTitle,
    onShow,
    onEdit,
    onRemove,
    onClose,
  }: {
    item: Credential;
    billingTitle?: string;
    onShow: () => void;
    onEdit: () => void;
    onRemove: () => void;
    onClose: () => void;
  }) =>
    createElement(
      "dialog",
      { open: true, "aria-label": `Detail ${item.name}`, "data-billing": billingTitle },
      ...[
        ["Show", onShow],
        ["Edit", onEdit],
        ["Remove", onRemove],
        ["Done", onClose],
      ].map(([label, onClick]) =>
        createElement("button", { key: label as string, type: "button", onClick }, label as string),
      ),
    ),
}));
vi.mock("../../components/vault/vault-item-editor", () => ({
  VaultItemEditor: ({
    kind,
    item,
    contacts,
    onClose,
    onSave,
  }: {
    kind: string;
    item?: Credential;
    contacts: { key: string; label: string }[];
    onClose: () => void;
    onSave: (save: unknown) => Promise<void>;
  }) => {
    const [failed, setFailed] = useState(false);
    return createElement(
      "dialog",
      {
        open: true,
        "aria-label": `Edit ${kind} ${item?.name ?? "new"}`,
        "data-contacts": contacts.map((contact) => contact.label).join(","),
      },
      createElement(
        "button",
        {
          type: "button",
          onClick: () =>
            onSave(
              item
                ? { destination: { name: item.name, auth: item.auth }, title: "Renamed", note: "" }
                : {
                    destination: { name: "netbird-key", auth: { type: "command" } },
                    value: "example-value",
                    title: "",
                    note: "",
                  },
            ).then(onClose, () => setFailed(true)),
        },
        "Save",
      ),
      failed ? "Failed" : null,
    );
  },
}));

const stamp = "2026-01-01T00:00:00.000Z";
const credential = (change: Partial<Credential>): Credential => ({
  name: "bank",
  origin: "https://bank.example.test",
  auth: { type: "login" },
  title: "Bank",
  note: "",
  createdAt: stamp,
  updatedAt: stamp,
  ...change,
});
const typed = credential({
  name: "github",
  origin: "https://github.com",
  title: "github.com",
  preview: { username: "octo@example.com" },
});
const fields = [
  { label: "username", hidden: false },
  { label: "password", hidden: true },
];
const status = {
  available: true,
  origins: ["http://gateway.example.test:8080"],
  connections: [
    {
      id: "conn-a",
      label: "Keyring",
      origin: "http://gateway.example.test:8080",
      paired: true,
      allowed: true,
      createdAt: stamp,
      syncedAt: null,
      items: [],
    },
  ],
};
const providerLogin = {
  name: "bank",
  title: "Bank",
  note: "",
  site: "https://bank.example.test",
  connectionId: "conn-a",
  itemId: "a".repeat(26),
  fields,
  updatedAt: stamp,
};

let root: Root;
let container: HTMLDivElement;
const rows = () => [...container.querySelectorAll('[role="row"]')].map((node) => node.textContent);
const row = (text: string) =>
  [...container.querySelectorAll<HTMLElement>('[role="row"]')].find((node) =>
    node.textContent?.startsWith(text),
  )!;
const button = (label: string, scope: ParentNode = container) =>
  [...scope.querySelectorAll("button")].find((node) => node.textContent === label);
const menu = (name: string) => container.querySelector(`[aria-label="${name}"]`)!;
const dialog = (name: string) => container.querySelector(`dialog[aria-label="${name}"]`);

async function render() {
  await act(async () => root.render(createElement(Vault)));
  // The provider sheets load lazily.
  await act(flush);
}

beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  state.spaceId = undefined;
  state.focused = true;
  state.ios26 = false;
  state.setOptions.mockReset();
  state.alert.mockReset();
  state.credentials = [credential({}), typed];
  state.rpc.mockReset().mockImplementation(async (proc: string) => {
    if (proc === "vault/list") return state.credentials;
    if (proc === "vault/reveal") return { fields: [] };
    if (proc === "credentialProviders/status") return status;
    if (proc === "credentialProviders/logins") return [providerLogin];
    if (proc === "spaces/list") return { spaces: [] };
    if (proc === "spaceSettings/overrides") return [];
    if (proc === "bots/list" || proc === "bots/listArchived") return [];
    if (proc === "vault/activity") return [];
    throw new Error(`Unexpected RPC: ${proc}`);
  });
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

it("says which provider a login fills from in the list", async () => {
  await render();
  expect(state.rpc).toHaveBeenCalledWith(
    "credentialProviders/logins",
    { scope: "account" },
    expect.anything(),
  );
  expect(rows()).toContain("Bank: bank.example.test [Keyring]");
  expect(rows()).toContain("github.com: octo@example.com");
});

it("opens a provider login in its own sheet, and a typed login in the usual one", async () => {
  await render();
  await act(async () => row("Bank").click());
  expect(dialog("Provider login bank")).not.toBeNull();
  expect(dialog("Detail bank")).toBeNull();
  expect(state.rpc).not.toHaveBeenCalledWith("vault/reveal", expect.anything());
  await act(async () => row("github.com").click());
  expect(dialog("Detail github")).not.toBeNull();
});

it("edits a provider login from its row menu in its own sheet, never revealing it", async () => {
  await render();
  await act(async () => button("Edit", menu("Bank"))!.click());
  expect(dialog("Provider login bank")).not.toBeNull();
  expect(container.querySelector('dialog[aria-label^="Edit login"]')).toBeNull();
  expect(state.rpc).not.toHaveBeenCalledWith("vault/reveal", expect.anything());
});

it("offers a login from each paired provider in New", async () => {
  await render();
  const choices = [...menu("New item").querySelectorAll("button")].map((node) => node.textContent);
  expect(choices).toEqual([
    "Login",
    "Card",
    "Contact",
    "API key",
    "Variable",
    "Import CSV",
    "Login from Keyring",
  ]);
  await act(async () => button("Login from Keyring", menu("New item"))!.click());
  expect(dialog("New provider login conn-a")).not.toBeNull();
  expect(container.querySelector('dialog[aria-label^="Edit"]')).toBeNull();
});

it("offers a login from a provider in the iOS 26 header menu too", async () => {
  state.ios26 = true;
  await render();
  type Item = { label: string; onPress: () => void };
  const options = state.setOptions.mock.lastCall![0] as {
    unstable_headerRightItems: () => { menu: { items: Item[] } }[];
  };
  const items = options.unstable_headerRightItems()[0]!.menu.items;
  expect(items.map((item) => item.label)).toEqual([
    "Login",
    "Card",
    "Contact",
    "API key",
    "Variable",
    "Import CSV",
    "Login from Keyring",
  ]);
  await act(async () => items[6]!.onPress());
  await act(flush);
  expect(dialog("New provider login conn-a")).not.toBeNull();
});

it("shows the credential providers in the account's vault only", async () => {
  await render();
  expect(rows()).toContain("Keyring: Waiting for your provider");
  await act(async () => row("Keyring").click());
  await act(flush);
  expect(dialog("Provider conn-a")).not.toBeNull();

  await act(async () => root.unmount());
  root = createRoot(container);
  state.spaceId = "space-work";
  await render();
  expect(rows().some((text) => text?.startsWith("Keyring"))).toBe(false);
});

it("shows nothing of providers where the deployment names none", async () => {
  state.rpc.mockImplementation(async (proc: string) => {
    if (proc === "vault/list") return state.credentials;
    if (proc === "credentialProviders/status")
      return { available: false, origins: [], connections: [] };
    if (proc === "credentialProviders/logins") return [];
    if (proc === "spaces/list") return { spaces: [] };
    if (proc === "spaceSettings/overrides") return [];
    if (proc === "bots/list" || proc === "bots/listArchived") return [];
    if (proc === "vault/activity") return [];
    throw new Error(`Unexpected RPC: ${proc}`);
  });
  await render();
  expect(state.rpc).not.toHaveBeenCalledWith("credentialProviders/logins", expect.anything());
  expect(rows()).toEqual(["Bank: bank.example.test", "github.com: octo@example.com"]);
  await act(async () => row("Bank").click());
  expect(dialog("Detail bank")).not.toBeNull();
  expect([...menu("New item").querySelectorAll("button")].map((node) => node.textContent)).toEqual([
    "Login",
    "Card",
    "Contact",
    "API key",
    "Variable",
    "Import CSV",
  ]);
});

it("opens no login while provider logins are still being read", async () => {
  const answer = deferred<unknown>();
  state.rpc.mockImplementation(async (proc: string) => {
    if (proc === "vault/list") return state.credentials;
    if (proc === "credentialProviders/status") return status;
    if (proc === "credentialProviders/logins") return answer.promise;
    if (proc === "spaces/list") return { spaces: [] };
    if (proc === "spaceSettings/overrides") return [];
    if (proc === "bots/list" || proc === "bots/listArchived") return [];
    if (proc === "vault/activity") return [];
    throw new Error(`Unexpected RPC: ${proc}`);
  });
  await render();
  await act(async () => row("Bank").click());
  await act(async () => row("github.com").click());
  expect(container.querySelector("dialog")).toBeNull();
  expect(state.rpc).not.toHaveBeenCalledWith("vault/reveal", expect.anything());
  await act(async () => answer.resolve([providerLogin]));
  await act(flush);
  await act(async () => row("Bank").click());
  await render();
  expect(dialog("Provider login bank")).not.toBeNull();
});

it("says when provider logins can't be read, opens no login, and reads them again", async () => {
  let fail = true;
  state.rpc.mockImplementation(async (proc: string) => {
    if (proc === "vault/list") return state.credentials;
    if (proc === "credentialProviders/status") return status;
    if (proc === "credentialProviders/logins") {
      if (fail) throw new Error("offline");
      return [providerLogin];
    }
    if (proc === "spaces/list") return { spaces: [] };
    if (proc === "spaceSettings/overrides") return [];
    if (proc === "bots/list" || proc === "bots/listArchived") return [];
    if (proc === "vault/activity") return [];
    throw new Error(`Unexpected RPC: ${proc}`);
  });
  await render();
  await act(async () => row("github.com").click());
  expect(container.querySelector("dialog")).toBeNull();
  expect(state.alert.mock.lastCall![0]).toBe("Something went wrong. Try again.");
  fail = false;
  const retry = (state.alert.mock.lastCall![2] as { text: string; onPress?: () => void }[]).find(
    (entry) => entry.text === "Retry",
  )!;
  await act(async () => retry.onPress!());
  await render();
  await act(async () => row("Bank").click());
  await render();
  expect(dialog("Provider login bank")).not.toBeNull();
});

it("opens no login while the providers can't be read, and reads them again", async () => {
  let fail = true;
  const answer = state.rpc.getMockImplementation()!;
  state.rpc.mockImplementation(async (proc: string, ...rest: unknown[]) => {
    if (proc === "credentialProviders/status" && fail) throw new Error("offline");
    return answer(proc, ...rest);
  });
  await render();
  await act(async () => row("Bank").click());
  expect(container.querySelector("dialog")).toBeNull();
  expect(state.alert.mock.lastCall![0]).toBe("Something went wrong. Try again.");
  fail = false;
  const retry = (state.alert.mock.lastCall![2] as { text: string; onPress?: () => void }[]).find(
    (entry) => entry.text === "Retry",
  )!;
  await act(async () => retry.onPress!());
  await render();
  await act(async () => row("Bank").click());
  await render();
  expect(dialog("Provider login bank")).not.toBeNull();
});

it("opens logins as usual on a server without credential providers", async () => {
  const answer = state.rpc.getMockImplementation()!;
  state.rpc.mockImplementation(async (proc: string, ...rest: unknown[]) => {
    if (proc === "credentialProviders/status")
      throw Object.assign(new Error("Not found"), { status: 404 });
    return answer(proc, ...rest);
  });
  await render();
  await act(async () => row("Bank").click());
  expect(dialog("Detail bank")).not.toBeNull();
});
