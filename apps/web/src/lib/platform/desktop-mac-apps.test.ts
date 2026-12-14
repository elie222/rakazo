import { describe, expect, it } from "vitest";
import { macAppRequest } from "./desktop-mac-apps";

describe("macAppRequest", () => {
  it("hands each operation to the app that owns its action", () => {
    const ids = { id: "request", runId: "run", threadId: "thread", remainingMs: 1_000 };
    const notes = { action: "search_notes", input: { query: "milk" } } as const;
    const calendar = { action: "list_calendars", input: { source: "device" } } as const;
    expect(macAppRequest({ ...ids, operation: notes }).kind).toBe("notes");
    expect(macAppRequest({ ...ids, operation: calendar }).kind).toBe("calendar");
  });
});
