// @vitest-environment jsdom
import { deferred } from "@rakazo/core/test-async";
import { afterEach, describe, expect, it, vi } from "vitest";
import { attachHostClipboard, REFUSED_READ_PAUSE_MS } from "./host-clipboard";

const settle = async () => {
  for (let turn = 0; turn < 8; turn += 1) await Promise.resolve();
};

let cleanup: Array<() => void> = [];

afterEach(() => {
  for (const undo of cleanup) undo();
  cleanup = [];
  vi.restoreAllMocks();
  vi.useRealTimers();
});

function setup({
  text = "copied on the PC",
  state = "granted",
  frameMounted = true,
}: {
  text?: string;
  state?: string;
  frameMounted?: boolean;
} = {}) {
  const frame = document.createElement("iframe");
  document.body.append(frame);
  const clipboard = { text, readText: vi.fn(async () => clipboard.text) };
  const permissions = { query: vi.fn(async () => ({ state })) };
  const clock = { now: 0 };
  let mounted = frameMounted;
  const post = vi.spyOn(frame.contentWindow as Window, "postMessage");
  const sent = () =>
    post.mock.calls.map(([message]) => (message as { rakazoClipboard?: string }).rakazoClipboard);
  const carrier = attachHostClipboard({
    frame: () => (mounted ? frame : null),
    clipboard,
    permissions,
    now: () => clock.now,
  });
  cleanup.push(() => {
    carrier.stop();
    frame.remove();
  });
  const visibility = (value: DocumentVisibilityState) => {
    Object.defineProperty(document, "visibilityState", { configurable: true, value });
    document.dispatchEvent(new Event("visibilitychange"));
  };
  cleanup.push(() => {
    Object.defineProperty(document, "visibilityState", { configurable: true, value: "visible" });
  });
  return {
    carrier,
    clipboard,
    clock,
    frame,
    mount: () => {
      mounted = true;
    },
    permissions,
    post,
    sent,
    visibility,
  };
}

describe("carrying the PC clipboard to the screen in control", () => {
  it("offers the clipboard to the screen once as control starts", async () => {
    const { clipboard, sent } = setup();
    await settle();
    expect(clipboard.readText).toHaveBeenCalledOnce();
    expect(sent()).toEqual(["copied on the PC"]);
  });

  it("posts only to the screen's own frame, as plain text in one field", async () => {
    const { post } = setup();
    await settle();
    expect(post).toHaveBeenCalledWith({ rakazoClipboard: "copied on the PC" }, "*");
  });

  it("offers new text when the window gets focus again, and the same text only once", async () => {
    const { clipboard, sent } = setup();
    await settle();
    window.dispatchEvent(new Event("focus"));
    await settle();
    clipboard.text = "newer";
    window.dispatchEvent(new Event("focus"));
    await settle();
    expect(clipboard.readText).toHaveBeenCalledTimes(3);
    expect(sent()).toEqual(["copied on the PC", "newer"]);
  });

  it("reads when the page becomes visible, and never while it is hidden", async () => {
    const { clipboard, sent, visibility } = setup();
    await settle();
    clipboard.text = "from another tab";
    visibility("hidden");
    window.dispatchEvent(new Event("focus"));
    await settle();
    expect(clipboard.readText).toHaveBeenCalledOnce();
    visibility("visible");
    await settle();
    expect(sent()).toEqual(["copied on the PC", "from another tab"]);
  });

  it("reads when focus moves onto the screen's frame, not onto anything else", async () => {
    const { clipboard, frame, sent } = setup();
    await settle();
    clipboard.text = "copied in the chat";
    const other = document.createElement("button");
    document.body.append(other);
    other.dispatchEvent(new FocusEvent("focusin", { bubbles: true }));
    await settle();
    expect(clipboard.readText).toHaveBeenCalledOnce();
    frame.dispatchEvent(new FocusEvent("focusin", { bubbles: true }));
    await settle();
    expect(sent()).toEqual(["copied on the PC", "copied in the chat"]);
    other.remove();
  });

  it("reads when the screen says its own window got focus, and only the screen", async () => {
    const { clipboard, frame, sent } = setup();
    await settle();
    clipboard.text = "copied in another app";
    window.dispatchEvent(
      new MessageEvent("message", { data: { rakazoClipboardCheck: true }, source: window }),
    );
    await settle();
    expect(clipboard.readText).toHaveBeenCalledOnce();
    window.dispatchEvent(
      new MessageEvent("message", {
        data: { rakazoClipboardCheck: true },
        source: frame.contentWindow,
      }),
    );
    await settle();
    expect(sent()).toEqual(["copied on the PC", "copied in another app"]);
  });

  it("offers text copied here again after a copy on the computer replaced it", async () => {
    const { clipboard, frame, sent } = setup({ text: "A" });
    await settle();
    // The computer copied "B", and the screen put it on this clipboard.
    clipboard.text = "B";
    window.dispatchEvent(
      new MessageEvent("message", {
        data: { rakazoClipboardCopied: true },
        source: frame.contentWindow,
      }),
    );
    await settle();
    // Reading on the copy itself would only find what the computer holds.
    expect(clipboard.readText).toHaveBeenCalledOnce();
    // The person copies "A" here once more.
    clipboard.text = "A";
    window.dispatchEvent(new Event("focus"));
    await settle();
    expect(sent()).toEqual(["A", "A"]);
  });

  it("drops a read that was still out when a computer copy reached this clipboard", async () => {
    const { clipboard, frame, sent } = setup({ text: "A" });
    await settle();
    const stale = deferred<string>();
    clipboard.readText.mockImplementationOnce(() => stale.promise);
    window.dispatchEvent(new Event("focus"));
    await settle();
    // The computer copied "B", and the screen put it on this clipboard while "A" was being read.
    clipboard.text = "B";
    window.dispatchEvent(
      new MessageEvent("message", {
        data: { rakazoClipboardCopied: true },
        source: frame.contentWindow,
      }),
    );
    stale.resolve("A");
    await settle();
    await settle();
    // Read again, the clipboard holds the computer's copy, which the screen keeps from going back.
    expect(sent()).toEqual(["A", "B"]);
  });

  it("offers the same text again once the screen says the computer's clipboard changed", async () => {
    const { clipboard, frame, sent } = setup({ text: "X" });
    await settle();
    // The computer copied something this clipboard refused to take, so it still holds "X".
    window.dispatchEvent(
      new MessageEvent("message", {
        data: { rakazoClipboardChanged: true },
        source: frame.contentWindow,
      }),
    );
    await settle();
    expect(clipboard.readText).toHaveBeenCalledOnce();
    window.dispatchEvent(new Event("focus"));
    await settle();
    expect(sent()).toEqual(["X", "X"]);
  });

  it("drops a read that was still out when the computer's clipboard changed, and reads again", async () => {
    const { clipboard, frame, sent } = setup({ text: "X" });
    await settle();
    const stale = deferred<string>();
    clipboard.readText.mockImplementationOnce(() => stale.promise);
    window.dispatchEvent(new Event("focus"));
    await settle();
    window.dispatchEvent(
      new MessageEvent("message", {
        data: { rakazoClipboardChanged: true },
        source: frame.contentWindow,
      }),
    );
    stale.resolve("X");
    await settle();
    await settle();
    expect(clipboard.readText).toHaveBeenCalledTimes(3);
    expect(sent()).toEqual(["X", "X"]);
  });

  it("hears of a computer copy only from the screen", async () => {
    const { clipboard, sent } = setup({ text: "A" });
    await settle();
    window.dispatchEvent(
      new MessageEvent("message", { data: { rakazoClipboardCopied: true }, source: window }),
    );
    window.dispatchEvent(new Event("focus"));
    await settle();
    expect(clipboard.readText).toHaveBeenCalledTimes(2);
    expect(sent()).toEqual(["A"]);
  });

  it("never offers an empty clipboard", async () => {
    const { sent } = setup({ text: "" });
    await settle();
    expect(sent()).toEqual([]);
  });

  describe("answering a read the screen asked for", () => {
    const askFrom = (frame: HTMLIFrameElement) =>
      window.dispatchEvent(
        new MessageEvent("message", {
          data: { rakazoClipboardCheck: true },
          source: frame.contentWindow,
        }),
      );

    it("says the clipboard holds no text, once, and only when the screen asked", async () => {
      const { frame, post } = setup({ text: "" });
      await settle();
      expect(post).not.toHaveBeenCalled();
      askFrom(frame);
      await settle();
      window.dispatchEvent(new Event("focus"));
      await settle();
      expect(post.mock.calls).toEqual([[{ rakazoClipboardEmpty: true }, "*"]]);
    });

    it("says the clipboard could not be read once the person turned reading down", async () => {
      const { clipboard, frame, post } = setup({ state: "denied" });
      await settle();
      askFrom(frame);
      await settle();
      expect(clipboard.readText).not.toHaveBeenCalled();
      expect(post.mock.calls).toEqual([[{ rakazoClipboardUnread: true }, "*"]]);
    });

    it("says the clipboard could not be read when the read is refused and reading is not allowed", async () => {
      // The person turned the prompt away, so reading is still only "prompt".
      const { clipboard, frame, post } = setup({ state: "prompt" });
      await settle();
      post.mockClear();
      clipboard.readText.mockRejectedValueOnce(new Error("Document is not focused"));
      askFrom(frame);
      await settle();
      expect(post.mock.calls).toEqual([[{ rakazoClipboardUnread: true }, "*"]]);
    });

    it("says the clipboard could not be read while a read refused for good keeps it from asking", async () => {
      const { clipboard, clock, frame, post } = setup({ state: "prompt" });
      clipboard.readText.mockRejectedValueOnce(new Error("Document is not focused"));
      await settle();
      clock.now = REFUSED_READ_PAUSE_MS - 1;
      askFrom(frame);
      await settle();
      expect(clipboard.readText).toHaveBeenCalledOnce();
      expect(post.mock.calls).toEqual([[{ rakazoClipboardUnread: true }, "*"]]);
    });

    it("answers with the read still out when the screen asked", async () => {
      const { clipboard, frame, post } = setup({ state: "prompt" });
      const pending = deferred<string>();
      clipboard.readText.mockImplementationOnce(() => pending.promise);
      await settle();
      askFrom(frame);
      await settle();
      expect(clipboard.readText).toHaveBeenCalledOnce();
      pending.reject(new Error("Document is not focused"));
      await settle();
      expect(post.mock.calls).toEqual([[{ rakazoClipboardUnread: true }, "*"]]);
    });

    it("says the clipboard could not be read when the browser cannot say whether it may", async () => {
      const { clipboard, frame, permissions, post } = setup();
      await settle();
      post.mockClear();
      permissions.query.mockRejectedValue(new TypeError("unknown permission"));
      clipboard.readText.mockRejectedValueOnce(new Error("Document is not focused"));
      askFrom(frame);
      await settle();
      expect(post.mock.calls).toEqual([[{ rakazoClipboardUnread: true }, "*"]]);
    });

    it("waits out a read refused only for want of focus, and offers the PC's newer text after it", async () => {
      vi.useFakeTimers();
      const { clipboard, clock, frame, post, visibility } = setup({ text: "older" });
      await settle();
      post.mockClear();
      // The computer copied X while another tab was in front, so the PC refused it.
      window.dispatchEvent(
        new MessageEvent("message", {
          data: { rakazoClipboardChanged: true },
          source: frame.contentWindow,
        }),
      );
      // In that tab the person copied Y, then came back before this window had focus.
      clipboard.text = "Y";
      clock.now = 5000;
      clipboard.readText.mockRejectedValueOnce(new Error("Document is not focused"));
      visibility("hidden");
      visibility("visible");
      await settle();
      // The screen got focus a moment later and asked.
      clock.now += 200;
      askFrom(frame);
      await settle();
      expect(post).not.toHaveBeenCalled();
      clock.now += REFUSED_READ_PAUSE_MS;
      vi.advanceTimersByTime(REFUSED_READ_PAUSE_MS);
      await settle();
      expect(post.mock.calls).toEqual([[{ rakazoClipboard: "Y" }, "*"]]);
    });

    it("waits out a read still out when the screen asked that is refused for want of focus", async () => {
      vi.useFakeTimers();
      const { clipboard, clock, frame, post } = setup();
      await settle();
      post.mockClear();
      const pending = deferred<string>();
      clipboard.readText.mockImplementationOnce(() => pending.promise);
      clipboard.text = "Y";
      window.dispatchEvent(new Event("focus"));
      await settle();
      askFrom(frame);
      pending.reject(new Error("Document is not focused"));
      await settle();
      expect(post).not.toHaveBeenCalled();
      clock.now += REFUSED_READ_PAUSE_MS;
      vi.advanceTimersByTime(REFUSED_READ_PAUSE_MS);
      await settle();
      expect(post.mock.calls).toEqual([[{ rakazoClipboard: "Y" }, "*"]]);
    });

    it("reads once more after a read refused for want of focus, then waits for the next return", async () => {
      vi.useFakeTimers();
      const { clipboard, clock, frame, post } = setup();
      await settle();
      post.mockClear();
      clipboard.readText.mockRejectedValueOnce(new Error("Document is not focused"));
      clipboard.readText.mockRejectedValueOnce(new Error("Document is not focused"));
      clipboard.text = "Y";
      askFrom(frame);
      await settle();
      clock.now += REFUSED_READ_PAUSE_MS;
      vi.advanceTimersByTime(REFUSED_READ_PAUSE_MS);
      await settle();
      expect(clipboard.readText).toHaveBeenCalledTimes(3);
      clock.now += 10 * REFUSED_READ_PAUSE_MS;
      vi.advanceTimersByTime(10 * REFUSED_READ_PAUSE_MS);
      await settle();
      expect(clipboard.readText).toHaveBeenCalledTimes(3);
      expect(post).not.toHaveBeenCalled();
      // The next return answers the read the screen asked for.
      window.dispatchEvent(new Event("focus"));
      await settle();
      expect(post.mock.calls).toEqual([[{ rakazoClipboard: "Y" }, "*"]]);
    });

    it("still offers text the screen asked for as before", async () => {
      const { clipboard, frame, post } = setup({ text: "" });
      await settle();
      clipboard.text = "copied on the PC";
      askFrom(frame);
      await settle();
      expect(post.mock.calls).toEqual([[{ rakazoClipboard: "copied on the PC" }, "*"]]);
    });
  });

  it("starts no read while one is still out", async () => {
    const { clipboard, sent } = setup();
    const pending = deferred<string>();
    clipboard.readText.mockImplementationOnce(() => pending.promise);
    await settle();
    window.dispatchEvent(new Event("focus"));
    window.dispatchEvent(new Event("focus"));
    await settle();
    expect(clipboard.readText).toHaveBeenCalledOnce();
    pending.resolve("answered");
    await settle();
    expect(sent()).toEqual(["answered"]);
  });

  it("stays silent on a refused read and does not ask again a moment later", async () => {
    const { clipboard, clock, sent } = setup();
    clipboard.readText.mockRejectedValueOnce(new Error("Document is not focused"));
    await settle();
    expect(sent()).toEqual([]);
    clock.now = REFUSED_READ_PAUSE_MS - 1;
    window.dispatchEvent(new Event("focus"));
    await settle();
    expect(clipboard.readText).toHaveBeenCalledOnce();
    clock.now = REFUSED_READ_PAUSE_MS;
    window.dispatchEvent(new Event("focus"));
    await settle();
    expect(sent()).toEqual(["copied on the PC"]);
  });

  it("never reads once the person turned clipboard reading down", async () => {
    const { clipboard, sent } = setup({ state: "denied" });
    await settle();
    window.dispatchEvent(new Event("focus"));
    await settle();
    expect(clipboard.readText).not.toHaveBeenCalled();
    expect(sent()).toEqual([]);
  });

  it("still reads where the browser cannot say whether it may", async () => {
    const { clipboard, permissions, sent } = setup();
    permissions.query.mockRejectedValue(new TypeError("unknown permission"));
    window.dispatchEvent(new Event("focus"));
    await settle();
    expect(clipboard.readText).toHaveBeenCalled();
    expect(sent()).toEqual(["copied on the PC"]);
  });

  it("waits for a screen frame before reading", async () => {
    const { carrier, clipboard, mount, sent } = setup({ frameMounted: false });
    await settle();
    expect(clipboard.readText).not.toHaveBeenCalled();
    mount();
    carrier.pageLoaded();
    await settle();
    expect(sent()).toEqual(["copied on the PC"]);
  });

  it("offers the same text again to a page loaded into the same frame", async () => {
    const { carrier, clipboard, sent } = setup();
    await settle();
    carrier.pageLoaded();
    await settle();
    expect(clipboard.readText).toHaveBeenCalledTimes(2);
    expect(sent()).toEqual(["copied on the PC", "copied on the PC"]);
  });

  it("offers the same text again to a new screen frame, which knows nothing of it", async () => {
    const first = document.createElement("iframe");
    const second = document.createElement("iframe");
    document.body.append(first, second);
    let current = first;
    const firstPost = vi.spyOn(first.contentWindow as Window, "postMessage");
    const secondPost = vi.spyOn(second.contentWindow as Window, "postMessage");
    const carrier = attachHostClipboard({
      frame: () => current,
      clipboard: { readText: async () => "kept" },
      permissions: null,
    });
    cleanup.push(() => {
      carrier.stop();
      first.remove();
      second.remove();
    });
    await settle();
    current = second;
    window.dispatchEvent(new Event("focus"));
    await settle();
    expect(firstPost).toHaveBeenCalledOnce();
    expect(secondPost).toHaveBeenCalledWith({ rakazoClipboard: "kept" }, "*");
  });

  it("stops listening when stopped", async () => {
    const { carrier, clipboard } = setup();
    await settle();
    carrier.stop();
    window.dispatchEvent(new Event("focus"));
    await settle();
    expect(clipboard.readText).toHaveBeenCalledOnce();
  });

  it("does nothing in a browser that cannot read the clipboard", () => {
    const frame = document.createElement("iframe");
    const carrier = attachHostClipboard({ frame: () => frame, clipboard: null });
    expect(() => carrier.pageLoaded()).not.toThrow();
    carrier.stop();
  });
});
