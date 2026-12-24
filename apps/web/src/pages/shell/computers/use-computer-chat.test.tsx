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
let container: HTMLElement;
let root: Root;
let chat: ReturnType<typeof useComputerChat>;

function render({ open = true, bots = [bot], fits = true } = {}) {
  function Shell() {
    const state = { computerOpen: open, computerBotId: "bot-1", setComputerOpen };
    chat = useComputerChat(state as unknown as ComputerState, undefined, bots, fits, setPanel);
    return <main data-beside-computer={chat.chatBesideComputer || undefined} />;
  }
  act(() => root.render(<Shell />));
}

beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
});

afterEach(() => {
  act(() => root.unmount());
  container.remove();
  computerChatPreference.set(false);
  setComputerOpen.mockClear();
  setPanel.mockClear();
  vi.unstubAllGlobals();
});

it("raises the chat only over an open computer, where it fits, and keeps the choice", () => {
  render();
  expect(chat.chatBesideComputer).toBe(false);
  act(() => chat.toggleProps.onToggleChat?.());
  expect(chat.chatBesideComputer).toBe(true);
  render({ open: false });
  expect(chat.chatBesideComputer).toBe(false);
  // A recording or a narrow window hides the chat and its button.
  render({ fits: false });
  expect(chat.chatBesideComputer).toBe(false);
  expect(chat.toggleProps).toEqual({ chatShown: false, onToggleChat: undefined });
  render();
  expect(chat.chatBesideComputer).toBe(true);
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

it("gives the keyboard back when a screen takes it from the chat without a press", () => {
  vi.stubGlobal("requestAnimationFrame", (run: () => void) => run());
  computerChatPreference.set(true);
  render();
  const composer = document.createElement("textarea");
  container.querySelector("main")!.append(composer);
  const screen = document.createElement("iframe");
  container.append(screen);
  const point = (target: Element, pointerType: string) =>
    target.dispatchEvent(new PointerEvent("pointerover", { bubbles: true, pointerType }));
  const focusScreen = () => {
    composer.focus();
    // The browser moves the focus into the frame before the queued check runs.
    composer.addEventListener("blur", () => screen.focus(), { once: true });
    composer.blur();
  };
  point(composer, "mouse");
  focusScreen();
  expect(document.activeElement).toBe(composer);
  point(screen, "mouse");
  focusScreen();
  expect(document.activeElement).toBe(screen);
  // A tap inside a frame never reaches this page, so touch cannot tell the two apart.
  point(composer, "touch");
  focusScreen();
  expect(document.activeElement).toBe(screen);
});
