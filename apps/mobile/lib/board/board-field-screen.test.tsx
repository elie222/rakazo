// @vitest-environment jsdom

import type { TicketField } from "@rakazo/contracts";
import type { EffectCallback, ReactNode } from "react";
import { act, createElement, useEffect } from "react";
import type { Root } from "react-dom/client";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import BoardFieldScreen from "../../app/(board)/board-field";
import { queryClient } from "../query/query";

const state = vi.hoisted(() => ({
  rpc: vi.fn(),
  header: vi.fn(),
  alert: vi.fn(),
  prompt: vi.fn(),
  back: vi.fn(),
}));
const { rpc, header, alert, prompt, back } = state;
vi.mock("../api/api", () => ({
  rpc: state.rpc,
  currentApiBase: () => "http://api.test",
  selectedSpaceId: () => "space-1",
  captureApiRequestContext: async (spaceId: string | null = "space-1") => ({
    apiBase: "http://api.test",
    sessionGeneration: 1,
    headers: spaceId ? { "x-rakazo-space-id": spaceId } : {},
  }),
}));
vi.mock("../api/session", () => ({ currentSessionGeneration: () => 1 }));
vi.mock("../navigation/screen-header", () => ({ useScreenHeader: state.header }));
vi.mock("../platform/app-foreground", () => ({ useAppForeground: () => true }));
vi.mock("expo-router", () => ({
  useFocusEffect: (effect: EffectCallback) => useEffect(effect, [effect]),
  useLocalSearchParams: () => ({ fieldId: "field-1" }),
  useRouter: () => ({ back: state.back }),
}));
vi.mock("react-native", () => ({
  ActivityIndicator: () => null,
  Alert: { alert: state.alert, prompt: state.prompt },
  Platform: { OS: "ios" },
  ScrollView: ({ children }: { children?: ReactNode }) => createElement("div", null, children),
  StyleSheet: { create: <T,>(styles: T) => styles },
  View: ({ children }: { children?: ReactNode }) => createElement("div", null, children),
}));
vi.mock("../native/native", () => ({
  native: {},
  useThemedStyles: <T,>(factory: () => T) => factory(),
}));
vi.mock("../layout/side-insets", () => ({ useSideInsets: () => ({}) }));
vi.mock("../../components/ui/load-failure", () => ({ LoadFailure: () => null }));
vi.mock("../../components/ui/menu-picker", () => ({ MenuPicker: () => null }));
vi.mock("../../components/ui/name-dialog", () => ({ TextFieldDialog: () => null }));
vi.mock("../../components/settings/settings-group", () => ({
  SettingsGroup: ({ children }: { children?: ReactNode }) => createElement("div", null, children),
  SettingsInputRow: () => null,
  SettingsRow: () => null,
  SettingsSwitch: ({ label, onChange }: { label: string; onChange: (value: boolean) => void }) =>
    createElement("button", { type: "button", onClick: () => onChange(true) }, `Turn on ${label}`),
}));

const field: TicketField = {
  id: "field-1",
  boardId: "board-1",
  name: "Project",
  type: "text",
  required: false,
  choices: ["Apollo", "Gemini"],
};
let host: HTMLDivElement;
let root: Root;

beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  for (const mock of [rpc, header, alert, prompt, back]) mock.mockReset();
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
});
afterEach(async () => {
  await act(async () => root.unmount());
  host.remove();
  queryClient.clear();
  vi.unstubAllGlobals();
});

const updates = () =>
  rpc.mock.calls.filter(([proc]) => proc === "ticketFields/update").map(([, input]) => input);

it("asks for a default value when tickets lack one, then saves again with it", async () => {
  const lacking = Object.assign(new Error("3 tickets have no value for Project."), {
    code: "ticket_field.default_required",
  });
  let attempts = 0;
  rpc.mockImplementation(async (proc: string) => {
    if (proc === "tickets/list") return { tickets: [], fields: [field] };
    if (attempts++ === 0) throw lacking;
    return { ...field, required: true };
  });
  await act(async () => root.render(createElement(BoardFieldScreen)));
  await vi.waitFor(() => expect(host.textContent).toContain("Turn on Required"));

  await act(async () => host.querySelector("button")?.click());
  await act(async () => header.mock.lastCall?.[0].action.onPress());
  await vi.waitFor(() => expect(prompt).toHaveBeenCalledOnce());
  expect(alert).not.toHaveBeenCalled();
  expect(updates()).toEqual([{ id: "field-1", required: true }]);
  // The prompt starts on the first choice and its Save button sends what was typed.
  expect(prompt.mock.lastCall?.[4]).toBe("Apollo");
  const saveButton = prompt.mock.lastCall?.[2].find(
    (button: { text: string }) => button.text === "Save",
  );
  await act(async () => saveButton.onPress("Gemini"));

  await vi.waitFor(() => expect(back).toHaveBeenCalledOnce());
  expect(updates()).toEqual([
    { id: "field-1", required: true },
    { id: "field-1", required: true, defaultValue: "Gemini" },
  ]);
});

it("keeps the value a field cannot hold from being sent as a default", async () => {
  rpc.mockImplementation(async (proc: string) => {
    if (proc === "tickets/list") return { tickets: [], fields: [field] };
    throw Object.assign(new Error("Provide a default."), { code: "ticket_field.default_required" });
  });
  await act(async () => root.render(createElement(BoardFieldScreen)));
  await vi.waitFor(() => expect(host.textContent).toContain("Turn on Required"));
  await act(async () => host.querySelector("button")?.click());
  await act(async () => header.mock.lastCall?.[0].action.onPress());
  await vi.waitFor(() => expect(prompt).toHaveBeenCalledOnce());

  const saveButton = prompt.mock.lastCall?.[2].find(
    (button: { text: string }) => button.text === "Save",
  );
  await act(async () => saveButton.onPress("Mars"));

  expect(alert).toHaveBeenCalledExactlyOnceWith("Project must be one of Apollo, Gemini.");
  expect(updates()).toHaveLength(1);
});
