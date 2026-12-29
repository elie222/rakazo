import { VexaMeetingProvider } from "./vexa-meeting.js";

/** Settings for features this provider lacks. Refused at startup rather than silently ignored. */
const UNSUPPORTED_SETTINGS = [
  "MEETING_PUBLIC_ORIGIN",
  "MEETING_LIVE_VOICE",
  "MEETING_CALENDAR_PROVIDER",
  "MEETING_CALENDAR_CLIENT_ID",
  "MEETING_CALENDAR_CLIENT_SECRET",
  "MEETING_CALENDAR_WEBHOOK_SECRET",
];

export function configuredVexaMeeting(source: NodeJS.ProcessEnv) {
  const unsupported = UNSUPPORTED_SETTINGS.filter((name) => {
    const value = source[name]?.trim();
    return value && value !== "false";
  });
  if (unsupported.length) {
    throw new Error(
      `The vexa meeting provider has no branded camera, live voice, or calendar. Unset ${unsupported.join(", ")}`,
    );
  }
  const apiKey = source.MEETING_API_KEY?.trim();
  const webhookSecret = source.MEETING_WEBHOOK_SECRET?.trim();
  const url = URL.parse(source.MEETING_API_URL?.trim() ?? "");
  if (
    !apiKey ||
    !webhookSecret ||
    (url?.protocol !== "https:" && url?.protocol !== "http:") ||
    url.username ||
    url.password ||
    url.search ||
    url.hash
  ) {
    throw new Error("The meeting provider needs an API URL, API key, and webhook signing secret");
  }
  return new VexaMeetingProvider({
    baseUrl: url.href.replace(/\/*$/, "/"),
    apiKey,
    webhookSecret,
  });
}
