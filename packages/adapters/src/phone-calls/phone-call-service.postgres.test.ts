import { randomUUID } from "node:crypto";
import type { TelephonyProvider } from "@rakazo/adapter-kit";
import {
  phoneCallRecoverJobKey,
  phoneCallWakeJobKey,
  VoiceAccountError,
} from "@rakazo/adapter-kit";

import { ClientError } from "@rakazo/core";
import { deferred } from "@rakazo/core/test-async";
import { clearThread, LeaseLostError, reconcileCreditPurchase, withLease } from "@rakazo/db";
import { afterAll, describe, expect, it, vi } from "vitest";
import { phoneCallFixture, postgresOnly } from "./phone-call.test-support.js";
import {
  PHONE_CALL_LEASE_MS,
  phoneCallLeaseKey,
  renewPhoneCallRecovery,
} from "./phone-call-recovery.js";
import type { PlaceCallRun } from "./phone-call-service.js";
import { createPhoneCallWakeReconciler } from "./phone-call-wakes.js";

const postgres = postgresOnly ? describe : describe.skip;

postgres("phone calls (PostgreSQL)", () => {
  const db = phoneCallFixture();
  const { fixture, seed, service, place, placed, row, card } = db;
  afterAll(() => db.close());

  const wakes = (run: PlaceCallRun) =>
    fixture(() =>
      db.prisma.run.findMany({
        where: { threadId: run.threadId, trigger: "phone_call" },
        omit: { prompt: false },
      }),
    );

  it("does not buy a number or dial when live voice refuses the approved call", async () => {
    const run = await seed();
    const { calls, telephony } = service({
      checkVoice: async () => {
        throw new VoiceAccountError("VOICE_KEY_REJECTED", "private details");
      },
    });
    const buy = vi.spyOn(telephony, "buyNumber");
    const dial = vi.spyOn(telephony, "placeCall");
    const refusal = await place(calls, run);
    expect(refusal).toMatchObject({ error: expect.not.stringContaining("private details") });
    expect(buy).not.toHaveBeenCalled();
    expect(dial).not.toHaveBeenCalled();
  });

  it.each(["signal", "database"])(
    "stops a call cancelled during the voice check via %s",
    async (source) => {
      const run = await seed();
      const controller = new AbortController();
      let checkedSignal: AbortSignal | undefined;
      const { calls, telephony } = service({
        checkVoice: async (_owner, signal) => {
          if (source === "signal") {
            checkedSignal = signal;
            controller.abort();
          } else {
            await fixture(() =>
              db.prisma.run.update({ where: { id: run.id }, data: { status: "cancelled" } }),
            );
          }
        },
      });
      const buy = vi.spyOn(telephony, "buyNumber");
      const dial = vi.spyOn(telephony, "placeCall");
      const result = place(calls, run, undefined, controller.signal);
      if (source === "signal") {
        await expect(result).rejects.toMatchObject({ name: "AbortError" });
        expect(checkedSignal?.aborted).toBe(true);
      } else await expect(result).resolves.toHaveProperty("error");
      expect(buy).not.toHaveBeenCalled();
      expect(dial).not.toHaveBeenCalled();
    },
  );

  it.each(["purchase", "notification", "dial"])(
    "handles a run stopped during %s",
    async (stage) => {
      const run = await seed();
      const { calls, telephony, events } = service();
      const stop = async () => {
        await fixture(() =>
          db.prisma.run.update({ where: { id: run.id }, data: { status: "cancelled" } }),
        );
      };
      const numbers = telephony.numbers.size;
      const before = telephony.calls.size;
      if (stage === "purchase") {
        const buy = telephony.buyNumber.bind(telephony);
        vi.spyOn(telephony, "buyNumber").mockImplementationOnce(async (input) => {
          const bought = await buy(input);
          await stop();
          return bought;
        });
      } else if (stage === "notification") {
        vi.spyOn(events, "notify").mockImplementationOnce(stop);
      } else {
        const dial = telephony.placeCall.bind(telephony);
        vi.spyOn(telephony, "placeCall").mockImplementationOnce(async (input) => {
          const placed = await dial(input);
          await stop();
          return placed;
        });
        // The provider reports the call over while the hang-up is still in flight.
        const hangUp = telephony.hangUp.bind(telephony);
        vi.spyOn(telephony, "hangUp").mockImplementationOnce(async (externalId) => {
          await calls.observe({ externalId, status: "completed" });
          return hangUp(externalId);
        });
      }
      await expect(place(calls, run)).resolves.toHaveProperty("error");
      expect(telephony.calls.size).toBe(before + (stage === "dial" ? 1 : 0));
      if (stage === "purchase") {
        expect(telephony.numbers.size).toBe(numbers);
        expect(
          await fixture(() => db.prisma.phoneLine.count({ where: { userId: run.userId } })),
        ).toBe(0);
      } else {
        const call = await fixture(() =>
          db.prisma.phoneCall.findFirstOrThrow({ where: { userId: run.userId } }),
        );
        expect(call.status).toBe("ended");
        // The stop ended the work, so no follow-up run reports on the call.
        expect(await wakes(run)).toHaveLength(0);
        if (stage === "dial")
          expect(telephony.calls.get(call.externalId!)?.status).toBe("completed");
      }
    },
  );

  it.each(["leased", "queued"])(
    "keeps the call up for the worker that replays a %s run",
    async (status) => {
      const run = await seed();
      const { calls, telephony } = service();
      const dial = telephony.placeCall.bind(telephony);
      vi.spyOn(telephony, "placeCall").mockImplementationOnce(async (input) => {
        const placed = await dial(input);
        await fixture(() => db.prisma.run.update({ where: { id: run.id }, data: { status } }));
        return placed;
      });
      const hangUp = vi.spyOn(telephony, "hangUp");
      await expect(place(calls, run)).resolves.toHaveProperty("error");
      expect(hangUp).not.toHaveBeenCalled();
      const call = await fixture(() =>
        db.prisma.phoneCall.findFirstOrThrow({ where: { userId: run.userId } }),
      );
      expect(call.status).not.toBe("ended");
    },
  );

  it("wakes nobody when the provider ends a stopped run's call first", async () => {
    const run = await seed();
    const { calls, telephony } = service();
    const dial = telephony.placeCall.bind(telephony);
    vi.spyOn(telephony, "placeCall").mockImplementationOnce(async (input) => {
      const placed = await dial(input);
      await fixture(() =>
        db.prisma.run.update({ where: { id: run.id }, data: { status: "cancelled" } }),
      );
      // The media stream records the provider's id, then the far end hangs up.
      await calls.started(input.stream.parameters.callId!, placed.externalId);
      await calls.observe({ externalId: placed.externalId, status: "completed" });
      return placed;
    });
    await expect(place(calls, run)).resolves.toHaveProperty("error");
    expect(await wakes(run)).toHaveLength(0);
  });

  it("places one call per approved request and buys the line on the first call only", async () => {
    const run = await seed();
    const { calls, telephony } = service();
    const buy = vi.spyOn(telephony, "buyNumber");
    const dial = vi.spyOn(telephony, "placeCall");

    const first = await place(calls, run, "effect-a");
    const retried = await place(calls, run, "effect-a");
    expect(first).toMatchObject({ ok: true, status: "dialing" });
    expect(retried).toEqual({ ...first, status: "dialing" });
    expect(await fixture(() => db.prisma.phoneCall.count({ where: { userId: run.userId } }))).toBe(
      1,
    );
    expect(
      await fixture(() =>
        db.prisma.message.count({
          where: { threadId: run.threadId, clientNonce: { startsWith: "phone-call:" } },
        }),
      ),
    ).toBe(1);
    expect(dial).toHaveBeenCalledOnce();

    await place(calls, run, "effect-b");
    expect(buy).toHaveBeenCalledOnce();
    const lines = await fixture(() =>
      db.prisma.phoneLine.findMany({ where: { userId: run.userId }, include: { calls: true } }),
    );
    expect(lines).toHaveLength(1);
    expect(lines[0]?.calls).toHaveLength(2);
  });

  it("refuses a call once the user reached the daily limit", async () => {
    const run = await seed();
    const { calls, telephony } = service({ limits: { dailyCalls: 2 } });
    const dial = vi.spyOn(telephony, "placeCall");
    await place(calls, run);
    await place(calls, run);

    expect(await place(calls, run)).toEqual({
      error: "You can place at most 2 calls a day.",
    });
    expect(await fixture(() => db.prisma.phoneCall.count({ where: { userId: run.userId } }))).toBe(
      2,
    );
    expect(dial).toHaveBeenCalledTimes(2);
  });

  it("places a call only when it can be funded and ends it when its hold cannot renew", async () => {
    const run = await seed();
    const { calls, telephony } = service();
    const description = telephony.describe();
    // The deployment pays $0.36 an hour: 100 micros a second.
    vi.spyOn(telephony as TelephonyProvider, "describe").mockReturnValue({
      ...description,
      capabilities: { ...description.capabilities, minuteCostUsd: 0.006 },
    });
    const hangUp = vi.spyOn(telephony, "hangUp");
    const settings = await fixture(() =>
      db.prisma.deploymentSettings.findUnique({ where: { id: "default" } }),
    );
    const billed = (modelCreditsEnabled: boolean) =>
      fixture(() =>
        db.prisma.deploymentSettings.upsert({
          where: { id: "default" },
          create: { id: "default", modelCreditsEnabled },
          update: { modelCreditsEnabled },
        }),
      );
    await billed(true);
    try {
      const { organizationId } = await fixture(() =>
        db.prisma.space.findUniqueOrThrow({ where: { id: run.spaceId } }),
      );
      expect(await place(calls, run)).toEqual({
        error: "Not enough credits for a call. Add credits in Billing.",
      });
      // Three cents fund 300 seconds.
      await fixture(() =>
        reconcileCreditPurchase(db.prisma, organizationId, { id: randomUUID(), amountCents: 3 }),
      );
      const callId = await placed(calls, run);
      await calls.answered({ id: callId, threadId: run.threadId });

      // Time passes until half a minute of the hold is left, and nothing more can be funded.
      await fixture(() =>
        db.prisma.phoneCall.update({
          where: { id: callId },
          data: { heldUntil: new Date(Date.now() + 30_000) },
        }),
      );
      await calls.checkHold(callId);
      expect(await row(callId)).toMatchObject({ status: "ended", endReason: "time_limit" });
      expect((await card(run, callId))?.endReason).toBe("time_limit");
      expect(hangUp).toHaveBeenCalledOnce();
      const entries = await fixture(() =>
        db.prisma.billingEntry.findMany({ where: { organizationId, kind: "telephony" } }),
      );
      expect(entries).toHaveLength(1);
      expect(entries[0]).toMatchObject({ pending: false, reconciliationState: "complete" });
      // Charged the seconds it was answered, not the whole hold.
      expect(Number(-entries[0]!.amountMicros)).toBeLessThan(1_000);
    } finally {
      await billed(settings?.modelCreditsEnabled ?? false);
    }
  });

  it("follows the provider's status to the end and wakes the bot once", async () => {
    const run = await seed();
    const { calls, jobs } = service();
    const callId = await placed(calls, run);
    const { externalId } = await row(callId);

    await calls.observe({ externalId: externalId!, status: "answered" });
    expect((await row(callId)).status).toBe("connected");
    expect((await card(run, callId))?.status).toBe("connected");

    await calls.observe({ externalId: externalId!, status: "completed", durationSeconds: 42 });
    await calls.observe({ externalId: externalId!, status: "completed", durationSeconds: 42 });

    expect(await row(callId)).toMatchObject({ status: "ended", endReason: "completed" });
    expect(await card(run, callId)).toMatchObject({
      status: "ended",
      endReason: "completed",
      durationSeconds: 42,
    });
    const wake = await wakes(run);
    expect(wake).toHaveLength(1);
    expect(wake[0]?.prompt).toContain("to Corner Bistro ended (completed)");
    expect(jobs.cancelIn).toHaveBeenCalledWith(expect.anything(), phoneCallRecoverJobKey(callId));
    expect(jobs.enqueue).toHaveBeenCalledWith(
      expect.objectContaining({ payload: expect.objectContaining({ runId: wake[0]!.id }) }),
    );
  });

  it("keeps the card on hold through a late answer and ended through a racing resume", async () => {
    const run = await seed();
    const { calls } = service();
    const id = await placed(calls, run);
    const call = { id, threadId: run.threadId };
    const connectedAt = new Date("2026-01-01T00:00:00Z");
    await calls.answered(call, connectedAt);
    const stale = await withLease(
      db.prisma,
      phoneCallLeaseKey(id),
      { ttlMs: PHONE_CALL_LEASE_MS },
      async (lease) => {
        await calls.setStatus(call, "on_hold", lease);
        return lease;
      },
    );
    await expect(calls.setStatus(call, "connected", stale)).rejects.toBeInstanceOf(LeaseLostError);
    await calls.answered(call);
    expect((await row(id)).status).toBe("on_hold");
    expect((await card(run, id))?.status).toBe("on_hold");

    await withLease(db.prisma, phoneCallLeaseKey(id), { ttlMs: PHONE_CALL_LEASE_MS }, (lease) =>
      Promise.all([
        calls.finish(id, {
          reason: "completed",
          endedAt: new Date(connectedAt.getTime() + 12_000),
        }),
        calls.setStatus(call, "connected", lease),
      ]),
    );
    expect((await row(id)).status).toBe("ended");
    expect(await card(run, id)).toMatchObject({ status: "ended", durationSeconds: 12 });
    expect(await calls.readForBot(run, id)).toMatchObject({ durationSeconds: 12 });
  });

  it("passes the user's lines to a live call and keeps calls to their owner", async () => {
    const run = await seed();
    const other = await seed();
    const { calls, telephony } = service();
    const callId = await placed(calls, run);
    const { externalId } = await row(callId);
    await calls.observe({ externalId: externalId!, status: "answered" });

    await calls.say(run, callId, "Ask for a window seat");
    expect((await calls.transcript(run, callId)).lines).toMatchObject([
      { speaker: "user", text: "Ask for a window seat" },
    ]);
    expect((await card(run, callId))?.lines).toBe(1);
    expect(await calls.readForBot(run, callId)).toMatchObject({
      callId,
      transcript: ["user: Ask for a window seat"],
    });

    await expect(calls.transcript(other, callId)).rejects.toBeInstanceOf(ClientError);
    await expect(calls.say(other, callId, "Hello")).rejects.toBeInstanceOf(ClientError);
    // A former member's session in another Space cannot reach it either.
    await expect(
      calls.transcript({ userId: run.userId, spaceId: other.spaceId }, callId),
    ).rejects.toBeInstanceOf(ClientError);
    expect(await calls.readForBot({ ...run, userId: other.userId }, callId)).toEqual({
      error: "No call with that id.",
    });
    expect(await calls.readForBot({ ...run, botId: other.botId }, callId)).toEqual({
      error: "No call with that id.",
    });
    // Another chat with the same bot, such as its shared chat after private mode ends, cannot.
    expect(await calls.readForBot({ ...run, threadId: other.threadId }, callId)).toEqual({
      error: "No call with that id.",
    });
    await calls.end(other, callId);
    expect((await row(callId)).status).toBe("connected");

    await calls.end(run, callId);
    expect(await row(callId)).toMatchObject({ status: "ended", endReason: "ended_by_user" });
    expect(telephony.calls.get(externalId!)?.status).toBe("completed");
    // The provider's completed callback that follows keeps the user's reason.
    await calls.observe({ externalId: externalId!, status: "completed" });
    expect((await row(callId)).endReason).toBe("ended_by_user");
    expect(await wakes(run)).toHaveLength(1);

    const ended = calls.say(run, callId, "One more thing");
    await expect(ended).rejects.toBeInstanceOf(ClientError);
    await expect(ended).rejects.toMatchObject({ kind: "CONFLICT" });
  });

  it("hands a pending user hangup to the first provider ID publisher", async () => {
    const { calls, telephony } = service();
    const run = await seed();
    const callId = await placed(calls, run);
    const { externalId } = await row(callId);
    await fixture(() =>
      db.prisma.phoneCall.update({ where: { id: callId }, data: { externalId: null } }),
    );
    await calls.end(run, callId);
    expect((await row(callId)).status).not.toBe("ended");
    await calls.started(callId, externalId!);
    expect(telephony.calls.get(externalId!)?.status).toBe("completed");
    expect(await row(callId)).toMatchObject({ status: "ended", endReason: "ended_by_user" });
  });

  it("keeps a published call recoverable when its first hangup fails", async () => {
    const { calls, telephony } = service();
    const run = await seed();
    const callId = await placed(calls, run);
    const { externalId } = await row(callId);
    await fixture(() =>
      db.prisma.phoneCall.update({ where: { id: callId }, data: { externalId: null } }),
    );
    await calls.end(run, callId);
    const hangUp = vi
      .spyOn(telephony, "hangUp")
      .mockRejectedValueOnce(new Error("offline"))
      .mockRejectedValueOnce(new Error("offline"));
    await calls.started(callId, externalId!);
    expect(hangUp).toHaveBeenCalledTimes(2);
    expect((await row(callId)).status).not.toBe("ended");
    // Recovery read the empty ID before the publisher committed.
    await calls.finish(callId, { reason: "ended_by_user", unplaced: true });
    expect(telephony.calls.get(externalId!)?.status).toBe("completed");
    expect((await row(callId)).status).toBe("ended");
  });

  it("retries a late provider hangup even after unplaced recovery ended the card", async () => {
    const { calls, telephony } = service();
    const run = await seed();
    const id = await placed(calls, run);
    const { externalId } = await row(id);
    await fixture(() => db.prisma.phoneCall.update({ where: { id }, data: { externalId: null } }));
    await calls.end(run, id);
    await calls.recover(id);
    expect((await row(id)).status).toBe("ended");
    const hangup = vi
      .spyOn(telephony, "hangUp")
      .mockRejectedValueOnce(new Error("offline"))
      .mockRejectedValueOnce(new Error("still offline"));
    await calls.started(id, externalId!);
    expect(hangup).toHaveBeenCalledTimes(2);
    await calls.recover(id);
    await calls.recover(id);
    expect(telephony.calls.get(externalId!)?.status).toBe("completed");
    expect(hangup).toHaveBeenCalledTimes(3);
    expect(await wakes(run)).toHaveLength(1);
  });

  it("orders delayed ringing guidance ahead of speech without reordering user delivery", async () => {
    const { calls } = service();
    const run = await seed();
    const id = await placed(calls, run);
    const call = { id, threadId: run.threadId };
    await withLease(db.prisma, phoneCallLeaseKey(id), { ttlMs: PHONE_CALL_LEASE_MS }, (lease) =>
      calls.addLines(
        call,
        [
          { speaker: "agent", text: "Hello", atMs: 100 },
          { speaker: "party", text: "Anyone there?", atMs: 50 },
        ],
        lease,
      ),
    );
    await calls.addLines(call, [{ speaker: "user", text: "Ask first", atMs: 0 }], "user");
    expect((await calls.transcript(run, id)).lines.map((line) => line.text)).toEqual([
      "Ask first",
      "Anyone there?",
      "Hello",
    ]);
  });

  it("counts the time until the provider confirms hangup", async () => {
    const { calls, telephony } = service();
    const run = await seed();
    const id = await placed(calls, run);
    const connectedAt = new Date();
    await calls.answered({ id, threadId: run.threadId }, connectedAt);
    vi.useFakeTimers({ toFake: ["Date"], now: connectedAt });
    try {
      vi.spyOn(telephony, "hangUp").mockImplementationOnce(async () => {
        vi.setSystemTime(connectedAt.getTime() + 5000);
      });
      await calls.end(run, id);
      expect((await card(run, id))?.durationSeconds).toBe(5);
    } finally {
      vi.useRealTimers();
    }
  });

  it("leaves the call usable when its hangup backup cannot commit", async () => {
    const { calls, jobs } = service();
    const run = await seed();
    const callId = await placed(calls, run);
    const { externalId } = await row(callId);
    await calls.observe({ externalId: externalId!, status: "answered" });
    jobs.enqueueIn.mockRejectedValueOnce(new Error("queue unavailable"));
    await expect(calls.end(run, callId)).rejects.toThrow("queue unavailable");
    await calls.say(run, callId, "Still here");
    expect((await calls.transcript(run, callId)).lines.at(-1)?.text).toBe("Still here");
  });

  it("retries a user hangup without reporting completion before confirmation", async () => {
    const { calls, telephony, jobs } = service();
    const run = await seed();
    const callId = await placed(calls, run);
    const { externalId } = await row(callId);
    await calls.observe({ externalId: externalId!, status: "answered" });
    vi.spyOn(telephony, "hangUp")
      .mockRejectedValueOnce(new Error("unavailable"))
      .mockRejectedValueOnce(new Error("unavailable"));
    await expect(calls.end(run, callId)).rejects.toThrow("unavailable");
    // Simulate the previous release rolling back its own concurrent hangup.
    await fixture(() =>
      db.prisma.phoneCall.updateMany({
        where: { id: callId, status: { not: "ended" }, endReason: "ended_by_user" },
        data: { endReason: null },
      }),
    );
    await expect(calls.say(run, callId, "Too late")).rejects.toMatchObject({ code: "CONFLICT" });
    // A lease renewal that started before hangup must not restore the legacy recovery job.
    const scheduled = jobs.enqueueIn.mock.calls.length;
    expect(await renewPhoneCallRecovery({ prisma: db.prisma, jobs }, callId)).toBe(true);
    expect(jobs.enqueueIn.mock.calls).toHaveLength(scheduled);
    const retry = jobs.enqueue.mock.calls.at(-1)?.[0];
    await createPhoneCallWakeReconciler(db.prisma, jobs)();
    expect(jobs.enqueue).toHaveBeenCalledWith(
      expect.objectContaining({
        name: "phone_call.hangup",
        payload: { callId },
        keepExisting: true,
      }),
    );
    expect(retry?.replaceKey).toBeTruthy();
    expect(retry?.replaceKey).not.toBe(phoneCallRecoverJobKey(callId));
    expect(jobs.enqueueIn).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({ replaceKey: retry?.replaceKey, name: "phone_call.hangup" }),
    );
    expect(await calls.readForBot(run, callId)).toMatchObject({
      status: "connected",
      endReason: undefined,
    });
    await calls.recover(callId);
    expect(await row(callId)).toMatchObject({ status: "ended", endReason: "ended_by_user" });
    expect(telephony.calls.get(externalId!)?.status).toBe("completed");
  });

  it("rejects expired agents and preserves a live summary when the user ends first", async () => {
    const { calls } = service();
    const run = await seed();
    const callId = await placed(calls, run);
    const key = phoneCallLeaseKey(callId);
    const stale = await withLease(
      db.prisma,
      key,
      { ttlMs: PHONE_CALL_LEASE_MS },
      async (lease) => lease,
    );
    await expect(
      calls.requestHangup(callId, { lease: stale, outcome: "Stale" }),
    ).rejects.toBeInstanceOf(LeaseLostError);
    const before = await row(callId);
    expect(before.endReason).toBeNull();
    await expect(
      calls.redirect(callId, before.externalId!, {
        lease: stale,
        stopped: new AbortController().signal,
      }),
    ).rejects.toBeInstanceOf(LeaseLostError);
    expect((await row(callId)).streamTokenHash).toBe(before.streamTokenHash);
    await withLease(db.prisma, key, { ttlMs: PHONE_CALL_LEASE_MS }, async (lease) => {
      await calls.requestHangup(callId, { actor: run });
      await calls.requestHangup(callId, { lease, outcome: "Confirmed" });
    });
    await calls.recover(callId);
    expect(await row(callId)).toMatchObject({ endReason: "ended_by_user", outcome: "Confirmed" });
  });

  it("keeps the agent's completed outcome when a provider failure arrives first", async () => {
    const { calls } = service();
    const run = await seed();
    const callId = await placed(calls, run);
    const { externalId } = await row(callId);
    await withLease(
      db.prisma,
      phoneCallLeaseKey(callId),
      { ttlMs: PHONE_CALL_LEASE_MS },
      async (lease) => {
        await calls.requestHangup(callId, { lease, outcome: "Booked" });
      },
    );
    await calls.observe({ externalId: externalId!, status: "failed" });
    await calls.finish(callId, { reason: "completed" });
    expect(await card(run, callId)).toMatchObject({ endReason: "completed", outcome: "Booked" });
  });

  it("ignores a late answer while hangup is pending", async () => {
    const { calls } = service();
    const run = await seed();
    const callId = await placed(calls, run);
    await calls.requestHangup(callId, { actor: run });
    await calls.answered({ id: callId, threadId: run.threadId }, new Date(Date.now() + 2000));
    await calls.recover(callId);
    expect(await calls.readForBot(run, callId)).toMatchObject({
      status: "ended",
      durationSeconds: undefined,
    });
  });

  it("releases a pending follow-up if the replacement never connects", async () => {
    const { calls } = service();
    const run = await seed();
    const id = await placed(calls, run);
    const { externalId } = await row(id);
    await withLease(db.prisma, phoneCallLeaseKey(id), { ttlMs: PHONE_CALL_LEASE_MS }, (lease) =>
      calls.redirect(id, externalId!, { lease }),
    );
    await calls.finish(id, { reason: "completed" });
    expect(await wakes(run)).toHaveLength(0);
    await fixture(() =>
      db.prisma.phoneCall.update({ where: { id }, data: { handoverUntil: new Date(0) } }),
    );
    await calls.wakeAfterMedia(id, run.threadId);
    expect(await wakes(run)).toHaveLength(1);
  });

  it("keeps the current stream token when redirect recovery cannot be saved", async () => {
    const { calls, jobs, telephony } = service();
    const callId = await placed(calls, await seed());
    const { externalId, streamTokenHash } = await row(callId);
    jobs.enqueueIn.mockRejectedValueOnce(new Error("queue unavailable"));
    await expect(
      withLease(db.prisma, phoneCallLeaseKey(callId), { ttlMs: PHONE_CALL_LEASE_MS }, (lease) =>
        calls.redirect(callId, externalId!, { lease }),
      ),
    ).rejects.toThrow("queue unavailable");
    expect((await row(callId)).streamTokenHash).toBe(streamTokenHash);
    expect(telephony.calls.get(externalId!)?.redirects).toHaveLength(0);
  });

  it("leaves a bridge that connected during the provider lookup in control", async () => {
    const { calls, telephony } = service();
    const callId = await placed(calls, await seed());
    const { externalId, streamTokenHash } = await row(callId);
    const looking = deferred();
    const resume = deferred();
    vi.spyOn(telephony, "getCall").mockImplementationOnce(async (id) => {
      looking.resolve();
      await resume.promise;
      return { externalId: id, status: "answered" };
    });
    const recovery = calls.recover(callId);
    await looking.promise;
    await withLease(
      db.prisma,
      phoneCallLeaseKey(callId),
      { ttlMs: PHONE_CALL_LEASE_MS },
      async () => {
        resume.resolve();
        await recovery;
      },
    );
    expect((await row(callId)).streamTokenHash).toBe(streamTokenHash);
    expect(telephony.calls.get(externalId!)?.redirects).toHaveLength(0);
  });

  it("does not redirect when a hangup starts during the provider status check", async () => {
    const { calls, telephony } = service();
    const run = await seed();
    const callId = await placed(calls, run);
    const { externalId, streamTokenHash } = await row(callId);
    vi.spyOn(telephony, "getCall").mockImplementationOnce(async (id) => {
      await calls.requestHangup(callId, { actor: run });
      return { externalId: id, status: "answered" };
    });
    await calls.recover(callId);
    expect((await row(callId)).streamTokenHash).toBe(streamTokenHash);
    expect(telephony.calls.get(externalId!)?.redirects).toHaveLength(0);
    await calls.recover(callId);
    expect(telephony.calls.get(externalId!)?.status).toBe("completed");
  });

  it("ignores a stale hangup job after a rollback", async () => {
    const { calls, telephony } = service();
    const callId = await placed(calls, await seed());
    const { externalId } = await row(callId);
    telephony.calls.get(externalId!)!.status = "answered";
    await calls.recover(callId, "hangup");
    expect(telephony.calls.get(externalId!)?.redirects).toHaveLength(0);
    await calls.recover(callId);
    expect(telephony.calls.get(externalId!)?.redirects).toHaveLength(1);
  });

  it("skips hangup backups for an ended placement until its provider ID arrives", async () => {
    const { calls, jobs } = service();
    const callId = await placed(calls, await seed());
    await fixture(() =>
      db.prisma.phoneCall.update({
        where: { id: callId },
        data: {
          status: "ended",
          endedAt: new Date(),
          userHangupPending: true,
          externalId: null,
          wakePending: true,
        },
      }),
    );
    await createPhoneCallWakeReconciler(db.prisma, jobs)();
    expect(jobs.enqueue).toHaveBeenCalledWith(
      expect.objectContaining({ replaceKey: phoneCallWakeJobKey(callId) }),
    );
    expect(jobs.enqueue).not.toHaveBeenCalledWith(
      expect.objectContaining({ name: "phone_call.hangup", payload: { callId } }),
    );
  });

  it("recovers later calls on the page after a failed enqueue", async () => {
    const { calls, jobs } = service();
    const ids = [await placed(calls, await seed()), await placed(calls, await seed())].sort();
    await fixture(() =>
      db.prisma.phoneCall.updateMany({ where: { id: { in: ids } }, data: { wakePending: true } }),
    );
    await fixture(() =>
      db.prisma.phoneCall.update({ where: { id: ids[1]! }, data: { userHangupPending: true } }),
    );
    jobs.enqueue.mockRejectedValueOnce(new Error("unavailable"));
    await createPhoneCallWakeReconciler(db.prisma, jobs)();
    expect(jobs.enqueue).toHaveBeenCalledWith(
      expect.objectContaining({ name: "phone_call.hangup", payload: { callId: ids[1] } }),
    );
    expect(jobs.enqueue).toHaveBeenCalledWith(
      expect.objectContaining({
        replaceKey: phoneCallWakeJobKey(ids[1]!),
        replaceLockedBefore: expect.any(Date),
      }),
    );
  });

  it("recovers a pending wake once when the media holder exits after a remote hangup", async () => {
    const run = await seed();
    const { calls, jobs } = service();
    const callId = await placed(calls, run);
    const { externalId } = await row(callId);
    const stale = await withLease(
      db.prisma,
      phoneCallLeaseKey(callId),
      { ttlMs: PHONE_CALL_LEASE_MS },
      async (lease) => {
        await calls.observe({ externalId: externalId!, status: "completed" });
        expect(await wakes(run)).toHaveLength(0);
        expect(jobs.enqueueIn).toHaveBeenCalledWith(
          expect.anything(),
          expect.objectContaining({
            name: "phone_call.wake",
            payload: { callId, threadId: run.threadId },
            replaceKey: phoneCallWakeJobKey(callId),
          }),
        );
        return lease;
      },
    );
    const reconcile = createPhoneCallWakeReconciler(db.prisma, jobs);
    await reconcile();
    expect(jobs.enqueue).toHaveBeenCalledWith(
      expect.objectContaining({
        name: "phone_call.wake",
        replaceKey: phoneCallWakeJobKey(callId),
        keepExisting: true,
      }),
    );
    await Promise.all([calls.wakeAfterMedia(callId, run.threadId), calls.recover(callId)]);
    await expect(
      calls.addLines(
        { id: callId, threadId: run.threadId },
        [{ speaker: "party", text: "Late", atMs: 1 }],
        stale,
      ),
    ).rejects.toBeInstanceOf(LeaseLostError);
    expect(await wakes(run)).toHaveLength(1);
    expect(jobs.cancelIn).toHaveBeenCalledWith(expect.anything(), phoneCallWakeJobKey(callId));
  });

  it("does not bring a delayed follow-up back into a cleared chat", async () => {
    const run = await seed();
    const { calls } = service();
    const callId = await placed(calls, run);
    await withLease(
      db.prisma,
      phoneCallLeaseKey(callId),
      { ttlMs: PHONE_CALL_LEASE_MS },
      async () => {
        await calls.finish(callId, { reason: "completed" });
        expect((await row(callId)).wakePending).toBe(true);
        await fixture(() => clearThread(db.prisma, run));
      },
    );
    await calls.wakeAfterMedia(callId, run.threadId);
    expect((await row(callId)).wakePending).toBe(false);
    expect(await wakes(run)).toHaveLength(0);
  });

  it("settles a call the provider never accepted as failed", async () => {
    const run = await seed();
    const { calls, telephony } = service();
    vi.spyOn(telephony, "placeCall").mockRejectedValueOnce(new Error("provider down"));
    expect(await place(calls, run)).toEqual({
      error: "The call could not be placed. Try again later.",
    });
    // The tool result tells the bot, so no wake repeats it.
    expect(await wakes(run)).toHaveLength(0);

    // A process that stopped between recording the call and placing it leaves no provider id.
    const stranded = await place(calls, run);
    if (!("ok" in stranded)) throw new Error(stranded.error);
    await fixture(() =>
      db.prisma.phoneCall.update({ where: { id: stranded.callId }, data: { externalId: null } }),
    );
    await calls.recover(stranded.callId);
    expect(await row(stranded.callId)).toMatchObject({ status: "ended", endReason: "failed" });
    expect(await card(run, stranded.callId)).toMatchObject({
      status: "ended",
      endReason: "failed",
    });
    expect(await wakes(run)).toHaveLength(1);
  });
});
