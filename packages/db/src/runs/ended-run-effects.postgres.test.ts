import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { PrismaClient } from "../database/client.js";
import { createDb } from "../database/client.js";
import { asSystem, runAsSystem } from "../database/row-security.js";
import { provisionMessagingIdentity } from "../messaging/messaging.js";
import { clearEndedRunEffects } from "./ended-run-effects.js";

const databaseUrl = process.env.DATABASE_URL;
const describePostgres =
  process.env.VERIFY_DATABASE === "1" && databaseUrl ? describe : describe.skip;

// Long before any other test's fixtures: the sweep looks at every run in the shared database.
const NOW = new Date("2024-06-01T00:00:00.000Z");
const minutesAgo = (minutes: number) => new Date(NOW.getTime() - minutes * 60_000);
const request = { query: "select * from customers" };
const result = { rows: [{ name: "Ania" }] };

describePostgres("requests and results of ended runs (PostgreSQL)", () => {
  let db: ReturnType<typeof createDb>;
  let system: PrismaClient;
  let owner: { userId: string; spaceId: string; botId: string; threadId: string };

  const seedRun = (status: string, updatedAt = minutesAgo(61)) =>
    system.run.create({
      data: { ...owner, prompt: "work", trigger: "user", status, updatedAt },
      select: { id: true },
    });
  const effectOf = (runId: string, data: { kind?: string; status?: string } = {}) => ({
    spaceId: owner.spaceId,
    runId,
    kind: "warehouse_query",
    idempotencyKey: randomUUID(),
    status: "completed",
    request,
    result,
    approvedEmailRecipients: ["ania@example.com"],
    reviewReason: "Reads customers",
    ...data,
  });
  const seedEffect = (runId: string, data?: { kind?: string; status?: string }) =>
    system.externalEffect.create({ data: effectOf(runId, data) });
  const read = (id: string) => system.externalEffect.findUniqueOrThrow({ where: { id } });

  beforeAll(async () => {
    db = createDb(databaseUrl!);
    system = asSystem(db.prisma);
    const { userId, spaceId, botId, threadId } = await runAsSystem("test fixture", () =>
      provisionMessagingIdentity(db.prisma, {
        provider: "email",
        address: `effects-${randomUUID()}@example.test`,
      }),
    );
    owner = { userId, spaceId, botId, threadId };
  });

  afterAll(async () => {
    if (owner) await system.user.delete({ where: { id: owner.userId } });
    await db?.prisma.$disconnect();
    await db?.pool.end();
  });

  it.each([
    ["completed", "completed"],
    ["failed", "uncertain"],
    ["cancelled", "executing"],
    ["cancelled", "approved"],
    ["cancelled", "denied"],
  ])("clears a %s run's %s call and keeps its row", async (runStatus, status) => {
    const before = await seedEffect((await seedRun(runStatus)).id, { status });
    await clearEndedRunEffects(db.prisma, NOW);
    expect(await read(before.id)).toEqual({
      ...before,
      request: {},
      result: null,
      approvedEmailRecipients: [],
      reviewReason: null,
    });
  });

  it.each(["queued", "leased", "running", "waiting_input", "waiting_takeover"])(
    "keeps what a %s run may still replay, however old it is",
    async (runStatus) => {
      const before = await seedEffect((await seedRun(runStatus)).id, { status: "approved" });
      await clearEndedRunEffects(db.prisma, NOW);
      expect(await read(before.id)).toEqual(before);
    },
  );

  it("keeps a run that only just ended, and media jobs that outlive their run", async () => {
    const recent = await seedEffect((await seedRun("cancelled", minutesAgo(59))).id);
    const media = await seedEffect((await seedRun("completed")).id, {
      kind: "media_generation_job",
      status: "media_pending",
    });
    await clearEndedRunEffects(db.prisma, NOW);
    expect(await read(recent.id)).toEqual(recent);
    expect(await read(media.id)).toEqual(media);
  });

  it("counts from the end of the run, not from later attempts to deliver its outcome", async () => {
    // The reconciler touches an ended run each time it fails to return its outcome.
    const endedAt = async (minutes: number) => {
      const { id } = await seedRun("completed", NOW);
      await system.run.update({
        where: { id },
        data: { completedAt: minutesAgo(minutes), updatedAt: NOW },
      });
      return seedEffect(id);
    };
    const due = await endedAt(61);
    const recent = await endedAt(59);
    await clearEndedRunEffects(db.prisma, NOW);
    expect(await read(due.id)).toMatchObject({ request: {}, result: null });
    expect(await read(recent.id)).toEqual(recent);
  });

  it("clears a result that arrives after its run was cleared", async () => {
    const { id } = await seedEffect((await seedRun("cancelled")).id, { status: "executing" });
    await clearEndedRunEffects(db.prisma, NOW);
    await system.externalEffect.update({ where: { id }, data: { status: "completed", result } });
    await clearEndedRunEffects(db.prisma, NOW);
    expect(await read(id)).toMatchObject({ status: "completed", request: {}, result: null });
  });

  it("works through a backlog larger than one batch, then finds nothing left", async () => {
    const { id: runId } = await seedRun("completed");
    await system.externalEffect.createMany({
      data: Array.from({ length: 450 }, () => effectOf(runId)),
    });
    expect(await clearEndedRunEffects(db.prisma, NOW)).toBe(450);
    expect(await system.externalEffect.count({ where: { runId, request: { equals: {} } } })).toBe(
      450,
    );
    expect(await clearEndedRunEffects(db.prisma, NOW)).toBe(0);
  });
});
