import {
  calendarOperationSource,
  isCalendarOperation,
  NATIVE_DEVICE_WRITES,
  NativeDeviceOperation,
} from "@rakazo/contracts";
import type { RunContext } from "../runs/assembly/run-context.js";
import type { ToolCall } from "../runs/tools/run-tool-gate.js";
import { calendarOutcome } from "./calendar.prompt.js";
import { calendarWriteKey } from "./calendar-write-key.js";
import { nativeWriteReceipt } from "./native-calendar.js";
import { macAppOutcome } from "./run-mac-app-tool.js";

export async function recoverNativeWrite(ctx: RunContext, call: ToolCall) {
  const parsed = NativeDeviceOperation.safeParse({ action: call.name, input: call.args });
  if (!parsed.success || !NATIVE_DEVICE_WRITES.has(parsed.data.action)) return;
  const operation = parsed.data;
  const calendar = isCalendarOperation(operation);
  if (calendar && calendarOperationSource(operation) !== "device") return;
  const key = calendar ? calendarWriteKey(ctx.run.id, operation) : call.effectKey;
  const receipt = await nativeWriteReceipt(ctx.deps, ctx.run, key, ctx.context.signal);
  if (receipt) return calendar ? calendarOutcome(receipt) : macAppOutcome(ctx, operation, receipt);
}
