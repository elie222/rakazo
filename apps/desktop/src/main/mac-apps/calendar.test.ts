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

function context(commands: Record<string, MacHelperAnswer> = {}, confirmed = true) {
  const helper = vi.fn(
    async (command: string): Promise<MacHelperAnswer> =>
      commands[command] ??
      (command === "access"
        ? { ok: true, data: true }
        : command === "calendars"
          ? { ok: true, data: calendars }
          : { ok: false, error: "failed" }),
  );
  const confirm = vi.fn(async () => confirmed);
  return { helper, confirm } satisfies MacAppContext;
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

  it("reports a refused permission as denied before asking the person", async () => {
    const ctx = context({ access: { ok: false, error: "denied" } });
    expect(await run(create(), ctx)).toEqual({ status: "denied" });
    expect(ctx.confirm).not.toHaveBeenCalled();
  });

  it("names the event and calendar in the confirmation and saves only after it", async () => {
    const ctx = context({ "create-event": { ok: true, data: "event-1" } });
    expect(await run(create(), ctx)).toEqual({
      status: "ok",
      data: { id: "event-1", calendar: home },
    });
    expect(ctx.confirm).toHaveBeenCalledWith(
      expect.objectContaining({
        title: "Add calendar event?",
        detail: expect.stringContaining("Dentist\nHome\niCloud"),
      }),
    );
  });

  it("keeps draft controls out of approval rows and saves the exact approved fields", async () => {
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
    expect(ctx.confirm).toHaveBeenCalledWith(
      expect.objectContaining({
        detail: expect.stringMatching(
          /^Planning ↵ Work\nHome\niCloud\n[^\n]+\nAmerica\/Toronto\nOffice\\u\{202e\}123\nBring ↵ slides 👩‍💻$/u,
        ),
      }),
    );
    expect(ctx.helper).toHaveBeenLastCalledWith(
      "create-event",
      expect.objectContaining({
        draft: expect.objectContaining(fields),
      }),
    );
  });

  it("distinguishes both hours when the clock moves back during an event", async () => {
    const ctx = context({}, false);
    const operation = create();
    if (operation.action !== "create_calendar_event") throw new Error("expected event");
    operation.input.event.timing = {
      allDay: false,
      start: "2026-11-01T05:50:00Z",
      end: "2026-11-01T06:10:00Z",
      timeZone: "America/Toronto",
    };
    await run(operation, ctx);
    expect(ctx.confirm).toHaveBeenCalledWith(
      expect.objectContaining({
        detail: expect.stringMatching(/(EDT|GMT-4).*(EST|GMT-5)/),
      }),
    );
  });

  it("saves nothing when the person cancels", async () => {
    const ctx = context({}, false);
    expect(await run(create(), ctx)).toEqual({ status: "cancelled" });
    expect(ctx.helper).not.toHaveBeenCalledWith("create-event", expect.anything());
  });

  it("refuses a calendar that cannot be written without asking", async () => {
    const ctx = context();
    expect(await run(create("holidays"), ctx)).toEqual({ status: "denied" });
    expect(ctx.confirm).not.toHaveBeenCalled();
  });

  it("calls a save the helper did not finish uncertain", async () => {
    expect(await run(create(), context())).toEqual({ status: "uncertain" });
  });

  it("calls a calendar that went missing before the save unavailable", async () => {
    expect(
      await run(create(), context({ "create-event": { ok: false, error: "target" } })),
    ).toEqual({ status: "unavailable" });
  });

  it("shows both endpoints of the authorized window in local time before reading", async () => {
    const ctx = context({ events: { ok: true, data: [] } });
    const local = new Intl.DateTimeFormat("en", { dateStyle: "medium", timeStyle: "long" });
    const from = "2026-12-01T03:00:00Z";
    for (const to of ["2026-12-02T03:00:00Z", "2026-12-30T03:00:00Z"]) {
      await run(
        { action: "list_calendar_events", input: { calendar: home, window: { from, to } } },
        ctx,
      );
      expect(ctx.confirm).toHaveBeenLastCalledWith(
        expect.objectContaining({
          detail: [
            "Home",
            "iCloud",
            local.format(new Date(from)),
            local.format(new Date(to)),
            local.resolvedOptions().timeZone,
          ].join("\n"),
        }),
      );
      expect(ctx.helper).toHaveBeenLastCalledWith("events", expect.objectContaining({ from, to }));
    }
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
    expect(ctx.confirm).toHaveBeenCalledWith(
      expect.objectContaining({ detail: expect.stringContaining(`${"x".repeat(512)}\niCloud\n`) }),
    );
  });
});

it("shares no names when the person cancels discovery", async () => {
  const ctx = context({}, false);
  expect(await run({ action: "list_calendars", input: { source: "device" } }, ctx)).toEqual({
    status: "cancelled",
  });
  expect(ctx.helper).not.toHaveBeenCalled();
});
