import type { BackgroundJob, BackgroundJobPayloads } from "@rakazo/adapter-kit";
import {
  BillingEmulator,
  createLifecycleEmailSender,
  EmailEmulator,
  GooglePlayBillingProvider,
  GooglePlayEmulator,
  QUIET_AFTER_MS,
} from "@rakazo/adapters";
import { writeEmailCopyDir } from "@rakazo/auth/test-email-copy";
import type { Actor, LifecycleEmailKind } from "@rakazo/contracts";
import { LIFECYCLE_EMAIL_KINDS } from "@rakazo/contracts";
import type { PrismaClient } from "@rakazo/db";
import { asSystem, billingAccountForOrganization, createDb } from "@rakazo/db";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { createBillingService } from "../billing/billing.js";
import {
  CHECKOUT_HELP_EMAIL_DELAY_MS,
  FIRST_SCHEDULE_EMAIL_DELAY_MS,
  lifecycleEmailScheduler,
  PLAN_ENDED_EMAIL_DELAY_MS,
  TWO_WEEKS_EMAIL_DELAY_MS,
  UNFINISHED_CHECKOUT_EMAIL_DELAY_MS,
} from "./lifecycle-email.js";

const dbTests = process.env.VERIFY_DATABASE && process.env.DATABASE_URL ? describe : describe.skip;
const ORIGIN = "https://app.example.test";
const HOUR_MS = 60 * 60 * 1000;
const DAY_MS = 24 * HOUR_MS;
const daysAgo = (days: number) => new Date(Date.now() - days * DAY_MS);

type Plan = { status: string; subscribedAt: Date; paidAt?: Date; endedAt?: Date };
const TRIAL: Plan = { status: "trialing", subscribedAt: daysAgo(5) };
const PAID: Plan = { status: "active", subscribedAt: daysAgo(14), paidAt: daysAgo(7) };
const ended = (days: number): Plan => ({
  status: "canceled",
  subscribedAt: daysAgo(20),
  endedAt: daysAgo(days),
});

dbTests("note emails", () => {
  const stamp = `notes-${process.pid}-${Date.now()}`;
  const ids: string[] = [];
  const email = new EmailEmulator();
  const queued: BackgroundJob[] = [];
  const jobs = {
    enqueue: async (job: BackgroundJob) => {
      queued.push(job);
    },
  };
  const copyDir = writeEmailCopyDir(
    Object.fromEntries(LIFECYCLE_EMAIL_KINDS.map((kind) => [kind, true])),
  );
  let db: ReturnType<typeof createDb>;
  let prisma: PrismaClient;
  let send: ReturnType<typeof createLifecycleEmailSender>;

  beforeEach(() => {
    vi.stubEnv("EMAIL_COPY_DIR", copyDir);
    queued.length = 0;
  });
  beforeAll(() => {
    db = createDb(process.env.DATABASE_URL!);
    prisma = asSystem(db.prisma);
    send = createLifecycleEmailSender({ kinds: LIFECYCLE_EMAIL_KINDS, prisma, email, jobs });
  });
  afterAll(async () => {
    await prisma.organization.deleteMany({ where: { id: { in: ids } } });
    await prisma.user.deleteMany({ where: { id: { in: ids } } });
    await db.prisma.$disconnect();
    await db.pool.end();
  });

  async function owner(
    facts: {
      plan?: Plan;
      checkoutOpened?: boolean;
      usedDaysAgo?: number;
      greetedOnly?: boolean;
      routine?: boolean;
      use?: string;
      optedOut?: boolean;
    } = {},
  ) {
    const id = `${stamp}-${ids.length}`;
    ids.push(id);
    await prisma.user.create({
      data: {
        id,
        name: "Alex",
        email: `${id}@example.test`,
        emailVerified: true,
        ...(facts.optedOut && { marketingEmailOptOutAt: new Date() }),
        ...(facts.use && { signupSurvey: { create: { use: facts.use } } }),
      },
    });
    const createdAt = new Date();
    await prisma.organization.create({ data: { id, name: "Example", slug: id, createdAt } });
    await prisma.space.create({
      data: { id, organizationId: id, name: "Personal", isDefault: true },
    });
    await prisma.member.create({
      data: { id, organizationId: id, userId: id, role: "owner", createdAt },
    });
    if (facts.plan || facts.checkoutOpened)
      await prisma.billingAccount.create({
        data: { organizationId: id, customerId: `cus-${id}`, ...facts.plan },
      });
    if (facts.usedDaysAgo !== undefined || facts.greetedOnly || facts.routine) {
      const scope = { spaceId: id, userId: id };
      const bot = await prisma.bot.create({ data: { ...scope, name: "Bramble", color: "ink" } });
      const at = { spaceId: id, botId: bot.id };
      if (facts.routine)
        await prisma.routine.create({
          data: { ...at, userId: id, name: "Daily", prompt: "Test", crons: ["0 8 * * *"] },
        });
      const thread = await prisma.thread.create({ data: { ...at, userId: id } });
      if (facts.usedDaysAgo !== undefined || facts.greetedOnly)
        await prisma.run.create({
          data: {
            ...at,
            userId: id,
            threadId: thread.id,
            prompt: "Test",
            status: "completed",
            trigger: facts.greetedOnly ? "created" : "user",
            createdAt: daysAgo(facts.usedDaysAgo ?? 0),
          },
        });
    }
    return id;
  }

  /** What the mail's job does for this owner: "sent", "dropped", or the hours until it looks again. */
  async function outcome(kind: LifecycleEmailKind, id: string) {
    queued.length = 0;
    const before = email.sent.length;
    const job: BackgroundJobPayloads["email.lifecycle"] = {
      kind,
      organizationId: id,
      userId: id,
      message: { subject: "Test subject", text: "Test" },
    };
    await send(job);
    if (email.sent.length > before) return "sent";
    const [again] = queued;
    if (!again) return "dropped";
    expect(again.payload).toEqual(job);
    return Math.round((again.availableAt!.getTime() - Date.now()) / HOUR_MS);
  }

  it.each<[LifecycleEmailKind, string, Parameters<typeof owner>[0], "sent" | "dropped" | number]>([
    ["first-job", "nothing done yet", {}, "sent"],
    ["first-job", "only a bot's own greeting", { greetedOnly: true }, "sent"],
    ["first-job", "a bot used", { usedDaysAgo: 1 }, "dropped"],
    ["first-job", "a plan started", { plan: TRIAL }, "dropped"],
    ["first-job", "opted out", { optedOut: true }, "dropped"],
    ["getting-started", "nothing done yet", { use: "work" }, "sent"],
    ["getting-started", "personal use", { use: "personal" }, "dropped"],
    ["getting-started", "a plan that ended", { plan: ended(1) }, "dropped"],
    ["first-job", "a checkout opened", { checkoutOpened: true }, "dropped"],
    ["getting-started", "a checkout opened", { checkoutOpened: true }, "dropped"],
    ["unfinished-checkout", "still unfinished", { checkoutOpened: true }, "sent"],
    ["unfinished-checkout", "finished", { plan: TRIAL }, "dropped"],
    ["unfinished-checkout", "a plan that ended", { plan: ended(1) }, "dropped"],
    ["unfinished-checkout", "opted out", { checkoutOpened: true, optedOut: true }, "dropped"],
    ["checkout-help", "still unfinished", { checkoutOpened: true }, "sent"],
    ["checkout-help", "personal use", { checkoutOpened: true, use: "personal" }, "dropped"],
    ["checkout-help", "finished", { plan: TRIAL }, "dropped"],
    ["went-quiet", "quiet for four days", { plan: TRIAL, usedDaysAgo: 4 }, "sent"],
    ["went-quiet", "used yesterday", { plan: TRIAL, usedDaysAgo: 1 }, 48],
    ["went-quiet", "never used", { plan: TRIAL }, 24],
    ["went-quiet", "no plan any more", { plan: ended(1), usedDaysAgo: 4 }, "dropped"],
    [
      "went-quiet",
      "a plan that is not new",
      { plan: { ...PAID, subscribedAt: daysAgo(31) }, usedDaysAgo: 4 },
      "dropped",
    ],
    ["first-schedule", "in use", { plan: TRIAL, usedDaysAgo: 1 }, "sent"],
    ["first-schedule", "quiet", { plan: TRIAL, usedDaysAgo: 4 }, 24],
    [
      "first-schedule",
      "already scheduled",
      { plan: TRIAL, usedDaysAgo: 1, routine: true },
      "dropped",
    ],
    ["two-weeks", "paying and in use", { plan: PAID, usedDaysAgo: 1 }, "sent"],
    ["two-weeks", "paying but quiet", { plan: PAID, usedDaysAgo: 4 }, 24],
    ["two-weeks", "still on trial", { plan: TRIAL, usedDaysAgo: 1 }, 24],
    ["plan-ended", "ended yesterday", { plan: ended(1) }, "sent"],
    ["plan-ended", "ended three days ago", { plan: ended(3) }, "dropped"],
    ["plan-ended", "started again", { plan: PAID }, "dropped"],
  ])("%s: %s", async (kind, _case, facts, expected) => {
    expect(await outcome(kind, await owner(facts))).toBe(expected);
  });

  function billingService(name: string) {
    const provider = new BillingEmulator({ modelCredits: true, namespace: `${stamp}-${name}` });
    const billing = createBillingService({
      prisma,
      provider,
      stores: [new GooglePlayBillingProvider(new GooglePlayEmulator().config())],
      webOrigin: ORIGIN,
      scheduleLifecycleEmail: lifecycleEmailScheduler({
        kinds: LIFECYCLE_EMAIL_KINDS,
        prisma,
        jobs,
        webOrigin: ORIGIN,
        origin: ORIGIN,
        secret: "test-auth-secret-at-least-32-characters",
      }),
    });
    return { provider, billing };
  }

  const actorFor = (id: string): Actor => ({
    userId: id,
    spaceId: id,
    email: `${id}@example.test`,
    isDeploymentOwner: false,
  });

  it("queues the unfinished checkout mails from an app store too, only while a trial is left", async () => {
    const { billing } = billingService("store");
    const kinds = () =>
      queued.map((job) => (job.payload as BackgroundJobPayloads["email.lifecycle"]).kind);
    const actor = actorFor(await owner());
    await billing.startStorePurchase(actor);
    expect(kinds().toSorted()).toEqual(["checkout-help", "unfinished-checkout"]);

    queued.length = 0;
    await billing.abandonStorePurchase(actor);
    await prisma.billingAccount.update({
      where: { organizationId: actor.userId },
      data: ended(5),
    });
    await billing.startStorePurchase(actor);
    await billing.abandonStorePurchase(actor);
    await billing.selectFunding(actor, "byok");
    expect(kinds()).toEqual([]);
  });

  it("queues mails when a checkout opens, its plan starts, and the plan ends", async () => {
    const { provider, billing } = billingService("web");
    const id = await owner();
    const actor = actorFor(id);
    const started = Date.now();
    await billing.selectFunding(actor, "byok");
    const { customerId } = (await billingAccountForOrganization(prisma, id))!;
    const days = () =>
      Object.fromEntries(
        queued.map((job) => [
          (job.payload as BackgroundJobPayloads["email.lifecycle"]).kind,
          Math.round((job.availableAt!.getTime() - started) / DAY_MS),
        ]),
      );
    expect(days()).toEqual({
      "unfinished-checkout": UNFINISHED_CHECKOUT_EMAIL_DELAY_MS / DAY_MS,
      "checkout-help": CHECKOUT_HELP_EMAIL_DELAY_MS / DAY_MS,
    });

    queued.length = 0;
    provider.completeByokCheckout(customerId);
    await billing.sync(customerId);
    expect(days()).toMatchObject({
      "went-quiet": QUIET_AFTER_MS / DAY_MS,
      "first-schedule": FIRST_SCHEDULE_EMAIL_DELAY_MS / DAY_MS,
      "two-weeks": TWO_WEEKS_EMAIL_DELAY_MS / DAY_MS,
    });

    queued.length = 0;
    provider.setStatus(customerId, "canceled");
    await billing.sync(customerId);
    await billing.sync(customerId);
    expect(days()).toEqual({ "plan-ended": PLAN_ENDED_EMAIL_DELAY_MS / DAY_MS });
    expect(queued).toHaveLength(1);
  });
});
