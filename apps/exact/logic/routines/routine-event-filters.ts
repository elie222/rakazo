import type {
  RoutineEventFilter,
  RoutineEventFilters,
  RoutineEventTrigger,
  RoutineWatch,
} from "@rakazo/contracts";
import {
  buildRoutineEventFilters,
  quotedEventPhrases,
  ROUTINE_EVENT_CONTAINS_MAX,
  ROUTINE_EVENT_PHRASE_MAX_LENGTH,
  ROUTINE_EVENT_TRIGGERS,
  ROUTINE_EVENT_WHOLE_FIELDS,
  routineEventTriggers,
} from "@rakazo/core/routine-presets";
import type { Result } from "../../app.contract.d.ts";
import { Refusal } from "../api/client.ts";

type Draft = Result<"routineEdit">["draft"];

function fieldDescription(trigger: RoutineEventTrigger, name: string, values: string[]): string {
  if (name === "from" && trigger === "chat") return "Specific sender";
  const label =
    name === "from"
      ? trigger === "git"
        ? "user"
        : "sender"
      : name === "pull_request"
        ? "pull request"
        : name === "result" && trigger === "git"
          ? "CI result"
          : name === "authenticated" && trigger === "email"
            ? "signed"
            : name;
  const match = ROUTINE_EVENT_WHOLE_FIELDS[trigger]?.includes(name) ? "is" : "has";
  return `${label} ${match} ${quotedEventPhrases(values, "en")}`;
}

export function eventFilterLabel(
  trigger: RoutineEventTrigger,
  filter: RoutineEventFilter | undefined,
): string {
  if (!filter) return "";
  return [
    ...(filter.contains ? [quotedEventPhrases(filter.contains, "en")] : []),
    ...Object.entries(filter.where ?? {}).map(([name, values]) =>
      fieldDescription(trigger, name, values),
    ),
  ].join(", ");
}

export function routineConditionDraft(filters: RoutineEventFilters): Draft["conditions"] {
  return ROUTINE_EVENT_TRIGGERS.flatMap((trigger) => {
    const filter = filters[trigger];
    if (!filter) return [];
    const phrases = filter.contains ?? [];
    return [
      {
        trigger,
        text: phrases.join(", "),
        phrases,
        fields: Object.entries(filter.where ?? {}).map(([name, values]) => ({
          name,
          values,
          label: fieldDescription(trigger, name, values),
        })),
        removed: [],
      },
    ];
  });
}

export function routineEventFiltersFromDraft(draft: Draft, watch: RoutineWatch | null) {
  const active = routineEventTriggers({
    webhookEnabled: draft.webhook,
    githubEnabled: draft.github,
    messageProvider: draft.message,
    emailSenders: draft.email,
    watch,
  });
  const saved = Object.fromEntries(
    draft.conditions.map(({ trigger, phrases, fields }) => [
      trigger,
      {
        ...(phrases.length ? { contains: phrases } : {}),
        where: Object.fromEntries(fields.map(({ name, values }) => [name, values])),
      },
    ]),
  );
  const text = Object.fromEntries(draft.conditions.map(({ trigger, text }) => [trigger, text]));
  const fields = Object.fromEntries(
    draft.conditions.map(({ trigger, fields, removed }) => [
      trigger,
      Object.fromEntries(
        fields
          .filter(({ name }) => !removed.includes(name))
          .map(({ name, values }) => [name, values]),
      ),
    ]),
  );
  const result = buildRoutineEventFilters({ active, saved, text, fields });
  if ("invalidPhrases" in result) {
    throw new Refusal(
      `Use up to ${ROUTINE_EVENT_CONTAINS_MAX} words or phrases of at most ${ROUTINE_EVENT_PHRASE_MAX_LENGTH} characters each.`,
    );
  }
  return result;
}
