import type { CalendarOperation } from "@rakazo/contracts";
import { CalendarResults } from "@rakazo/contracts";
import { describe, expect, it, vi } from "vitest";
import { calendarHandler } from "./calendar.js";
import type { MacAppContext } from "./mac-apps.js";
import type { MacHelperAnswer } from "./mac-helper.js";

const home = { source: "device", accountId: "icloud", calendarId: "home" } as const;
const calendars = [
  { ...home, name: "Home", accountName: "iCloud", writable: true },
  { ...home, calendarId: "holidays", name: "Holidays", accountName: "iCloud", writable: false },
];

function context(commands: Record<string, MacHelperAnswer> = {}) {
  const helper = vi.fn(
    async (command: string): Promise<MacHelperAnswer> =>
      commands[command] ??
      (command === "access"
        ? { ok: true, data: true }
        : command === "calendars"
          ? { ok: true, data: calendars }
          : { ok: false, error: "failed" }),
  );
  return { helper, confirmSend: async () => true } satisfies MacAppContext;
}

const create = (calendarId = "home"): CalendarOperation => ({
  action: "create_calendar_event",
  input: {
    calendar: { ...home, calendarId },
    event: {
      title: "Dentist",
      timing: {
        allDay: false,
        start: "2026-12-03T15:00:00Z",
        end: "2026-12-03T16:00:00Z",
        timeZone: "America/Toronto",
      },
    },
  },
});

async function run(operation: unknown, ctx: MacAppContext) {
  const prepared = await calendarHandler.prepare(operation, ctx);
  return "perform" in prepared ? prepared.perform() : prepared;
}

describe("calendarHandler", () => {
  it("leaves reminders to their own handler", async () => {
    const ctx = context();
    const operation = { action: "list_reminders", input: {} };
    expect(await run(operation, ctx)).toEqual({ status: "unsupported" });
    expect(ctx.helper).not.toHaveBeenCalled();
  });

  it("reports a refused permission as denied", async () => {
    const ctx = context({ access: { ok: false, error: "denied" } });
    expect(await run(create(), ctx)).toEqual({ status: "denied" });
  });

  it("saves the event to the named calendar", async () => {
    const ctx = context({ "create-event": { ok: true, data: "event-1" } });
    expect(await run(create(), ctx)).toEqual({
      status: "ok",
      data: { id: "event-1", calendar: home },
    });
  });

  it("saves the exact event fields", async () => {
    const ctx = context({ "create-event": { ok: true, data: "event-1" } });
    const operation = create();
    if (operation.action !== "create_calendar_event") throw new Error("expected event");
    const fields = {
      title: "Planning\r\nWork",
      location: "Office\u202e123",
      notes: "Bring\u2028slides 👩‍💻",
    };
    Object.assign(operation.input.event, fields);
    await run(operation, ctx);
    expect(ctx.helper).toHaveBeenLastCalledWith(
      "create-event",
      expect.objectContaining({
        draft: expect.objectContaining(fields),
      }),
    );
  });

  it("refuses a calendar that cannot be written", async () => {
    const ctx = context();
    expect(await run(create("holidays"), ctx)).toEqual({ status: "denied" });
  });

  it("calls a save the helper did not finish uncertain", async () => {
    expect(await run(create(), context())).toEqual({ status: "uncertain" });
  });

  it("calls a calendar that went missing before the save unavailable", async () => {
    expect(
      await run(create(), context({ "create-event": { ok: false, error: "target" } })),
    ).toEqual({ status: "unavailable" });
  });

  it("reads events in the requested window", async () => {
    const ctx = context({ events: { ok: true, data: [] } });
    const from = "2026-12-01T03:00:00Z";
    const to = "2026-12-02T03:00:00Z";
    await run(
      { action: "list_calendar_events", input: { calendar: home, window: { from, to } } },
      ctx,
    );
    expect(ctx.helper).toHaveBeenLastCalledWith("events", expect.objectContaining({ from, to }));
  });

  it("cuts long calendar names and event titles to what the server accepts", async () => {
    const long = "x".repeat(600);
    const ctx = context({
      calendars: { ok: true, data: [{ ...calendars[0], name: long }] },
      events: {
        ok: true,
        data: [{ id: "e1", title: long, start: "2026-12-03", end: "2026-12-04", allDay: true }],
      },
    });
    const result = await run(
      {
        action: "list_calendar_events",
        input: {
          calendar: home,
          window: { from: "2026-12-01T00:00:00Z", to: "2026-12-08T00:00:00Z" },
        },
      },
      ctx,
    );
    const parsed = CalendarResults.list_calendar_events.parse((result as { data: unknown }).data);
    expect(parsed.events[0]?.title).toHaveLength(512);
  });
});
