import type { WebhookDelivery } from "./flow.js";

/**
 * Counts the messages each run answered: the one that started it and any it claimed while
 * working. Steering rows are deleted once their run ends, so claims are read from their events.
 */
export function runInputs(
  claims: Array<{ runId: string | null; payload: unknown }>,
  deliveries: WebhookDelivery[],
) {
  const claimed = new Map<string, number>();
  for (const claim of claims) {
    const count = (claim.payload as { steeringIds?: unknown[] }).steeringIds?.length ?? 0;
    claimed.set(claim.runId ?? "", (claimed.get(claim.runId ?? "") ?? 0) + count);
  }
  // A delivery queued behind a busy run becomes the source of the follow-up run that claims it,
  // so only a run its own delivery answered with counts its source on top of its claims.
  const startedRuns = new Set(
    deliveries
      .filter((delivery) => delivery.messageId)
      .map((delivery) => `${delivery.messageId}:${delivery.runId}`),
  );
  const delivered = new Set(deliveries.map((delivery) => delivery.messageId));
  return (run: { id: string; sourceMessageId: string | null }) => {
    const source =
      Boolean(run.sourceMessageId) &&
      (!delivered.has(run.sourceMessageId) || startedRuns.has(`${run.sourceMessageId}:${run.id}`));
    return (source ? 1 : 0) + (claimed.get(run.id) ?? 0);
  };
}
