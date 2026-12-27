import { t } from "@lingui/core/macro";
import type { ContactLinkMenu } from "@rakazo/chat-ui/native";
import { stripDirectionalControls } from "@rakazo/core";
import { buildStartsAtIso } from "../calendar/calendar-event-draft";

const HOUR_MS = 3_600_000;
/** iOS counts calendar time from 2001. */
const APPLE_EPOCH_SECONDS = 978_307_200;

type NewEvent = { title: string | undefined; startDate: Date; endDate: Date; allDay: boolean };

type Phone = {
  os: string;
  locale: string;
  openURL: (url: string) => unknown;
  copy: (text: string) => unknown;
  createEvent: (event: NewEvent) => unknown;
  /** Puts text in the message box; null where the chat is not with one bot. */
  offer: ((text: string) => void) | null;
  failed: () => void;
};

/**
 * The menu for a phone number, email, street address or date link, titled with what the link holds.
 * A date that does not exist offers nothing, and an email link to nobody only its email.
 */
export function contactLinkMenu(url: string, phone: Phone): ContactLinkMenu {
  const { offer, openURL } = phone;
  const action = (text: string, run: () => unknown) => ({
    text,
    onPress: () => void Promise.resolve().then(run).catch(phone.failed),
  });
  const colon = url.indexOf(":");
  const scheme = url.slice(0, colon).toLowerCase();
  const value = url.slice(colon + 1);
  if (scheme === "event") {
    const [at = "", name] = value.split("#");
    const [day = "", time] = at.split("T");
    const startsAt = buildStartsAtIso(day, time ?? "", !time);
    if (!startsAt) return { title: "", actions: [] };
    const start = new Date(startsAt);
    return {
      title: start.toLocaleString(phone.locale, {
        dateStyle: "full",
        ...(time ? { timeStyle: "short" } : {}),
      }),
      actions: [
        action(t`Add to calendar`, () =>
          phone.createEvent({
            title: name && decoded(name),
            ...newEvent(start, day, !time, phone.os),
          }),
        ),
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
    const recipients = emailRecipients(value);
    const send = action(t`Send email`, () => openURL(url));
    if (!recipients) return { title: "", actions: [send] };
    return {
      title: recipients,
      actions: [
        send,
        action(t`Copy`, () => phone.copy(recipients)),
        ...(offer
          ? [action(t`Email with Bot`, () => offer(t`Send an email to ${recipients}`))]
          : []),
      ],
    };
  }
  if (scheme === "address") {
    const address = decoded(value.replaceAll("+", " "));
    const place = encodeURIComponent(address);
    const ios = phone.os === "ios";
    return {
      title: address,
      actions: [
        action(t`Open in Maps`, () =>
          openURL(ios ? `https://maps.apple.com/?q=${place}` : `geo:0,0?q=${place}`),
        ),
        action(t`Get directions`, () =>
          openURL(
            ios
              ? `https://maps.apple.com/?daddr=${place}`
              : `https://www.google.com/maps/dir/?api=1&destination=${place}`,
          ),
        ),
      ],
    };
  }
  const number = decoded(value);
  // Encoded again, so nothing in the number can end it early or fill in a text message.
  const target = () => encodeURI(number).replace(/[#?]/g, encodeURIComponent);
  return {
    title: number,
    actions: [
      action(t`Call`, () => openURL(`tel:${target()}`)),
      action(t`Message`, () => openURL(`sms:${target()}`)),
      action(t`Copy`, () => phone.copy(number)),
      ...(offer ? [action(t`Call with Bot`, () => offer(t`Call ${number}`))] : []),
    ],
  };
}

/**
 * One line, in the order it is used, so a link can neither turn its value around nor add
 * paragraphs to a draft.
 */
function oneLine(value: string) {
  return stripDirectionalControls(value)
    .replace(/[\p{Cc}\p{Zl}\p{Zp}]+/gu, " ")
    .trim();
}

/** The text a link holds, with broken encoding as written. */
function decoded(value: string) {
  return oneLine(
    value.replace(/(?:%[\da-f]{2})+/gi, (encoded) => {
      try {
        return decodeURIComponent(encoded);
      } catch {
        return encoded;
      }
    }),
  );
}

/** Opens the phone's event editor, asking for calendar access first where it needs that. */
export async function openEventEditor(
  event: NewEvent,
  calendar: {
    requestCalendarPermissionsAsync: () => Promise<{ granted: boolean }>;
    createEventInCalendarAsync: (event: NewEvent) => Promise<unknown>;
  },
  needsAccess: boolean,
  refused: () => void,
) {
  if (needsAccess && !(await calendar.requestCalendarPermissionsAsync()).granted) return refused();
  await calendar.createEventInCalendarAsync(event);
}

/** Everyone the link writes to, hidden copies too, so none goes unseen. */
function emailRecipients(value: string) {
  // The address reads as one more recipient field; in an email link a plus is a plus.
  const fields = new URLSearchParams(`to=${value.replace("?", "&").replaceAll("+", "%2B")}`);
  return [...fields]
    .flatMap(([name, to]) => (/^(?:to|cc|bcc)$/i.test(name) ? [oneLine(to)] : []))
    .filter(Boolean)
    .join(", ");
}

function newEvent(start: Date, day: string, allDay: boolean, os: string) {
  // Android reads an all-day event as UTC dates up to its end; iOS counts the end date in.
  const utcDay = allDay && os === "android";
  const startDate = utcDay ? new Date(`${day}T00:00:00Z`) : start;
  const hours = utcDay ? 24 : allDay ? 0 : 1;
  return { startDate, endDate: new Date(startDate.getTime() + hours * HOUR_MS), allDay };
}
