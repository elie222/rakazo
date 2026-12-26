import { i18n } from "@lingui/core";
import { beforeAll, expect, it } from "vitest";
import { phoneCallStatusLine } from "./phone-call.js";

beforeAll(() => i18n.activate("en"));

it.each([
  [{ status: "connected" }, 65, "In call · 1:05"],
  [{ status: "on_hold" }, 3_725, "On hold · 1:02:05"],
  [{ status: "connected", takeover: "joined" }, 65, "You are on the call · 1:05"],
  [{ status: "ended", takeover: "joined", endReason: "ended_by_user" }, 0, "You ended the call"],
  [{ status: "ended", endReason: "completed", durationSeconds: 724 }, 0, "Call ended · 12 min"],
  [{ status: "ended", endReason: "completed", durationSeconds: 40 }, 0, "Call ended · 40 sec"],
] as const)("shows %o after %i s as %s", (block, seconds, expected) => {
  expect(phoneCallStatusLine(block, seconds)).toBe(expected);
});
