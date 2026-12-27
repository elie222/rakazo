import type { CalendarResponse, NativeDeviceOperation } from "@rakazo/contracts";
import { expect, it } from "vitest";
import type { RunContext } from "../runs/assembly/run-context.js";
import { macAppOutcome } from "./run-mac-app-tool.js";

it("tells the bot which day the phone will ring, whatever day it expected", () => {
  const alarm: NativeDeviceOperation = {
    action: "set_alarm",
    input: { time: "23:00", label: "Wake up" },
  };
  const data = { checkClockApp: true, ringsOn: "2026-12-27" };
  const result: CalendarResponse = { status: "ok", data };
  expect(macAppOutcome({ secrets: [] } as unknown as RunContext, alarm, result)).toMatchObject({
    data,
    note: expect.stringContaining("rings on 2026-12-27"),
  });
});
