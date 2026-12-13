// @vitest-environment jsdom

import type { Ticket, TicketField } from "@rakazo/contracts";
import { deferred, flush } from "@rakazo/core/test-async";
import type { ReactNode } from "react";
import { act, createElement } from "react";
import type { Root } from "react-dom/client";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import BoardScreen from "../../app/board";
import { queryClient } from "../query/query";

const state = vi.hoisted(() => ({
  rpc: vi.fn(),
  foreground: true,
  header: vi.fn(),
  alert: vi.fn(),
  boardChanged: undefined as (() => unknown) | undefined,
}));
const { rpc, header, alert } = state;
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
vi.mock("../platform/app-foreground", () => ({ useAppForeground: () => state.foreground }));
vi.mock("../api/roster-signals", () => ({
  useSpaceChanges: (kind: string, onChange: () => unknown) => {
    if (kind === "board") state.boardChanged = onChange;
  },
}));
vi.mock("../settings/back-to-settings", () => ({ useBackToSettings: () => undefined }));
vi.mock("../i18n/i18n", () => ({ useDateLocale: () => "en-US" }));
vi.mock("react-native", () => ({
  ActivityIndicator: () => createElement("div", { role: "progressbar" }),
  Alert: { alert: state.alert },
  Platform: {
    OS: "android",
    select: <T,>(values: { android?: T; default?: T }) => values.android ?? values.default,
  },
  StyleSheet: { create: <T,>(styles: T) => styles },
  Text: ({ children }: { children?: ReactNode }) => createElement("span", null, children),
  View: ({ children }: { children?: ReactNode }) => createElement("div", null, children),
}));
vi.mock("../native/native", () => ({
  native: {},
  useMobileTokens: () => ({}),
  useThemedStyles: <T,>(factory: () => T) => factory(),
}));
vi.mock("../appearance/appearance", () => ({ mobileTokens: () => ({}) }));
vi.mock("../layout/side-insets", () => ({ useSideInsets: () => ({}) }));
vi.mock("../../components/bots/ask-bot-button", () => ({
  AskBotButton: () => null,
}));
vi.mock("../../components/native/header-filter-menu", () => ({
  HeaderAddButtonFallback: () => null,
  HeaderFilterMenuFallback: () => null,
}));
vi.mock("./new-ticket-sheet", () => ({
  NewTicketSheet: ({ visible }: { visible: boolean }) =>
    visible
      ? createElement("div", { "data-testid": "new-ticket-sheet" }, "New ticket sheet")
      : null,
}));
vi.mock("../../components/native/native-action-button", () => ({
  NativeActionButton: ({
    label,
    onPress,
    busy,
  }: {
    label: string;
    onPress: () => void;
    busy?: boolean;
  }) =>
    createElement(
      "button",
      { type: "button", "aria-label": label, onClick: onPress, disabled: busy },
      busy ? createElement("span", { role: "progressbar" }) : label,
    ),
}));
vi.mock("./board-list", () => ({
  BoardList: ({
    sections,
    error,
    moving,
    onMove,
    onRefresh,
  }: {
    sections: { title: string; tickets: Ticket[] }[];
    error: string;
    moving?: boolean;
    onMove: (ticket: Ticket, status: "done") => void;
    onRefresh: () => Promise<void>;
  }) =>
    createElement(
      "div",
      null,
      sections.flatMap((section) => [
        createElement("h2", { key: section.title }, section.title),
        ...section.tickets.map((ticket) =>
          createElement("span", { key: ticket.id }, `${ticket.title} ${ticket.status}`),
        ),
      ]),
      createElement(
        "button",
        {
          type: "button",
          disabled: moving,
          onClick: () => onMove(sections[0]!.tickets[0]!, "done"),
        },
        "Move",
      ),
      error,
      createElement("button", { type: "button", onClick: () => void onRefresh() }, "Refresh"),
    ),
}));

const ticket = {
  id: "ticket-1",
  title: "Example ticket",
  status: "todo",
} as Ticket;
let host: HTMLDivElement;
let root: Root;

beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  state.foreground = true;
  rpc.mockReset();
  header.mockReset();
  alert.mockReset();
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
const button = (label: string) =>
  [...host.querySelectorAll("button")].find(
    (element) => (element.getAttribute("aria-label") ?? element.textContent) === label,
  );
const render = () => act(async () => root.render(createElement(BoardScreen)));

it("keeps an older server's board tickets out of the archive view", async () => {
  rpc.mockResolvedValue({ tickets: [ticket] });
  await render();
  await vi.waitFor(() => expect(host.textContent).toContain("Example ticket"));

  const filterMenu = header.mock.lastCall?.[0].actions[0];
  expect(header.mock.lastCall?.[0].title).toBe("Tasks");
  expect(filterMenu.kind).toBe("menu");
  expect(filterMenu.items).toEqual([
    { id: "board", label: "All tasks", selected: true },
    { id: "open", label: "Open tasks", selected: false },
    { id: "archived", label: "Archived", selected: false },
    { id: "fields", label: "Task fields" },
  ]);
  await act(async () => filterMenu.onSelect("archived"));

  await vi.waitFor(() => expect(host.textContent).toContain("No matching tasks"));
  expect(header.mock.lastCall?.[0].title).toBe("Archived");
  expect(host.textContent).not.toContain("Example ticket");
});

it("opens the new ticket sheet from the header button", async () => {
  rpc.mockResolvedValue({ tickets: [] });
  await render();
  await vi.waitFor(() => expect(button("New task")).toBeDefined());
  expect(host.querySelector('[data-testid="new-ticket-sheet"]')).toBeNull();

  await act(async () => header.mock.lastCall?.[0].actions[1].onPress());
  expect(host.querySelector('[data-testid="new-ticket-sheet"]')).not.toBeNull();
});

const project: TicketField = {
  id: "project",
  boardId: "board-1",
  name: "Project",
  type: "text",
  required: false,
  choices: [],
};
const menuItems = () =>
  header.mock.lastCall?.[0].actions[0].items as { id: string; label: string; selected: boolean }[];

it("groups the board into lanes by the fields picked in the header menu, in the order picked", async () => {
  rpc.mockResolvedValue({
    tickets: [{ ...ticket, fields: { project: "Apollo" } }],
    fields: [project],
  });
  await render();
  await vi.waitFor(() => expect(host.textContent).toContain("Example ticket"));
  expect(menuItems().find((item) => item.id === "group:project")).toMatchObject({
    label: "Group by Project",
    selected: false,
  });

  await act(async () => header.mock.lastCall?.[0].actions[0].onSelect("group:project"));
  expect(host.querySelector("h2")?.textContent).toBe("Apollo");
  expect(menuItems().find((item) => item.id === "group:project")?.selected).toBe(true);

  await act(async () => header.mock.lastCall?.[0].actions[0].onSelect("group:project"));
  expect(host.querySelector("h2")?.textContent).toBe("To do");
});

it("retries a failed first load without leaving the screen", async () => {
  const retry = deferred<{ tickets: Ticket[] }>();
  rpc.mockRejectedValueOnce(new Error("Offline")).mockReturnValueOnce(retry.promise);
  await render();
  await vi.waitFor(() => expect(button("Retry")).toBeDefined());
  expect(host.textContent).toContain("Offline");
  expect(button("Refresh")).toBeUndefined();
  await act(async () => button("Retry")?.click());
  await vi.waitFor(() => expect(host.querySelector('[role="progressbar"]')).not.toBeNull());
  expect(rpc).toHaveBeenCalledTimes(2);
  expect(rpc.mock.lastCall?.slice(0, 2)).toEqual(["tickets/list", {}]);
  expect(button("Retry")).toBeUndefined();
  await act(async () => retry.resolve({ tickets: [ticket] }));
  await vi.waitFor(() => expect(host.textContent).toContain("Example ticket"));
  expect(host.textContent).not.toContain("Offline");
});

it("allows another retry after the retry fails", async () => {
  rpc
    .mockRejectedValueOnce(new Error("Offline"))
    .mockRejectedValueOnce(new Error("Still offline"))
    .mockResolvedValueOnce({ tickets: [] });
  await render();
  await vi.waitFor(() => expect(button("Retry")).toBeDefined());
  await act(async () => button("Retry")?.click());
  await vi.waitFor(() => expect(host.textContent).toContain("Still offline"));
  expect(button("Retry")).toBeDefined();
  await act(async () => button("Retry")?.click());
  await vi.waitFor(() => expect(host.textContent).toContain("No tasks yet."));
  expect(button("Retry")).toBeUndefined();
  expect(rpc).toHaveBeenCalledTimes(3);
});

it("refreshes an empty board to show the first ticket without leaving", async () => {
  const refresh = deferred<{ tickets: Ticket[] }>();
  rpc.mockResolvedValueOnce({ tickets: [] }).mockReturnValueOnce(refresh.promise);
  await render();
  await vi.waitFor(() => expect(button("Refresh")).toBeDefined());
  expect(host.textContent).toContain("No tasks yet.");
  expect(button("Retry")).toBeUndefined();
  expect(rpc).toHaveBeenCalledTimes(1);

  await act(async () => button("Refresh")?.click());
  await vi.waitFor(() => expect(host.querySelector('[role="progressbar"]')).not.toBeNull());
  expect(host.textContent).toContain("No tasks yet.");
  expect(button("Refresh")?.disabled).toBe(true);
  await act(async () => button("Refresh")?.click());
  expect(rpc).toHaveBeenCalledTimes(2);
  expect(rpc.mock.lastCall?.slice(0, 2)).toEqual(["tickets/list", {}]);

  await act(async () => refresh.resolve({ tickets: [ticket] }));
  await vi.waitFor(() => expect(host.textContent).toContain("Example ticket"));
  expect(host.textContent).not.toContain("No tasks yet.");
});

it("keeps the cached empty board visible during a foreground refetch", async () => {
  const refresh = deferred<{ tickets: Ticket[] }>();
  rpc.mockResolvedValueOnce({ tickets: [] }).mockReturnValueOnce(refresh.promise);
  await render();
  await vi.waitFor(() => expect(button("Refresh")).toBeDefined());
  const refreshButton = button("Refresh");

  state.foreground = false;
  await render();
  state.foreground = true;
  await render();
  await vi.waitFor(() => expect(rpc).toHaveBeenCalledTimes(2));
  await act(flush);

  expect(host.textContent).toContain("No tasks yet.");
  expect(button("Refresh")).toBe(refreshButton);
  expect(refreshButton?.disabled).toBe(false);
  expect(host.querySelector('[role="progressbar"]')).toBeNull();

  await act(async () => refreshButton?.click());
  expect(refreshButton?.disabled).toBe(true);
  expect(rpc).toHaveBeenCalledTimes(2);

  await act(async () => refresh.resolve({ tickets: [ticket] }));
  await vi.waitFor(() => expect(host.textContent).toContain("Example ticket"));
});

it("keeps refresh available on a still-empty board and offers retry after a failed refresh", async () => {
  const refresh = deferred<{ tickets: Ticket[] }>();
  rpc
    .mockResolvedValueOnce({ tickets: [] })
    .mockReturnValueOnce(refresh.promise)
    .mockRejectedValueOnce(new Error("Offline"))
    .mockResolvedValueOnce({ tickets: [] });
  await render();
  await vi.waitFor(() => expect(button("Refresh")).toBeDefined());

  await act(async () => button("Refresh")?.click());
  expect(button("Refresh")?.disabled).toBe(true);
  await act(async () => refresh.resolve({ tickets: [] }));
  await vi.waitFor(() => expect(button("Refresh")?.disabled).toBe(false));
  expect(host.textContent).toContain("No tasks yet.");
  expect(button("Retry")).toBeUndefined();

  await act(async () => button("Refresh")?.click());
  await vi.waitFor(() => expect(button("Retry")).toBeDefined());
  expect(host.textContent).toContain("Offline");
  expect(button("Refresh")).toBeUndefined();

  await act(async () => button("Retry")?.click());
  await vi.waitFor(() => expect(button("Refresh")).toBeDefined());
  expect(host.textContent).toContain("No tasks yet.");
  expect(button("Retry")).toBeUndefined();
  expect(rpc).toHaveBeenCalledTimes(4);
});

it("starts a new retry instead of joining a pending foreground refetch after an empty read fails", async () => {
  const backgroundRead = deferred<{ tickets: Ticket[] }>();
  rpc
    .mockResolvedValueOnce({ tickets: [] })
    .mockRejectedValueOnce(new Error("Offline"))
    .mockReturnValueOnce(backgroundRead.promise)
    .mockResolvedValueOnce({ tickets: [ticket] });
  await render();
  await vi.waitFor(() => expect(button("Refresh")).toBeDefined());
  await act(async () => button("Refresh")?.click());
  await vi.waitFor(() => expect(button("Retry")).toBeDefined());

  state.foreground = false;
  await render();
  state.foreground = true;
  await render();
  await vi.waitFor(() => expect(rpc).toHaveBeenCalledTimes(3));
  expect(button("Retry")).toBeDefined();

  await act(async () => button("Retry")?.click());
  await vi.waitFor(() => expect(rpc).toHaveBeenCalledTimes(4));
  await vi.waitFor(() => expect(host.textContent).toContain("Example ticket"));

  await act(async () => backgroundRead.resolve({ tickets: [] }));
  await act(flush);
  expect(host.textContent).toContain("Example ticket");
});

it("keeps existing tickets available when a refresh fails", async () => {
  rpc.mockResolvedValueOnce({ tickets: [ticket] }).mockRejectedValueOnce(new Error("Offline"));
  await render();
  await vi.waitFor(() => expect(button("Refresh")).toBeDefined());
  await act(async () => button("Refresh")?.click());
  await vi.waitFor(() => expect(host.textContent).toContain("Offline"));
  expect(host.textContent).toContain("Example ticket");
  expect(button("Refresh")).toBeDefined();
  expect(button("Retry")).toBeUndefined();
});

it("shows a moved ticket in its new column", async () => {
  let saved = ticket;
  rpc.mockImplementation(async (proc: string, input: { status?: Ticket["status"] }) => {
    if (proc === "tickets/move") saved = { ...saved, status: input.status! };
    return proc === "tickets/move" ? saved : { tickets: [saved] };
  });
  await render();
  await vi.waitFor(() => expect(button("Move")).toBeDefined());
  await act(async () => button("Move")?.click());
  await vi.waitFor(() => expect(host.textContent).toContain("done"));
  expect(rpc.mock.calls.find(([proc]) => proc === "tickets/move")?.[1]).toEqual({
    id: "ticket-1",
    status: "done",
  });
});

it("offers no other move while one is saving", async () => {
  const first = deferred<Ticket>();
  rpc.mockImplementation(async (proc: string) =>
    proc === "tickets/move" ? first.promise : { tickets: [ticket] },
  );
  await render();
  await vi.waitFor(() => expect(button("Move")).toBeDefined());
  await act(async () => button("Move")?.click());
  expect(button("Move")?.disabled).toBe(true);
  await act(async () => first.resolve({ ...ticket, status: "done" }));
  await vi.waitFor(() => expect(button("Move")?.disabled).toBe(false));
});

it("reads the board again when the server signals a ticket change", async () => {
  rpc
    .mockResolvedValueOnce({ tickets: [ticket] })
    .mockResolvedValueOnce({ tickets: [{ ...ticket, title: "Renamed ticket" }] });
  await render();
  await vi.waitFor(() => expect(host.textContent).toContain("Example ticket"));
  await act(async () => void state.boardChanged?.());
  await vi.waitFor(() => expect(host.textContent).toContain("Renamed ticket"));
});
