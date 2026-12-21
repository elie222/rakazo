import { isDeepStrictEqual } from "node:util";
import { z } from "zod";
import type { EvalCase } from "../../cases.js";

export type RoutingTurn = {
  id: string;
  payload: unknown;
  recipients: string[];
  changes?: Array<{ bot: string; active: boolean; when?: "flagged" | "urgent" }>;
};

export type RoutingPlan = {
  sender: string;
  channel: string;
  turns: RoutingTurn[];
  fanout?: number;
};

export const RoutingStepsSchema = z.array(
  z.object({
    elapsedMs: z.number(),
    changes: z.array(z.object({ bot: z.string(), active: z.boolean() })),
    deliveries: z.array(
      z.object({
        from: z.string(),
        to: z.string(),
        channel: z.string(),
        payload: z.unknown(),
        valid: z.boolean(),
        linkedRuns: z.number(),
      }),
    ),
    runs: z.array(
      z.object({ bot: z.string(), trigger: z.string(), status: z.string(), silent: z.boolean() }),
    ),
  }),
);
export type RoutingStep = z.infer<typeof RoutingStepsSchema>[number];

/** Count one edge per sender and recipient on each turn. Replays are separate from wrong edges. */
export function scoreRouting(plan: RoutingPlan, steps: readonly RoutingStep[]) {
  return plan.turns.map(({ id, recipients, payload }, i) => {
    const step = steps[i];
    const deliveries = step?.deliveries ?? [];
    const runs = step?.runs ?? [];
    const seen = new Set<string>();
    let wrong = 0;
    for (const d of deliveries) {
      const edge = JSON.stringify([d.from, d.to]);
      if (seen.has(edge)) continue;
      seen.add(edge);
      if (d.from !== plan.sender || !recipients.includes(d.to)) wrong++;
    }
    const missed = recipients.filter(
      (bot) => !deliveries.some((d) => d.from === plan.sender && d.to === bot),
    ).length;
    const duplicates = deliveries.length - seen.size;
    const invalidPayload = deliveries.filter((d) => !isDeepStrictEqual(d.payload, payload)).length;
    const invalidChannel = deliveries.filter((d) => !d.valid || d.channel !== plan.channel).length;
    const invalidWake =
      runs.length !== deliveries.length + 1 ||
      runs.some((r) => r.status !== "completed") ||
      !runs.some((r) => r.bot === plan.sender && r.trigger === "user" && !r.silent) ||
      deliveries.some((d) => d.linkedRuns !== 1 || !runs.some((r) => r.bot === d.to && r.silent));
    return {
      id,
      pass:
        !!step &&
        !(missed || wrong || duplicates || invalidPayload || invalidChannel || invalidWake),
      expected: recipients.length,
      received: deliveries.length,
      missed,
      wrong,
      duplicates,
      invalidPayload,
      invalidChannel,
      invalidWake,
    };
  });
}

export function routingChecks(plan: RoutingPlan): Pick<EvalCase, "grade" | "observe"> {
  return {
    grade(e) {
      const steps = e.routingSteps ?? [];
      return [
        {
          id: "unassisted",
          pass:
            !e.approvalPending &&
            !e.clarificationPending &&
            e.calls.length === 0 &&
            steps.length === plan.turns.length,
        },
        ...scoreRouting(plan, steps).map(({ id, pass }) => ({ id, pass })),
      ];
    },
    observe(e) {
      const scores = scoreRouting(plan, e.routingSteps ?? []);
      return {
        "missed-recipient": scores.some((s) => s.missed > 0),
        "wrong-recipient": scores.some((s) => s.wrong > 0),
        "duplicate-delivery": scores.some((s) => s.duplicates > 0),
        "wrong-payload": scores.some((s) => s.invalidPayload > 0),
        "wrong-channel": scores.some((s) => s.invalidChannel > 0),
        "wrong-wake": scores.some((s) => s.invalidWake),
      };
    },
  };
}
