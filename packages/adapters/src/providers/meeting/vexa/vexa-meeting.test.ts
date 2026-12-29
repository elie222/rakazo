import type { MeetingJoinRequest } from "@rakazo/adapter-kit";
import { MeetingJoinRejected } from "@rakazo/adapter-kit";
import type { PrismaClient } from "@rakazo/db";
import { describe, expect, it } from "vitest";
import { configuredMeetingProviders } from "../../../meetings/meeting-provider.js";
import {
  signedVexaEvent,
  VexaMeetingEmulator,
  vexaProvider,
} from "./vexa-meeting-emulator.test-support.js";

const input: MeetingJoinRequest = {
  sessionId: "meeting-session-123",
  platform: "google_meet",
  meetingUrl: "https://meet.google.com/abc-defg-hij",
  botName: "Atlas · Rakazo",
  expiresAt: new Date("2026-11-19T19:30:00.000Z"),
};
const signal = new AbortController().signal;

function setup() {
  const emulator = new VexaMeetingEmulator();
  return { emulator, provider: vexaProvider(emulator) };
}

describe("Vexa joins", () => {
  it("asks for a disclosed, unrecorded bot and imports its transcript once the call ends", async () => {
    const { emulator, provider } = setup();
    const { externalId, status } = await provider.join(input, signal);
    expect(status).toBe("joining");
    expect(emulator.requests.at(-1)).toMatchObject({
      path: "bots",
      body: {
        meeting_url: input.meetingUrl,
        chat_notice: expect.stringContaining("capturing audio"),
        chat_notice_first: true,
        transcribe_enabled: true,
        recording_enabled: false,
      },
    });
    expect(await provider.requestTranscript(externalId, signal)).toMatchObject({ ready: false });

    const { raw, headers } = signedVexaEvent("meeting.completed", emulator.finish());
    expect(provider.verifyWebhook(raw, headers)).toMatchObject({
      externalId,
      sessionId: input.sessionId,
      status: "processing",
      recordingId: externalId,
    });
    const { id, ready } = await provider.requestTranscript(externalId, signal);
    expect(ready).toBe(true);
    expect(await provider.downloadTranscript(id, signal)).toEqual([
      { speaker: "Sam Chen", startMs: 1100, text: "Yes." },
      { speaker: "Alex Rivera", startMs: 2600, text: "Friday." },
      { speaker: "Unknown speaker", startMs: 3000, text: "Agreed." },
    ]);
    await provider.deleteRecording(externalId, signal);
    expect(await provider.get(externalId, signal)).toBeNull();
    await expect(provider.deleteRecording(externalId, signal)).resolves.toBeUndefined();
  });

  it("finds a bot whose create response was lost", async () => {
    const { emulator, provider } = setup();
    emulator.botFailure = { status: 504, created: true };
    const error = await provider.join(input, signal).catch((error: unknown) => error);
    expect(error).not.toBeInstanceOf(MeetingJoinRejected);
    expect(await provider.find(input.sessionId, signal)).toMatchObject({
      externalId: String(emulator.rows[0]!.id),
      status: "joining",
    });
  });

  it("does not take a plan without a bot for a join, and frees its room", async () => {
    const { emulator, provider } = setup();
    emulator.botFailure = { status: 503, created: false };
    await expect(provider.join(input, signal)).rejects.toThrow("HTTP 503");
    expect(await provider.find(input.sessionId, signal)).toMatchObject({
      status: "failed",
      error: "join",
    });
    expect(await provider.find(input.sessionId, signal)).toBeNull();
    await expect(provider.join(input, signal)).resolves.toMatchObject({ status: "joining" });
  });

  it("rejects a second bot in the same room and leaves the first alone", async () => {
    const { emulator, provider } = setup();
    await provider.join(input, signal);
    await expect(
      provider.join({ ...input, sessionId: "meeting-session-456" }, signal),
    ).rejects.toBeInstanceOf(MeetingJoinRejected);
    expect(emulator.rows.map(({ status }) => status)).toEqual(["requested"]);
  });

  it("retries later when the account has no free bot", async () => {
    const { emulator, provider } = setup();
    emulator.botFailure = { status: 429, created: false };
    await expect(provider.join(input, signal)).rejects.toMatchObject({ retryAfterMs: 30_000 });
    expect(emulator.rows).toEqual([]);
  });
});

it("does not stop a later bot in the same room when leaving a finished meeting", async () => {
  const { emulator, provider } = setup();
  const first = await provider.join(input, signal);
  emulator.finish();
  const second = await provider.join({ ...input, sessionId: "meeting-session-456" }, signal);
  expect(await provider.leave(first.externalId, signal)).toMatchObject({ status: "processing" });
  expect(await provider.get(second.externalId, signal)).toMatchObject({ status: "joining" });
  expect(await provider.leave(second.externalId, signal)).toBeUndefined();
  expect(emulator.rows.at(-1)?.status).toBe("stopping");
});

it("does not stop a bot that joins the room while an earlier meeting is being left", async () => {
  const emulator = new VexaMeetingEmulator();
  const held = new Map<string, Promise<void>>();
  let contended = () => {};
  const waiting = new Promise<void>((resolve) => {
    contended = resolve;
  });
  const provider = vexaProvider(emulator, async (room, signal, work) => {
    const busy = held.get(room);
    if (busy) {
      contended();
      await busy;
    }
    const run = work(signal);
    held.set(
      room,
      run.then(
        () => {},
        () => {},
      ),
    );
    return run.finally(() => held.delete(room));
  });
  const first = await provider.join(input, signal);
  let second: ReturnType<typeof provider.join> | undefined;
  emulator.beforeStop = async () => {
    emulator.finish();
    second = provider.join({ ...input, sessionId: "meeting-session-456" }, signal);
    await Promise.race([second, waiting]);
  };
  await provider.leave(first.externalId, signal);
  const { externalId } = await second!;
  expect(await provider.get(externalId, signal)).toMatchObject({ status: "joining" });
});

it("reports a bot that left because its notice could not be posted as a failed join", async () => {
  const { emulator, provider } = setup();
  const { externalId } = await provider.join(input, signal);
  const row = emulator.finish("completed", {
    completion_reason: "stopped",
    reason: "chat_notice_not_posted",
  });
  const failed = { status: "failed", error: "join" };
  const { raw, headers } = signedVexaEvent("meeting.completed", row);
  expect(provider.verifyWebhook(raw, headers)).toMatchObject(failed);
  expect(await provider.requestTranscript(externalId, signal)).toMatchObject({ ready: false });
});

it.each([
  [{ completion_reason: "awaiting_admission_timeout" }, { status: "failed", error: "admission" }],
  [{ completion_reason: "join_failure" }, { status: "failed", error: "join" }],
  [{ completion_reason: "stopped" }, { status: "ended" }],
  [{ completion_reason: "join_failure", failure_stage: "active" }, { status: "processing" }],
])("reports a bot that failed with %o", async (data, expected) => {
  const { emulator, provider } = setup();
  await provider.join(input, signal);
  const { raw, headers } = signedVexaEvent("bot.failed", emulator.finish("failed", data));
  expect(provider.verifyWebhook(raw, headers)).toMatchObject(expected);
});

it("rejects forged and stale webhooks and ignores events without a meeting ID", async () => {
  const { emulator, provider } = setup();
  await provider.join(input, signal);
  const row = emulator.finish();
  const { raw, headers } = signedVexaEvent("meeting.completed", row);
  expect(provider.verifyWebhook(`${raw} `, headers)).toBe("invalid");
  expect(provider.verifyWebhook(raw, new Headers())).toBe("invalid");
  const stale = signedVexaEvent("meeting.completed", row, Date.now() - 6 * 60_000);
  expect(provider.verifyWebhook(stale.raw, stale.headers)).toBe("invalid");
  const change = signedVexaEvent("meeting.status_change", {
    connection_id: "c1",
    status: "active",
  });
  expect(provider.verifyWebhook(change.raw, change.headers)).toBe("ignored");
});

describe("Vexa configuration", () => {
  const env = {
    MEETING_PROVIDER: "vexa",
    MEETING_API_URL: "http://vexa-gateway:8000",
    MEETING_API_KEY: "fake-key",
    MEETING_WEBHOOK_SECRET: "fake-secret",
    MEETING_LIVE_VOICE: "false",
  };

  it("offers meetings without a calendar", async () => {
    const { meeting, calendar } = await configuredMeetingProviders(
      env,
      undefined,
      {} as PrismaClient,
    );
    expect(meeting?.describe().id).toBe("vexa");
    expect(calendar).toBeUndefined();
  });

  it.each([
    [{ MEETING_LIVE_VOICE: "true" }, "Unset MEETING_LIVE_VOICE"],
    [{ MEETING_PUBLIC_ORIGIN: "https://api.example.test" }, "Unset MEETING_PUBLIC_ORIGIN"],
    [{ MEETING_CALENDAR_PROVIDER: "caldav" }, "Unset MEETING_CALENDAR_PROVIDER"],
    [{ MEETING_API_URL: "" }, "needs an API URL"],
    [{ MEETING_API_URL: "https://user:pass@vexa.example.test" }, "needs an API URL"],
  ])("refuses to start with %o", async (override, message) => {
    await expect(configuredMeetingProviders({ ...env, ...override })).rejects.toThrow(message);
  });
});
