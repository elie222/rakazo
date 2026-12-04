import { beforeEach, describe, expect, it, vi } from "vitest";
import {
  forgetOpenComputer,
  forgetScreenView,
  recallOpenComputer,
  recallScreenView,
  rememberOpenComputer,
  rememberScreenView,
  screenViewMessage,
} from "./computer-session";

const view = { scale: 1.5, centerX: 640, centerY: 400, free: true };

describe("computer session memory", () => {
  beforeEach(() => {
    const items = new Map<string, string>();
    vi.stubGlobal("window", {
      sessionStorage: {
        getItem: (key: string) => items.get(key) ?? null,
        setItem: (key: string, value: string) => items.set(key, value),
        removeItem: (key: string) => items.delete(key),
      },
    });
  });

  it("remembers which computer was open until it is closed", () => {
    rememberOpenComputer("bot-1");
    expect(recallOpenComputer()).toBe("bot-1");
    forgetOpenComputer();
    expect(recallOpenComputer()).toBeNull();
  });

  it("keeps each computer's zoom and position apart", () => {
    rememberScreenView("bot-1", view);
    expect(recallScreenView("bot-1")).toEqual(view);
    expect(recallScreenView("bot-2")).toBeNull();
    forgetScreenView("bot-1");
    expect(recallScreenView("bot-1")).toBeNull();
  });

  it("ignores damaged saved views", () => {
    window.sessionStorage.setItem("rakazo.computerView.bot-1", "{not json");
    expect(recallScreenView("bot-1")).toBeNull();
  });

  it("works when the browser refuses storage", () => {
    vi.stubGlobal("window", {
      get sessionStorage() {
        throw new Error("denied");
      },
    });
    expect(() => rememberOpenComputer("bot-1")).not.toThrow();
    expect(recallOpenComputer()).toBeNull();
  });

  it.each([
    null,
    "text",
    { rakazoScreen: "connected" },
    { rakazoScreenView: { ...view, scale: -1 } },
    { rakazoScreenView: { ...view, centerX: Number.NaN } },
    { rakazoScreenView: { ...view, free: "yes" } },
  ])("rejects %j as a view report", (data) => {
    expect(screenViewMessage(data)).toBeNull();
  });

  it("reads only the view fields from a report", () => {
    expect(screenViewMessage({ rakazoScreenView: { ...view, extra: "x" } })).toEqual(view);
  });
});
