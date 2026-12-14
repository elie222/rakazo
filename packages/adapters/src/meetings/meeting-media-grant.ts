import { createHmac } from "node:crypto";
import type { MeetingJoinRequest } from "@rakazo/adapter-kit";
import type { MeetingSessionSafety } from "@rakazo/contracts";
import { MeetingSessionSafetySchema } from "@rakazo/contracts";
import { meetingSafetyCapabilities } from "@rakazo/core";
import { resolveMeetingSigningKey } from "@rakazo/core/node/secrets-guard";
import { readJsonColumn } from "@rakazo/db";

export const MEETING_MEDIA_PATH = "/api/meetings/media";

export function readMeetingSessionSafety(
  sessionId: string,
  raw: unknown,
): MeetingSessionSafety | undefined {
  if (raw == null) return undefined;
  return (
    readJsonColumn<MeetingSessionSafety | null>(
      MeetingSessionSafetySchema,
      raw,
      { table: "meeting_sessions", column: "safety", id: sessionId },
      { fallback: null },
    ) ?? undefined
  );
}

export function meetingMediaSignature(signingSecret: string, value: string) {
  return createHmac("sha256", signingSecret)
    .update(`meeting-media/v2\0${value}`)
    .digest("base64url");
}

export function meetingMediaPageUrl(
  { publicOrigin, signingSecret }: { publicOrigin: string; signingSecret: string },
  sessionId: string,
  expiresAt: Date,
  voice: boolean,
) {
  const url = new URL(MEETING_MEDIA_PATH, publicOrigin);
  const grant = `${sessionId}.${expiresAt.getTime()}.${voice ? "voice" : "camera"}`;
  url.hash = `${grant}.${meetingMediaSignature(signingSecret, grant)}`;
  return url.href;
}

export function configuredMeetingMedia(source = process.env) {
  const configured = source.MEETING_PUBLIC_ORIGIN?.trim();
  if (!configured) return undefined;
  const origin = URL.parse(configured);
  if (origin?.protocol !== "https:" || origin.href !== `${origin.origin}/`) {
    throw new Error("MEETING_PUBLIC_ORIGIN must be a public HTTPS origin");
  }
  const options = { publicOrigin: origin.origin, signingSecret: resolveMeetingSigningKey(source) };
  const voice = source.MEETING_LIVE_VOICE === "true";
  return {
    ...options,
    voice,
    buildJoin(input: MeetingJoinRequest) {
      const caps = meetingSafetyCapabilities(input.safety);
      if (!caps.allowCamera) return { ...input, liveVoice: false, mediaUrl: undefined };
      const effectiveVoice = voice && caps.allowVoice;
      return {
        ...input,
        liveVoice: effectiveVoice,
        mediaUrl: meetingMediaPageUrl(options, input.sessionId, input.expiresAt, effectiveVoice),
      };
    },
  };
}
