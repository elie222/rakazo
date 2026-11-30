import type { MessageBlock } from "@rakazo/contracts";
import { describe, expect, it } from "vitest";
import { peerApprovalNotice } from "./peer-approval-notice.js";

const run = { id: "run-1", threadId: "thread-1", botId: "scout" };

function notice(blocks: MessageBlock[]) {
  const prisma = { message: { findMany: async () => [{ id: "card-1", blocks }] } };
  return peerApprovalNotice(prisma as never, run, "effect-1");
}

describe("peer approval notice", () => {
  it("repeats the card's title and plain answers for the requester's chat", async () => {
    await expect(
      notice([
        {
          kind: "ask",
          text: "Run npm test",
          approvalEffectId: "effect-1",
          status: "pending",
          actions: [
            { id: "allow", label: "Allow once" },
            { id: "always", label: "Always allow this tool" },
            { id: "deny", label: "Deny" },
          ],
        },
      ]),
    ).resolves.toEqual({
      botId: "scout",
      runId: "run-1",
      messageId: "card-1",
      title: "Run npm test",
      actions: [
        { id: "allow", label: "Allow once" },
        { id: "always", label: "Always allow this tool" },
        { id: "deny", label: "Deny" },
      ],
      status: "pending",
    });
  });

  it("leaves out a card that is answered by editing it", async () => {
    await expect(
      notice([
        {
          kind: "ask",
          text: "Update my instructions",
          approvalEffectId: "effect-1",
          status: "pending",
          instructionUpdate: { botId: "scout", before: "a", after: "b", reason: "c" },
          actions: [
            { id: "allow", label: "Apply" },
            { id: "deny", label: "Dismiss" },
          ],
        },
      ]),
    ).resolves.toBeUndefined();
  });
});
