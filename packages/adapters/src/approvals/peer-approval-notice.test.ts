import { MessageBlock } from "@rakazo/contracts";
import { describe, expect, it } from "vitest";
import { buildApprovalAskBlock } from "./approval-ask.js";
import { peerApprovalNotice } from "./peer-approval-notice.js";

const run = { id: "run-1", threadId: "thread-1", botId: "scout", userId: "user-1" };

function notice(blocks: MessageBlock[], toolName?: string) {
  const prisma = { message: { findMany: async () => [{ id: "card-1", blocks }] } };
  return peerApprovalNotice(prisma as never, run, "effect-1", toolName);
}

describe("peer approval notice", () => {
  it("repeats the card's title, detail and plain answers for the requester's chat", async () => {
    await expect(
      notice([
        {
          kind: "ask",
          text: "Run npm test",
          detail: "npm test --run",
          detailFormat: "code",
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
      userId: "user-1",
      messageId: "card-1",
      title: "Run npm test",
      detail: "npm test --run",
      detailFormat: "code",
      actions: [
        { id: "allow", label: "Allow once" },
        { id: "always", label: "Always allow this tool" },
        { id: "deny", label: "Deny" },
      ],
      status: "pending",
    });
  });

  it("keeps what each answer does, so a stored notice still says Created or Cancelled", async () => {
    const approval = await notice([
      {
        kind: "ask",
        text: "Create the space Design?",
        approvalEffectId: "effect-1",
        status: "pending",
        actions: [
          { id: "allow", label: "Create", outcome: "created" },
          { id: "deny", label: "Cancel", outcome: "cancelled" },
        ],
      },
    ]);
    const stored = MessageBlock.parse({
      kind: "bot_message_received",
      fromBotId: "scout",
      fromBotName: "Scout",
      text: "Paused until the user responds in my chat",
      approval,
    });
    expect(stored.kind === "bot_message_received" && stored.approval?.actions).toEqual([
      { id: "allow", label: "Create", outcome: "created" },
      { id: "deny", label: "Cancel", outcome: "cancelled" },
    ]);
  });

  it("leaves out a card that shows what it approves only in its own chat", async () => {
    await expect(
      notice([
        {
          kind: "ask",
          text: "Allow purchases on this site?",
          approvalEffectId: "effect-1",
          status: "pending",
          site: "shop.example.test",
          actions: [
            { id: "allow", label: "Allow once" },
            { id: "always", label: "Always allow this site" },
            { id: "deny", label: "Deny" },
          ],
        },
      ]),
    ).resolves.toBeUndefined();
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

  it("leaves out child instruction and settings approvals even when built as plain summary cards", async () => {
    const childInstructions = buildApprovalAskBlock("effect-1", "set_child_instructions", {}, [], {
      summary: { title: "Update Planner's instructions", lines: ["Follow the release checklist."] },
    });
    const childSettings = buildApprovalAskBlock("effect-1", "update_bot", {}, [], {
      summary: { title: "Update Planner's settings", lines: ["Team chat: allow"] },
    });
    await expect(notice([childInstructions], "set_child_instructions")).resolves.toBeUndefined();
    await expect(notice([childSettings], "update_bot")).resolves.toBeUndefined();
  });
});
