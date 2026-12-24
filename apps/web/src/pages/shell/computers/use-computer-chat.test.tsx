// @vitest-environment jsdom

import type { Bot, Group } from "@rakazo/contracts";
import { act } from "react";
import type { Root } from "react-dom/client";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { useComputerChat, usePanelBehindComputer } from "./use-computer-chat";

const bot = { id: "bot-1" } as Bot;
const setComputerOpen = vi.fn();
const setPanel = vi.fn();
let root: Root;
let chat: ReturnType<typeof useComputerChat>;

beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  root = createRoot(document.createElement("div"));
});

afterEach(() => {
  act(() => root.unmount());
  setComputerOpen.mockClear();
  setPanel.mockClear();
  vi.unstubAllGlobals();
});

it("shows only a chat that has the computer's bot, and only where there is room", () => {
  const group = (botId: string) => ({ id: "group", members: [{ botId }] }) as Group;
  const Shell = () => {
    chat = useComputerChat(props.open, bot, props.shown, props.room);
    return null;
  };
  let props = { open: true, shown: bot as Bot | Group, room: true };
  const show = (next: Partial<typeof props>) => {
    props = { open: true, shown: bot, room: true, ...next };
    act(() => root.render(<Shell />));
  };
  show({});
  expect(chat.beside).toBe(false);
  act(() => chat.overlayProps.onToggleChat?.());
  expect(chat.beside).toBe(true);
  show({ shown: group("bot-1") });
  expect(chat.beside).toBe(true);
  for (const next of [{ shown: group("bot-2") }, { room: false }]) {
    show(next);
    // The overlay leaves no room, and the message box left behind it stops taking keys.
    expect(chat.overlayProps).toEqual({ chatShown: false, onToggleChat: undefined });
    expect(chat.displaced).toBe(true);
  }
  show({ open: false });
  expect(chat).toMatchObject({ beside: false, displaced: false });
  show({});
  expect(chat.beside).toBe(true);
});

it("treats a panel behind the computer as closed, and leaves the computer to open one", () => {
  let behind!: ReturnType<typeof usePanelBehindComputer>;
  function Shell() {
    behind = usePanelBehindComputer(
      { panel: "settings", setPanel },
      { computerOpen: true, setComputerOpen },
    );
    return null;
  }
  act(() => root.render(<Shell />));
  expect(behind.topPanel).toBeNull();
  behind.setPanel(null);
  expect(setComputerOpen).not.toHaveBeenCalled();
  behind.setPanel("settings");
  expect(setComputerOpen).toHaveBeenCalledWith(false);
  expect(setPanel.mock.calls).toEqual([[null], ["settings"]]);
});
