import { i18n } from "@lingui/core";
import { beforeAll, expect, it } from "vitest";
import type { PhoneCallBlock } from "./phone-call.js";
import {
  phoneCallCanTakeOver,
  phoneCallMissedLine,
  phoneCallStatusLine,
  phoneCallView,
} from "./phone-call.js";

beforeAll(() => i18n.activate("en"));

it("keeps call actions, questions, transcripts and personal wording with the owner", () => {
  const block = {
    ownerUserId: "owner",
    status: "connected",
    lines: 1,
    question: "When?",
  } as PhoneCallBlock;
  expect(phoneCallView(block, "owner", 1)).toMatchObject({
    controls: true,
    transcript: true,
    canTakeOver: true,
    question: "When?",
  });
  for (const takeover of ["ringing", "joined", "stopped", "missed", "unreachable"] as const) {
    const view = phoneCallView({ ...block, takeover }, "other", 1);
    expect(view).toMatchObject({
      controls: false,
      transcript: false,
      canTakeOver: false,
      question: undefined,
      missed: undefined,
    });
    expect(view.status).toBe("In call · 0:01");
  }
  const held = { ...block, status: "on_hold", takeover: "ringing" } as const;
  expect(phoneCallView(held, "other", 1).status).toBe("On hold · 0:01");
});

it.each([
  [{ status: "connected" }, 65, "In call · 1:05"],
  [{ status: "on_hold" }, 3_725, "On hold · 1:02:05"],
  [{ status: "connected", takeover: "joined" }, 65, "You are on the call · 1:05"],
  [{ status: "connected", takeover: "missed" }, 65, "In call · 1:05"],
  [{ status: "ended", takeover: "joined", endReason: "ended_by_user" }, 0, "You ended the call"],
  [{ status: "ended", endReason: "completed", durationSeconds: 724 }, 0, "Call ended · 12 min"],
  [{ status: "ended", endReason: "completed", durationSeconds: 40 }, 0, "Call ended · 40 sec"],
] as const)("shows %o after %i s as %s", (block, seconds, expected) => {
  expect(phoneCallStatusLine(block, seconds)).toBe(expected);
});

it("offers to take over until the user's phone rang three times", () => {
  const missed = { status: "connected", takeover: "missed" } as const;
  expect(phoneCallCanTakeOver({ ...missed, takeoverRings: 2 })).toBe(true);
  expect(phoneCallCanTakeOver({ ...missed, takeoverRings: 3 })).toBe(false);
  const failed = { ...missed, takeover: "unreachable" } as PhoneCallBlock;
  expect(phoneCallMissedLine({ ...failed, takeoverRings: 2 })).toContain("could not be reached");
  expect(phoneCallMissedLine({ ...failed, takeoverRings: 3 })).toContain("three times");
});
