import type { PrismaClient } from "@rakazo/db";
import { describe, expect, it, vi } from "vitest";
import { connectRun, teamChatRequestNonce, tracksRoutineItemsIn } from "./run-assembly-records.js";

type ConnectRunInput = Parameters<typeof connectRun>;

describe("connecting a run", () => {
  it("does not leave a failed tool discovery unhandled when a setup step throws before it is awaited", async () => {
    const unhandled = vi.fn();
    process.on("unhandledRejection", unhandled);
    try {
      const hold = {
        deps: {
          events: { append: async () => undefined },
          // A vi.fn rejection is observed by the spy itself and could never go unhandled.
          connector: { discoverTools: () => Promise.reject(new Error("discovery failed")) },
        },
        run: { spaceId: "space-1", userId: "user-1", trigger: "user", routineId: null },
        runId: "run-1",
        fence: 1,
        computerLease: null,
        lease: { valid: true },
        abort: { controller: null },
      } as unknown as ConnectRunInput[1];
      const records = {
        bot: { id: "bot-1" },
        thread: { id: "thread-1" },
        configuredMemory: null,
        storedConnections: [],
      } as unknown as ConnectRunInput[2]["records"];

      const connected = await connectRun(
        { executorDeps: {} } as unknown as ConnectRunInput[0],
        hold,
        { records },
      );
      // The steps that read history run here; one of them throwing leaves discovery unawaited.
      await new Promise((resolve) => setImmediate(resolve));

      expect(unhandled).not.toHaveBeenCalled();
      // The step that does await discovery still fails setup with its error.
      await expect(connected.discoveredPromise).rejects.toThrow("discovery failed");
    } finally {
      process.off("unhandledRejection", unhandled);
    }
  });
});

describe("where a routine tracks items", () => {
  const chat = { botId: null, memberBotId: null, groupId: null, externalConversationId: null };

  it("tracks in the bot's shared chat and in a member's private chat with it", () => {
    expect(tracksRoutineItemsIn({ ...chat, botId: "bot-1" }, "bot-1")).toBe(true);
    expect(tracksRoutineItemsIn({ ...chat, memberBotId: "bot-1" }, "bot-1")).toBe(true);
  });

  it("does not track in another bot's chat, a group or an outside conversation", () => {
    expect(tracksRoutineItemsIn({ ...chat, memberBotId: "bot-2" }, "bot-1")).toBe(false);
    expect(tracksRoutineItemsIn({ ...chat, groupId: "group-1" }, "bot-1")).toBe(false);
    expect(
      tracksRoutineItemsIn(
        { ...chat, botId: "bot-1", externalConversationId: "team-chat" },
        "bot-1",
      ),
    ).toBe(false);
  });
});

describe("the team-chat message behind a teammate's answer", () => {
  function prisma(asking: { trigger: string; clientNonce: string | null } | null) {
    return {
      message: {
        findUnique: vi.fn().mockResolvedValue({ replyTo: asking ? { runId: "run-asking" } : null }),
      },
      run: {
        findUnique: vi.fn().mockResolvedValue(
          asking && {
            trigger: asking.trigger,
            sourceMessage: { clientNonce: asking.clientNonce },
          },
        ),
      },
    } as unknown as Pick<PrismaClient, "message" | "run">;
  }

  // The owner check traces it to the people the answer reaches; with none, it gets a channel's limits.
  it("is the one that woke the run that asked", async () => {
    await expect(
      teamChatRequestNonce(prisma({ trigger: "messaging", clientNonce: "team:event-1" }), "m-1"),
    ).resolves.toBe("team:event-1");
  });

  it("is none when a teammate's answer asked, or the answer links to nothing", async () => {
    await expect(
      teamChatRequestNonce(prisma({ trigger: "bot_message", clientNonce: null }), "m-1"),
    ).resolves.toBeUndefined();
    await expect(teamChatRequestNonce(prisma(null), "m-1")).resolves.toBeUndefined();
    await expect(teamChatRequestNonce(prisma(null), null)).resolves.toBeUndefined();
  });
});
