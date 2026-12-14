import { describe, expect, it } from "vitest";
import { threadPrefillTarget } from "./thread-prefill";

const base = {
  prefill: "Set up a routine to ",
  readOnly: false,
  botId: "bot-1",
  snapshot: { botId: "bot-1" },
  showingSaved: false,
  loadFailed: false,
  shownThreadId: "private-1",
};

describe("threadPrefillTarget", () => {
  it("waits for the live chat before choosing the thread", () => {
    // The cached copy may be the bot's shared chat while the live one is private.
    expect(threadPrefillTarget({ ...base, showingSaved: true, shownThreadId: "shared-1" })).toBe(
      undefined,
    );
    expect(threadPrefillTarget({ ...base, snapshot: null })).toBe(undefined);
    expect(threadPrefillTarget({ ...base, snapshot: { botId: "bot-2" } })).toBe(undefined);
    expect(threadPrefillTarget(base)).toBe("private-1");
  });

  it("uses the thread on screen when the live chat cannot load", () => {
    expect(
      threadPrefillTarget({ ...base, showingSaved: true, loadFailed: true, shownThreadId: "s" }),
    ).toBe("s");
  });

  it("has nothing to place without text or in a read-only chat", () => {
    expect(threadPrefillTarget({ ...base, prefill: undefined })).toBe(undefined);
    expect(threadPrefillTarget({ ...base, readOnly: true })).toBe(undefined);
  });
});
