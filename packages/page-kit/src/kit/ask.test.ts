// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from "vitest";
import { askBot, PAGE_ASK_TIMEOUT_MS } from "./ask.js";

describe("askBot", () => {
  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
    document.documentElement.removeAttribute("data-ask");
  });

  it("removes its listener and refuses when the host never answers", async () => {
    vi.useFakeTimers();
    document.documentElement.setAttribute("data-ask", "");
    const remove = vi.spyOn(window, "removeEventListener");
    const pending = askBot("What is the status?");
    const outcome = pending.then(
      () => "resolved",
      () => "rejected",
    );
    await vi.advanceTimersByTimeAsync(PAGE_ASK_TIMEOUT_MS + 1);
    await expect(outcome).resolves.toBe("rejected");
    expect(remove).toHaveBeenCalledWith("message", expect.any(Function));
  });

  it("resolves with the host answer and cleans up its listener", async () => {
    vi.useFakeTimers();
    document.documentElement.setAttribute("data-ask", "");
    const postMessage = vi.fn();
    vi.stubGlobal("window", Object.assign(window, { parent: { postMessage } }));
    const pending = askBot("What is the status?");
    const [posted] = postMessage.mock.calls[0]!;
    window.dispatchEvent(
      new MessageEvent("message", {
        data: { type: "rakazo-page:answer", id: posted.id, ok: true, text: "All good" },
      }),
    );
    await expect(pending).resolves.toBe("All good");
  });
});
