import { afterEach, describe, expect, it, vi } from "vitest";
import { foregroundMacApps, macAppRequest } from "./desktop-mac-apps";

describe("foregroundMacApps", () => {
  afterEach(() => vi.unstubAllGlobals());

  it("leaves out apps this server doesn't know", () => {
    vi.stubGlobal("document", { visibilityState: "visible" });
    vi.stubGlobal("window", {
      rakazoDesktop: {
        macApps: { apps: ["notes", "a-later-app"], prepare: vi.fn(), perform: vi.fn() },
      },
    });
    expect(foregroundMacApps()).toEqual(["notes"]);
  });
});

describe("macAppRequest", () => {
  it("hands each operation to the app that owns its action", () => {
    const ids = { id: "request", runId: "run", threadId: "thread", remainingMs: 1_000 };
    const notes = { action: "search_notes", input: { query: "milk" } } as const;
    const calendar = { action: "list_calendars", input: { source: "device" } } as const;
    expect(macAppRequest({ ...ids, operation: notes }).kind).toBe("notes");
    expect(macAppRequest({ ...ids, operation: calendar }).kind).toBe("calendar");
  });
});
