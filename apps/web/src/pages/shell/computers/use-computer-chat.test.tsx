// @vitest-environment jsdom

import type { Bot } from "@rakazo/contracts";
import { act } from "react";
import type { Root } from "react-dom/client";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { computerChatPreference } from "../../../lib/preferences/computer-chat-pref";
import type { ComputerState } from "./use-computer";
import { useComputerChat } from "./use-computer-chat";

const bot = { id: "bot-1" } as Bot;
const setComputerOpen = vi.fn();
const setPanel = vi.fn();
let root: Root;
let chat: ReturnType<typeof useComputerChat>;

function render({ open = true, bots = [bot], isMobile = false } = {}) {
  function Shell() {
    const state = { computerOpen: open, computerBotId: "bot-1", setComputerOpen };
    chat = useComputerChat(state as unknown as ComputerState, undefined, bots, isMobile, setPanel);
    return null;
  }
  act(() => root.render(<Shell />));
}

beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  root = createRoot(document.createElement("div"));
});

afterEach(() => {
  act(() => root.unmount());
  computerChatPreference.set(false);
  setComputerOpen.mockClear();
  setPanel.mockClear();
  vi.unstubAllGlobals();
});

it("raises the chat only over an open computer, in a window wide enough for both", () => {
  render();
  expect(chat.chatBesideComputer).toBe(false);
  act(() => chat.toggleProps.onToggleChat?.());
  expect(chat.chatBesideComputer).toBe(true);
  render({ open: false });
  expect(chat.chatBesideComputer).toBe(false);
  render({ isMobile: true });
  expect(chat.chatBesideComputer).toBe(false);
  expect(chat.toggleProps.onToggleChat).toBeUndefined();
  // The group member whose computer was open is gone, so nothing is left to sit beside.
  render({ bots: [] });
  expect(chat.chatBesideComputer).toBe(false);
});

it("leaves the computer to show a panel, but not to close one", () => {
  render();
  chat.openPanel(null);
  expect(setComputerOpen).not.toHaveBeenCalled();
  chat.openPanel("settings");
  expect(setComputerOpen).toHaveBeenCalledWith(false);
  expect(setPanel.mock.calls).toEqual([[null], ["settings"]]);
});
