import { withLease } from "@rakazo/db";
import { getLogger } from "@rakazo/logging";
import { afterAll, describe, expect, it, vi } from "vitest";
import { phoneCallFixture, postgresOnly } from "./phone-call.test-support.js";
import { hashToken } from "./phone-call-identity.js";
import { PHONE_CALL_LEASE_MS, phoneCallLeaseKey } from "./phone-call-recovery.js";
import { phoneTakeoverStep, takeOverPhoneCall } from "./phone-call-takeover.js";

const postgres = postgresOnly ? describe : describe.skip;
const PHONE = "(415) 555-0123";

postgres("taking over a phone call (PostgreSQL)", () => {
  const db = phoneCallFixture();
  const { fixture, seed, service, placed, row, card } = db;
  afterAll(() => db.close());

  async function connected() {
    const run = await seed();
    const { calls, telephony } = service();
    const callId = await placed(calls, run);
    const externalId = (await row(callId)).externalId!;
    await calls.observe({ externalId, status: "answered" });
    const wakes = () =>
      fixture(() =>
        db.prisma.run.count({ where: { threadId: run.threadId, trigger: "phone_call" } }),
      );
    return {
      run,
      calls,
      callId,
      externalId,
      wakes,
      dialed: telephony.calls.get(externalId)!,
      takeOver: (actor = run) => takeOverPhoneCall(calls, actor, callId, PHONE),
      step: (step: "accepted" | "finished", onHold = false) =>
        phoneTakeoverStep(calls, callId, step, onHold),
    };
  }

  it("rings the user once from their own line, then joins them until the call ends", async () => {
    const { run, calls, callId, externalId, wakes, dialed, takeOver, step } = await connected();
    const taps = await Promise.allSettled([takeOver(), takeOver()]);
    expect(taps.map((tap) => tap.status).sort()).toEqual(["fulfilled", "rejected"]);
    expect(dialed.rang).toEqual([{ from: dialed.from, to: "+14155550123" }]);
    expect(await card(run, callId)).toMatchObject({ status: "connected", takeover: "ringing" });
    await expect(calls.say(run, callId, "Hello")).rejects.toMatchObject({ code: "CONFLICT" });

    expect(await step("accepted")).toBe("join");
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

  it("gives the call back to the AI when nobody pressed a key", async () => {
    const { run, calls, callId, takeOver, step } = await connected();
    await takeOver();
    // Voicemail answers, hears the prompt and is hung up: only the end of the ring follows.
    const reply = await step("finished");
    if (typeof reply === "string" || !("url" in reply)) throw new Error("The AI was not resumed");
    expect(reply.url).toBe(calls.streamUrl());
    expect(await row(callId)).toMatchObject({
      status: "connected",
      streamTokenHash: hashToken(reply.parameters.token!),
    });
    const resumed = await card(run, callId);
    expect(resumed).toMatchObject({ status: "connected", lines: 1 });
    expect(resumed?.takeover).toBeUndefined();

    // A key press handled after the ring already ended must not mark them as on the line.
    expect(await step("accepted")).toBe("hang_up");
    expect((await row(callId)).status).toBe("connected");

    await takeOver();
    expect((await card(run, callId))?.takeover).toBe("ringing");
  });

  it("puts a held call back on hold when nobody pressed a key", async () => {
    const { run, calls, callId, takeOver, step } = await connected();
    await fixture(() =>
      db.prisma.phoneCall.update({ where: { id: callId }, data: { status: "on_hold" } }),
    );
    const ring = vi.spyOn(calls.telephony, "ringUser");
    await takeOver();
    expect(new URL(ring.mock.lastCall![1].stepUrl).searchParams.get("hold")).toBe("1");
    ring.mockRestore();
    await step("finished", true);
    expect((await row(callId)).status).toBe("on_hold");
    expect((await card(run, callId))?.status).toBe("on_hold");
  });

  it("keeps the AI on the call as it was when the provider refuses to ring", async () => {
    const { run, calls, callId, takeOver } = await connected();
    await fixture(() =>
      db.prisma.phoneCall.update({ where: { id: callId }, data: { status: "on_hold" } }),
    );
    const warn = vi.spyOn(getLogger(), "warn");
    vi.spyOn(calls.telephony, "ringUser").mockRejectedValueOnce(new Error("refused"));
    const failed = await takeOver().catch((error: unknown) => error);
    expect(failed).toMatchObject({ code: "CONFLICT" });
    expect((await row(callId)).status).toBe("on_hold");
    const shown = await card(run, callId);
    expect(shown?.status).toBe("on_hold");
    expect(shown?.takeover).toBeUndefined();
    const seen = [String(failed), JSON.stringify(shown), JSON.stringify(warn.mock.calls)];
    expect(seen.join()).not.toMatch(/415.{0,2}555.?0123/);
    warn.mockRestore();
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
    expect(dialed.status).toBe("completed");
    expect(await step("finished")).toBe("hang_up");
    expect(await step("accepted")).toBe("hang_up");
    expect(await row(callId)).toMatchObject({ status: "ended", endReason: "ended_by_user" });
    expect(await wakes()).toBe(1);
  });

  it.each(["ringing", "joined"] as const)("never brings the AI back while %s", async (state) => {
    const { calls, callId, externalId, dialed, takeOver, step, wakes } = await connected();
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
    // After a restart only the recover job is left. It watches, and settles a lost callback.
    await calls.recover(callId);
    expect(dialed.redirects).toEqual([]);
    dialed.status = "completed";
    await calls.recover(callId);
    expect(await row(callId)).toMatchObject({ status: "ended", wakePending: false });
    expect(await wakes()).toBe(1);
  });
});
