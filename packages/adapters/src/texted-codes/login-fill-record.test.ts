import { describe, expect, it } from "vitest";
import type { ResolvedLoginStep } from "./login-fill-record.js";
import { recordLoginFills } from "./login-fill-record.js";

type Fill = {
  runId: string;
  vaultCredentialId: string;
  origin: string;
  filledAt: Date;
  executionId: string;
  combinedFrom: string[];
  fields: string[];
  complete: boolean;
  consumedAt: Date | null;
};
type Act = { executionId: string; kinds: string[] };

const ORIGIN = "https://login.finch.example.test";
const RUN = { id: "run-1", userId: "user-1", spaceId: "space-1", botId: "bot-1" };
const LABELS = ["Username", "Password"];

/** The four tables the recorder touches, kept in memory. */
function tables(relay: { revokedAt: Date | null } | null, labs: string[] = ["texted_codes"]) {
  const fills: Fill[] = [];
  const acts: Act[] = [];
  const db = {
    textedCodeRelay: { findUnique: async () => relay },
    user: { findUnique: async () => ({ labs }) },
    bot: { findUnique: async () => ({ computerId: "computer-1" }) },
    runLoginFill: {
      deleteMany: async () => ({ count: 0 }),
      findMany: async ({ where }: { where: { filledAt: { gte: Date; lt: Date } } }) =>
        fills.filter(
          (fill) => fill.filledAt >= where.filledAt.gte && fill.filledAt < where.filledAt.lt,
        ),
      findFirst: async () => fills.find((fill) => !fill.consumedAt) ?? null,
      create: async ({ data }: { data: Fill }) => {
        fills.push({ ...data, consumedAt: null });
      },
    },
    runBrowserAct: {
      deleteMany: async () => ({ count: 0 }),
      create: async ({ data }: { data: Act }) => {
        acts.push(data);
      },
    },
  };
  return { db: db as unknown as Parameters<typeof recordLoginFills>[0], fills, acts };
}

const step = (index: number, label: string): ResolvedLoginStep => ({
  origin: ORIGIN,
  index,
  used: { id: "login-1", kind: "login" },
  filled: { label, labels: LABELS },
});

describe("recordLoginFills", () => {
  it("records nothing while texted codes are off in Labs", async () => {
    const { db, fills, acts } = tables({ revokedAt: null }, []);
    await recordLoginFills(
      db,
      RUN,
      { actions: [], executionId: "exec-1", filledAt: new Date() },
      [step(0, "Username"), step(1, "Password")],
      { completed: 2 },
    );
    expect([fills, acts]).toEqual([[], []]);
  });

  it("counts a login typed over two pages as one complete fill", async () => {
    const { db, fills } = tables({ revokedAt: null });
    const first = new Date("2026-12-01T10:00:00.000Z");
    await recordLoginFills(
      db,
      RUN,
      { actions: [], executionId: "exec-1", filledAt: first },
      [step(0, "Username")],
      { completed: 1 },
    );
    await recordLoginFills(
      db,
      RUN,
      { actions: [], executionId: "exec-2", filledAt: new Date(first.getTime() + 20_000) },
      [step(0, "Password")],
      { completed: 1 },
    );
    expect(
      fills.map(({ fields, complete, combinedFrom }) => ({ fields, complete, combinedFrom })),
    ).toEqual([
      { fields: ["Username"], complete: false, combinedFrom: [] },
      { fields: ["Password"], complete: true, combinedFrom: ["exec-1"] },
    ]);
  });

  it("leaves out a field the page did not get to", async () => {
    const { db, fills } = tables({ revokedAt: null });
    await recordLoginFills(
      db,
      RUN,
      { actions: [], executionId: "exec-1", filledAt: new Date() },
      [step(0, "Username"), step(1, "Password")],
      { completed: 1 },
    );
    expect(fills).toMatchObject([{ fields: ["Username"], complete: false }]);
  });

  it("records each step's kind after a fill, and an Enter-only step as enter, never what it typed", async () => {
    const { db, acts } = tables({ revokedAt: null });
    await recordLoginFills(
      db,
      RUN,
      {
        actions: [
          { kind: "fill_secret", target: "username" },
          { kind: "fill_secret", target: "password" },
          { kind: "type", text: "\n" },
          { kind: "type", text: "an amount" },
          // The word, typed as letters, is not a key press.
          { kind: "type", text: "Enter" },
        ],
        executionId: "exec-1",
        filledAt: new Date(),
      },
      [step(0, "Username"), step(1, "Password")],
      { completed: 5 },
    );
    expect(acts).toEqual([
      expect.objectContaining({
        executionId: "exec-1",
        kinds: ["fill_secret", "fill_secret", "enter", "type", "type"],
      }),
    ]);
    expect(JSON.stringify(acts)).not.toContain("an amount");
  });

  it("keeps one step more than a call may hold of a call the browser refused as too long", async () => {
    const { db, acts } = tables({ revokedAt: null });
    await recordLoginFills(
      db,
      RUN,
      {
        actions: [{ kind: "fill_secret", target: "username" }],
        executionId: "exec-1",
        filledAt: new Date(),
      },
      [step(0, "Username"), step(1, "Password")],
      { completed: 1 },
    );
    const clicks = Array.from({ length: 500 }, () => ({ kind: "click", target: "button" }));
    await recordLoginFills(
      db,
      RUN,
      { actions: clicks, executionId: "exec-2", filledAt: new Date() },
      [],
      { completed: 0 },
    );
    expect(acts.at(-1)?.kinds).toHaveLength(25);
  });
});
