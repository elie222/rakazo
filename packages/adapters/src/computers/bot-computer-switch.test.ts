import { describe, expect, it, vi } from "vitest";
import type { FakeRun } from "../bots/bot-waiting-runs.test-support.js";
import { addRunTables } from "../bots/bot-waiting-runs.test-support.js";
import { switchBotComputer } from "./bot-computer-switch.js";

const actor = { userId: "user_a", spaceId: "space-1" } as never;

function setup(input: Parameters<typeof addRunTables>[1]) {
  const client: Record<string, unknown> = {
    bot: { updateMany: vi.fn(async () => ({ count: 1 })) },
  };
  const tables = addRunTables(client, input);
  const bot = {
    id: "bot-1",
    computerId: "team-1",
    computer: { id: "team-1", scope: "team", controlBotId: null, providerRef: "team-ref" },
  };
  const deps = {
    prisma: client,
    home: {},
    sandbox: {
      cancelRunWork: vi.fn(async () => undefined),
      releaseScreen: vi.fn(async () => undefined),
    },
    events: { draftRecordingsOfLease: vi.fn(), notify: vi.fn(), publishSpaceChange: vi.fn() },
    repos: {
      getBot: vi.fn(async () => bot),
      setBotComputer: vi.fn(async (_actor: unknown, id: string, mode: string) => ({ id, mode })),
    },
  };
  const own = () => switchBotComputer(deps as never, actor, "bot-1", "dedicated");
  return { ...tables, deps, own };
}

const run = (id: string, fields: Partial<FakeRun>): FakeRun => ({
  id,
  botId: "bot-1",
  spaceId: "space-1",
  status: "waiting_input",
  trigger: "user",
  threadId: "thread-1",
  ...fields,
});

describe("switching a bot's computer", () => {
  it("gives a new bot its own computer while its intro question waits, which keeps waiting", async () => {
    const w = setup({ runs: [run("intro", { trigger: "created" })] });
    await expect(w.own()).resolves.toMatchObject({ switched: true });
    expect(w.deps.repos.setBotComputer).toHaveBeenCalledWith(actor, "bot-1", "dedicated");
    expect(w.status("intro")).toBe("waiting_input");
    expect(w.events).toEqual([]);
  });

  it("ends a run waiting on a card, as Stop would, freeing the screen it kept for it", async () => {
    const w = setup({
      runs: [run("code-card", {}), run("other-bot", { botId: "bot-2" })],
      steering: [{ id: "steer-1", runId: "code-card" }],
      leases: [
        {
          runId: "code-card",
          computerId: "team-1",
          botId: "bot-1",
          expiresAt: new Date(Date.now() + 600_000),
        },
      ],
      computers: [{ id: "team-1", homeKey: "home-1", kind: "docker", providerRef: "team-ref" }],
    });
    const leaseWhenFreed: Array<Date | undefined> = [];
    w.deps.sandbox.releaseScreen.mockImplementation(async () => {
      leaseWhenFreed.push(w.leases[0]?.expiresAt);
    });
    await expect(w.own()).resolves.toMatchObject({ switched: true });
    expect(w.status("code-card")).toBe("cancelled");
    expect(w.status("other-bot")).toBe("waiting_input");
    const context = expect.objectContaining({ runId: "code-card", cancelRunWork: true });
    expect(w.deps.sandbox.cancelRunWork).toHaveBeenCalledWith(
      expect.objectContaining({ providerRef: "team-ref" }),
      "team-1",
      "code-card",
      context,
    );
    expect(w.deps.sandbox.releaseScreen).toHaveBeenCalledWith(
      expect.objectContaining({ providerRef: "team-ref" }),
      context,
    );
    // The lease held the screen until it was freed, then ended.
    expect(leaseWhenFreed).toHaveLength(1);
    expect(leaseWhenFreed[0]?.getTime()).toBeGreaterThan(Date.now());
    expect(w.leases[0]?.expiresAt).toEqual(new Date(0));
    expect(w.deps.repos.setBotComputer.mock.invocationCallOrder[0]).toBeGreaterThan(
      w.deps.sandbox.releaseScreen.mock.invocationCallOrder[0]!,
    );
    expect(w.steering()).toEqual([]);
    expect(w.events).toEqual([
      expect.objectContaining({ threadId: "thread-1", type: "run.cancelled", runId: "code-card" }),
    ]);
    expect(w.deps.events.notify).toHaveBeenCalledWith("thread-1", 1);
  });

  it("leaves a run answered just before it ends waiting runs to go on", async () => {
    const w = setup({
      runs: [run("answered", {})],
      onLock: (rowId, runs) => {
        const answered = runs.find((row) => row.id === "answered");
        if (rowId === "thread-1" && answered) answered.status = "queued";
      },
    });
    await expect(w.own()).resolves.toMatchObject({ switched: true });
    expect(w.status("answered")).toBe("queued");
    expect(w.events).toEqual([]);
  });

  it("refuses work in progress, naming the chat to stop it in, and ends nothing", async () => {
    const w = setup({
      runs: [
        run("working", { status: "running", thread: { botId: null, group: { name: "Crew" } } }),
        run("question", {}),
      ],
    });
    await expect(w.own()).rejects.toThrow(
      "The bot is still working in the group chat “Crew”. Stop it in that chat, then try again. Anything it is only waiting on you for ends on its own when you switch its computer.",
    );
    expect(w.status("question")).toBe("waiting_input");
    expect(w.deps.repos.setBotComputer).not.toHaveBeenCalled();
  });
});
