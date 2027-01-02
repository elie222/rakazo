import { randomUUID } from "node:crypto";
import type { BackgroundJob } from "@rakazo/adapter-kit";
import {
  asSystem,
  createDb,
  createThreadEvents,
  creditAccount,
  reconcileCreditPurchase,
  reserveCredits,
  runAsSystem,
  runAsTenant,
} from "@rakazo/db";
import { describe, expect, it, vi } from "vitest";
import { MeetingEmulator } from "../providers/meeting/emulator/meeting-emulator.js";
import { RecallCalendarEmulator } from "../providers/meeting/recall/calendar-emulator.js";
import { MeetingCalendarService } from "./calendar/calendar-service.js";
import { MeetingService } from "./meeting-service.js";

const databaseUrl = process.env.VERIFY_DATABASE === "1" ? process.env.DATABASE_URL : undefined;

/** A meeting provider the deployment pays $0.36 a bot-hour: 100 micros a second. */
class PricedMeetingEmulator extends MeetingEmulator {
  override describe() {
    const description = super.describe();
    return {
      ...description,
      capabilities: { ...description.capabilities, minuteCostUsd: 0.006 },
    };
  }
}

describe.skipIf(!databaseUrl)("meeting bot credits in PostgreSQL", () => {
  it("sends a bot only when its time can be funded, and takes it out when the hold cannot renew", async () => {
    const db = createDb(databaseUrl!);
    const prisma = asSystem(db.prisma);
    const enqueued: BackgroundJob[] = [];
    const jobs = {
      enqueue: vi.fn(async (job: BackgroundJob) => void enqueued.push(job)),
      enqueueIn: vi.fn(async () => undefined),
      enqueueManyIn: vi.fn(async () => undefined),
      cancelIn: vi.fn(async () => undefined),
      cancel: vi.fn(async () => undefined),
      close: vi.fn(async () => undefined),
    };
    const provider = new PricedMeetingEmulator();
    const leave = vi.spyOn(provider, "leave");
    const service = new MeetingService({
      prisma: db.prisma,
      jobs,
      provider,
      events: createThreadEvents(db.prisma),
    });
    const id = `meeting-billing-${randomUUID()}`;
    const organizationId = `${id}-org`;
    const userId = `${id}-user`;
    const spaceId = `${id}-space`;
    const botId = `${id}-bot`;
    const actor = {
      userId,
      spaceId,
      email: `${id}@meeting.example.test`,
      isDeploymentOwner: false,
    };
    const settings = await prisma.deploymentSettings.findUnique({ where: { id: "default" } });
    await prisma.deploymentSettings.upsert({
      where: { id: "default" },
      create: { id: "default", modelCreditsEnabled: true },
      update: { modelCreditsEnabled: true },
    });
    try {
      await runAsSystem("seed meeting billing fixture", async () => {
        const now = new Date();
        await prisma.user.create({ data: { id: userId, email: actor.email, name: "Fixture" } });
        await prisma.organization.create({
          data: { id: organizationId, name: "Fixture", slug: organizationId, createdAt: now },
        });
        await prisma.space.create({ data: { id: spaceId, organizationId, name: "Fixture" } });
        await prisma.member.create({
          data: { id: `${id}-member`, organizationId, userId, role: "owner", createdAt: now },
        });
        await prisma.spaceMember.create({
          data: {
            id: `${id}-space-member`,
            organizationId,
            userId,
            spaceId,
            role: "owner",
            createdAt: now,
          },
        });
        await prisma.bot.create({
          data: { id: botId, userId, spaceId, color: "ink", name: "Atlas" },
        });
        await creditAccount(prisma, organizationId);
      });
      const buy = (cents: number) =>
        reconcileCreditPurchase(prisma, organizationId, { id: randomUUID(), amountCents: cents });
      const join = () =>
        runAsTenant(actor, () =>
          service.join(actor, botId, "https://meet.google.com/abc-defg-hij"),
        );
      const list = () => runAsTenant(actor, () => service.list(actor, botId));

      // A cent funds 100 seconds, short of the two minutes a bot needs.
      await buy(1);
      await expect(list()).resolves.not.toHaveProperty("availableSeconds");
      await expect(join()).rejects.toMatchObject({ kind: "TOO_MANY_REQUESTS" });
      expect(await prisma.meetingSession.count({ where: { spaceId } })).toBe(0);

      await buy(2);
      await expect(list()).resolves.toMatchObject({ availableSeconds: 299 });
      await join();
      const session = await prisma.meetingSession.findFirstOrThrow({ where: { spaceId } });
      expect(session).toMatchObject({ status: "joined", hourlyPriceMicros: 360_000n });
      expect(enqueued).toContainEqual(
        expect.objectContaining({ payload: expect.objectContaining({ hold: true }) }),
      );

      // Time passes until half a minute of the hold is left, and nothing more can be funded.
      await prisma.meetingSession.update({
        where: { id: session.id },
        data: { heldUntil: new Date(Date.now() + 30_000) },
      });
      await service.work({ sessionId: session.id, action: "reconcile", hold: true });
      expect(leave).toHaveBeenCalledOnce();
      const ended = await prisma.meetingSession.findUniqueOrThrow({ where: { id: session.id } });
      expect(ended.closedAt).not.toBeNull();
      expect(ended.settledAt).not.toBeNull();
      const entries = await prisma.billingEntry.findMany({
        where: { organizationId, kind: "meeting" },
      });
      expect(entries).toHaveLength(1);
      expect(entries[0]).toMatchObject({ pending: false, reconciliationState: "complete" });
      // Charged the seconds the bot was in, not the whole hold.
      expect((await creditAccount(prisma, organizationId)).balanceMicros).toBeGreaterThan(29_000n);
    } finally {
      await runAsSystem("clean meeting billing fixture", async () => {
        await prisma.organization.deleteMany({ where: { id: organizationId } });
        await prisma.user.deleteMany({ where: { id: userId } });
        if (settings)
          await prisma.deploymentSettings.update({
            where: { id: "default" },
            data: { modelCreditsEnabled: settings.modelCreditsEnabled },
          });
      });
      await db.prisma.$disconnect();
      await db.pool.end();
    }
  });
  it("schedules calendar bots only while their start is funded, and cancels them when it is not", async () => {
    const db = createDb(databaseUrl!);
    const prisma = asSystem(db.prisma);
    const jobs = {
      enqueue: vi.fn(async () => undefined),
      enqueueIn: vi.fn(async () => undefined),
      enqueueManyIn: vi.fn(async () => undefined),
      cancelIn: vi.fn(async () => undefined),
      cancel: vi.fn(async () => undefined),
      close: vi.fn(async () => undefined),
    };
    const emulator = new RecallCalendarEmulator();
    const meetings = new MeetingService({
      prisma: db.prisma,
      jobs,
      provider: new PricedMeetingEmulator(),
      events: createThreadEvents(db.prisma),
    });
    const id = `meeting-calendar-billing-${randomUUID()}`;
    const organizationId = `${id}-org`;
    const owner = { userId: `${id}-user`, spaceId: `${id}-space` };
    const botId = `${id}-bot`;
    const calendar = new MeetingCalendarService({
      prisma: db.prisma,
      jobs,
      meetings,
      provider: emulator.provider,
      webOrigin: "https://rakazo.example.test",
      oauthStateKey: "offline-fixture-key",
      enabled: (spaceId) => spaceId === owner.spaceId,
      buildJoin: (join) => join,
      publish: async () => undefined,
    });
    const settings = await prisma.deploymentSettings.findUnique({ where: { id: "default" } });
    await prisma.deploymentSettings.upsert({
      where: { id: "default" },
      create: { id: "default", modelCreditsEnabled: true },
      update: { modelCreditsEnabled: true },
    });
    try {
      await runAsSystem("seed calendar billing fixture", async () => {
        const now = new Date();
        await prisma.user.create({
          data: { id: owner.userId, email: `${id}@meeting.example.test`, name: "Fixture" },
        });
        await prisma.organization.create({
          data: { id: organizationId, name: "Fixture", slug: organizationId, createdAt: now },
        });
        await prisma.space.create({
          data: { id: owner.spaceId, organizationId, name: "Fixture" },
        });
        await prisma.member.create({
          data: {
            id: `${id}-member`,
            organizationId,
            userId: owner.userId,
            role: "owner",
            createdAt: now,
          },
        });
        await prisma.spaceMember.create({
          data: {
            id: `${id}-space-member`,
            organizationId,
            ...owner,
            role: "owner",
            createdAt: now,
          },
        });
        await prisma.bot.create({ data: { id: botId, ...owner, color: "ink", name: "Atlas" } });
        await creditAccount(prisma, organizationId);
      });
      const buy = (cents: number) =>
        reconcileCreditPurchase(prisma, organizationId, { id: randomUUID(), amountCents: cents });
      const start = await runAsTenant(owner, () =>
        calendar.authorization.begin(owner, "web", { botId }),
      );
      await calendar.authorization.completeFromBrowser(
        owner.userId,
        start.state,
        new URL(start.authorizationUrl).searchParams.get("code")!,
      );
      const [event] = (await runAsTenant(owner, () => calendar.upcoming(owner, botId))).events;
      const connection = await prisma.meetingCalendarConnection.findFirstOrThrow({
        where: owner,
      });

      // A cent funds 100 seconds, short of the two minutes a bot needs.
      await buy(1);
      await runAsTenant(owner, () => calendar.setAutoJoin(owner, botId, true));
      expect(emulator.scheduled(event!.id)).toBeUndefined();
      expect(await prisma.meetingSession.count({ where: { spaceId: owner.spaceId } })).toBe(0);

      await buy(2);
      await calendar.sync(connection.id);
      expect(emulator.scheduled(event!.id)).toBeTruthy();

      // Something else spends the wallet before the recheck shortly before the bot joins.
      await reserveCredits(prisma, "telephony", organizationId, 0.03, {
        callId: `${id}-call`,
        provider: "twilio",
      });
      await calendar.sync(connection.id);
      expect(emulator.scheduled(event!.id)).toBeUndefined();
      expect(
        await prisma.meetingSession.findFirstOrThrow({ where: { spaceId: owner.spaceId } }),
      ).toMatchObject({
        status: "failed",
        error: "Out of credits for meetings. Add credits in Billing.",
      });
    } finally {
      await runAsSystem("clean calendar billing fixture", async () => {
        await prisma.organization.deleteMany({ where: { id: organizationId } });
        await prisma.user.deleteMany({ where: { id: owner.userId } });
        if (settings)
          await prisma.deploymentSettings.update({
            where: { id: "default" },
            data: { modelCreditsEnabled: settings.modelCreditsEnabled },
          });
      });
      await db.prisma.$disconnect();
      await db.pool.end();
    }
  });
});
