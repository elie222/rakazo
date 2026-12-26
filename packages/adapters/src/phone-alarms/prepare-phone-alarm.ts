import { PhoneAlarmOperation, timerSeconds } from "@rakazo/contracts";
import type { FleetCardSummary } from "../approvals/approval-ask.js";
import { refusal } from "../runs/turn/tool-refusal.js";

/** The request its card asks about, or why no phone could take it. */
export function preparePhoneAlarm(name: string, args: Record<string, unknown>) {
  const parsed = PhoneAlarmOperation.safeParse({ action: name, input: args });
  if (!parsed.success) return refusal("phone_alarm_args_invalid", parsed.error.issues[0]!.message);
  return { args: parsed.data.input, summary: cardSummary(parsed.data) };
}

function cardSummary(operation: PhoneAlarmOperation): FleetCardSummary | undefined {
  switch (operation.action) {
    case "set_alarm": {
      const { time, label } = operation.input;
      return {
        title: `Set an alarm for ${time}?`,
        lines: [label, `Rings once, the next time your phone's clock shows ${time}.`],
      };
    }
    case "start_timer":
      return {
        title: `Start a timer for ${duration(operation.input)}?`,
        lines: [operation.input.label],
      };
    case "cancel_alarm": {
      const { time, label } = operation.input;
      return {
        title: time
          ? `Cancel the alarm for ${time}?`
          : `Cancel the timer for ${duration(operation.input)}?`,
        lines: label ? [label] : [],
      };
    }
    case "list_alarms":
      return undefined;
  }
}

function duration(input: Parameters<typeof timerSeconds>[0]) {
  const total = timerSeconds(input);
  const parts = {
    hour: Math.floor(total / 3_600),
    minute: Math.floor(total / 60) % 60,
    second: total % 60,
  };
  return Object.entries(parts)
    .filter(([, count]) => count)
    .map(([unit, count]) =>
      count.toLocaleString("en-US", { style: "unit", unit, unitDisplay: "long" }),
    )
    .join(" ");
}
