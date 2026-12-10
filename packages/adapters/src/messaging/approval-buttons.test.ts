import type { PrismaClient } from "@rakazo/db";
import { describe, expect, it } from "vitest";
import { approvalRowButtons } from "./approval-buttons.js";

const ask = {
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

function prisma(runStatus: string) {
  return {
    message: {
      findUnique: async () => ({ id: "message-1", blocks: [ask], runId: "run-1" }),
    },
    run: { findUnique: async () => ({ status: runStatus }) },
  } as unknown as Pick<PrismaClient, "message" | "run">;
}

const row = { idempotencyKey: "msg:message-1:approval", sourceMessageId: "message-1" };

describe("approval row buttons", () => {
  it("offers Allow once and Deny while the run waits, leaving Always allow to the app", async () => {
    expect(await approvalRowButtons(prisma("waiting_input"), row)).toEqual([
      { id: "allow", label: "Allow once", value: "message-1", style: "primary" },
      { id: "deny", label: "Deny", value: "message-1", style: "danger" },
    ]);
  });

  it("offers none once the run stopped waiting, such as when it was cancelled", async () => {
    expect(await approvalRowButtons(prisma("cancelled"), row)).toBeUndefined();
  });
});
