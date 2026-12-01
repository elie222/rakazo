import { describe, expect, it, vi } from "vitest";
import { showRunPageCard } from "./run-messages.js";

const run = {
  id: "run-1",
  spaceId: "space-1",
  threadId: "thread-1",
  botId: "bot-1",
  trigger: "user",
};
const card = (pageId: string, version: number) => ({
  kind: "page" as const,
  pageId,
  version,
  title: "Plan",
});

const db = vi.hoisted(() => ({
  appendEventInTransaction: vi.fn(async (..._args: unknown[]) => ({ seq: 7 })),
  createThreadMessageInTransaction: vi.fn(async (..._args: unknown[]) => ({ id: "m-new" })),
}));
vi.mock("@rakazo/db", async (importActual) => ({
  ...(await importActual<typeof import("@rakazo/db")>()),
  ...db,
}));

function deps(messages: { id: string; blocks: unknown }[]) {
  db.appendEventInTransaction.mockClear();
  db.createThreadMessageInTransaction.mockClear();
  const tx = {
    $queryRaw: vi.fn(async () => []),
    message: { findMany: vi.fn(async () => messages), update: vi.fn() },
  };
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

describe("showRunPageCard", () => {
  it("moves the run's earlier card for the page to the saved version", async () => {
    const {
      tx,
      notify,
      deps: d,
    } = deps([
      { id: "m2", blocks: [card("page-2", 1)] },
      { id: "m1", blocks: [card("page-1", 1)] },
    ]);
    await showRunPageCard(d, run, card("page-1", 3));
    expect(tx.message.update).toHaveBeenCalledExactlyOnceWith({
      where: { id: "m1" },
      data: { blocks: [card("page-1", 3)] },
    });
    expect(db.appendEventInTransaction).toHaveBeenCalledWith(
      tx,
      expect.objectContaining({
        type: "thread.message.updated",
        payload: { messageId: "m1", role: "bot", blocks: [card("page-1", 3)] },
      }),
    );
    expect(db.createThreadMessageInTransaction).not.toHaveBeenCalled();
    expect(notify).toHaveBeenCalledWith("thread-1", 7, undefined);
  });

  it("leaves a card that already shows a newer version", async () => {
    const { tx, notify, deps: d } = deps([{ id: "m1", blocks: [card("page-1", 3)] }]);
    await showRunPageCard(d, run, card("page-1", 2));
    expect(tx.message.update).not.toHaveBeenCalled();
    expect(db.createThreadMessageInTransaction).not.toHaveBeenCalled();
    expect(notify).not.toHaveBeenCalled();
  });

  it("posts a card when the run has shown none for the page", async () => {
    const { tx, deps: d } = deps([{ id: "m1", blocks: [card("page-2", 1)] }]);
    await showRunPageCard(d, run, card("page-1", 2));
    expect(tx.message.update).not.toHaveBeenCalled();
    expect(db.createThreadMessageInTransaction).toHaveBeenCalledWith(
      tx,
      expect.objectContaining({ runId: "run-1", role: "bot", blocks: [card("page-1", 2)] }),
    );
  });
});
