import { threadCardAnswer } from "@rakazo/core";
import { runAsTenant, savePhoneChoice } from "@rakazo/db";
import { describe, expect, it } from "vitest";
import { buildApprovalAskBlock } from "../../approvals/approval-ask.js";
import type { RunContext } from "../../runs/assembly/run-context.js";
import type { ToolCall } from "../../runs/tools/run-tool-gate.js";
import { pauseForAnswer, resumeActions } from "../../runs/turn/run-turn-pause.js";
import { refusalCode } from "../../runs/turn/tool-refusal.js";
import { listDevices } from "./list-devices.js";
import { preparePhoneUsage } from "./phone-app-usage.js";
import { phoneAppUsageTool } from "./phone-app-usage.tool-definition.js";
import { phoneRequestKey } from "./phone-choice.js";

function prepare(args: Record<string, unknown>, granted = [{ id: "phone-2", name: "Pixel" }]) {
  const prisma = { userDevice: { findMany: async () => granted } };
  return preparePhoneUsage(
    {
      deps: { prisma },
      fence: 1,
      state: {},
      run: { userId: "user" },
      tools: { builtins: [] },
    } as unknown as RunContext,
    "user",
    args,
    false,
  );
}

describe("phone app usage target", () => {
  it("advertises a required device id and no name selector", () => {
    expect(phoneAppUsageTool.inputSchema.required).toContain("deviceId");
    expect(phoneAppUsageTool.inputSchema.properties).not.toHaveProperty("phone");
  });

  it("does not infer a target from a single grant", async () => {
    await expect(prepare({})).resolves.toHaveProperty("error");
  });

  it("does not substitute a granted phone whose name is the requested id", async () => {
    await expect(
      prepare({ deviceId: "phone-1" }, [{ id: "phone-2", name: "phone-1" }]),
    ).resolves.toHaveProperty("error");
  });

  it("returns the effect and review from the phone usage card the user approved", () => {
    const phoneReview = "a".repeat(64);
    const block = buildApprovalAskBlock(
      "usage-effect",
      phoneAppUsageTool.name,
      { phone: "phone-2" },
      [],
      { phoneReview },
    );
    const message = { id: "message", runId: "run", blocks: [block] };
    expect(threadCardAnswer(message, "allow")).toMatchObject({
      approvalEffectId: "usage-effect",
      phoneReview,
    });
  });

  it("rejects a legacy selector alongside a device id", async () => {
    await expect(prepare({ phone: "Pixel", deviceId: "phone-2" })).resolves.toHaveProperty("error");
  });
});

describe("phone choices after a pause", () => {
  const run = { id: "run", spaceId: "space", userId: "owner" };
  const options = [
    { id: "choice-1", label: "Work" },
    { id: "choice-2", label: "Personal" },
  ];
  const phone = (id: string, alias: string) => ({
    id,
    name: "Twin",
    kind: "mobile",
    platform: "android",
    alias,
  });
  const a = phone("original-a", "Work");
  const b = phone("original-b", "Personal");

  function attempt(
    phones: (typeof a)[],
    phoneChoice?: RunContext["state"]["phoneChoice"],
    granted = phones,
  ) {
    const ctx = {
      deps: {
        prisma: { $queryRaw: async () => phones, userDevice: { findMany: async () => granted } },
      },
      context: { signal: new AbortController().signal },
      tools: { builtins: [{ name: "list_devices" }] },
      trust: { receivedOutsideMessage: async () => false },
      secrets: [],
      run,
      runId: run.id,
      fence: 1,
      state: { phoneChoice },
    } as unknown as RunContext;
    return {
      ctx,
      list: () =>
        runAsTenant(run, () =>
          listDevices(ctx, {
            args: {},
            executionId: "directory",
            persistEffectResult: async () => true,
            finish: async (result: unknown) => result,
          } as unknown as ToolCall),
        ),
      query: (deviceId: string, app?: string) =>
        runAsTenant(run, () => preparePhoneUsage(ctx, run.userId, { deviceId, app }, false)),
    };
  }

  it("identifies missing bot permission only for a visible pairing", async () => {
    const pocket = { ...phone("iphone-a", "Pocket"), platform: "ios" };
    const session = attempt([a, b, pocket], undefined, [b]);
    expect(refusalCode(await session.query(a.id))).toBe("phone_grant_required");
    expect(refusalCode(await session.query(pocket.id))).toBe("phone_platform_unavailable");
    expect(refusalCode(await session.query("unpaired"))).toBe("phone_choice_changed");
    session.ctx.tools.builtins = [];
    expect(refusalCode(await session.query(a.id))).toBe("phone_unavailable");
  });

  async function select(app?: string) {
    const first = attempt([a, b]);
    await first.list();
    const actions = resumeActions(
      options,
      undefined,
      first.ctx,
      true,
      app ? phoneRequestKey(run.id, { name: "phone_app_usage", arguments: { app } }) : undefined,
    );
    const selected = actions?.[1];
    if (!selected?.phone) throw new Error("Missing private choice binding");
    return { choiceId: selected.id, ...selected.phone };
  }

  it("keeps the chosen pairing when aliases trade places and refuses the new holder", async () => {
    const resumed = attempt([phone(b.id, "Work"), phone(a.id, "Personal")], await select());
    await expect(resumed.list()).resolves.toMatchObject({
      phoneChoice: { choiceId: "choice-2", deviceId: b.id },
    });
    await expect(resumed.query(a.id)).resolves.toHaveProperty("error");
    await expect(resumed.query(b.id)).resolves.toEqual({ phone: b.id });
  });

  it("protects a previous selection without attributing it to an intervening ordinary answer", async () => {
    const prior = { ...(await select()), choiceId: null };
    const resumed = attempt([phone(b.id, "Work"), phone(a.id, "Personal")], prior);
    await expect(resumed.list()).resolves.not.toHaveProperty("phoneChoice");
    await expect(resumed.query(a.id)).resolves.toHaveProperty("error");
  });

  it("does not forget the changed reference between listing and calling", async () => {
    const phones = [phone(b.id, "Work"), phone(a.id, "Personal")];
    const resumed = attempt(phones, await select());
    await resumed.list();
    phones[1] = phone(a.id, "Travel");
    await expect(resumed.query(a.id)).resolves.toHaveProperty("error");
  });

  it("refuses another paired phone for the selected request even with stable aliases", async () => {
    const resumed = attempt([a, b], await select());
    await expect(resumed.query(a.id, "Reader")).resolves.toHaveProperty("error");
    await expect(resumed.query(b.id, "Reader")).resolves.toEqual({ phone: b.id, app: "Reader" });
  });

  it("checks a declared request independently of order and alias changes", async () => {
    const resumed = attempt([phone(a.id, "Personal"), phone(b.id, "Work")], await select("Reader"));
    await resumed.list();
    await expect(resumed.query(a.id, "Maps")).resolves.toEqual({ phone: a.id, app: "Maps" });
    await expect(resumed.query(a.id, " reader ")).resolves.toHaveProperty("error");
    await expect(resumed.query(b.id, "Reader")).resolves.toEqual({ phone: b.id, app: "Reader" });
  });

  it("keeps a replay on the chosen phone while a later query can use the new alias holder", async () => {
    const resumed = attempt([phone(a.id, "Personal"), phone(b.id, "Work")], await select());
    await resumed.query(b.id, "Reader");
    await expect(resumed.query(a.id, "Maps")).resolves.toEqual({ phone: a.id, app: "Maps" });
    await expect(resumed.query(a.id, "reader")).resolves.toHaveProperty("error");
  });

  it("keeps the same target on approval recovery without taking over a separate request", async () => {
    const resumed = attempt([a, b], await select("Reader"));
    const replay = (phone: string) =>
      runAsTenant(run, () =>
        preparePhoneUsage(resumed.ctx, run.userId, { phone, app: "Reader" }, true),
      );
    await expect(replay(a.id)).resolves.toHaveProperty("error");
    await expect(replay(b.id)).resolves.toEqual({ phone: b.id, app: "Reader" });
    await expect(resumed.query(a.id, "Maps")).resolves.toEqual({ phone: a.id, app: "Maps" });
  });

  it("keeps a declared request bound during concurrent preparations", async () => {
    const resumed = attempt([a, b], await select("Reader"));
    const [independent, selected, conflict] = await Promise.all([
      resumed.query(a.id, "Maps"),
      resumed.query(b.id, "Reader"),
      resumed.query(a.id, "Reader"),
    ]);
    expect(independent).toEqual({ phone: a.id, app: "Maps" });
    expect(selected).toEqual({ phone: b.id, app: "Reader" });
    expect(conflict).toHaveProperty("error");
  });

  async function askAgain(
    prior: RunContext["state"]["phoneChoice"],
    app?: string,
    answer: "Work" | "Personal" | "other" = "Work",
    compareWith?: string[],
  ) {
    const { ctx, list } = attempt([a, b, phone("third", "Travel")], prior);
    await list();
    let saved = { phoneChoice: prior };
    const tx = {
      externalEffect: {
        findFirst: async () => ({ request: saved }),
        upsert: async ({ update }: { update: { request: typeof saved } }) => {
          saved = structuredClone(update.request);
        },
      },
    } as unknown as Parameters<typeof savePhoneChoice>[0];
    type Pause = Parameters<RunContext["deps"]["events"]["pauseRunForInput"]>[0];
    let offered: Pause["offeredActions"];
    Object.assign(ctx.deps.prisma, { run: { updateMany: async () => ({ count: 1 }) } });
    Object.assign(ctx.deps, {
      events: {
        pauseRunForInput: async (input: Pause) => {
          await input.onPaused?.(tx);
          offered = input.offeredActions;
          return null;
        },
      },
      jobs: { enqueueIn: async () => {} },
    });
    Object.assign(ctx, {
      attempt: { id: "attempt" },
      computer: { checkpoint: { flush: async () => {} } },
      settleRunningHelpers: async () => {},
    });
    Object.assign(ctx.state, {
      effects: {},
      reply: { messageSegments: [], workingNotes: [], currentTextSegment: "", narrationSoFar: "" },
    });
    await pauseForAnswer(ctx, {
      type: "ask",
      text: "Which phone?",
      selectPhone: true,
      ...(app
        ? {
            phoneRequest: {
              name: "phone_app_usage",
              arguments: { app },
              compare_with: compareWith,
            },
          }
        : {}),
      actions: [
        { id: "choice-1", label: "Personal" },
        { id: "choice-2", label: "Work" },
      ],
    });
    if (!offered) throw new Error("Missing offered actions");
    const selected = offered.find((item) => item.label === answer);
    if (selected?.phone)
      await savePhoneChoice(
        tx,
        { runId: run.id, spaceId: run.spaceId },
        { ...selected.phone, choiceId: selected.id },
      );
    return saved.phoneChoice;
  }

  it("keeps the other named phone in a comparison after clarifying just one side", async () => {
    const choice = await askAgain(undefined, "Reader", "Personal", ["Travel"]);
    // The two original comparison targets were Personal and Travel. The third
    // phone now has the old name of one of them.
    const resumed = attempt([phone(a.id, "Travel"), b, phone("third", "Work")], choice);
    await expect(resumed.query("third", "Reader")).resolves.toEqual({
      phone: "third",
      app: "Reader",
    });
    await expect(resumed.list()).resolves.toMatchObject({
      phoneChoice: { deviceId: b.id, compareWith: ["third"] },
    });
    await expect(resumed.query(b.id, "Reader")).resolves.toEqual({ phone: b.id, app: "Reader" });
    await expect(resumed.query(a.id, "Reader")).resolves.toHaveProperty("error");
  });

  it("still identifies the named side after resuming approval for the clarified side", async () => {
    const choice = await askAgain(undefined, "Reader", "Personal", ["Travel"]);
    const first = attempt([a, b, phone("third", "Travel")], choice);
    await expect(first.query(b.id, "Reader")).resolves.toEqual({ phone: b.id, app: "Reader" });
    const resumed = attempt(
      [phone(a.id, "Travel"), b, phone("third", "Work")],
      structuredClone(first.ctx.state.phoneChoice),
    );
    await expect(resumed.list()).resolves.toMatchObject({
      phoneChoice: { deviceId: b.id, compareWith: ["third"] },
    });
    await expect(resumed.query(a.id, "Reader")).resolves.toHaveProperty("error");
    await expect(resumed.query("third", "Reader")).resolves.toEqual({
      phone: "third",
      app: "Reader",
    });
  });

  it("does not turn an unselected alternative into a comparison target", async () => {
    const choice = await askAgain(undefined, "Reader", "Personal", ["Work"]);
    await expect(attempt([a, b], choice).query(a.id, "Reader")).resolves.toHaveProperty("error");
  });

  it("keeps different requests separate when two questions share the same choice number", async () => {
    const resumed = attempt([a, b], await askAgain(await select("Reader"), "Maps"));
    await expect(resumed.query(a.id, "Reader")).resolves.toHaveProperty("error");
    await expect(resumed.query(b.id, "Reader")).resolves.toEqual({ phone: b.id, app: "Reader" });
    await expect(resumed.query(a.id, "Maps")).resolves.toEqual({ phone: a.id, app: "Maps" });
  });

  it("retains both confirmed targets when a later question has no scope", async () => {
    const pair = await askAgain(await select("Reader"), "News", "Personal");
    const resumed = attempt([a, b], await askAgain(pair));
    await expect(resumed.query(a.id, "Reader")).resolves.toHaveProperty("error");
    await expect(resumed.query(b.id, "News")).resolves.toEqual({ phone: b.id, app: "News" });
    await expect(resumed.query(a.id, "Maps")).resolves.toEqual({ phone: a.id, app: "Maps" });
    await expect(resumed.query(a.id, "News")).resolves.toHaveProperty("error");
  });

  it("retains confirmed targets when the next phone answer is free text", async () => {
    const resumed = attempt([a, b], await askAgain(await select("Reader"), undefined, "other"));
    await expect(resumed.query(a.id, "Reader")).resolves.toHaveProperty("error");
    await expect(resumed.query(a.id, "Maps")).resolves.toEqual({ phone: a.id, app: "Maps" });
  });

  it("keeps an unscoped choice for the next unmatched request", async () => {
    const resumed = attempt([a, b], await askAgain(await select(), "Maps"));
    await expect(resumed.query(a.id, "Maps")).resolves.toEqual({ phone: a.id, app: "Maps" });
    await expect(resumed.query(a.id, "Reader")).resolves.toHaveProperty("error");
    await expect(resumed.query(b.id, "Reader")).resolves.toEqual({ phone: b.id, app: "Reader" });
    await expect(resumed.query(a.id, "Other")).resolves.toEqual({ phone: a.id, app: "Other" });
  });

  it("does not reveal or use the choice after the conversation loses access", async () => {
    const resumed = attempt([a, b], await select());
    resumed.ctx.trust.receivedOutsideMessage = async () => true;
    await expect(resumed.list()).resolves.toEqual({ error: expect.any(String) });
    await expect(resumed.query(b.id)).resolves.toHaveProperty("error");
  });

  it("keeps a reporting-template answer separate even when every option is a known alias", async () => {
    const first = attempt([a, b, phone("third", "Personal")]);
    await first.list();
    expect(resumeActions(options, undefined, first.ctx)).toEqual(options);
  });

  it("marks an unverified second selection without a fresh directory as unconfirmed", async () => {
    const second = attempt([a, b], await select());
    const actions = resumeActions(
      options.map(({ id }, index) => ({ id, label: index === 1 ? "Work" : "Personal" })),
      undefined,
      second.ctx,
      true,
    );
    expect(actions?.[1]?.phone?.pairing).toBeNull();
  });

  it("allows Work for a separate task when Personal is removed but refuses its replacement", async () => {
    const resumed = attempt([a, phone("new", "Personal")], await select("Reader"));
    await resumed.list();
    await expect(resumed.query(a.id)).resolves.toEqual({ phone: a.id });
    await expect(resumed.query(a.id, "Reader")).resolves.toHaveProperty("error");
    await expect(resumed.query("new", "Reader")).resolves.toHaveProperty("error");
  });

  it("binds the exact visible choice when two aliases differ only by case", async () => {
    const phones = [a, phone(b.id, "work")];
    const first = attempt(phones);
    await first.list();
    const actions = resumeActions(
      options.map((option, index) => ({ ...option, label: phones[index]!.alias })),
      undefined,
      first.ctx,
      true,
    );
    const selected = actions?.[1];
    if (!selected?.phone) throw new Error("Missing private choice binding");
    const resumed = attempt(phones, { ...selected.phone, choiceId: selected.id });
    await expect(resumed.list()).resolves.toMatchObject({ phoneChoice: { deviceId: b.id } });
  });

  it("does not guess between indistinguishable labels", async () => {
    const first = attempt([a, phone(b.id, "Wo\u200Brk")]);
    await first.list();
    const actions = resumeActions(options, undefined, first.ctx, true);
    expect(actions?.[0]?.phone?.pairing).toBeNull();
    expect(actions?.[1]?.phone?.pairing).toBeNull();
  });

  it("requires another choice after a new pairing takes the old label", async () => {
    const resumed = attempt([a, phone("replacement", "Personal")], await select());
    await expect(resumed.list()).resolves.toMatchObject({
      phoneChoice: { choiceId: "choice-2", deviceId: null },
    });
    await expect(resumed.query("replacement")).resolves.toHaveProperty("error");
  });
});
