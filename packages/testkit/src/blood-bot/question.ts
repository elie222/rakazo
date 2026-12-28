import assert from "node:assert/strict";
import { createSealedBoxKey } from "@rakazo/core/node/sealed-box";
import type { PrismaClient } from "@rakazo/db";
import { createThreadMessage, runAsSystem, takeToolQuestionAnswer } from "@rakazo/db";

// Stand in for the connected app while the model emulator holds the reply open.
export async function seedQuestion(prisma: PrismaClient, botId: string) {
  const key = createSealedBoxKey();
  const ref = await runAsSystem("Blood Bot local tool question", async () => {
    const {
      id: runId,
      threadId,
      spaceId,
    } = await prisma.run.findFirstOrThrow({
      where: { botId, status: "running" },
      select: { id: true, threadId: true, spaceId: true },
    });
    const { id: messageId } = await createThreadMessage(prisma, {
      threadId,
      botId,
      runId,
      role: "bot",
      markUnread: false,
      blocks: [
        {
          kind: "tool_question",
          status: "pending",
          publicKey: key.publicKey,
          expiresAt: new Date(Date.now() + 60_000).toISOString(),
          question: {
            source: "Calendar",
            message: "When should I schedule the hike?",
            fields: [
              {
                type: "choice",
                name: "day",
                label: "Day",
                required: true,
                options: [
                  { value: "sat", label: "Saturday" },
                  { value: "sun", label: "Sunday" },
                ],
              },
            ],
          },
        },
      ],
    });
    return { threadId, spaceId, messageId };
  });
  return async () => {
    const { answer } = await runAsSystem("Blood Bot local tool answer", () =>
      takeToolQuestionAnswer(prisma, ref, { expire: false }),
    );
    assert(answer?.action === "accept" && answer.sealedValues);
    assert.deepEqual(JSON.parse(key.open(answer.sealedValues)!), { day: "sat" });
  };
}
