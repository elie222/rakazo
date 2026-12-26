import { randomUUID } from "node:crypto";
import type {
  CalendarOperation,
  LocationOperation,
  NotesOperation,
  PhoneAlarmOperation,
} from "@rakazo/contracts";
import { NATIVE_CALENDAR_WINDOW_MS } from "@rakazo/contracts";
import { toolEffectIdempotencyKey } from "@rakazo/core/node/approval-effect-key";
import {
  asSystem,
  contentEncryptionStatus,
  createDb,
  createThreadEvents,
  createThreadMessage,
  LocalKeyProvider,
  provisionMessagingIdentity,
  runAsTenant,
} from "@rakazo/db";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { InMemoryRealtimeFanout } from "../notifications/realtime.js";
import {
  claimNativeCalendar,
  finishNativeCalendar,
  nativeCalendarDeviceDigest,
  nativeCalendarScope,
  nativeWriteReceipt,
  pendingNativeCalendar,
  privateRunDevice,
  pruneExpiredNativeCalendarRequests,
  requestNativeCalendar,
} from "./native-calendar.js";

const url = process.env.VERIFY_DATABASE === "1" && process.env.DATABASE_URL;

describe.skipIf(!url)("native device execution", () => {
  const lease = { owner: "test-worker", fence: 1 };
  const calendar = { source: "device", accountId: "account", calendarId: "calendar" } as const;
  const operation: CalendarOperation = {
    action: "create_calendar_event",
    input: {
      calendar,
      event: {
        title: "Example event",
        timing: {
          allDay: false,
          start: "2026-12-29T14:00:00+01:00",
          end: "2026-12-29T15:00:00+01:00",
          timeZone: "Europe/Paris",
        },
      },
    },
  };

  let db: ReturnType<typeof createDb>;
  let system: ReturnType<typeof asSystem<typeof db.prisma>>;
  let events: ReturnType<typeof createThreadEvents>;
  let identity: { userId: string; spaceId: string; botId: string; threadId: string };
  let sessionId: string;
  const deviceDigest = nativeCalendarDeviceDigest("test device");

  const macDigest = nativeCalendarDeviceDigest("mac-v1:test");
  beforeAll(async () => {
    db = createDb(url as string, {
      keyProvider: new LocalKeyProvider([{ id: "test-key", key: Buffer.alloc(32, 1) }]),
      encryptContent: true,
    });
    system = asSystem(db.prisma);
    events = createThreadEvents(db.prisma, new InMemoryRealtimeFanout());
    const { userId, spaceId, botId, threadId } = await provisionMessagingIdentity(system, {
      provider: "email",
      address: `calendar-${randomUUID()}@example.test`,
    });
    identity = { userId, spaceId, botId, threadId };
    sessionId = randomUUID();
    await system.session.create({
      data: {
        id: sessionId,
        userId,
        token: randomUUID(),
        expiresAt: new Date(Date.now() + 60_000),
      },
    });
  });

  afterAll(async () => {
    if (identity) await system.user.delete({ where: { id: identity.userId } });
    if (db) await db.pool.end();
  });

  async function run(
    trigger = "user",
    nativeCalendarSessionId: string | null = sessionId,
    digest = deviceDigest,
  ) {
    const source = await createThreadMessage(system, {
      threadId: identity.threadId,
      role: "user",
      authorUserId: identity.userId,
      blocks: [{ kind: "text", text: "Calendar fixture" }],
      nativeCalendarSessionId: nativeCalendarSessionId ?? undefined,
      nativeCalendarDeviceDigest: nativeCalendarSessionId ? digest : undefined,
    });
    const task = await system.task.create({
      data: { ...identity, prompt: "Calendar fixture", status: "running" },
    });
    return system.run.create({
      data: {
        ...identity,
        sourceMessageId: source.id,
        taskId: task.id,
        trigger,
        status: "running",
        leaseOwner: lease.owner,
        leaseFence: lease.fence,
        leaseExpiresAt: new Date(Date.now() + 10 * 60_000),
      },
    });
  }

  it("delivers to the originating session and claims once, with encrypted content and a replayable result", async () => {
    const record = await run();
    const { userId, spaceId, botId, threadId } = identity;
    const origin = { userId, spaceId, sessionId, deviceDigest };
    const otherPhone = { ...origin, sessionId: "different-session" };
    const inTenant = <T>(work: () => Promise<T>) => runAsTenant(origin, work);
    const deps = { prisma: db.prisma, events };
    const signal = new AbortController();
    const result = inTenant(() =>
      requestNativeCalendar(deps, record, lease, operation, signal.signal),
    );
    const settled = Promise.allSettled([result]);
    try {
      const [pending] = await vi.waitFor(
        async () => {
          const rows = await inTenant(() => pendingNativeCalendar(db.prisma, origin, botId));
          expect(rows).toHaveLength(1);
          return rows;
        },
        { timeout: 8_000 },
      );
      const target = { id: pending!.id, runId: record.id, threadId };
      expect(pending!.remainingMs).toBeGreaterThan(0);
      expect(pending!.remainingMs).toBeLessThanOrEqual(NATIVE_CALENDAR_WINDOW_MS);
      const [raw] = await inTenant(
        () =>
          db.prisma.$queryRaw<Array<{ operation: unknown }>>`
          SELECT operation FROM native_calendar_requests WHERE id = ${target.id}`,
      );
      expect(raw?.operation).toBeTruthy();
      expect(JSON.stringify(raw?.operation)).not.toContain("Example event");
      expect(await inTenant(() => pendingNativeCalendar(db.prisma, otherPhone, botId))).toEqual([]);
      expect(await inTenant(() => claimNativeCalendar(db.prisma, otherPhone, target))).toBeNull();
      const copy = { ...origin, deviceDigest: "not-the-device-key" };
      expect(await inTenant(() => claimNativeCalendar(db.prisma, copy, target))).toBeNull();
      expect(
        await inTenant(() =>
          claimNativeCalendar(db.prisma, origin, { ...target, threadId: "other" }),
        ),
      ).toBeNull();
      expect(
        await inTenant(() => claimNativeCalendar(db.prisma, origin, { ...target, runId: "other" })),
      ).toBeNull();

      const claims = await inTenant(() =>
        Promise.all([
          claimNativeCalendar(db.prisma, origin, target),
          claimNativeCalendar(db.prisma, origin, target),
        ]),
      );
      expect(claims.filter(Boolean)).toHaveLength(1);
      expect(
        await inTenant(() =>
          finishNativeCalendar(deps, otherPhone, target, { status: "cancelled" }),
        ),
      ).toBe(false);
      const saved = { status: "ok", data: { id: "native-event", calendar } } as const;
      const differentAttempt = { ...target, attemptId: randomUUID() };
      expect(
        await inTenant(() => claimNativeCalendar(db.prisma, origin, differentAttempt)),
      ).toBeNull();
      expect(
        await inTenant(() => finishNativeCalendar(deps, origin, differentAttempt, saved)),
      ).toBe(false);
      expect(await inTenant(() => finishNativeCalendar(deps, origin, target, saved))).toBe(true);
      await expect(result).resolves.toEqual(saved);
      expect(await inTenant(() => finishNativeCalendar(deps, origin, target, saved))).toBe(false);
      expect(
        await inTenant(() => requestNativeCalendar(deps, record, lease, operation, signal.signal)),
      ).toEqual(saved);
    } finally {
      signal.abort();
      await settled;
    }
  }, 20_000);

  it.each(["read", "write"])(
    "settles a rejected %s result from the claimed attempt",
    async (kind) => {
      const record = await run("user", sessionId, macDigest);
      const { userId, spaceId, threadId } = identity;
      const origin = { userId, spaceId, sessionId, deviceDigest: macDigest };
      const deps = { prisma: db.prisma, events };
      const op =
        kind === "write"
          ? operation
          : ({ action: "search_notes", input: { query: "test" } } as const);
      const target = { id: randomUUID(), runId: record.id, threadId, attemptId: randomUUID() };
      await system.nativeCalendarRequest.create({
        data: {
          ...origin,
          id: target.id,
          runId: record.id,
          status: "pending",
          operation: op,
          expiresAt: new Date(Date.now() + 30000),
        },
      });
      await runAsTenant(origin, async () => {
        expect(await claimNativeCalendar(db.prisma, origin, target)).toBeTruthy();
        const bad = {
          status: "ok",
          data: { id: "native-event", calendar: { ...calendar, calendarId: "other" } },
        } as const;
        expect(
          await finishNativeCalendar(deps, origin, { ...target, attemptId: randomUUID() }, bad),
        ).toBe(false);
        expect(await finishNativeCalendar(deps, origin, target, bad)).toBe(false);
        const row = await db.prisma.nativeCalendarRequest.findUniqueOrThrow({
          where: { id: target.id },
        });
        expect(row.status).toBe("finished");
        expect(row.result).toEqual({ status: kind === "write" ? "uncertain" : "unavailable" });
      });
    },
  );

  it("recovers a lost claim and completed Mac receipt without reusing a different occurrence", async () => {
    const record = await run("user", sessionId, macDigest);
    const { userId, spaceId, threadId } = identity;
    const origin = { userId, spaceId, sessionId, deviceDigest: macDigest };
    const deps = { prisma: db.prisma, events };
    const notes: NotesOperation = {
      action: "create_note",
      input: { title: "Test", text: "Hello" },
    };
    const key = (occurrence: number) =>
      toolEffectIdempotencyKey(record.id, notes.action, notes.input, occurrence);
    const target = { id: key(0), runId: record.id, threadId, attemptId: randomUUID() };
    const other = { ...target, attemptId: randomUUID() };
    await system.nativeCalendarRequest.create({
      data: {
        ...origin,
        id: target.id,
        runId: record.id,
        status: "pending",
        operation: notes,
        expiresAt: new Date(Date.now() + 5000),
      },
    });
    await runAsTenant(origin, async () => {
      const claim = () => claimNativeCalendar(db.prisma, origin, target);
      expect(await claim()).toBeTruthy();
      expect(await claim()).toBeTruthy();
      expect(await claimNativeCalendar(db.prisma, origin, other)).toBeNull();
      const row = await db.prisma.nativeCalendarRequest.findUniqueOrThrow({
        where: { id: target.id },
      });
      expect(row.expiresAt.getTime() - Date.now()).toBeGreaterThan(90_000);
      const saved = {
        status: "ok",
        data: {
          id: "new-note",
          title: "Test",
          folder: "Notes",
          modifiedAt: new Date().toISOString(),
        },
      } as const;
      expect(await finishNativeCalendar(deps, origin, other, saved)).toBe(false);
      const signal = AbortSignal.timeout(5000);
      const recovering = {
        ...deps,
        events: {
          ...events,
          async *followSpaceChanges(scope: string) {
            expect(scope).toBe(nativeCalendarScope(origin));
            const followUp = await createThreadMessage(system, {
              threadId,
              role: "user",
              authorUserId: userId,
              blocks: [{ kind: "text", text: "Another device" }],
            });
            await system.steeringMessage.create({
              data: { messageId: followUp.id, botId: identity.botId, userId, runId: record.id },
            });
            expect(await claim()).toBeNull();
            expect(await finishNativeCalendar(deps, origin, other, saved)).toBe(false);
            expect(await finishNativeCalendar(deps, origin, target, saved)).toBe(true);
            yield "nativeCalendar" as const;
          },
        },
      };
      expect(await nativeWriteReceipt(recovering, record, target.id, signal)).toEqual(saved);
      expect(await nativeWriteReceipt(deps, record, target.id, signal)).toEqual(saved);
      expect(await nativeWriteReceipt(deps, record, key(1), signal)).toBeUndefined();
      expect(
        await requestNativeCalendar(
          deps,
          record,
          lease,
          notes,
          new AbortController().signal,
          target.id,
        ),
      ).toEqual({ status: "unavailable" });
    });
  });

  it("refuses unattended or device-less runs", async () => {
    const deps = { prisma: db.prisma, events };
    for (const record of [await run("routine"), await run("user", null)]) {
      await expect(
        runAsTenant(identity, () =>
          requestNativeCalendar(deps, record, lease, operation, new AbortController().signal),
        ),
      ).resolves.toEqual({ status: "unavailable" });
    }
  });

  it("keeps Mac apps off phone sessions", async () => {
    const deps = { prisma: db.prisma, events };
    const notes: NotesOperation = { action: "search_notes", input: { query: "Example" } };
    const phone = await run();
    await expect(
      runAsTenant(identity, () =>
        requestNativeCalendar(deps, phone, lease, notes, new AbortController().signal),
      ),
    ).resolves.toEqual({ status: "unsupported" });

    const mac = await run("user", sessionId, macDigest);
    const origin = {
      userId: identity.userId,
      spaceId: identity.spaceId,
      sessionId,
      deviceDigest: macDigest,
    };
    const signal = new AbortController();
    const result = runAsTenant(identity, () =>
      requestNativeCalendar(deps, mac, lease, notes, signal.signal),
    );
    const settled = Promise.allSettled([result]);
    try {
      const pending = await vi.waitFor(
        async () => {
          const rows = await runAsTenant(origin, () =>
            pendingNativeCalendar(db.prisma, origin, identity.botId),
          );
          const row = rows.find((row) => row.runId === mac.id);
          expect(row?.operation).toEqual(notes);
          return row!;
        },
        { timeout: 8_000 },
      );
      const target = { id: pending.id, runId: mac.id, threadId: identity.threadId };
      const item = {
        id: "note",
        title: "💬".slice(0, 1),
        folder: "Notes",
        modifiedAt: new Date().toISOString(),
      };
      await runAsTenant(origin, async () => {
        expect(await claimNativeCalendar(db.prisma, origin, target)).toBeTruthy();
        expect(
          await finishNativeCalendar(deps, origin, target, {
            status: "ok",
            data: { notes: [item] },
          }),
        ).toBe(true);
      });
      await expect(result).resolves.toMatchObject({
        status: "ok",
        data: { notes: [{ ...item, title: "\uFFFD" }] },
      });
    } finally {
      signal.abort();
      await settled;
    }
  }, 20_000);

  it.each([
    ["the alarm asked for, in either letter case", (id: string) => id.toUpperCase(), true],
    ["another alarm", () => randomUUID(), false],
  ])(
    "sends alarms to the phone that asked, never to a Mac: %s",
    async (_, answer, accepted) => {
      const deps = { prisma: db.prisma, events };
      const id = randomUUID();
      const answered = answer(id);
      const cancel: PhoneAlarmOperation = {
        action: "cancel_alarm",
        input: { id, time: "07:00", label: "Wake up" },
      };
      const mac = await run("user", sessionId, macDigest);
      const phone = await run();
      const origin = {
        userId: identity.userId,
        spaceId: identity.spaceId,
        sessionId,
        deviceDigest,
      };
      await runAsTenant(identity, async () => {
        expect(await privateRunDevice(db.prisma, mac, macDigest)).toBe("mac");
        expect(await privateRunDevice(db.prisma, phone, null)).toBeUndefined();
        expect(await privateRunDevice(db.prisma, phone, deviceDigest)).toBe("phone");
        const followUp = await run("follow_up");
        expect(await privateRunDevice(db.prisma, followUp, deviceDigest)).toBe("phone");
        expect(
          await requestNativeCalendar(deps, mac, lease, cancel, new AbortController().signal),
        ).toEqual({ status: "unsupported" });
      });

      const signal = new AbortController();
      const result = runAsTenant(identity, () =>
        requestNativeCalendar(deps, phone, lease, cancel, signal.signal),
      );
      const settled = Promise.allSettled([result]);
      try {
        const pending = await vi.waitFor(
          async () => {
            const rows = await runAsTenant(origin, () =>
              pendingNativeCalendar(db.prisma, origin, identity.botId),
            );
            const row = rows.find((row) => row.runId === phone.id);
            expect(row?.operation).toEqual(cancel);
            return row!;
          },
          { timeout: 8_000 },
        );
        const target = { id: pending.id, runId: phone.id, threadId: identity.threadId };
        await runAsTenant(origin, async () => {
          expect(await claimNativeCalendar(db.prisma, origin, target)).toBeTruthy();
          expect(
            await finishNativeCalendar(deps, origin, target, {
              status: "ok",
              data: { id: answered },
            }),
          ).toBe(accepted);
        });
        await expect(result).resolves.toEqual(
          accepted ? { status: "ok", data: { id: answered } } : { status: "uncertain" },
        );
      } finally {
        signal.abort();
        await settled;
      }
    },
    20_000,
  );

  it("keeps no copy of a location once the run has it", async () => {
    const deps = { prisma: db.prisma, events };
    const location: LocationOperation = { action: "get_current_location", input: {} };
    const mac = await run("user", sessionId, macDigest);
    const origin = {
      userId: identity.userId,
      spaceId: identity.spaceId,
      sessionId,
      deviceDigest: macDigest,
    };
    const inTenant = <T>(work: () => Promise<T>) => runAsTenant(origin, work);
    const signal = new AbortController();
    const result = inTenant(() => requestNativeCalendar(deps, mac, lease, location, signal.signal));
    const settled = Promise.allSettled([result]);
    try {
      const pending = await vi.waitFor(
        async () => {
          const rows = await inTenant(() =>
            pendingNativeCalendar(db.prisma, origin, identity.botId),
          );
          const row = rows.find(({ runId }) => runId === mac.id);
          expect(row).toBeDefined();
          return row!;
        },
        { timeout: 8_000 },
      );
      const target = { id: pending.id, runId: mac.id, threadId: identity.threadId };
      await inTenant(() => claimNativeCalendar(db.prisma, origin, target));
      const fix = { latitude: 45.5017, longitude: -73.5673, accuracyMeters: 35 };
      const answer = {
        status: "ok",
        data: { ...fix, capturedAt: new Date().toISOString() },
      } as const;
      const handoff = {
        ...deps,
        events: {
          ...events,
          publishSpaceChange: async () => {
            const row = await system.nativeCalendarRequest.findUniqueOrThrow({
              where: { id: target.id },
            });
            expect(typeof row.result).toBe("string");
            expect(JSON.stringify(row.result)).not.toContain(String(fix.latitude));
            await events.publishSpaceChange!(nativeCalendarScope(origin), "nativeCalendar");
          },
        },
      };
      expect(await inTenant(() => finishNativeCalendar(handoff, origin, target, answer))).toBe(
        true,
      );
      await expect(result).resolves.toEqual(answer);
      expect(
        await system.nativeCalendarRequest.findUnique({ where: { id: target.id } }),
      ).toBeNull();
    } finally {
      signal.abort();
      await settled;
    }
  }, 20_000);

  it("deletes a removed account's request even when its run is retained", async () => {
    const record = await run();
    const departing = await system.user.create({
      data: {
        id: randomUUID(),
        email: `departing-${randomUUID()}@example.test`,
        name: "Departing",
      },
    });
    const request = await system.nativeCalendarRequest.create({
      data: {
        id: randomUUID(),
        runId: record.id,
        spaceId: identity.spaceId,
        userId: departing.id,
        sessionId,
        deviceDigest,
        status: "pending",
        operation,
        expiresAt: new Date(0),
      },
    });
    const status = () =>
      contentEncryptionStatus(system).then(({ tables }) =>
        tables.find(({ table }) => table === "native_calendar_requests"),
      );
    const before = await status();
    expect(before?.rows).toBeGreaterThan(0);
    await system.$executeRaw`UPDATE native_calendar_requests SET result = '{"status":"denied"}'::jsonb WHERE id = ${request.id}`;
    expect(await status()).toEqual({ ...before, plaintext: before!.plaintext + 1 });
    await system.user.delete({ where: { id: departing.id } });
    expect(await system.nativeCalendarRequest.findUnique({ where: { id: request.id } })).toBeNull();
    expect(await system.run.findUnique({ where: { id: record.id } })).not.toBeNull();
  });

  it("refuses an expired, shared, or stopped run's request", async () => {
    const record = await run();
    const origin = { userId: identity.userId, spaceId: identity.spaceId, sessionId, deviceDigest };
    const target = { id: randomUUID(), runId: record.id, threadId: identity.threadId };
    const tryClaim = () =>
      runAsTenant(origin, () => claimNativeCalendar(db.prisma, origin, target));
    await system.nativeCalendarRequest.create({
      data: {
        ...origin,
        id: target.id,
        runId: record.id,
        status: "pending",
        operation,
        expiresAt: new Date(0),
      },
    });
    expect(await tryClaim()).toBeNull();
    await pruneExpiredNativeCalendarRequests(db.prisma, new Date());
    expect(
      await system.nativeCalendarRequest.findUnique({ where: { id: target.id } }),
    ).not.toBeNull();
    await system.nativeCalendarRequest.update({
      where: { id: target.id },
      data: { expiresAt: new Date(Date.now() + 60_000) },
    });
    const space = await system.space.findUniqueOrThrow({ where: { id: identity.spaceId } });
    const peer = await system.user.create({
      data: { id: randomUUID(), email: `peer-${randomUUID()}@example.test`, name: "Peer" },
    });
    try {
      await system.member.create({
        data: {
          id: randomUUID(),
          organizationId: space.organizationId,
          userId: peer.id,
          role: "member",
          createdAt: new Date(),
        },
      });
      expect(await tryClaim()).toBeNull();
    } finally {
      await system.user.delete({ where: { id: peer.id } });
    }
    await system.run.update({ where: { id: record.id }, data: { status: "cancelled" } });
    expect(await tryClaim()).toBeNull();
    await pruneExpiredNativeCalendarRequests(db.prisma, new Date());
    expect(
      await system.nativeCalendarRequest.findUnique({ where: { id: target.id } }),
    ).not.toBeNull();
    await pruneExpiredNativeCalendarRequests(db.prisma, new Date(Date.now() + 60_000));
    expect(await system.nativeCalendarRequest.findUnique({ where: { id: target.id } })).toBeNull();
  });
});
