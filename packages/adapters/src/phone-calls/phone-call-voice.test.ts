import { expect, it } from "vitest";
import { realtimeUpgradeError } from "../voice/realtime-ws.js";
import { phoneVoiceFailure } from "./phone-call-voice.js";

it("gives retry guidance for rate limits and timeouts, separate from account refusals", () => {
  const advice = (status: number) => phoneVoiceFailure(realtimeUpgradeError(status, "Test"));
  expect(advice(429)).toBe(advice(408));
  expect(advice(429)).not.toBe(advice(400));
  expect(advice(429)).not.toBe(advice(403));
});
