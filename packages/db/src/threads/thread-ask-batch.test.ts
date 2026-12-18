import { describe, expect, it, vi } from "vitest";
import type { Prisma } from "../database/client.js";
import { findTextAnswerableAsk } from "./thread-ask.js";
import { findTextAnswerableAsks } from "./thread-ask-batch.js";

const question = (text: string) => ({ kind: "ask", text, status: "pending" });
const approval = {
  kind: "ask",
  text: "Allow this?",
  status: "pending",
  approvalEffectId: "effect-1",
  actions: [
    { id: "allow", label: "Allow once" },
    { id: "deny", label: "Deny" },
  ],
};

type MessageRow = { id: string; runId: string; blocks: unknown[] };

function batchedTx(ids: Array<{ id: string }>, rows: MessageRow[]) {
  const queryRaw = vi.fn(async () => ids);
  const findMany = vi.fn(async (_args: { where: unknown }) => rows);
  const tx = { message: { findMany }, $queryRaw: queryRaw } as unknown as Prisma.TransactionClient;
  return { tx, queryRaw, findMany };
}

describe("findTextAnswerableAsks", () => {
  it("reads every waiting run in one query, each bounded by its own newest rows", async () => {
    const { tx, queryRaw, findMany } = batchedTx(
      [{ id: "m-chatty" }, { id: "m-quiet" }],
      [
        { id: "m-chatty", runId: "run-chatty", blocks: [{ kind: "text", text: "progress" }] },
        { id: "m-quiet", runId: "run-quiet", blocks: [question("Which city?")] },
      ],
    );
    const found = await findTextAnswerableAsks(tx, {
      threadId: "thread-1",
      runIds: ["run-chatty", "run-quiet"],
    });
    expect(queryRaw).toHaveBeenCalledTimes(1);
    expect(findMany).toHaveBeenCalledTimes(1);
    // The rows load through Prisma, so content encryption and row-level security apply as in
    // the single-run lookup: each run's newest rows by count, never a shared window in seq.
    expect(findMany).toHaveBeenCalledWith({
      where: { id: { in: ["m-chatty", "m-quiet"] } },
      orderBy: { seq: "desc" },
      select: { id: true, seq: true, runId: true, blocks: true },
    });
    expect(found.get("run-quiet")).toEqual({
      messageId: "m-quiet",
      pendingAsk: question("Which city?"),
    });
    expect(found.has("run-chatty")).toBe(false);
  });

  it("classifies each run exactly as the single-run lookup does", async () => {
    const rows: MessageRow[] = [
      { id: "m-a-newest", runId: "run-a", blocks: [{ kind: "text", text: "Working on it" }] },
      { id: "m-a-question", runId: "run-a", blocks: [question("Which city?")] },
      // An older pending ask loses to the newer one in both lookups.
      { id: "m-a-older", runId: "run-a", blocks: [question("Older question?")] },
      { id: "m-b-card", runId: "run-b", blocks: [approval] },
      { id: "m-c-plain", runId: "run-c", blocks: [{ kind: "text", text: "Done" }] },
    ];
    const findMany = vi.fn(async (args: { where: Record<string, unknown> }) =>
      args.where.id
        ? rows.filter((row) => (args.where.id as { in: string[] }).in.includes(row.id))
        : rows.filter((row) => row.runId === args.where.runId),
    );
    const tx = {
      message: { findMany },
      $queryRaw: vi.fn(async () => rows.map((row) => ({ id: row.id }))),
    } as unknown as Prisma.TransactionClient;
    const batched = await findTextAnswerableAsks(tx, {
      threadId: "thread-1",
      runIds: ["run-a", "run-b", "run-c"],
    });
    for (const runId of ["run-a", "run-b", "run-c"]) {
      expect(await findTextAnswerableAsk(tx, { threadId: "thread-1", runId })).toEqual(
        batched.get(runId) ?? null,
      );
    }
    expect(batched.get("run-a")).toMatchObject({ messageId: "m-a-question" });
    expect(batched.has("run-b")).toBe(false);
    expect(batched.has("run-c")).toBe(false);
  });

  it("stops a run at its newest pending ask card, even a click-only one", async () => {
    const { tx, findMany } = batchedTx(
      [{ id: "m-beta-card" }, { id: "m-beta-question" }, { id: "m-alpha" }],
      [
        { id: "m-beta-card", runId: "run-beta", blocks: [approval] },
        { id: "m-beta-question", runId: "run-beta", blocks: [question("Older question?")] },
        { id: "m-alpha", runId: "run-alpha", blocks: [question("Which city?")] },
      ],
    );
    const found = await findTextAnswerableAsks(tx, {
      threadId: "thread-1",
      runIds: ["run-alpha", "run-beta"],
    });
    // The newest pending ask decides for the run, as the single lookup does: the approval card
    // hides the run's older still-pending question instead of falling through to it.
    expect(found.get("run-alpha")).toMatchObject({ messageId: "m-alpha" });
    expect(found.has("run-beta")).toBe(false);
    expect(findMany).toHaveBeenCalledWith({
      where: { id: { in: ["m-beta-card", "m-beta-question", "m-alpha"] } },
      orderBy: { seq: "desc" },
      select: { id: true, seq: true, runId: true, blocks: true },
    });
  });

  it("reads nothing when no run waits", async () => {
    const { tx, queryRaw, findMany } = batchedTx([], []);
    expect(await findTextAnswerableAsks(tx, { threadId: "thread-1", runIds: [] })).toEqual(
      new Map(),
    );
    expect(queryRaw).not.toHaveBeenCalled();
    expect(findMany).not.toHaveBeenCalled();
  });
});
