import { describe, expect, it, vi } from "vitest";
import { replaceRunPageCard } from "./run-messages.js";

const run = { id: "run-1", spaceId: "space-1", threadId: "thread-1", botId: "bot-1" };
const card = (pageId: string, version: number) => ({
  kind: "page" as const,
  pageId,
  version,
  title: "Plan",
});

function deps(messages: { id: string; blocks: unknown }[]) {
  const tx = { message: { findMany: vi.fn(async () => messages), update: vi.fn() } };
  const notify = vi.fn(async () => {});
  return {
    tx,
    notify,
    deps: {
      prisma: { $transaction: async (work: (client: unknown) => unknown) => work(tx) },
      events: { notify },
    } as never,
  };
}

const appended = vi.hoisted(() => vi.fn(async (..._args: unknown[]) => ({ seq: 7 })));
vi.mock("@rakazo/db", async (importActual) => ({
  ...(await importActual<typeof import("@rakazo/db")>()),
  appendEventInTransaction: appended,
}));

describe("replaceRunPageCard", () => {
  it("points the run's newest card for the page at the saved version", async () => {
    const {
      tx,
      notify,
      deps: d,
    } = deps([
      { id: "m2", blocks: [card("page-2", 1)] },
      { id: "m1", blocks: [card("page-1", 1)] },
    ]);
    await expect(replaceRunPageCard(d, run, card("page-1", 3))).resolves.toBe(true);
    expect(tx.message.findMany).toHaveBeenCalledWith(
      expect.objectContaining({ where: { threadId: "thread-1", runId: "run-1", role: "bot" } }),
    );
    expect(tx.message.update).toHaveBeenCalledExactlyOnceWith({
      where: { id: "m1" },
      data: { blocks: [card("page-1", 3)] },
    });
    expect(appended).toHaveBeenCalledWith(
      tx,
      expect.objectContaining({
        type: "thread.message.updated",
        payload: { messageId: "m1", role: "bot", blocks: [card("page-1", 3)] },
      }),
    );
    expect(notify).toHaveBeenCalledWith("thread-1", 7);
  });

  it("changes nothing when the run has shown no card for the page", async () => {
    const { tx, notify, deps: d } = deps([{ id: "m1", blocks: [card("page-2", 1)] }]);
    await expect(replaceRunPageCard(d, run, card("page-1", 2))).resolves.toBe(false);
    expect(tx.message.update).not.toHaveBeenCalled();
    expect(notify).not.toHaveBeenCalled();
  });
});
