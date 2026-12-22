import { describe, expect, it, vi } from "vitest";
import {
  recordToolConnected,
  recordToolConnectStarted,
  recordToolDisconnected,
} from "./tool-connect-analytics.js";

describe("tool-connect analytics", () => {
  const createdAt = new Date("2026-08-26T00:00:00.000Z");

  it("names only apps from the fixed catalog", () => {
    const analytics = { capture: vi.fn(), setPersonProperties: vi.fn(), flush: vi.fn() };

    recordToolConnectStarted(analytics, "user-1", "googlecalendar", false);
    recordToolConnectStarted(analytics, "user-1", "acme_crm", true);
    recordToolConnected(analytics, "user-1", {
      id: "conn-1",
      provider: "googlecalendar",
      createdAt,
    });
    recordToolConnected(analytics, "user-1", { id: "conn-2", provider: "acme_crm", createdAt });
    recordToolDisconnected(analytics, "user-1", "googlecalendar");
    recordToolDisconnected(analytics, "user-1", "acme_crm");

    expect(analytics.capture.mock.calls).toEqual([
      ["user-1", { name: "tool_connect_started", app: "google-calendar", reconnect: false }],
      ["user-1", { name: "tool_connect_started", reconnect: true }],
      [
        "user-1",
        { name: "tool_connected", app: "google-calendar" },
        { id: "conn-1", at: createdAt },
      ],
      ["user-1", { name: "tool_connected" }, { id: "conn-2", at: createdAt }],
      ["user-1", { name: "tool_disconnected", app: "google-calendar" }],
      ["user-1", { name: "tool_disconnected" }],
    ]);
  });
});
