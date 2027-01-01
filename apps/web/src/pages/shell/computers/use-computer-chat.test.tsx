// @vitest-environment ctrl-dom

import type { Bot } from "@rakazo/contracts";
import { act } from "react";
import type { Root } from "react-dom/client";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { useComputerChat, usePanelBehindComputer } from "./use-computer-chat";

let root: Root;

beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  root = createRoot(document.createElement("div"));
});

afterEach(() => {
  act(() => root.unmount());
  document.body.replaceChildren();
  vi.unstubAllGlobals();
});

it("offers only the direct chat with the computer's bot, even once switched on", () => {
  const bot = { id: "bot-1" } as Bot;
  let chat!: ReturnType<typeof useComputerChat>;
  function Shell(props: { computer?: Bot; chat?: Bot; room?: boolean }) {
    chat = useComputerChat(props.computer, props.chat, props.room ?? true);
    return null;
  }
  act(() => root.render(<Shell computer={bot} chat={bot} />));
  act(() => chat.overlayProps.onToggleChat?.());
  expect(chat).toMatchObject({ beside: true, covered: false });
  // A group has no direct chat, and a narrow window or a recording leaves no room.
  for (const props of [{ computer: bot }, { computer: bot, chat: bot, room: false }]) {
    act(() => root.render(<Shell {...props} />));
    expect(chat.overlayProps).toEqual({ chatShown: false, onToggleChat: undefined });
    expect(chat.covered).toBe(true);
  }
  // The computer's bot was archived, so nothing covers the group chat.
  act(() => root.render(<Shell />));
  expect(chat).toMatchObject({ beside: false, covered: false });
});

it("keeps the computer open when a panel opens late, while its screen or a recording has the keyboard", () => {
  const setComputerOpen = vi.fn();
  const setPanel = vi.fn();
  let behind!: ReturnType<typeof usePanelBehindComputer>;
  function Shell() {
    behind = usePanelBehindComputer(
      { panel: null, setPanel },
      { computerOpen: true, setComputerOpen },
    );
    return null;
  }
  act(() => root.render(<Shell />));
  document.body.innerHTML = "<main data-beside-computer><textarea></textarea></main><iframe>";
  document.querySelector("iframe")!.focus();
  behind.setPanel("side-chat");
  expect(setComputerOpen).not.toHaveBeenCalled();

  document.querySelector("textarea")!.focus();
  behind.setPanel("side-chat");
  expect(setComputerOpen).toHaveBeenCalledExactlyOnceWith(false);

  setComputerOpen.mockClear();
  document.querySelector("main")!.remove();
  behind.setPanel("side-chat");
  expect(setComputerOpen).not.toHaveBeenCalled();
  expect(setPanel).toHaveBeenCalledTimes(3);
});
