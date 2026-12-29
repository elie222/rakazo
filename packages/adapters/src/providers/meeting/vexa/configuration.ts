import { retry } from "@rakazo/core";
import type { PrismaClient } from "@rakazo/db";
import { LeaseHeldError, withLease } from "@rakazo/db";
import type { WithVexaRoom } from "./vexa-meeting.js";
import { VexaMeetingProvider } from "./vexa-meeting.js";

const ROOM_LEASE_MS = 10_000;
const ROOM_RETRY_MS = 500;

/** Settings for features this provider lacks. Refused at startup rather than silently ignored. */
const UNSUPPORTED_SETTINGS = [
  "MEETING_PUBLIC_ORIGIN",
  "MEETING_LIVE_VOICE",
  "MEETING_CALENDAR_PROVIDER",
  "MEETING_CALENDAR_CLIENT_ID",
  "MEETING_CALENDAR_CLIENT_SECRET",
  "MEETING_CALENDAR_WEBHOOK_SECRET",
];

export function configuredVexaMeeting(source: NodeJS.ProcessEnv, prisma?: PrismaClient) {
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
  if (!prisma) throw new Error("The vexa meeting provider needs the database");
  return new VexaMeetingProvider({
    baseUrl: url.href.replace(/\/*$/, "/"),
    apiKey,
    webhookSecret,
    withRoom: roomLease(prisma),
  });
}

/** Held for one or two provider requests. Waiting outlasts the lease of a process that died. */
function roomLease(prisma: PrismaClient): WithVexaRoom {
  return (room, signal, work) =>
    retry(
      () =>
        withLease(prisma, `meeting-room:vexa:${room}`, { ttlMs: ROOM_LEASE_MS, signal }, (held) =>
          work(held.signal),
        ),
      {
        attempts: 2 + ROOM_LEASE_MS / ROOM_RETRY_MS,
        delayMs: ROOM_RETRY_MS,
        retryable: (error) => error instanceof LeaseHeldError,
        signal,
      },
    );
}
