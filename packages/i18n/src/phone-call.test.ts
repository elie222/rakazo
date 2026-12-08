import { i18n } from "@lingui/core";
import { beforeAll, expect, it } from "vitest";
import { phoneCallStatusLine } from "./phone-call.js";

beforeAll(() => i18n.activate("en"));

it.each([
  [{ status: "dialing" }, 0, "Calling…"],
  [{ status: "connected" }, 65, "In call · 1:05"],
  [{ status: "on_hold" }, 3_725, "On hold · 1:02:05"],
  [{ status: "ended", endReason: "completed", durationSeconds: 724 }, 0, "Call ended · 12 min"],
  [{ status: "ended", endReason: "completed", durationSeconds: 40 }, 0, "Call ended · 40 sec"],
  [{ status: "ended" }, 0, "Call ended"],
  [{ status: "ended", endReason: "no_answer" }, 0, "No answer"],
  [{ status: "ended", endReason: "busy" }, 0, "Line busy"],
  [{ status: "ended", endReason: "failed" }, 0, "Call failed"],
  [{ status: "ended", endReason: "ended_by_user" }, 0, "You ended the call"],
  [{ status: "ended", endReason: "time_limit" }, 0, "Reached the time limit"],
] as const)("shows %o after %i s as %s", (block, seconds, expected) => {
  expect(phoneCallStatusLine(block, seconds)).toBe(expected);
});
