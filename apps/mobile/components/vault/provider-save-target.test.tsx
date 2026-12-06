// @vitest-environment jsdom

import type { LoginFieldInput } from "@rakazo/contracts";
import { decodeLoginSecret } from "@rakazo/contracts";
import type { ReactNode } from "react";
import { act, createElement } from "react";
import type { Root } from "react-dom/client";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { resetI18nForTests } from "../../lib/i18n/i18n";
import { VaultItemEditor } from "./vault-item-editor";

// The phone's New login sheet sending the login to a provider.

const { element } = vi.hoisted(() => ({
  element:
    (tag: string) =>
    ({ children }: { children?: ReactNode }) =>
      createElement(tag, null, children),
}));

type Row = LoginFieldInput & { id: number };
const input = (label: string, value: string | undefined, onChangeText: (text: string) => void) =>
  createElement("input", {
    "aria-label": label,
    value,
    onChange: (event: { target: { value: string } }) => onChangeText(event.target.value),
  });

vi.mock("../../lib/appearance/appearance", () => ({ mobileTokens: () => ({}) }));
vi.mock("../../lib/native/native", () => ({
  native: {},
  useThemedStyles: (factory: () => unknown) => factory(),
}));
vi.mock("react-native", () => ({
  Modal: element("div"),
  Platform: { OS: "ios" },
  ScrollView: element("div"),
  StyleSheet: { create: <T,>(styles: T) => styles, hairlineWidth: 1 },
  Text: element("span"),
  TextInput: ({
    accessibilityLabel,
    value,
    onChangeText,
  }: {
    accessibilityLabel: string;
    value?: string;
    onChangeText: (text: string) => void;
  }) => input(accessibilityLabel, value, onChangeText),
  View: element("div"),
}));
vi.mock("react-native-safe-area-context", () => ({ useSafeAreaInsets: () => ({}) }));
vi.mock("../native/native-symbol", () => ({ NativeSymbol: () => null }));
vi.mock("../native/native-segmented-control", () => ({ NativeSegmentedControl: () => null }));
vi.mock("../native/native-action-button", () => ({ NativeActionButton: () => null }));
vi.mock("../native/sheet-bar", () => import("../native/sheet-bar.test-support"));
vi.mock("../settings/settings-group", () => ({
  SettingsGroup: element("div"),
  SettingsRow: () => null,
}));
// Each choice as a button named "<picker>: <choice>".
vi.mock("../ui/menu-picker", () => ({
  MenuPicker: ({
    label,
    choices,
    onChange,
  }: {
    label: string;
    choices: { key: string; label: string }[];
    onChange: (key: string) => void;
  }) =>
    choices.map((choice) =>
      createElement(
        "button",
        { key: choice.key, type: "button", onClick: () => onChange(choice.key) },
        `${label}: ${choice.label}`,
      ),
    ),
}));
vi.mock("./login-fields-editor", () => ({
  LoginFieldsEditor: ({
    fields,
    onChange,
  }: {
    fields: Row[];
    onChange: (change: (rows: Row[]) => Row[]) => void;
  }) =>
    fields.map((field) =>
      createElement(
        "span",
        { key: field.id },
        input(field.label, field.value, (value) =>
          onChange((rows) => rows.map((row) => (row.id === field.id ? { ...row, value } : row))),
        ),
      ),
    ),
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

const button = (text: string) =>
  [...container.querySelectorAll("button")].find((node) => node.textContent === text);

async function type(label: string, value: string) {
  const field = container.querySelector<HTMLInputElement>(`input[aria-label="${label}"]`)!;
  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")?.set?.call(field, value);
    field.dispatchEvent(new Event("input", { bubbles: true }));
  });
}

it("sends a new login to the chosen provider instead of saving it", async () => {
  const onSave = vi.fn(async () => {});
  const send = vi.fn(async () => {});
  await act(async () =>
    root.render(
      createElement(VaultItemEditor, {
        kind: "login",
        onClose: () => {},
        onSave,
        saveTargets: {
          providers: [{ connectionId: "conn-a", label: "Example provider" }],
          bots: [{ botId: "bot-1", name: "Example bot" }],
        },
        sendToProvider: send,
      }),
    ),
  );
  await act(async () => button("Save in: Example provider")?.click());
  await act(async () => button("Bot: Example bot")?.click());
  await type("Site", "https://example.test");
  await type("Username", "alex@example.test");
  await type("Password", "CANARY-mobile-0001");
  await act(async () => button("Send to Example provider")?.click());
  expect(onSave).not.toHaveBeenCalled();
  expect(send).toHaveBeenCalledTimes(1);
  const [to, save] = send.mock.calls[0] as unknown as [unknown, { value: string }];
  expect(to).toEqual({ connectionId: "conn-a", label: "Example provider", bot: "bot-1" });
  expect(save).toMatchObject({ destination: { origin: "https://example.test" } });
  expect(decodeLoginSecret(save.value).fields).toEqual([
    { label: "Username", value: "alex@example.test", hidden: false },
    { label: "Password", value: "CANARY-mobile-0001", hidden: true },
  ]);
});

it("offers no note for a login sent to a provider, which keeps none", async () => {
  await act(async () =>
    root.render(
      createElement(VaultItemEditor, {
        kind: "login",
        onClose: () => {},
        onSave: async () => {},
        saveTargets: {
          providers: [{ connectionId: "conn-a", label: "Example provider" }],
          bots: [],
        },
        sendToProvider: async () => {},
      }),
    ),
  );
  const note = () => container.querySelector('input[aria-label="When to use"]');
  expect(note()).not.toBeNull();
  await act(async () => button("Save in: Example provider")?.click());
  expect(note()).toBeNull();
});

it("keeps what was typed when a send isn't confirmed or fails", async () => {
  const send = vi
    .fn()
    .mockRejectedValueOnce(
      Object.assign(new Error("Confirm it's you"), { code: "IDENTITY_CONFIRMATION_REQUIRED" }),
    )
    .mockRejectedValueOnce(new Error("Gateway unreachable"));
  await act(async () =>
    root.render(
      createElement(VaultItemEditor, {
        kind: "login",
        onClose: () => {},
        onSave: async () => {},
        saveTargets: {
          providers: [{ connectionId: "conn-a", label: "Example provider" }],
          bots: [],
        },
        sendToProvider: send,
      }),
    ),
  );
  await act(async () => button("Save in: Example provider")?.click());
  await type("Site", "https://example.test");
  await type("Username", "alex@example.test");
  await type("Password", "CANARY-mobile-0001");
  const value = (label: string) =>
    container.querySelector<HTMLInputElement>(`input[aria-label="${label}"]`)?.value;
  const before = container.textContent;
  await act(async () => button("Send to Example provider")?.click());
  // Closing the confirmation is a choice: no error, and the login is still there to send.
  expect(container.textContent).toBe(before);
  expect(value("Username")).toBe("alex@example.test");
  expect(value("Password")).toBe("CANARY-mobile-0001");
  await act(async () => button("Send to Example provider")?.click());
  expect(container.textContent).not.toBe(before);
  expect(value("Password")).toBe("CANARY-mobile-0001");
  expect(send).toHaveBeenCalledTimes(2);
});

it("draws the identity prompt over its own sheet", async () => {
  await act(async () =>
    root.render(
      createElement(VaultItemEditor, {
        kind: "login",
        onClose: () => {},
        onSave: async () => {},
        identityDialog: createElement("span", null, "Confirm it's you"),
      }),
    ),
  );
  expect(container.textContent).toContain("Confirm it's you");
});

it("offers only the vault without a provider that saves", async () => {
  await act(async () =>
    root.render(
      createElement(VaultItemEditor, { kind: "login", onClose: () => {}, onSave: async () => {} }),
    ),
  );
  expect(button("Save in: Vault")).toBeUndefined();
  expect(button("Save")).toBeDefined();
});
