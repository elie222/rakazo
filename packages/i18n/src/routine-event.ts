import { t } from "@lingui/core/macro";
import type { RoutineEventFilter, RoutineEventTrigger } from "@rakazo/contracts";
import { ROUTINE_EVENT_FIELDS, ROUTINE_EVENT_WHOLE_FIELDS } from "@rakazo/contracts";
import { quotedEventPhrases } from "@rakazo/core";

function namedFieldLabel(trigger: RoutineEventTrigger, field: string): string {
  switch (field) {
    case "from":
      return trigger === "git" ? t`user` : t`sender`;
    case "subject":
      return t`subject`;
    case "reply":
      return t`reply`;
    case "authenticated":
      return t`signed`;
    case "attachments":
      return t`attachments`;
    case "channel":
      return t`channel`;
    case "action":
      return t`action`;
    case "repository":
      return t`repository`;
    case "pull_request":
      return t`pull request`;
    case "branch":
      return t`branch`;
    case "result":
      return t`CI result`;
    default:
      return field;
  }
}

/** One field condition in words: `sender is "ann@example.com"`, `subject has "invoice"`. */
export function routineEventFieldText(
  trigger: RoutineEventTrigger,
  field: string,
  values: readonly string[],
  locale: string,
): string {
  if (trigger === "chat" && field === "from") return t`Specific sender`;
  const accepted = quotedEventPhrases(values, locale);
  // Body paths and item fields are the owner's own words, so they are shown as written.
  const label = ROUTINE_EVENT_FIELDS[trigger]?.includes(field)
    ? namedFieldLabel(trigger, field)
    : field;
  return ROUTINE_EVENT_WHOLE_FIELDS[trigger]?.includes(field)
    ? t`${label} is ${accepted}`
    : t`${label} has ${accepted}`;
}

/** A trigger's condition in words, every part of which must hold; empty when it has none. */
export function routineEventFilterText(
  trigger: RoutineEventTrigger,
  filter: RoutineEventFilter | undefined,
  locale: string,
): string {
  const parts = [
    ...(filter?.contains ? [quotedEventPhrases(filter.contains, locale)] : []),
    ...Object.entries(filter?.where ?? {}).map(([field, values]) =>
      routineEventFieldText(trigger, field, values, locale),
    ),
  ];
  return parts.reduce((text, part) => (text ? t`${text}; ${part}` : part), "");
}
