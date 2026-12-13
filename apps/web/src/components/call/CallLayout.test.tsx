// @vitest-environment jsdom
import type { DesktopMenuCommand } from "@rakazo/contracts";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { CallLayout } from "./CallLayout";

const navigate = vi.fn();
vi.mock("react-router-dom", () => ({ Outlet: () => null, useNavigate: () => navigate }));
vi.mock("@tanstack/react-query", () => ({ useQuery: () => ({ data: undefined }) }));
vi.mock("../../lib/query/query", () => ({
  useSpaceQueries: () => ({
    me: { queryOptions: () => ({}) },
    voice: { status: { queryOptions: () => ({}) } },
  }),
}));
vi.mock("./CallCard", () => ({ CallCard: () => null, CallReturnBar: () => null }));
vi.mock("./IncomingCall", () => ({ IncomingCall: () => null }));
vi.mock("./use-incoming-calls", () => ({ useIncomingCalls: () => [] }));

let container: HTMLDivElement;
let root: ReturnType<typeof createRoot>;
let menuListener: ((command: DesktopMenuCommand) => void) | undefined;
let settingsListener: (() => void) | undefined;
const offMenu = vi.fn();
const offSettings = vi.fn();

beforeEach(() => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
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
  act(() => root.render(<CallLayout />));
});

afterEach(() => {
  act(() => root.unmount());
  delete window.rakazoDesktop;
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
