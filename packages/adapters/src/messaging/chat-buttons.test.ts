import type { PrismaClient } from "@rakazo/db";
import { describe, expect, it } from "vitest";
import { rowButtons } from "./chat-buttons.js";

const approval = {
  kind: "ask",
  text: "Use the calendar connector?",
  approvalEffectId: "effect-1",
  status: "pending",
  actions: [
    { id: "allow", label: "Allow once" },
    { id: "always", label: "Always allow" },
    { id: "deny", label: "Deny" },
  ],
};

const toolQuestion = {
  kind: "tool_question",
  question: {
    source: "Clips",
    message: "Spend 15 credits on this clip?",
    fields: [
      {
        name: "decision",
        label: "Decision",
        required: true,
        type: "choice",
        options: [
          { value: "approve", label: "Approve" },
          { value: "deny", label: "Deny" },
        ],
      },
    ],
  },
  status: "pending",
  expiresAt: new Date(Date.now() + 60_000).toISOString(),
  publicKey: "key",
};

function prisma(block: unknown, runStatus: string) {
  return {
    message: {
      findUnique: async () => ({ id: "message-1", blocks: [block], runId: "run-1" }),
    },
    run: { findUnique: async () => ({ status: runStatus }) },
  } as unknown as Pick<PrismaClient, "message" | "run">;
}

const row = { idempotencyKey: "msg:message-1:buttons", sourceMessageId: "message-1" };

describe("buttons row", () => {
  it("offers Allow once and Deny while the run waits, leaving Always allow to the app", async () => {
    expect(await rowButtons(prisma(approval, "waiting_input"), row)).toEqual([
      { id: "allow", label: "Allow once", value: "message-1", style: "primary" },
      { id: "deny", label: "Deny", value: "message-1", style: "danger" },
    ]);
  });

  it("offers none once the run stopped waiting, such as when it was cancelled", async () => {
    expect(await rowButtons(prisma(approval, "cancelled"), row)).toBeUndefined();
  });

  it("offers a tool question's options while its call waits in the running run", async () => {
    expect(await rowButtons(prisma(toolQuestion, "running"), row)).toEqual([
      { id: "option-0", label: "Approve", value: "message-1" },
      { id: "option-1", label: "Deny", value: "message-1" },
    ]);
    expect(
      await rowButtons(
        prisma({ ...toolQuestion, expiresAt: new Date(Date.now() - 1).toISOString() }, "running"),
        row,
      ),
    ).toBeUndefined();
  });
});
