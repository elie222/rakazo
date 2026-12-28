import assert from "node:assert/strict";
import type { PrismaClient } from "@rakazo/db";
import { rpc } from "../screenshots/ios-screenshot-seed.js";
import { asSystem } from "../system-db.js";
import type { AccessDriver } from "./access.js";

export async function verifyMeetings(
  { click, has, shown, shot }: AccessDriver,
  apiUrl: string,
  headers: Record<string, string>,
  botId: string,
  client: PrismaClient,
) {
  const prisma = asSystem(client, "Blood Bot meeting fixture");
  const { userId, spaceId } = await rpc<{ userId: string; spaceId: string }>(apiUrl, headers, "me");
  const { authorizationUrl, state } = await rpc<{ authorizationUrl: string; state: string }>(
    apiUrl,
    headers,
    "meetingCalendar/begin",
    { botId, client: "web" },
  );
  const link = new URL(authorizationUrl);
  assert.equal(link.origin, "http://127.0.0.1:5173");
  await rpc(apiUrl, headers, "meetingCalendar/complete", {
    state,
    code: link.searchParams.get("code"),
  });
  const session = await prisma.meetingSession.create({
    data: {
      userId,
      spaceId,
      botId,
      provider: "emulator",
      platform: "google_meet",
      status: "ready",
      expiresAt: new Date(Date.now() + 86400000),
      transcript: JSON.stringify([
        { speaker: "Sam", startMs: 0, text: "Let’s review the launch checklist." },
        {
          speaker: "Alex",
          startMs: 72000,
          text: "The new build is ready. I’ll send the release notes on Friday.",
        },
      ]),
    },
  });
  await click("Sign in with demo account", () => has("Chat details"));
  await click("Chat details", () => has("Meetings"));
  await click("Meetings", () => has("View transcript"));
  await shot("meeting-history");
  await click("Upcoming meetings", () => has("Design review, Choose"));
  await shot("meeting-calendar");
  await click("Disconnect calendar", () => has("Confirm: Disconnect calendar"));
  await click("Cancel", () => has("Disconnect calendar"));
  await click("Join all eligible meetings", () => has("Confirm: Join all meetings"));
  await click("Cancel", () => has("Join all eligible meetings"));
  await click("Design review, Choose", () => has("Join this series"));
  await shot("meeting-options");
  await click("Join this series", () => has("Design review, Scheduled"));
  await click("Design review, Scheduled", () => has("Skip this meeting"));
  await click("Account menu", () => has("Switch appearance"));
  await click("Switch appearance", () => !has("Sign out") && has("Skip this meeting"));
  await shot("meeting-series-dark");
  await click("Skip this meeting", () => has("Design review, Skipped"));
  await shot("meeting-skipped-dark");
  await click("Design review, Scheduled", () => has("Stop joining this series"));
  await click("Stop joining this series", () => has("Design review, Choose"));
  await click("Launch planning, Choose", () => has("Join this meeting"));
  assert(!has("Join this series"));
  await click("Join this meeting", () => has("Launch planning, Scheduled"));
  await click("Account menu", () => has("Switch appearance"));
  await click("Switch appearance", () => !has("Sign out") && has("Launch planning, Scheduled"));
  assert.equal(
    await prisma.meetingCalendarRule.count({ where: { botId, shareTranscript: true } }),
    1,
  );
  await click("Join all eligible meetings", () => has("Confirm: Join all meetings"));
  await click("Confirm: Join all meetings", () => has("Join all eligible meetings"));
  assert.equal(await prisma.meetingCalendarRule.count({ where: { scope: "calendar", botId } }), 1);
  await click("Join all eligible meetings", () => has("Confirm: Stop auto-join"));
  await click("Confirm: Stop auto-join", () => has("Join all eligible meetings"));
  assert.equal(await prisma.meetingCalendarRule.count({ where: { scope: "calendar", botId } }), 0);
  await click("Disconnect calendar", () => has("Confirm: Disconnect calendar"));
  await click("Confirm: Disconnect calendar", () => shown("Connect your calendar"));
  await click("Back", () => has("View transcript"));
  await click("View transcript", () => shown("release notes") && has("Delete transcript"));
  await shot("meeting-transcript");
  await click("Share transcript with Space", () => has("Cancel"));
  await click("Cancel", () => !has("Cancel"));
  assert.equal(
    (await prisma.meetingSession.findUniqueOrThrow({ where: { id: session.id } })).shareTranscript,
    false,
  );
  await click("Delete transcript", () => has("Confirm: Delete transcript"));
  await click(
    "Confirm: Delete transcript",
    () =>
      !has("View transcript") &&
      !has("Delete transcript") &&
      !shown("Saving…") &&
      !shown("Loading…"),
  );
  assert.equal(
    await prisma.meetingSession.count({
      where: { id: session.id, status: "ended", transcript: null },
    }),
    1,
  );
}
