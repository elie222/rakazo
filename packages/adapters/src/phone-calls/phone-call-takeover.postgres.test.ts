import type { BackgroundJob, PhoneJoinStep } from "@rakazo/adapter-kit";
import { clearThread, withLease } from "@rakazo/db";
import { getLogger } from "@rakazo/logging";
import { afterAll, describe, expect, it, vi } from "vitest";
import type { fakeJobs } from "./phone-call.test-support.js";
import { phoneCallFixture, postgresOnly } from "./phone-call.test-support.js";
import { callToken, hashToken } from "./phone-call-identity.js";
import {
  PHONE_CALL_LEASE_MS,
  PHONE_CALL_MAX_UNOPENED,
  phoneCallLeaseKey,
} from "./phone-call-recovery.js";
import {
  phoneTakeoverStep,
  stopRingingUser,
  takeOverPhoneCall,
  watchPhoneTakeover,
} from "./phone-call-takeover.js";

const postgres = postgresOnly ? describe : describe.skip;
const PHONE = "(415) 555-0123";
const refusal = () => Object.assign(new Error("refused"), { status: 400 });
const lostAnswer = () => new Error("timed out");
const watchedInMs = (jobs: ReturnType<typeof fakeJobs>) => {
  const [, job] = jobs.enqueueIn.mock.lastCall as unknown as [unknown, BackgroundJob];
  return job.availableAt!.getTime() - Date.now();
};

postgres("taking over a phone call (PostgreSQL)", () => {
  const db = phoneCallFixture();
  const { fixture, seed, service, placed, row, card } = db;
  afterAll(() => db.close());

  /** Runs `work` while a process carries the AI's audio, as it does on a live call. */
  const besideAi = <T>(callId: string, work: () => Promise<T>) =>
    withLease(db.prisma, phoneCallLeaseKey(callId), { ttlMs: PHONE_CALL_LEASE_MS }, () => work());

  async function connected() {
    const run = await seed();
    const { calls, telephony, jobs } = service();
    const callId = await placed(calls, run);
    const externalId = (await row(callId)).externalId!;
    await calls.observe({ externalId, status: "answered" });
    const wakes = () =>
      fixture(() =>
        db.prisma.run.count({ where: { threadId: run.threadId, trigger: "phone_call" } }),
      );
    // The open ring's id sits where the media stream's token hash otherwise does.
    const ring = async () => (await row(callId)).streamTokenHash;
    return {
      run,
      calls,
      jobs,
      callId,
      externalId,
      wakes,
      dialed: telephony.calls.get(externalId)!,
      takeOver: (actor = run) => takeOverPhoneCall(calls, actor, callId, PHONE),
      ring,
      step: async (step: PhoneJoinStep, of?: string) =>
        phoneTakeoverStep(calls, callId, step, of ?? (await ring())),
      watch: async (of?: string) =>
        watchPhoneTakeover(calls, { callId, ring: of ?? (await ring()), externalId }),
    };
  }

  it("rings the user once from their own line, then joins them until the call ends", async () => {
    const { run, calls, jobs, callId, externalId, wakes, dialed, takeOver, step } =
      await connected();
    const taps = await Promise.allSettled([takeOver(), takeOver()]);
    expect(taps.map((tap) => tap.status).sort()).toEqual(["fulfilled", "rejected"]);
    expect(dialed.rang).toEqual([{ from: dialed.from, to: "+14155550123" }]);
    // A confirmed ring gets the time a person needs to answer.
    expect(watchedInMs(jobs)).toBeGreaterThan(80_000);
    expect(await card(run, callId)).toMatchObject({
      status: "connected",
      takeover: "ringing",
      ownerUserId: run.userId,
    });
    await expect(calls.say(run, callId, "Hello")).rejects.toMatchObject({ code: "CONFLICT" });
    // A message sent as they tapped: nobody would hear it.
    const late = { speaker: "user", text: "Hello", atMs: 0 } as const;
    expect(await calls.addLines({ ...run, id: callId }, [late], "user")).toBe(0);

    expect(await Promise.all([step("accepted"), step("accepted")])).toEqual(["join", "join"]);
    expect(await card(run, callId)).toMatchObject({ takeover: "joined", lines: 1 });
    expect(await calls.transcript(run, callId)).toMatchObject({
      status: "connected",
      lines: [{ speaker: "note" }],
    });
    // The user hung up first; the far end is let go and its status ends the call.
    expect(await step("finished")).toBe("hang_up");
    await calls.observe({ externalId, status: "completed", durationSeconds: 90 });
    expect(await row(callId)).toMatchObject({
      status: "ended",
      endReason: "completed",
      wakePending: false,
    });
    expect(await wakes()).toBe(1);
    expect(JSON.stringify(await calls.readForBot(run, callId))).not.toContain("5550123");
  });

  it("keeps the takeover note in the room reserved for the user", async () => {
    const { run, calls, callId, takeOver, step } = await connected();
    await withLease(db.prisma, phoneCallLeaseKey(callId), { ttlMs: PHONE_CALL_LEASE_MS }, (lease) =>
      calls.addLines(
        { id: callId, threadId: run.threadId },
        Array.from({ length: 551 }, () => ({ speaker: "party", text: "Hello", atMs: 0 })),
        lease,
      ),
    );
    await takeOver();
    await step("accepted");
    const { lines } = await calls.transcript(run, callId);
    expect(lines).toHaveLength(551);
    expect(lines.at(-1)?.speaker).toBe("note");
  });

  it("gives the call back to the AI when nobody pressed a key", async () => {
    const { run, calls, callId, takeOver, ring, step } = await connected();
    await takeOver();
    const first = await ring();
    // Voicemail answers, hears the prompt and is hung up: only the end of the ring follows.
    const reply = await step("finished");
    if (typeof reply === "string" || !("url" in reply)) throw new Error("The AI was not resumed");
    expect(reply.url).toBe(calls.streamUrl());
    expect(await row(callId)).toMatchObject({
      status: "connected",
      streamTokenHash: hashToken(reply.parameters.token!),
    });
    expect(await card(run, callId)).toMatchObject({ takeover: "missed", lines: 1 });

    // Late callbacks of a ring that ended change neither the call nor the next ring.
    expect(await step("accepted", first)).toBe("hang_up");
    expect((await row(callId)).status).toBe("connected");
    await takeOver();
    for (const late of ["answered", "accepted"] as const)
      expect(await step(late, first)).toBe("hang_up");
    expect(await step("finished", first)).toBe("wait");
    expect((await row(callId)).status).toBe("ringing_user");
    expect((await card(run, callId))?.takeover).toBe("ringing");
  });

  it("puts a held call back on hold when nobody pressed a key", async () => {
    const { run, calls, callId, takeOver, step } = await connected();
    const dial = vi.spyOn(calls.telephony, "ringUser");
    await fixture(() =>
      db.prisma.phoneCall.update({ where: { id: callId }, data: { status: "on_hold" } }),
    );
    await takeOver();
    const ring = new URL(dial.mock.lastCall![1].stepUrl).searchParams.get("ring");
    expect(await card(run, callId)).toMatchObject({ status: "on_hold", takeover: "ringing" });
    dial.mockRestore();
    expect(ring).toMatch(/^on_hold\./);
    await step("finished", ring!);
    expect((await row(callId)).status).toBe("on_hold");
    expect(await card(run, callId)).toMatchObject({ status: "on_hold", takeover: "missed" });
  });

  it("keeps the AI on the call as it was when the provider refuses to ring", async () => {
    const { run, calls, callId, takeOver } = await connected();
    await fixture(() =>
      db.prisma.phoneCall.update({ where: { id: callId }, data: { status: "on_hold" } }),
    );
    const before = await row(callId);
    const warn = vi.spyOn(getLogger(), "warn");
    vi.spyOn(calls.telephony, "ringUser").mockRejectedValueOnce(refusal());
    const failed = await besideAi(callId, () => takeOver().catch((error: unknown) => error));
    expect(failed).toMatchObject({ code: "CONFLICT" });
    // With its old token the AI's stream can still reconnect.
    expect(await row(callId)).toEqual(before);
    const shown = await card(run, callId);
    expect(shown?.status).toBe("on_hold");
    expect(shown?.takeover).toBeUndefined();
    const seen = [String(failed), JSON.stringify(shown), JSON.stringify(warn.mock.calls)];
    expect(seen.join()).not.toMatch(/415.{0,2}555.?0123/);
    warn.mockRestore();
  });

  it("rings the user at most three times a call, not counting a refused ring", async () => {
    const { run, calls, callId, dialed, takeOver, step } = await connected();
    const warn = vi.spyOn(getLogger(), "warn").mockReturnValue(undefined);
    const ring = vi.spyOn(calls.telephony, "ringUser");
    ring.mockRejectedValueOnce(refusal());
    await expect(besideAi(callId, takeOver)).rejects.toMatchObject({ code: "CONFLICT" });
    ring.mockRejectedValueOnce(lostAnswer());
    await expect(takeOver()).rejects.toMatchObject({ code: "CONFLICT" });
    ring.mockRestore();
    warn.mockRestore();
    for (let missed = 0; missed < 2; missed++) {
      await takeOver();
      await step("finished");
    }

    await expect(takeOver()).rejects.toMatchObject({
      code: "CONFLICT",
      message: expect.stringContaining("three times"),
    });
    expect(dialed.rang).toHaveLength(2);
    expect((await row(callId)).status).toBe("connected");
    expect(await card(run, callId)).toMatchObject({ status: "connected", takeover: "missed" });
  });

  it("brings the AI back after a crash before dialing", async () => {
    const { run, calls, jobs, callId, externalId, dialed, takeOver, ring, watch } =
      await connected();
    await fixture(() =>
      db.prisma.phoneCall.update({ where: { id: callId }, data: { status: "on_hold" } }),
    );
    const dial = vi.spyOn(calls.telephony, "ringUser");
    dial.mockReturnValueOnce(new Promise(() => undefined));
    void takeOver();
    await vi.waitFor(() => expect(dial).toHaveBeenCalled());
    expect(await card(run, callId)).toMatchObject({ takeover: "ringing" });
    const open = await ring();
    expect(jobs.enqueueIn).toHaveBeenLastCalledWith(
      expect.anything(),
      expect.objectContaining({
        name: "phone_call.takeover",
        payload: { callId, ring: open, externalId },
      }),
    );
    // Well before the provider gives up on a call nobody carries.
    expect(watchedInMs(jobs)).toBeLessThan(20_000);

    await watch();
    const back = await row(callId);
    expect(back.status).toBe("on_hold");
    expect(await card(run, callId)).toMatchObject({ status: "on_hold", takeover: "missed" });
    expect(dialed.redirects).toHaveLength(1);
    expect(hashToken(dialed.redirects[0]!.parameters.token!)).toBe(back.streamTokenHash);
    // The job may run again, or outlive its ring.
    await watch(open);
    expect(dialed.redirects).toHaveLength(1);
  });

  it.each([1, 2])("brings the AI back at once when %i provider requests fail", async (failures) => {
    const { run, calls, jobs, callId, dialed, takeOver } = await connected();
    vi.spyOn(calls.telephony, "ringUser").mockRejectedValueOnce(lostAnswer());
    if (failures === 2)
      vi.spyOn(calls.telephony, "redirectCall").mockRejectedValueOnce(lostAnswer());
    await expect(takeOver()).rejects.toThrow("The AI is still on the call. Try again.");
    expect(await card(run, callId)).toMatchObject({ takeover: "unreachable", takeoverRings: 1 });
    expect(await row(callId)).toMatchObject({
      status: "connected",
      streamTokenHash: hashToken(callToken(callId)),
    });
    expect(dialed.redirects).toHaveLength(2 - failures);
    expect(jobs.enqueueIn).toHaveBeenLastCalledWith(
      expect.anything(),
      expect.objectContaining({ name: "phone_call.recover" }),
    );
  });

  it("reports a refused ring without waiting for the AI, whose job looks at once", async () => {
    const { calls, jobs, takeOver } = await connected();
    vi.spyOn(calls.telephony, "ringUser").mockRejectedValueOnce(refusal());
    const look = vi.spyOn(calls.telephony, "getCall");
    await expect(takeOver()).rejects.toMatchObject({ code: "CONFLICT" });
    expect(look).not.toHaveBeenCalled();
    expect(jobs.enqueueIn).toHaveBeenLastCalledWith(
      expect.anything(),
      expect.objectContaining({ name: "phone_call.recover" }),
    );
    expect(watchedInMs(jobs)).toBeLessThanOrEqual(0);
  });

  it.each(["rings", "is stopped"])(
    "does not end a call without audio when the user's phone %s meanwhile",
    async (moment) => {
      const { run, calls, callId, externalId, dialed, takeOver } = await connected();
      await calls.recover(callId);
      await fixture(() =>
        db.prisma.phoneCall.update({
          where: { id: callId },
          data: { handoverUntil: new Date(0) },
        }),
      );
      vi.spyOn(calls.telephony, "getCall").mockImplementationOnce(async () => {
        await takeOver();
        if (moment === "is stopped") await stopRingingUser(calls, run, callId);
        return { externalId, status: "answered" };
      });
      await calls.recover(callId, "recover", PHONE_CALL_MAX_UNOPENED);
      expect(dialed.status).toBe("answered");
      expect(await row(callId)).toMatchObject({
        status: moment === "rings" ? "ringing_user" : "connected",
        endReason: null,
        outcome: null,
      });
    },
  );

  it("leaves the next look at a ring to another worker while it asks the provider", async () => {
    const { calls, jobs, callId, externalId, dialed, takeOver, ring, watch } = await connected();
    await takeOver();
    const open = await ring();
    jobs.enqueueIn.mockClear();
    const look = vi.spyOn(calls.telephony, "getCall");
    look.mockReturnValueOnce(new Promise(() => undefined));
    // This worker is killed here: nothing after the look runs.
    void watch();
    await vi.waitFor(() => expect(look).toHaveBeenCalled());
    expect(jobs.enqueueIn).toHaveBeenLastCalledWith(
      expect.anything(),
      expect.objectContaining({
        name: "phone_call.takeover",
        payload: { callId, ring: open, externalId },
      }),
    );
    expect(watchedInMs(jobs)).toBeLessThan(60_000);
    // The next look ends the ring even when the provider does not say how the call is.
    look.mockRejectedValueOnce(Object.assign(new Error("denied"), { status: 401 }));
    await watch(open);
    expect(dialed.redirects).toHaveLength(1);
    expect((await row(callId)).status).toBe("connected");
  });

  it("keeps a user who joined before the ring request failed, and watches their call", async () => {
    const { calls, jobs, callId, dialed, takeOver, step, watch } = await connected();
    vi.spyOn(calls.telephony, "ringUser").mockImplementationOnce(async () => {
      expect(await step("accepted")).toBe("join");
      throw lostAnswer();
    });
    await takeOver();
    await watch();
    expect((await row(callId)).status).toBe("with_user");
    expect(dialed.redirects).toEqual([]);
    expect(jobs.enqueueIn).toHaveBeenLastCalledWith(
      expect.anything(),
      expect.objectContaining({ name: "phone_call.takeover" }),
    );
  });

  it("does not replace a newer ring's job during a provider lookup", async () => {
    const { calls, jobs, takeOver, step, ring, watch, externalId } = await connected();
    await takeOver();
    vi.spyOn(calls.telephony, "getCall").mockImplementationOnce(async () => {
      await step("finished");
      await takeOver();
      return { externalId, status: "answered" };
    });
    const first = await ring();
    await watch(first);
    const second = await ring();
    expect(second).not.toBe(first);
    expect(jobs.enqueue).not.toHaveBeenCalled();
    expect(jobs.enqueueIn).toHaveBeenLastCalledWith(
      expect.anything(),
      expect.objectContaining({ payload: expect.objectContaining({ ring: second }) }),
    );
  });

  it("hangs up when the call was deleted while the user was on it", async () => {
    const { callId, dialed, takeOver, ring, step, watch } = await connected();
    await takeOver();
    await step("accepted");
    const joined = await ring();
    await fixture(() => db.prisma.phoneCall.delete({ where: { id: callId } }));
    await watch(joined);
    expect(dialed.status).toBe("completed");
  });

  it("speaks the call's language to the far end and the app's to the user", async () => {
    const { run, calls, callId, takeOver, step } = await connected();
    await fixture(async () => {
      await db.prisma.phoneCall.update({ where: { id: callId }, data: { language: "Spanish" } });
      await db.prisma.user.update({ where: { id: run.userId }, data: { locale: "fr" } });
    });
    const dial = vi.spyOn(calls.telephony, "ringUser");
    await takeOver();
    expect(dial.mock.lastCall![1].introduction.language).toBe("es-MX");
    // The provider may sign the address decoded, so nothing in it needs encoding.
    expect(dial.mock.lastCall![1].stepUrl).not.toContain("%");
    dial.mockRestore();
    expect(await step("answered")).toMatchObject({ ask: { language: "fr-CA" } });
    expect(await step("finished")).toMatchObject({ say: { language: "es-MX" } });
  });

  it("brings the AI back when the user stops the ring, and ignores a late 1", async () => {
    const { run, calls, callId, dialed, takeOver, ring, step } = await connected();
    const stop = (actor = run) => stopRingingUser(calls, actor, callId);
    await takeOver();
    const stopped = await ring();
    await expect(stop(await seed())).rejects.toMatchObject({ code: "NOT_FOUND" });
    expect(await ring()).toBe(stopped);

    await stop();
    const back = await row(callId);
    expect(back.status).toBe("connected");
    const resumed = dialed.redirects[0]!;
    expect(hashToken(resumed.parameters.token!)).toBe(back.streamTokenHash);
    expect(resumed.say?.text).toContain("The assistant is back");
    expect(await card(run, callId)).toMatchObject({ takeover: "stopped", takeoverRings: 1 });
    expect(await step("accepted", stopped)).toBe("hang_up");
    // The ring ended by itself in the same moment: both answers open the same stream.
    expect(await step("finished", stopped)).toEqual(resumed);
    await expect(stop()).rejects.toMatchObject({ code: "CONFLICT" });
    expect(await row(callId)).toEqual(back);

    await takeOver();
    await step("accepted");
    await expect(stop()).rejects.toMatchObject({ code: "CONFLICT" });
    expect((await row(callId)).status).toBe("with_user");
  });

  it("brings the AI back when the ring ends after the provider failed to stop it", async () => {
    const { run, calls, callId, takeOver, ring, step } = await connected();
    await takeOver();
    const failed = await ring();
    vi.spyOn(calls.telephony, "redirectCall").mockRejectedValueOnce(lostAnswer());
    await expect(stopRingingUser(calls, run, callId)).rejects.toThrow("timed out");
    expect(await step("accepted", failed)).toBe("hang_up");
    expect(await step("finished", failed)).toMatchObject({
      parameters: { token: callToken(callId) },
    });
    expect(await row(callId)).toMatchObject({
      status: "connected",
      streamTokenHash: hashToken(callToken(callId)),
    });
  });

  it.each([
    ["The call has ended.", "ended"],
    ["The AI is still on the call.", "stopped"],
  ])("says %s when the call was %s before the ring was refused", async (message, by) => {
    const { run, calls, callId, takeOver } = await connected();
    vi.spyOn(calls.telephony, "ringUser").mockImplementationOnce(async () => {
      if (by === "ended") await calls.end(run, callId);
      else await stopRingingUser(calls, run, callId);
      throw refusal();
    });
    await expect(takeOver()).rejects.toThrow(message);
    expect((await card(run, callId))?.takeoverRings).toBe(0);
  });

  it("refunds only the refused ring when another window stopped it and rang again", async () => {
    const { run, calls, callId, takeOver, ring } = await connected();
    let second: string | undefined;
    vi.spyOn(calls.telephony, "ringUser").mockImplementationOnce(async () => {
      await stopRingingUser(calls, run, callId);
      await takeOver();
      second = await ring();
      throw refusal();
    });
    await expect(takeOver()).rejects.toMatchObject({ code: "CONFLICT" });
    expect(await ring()).toBe(second);
    expect(await card(run, callId)).toMatchObject({ takeover: "ringing", takeoverRings: 1 });
  });

  it.each(["succeeds", "fails"])(
    "rings again only once the request to stop a ring %s, so it cannot cut the new one off",
    async (outcome) => {
      const { run, calls, callId, dialed, takeOver } = await connected();
      await takeOver();
      vi.spyOn(calls.telephony, "redirectCall").mockImplementationOnce(async () => {
        await expect(takeOver()).rejects.toMatchObject({ code: "CONFLICT" });
        // A process that dies here blocks nobody for long, and the recover job not at all.
        const { handoverUntil } = await fixture(() =>
          db.prisma.phoneCall.findUniqueOrThrow({ where: { id: callId } }),
        );
        expect(handoverUntil!.getTime() - Date.now()).toBeLessThan(20_000);
        if (outcome === "fails") throw lostAnswer();
      });
      const stopped = stopRingingUser(calls, run, callId);
      if (outcome === "fails") await expect(stopped).rejects.toThrow("timed out");
      else await stopped;
      expect(dialed.rang).toHaveLength(1);
      expect(await card(run, callId)).toMatchObject({ takeover: "stopped", takeoverRings: 1 });
      await takeOver();
      expect(dialed.rang).toHaveLength(2);
    },
  );

  it("does not cut off a new ring when the provider first refused the AI's return", async () => {
    const { run, calls, callId, dialed, takeOver } = await connected();
    await takeOver();
    vi.spyOn(calls.telephony, "redirectCall").mockImplementationOnce(async () => {
      // The provider did open the AI's stream, which ends the wait for it.
      await fixture(() =>
        db.prisma.phoneCall.update({ where: { id: callId }, data: { handoverUntil: null } }),
      );
      await takeOver();
      throw Object.assign(new Error("busy"), { status: 503 });
    });
    await stopRingingUser(calls, run, callId);
    expect(dialed.rang).toHaveLength(2);
    expect(dialed.redirects).toEqual([]);
    expect((await row(callId)).status).toBe("ringing_user");
  });

  it("rings nobody while the AI's audio moves to a new stream", async () => {
    const { callId, dialed, takeOver } = await connected();
    const moving = (handoverUntil: Date) =>
      fixture(() => db.prisma.phoneCall.update({ where: { id: callId }, data: { handoverUntil } }));
    await moving(new Date(Date.now() + 60_000));
    await expect(takeOver()).rejects.toMatchObject({ code: "CONFLICT" });
    expect(dialed.rang).toEqual([]);
    await moving(new Date(0));
    await takeOver();
    expect(dialed.rang).toHaveLength(1);
  });

  it("finishes a ring but starts none once clearing the chat removed the card", async () => {
    const { run, callId, dialed, takeOver, watch } = await connected();
    await takeOver();
    await fixture(() => clearThread(db.prisma, run));
    await watch();
    expect((await row(callId)).status).toBe("connected");
    await expect(takeOver()).rejects.toMatchObject({ code: "CONFLICT" });
    expect(dialed.rang).toHaveLength(1);
    expect((await row(callId)).status).toBe("connected");
  });

  it("keeps a taken over call to its owner and to calls someone answered", async () => {
    const { calls, callId, dialed, takeOver } = await connected();
    await expect(takeOver(await seed())).rejects.toMatchObject({ code: "NOT_FOUND" });
    await expect(takeOverPhoneCall(calls, await seed(), callId, "911")).rejects.toMatchObject({
      code: "BAD_REQUEST",
    });
    await fixture(() =>
      db.prisma.phoneCall.update({ where: { id: callId }, data: { status: "dialing" } }),
    );
    await expect(takeOver()).rejects.toMatchObject({ code: "CONFLICT" });
    expect(dialed.rang).toEqual([]);
  });

  it.each(["ringing", "joined"] as const)("ends the call for everyone while %s", async (state) => {
    const { run, calls, callId, dialed, takeOver, step, wakes } = await connected();
    await takeOver();
    if (state === "joined") await step("accepted");
    await calls.end(run, callId);
    await expect(takeOver()).rejects.toThrow("The call has ended.");
    expect(dialed.status).toBe("completed");
    expect(await step("finished")).toBe("hang_up");
    expect(await step("accepted")).toBe("hang_up");
    expect(await row(callId)).toMatchObject({ status: "ended", endReason: "ended_by_user" });
    expect(await wakes()).toBe(1);
  });

  it.each(["ringing", "joined"] as const)("never brings the AI back while %s", async (state) => {
    const { calls, callId, externalId, dialed, takeOver, step, watch, wakes } = await connected();
    await takeOver();
    if (state === "joined") await step("accepted");
    await withLease(
      db.prisma,
      phoneCallLeaseKey(callId),
      { ttlMs: PHONE_CALL_LEASE_MS },
      async (lease) => {
        expect(await calls.requestHangup(callId, { lease, outcome: "Early" })).toBeUndefined();
        expect((await row(callId)).outcome).toBeNull();
        expect(await calls.redirect(callId, externalId, { lease })).toBe(false);
      },
    );
    // A recover job that was already running leaves the call alone.
    await calls.recover(callId);
    expect(dialed.redirects).toEqual([]);
    // The takeover job settles a call whose last callback was lost.
    dialed.status = "completed";
    await watch();
    expect(dialed.redirects).toEqual([]);
    expect(await row(callId)).toMatchObject({ status: "ended", wakePending: false });
    expect(await wakes()).toBe(1);
  });
});
