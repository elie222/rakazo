// @vitest-environment ctrl-dom
import type { DesktopMenuCommand } from "@rakazo/contracts";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { CallLayout } from "./CallLayout";

const navigate = vi.fn();
const useSpaceQueries = vi.fn((_spaceId?: string | null) => ({
  me: { queryOptions: () => ({ queryKey: ["me"] }) },
  voice: { status: { queryOptions: () => ({ queryKey: ["voice"] }) } },
}));
let meData: { phoneCallsEnabled?: boolean; spaceId?: string } | undefined;
let onAnswered: ((botId: string, spaceId: string | null) => void) | undefined;

vi.mock("react-router-dom", () => ({ Outlet: () => null, useNavigate: () => navigate }));
vi.mock("@tanstack/react-query", () => ({
  useQuery: (options: { queryKey?: string[] }) => ({
    data: options.queryKey?.[0] === "me" ? meData : undefined,
  }),
}));
vi.mock("../../lib/query/query", () => ({
  useSpaceQueries: (spaceId?: string | null) => useSpaceQueries(spaceId),
}));
vi.mock("./CallCard", () => ({ CallCard: () => null, CallReturnBar: () => null }));
vi.mock("./IncomingCall", () => ({
  IncomingCall: (props: { onAnswered: (botId: string, spaceId: string | null) => void }) => {
    onAnswered = props.onAnswered;
    return null;
  },
}));
vi.mock("./use-incoming-calls", () => ({ useIncomingCalls: () => [] }));

let container: HTMLDivElement;
let root: ReturnType<typeof createRoot>;
let menuListener: ((command: DesktopMenuCommand) => void) | undefined;
let settingsListener: (() => void) | undefined;
const offMenu = vi.fn();
const offSettings = vi.fn();

async function mountLayout(options?: {
  initialStorage?: string | null;
  me?: { phoneCallsEnabled?: boolean; spaceId?: string };
}) {
  act(() => root.unmount());
  localStorage.clear();
  if (options?.initialStorage) localStorage.setItem("rakazo:space-id", options.initialStorage);
  meData = options?.me;
  onAnswered = undefined;
  useSpaceQueries.mockClear();
  navigate.mockClear();
  root = createRoot(container);
  await act(async () => {
    root.render(<CallLayout />);
  });
  await vi.waitFor(() => expect(onAnswered).toBeDefined());
}

beforeEach(async () => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  localStorage.clear();
  meData = undefined;
  onAnswered = undefined;
  window.rakazoDesktop = {
    menu: {
      onCommand: (listener: (command: DesktopMenuCommand) => void) => {
        menuListener = listener;
        return offMenu;
      },
    },
    settings: {
      onOpen: (listener: () => void) => {
        settingsListener = listener;
        return offSettings;
      },
    },
  } as unknown as NonNullable<Window["rakazoDesktop"]>;
  container = document.createElement("div");
  root = createRoot(container);
  await act(async () => {
    root.render(<CallLayout />);
  });
});

afterEach(() => {
  act(() => root.unmount());
  delete window.rakazoDesktop;
  localStorage.clear();
  vi.clearAllMocks();
});

it("answers the desktop menu's Back, Forward and Settings off the chat screen", () => {
  menuListener?.("back");
  menuListener?.("forward");
  settingsListener?.();
  expect(navigate.mock.calls).toEqual([[-1], [1], ["/app?settings=general"]]);
});

it("leaves the chat's own menu commands to the shell", () => {
  expect(menuListener).toBeDefined();
  menuListener?.("new");
  menuListener?.("find");
  expect(navigate).not.toHaveBeenCalled();
});

it("stops listening when the page leaves", () => {
  act(() => root.unmount());
  expect(offMenu).toHaveBeenCalledOnce();
  expect(offSettings).toHaveBeenCalledOnce();
  root = createRoot(container);
});

it.each([
  {
    label: "default Space stays unselected",
    initialStorage: null,
    afterStorage: null,
    meSpaceId: "space-a",
    answeredSpaceId: "space-a",
  },
  {
    label: "explicit Space stays selected",
    initialStorage: "space-a",
    afterStorage: "space-a",
    meSpaceId: "space-a",
    answeredSpaceId: "space-a",
  },
  {
    label: "default Space is explicitly selected to the same Space",
    initialStorage: null,
    afterStorage: "space-a",
    meSpaceId: "space-a",
    answeredSpaceId: "space-a",
  },
])(
  "opens the bot chat on answer when $label",
  async ({ initialStorage, afterStorage, meSpaceId, answeredSpaceId }) => {
    await mountLayout({
      initialStorage,
      me: { phoneCallsEnabled: true, spaceId: meSpaceId },
    });
    if (afterStorage === null) localStorage.removeItem("rakazo:space-id");
    else localStorage.setItem("rakazo:space-id", afterStorage);

    onAnswered!("bot-1", answeredSpaceId);
    expect(navigate).toHaveBeenCalledWith("/app/bot-1");
  },
);

it.each([
  {
    label: "another tab switches away from default Space",
    initialStorage: null,
    afterStorage: "space-b",
    meSpaceId: "space-a",
    answeredSpaceId: "space-a",
  },
  {
    label: "another tab switches from one Space to another",
    initialStorage: "space-a",
    afterStorage: "space-b",
    meSpaceId: "space-a",
    answeredSpaceId: "space-a",
  },
  {
    label: "another tab clears the selected Space",
    initialStorage: "space-a",
    afterStorage: null,
    meSpaceId: "space-a",
    answeredSpaceId: "space-a",
  },
])(
  "stays on the current page when answering after $label",
  async ({ initialStorage, afterStorage, meSpaceId, answeredSpaceId }) => {
    await mountLayout({
      initialStorage,
      me: { phoneCallsEnabled: true, spaceId: meSpaceId },
    });
    if (afterStorage === null) localStorage.removeItem("rakazo:space-id");
    else localStorage.setItem("rakazo:space-id", afterStorage);

    onAnswered!("bot-1", answeredSpaceId);
    expect(navigate).not.toHaveBeenCalled();
  },
);

it("keeps its queries pinned to the Space captured on mount", async () => {
  await mountLayout({
    initialStorage: "space-a",
    me: { phoneCallsEnabled: true, spaceId: "space-a" },
  });
  expect(useSpaceQueries).toHaveBeenLastCalledWith("space-a");

  localStorage.setItem("rakazo:space-id", "space-b");
  await act(async () => {
    root.render(<CallLayout />);
  });
  expect(useSpaceQueries).toHaveBeenLastCalledWith("space-a");
});
