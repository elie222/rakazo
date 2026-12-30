// @vitest-environment ctrl-dom
import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { RakazoDesktop } from "../../lib/platform/desktop";
import type { ShellShortcut, ShortcutHost } from "./shell-shortcuts";
import {
  cycleBotId,
  findPanelAction,
  quoteShortcutLabel,
  shellShortcut,
  startsTyping,
  useShellShortcuts,
} from "./shell-shortcuts";

function keyEvent(
  partial: Partial<Omit<KeyboardEvent, "target">> &
    Pick<KeyboardEvent, "key"> & { target?: EventTarget | null },
): KeyboardEvent {
  return {
    altKey: false,
    ctrlKey: false,
    metaKey: false,
    repeat: false,
    shiftKey: false,
    isComposing: false,
    target: null,
    ...partial,
  } as KeyboardEvent;
}

const macApp: ShortcutHost = { desktop: true, apple: true };
const windowsApp: ShortcutHost = { desktop: true, apple: false };
const macBrowser: ShortcutHost = { desktop: false, apple: true };
const windowsBrowser: ShortcutHost = { desktop: false, apple: false };
const textarea = document.createElement("textarea");

describe("shellShortcut", () => {
  it("quotes with the plain chord in the desktop app and Shift on the web", () => {
    for (const host of [macApp, windowsApp]) {
      const chord = { key: "L", metaKey: host.apple, ctrlKey: !host.apple };
      expect(shellShortcut(keyEvent(chord), host)).toEqual({ type: "quote-selection" });
      expect(shellShortcut(keyEvent({ ...chord, shiftKey: true }), host)).toBeNull();
    }
    for (const host of [macBrowser, windowsBrowser]) {
      const chord = { key: "L", metaKey: host.apple, ctrlKey: !host.apple, shiftKey: true };
      expect(shellShortcut(keyEvent(chord), host)).toEqual({ type: "quote-selection" });
      // The browser keeps the plain chord for its address bar.
      expect(shellShortcut(keyEvent({ ...chord, shiftKey: false }), host)).toBeNull();
    }
    for (const host of [macApp, windowsApp, macBrowser, windowsBrowser]) {
      const chord = { key: "L", metaKey: host.apple, ctrlKey: !host.apple, shiftKey: true };
      for (const extra of [
        { altKey: true },
        { repeat: true },
        { isComposing: true },
        { keyCode: 229 },
        { metaKey: true, ctrlKey: true },
      ]) {
        expect(shellShortcut(keyEvent({ ...chord, ...extra }), host)).toBeNull();
      }
      expect(
        shellShortcut(keyEvent({ key: "l", metaKey: !host.apple, ctrlKey: host.apple }), host),
      ).toBeNull();
    }
  });

  it("writes the pill hint for each host", () => {
    expect(quoteShortcutLabel(macApp)).toBe("⌘L");
    expect(quoteShortcutLabel(windowsApp)).toBe("Ctrl+L");
    expect(quoteShortcutLabel(macBrowser)).toBe("⌘⇧L");
    expect(quoteShortcutLabel(windowsBrowser)).toBe("Ctrl+Shift+L");
  });
  it("opens the command menu and the create menu with Cmd or Ctrl everywhere", () => {
    for (const host of [macApp, windowsApp, macBrowser, windowsBrowser]) {
      expect(shellShortcut(keyEvent({ key: "k", metaKey: true }), host)).toEqual({
        type: "command-menu",
      });
      expect(shellShortcut(keyEvent({ key: "K", ctrlKey: true }), host)).toEqual({
        type: "command-menu",
      });
      expect(shellShortcut(keyEvent({ key: "n", ctrlKey: true }), host)).toEqual({ type: "new" });
    }
    expect(shellShortcut(keyEvent({ key: "k" }), macApp)).toBeNull();
    expect(shellShortcut(keyEvent({ key: "k", metaKey: true, shiftKey: true }), macApp)).toBeNull();
    expect(shellShortcut(keyEvent({ key: "k", metaKey: true, altKey: true }), macApp)).toBeNull();
    expect(shellShortcut(keyEvent({ key: "k", metaKey: true, repeat: true }), macApp)).toBeNull();
  });

  it("takes a letter key by its position on a layout without Latin letters", () => {
    const press = (key: string, code: string, shiftKey = false) =>
      shellShortcut(keyEvent({ key, code, ctrlKey: true, shiftKey }), windowsApp);
    expect(press("л", "KeyK")).toEqual({ type: "command-menu" });
    expect(press("Д", "KeyL")).toEqual({ type: "quote-selection" });
    expect(press("Ф", "KeyA", true)).toEqual({ type: "integrations" });
    // The Arabic B key types two characters.
    expect(press("لا", "KeyB")).toEqual({ type: "toggle-sidebar" });
    // AZERTY has A where QWERTY has Q, and a question mark where it has Shift+M.
    expect(press("A", "KeyQ", true)).toEqual({ type: "integrations" });
    expect(press("?", "KeyM", true)).toBeNull();
    // An accented Latin letter stays itself.
    expect(press("é", "KeyK")).toBeNull();
  });

  it("toggles the sidebar with Cmd on Apple keyboards and Ctrl elsewhere", () => {
    expect(shellShortcut(keyEvent({ key: "b", metaKey: true }), macBrowser)).toEqual({
      type: "toggle-sidebar",
    });
    expect(shellShortcut(keyEvent({ key: "b", ctrlKey: true }), windowsBrowser)).toEqual({
      type: "toggle-sidebar",
    });
    // Ctrl+B moves the caret back a character on macOS.
    expect(shellShortcut(keyEvent({ key: "b", ctrlKey: true }), macApp)).toBeNull();
    expect(shellShortcut(keyEvent({ key: "b", metaKey: true }), windowsApp)).toBeNull();
  });

  it("focuses the composer, switches model and thinking, and toggles chat details with the primary key", () => {
    for (const [host, primary] of [
      [macBrowser, "metaKey"],
      [windowsApp, "ctrlKey"],
    ] as const) {
      expect(shellShortcut(keyEvent({ key: "i", [primary]: true }), host)).toEqual({
        type: "focus-composer",
      });
      expect(shellShortcut(keyEvent({ key: "M", [primary]: true, shiftKey: true }), host)).toEqual({
        type: "model-picker",
      });
      expect(shellShortcut(keyEvent({ key: "E", [primary]: true, shiftKey: true }), host)).toEqual({
        type: "thinking-level",
      });
      expect(
        shellShortcut(keyEvent({ key: "<", code: "Comma", [primary]: true, shiftKey: true }), host),
      ).toEqual({ type: "chat-panel" });
    }
    expect(shellShortcut(keyEvent({ key: "i", ctrlKey: true }), macApp)).toBeNull();
    expect(shellShortcut(keyEvent({ key: "i", metaKey: true, shiftKey: true }), macApp)).toBeNull();
    expect(shellShortcut(keyEvent({ key: ",", code: "Comma", metaKey: true }), macApp)).toBeNull();
    expect(shellShortcut(keyEvent({ key: "m", metaKey: true }), macApp)).toBeNull();
  });

  it("connects apps with Cmd/Ctrl+Shift+A only in the desktop app, since Chrome keeps it for tab search", () => {
    expect(shellShortcut(keyEvent({ key: "A", metaKey: true, shiftKey: true }), macApp)).toEqual({
      type: "integrations",
    });
    expect(
      shellShortcut(keyEvent({ key: "A", ctrlKey: true, shiftKey: true }), windowsApp),
    ).toEqual({ type: "integrations" });
    expect(
      shellShortcut(keyEvent({ key: "A", metaKey: true, shiftKey: true }), macBrowser),
    ).toBeNull();
    expect(
      shellShortcut(keyEvent({ key: "A", ctrlKey: true, shiftKey: true }), windowsBrowser),
    ).toBeNull();
  });

  it("lists the shortcuts with Cmd/Ctrl+/ on any layout", () => {
    expect(shellShortcut(keyEvent({ key: "/", metaKey: true }), macBrowser)).toEqual({
      type: "shortcuts",
    });
    expect(
      shellShortcut(keyEvent({ key: "/", ctrlKey: true, shiftKey: true }), windowsApp),
    ).toEqual({ type: "shortcuts" });
    expect(shellShortcut(keyEvent({ key: "/", ctrlKey: true }), macBrowser)).toBeNull();
    expect(shellShortcut(keyEvent({ key: "/", metaKey: true, altKey: true }), macApp)).toBeNull();
  });

  it("starts a group chat with Cmd/Ctrl+Shift+N in the desktop app", () => {
    expect(shellShortcut(keyEvent({ key: "N", metaKey: true, shiftKey: true }), macApp)).toEqual({
      type: "new-group",
    });
    expect(
      shellShortcut(keyEvent({ key: "N", ctrlKey: true, shiftKey: true }), windowsApp),
    ).toEqual({ type: "new-group" });
    expect(
      shellShortcut(keyEvent({ key: "N", metaKey: true, shiftKey: true }), macBrowser),
    ).toBeNull();
  });

  it("leaves Find, Cmd+1–9 and history chords to the browser", () => {
    for (const [host, primary] of [
      [macBrowser, "metaKey"],
      [windowsBrowser, "ctrlKey"],
    ] as const) {
      expect(shellShortcut(keyEvent({ key: "f", [primary]: true }), host)).toBeNull();
      expect(shellShortcut(keyEvent({ key: "1", [primary]: true }), host)).toBeNull();
      expect(shellShortcut(keyEvent({ key: "[", [primary]: true }), host)).toBeNull();
    }
    expect(shellShortcut(keyEvent({ key: "ArrowLeft", altKey: true }), windowsBrowser)).toBeNull();
  });

  it("finds in the chat, searches bots and jumps to the first nine in the desktop app", () => {
    expect(shellShortcut(keyEvent({ key: "f", metaKey: true }), macApp)).toEqual({
      type: "find",
    });
    expect(shellShortcut(keyEvent({ key: "f", ctrlKey: true }), windowsApp)).toEqual({
      type: "find",
    });
    expect(shellShortcut(keyEvent({ key: "F", metaKey: true, shiftKey: true }), macApp)).toEqual({
      type: "search",
    });
    expect(
      shellShortcut(keyEvent({ key: "F", ctrlKey: true, shiftKey: true }), windowsApp),
    ).toEqual({ type: "search" });
    expect(shellShortcut(keyEvent({ key: "f", ctrlKey: true }), macApp)).toBeNull();
    expect(
      shellShortcut(keyEvent({ key: "F", metaKey: true, shiftKey: true }), macBrowser),
    ).toBeNull();
    expect(shellShortcut(keyEvent({ key: "1", metaKey: true }), macApp)).toEqual({
      type: "bot",
      index: 0,
    });
    expect(shellShortcut(keyEvent({ key: "9", ctrlKey: true }), windowsApp)).toEqual({
      type: "bot",
      index: 8,
    });
    expect(shellShortcut(keyEvent({ key: "0", metaKey: true }), macApp)).toBeNull();
    expect(shellShortcut(keyEvent({ key: "1", metaKey: true, shiftKey: true }), macApp)).toBeNull();
  });

  it("goes back and forward with each platform's own chord", () => {
    expect(shellShortcut(keyEvent({ key: "[", metaKey: true }), macApp)).toEqual({ type: "back" });
    expect(shellShortcut(keyEvent({ key: "]", metaKey: true }), macApp)).toEqual({
      type: "forward",
    });
    expect(shellShortcut(keyEvent({ key: "ArrowLeft", altKey: true }), windowsApp)).toEqual({
      type: "back",
    });
    expect(shellShortcut(keyEvent({ key: "ArrowRight", altKey: true }), windowsApp)).toEqual({
      type: "forward",
    });
    // Option+Arrow moves by word on macOS.
    expect(shellShortcut(keyEvent({ key: "ArrowLeft", altKey: true }), macApp)).toBeNull();
    expect(shellShortcut(keyEvent({ key: "[", ctrlKey: true }), windowsApp)).toBeNull();
  });

  it("switches bots with Ctrl-Tab, even while typing", () => {
    expect(
      shellShortcut(keyEvent({ key: "Tab", ctrlKey: true, target: textarea }), macApp),
    ).toEqual({ type: "next-bot" });
    expect(shellShortcut(keyEvent({ key: "Tab", ctrlKey: true, shiftKey: true }), macApp)).toEqual({
      type: "previous-bot",
    });
    expect(shellShortcut(keyEvent({ key: "Tab", metaKey: true }), macApp)).toBeNull();
    expect(shellShortcut(keyEvent({ key: "Tab", ctrlKey: true, repeat: true }), macApp)).toBeNull();
  });

  it.each([
    ["ArrowDown", "next-bot"],
    ["ArrowUp", "previous-bot"],
  ] as const)("switches bots with Cmd/Ctrl-Shift-%s outside text fields", (key, type) => {
    for (const modifier of ["metaKey", "ctrlKey"] as const) {
      const chord = { key, [modifier]: true, shiftKey: true };
      expect(shellShortcut(keyEvent(chord), macBrowser)).toEqual({ type });
      expect(shellShortcut(keyEvent({ ...chord, shiftKey: false }), macBrowser)).toBeNull();
      expect(shellShortcut(keyEvent({ ...chord, altKey: true }), macBrowser)).toBeNull();
      // There it selects to the end or the start of the text.
      expect(shellShortcut(keyEvent({ ...chord, target: textarea }), macBrowser)).toBeNull();
    }
    expect(shellShortcut(keyEvent({ key, shiftKey: true }), macBrowser)).toBeNull();
  });
});

describe("keydown without a key", () => {
  it("is neither a shortcut nor typing, as autofill sends it", () => {
    const event = keyEvent({ key: undefined as unknown as string, ctrlKey: true });
    expect(shellShortcut(event, macApp)).toBeNull();
    expect(startsTyping(event)).toBe(false);
  });
});

describe("startsTyping", () => {
  it("takes printable keys pressed outside text fields", () => {
    expect(startsTyping(keyEvent({ key: "h" }))).toBe(true);
    expect(startsTyping(keyEvent({ key: "H", shiftKey: true }))).toBe(true);
    expect(startsTyping(keyEvent({ key: "é" }))).toBe(true);
  });

  it("leaves chords, Space, named keys, composition and text fields alone", () => {
    expect(startsTyping(keyEvent({ key: "h", metaKey: true }))).toBe(false);
    expect(startsTyping(keyEvent({ key: "h", ctrlKey: true }))).toBe(false);
    expect(startsTyping(keyEvent({ key: "h", altKey: true }))).toBe(false);
    expect(startsTyping(keyEvent({ key: " " }))).toBe(false);
    expect(startsTyping(keyEvent({ key: "Enter" }))).toBe(false);
    expect(startsTyping(keyEvent({ key: "h", isComposing: true }))).toBe(false);
    expect(startsTyping(keyEvent({ key: "h", target: textarea }))).toBe(false);
  });
});

describe("cycleBotId", () => {
  const bots = [{ id: "a" }, { id: "b" }, { id: "c" }];

  it("wraps around at both ends", () => {
    expect(cycleBotId(bots, "a", 1)).toBe("b");
    expect(cycleBotId(bots, "c", 1)).toBe("a");
    expect(cycleBotId(bots, "a", -1)).toBe("c");
    expect(cycleBotId(bots, "b", -1)).toBe("a");
  });

  it("starts at an end when the active bot is not in the roster", () => {
    expect(cycleBotId(bots, undefined, 1)).toBe("a");
    expect(cycleBotId(bots, "missing", -1)).toBe("c");
    expect(cycleBotId([], undefined, 1)).toBeUndefined();
  });
});

describe("useShellShortcuts", () => {
  it("leaves the address-bar chord alone and consumes the web chord only when a quote applied", async () => {
    vi.spyOn(navigator, "platform", "get").mockReturnValue("Linux");
    const run = vi.fn(() => false);
    const unmount = await mount(run);
    const press = (shiftKey: boolean) => {
      const event = new KeyboardEvent("keydown", {
        key: shiftKey ? "L" : "l",
        ctrlKey: true,
        shiftKey,
        cancelable: true,
      });
      window.dispatchEvent(event);
      return event;
    };
    expect(press(false).defaultPrevented).toBe(false);
    expect(run).not.toHaveBeenCalled();
    expect(press(true).defaultPrevented).toBe(false);
    run.mockReturnValue(true);
    expect(press(true).defaultPrevented).toBe(true);
    expect(run).toHaveBeenLastCalledWith({ type: "quote-selection" });
    await unmount();
    vi.restoreAllMocks();
  });
  afterEach(() => {
    vi.unstubAllGlobals();
    delete window.rakazoDesktop;
  });

  async function mount(run: (shortcut: ShellShortcut) => boolean, onTyping = () => {}) {
    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
    const root = createRoot(document.createElement("div"));
    function Probe() {
      useShellShortcuts({ run, onTyping });
      return null;
    }
    await act(async () => root.render(createElement(Probe)));
    return () => act(async () => root.unmount());
  }

  it("stops a key only when its shortcut applied", async () => {
    const applies = vi.fn(() => true);
    const unmount = await mount(applies);
    const press = new KeyboardEvent("keydown", { key: "k", ctrlKey: true, cancelable: true });
    window.dispatchEvent(press);
    expect(applies).toHaveBeenCalledWith({ type: "command-menu" });
    expect(press.defaultPrevented).toBe(true);
    await unmount();

    const unmountIgnored = await mount(() => false);
    const ignored = new KeyboardEvent("keydown", { key: "k", ctrlKey: true, cancelable: true });
    window.dispatchEvent(ignored);
    expect(ignored.defaultPrevented).toBe(false);
    await unmountIgnored();
  });

  it.each(["isComposing", "keyCode"] as const)(
    "leaves %s composition keydowns to the input method",
    async (marker) => {
      const platform = vi.spyOn(navigator, "platform", "get").mockReturnValue("Win32");
      const run = vi.fn(() => true);
      const onTyping = vi.fn();
      const unmount = await mount(run, onTyping);
      const press = (key: string, composing: boolean, ctrlKey = false) => {
        const event = new KeyboardEvent("keydown", {
          key,
          ctrlKey,
          isComposing: composing && marker === "isComposing",
          cancelable: true,
        });
        if (composing && marker === "keyCode") {
          Object.defineProperty(event, "keyCode", { value: 229 });
        }
        window.dispatchEvent(event);
        return event.defaultPrevented;
      };
      try {
        expect(press("b", true, true)).toBe(false);
        expect(press("k", true, true)).toBe(false);
        expect(press("h", true)).toBe(false);
        expect(run).not.toHaveBeenCalled();
        expect(onTyping).not.toHaveBeenCalled();

        expect(press("b", false, true)).toBe(true);
        expect(press("k", false, true)).toBe(true);
        expect(press("h", false)).toBe(false);
        expect(run.mock.calls).toEqual([[{ type: "toggle-sidebar" }], [{ type: "command-menu" }]]);
        expect(onTyping).toHaveBeenCalledOnce();
      } finally {
        await unmount();
        platform.mockRestore();
      }
    },
  );

  it("hands printable keys to onTyping without stopping them", async () => {
    const run = vi.fn(() => true);
    const onTyping = vi.fn();
    const unmount = await mount(run, onTyping);
    const press = new KeyboardEvent("keydown", { key: "h", cancelable: true });
    window.dispatchEvent(press);
    expect(onTyping).toHaveBeenCalledTimes(1);
    expect(run).not.toHaveBeenCalled();
    expect(press.defaultPrevented).toBe(false);
    await unmount();
  });

  it("runs known desktop menu commands and ignores the rest", async () => {
    let send: ((command: string) => void) | undefined;
    const stop = vi.fn();
    window.rakazoDesktop = {
      platform: "linux",
      menu: {
        onCommand: (listener: (command: string) => void) => {
          send = listener;
          return stop;
        },
      },
    } as unknown as RakazoDesktop;
    const run = vi.fn(() => true);
    const unmount = await mount(run);
    send?.("search");
    send?.("format-disk");
    expect(run.mock.calls).toEqual([[{ type: "search" }]]);
    await unmount();
    expect(stop).toHaveBeenCalled();
  });
});

describe("findPanelAction", () => {
  it("closes a details panel that floats over the chat", () => {
    expect(findPanelAction(true, true, true)).toBe("close-panel");
  });

  it("keeps a panel that sits beside the chat", () => {
    expect(findPanelAction(false, true, true)).toBe("open");
    expect(findPanelAction(false, true, false)).toBe("open");
  });

  it("waits while a covering panel holds a form", () => {
    expect(findPanelAction(true, true, false)).toBe("refuse");
  });

  it("opens when no panel is open", () => {
    expect(findPanelAction(true, false, false)).toBe("open");
  });
});
