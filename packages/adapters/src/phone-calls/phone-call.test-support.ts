import { randomUUID } from "node:crypto";
import type { BackgroundJob, RealtimeFanout } from "@rakazo/adapter-kit";
import {
  createDb,
  createThreadEvents,
  currentDbContext,
  runAsSystem,
  storedMessageBlocks,
} from "@rakazo/db";
import { vi } from "vitest";
import { TelephonyEmulator } from "../providers/telephony/emulator/telephony-emulator.js";
import { phoneCallBlock, phoneCallCardNonce } from "./phone-call-cards.js";

import type { PlaceCallInput } from "./phone-call-request.js";
import type { PhoneCallServiceDeps, PlaceCallRun, TelephonyLimits } from "./phone-call-service.js";

import { PhoneCallService } from "./phone-call-service.js";

export const postgresOnly = Boolean(
  process.env.VERIFY_DATABASE === "1" && process.env.DATABASE_URL,
);

export const PHONE_CALL_INPUT: PlaceCallInput = {
  to: "+14155550100",
  name: "Corner Bistro",
  goal: "Book a table for two at 7pm",
  facts: [{ label: "Name", value: "Sam" }],
};

export const CALLER_NAME = "Call tester";

export function fakeJobs() {
  return {
    enqueue: vi.fn(async (job: BackgroundJob) => {
      if (job.name === "run.continue" && !currentDbContext()) {
        throw new Error("run.continue enqueued outside runAsTenant/runAsSystem");
      }
    }),
    enqueueIn: vi.fn(async () => undefined),
    enqueueManyIn: vi.fn(async () => undefined),
    cancelIn: vi.fn(async () => undefined),
    cancel: vi.fn(async () => undefined),
    close: vi.fn(async () => undefined),
  };
}

/** A database with sealed content columns, as a deployment stores them, and phone call helpers. */
export function phoneCallFixture() {
  // Opened on first use: a skipped suite still collects, and must not connect.
  let db: ReturnType<typeof createDb> | undefined;
  const open = () => {
    db ??= createDb(process.env.DATABASE_URL ?? "", { encryptContent: true });
    return db;
  };
  const prismaOf = () => open().prisma;
  const fixture = <T>(fn: () => Promise<T>) => runAsSystem("test fixture", fn);
  const userIds: string[] = [];
  const organizationIds: string[] = [];
  // One phone network for the file, so provider ids stay unique across its calls.
  const telephony = new TelephonyEmulator();
  const providerId = `emulator-${randomUUID()}`;

  /** A user with one bot, its thread and a running run, as `place` receives them. */
  async function seed(): Promise<PlaceCallRun> {
    const id = `phone-call-test-${randomUUID()}`;
    const userId = `${id}-user`;
    const spaceId = `${id}-space`;
    const organizationId = `${id}-org`;
    userIds.push(userId);
    organizationIds.push(organizationId);
    return fixture(async () => {
      await prismaOf().user.create({
        data: { id: userId, name: CALLER_NAME, email: `${id}@rakazo.test` },
      });
      await prismaOf().organization.create({
        data: { id: organizationId, name: "Call tests", slug: id, createdAt: new Date() },
      });
      await prismaOf().space.create({ data: { id: spaceId, organizationId, name: "Call tests" } });
      const bot = await prismaOf().bot.create({
        data: {
          spaceId,
          userId,
          name: "Caller",
          color: "ink",
          thread: { create: { spaceId, userId } },
        },
        include: { thread: true },
      });
      const threadId = bot.thread!.id;
      const run = await prismaOf().run.create({
        data: {
          spaceId,
          userId,
          botId: bot.id,
          threadId,
          prompt: "Call",
          status: "running",
          trigger: "user_message",
        },
      });
      return { id: run.id, spaceId, userId, botId: bot.id, threadId };
    });
  }

  function service(
    options: {
      checkVoice?: PhoneCallServiceDeps["checkVoice"];
      limits?: Partial<TelephonyLimits>;
      realtime?: Pick<RealtimeFanout, "publish">;
    } = {},
  ) {
    const jobs = fakeJobs();
    const events = createThreadEvents(prismaOf());
    const calls = new PhoneCallService({
      prisma: prismaOf(),
      checkVoice: options.checkVoice ?? (async () => {}),
      events,
      jobs,
      realtime: options.realtime,
      telephony,
      providerId,
      publicOrigin: "http://127.0.0.1:3110",
      limits: { maxNumbers: 100, dailyCalls: 10, maxCallMinutes: 5, ...options.limits },
    });
    return { calls, telephony, jobs, events };
  }

  // Agent run tools run in the executor's system context.
  const place = (
    calls: PhoneCallService,
    run: PlaceCallRun,
    effectKey: string = randomUUID(),
    signal = new AbortController().signal,
  ) =>
    runAsSystem("agent run tool call", () =>
      calls.place(run, PHONE_CALL_INPUT, effectKey, {}, signal),
    );

  async function placed(calls: PhoneCallService, run: PlaceCallRun) {
    const result = await place(calls, run);
    if (!("ok" in result)) throw new Error(result.error);
    return result.callId;
  }

  const row = (callId: string) =>
    fixture(() =>
      prismaOf().phoneCall.findUniqueOrThrow({
        where: { id: callId },
        select: {
          status: true,
          endReason: true,
          outcome: true,
          externalId: true,
          streamTokenHash: true,
          wakePending: true,
        },
      }),
    );

  async function card(run: PlaceCallRun, callId: string) {
    const message = await fixture(() =>
      prismaOf().message.findUniqueOrThrow({
        where: {
          threadId_clientNonce: { threadId: run.threadId, clientNonce: phoneCallCardNonce(callId) },
        },
      }),
    );
    return phoneCallBlock(storedMessageBlocks(message));
  }

  async function close() {
    if (!db) return;
    await fixture(async () => {
      await prismaOf().organization.deleteMany({ where: { id: { in: organizationIds } } });
      await prismaOf().user.deleteMany({ where: { id: { in: userIds } } });
    });
    await db.prisma.$disconnect();
    await db.pool.end();
  }

  return {
    get prisma() {
      return prismaOf();
    },
    fixture,
    telephony,
    seed,
    service,
    place,
    placed,
    row,
    card,
    close,
  };
}
