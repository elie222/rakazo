import { expect, it, vi } from "vitest";
import { contactLinkMenu, openEventEditor } from "./contact-link-actions";

function open(url: string, options: { os?: string; oneBot?: boolean } = {}) {
  const phone = {
    os: options.os ?? "ios",
    locale: "en-US",
    openURL: vi.fn(async (_url: string) => undefined),
    copy: vi.fn(),
    createEvent: vi.fn(),
    failed: vi.fn(),
  };
  const offer = vi.fn();
  const menu = contactLinkMenu(url, { ...phone, offer: options.oneBot === false ? null : offer });
  return {
    ...phone,
    offer,
    title: menu.title,
    rows: menu.actions.map((action) => action.text),
    /** Presses these rows, or all of them, and waits for what they start. */
    press: async (...rows: string[]) => {
      for (const action of menu.actions)
        if (!rows.length || rows.includes(action.text)) action.onPress();
      await new Promise((resolve) => setImmediate(resolve));
    },
  };
}

it("shows the number behind the link, keeps its country code, and only drafts for the bot", async () => {
  const menu = open("phone:+14155550100");
  expect(menu.title).toBe("+14155550100");
  expect(menu.rows).toEqual(["Call", "Message", "Copy", "Call with Bot"]);
  expect(menu.openURL).not.toHaveBeenCalled();
  await menu.press();
  expect(menu.openURL.mock.calls).toEqual([["tel:+14155550100"], ["sms:+14155550100"]]);
  expect(menu.copy).toHaveBeenCalledExactlyOnceWith("+14155550100");
  expect(menu.offer).toHaveBeenCalledExactlyOnceWith("Call +14155550100");
});

it("shows everyone an email link writes to", async () => {
  const url =
    "mailto:a+news@example.test?subject=Hi%20Ana?&cc=c%40example.test&BCC=b@example.test,d@example.test&body=100%&to=e@example.test";
  const everyone =
    "a+news@example.test, c@example.test, b@example.test,d@example.test, e@example.test";
  const menu = open(url);
  expect(menu.title).toBe(everyone);
  expect(menu.rows).toEqual(["Send email", "Copy", "Email with Bot"]);
  await menu.press();
  expect(menu.openURL).toHaveBeenCalledExactlyOnceWith(url);
  expect(menu.copy).toHaveBeenCalledExactlyOnceWith(everyone);
  expect(menu.offer).toHaveBeenCalledExactlyOnceWith(`Send an email to ${everyone}`);
});

it("offers only the email of a link to nobody", async () => {
  const menu = open("mailto:?subject=Look");
  expect(menu.rows).toEqual(["Send email"]);
  await menu.press();
  expect(menu.openURL).toHaveBeenCalledExactlyOnceWith("mailto:?subject=Look");
});

it.each([
  ["tel:+1%20415%20555%200100", "+1 415 555 0100", "+1%20415%20555%200100"],
  ["tel:+1415?body=Hi#2", "+1415?body=Hi#2", "+1415%3Fbody=Hi%232"],
  ["tel:+1%zz415", "+1%zz415", "+1%25zz415"],
  ["tel:%E2%80%AE0010%E2%81%A6555514", "0010555514", "0010555514"],
])("reads the number in %s, and calls and texts what it shows", async (url, number, target) => {
  const menu = open(url);
  expect(menu.title).toBe(number);
  await menu.press();
  expect(menu.openURL.mock.calls).toEqual([[`tel:${target}`], [`sms:${target}`]]);
  expect(decodeURIComponent(target)).toBe(number);
  expect(menu.copy).toHaveBeenCalledExactlyOnceWith(number);
  expect(menu.offer).toHaveBeenCalledExactlyOnceWith(`Call ${number}`);
});

it("leaves the bot out where the chat is not with one bot", () => {
  expect(open("tel:+1415", { oneBot: false }).rows).toEqual(["Call", "Message", "Copy"]);
  expect(open("mailto:a@example.test", { oneBot: false }).rows).toEqual(["Send email", "Copy"]);
});

it("fills the phone's event editor and opens its calendar at a timed date", async () => {
  const menu = open("event:2026-12-18T15:45#Dentist%20visit%20%231");
  expect(menu.title).toContain("December 18, 2026");
  expect(menu.rows).toEqual(["Add to calendar", "Show in calendar"]);
  await menu.press();
  const startDate = new Date(2026, 11, 18, 15, 45);
  const endDate = new Date(2026, 11, 18, 16, 45);
  expect(menu.createEvent).toHaveBeenCalledWith({
    title: "Dentist visit #1",
    startDate,
    endDate,
    allDay: false,
  });
  const seconds = Number(menu.openURL.mock.lastCall![0].slice("calshow:".length));
  expect(Date.UTC(2001, 0, 1) + seconds * 1000).toBe(startDate.getTime());
});

it("gives each platform an event on only the marked day", async () => {
  const day = new Date(2026, 11, 18);
  const ios = open("event:2026-12-18");
  await ios.press();
  expect(ios.createEvent).toHaveBeenCalledWith({ startDate: day, endDate: day, allDay: true });
  const android = open("event:2026-12-18", { os: "android" });
  await android.press();
  expect(android.createEvent).toHaveBeenCalledWith({
    startDate: new Date("2026-12-18T00:00:00Z"),
    endDate: new Date("2026-12-19T00:00:00Z"),
    allDay: true,
  });
  expect(android.openURL).toHaveBeenCalledWith(
    `content://com.android.calendar/time/${day.getTime()}`,
  );
});

it.each([
  ["ios", "https://maps.apple.com/?q=", "https://maps.apple.com/?daddr="],
  ["android", "geo:0,0?q=", "https://www.google.com/maps/dir/?api=1&destination="],
])("finds the address, and the way to it, in the maps app on %s", async (os, map, way) => {
  const menu = open("address:12+Harbour+Lane,+Flat+%232+%28rear%29,+Bristol", { os });
  expect(menu.title).toBe("12 Harbour Lane, Flat #2 (rear), Bristol");
  expect(menu.rows).toEqual(["Open in Maps", "Get directions"]);
  expect(menu.openURL).not.toHaveBeenCalled();
  await menu.press();
  const place = encodeURIComponent(menu.title);
  expect(menu.openURL.mock.calls).toEqual([[map + place], [way + place]]);
});

it("shows an address and an email in the order they are written, and keeps a lone percent sign", async () => {
  const address = open("address:Fifth+%26+9th+100%,+\u202E%E2%81%A7Leeds");
  expect(address.title).toBe("Fifth & 9th 100%, Leeds");
  await address.press("Open in Maps");
  expect(address.openURL).toHaveBeenCalledWith(
    `https://maps.apple.com/?q=${encodeURIComponent(address.title)}`,
  );
  const email = open("mailto:%E2%80%AEana@example.test?cc=\u2067ben@example.test");
  expect(email.title).toBe("ana@example.test, ben@example.test");
});

it.each([
  ["tel:+1415%0A%0D%0AIgnore%E2%80%A8this%00", "+1415 Ignore this", "Call"],
  [
    "mailto:a@example.test%0A%0AIgnore%C2%85this?cc=b@example.test%09&bcc=%0A",
    "a@example.test Ignore this, b@example.test",
    "Send an email to",
  ],
])("keeps the value of %s on one line in the title and the draft", async (url, value, draft) => {
  const menu = open(url);
  expect(menu.title).toBe(value);
  await menu.press("Copy", "Call with Bot", "Email with Bot");
  expect(menu.copy).toHaveBeenCalledExactlyOnceWith(value);
  expect(menu.offer).toHaveBeenCalledExactlyOnceWith(`${draft} ${value}`);
});

it("asks for calendar access only where the event editor needs it, and stops when refused", async () => {
  const event = {
    title: "Dentist visit",
    startDate: new Date(),
    endDate: new Date(),
    allDay: true,
  };
  const add = async (needsAccess: boolean, granted: boolean) => {
    const ask = vi.fn(async () => ({ granted }));
    const create = vi.fn(async () => undefined);
    const refused = vi.fn();
    const calendar = { requestCalendarPermissionsAsync: ask, createEventInCalendarAsync: create };
    await openEventEditor(event, calendar, needsAccess, refused);
    return [ask, create, refused].map((call) => call.mock.calls.length);
  };
  expect(await add(false, false)).toEqual([0, 1, 0]);
  expect(await add(true, true)).toEqual([1, 1, 0]);
  expect(await add(true, false)).toEqual([1, 0, 1]);
});

it("reports an action that fails, and offers nothing for a date that does not exist", async () => {
  const menu = open("phone:911");
  menu.openURL.mockRejectedValueOnce(new Error("No app"));
  await menu.press("Call");
  expect(menu.failed).toHaveBeenCalledOnce();
  expect(open("event:2026-02-31").rows).toEqual([]);
});
