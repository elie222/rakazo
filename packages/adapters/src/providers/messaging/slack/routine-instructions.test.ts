import type { Actor } from "@rakazo/contracts";
import type { PrismaClient } from "@rakazo/db";
import { expect, it, vi } from "vitest";
import { displaySlackRoutineInstructions } from "./routine-instructions.js";

const actor = { userId: "viewer", spaceId: "space" } as Actor;

function setup(workspaces = [{ id: "install", workspaceId: "T123" }]) {
  const installations = vi.fn().mockResolvedValue(workspaces);
  const channels = vi
    .fn()
    .mockResolvedValue([{ externalKey: "install:C456", displayName: "reports" }]);
  const people = vi.fn().mockResolvedValue({ senderName: "Maya Chen" });
  const prisma = {
    messagingInstallation: { findMany: installations },
    externalConversation: { findMany: channels },
    externalMessage: { findFirst: people },
  } as unknown as PrismaClient;
  return { prisma, installations, channels, people };
}

it("keeps the stored prompt as-is and uses only the viewer's observed names in this bot and Space", async () => {
  const { prisma, installations, channels, people } = setup();
  const prompt = "Ask <@U123> in <#C456>. Leave <#G789> alone.";
  const rows = [
    { id: "own", userId: actor.userId, prompt },
    { id: "shared", userId: "teammate", prompt },
  ];
  expect(await displaySlackRoutineInstructions(prisma, actor, "bot", rows)).toEqual(
    new Map([["own", "Ask @Maya Chen in #reports. Leave <#G789> alone."]]),
  );
  expect(rows[0]?.prompt).toBe(prompt);
  const scope = { provider: "slack", userId: "viewer", spaceId: "space", botId: "bot" };
  expect(installations).toHaveBeenCalledWith(expect.objectContaining({ where: scope }));
  const visibleConversation = {
    ...scope,
    workspaceId: "T123",
    thread: { isNot: null },
    bot: { userId: "viewer", archivedAt: null },
  };
  expect(channels).toHaveBeenCalledWith(
    expect.objectContaining({
      where: { ...visibleConversation, externalKey: { in: ["install:C456", "install:G789"] } },
    }),
  );
  expect(people).toHaveBeenCalledWith(
    expect.objectContaining({
      where: expect.objectContaining({
        senderId: "T123:U123",
        threadMessageId: { not: null },
        externalConversation: { ...visibleConversation, externalKey: { startsWith: "install:" } },
      }),
    }),
  );
});

it("uses an existing label without fetching, leaving mismatched references and non-Slack text alone", async () => {
  const { prisma, installations } = setup();
  const prompt =
    "Ask <@U123|Maya> in <#C456|#reports>, not <@C456|X>; see <https://example.test|help>.";
  expect(
    await displaySlackRoutineInstructions(prisma, actor, "bot", [
      { id: "r", userId: "teammate", prompt },
    ]),
  ).toEqual(
    new Map([["r", "Ask @Maya in #reports, not <@C456|X>; see <https://example.test|help>."]]),
  );
  expect(installations).not.toHaveBeenCalled();
});

it("does not guess which workspace an unlabelled mention belongs to", async () => {
  const { prisma, channels, people } = setup([
    { id: "install", workspaceId: "T123" },
    { id: "other", workspaceId: "T234" },
  ]);
  const rows = [{ id: "r", userId: actor.userId, prompt: "Ask <@U123> in <#C456>." }];
  expect(await displaySlackRoutineInstructions(prisma, actor, "bot", rows)).toEqual(new Map());
  expect(channels).not.toHaveBeenCalled();
  expect(people).not.toHaveBeenCalled();
});

it.each(["unmirrored", "pruned"])("keeps an %s sender's mention literal", async () => {
  const { prisma, people } = setup();
  // An inbound observation can outlive the visible transcript row. The database must filter
  // these rows even though their old names and the parent conversation are still present.
  people.mockImplementation(async ({ where }) =>
    where.threadMessageId?.not === null ? null : { senderName: "Not in transcript" },
  );
  const rows = [
    {
      id: "r",
      userId: actor.userId,
      prompt: "Ask <@U123> in <#C456>.",
    },
  ];
  expect(await displaySlackRoutineInstructions(prisma, actor, "bot", rows)).toEqual(
    new Map([["r", "Ask <@U123> in #reports."]]),
  );
});
