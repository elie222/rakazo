import { t } from "@lingui/core/macro";
import { buildStartsAtIso } from "../calendar/calendar-event-draft";

const HOUR_MS = 3_600_000;
/** iOS counts calendar time from 2001. */
const APPLE_EPOCH_SECONDS = 978_307_200;

type Phone = {
  os: string;
  locale: string;
  openURL: (url: string) => unknown;
  copy: (text: string) => unknown;
  createEvent: (event: { startDate: Date; endDate: Date; allDay: boolean }) => unknown;
  /** Puts text in the message box; null where the chat is not with one bot. */
  offer: ((text: string) => void) | null;
  failed: () => void;
};

/** The menu for a phone number, email address or date link, titled with what the link holds. */
export function contactLinkMenu(url: string, phone: Phone) {
  const { offer, openURL } = phone;
  const action = (text: string, run: () => unknown) => ({
    text,
    onPress: () => void Promise.resolve().then(run).catch(phone.failed),
  });
  const colon = url.indexOf(":");
  const scheme = url.slice(0, colon).toLowerCase();
  const value = url.slice(colon + 1);
  if (scheme === "event") {
    const [day = "", time] = value.split("T");
    const startsAt = buildStartsAtIso(day, time ?? "", !time);
    if (!startsAt) return undefined;
    const start = new Date(startsAt);
    return {
      title: start.toLocaleString(phone.locale, {
        dateStyle: "full",
        ...(time ? { timeStyle: "short" } : {}),
      }),
      actions: [
        action(t`Add to calendar`, () => phone.createEvent(newEvent(start, day, !time, phone.os))),
        action(t`Show in calendar`, () =>
          openURL(
            phone.os === "ios"
              ? `calshow:${start.getTime() / 1000 - APPLE_EPOCH_SECONDS}`
              : `content://com.android.calendar/time/${start.getTime()}`,
          ),
        ),
      ],
    };
  }
  if (scheme === "mailto") {
    const address = value.split("?")[0]!;
    return {
      title: address,
      actions: [
        action(t`Send email`, () => openURL(url)),
        ...(offer ? [action(t`Email with Bot`, () => offer(t`Send an email to ${address}`))] : []),
      ],
    };
  }
  return {
    title: value,
    actions: [
      action(t`Call`, () => openURL(`tel:${value}`)),
      action(t`Message`, () => openURL(`sms:${value}`)),
      action(t`Copy`, () => phone.copy(value)),
      ...(offer ? [action(t`Call with Bot`, () => offer(t`Call ${value}`))] : []),
    ],
  };
}

function newEvent(start: Date, day: string, allDay: boolean, os: string) {
  // Android reads an all-day event as UTC dates up to its end; iOS counts the end date in.
  const utcDay = allDay && os === "android";
  const startDate = utcDay ? new Date(`${day}T00:00:00Z`) : start;
  const hours = utcDay ? 24 : allDay ? 0 : 1;
  return { startDate, endDate: new Date(startDate.getTime() + hours * HOUR_MS), allDay };
}
