import { expect, it } from "vitest";
import { resolveInboundThread } from "./bot-mail-threading.js";

it("prefers the recipient even when several rows match the CC thread first", async () => {
  const rows = [
    { id: "second", threadId: "second" },
    { id: "reply", threadId: "second" },
    { id: "first", threadId: "first" },
  ];
  const prisma = {
    botEmailMessage: {
      findMany: async ({ take }: { take: number }) => rows.slice(0, take),
      findFirst: async ({ where }: { where: { OR: [{ threadId: string }, { id: string }] } }) =>
        rows.find((row) => row.threadId === where.OR[0].threadId || row.id === where.OR[1].id),
    },
  } as unknown as Parameters<typeof resolveInboundThread>[0];
  await expect(
    resolveInboundThread(prisma, {
      botId: "bot",
      recipient: "bot+t.first@example.test",
      cc: ["bot+t.second@example.test"],
      domain: "example.test",
      messageId: null,
      references: [],
    }),
  ).resolves.toBe("first");
});
