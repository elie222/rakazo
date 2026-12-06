// @vitest-environment jsdom

import type { Ticket, TicketField } from "@rakazo/contracts";
import type { EffectCallback, ReactNode } from "react";
import { act, createElement, useEffect } from "react";
import type { Root } from "react-dom/client";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import TicketFieldsScreen from "../../app/(board)/ticket-fields";
import { queryClient } from "../query/query";

const state = vi.hoisted(() => ({
  rpc: vi.fn(),
  header: vi.fn(),
  alert: vi.fn(),
  back: vi.fn(),
}));
const { rpc, header, alert, back } = state;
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
  useLocalSearchParams: () => ({ ticketId: "ticket-1" }),
  useRouter: () => ({ back: state.back }),
}));
vi.mock("react-native", () => ({
  ActivityIndicator: () => createElement("div", { role: "progressbar" }),
  Alert: { alert: state.alert },
  ScrollView: ({ children }: { children?: ReactNode }) => createElement("div", null, children),
  StyleSheet: { create: <T,>(styles: T) => styles },
  Text: ({ children }: { children?: ReactNode }) => createElement("span", null, children),
  View: ({ children }: { children?: ReactNode }) => createElement("div", null, children),
}));
vi.mock("../native/native", () => ({
  native: {},
  useThemedStyles: <T,>(factory: () => T) => factory(),
}));
vi.mock("../layout/side-insets", () => ({ useSideInsets: () => ({}) }));
vi.mock("../../components/ui/load-failure", () => ({ LoadFailure: () => null }));
vi.mock("../../components/board/ticket-field-editor", () => ({
  TicketFieldEditor: ({
    field,
    draft,
    onChange,
  }: {
    field: TicketField;
    draft: string;
    onChange: (draft: string) => void;
  }) =>
    createElement("input", {
      "aria-label": field.name,
      value: draft,
      onChange: (event: { target: { value: string } }) => onChange(event.target.value),
    }),
}));

const field = (id: string, type: TicketField["type"], required = false): TicketField => ({
  id,
  boardId: "board-1",
  name: id,
  type,
  required,
  choices: [],
});
const fields = [field("note", "text"), field("size", "number", true)];
const ticket: Pick<Ticket, "id" | "fields"> = { id: "ticket-1", fields: { note: "Old", size: 2 } };
let host: HTMLDivElement;
let root: Root;

beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  rpc.mockReset();
  header.mockReset();
  alert.mockReset();
  back.mockReset();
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

const input = (name: string) =>
  host.querySelector<HTMLInputElement>(`input[aria-label="${name}"]`)!;
async function edit(name: string, value: string) {
  const element = input(name);
  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")?.set?.call(element, value);
    element.dispatchEvent(new Event("input", { bubbles: true }));
  });
}
const save = () => act(async () => header.mock.lastCall?.[0].action.onPress());
async function open() {
  rpc.mockImplementation(async (proc: string) =>
    proc === "tickets/update" ? ticket : { tickets: [ticket], fields },
  );
  await act(async () => root.render(createElement(TicketFieldsScreen)));
  await vi.waitFor(() => expect(input("note").value).toBe("Old"));
}

it("saves only the values that changed, then closes", async () => {
  await open();
  await edit("note", "");
  await edit("size", "3,5");
  await save();

  await vi.waitFor(() => expect(back).toHaveBeenCalledOnce());
  expect(rpc.mock.calls.find(([proc]) => proc === "tickets/update")?.[1]).toEqual({
    id: "ticket-1",
    fields: { note: null, size: 3.5 },
  });
});

it("keeps the screen open and sends nothing for a value the field cannot hold", async () => {
  await open();
  await edit("size", "many");
  await save();

  expect(alert).toHaveBeenCalledExactlyOnceWith("size must be a number.");
  expect(rpc.mock.calls.some(([proc]) => proc === "tickets/update")).toBe(false);
  expect(back).not.toHaveBeenCalled();
});

it("closes without saving when nothing changed", async () => {
  await open();
  await save();

  expect(back).toHaveBeenCalledOnce();
  expect(rpc.mock.calls.some(([proc]) => proc === "tickets/update")).toBe(false);
});
