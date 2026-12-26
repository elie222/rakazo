import type { RoutineEventFilter, RoutineEventTrigger } from "@rakazo/contracts";
import { ROUTINE_EVENT_FIELDS, ROUTINE_EVENT_WHOLE_FIELDS } from "@rakazo/contracts";
import { quotedEventPhrases } from "@rakazo/core/routine-presets";

type RoutineEventMessage = {
  id: string;
  message: string;
  values?: Record<string, string>;
};
type FormatMessage = (message: RoutineEventMessage) => string;

// Keep the existing Lingui IDs so the same messages can also run on Exact's English-only host.
const sender = /* i18n */ { id: "7kZzmR", message: "sender" };
const user = /* i18n */ { id: "2ixIlq", message: "user" };
const hiddenSender = /* i18n */ { id: "pnJ0Bm", message: "Specific sender" };
const is = /* i18n */ { id: "XlyqQj", message: "{label} is {accepted}" };
const has = /* i18n */ { id: "8ECygd", message: "{label} has {accepted}" };
const match = /* i18n */ { id: "JZOVCv", message: "a match for {accepted}" };
const fields: Record<string, RoutineEventMessage> = {
  subject: /* i18n */ { id: "w0e72v", message: "subject" },
  reply: /* i18n */ { id: "7mbOLE", message: "reply" },
  authenticated: /* i18n */ { id: "lJ0bq3", message: "signed" },
  attachments: /* i18n */ { id: "qmtY3J", message: "attachments" },
  channel: /* i18n */ { id: "oRH6Dq", message: "channel" },
  event: /* i18n */ { id: "event", message: "event" },
  action: /* i18n */ { id: "r6Y4GL", message: "action" },
  repository: /* i18n */ { id: "2j5U7M", message: "repository" },
  pull_request: /* i18n */ { id: "UfmiZT", message: "pull request" },
  branch: /* i18n */ { id: "qQHMSM", message: "branch" },
  workflow: /* i18n */ { id: "workflow", message: "workflow" },
  trigger: /* i18n */ { id: "trigger", message: "trigger" },
  result: /* i18n */ { id: "ORYfvg", message: "CI result" },
};

export function englishRoutineEventMessage({ message, values }: RoutineEventMessage): string {
  return message.replace(/\{(\w+)\}/g, (match, key: string) => values?.[key] ?? match);
}

/** The saved field in words. Body paths and item fields use the owner's own wording. */
export function describeRoutineEventField(
  trigger: RoutineEventTrigger,
  field: string,
  values: readonly string[],
  locale: string,
  format: FormatMessage,
): string {
  if (trigger === "chat" && field === "from") return format(hiddenSender);
  const named = ROUTINE_EVENT_FIELDS[trigger]?.includes(field);
  const labelMessage = field === "from" ? (trigger === "git" ? user : sender) : fields[field];
  const label = named && labelMessage ? format(labelMessage) : field;
  const message = ROUTINE_EVENT_WHOLE_FIELDS[trigger]?.includes(field) ? is : has;
  return format({ ...message, values: { label, accepted: quotedEventPhrases(values, locale) } });
}

export function routineEventConditionParts(
  trigger: RoutineEventTrigger,
  filter: RoutineEventFilter | undefined,
  locale: string,
  format: FormatMessage,
): string[] {
  return [
    ...(filter?.contains ? [quotedEventPhrases(filter.contains, locale)] : []),
    ...Object.entries(filter?.where ?? {}).map(([field, values]) =>
      describeRoutineEventField(trigger, field, values, locale, format),
    ),
    ...(filter?.description
      ? [
          format({
            ...match,
            values: { accepted: quotedEventPhrases([filter.description], locale) },
          }),
        ]
      : []),
  ];
}
