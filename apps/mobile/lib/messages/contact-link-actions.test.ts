import { expect, it, vi } from "vitest";
import { contactLinkMenu } from "./contact-link-actions";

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
    title: menu?.title,
    rows: menu?.actions.map((action) => action.text),
    /** Presses these rows, or all of them, and waits for what they start. */
    press: async (...rows: string[]) => {
      for (const action of menu!.actions)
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
  const menu = open("mailto:a@example.test?bcc=b@example.test");
  expect(menu.title).toBe("a@example.test?bcc=b@example.test");
  expect(menu.rows).toEqual(["Send email", "Email with Bot"]);
  await menu.press();
  expect(menu.openURL).toHaveBeenCalledExactlyOnceWith("mailto:a@example.test?bcc=b@example.test");
  expect(menu.offer).toHaveBeenCalledExactlyOnceWith(
    "Send an email to a@example.test?bcc=b@example.test",
  );
});

it("leaves the bot out where the chat is not with one bot", () => {
  expect(open("tel:+1415", { oneBot: false }).rows).toEqual(["Call", "Message", "Copy"]);
  expect(open("mailto:a@example.test", { oneBot: false }).rows).toEqual(["Send email"]);
});

it("fills the phone's event editor and opens its calendar at a timed date", async () => {
  const menu = open("event:2026-12-18T15:45");
  expect(menu.title).toContain("December 18, 2026");
  expect(menu.rows).toEqual(["Add to calendar", "Show in calendar"]);
  await menu.press();
  const startDate = new Date(2026, 11, 18, 15, 45);
  const endDate = new Date(2026, 11, 18, 16, 45);
  expect(menu.createEvent).toHaveBeenCalledWith({ startDate, endDate, allDay: false });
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

it("reports an action that fails, and has no menu for a date that does not exist", async () => {
  const menu = open("phone:911");
  menu.openURL.mockRejectedValueOnce(new Error("No app"));
  await menu.press("Call");
  expect(menu.failed).toHaveBeenCalledOnce();
  expect(open("event:2026-02-31").title).toBeUndefined();
});
