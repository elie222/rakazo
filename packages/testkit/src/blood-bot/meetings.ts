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
