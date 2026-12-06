import { readFileSync } from "node:fs";
import path from "node:path";
import { interactiveScreenCommand } from "@rakazo/core/node/desktop-runtime";
import { deferred, flush } from "@rakazo/core/test-async";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  attachHostClipboardSync,
  attachParentClipboard,
  attachRemoteClipboardCopy,
  createPasteFlow,
  PASTE_REFUSED,
  REMOTE_CLIPBOARD_DESKTOP,
  REMOTE_COPY_MARK,
  REMOTE_PASTE_MARK,
  REMOTE_PASTE_NOW_MARK,
} from "../../computer/clipboard-bridge.js";
import { COMPUTER_IMAGE_CONTEXT_FILES } from "./computer-image-files.js";

const utf8Wire = (text: string) => String.fromCharCode(...new TextEncoder().encode(text));
const marked = (text: string) => `${REMOTE_PASTE_MARK}${utf8Wire(text)}`;

afterEach(() => {
  vi.useRealTimers();
});

describe("keys on the screen page", () => {
  const root = path.resolve(import.meta.dirname, "../../computer");
  const embed = readFileSync(path.join(root, "embed.html"), "utf8");
  const source = readFileSync(path.join(root, "clipboard-bridge.js"), "utf8");

  it("are never caught, held or replaced by the clipboard bridge", () => {
    for (const keyHandling of [
      '"keydown"',
      '"keyup"',
      '"keypress"',
      '"paste"',
      "sendKey",
      "stopPropagation",
      "preventDefault",
    ]) {
      expect(source).not.toContain(keyHandling);
    }
    for (const gone of [
      "attachHostClipboardPaste",
      "pasteHostText",
      "sendRemotePaste",
      "releaseModifierKeys",
      "PASTE_CHORD",
      "PASTE_WAIT_MS",
      "isPasteChord",
    ]) {
      expect(source).not.toContain(gone);
    }
  });

  it("reach noVNC as pressed on every path, a phone's included", () => {
    expect(embed).not.toMatch(/attachHostClipboardPaste|pasteHostText|sendRemotePaste/);
    const touch = embed.indexOf("if (isTouchBrowser() || window.__rakazoNativeKeys) {");
    const desktop = embed.indexOf("} else {", touch);
    expect(touch).toBeGreaterThan(-1);
    expect(desktop).toBeGreaterThan(touch);
    const phonePath = embed.slice(touch, desktop);
    expect(phonePath).toContain("createPasteFlow(rfb, { notice: pasteNotice });");
    expect(phonePath).toContain("attachHostClipboardSync(rfb);");
  });

  it("leave the app's clipboard heard on both paths, as a touchscreen laptop takes either", () => {
    const control = embed.indexOf("if (!rfb.viewOnly) {");
    const touch = embed.indexOf("if (isTouchBrowser() || window.__rakazoNativeKeys) {");
    const parent = embed.indexOf("attachParentClipboard(rfb, { notice: pasteNotice });");
    expect(parent).toBeGreaterThan(control);
    expect(parent).toBeLessThan(touch);
    expect(embed.split("attachParentClipboard(rfb").length).toBe(2);
  });

  it("ships the bridge next to embed.html in the computer image", () => {
    const dockerfile = readFileSync(path.join(root, "Dockerfile"), "utf8");
    const start = readFileSync(path.join(root, "start.sh"), "utf8");
    expect(dockerfile).toMatch(/clipboard-bridge\.js/);
    expect(embed).toMatch(/attachRemoteClipboardCopy/);
    // Text goes straight in: no dialog asks about its lines, and the dock has no Paste of its own.
    expect(embed).not.toMatch(/paste-choice|mobile-paste|data-dock="paste"/);
    expect(embed).toMatch(/clipboard-bridge\.js/);
    expect(start).toMatch(/clipboard-bridge\.js/);
    expect(COMPUTER_IMAGE_CONTEXT_FILES).toContain("clipboard-bridge.js");
  });
});

describe("the marks the computer reads", () => {
  const bytes = (mark: string) => `bytes([2]) + b"${mark.slice(1, -1)}" + bytes([3])`;

  it("are the ones the computer's clipboard watcher looks for", () => {
    expect(REMOTE_COPY_MARK).toBe("\u0002rakazo-copy\u0003");
    expect(REMOTE_PASTE_MARK).toBe("\u0002rakazo-paste\u0003");
    expect(REMOTE_PASTE_NOW_MARK).toBe("\u0002rakazo-paste-now\u0003");
    // The watcher's program goes to the computer inside the control command.
    const control = interactiveScreenCommand(true, "control");
    for (const mark of [REMOTE_COPY_MARK, REMOTE_PASTE_MARK, REMOTE_PASTE_NOW_MARK]) {
      expect(control).toContain(bytes(mark));
    }
    // Neither starts like another, so the watcher cannot read one as the other.
    expect(REMOTE_PASTE_NOW_MARK.startsWith(REMOTE_PASTE_MARK)).toBe(false);
  });

  it("are only sent where the computer names its desktop for them", () => {
    const control = interactiveScreenCommand(true, "control");
    expect(control).toContain(`-desktop ${REMOTE_CLIPBOARD_DESKTOP}`);
    expect(control).toContain("grep -qs REMOTE_PASTE_MARK /usr/share/novnc/clipboard-bridge.js");
  });
});

/** An RFB connection whose computer names its desktop as given, or not at all, as it connects. */
function markedRfb(desktop: string | null) {
  const listeners = new Map<string, Set<(event?: object) => void>>();
  const emit = (type: string, event?: object) => {
    for (const listener of listeners.get(type) ?? []) listener(event);
  };
  const rfb = {
    viewOnly: false,
    _rfbConnectionState: "connecting",
    clipboardPasteFrom: vi.fn(),
    sendKey: vi.fn(),
    addEventListener: (type: string, listener: (event?: object) => void) => {
      if (!listeners.has(type)) listeners.set(type, new Set());
      listeners.get(type)?.add(listener);
    },
    removeEventListener: (type: string, listener: (event?: object) => void) => {
      listeners.get(type)?.delete(listener);
    },
    /** A new connection: the computer names its desktop, then the connection is up. */
    connect(name: string | null = desktop): void {
      if (name !== null) emit("desktopname", { detail: { name } });
      rfb._rfbConnectionState = "connected";
      emit("connect");
    },
  };
  return rfb;
}

describe("paste flow", () => {
  const flowFixture = (desktop: string | null = REMOTE_CLIPBOARD_DESKTOP) => {
    vi.useFakeTimers();
    const rfb = markedRfb(desktop);
    const notice = { hidden: true, textContent: "" as string | null };
    const paste = createPasteFlow(rfb, { notice });
    rfb.connect();
    return { rfb, notice, paste };
  };
  const pastedNow = (text: string) => `${REMOTE_PASTE_NOW_MARK}${utf8Wire(text)}`;

  it.each([
    ["one line", "just one line"],
    ["several lines", "echo one\necho two\r\necho three\n"],
    ["only a line break", "\n"],
  ])("has the computer paste %s itself, line breaks intact", (_name, text) => {
    const { rfb, notice, paste } = flowFixture();
    expect(paste(text)).toBe(true);
    expect(rfb.clipboardPasteFrom).toHaveBeenCalledExactlyOnceWith(pastedNow(text));
    expect(notice.hidden).toBe(true);
  });

  it("sends no key, now or after any wait, so a stalled network cannot paste older text", () => {
    const { rfb, paste } = flowFixture();
    paste("one");
    paste("two");
    vi.runAllTimers();
    expect(rfb.sendKey).not.toHaveBeenCalled();
    expect(vi.getTimerCount()).toBe(0);
    expect(rfb.clipboardPasteFrom.mock.calls).toEqual([[pastedNow("one")], [pastedNow("two")]]);
  });

  it("removes what the text replaces right before it goes in", () => {
    const { rfb, paste } = flowFixture();
    const order: string[] = [];
    rfb.clipboardPasteFrom.mockImplementation(() => order.push("paste"));
    paste("the\nend", { before: () => order.push("backspaces") });
    expect(order).toEqual(["backspaces", "paste"]);
  });

  it.each([
    ["a closed connection", { _rfbConnectionState: "disconnected" }],
    ["a viewer", { viewOnly: true }],
  ])("sends nothing over %s", (_name, change) => {
    const { rfb, paste } = flowFixture();
    Object.assign(rfb, change);
    const before = vi.fn();
    expect(paste("one\ntwo", { before })).toBe(false);
    expect(before).not.toHaveBeenCalled();
    expect(rfb.clipboardPasteFrom).not.toHaveBeenCalled();
  });

  it.each([
    ["names its desktop otherwise", "x11vnc"],
    ["names no desktop", null],
  ])("leaves the text to the keyboard on a computer that %s", (_name, desktop) => {
    const { rfb, paste } = flowFixture(desktop);
    const before = vi.fn();
    expect(paste("one\ntwo", { before })).toBe(false);
    expect(before).not.toHaveBeenCalled();
    expect(rfb.clipboardPasteFrom).not.toHaveBeenCalled();
  });

  it("asks again on every connection whether the computer pastes marked text", () => {
    const { rfb, paste } = flowFixture();
    rfb.connect("x11vnc");
    expect(paste("one\ntwo")).toBe(false);
    rfb.connect(REMOTE_CLIPBOARD_DESKTOP);
    expect(paste("one\ntwo")).toBe(true);
  });

  it("refuses text too large for the clipboard, with a notice and nothing sent", () => {
    const { rfb, notice, paste } = flowFixture();
    const before = vi.fn();
    expect(paste("א".repeat(500_000), { before })).toBe(true);
    expect(notice.hidden).toBe(false);
    expect(notice.textContent).toBe(PASTE_REFUSED);
    expect(before).not.toHaveBeenCalled();
    expect(rfb.clipboardPasteFrom).not.toHaveBeenCalled();
  });

  it.each(["café ñ", "שלום", "中文", "😀", "שמעון, 😘", "שורה\nשתיים"])(
    "pastes %s as UTF-8 bytes",
    (text) => {
      const { rfb, notice, paste } = flowFixture();
      expect(paste(text)).toBe(true);
      expect(notice.hidden).toBe(true);
      expect(rfb.clipboardPasteFrom).toHaveBeenCalledWith(pastedNow(text));
    },
  );
});

describe("remote clipboard copy", () => {
  const rfbTarget = () => {
    const listeners = new Map<string, (event: object) => void>();
    const rfb = {
      addEventListener: (type: string, listener: (event: object) => void) => {
        listeners.set(type, listener);
      },
      removeEventListener: (type: string) => {
        listeners.delete(type);
      },
    };
    /** The computer names its desktop, as it does before it connects. */
    const nameDesktop = (name: string) => listeners.get("desktopname")?.({ detail: { name } });
    return { rfb, listeners, nameDesktop };
  };

  it("writes remote cut text to the host clipboard", () => {
    const { rfb, listeners } = rfbTarget();
    const writeText = vi.fn(async (_text: string) => {});
    const detach = attachRemoteClipboardCopy(rfb, { clipboard: { writeText } });
    listeners.get("clipboard")?.({ detail: { text: asCopied("otp-482991") } });
    expect(writeText).toHaveBeenCalledWith("otp-482991");
    detach();
    // The connection's desktop name stays known to everything else attached to it.
    expect([...listeners.keys()]).toEqual(["desktopname"]);
  });

  // The computer's watcher marks a real copy and sends its UTF-8 one character per byte.
  const asCopied = (text: string) => `${REMOTE_COPY_MARK}${utf8Wire(text)}`;

  it.each([
    "שמעון",
    "שמעון, 😘",
    "😀🎉",
    "中文テキスト",
    "café",
    "\ufeffשלום",
    "mixed English עברית 123\nsecond line",
  ])("copies %s to the host clipboard readable", (text) => {
    const { rfb, listeners } = rfbTarget();
    const writeText = vi.fn(async (_text: string) => {});
    attachRemoteClipboardCopy(rfb, { clipboard: { writeText } });
    listeners.get("clipboard")?.({ detail: { text: asCopied(text) } });
    expect(writeText).toHaveBeenCalledWith(text);
  });

  it.each(["old clipboard", "caf\u00e9", "", utf8Wire("שלום"), REMOTE_COPY_MARK])(
    "never writes %j, which a computer that marks its copies did not mark as one",
    (text) => {
      const { rfb, listeners, nameDesktop } = rfbTarget();
      const writeText = vi.fn(async (_text: string) => {});
      attachRemoteClipboardCopy(rfb, { clipboard: { writeText } });
      nameDesktop(REMOTE_CLIPBOARD_DESKTOP);
      listeners.get("clipboard")?.({ detail: { text } });
      expect(writeText).not.toHaveBeenCalled();
    },
  );

  it.each([
    ["names its desktop otherwise", "x11vnc"],
    ["names no desktop", null],
  ])("writes a plain copy from a computer that %s, as a stock one sends it", (_name, desktop) => {
    const { rfb, listeners, nameDesktop } = rfbTarget();
    const writeText = vi.fn(async (_text: string) => {});
    attachRemoteClipboardCopy(rfb, { clipboard: { writeText } });
    if (desktop !== null) nameDesktop(desktop);
    listeners.get("clipboard")?.({ detail: { text: "copied on a stock computer" } });
    listeners.get("clipboard")?.({ detail: { text: "" } });
    expect(writeText).toHaveBeenCalledExactlyOnceWith("copied on a stock computer");
  });

  it("asks again on every connection whether the computer marks its copies", () => {
    const { rfb, listeners, nameDesktop } = rfbTarget();
    const writeText = vi.fn(async (_text: string) => {});
    attachRemoteClipboardCopy(rfb, { clipboard: { writeText } });
    nameDesktop(REMOTE_CLIPBOARD_DESKTOP);
    listeners.get("clipboard")?.({ detail: { text: "old clipboard" } });
    nameDesktop("x11vnc");
    listeners.get("clipboard")?.({ detail: { text: "plain copy" } });
    expect(writeText).toHaveBeenCalledExactlyOnceWith("plain copy");
  });

  it("resumes clipboard writes when the same viewer leaves view-only mode", () => {
    const { rfb, listeners } = rfbTarget();
    const writeText = vi.fn(async (_text: string) => {});
    let viewOnly = true;
    attachRemoteClipboardCopy(rfb, { clipboard: { writeText }, accepts: () => !viewOnly });
    const event = { detail: { text: asCopied("sample") } };
    listeners.get("clipboard")?.(event);
    expect(writeText).not.toHaveBeenCalled();
    viewOnly = false;
    listeners.get("clipboard")?.(event);
    expect(writeText).toHaveBeenCalledWith("sample");
  });

  it("ignores events without text", () => {
    const { rfb, listeners } = rfbTarget();
    const writeText = vi.fn(async (_text: string) => {});
    attachRemoteClipboardCopy(rfb, { clipboard: { writeText } });
    listeners.get("clipboard")?.({});
    listeners.get("clipboard")?.({ detail: {} });
    expect(writeText).not.toHaveBeenCalled();
  });

  it("does not attach when the clipboard write API is missing", () => {
    const { rfb, listeners } = rfbTarget();
    const detach = attachRemoteClipboardCopy(rfb, { clipboard: {} });
    expect(listeners.size).toBe(0);
    expect(() => detach()).not.toThrow();
    expect(() =>
      attachRemoteClipboardCopy(null, { clipboard: { writeText: vi.fn() } }),
    ).not.toThrow();
  });

  it("swallows clipboard write denials", async () => {
    const { rfb, listeners } = rfbTarget();
    const writeText = vi.fn(async (_text: string) => {
      throw new Error("denied");
    });
    attachRemoteClipboardCopy(rfb, { clipboard: { writeText } });
    listeners.get("clipboard")?.({ detail: { text: asCopied("secret") } });
    // Let the rejection settle; it must not surface as unhandled.
    await vi.waitFor(() => expect(writeText).toHaveBeenCalledWith("secret"));
  });

  it("tells the app around the screen once the host clipboard holds the copy", async () => {
    const { rfb, listeners, nameDesktop } = rfbTarget();
    const parent = { postMessage: vi.fn() };
    const written = deferred<void>();
    const writeText = vi.fn(() => written.promise);
    attachRemoteClipboardCopy(rfb, { clipboard: { writeText }, windowTarget: { parent } });
    nameDesktop(REMOTE_CLIPBOARD_DESKTOP);
    listeners.get("clipboard")?.({ detail: { text: "not marked" } });
    listeners.get("clipboard")?.({ detail: { text: asCopied("שלום") } });
    expect(parent.postMessage).not.toHaveBeenCalled();
    written.resolve();
    await vi.waitFor(() =>
      expect(parent.postMessage).toHaveBeenCalledExactlyOnceWith(
        { rakazoClipboardCopied: true },
        "*",
      ),
    );
  });

  it("tells the app the computer's clipboard changed when the host clipboard refused the copy", async () => {
    const { rfb, listeners } = rfbTarget();
    const parent = { postMessage: vi.fn() };
    const writeText = vi.fn(async (_text: string) => {
      throw new Error("Document is not focused");
    });
    attachRemoteClipboardCopy(rfb, { clipboard: { writeText }, windowTarget: { parent } });
    listeners.get("clipboard")?.({ detail: { text: asCopied("secret") } });
    // The app still holds the text it last read, and must offer it again on its next read.
    await vi.waitFor(() =>
      expect(parent.postMessage).toHaveBeenCalledExactlyOnceWith(
        { rakazoClipboardChanged: true },
        "*",
      ),
    );
  });
});

describe("phone clipboard sync", () => {
  type Listener = (event?: object) => void;
  const target = () => {
    const listeners = new Map<string, Listener>();
    return {
      listeners,
      addEventListener: (type: string, listener: Listener) => listeners.set(type, listener),
      removeEventListener: (type: string) => listeners.delete(type),
    };
  };
  const settle = async () => {
    for (let turn = 0; turn < 8; turn += 1) await Promise.resolve();
  };

  function syncFixture(initial: string) {
    const page = { ...target(), visibilityState: "visible", hasFocus: vi.fn(() => true) };
    const win = { ...target(), focus: vi.fn() };
    const rfbEvents = target();
    const state = { text: initial };
    const readText = vi.fn(async () => state.text);
    const writeText = vi.fn(async (text: string) => {
      state.text = text;
    });
    const rfb = {
      ...rfbEvents,
      viewOnly: false,
      _rfbConnectionState: "connected",
      clipboardPasteFrom: vi.fn(),
    };
    const clipboard = { readText, writeText };
    attachRemoteClipboardCopy(rfb as never, { clipboard });
    const detach = attachHostClipboardSync(rfb, {
      clipboard,
      documentTarget: page,
      windowTarget: win,
    });
    const tap = async () => {
      page.listeners.get("pointerup")?.();
      await settle();
    };
    const leave = () => {
      page.visibilityState = "hidden";
      page.listeners.get("visibilitychange")?.();
    };
    const back = async () => {
      page.visibilityState = "visible";
      page.listeners.get("visibilitychange")?.();
      await settle();
    };
    const leaveAndReturn = async (text: string) => {
      leave();
      state.text = text;
      await back();
    };
    const copyOnComputer = async (text: string) => {
      rfbEvents.listeners.get("clipboard")?.({
        detail: { text: `${REMOTE_COPY_MARK}${utf8Wire(text)}` },
      });
      await settle();
    };
    return {
      back,
      copyOnComputer,
      detach,
      leave,
      leaveAndReturn,
      page,
      rfb,
      rfbEvents,
      readText,
      state,
      tap,
      win,
      writeText,
    };
  }

  it("uses the same mark as the computer's clipboard watcher", () => {
    expect(REMOTE_COPY_MARK).toBe("\u0002rakazo-copy\u0003");
  });

  it("never sends what was already on the phone when control started", async () => {
    const { rfb, tap } = syncFixture("an old password");
    await tap();
    expect(rfb.clipboardPasteFrom).not.toHaveBeenCalled();
  });

  it("records the phone clipboard as soon as the screen connects", async () => {
    const { leaveAndReturn, readText, rfb, rfbEvents } = syncFixture("old");
    rfbEvents.listeners.get("connect")?.();
    await settle();
    expect(readText).toHaveBeenCalledOnce();
    await leaveAndReturn("copied elsewhere");
    expect(rfb.clipboardPasteFrom).toHaveBeenCalledWith("copied elsewhere");
  });

  it("sends what the person copied while away when no read had worked yet", async () => {
    const { leaveAndReturn, readText, rfb, tap } = syncFixture("old");
    readText.mockRejectedValueOnce(new Error("not focused"));
    await tap();
    await leaveAndReturn("copied elsewhere");
    expect(rfb.clipboardPasteFrom).toHaveBeenCalledWith("copied elsewhere");
  });

  it("sends a change made in another app, without pasting", async () => {
    const { leaveAndReturn, rfb, tap } = syncFixture("old");
    await tap();
    await leaveAndReturn("שלום 😀");
    expect(rfb.clipboardPasteFrom).toHaveBeenCalledOnce();
    expect(rfb.clipboardPasteFrom).toHaveBeenCalledWith(utf8Wire("שלום 😀"));
  });

  it("marks the change for a computer that reads marks", async () => {
    const { leaveAndReturn, rfb, rfbEvents, tap } = syncFixture("old");
    rfbEvents.listeners.get("desktopname")?.({ detail: { name: REMOTE_CLIPBOARD_DESKTOP } });
    await tap();
    await leaveAndReturn("שלום");
    expect(rfb.clipboardPasteFrom).toHaveBeenCalledExactlyOnceWith(marked("שלום"));
  });

  it("does not send the same text again", async () => {
    const { leaveAndReturn, rfb, tap } = syncFixture("old");
    await tap();
    await leaveAndReturn("old");
    await leaveAndReturn("new");
    await leaveAndReturn("new");
    expect(rfb.clipboardPasteFrom).toHaveBeenCalledOnce();
  });

  it("does not send a computer copy back to the computer", async () => {
    const { copyOnComputer, leaveAndReturn, rfb, state, tap } = syncFixture("old");
    await tap();
    await copyOnComputer("from the computer");
    await leaveAndReturn(state.text);
    expect(rfb.clipboardPasteFrom).not.toHaveBeenCalled();
  });

  it("does not read again on every tap", async () => {
    const { readText, tap } = syncFixture("old");
    await tap();
    await tap();
    await tap();
    expect(readText).toHaveBeenCalledOnce();
  });

  it("asks for focus first, because a frame cannot read without it", async () => {
    const { page, tap, win } = syncFixture("old");
    page.hasFocus.mockReturnValue(false);
    await tap();
    expect(win.focus).toHaveBeenCalled();
  });

  it("stops asking after a refused tap until the person returns", async () => {
    const { readText, tap } = syncFixture("old");
    readText.mockRejectedValue(new Error("denied"));
    await tap();
    await tap();
    expect(readText).toHaveBeenCalledOnce();
  });

  it("tries again on the next tap in a browser that reads only during one", async () => {
    const { back, leave, readText, rfb, state, tap } = syncFixture("old");
    await tap();
    leave();
    state.text = "copied elsewhere";
    readText.mockRejectedValueOnce(new Error("needs a tap"));
    await back();
    expect(rfb.clipboardPasteFrom).not.toHaveBeenCalled();
    await tap();
    expect(rfb.clipboardPasteFrom).toHaveBeenCalledWith("copied elsewhere");
  });

  it("does not trust a read that was still out when the person left", async () => {
    const { back, leave, readText, rfb, state, tap } = syncFixture("old");
    await tap();
    leave();
    await back();
    const stale = deferred<string>();
    readText.mockImplementationOnce(() => stale.promise);
    leave();
    await back();
    leave();
    state.text = "new";
    stale.resolve("old");
    await settle();
    await back();
    expect(rfb.clipboardPasteFrom).toHaveBeenCalledWith("new");
  });

  it("delivers a computer copy that arrived while the phone was away", async () => {
    const { back, copyOnComputer, leave, state, tap, writeText } = syncFixture("old");
    await tap();
    leave();
    writeText.mockRejectedValueOnce(new Error("not focused"));
    await copyOnComputer("copied just before leaving");
    expect(state.text).toBe("old");
    await back();
    expect(state.text).toBe("copied just before leaving");
  });

  it("keeps what the phone copied since, over a waiting computer copy", async () => {
    const { back, copyOnComputer, leave, rfb, state, tap, writeText } = syncFixture("old");
    await tap();
    leave();
    writeText.mockRejectedValueOnce(new Error("not focused"));
    await copyOnComputer("from the computer");
    state.text = "newer on the phone";
    await back();
    expect(state.text).toBe("newer on the phone");
    expect(rfb.clipboardPasteFrom).toHaveBeenCalledWith("newer on the phone");
  });

  it("puts the phone clipboard back on the computer after a keyboard's text replaced it", async () => {
    const { leaveAndReturn, rfb, rfbEvents, tap } = syncFixture("old");
    rfbEvents.listeners.get("desktopname")?.({ detail: { name: REMOTE_CLIPBOARD_DESKTOP } });
    const paste = createPasteFlow(rfb);
    await tap();
    await leaveAndReturn("copied on the phone");
    // Dictated lines become the computer's clipboard on their way in.
    paste("dictated\nlines");
    await leaveAndReturn("copied on the phone");
    expect(rfb.clipboardPasteFrom.mock.calls).toEqual([
      [marked("copied on the phone")],
      [`${REMOTE_PASTE_NOW_MARK}${utf8Wire("dictated\nlines")}`],
      [marked("copied on the phone")],
    ]);
    await leaveAndReturn("copied on the phone");
    expect(rfb.clipboardPasteFrom).toHaveBeenCalledTimes(3);
  });

  it("still never sends what was on the phone when control started, after a keyboard's text", async () => {
    const { leaveAndReturn, rfb, rfbEvents, tap } = syncFixture("an old password");
    rfbEvents.listeners.get("desktopname")?.({ detail: { name: REMOTE_CLIPBOARD_DESKTOP } });
    const paste = createPasteFlow(rfb);
    await tap();
    paste("dictated\nlines");
    await leaveAndReturn("an old password");
    expect(rfb.clipboardPasteFrom).toHaveBeenCalledExactlyOnceWith(
      `${REMOTE_PASTE_NOW_MARK}${utf8Wire("dictated\nlines")}`,
    );
  });

  it("keeps a computer copy made after a keyboard's text over the phone clipboard", async () => {
    const { copyOnComputer, leaveAndReturn, rfb, rfbEvents, state, tap, writeText } =
      syncFixture("old");
    rfbEvents.listeners.get("desktopname")?.({ detail: { name: REMOTE_CLIPBOARD_DESKTOP } });
    const paste = createPasteFlow(rfb);
    await tap();
    await leaveAndReturn("copied on the phone");
    paste("dictated\nlines");
    writeText.mockRejectedValueOnce(new Error("not focused"));
    await copyOnComputer("copied on the computer");
    await leaveAndReturn("copied on the phone");
    expect(state.text).toBe("copied on the computer");
    expect(rfb.clipboardPasteFrom).toHaveBeenCalledTimes(2);
  });

  it("does not send a clipboard too large for the VNC server", async () => {
    const { leaveAndReturn, rfb, tap } = syncFixture("old");
    await tap();
    await leaveAndReturn("א".repeat(500_000));
    expect(rfb.clipboardPasteFrom).not.toHaveBeenCalled();
  });

  it("does nothing for someone only watching", () => {
    const readText = vi.fn(async () => "x");
    const page = { ...target(), visibilityState: "visible" };
    attachHostClipboardSync(
      { viewOnly: true, clipboardPasteFrom: vi.fn() },
      { clipboard: { readText }, documentTarget: page, windowTarget: target() },
    );
    expect(page.listeners.size).toBe(0);
  });

  it("stops listening when detached", () => {
    const { detach, page, rfbEvents, win } = syncFixture("old");
    const before = rfbEvents.listeners.size;
    detach();
    expect(page.listeners.size).toBe(0);
    expect(win.listeners.size).toBe(0);
    expect(rfbEvents.listeners.size).toBe(before - 1);
  });
});

describe("desktop clipboard from the app", () => {
  type Listener = (event?: object) => void;
  const events = () => {
    const listeners = new Map<string, Set<Listener>>();
    return {
      listeners,
      emit: (type: string, event?: object) => {
        for (const listener of listeners.get(type) ?? []) listener(event);
      },
      addEventListener: (type: string, listener: Listener) => {
        if (!listeners.has(type)) listeners.set(type, new Set());
        listeners.get(type)?.add(listener);
      },
      removeEventListener: (type: string, listener: Listener) => {
        listeners.get(type)?.delete(listener);
      },
    };
  };

  function parentFixture({ connected = true } = {}) {
    const rfbEvents = events();
    const rfb = {
      ...rfbEvents,
      viewOnly: false,
      _rfbConnectionState: connected ? "connected" : "connecting",
      clipboardPasteFrom: vi.fn(),
      sendKey: vi.fn(),
    };
    const parent = { postMessage: vi.fn() };
    const frameWindow = { ...events(), parent };
    const notice = { hidden: true, textContent: "" as string | null };
    // The PC clipboard takes a write only while this frame's document has focus.
    const pc = { focused: true, text: "" };
    const writeText = vi.fn(async (text: string) => {
      if (!pc.focused) throw new Error("Document is not focused");
      pc.text = text;
    });
    attachRemoteClipboardCopy(rfb as never, {
      clipboard: { writeText },
      windowTarget: frameWindow,
    });
    const detach = attachParentClipboard(rfb, {
      clipboard: { writeText },
      windowTarget: frameWindow,
      notice,
    });
    const fromApp = (data: unknown, source: unknown = parent) =>
      frameWindow.emit("message", { data, source });
    const copyOnComputer = (text: string) =>
      rfbEvents.emit("clipboard", { detail: { text: `${REMOTE_COPY_MARK}${utf8Wire(text)}` } });
    const connect = (desktop?: string) => {
      if (desktop !== undefined) rfbEvents.emit("desktopname", { detail: { name: desktop } });
      rfb._rfbConnectionState = "connected";
      rfbEvents.emit("connect");
    };
    return {
      connect,
      copyOnComputer,
      detach,
      frameWindow,
      fromApp,
      notice,
      parent,
      pc,
      rfb,
      writeText,
    };
  }

  it("gives the computer the app's text as UTF-8, and presses nothing", () => {
    const { fromApp, rfb } = parentFixture();
    fromApp({ rakazoClipboard: "שלום 😀" });
    expect(rfb.clipboardPasteFrom).toHaveBeenCalledExactlyOnceWith(utf8Wire("שלום 😀"));
    expect(rfb.sendKey).not.toHaveBeenCalled();
  });

  it("marks the app's text only for a computer that reads marks", () => {
    const { connect, fromApp, rfb } = parentFixture({ connected: false });
    connect(REMOTE_CLIPBOARD_DESKTOP);
    // Text the length of a computer copy in Hebrew is still the PC's, since it is marked.
    fromApp({ rakazoClipboard: "test" });
    connect("x11vnc");
    fromApp({ rakazoClipboard: "שלום" });
    expect(rfb.clipboardPasteFrom.mock.calls).toEqual([[marked("test")], [utf8Wire("שלום")]]);
    expect(rfb.sendKey).not.toHaveBeenCalled();
  });

  it("tells the app once a computer copy is on the PC clipboard", async () => {
    const { copyOnComputer, parent } = parentFixture();
    copyOnComputer("שלום");
    await vi.waitFor(() =>
      expect(parent.postMessage).toHaveBeenCalledWith({ rakazoClipboardCopied: true }, "*"),
    );
  });

  it("listens for the app and its own focus only, never for a key", () => {
    const { frameWindow } = parentFixture();
    expect([...frameWindow.listeners.keys()].sort()).toEqual(["focus", "message"]);
  });

  it("hears only its parent page", () => {
    const { fromApp, rfb } = parentFixture();
    fromApp({ rakazoClipboard: "from elsewhere" }, {});
    fromApp({ rakazoClipboard: "from nowhere" }, null);
    expect(rfb.clipboardPasteFrom).not.toHaveBeenCalled();
  });

  it.each([[{ rakazoClipboard: "" }], [{ rakazoClipboard: 42 }], [{ other: "x" }], [null], ["x"]])(
    "ignores %j",
    (data) => {
      const { fromApp, rfb } = parentFixture();
      fromApp(data);
      expect(rfb.clipboardPasteFrom).not.toHaveBeenCalled();
    },
  );

  it("sends text the computer already holds only once", () => {
    const { fromApp, rfb } = parentFixture();
    fromApp({ rakazoClipboard: "one" });
    fromApp({ rakazoClipboard: "one" });
    fromApp({ rakazoClipboard: "two" });
    fromApp({ rakazoClipboard: "one" });
    expect(rfb.clipboardPasteFrom.mock.calls).toEqual([["one"], ["two"], ["one"]]);
  });

  it("does not send the computer's own copy back to it", () => {
    const { copyOnComputer, fromApp, rfb } = parentFixture();
    copyOnComputer("copied on the computer");
    fromApp({ rakazoClipboard: "copied on the computer" });
    expect(rfb.clipboardPasteFrom).not.toHaveBeenCalled();
    fromApp({ rakazoClipboard: "copied on the PC" });
    expect(rfb.clipboardPasteFrom).toHaveBeenCalledWith("copied on the PC");
  });

  it("forgets what the computer held when a new connection starts", () => {
    const { connect, fromApp, rfb } = parentFixture();
    fromApp({ rakazoClipboard: "one" });
    connect();
    fromApp({ rakazoClipboard: "one" });
    expect(rfb.clipboardPasteFrom).toHaveBeenCalledTimes(2);
  });

  it("sends text offered before the screen connected once it does", () => {
    const { connect, fromApp, rfb } = parentFixture({ connected: false });
    fromApp({ rakazoClipboard: "early" });
    expect(rfb.clipboardPasteFrom).not.toHaveBeenCalled();
    connect();
    expect(rfb.clipboardPasteFrom).toHaveBeenCalledExactlyOnceWith("early");
  });

  it("drops an early offer once the computer copied something newer", () => {
    const { connect, copyOnComputer, fromApp, rfb } = parentFixture({ connected: false });
    fromApp({ rakazoClipboard: "early" });
    copyOnComputer("newer on the computer");
    connect();
    expect(rfb.clipboardPasteFrom).not.toHaveBeenCalled();
  });

  it("drops an early offer once a computer that marks nothing copied something newer", () => {
    const { connect, fromApp, rfb } = parentFixture({ connected: false });
    fromApp({ rakazoClipboard: "early" });
    rfb.emit("desktopname", { detail: { name: "x11vnc" } });
    rfb.emit("clipboard", { detail: { text: "newer on the computer" } });
    connect();
    expect(rfb.clipboardPasteFrom).not.toHaveBeenCalled();
  });

  it("does not send a plain copy from a computer that marks nothing back to it", () => {
    const { connect, fromApp, rfb } = parentFixture({ connected: false });
    connect("x11vnc");
    rfb.emit("clipboard", { detail: { text: "copied on the computer" } });
    fromApp({ rakazoClipboard: "copied on the computer" });
    expect(rfb.clipboardPasteFrom).not.toHaveBeenCalled();
  });

  it("refuses text too large for the VNC server, saying so once", () => {
    const { fromApp, notice, rfb } = parentFixture();
    const large = "א".repeat(500_000);
    fromApp({ rakazoClipboard: large });
    expect(notice.hidden).toBe(false);
    expect(notice.textContent).toBe(PASTE_REFUSED);
    notice.hidden = true;
    fromApp({ rakazoClipboard: large });
    expect(notice.hidden).toBe(true);
    expect(rfb.clipboardPasteFrom).not.toHaveBeenCalled();
  });

  it("asks the app to read its clipboard when this screen gets focus", () => {
    const { frameWindow, parent } = parentFixture();
    frameWindow.emit("focus");
    expect(parent.postMessage).toHaveBeenCalledExactlyOnceWith({ rakazoClipboardCheck: true }, "*");
  });

  it("keeps a computer copy the PC refused over the PC's older text, and hands it over on focus", async () => {
    const { copyOnComputer, frameWindow, fromApp, parent, pc, rfb, writeText } = parentFixture();
    fromApp({ rakazoClipboard: "X" });
    pc.text = "X";
    // The person is in the app's chat column when the agent copies on the computer.
    pc.focused = false;
    copyOnComputer("Y");
    await flush();
    expect(parent.postMessage).toHaveBeenLastCalledWith({ rakazoClipboardChanged: true }, "*");
    // The app offers its unchanged clipboard again, as on any return or a read still out.
    fromApp({ rakazoClipboard: "X" });
    await flush();
    expect(rfb.clipboardPasteFrom.mock.calls).toEqual([["X"]]);
    // The person clicks back onto the screen.
    pc.focused = true;
    parent.postMessage.mockClear();
    frameWindow.emit("focus");
    expect(parent.postMessage.mock.calls).toEqual([
      [{ rakazoClipboardChanged: true }, "*"],
      [{ rakazoClipboardCheck: true }, "*"],
    ]);
    fromApp({ rakazoClipboard: "X" });
    await flush();
    expect(pc.text).toBe("Y");
    expect(writeText).toHaveBeenLastCalledWith("Y");
    expect(parent.postMessage).toHaveBeenLastCalledWith({ rakazoClipboardCopied: true }, "*");
    // The app reads its clipboard again after the copy, and the computer already holds it.
    fromApp({ rakazoClipboard: "Y" });
    expect(rfb.clipboardPasteFrom.mock.calls).toEqual([["X"]]);
    // Copying X again on the PC goes over.
    fromApp({ rakazoClipboard: "X" });
    expect(rfb.clipboardPasteFrom.mock.calls).toEqual([["X"], ["X"]]);
  });

  it("sends what the PC copied since over a computer copy it refused", async () => {
    const { copyOnComputer, frameWindow, fromApp, parent, pc, rfb, writeText } = parentFixture();
    fromApp({ rakazoClipboard: "X" });
    pc.focused = false;
    copyOnComputer("Y");
    await flush();
    // The person copies Z in another window and comes back.
    fromApp({ rakazoClipboard: "Z" });
    expect(rfb.clipboardPasteFrom.mock.calls).toEqual([["X"], ["Z"]]);
    pc.focused = true;
    parent.postMessage.mockClear();
    frameWindow.emit("focus");
    expect(parent.postMessage).toHaveBeenCalledExactlyOnceWith({ rakazoClipboardCheck: true }, "*");
    fromApp({ rakazoClipboard: "Z" });
    await flush();
    expect(writeText).toHaveBeenCalledExactlyOnceWith("Y");
    expect(rfb.clipboardPasteFrom.mock.calls).toEqual([["X"], ["Z"]]);
  });

  it.each([
    ["holds no text", { rakazoClipboardEmpty: true }],
    ["could not be read", { rakazoClipboardUnread: true }],
  ])("hands a refused computer copy over on focus when the PC clipboard %s", async (_, answer) => {
    const { copyOnComputer, frameWindow, fromApp, parent, pc, rfb, writeText } = parentFixture();
    pc.focused = false;
    copyOnComputer("Y");
    await flush();
    pc.focused = true;
    parent.postMessage.mockClear();
    frameWindow.emit("focus");
    fromApp(answer);
    await flush();
    expect(pc.text).toBe("Y");
    expect(writeText).toHaveBeenLastCalledWith("Y");
    // Told once, and never asked to read again for it.
    expect(parent.postMessage.mock.calls).toEqual([
      [{ rakazoClipboardChanged: true }, "*"],
      [{ rakazoClipboardCheck: true }, "*"],
      [{ rakazoClipboardCopied: true }, "*"],
    ]);
    expect(rfb.clipboardPasteFrom).not.toHaveBeenCalled();
    // Handed over, the copy is what the PC holds, and the app's next read of it stays.
    fromApp({ rakazoClipboard: "Y" });
    expect(rfb.clipboardPasteFrom).not.toHaveBeenCalled();
  });

  it("keeps a refused copy while the screen still lacks focus, and hands it over later", async () => {
    const { copyOnComputer, frameWindow, fromApp, pc, writeText } = parentFixture();
    pc.focused = false;
    copyOnComputer("Y");
    await flush();
    fromApp({ rakazoClipboardEmpty: true });
    await flush();
    expect(pc.text).toBe("");
    pc.focused = true;
    frameWindow.emit("focus");
    fromApp({ rakazoClipboardEmpty: true });
    await flush();
    expect(pc.text).toBe("Y");
    expect(writeText.mock.calls).toEqual([["Y"], ["Y"], ["Y"]]);
  });

  it("sends what the PC copied since over a refused copy even when a later read is refused", async () => {
    const { copyOnComputer, frameWindow, fromApp, pc, rfb, writeText } = parentFixture();
    fromApp({ rakazoClipboard: "X" });
    pc.text = "X";
    pc.focused = false;
    copyOnComputer("Y");
    await flush();
    fromApp({ rakazoClipboard: "Z" });
    pc.text = "Z";
    pc.focused = true;
    frameWindow.emit("focus");
    fromApp({ rakazoClipboardUnread: true });
    fromApp({ rakazoClipboardEmpty: true });
    await flush();
    expect(writeText).toHaveBeenCalledExactlyOnceWith("Y");
    expect(pc.text).toBe("Z");
    expect(rfb.clipboardPasteFrom.mock.calls).toEqual([["X"], ["Z"]]);
  });

  it("writes nothing when the app finds no text and no refused copy waits", async () => {
    const { copyOnComputer, frameWindow, fromApp, parent, rfb, writeText } = parentFixture();
    copyOnComputer("Y");
    await flush();
    frameWindow.emit("focus");
    parent.postMessage.mockClear();
    fromApp({ rakazoClipboardEmpty: true });
    fromApp({ rakazoClipboardUnread: true });
    await flush();
    expect(writeText).toHaveBeenCalledExactlyOnceWith("Y");
    expect(parent.postMessage).not.toHaveBeenCalled();
    expect(rfb.clipboardPasteFrom).not.toHaveBeenCalled();
  });

  it("hears that the PC clipboard holds no text only from its parent page", async () => {
    const { copyOnComputer, frameWindow, fromApp, pc } = parentFixture();
    pc.focused = false;
    copyOnComputer("Y");
    await flush();
    pc.focused = true;
    frameWindow.emit("focus");
    fromApp({ rakazoClipboardEmpty: true }, {});
    fromApp({ rakazoClipboardUnread: true }, null);
    await flush();
    expect(pc.text).toBe("");
  });

  it("does nothing for someone only watching, or outside a frame", () => {
    const watcher = { ...events(), parent: { postMessage: vi.fn() } };
    attachParentClipboard(
      { viewOnly: true, clipboardPasteFrom: vi.fn() },
      { windowTarget: watcher },
    );
    expect(watcher.listeners.size).toBe(0);
    const top = { ...events(), parent: undefined as unknown };
    top.parent = top;
    attachParentClipboard({ viewOnly: false, clipboardPasteFrom: vi.fn() }, { windowTarget: top });
    expect(top.listeners.size).toBe(0);
  });

  it("stops listening when detached", () => {
    const { detach, frameWindow, fromApp, rfb } = parentFixture();
    detach();
    fromApp({ rakazoClipboard: "late" });
    frameWindow.emit("focus");
    expect(rfb.clipboardPasteFrom).not.toHaveBeenCalled();
    for (const listeners of frameWindow.listeners.values()) expect(listeners.size).toBe(0);
  });
});

describe("clipboard writes that finish out of order", () => {
  type Listener = (event?: object) => void;
  const events = () => {
    const listeners = new Map<string, Set<Listener>>();
    return {
      listeners,
      emit: (type: string, event?: object) => {
        for (const listener of listeners.get(type) ?? []) listener(event);
      },
      addEventListener: (type: string, listener: Listener) => {
        if (!listeners.has(type)) listeners.set(type, new Set());
        listeners.get(type)?.add(listener);
      },
      removeEventListener: (type: string, listener: Listener) => {
        listeners.get(type)?.delete(listener);
      },
    };
  };

  /**
   * Every write to the host clipboard waits until the test ends it, in any order. The clipboard
   * holds the text of the newest write that went through, as a browser writes them in turn.
   */
  function raceFixture(initial = "") {
    const rfbEvents = events();
    const rfb = {
      ...rfbEvents,
      viewOnly: false,
      _rfbConnectionState: "connected",
      clipboardPasteFrom: vi.fn(),
    };
    const parent = { postMessage: vi.fn() };
    const frameWindow = { ...events(), parent, focus: vi.fn() };
    const page = { ...events(), visibilityState: "visible", hasFocus: () => true };
    const host = { text: initial, newest: -1 };
    const writes: { text: string; done: ReturnType<typeof deferred<void>> }[] = [];
    const writeText = vi.fn((text: string) => {
      const done = deferred<void>();
      writes.push({ text, done });
      return done.promise;
    });
    const readText = vi.fn(async () => host.text);
    const clipboard = { readText, writeText };
    const finish = async (index: number) => {
      const write = writes[index];
      if (!write) throw new Error(`no write ${index}`);
      if (index > host.newest) {
        host.newest = index;
        host.text = write.text;
      }
      write.done.resolve();
      await flush();
    };
    const refuse = async (index: number) => {
      writes[index]?.done.reject(new Error("Document is not focused"));
      await flush();
    };
    const copyOnComputer = (text: string) =>
      rfbEvents.emit("clipboard", { detail: { text: `${REMOTE_COPY_MARK}${utf8Wire(text)}` } });
    const fromApp = async (data: unknown) => {
      frameWindow.emit("message", { data, source: parent });
      await flush();
    };
    const leaveAndReturn = async () => {
      page.visibilityState = "hidden";
      page.emit("visibilitychange");
      page.visibilityState = "visible";
      page.emit("visibilitychange");
      await flush();
    };
    const tap = async () => {
      page.emit("pointerup");
      await flush();
    };
    attachRemoteClipboardCopy(rfb as never, { clipboard, windowTarget: frameWindow });
    return {
      copyOnComputer,
      finish,
      fromApp,
      host,
      leaveAndReturn,
      messages: () => parent.postMessage.mock.calls.map(([message]) => message),
      onDesktop: () => attachParentClipboard(rfb, { clipboard, windowTarget: frameWindow }),
      onPhone: () =>
        attachHostClipboardSync(rfb, {
          clipboard,
          documentTarget: page,
          windowTarget: frameWindow,
        }),
      refuse,
      rfb,
      tap,
      writeText,
    };
  }

  it("does not hand the PC an older copy it refused after it took a newer one", async () => {
    const { copyOnComputer, finish, fromApp, host, messages, onDesktop, refuse, rfb, writeText } =
      raceFixture();
    onDesktop();
    copyOnComputer("first");
    copyOnComputer("second");
    await finish(1);
    await refuse(0);
    expect(messages()).toEqual([{ rakazoClipboardCopied: true }]);
    // The app reads the PC clipboard again and offers what it found.
    await fromApp({ rakazoClipboard: "second" });
    expect(writeText).toHaveBeenCalledTimes(2);
    expect(host.text).toBe("second");
    expect(rfb.clipboardPasteFrom).not.toHaveBeenCalled();
  });

  it("tells the app once when an older copy goes through after a newer one", async () => {
    const { copyOnComputer, finish, fromApp, host, messages, onDesktop, rfb, writeText } =
      raceFixture();
    onDesktop();
    copyOnComputer("first");
    copyOnComputer("second");
    await finish(1);
    await finish(0);
    // Every message makes the app read and offer again, so one more would only echo.
    expect(messages()).toEqual([{ rakazoClipboardCopied: true }]);
    await fromApp({ rakazoClipboard: host.text });
    expect(writeText).toHaveBeenCalledTimes(2);
    expect(rfb.clipboardPasteFrom).not.toHaveBeenCalled();
  });

  it("keeps a newer refused copy waiting when an older one goes through after it", async () => {
    const { copyOnComputer, finish, fromApp, host, messages, onDesktop, refuse, rfb, writeText } =
      raceFixture();
    onDesktop();
    copyOnComputer("first");
    copyOnComputer("second");
    await refuse(1);
    await finish(0);
    expect(messages()).toEqual([{ rakazoClipboardChanged: true }, { rakazoClipboardCopied: true }]);
    // The PC holds the older copy, so nothing newer was copied there and the newer copy goes over.
    await fromApp({ rakazoClipboard: "first" });
    expect(writeText).toHaveBeenLastCalledWith("second");
    await finish(2);
    expect(host.text).toBe("second");
    // The older copy is never sent back to the computer that holds the newer one.
    expect(rfb.clipboardPasteFrom).not.toHaveBeenCalled();
  });

  it("does not put an older copy on the phone after it took a newer one", async () => {
    const { copyOnComputer, finish, host, leaveAndReturn, onPhone, refuse, rfb, writeText } =
      raceFixture("on the phone");
    onPhone();
    copyOnComputer("first");
    copyOnComputer("second");
    await finish(1);
    await refuse(0);
    await leaveAndReturn();
    expect(writeText).toHaveBeenCalledTimes(2);
    expect(host.text).toBe("second");
    expect(rfb.clipboardPasteFrom).not.toHaveBeenCalled();
  });

  it("sends nothing back to the computer when a waiting copy's write ends after a newer copy's", async () => {
    const { copyOnComputer, finish, host, leaveAndReturn, onPhone, refuse, rfb, tap, writeText } =
      raceFixture("on the phone");
    onPhone();
    await tap();
    copyOnComputer("made while away");
    await refuse(0);
    // Back on the page, the waiting copy is written to the phone.
    await leaveAndReturn();
    expect(writeText).toHaveBeenLastCalledWith("made while away");
    copyOnComputer("made since");
    await finish(2);
    await finish(1);
    expect(host.text).toBe("made since");
    await leaveAndReturn();
    expect(rfb.clipboardPasteFrom).not.toHaveBeenCalled();
    expect(writeText).toHaveBeenCalledTimes(3);
  });

  it("hands the PC the newer copy when both were refused, the newer one first", async () => {
    const { copyOnComputer, fromApp, messages, onDesktop, refuse, writeText } =
      raceFixture("on the pc");
    onDesktop();
    await fromApp({ rakazoClipboard: "on the pc" });
    copyOnComputer("first");
    copyOnComputer("second");
    await refuse(1);
    await refuse(0);
    expect(messages()).toEqual([{ rakazoClipboardChanged: true }]);
    // The PC copied nothing since, so the refused copy goes there.
    await fromApp({ rakazoClipboard: "on the pc" });
    expect(writeText).toHaveBeenLastCalledWith("second");
    expect(writeText).toHaveBeenCalledTimes(3);
  });

  it("puts the newer copy on the phone when both were refused, the newer one first", async () => {
    const { copyOnComputer, host, finish, leaveAndReturn, onPhone, refuse, tap, writeText } =
      raceFixture("on the phone");
    onPhone();
    await tap();
    copyOnComputer("first");
    copyOnComputer("second");
    await refuse(1);
    await refuse(0);
    await leaveAndReturn();
    expect(writeText).toHaveBeenLastCalledWith("second");
    await finish(2);
    expect(host.text).toBe("second");
  });

  it("does not hand the PC an older copy refused before a newer one went through", async () => {
    const { copyOnComputer, finish, fromApp, host, messages, onDesktop, refuse, rfb, writeText } =
      raceFixture("on the pc");
    onDesktop();
    await fromApp({ rakazoClipboard: "on the pc" });
    copyOnComputer("first");
    copyOnComputer("second");
    await refuse(0);
    await finish(1);
    expect(messages()).toEqual([{ rakazoClipboardCopied: true }]);
    await fromApp({ rakazoClipboard: "second" });
    expect(writeText).toHaveBeenCalledTimes(2);
    expect(host.text).toBe("second");
    expect(rfb.clipboardPasteFrom).toHaveBeenCalledTimes(1);
  });

  it("records nothing from a hand-over that ends after a newer copy went through", async () => {
    const { copyOnComputer, finish, fromApp, host, messages, onDesktop, refuse, rfb, writeText } =
      raceFixture("on the pc");
    onDesktop();
    await fromApp({ rakazoClipboard: "on the pc" });
    copyOnComputer("first");
    await refuse(0);
    // The PC copied nothing since, so the refused copy is handed over, and its write is slow.
    await fromApp({ rakazoClipboard: "on the pc" });
    expect(writeText).toHaveBeenLastCalledWith("first");
    copyOnComputer("second");
    await finish(2);
    await finish(1);
    expect(host.text).toBe("second");
    expect(messages()).toEqual([{ rakazoClipboardChanged: true }, { rakazoClipboardCopied: true }]);
    await fromApp({ rakazoClipboard: "second" });
    expect(writeText).toHaveBeenCalledTimes(3);
    expect(rfb.clipboardPasteFrom).toHaveBeenCalledTimes(1);
  });

  it("hands over a newer copy refused while an older hand-over went through", async () => {
    const { copyOnComputer, finish, fromApp, host, onDesktop, refuse, rfb, writeText } =
      raceFixture("on the pc");
    onDesktop();
    await fromApp({ rakazoClipboard: "on the pc" });
    copyOnComputer("first");
    await refuse(0);
    await fromApp({ rakazoClipboard: "on the pc" });
    copyOnComputer("second");
    await refuse(2);
    await finish(1);
    expect(host.text).toBe("first");
    // The app reads the older copy back from the PC, so the newer one goes over it.
    await fromApp({ rakazoClipboard: "first" });
    expect(writeText).toHaveBeenLastCalledWith("second");
    await finish(3);
    expect(host.text).toBe("second");
    expect(rfb.clipboardPasteFrom).toHaveBeenCalledTimes(1);
  });
});
