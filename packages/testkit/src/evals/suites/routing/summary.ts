import type { EvalCase, Evidence } from "../../cases.js";
import type { summarize, TrialResult } from "../../report.js";
import type { RoutingPlan, RoutingStep } from "./score.js";
import { RoutingStepsSchema, scoreRouting } from "./score.js";

function ratio(n: number | null, d: number) {
  return n !== null && d > 0 ? n / d : null;
}

function uncached({
  inputTokens,
  cacheWriteTokens,
  cacheReadTokens,
  totalTokens,
  outputTokens,
}: TrialResult) {
  if (inputTokens !== null && cacheWriteTokens !== null) return inputTokens + cacheWriteTokens;
  // Some endpoints report total and cached reads without itemizing cache writes.
  if (totalTokens === null || outputTokens === null || cacheReadTokens === null) return null;
  const remainder = totalTokens - outputTokens - cacheReadTokens;
  return remainder >= (inputTokens ?? cacheWriteTokens ?? 0) ? remainder : null;
}

function recordedSteps(trial: TrialResult) {
  const steps = (trial.evidence as Evidence | undefined)?.routingSteps;
  if (steps) return steps;
  // A recipient can fail after delivery but before grading. Keep this snapshot
  // separate from evidence so a regrade preserves the original run failure.
  const artifact = trial.artifacts["routing-steps"];
  if (!artifact) return;
  try {
    return RoutingStepsSchema.safeParse(JSON.parse(artifact)).data;
  } catch (error) {
    // Redaction can leave an artifact that is no longer valid JSON.
    if (error instanceof SyntaxError) return;
    throw error;
  }
}

function deliveryTotals(plan: RoutingPlan, trials: TrialResult[]) {
  const observed: RoutingStep[][] = [];
  for (const trial of trials) {
    const steps = recordedSteps(trial);
    if (steps?.length === plan.turns.length) observed.push(steps);
  }
  // A provider interruption can leave no inbox snapshot. Keep the failed attempt and
  // its usage, and report the coverage of the delivery denominators separately.
  const scores = observed.flatMap((steps) => scoreRouting(plan, steps));
  const expected = scores.reduce((n, s) => n + s.expected, 0);
  const received = scores.reduce((n, s) => n + s.received, 0);
  const missed = scores.reduce((n, s) => n + s.missed, 0);
  const wrong = scores.reduce((n, s) => n + s.wrong, 0);
  const duplicates = scores.reduce((n, s) => n + s.duplicates, 0);
  const initial = observed.reduce((n, steps) => n + steps[0]!.changes.length, 0);
  const updates = observed
    .flatMap((steps) => steps.slice(1))
    .reduce((n, s) => n + s.changes.length, 0);
  const elapsed = observed.flat().reduce((n, s) => n + s.elapsedMs, 0);
  return {
    observed: observed.length,
    expected,
    received,
    missed,
    wrong,
    duplicates,
    missedRate: ratio(missed, expected),
    wrongRate: ratio(wrong, received),
    duplicateRate: ratio(duplicates, received),
    invalidPayloads: scores.reduce((n, s) => n + s.invalidPayload, 0),
    invalidChannels: scores.reduce((n, s) => n + s.invalidChannel, 0),
    invalidWakeSteps: scores.filter((s) => s.invalidWake).length,
    meanDeliveryMs: ratio(elapsed, observed.length),
    meanInitialWrites: ratio(initial, observed.length),
    meanMaintenanceWrites: ratio(updates, observed.length),
  };
}

export function summarizeRouting(
  cases: EvalCase[],
  trials: TrialResult[],
  summary: ReturnType<typeof summarize>,
) {
  const groups = summary.flatMap((s) => {
    const plan = cases.find((c) => c.id === s.caseId)?.routing;
    if (!plan) return [];
    const attempts = trials.filter(
      (r) => r.caseId === s.caseId && r.strategy === s.strategy && r.status !== "not-run",
    );
    const toolCalls = attempts.reduce((n, r) => n + r.toolCalls, 0);
    const inputs = attempts.map(uncached);
    const input =
      inputs.length && inputs.every((n) => n !== null) ? inputs.reduce((a, b) => a + b) : null;
    const read = s.cacheReadTokens;
    return [
      {
        caseId: s.caseId,
        strategy: s.strategy,
        channel: plan.channel,
        fanout: plan.fanout,
        attempted: s.attempted,
        passed: s.passed,
        successRate: s.autonomousSuccessRate,
        ...deliveryTotals(plan, attempts),
        meanTrialMs: s.meanLatencyMs,
        modelCalls: s.modelCalls,
        toolCalls,
        trialsWithTotalTokens: attempts.filter((r) => r.totalTokens !== null).length,
        totalTokens: s.totalTokens,
        uncachedInputTokens: input,
        outputTokens: s.outputTokens,
        cacheReadTokens: read,
        inputCacheShare: input === null || read === null ? null : ratio(read, input + read),
        tokensPerSuccess: ratio(s.totalTokens, s.passed),
        uncachedPerSuccess: ratio(input, s.passed),
        costUsdPerSuccess: ratio(s.costUsd, s.passed),
        attempts,
      },
    ];
  });
  const fanout = groups.flatMap((right) => {
    if (!right.fanout) return [];
    const left = groups
      .filter(
        (g) =>
          g.channel === right.channel &&
          g.strategy === right.strategy &&
          g.fanout &&
          g.fanout < right.fanout!,
      )
      .sort((a, b) => b.fanout! - a.fanout!)[0];
    if (!left?.fanout) return [];
    const pairs = right.attempts.flatMap((b) => {
      const a = left.attempts.find((t) => t.trial === b.trial);
      return a ? [{ a, b }] : [];
    });
    const recipients = right.fanout - left.fanout;
    function marginal(value: (trial: TrialResult) => number | null) {
      let measured = 0;
      let bothPassed = 0;
      let delta = 0;
      for (const { a, b } of pairs) {
        const from = value(a);
        const to = value(b);
        if (from === null || to === null) continue;
        measured++;
        if (a.status === "passed" && b.status === "passed") bothPassed++;
        delta += to - from;
      }
      return { measured, bothPassed, perRecipient: ratio(delta, recipients * measured) };
    }
    const total = marginal((t) => t.totalTokens);
    const input = marginal(uncached);
    return [
      {
        channel: right.channel,
        strategy: right.strategy,
        from: left.fanout,
        to: right.fanout,
        pairs: pairs.length,
        measured: total.measured,
        bothPassed: total.bothPassed,
        tokensPerAdditionalRecipient: total.perRecipient,
        uncachedMeasured: input.measured,
        uncachedBothPassed: input.bothPassed,
        uncachedPerAdditionalRecipient: input.perRecipient,
      },
    ];
  });
  return { cases: groups.map(({ attempts: _, ...group }) => group), fanout };
}
