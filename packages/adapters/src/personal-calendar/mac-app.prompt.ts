import type { CalendarResponse, NativeDeviceOperation } from "@rakazo/contracts";
import { nativeDeviceApp } from "@rakazo/contracts";

const errors = {
  location: {
    denied: "Location Services is off for Rakazo on the Mac.",
    cancelled: "The owner chose not to share their location.",
    unavailable: "The location is unavailable in this run.",
    unsupported:
      "The location is only available when the owner sends the message from the desktop app on a Mac.",
    expired:
      "The Mac did not respond before the request expired. Ask the owner to open this chat in the desktop app and send a new message to try again.",
    uncertain: "The location is unavailable in this run.",
  },
  contacts: {
    denied: "Contacts access was denied on the Mac.",
    cancelled: "The owner cancelled this contacts search.",
    unavailable: "Contacts are unavailable in this run.",
    unsupported:
      "Contacts work only in a private chat sent from the desktop app on the owner's Mac.",
    expired:
      "The Mac did not respond before the contacts request expired. Ask the owner to open this chat in the desktop app and send a new message to try again.",
    uncertain: "The contacts search did not finish. Try again.",
  },
  mail: {
    denied: "Access to Mail was denied on the Mac.",
    cancelled: "The owner cancelled this Mail request.",
    unavailable: "Mail or that message is unavailable in this run.",
    unsupported:
      "Mail is only available when the owner sends the message from the desktop app on a Mac.",
    expired:
      "The Mac did not respond before the request expired. Ask the owner to open this chat in the desktop app and send a new message to try again.",
    uncertain: "The draft may have been saved. Ask the owner to check their drafts.",
  },
  notes: {
    denied: "Access to Notes was denied on the Mac.",
    cancelled: "The owner cancelled this Notes request.",
    unavailable: "Notes or that note is unavailable in this run.",
    unsupported:
      "Notes is only available when the owner sends the message from the desktop app on a Mac.",
    expired:
      "The Mac did not respond before the request expired. Ask the owner to open this chat in the desktop app and send a new message to try again.",
    uncertain: "The note may have been saved. Search for it before creating another.",
  },
  messages: {
    denied:
      "macOS refused Rakazo access to Messages. Ask the owner to turn on Rakazo under Full Disk Access, and under Automation to send, in System Settings, Privacy & Security.",
    cancelled: "The owner cancelled this on their Mac.",
    unavailable:
      "Messages is unavailable in this run. It works only in a private chat the owner wrote from the desktop app on a Mac.",
    unsupported:
      "Messages is unavailable in this run. It works only in a private chat the owner wrote from the desktop app on a Mac.",
    expired:
      "The Mac did not respond in time. Ask the owner to open this chat in the desktop app on their Mac and send a new message to try again.",
    uncertain: "The text may have been sent. Read that chat before sending it again.",
  },
  alarms: {
    denied: "The owner has not allowed Rakazo to set alarms. They can allow it in iPhone Settings.",
    cancelled: "The owner cancelled this on their phone.",
    unavailable:
      "No alarm or timer with that id, name and time or length is set on this phone, or alarms are unavailable. Check list_alarms.",
    unsupported:
      "This phone cannot do that. Alarms and timers need iOS 26.1 or later, or an Android Clock app. Only an iPhone can list or cancel them.",
    expired:
      "The phone did not answer in time. Tell the owner so, and do not ask again in this turn. To try again, they can update the Rakazo app if it is old, open this chat in it and send a new message.",
    uncertain:
      "The change may have been made. Before trying again, use list_alarms on an iPhone or ask the owner to check their Clock app on Android.",
  },
};
export function macAppFailure(
  operation: NativeDeviceOperation,
  status: Exclude<CalendarResponse["status"], "ok">,
) {
  const app = nativeDeviceApp(operation);
  return app ? errors[app][status] : "Unavailable";
}

export function alarmDay(ringsOn: string) {
  return `By the phone's clock this rings on ${ringsOn}. Tell the owner that date, even if you expected another: the phone can be in another time zone, or the time passed before they approved.`;
}

export const LOCATION_INPUT_UNAVAILABLE =
  "Do not send or save one-time location coordinates. Use a place name or ask the owner which area to use.";
