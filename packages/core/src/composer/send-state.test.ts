import { expect, it } from "vitest";
import { sendAfterSeq, transitionSend, unmatchedSends } from "./send-state.js";

it("allows retries after failure and ignores late failures or retries after acceptance", () => {
  const pending = transitionSend({ state: "queued" }, { type: "dispatch" });
  const failed = transitionSend(pending, { type: "fail" });
  expect(transitionSend(failed, { type: "accept", seq: 4 })).toBe(failed);
  const retry = transitionSend(transitionSend(failed, { type: "queue" }), { type: "dispatch" });
  const accepted = transitionSend(retry, { type: "accept", seq: 0 });
  expect(accepted).toEqual({ state: "accepted", acceptedSeq: 0 });
  expect(transitionSend(accepted, { type: "fail" })).toBe(accepted);
  expect(transitionSend(accepted, { type: "queue" })).toBe(accepted);
  const refused = transitionSend(pending, { type: "refuse" });
  expect(transitionSend(refused, { type: "queue" })).toBe(refused);
});

it("keeps a second identical send visible after the first receipt leaves the outbox", () => {
  const afterSeq = sendAfterSeq([1], [{ state: "accepted", acceptedSeq: 2 }]);
  const pending = { state: "pending" as const, afterSeq };
  const first = {
    id: "first",
    role: "user" as const,
    seq: 2,
    blocks: [{ kind: "text" as const, text: "again" }],
  };
  expect(unmatchedSends([first], [pending], undefined, () => "again")).toEqual([pending]);
});
