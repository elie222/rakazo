import { describe, expect, it, vi } from "vitest";
import type { PrismaClient } from "../database/client.js";
import { withoutPeerRunMessages } from "./visible-messages.js";

describe("withoutPeerRunMessages", () => {
  it.each([
    ["computer", { kind: "computer", reason: "Sign in" }],
    ["ask", { kind: "ask", question: "Continue?" }],
    ["mcp_approval", { kind: "mcp_approval", serverId: "s1" }],
    ["app_connect", { kind: "app_connect", appId: "a1" }],
    ["trial_upgrade", { kind: "trial_upgrade" }],
    ["tool_question", { kind: "tool_question", question: "Which?" }],
    ["choice", { kind: "choice", question: "Pick one" }],
  ])("keeps %s user-input cards emitted during bot_message runs", async (_kind, block) => {
    const prisma = {
      run: {
        findMany: vi.fn().mockResolvedValue([{ id: "peer-run", trigger: "bot_message" }]),
      },
    } as unknown as PrismaClient;

    const rows = [
      { id: "m-input", runId: "peer-run", blocks: [block] },
      { id: "m-status", runId: "peer-run", blocks: [{ kind: "tool_call", name: "browse" }] },
    ];

    const visible = await withoutPeerRunMessages(prisma, rows);
    expect(visible.map((row) => row.id)).toEqual(["m-input"]);
  });
});
