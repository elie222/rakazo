import type { Routine } from "@rakazo/contracts";
import { defaultCronPreset, draftFromRoutine, emptyRoutineDraft, routineCopy } from "@rakazo/core";
import { afterEach, describe, expect, it, vi } from "vitest";
import { routineDraftChanged, routineEditDraft, routineSaveRequest } from "./routine-draft";

const routine: Routine = {
  id: "routine-1",
  botId: "bot-1",
  name: "Inbox",
  prompt: "Summarize my inbox.\n",
  crons: ["0 9 * * 1-5"],
  timezone: "Europe/Berlin",
  active: true,
  notify: true,
  inChat: false,
  webhookEnabled: false,
  githubEnabled: false,
  messageProvider: null,
  emailSenders: null,
  eventFilters: {},
  modelProvider: null,
  modelId: null,
  thinkingLevel: null,
  watch: null,
  watchState: null,
  lastRunAt: null,
  nextRunAt: null,
  endsAt: null,
  createdAt: "2026-11-01T00:00:00.000Z",
};

describe("routineSaveRequest", () => {
  it("clears the end when an email trigger is added, which takes no end", () => {
    const ending = { ...routine, endsAt: "2031-11-30T17:00:00.000Z" };
    const draft = draftFromRoutine(ending);
    expect(routineSaveRequest({ ...draft, emailSenders: "owner" }, ending, "bot-1", "UTC")).toEqual(
      {
        update: {
          routineId: ending.id,
          expectedSubscriptions: [],
          subscriptions: [{ kind: "email", senders: "owner" }],
          endsAt: null,
        },
      },
    );
  });

  it("sends an end only when its day changes, and on a new routine as that day ends", () => {
    const ending = { ...routine, endsAt: "2031-11-30T17:00:00.000Z" };
    const draft = draftFromRoutine(ending);
    expect(routineSaveRequest({ ...draft, name: "Mail" }, ending, "bot-1", "UTC")).toEqual({
      update: { routineId: ending.id, name: "Mail" },
    });
    expect(routineSaveRequest({ ...draft, endsOn: "" }, ending, "bot-1", "UTC")).toEqual({
      update: { routineId: ending.id, endsAt: null },
    });
    const created = routineSaveRequest(
      { ...draftFromRoutine(routine), endsOn: "2031-12-24" },
      null,
      "bot-1",
      "Europe/Berlin",
    );
    expect("create" in created && created.create.endsAt).toBe("2031-12-24T22:59:59.999Z");
  });

  it("gives a new routine with a webhook no end", () => {
    const created = routineSaveRequest(
      { ...draftFromRoutine(routine), webhookEnabled: true, endsOn: "2031-12-24" },
      null,
      "bot-1",
      "UTC",
    );
    expect("create" in created && created.create.endsAt).toBeUndefined();
  });

  it("sends Use my computer only when the owner flips it, and never to a copy", () => {
    const own = { ...routine, useComputer: false };
    const draft = draftFromRoutine(own);
    expect(routineSaveRequest({ ...draft, name: "Mail" }, own, "bot-1", "UTC")).toEqual({
      update: { routineId: own.id, name: "Mail" },
    });
    // Turning it on approves the prompt shown, so it goes with it.
    expect(routineSaveRequest({ ...draft, useComputer: true }, own, "bot-1", "UTC")).toEqual({
      update: { routineId: own.id, useComputer: true, prompt: own.prompt },
    });
    expect(
      routineSaveRequest(
        { ...draft, useComputer: false },
        { ...own, useComputer: true },
        "bot-1",
        "UTC",
      ),
    ).toEqual({ update: { routineId: own.id, useComputer: false } });
    // A routine the server doesn't offer it for never sends it.
    expect(
      routineSaveRequest(
        { ...draftFromRoutine(routine), useComputer: true },
        routine,
        "bot-1",
        "UTC",
      ),
    ).toEqual({ unchanged: true });
    const copy = routineSaveRequest({ ...draft, useComputer: true }, null, "bot-1", "UTC", {
      ...own,
      useComputer: true,
    });
    expect("create" in copy && copy.create).not.toHaveProperty("useComputer");
  });

  it("allows Use my computer on a routine whose webhook was already saved", () => {
    const hooked = { ...routine, useComputer: false, webhookEnabled: true };
    expect(
      routineSaveRequest(
        { ...draftFromRoutine(hooked), useComputer: true },
        hooked,
        "bot-1",
        "UTC",
      ),
    ).toEqual({ update: { routineId: hooked.id, useComputer: true, prompt: hooked.prompt } });
  });

  it("approves again the prompt shown when a save edits it while Use my computer is on", () => {
    const own = { ...routine, useComputer: true };
    const draft = draftFromRoutine(own);
    expect(routineSaveRequest({ ...draft, prompt: " Twice " }, own, "bot-1", "UTC")).toEqual({
      update: { routineId: own.id, prompt: "Twice", useComputer: true },
    });
    expect(routineSaveRequest({ ...draft, active: !own.active }, own, "bot-1", "UTC")).toEqual({
      update: { routineId: own.id, active: !own.active },
    });
  });

  it("creates a paused copy that keeps the triggers it can't show, but not the model", () => {
    const hooked = {
      ...routine,
      crons: [],
      webhookEnabled: true,
      eventFilters: { webhook: { contains: ["invoice"] } },
      inChat: true,
      notify: false,
      modelProvider: "openai-compatible",
      modelId: "model-1",
    };
    const copy = routineCopy(hooked, "Inbox (copy)")!;
    expect(routineSaveRequest(draftFromRoutine(copy), null, "bot-1", "UTC", copy)).toEqual({
      create: expect.objectContaining({
        name: "Inbox (copy)",
        active: false,
        crons: [],
        subscriptions: [{ kind: "webhook", contains: ["invoice"] }],

        inChat: true,
        notify: false,
      }),
    });
    expect(
      routineSaveRequest(draftFromRoutine(copy), null, "bot-1", "UTC", copy),
    ).not.toHaveProperty("create.modelId");
    // Removing the only trigger still asks for one.
    const unhooked = { ...draftFromRoutine(copy), webhookEnabled: false };
    expect(routineSaveRequest(unhooked, null, "bot-1", "UTC", copy)).toEqual({ error: "trigger" });
    // A one-time routine is only set up from chat, so it has no copy.
    expect(routineCopy({ ...routine, crons: ["@once"] }, "Once (copy)")).toBeNull();
  });

  it("strips creator-only triggers when copying another member's scheduled routine", () => {
    const shared: Routine = {
      ...routine,
      editable: false,
      crons: ["0 9 * * *"],
      webhookEnabled: true,
      githubEnabled: true,
      emailSenders: "owner",
    };
    const copy = routineCopy(shared, "Inbox (copy)")!;
    expect(routineSaveRequest(draftFromRoutine(copy), null, "bot-1", "UTC", copy)).toEqual({
      create: expect.objectContaining({
        name: "Inbox (copy)",
        crons: ["0 9 * * *"],
        subscriptions: [],
      }),
    });
    expect(
      routineSaveRequest(draftFromRoutine(copy), null, "bot-1", "UTC", copy),
    ).not.toHaveProperty("create.emailSenders");
  });

  it("creates a copy in the zone of the routine it copies, not the device's", () => {
    const copy = routineCopy({ ...routine, timezone: "America/New_York" }, "Inbox (copy)")!;
    expect(
      routineSaveRequest(draftFromRoutine(copy), null, "bot-1", "Australia/Sydney", copy),
    ).toEqual({ create: expect.objectContaining({ timezone: "America/New_York" }) });
  });

  it("creates a routine with the device zone and its schedules", () => {
    const draft = {
      ...emptyRoutineDraft(),
      name: " Inbox ",
      prompt: "Summarize.",
      schedules: [defaultCronPreset()],
    };
    expect(routineSaveRequest(draft, null, "bot-1", "Asia/Tokyo")).toEqual({
      create: {
        botId: "bot-1",
        name: "Inbox",
        prompt: "Summarize.",
        crons: ["0 9 * * *"],
        timezone: "Asia/Tokyo",
        subscriptions: [],
        active: true,
        notify: true,
      },
    });
  });

  it("creates a routine whose only trigger is a webhook added here", () => {
    const draft = {
      ...emptyRoutineDraft(),
      name: "Deploys",
      prompt: "Check.",
      webhookEnabled: true,
    };
    expect(routineDraftChanged({ ...emptyRoutineDraft(), webhookEnabled: true }, null)).toBe(true);
    expect(routineSaveRequest(draft, null, "bot-1", "UTC")).toEqual({
      create: {
        botId: "bot-1",
        name: "Deploys",
        prompt: "Check.",
        crons: [],
        timezone: "UTC",
        active: true,
        notify: true,
        subscriptions: [{ kind: "webhook" }],
      },
    });
  });

  it("creates a routine whose only trigger is a chat app added here", () => {
    const draft = {
      ...emptyRoutineDraft(),
      name: "Standup",
      prompt: "Reply.",
      messageProvider: "teams",
    };
    expect(routineDraftChanged({ ...emptyRoutineDraft(), messageProvider: "teams" }, null)).toBe(
      true,
    );
    expect(routineSaveRequest(draft, null, "bot-1", "UTC")).toEqual({
      create: {
        botId: "bot-1",
        name: "Standup",
        prompt: "Reply.",
        crons: [],
        timezone: "UTC",
        active: true,
        notify: true,
        subscriptions: [{ kind: "chat", provider: "teams" }],
      },
    });
  });

  it("adds a chat app trigger to a routine and removes it again", () => {
    const opened = draftFromRoutine(routine);
    expect(
      routineSaveRequest({ ...opened, messageProvider: "slack" }, routine, "bot-1", "UTC"),
    ).toEqual({
      update: {
        routineId: "routine-1",
        expectedSubscriptions: [],
        subscriptions: [{ kind: "chat", provider: "slack" }],
      },
    });
    const chatted = { ...routine, messageProvider: "slack" };
    expect(
      routineSaveRequest({ ...opened, messageProvider: null }, chatted, "bot-1", "UTC"),
    ).toEqual({
      update: {
        routineId: "routine-1",
        expectedSubscriptions: [{ kind: "chat", provider: "slack" }],
        subscriptions: [],
      },
    });
  });

  it("asks for a name, an instruction and a trigger before saving", () => {
    const named = { ...emptyRoutineDraft(), name: "Inbox" };
    expect(routineSaveRequest(emptyRoutineDraft(), null, "bot-1", "UTC")).toEqual({
      error: "name",
    });
    expect(routineSaveRequest(named, null, "bot-1", "UTC")).toEqual({ error: "prompt" });
    expect(routineSaveRequest({ ...named, prompt: "Go." }, null, "bot-1", "UTC")).toEqual({
      error: "trigger",
    });
  });

  it("finds nothing to save in a routine that was only opened", () => {
    expect(routineSaveRequest(draftFromRoutine(routine), routine, "bot-1", "UTC")).toEqual({
      unchanged: true,
    });
  });

  it("sends only the fields that changed", () => {
    const draft = { ...draftFromRoutine(routine), active: false };
    expect(routineSaveRequest(draft, routine, "bot-1", "UTC")).toEqual({
      update: { routineId: "routine-1", active: false },
    });
  });

  it("keeps a webhook as the only trigger once the last schedule goes", () => {
    const hooked = { ...routine, webhookEnabled: true };
    const draft = { ...draftFromRoutine(hooked), schedules: [] };
    expect(routineSaveRequest(draft, hooked, "bot-1", "UTC")).toEqual({
      update: { routineId: "routine-1", crons: [] },
    });
    expect(routineSaveRequest(draft, routine, "bot-1", "UTC")).toEqual({ error: "trigger" });
  });

  it("creates and changes an email trigger, and needs a trigger once it goes", () => {
    const draft = {
      ...emptyRoutineDraft(),
      name: "Mail",
      prompt: "File it.",
      emailSenders: "owner" as const,
    };
    expect(routineSaveRequest(draft, null, "bot-1", "UTC")).toMatchObject({
      create: { crons: [], subscriptions: [{ kind: "email", senders: "owner" }] },
    });

    const mailed = { ...routine, crons: [], emailSenders: "owner" as const };
    const widened = { ...draftFromRoutine(mailed), emailSenders: "domain" as const };
    expect(routineSaveRequest(widened, mailed, "bot-1", "UTC")).toEqual({
      update: {
        routineId: "routine-1",
        expectedSubscriptions: [{ kind: "email", senders: "owner" }],
        subscriptions: [{ kind: "email", senders: "domain" }],
      },
    });
    const removed = { ...draftFromRoutine(mailed), emailSenders: null };
    expect(routineSaveRequest(removed, mailed, "bot-1", "UTC")).toEqual({ error: "trigger" });
  });

  it("removes a trigger set up on web, and needs another once the last one goes", () => {
    const hooked = { ...routine, crons: [], webhookEnabled: true, githubEnabled: true };
    const opened = draftFromRoutine(hooked);
    expect(
      routineSaveRequest({ ...opened, webhookEnabled: false }, hooked, "bot-1", "UTC"),
    ).toEqual({
      update: {
        routineId: "routine-1",
        expectedSubscriptions: [{ kind: "webhook" }, { kind: "git" }],
        subscriptions: [{ kind: "git" }],
      },
    });
    expect(
      routineSaveRequest(
        { ...opened, webhookEnabled: false, githubEnabled: false },
        hooked,
        "bot-1",
        "UTC",
      ),
    ).toEqual({ error: "trigger" });
  });

  it("preserves an HTTP watch when editing its routine from mobile", () => {
    const watched: Routine = {
      ...routine,
      crons: [],
      watch: { kind: "http", url: "https://example.com/status", everyMinutes: 5, loud: false },
    };
    const opened = draftFromRoutine(watched);
    expect(routineSaveRequest({ ...opened, name: "Status" }, watched, "bot-1", "UTC")).toEqual({
      update: { routineId: "routine-1", name: "Status" },
    });
    expect(routineSaveRequest({ ...opened, watch: null }, watched, "bot-1", "UTC")).toEqual({
      error: "trigger",
    });
  });

  it("never rewrites a one-shot's schedule", () => {
    const once = { ...routine, crons: ["@once"] };
    const draft = { ...draftFromRoutine(once), name: "Call Dana" };
    expect(routineSaveRequest(draft, once, "bot-1", "UTC")).toEqual({
      update: { routineId: "routine-1", name: "Call Dana" },
    });
  });
});

describe("routineDraftChanged", () => {
  it("counts an opened routine as unchanged even when it could not be saved as is", () => {
    const bare = { ...routine, crons: [] };
    expect(routineDraftChanged(draftFromRoutine(bare), bare)).toBe(false);
    expect(routineDraftChanged({ ...draftFromRoutine(bare), name: "Mail" }, bare)).toBe(true);
  });

  it("counts a new routine as changed once anything is filled in", () => {
    expect(routineDraftChanged(emptyRoutineDraft(), null)).toBe(false);
    expect(routineDraftChanged({ ...emptyRoutineDraft(), prompt: "Go." }, null)).toBe(true);
  });
});

describe("chat app swaps", () => {
  it("drops a copied chat condition when the copy starts from another app", () => {
    const chatted: Routine = {
      ...routine,
      messageProvider: "slack",
      eventFilters: { chat: { where: { from: ["U123"] } } },
    };
    const copied = { ...draftFromRoutine(chatted), messageProvider: "teams" };
    const request = routineSaveRequest(copied, null, "bot-1", "UTC", chatted);
    expect(request).toMatchObject({
      create: { subscriptions: [{ kind: "chat", provider: "teams" }] },
    });
    expect("create" in request && request.create.subscriptions).toEqual([
      { kind: "chat", provider: "teams" },
    ]);
    const kept = routineSaveRequest(draftFromRoutine(chatted), null, "bot-1", "UTC", chatted);
    expect(kept).toMatchObject({
      create: { subscriptions: [{ kind: "chat", provider: "slack", where: { from: ["U123"] } }] },
    });
  });
});

describe("turning on a one-time routine that never ran", () => {
  const paused: Routine = { ...routine, crons: ["@once"], active: false };
  afterEach(() => void vi.useRealTimers());

  it("sends the run time its form shows, read in the routine's time zone", () => {
    // 10:15 in Berlin, so the first offered time an hour or more away is noon there.
    vi.setSystemTime("2026-11-05T09:15:00.000Z");
    const draft = routineEditDraft(paused, true);
    expect(draft).toMatchObject({ active: true, runAt: { day: "2026-11-05", time: "12:00 PM" } });
    expect(routineSaveRequest(draft, paused, "bot-1", "UTC")).toEqual({
      update: { routineId: paused.id, active: true, runAt: "2026-11-05T11:00:00.000Z" },
    });
    expect(
      routineSaveRequest(
        { ...draft, runAt: { day: "2026-11-05", time: "9:00 AM" } },
        paused,
        "bot-1",
        "UTC",
      ),
    ).toEqual({ error: "runAt" });
  });

  it("starts on the next day once the last offered time is less than an hour away", () => {
    vi.setSystemTime("2026-11-05T19:30:00.000Z");
    expect(routineEditDraft(paused, true).runAt).toEqual({ day: "2026-11-06", time: "6:00 AM" });
  });

  it("leaves it paused, with no run time, when only edited", () => {
    const draft = routineEditDraft(paused, false);
    expect(routineSaveRequest({ ...draft, name: "Mail" }, paused, "bot-1", "UTC")).toEqual({
      update: { routineId: paused.id, name: "Mail" },
    });
  });
});
