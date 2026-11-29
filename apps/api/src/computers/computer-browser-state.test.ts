import { describe, expect, it } from "vitest";
import { NO_BROWSER_STATE, parseBrowserState } from "./computer-browser-state.js";

describe("parseBrowserState", () => {
  it("passes on the helper's checked answer", () => {
    expect(
      parseBrowserState({
        ok: true,
        available: true,
        tabs: [{ id: "A", title: "Example", url: "https://example.com/" }],
        window: { x: 0, y: 0, width: 800, height: 600 },
        screen: { width: 1280, height: 800 },
      }),
    ).toEqual({
      available: true,
      tabs: [{ id: "A", title: "Example", url: "https://example.com/" }],
      window: { x: 0, y: 0, width: 800, height: 600 },
      screen: { width: 1280, height: 800 },
    });
  });

  it("reads an older image's refusal, a failure or a malformed answer as no browser", () => {
    expect(parseBrowserState({ ok: false, error: "unknown command: tabs" })).toEqual(
      NO_BROWSER_STATE,
    );
    expect(parseBrowserState(null)).toEqual(NO_BROWSER_STATE);
    expect(parseBrowserState({ ok: true, available: true, tabs: "nope" })).toEqual(
      NO_BROWSER_STATE,
    );
  });
});
