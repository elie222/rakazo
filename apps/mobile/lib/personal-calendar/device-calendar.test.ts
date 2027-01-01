import type { CalendarOperation } from "@rakazo/contracts";
import { CalendarResults } from "@rakazo/contracts";
import { afterEach, describe, expect, it, vi } from "vitest";
import { prepareDeviceCalendar, validateDeviceCalendarResult } from "./device-calendar";

const native = vi.hoisted(() => ({
  platform: { OS: "android" },
  apple: { calendars: vi.fn(), createReminder: vi.fn() },
  getCalendars: vi.fn(),
  getCalendarPermissions: vi.fn(),
  getRemindersPermissions: vi.fn(),
  requestCalendarPermissions: vi.fn(),
}));
vi.mock("react-native", () => ({ Platform: native.platform }));
vi.mock("expo-modules-core", () => ({ requireOptionalNativeModule: () => native.apple }));
vi.mock("expo-calendar", () => ({
  EntityTypes: { EVENT: "event" },
  Frequency: { DAILY: "daily", WEEKLY: "weekly" },
  getCalendars: native.getCalendars,
  getCalendarPermissions: native.getCalendarPermissions,
  getRemindersPermissions: native.getRemindersPermissions,
  requestCalendarPermissions: native.requestCalendarPermissions,
}));

const calendar = {
  source: "device",
  accountId: JSON.stringify(["local", "Owner"]),
  calendarId: "12",
} as const;
const event: Extract<CalendarOperation, { action: "create_calendar_event" }> = {
  action: "create_calendar_event",
  input: {
    calendar,
    event: {
      title: "Example",
      timing: { allDay: true, start: "2026-11-10", end: "2026-11-11", timeZone: "Europe/Paris" },
      recurrence: { frequency: "daily", interval: 2, count: 3 },
    },
  },
};

const destination = () => ({
  id: calendar.calendarId,
  source: { type: "local", name: "Owner" },
  title: "Selected calendar",
  allowsModifications: true,
  createEvent: vi.fn(async () => ({ calendarId: calendar.calendarId, id: "saved" })),
});

afterEach(() => {
  vi.resetAllMocks();
  native.platform.OS = "android";
});

describe("Android calendar writes", () => {
  it("handles denied permissions without reading calendar data", async () => {
    native.getCalendarPermissions.mockResolvedValue({ granted: false, canAskAgain: false });
    expect(await prepareDeviceCalendar(event, () => true)).toEqual({ status: "denied" });
    expect(native.getCalendars).not.toHaveBeenCalled();
  });

  it("writes exclusive dates and recurrence to the named calendar", async () => {
    const target = destination();
    const other = { ...destination(), id: "99", title: "Default", isPrimary: true };
    native.getCalendarPermissions.mockResolvedValue({ granted: true });
    native.getCalendars.mockResolvedValue([other, target]);
    const prepared = await prepareDeviceCalendar(event, () => true);
    expect("perform" in prepared).toBe(true);
    if ("perform" in prepared) {
      expect(await prepared.perform()).toEqual({ status: "ok", data: { id: "saved", calendar } });
    }
    expect(target.createEvent).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({
        allDay: true,
        startDate: new Date("2026-11-10"),
        endDate: new Date("2026-11-11"),
        timeZone: "UTC",
        recurrenceRule: { frequency: "daily", interval: 2, occurrence: 3 },
      }),
    );
    expect(other.createEvent).not.toHaveBeenCalled();
  });

  it("refuses if the calendar disappears or changes accounts before saving", async () => {
    const target = destination();
    const replaced = { ...target, source: { type: "synced", name: "Another account" } };
    native.getCalendarPermissions.mockResolvedValue({ granted: true });
    native.getCalendars.mockResolvedValueOnce([target]).mockResolvedValueOnce([replaced]);
    const prepared = await prepareDeviceCalendar(event, () => true);
    expect("perform" in prepared).toBe(true);
    if ("perform" in prepared) expect(await prepared.perform()).toEqual({ status: "unavailable" });
    expect(target.createEvent).not.toHaveBeenCalled();
  });
});

describe("Android calendar listing", () => {
  const list: CalendarOperation = { action: "list_calendars", input: { source: "device" } };

  async function listedCalendars() {
    native.getCalendarPermissions.mockResolvedValue({ granted: true });
    const prepared = await prepareDeviceCalendar(list, () => true);
    if (!("perform" in prepared)) throw new Error("Expected a prepared calendar list");
    return validateDeviceCalendarResult(list, await prepared.perform());
  }

  it("lists a calendar whose Android record has null source, title and time zone", async () => {
    native.getCalendars.mockResolvedValue([
      {
        id: calendar.calendarId,
        title: null,
        source: null,
        timeZone: null,
        ownerAccount: null,
        name: null,
        allowsModifications: true,
      },
    ]);

    expect(await listedCalendars()).toEqual({
      status: "ok",
      data: {
        calendars: [
          {
            source: "device",
            accountId: JSON.stringify(["device", "On this device"]),
            calendarId: calendar.calendarId,
            name: "On this device",
            accountName: "On this device",
            writable: true,
          },
        ],
        truncated: false,
      },
    });
  });

  it("falls back to the system name and owner account, keeping the source type", async () => {
    native.getCalendars.mockResolvedValue([
      {
        id: "12",
        title: "  ",
        source: { type: " com.google ", name: "  " },
        timeZone: " ",
        ownerAccount: " Owner ",
        name: " Work ",
        allowsModifications: false,
      },
    ]);

    const response = await listedCalendars();
    expect(response).toEqual({
      status: "ok",
      data: {
        calendars: [
          {
            source: "device",
            accountId: JSON.stringify(["com.google", "Owner"]),
            calendarId: "12",
            name: "Work",
            accountName: "Owner",
            writable: false,
          },
        ],
        truncated: false,
      },
    });
  });

  it("keeps the identity, title and time zone of an ordinary calendar", async () => {
    native.getCalendars.mockResolvedValue([
      {
        id: "12",
        title: " Selected calendar ",
        source: { type: "local", name: "Owner" },
        timeZone: " Europe/Paris ",
        allowsModifications: true,
      },
    ]);

    const response = await listedCalendars();
    expect(response).toEqual({
      status: "ok",
      data: {
        calendars: [
          {
            source: "device",
            accountId: JSON.stringify(["local", "Owner"]),
            calendarId: "12",
            name: "Selected calendar",
            accountName: "Owner",
            timeZone: "Europe/Paris",
            writable: true,
          },
        ],
        truncated: false,
      },
    });
  });

  it("can write to a calendar that was listed with a null source", async () => {
    const target = {
      id: calendar.calendarId,
      title: null,
      source: null,
      timeZone: null,
      ownerAccount: null,
      name: null,
      allowsModifications: true,
      createEvent: vi.fn(async () => ({ calendarId: calendar.calendarId, id: "saved" })),
    };
    native.getCalendars.mockResolvedValue([target]);
    const listed = await listedCalendars();
    if (listed.status !== "ok") throw new Error("Expected the listed calendar");
    const [info] = CalendarResults.list_calendars.parse(listed.data).calendars;
    if (!info) throw new Error("Expected the listed calendar");
    const ref = { source: info.source, accountId: info.accountId, calendarId: info.calendarId };

    const prepared = await prepareDeviceCalendar(
      { ...event, input: { ...event.input, calendar: ref } },
      () => true,
    );
    expect("perform" in prepared).toBe(true);
    if ("perform" in prepared) {
      expect(await prepared.perform()).toEqual({
        status: "ok",
        data: { id: "saved", calendar: ref },
      });
    }
    expect(target.createEvent).toHaveBeenCalledOnce();
  });
});
