import * as fc from "fast-check";
import { describe, expect, it } from "vitest";
import type { ApprovalEffectStatus, MediaJobStatus } from "./external-effect-status.js";
import { approvalEffectStatusSources, mediaJobStatusSources } from "./external-effect-status.js";

const APPROVAL_STATUSES: readonly ApprovalEffectStatus[] = [
  "intended",
  "approved",
  "denied",
  "executing",
  "completed",
  "uncertain",
];
const TERMINAL_APPROVAL_STATUSES = new Set<ApprovalEffectStatus>([
  "denied",
  "completed",
  "uncertain",
]);

const MEDIA_STATUSES: readonly MediaJobStatus[] = [
  "media_submitting",
  "media_pending",
  "media_polling",
  "media_completed",
  "media_failed",
];
const TERMINAL_MEDIA_STATUSES = new Set<MediaJobStatus>(["media_completed", "media_failed"]);

function canMove<S extends string>(sources: (to: S) => { in: S[] }, from: S, to: S): boolean {
  return sources(to).in.includes(from);
}

function canReachAny<S extends string>(
  all: readonly S[],
  sources: (to: S) => { in: S[] },
  start: S,
  targets: ReadonlySet<S>,
): boolean {
  const seen = new Set<S>([start]);
  const queue: S[] = [start];
  while (queue.length > 0) {
    const current = queue.shift()!;
    if (targets.has(current)) return true;
    for (const next of all) {
      if (!seen.has(next) && canMove(sources, current, next)) {
        seen.add(next);
        queue.push(next);
      }
    }
  }
  return false;
}

describe("external effect status machines", () => {
  it("decides an approval only while it is still intended", () => {
    expect(approvalEffectStatusSources("approved").in).toEqual(["intended"]);
    expect(approvalEffectStatusSources("denied").in).toEqual(["intended"]);
  });

  it("completes a media job only from a poll", () => {
    expect(mediaJobStatusSources("media_completed").in).toEqual(["media_polling"]);
  });

  it("never leaves a terminal approval status on any walk of allowed transitions", () => {
    const status = fc.constantFrom(...APPROVAL_STATUSES);
    fc.assert(
      fc.property(status, fc.array(status, { maxLength: 40 }), (start, attempts) => {
        let current = start;
        for (const next of attempts) {
          if (!canMove(approvalEffectStatusSources, current, next)) continue;
          expect(TERMINAL_APPROVAL_STATUSES.has(current)).toBe(false);
          current = next;
        }
      }),
      { seed: 42, numRuns: 200 },
    );
  });

  it("never leaves a terminal media job status on any walk of allowed transitions", () => {
    const status = fc.constantFrom(...MEDIA_STATUSES);
    fc.assert(
      fc.property(status, fc.array(status, { maxLength: 40 }), (start, attempts) => {
        let current = start;
        for (const next of attempts) {
          if (!canMove(mediaJobStatusSources, current, next)) continue;
          expect(TERMINAL_MEDIA_STATUSES.has(current)).toBe(false);
          current = next;
        }
      }),
      { seed: 42, numRuns: 200 },
    );
  });

  it("lets every non-terminal status in both lifecycles reach a terminal status", () => {
    for (const status of APPROVAL_STATUSES) {
      expect(
        canReachAny(
          APPROVAL_STATUSES,
          approvalEffectStatusSources,
          status,
          TERMINAL_APPROVAL_STATUSES,
        ),
      ).toBe(true);
    }
    for (const status of MEDIA_STATUSES) {
      expect(
        canReachAny(MEDIA_STATUSES, mediaJobStatusSources, status, TERMINAL_MEDIA_STATUSES),
      ).toBe(true);
    }
  });
});
