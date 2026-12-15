import { phoneCallRecoverJobKey, VoiceAccountError } from "@rakazo/adapter-kit";
import { ClientError } from "@rakazo/core";
import { afterAll, describe, expect, it, vi } from "vitest";
import { phoneCallFixture, postgresOnly } from "./phone-call.test-support.js";
import type { PlaceCallRun } from "./phone-call-service.js";

const postgres = postgresOnly ? describe : describe.skip;

postgres("phone calls (PostgreSQL)", () => {
  const db = phoneCallFixture();
  const { fixture, seed, service, place, placed, row, card } = db;
  afterAll(() => db.close());

  const wakes = (run: PlaceCallRun) =>
    fixture(() =>
      db.prisma.run.findMany({
        where: { threadId: run.threadId, trigger: "phone_call" },
        include: { task: { select: { prompt: true } } },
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
    expect(wake[0]?.task?.prompt).toContain("to Corner Bistro ended (completed)");
    expect(jobs.cancelIn).toHaveBeenCalledWith(expect.anything(), phoneCallRecoverJobKey(callId));
    expect(jobs.enqueue).toHaveBeenCalledWith(
      expect.objectContaining({ payload: expect.objectContaining({ runId: wake[0]!.id }) }),
    );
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
