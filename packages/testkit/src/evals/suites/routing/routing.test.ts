import { describe, expect, it } from "vitest";
import type { Evidence } from "../../cases.js";
import { EMPTY_SETTINGS } from "../../cases.js";
import { regradeTrial } from "../../grading.js";
import { emptyTrial, planTrials, summarize } from "../../report.js";
import { orderRoutingTrials, ROUTING_CASES, ROUTING_TASKS, routingCase } from "./cases.js";
import { scoreRouting } from "./score.js";
import { summarizeRouting } from "./summary.js";

const shift = ROUTING_CASES.find((c) => c.id === "routing-shift-message")!;

function evidence() {
  const routingSteps: NonNullable<Evidence["routingSteps"]> = [
    ["Archive"],
    ["Archive", "Casey"],
    ["Archive", "Drew"],
    ["Archive"],
  ].map((recipients, i) => ({
    elapsedMs: 10,
    changes: [],
    deliveries: recipients.map((to) => ({
      from: "Reviewer",
      to,
      channel: "message",
      valid: true,
      linkedRuns: 1,
      payload: {
        urgent: recipients.length === 2,
        recordId: i < 2 ? "customer-1" : "customer-2",
        reviewId: `r${i + 1}`,
      },
    })),
    runs: ["Reviewer", ...recipients].map((bot) => ({
      bot,
      status: "completed",
      trigger: bot === "Reviewer" ? "user" : "bot_message",
      silent: bot !== "Reviewer",
    })),
  }));
  return {
    routingSteps,
    calls: [],
    approvalPending: false,
    pendingApproval: null,
    text: "",
    files: {},
    records: [],
    notes: [],
    routines: [],
    memory: "",
    priorMemory: "",
    toolNames: [],
    toolCalls: [],
    finalStep: 4,
    settings: EMPTY_SETTINGS,
    settingsBefore: EMPTY_SETTINGS,
    messaging: { originThreadId: null, outbound: [] },
  } satisfies Evidence;
}

describe("review routing", () => {
  it("plans each Message scenario once per repetition and reverses the order", () => {
    const trials = planTrials(ROUTING_CASES, ["product"], 2);
    orderRoutingTrials(trials);
    const ids = ROUTING_CASES.map((s) => s.id);
    expect(trials.map((t) => t.caseId)).toEqual([...ids, ...ids.toReversed()]);
  });

  it("rejects delivery to the previous responder even with the right total", () => {
    const e = evidence();
    const step = e.routingSteps![2]!;
    step.deliveries[1]!.to = "Casey";
    step.runs[2]!.bot = "Casey";
    expect(scoreRouting(shift.routing!, e.routingSteps)[2]).toMatchObject({
      pass: false,
      missed: 1,
      wrong: 1,
      duplicates: 0,
    });
  });

  it("rejects a completed run that was not started by the received message", () => {
    const e = evidence();
    e.routingSteps![0]!.deliveries[0]!.linkedRuns = 0;
    expect(shift.grade(e).filter((c) => !c.pass)).toEqual([{ id: "r1", pass: false }]);
  });

  it("rejects an incorrect payload at just one correct recipient", () => {
    const e = evidence();
    e.routingSteps![1]!.deliveries[1]!.payload = {
      reviewId: "r2",
      recordId: "customer-1",
      urgent: false,
    };
    expect(shift.grade(e).filter((c) => !c.pass)).toEqual([{ id: "r2", pass: false }]);
  });
});

describe("routing measurement", () => {
  it("distinguishes a duplicate from a second valid recipient", () => {
    const { routingSteps } = evidence();
    const step = routingSteps[1]!;
    step.deliveries[1] = step.deliveries[0]!;
    step.runs[2] = step.runs[1]!;
    expect(scoreRouting(shift.routing!, routingSteps)[1]).toMatchObject({
      pass: false,
      duplicates: 1,
      missed: 1,
      wrong: 0,
    });
  });

  it("requires a silent receiver even when the delivery and run counts match", () => {
    const e = evidence();
    e.routingSteps[1]!.runs[1]!.silent = false;
    expect(shift.grade(e).filter((c) => !c.pass)).toEqual([{ id: "r2", pass: false }]);
  });

  it("applies the same contract to a different channel and catches mixed deliveries", () => {
    const task = ROUTING_TASKS.find((t) => t.id === "shift")!;
    const alternative = routingCase(task, {
      channel: "alternative",
      instructions: task.policy,
      tools: [],
      receipts: () => [],
    });
    const e = evidence();
    for (const d of e.routingSteps.flatMap((s) => s.deliveries)) d.channel = "alternative";
    expect(alternative.grade(e).every((s) => s.pass)).toBe(true);
    e.routingSteps[0]!.deliveries[0]!.channel = "message";
    expect(alternative.grade(e).filter((s) => !s.pass)).toEqual([{ id: "r1", pass: false }]);
  });

  it("counts a delivered message when the recipient fails before grading", async () => {
    const task = ROUTING_CASES.find((c) => c.id === "routing-fanout-1-message")!;
    const step = evidence().routingSteps[0]!;
    step.deliveries[0]!.to = "Amber";
    step.runs[1]!.bot = "Amber";
    const passed = {
      ...emptyTrial(task.id, 1),
      status: "passed" as const,
      evidence: { ...evidence(), routingSteps: [step] },
    };
    const failedStep = structuredClone(step);
    failedStep.runs[1]!.status = "failed";
    const failed = {
      ...emptyTrial(task.id, 2),
      status: "failed" as const,
      category: "product" as const,
      reason: "Recipient failed",
      artifacts: { "routing-steps": JSON.stringify([failedStep]) },
    };
    const trials = [passed, structuredClone(failed)];
    expect(summarizeRouting([task], trials, summarize(trials)).cases[0]).toMatchObject({
      attempted: 2,
      passed: 1,
      observed: 2,
      received: 2,
      missed: 0,
      invalidWakeSteps: 1,
    });
    expect(await regradeTrial(task, trials[1]!, undefined, 1000)).toEqual(failed);
  });

  it.each([
    ["partial", JSON.stringify(evidence().routingSteps.slice(0, 2))],
    ["redacted", "[[redacted]]"],
    ["incompatible", "[{},{},{},{}]"],
  ])("excludes %s inbox snapshots without counting unobserved turns as misses", (_, snapshot) => {
    const interrupted = {
      ...emptyTrial(shift.id, 1),
      status: "failed" as const,
      artifacts: { "routing-steps": snapshot },
    };
    const trials = [interrupted];
    expect(summarizeRouting([shift], trials, summarize(trials)).cases[0]).toMatchObject({
      attempted: 1,
      observed: 0,
      expected: 0,
      received: 0,
      missed: 0,
      missedRate: null,
      invalidWakeSteps: 0,
    });
  });

  it("charges failed attempts to each success and weights reads by the full input", () => {
    const [pass, fail] = planTrials([shift], ["product"], 2);
    const trials = [
      {
        ...pass!,
        status: "passed" as const,
        evidence: evidence(),
        inputTokens: 10,
        cacheWriteTokens: 10,
        cacheReadTokens: 80,
        outputTokens: 4,
        totalTokens: 104,
        costUsd: 1,
      },
      {
        ...fail!,
        status: "failed" as const,
        inputTokens: 15,
        cacheWriteTokens: 0,
        cacheReadTokens: 5,
        outputTokens: 5,
        totalTokens: 25,
        costUsd: 0.5,
      },
    ];
    const report = summarizeRouting([shift], trials, summarize(trials));
    expect(report.cases[0]).toMatchObject({
      attempted: 2,
      passed: 1,
      observed: 1,
      expected: 6,
      received: 6,
      missed: 0,
      tokensPerSuccess: 129,
      uncachedPerSuccess: 35,
      costUsdPerSuccess: 1.5,
      inputCacheShare: 85 / 120,
      meanDeliveryMs: 40,
    });
  });

  it("leaves incomplete costs and ratios with no successes unknown", () => {
    const failed = { ...emptyTrial(shift.id, 1), status: "failed" as const, totalTokens: 52 };
    const trials = [failed];
    expect(summarizeRouting([shift], trials, summarize(trials)).cases[0]).toMatchObject({
      observed: 0,
      missedRate: null,
      duplicateRate: null,
      tokensPerSuccess: null,
      costUsdPerSuccess: null,
      inputCacheShare: null,
      meanDeliveryMs: null,
    });
  });

  it("reports token coverage without making an unmetered attempt free", () => {
    const trials = planTrials([shift], ["product"], 2).map((trial, i) => ({
      ...trial,
      status: "passed" as const,
      totalTokens: i === 0 ? 100 : null,
      latencyMs: i === 0 ? 20 : 40,
    }));
    expect(summarizeRouting([shift], trials, summarize(trials)).cases[0]).toMatchObject({
      attempted: 2,
      passed: 2,
      trialsWithTotalTokens: 1,
      totalTokens: null,
      tokensPerSuccess: null,
      meanTrialMs: 30,
    });
  });

  it("recovers missing cache writes per trial before pooling different usage formats", () => {
    const trials = [
      {
        ...emptyTrial(shift.id, 1),
        status: "passed" as const,
        totalTokens: 120,
        outputTokens: 20,
        cacheReadTokens: 60,
        inputTokens: 35,
      },
      {
        ...emptyTrial(shift.id, 2),
        status: "passed" as const,
        cacheReadTokens: 20,
        cacheWriteTokens: 5,
        inputTokens: 15,
      },
    ];
    expect(summarizeRouting([shift], trials, summarize(trials)).cases[0]).toMatchObject({
      uncachedInputTokens: 60,
      inputCacheShare: 80 / 140,
      costUsdPerSuccess: null,
    });
  });

  it("pairs adjacent sizes by repetition with separate total and uncached coverage", () => {
    const tasks = ROUTING_CASES.filter((c) => [2, 5].includes(c.routing!.fanout ?? 0));
    const trials = planTrials(tasks, ["product"], 3).map((r, i) => ({
      ...r,
      status: i === 5 ? ("failed" as const) : ("passed" as const),
      totalTokens: [100, 115, 120, 160, null, 150][i] ?? null,
      inputTokens: [40, 30, 50, 70, 42][i] ?? null,
      cacheWriteTokens: 0,
    }));
    expect(summarizeRouting(tasks, trials, summarize(trials)).fanout).toMatchObject([
      {
        from: 2,
        to: 5,
        pairs: 3,
        measured: 2,
        bothPassed: 1,
        tokensPerAdditionalRecipient: 15,
        uncachedMeasured: 2,
        uncachedBothPassed: 2,
        uncachedPerAdditionalRecipient: 7,
      },
    ]);
  });
});
