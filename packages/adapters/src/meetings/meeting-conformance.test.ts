import type { MeetingJoinRequest, MeetingProvider } from "@rakazo/adapter-kit";
import { serializeError } from "@rakazo/logging";
import { afterEach, describe, expect, it, vi } from "vitest";
import { MeetingEmulator } from "../providers/meeting/emulator/meeting-emulator.js";
import { RecallMeetingProvider } from "../providers/meeting/recall/recall-meeting.js";
import {
  BOT_ID,
  RECORDING_ID,
  RecallMeetingEmulator,
  signedMeetingEvent,
  TRANSCRIPT_ID,
  webhookSecret,
} from "../providers/meeting/recall/recall-meeting-emulator.test-support.js";
import { parseMeetingUrl } from "./meeting-link.js";
import { configuredMeetingMedia } from "./meeting-media-grant.js";
import { configuredMeetingSpaces } from "./meeting-provider.js";

const input: MeetingJoinRequest = {
  sessionId: "meeting-session-123",
  platform: "google_meet",
  meetingUrl: "https://meet.google.com/abc-defg-hij",
  botName: "Atlas · Rakazo",
  expiresAt: new Date("2026-11-19T19:30:00.000Z"),
};
const signal = new AbortController().signal;

function real(
  emulator: Pick<RecallMeetingEmulator, "fetch"> = new RecallMeetingEmulator(),
  prefix: "webhook" | "svix" = "webhook",
) {
  return new RecallMeetingProvider({
    origin: "https://us-east-1.recall.ai",
    apiKey: "fake-key",
    verification: { secret: webhookSecret, prefix },
    fetch: emulator.fetch,
  });
}

it("enables all Spaces only when the operator explicitly asks for them", () => {
  const provider = real();
  expect(configuredMeetingSpaces(provider, { MEETING_SPACE_IDS: " * " })).toBeUndefined();
  expect(configuredMeetingSpaces(provider, {})).toEqual(new Set());
  expect(configuredMeetingSpaces(provider, { MEETING_SPACE_IDS: "space-a, space-b" })).toEqual(
    new Set(["space-a", "space-b"]),
  );
});

describe.each<{ name: string; create(): MeetingProvider }>([
  { name: "meeting emulator", create: () => new MeetingEmulator() },
  { name: "Recall HTTP adapter", create: () => real() },
])("$name conformance", ({ create }) => {
  it("dispatches, correlates, and removes a meet session", async () => {
    const provider = create();
    expect(provider.describe().capabilities.platforms).toContain(input.platform);
    const joined = await provider.join(input, signal);
    expect(joined.sessionId).toBe(input.sessionId);
    expect(await provider.find(input.sessionId, signal)).toMatchObject({
      externalId: joined.externalId,
    });
    await provider.leave(joined.externalId, signal);
  });

  it("names who attended, someone who never spoke included, and leaves out the bot", async () => {
    const provider = create();
    expect(provider.describe().capabilities.attendees).toBe(true);
    const { attendees, complete } = (await provider.downloadAttendees!(RECORDING_ID, signal, {
      selfName: input.botName,
    }))!;
    expect(complete).toBe(true);
    expect(attendees.map(({ name }) => name)).toEqual(["Alex Rivera", "Sam Chen", "Jordan Lee"]);
    expect(attendees.find(({ name }) => name === "Jordan Lee")?.intervals).toEqual([
      { joinedMs: 312_000, leftMs: 1_140_000 },
    ]);
  });
});

describe("Recall transcripts and delivery over the wire emulator", () => {
  it("imports and removes a recording without requesting a duplicate transcript", async () => {
    const emulator = new RecallMeetingEmulator();
    const provider = real(emulator);
    await provider.join(input, signal);
    expect(emulator.requests[0]?.body).toMatchObject({
      meeting_url: input.meetingUrl,
      metadata: { meetingSessionId: input.sessionId },
      recording_config: {
        retention: { type: "timed", hours: 24 },
        video_mixed_layout: "audio_only",
      },
    });
    expect(await provider.requestTranscript(RECORDING_ID, signal)).toEqual({
      id: TRANSCRIPT_ID,
      ready: false,
    });
    expect(await provider.requestTranscript(RECORDING_ID, signal)).toEqual({
      id: TRANSCRIPT_ID,
      ready: true,
    });
    expect(await provider.downloadTranscript(TRANSCRIPT_ID, signal)).toEqual([
      { speaker: "Sam Chen", startMs: 1100, text: "Yes." },
      { speaker: "Alex Rivera", startMs: 2600, text: "Friday." },
    ]);
    await provider.deleteRecording(RECORDING_ID, signal);
    expect(
      emulator.requests.filter(
        ({ method, path }) => method === "POST" && path.includes("create_transcript"),
      ),
    ).toHaveLength(1);
  });

  it("keeps a rejoin as two stays and reads only what attendance needs", async () => {
    const emulator = new RecallMeetingEmulator();
    const { attendees } = (await real(emulator).downloadAttendees(RECORDING_ID, signal, {
      selfName: input.botName,
    }))!;
    expect(attendees.slice(0, 2)).toEqual([
      { name: "Alex Rivera", host: true, intervals: [{ joinedMs: 0 }] },
      {
        name: "Sam Chen",
        intervals: [{ joinedMs: 400, leftMs: 600_000 }, { joinedMs: 640_250 }],
      },
    ]);
  });

  it("reports a partial list rather than inventing a name", async () => {
    const emulator = new RecallMeetingEmulator();
    emulator.participants.push({ id: 104, name: null, is_host: false });
    expect(await real(emulator).downloadAttendees(RECORDING_ID, signal)).toMatchObject({
      complete: false,
    });
  });

  describe("while the provider is still preparing attendance", () => {
    afterEach(() => {
      vi.useRealTimers();
    });

    it("waits for it, since the recording is deleted right after", async () => {
      vi.useFakeTimers();
      const emulator = new RecallMeetingEmulator();
      emulator.participantEventsStatus = "processing";
      const read = real(emulator).downloadAttendees(RECORDING_ID, signal);
      await vi.advanceTimersByTimeAsync(2_000);
      emulator.participantEventsStatus = "done";
      await vi.advanceTimersByTimeAsync(2_000);
      expect((await read)?.attendees.map(({ name }) => name)).toContain("Jordan Lee");
    });

    it("gives up as unknown rather than as nobody attending", async () => {
      vi.useFakeTimers();
      const emulator = new RecallMeetingEmulator();
      emulator.participantEventsStatus = "processing";
      const read = real(emulator).downloadAttendees(RECORDING_ID, signal);
      await vi.advanceTimersByTimeAsync(32_000);
      await expect(read).resolves.toBeNull();
    });
  });

  it.each(["webhook", "svix"] as const)(
    "verifies %s signatures and translates transcript events",
    (prefix) => {
      const provider = real(new RecallMeetingEmulator(), prefix);
      const delivery = signedMeetingEvent(
        {
          event: "transcript.done",
          data: {
            data: { updated_at: "2026-11-19T19:30:00.000Z" },
            bot: { id: BOT_ID, metadata: { meetingSessionId: input.sessionId } },
            recording: { id: RECORDING_ID },
            transcript: { id: TRANSCRIPT_ID },
          },
        },
        prefix,
      );
      expect(provider.verifyWebhook(delivery.raw, delivery.headers)).toMatchObject({
        sessionId: input.sessionId,
        externalId: BOT_ID,
        recordingId: RECORDING_ID,
        transcriptId: TRANSCRIPT_ID,
        status: "processing",
      });
      expect(provider.verifyWebhook(`${delivery.raw} `, delivery.headers)).toBe("invalid");
    },
  );

  it.each([
    ["bot_kicked_from_waiting_room"],
    ["timeout_exceeded_waiting_room"],
    ["call_ended_by_platform_waiting_room_timeout"],
  ])("reports a waiting-room call end (%s) as an admission failure", (subCode) => {
    const provider = real();
    const delivery = signedMeetingEvent({
      event: "bot.call_ended",
      data: {
        data: { updated_at: "2026-11-19T19:30:00.000Z", sub_code: subCode },
        bot: { id: BOT_ID, metadata: { meetingSessionId: input.sessionId } },
      },
    });
    expect(provider.verifyWebhook(delivery.raw, delivery.headers)).toEqual({
      sessionId: input.sessionId,
      externalId: BOT_ID,
      occurredAt: new Date("2026-11-19T19:30:00.000Z"),
      status: "failed",
      error: "admission",
    });
  });

  it.each([[undefined], ["call_ended_by_host"]])(
    "keeps an ordinary call end (%s) as processing",
    (subCode) => {
      const provider = real();
      const delivery = signedMeetingEvent({
        event: "bot.call_ended",
        data: {
          data: { updated_at: "2026-11-19T19:30:00.000Z", sub_code: subCode },
          bot: { id: BOT_ID, metadata: { meetingSessionId: input.sessionId } },
        },
      });
      const observation = provider.verifyWebhook(delivery.raw, delivery.headers);
      expect(observation).toMatchObject({ externalId: BOT_ID, status: "processing" });
      expect(observation).not.toHaveProperty("error");
    },
  );

  it("reports a fatal waiting-room exit as an admission failure", () => {
    const provider = real();
    const delivery = signedMeetingEvent({
      event: "bot.fatal",
      data: {
        data: {
          updated_at: "2026-11-19T19:30:00.000Z",
          sub_code: "waiting_room_timeout",
        },
        bot: { id: BOT_ID, metadata: { meetingSessionId: input.sessionId } },
      },
    });
    expect(provider.verifyWebhook(delivery.raw, delivery.headers)).toMatchObject({
      status: "failed",
      error: "admission",
    });
  });

  it("exposes an unambiguous capacity rejection and retry delay", async () => {
    const emulator = new RecallMeetingEmulator();
    emulator.joinStatus = 507;
    await expect(real(emulator).join(input, signal)).rejects.toMatchObject({
      retryAfterMs: 30_000,
    });
  });
});

describe("Recall leave refusals", () => {
  function providerWithLeaveRefusal(code?: string) {
    const calls: string[] = [];
    const provider = real({
      fetch: async (url, init) => {
        calls.push(`${init?.method} ${new URL(String(url)).pathname}`);
        if (init?.method === "POST") {
          return code
            ? Response.json({ code, detail: "fake-provider-detail" }, { status: 400 })
            : new Response(null, { status: 400 });
        }
        return Response.json({
          id: BOT_ID,
          status_changes: [{ code: "in_call_recording", created_at: "2026-11-19T19:30:00.000Z" }],
        });
      },
    });
    return { provider, calls };
  }

  it("accepts a completed-bot refusal before the bot lookup reflects the shutdown", async () => {
    const { provider, calls } = providerWithLeaveRefusal("cannot_command_completed_bot");
    await expect(provider.leave(BOT_ID, signal)).resolves.toBeUndefined();
    expect(calls).toEqual([`POST /api/v1/bot/${BOT_ID}/leave_call/`, `GET /api/v1/bot/${BOT_ID}/`]);
  });

  it.each([
    ["media_expired", "ended"],
    ["analysis_done", "ended"],
    ["recording_done", "processing"],
  ] as const)(
    "treats Recall terminal status %s as %s instead of throwing on leave refusal",
    async (recallCode, expectedStatus) => {
      const provider = new RecallMeetingProvider({
        origin: "https://us-west-2.recall.ai",
        apiKey: "fake-api-key",
        verification: { secret: "whsec_fake", prefix: "webhook" },
        fetch: async (_url, init) => {
          if (init?.method === "POST") {
            return Response.json(
              { code: "cannot_command_unstarted_bot", detail: "fake-provider-detail" },
              { status: 400 },
            );
          }
          return Response.json({
            id: BOT_ID,
            status_changes: [{ code: recallCode, created_at: "2026-11-19T19:30:00.000Z" }],
          });
        },
      });
      await expect(provider.leave(BOT_ID, signal)).resolves.toMatchObject({
        externalId: BOT_ID,
        status: expectedStatus,
      });
    },
  );

  it.each([
    ["cannot_command_unstarted_bot", "unstarted_bot"],
    ["fake-provider-code", "other_code"],
    [undefined, "unreadable_invalid_or_missing"],
  ])(
    "reports only the safe classification and rechecked status for a leave refusal (%s)",
    async (code, classification) => {
      const { provider } = providerWithLeaveRefusal(code);
      await expect(provider.leave(BOT_ID, signal).catch(serializeError)).resolves.toEqual({
        name: "Error",
        message: "Meeting provider could not remove participant (HTTP 400)",
        stack: expect.any(String),
        cause: {
          name: "Error",
          message: `Meeting leave refusal: ${classification} (follow-up status: joined)`,
          stack: expect.any(String),
        },
      });
    },
  );
});

it("validates common links and preserves Zoom's opaque passcode", () => {
  expect(parseMeetingUrl("https://org.zoom.us/j/123456789?pwd=abc%2Bxyz&foo=1")).toEqual({
    platform: "zoom",
    url: "https://org.zoom.us/j/123456789?pwd=abc%2Bxyz",
    key: "123456789",
  });
  expect(parseMeetingUrl("https://meet.google.com/abc-defg-hij?entry=calendar")).toEqual({
    platform: "google_meet",
    url: input.meetingUrl,
    key: "/abc-defg-hij",
  });
  expect(() => parseMeetingUrl("https://meet.google.com.evil.example/abc-defg-hij")).toThrow(
    "Enter a valid Zoom, Google Meet, or Microsoft Teams link.",
  );
  expect(() => parseMeetingUrl("http://127.0.0.1:8080/j/123456789")).toThrow(
    "Enter a valid Zoom, Google Meet, or Microsoft Teams link.",
  );
});

it("sends a Teams meeting link and its passcode to the provider", async () => {
  const meeting = parseMeetingUrl(
    "https://teams.cloud.microsoft/meet/123456789012?p=fake%2Bpasscode&ref=invite",
  );
  const emulator = new RecallMeetingEmulator();
  const provider = real(emulator);
  expect(provider.describe().capabilities.platforms).toContain(meeting.platform);
  await provider.join(
    {
      ...input,
      platform: meeting.platform,
      meetingUrl: meeting.url,
      mediaUrl: "https://example.test/camera",
    },
    signal,
  );
  expect(emulator.requests[0]?.body).toMatchObject({
    meeting_url: "https://teams.cloud.microsoft/meet/123456789012?p=fake%2Bpasscode",
    variant: { microsoft_teams: "web_4_core" },
  });
});

it("accepts 16-digit Teams meeting IDs", () => {
  expect(
    parseMeetingUrl("https://teams.microsoft.com/meet/1234567890123456?p=fakePasscode"),
  ).toEqual({
    platform: "microsoft_teams",
    url: "https://teams.microsoft.com/meet/1234567890123456?p=fakePasscode",
    key: "1234567890123456",
  });
  expect(() => parseMeetingUrl("https://teams.microsoft.com/meet/123456789012345678901")).toThrow(
    "Enter a valid Zoom, Google Meet, or Microsoft Teams link.",
  );
});

it("preserves Teams meeting context and rejects look-alike or non-meeting links", () => {
  const path = "/l/meetup-join/19%3Ameeting_Fake%2Bthread%40thread.v2/0";
  const context = "%7B%22Tid%22%3A%22fake-tenant%22%7D";
  const invite = `https://teams.microsoft.com${path}?context=${context}`;
  expect(parseMeetingUrl(`${invite}&ref=invite#ignored`)).toEqual({
    platform: "microsoft_teams",
    url: invite,
    key: "19:meeting_Fake+thread@thread.v2",
  });
  const rawPlusInvite = `https://teams.microsoft.com/l/meetup-join/19%3Ameeting_Fake+thread%40thread.v2/0?context=${context}`;
  expect(parseMeetingUrl(rawPlusInvite)).toMatchObject({
    url: rawPlusInvite,
    key: "19:meeting_Fake+thread@thread.v2",
  });
  expect(() => parseMeetingUrl(`https://teams.microsoft.com.example.test${path}`)).toThrow(
    "Enter a valid Zoom, Google Meet, or Microsoft Teams link.",
  );
  expect(() => parseMeetingUrl("https://teams.microsoft.com/download")).toThrow(
    "Enter a valid Zoom, Google Meet, or Microsoft Teams link.",
  );
});

it.each([
  {
    voice: false,
    notice: "Rakazo is capturing audio to create a meeting transcript.",
  },
  {
    voice: true,
    notice:
      "Rakazo is capturing audio to create a meeting transcript. It also processes speech in real time with AI services and may reply aloud when addressed by name.",
  },
])("discloses whether the branded camera has live voice ($voice)", async ({ voice, notice }) => {
  const emulator = new RecallMeetingEmulator();
  const media = configuredMeetingMedia({
    MEETING_PUBLIC_ORIGIN: "https://api.example.test",
    MEETING_SIGNING_KEY: "2a".repeat(32),
    MEETING_LIVE_VOICE: String(voice),
  });
  const join = media?.buildJoin(input);
  expect(join?.liveVoice).toBe(voice);
  expect(new URL(join?.mediaUrl ?? "").hash.split(".")[2]).toBe(voice ? "voice" : "camera");

  await real(emulator).join(join!, signal);
  expect(emulator.requests[0]?.body).toMatchObject({
    variant: { google_meet: "web_4_core" },
    chat: { on_bot_join: { send_to: "everyone", message: notice } },
    output_media: { camera: { kind: "webpage", config: { url: join?.mediaUrl } } },
  });
  const body = emulator.requests[0]?.body;
  if (voice)
    expect(body).toMatchObject({ recording_config: { include_bot_in_recording: { audio: true } } });
  else expect(body).not.toHaveProperty("recording_config.include_bot_in_recording");
});

it("enforces muted and camera-off controls in media grants and Recall bot config", async () => {
  const media = configuredMeetingMedia({
    MEETING_PUBLIC_ORIGIN: "https://api.example.test",
    MEETING_SIGNING_KEY: "2a".repeat(32),
    MEETING_LIVE_VOICE: "true",
  })!;

  const mutedJoin = media.buildJoin({
    ...input,
    safety: {
      muted: true,
      cameraOff: false,
      awaitingTrustConfirmation: false,
      initiatedByRoutine: false,
      trustConfirmed: false,
    },
  });
  expect(mutedJoin.liveVoice).toBe(false);
  expect(new URL(mutedJoin.mediaUrl!).hash.split(".")[2]).toBe("camera");
  const mutedEmulator = new RecallMeetingEmulator();
  await real(mutedEmulator).join(mutedJoin, signal);
  expect(mutedEmulator.requests[0]?.body).not.toHaveProperty("chat");
  expect(mutedEmulator.requests[0]?.body).toHaveProperty("output_media.camera");

  const cameraOffJoin = media.buildJoin({
    ...input,
    safety: {
      muted: false,
      cameraOff: true,
      awaitingTrustConfirmation: false,
      initiatedByRoutine: false,
      trustConfirmed: false,
    },
  });
  expect(cameraOffJoin.mediaUrl).toBeUndefined();
  expect(cameraOffJoin.liveVoice).toBe(false);
  const cameraOffEmulator = new RecallMeetingEmulator();
  await real(cameraOffEmulator).join(
    {
      ...cameraOffJoin,
      mediaUrl: "https://api.example.test/api/meetings/media#fake",
      liveVoice: true,
    },
    signal,
  );
  expect(cameraOffEmulator.requests[0]?.body).not.toHaveProperty("output_media");
  expect(cameraOffEmulator.requests[0]?.body).not.toHaveProperty("variant");
  expect(cameraOffEmulator.requests[0]?.body).toHaveProperty("chat.on_bot_join");
});
