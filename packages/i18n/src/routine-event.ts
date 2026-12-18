import { i18n } from "@lingui/core";
import { t } from "@lingui/core/macro";
import type { RoutineEventFilter, RoutineEventTrigger } from "@rakazo/contracts";
import { messagingProviderName } from "@rakazo/core/messaging-providers";
import { describeRoutineEventField, routineEventConditionParts } from "./routine-event-messages.js";

/** One field condition in words: `sender is "ann@example.com"`, `subject has "invoice"`. */
export function routineEventFieldText(
  trigger: RoutineEventTrigger,
  field: string,
  values: readonly string[],
  locale: string,
): string {
  return describeRoutineEventField(trigger, field, values, locale, (message) => i18n._(message));
}

/** A trigger's condition in words, every part of which must hold; empty when it has none. */
export function routineEventFilterText(
  trigger: RoutineEventTrigger,
  filter: RoutineEventFilter | undefined,
  locale: string,
): string {
  const parts = routineEventConditionParts(trigger, filter, locale, (message) => i18n._(message));
  return parts.reduce((text, part) => (text ? t`${text}; ${part}` : part), "");
}

/** The name of a routine's message trigger, after the chat app that starts it: "Slack message". */
export function routineMessageTriggerLabel(provider: string): string {
  const app = messagingProviderName(provider);
  return t`${app} message`;
}
